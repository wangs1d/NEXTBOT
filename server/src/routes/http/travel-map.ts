import { getDataDir } from "../../config/data-dir.js";
import { serverRoot } from "../../config/paths.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { requireActor } from "../../http/request-actor.js";
import { travelTileCache } from "../../services/travel-tile-cache.js";
import { amapJsKey, amapJsSecurityCode } from "../../services/ride-map-config.js";
import {
  navigationSessions,
  NavigationSessionError,
  type NavSessionView,
} from "../../services/navigation/navigation-session-service.js";
import { travelMediaStore, type PoiMediaType } from "../../skills/travel-planning/travel-media-store.js";
import { poiCache as poiCacheStore } from "../../skills/travel-planning/poi-cache-manager.js";
import { travelPlanStore } from "../../skills/travel-planning/travel-plan-store.js";
import { getTravelSourceHealth } from "../../skills/travel-planning/source-health-check.js";
import { travelMemoir } from "../../services/travel-memoir-service.js";
import { travelPlanPayloadStore } from "../../services/travel-plan-payload-store.js";
import { amapRouteGeometry, type AmapRouteStep } from "../../services/route-duration-service.js";

/**
 * 行程规划浏览器页面路由（「行程卡 → 进入界面」链路）。
 *
 * 页面本体是自包含 HTML（server/web/travel-map/）：
 * - desktop.html → 桌面版「行迹」（左栏 tab + 旅程带 + Now 卡 + 示意地图 + 今日安排；
 *   行程独立窗口的页面，见 client/flutter_app 的 travel_plan_window.dart）
 * - mobile.html  → 手机竖屏版（一屏一站 + 按需呼出地图 + 站点详情）
 * 行程数据经 POST /travel-plans 存入进程内存，页面以 ?id=xxx 同源取回后
 * 调 window.__travelPanel.loadPlan 渲染（两版桥 API 同名）。数据不落盘、
 * 随进程生命周期存亡。
 *
 * ═══════════════════════════════════════════════════════════════════
 * ⚠️ 铁律（用户 2026-10-13 明确要求）：桌面端入口永远是 desktop.html。
 * 任何调试/排查/临时改动，都不许把桌面入口（/travel-map/desktop、
 * 桌面 UA 的 /travel-map 分流、Dart 独立窗口宿主页）改成手机端入口
 * （mobile.html / /travel-map/mobile）。调试手机版请直接访问
 * /travel-map/mobile，或用 ?mobile=1 显式覆盖——改入口本身一律禁止。
 * 契约由 test/travel-map-routes.test.ts 钉死，改动会挂测试。
 * ═══════════════════════════════════════════════════════════════════
 *
 * 进入方式：GET /travel-map 按 User-Agent 分流（手机 UA → mobile.html），
 * 两版共用同一份载荷与同一套 BroadcastChannel 标签页复用约定。
 * 应用侧：TravelPlanBrowserLauncher（client/flutter_app）先 POST 载荷再打开
 * /travel-map?id=xxx（Android/iOS 走应用内浏览器、桌面走系统浏览器）；
 * server 不可达时桌面侧自行降级到独立子进程窗口。
 */

const webRoot = join(serverRoot(), "web", "travel-map");

/** 手机 UA 判定：决定 /travel-map 走竖屏版还是桌面版 */
const MOBILE_UA_RE =
  /Android|webOS|iPhone|iPod|iPad|BlackBerry|IEMobile|Opera Mini|Mobile Safari|HarmonyOS|Windows Phone/i;

/**
 * 分流判定：?mobile=1 / ?desktop=1 显式覆盖（调试与宿主指定），否则看 UA。
 *
 * ⚠️ 铁律：这里的默认分支不许倒置或删除——桌面 UA 必须落到 desktop.html。
 * 调试时想看手机版，用 ?mobile=1 或 /travel-map/mobile，不要动这段逻辑。
 */
function wantsMobileView(req: FastifyRequest): boolean {
  const q = req.query as { mobile?: string; desktop?: string };
  if (q.mobile === "1") return true;
  if (q.desktop === "1") return false;
  return MOBILE_UA_RE.test(String(req.headers["user-agent"] ?? ""));
}

/** 注入 script 块内联 JSON 时防止 "</script" 提前收尾（与 ride-map.ts 同款）。 */
function safeJsonString(value: string): string {
  return JSON.stringify(value).replaceAll("</", "<\\/");
}

/**
 * 页面为自包含 HTML，地图引擎统一为高德 JS SDK（与叫车卡 picker.html 同款）。
 * key 注入 script src 的 URL（encodeURIComponent），安全密钥注入 JS 字符串；
 * __AMAP_HAS_KEY__ 告诉页面 key 是否配置了，未配置时页面降级到示意地图
 * （占位符名字不能出现在页面变量名里——replaceAll 是全文替换）。
 */
function buildPageHtml(fileName: string): string {
  const html = readFileSync(join(webRoot, fileName), "utf8");
  return html
    .replaceAll("__AMAP_JS_KEY__", encodeURIComponent(amapJsKey()))
    .replaceAll("__AMAP_SECURITY_JSON__", safeJsonString(amapJsSecurityCode()))
    .replaceAll("__AMAP_HAS_KEY__", amapJsKey() ? "true" : "false");
}

// ═══════════════════════════════════════════════════════════════════
// 真实路网路线规划（行程页「路线地图」的数据源）
//
// 与旧的 panel.html 同路数：走 OSRM 开放路网（免费、无需 key）。区别在
// 「按段规划 + 段内自动选 profile」——景点之间的移动方式本就不同，全天一条
// 驾车路线既不合理也不好看：
//   段直线 < 1.5km → 步行路网（routing.openstreetmap.de/routed-foot）
//   段直线 < 4km   → 骑行路网（…/routed-bike）
//   其余           → 驾车路网（TRAVEL_ROUTE_API_BASE 可覆盖，默认公共 demo）
// 可用 ?profile=walk|bike|drive 强制统一 profile（调试/宿主指定）。
//
// 容错：任一段失败只丢该段几何（前端降级直线，不整屏空白）；网络类失败整组
// 熔断 10 分钟，避免离线时每个请求都白等一轮超时。成功结果按「profile+坐标」
// 24h 内存缓存——切天、重开行程页都不再打外网。
// ═══════════════════════════════════════════════════════════════════

