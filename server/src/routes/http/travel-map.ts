import { getDataDir } from "../../config/data-dir.js";
import { serverRoot } from "../../config/paths.js";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { travelTileCache } from "../../services/travel-tile-cache.js";
import {
  navigationSessions,
  NavigationSessionError,
  type NavSessionView,
} from "../../services/navigation/navigation-session-service.js";
import { fetchText, fetchBingPhotoUrls } from "../../skills/travel-planning/bing-photos.js";
import { travelMediaStore, type PoiMediaType } from "../../skills/travel-planning/travel-media-store.js";
import { poiCache as poiCacheStore } from "../../skills/travel-planning/poi-cache-manager.js";
import { travelPlanStore } from "../../skills/travel-planning/travel-plan-store.js";
import { travelMemoir } from "../../services/travel-memoir-service.js";
import { resolveActorId } from "../../agent/actor-id.js";
import { getBookingConfig } from "../../services/booking/booking-config.js";
import { AmapRestaurantProvider } from "../../services/booking/providers/amap-restaurant-provider.js";
import { amapRouteGeometry } from "../../services/route-duration-service.js";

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

/** 内存行程载荷：id → { payload, createdAt } */
interface StoredPlan {
  payload: unknown;
  createdAt: number;
}
const plans = new Map<string, StoredPlan>();

/** 容量与时效约束：最多 32 份、每份 24h 过期（懒清理） */
const MAX_PLANS = 32;
const PLAN_TTL_MS = 24 * 60 * 60 * 1000;

function prunePlans(): void {
  const now = Date.now();
  for (const [id, item] of plans) {
    if (now - item.createdAt > PLAN_TTL_MS) plans.delete(id);
  }
  while (plans.size > MAX_PLANS) {
    // 淘汰最旧的一份
    let oldestId = "";
    let oldestAt = Number.POSITIVE_INFINITY;
    for (const [id, item] of plans) {
      if (item.createdAt < oldestAt) {
        oldestAt = item.createdAt;
        oldestId = id;
      }
    }
    if (!oldestId) break;
    plans.delete(oldestId);
  }
}

/** MapLibre 本地内联（与客户端 travel_map_assets.dart 同款替换规则） */
const MAPLIBRE_CSS_TAG =
  '<link href="https://cdn.jsdelivr.net/npm/maplibre-gl@4.7.1/dist/maplibre-gl.css" rel="stylesheet" />';
const MAPLIBRE_JS_TAG =
  '<script src="https://cdn.jsdelivr.net/npm/maplibre-gl@4.7.1/dist/maplibre-gl.js"></script>';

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

function buildPageHtml(fileName: string): string {
  let html = readFileSync(join(webRoot, fileName), "utf8");
  const cssPath = join(webRoot, "vendor", "maplibre-gl.css");
  const jsPath = join(webRoot, "vendor", "maplibre-gl.js");
  if (existsSync(cssPath) && existsSync(jsPath) && html.includes(MAPLIBRE_JS_TAG)) {
    // 内联 script 的安全转义：内容里出现 "</script" 会提前终止脚本块
    const css = readFileSync(cssPath, "utf8").replaceAll("</style", "<\\/style");
    const js = readFileSync(jsPath, "utf8").replaceAll("</script", "<\\/script");
    html = html
      .replace(MAPLIBRE_CSS_TAG, `<style>\n${css}\n</style>`)
      .replace(MAPLIBRE_JS_TAG, `<script>\n${js}\n</script>`);
  }
  return html;
}

