/**
 * 地点解析与校验（纯函数，可单测）
 *
 * 定位：把「一个地名到底指哪里」和「一条 POI 是否真的属于这个目的地」从
 * 服务层的 if/else 里抽出来，成为所有 POI 数据源（高德/未来任何接入源）
 * 共用的契约。原则：
 *   - 名称对不上 → 不是同一个地方，直接淘汰，不做模糊猜测；
 *   - 同名/歧义 → 按行政级别、分类可信度、城市一致性打分，分高者胜；
 *   - 城市对不上 / 距离离谱 → 判定为脏数据，丢弃（宁缺毋滥）；
 *   - 信息缺失不等于错误：缺 city/坐标时放行，只有明确冲突才淘汰。
 *
 * 坐标系：本模块不关心坐标系，调用方必须传入同一坐标系的点（本项目约定
 * 内部一律 WGS-84，仅在调用高德接口时临时转 GCJ-02）。
 */

import { haversineMeters } from '../../services/geo-utils.js';

/** 高德 POI / geocode 候选中本模块消费的字段 */
export interface PlaceCandidateLike {
  name?: string;
  /** "lng,lat"（仅高德候选有；本模块只用 name/type/city） */
  location?: string;
  type?: string;
  cityname?: string;
  adname?: string;
  adcode?: string;
  /** 高德 geocode 的行政级别（国家/省/市/区县/开发区/乡镇/村庄…） */
  level?: string;
}

export interface PlaceQueryOptions {
  /** 期望城市（高德 cityname 形态，如「上海市」「大理白族自治州」） */
  expectedCity?: string;
}

export interface PoiPlacementContext {
  /** 期望城市；凭 POI 自带的城市字段判断，缺失时不误伤 */
  city?: string;
  /** 目的地中心（与 POI 同坐标系） */
  center?: { latitude: number; longitude: number };
  /** 距中心最大半径（km）：只用于识别「city 参数失效返回全国结果」这类明显错误 */
  maxDistanceKm?: number;
}

/**
 * 地名归一化：「外滩附近」→「外滩」，「 西湖 周边 」→「西湖」。
 * 范围后缀只表达搜索范围，不参与地名解析；带着它做地理编码/城市提取，
 * 高德会把整串当城市名（无效），进而忽略 city 参数返回全国 POI。
 */
export function normalizePlaceQuery(raw: string): string {
  return raw
    .replace(/\u3000/g, ' ')
    .trim()
    .replace(/(?:附近|周边|一带|旁边|边上|周围|区域|商圈|市中心|市区)$/g, '')
    .replace(/^[（([【\s]+|[）)\]】\s]+$/g, '')
    .trim();
}

/** 去行政后缀，用于城市名比较（上海市≈上海，大理白族自治州≈大理） */
function stripAdminSuffix(name: string): string {
  return name
    .trim()
    .replace(/(?:特别行政区|维吾尔自治区|壮族自治区|回族自治区|自治区|自治州|自治县|地区|盟|省|市|区|县|旗)$/g, '')
    .trim();
}

/**
 * 城市名是否指向同一城市。
 * 保守判定：去掉行政后缀后相等或互相包含即视为一致；任一为空则放行
 * （信息缺失不能当成「错误」来淘汰真实数据）。
 */
export function cityNamesCompatible(a?: string, b?: string): boolean {
  const x = stripAdminSuffix(a ?? '');
  const y = stripAdminSuffix(b ?? '');
  if (!x || !y) return true;
  return x === y || x.includes(y) || y.includes(x);
}

/** 是否「地标类」POI 分类（风景名胜/旅游景点/博物馆）：地理编码的权威锚点只认这三类 */
export function isLandmarkPoiType(type: string | undefined): boolean {
  return /风景名胜|旅游景点|博物馆/.test(type ?? '');
}

/** 站点/机场不是地标：同名时不能拿它当城市中心 */
const TRANSPORT_TYPE_RE = /交通设施服务|机场|火车站|港口|长途汽车站/;

/**
 * 候选打分（越高越可信）。名称对不上直接 -Infinity：
 * 「外滩」不能因为高德返回了「外滩新村」就采纳它。
 */
export function scorePlaceCandidate(
  query: string,
  cand: PlaceCandidateLike,
  opts: PlaceQueryOptions = {},
): number {
  const q = normalizePlaceQuery(query);
  const name = (cand.name ?? '').trim();
  if (!q || !name) return -Infinity;

  let score = 0;
  if (name === q) score += 100;
  else if (name.startsWith(q)) score += 60;
  else if (name.includes(q) || q.includes(name)) score += 35;
  else return -Infinity;

  if (isLandmarkPoiType(cand.type)) score += 40;
  if (TRANSPORT_TYPE_RE.test(cand.type ?? '')) score -= 60;
  // 有明确城市归属的候选更像「真地名」，同名村庄往往也有，权重给得很轻
  if (cand.cityname) score += 5;

  if (opts.expectedCity) {
    if (cityNamesCompatible(cand.cityname, opts.expectedCity)) score += 25;
    else score -= 80;
  }
  return score;
}

/** 候选排序后取最高分（同分保持数据源原始顺序：高德本身按权重排序） */
export function pickBestPlaceCandidate<T extends PlaceCandidateLike>(
  query: string,
  candidates: T[],
  opts: PlaceQueryOptions = {},
): { candidate: T; score: number } | null {
  let best: { candidate: T; score: number } | null = null;
  for (const candidate of candidates) {
    const score = scorePlaceCandidate(query, candidate, opts);
    if (!Number.isFinite(score)) continue;
    if (!best || score > best.score) best = { candidate, score };
  }
  return best;
}

/**
 * POI 落位校验：名称可信 + 城市一致 + 距离在合理范围内。
 * 只淘汰「明确冲突」的条目；缺失城市/坐标时放行，避免误杀真实数据。
 */
export function validatePoiPlacement(
  poi: { name?: string; city?: string; latitude: number; longitude: number },
  ctx: PoiPlacementContext,
): { ok: boolean; reason?: string } {
  if (!(poi.name ?? '').trim()) return { ok: false, reason: 'empty-name' };

  if (ctx.city && poi.city && !cityNamesCompatible(poi.city, ctx.city)) {
    return { ok: false, reason: `city-mismatch(${poi.city}≠${ctx.city})` };
  }

  if (
    ctx.center &&
    Number.isFinite(ctx.maxDistanceKm) &&
    Number.isFinite(poi.latitude) &&
    Number.isFinite(poi.longitude)
  ) {
    const meters = haversineMeters(
      { latitude: ctx.center.latitude, longitude: ctx.center.longitude },
      { latitude: poi.latitude, longitude: poi.longitude },
    );
    const maxMeters = (ctx.maxDistanceKm as number) * 1000;
    if (meters > maxMeters) {
      return { ok: false, reason: `out-of-range(${Math.round(meters / 1000)}km>${ctx.maxDistanceKm}km)` };
    }
  }

  return { ok: true };
}