interface RouteLatLng {
  lat: number;
  lng: number;
}

type RouteProfile = "walk" | "bike" | "drive";

interface RouteLegResult {
  index: number;
  mode: RouteProfile;
  distanceKm: number;
  durationMin: number;
  /** 真实几何来源：国内高德 / 境外或高德失败时的 OSRM */
  source: "amap" | "osrm";
  /** GeoJSON LineString 坐标：[lng, lat] */
  coordinates: Array<[number, number]>;
  /** 高德逐段引导（转向/道路/段长）：仅高德来源有；页内真实导航顶部引导用 */
  steps?: AmapRouteStep[];
  /** 驾车红绿灯总数（高德 path 级 traffic_lights）；页内导航概要/语音提示用 */
  trafficLights?: number;
}

/** OSRM URL 里的 profile 段名（自定义实例的路径约定，与业务 mode 名不同） */
const ROUTE_PROFILE_PATH: Record<RouteProfile, string> = {
  walk: "foot",
  bike: "bike",
  drive: "driving",
};

const ROUTE_UPSTREAM: Record<RouteProfile, string> = {
  walk: "https://routing.openstreetmap.de/routed-foot",
  bike: "https://routing.openstreetmap.de/routed-bike",
  drive: "https://router.project-osrm.org",
};

const ROUTE_LEG_CACHE = new Map<
  string,
  { at: number; leg: Omit<RouteLegResult, "index"> }
>();
const ROUTE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// ── 路线腿磁盘缓存（2026-10-15）──
// 痛点：腿几何只存内存（24h），进程重启全丢；OSRM 公共节点偶发超时会触发
// 10min 熔断，期间用户看到的全是直线降级。路线几何基本不变，取到一次就该
// 永久用——落盘后重启/断网/熔断都不再退化直线。
const ROUTE_DISK_DIR = resolve(
  process.env.TRAVEL_ROUTE_CACHE_DIR || join(getDataDir(), "route-cache"),
);
/** 磁盘新鲜期：路网月级变化，30 天足够；过期先回旧数据再后台刷新（SWR） */
const ROUTE_DISK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** 单段上游超时（OSRM 健康时 <1s，10s 已是 10 倍冗余） */
const ROUTE_UPSTREAM_TIMEOUT_MS = 10_000;
/** 网络类失败重试次数（单次抖动直接被重试吸收，不再一棍子熔断） */
const ROUTE_RETRY_ATTEMPTS = 2;
/** 熔断：连续 ≥2 次重试后仍网络失败才开，窗口 90s（原「一次失败锁 10min」太狠） */
const ROUTE_CIRCUIT_MS = 90 * 1000;
const ROUTE_CIRCUIT_AFTER = 2;
/** 熔断到期时刻（0 = 通路）与连续失败计数 */
let routeCircuitOpenUntil = 0;
let routeConsecutiveFailures = 0;

function routeDiskPathOf(key: string): string {
  const sha = createHash("sha1").update(key).digest("hex");
  return join(ROUTE_DISK_DIR, sha.slice(0, 2), `${sha.slice(2)}.json`);
}

function readRouteDisk(key: string): { leg: Omit<RouteLegResult, "index">; at: number } | null {
  try {
    const file = routeDiskPathOf(key);
    if (!existsSync(file)) return null;
    const parsed = JSON.parse(readFileSync(file, "utf-8")) as {
      leg?: Omit<RouteLegResult, "index"> & { source?: "amap" | "osrm" };
      createdAt?: number;
    };
    if (!parsed.leg || !parsed.createdAt) return null;
    // 旧缓存（2026-12 前）没有 source 字段，OSRM 时代的数据一律标 osrm
    const leg = parsed.leg;
    leg.source = leg.source === "amap" ? "amap" : "osrm";
    return { leg, at: parsed.createdAt };
  } catch {
    return null;
  }
}

function writeRouteDisk(key: string, leg: Omit<RouteLegResult, "index">): void {
  try {
    const file = routeDiskPathOf(key);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ leg, createdAt: Date.now() }), "utf-8");
  } catch {
    // 落盘失败不影响响应（内存仍有）
  }
}

function routeUpstreamOf(profile: RouteProfile): string {
  if (profile === "drive") {
    return (process.env.TRAVEL_ROUTE_API_BASE || ROUTE_UPSTREAM.drive).replace(/\/+$/, "");
  }
  return ROUTE_UPSTREAM[profile];
}

