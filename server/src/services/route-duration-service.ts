/**
 * 路程估时服务：
 *   目的地文本 × 起点（坐标或文本）→ 高德地理编码 → 高德路径规划（驾车含实时
 *   路况时长 / 步行按真实步速）→ { durationMin, distanceKm, source }；
 *   无 Key / 失败自动降级 OSRM（调用方注入 computeRoute 形状的兜底函数）。
 *
 * 2026-11-05 升级为「对话可问的通用能力」：
 *   - `estimateTravelTime` 统一入口：起点可缺省（上层按用户实时定位补齐）、
 *     交通方式 auto/walking/driving 自选（auto ≤1.5km 走步行，避免 1km 判成
 *     开车 3 分钟）、坐标顺序自适应（高德要「经度,纬度」，而 clock 工具吐的是
 *     latitude/longitude，LLM 原样填进来会静默算错）。
 *   - `estimateDriveMinutes` 保留为驾车语义的薄包装（日程出发提醒在用），
 *     起点坐标统一按客户端 GPS（WGS-84）→ GCJ-02 转换后送高德。
 *
 * AMAP_WEB_KEY 每次调用时读取（不走模块级常量），运行时 applyPass 类 env
 * 热下发与测试注入无需重载模块。
 */
import { wgs84ToGcj02 } from "./reverse-geocode-service.js";
import { gcj02ToWgs84 } from "../skills/travel-planning/coord-transform.js";
import { isInChinaGcjZone } from "./china-gcj-zone.js";

const AMAP_GEO_BASE = "https://restapi.amap.com/v3/geocode/geo";
const AMAP_DRIVING_BASE = "https://restapi.amap.com/v3/direction/driving";
const AMAP_WALKING_BASE = "https://restapi.amap.com/v3/direction/walking";
const AMAP_BICYCLING_BASE = "https://restapi.amap.com/v4/direction/bicycling";
const AMAP_TIMEOUT_MS = 8_000;

export type RouteEstimateSource = "amap" | "osrm";

export type RouteEstimate = {
  durationMin: number;
  distanceKm: number;
  source: RouteEstimateSource;
};

export type GeoPoint = { latitude: number; longitude: number };
export type TravelMode = "walking" | "driving";
/** auto = 按直线距离自动选步行/驾车 */
export type TravelModeHint = "auto" | TravelMode;
/** 坐标来源坐标系：客户端 GPS 是 WGS-84，高德要 GCJ-02 */
export type CoordSystem = "wgs84" | "gcj02";

/**
 * 超过该时长（分钟）的路程视为跨城长途，超出「出发预留」策略的适用域 → 回退静态表。
 * 注意：只用于出发预留策略，不能拿来拒绝路线估算本身（跨城长途是合法路线）。
 */
export const MAX_ROUTE_MINUTES = 480;

/** auto 模式的步行阈值（与行程编排 amapTransport 同口径） */
export const WALK_MAX_KM = 1.5;

// 高德只懂国内（GCJ-02）。用经纬度取值范围判别顺序：经度 70~180 / 纬度 0~60
// 两个区间不相交，所以「哪个数是经度」在国境内是确定的，无需调用方声明顺序。
const LNG_MIN = 70;
const LNG_MAX = 180;
const LAT_MIN = 0;
const LAT_MAX = 60;

function inRange(v: number, lo: number, hi: number): boolean {
  return Number.isFinite(v) && v >= lo && v <= hi;
}

function parseAmapLocation(raw: string): GeoPoint | null {
  const parts = raw.split(",").map((s) => Number(s.trim()));
  if (parts.length !== 2 || !parts.every((n) => Number.isFinite(n))) return null;
  return { longitude: parts[0]!, latitude: parts[1]! };
}

/** WGS-84 点 → 高德「经度,纬度」串（GCJ-02 六位小数） */
function gcjStringOf(latitude: number, longitude: number): string {
  const g = wgs84ToGcj02(latitude, longitude);
  return `${g.longitude.toFixed(6)},${g.latitude.toFixed(6)}`;
}

/**
 * 坐标串归一成高德要的「经度,纬度」。
 * 「39.9,116.4」（纬度,经度）会被自动纠正为「116.4,39.9」——LLM 把
 * clock.get_user_location 返回的 latitude,longitude 直接当入参是高频写法，
 * 旧实现按 lng,lat 解释会静默落到另一个点（不报错，只是结果错）。
 * 返回 null 表示不是坐标串（按地名处理）。
 */
