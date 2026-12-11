/**
 * Wikidata POI 实时发现（国际目的地免 key 源）。
 *
 * 为什么走 QLever：WDQS（query.wikidata.org）在中国大陆/阿里云 ECS 上 TLS
 * 握手被阻断（2026-12-10 实测：TCP 可达、Client Hello 后超时），线上调用
 * Wikidata 必然失败；QLever 的 Wikidata 索引（弗莱堡大学）从同一台 ECS
 * 实测可达（几十毫秒返回），且支持 geof:latitude / geof:longitude 过滤，
 * 数据同为 Wikidata 真值——因此默认端点切到 QLever，WDQS 仅作端点覆盖选项。
 *
 * 取数口径（2026-12-10 起全品类）：
 *   - 景点：P31/P279* 旅游吸引物白名单 + sitelinks >= 3（过滤孤儿条目）
 *   - 酒店 Q27686 / 餐厅 Q11707 / 咖啡 Q30022：不设收录门槛（马尔代夫 40
 *     家酒店里只有 2 家有跨语言链接，设门槛会把真实酒店全滤掉）
 *   - 按 sitelinks 降序 = 知名度代理；坐标先做经纬度包围盒过滤，再用
 *     haversine 精确裁到半径内
 *   - 缺标签（Qxxxxx）丢弃；同 QID 多坐标/多语言行去重
 *
 * 局限：覆盖不均（马尔代夫餐厅/咖啡为 0，酒店内餐厅通常不单独收录）；无评分。
 *
 * 端点可用 WIKIDATA_SPARQL_ENDPOINT 覆盖（默认 QLever）。
 */

import { haversineMeters } from '../../services/geo-utils.js';
import type { RawPOI } from './poi-cache-manager.js';

const DEFAULT_SPARQL_ENDPOINT = 'https://qlever.cs.uni-freiburg.de/api/wikidata';
const SPARQL_ENDPOINT = (process.env.WIKIDATA_SPARQL_ENDPOINT || '').trim() || DEFAULT_SPARQL_ENDPOINT;
const SPARQL_TIMEOUT_MS = 15_000;
const SPARQL_ATTEMPTS = 2;
const SPARQL_RETRY_DELAY_MS = 1_000;
const USER_AGENT = 'TravelPlanner3D/1.0 (Educational Project; contact: dev@example.com)';

const PREFIXES = `
PREFIX wd: <http://www.wikidata.org/entity/>
PREFIX wdt: <http://www.wikidata.org/prop/direct/>
PREFIX rdfs: <http://www.w3.org/2000/01/rdf-schema#>
PREFIX geo: <http://www.opengis.net/ont/geosparql#>
PREFIX geof: <http://www.opengis.net/def/function/geosparql/>
PREFIX wikibase: <http://wikiba.se/ontology#>`;

/** 实例类白名单（P31/P279* 子类闭包）：只收旅游吸引物，不收居民区/基础设施 */
const ATTRACTION_CLASSES = [
  'wd:Q570116', // tourist attraction
  'wd:Q33506', // museum
  'wd:Q44539', // temple（子类含 Hindu/Buddhist temple）
  'wd:Q23413', // castle
  'wd:Q16560', // palace
  'wd:Q4989906', // monument
  'wd:Q40080', // beach
  'wd:Q34038', // waterfall
  'wd:Q22698', // park
  'wd:Q46169', // national park
  'wd:Q167346', // botanical garden
  'wd:Q43501', // zoo
  'wd:Q15327', // aquarium
  'wd:Q217599', // theme park
  'wd:Q483062', // water park
  'wd:Q839954', // archaeological site
  'wd:Q131681', // hot spring
  'wd:Q174782', // shopping mall（旅游区商业地标）
];

export type WikidataPoiKind = 'attraction' | 'hotel' | 'restaurant' | 'cafe';

const KIND_CLASSES: Record<WikidataPoiKind, string[]> = {
  attraction: ATTRACTION_CLASSES,
  hotel: ['wd:Q27686'], // hotel（P279* 覆盖 resort/hostel/motel/guest house 等子类）
  restaurant: ['wd:Q11707'], // restaurant（子类含 fast food 等）
  cafe: ['wd:Q30022'], // café / coffeehouse
};