/** 从载荷提取中心 + POI 坐标，fire-and-forget 建目的地离线包（失败静默） */
function warmTilesForPayload(payload: unknown): void {
  try {
    const p = payload as {
      destination?: string;
      center?: { latitude?: number; longitude?: number };
      days?: Array<{ entries?: Array<{ latitude?: number; longitude?: number }> }>;
    };
    const center =
      p.center && Number.isFinite(p.center.latitude) && Number.isFinite(p.center.longitude)
        ? { latitude: Number(p.center.latitude), longitude: Number(p.center.longitude) }
        : undefined;
    const pois = (p.days ?? [])
      .flatMap((d) => d.entries ?? [])
      .filter((e) => Number.isFinite(e.latitude) && Number.isFinite(e.longitude))
      .map((e) => ({ latitude: Number(e.latitude), longitude: Number(e.longitude) }));
    if (!center && pois.length === 0) return;
    const points = center ? [center, ...pois] : pois;

    // 先做轻量预热（中心 + POI 周边，快）保证首屏不空白；
    // 再后台建完整离线包（按行程范围整块覆盖 + 完整度结论，慢）保证离线可用。
    void travelTileCache
      .warmDestination(center ?? pois[0]!, pois)
      .then((r) => console.log(`[TravelMap] 瓦片预热完成: 新拉取${r.fetched} 已缓存${r.hitCache} 失败${r.failed}`))
      .catch(() => { /* 预热失败不影响主流程 */ });
    if (p.destination) {
      void travelTileCache
        .packDestination(p.destination, points)
        .then((pack) =>
          console.log(
            `[TravelMap] 离线包「${pack.destination}」: 共${pack.total} 已有${pack.ready} 新拉${pack.fetched} 失败${pack.failed}` +
              ` → ${pack.complete ? "离线可用" : "有缺口（断网时这些格子空白）"}`,
          ),
        )
        .catch(() => { /* 建包失败不影响主流程 */ });
    }
  } catch { /* 载荷形状异常时静默跳过 */ }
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
  };
}