function routeHaversineKm(a: RouteLatLng, b: RouteLatLng): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLng = ((b.lng - a.lng) * Math.PI) / 180;
  const la1 = (a.lat * Math.PI) / 180;
  const la2 = (b.lat * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(la1) * Math.cos(la2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * 自动到达的证据核验（客户端自报「到终点了」）。
 *
 * 定位不可信是现实：缓存点、网络定位、GPS 漂移都会报出好精度，但位置是错的。
 * 这里用会话当前站坐标重算直线距离，对不上就拒绝收尾；每次尝试都留一行
 * 日志（客户端自报距离 / 服务端重算距离 / 精度），下次误判可直接拿日志定责。
 */
function assertArrivalEvidence(
  planId: string,
  fix: { lat?: number; lng?: number; acc?: number; distM?: number; remainingM?: number },
): void {
  const active = navigationSessions.getActive(planId);
  if (!active) return; // 会话不在：交给后续 404，不在核验里抢语义
  const stop = active.stops[active.curIdx];
  if (!stop) return;
  const lat = Number(fix.lat);
  const lng = Number(fix.lng);
  const acc = Number(fix.acc);
  const serverDist =
    Number.isFinite(lat) && Number.isFinite(lng)
      ? routeHaversineKm({ lat, lng }, { lat: stop.lat, lng: stop.lng }) * 1000
      : null;
  const accOk = Number.isFinite(acc) && acc > 0 && acc <= 60;
  const limitM = Math.max(120, Number.isFinite(acc) ? acc * 2 : 0);
  const pass = serverDist != null && accOk && serverDist <= limitM;
  console.info(
    `[nav] auto-arrive plan=${planId} stop=${stop.name} ` +
      `client=${Number.isFinite(Number(fix.distM)) ? Math.round(Number(fix.distM)) : "-"}m ` +
      `server=${serverDist == null ? "-" : Math.round(serverDist)}m ` +
      `acc=${Number.isFinite(acc) ? Math.round(acc) : "-"}m remain=${Number.isFinite(Number(fix.remainingM)) ? Math.round(Number(fix.remainingM)) : "-"}m ` +
      `=> ${pass ? "accepted" : "rejected"}`,
  );
  if (!pass) throw new NavigationSessionError("not arrived yet", 409);
}

/** 解析 `lat,lng;lat,lng;…`（上限 24 点，挡住异常长查询） */
function parseRouteStops(raw: string): RouteLatLng[] {
  const out: RouteLatLng[] = [];
  for (const part of raw.split(";")) {
    const [latS, lngS] = part.split(",");
    const lat = Number(latS);
    const lng = Number(lngS);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    if (Math.abs(lat) > 90 || Math.abs(lng) > 180) continue;
    out.push({ lat, lng });
    if (out.length >= 24) break;
  }
  return out;
}

/** 段移动方式推断：短距离本就该走路，长距离用市区车速估驾车 */
function pickRouteProfile(a: RouteLatLng, b: RouteLatLng): RouteProfile {
  const km = routeHaversineKm(a, b);
  if (km < 1.5) return "walk";
  if (km < 4) return "bike";
  return "drive";
}

/** 命中后的统一入库：内存 + 磁盘（两处都带 source，前端据此标注数据来源） */
function rememberRouteLeg(key: string, leg: Omit<RouteLegResult, "index">): void {
  const now = Date.now();
  ROUTE_LEG_CACHE.set(key, { at: now, leg });
  if (ROUTE_LEG_CACHE.size > 512) {
    const oldest = ROUTE_LEG_CACHE.keys().next().value;
    if (oldest != null) ROUTE_LEG_CACHE.delete(oldest);
  }
  writeRouteDisk(key, leg);
}

/** 高德真实折线（国内、有 key 时）：几何是 GCJ-02 转回 WGS-84 的，可直接画 */
async function fetchAmapRouteLeg(
  from: RouteLatLng,
  to: RouteLatLng,
  profile: RouteProfile,
): Promise<Omit<RouteLegResult, "index"> | null> {
  const g = await amapRouteGeometry(
    { latitude: from.lat, longitude: from.lng },
    { latitude: to.lat, longitude: to.lng },
    profile,
  );
  if (!g || g.coordinates.length < 2) return null;
  return {
    mode: profile,
    distanceKm: g.distanceKm,
    durationMin: g.durationMin,
    source: "amap",
    coordinates: g.coordinates,
    ...(g.steps.length ? { steps: g.steps } : {}),
    ...(g.trafficLights != null ? { trafficLights: g.trafficLights } : {}),
  };
}

/**
 * 单段真实路网几何（失败返回 null，由调用方决定降级）。
 * wantSteps：页内真实导航请求逐段引导；命中缓存但缺 steps 的高德旧缓存会补拉一次
 * （2026-12-15 消除「旧缓存没有转向引导」的降级）。
 */
async function fetchRouteLeg(
  from: RouteLatLng,
  to: RouteLatLng,
  profile: RouteProfile,
  wantSteps = false,
): Promise<Omit<RouteLegResult, "index"> | null> {
  const key = `${profile}|${from.lat.toFixed(4)},${from.lng.toFixed(4)}|${to.lat.toFixed(4)},${to.lng.toFixed(4)}`;
  const now = Date.now();
  const lacksSteps = (leg: Omit<RouteLegResult, "index">): boolean =>
    wantSteps && leg.source === "amap" && !(leg.steps && leg.steps.length);
  const hit = ROUTE_LEG_CACHE.get(key);
  if (hit && now - hit.at < ROUTE_CACHE_TTL_MS && !lacksSteps(hit.leg)) return hit.leg;

  // 磁盘新鲜命中 → 直接回（重开行程/重启进程不再打外网）
  const disk = readRouteDisk(key);
  if (disk && now - disk.at < ROUTE_DISK_TTL_MS && !lacksSteps(disk.leg)) {
    ROUTE_LEG_CACHE.set(key, { at: now, leg: disk.leg });
    return disk.leg;
  }

  // 国内真实路网首选高德（无 key/境外/失败时返回 null，继续走 OSRM）。
  // 放在 OSRM 熔断判断之前：OSRM 不可用时高德仍应照常出真实折线。
  const amapLeg = await fetchAmapRouteLeg(from, to, profile);
  if (amapLeg) {
    rememberRouteLeg(key, amapLeg);
    return amapLeg;
  }

  if (Date.now() < routeCircuitOpenUntil) return null;

  const leg = await fetchRouteLegUpstream(from, to, profile);
  if (leg) {
    routeConsecutiveFailures = 0;
    rememberRouteLeg(key, leg);
    return leg;
  }

  // 上游失败但有过期磁盘数据 → SWR 先回旧路网（几何月级不变，旧数据可用）
  if (disk) return disk.leg;
  return null;
}

/** 打上游（带重试与熔断计数），成功/失败都不碰缓存层 */
async function fetchRouteLegUpstream(
  from: RouteLatLng,
  to: RouteLatLng,
  profile: RouteProfile,
): Promise<Omit<RouteLegResult, "index"> | null> {
  const base = routeUpstreamOf(profile);
  const url =
    `${base}/route/v1/${ROUTE_PROFILE_PATH[profile]}/${from.lng},${from.lat};${to.lng},${to.lat}` +
    `?overview=simplified&geometries=geojson&steps=false&alternatives=false`;

  for (let attempt = 0; attempt < ROUTE_RETRY_ATTEMPTS; attempt++) {
    try {
      const res = await fetch(url, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(ROUTE_UPSTREAM_TIMEOUT_MS),
      });
      if (res.ok) {
        const json = (await res.json()) as {
          routes?: Array<{
            distance?: number;
            duration?: number;
            geometry?: { coordinates?: unknown };
          }>;
        };
        const r = json.routes?.[0];
        const raw = r?.geometry?.coordinates;
        if (r && Array.isArray(raw)) {
          const coords = raw.filter(
            (c): c is [number, number] =>
              Array.isArray(c) &&
              c.length >= 2 &&
              Number.isFinite(c[0] as number) &&
              Number.isFinite(c[1] as number),
          );
          if (coords.length >= 2) {
            return {
              mode: profile,
              distanceKm: Math.round(((r.distance ?? 0) / 1000) * 10) / 10,
              durationMin: Math.max(1, Math.round((r.duration ?? 0) / 60)),
              source: "osrm",
              coordinates: coords,
            };
          }
        }
        return null; // 上游 2xx 但无可路由几何（如点在水里）：不重试、不计熔断
      }
      if (res.status >= 500 || res.status === 429) {
        // 上游过载/限流：短暂熔断，别把这一批剩下的段全打上去
        routeCircuitOpenUntil = Date.now() + ROUTE_CIRCUIT_MS;
        return null;
      }
      return null; // 4xx 等：请求本身有问题，重试无意义
    } catch {
      // 网络不可达/超时：重试一次；连续多次失败才熔断（离线时仍走直线降级）
      routeConsecutiveFailures++;
      if (routeConsecutiveFailures >= ROUTE_CIRCUIT_AFTER) {
        routeCircuitOpenUntil = Date.now() + ROUTE_CIRCUIT_MS;
        return null;
      }
    }
  }
  return null;
}

/** 有界并发（OSRM 公共节点对突发并发不友好，3 路足够把 12 段压进数秒） */
async function routeMapLimit<T, R>(
  items: T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      const i = cursor++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!, i);
    }
  });
  await Promise.all(workers);
  return out;
}