const KIND_LABELS: Record<WikidataPoiKind, string> = {
  attraction: '景点',
  hotel: '酒店',
  restaurant: '餐厅',
  cafe: '咖啡',
};

/** 景点设词条门槛；酒店/餐厅/咖啡不设（真实小商户通常没有跨语言链接） */
function minSitelinksFor(kind: WikidataPoiKind): number {
  return kind === 'attraction' ? 3 : 0;
}

/** 经纬度包围盒（按半径外扩 10%，最终由 haversine 精确裁剪） */
function bbox(
  lat: number,
  lon: number,
  radiusKm: number,
): { latMin: number; latMax: number; lonMin: number; lonMax: number } {
  const pad = 1.1;
  const latDelta = (radiusKm / 111.32) * pad;
  const cos = Math.max(Math.cos((lat * Math.PI) / 180), 0.1);
  const lonDelta = (radiusKm / (111.32 * cos)) * pad;
  return {
    latMin: lat - latDelta,
    latMax: lat + latDelta,
    lonMin: lon - lonDelta,
    lonMax: lon + lonDelta,
  };
}

function buildAroundQuery(
  kind: WikidataPoiKind,
  lat: number,
  lon: number,
  radiusKm: number,
  limit: number,
): string {
  const classUnion = KIND_CLASSES[kind]
    .map((c) => `{ ?item wdt:P31/wdt:P279* ${c} }`)
    .join(' union ');
  const box = bbox(lat, lon, radiusKm);
  const minSitelinks = minSitelinksFor(kind);
  const sitelinksClause =
    minSitelinks > 0
      ? `?item wikibase:sitelinks ?s .\n  FILTER(?s >= ${minSitelinks})`
      : `OPTIONAL { ?item wikibase:sitelinks ?s . }`;
  return `${PREFIXES}
SELECT ?item ?label ?en ?coord ?s WHERE {
  ?item wdt:P625 ?coord .
  FILTER(geof:latitude(?coord) >= ${box.latMin.toFixed(6)} && geof:latitude(?coord) <= ${box.latMax.toFixed(6)})
  FILTER(geof:longitude(?coord) >= ${box.lonMin.toFixed(6)} && geof:longitude(?coord) <= ${box.lonMax.toFixed(6)})
  ${classUnion}
  ${sitelinksClause}
  OPTIONAL { ?item rdfs:label ?zh . FILTER(lang(?zh) = "zh") }
  OPTIONAL { ?item rdfs:label ?en . FILTER(lang(?en) = "en") }
  BIND(COALESCE(?zh, ?en) AS ?label)
  FILTER(BOUND(?label))
}
ORDER BY DESC(?s)
LIMIT ${limit}`;
}

/** 按类目搜索国际 POI（景点/酒店/餐厅/咖啡），返回 WGS-84 真实地点 */
export async function searchWikidataPois(
  center: { latitude: number; longitude: number },
  kind: WikidataPoiKind,
  radiusKm = 25,
  limit = 30,
): Promise<RawPOI[]> {
  const query = buildAroundQuery(
    kind,
    center.latitude,
    center.longitude,
    radiusKm,
    Math.min(limit * 3, 120),
  );
  let lastErr = '';
  for (let attempt = 1; attempt <= SPARQL_ATTEMPTS; attempt++) {
    const t0 = Date.now();
    try {
      const res = await fetch(`${SPARQL_ENDPOINT}?format=json&query=${encodeURIComponent(query)}`, {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/sparql-results+json' },
        signal: AbortSignal.timeout(SPARQL_TIMEOUT_MS),
      });
      if (!res.ok) {
        lastErr = `HTTP ${res.status}`;
        console.warn(`[Wikidata] ${KIND_LABELS[kind]} HTTP ${res.status}（第 ${attempt} 次尝试）`);
      } else {
        const pois = parseWikidataResponse(await res.json(), center, radiusKm, limit, kind);
        console.log(
          `[Wikidata] ${KIND_LABELS[kind]}搜到 ${pois.length} 个 (r=${radiusKm}km, ${Date.now() - t0}ms${attempt > 1 ? ', 重试后' : ''})`,
        );
        return pois;
      }
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
      console.warn(`[Wikidata] ${KIND_LABELS[kind]}请求失败（第 ${attempt} 次）: ${lastErr}`);
    }
    if (attempt < SPARQL_ATTEMPTS) await new Promise((r) => setTimeout(r, SPARQL_RETRY_DELAY_MS));
  }
  console.warn(`[Wikidata] ${KIND_LABELS[kind]}重试 ${SPARQL_ATTEMPTS} 次后仍失败: ${lastErr}`);
  return [];
}