export function normalizeAmapLocation(raw: string): string | null {
  const parts = raw.split(",").map((s) => Number(s.trim()));
  if (parts.length !== 2 || !parts.every((n) => Number.isFinite(n))) return null;
  const [a, b] = parts as [number, number];
  const aIsLng = inRange(a, LNG_MIN, LNG_MAX);
  const aIsLat = inRange(a, LAT_MIN, LAT_MAX);
  const bIsLng = inRange(b, LNG_MIN, LNG_MAX);
  const bIsLat = inRange(b, LAT_MIN, LAT_MAX);
  if (!aIsLng && !aIsLat && !bIsLng && !bIsLat) return null;
  // 明确的「纬度,经度」→ 换回「经度,纬度」
  if (aIsLat && bIsLng) return `${b},${a}`;
  return `${a},${b}`;
}

function pointToAmapLocation(point: GeoPoint, coordSystem: CoordSystem): string {
  const p = coordSystem === "wgs84" ? wgs84ToGcj02(point.latitude, point.longitude) : point;
  return `${p.longitude.toFixed(6)},${p.latitude.toFixed(6)}`;
}

/** 两点直线距离（km，haversine） */
export function haversineKm(a: GeoPoint, b: GeoPoint): number {
  const R = 6371;
  const dLat = ((b.latitude - a.latitude) * Math.PI) / 180;
  const dLon = ((b.longitude - a.longitude) * Math.PI) / 180;
  const lat1 = (a.latitude * Math.PI) / 180;
  const lat2 = (b.latitude * Math.PI) / 180;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** 高德地理编码原始命中（location 为 GCJ-02「经度,纬度」；level 为省/市/区县/乡镇/兴趣点…） */
type AmapGeocodeHit = {
  location: string;
  level?: string;
  formattedAddress?: string;
};

async function amapGeocodeHit(address: string, city?: string): Promise<AmapGeocodeHit | null> {
  const key = process.env.AMAP_WEB_KEY || "";
  if (!key) return null;
  const params = new URLSearchParams({ key, address });
  if (city) params.set("city", city);
  try {
    const res = await fetch(`${AMAP_GEO_BASE}?${params}`, { signal: AbortSignal.timeout(AMAP_TIMEOUT_MS) });
    const json = (await res.json()) as {
      status?: string;
      geocodes?: Array<{ location?: string; level?: string; formatted_address?: string }>;
    };
    const g = json.status === "1" ? json.geocodes?.[0] : undefined;
    if (g?.location) {
      return {
        location: g.location,
        ...(g.level ? { level: g.level } : {}),
        ...(g.formatted_address ? { formattedAddress: g.formatted_address } : {}),
      };
    }
  } catch {
    // 降级
  }
  return null;
}

/** 高德地理编码：地名 → "lng,lat"（GCJ-02；失败返回 null） */
export async function amapGeocode(address: string, city?: string): Promise<string | null> {
  return (await amapGeocodeHit(address, city))?.location ?? null;
}

// ═══════════════════════════════════════════════════════════════════
// 目的地解析（2026-12-15 按主流地图规则重做）
//
// 真机事故：用户说「导航去街心花园」（人在兴义），旧实现只调 amapGeocode——
// 高德地理编码对纯 POI 名会解析成「四川省宜宾市长宁县街心花园」（乡镇级），
// 直接导到外省。实测带 location + sortrule=distance 的 place/text 第一条正是
// 兴义市街心花园；而「重庆」这类城市名又必须走地理编码（POI 搜出的会是
// 「重庆酸辣粉」这类店）。
//
// 主流地图（高德/百度/Google Maps 搜索框）的规则：
//   1. 行政区/城市名（带省市区县等后缀，或短名探测到 geocode level 是 省/市/区县）
//      → 地理编码坐标；
//   2. 其余按 POI 搜：带参考点（用户定位/起点）location 偏置按距离排序，
//      完全同名优先、同档取最近（本地同名 POI 取最近那一个）；
//   3. 本地偏置没有强匹配（或候选在 120km 外）→ 无偏置相关性搜索取知名地标；
//   4. 仍无 → 带偏置弱匹配 → 地理编码兜底（拒绝「乡镇级」误命中）。
// ═══════════════════════════════════════════════════════════════════

const AMAP_PLACE_BASE = "https://restapi.amap.com/v3/place/text";
const ADMIN_SUFFIX_RE = /(特别行政区|自治区|自治州|地区|盟|市|省|区|县|旗|镇|乡|街道)$/u;
const AMAP_ADMIN_LEVELS = new Set(["国家", "省", "市", "区县"]);
/** 短名（≤5 字）先探一次 geocode：避免「重庆」被 POI 搜成「重庆酸辣粉」 */
const ADMIN_PROBE_MAX_CHARS = 5;
/** 带定位偏置的强匹配超过该半径视为「本地没有这个 POI」，改看无偏置相关性 */
const LOCAL_BIAS_MAX_KM = 120;

export type AmapResolvedPlace = {
  /** WGS-84（内部链路统一基准） */
  latitude: number;
  longitude: number;
  /** 真实命中的名称（POI 原名；行政区为输入本身） */
  name: string;
  /** 省市区 + 门牌地址（供给回执/卡片消歧，可空） */
  address?: string;
  source: "poi" | "geocode";
  /** 与参考点（用户定位/起点）的直线距离 km */
  distanceKm?: number;
};

type AmapPoi = {
  name?: string;
  location?: string;
  pname?: string | string[];
  cityname?: string | string[];
  adname?: string | string[];
  address?: string | string[];
};

function amapFirst(v: string | string[] | undefined): string {
  return (Array.isArray(v) ? (v[0] ?? "") : (v ?? "")).trim();
}

function normPlaceText(s: string): string {
  return s.toLowerCase().replace(/\s+/g, "");
}

/** 名称与查询词的匹配档：5 完全同名 / 4 前缀或去括号分店后缀后同名 / 3 包含 / 0 不相关 */
function placeMatchQuality(query: string, name: string): number {
  const q = normPlaceText(query);
  const n = normPlaceText(name);
  if (!q || !n) return 0;
  if (n === q) return 5;
  if (n.startsWith(q)) return 4;
  const base = n.replace(/[（(].*$/, "");
  if (base && base === q) return 4;
  if (n.includes(q)) return 3;
  return 0;
}

type PoiCandidate = { poi: AmapPoi; quality: number; nameLen: number; distanceKm?: number };

function pickBestPoi(pois: AmapPoi[], query: string, near?: GeoPoint): PoiCandidate | null {
  let best: PoiCandidate | null = null;
  for (const poi of pois) {
    const name = (poi.name ?? "").trim();
    const quality = placeMatchQuality(query, name);
    if (quality <= 0) continue;
    const loc = parseAmapLocation((poi.location ?? "").trim());
    if (!loc || !Number.isFinite(loc.latitude) || !Number.isFinite(loc.longitude)) continue;
    let distanceKm: number | undefined;
    if (near) {
      const wgs = gcj02ToWgs84(loc.latitude, loc.longitude);
      distanceKm = haversineKm(near, wgs);
    }
    const nameLen = normPlaceText(name).length;
    const cand: PoiCandidate = { poi, quality, nameLen, ...(distanceKm != null ? { distanceKm } : {}) };
    if (!best) {
      best = cand;
      continue;
    }
    if (cand.quality !== best.quality) {
      if (cand.quality > best.quality) best = cand;
      continue;
    }
    // 同档：先取「名称更短」（附加词更少=更贴近用户说的那个主 POI，避免选成
    // 「碧桂园生活服务集团…分公司」「万峰林如家民宿」这类长尾店）；同名再取更近。
    if (cand.nameLen !== best.nameLen) {
      if (cand.nameLen < best.nameLen) best = cand;
      continue;
    }
    if (cand.distanceKm != null && best.distanceKm != null && cand.distanceKm < best.distanceKm) {
      best = cand;
    }
  }
  return best;
}

async function searchAmapPois(
  keywords: string,
  opts: { near?: GeoPoint; city?: string; offset?: number },
): Promise<AmapPoi[]> {
  const key = (process.env.AMAP_WEB_KEY || "").trim();
  if (!key) return [];
  const params = new URLSearchParams({
    key,
    keywords,
    offset: String(opts.offset ?? (opts.near ? 25 : 10)),
    page: "1",
    extensions: "base",
  });
  if (opts.near) {
    const gcj = wgs84ToGcj02(opts.near.latitude, opts.near.longitude);
    params.set("location", `${gcj.longitude},${gcj.latitude}`);
    params.set("sortrule", "distance");
    // 带定位偏置时不设 city：「重庆解放碑」这类跨城名会被 city 直接滤成空
  } else if (opts.city) {
    params.set("city", opts.city);
  }
  try {
    const res = await fetch(`${AMAP_PLACE_BASE}?${params.toString()}`, {
      signal: AbortSignal.timeout(AMAP_TIMEOUT_MS),
    });
    const json = (await res.json()) as { status?: string; pois?: AmapPoi[] };
    return json.status === "1" && Array.isArray(json.pois) ? json.pois : [];
  } catch {
    return [];
  }
}

function resolvedFromPoi(cand: PoiCandidate, query: string, near?: GeoPoint): AmapResolvedPlace | null {
  const loc = parseAmapLocation((cand.poi.location ?? "").trim());
  if (!loc) return null;
  const wgs = gcj02ToWgs84(loc.latitude, loc.longitude);
  if (!Number.isFinite(wgs.latitude) || !Number.isFinite(wgs.longitude)) return null;
  const name = (cand.poi.name ?? "").trim() || query;
  const address = [
    amapFirst(cand.poi.pname),
    amapFirst(cand.poi.cityname),
    amapFirst(cand.poi.adname),
    amapFirst(cand.poi.address),
  ]
    .filter(Boolean)
    .join("");
  return {
    latitude: wgs.latitude,
    longitude: wgs.longitude,
    name,
    ...(address ? { address } : {}),
    source: "poi",
    ...(near ? { distanceKm: Math.round(haversineKm(near, wgs) * 10) / 10 } : {}),
  };
}

function resolvedFromGeocode(hit: AmapGeocodeHit, query: string, near?: GeoPoint): AmapResolvedPlace | null {
  const loc = parseAmapLocation(hit.location.trim());
  if (!loc) return null;
  const wgs = gcj02ToWgs84(loc.latitude, loc.longitude);
  if (!Number.isFinite(wgs.latitude) || !Number.isFinite(wgs.longitude)) return null;
  return {
    latitude: wgs.latitude,
    longitude: wgs.longitude,
    name: query,
    ...(hit.formattedAddress ? { address: hit.formattedAddress } : {}),
    source: "geocode",
    ...(near ? { distanceKm: Math.round(haversineKm(near, wgs) * 10) / 10 } : {}),
  };
}

/**
 * 地名 → 地点（WGS-84）。规则见上方注释：行政区走地理编码，POI 名就近同名优先。
 * 解析不到返回 null（调用方给出「换更具体地名」的可自愈提示，绝不编坐标）。
 */
export async function resolveAmapPlace(
  text: string,
  opts: { near?: GeoPoint; city?: string } = {},
): Promise<AmapResolvedPlace | null> {
  const query = (text ?? "").trim();
  if (!query) return null;
  const key = (process.env.AMAP_WEB_KEY || "").trim();
  if (!key) return null;
  const near =
    opts.near && Number.isFinite(opts.near.latitude) && Number.isFinite(opts.near.longitude)
      ? opts.near
      : undefined;
  const city = (opts.city ?? "").trim() || undefined;

  // 1) 行政区/城市名：探 geocode 的 level（省/市/区县/国家）→ 直接用行政区坐标
  let geo: AmapGeocodeHit | null = null;
  const compact = query.replace(/\s+/g, "");
  if (ADMIN_SUFFIX_RE.test(compact) || compact.length <= ADMIN_PROBE_MAX_CHARS) {
    geo = await amapGeocodeHit(query, city);
    if (geo?.level && AMAP_ADMIN_LEVELS.has(geo.level)) {
      return resolvedFromGeocode(geo, query, near);
    }
  }

  // 2) POI 搜索：带参考点偏置（同名取最近）；强匹配且不离谱远 → 采用
  let biased: PoiCandidate | null = null;
  if (near) {
    biased = pickBestPoi(await searchAmapPois(query, { near }), query, near);
    if (biased && biased.quality >= 4 && (biased.distanceKm ?? 0) <= LOCAL_BIAS_MAX_KM) {
      const hit = resolvedFromPoi(biased, query, near);
      if (hit) return hit;
    }
  }

  // 3) 无偏置相关性搜索（本地没有 → 取知名主 POI，如「解放碑」→ 解放碑步行街）
  const rel = pickBestPoi(await searchAmapPois(query, city ? { city } : {}), query);
  if (rel && rel.quality >= 4) {
    const hit = resolvedFromPoi(rel, query, near);
    if (hit) return hit;
  }

  // 4) 带偏置强匹配（超过本地半径但仍是同名）→ 弱匹配（名称包含查询词）
  if (biased && biased.quality >= 4) {
    const hit = resolvedFromPoi(biased, query, near);
    if (hit) return hit;
  }
  if (biased && biased.quality === 3) {
    const hit = resolvedFromPoi(biased, query, near);
    if (hit) return hit;
  }

  // 5) 地理编码兜底：乡镇级误命中且查询不像行政区 → 宁可判未解析，不导到外省乡镇
  if (!geo) geo = await amapGeocodeHit(query, city);
  if (geo?.location) {
    if (geo.level === "乡镇" && !ADMIN_SUFFIX_RE.test(compact)) return null;
    return resolvedFromGeocode(geo, query, near);
  }
  return null;
}

type AmapRouteMinutes = { durationMin: number; distanceKm: number } | null;

async function amapDirection(
  base: string,
  origin: string,
  destination: string,
  extra?: Record<string, string>,
): Promise<AmapRouteMinutes> {
  const key = process.env.AMAP_WEB_KEY || "";
  if (!key) return null;
  const params = new URLSearchParams({ key, origin, destination, extensions: "base", ...extra });
  try {
    const res = await fetch(`${base}?${params}`, { signal: AbortSignal.timeout(AMAP_TIMEOUT_MS) });
    const json = (await res.json()) as {
      status?: string;
      route?: { paths?: Array<{ duration?: string; distance?: string }> };
    };
    const path = json.route?.paths?.[0];
    if (json.status === "1" && path?.duration) {
      const durationMin = Math.round(Number(path.duration) / 60);
      if (!Number.isFinite(durationMin)) return null;
      return { durationMin, distanceKm: Math.round(Number(path.distance ?? 0) / 100) / 10 };
    }
  } catch {
    // 降级
  }
  return null;
}

/** 高德驾车路径规划：返回 {durationMin, distanceKm}（含实时路况时长估算） */
export async function amapDrivingRoute(
  origin: string,
  destination: string,
): Promise<AmapRouteMinutes> {
  return amapDirection(AMAP_DRIVING_BASE, origin, destination, { strategy: "2" });
}

/** 高德步行路径规划：市内短驳用步行才不会被驾车估时压低（1km 开车 3 分、走路 15 分） */
export async function amapWalkingRoute(
  origin: string,
  destination: string,
): Promise<AmapRouteMinutes> {
  return amapDirection(AMAP_WALKING_BASE, origin, destination);
}

// ═══════════════════════════════════════════════════════════════════
// 真实路网几何（高德路径规划折线）
//
// 地图上的路线必须是真实道路几何，不能用两个 POI 直接连线。国内有
// AMAP_WEB_KEY 时优先走高德（driving / walking / bicycling），拿真实
// 折线并统一转回 WGS-84 供 MapLibre（OSM 底图）绘制；境外/无 key/失败
// 由调用方回落 OSRM。高德只覆盖中国大陆，边界外直接返回 null。
// ═══════════════════════════════════════════════════════════════════

export type RouteGeometryMode = "walk" | "bike" | "drive";

/** 高德逐段引导（真实转向/道路/段长，页内导航顶部引导用） */
export type AmapRouteStep = {
  instruction: string;
  road: string;
  action: string;
  assistant: string;
  distanceM: number;
};

export type AmapRouteGeometry = {
  distanceKm: number;
  durationMin: number;
  /** 真实路网折线，WGS-84 [lng, lat] */
  coordinates: Array<[number, number]>;
  /** 高德逐段引导；接口未给或字段缺失时为空数组（页面降级为「沿路线前行」） */
  steps: AmapRouteStep[];
  /** 该方案红绿灯总数（高德 path 级 traffic_lights，仅驾车 extensions=all 返回）；未知为 undefined */
  trafficLights?: number;
};

type RawAmapStep = {
  instruction?: string;
  road?: string;
  action?: string;
  assistant_action?: string;
  distance?: number | string;
  duration?: number | string;
  polyline?: string;
};

/** 高德 path 级 traffic_lights → 红绿灯总数；缺失/非法返回 undefined（不伪造 0） */
function parseTrafficLights(raw: number | string | undefined): number | undefined {
  const n = Math.floor(Number(raw));
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function parseAmapSteps(rawSteps: RawAmapStep[] | undefined): AmapRouteStep[] {
  if (!Array.isArray(rawSteps)) return [];
  const out: AmapRouteStep[] = [];
  for (const s of rawSteps) {
    if (!s || typeof s !== "object") continue;
    const distanceM = Number(s.distance);
    const instruction = typeof s.instruction === "string" ? s.instruction.trim() : "";
    const road = typeof s.road === "string" ? s.road.trim() : "";
    const action = typeof s.action === "string" ? s.action.trim() : "";
    const assistant = typeof s.assistant_action === "string" ? s.assistant_action.trim() : "";
    if (!instruction && !road && !action && !(distanceM > 0)) continue;
    out.push({
      instruction,
      road,
      action,
      assistant,
      distanceM: Number.isFinite(distanceM) && distanceM > 0 ? Math.round(distanceM) : 0,
    });
  }
  return out;
}

/** 是否在中国大陆范围（与 coord-transform 的 outOfChina 同口径） */
export function isInChinaRoute(lat: number, lng: number): boolean {
  return isInChinaGcjZone(lat, lng);
}

/** 高德折线是 GCJ-02 的 "lng,lat;lng,lat"，按顺序转 WGS-84 后去重 */
function parseAmapPolylineToWgs(raw: string | undefined): Array<[number, number]> {
  if (!raw) return [];
  const out: Array<[number, number]> = [];
  for (const part of raw.split(";")) {
    const [lngS, latS] = part.split(",");
    const lng = Number(lngS);
    const lat = Number(latS);
    if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
    const wgs = gcj02ToWgs84(lat, lng);
    const prev = out[out.length - 1];
    if (prev && Math.abs(prev[0] - wgs.longitude) < 1e-7 && Math.abs(prev[1] - wgs.latitude) < 1e-7) {
      continue;
    }
    out.push([wgs.longitude, wgs.latitude]);
  }
  return out;
}

/**
 * 高德真实路网几何：起终点（WGS-84）→ GCJ-02 请求高德 → 折线转回 WGS-84。
 * 无 key / 境外 / 无路由 / 失败一律返回 null，绝不编造几何。
 */
export async function amapRouteGeometry(
  from: GeoPoint,
  to: GeoPoint,
  mode: RouteGeometryMode,
): Promise<AmapRouteGeometry | null> {
  const key = process.env.AMAP_WEB_KEY || "";
  if (!key) return null;
  if (!isInChinaRoute(from.latitude, from.longitude) || !isInChinaRoute(to.latitude, to.longitude)) {
    return null;
  }
  const origin = pointToAmapLocation(from, "wgs84");
  const destination = pointToAmapLocation(to, "wgs84");

  try {
    if (mode === "bike") {
      // 高德骑行是 v4 接口，响应体在 data.paths[] 下
      const params = new URLSearchParams({ key, origin, destination });
      const res = await fetch(`${AMAP_BICYCLING_BASE}?${params}`, {
        signal: AbortSignal.timeout(AMAP_TIMEOUT_MS),
      });
      const json = (await res.json()) as {
        errcode?: number;
        data?: {
          paths?: Array<{
            distance?: number;
            duration?: number;
            steps?: RawAmapStep[];
          }>;
        };
      };
      const path = json.data?.paths?.[0];
      if (json.errcode !== 0 || !path) return null;
      const coordinates = (path.steps ?? []).flatMap((s) => parseAmapPolylineToWgs(s.polyline));
      if (coordinates.length < 2) return null;
      return {
        distanceKm: Math.round(((path.distance ?? 0) / 1000) * 10) / 10,
        durationMin: Math.max(1, Math.round((path.duration ?? 0) / 60)),
        coordinates,
        steps: parseAmapSteps(path.steps),
      };
    }

    const base = mode === "walk" ? AMAP_WALKING_BASE : AMAP_DRIVING_BASE;
    const isDrive = mode === "drive";
    const params = new URLSearchParams({
      key,
      origin,
      destination,
      // 驾车必须 all：红绿灯总数 traffic_lights 与完整转向动作仅 all 返回，
      // 页内导航要用它做「途经 N 个红绿灯」提示。步行接口无此字段，沿用 base。
      extensions: isDrive ? "all" : "base",
      ...(isDrive ? { strategy: "2" } : {}),
    });
    const res = await fetch(`${base}?${params}`, { signal: AbortSignal.timeout(AMAP_TIMEOUT_MS) });
    const json = (await res.json()) as {
      status?: string;
      route?: {
        paths?: Array<{
          distance?: number;
          duration?: number;
          traffic_lights?: number | string;
          steps?: RawAmapStep[];
        }>;
      };
    };
    const path = json.route?.paths?.[0];
    if (json.status !== "1" || !path) return null;
    const coordinates = (path.steps ?? []).flatMap((s) => parseAmapPolylineToWgs(s.polyline));
    if (coordinates.length < 2) return null;
    const trafficLights = parseTrafficLights(path.traffic_lights);
    return {
      distanceKm: Math.round(((path.distance ?? 0) / 1000) * 10) / 10,
      durationMin: Math.max(1, Math.round((path.duration ?? 0) / 60)),
      coordinates,
      steps: parseAmapSteps(path.steps),
      ...(trafficLights != null ? { trafficLights } : {}),
    };
  } catch {
    return null;
  }
}

export type TravelEstimate = {
  durationMin: number;
  distanceKm: number;
  /** 实际采用的交通方式（amap 下由距离/入参决定；osrm 兜底恒为驾车） */
  mode: TravelMode;
  source: RouteEstimateSource;
  /** 解析到的起点/终点坐标（地理编码成功时给出，供上层复用免二次编码） */
  originPoint?: GeoPoint;
  destinationPoint?: GeoPoint;
};

export type TravelTimeInput = {
  /**
   * 起点：坐标对象（客户端定位）或地名/坐标串。
   * 缺省/空 → 返回 null，由上层（工具）按用户实时定位补齐或引导用户说明。
   */
  origin?: GeoPoint | string;
  /** origin 为坐标对象时的坐标系，缺省 wgs84（客户端 GPS）→ 转 GCJ-02 再送高德 */
  originCoordSystem?: CoordSystem;
  destination: string;
  /** 交通方式，缺省 auto：直线 ≤1.5km 步行，否则驾车（含实时路况） */
  mode?: TravelModeHint;
  /** 参考定位（WGS-84，如用户实时 GPS）：目的地 POI 就近匹配用；缺省取起点 */
  originRef?: GeoPoint;
  /** 高德不可用时的兜底（通常传 travel-planning-service.computeRoute） */
  osrmFallback?: (
    from: GeoPoint | string,
    to: string,
  ) => Promise<{ durationMin: number; distanceKm: number } | null>;
};

/**
 * 通用估时主入口：起点 × 目的地 → {交通方式, 耗时, 距离, 来源, 坐标}。
 * 高德优先（含实时路况/真实步速）→ 调用方给的 OSRM 兜底 → null。
 * 任何一步失败返回 null，绝不抛异常（路线失败不阻塞主链路）。
 */
export async function estimateTravelTime(input: TravelTimeInput): Promise<TravelEstimate | null> {
  const destText = (input.destination ?? "").trim();
  if (!destText) return null;
  const hint: TravelModeHint = input.mode ?? "auto";

  // 起点归一：对象坐标 → 高德串；数字串 → 顺序纠正；其余地名待编码
  let originGeoIn: string | null = null;
  let originText: string | null = null;
  let originPoint: GeoPoint | undefined;

  if (input.origin && typeof input.origin === "object") {
    const { latitude, longitude } = input.origin;
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
    originPoint = { latitude, longitude };
    originGeoIn = pointToAmapLocation({ latitude, longitude }, input.originCoordSystem ?? "wgs84");
  } else if (typeof input.origin === "string" && input.origin.trim()) {
    const raw = input.origin.trim();
    const normalized = normalizeAmapLocation(raw);
    if (normalized) {
      originGeoIn = normalized;
      originPoint = parseAmapLocation(normalized) ?? undefined;
    } else {
      originText = raw;
    }
  }
  if (!originGeoIn && !originText) return null;

  try {
    // 起点：坐标直接可用；地名优先走统一解析（行政区 geocode / POI 就近同名），失败退回地理编码
    let originGeo: string | null = originGeoIn;
    if (!originGeo && originText) {
      const r = await resolveAmapPlace(originText, {});
      originGeo = r ? gcjStringOf(r.latitude, r.longitude) : await amapGeocode(originText);
    }
    // 参考点（用于目的地就近偏置）：显式起点坐标(WGS) → 原点 geocode(WGS) → 用户实时定位
    let nearPoint: GeoPoint | undefined = originPoint;
    if (!nearPoint && originGeo) {
      const p = parseAmapLocation(originGeo);
      if (p) {
        const w = gcj02ToWgs84(p.latitude, p.longitude);
        nearPoint = { latitude: w.latitude, longitude: w.longitude };
      }
    }
    if (!nearPoint && input.originRef) nearPoint = input.originRef;

    // 目的地：按主流规则（2026-12-15）——带参考点偏置的 POI 搜索，同名取最近；
    // 旧实现只用 amapGeocode，「街心花园」会落到四川宜宾乡镇。
    const destResolved = await resolveAmapPlace(destText, nearPoint ? { near: nearPoint } : {});
    const destGeo = destResolved ? gcjStringOf(destResolved.latitude, destResolved.longitude) : await amapGeocode(destText);
    const destPoint = destGeo ? (parseAmapLocation(destGeo) ?? undefined) : undefined;

    if (originGeo && destGeo) {
      const fromPoint = parseAmapLocation(originGeo) ?? originPoint;
      const mode: TravelMode =
        hint === "auto"
          ? fromPoint && destPoint && haversineKm(fromPoint, destPoint) <= WALK_MAX_KM
            ? "walking"
            : "driving"
          : hint;
      const r =
        mode === "walking"
          ? await amapWalkingRoute(originGeo, destGeo)
          : await amapDrivingRoute(originGeo, destGeo);
      if (r && Number.isFinite(r.durationMin) && r.durationMin > 0) {
        return {
          durationMin: r.durationMin,
          distanceKm: r.distanceKm,
          mode,
          source: "amap",
          ...(fromPoint ? { originPoint: fromPoint } : {}),
          ...(destPoint ? { destinationPoint: destPoint } : {}),
        };
      }
    }

    if (input.osrmFallback) {
      const from: GeoPoint | string = originPoint ?? originText!;
      const r = await input.osrmFallback(from, destText);
      if (r && typeof r.durationMin === "number" && Number.isFinite(r.durationMin) && r.durationMin > 0) {
        return {
          durationMin: Math.round(r.durationMin),
          distanceKm: Math.round((Number(r.distanceKm) || 0) * 10) / 10,
          // OSRM 公开节点只有驾车 profile：入参没指定步行时如实标驾车
          mode: hint === "walking" ? "walking" : "driving",
          source: "osrm",
        };
      }
    }
  } catch {
    // 路线失败 → 上层回退静态表/反问
  }
  return null;
}

export type DriveEstimateInput = {
  /** 目的地文本（日程 location 线索，如「首都机场T3」「杭州君悦酒店」） */
  destinationText: string;
  /** 起点坐标（用户实时/最近位置 WGS-84，优先于起点文本） */
  origin?: { latitude: number; longitude: number };
  /** 起点文本（无坐标时地理编码） */
  originText?: string;
  /** OSRM 兜底（如 travel-planning-service.computeRoute），高德不可用时走 */
  osrmFallback?: (
    from: string | { latitude: number; longitude: number },
    to: string | { latitude: number; longitude: number },
  ) => Promise<{ durationMin: number; distanceKm: number } | null>;
};

/**
 * 驾车语义包装（日程出发提醒在用）：只换因子来源，不改调用方决策结构。
 * 起点坐标按客户端 GPS（WGS-84）处理，送高德前转 GCJ-02。
 */
export async function estimateDriveMinutes(input: DriveEstimateInput): Promise<RouteEstimate | null> {
  const dest = (input.destinationText ?? "").trim();
  if (!dest) return null;
  const origin = input.origin ?? ((input.originText ?? "").trim() || undefined);
  if (!origin) return null;

  const est = await estimateTravelTime({
    origin,
    originCoordSystem: "wgs84",
    destination: dest,
    mode: "driving",
    osrmFallback: input.osrmFallback,
  });
  if (!est) return null;
  return { durationMin: est.durationMin, distanceKm: est.distanceKm, source: est.source };
}