/** 单段真实路网几何（失败返回 null，由调用方决定降级） */
async function fetchRouteLeg(
  from: RouteLatLng,
  to: RouteLatLng,
  profile: RouteProfile,
): Promise<Omit<RouteLegResult, "index"> | null> {
  const key = `${profile}|${from.lat.toFixed(4)},${from.lng.toFixed(4)}|${to.lat.toFixed(4)},${to.lng.toFixed(4)}`;
  const now = Date.now();
  const hit = ROUTE_LEG_CACHE.get(key);
  if (hit && now - hit.at < ROUTE_CACHE_TTL_MS) return hit.leg;

  // 磁盘新鲜命中 → 直接回（重开行程/重启进程不再打外网）
  const disk = readRouteDisk(key);
  if (disk && now - disk.at < ROUTE_DISK_TTL_MS) {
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

// ═══════════════════════════════════════════════════════════════════
// 沿线高分餐厅（只看不排：不进行程、不占预算，路过想吃时点开参考）
//
// 数据源复用 booking 域的高德餐厅 Provider（真实门店 + 真实评分/人均/地址），
// 对当天每个站点做周边检索（关键词「美食」，半径 max(radius,1000) 保住候选），
// 合并去重后只留 rating ≥ 4.5 的店；评分缺失直接丢弃，宁缺毋滥。
// 「沿线路程」用「到最近站点的直线距离」近似（不编造路网里程）。
// 任何一步失败都返回空列表，绝不 500。
// ═══════════════════════════════════════════════════════════════════

interface RouteRestaurantPoi {
  id: string;
  name: string;
  rating: number;
  /** 人均（元）；平台没给就是 null */
  cost: number | null;
  /** 到最近站点的直线距离（米），沿线距离的近似口径 */
  distanceM: number;
  lat: number;
  lng: number;
  address: string;
  /** 最近站点在 points 里的下标 */
  stopIndex: number;
}

const ROUTE_RESTAURANT_CACHE_TTL_MS = 30 * 60 * 1000;
const routeRestaurantCache = new Map<
  string,
  { at: number; pois: RouteRestaurantPoi[] }
>();
const routeRestaurantProvider = new AmapRestaurantProvider(getBookingConfig());

async function searchRouteRestaurants(
  stops: RouteLatLng[],
  radius: number,
  limit: number,
): Promise<RouteRestaurantPoi[]> {
  if (!routeRestaurantProvider.availability().ok) return [];
  const searchRadius = Math.max(radius, 1000);

  const batches = await routeMapLimit(stops, 3, async (stop) => {
    const res = await routeRestaurantProvider.search(
      {
        domain: "restaurant",
        location: { latitude: stop.lat, longitude: stop.lng },
        params: { query: "美食", covers: 2, radiusM: searchRadius },
      },
      { actorId: "travel-map" },
    );
    return res.ok ? res.options : [];
  });

  const merged = new Map<string, RouteRestaurantPoi>();
  for (const option of batches.flat()) {
    const extra = option.extra ?? {};
    const id = typeof extra.amapPoiId === "string" ? extra.amapPoiId.trim() : "";
    const name = typeof extra.name === "string" ? extra.name.trim() : "";
    const rating = extra.rating;
    const lat = extra.latitude;
    const lng = extra.longitude;
    if (!id || !name || merged.has(id)) continue;
    if (typeof rating !== "number" || !Number.isFinite(rating) || rating < 4.5) continue;
    if (typeof lat !== "number" || typeof lng !== "number") continue;
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;

    let nearestIndex = -1;
    let nearestM = Number.POSITIVE_INFINITY;
    for (let i = 0; i < stops.length; i++) {
      const d = routeHaversineKm(stops[i]!, { lat, lng }) * 1000;
      if (d < nearestM) {
        nearestM = d;
        nearestIndex = i;
      }
    }
    if (nearestIndex < 0 || !Number.isFinite(nearestM) || nearestM > radius) continue;

    merged.set(id, {
      id,
      name,
      rating: Math.round(rating * 10) / 10,
      cost:
        typeof extra.perCapita === "number" && extra.perCapita > 0
          ? Math.round(extra.perCapita)
          : null,
      distanceM: Math.round(nearestM),
      lat,
      lng,
      address: typeof extra.address === "string" ? extra.address.trim() : "",
      stopIndex: nearestIndex,
    });
  }

  return [...merged.values()]
    .sort((a, b) => b.rating - a.rating || a.distanceM - b.distanceM)
    .slice(0, limit);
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
    reply.header("Cache-Control", "private, max-age=86400");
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

  // ══════════ 底图本地代理（瓦片/样式/字形经磁盘缓存，规划完成即预热）══════════

  /** 请求来源绝对地址（worker 内无法解析相对路径，改写 URL 必须带 origin） */
  const originOf = (req: FastifyRequest): string =>
    `${req.protocol}://${req.headers.host ?? "127.0.0.1:3000"}`;

  /** GET /travel-basemap/style/dark — OpenFreeMap 暗色矢量样式（内部 URL 已改写为本地代理） */
  app.get("/travel-basemap/style/dark", async (req, reply) => {
    const style = await travelTileCache.darkStyleProxied(originOf(req));
    if (!style.ok) return reply.code(502).send({ error: "style upstream unavailable" });
    reply.header("Cache-Control", "no-cache");
    reply.type("application/json");
    return style.body;
  });

  /** GET /travel-basemap/fetch?u= — 白名单上游资源代理（磁盘缓存 + SWR）。
   *  变体路由 fetch.json / fetch.png：MapLibre 会把 sprite 的扩展名插到 query
   *  之前（/fetch.json?u=...），这里把后缀补回上游 URL。
   *  `@2x` 变体同理由 MapLibre 插在扩展名前（/fetch@2x.json?u=...）：缺这两条
   *  路由时高分屏 sprite 会 404（控制台噪音 + symbol 图层无图标）。 */
  const fetchHandler = (ext: string) => async (req: FastifyRequest, reply: FastifyReply) => {
    const q = req.query as { u?: string; z?: string; x?: string; y?: string };
    let u = q.u ?? "";
    if (!u) return reply.code(400).type("text/plain").send("missing u");
    if (ext && !/\.(json|png|webp)$/.test(u)) u += ext;
    // 兜底：若客户端未替换 {z}/{x}/{y} 令牌（留在 query 里），在此替换
    if (/\{z\}/.test(u)) {
      const z = q.z ?? "", x = q.x ?? "", y = q.y ?? "";
      if (z && x && y) u = u.replace(/\{z\}/g, z).replace(/\{x\}/g, x).replace(/\{y\}/g, y);
    }
    const res = await travelTileCache.fetch(u);
    if (!res.ok) return reply.code(res.status).type("text/plain").send(res.body.toString());
    reply.header("X-Tile-Cache", res.fromCache ? "hit" : "miss");
    // 清单类 JSON（TileJSON / sprite.json）内容改写：tiles[] 若还是上游绝对地址，
    // MapLibre worker 会绕过代理直连 CDN（国内网络下挂起 → 地图永远渲染不出）。
    // 不能按 .json 后缀判断：OpenFreeMap 的 TileJSON 引用是无扩展名的 /planet。
    if (res.contentType.includes("json")) {
      // JSON 清单（style/tiles.json）内容会随改写行为升级：浏览器侧必须可失效，
      // 服务端磁盘缓存兜底速度（ms 级）
      reply.header("Cache-Control", "no-cache");
      reply.type("application/json");
      return reply.send(travelTileCache.rewriteWhitelistedUrls(res.body.toString("utf-8"), originOf(req)));
    }
    // 瓦片/精灵/字形二进制不可变：浏览器 + 服务端双层长缓存
    reply.header("Cache-Control", "public, max-age=86400");
    reply.type(res.contentType);
    return reply.send(res.body);
  };
  app.get("/travel-basemap/fetch", fetchHandler(""));
  app.get("/travel-basemap/fetch.json", fetchHandler(".json"));
  app.get("/travel-basemap/fetch.png", fetchHandler(".png"));
  app.get("/travel-basemap/fetch@2x.json", fetchHandler("@2x.json"));
  app.get("/travel-basemap/fetch@2x.png", fetchHandler("@2x.png"));

  /** GET /travel-basemap/stats — 瓦片缓存诊断 */
  app.get("/travel-basemap/stats", async () => travelTileCache.stats());

  /**
   * GET /travel-basemap/offline — 已建的目的地离线包列表（覆盖范围 + 完整度）
   * POST /travel-basemap/offline — 为目的地建/补离线包
   *
   * 离线包 = 按行程范围把底图瓦片备齐（概览层整块覆盖 + POI 周边细节层），
   * 并给出「是否断网可用」的结论。瓦片本体仍在主缓存目录，清单只记覆盖与完整度。
   * body 兼容行程载荷（{destination, center, days[].entries[]}）与显式 {points:[]}。
   */
  app.get("/travel-basemap/offline", async () => ({ packs: travelTileCache.listPacks() }));

  app.post("/travel-basemap/offline", async (req: FastifyRequest, reply) => {
    const body = req.body as unknown;
    if (!body || typeof body !== "object") {
      return reply.code(400).send({ error: "payload must be a JSON object" });
    }
    const p = body as {
      destination?: string;
      points?: Array<{ latitude?: number; longitude?: number }>;
      center?: { latitude?: number; longitude?: number };
      days?: Array<{ entries?: Array<{ latitude?: number; longitude?: number }> }>;
    };
    const destination = typeof p.destination === "string" ? p.destination.trim() : "";
    if (!destination) return reply.code(400).send({ error: "destination is required" });

    const points: Array<{ latitude: number; longitude: number }> = [];
    const push = (latitude?: number, longitude?: number): void => {
      const lat = Number(latitude);
      const lng = Number(longitude);
      if (Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0)) {
        points.push({ latitude: lat, longitude: lng });
      }
    };
    for (const pt of p.points ?? []) push(pt.latitude, pt.longitude);
    push(p.center?.latitude, p.center?.longitude);
    for (const d of p.days ?? []) for (const e of d.entries ?? []) push(e.latitude, e.longitude);

    if (points.length === 0) {
      return reply.code(400).send({ error: "need at least one valid coordinate" });
    }
    const pack = await travelTileCache.packDestination(destination, points);
    return reply.send({ ok: pack.complete, pack });
  });

  /**
   * POST /travel-basemap/warm — 行程页在「今日」视图时提前把底图备好。
   *
   * 地图视图容器在展开前尺寸为 0，MapLibre 无法初始化，所以首次点开「路线」
   * 会有几秒纯黑（首拉矢量样式 + sprite + 首屏瓦片）。这里让页面一拿到载荷
   * 就把目的地中心与 POI 交给服务端，在后台走磁盘缓存预热；用户点开地图时
   * 瓦片已在本地，几乎瞬开。fire-and-forget：不等预热结果就返回。
   */
  app.post("/travel-basemap/warm", async (req: FastifyRequest, reply) => {
    const body = req.body as unknown;
    if (!body || typeof body !== "object") {
      return reply.code(400).send({ error: "payload must be a JSON object" });
    }
    warmTilesForPayload(body);
    return reply.send({ ok: true });
  });

  /**
   * GET /travel-route?stops=lat,lng;lat,lng[&profile=walk|bike|drive]
   * — 逐段真实路网规划，返回 GeoJSON 线段（`legs[].coordinates` 为 [lng,lat]）。
   *
   * 行程页「路线地图」按返回的段依次连接；`resolved < total` 时前端对缺失段
   * 降级直线（不静默丢段）。服务不可达时返回 ok:false + 空 legs。
   */
  app.get("/travel-route", async (req, reply) => {
    const q = req.query as { stops?: string; profile?: string };
    const stops = parseRouteStops(q.stops ?? "");
    if (stops.length < 2) {
      return reply.code(400).send({ error: "need at least 2 stops (lat,lng;lat,lng)" });
    }
    const forced: RouteProfile | null =
      q.profile === "walk" || q.profile === "bike" || q.profile === "drive" ? q.profile : null;

    const pairs = stops.slice(0, -1).map((from, i) => ({
      from,
      to: stops[i + 1]!,
      profile: forced ?? pickRouteProfile(from, stops[i + 1]!),
    }));

    const legs = await routeMapLimit(pairs, 3, async (p, i) => {
      const leg = await fetchRouteLeg(p.from, p.to, p.profile);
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
   * GET /travel-map/restaurants?points=lat,lng;...&radius=800&limit=6
   * — 当天路线沿线的高分餐厅参考（不进行程、不占预算）。
   *
   * 只返回真实评分 ≥ 4.5 的门店；评分缺失/检索失败一律不给。
   * `distanceM` 是到最近站点的直线距离（沿线路程的近似口径）。
   */
  app.get("/travel-map/restaurants", async (req, reply) => {
    reply.header("Cache-Control", "private, max-age=300");
    const q = req.query as { points?: string; radius?: string; limit?: string };
    try {
      const points = parseRouteStops(String(q.points ?? ""));
      if (points.length === 0) {
        return reply.code(400).send({ error: "need points (lat,lng;lat,lng;...)" });
      }
      const radiusRaw = Number(q.radius);
      const radius =
        Number.isFinite(radiusRaw) && radiusRaw > 0
          ? Math.min(Math.round(radiusRaw), 2000)
          : 800;
      const limitRaw = Number(q.limit);
      const limit =
        Number.isFinite(limitRaw) && limitRaw > 0
          ? Math.min(Math.round(limitRaw), 12)
          : 6;

      const cacheKey =
        points
          .map((p) => `${p.lat.toFixed(4)},${p.lng.toFixed(4)}`)
          .sort()
          .join(";") + `|${radius}|${limit}`;
      const now = Date.now();
      const hit = routeRestaurantCache.get(cacheKey);
      if (hit && now - hit.at < ROUTE_RESTAURANT_CACHE_TTL_MS) {
        return reply.send({ pois: hit.pois });
      }

      const pois = await searchRouteRestaurants(points, radius, limit);
      routeRestaurantCache.set(cacheKey, { at: now, pois });
      if (routeRestaurantCache.size > 64) {
        const oldest = routeRestaurantCache.keys().next().value;
        if (oldest != null) routeRestaurantCache.delete(oldest);
      }
      return reply.send({ pois });
    } catch {
      // 任何一步失败都静默空列表：地图上少一行参考，不影响行程主链路
      return reply.send({ pois: [] });
    }
  });

  /** POST /travel-plans — 桌面应用下发行程载荷，返回取数 id；顺带预热目的地瓦片 */
  app.post("/travel-plans", async (req: FastifyRequest, reply) => {
    const body = req.body as unknown;
    if (!body || typeof body !== "object") {
      return reply.code(400).send({ error: "payload must be a JSON object" });
    }
    prunePlans();
    const id = randomUUID().replace(/-/g, "").slice(0, 16);
    plans.set(id, { payload: body, createdAt: Date.now() });
    warmTilesForPayload(body);
    return reply.send({ id, url: `/travel-map?id=${id}` });
  });

  /** GET /travel-plans/:id — 页面同源取回行程载荷 */
  app.get("/travel-plans/:id", async (req, reply) => {
    const { id } = req.params as { id: string };
    const item = plans.get(id);
    if (!item) {
      return reply.code(404).send({ error: "plan not found or expired" });
    }
    reply.header("Cache-Control", "no-store");
    return reply.send(item.payload);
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
    try {
      const view = navigationSessions.create(String(body.planId ?? ""), {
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
    reply.header("Cache-Control", "no-store");
    return reply.send({ session: navigationSessions.getActive(String(q.planId ?? "")) });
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
   */
  app.post("/travel-map/nav/:action", async (req, reply) => {
    const { action } = req.params as { action: string };
    const body = (req.body ?? {}) as { planId?: string };
    const planId = String(body.planId ?? "");
    const actions: Record<string, () => NavSessionView> = {
      arrive: () => {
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
      end: () => navigationSessions.end(planId),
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
    const planId = String(q.planId ?? "").trim();
    if (!planId) return reply.code(400).send({ error: "planId is required" });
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
// POI 实况补全：地点实拍照片 / 联系电话 / 官网 / 营业时间。
//
// 数据源（全部真实公开数据，无需 API Key；经本机网络连通性实测选择）：
// - 必应图片 async 接口 → 该地点的真实照片（国内可达）
// - Overpass API（OSM）→ 真实电话/官网/营业时间（kumi.systems 优先、
//   overpass-api.de / osm.ch 兜底；主站对高频请求返回 429。镜像选择见 fetchOverpass
//   注释——2026-10-12 移除了实测挂死的 maps.mail.ru）
// 维基百科/Nominatim 在当前网络环境不可达，不使用。各源独立容错，
// 服务端内存缓存 24h。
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

interface OverpassElement {
  type: string;
  tags?: Record<string, string>;
  center?: { lat: number; lon: number };
}

/**
 * Overpass 多镜像容错（GET 方式）。**顺序**回退，故首个镜像的「最坏耗时」= 每次调用
 * 的固定罚金。
 *
 * 2026-10-12：原首位是 maps.mail.ru（理由「主站高频限流」），但它从本网连得上却不
 * 回包——实测同一 Overpass 查询 http=000 / 22.0s 挂死，而 kumi.systems 2.2s、
 * osm.ch 2.0s 均 200。顺序回退下把死镜像放首位 = 每个 POI 的实地标注（电话/官网/
 * 营业时间）都要先白等 25s 再降级。改为「先放实测健康且非主站限流」的 kumi，
 * 主站与另一健康镜像顺位兜底；mail.ru 已移除。
 */
async function fetchOverpass(query: string): Promise<OverpassElement[]> {
  const mirrors = [
    "https://overpass.kumi.systems/api/interpreter",
    "https://overpass-api.de/api/interpreter",
    "https://overpass.osm.ch/api/interpreter",
  ];
  let lastErr: unknown = null;
  for (const mirror of mirrors) {
    try {
      const text = await fetchText(`${mirror}?data=${encodeURIComponent(query)}`, 25000);
      const data = JSON.parse(text) as { elements?: OverpassElement[] };
      return data.elements ?? [];
    } catch (e: unknown) {
      lastErr = e;
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error("overpass failed");
}

/** OSM 实地标注 → 电话/官网/营业时间（宽查询拉取周边命名要素，代码侧名称匹配） */
async function fetchOsmContact(
  name: string,
  lat: number,
  lng: number,
): Promise<PoiLiveDetails["contact"]> {
  const query =
    `[out:json][timeout:25];(node(around:1200,${lat},${lng})["name"];way(around:1200,${lat},${lng})["name"];);` +
    `out tags center 1200;`;
  const elements = await fetchOverpass(query);
  const norm = (s: string) => s.replace(/\s+/g, "").toLowerCase();
  const target = norm(name);

  let best: { tags: Record<string, string>; score: number } | null = null;
  for (const el of elements) {
    const tags = el.tags ?? {};
    const elName = norm(tags.name ?? "");
    if (!elName) continue;
    let score = 0;
    if (elName === target) score = 100;
    else if (elName.includes(target) || target.includes(elName)) score = 60;
    else continue;
    // 信息越全越优先
    if (tags.phone || tags["contact:phone"]) score += 10;
    if (tags.website || tags["contact:website"]) score += 8;
    if (tags.opening_hours) score += 5;
    if (!best || score > best.score) best = { tags, score };
  }
  if (!best) return undefined;
  const t = best.tags;
  const contact: PoiLiveDetails["contact"] = {};
  const phone = t.phone ?? t["contact:phone"];
  const website = t.website ?? t["contact:website"];
  if (phone) contact.phone = phone;
  if (website) contact.website = website;
  if (t.opening_hours) contact.hours = t.opening_hours;
  const addrParts = [t["addr:street"], t["addr:housenumber"], t["addr:city"]].filter(Boolean);
  if (addrParts.length) contact.address = addrParts.join(" ");
  return Object.keys(contact).length ? contact : undefined;
}

/**
 * 2026-10-15：高德实拍图整批退役（商家门脸/位置示意图观感差），原
 * fetchAmapPoiPhotos 已删除，POI 配图统一走 web 图搜（search image 端口
 * → 必应直抓），与规划链 fetchRealImages 同底座。
 */

export function registerPoiDetailsRoute(
  app: FastifyInstance,
  deps?: { searchImages?: (query: string, limit?: number) => Promise<string[]> },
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

    // v2（2026-10-15）：高德实拍图退役、配图改走 web 图搜——旧 v1 磁盘缓存里
    // 烤着高德图 URL，升版本号让旧条目自然过期，不做迁移。
    const cacheKey = `v2:${name}@${Number.isFinite(lat) ? lat.toFixed(4) : ""},${Number.isFinite(lng) ? lng.toFixed(4) : ""}`;
    const hit = poiCache.get(cacheKey);
    const now = Date.now();
    if (hit && now - hit.at < POI_CACHE_TTL_MS) {
      return reply.send(hit.data);
    }

    const result: PoiLiveDetails = {};
    const errors: string[] = [];
    // photos=1 快速通道（桌面页专用）：只要照片，不等 Overpass 电话/官网——
    // 那路 25s 超时×3 镜像的顺序回退会把照片展示一起拖住，而桌面页根本
    // 不消费 contact。桌面页 enrichLive 已带 photos=1。
    const photosOnly = q.photos === "1";
    // 配图限定词：通用名 POI 不补类型词时图搜会返回不相关实拍（用户实测：
    // 「同兴山庄」配出停车场）。名称已含该词时不重复拼。
    const typeLabel =
      mediaType === "hotel" ? "酒店" : mediaType === "restaurant" ? "美食" : "景点";
    const basePhotoQuery = name.includes(typeLabel) ? name : `${name} ${typeLabel}`;
    // 目的地参与查询：同名 POI（「国家博物馆」）不加目的地会搜出北京那一家，
    // 属于上游用户目的地与下游图搜查询词不对称的直接后果。境外 POI 有英文
    // 规范名时优先用它（中文通用名在图搜里永远被本国地标抢走）。
    const photoQuery = nameEn || (dest && !basePhotoQuery.includes(dest) ? `${dest} ${basePhotoQuery}` : basePhotoQuery);
    // 照片主源（2026-10-15 定调：高德实拍图退役，配图统一走 web 图搜）：
    // 1) agent 的 search image 端口（search-api 优先、cn.bing.com 兜底，带来源闸，
    //    与规划配图 fetchRealImages 同底座）。查询词带类型限定词（「景点/酒店/
    //    美食」），通用名 POI 裸名图搜会配出不相关实拍。
    // 2) 端口未注入/失败时必应直抓。
    const resolvePhotoUrls = async (): Promise<string[]> => {
      if (deps?.searchImages) {
        try {
          const viaPort = await deps.searchImages(photoQuery, 4);
          if (viaPort.length) return viaPort;
        } catch {
          /* 端口失败 → 必应兜底 */
        }
      }
      return fetchBingPhotoUrls(photoQuery);
    };
    const tasks = [
      resolvePhotoUrls()
        .then(async (urls) => {
          if (!urls.length) return;
          let first = urls[0]!;
          if (mediaType) {
            // 补图前移：首图落地本机资产（内容寻址、immutable 盘存）再返回——
            // 页面补图拿到的是 /travel/media/assets 本地路径而非任意外站图床直链，
            // 弱网也能秒出；顺手种进媒体库，后续行程装配/读取零抓取。
            // 下载失败时 localizeAndAttach 保留外链兜底，行为与从前一致。
            try {
              const localized = await travelMediaStore.localizeAndAttach(
                mediaType,
                name,
                urls.slice(0, 1),
                coords,
                undefined,
                dest || undefined,
              );
              first = localized[0] ?? travelMediaStore.imageUrls(mediaType, name, undefined, dest || undefined)[0] ?? first;
            } catch {
              /* 本地化失败 → 保持外链，与从前一致 */
            }
          }
          result.photos = [first, ...urls.slice(1)].map((full) => ({ thumb: full, full }));
        })
        .catch((e: unknown) => {
          errors.push(`photos: ${e instanceof Error ? e.message : e}`);
        }),
      !photosOnly && Number.isFinite(lat) && Number.isFinite(lng)
        ? fetchOsmContact(name, lat, lng)
            .then((contact) => {
              result.contact = contact;
            })
            .catch((e: unknown) => {
              errors.push(`osm: ${e instanceof Error ? e.message : e}`);
            })
        : Promise.resolve(),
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