/** 兼容旧调用：仅景点 */
export async function searchWikidataAttractions(
  center: { latitude: number; longitude: number },
  radiusKm = 25,
  limit = 30,
): Promise<RawPOI[]> {
  return searchWikidataPois(center, 'attraction', radiusKm, limit);
}

function hasCjk(s: string): boolean {
  return /[\u3400-\u9fff]/.test(s);
}

function parseWikidataResponse(
  json: { results?: { bindings?: Array<Record<string, { value?: string }>> } },
  center: { latitude: number; longitude: number },
  radiusKm: number,
  limit: number,
  kind: WikidataPoiKind,
): RawPOI[] {
  const rows = json.results?.bindings ?? [];
  const byQid = new Map<string, { name: string; nameEn?: string; lat: number; lon: number }>();
  const maxMeters = radiusKm * 1000 + 50;
  for (const row of rows) {
    // QLever 返回 coord 形如 "POINT(73.52 4.22)"；WDQS 为 "Point(...)"，两者兼容
    const m = /Point\(\s*([-\d.]+)\s+([-\d.]+)\s*\)/i.exec(row.coord?.value ?? '');
    if (!m) continue;
    const lon = parseFloat(m[1]!);
    const lat = parseFloat(m[2]!);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    if (haversineMeters(center, { latitude: lat, longitude: lon }) > maxMeters) continue;
    const qid = (row.item?.value ?? '').split('/').pop() ?? '';
    if (!qid || byQid.has(qid)) continue;
    const label = (row.label?.value ?? row.itemLabel?.value ?? '').trim();
    // 缺标签条目（label 回落为 QID 形态）对行程毫无意义
    if (!label || /^Q\d+$/.test(label)) continue;
    const en = (row.en?.value ?? row.itemLabelEn?.value ?? '').trim();
    byQid.set(qid, {
      name: label,
      nameEn: en && en !== label && !/^Q\d+$/.test(en) ? en : undefined,
      lat,
      lon,
    });
  }

  const pois: RawPOI[] = [];
  const seenNames = new Set<string>();
  for (const [qid, hit] of byQid) {
    // 地名归一化去重：同一地点在 Wikidata 可能存在多个 QID（实测 Blanco 美术馆 ×3）
    const nameKey = hit.name.toLowerCase().replace(/\s+/g, '');
    if (seenNames.has(nameKey)) continue;
    seenNames.add(nameKey);
    pois.push({
      id: `wd-${qid}`,
      name: hit.name,
      nameEn: hit.nameEn,
      latitude: hit.lat,
      longitude: hit.lon,
      address: hit.name,
      type: kind,
      // 真实数据保证：Wikidata 无评分字段，留空绝不造分
      tags: [kind],
      raw: { source: 'wikidata-qlever', qid, kind },
    });
    if (pois.length >= limit) break;
  }
  return pois;
}

// ==================== 通用地名解析（QLever 标签索引） ====================
//
// 目的：不再靠人工扩充「目的地坐标表」来保证国外地名正确。QLever 的 Wikidata
// 标签索引支持按标签精确查询（实测「马尔代夫」@zh-cn → Q826；「巴黎」@zh →
// Q90；「巴厘岛」@zh → Q4648；「泸沽湖」@zh → Q1351120），中英文都能查，
// 且从生产 ECS 可达。坐标表从此只是毫秒级缓存，不是正确性的前提。

/** 中国及港澳台（GCJ/国内 POI 源适用范围） */
const CHINA_COUNTRY_QIDS = new Set(['Q148', 'Q8646', 'Q14773', 'Q865']);

export function isChinaCountryQid(qid: string | undefined | null): boolean {
  if (!qid) return false;
  return CHINA_COUNTRY_QIDS.has(qid);
}