export function registerTravelMapRoutes(app: FastifyInstance): void {
  /** GET /travel-map — 行程规划页面（自包含 HTML；按 UA 分流手机竖屏版/桌面双栏版） */
  app.get("/travel-map", async (req, reply) => {
    // HTML 为纯静态自包含资源（行程数据走 /travel-plans/:id 异步取），
    // 长缓存后二次打开零 HTML 等待；版本更新靠内容变更 + 常规刷新兜底。
    // 同一 URL 按 UA 返回不同页面 → 必须 Vary: User-Agent 且不进共享缓存。
    reply.header("Vary", "User-Agent");
    reply.header("Cache-Control", "private, max-age=86400");
    reply.type("text/html; charset=utf-8");
    return buildPageHtml(wantsMobileView(req) ? "mobile.html" : "desktop.html");
  });

  /** GET /travel-map/mobile — 强制手机竖屏版（调试 / 宿主显式指定用） */
  app.get("/travel-map/mobile", async (_req, reply) => {
    // 3D 地图（高德 SDK）页面由 App WebView 长期复用，页面改动必须立刻生效：
    // 不能沿用 /travel-map 的 24h 私有缓存，否则服务端修了页面，手机上还是旧版。
    // 页面自包含（仅 CDN 的高德 SDK 外链，由 WebView 自己缓存），no-store 代价很小。
    reply.header("Cache-Control", "no-store");
    reply.type("text/html; charset=utf-8");
    return buildPageHtml("mobile.html");
  });

  /**
   * GET /travel-map/desktop — 桌面「行迹」行程面板（行程独立窗口的页面）。
   *
   * 由 client/flutter_app 的行程独立窗口宿主加载（`?host=1`，数据经 Dart 桥
   * `window.__travelPanel.loadPlan` 注入）；页面自身也带设计稿演示数据，
   * 浏览器直接打开即可看到完整界面。
   *
   * ⚠️ 铁律：这条路由是桌面应用（独立窗口/应用内面板）的页面入口，
   * 必须始终返回 desktop.html（「行迹」桌面版）。任何情况下——包括
   * 调试、联调手机版、临时验证——都不许改成 mobile.html 或 UA 分流。
   * 手机版有专门入口 /travel-map/mobile，请用那个。
   *
   * 注：旧的桌面双栏页 panel.html 已于 2026-10-11 删除（行程统一走本页，
   * 其 MapLibre 实时路线规划能力当前无调用方，需要时再从 git 历史取回）。
   */
  app.get("/travel-map/desktop", async (_req, reply) => {
    reply.header("Cache-Control", "private, max-age=86400");
    reply.type("text/html; charset=utf-8");
    return buildPageHtml("desktop.html");
  });

  /** GET /travel-map/switch — 标签页复用引导页：广播新行程 id 给已开页面换载 */
  app.get("/travel-map/switch", async (req, reply) => {
    const q = req.query as { id?: string; planId?: string };
    // 真实仓库 planId 形如 plan-1790585256591（保留下划线/连字符）；内存载荷 id 为纯十六进制
    const realId = (q.planId ?? "").replace(/[^A-Za-z0-9_-]/g, "");
    const memId = (q.id ?? "").replace(/[^A-Za-z0-9]/g, "");
    const id = realId || memId;
    if (!id) return reply.code(400).type("text/plain").send("missing id");
    // 无已开页面时的落点：真实仓库带 planId=，内存载荷带 id=
    const fallback = realId
      ? `/travel-map?planId=${encodeURIComponent(id)}`
      : `/travel-map?id=${id}`;
    reply.header("Cache-Control", "no-store");
    reply.type("text/html; charset=utf-8");
    // 已开的行程页监听同一 BroadcastChannel：认领后本引导页自动关闭，
    // 无已开页面（首次打开）时 400ms 后整页跳转正常行程页
    return `<!doctype html><meta charset="utf-8"><title>行程切换…</title><body>
<script>
(function(){
  var id=${JSON.stringify(id)};
  var claimed=false;
  try{
    var bc=new BroadcastChannel('pai-travel-plan');
    bc.onmessage=function(e){
      if(e.data&&e.data.type==='claimed'&&e.data.id===id)claimed=true;
    };
    bc.postMessage({type:'switch',id:id});
  }catch(e){}
  setTimeout(function(){
    if(claimed){document.title='✓ 已切换';try{window.close()}catch(e){}}
    else{location.replace(${JSON.stringify(fallback)});}
  },450);
})();
</script></body>`;
  });

  // ══════════ 底图本地代理（白名单上游资源经磁盘缓存 + SWR）══════════

  /** GET /travel-basemap/fetch?u= — 白名单上游资源代理（磁盘缓存 + SWR）。
   *  现存唯一调用方是 Flutter 行程卡 2D 兜底地图（flutter_map）的 Esri 瓦片；
   *  行程页本体已换高德 JS SDK，不再经此代理取样式/精灵。 */
  const fetchHandler = async (req: FastifyRequest, reply: FastifyReply) => {
    const q = req.query as { u?: string; z?: string; x?: string; y?: string };
    let u = q.u ?? "";
    if (!u) return reply.code(400).type("text/plain").send("missing u");
    // 兜底：若客户端未替换 {z}/{x}/{y} 令牌（留在 query 里），在此替换
    if (/\{z\}/.test(u)) {
      const z = q.z ?? "", x = q.x ?? "", y = q.y ?? "";
      if (z && x && y) u = u.replace(/\{z\}/g, z).replace(/\{x\}/g, x).replace(/\{y\}/g, y);
    }
    const res = await travelTileCache.fetch(u);
    if (!res.ok) return reply.code(res.status).type("text/plain").send(res.body.toString());
    reply.header("X-Tile-Cache", res.fromCache ? "hit" : "miss");
    // 瓦片二进制不可变：浏览器 + 服务端双层长缓存
    reply.header("Cache-Control", "public, max-age=86400");
    reply.type(res.contentType);
    return reply.send(res.body);
  };
  app.get("/travel-basemap/fetch", fetchHandler);

  /** GET /travel-basemap/stats — 瓦片缓存诊断 */
  app.get("/travel-basemap/stats", async () => travelTileCache.stats());

  /** GET /travel-map/source-health — POI/地理编码实时源探活表（诊断页/运维用） */
  app.get("/travel-map/source-health", async () => {
    const checks = await getTravelSourceHealth();
    return {
      checkedAt: new Date().toISOString(),
      healthy: checks.every((c) => c.status === "ok"),
      checks,
    };
  });

  /**
   * GET /travel-route?stops=lat,lng;lat,lng[&profile=walk|bike|drive]
   * — 逐段真实路网规划，返回 GeoJSON 线段（`legs[].coordinates` 为 [lng,lat]）。
   *
   * 行程页「路线地图」按返回的段依次连接；`resolved < total` 时前端对缺失段
   * 降级直线（不静默丢段）。服务不可达时返回 ok:false + 空 legs。
   */
  app.get("/travel-route", async (req, reply) => {
    const q = req.query as { stops?: string; profile?: string; steps?: string };
    const stops = parseRouteStops(q.stops ?? "");
    if (stops.length < 2) {
      return reply.code(400).send({ error: "need at least 2 stops (lat,lng;lat,lng)" });
    }
    const forced: RouteProfile | null =
      q.profile === "walk" || q.profile === "bike" || q.profile === "drive" ? q.profile : null;
    const wantSteps = q.steps === "1";

    const pairs = stops.slice(0, -1).map((from, i) => ({
      from,
      to: stops[i + 1]!,
      profile: forced ?? pickRouteProfile(from, stops[i + 1]!),
    }));

    const legs = await routeMapLimit(pairs, 3, async (p, i) => {
      const leg = await fetchRouteLeg(p.from, p.to, p.profile, wantSteps);
      return leg ? { index: i, ...leg } : null;
    });
    const resolved = legs.filter((l): l is RouteLegResult => l !== null);
    const sources = new Set(resolved.map((l) => l.source));
    const source = sources.size === 0 ? "none" : sources.size === 1 ? [...sources][0]! : "mixed";

    // 结果按坐标缓存得比页面短一点：路线本身可缓存，但别让 CDN/中间层长期持有
    reply.header("Cache-Control", "private, max-age=300");
    return reply.send({
      ok: resolved.length > 0,
      source,
      total: pairs.length,
      resolved: resolved.length,
      legs: resolved,
    });
  });

  /**
   * 账号隔离（2026-12-17 收口，2026-12-18 下沉到存储层）：行程相关取件/导航/回忆录
   * 一律只认本人的行程。planId 既可能是本进程内存载荷（`travelPlanPayloadStore`），
   * 也可能是仓库行程（`travelPlanStore`，plan-…）；两种来源的 `getForActor` 都只在
   * 本人名下命中，不属于本人（含不存在）一律 404，不泄露存在性。
   */
  const ownedPlanId = (request: FastifyRequest, reply: FastifyReply, rawPlanId: unknown): string | null => {
    const actorId = requireActor(request, reply);
    if (!actorId) return null;
    const planId = String(rawPlanId ?? "").trim();
    const owned =
      !!planId &&
      (travelPlanPayloadStore.getForActor(actorId, planId) !== undefined ||
        !!travelPlanStore.getForActor(actorId, planId));
    if (!owned) {
      void reply.code(404).send({ error: "plan not found" });
      return null;
    }
    return planId;
  };

  /** POST /travel-plans — 桌面应用下发行程载荷，返回取数 id */
  app.post("/travel-plans", async (req: FastifyRequest, reply) => {
    const actorId = requireActor(req, reply);
    if (!actorId) return;
    const body = req.body as unknown;
    if (!body || typeof body !== "object") {
      return reply.code(400).send({ error: "payload must be a JSON object" });
    }
    return reply.send(travelPlanPayloadStore.putForActor(actorId, body));
  });

  /** GET /travel-plans/:id — 页面同源取回行程载荷（仅本人） */
  app.get("/travel-plans/:id", async (req, reply) => {
    const actorId = requireActor(req, reply);
    if (!actorId) return;
    const { id } = req.params as { id: string };
    const payload = travelPlanPayloadStore.getForActor(actorId, id);
    if (payload === undefined) {
      return reply.code(404).send({ error: "plan not found or expired" });
    }
    reply.header("Cache-Control", "no-store");
    return reply.send(payload);
  });

  // ══════════════════ 导航会话（手机端通用导航能力，旅游规划首个使用方） ══════════════════
  // 状态机与存储见 services/navigation/navigation-session-service.ts。
  // 页内导航：前端用 /travel-route 真实路网把当前段路线画在自家地图上（不跳外部地图）；
  // 会话状态在服务端，页面重载后按 planId 无损恢复 Dock 与当前段路线。
  // legUrl 为导航源 URI（NavigationProvider 抽象契约字段，如「唤起高德 App」等场景预留），
  // 页内导航不消费它。

  /** POST /travel-map/nav/session — 创建连续导航会话（站点串来自页面当前日的站点，同 planId 重建即替换） */
  app.post("/travel-map/nav/session", async (req, reply) => {
    const body = (req.body ?? {}) as {
      planId?: string;
      stops?: unknown;
      startIndex?: number;
      providerId?: string;
      mode?: string;
    };
    const planId = ownedPlanId(req, reply, body.planId);
    if (!planId) return;
    try {
      const view = navigationSessions.create(planId, {
        stops: body.stops,
        startIndex: body.startIndex,
        providerId: body.providerId,
        mode: body.mode,
      });
      reply.header("Cache-Control", "no-store");
      return reply.send(view);
    } catch (e) {
      if (e instanceof NavigationSessionError) {
        return reply.code(e.status).send({ error: e.message });
      }
      throw e;
    }
  });

  /** GET /travel-map/nav/session?planId= — 恢复活跃会话（无活跃会话返回 null） */
  app.get("/travel-map/nav/session", async (req, reply) => {
    const q = req.query as { planId?: string };
    const planId = ownedPlanId(req, reply, q.planId);
    if (!planId) return;
    reply.header("Cache-Control", "no-store");
    return reply.send({ session: navigationSessions.getActive(planId) });
  });

  /**
   * GET /travel-map/nav/transfer-link?name= — 接驳出发提醒的「导航去车站」链接。
   * 返回高德 Web URI（真实导航；callnative=0 固定网页导航不唤起高德 App，与
   * mobile.html 页内导航同口径）。优先用 AMAP_WEB_KEY 把车站名解析成坐标
   * （to=lng,lat,名称 三元组，定位更准）；无 Key / 解析失败 → 纯名称模式
   * （to=名称，由高德自行地名匹配，链接仍真实可用）。坐标只进 URI 参数
   * （工具入参），不透出到用户可见文案（经纬度禁令）。
   */
  app.get("/travel-map/nav/transfer-link", async (req, reply) => {
    const q = req.query as { name?: string; mode?: string };
    const name = String(q.name ?? "").trim().slice(0, 60);
    if (!name) return reply.code(400).send({ error: "name is required" });
    const mode = ["car", "walk", "bus", "ride"].includes(String(q.mode)) ? String(q.mode) : "car";
    const coord = await geocodeStationName(name);
    const to = coord
      ? `${coord.lng.toFixed(6)},${coord.lat.toFixed(6)},${encodeURIComponent(name)}`
      : encodeURIComponent(name);
    reply.header("Cache-Control", "no-store");
    return reply.send({
      url: `https://uri.amap.com/navigation?to=${to}&mode=${mode}&policy=&src=Nextbot&coordinate=gaode&callnative=0`,
      resolved: Boolean(coord),
    });
  });

  /**
   * POST /travel-map/nav/:action — 会话阶段流转（用户手动按钮驱动，暂不做自动判定）。
   * action: arrive（已到达，going→stay）| depart（出发去下一站）| skip（跳过当前目标）| end（结束导航）。
   *
   * 自动到达（body.reason="arrive" + body.fix）必须过服务端二次核验：客户端只能
   * 自报「我在终点附近」，但定位本身可能是一串错点（缓存点/网络点/漂移）。
   * 这里用当前站坐标重算直线距离，对不上就 409 拒掉——宁可多等一秒，
   * 也不把用户的行程收尾在错误的地方（2026-12-15 真机误判「已到达」事故）。
   */
  app.post("/travel-map/nav/:action", async (req, reply) => {
    const { action } = req.params as { action: string };
    const body = (req.body ?? {}) as {
      planId?: string;
      reason?: string;
      fix?: { lat?: number; lng?: number; acc?: number; distM?: number; remainingM?: number };
    };
    const planId = ownedPlanId(req, reply, body.planId);
    if (!planId) return;
    const autoArrive = body.reason === "arrive" && !!body.fix && typeof body.fix === "object";
    const actions: Record<string, () => NavSessionView> = {
      arrive: () => {
        if (autoArrive) assertArrivalEvidence(planId, body.fix!);
        const view = navigationSessions.arrive(planId);
        // 出片时刻提示（travel 双端⑤）：到达即查 POI 库当前站的机位/最佳时段，
        // 有真实字段才随响应带出（页内展示），无则不带——宁缺毋滥
        const tip = poiPhotoTipOf(planId, view.stops[view.curIdx]?.name ?? "");
        // 到访足迹（travel 双端⑦）：把「已到达」落进行程冷层（按站名回找
        // day/stop 索引；找不到就跳过——不硬记）。失败静默，不影响导航主链路。
        recordVisitFootprint(planId, view.stops[view.curIdx]?.name ?? "");
        return tip ? { ...view, photoTip: tip } : view;
      },
      depart: () => navigationSessions.depart(planId),
      skip: () => navigationSessions.skip(planId),
      end: () => {
        if (autoArrive) assertArrivalEvidence(planId, body.fix!);
        return navigationSessions.end(planId);
      },
    };
    const fn = actions[action];
    if (!fn) return reply.code(404).send({ error: "unknown nav action" });
    try {
      reply.header("Cache-Control", "no-store");
      return reply.send(fn());
    } catch (e) {
      if (e instanceof NavigationSessionError) {
        return reply.code(e.status).send({ error: e.message });
      }
      throw e;
    }
  });

  /** GET /travel-map/memoir — 行后旅行回忆录长页（travel 双端⑦；?planId= 定位行程） */
  app.get("/travel-map/memoir", async (_req, reply) => {
    reply.header("Cache-Control", "private, max-age=86400");
    reply.type("text/html; charset=utf-8");
    return buildPageHtml("memoir.html");
  });

  /** GET /travel-map/memoir/data?planId= — 回忆录聚合数据（足迹+订单+账本+照片） */
  app.get("/travel-map/memoir/data", async (req, reply) => {
    const q = req.query as { planId?: string };
    if (!String(q.planId ?? "").trim()) return reply.code(400).send({ error: "planId is required" });
    // 回忆录聚合足迹+订单+账本+照片：只允许本人取（账号隔离 2026-12-17）
    const planId = ownedPlanId(req, reply, q.planId);
    if (!planId) return;
    const memoir = await travelMemoir.build(planId);
    if (!memoir) return reply.code(404).send({ error: "plan not found" });
    reply.header("Cache-Control", "no-store");
    return reply.send(memoir);
  });
}

// ═══════════════════════════════════════════════════════════════════
// 到访足迹（travel 双端⑦）：导航 arrive → 按站名在行程冷层回找 day/stop
// 索引后落盘（travel-plan-store.recordVisit）。站名在行程里找不到（如用户
// 手动加的临时点）就不记——足迹只认真实到访，宁缺毋滥。
// ═══════════════════════════════════════════════════════════════════

function recordVisitFootprint(planId: string, stopName: string): void {
  try {
    if (!stopName) return;
    const plan = travelPlanStore.get(planId);
    if (!plan) return;
    for (let d = 0; d < (plan.days ?? []).length; d++) {
      const items = plan.days[d]?.items ?? [];
      const s = items.findIndex((it) => (it.name ?? "").trim() === stopName);
      if (s >= 0) {
        travelPlanStore.recordVisit(planId, { day: d, stop: s, name: stopName, arrivedAt: Date.now() });
        return;
      }
    }
  } catch {
    // 足迹记录失败不影响导航主链路
  }
}

// ═══════════════════════════════════════════════════════════════════
// 出片时刻提示（travel 双端⑤）：导航 arrive 后按站名回查 POI 库的 photo
// 属性（机位/最佳时段，参考 LLM 归纳的真实热度回填）。查不到一律不带。
// ═══════════════════════════════════════════════════════════════════