export interface PlaceGazetteerHit {
  qid: string;
  name: string;
  center: { latitude: number; longitude: number };
  /** 所属国家 QID（国家实体自身即为自身） */
  countryQid?: string;
  /** 依据的 Wikidata 实体类型（城市/国家/岛屿…） */
  typeQids: string[];
  score: number;
}

const GAZETTEER_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const GAZETTEER_CACHE_MAX = 500;
const gazetteerCache = new Map<string, { ts: number; hit: PlaceGazetteerHit | null }>();

/** 行政级别/地物类型打分：国家/首都/城市/岛屿/湖泊优先，住宅/建筑降权 */
const PLACE_TYPE_SCORES: Record<string, number> = {
  Q6256: 120, // country
  Q5119: 115, // capital
  Q515: 100, // city
  Q56061: 85, // administrative territorial entity
  Q23442: 80, // island
  Q23397: 75, // lake
  Q532: 70, // village
  Q3957: 68, // town
  Q570116: 65, // tourist attraction
  Q174782: 55, // shopping mall
};
const PLACE_TYPE_PENALTIES = new Set([
  'Q17343829', // unincorporated community（美国同名小镇）
  'Q41176', // building
  'Q811979', // architectural structure
  'Q15063611', // ?
]);

function escapeSparqlLiteral(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function buildGazetteerQuery(label: string, lang: string, limit = 40): string {
  return `${PREFIXES}
SELECT ?item ?coord ?type ?country ?s WHERE {
  ?item rdfs:label "${escapeSparqlLiteral(label)}"@${lang} .
  ?item wdt:P625 ?coord .
  OPTIONAL { ?item wdt:P31 ?type . }
  OPTIONAL { ?item wdt:P17 ?country . }
  OPTIONAL { ?item wikibase:sitelinks ?s . }
}
LIMIT ${limit}`;
}

function parseGazetteerHit(
  json: { results?: { bindings?: Array<Record<string, { value?: string }>> } },
  name: string,
): PlaceGazetteerHit | null {
  const rows = json.results?.bindings ?? [];
  const byQid = new Map<
    string,
    { lat: number; lon: number; types: Set<string>; country?: string; sitelinks: number }
  >();
  for (const row of rows) {
    const m = /Point\(\s*([-\d.]+)\s+([-\d.]+)\s*\)/i.exec(row.coord?.value ?? '');
    if (!m) continue;
    const lon = parseFloat(m[1]!);
    const lat = parseFloat(m[2]!);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const qid = (row.item?.value ?? '').split('/').pop() ?? '';
    if (!qid) continue;
    const hit =
      byQid.get(qid) ?? { lat, lon, types: new Set<string>(), country: undefined, sitelinks: 0 };
    const typeQid = (row.type?.value ?? '').split('/').pop();
    if (typeQid) hit.types.add(typeQid);
    const countryQid = (row.country?.value ?? '').split('/').pop();
    if (countryQid) hit.country = countryQid;
    hit.sitelinks = Math.max(hit.sitelinks, parseInt(row.s?.value ?? '0', 10) || 0);
    byQid.set(qid, hit);
  }

  let best: PlaceGazetteerHit | null = null;
  for (const [qid, hit] of byQid) {
    let typeScore = 0;
    for (const t of hit.types) typeScore = Math.max(typeScore, PLACE_TYPE_SCORES[t] ?? 0);
    const penalized = [...hit.types].some((t) => PLACE_TYPE_PENALTIES.has(t));
    // 无类型信息的孤立条目给基础分，避免被完全丢掉；知名度做次要排序
    const score = (typeScore || 45) - (penalized ? 40 : 0) + Math.min(hit.sitelinks, 300) / 10;
    if (best && score <= best.score) continue;
    // 国家实体自身没有 P17，用自身 QID 作为国家
    const countryQid = hit.country ?? (hit.types.has('Q6256') ? qid : undefined);
    best = {
      qid,
      name,
      center: { latitude: hit.lat, longitude: hit.lon },
      countryQid,
      typeQids: [...hit.types],
      score,
    };
  }
  return best;
}

/** QLever 限流冷却：命中 429 后 10 分钟内不再发起地名查询，避免打满共享预算 */
let gazetteerCooldownUntil = 0;

interface GazetteerFetchResult {
  hit: PlaceGazetteerHit | null;
  /** 服务侧不可用（429/HTTP 错误/网络异常）——与「查无此地」严格区分 */
  unavailable: boolean;
}

async function fetchGazetteerLabel(
  label: string,
  lang: string,
  name: string,
): Promise<GazetteerFetchResult> {
  if (Date.now() < gazetteerCooldownUntil) return { hit: null, unavailable: true };
  try {
    const res = await fetch(
      `${SPARQL_ENDPOINT}?format=json&query=${encodeURIComponent(buildGazetteerQuery(label, lang))}`,
      {
        headers: { 'User-Agent': USER_AGENT, Accept: 'application/sparql-results+json' },
        signal: AbortSignal.timeout(8_000),
      },
    );
    if (res.status === 429) {
      gazetteerCooldownUntil = Date.now() + 10 * 60 * 1000;
      console.warn('[QLever] 地名解析触发限流，暂停 10 分钟（期间走国别闸 + 原有 geocoder 链）');
      return { hit: null, unavailable: true };
    }
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      console.warn(`[QLever] 地名解析 HTTP ${res.status}: ${body.slice(0, 200)}`);
      return { hit: null, unavailable: true };
    }
    return { hit: parseGazetteerHit(await res.json(), name), unavailable: false };
  } catch {
    return { hit: null, unavailable: true };
  }
}

export interface GazetteerLookupResult {
  hit: PlaceGazetteerHit | null;
  /** QLever 不可用（限流/宕机/网络异常）——此时「无命中」不代表地名不存在 */
  unavailable: boolean;
}

/**
 * 通用地名解析（带可用性标记）：按 Wikidata 标签实时查中心坐标（中/英 + 行政后缀）。
 * 逐条精确查询而非大 UNION，避免打满 QLever 查询时间预算；命中即停。
 *
 * 2026-12-11 修正：仅把「服务正常但确实没查到」负缓存 6h；429/HTTP 错误/网络异常
 * 不写缓存并标记 unavailable，避免把限流窗口内的一次失败烤成 6 小时「查无此地」。
 */
export async function lookupPlaceByLabelDetailed(raw: string): Promise<GazetteerLookupResult> {
  const q = (raw || '')
    .replace(/[^\p{L}\p{N}\s'’\-·.]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!q) return { hit: null, unavailable: false };
  const key = q.toLowerCase();
  const cached = gazetteerCache.get(key);
  if (cached && Date.now() - cached.ts < GAZETTEER_CACHE_TTL_MS) {
    return { hit: cached.hit, unavailable: false };
  }

  const isCjk = /[\u3400-\u9fff]/.test(q);
  // 先原名（国家/岛屿/湖泊多能直接命中），再语言变体；弱命中才补「市」，
  // 避免为每个景点/湖泊都多打 4 次查询。整体 10s 截止，防止偶发慢查询拖死规划。
  const attempts: Array<[string, string]> = isCjk
    ? [
        [q, 'zh'],
        [q, 'zh-cn'],
        [q, 'zh-hans'],
      ]
    : [[q, 'en']];

  const deadline = Date.now() + 10_000;
  const state: { hit: PlaceGazetteerHit | null } = { hit: null };
  let anyAvailable = false;
  const merge = (r: GazetteerFetchResult): void => {
    if (!r.unavailable) anyAvailable = true;
    if (r.hit && (!state.hit || r.hit.score > state.hit.score)) state.hit = r.hit;
  };
  for (const [label, lang] of attempts) {
    if (Date.now() >= deadline) break;
    merge(await fetchGazetteerLabel(label, lang, q));
    if (state.hit && state.hit.score >= 90) break; // 国家/首都/城市级别，已足够可信
  }
  // 「上海」这类实体标签是「上海市」，原名只命中小岛/同名地物；城市级补查一次
  if (isCjk && (!state.hit || state.hit.score < 90) && Date.now() < deadline) {
    merge(await fetchGazetteerLabel(`${q}市`, 'zh', q));
  }
  const hit = state.hit;

  // 服务全程不可用且没拿到命中：不写负缓存，交给调用方的国别闸
  if (!anyAvailable && !hit) return { hit: null, unavailable: true };

  if (gazetteerCache.size >= GAZETTEER_CACHE_MAX) {
    const oldest = gazetteerCache.keys().next().value as string | undefined;
    if (oldest) gazetteerCache.delete(oldest);
  }
  gazetteerCache.set(key, { ts: Date.now(), hit });
  return { hit, unavailable: false };
}

// ==================== 备用地名源：Open-Meteo（GeoNames）国别闸 ====================
//
// 背景（2026-12-11 马尔代夫事故复盘）：海外/国内判定原先只依赖 QLever；QLever 公共
// 端点共享查询预算，429 熔断期间回退链没有任何国家校验，高德会把海外地名解析成
// 同名国内地点（马尔代夫 → 河北保定），整城 POI 检索跑偏。这里接入 Open-Meteo
// geocoding（GeoNames 数据，实测本机可达，天气服务已在用）作为第二国别信号：
// QLever 不可用时若它明确返回境外国家，就直接采用其坐标，绝不让高德抢答。

export interface OpenMeteoPlaceHit {
  name: string;
  center: { latitude: number; longitude: number };
  countryCode?: string;
  featureCode?: string;
  score: number;
}

const OPEN_METEO_FEATURE_SCORES: Record<string, number> = {
  PCLI: 120, // 国家
  PCL: 115, // 政治实体
  PPLC: 118, // 首都
  PPLA: 100, // 一级行政区首府
  ADM1: 90, // 一级行政区
  PPLA2: 85,
  ADM2: 75,
  ISL: 80, // 岛屿
  LK: 75, // 湖泊
  PPL: 60, // 城镇
};

const openMeteoCache = new Map<string, { ts: number; hit: OpenMeteoPlaceHit | null }>();
const OPEN_METEO_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
const OPEN_METEO_CACHE_MAX = 500;

export async function lookupPlaceOpenMeteo(raw: string): Promise<OpenMeteoPlaceHit | null> {
  const q = (raw || '').replace(/\s+/g, ' ').trim();
  if (!q) return null;
  const key = q.toLowerCase();
  const cached = openMeteoCache.get(key);
  if (cached && Date.now() - cached.ts < OPEN_METEO_CACHE_TTL_MS) return cached.hit;

  let hit: OpenMeteoPlaceHit | null = null;
  try {
    const url =
      'https://geocoding-api.open-meteo.com/v1/search' +
      `?name=${encodeURIComponent(q)}&count=5&language=zh&format=json`;
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
      signal: AbortSignal.timeout(6_000),
    });
    if (res.ok) {
      const j = (await res.json()) as {
        results?: Array<{
          name?: string;
          latitude?: number;
          longitude?: number;
          country_code?: string;
          feature_code?: string;
          population?: number;
        }>;
      };
      for (const item of j.results ?? []) {
        const lat = Number(item.latitude);
        const lon = Number(item.longitude);
        if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
        const feature = (item.feature_code ?? '').toUpperCase();
        const score =
          (OPEN_METEO_FEATURE_SCORES[feature] ?? 40) +
          Math.min(Math.log10((Number(item.population) || 0) + 1), 7);
        if (!hit || score > hit.score) {
          hit = {
            name: item.name ?? q,
            center: { latitude: lat, longitude: lon },
            ...(item.country_code ? { countryCode: item.country_code.toUpperCase() } : {}),
            ...(feature ? { featureCode: feature } : {}),
            score,
          };
        }
      }
    }
  } catch {
    return null;
  }

  if (openMeteoCache.size >= OPEN_METEO_CACHE_MAX) {
    const oldest = openMeteoCache.keys().next().value as string | undefined;
    if (oldest) openMeteoCache.delete(oldest);
  }
  openMeteoCache.set(key, { ts: Date.now(), hit });
  return hit;
}

/** 测试钩子：清空地名解析缓存与限流冷却（只给单测用） */
export function resetGazetteerStateForTests(): void {
  gazetteerCache.clear();
  gazetteerCooldownUntil = 0;
  openMeteoCache.clear();
}