function poiPhotoTipOf(planId: string, stopName: string): { spot?: string; bestTime?: string } | null {
  if (!stopName) return null;
  try {
    const dest = travelPlanStore.get(planId)?.destination;
    if (!dest) return null;
    const entry = poiCacheStore.get(dest);
    if (!entry) return null;
    const poi = entry.data.attractions.find((p) => p.name === stopName);
    const spot = poi?.photo?.spot?.trim();
    const bestTime = poi?.photo?.bestTime?.trim();
    if (!spot && !bestTime) return null;
    return {
      ...(spot ? { spot } : {}),
      ...(bestTime ? { bestTime } : {}),
    };
  } catch {
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════
// 接驳「导航去车站」的车站名 → 高德坐标解析（GCJ-02）。
// AMAP_WEB_KEY 未配置或网络失败 → 返回 null，调用方降级为纯名称导航 URI
// （链接仍真实可用），绝不返回编造坐标。
// ═══════════════════════════════════════════════════════════════════

const AMAP_WEB_KEY = process.env.AMAP_WEB_KEY || "";

interface StationCoord {
  lat: number;
  lng: number;
}

/** 车站名坐标解析内存缓存（车站坐标基本不变，进程级缓存即可） */
const stationCoordCache = new Map<string, StationCoord | null>();

async function geocodeStationName(name: string): Promise<StationCoord | null> {
  if (!AMAP_WEB_KEY) return null;
  if (stationCoordCache.has(name)) return stationCoordCache.get(name) ?? null;
  try {
    const url = `https://restapi.amap.com/v3/place/text?key=${AMAP_WEB_KEY}&keywords=${encodeURIComponent(name)}&types=150500|150100|150700&citylimit=false&offset=1`;
    const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
    if (!res.ok) throw new Error(`amap place http ${res.status}`);
    const data = (await res.json()) as {
      status?: string;
      pois?: Array<{ location?: string }>;
    };
    const loc = data.status === "1" ? data.pois?.[0]?.location : undefined;
    const [lng, lat] = (loc ?? "").split(",").map(Number);
    const coord =
      Number.isFinite(lng) && Number.isFinite(lat) && lng !== 0 && lat !== 0
        ? { lng, lat }
        : null;
    stationCoordCache.set(name, coord);
    return coord;
  } catch {
    stationCoordCache.set(name, null);
    return null;
  }
}

// ═══════════════════════════════════════════════════════════════════
// POI 实况补全：地点实拍照片。
//
// 数据源：媒体库（飞猪官图 curated 优先）；媒体库无图时触发一次兜底补图
// （飞猪官图 / 国内高德实拍，服务内含 24h 失败节流）。
// 2026-12-11：图片搜索端口与旅游链路解耦，端口只服务日常 search_images 工具。
// 2026-12-10：按要求下线 OSM Overpass 电话/官网/营业时间补全（公共镜像对本机
// IP 永久封禁、其余镜像 500/超时，实测已不可用）。各源独立容错，服务端内存
// 缓存 7 天。
// ═══════════════════════════════════════════════════════════════════

interface PoiLiveDetails {
  photos?: Array<{ thumb: string; full: string }>;
  contact?: { phone?: string; website?: string; hours?: string; address?: string };
  errors?: string[];
}

const poiCache = new Map<string, { at: number; data: PoiLiveDetails }>();
/** 缓存 7 天（照片/电话/官网低频变化）+ 磁盘持久化：进程重启不再全量重抓 */
const POI_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const POI_DISK_FILE = resolve(
  process.env.TRAVEL_POI_CACHE_FILE || join(getDataDir(), "travel-cache", "poi-live-cache.json"),
);

function loadPoiCacheDisk(): void {
  try {
    if (!existsSync(POI_DISK_FILE)) return;
    const parsed = JSON.parse(readFileSync(POI_DISK_FILE, "utf-8")) as Record<
      string,
      { at: number; data: PoiLiveDetails }
    >;
    const now = Date.now();
    for (const [k, v] of Object.entries(parsed)) {
      if (v && typeof v.at === "number" && v.data && now - v.at < POI_CACHE_TTL_MS) {
        poiCache.set(k, v);
      }
    }
  } catch {
    /* 损坏缓存当不存在 */
  }
}

let poiDiskSaveTimer: ReturnType<typeof setTimeout> | null = null;
function savePoiCacheDisk(): void {
  // 防抖 2s：页面 enrichLive 一次会连发多个 POI 请求
  if (poiDiskSaveTimer) return;
  poiDiskSaveTimer = setTimeout(() => {
    poiDiskSaveTimer = null;
    try {
      mkdirSync(dirname(POI_DISK_FILE), { recursive: true });
      const out: Record<string, { at: number; data: PoiLiveDetails }> = {};
      for (const [k, v] of poiCache) out[k] = v;
      writeFileSync(POI_DISK_FILE, JSON.stringify(out), "utf-8");
    } catch {
      /* 写失败不影响主流程（内存仍有） */
    }
  }, 2000);
}

/**
 * 2026-12-11：POI 详情页配图不用图搜端口（用户定调：端口只服务日常
 * search_images 工具）。主源 = 媒体库里的飞猪官图（curated 优先），
 * 媒体库无图时才触发一次兜底补图（飞猪官图 / 国内高德实拍，
 * 带 24h 失败节流）。
 */
export function registerPoiDetailsRoute(
  app: FastifyInstance,
  deps?: {
    backfillPoiPhotos?: (
      name: string,
      type: "attraction" | "hotel" | "restaurant",
      latitude?: number,
      longitude?: number,
      destination?: string,
      nameEn?: string,
    ) => Promise<unknown>;
  },
): void {
  loadPoiCacheDisk();
  app.get("/travel-poi/details", async (req, reply) => {
    const q = req.query as { name?: string; lat?: string; lng?: string; type?: string; photos?: string; dest?: string; en?: string };
    const name = (q.name ?? "").trim();
    const dest = (q.dest ?? "").trim();
    const nameEn = (q.en ?? "").trim();
    const lat = Number(q.lat);
    const lng = Number(q.lng);
    if (!name) return reply.code(400).send({ error: "name is required" });
    // 动态媒体回填接口（照片本地化后 URL 会变）：禁中间层缓存，浏览器每次验证
    reply.header("Cache-Control", "no-cache");
    // 可选 type（attraction|hotel|restaurant）：带上才能把补到的照片种进媒体库
    // （按 type+name 归档），下次行程装配/读取装配直接命中本地资产。
    const mediaType = (["attraction", "hotel", "restaurant"] as const).find((t) => t === q.type);
    const coords =
      Number.isFinite(lat) && Number.isFinite(lng) ? { latitude: lat, longitude: lng } : undefined;

    // v3（2026-12-11）：配图主源改为媒体库官图 + 兜底补图，旧 v2 缓存里
    // 烤着图搜端口（必应）回填的 URL，升版本号让其自然过期，不做迁移。
    const cacheKey = `v3:${name}@${Number.isFinite(lat) ? lat.toFixed(4) : ""},${Number.isFinite(lng) ? lng.toFixed(4) : ""}`;
    const hit = poiCache.get(cacheKey);
    const now = Date.now();
    if (hit && now - hit.at < POI_CACHE_TTL_MS) {
      return reply.send(hit.data);
    }

    const result: PoiLiveDetails = {};
    const errors: string[] = [];
    // photos=1 快速通道（桌面页专用）：只要照片，不再等待任何附加补全——
    // 桌面页不消费电话/官网等字段，避免慢源拖住照片展示。
    const photosOnly = q.photos === "1";
    const resolvePhotoUrls = async (): Promise<string[]> => {
      if (!mediaType) return [];
      const readLibrary = () =>
        travelMediaStore.imageUrls(mediaType, name, undefined, dest || undefined).slice(0, 4);
      const urls = readLibrary();
      if (urls.length > 0) return urls;
      // 媒体库无图 → 兜底补图一次（节流在服务内，不每轮抓）
      if (!deps?.backfillPoiPhotos) return [];
      try {
        await deps.backfillPoiPhotos(
          name,
          mediaType,
          coords?.latitude,
          coords?.longitude,
          dest || undefined,
          nameEn || undefined,
        );
      } catch {
        return [];
      }
      return readLibrary();
    };
    const tasks = [
      resolvePhotoUrls()
        .then((urls) => {
          if (urls.length > 0) result.photos = urls.map((full) => ({ thumb: full, full }));
        })
        .catch((e: unknown) => {
          errors.push(`photos: ${e instanceof Error ? e.message : e}`);
        }),
    ];
    await Promise.all(tasks);
    if (errors.length) result.errors = errors;

    poiCache.set(cacheKey, { at: now, data: result });
    if (poiCache.size > 128) {
      const oldest = poiCache.keys().next().value;
      if (oldest != null) poiCache.delete(oldest);
    }
    savePoiCacheDisk();
    return reply.send(result);
  });
}
