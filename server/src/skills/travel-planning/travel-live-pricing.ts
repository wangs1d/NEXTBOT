/**
 * 行程实时计价（2026-10-25）
 *
 * 背景：行程里的价格长期由 PricingService 的静态基价表给出（默认酒店 280/560/1480、
 * 景点 60、餐饮 100），同一目的地每条价格完全一样——用户一眼看出是假数据。
 * 本模块把真实数据源接进规划链路：
 *   - 景点门票：飞猪 FlyAI search-poi 的 ticketInfo.price（附景点官方简介）
 *   - 酒店房价：飞猪 FlyAI search-hotel（同名酒店实时价；同名查不到时用同城同档
 *     在售酒店价格中位数，卡面明确标注「市场均价」而不是冒充该酒店报价）
 *   - 餐饮人均：高德 POI 的 biz_ext.cost（真实人均消费，规划取数时已落库）
 *   - 往返大交通：飞猪 FlyAI search-flight / search-train（去程+返程总价）
 *
 * 拿不到就返回 null，由上层标「待核价」并从合计中剔除——绝不回退到编造价格。
 * 所有查询按 key 缓存（酒店/交通 10 分钟、景点 30 分钟），并做同 key 并发去重。
 */

import {
  callFlyAi,
  createDefaultFlyAiRunner,
  isRecord,
  parsePriceCny,
  strOf,
  type FlyAiRunner,
} from "../../services/booking/quote/flyai-quote-source.js";
import { currentFlyaiSession } from "../../services/booking/quote/flyai-response-cache.js";
import { transferHubCandidates } from "./travel-origin.js";
import { geocodeCity } from "../../services/weather-service.js";
import {
  collectPlanImageNames,
  collectSourceSpots,
  collectStructuredSpotNames,
  renderStructuredTravelPlan,
  structureAiTravelPlan,
} from "./travel-ai-plan-structurer.js";

export type LivePriceKind = "exact" | "market" | "free";

export interface LiveAttractionPrice {
  /** 门票价；null=查不到（待核价） */
  amount: number | null;
  /** 免费景点（0 元且来源明确） */
  free: boolean;
  /** 飞猪返回的景点简介（真实文案，可直接展示） */
  description?: string;
  /** 飞猪官方主图（alicdn 商品图，统一高质量图源的第一优先级） */
  mainPic?: string;
  /** 飞猪官方图集（同一关键词下该景点及园内子景点的官图，最多 3 张） */
  pics?: string[];
  note: string;
}

export type HotelTier = "budget" | "mid" | "luxury";

/**
 * 酒店真实房价的两种成因，刻意做成判别联合：
 * exact 是本店报价（可展示、可计入合计），market 是同城同档中位数
 * （只是预算参考，字段名不叫 amount，防止任何展示层把它当本店报价）。
 */
export type LiveHotelPrice =
  | {
      kind: "exact";
      amount: number;
      note: string;
      /** 飞猪住客评分（0-5，平台未返回时不填） */
      rating?: number;
      bookingUrl?: string;
      /** 飞猪官方主图（alicdn 酒店列表图） */
      mainPic?: string;
    }
  | {
      kind: "market";
      /** 同城同档在售酒店价格中位数——不是任何一家的报价 */
      reference: number;
      sampleSize: number;
      tier: HotelTier;
      note: string;
    };

export interface LiveTransportPrice {
  /** 往返总价（单人） */
  amount: number;
  mode: "flight" | "train";
  label: string;
  note: string;
  /** 转机经停枢纽（无直飞按枢纽两段计价时有值） */
  viaHub?: string;
}

const runner = createDefaultFlyAiRunner();

/**
 * 进程内复用窗口（2026-12-12 用户定调：价格要实时）。
 *
 * 这里只负责「同一次规划/比价里对同一份数据的重复请求」去重（估价与选卡、
 * 4 家酒店共享同档池，都发生在秒级），不承担跨请求的省钱职责：
 *   - 酒店/交通：60 秒（超过就重新问飞猪，拿到最新价格与余票）
 *   - 景点：10 分钟（门票价/简介/官图同一份响应，价格仍逐点实时查）
 * 需要更严格时用 FLYAI_PRICE_CACHE_MS=0 关闭这层复用（只保留并发单飞）。
 */
function priceCacheMs(): number {
  const override = Number(process.env.FLYAI_PRICE_CACHE_MS);
  if (Number.isFinite(override) && override >= 0) return override;
  return 60_000;
}

const CACHE_TTL_MS = {
  attraction: 10 * 60_000,
  hotel: priceCacheMs(),
  transport: priceCacheMs(),
  failure: 60_000,
};

/**
 * 多程拼接的最小衔接缓冲（2026-12-11）：各段是分开查、分开出票，必须给
 * 自转/取行李留时间。低于这个间隔的下一段不再选（宁可换更晚一班）。
 */
const MIN_CONNECTION_BUFFER_MS = 120 * 60_000;

type CacheEntry<T> = { ts: number; value: T; ttl: number };
const cache = new Map<string, CacheEntry<unknown>>();
const inFlight = new Map<string, Promise<unknown>>();

/**
 * 估价缓存的进程内条目上限。条目 key 带会话标识，每开一个对话都会新增一批，
 * 而读取时只判过期、从不删除——不封顶就是一个只涨不落的 Map。超限时清一遍
 * 过期条目（正常路径零开销）；全部未过期时任其暂时超限，到 TTL 自然回落。
 */
const MAX_CACHE_ENTRIES = 2_000;

function pruneExpiredCacheEntries(): void {
  if (cache.size <= MAX_CACHE_ENTRIES) return;
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (now - entry.ts >= entry.ttl) cache.delete(key);
  }
}

/**
 * 进程内复用（2026-12-12 用户定调：缓存只在当前对话内有效）。
 *
 * 缓存 key 带当前对话标识，换对话/无对话上下文都不复用；TTL 到期即失效。
 * 唯一保留的跨对话行为是「同一请求并发单飞」（inFlight）——同一时刻问同一份
 * 数据合成一次出网，拿到的是刚刚的新数据，不存在陈旧问题。
 */
async function cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
  const session = currentFlyaiSession();
  const storeKey = session ? `${session}\u0002${key}` : "";
  if (storeKey) {
    const hit = cache.get(storeKey) as CacheEntry<T> | undefined;
    if (hit && Date.now() - hit.ts < hit.ttl) return hit.value;
  }
  const running = inFlight.get(key) as Promise<T> | undefined;
  if (running) return running;
  const task = fn()
    .then((value) => {
      if (storeKey) {
        pruneExpiredCacheEntries();
        cache.set(storeKey, { ts: Date.now(), value, ttl });
      }
      return value;
    })
    .catch((err) => {
      // 失败短缓存保留（只为抑制坏掉时反复重试），不承载业务数据
      cache.set(storeKey || key, { ts: Date.now(), value: null as unknown as T, ttl: CACHE_TTL_MS.failure });
      throw err;
    })
    .finally(() => {
      inFlight.delete(key);
    });
  inFlight.set(key, task);
  return task;
}

function normalizeName(name: string): string {
  return name
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, "")
    // 景区名里「桔子洲/橘子洲」两种写法混用，按同一处处理
    .replace(/桔/g, "橘")
    .replace(/[\s·・.,，。:：\-—_/\\|'"“”‘’]/g, "")
    .trim();
}

function sameName(a: string, b: string): boolean {
  const na = normalizeName(a);
  const nb = normalizeName(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const [short, long] = na.length <= nb.length ? [na, nb] : [nb, na];
  return short.length >= 2 && long.includes(short);
}

/** 去掉通用后缀再比名：避免「景区」「博物馆」这类词把不相干的景点算成一家人 */
const GENERIC_NAME_SUFFIX =
  /(旅游景区|风景区|景区|景点|公园|乐园|广场|步行街|老街|旅游区|古镇|大桥|博物馆|美术馆|艺术馆|纪念馆|故居|寺|庙|山)$/;

function coreName(name: string): string {
  let n = normalizeName(name);
  for (let i = 0; i < 3; i++) {
    const next = n.replace(GENERIC_NAME_SUFFIX, "");
    if (next === n || !next) break;
    n = next;
  }
  return n;
}

/** 官图集只收「同一处」的图：名字或地址和命中项同属一处（园内子景点/
 *  同一景区内的点位），避免把邻近的别的景点图安到这张卡上。 */
function relatedName(candidate: string, target: string): boolean {
  const a = coreName(candidate);
  const b = coreName(target);
  if (!a || !b) return false;
  if (a === b || a.includes(b) || b.includes(a)) return true;
  const [short, long] = a.length <= b.length ? [a, b] : [b, a];
  for (let len = short.length; len >= 2; len--) {
    for (let i = 0; i + len <= short.length; i++) {
      if (long.includes(short.slice(i, i + len))) return true;
    }
  }
  return false;
}

function relatedItem(item: Record<string, unknown>, name: string): boolean {
  return (
    relatedName(strOf(item, "name"), name) ||
    relatedName(addressCore(strOf(item, "address")), name)
  );
}

/** 剥掉行政区前缀（省/市/区/县），避免「岳麓区」里的「岳麓」误判成「岳麓山」 */
function addressCore(address: string): string {
  let rest = address;
  for (let i = 0; i < 4; i++) {
    const next = rest.replace(/^[^省市区县]{0,8}[省市区县]/, "");
    if (next === rest || !next) break;
    rest = next;
  }
  return rest;
}

function median(values: number[]): number | null {
  const nums = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid]! : Math.round((nums[mid - 1]! + nums[mid]!) / 2);
}

// ──────────────────────────── 景点门票 ────────────────────────────

/**
 * 按「城市 + 景点名」查真实门票价与官方简介。
 * 飞猪 search-poi 对多数景区返回 ticketInfo.price（如「¥49」）；免费景区
 * 通过 freePoiStatus=FREE 判定。查不到 amount=null，由上层标待核价。
 */
export async function lookupAttractionPrice(
  name: string,
  city: string,
): Promise<LiveAttractionPrice> {
  const key = `attraction|${city}|${name}`;
  try {
    return await cached(key, CACHE_TTL_MS.attraction, async () => {
      const res = await callFlyAi(runner, ["search-poi", "--city-name", city, "--keyword", name]);
      if ("error" in res) {
        return { amount: null, free: false, note: "实时票价查询失败，待核价" };
      }
      const first = res.items[0];
      const match =
        res.items.find((it) => sameName(strOf(it, "name"), name)) ??
        (first && relatedItem(first, name) ? first : null);
      if (!match) return { amount: null, free: false, note: "飞猪未收录，待核价" };
      const description = strOf(match, "description") || undefined;
      const mainPic = strOf(match, "mainPic") || undefined;
      // 官图集：命中项优先，再收同一关键词下与它同属一处的飞猪官图
      // （如「橘子洲景区」→ 橘子洲头、橘子洲大桥），最多 3 张去重；
      // 名字不相干的邻近景点不收，避免拿别处的图冒充。
      const pics: string[] = [];
      const seenPics = new Set<string>();
      for (const it of res.items) {
        const pic = strOf(it, "mainPic");
        if (!pic || seenPics.has(pic)) continue;
        if (!relatedItem(it, name)) continue;
        seenPics.add(pic);
        pics.push(pic);
        if (pics.length >= 3) break;
      }
      const photoFields = {
        ...(description ? { description } : {}),
        ...(mainPic ? { mainPic } : {}),
        ...(pics.length > 0 ? { pics } : {}),
      };
      const ticket = isRecord(match.ticketInfo) ? match.ticketInfo : null;
      const amount = ticket ? parsePriceCny(ticket.price) : NaN;
      if (Number.isFinite(amount) && amount >= 0) {
        return {
          amount: Math.round(amount),
          free: amount === 0,
          ...photoFields,
          note: amount === 0 ? "免费景点" : "飞猪实时票价，以下单页为准",
        };
      }
      if (strOf(match, "freePoiStatus").toUpperCase() === "FREE") {
        return {
          amount: 0,
          free: true,
          ...photoFields,
          note: "免费景点",
        };
      }
      if (strOf(match, "freePoiStatus").toUpperCase() === "UNKNOWN") {
        return {
          amount: null,
          free: false,
          ...photoFields,
          note: "飞猪未公布票价，待核价",
        };
      }
      return {
        amount: null,
        free: false,
        ...photoFields,
        note: "需购票但未取到实时价，待核价",
      };
    });
  } catch {
    return { amount: null, free: false, note: "实时票价查询失败，待核价" };
  }
}

// ──────────────────────────── 目的地热门景点榜 ────────────────────────────

export interface FlyaiHotAttraction {
  name: string;
  /** 榜单名+名次原文（如「四川亲子景点榜第1名」），可直接展示 */
  rankLabel: string;
  /** 景区等级（4/5 = 4A/5A），飞猪未返回即不填 */
  poiLevel?: number;
  /** 门票实价（元）；免费=0；未公布不填 */
  price?: number;
  /** 飞猪官方主图（统一高质量图源的第一优先级） */
  mainPic?: string;
  /** 官方简介（真实文案） */
  description?: string;
  latitude?: number;
  longitude?: number;
}

/**
 * 目的地热门景点榜（飞猪 search-poi 城市级榜单，免关键词）。
 * 返回序即榜单热度序（平台按各维度榜单聚合）；30 分钟缓存。
 * 种草选择卡的「热门优先」数据源 + 官图/实价的预填来源。
 */
export async function lookupFlyaiHotAttractions(
  city: string,
  limit = 12,
): Promise<FlyaiHotAttraction[]> {
  const key = `hot-list|${city}|${limit}`;
  try {
    return await cached(key, CACHE_TTL_MS.attraction, async () => {
      const res = await callFlyAi(runner, ["search-poi", "--city-name", city]);
      if ("error" in res) return [];
      const out: FlyaiHotAttraction[] = [];
      for (const item of res.items) {
        const name = strOf(item, "name");
        if (!name) continue;
        const rankLabel = strOf(item, "listRank") || "";
        const level = parsePriceCny(item.poiLevel);
        const ticket = isRecord(item.ticketInfo) ? item.ticketInfo : null;
        const price = ticket ? parsePriceCny(ticket.price) : NaN;
        const status = strOf(item, "freePoiStatus").toUpperCase();
        const lat = parsePriceCny(item.latitude);
        const lon = parsePriceCny(item.longitude);
        out.push({
          name,
          rankLabel,
          ...(Number.isFinite(level) && level > 0 ? { poiLevel: Math.round(level) } : {}),
          ...(Number.isFinite(price) && price >= 0 ? { price: Math.round(price) } : status === "FREE" ? { price: 0 } : {}),
          ...(strOf(item, "mainPic") ? { mainPic: strOf(item, "mainPic") } : {}),
          ...(strOf(item, "description") ? { description: strOf(item, "description") } : {}),
          ...(Number.isFinite(lat) && Number.isFinite(lon) && lat !== 0 && lon !== 0
            ? { latitude: lat, longitude: lon }
            : {}),
        });
        if (out.length >= limit) break;
      }
      return out;
    });
  } catch {
    return [];
  }
}

// ──────────────────────────── 酒店房价 ────────────────────────────

const HOTEL_TIER_STARS: Record<HotelTier, string> = {
  budget: "1,2",
  mid: "3,4",
  luxury: "5",
};

interface HotelItem {
  name: string;
  /** 每晚价；null=平台未公布（体验模式脱敏），上层如实标「待核价」 */
  price: number | null;
  star: string;
  /** 飞猪平台住客评分（0-5）；未返回即不填，绝不兜底成默认分 */
  rating?: number;
  bookingUrl?: string;
  /** 飞猪官方主图（alicdn 酒店列表图） */
  mainPic?: string;
  address?: string;
  /** 位置卖点（interestsPoi，如「近宽窄巷子景区」） */
  near?: string;
  latitude?: number;
  longitude?: number;
}

async function searchHotels(
  city: string,
  opts: {
    stars?: string;
    keywords?: string;
    /** 以 POI 为中心检索附近在售酒店（住宿选择卡按行程中心取候选） */
    poiName?: string;
    checkIn?: string;
    checkOut?: string;
    sort?: "price_asc" | "rate_desc" | "no_rank";
  },
  runnerFn: FlyAiRunner = runner,
): Promise<HotelItem[]> {
  const args = [
    "search-hotel",
    "--dest-name",
    city,
    "--hotel-types",
    "hotel",
    "--sort",
    opts.sort ?? "price_asc",
  ];
  if (opts.stars) args.push("--hotel-stars", opts.stars);
  if (opts.keywords) args.push("--key-words", opts.keywords);
  if (opts.poiName) args.push("--poi-name", opts.poiName);
  if (opts.checkIn) args.push("--check-in-date", opts.checkIn);
  if (opts.checkOut) args.push("--check-out-date", opts.checkOut);
  const key = `hotel-list|${args.join("|")}`;
  return cached(key, CACHE_TTL_MS.hotel, async () => {
    const res = await callFlyAi(runnerFn, args);
    if ("error" in res) return [];
    const out: HotelItem[] = [];
    for (const item of res.items) {
      const name = strOf(item, "name");
      // 体验模式脱敏价（「¥1xx」）不丢弃酒店本身：价格留空由上层标「待核价」，
      // 名称/主图/评分/位置仍是可展示的真实数据（酒店选择卡要用）。
      const price = parsePriceCny(item.price ?? item.adultPrice);
      if (!name) continue;
      // rate 优先、score 兜底：与 flyai-quote-source 的酒店评分同一口径
      const rating = parsePriceCny(item.rate ?? item.score);
      const mainPic = strOf(item, "mainPic") || undefined;
      const lat = parsePriceCny(item.latitude);
      const lon = parsePriceCny(item.longitude);
      out.push({
        name,
        price: Number.isFinite(price) && price > 0 ? Math.round(price) : null,
        star: strOf(item, "star"),
        ...(Number.isFinite(rating) && rating > 0 ? { rating } : {}),
        bookingUrl: strOf(item, "detailUrl") || undefined,
        ...(mainPic ? { mainPic } : {}),
        ...(strOf(item, "address") ? { address: strOf(item, "address") } : {}),
        ...(strOf(item, "interestsPoi") ? { near: strOf(item, "interestsPoi") } : {}),
        ...(Number.isFinite(lat) && Number.isFinite(lon) && lat !== 0 && lon !== 0
          ? { latitude: lat, longitude: lon }
          : {}),
      });
    }
    return out;
  });
}

/**
 * 查某家酒店的真实房价：先在同城同档在售池里按名匹配（同档所有酒店共用
 * 同一次池查询，行程里 3~4 家不会再各问一次），池里没有才补一次同名精确
 * 搜索；仍未命中则用该池的在售价格中位数，并明确标注为市场均价——不冒充
 * 单个酒店报价。
 */
export async function lookupHotelPrice(
  name: string,
  city: string,
  opts: {
    tier?: HotelTier;
    checkIn?: string;
    checkOut?: string;
  } = {},
): Promise<LiveHotelPrice | null> {
  const tier = opts.tier ?? "mid";
  const key = `hotel|${city}|${name}|${tier}|${opts.checkIn ?? ""}|${opts.checkOut ?? ""}`;
  try {
    return await cached(key, CACHE_TTL_MS.hotel, async () => {
      const pool = await searchHotels(city, {
        stars: HOTEL_TIER_STARS[tier],
        checkIn: opts.checkIn,
        checkOut: opts.checkOut,
      });
      const inPool = pool.find((h) => sameName(h.name, name));
      let hit = inPool?.price != null && inPool.price > 0 ? inPool : null;
      if (!hit) {
        // 池只覆盖在售前若干家：本店不在池里时补一次同名精确搜索
        const exact = await searchHotels(city, {
          keywords: name,
          checkIn: opts.checkIn,
          checkOut: opts.checkOut,
        });
        const found = exact.find((h) => sameName(h.name, name));
        if (found?.price != null && found.price > 0) hit = found;
      }
      if (hit) {
        return {
          kind: "exact" as const,
          amount: hit.price!,
          note: "飞猪实时房价，以下单页为准",
          ...(hit.rating ? { rating: hit.rating } : {}),
          ...(hit.bookingUrl ? { bookingUrl: hit.bookingUrl } : {}),
          ...(hit.mainPic ? { mainPic: hit.mainPic } : {}),
        };
      }
      const prices = pool.map((h) => h.price).filter((p): p is number => p != null);
      const medianPrice = median(prices);
      if (medianPrice == null || prices.length < 3) return null;
      return {
        kind: "market" as const,
        reference: medianPrice,
        sampleSize: prices.length,
        tier,
        note: `未取到该酒店实时价，按同城同档 ${prices.length} 家在售酒店中位数参考`,
      };
    });
  } catch {
    return null;
  }
}

// ──────────────────────────── 餐饮人均 ────────────────────────────

/** 高德 POI 的人均消费（biz_ext.cost），返回 null 表示未公布。 */
export function restaurantCostOf(raw: unknown): number | null {
  if (!isRecord(raw)) return null;
  const biz = isRecord(raw.biz_ext) ? raw.biz_ext : null;
  if (!biz) return null;
  return parseCostValue(biz.cost ?? raw.cost);
}

function parseCostValue(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
  if (typeof value === "string") {
    const m = value.replace(/,/g, "").match(/(\d+(?:\.\d+)?)/);
    if (m?.[1]) {
      const n = Number(m[1]);
      return Number.isFinite(n) && n >= 0 ? Math.round(n) : null;
    }
  }
  return null;
}

// ──────────────────────────── 美食推荐（飞猪） ────────────────────────────

/**
 * 飞猪美食推荐条目。
 *
 * 飞猪 CLI 没有「餐厅」检索命令：能拿到官方图的美食数据来自两条真实链路——
 *   1. keyword-search：城市 + 美食/餐厅/小吃 的商品（餐秀、自助、火锅套餐等），
 *      带官方商品图、价格与飞猪落地页；
 *   2. search-poi：城市里的美食街/夜市/海鲜广场等 POI，带官方主图与坐标。
 * 这里只做关键词过滤与去重，不编造店名/价格。
 */
export interface FlyaiFoodPick {
  name: string;
  image?: string;
  /** 同一家店/同一档口的多张飞猪官图（最多 3 张，供卡面三图位） */
  photos?: string[];
  price?: number | null;
  priceNote?: string;
  rating?: number;
  tags: string[];
  intro?: string;
  address?: string;
  latitude?: number;
  longitude?: number;
  bookingUrl?: string;
  /** 商品所属门店名（内部用于补同店多图，不直接展示） */
  venue?: string;
}

const FOOD_HIT_RE =
  /餐|宴|美食|火锅|小吃|烧烤|菜|茶|咖啡|甜品|蛋糕|面包|酒吧|餐吧|海鲜|料理|早茶|点心|夜市|美食街|自助|食堂|酒馆|佳肴|风味/;
const FOOD_STRONG_RE =
  /自助|餐厅|美食|餐秀|宫宴|火锅|下午茶|宴|海鲜|小吃|烧烤|料理|早茶|点心|酒馆|餐吧|私房菜|佳肴|食堂|风味|菜|蛋糕|甜品/;
/**
 * 住宿/跟团/门票类商品混进美食搜索很常见（「大理洱海…1晚+双早」也会命中
 * 「甜品」），这些词一旦出现就说明主体不是单顿餐饮，直接排除。
 */
const FOOD_EXCLUDE_RE =
  /1晚|2晚|3晚|4晚|5晚|6晚|连住|住宿|含早|双早|大床|标间|双床|跟团|纯玩|日游|导游|接送|机票|火车|租车|旅拍|写真|摄影|游船|观光|门票|乐园|景区|博物馆|自由行|通票|酒店套餐|旅游/;

function cleanFoodTitle(title: string): string {
  let t = title.trim();
  // 去掉开头连续的【标签】/ [标签]，标签本身不是菜名
  for (let i = 0; i < 3; i += 1) {
    const next = t.replace(/^[【\[][^】\]]{1,24}[】\]]\s*/, "");
    if (next === t) break;
    t = next;
  }
  return t.replace(/\s+/g, " ").slice(0, 42).trim();
}

function foodTagsOf(text: string): string[] {
  const pairs: Array<[RegExp, string]> = [
    [/餐秀|宫宴/, "餐秀"],
    [/自助/, "自助"],
    [/火锅/, "火锅"],
    [/海鲜/, "海鲜"],
    [/下午茶/, "下午茶"],
    [/小吃|夜市|美食街/, "小吃"],
    [/烧烤/, "烧烤"],
    [/早茶|点心/, "早茶"],
    [/料理/, "料理"],
    [/私房菜|川菜|粤菜|本地菜|特色菜/, "特色菜"],
    [/咖啡|茶/, "咖啡茶饮"],
    [/酒吧|酒馆|餐吧/, "酒吧"],
  ];
  const out: string[] = [];
  for (const [re, label] of pairs) {
    if (re.test(text) && !out.includes(label)) out.push(label);
  }
  return out.slice(0, 3);
}

/** 商品标题里的门店/档口名（用于补同店多图，不直接当展示名）。 */
const FOOD_VENUE_RE =
  /([\u4e00-\u9fa5A-Za-z0-9·]{2,16}(?:酒店|度假酒店|迎宾馆|饭店|餐厅|餐吧|酒馆|食府|酒楼|山庄|度假村|宫宴|餐秀))/g;

const VENUE_PREFIX_RE =
  /^(买一赠一|双12|双十一|特惠|精选|预售|周末不加价|官店|官方|爆款|限时|元旦|春节|年终|大促|海南|云南|四川|广东|广西|福建|浙江|江苏|山东|河北|河南|湖北|湖南|陕西|贵州|重庆|北京|上海|天津)[\s·|｜:：-]*/;

function cleanVenueName(venue: string): string {
  let v = venue.trim();
  for (let i = 0; i < 3; i += 1) {
    const next = v.replace(VENUE_PREFIX_RE, "").trim();
    if (next === v) break;
    v = next;
  }
  return v.replace(/^[\s\-—]+|[\s\-—]+$/g, "");
}

function venueOfTitle(title: string): string {
  const matches = [...title.matchAll(FOOD_VENUE_RE)]
    .map((m) => cleanVenueName(m[1] ?? ""))
    .filter(Boolean);
  if (!matches.length) return "";
  // 标题里常同时出现「西餐厅」「三亚海棠湾洲际酒店」：取最长的那个当门店。
  return matches.sort((a, b) => b.length - a.length)[0] ?? "";
}

/** 门店品牌核心词（去掉城市/商圈/通用后缀），用于筛同店商品。 */
function venueCoreOf(venue: string, city: string): string {
  let t = cleanVenueName(venue);
  const cityName = (city ?? "").trim();
  if (cityName) t = t.split(cityName).join("");
  t = t.replace(/迎宾馆/g, "迎宾");
  t = t.replace(
    /(海棠湾|亚龙湾|三亚湾|大东海|市中心|市区|国际|度假|大酒店|酒店|饭店|餐厅|餐吧|酒馆|食府|酒楼|山庄|度假村|宫宴|餐秀|湾|区|市|县)/g,
    "",
  );
  return t.trim();
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const DISH_MARKETING_RE =
  /(美食团购|美食盛宴|餐饮美食|官店美食|官店直营|食在[\u4e00-\u9fa5]{2,6}|买一赠一|人气|元旦|春节|可用|双12|双十一|特惠|精选|预售|周末不加价|平安夜|圣诞|跨年|年终|大促|可约|节假日)/g;

/** 商品标题 → 菜品/档口名（去掉门店、城市与营销词，供同店简介合并）。 */
function cleanDishName(title: string, venue: string, city: string): string {
  let t = title.trim();
  // 开头【标签】保留标签内容（「【拿破仑蛋糕】」→「拿破仑蛋糕」）
  t = t.replace(/^[【\[]([^】\]]{1,24})[】\]]\s*/, "$1 ");
  // 标题里自带的门店名可能是「旅君澜…」这类缺字变体：先按标题自己的
  // 门店匹配整段剥掉，再按分组门店剥一次，避免简介里残留店名。
  const titleVenue = venueOfTitle(title);
  if (titleVenue) t = t.split(titleVenue).join(" ");
  const cleanVenue = cleanVenueName(venue);
  if (cleanVenue) t = t.split(cleanVenue).join(" ");
  if (venue) t = t.split(venue).join(" ");
  // 「洲际酒店」与「洲际度假酒店」是同一家：按去掉通用后缀的店根再剥一次。
  const venueRoot = cleanVenue.replace(/(度假酒店|大酒店|酒店|度假村|迎宾馆|饭店|山庄)/g, "");
  if (venueRoot && venueRoot !== cleanVenue) t = t.split(venueRoot).join(" ");
  t = t.replace(/(度假酒店|大酒店|酒店|度假村|迎宾馆)/g, " ");
  const cityName = (city ?? "").trim();
  if (cityName) {
    const shortVenue = cleanVenue.startsWith(cityName)
      ? cleanVenue.slice(cityName.length)
      : "";
    if (shortVenue) t = t.split(shortVenue).join(" ");
    t = t.split(cityName).join(" ");
  }
  t = t.replace(DISH_MARKETING_RE, " ");
  // 开头的餐段标签（早餐/晚宴…）多半与后面的菜名重复，去掉更顺口
  t = t.replace(/^(早餐|午餐|晚餐|午宴|晚宴|下午茶|夜宵)\s+/, "");
  // 「单人|池畔和牛…」这类人数+竖线前缀不是菜名
  t = t.replace(/^(单人|双人|\d+\s*人)\s*[|｜]\s*/, "");
  t = t.replace(/[|｜]/g, " ");
  t = t.replace(/^[\s\-—·&]+|[\s\-—·&]+$/g, "");
  const parts = t.replace(/\s+/g, " ").trim().split(" ").filter(Boolean);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of parts) {
    if (seen.has(part)) continue;
    seen.add(part);
    out.push(part);
  }
  return out.join(" ").slice(0, 28);
}

/**
 * 同一家店的多个餐饮商品合并成一条（与飞猪「城市美食推荐」一致：
 * 一条 = 一家店 + 一段简介 + 三张图），避免同一家酒店的自助早餐/晚餐
 * 各占一行。没有门店名的单商品保留为单条。
 */
function groupFoodProducts(city: string, products: FlyaiFoodPick[]): FlyaiFoodPick[] {
  const groups = new Map<string, FlyaiFoodPick[]>();
  const singles: FlyaiFoodPick[] = [];
  for (const pick of products) {
    const venue = cleanVenueName(pick.venue ?? "");
    if (!venue) {
      singles.push(pick);
      continue;
    }
    // 「洲际酒店」「洲际度假酒店」「XX迎宾馆」是同一家：按品牌核心归并。
    const core = venueCoreOf(venue, city);
    const hotelLike = /(酒店|迎宾馆|饭店|度假村|山庄|宫宴|餐秀)/.test(venue);
    const key = hotelLike && core.length >= 2
      ? `core:${core.slice(-2)}`
      : `venue:${venue.toLowerCase().replace(/\s+/g, "")}`;
    const list = groups.get(key) ?? [];
    list.push(pick);
    groups.set(key, list);
  }
  const out: FlyaiFoodPick[] = [];
  // 同店商品越多说明这家店在飞猪上供给越丰富，排前面。
  const groupLists = [...groups.values()].sort((a, b) => b.length - a.length);
  for (const list of groupLists) {
    const venues = list
      .map((p) => cleanVenueName(p.venue ?? ""))
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    const venue = venues[0] ?? cleanVenueName(list[0]!.venue ?? "");
    if (!venue) continue;
    const cityName = (city ?? "").trim();
    const displayName =
      cityName && venue.startsWith(cityName) && venue.length > cityName.length + 2
        ? venue.slice(cityName.length)
        : venue;
    const photos: string[] = [];
    const dishes: string[] = [];
    const tags: string[] = [];
    let price: number | null = null;
    let rating: number | undefined;
    let bookingUrl = "";
    for (const pick of list) {
      for (const pic of pick.photos ?? (pick.image ? [pick.image] : [])) {
        if (pic && !photos.includes(pic)) photos.push(pic);
      }
      const dish = cleanDishName(pick.intro || pick.name, venue, cityName);
      if (dish && !dishes.includes(dish)) dishes.push(dish);
      for (const tag of pick.tags) if (!tags.includes(tag)) tags.push(tag);
      if (pick.price != null && (price == null || pick.price < price)) price = pick.price;
      if (pick.rating != null && (rating == null || pick.rating > rating)) rating = pick.rating;
      if (!bookingUrl && pick.bookingUrl) bookingUrl = pick.bookingUrl;
    }
    out.push({
      name: displayName.slice(0, 42),
      image: photos[0],
      photos: photos.slice(0, 3),
      venue,
      intro: dishes.slice(0, 3).join("、"),
      tags: tags.slice(0, 3),
      price,
      priceNote: price != null ? "飞猪实时价，以下单页为准" : "价格以飞猪页面为准",
      ...(rating != null ? { rating } : {}),
      ...(bookingUrl ? { bookingUrl } : {}),
    });
  }
  // 只有「套餐」「自助餐」这类空泛简介的店不单独占一行；但至少保留 2 家，
  // 避免把整张卡过滤空。
  const genericIntro =
    /^(?:海南|云南|四川|广东|广西|福建|浙江|江苏|山东|河北|河南|湖北|湖南|陕西|贵州|重庆|北京|上海|天津)?\s*(套餐|美食套餐|自助餐|自助|美食|餐厅|双人套餐|单人套餐)$/;
  const useful = out.filter(
    (pick) =>
      pick.name.trim().length >= 3 &&
      (pick.photos?.length ?? 0) > 0 &&
      !!pick.intro &&
      !genericIntro.test(pick.intro),
  );
  if (useful.length >= 2) out.splice(0, out.length, ...useful);
  // 门店组优先；组数不足 3 条时才用无门店名的单商品补位。
  if (out.length >= 3) return out;
  for (const single of singles) {
    single.intro = "";
    out.push(single);
  }
  return out;
}

function foodPickOfProduct(item: Record<string, unknown>): FlyaiFoodPick | null {
  const info = isRecord(item.info) ? item.info : null;
  if (!info) return null;
  const title = strOf(info, "title");
  const pic = strOf(info, "picUrl");
  if (!title || !pic) return null;
  if (!FOOD_HIT_RE.test(title)) return null;
  if (FOOD_EXCLUDE_RE.test(title)) return null;
  if (!FOOD_STRONG_RE.test(title)) return null;
  const name = cleanFoodTitle(title);
  if (!name) return null;
  const amount = parsePriceCny(info.price);
  const rate = parsePriceCny(info.rate ?? info.scoreDesc);
  const venue = venueOfTitle(title);
  return {
    name,
    image: pic,
    photos: [pic],
    ...(venue ? { venue } : {}),
    price: Number.isFinite(amount) && amount > 0 ? Math.round(amount) : null,
    priceNote:
      Number.isFinite(amount) && amount > 0
        ? "飞猪实时价，以下单页为准"
        : "价格以飞猪页面为准",
    ...(Number.isFinite(rate) && rate > 0 ? { rating: rate } : {}),
    tags: foodTagsOf(title),
    intro: title.replace(/\s+/g, " ").slice(0, 90),
    ...(strOf(info, "jumpUrl") ? { bookingUrl: strOf(info, "jumpUrl") } : {}),
  };
}

function foodPickOfPoi(item: Record<string, unknown>): FlyaiFoodPick | null {
  const name = strOf(item, "name");
  const pic = strOf(item, "mainPic");
  if (!name || !pic) return null;
  if (!FOOD_HIT_RE.test(name)) return null;
  if (FOOD_EXCLUDE_RE.test(name)) return null;
  const lat = parsePriceCny(item.latitude);
  const lon = parsePriceCny(item.longitude);
  return {
    name: name.slice(0, 42),
    image: pic,
    photos: [pic],
    price: null,
    priceNote: "价格以飞猪页面为准",
    tags: foodTagsOf(name),
    intro: strOf(item, "description").slice(0, 90) || strOf(item, "address"),
    ...(strOf(item, "address") ? { address: strOf(item, "address") } : {}),
    ...(Number.isFinite(lat) && Number.isFinite(lon) && lat !== 0 && lon !== 0
      ? { latitude: lat, longitude: lon }
      : {}),
    ...(strOf(item, "jumpUrl") ? { bookingUrl: strOf(item, "jumpUrl") } : {}),
  };
}

async function searchFliggyFoodProducts(
  city: string,
  runnerFn: FlyAiRunner = runner,
): Promise<FlyaiFoodPick[]> {
  // 一次查询拿全城美食商品（2026-12-13 定稿）：以前「城市美食 → 餐厅 → 特色小吃」
  // 串行三次，实测三次返回的商品大量重复。现在只打一次，返回条数完全由飞猪
  // 返回结果决定——不在取数层截断，展示取几条交给卡片层决定。
  const out: FlyaiFoodPick[] = [];
  const seen = new Set<string>();
  const res = await callFlyAi(runnerFn, ["keyword-search", "--query", `${city}美食`]);
  if ("error" in res) return out;
  for (const item of res.items) {
    const pick = foodPickOfProduct(item);
    if (!pick) continue;
    const key = pick.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(pick);
  }
  return out;
}

async function searchFliggyFoodPois(
  city: string,
  runnerFn: FlyAiRunner = runner,
): Promise<FlyaiFoodPick[]> {
  // 商品不足时的兜底：只查一次「美食街」（不再跑 夜市/小吃/海鲜 三条串行）。
  const out: FlyaiFoodPick[] = [];
  const seen = new Set<string>();
  const res = await callFlyAi(runnerFn, ["search-poi", "--city-name", city, "--keyword", "美食街"]);
  if ("error" in res) return out;
  for (const item of res.items) {
    const pick = foodPickOfPoi(item);
    if (!pick) continue;
    const key = pick.name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(pick);
  }
  return out;
}

/**
 * 城市美食推荐（飞猪 CLI 实时检索，10 分钟缓存）。
 *
 * 只打一次 keyword-search（商品：有官方图/价格/落地页），一条商品合并成一家店；
 * 结果不足 3 家时再用美食街 POI 兜底一次。整条链路最多 2 次调用，且不截断条数：
 * 用户要的是「一次调用能返回足够的小吃店」，展示取几条由卡片层决定。
 * 逐店补图（门店环境图/同店套餐）会为每家店再打一次 CLI，与「一次调用」冲突，
 * 已于 2026-12-13 取消——卡面只用本次查询返回的官方图。
 */
export async function lookupFlyaiFoodPicks(
  city: string,
  runnerFn: FlyAiRunner = runner,
): Promise<FlyaiFoodPick[]> {
  const name = (city ?? "").trim();
  if (!name) return [];
  const key = `food|${name}`;
  try {
    return await cached(key, CACHE_TTL_MS.attraction, async () => {
      const rawProducts = await searchFliggyFoodProducts(name, runnerFn);
      const picks = groupFoodProducts(name, rawProducts);
      if (picks.length < 3) picks.push(...(await searchFliggyFoodPois(name, runnerFn)));
      // 图多的店排前面（卡面三图位），但不因图片少而丢店。
      picks.sort((a, b) => (b.photos?.length ?? 0) - (a.photos?.length ?? 0));
      return picks;
    });
  } catch {
    return [];
  }
}

// ──────────────────────────── 一次成稿的候选建议（ai-search） ────────────────────────────

/** ai-search 返回的单个候选：名字 + 落地链接 + 要点行（没有结构化价格/图片）。 */
export interface AiTravelPick {
  name: string;
  url?: string;
  reason?: string;
  /** 条目下的全部要点行（标签 + 原文全文），自渲染用（2026-12-14 用户定稿：只取内容、用自己的格式渲染） */
  notes?: AiTravelNote[];
  /** 精简后的一句介绍（2026-12-18：一次模型调用批量压短；景点=介绍句，酒店=点评句） */
  blurb?: string;
}

/** 条目要点行：`- **标签**：内容`（标签可为空 = 未带格式的补充行） */
export interface AiTravelNote {
  label: string;
  text: string;
}

/** ai-search 成稿的一个分段（标题 + 该段全部条目；kind 仅用于候选归类，条目渲染不区分） */
export interface AiTravelSection {
  title: string;
  /** 原 markdown 标题级别（2-4），自渲染保持层级 */
  level: number;
  kind: "attractions" | "hotels" | "flights" | null;
  items: AiTravelPick[];
  /** 段内条目之前的普通段落（按段保留，不丢内容） */
  preamble?: string[];
  /** 表格等非条目原文行（如「7 天行程建议」表格）：原样按行保留，不拍平成一段 */
  raw?: string[];
}

export interface AiTravelPlan {
  /** 文档总标题（如「哈尔滨 7 天冰雪温泉行程（上海出发）」），渲染在正文最上方 */
  title?: string;
  attractions: AiTravelPick[];
  hotels: AiTravelPick[];
  flights: AiTravelPick[];
  summary?: string;
  /**
   * 首个标题之前的总述段（2026-12-14 补：此前被整段丢弃——飞猪成稿的第一段
   * 「以下行程基于飞猪搜索结果整理…」是全文语气的定调，丢了正文显得突兀）。
   */
  intro?: string;
  /** 解析出的分段（自渲染输入，2026-12-14） */
  sections?: AiTravelSection[];
  /**
   * 行程日程段（Day 1…）。存**原文行**（含 `##`/`###` 标题行与 `- 上午：…` 列表行）：
   * 2026-12-14 修——旧实现只认 /行程参考|每日安排/ 的标题，飞猪实际给的是
   * 「## 三天行程建议 + ### Day 1｜…」，导致整个按天日程被丢弃（sections 空、
   * dayPlan 空），正文里根本没有日程。这里按内容形态全量收下，渲染层降一级输出。
   */
  dayPlan?: string[];
  /** 最终给用户看的 Markdown：结构化渲染稿（唯一形态，2026-12-19 用户定稿） */
  markdown: string;
  /**
   * 配图目标（2026-12-19 动态结构）：原文全部 POI 链接名（住宿/交通排除），
   * 与结构化模型并行预取图片，避免「一天只配第一张图」把其余景点漏掉。
   */
  imageTargets?: string[];
}

// 条目行：兼容 **[名字](链接)**（飞猪原生）与 [名字](链接)（消毒后）两种形态；
// 2026-12-19 补：列表式条目 `- [名字](链接)`（住宿/通用分段常见，此前整段落进
// preamble 被当成段内散句丢掉——厦门实测住宿 5 条全丢）。
const AI_ITEM_RE = /^(?:[-*]\s+)?(?:\*\*)?\[([^\]]+)\]\(([^)]+)\)(?:\*\*)?\s*(.*)$/;
// 要点行：- **亮点**：…（标签放宽到任意非 * 内容，兼容「权衡」等）
const AI_NOTE_RE = /^(?:[-*]\s+)?\*\*([^*]+)\*\*\s*[:：]\s*(.+)$/;
// 纯名加粗行（无链接条目，消毒后 spot_entity 也落成这个形态）：可带列表前缀
const AI_BOLD_ITEM_RE = /^(?:[-*]\s+)?\*\*([^*]+)\*\*\s*$/;
// 按天小标题（加粗形态）：**Day 1｜抵达 + 中山路老城** / **第1天…**
const AI_BOLD_DAY_RE = /^\*\*\s*((?:Day|D)\s*\d+.*|第[一二三四五六七八九十百\d]+[天日].*?)\s*\*\*$/i;

/**
 * ai-search 成稿消毒（2026-12-14 用户反馈：满屏网址 + 机器串泄漏）。
 *
 * 1) `<spot_entity>name:兴义赵庄度假酒店;type=hotel;id:10092149</spot_entity>`
 *    —— 飞猪内部实体标记，会原样漏进正文变成机器串（用户看到的「JSON」）。
 *    取回 name 作纯文本，其余字段丢弃；绝不给没给链接的条目编造 URL。
 * 2) `**[名字](链接)**` → `[名字](链接)` —— 手机端行内 markdown 解析器的加粗
 *    分支不递归解析内层链接，外层加粗会把整个 router.feizhu.com 长链当文字
 *    顶出来（满屏网址的根因）；去掉外层加粗后客户端把链接渲染成可点击的名字，
 *    URL 藏进点击目标。
 */
export function sanitizeAiTravelMarkdown(md: string): string {
  return md
    .replace(/<spot_entity>([\s\S]*?)<\/spot_entity>/g, (_m: string, body: string) => {
      const name = /name[:：]\s*([^;；]+)/.exec(body)?.[1]?.trim() ?? "";
      return name;
    })
    .replace(/\*\*\[([^\]]+)\]\(([^)]+)\)\*\*/g, "[$1]($2)")
    // 消毒残渣清理：名字被取空时留下的孤立 ** 加粗对
    .replace(/\*\*\*\*/g, "");
}

/**
 * 解析 ai-search 的 Markdown 成稿（2026-12-14 重构：分段全量解析）。
 *
 * 上层只用它的**内容**（候选/配图目标），正文由结构化成稿链路渲染。这里按
 * 「### 分段标题 + 条目行 + 要点行」三层全量解析出候选（sections + dayPlan +
 * summary），不参与正文排版（2026-12-19 起正文只有结构化渲染一条路径）。
 * 价格/余票一律不从这里取（它自己也不保证）。
 */
export function parseAiTravelPlan(markdown: string): AiTravelPlan {
  const plan: AiTravelPlan = { attractions: [], hotels: [], flights: [], markdown };
  const sections: AiTravelSection[] = [];
  const summary: string[] = [];
  const dayPlan: string[] = [];
  const intro: string[] = [];
  let section: AiTravelSection | "summary" | "dayPlan" | null = null;
  let current: AiTravelPick | null = null;
  const lines = markdown
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  // 后面是不是紧跟「按天」子标题（Day 1 / 第1天）：区分「## 三天行程建议」这种
  // 日程容器（提前整段排最前）与「六、7 天行程建议」这种只有表格的正文分段
  const nextHeadingIsDay = (from: number): boolean => {
    for (let j = from + 1; j < lines.length; j++) {
      const m = /^#{1,6}\s*(.+)$/.exec(lines[j]!);
      if (!m) continue;
      const t = m[1]!.trim();
      return /^(?:Day|D)\s*\d+/i.test(t) || /^第[一二三四五六七八九十百\d]+[天日]/.test(t);
    }
    return false;
  };
  // 同一分段内是否用加粗行写按天日程（`**Day 1｜抵达 + 中山路老城**` 形态，2026-12-19
  // 厦门实测）：飞猪并非总把 Day 写成 ### 标题，这种形态下整段应进 dayPlan，绝不能
  // 把每个 Day 当成一个「景点条目」、把当天行程压成一句短评。
  const sectionHasBoldDay = (from: number): boolean => {
    for (let j = from + 1; j < lines.length; j++) {
      const l = lines[j]!;
      if (/^#{1,6}\s/.test(l)) return false;
      if (AI_BOLD_DAY_RE.test(l)) return true;
    }
    return false;
  };
  for (let li = 0; li < lines.length; li++) {
    const line = lines[li]!;
    // 分隔线（--- / *** / ___）不是正文内容：此前会被当条目要点或日程行漏进成稿
    if (/^([-*_])\1{2,}$/.test(line)) continue;
    const heading = /^#{1,6}\s*(.+)$/.exec(line);
    if (heading) {
      const title = heading[1]!.trim();
      const level = (heading[0]!.match(/^#+/)?.[0]?.length ?? 2);
      current = null;
      if (/总结|结语|小结/.test(title)) section = "summary";
      // 按天日程：飞猪实际形态是「## 三天行程建议」+「### Day 1｜…」（2026-12-14）。
      // 只认「行程参考」的旧判据会把整段日程丢掉，这里按标题形态全收。
      else if (/^(?:Day|D)\s*\d+/i.test(title) || /^第[一二三四五六七八九十百\d]+[天日]/.test(title)) {
        dayPlan.push(`${"#".repeat(level)} ${title}`);
        section = "dayPlan";
      } else if (
        /行程建议|行程安排|行程参考|日程|按天|每日安排|路线安排|玩法安排/.test(title) &&
        (nextHeadingIsDay(li) || sectionHasBoldDay(li))
      ) {
        // 只有后面真跟 Day 1/第1天 子标题（或加粗 Day 行）的才是「按天日程容器」，整段提前；
        // 「六、7 天行程建议」+表格 这类正文分段就地渲染（2026-12-18 二次修：
        // 只看标题关键词或级别，会把表格分段误抓进 dayPlan 提前到全文最前）。
        dayPlan.push(`${"#".repeat(level)} ${title}`);
        section = "dayPlan";
      } else {
        const kind: AiTravelSection["kind"] = /酒店|民宿|住宿/.test(title)
          ? "hotels"
          : /航班|机票|交通|去程|返程|车次|高铁|动车|中转/.test(title)
            ? "flights"
            : /景点|景区|游玩|玩法|乐园/.test(title)
              ? "attractions"
              : null;
        // 文档总标题（「## 哈尔滨 7 天冰雪温泉行程（上海出发）」）：首个带行程语义的
        // 标题、级别 ≤2 且不属于任何分类分段 → 存 title 置顶渲染，不能当普通分段
        // （它没有条目，会被 `!items.length` 整段丢掉）。
        // 2026-12-19 修正：「行程总览/行程框架/行程安排/行程建议」本身是分段标题
        // （下面常跟表格），不能误判成文档总标题，否则表格会挂到空 section=null 丢内容。
        const overviewHeading = /总览|概览|框架|日程|安排|建议|参考|清单|路线/.test(title);
        const looksLikeDocTitle =
          !plan.title &&
          sections.length === 0 &&
          dayPlan.length === 0 &&
          level <= 2 &&
          kind === null &&
          !overviewHeading &&
          /(行程|攻略|旅游|旅行|自由行|之旅|\d+\s*天)/.test(title);
        if (looksLikeDocTitle) {
          plan.title = title;
          section = null;
        } else {
          const known: AiTravelSection = { title, level, kind, items: [] };
          sections.push(known);
          section = known;
        }
      }
      continue;
    }
    if (section === "summary") {
      summary.push(line.replace(/^[-*]\s*/, ""));
      continue;
    }
    if (section === "dayPlan") {
      dayPlan.push(line);
      continue;
    }
    if (section) {
      // 表格行（「7 天行程建议」等）按原文整行保留，不参与条目/要点解析
      if (/^\|/.test(line)) {
        const sec = section as AiTravelSection;
        if (!sec.raw) sec.raw = [];
        // 去掉单元格里的加粗标记（**）后再保留，避免「**D1**」这类原始符号漏进正文
        sec.raw.push(line.replace(/\*\*/g, ""));
        continue;
      }
      const item = AI_ITEM_RE.exec(line);
      if (item) {
        current = { name: item[1]!.trim(), url: item[2]!.trim(), notes: [] };
        section.items.push(current);
        continue;
      }
      // 纯名加粗行（无链接条目，消毒后 spot_entity 也落成这个形态）：自成一条
      const boldName = AI_BOLD_ITEM_RE.exec(line);
      if (boldName && !AI_NOTE_RE.test(line)) {
        current = { name: boldName[1]!.trim(), notes: [] };
        section.items.push(current);
        continue;
      }
      const note = AI_NOTE_RE.exec(line);
      if (note && current) {
        current.notes!.push({ label: note[1]!.trim(), text: note[2]!.trim() });
        continue;
      }
      // 要点格式没对上但跟着条目的散文行：保留内容（无标签）
      if (current) {
        current.notes!.push({
          label: "",
          text: line.replace(/^[-*]\s*/, "").replace(/\*\*/g, "").trim(),
        });
        continue;
      }
      // 段内条目之前的普通段落（如「飞猪航线数据显示…」）：旧实现记 dropped
      // 按所属分段保留（preamble），不丢内容。
      const leftover = line.replace(/^[-*>\s]+/u, "").trim();
      if (leftover) {
        const sec = section as AiTravelSection;
        if (!sec.preamble) sec.preamble = [];
        sec.preamble.push(leftover);
      }
      continue;
    }
    // 首个标题之前的正文 = 总述（此前丢弃，2026-12-14 补回）；文档标题后的
    // 引用提示行（「> 以下内容基于飞猪搜索结果整理…」）同样归入总述，去掉引用符
    intro.push(line.replace(/^[-*>\s]+/u, "").trim());
  }
  plan.sections = sections;
  if (dayPlan.length) plan.dayPlan = dayPlan;
  if (intro.length) plan.intro = intro.join("\n");
  const picksOf = (kind: NonNullable<AiTravelSection["kind"]>): AiTravelPick[] =>
    sections.flatMap((s) => (s.kind === kind ? s.items : []));
  const dedupe = (list: AiTravelPick[], cap: number): AiTravelPick[] => {
    const seen = new Set<string>();
    const out: AiTravelPick[] = [];
    for (const p of list) {
      const key = p.name.toLowerCase();
      if (!p.name || seen.has(key)) continue;
      seen.add(key);
      // reason 口径与旧版一致：推荐理由/亮点合并、截 120（候选面用）；notes 保留全文
      const reasonTexts = (p.notes ?? [])
        .filter((n) => n.label === "推荐理由" || n.label === "亮点")
        .map((n) => n.text);
      const reason = reasonTexts.join("；");
      out.push({
        ...p,
        reason: reason ? reason.slice(0, 120) : undefined,
      });
      if (out.length >= cap) break;
    }
    return out;
  };
  // 未命中关键词的条目分段（如「二、看冰雪（冰雕 / 雪雕）」「三、玩雪 / 滑雪」「四、泡温泉」）
  // 本质仍是推荐景点：归为 attractions，统一走 名→一句→图 布局与配图解析（2026-12-18）。
  // 2026-12-19 修正：飞猪会把住宿按片区起标题（「松北区（冰雪大世界/太阳岛片区，
  // 冰雪行程首选）」「温泉度假（泡汤专属）」），标题不带「酒店/住宿」字样但条目名
  // 全是酒店/度假村——不能一律当景点塞配图，按条目名多数票判住宿。
  const HOTEL_NAME_RE =
    /酒店|饭店|宾馆|民宿|客栈|公寓|青旅|度假村|Club\s*Med|希尔顿|万豪|香格里拉|洲际|皇冠假日|凯悦|喜来登|威斯汀|亚朵|全季|如家|汉庭|锦江之星|维也纳|丽枫|铂尔曼|温德姆|雅高/i;
  for (const s of sections) {
    if (s.kind || s.items.length === 0) continue;
    const hotelish = s.items.filter((it) => HOTEL_NAME_RE.test(it.name)).length;
    s.kind = hotelish * 2 > s.items.length ? "hotels" : "attractions";
  }
  plan.attractions = dedupe(picksOf("attractions"), 6);
  plan.hotels = dedupe(picksOf("hotels"), 4);
  plan.flights = dedupe(picksOf("flights"), 4);
  if (summary.length) plan.summary = summary.join("\n").slice(0, 600);
  return plan;
}

/**
 * C（2026-12-14 提速）：ai-search 问句归一化，让「同一件事换个说法」命中同一份成稿。
 *
 * 背景：ai-search 一次稳定 21~23s，用户等不及开口打断 / 换句话重说，原实现用
 * 原始问句做缓存 key（`ai-plan|${q}`），措辞差一个字就必然 miss，再等 20 秒——
 * 这是「重复发送 + 一直转圈」的诱发点之一。
 *
 * 归一化只抹**表述噪声**，不动任何实词：全半角统一、去空白、去标点、去
 * 「帮我/请/麻烦」类口头前缀。城市、天数、人数、预算、偏好只要有任何差异，
 * 归一化后仍然不同 → 一定 miss，绝不会把 A 城的方案复用给 B 城。
 *
 * 作用域不变：真正的存储在 `cached()` 里，key 仍带当前对话标识，跨对话不复用
 * （2026-12-12 用户定调「缓存只在当前对话内有效」）。这里只扩大**同对话内**
 * 的命中面。
 */
function normalizePlanQuery(q: string): string {
  return q
    .normalize("NFKC")
    .toLowerCase()
    // 口头前缀（可叠加，如「麻烦帮我」）：循环剥到没有为止
    .replace(/^(请|麻烦|帮我|帮忙|我想|我想要|我要|能不能|可以帮我|可以)\s*/u, "")
    .replace(/^(请|麻烦|帮我|帮忙|我想|我想要|我要|能不能|可以帮我|可以)\s*/u, "")
    .replace(/[\s\u3000]+/gu, "")
    .replace(/[，。！？、；：,.!?;:'"“”‘’()（）\[\]【】~～\-—_/\\|]/gu, "");
}

/**
 * 需求对齐后一次性问 ai-search，拿一份给用户看的 Markdown 成稿 + 解析出的候选。
 *
 * 唯一成稿路径（2026-12-19 用户定稿）：ai-search 原文 → 一次模型结构化 → 守恒校验
 * → 自有渲染。没有第二条渲染路径：ai-search、结构化、校验任一步失败都返回 null，
 * 上层如实失败（不换版式、不退回原文/老引擎）。
 */
export async function lookupAiTravelAdvice(
  query: string,
  runnerFn: FlyAiRunner = runner,
  opts?: {
    actorId?: string;
    /**
     * 景点配图解析回调（2026-12-19 并行工程）：传入后与结构化模型**同时起飞**，
     * 渲染时带图；两者互不依赖（配图只看条目名，结构化只归类改写）。
     */
    resolveImages?: (plan: AiTravelPlan) => Promise<Record<string, string>>;
  },
): Promise<AiTravelPlan | null> {
  const q = (query ?? "").trim();
  if (q.length < 6) return null;
  // C：同对话内「同义问句」共享一份成稿（归一化只抹表述噪声，不串业务参数）。
  const normalized = normalizePlanQuery(q);
  const key = `ai-plan|${normalized || q}`;
  try {
    return await cached(key, CACHE_TTL_MS.attraction, async () => {
      // 失败用「快失败」缓存（60s）而不是把 null 当成功缓存 10 分钟：没有兜底路径后，
      // 一次模型抽风不该让同一问句十分钟内都出不了稿。
      const fail = (reason: string): never => {
        throw new Error(`ai-plan: ${reason}`);
      };
      // ai-search 是一次完整语义搜索+成稿，线上实测稳定 21~23s，给 60s 留波动余量。
      const res = await runnerFn(["ai-search", "--query", q], 60_000);
      if (!res.ok || !res.stdout.trim()) return fail("ai-search 无输出");
      let env: unknown;
      try {
        env = JSON.parse(res.stdout);
      } catch {
        return fail("ai-search 返回不是合法 JSON");
      }
      if (!isRecord(env)) return fail("ai-search 返回形状不对");
      if (env.status !== undefined && Number(env.status) !== 0) {
        return fail(`ai-search status=${String(env.status)}`);
      }
      const data = env.data ?? env.result;
      let md = "";
      if (typeof data === "string") md = data;
      else if (isRecord(data)) md = strOf(data, "markdown") || strOf(data, "content") || strOf(data, "text");
      if (!md.trim()) return fail("ai-search 正文为空");
      const sanitized = sanitizeAiTravelMarkdown(md);
      // 解析只保留候选（景点/酒店/航班）与配图目标，正文一律由结构化渲染。
      const plan = parseAiTravelPlan(sanitized);
      plan.imageTargets = collectPlanImageNames(sanitized);

      const parallelStartedAt = Date.now();
      const imagesPromise: Promise<Record<string, string>> = opts?.resolveImages
        ? opts.resolveImages(plan).catch(() => ({}))
        : Promise.resolve({});
      const [structured, images] = await Promise.all([
        structureAiTravelPlan(sanitized, opts?.actorId),
        imagesPromise,
      ]);
      if (opts?.resolveImages) {
        console.info(
          `[ai-plan] 结构化+配图并行完成 ${Date.now() - parallelStartedAt}ms（配图 ${Object.keys(images).length} 张，已内嵌渲染）`,
        );
      }
      if (!structured) return fail("结构化未产出合格成稿");
      // 模型可能改写景点名：用原文「链接 → 名字」表回查，配图 key 不错位。
      const sourceNameByUrl = new Map(
        collectSourceSpots(sanitized)
          .filter((s): s is { name: string; url: string } => !!s.url)
          .map((s) => [s.url, s.name]),
      );
      // 模型在正文里写了、原文却没有链接/bold 的 POI（中央大街、极地公园…）：
      // 第一轮配图按原文链接名抓，抓不到这些名字；这里补抓一轮，5s 封顶，
      // 拿不到就照常渲染（宁缺图不拖慢成稿）。
      if (opts?.resolveImages) {
        const sourceNames = new Set(sourceNameByUrl.values());
        const missing = collectStructuredSpotNames(structured)
          .filter((n) => !images[n] && !sourceNames.has(n))
          .slice(0, 10);
        if (missing.length) {
          const more = await Promise.race([
            opts
              .resolveImages({ ...plan, imageTargets: missing })
              .catch(() => ({}) as Record<string, string>),
            new Promise<Record<string, string>>((resolve) => setTimeout(() => resolve({}), 5_000)),
          ]);
          if (Object.keys(more).length) {
            Object.assign(images, more);
            console.info(
              `[ai-plan] 补抓无链接景点配图 ${Object.keys(more).length}/${missing.length} 张`,
            );
          }
        }
      }
      plan.markdown = renderStructuredTravelPlan(structured, images, sourceNameByUrl);
      if (plan.markdown.trim().length < 20) return fail("成稿过短");
      return plan;
    });
  } catch (err) {
    // 单一路径失败：返回 null，由上层如实失败（不换版式、不回退老引擎）。
    console.warn("[ai-plan] 本次不出稿:", err instanceof Error ? err.message : err);
    return null;
  }
}

// ──────────────────────────── 往返大交通 ────────────────────────────

interface TransportOption {
  mode: "flight" | "train";
  amount: number;
  label: string;
  /** 单程最短耗时（分钟） */
  durationMin: number;
  /** 转机经停枢纽（两段拼接选项时有值） */
  viaHub?: string;
  /** 转机两段明细（拼进 note，如实标注） */
  legsNote?: string;
  /** 该选项的真实航段（平台返回的 journeys[].segments 全量，含中转段） */
  segments?: TransportLegDetail[];
  /** amount 是去程单程价（往返查询无票源时的退路），不是往返总价 */
  oneWay?: boolean;
}

/**
 * 航班/火车原始条目：单飞 + 共享缓存。
 *
 * 同一份数据此前被两条链路各打一次：行程核价（searchTransportOption）与
 * 订票选择卡（searchTransportOptionsDetail），两者的 CLI 参数本来就一样，
 * 只是进程内缓存键前缀不同。这里统一成「命令 + 参数」一份原文，参数相同
 * 就只出网一次。
 *
 * 返回值区分「查不到」与「调用失败」：查不到是正常结果（该航线没票），
 * 调用失败才值得熔断——多程拼接靠这个区别决定要不要继续试枢纽。
 */
async function fetchJourneyItems(
  args: string[],
  runnerFn: FlyAiRunner,
): Promise<{ items: Array<Record<string, unknown>> | null; error: boolean }> {
  const key = `journey|${args.join("|")}`;
  try {
    const items = await cached(key, CACHE_TTL_MS.transport, async () => {
      const res = await callFlyAi(runnerFn, args);
      if ("error" in res) return null;
      return res.items;
    });
    return { items, error: items === null };
  } catch {
    return { items: null, error: true };
  }
}

/**
 * 大交通查询（2026-12-13 定稿）：默认只查「出发日 → 目的地」单程；用户明确
 * 要往返时（会话里先问过）才带 --back-date 查往返总价。
 *
 * 此前一律先带 --back-date 查往返、查不到再退单程：同一航线一次规划打两次 CLI，
 * 而 flyai 1.0.16 的往返查询对大量日期组合直接回「本次查询范围内暂无票源」——
 * 明明直飞有票，方案里却写成「经上海转机」。现在往返与否由用户先定，金额口径
 * 如实标注：往返查询无票时不冒充往返价。
 */

async function searchTransportOption(
  cmd: "search-flight" | "search-train",
  mode: "flight" | "train",
  origin: string,
  destination: string,
  startDate?: string,
  runnerFn: FlyAiRunner = runner,
  opts: {
    /** 拼接多程时：只接受在该时刻之后起飞的班次（带最小衔接缓冲） */
    afterISO?: string;
    onError?: () => void;
    /** 直飞/中转交给平台判定：1=直达，2=中转（见 flyai search-flight --help） */
    journeyType?: 1 | 2;
    /** 返程日期：用户要往返票时才带（--back-date），价格即往返总价 */
    backDate?: string;
  } = {},
): Promise<TransportOption | null> {
  const args = [cmd, "--origin", origin, "--destination", destination, "--sort-type", "3"];
  // 多程拼接时不能锁死某一天（上一段可能深夜到达，下一段要到次日才飞）：
  // 改用日期区间，从「上一段到达日」起留 2 天窗口，再靠 opts.afterISO 精确过滤。
  const afterDate = (opts.afterISO ?? "").slice(0, 10);
  if (afterDate) {
    const start = startDate && startDate > afterDate ? startDate : afterDate;
    const end = new Date(Date.parse(`${start}T00:00:00Z`) + 2 * 86_400_000)
      .toISOString()
      .slice(0, 10);
    args.push("--dep-date-start", start, "--dep-date-end", end);
  } else if (startDate) {
    args.push("--dep-date", startDate);
  }
  if (mode === "flight" && opts.journeyType) {
    args.push("--journey-type", String(opts.journeyType));
  }
  const roundTrip = !!opts.backDate;
  if (roundTrip) args.push("--back-date", opts.backDate!);
  const minDepMs = opts.afterISO
    ? Date.parse(opts.afterISO) + MIN_CONNECTION_BUFFER_MS
    : Number.NEGATIVE_INFINITY;
  const { items, error } = await fetchJourneyItems(args, runnerFn);
  if (error) opts.onError?.();
  if (!items || items.length === 0) return null;
  let best: TransportOption | null = null;
  for (const item of items) {
    const price = parsePriceCny(
      mode === "flight"
        ? (item.ticketPrice ?? item.adultPrice ?? item.price)
        : (item.price ?? item.ticketPrice ?? item.adultPrice),
    );
    if (!Number.isFinite(price) || price <= 0) continue;
    const journeys = Array.isArray(item.journeys) ? item.journeys : [];
    const first = isRecord(journeys[0]) ? journeys[0] : null;
    const segments = first && Array.isArray(first.segments) ? first.segments : [];
    // 关键（2026-12-11）：飞猪会把「中转 itinerary」也塞进 segments[]，此前只读
    // segments[0]，把「上海→吉隆坡→马累」误当成「上海→马累直飞」——中间航程
    // 全被吞掉。这里解出全部航段，中转站同样来自真实数据。
    const legs = segments
      .map((s) => legDetailOf(isRecord(s) ? s : null))
      .filter((l): l is TransportLegDetail => !!l);
    const seg = isRecord(segments[0]) ? segments[0] : null;
    const durationMin =
      Number(strOf(first, "totalDuration") || strOf(seg, "duration")) || 0;
    // 多程拼接：上一段到达后不足 2 小时的班次直接跳过（分开出票，需自转）
    const depISO = legs[0]?.depISO;
    if (Number.isFinite(minDepMs) && depISO && Date.parse(depISO) < minDepMs) continue;
    const codes = legs.map((l) => l.no).filter((n): n is string => !!n);
    const carriers = Array.from(new Set(legs.map((l) => l.carrier).filter((c): c is string => !!c)));
    const viaCities = legs.slice(0, -1).map((l) => l.to).filter(Boolean);
    const tripKind = roundTrip ? "往返" : "单程";
    const label =
      mode === "flight"
        ? `${tripKind}机票${codes.length ? `（${carriers[0] ?? ""} ${codes.join(" / ")}）` : ""}${
            viaCities.length ? ` 经${viaCities.join("、")}转机` : ""
          }`
        : `${tripKind}火车票${codes.length ? `（${codes.join(" / ")}）` : ""}`;
    const candidate: TransportOption = {
      mode,
      amount: Math.round(price),
      label,
      durationMin,
      ...(viaCities.length ? { viaHub: viaCities.join("、") } : {}),
      ...(legs.length ? { segments: legs } : {}),
      ...(roundTrip ? {} : { oneWay: true }),
    };
    if (!best || candidate.amount < best.amount) best = candidate;
  }
  return best;
}

/**
 * 多程中转（2026-12-11）：目的地没有直飞、单枢纽两段也拼不出票时（典型：
 * 兴义→马尔代夫，需要 兴义→贵阳→上海→马累），继续拼「出发地→枢纽1→枢纽2
 * →目的地」。每一段都走 flyai 实查，平台自己解析出的中转航段也一并展开；
 * 查不到的段绝不编造，拼不齐就不出方案。
 *
 * 预算（2026-12-12）：多程是兜底路径，穷举很贵。这里改成「先两段、再三段」
 * 两轮——只要两段方案已经拼出来，就完全不跑三段；再加总查询上限与连续失败
 * 熔断，避免 CLI 掉线时把预算烧光（原来最坏 16 次串行）。
 */
async function lookupMultiHopTransfers(args: {
  origin: string;
  destination: string;
  startDate?: string;
  endDate?: string;
  originRegion?: string;
  runnerFn: FlyAiRunner;
}): Promise<TransportOption[]> {
  // 缺省份时补一次地理编码：会话链路会带 originRegion，但预订/机票搜索
  // 路径只有城市名。没有省份就选不到省会枢纽（兴义靠贵阳接全国）。
  let region = (args.originRegion ?? "").trim();
  if (!region) {
    const geo = await geocodeCity(args.origin).catch(() => null);
    region = (geo?.admin1 ?? "").trim();
  }
  const hubs = transferHubCandidates(args.origin, region, 4);
  if (hubs.length === 0) return [];
  /** 单次拼接的查询预算：12 次 ≈ 18s，已是能接受的上限。 */
  const MULTIHOP_MAX_QUERIES = 12;
  /** 连续「调用失败」熔断：CLI/网络挂了就别继续烧调用次数（查不到航线不算失败）。 */
  const MULTIHOP_MAX_CONSECUTIVE_FAILURES = 3;
  let queries = 0;
  let consecutiveFailures = 0;
  const circuitOpen = () => consecutiveFailures >= MULTIHOP_MAX_CONSECUTIVE_FAILURES;
  const search = async (from: string, to: string, afterISO?: string) => {
    if (queries >= MULTIHOP_MAX_QUERIES || circuitOpen()) return null;
    queries += 1;
    const leg = await searchTransportOption(
      "search-flight",
      "flight",
      from,
      to,
      args.startDate,
      args.runnerFn,
      {
        ...(afterISO ? { afterISO } : {}),
        onError: () => {
          consecutiveFailures += 1;
        },
      },
    );
    if (leg) consecutiveFailures = 0;
    return leg;
  };
  /** 一段行程的最后到达时刻（多段中转取最后一段），用于下一段的最小衔接过滤。 */
  const arrivalISO = (l: TransportOption): string | undefined => {
    const segs = l.segments ?? [];
    return segs.length > 0 ? segs[segs.length - 1]?.arrISO : undefined;
  };
  const build = (legs: TransportOption[], cities: string[]): TransportOption => {
    const oneWay = legs.some((l) => l.oneWay);
    return {
      mode: "flight" as const,
      amount: legs.reduce((sum, l) => sum + l.amount, 0),
      durationMin:
        legs.reduce((sum, l) => sum + l.durationMin, 0) + Math.max(0, legs.length - 1) * 90,
      ...(cities.length ? { viaHub: cities.join("、") } : {}),
      label: `转机${oneWay ? "单程" : "往返"}机票（经${cities.join("、")}）`,
      // 逐段写清真实航段（含平台解析的中转段）：兴义→贵阳 GY7132；贵阳→上海 9C8886…
      legsNote: legs
        .map((l) => {
          const segs = l.segments ?? [];
          return segs.length > 0
            ? segs.map((s) => `${s.from}→${s.to}${s.no ? ` ${s.no}` : ""}`).join(" / ")
            : l.label.replace(/（.*?）/g, "").replace(/\s+/g, "");
        })
        .join("；"),
      segments: legs.flatMap((l) => l.segments ?? []),
      ...(oneWay ? { oneWay: true } : {}),
    };
  };
  // 第一跳：只有真能飞到的枢纽才继续往下找。
  // 串行发 CLI：flyai 在 Windows 上并发多进程时退出码/输出不稳定（实测 4 路
  // 并发会整批拿不到结果），多程本来就是兜底路径，稳比快重要（结果有缓存）。
  const firstLegs: Array<TransportOption | null> = [];
  for (const h of hubs) {
    firstLegs.push(await search(args.origin, h));
  }
  const hop1 = hubs
    .map((hub, i) => ({ hub, leg: firstLegs[i] }))
    .filter((x): x is { hub: string; leg: TransportOption } => !!x.leg)
    .sort((a, b) => a.leg.amount - b.leg.amount)
    .slice(0, 2);
  const out: TransportOption[] = [];
  for (const a of hop1) {
    if (queries >= MULTIHOP_MAX_QUERIES || circuitOpen()) break;
    const afterFirst = arrivalISO(a.leg);
    // 第一轮：两段方案（出发地→枢纽→目的地，下一段必须接得上）
    const direct2 = await search(a.hub, args.destination, afterFirst);
    if (direct2) out.push(build([a.leg, direct2], [a.hub]));
  }
  // 第二轮：三段方案（出发地→枢纽1→枢纽2→目的地）。
  // 已有两段方案时只对「最便宜的枢纽」展开：原来两个枢纽都穷举（最坏 16 次），
  // 而更便宜的链通常就在最便宜枢纽这一支；两段全拼不出时才逐个枢纽全试。
  const expandHops = out.length > 0 ? hop1.slice(0, 1) : hop1;
  for (const a of expandHops) {
    if (queries >= MULTIHOP_MAX_QUERIES || circuitOpen()) break;
    const afterFirst = arrivalISO(a.leg);
    const secondLegs: Array<{ hub2: string; leg: TransportOption | null }> = [];
    for (const h2 of hubs.filter((h) => h !== a.hub)) {
      if (queries >= MULTIHOP_MAX_QUERIES || circuitOpen()) break;
      secondLegs.push({ hub2: h2, leg: await search(a.hub, h2, afterFirst) });
    }
    const hop2 = secondLegs
      .filter((x): x is { hub2: string; leg: TransportOption } => !!x.leg)
      .sort((x, y) => x.leg.amount - y.leg.amount)
      .slice(0, 2);
    for (const b of hop2) {
      const last = await search(b.hub2, args.destination, arrivalISO(b.leg));
      if (last) out.push(build([a.leg, b.leg, last], [a.hub, b.hub2]));
    }
  }
  return out.sort((a, b) => a.amount - b.amount).slice(0, 3);
}

// ──────────────────────── 大交通多选项（预订选择卡，2026-10-27） ────────────────────────

/** 单段（去程/返程）真实时刻明细（来自飞猪 journeys[].segments[]，不臆造）。 */
export interface TransportLegDetail {
  from: string;
  to: string;
  /** 航班号/车次（如 9C6515 / G123） */
  no?: string;
  /** 航司/车型（春秋/复兴号） */
  carrier?: string;
  /** 舱位/席别（经济舱/二等座） */
  seat?: string;
  /** 出发/到达日期（YYYY-MM-DD；与请求日期不一致时如实带出） */
  date?: string;
  /** 出发/到达时刻（HH:mm） */
  dep?: string;
  arr?: string;
  /** ISO 时刻（2026-10-30T17:40:00），接驳提醒/TransferSegment 直接消费 */
  depISO?: string;
  arrISO?: string;
  /** 出发/到达机场车站（如「萧山国际机场」） */
  fromStation?: string;
  toStation?: string;
  /** 段耗时（分钟） */
  durationMin?: number;
}

/** 预订选择卡的大交通选项：车次/航班、真实时刻与票价（价取不到如实置 null）。 */
export interface TransportOptionDetail {
  mode: "flight" | "train";
  /** 车次号（G123）或航班号（EU2260）；多段中转取第一段号 */
  no?: string;
  /** 航司简称/车型（成都航/普快） */
  carrier?: string;
  /** 去程（出发地 → 目的地） */
  outbound?: TransportLegDetail;
  /** 返程（目的地 → 出发地；查了返程日期才有） */
  inbound?: TransportLegDetail;
  /** 去程全部航段（平台返回的 segments[] 全量，含中转段；单段即直飞） */
  segments?: TransportLegDetail[];
  /** 单人单程价（去程）；null=平台未公布（体验模式脱敏），上层如实标「待核价」 */
  amount: number | null;
  /** 去程耗时（分钟） */
  durationMin?: number;
  /** 飞猪下单页 */
  bookingUrl?: string;
  /** 转机经停枢纽（两段拼接选项时有值） */
  viaHub?: string;
  /** amount 是去程单程价：往返查询无票源、退成单程查到的，卡面必须标「单程」 */
  oneWay?: boolean;
}

function isoOf(dateTime: string): string | undefined {
  const m = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}):\d{2}$/.exec(dateTime.trim());
  return m ? `${m[1]}T${m[2]}:00` : undefined;
}

function legDetailOf(seg: Record<string, unknown> | null): TransportLegDetail | undefined {
  if (!seg) return undefined;
  const depISO = isoOf(strOf(seg, "depDateTime"));
  const arrISO = isoOf(strOf(seg, "arrDateTime"));
  const fromStation = strOf(seg, "depStationName");
  const toStation = strOf(seg, "arrStationName");
  const duration = Number(strOf(seg, "duration")) || 0;
  return {
    from: strOf(seg, "depCityName") || fromStation,
    to: strOf(seg, "arrCityName") || toStation,
    ...(strOf(seg, "marketingTransportNo") ? { no: strOf(seg, "marketingTransportNo") } : {}),
    ...(strOf(seg, "marketingTransportName") ? { carrier: strOf(seg, "marketingTransportName") } : {}),
    ...(strOf(seg, "seatClassName") ? { seat: strOf(seg, "seatClassName") } : {}),
    ...(depISO ? { date: depISO.slice(0, 10), depISO } : {}),
    ...(arrISO ? { arrISO } : {}),
    ...(depISO ? { dep: depISO.slice(11, 16) } : {}),
    ...(arrISO ? { arr: arrISO.slice(11, 16) } : {}),
    ...(fromStation ? { fromStation } : {}),
    ...(toStation ? { toStation } : {}),
    ...(duration > 0 ? { durationMin: duration } : {}),
  };
}

/** 飞猪 itemList 单条 → 预订卡选项（journeys[0]=去程、journeys[1]=返程）。 */
function transportDetailFromItem(
  mode: "flight" | "train",
  item: Record<string, unknown>,
  oneWay = false,
): TransportOptionDetail | null {
  const journeys = Array.isArray(item.journeys) ? item.journeys : [];
  const first = isRecord(journeys[0]) ? journeys[0] : null;
  const outSegs = first && Array.isArray(first.segments) ? first.segments : [];
  // 全量去程航段（含中转）：单段=直飞，多段=平台已解析好的中转 itinerary。
  const segments = outSegs
    .map((s) => legDetailOf(isRecord(s) ? s : null))
    .filter((l): l is TransportLegDetail => !!l);
  const outbound = segments[0];
  if (!outbound) return null;
  const second = isRecord(journeys[1]) ? journeys[1] : null;
  const inSegs = second && Array.isArray(second.segments) ? second.segments : [];
  const inbound = legDetailOf(isRecord(inSegs[0]) ? inSegs[0] : null);
  const firstSeg = isRecord(outSegs[0]) ? outSegs[0] : null;
  const priceRaw =
    mode === "flight"
      ? (item.ticketPrice ?? item.adultPrice ?? item.price)
      : (item.price ?? item.ticketPrice ?? item.adultPrice);
  const amount = parsePriceCny(priceRaw);
  const codes = segments.map((s) => s.no).filter((n): n is string => !!n);
  const carriers = Array.from(new Set(segments.map((s) => s.carrier).filter((c): c is string => !!c)));
  const viaCities = segments.slice(0, -1).map((s) => s.to).filter(Boolean);
  const no = codes.join(" / ");
  const carrier = carriers.join(" / ");
  const durationMin =
    Number(strOf(first, "totalDuration") || strOf(firstSeg, "duration")) || undefined;
  const bookingUrl = strOf(item, "jumpUrl") || undefined;
  return {
    mode,
    ...(no ? { no } : {}),
    ...(carrier ? { carrier } : {}),
    outbound,
    ...(segments.length > 1 ? { segments } : {}),
    ...(inbound ? { inbound } : {}),
    amount: Number.isFinite(amount) && amount > 0 ? Math.round(amount) : null,
    ...(durationMin && durationMin > 0 ? { durationMin } : {}),
    ...(bookingUrl ? { bookingUrl } : {}),
    ...(viaCities.length ? { viaHub: viaCities.join("、") } : {}),
    ...(oneWay ? { oneWay: true } : {}),
  };
}

/** 同一车次/航班同日期同时刻去重（体验模式不同日期重复出现的班次只留一条）。 */
function dedupeDetails(list: TransportOptionDetail[]): TransportOptionDetail[] {
  const seen = new Set<string>();
  const out: TransportOptionDetail[] = [];
  for (const o of list) {
    const key = `${o.no ?? ""}|${o.outbound?.date ?? ""}|${o.outbound?.dep ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(o);
  }
  return out;
}

async function searchTransportOptionsDetail(
  cmd: "search-flight" | "search-train",
  mode: "flight" | "train",
  origin: string,
  destination: string,
  startDate?: string,
  runnerFn: FlyAiRunner = runner,
  limit = 3,
  journeyType?: 1 | 2,
  /** 返程日期：用户要往返时传（价格即往返总价），不传=单程 */
  backDate?: string,
): Promise<TransportOptionDetail[]> {
  const args = [cmd, "--origin", origin, "--destination", destination, "--sort-type", "3"];
  if (startDate) args.push("--dep-date", startDate);
  if (mode === "flight" && journeyType) args.push("--journey-type", String(journeyType));
  if (backDate) args.push("--back-date", backDate);
  // 与行程核价共用同一份原始查询（参数相同就不再出网第二次）
  const { items } = await fetchJourneyItems(args, runnerFn);
  if (!items) return [];
  const details = items
    .map((it) => transportDetailFromItem(mode, it, !backDate))
    .filter((o): o is TransportOptionDetail => o !== null);
  const ranked = [...dedupeDetails(details)].sort((a, b) => {
    // 有实价者优先（价低在前）；都没价按原序（飞猪相关度）
    if (a.amount != null && b.amount != null) return a.amount - b.amount;
    if (a.amount != null) return -1;
    if (b.amount != null) return 1;
    return 0;
  });
  return ranked.slice(0, limit);
}

/**
 * 大交通候选列表（预订选择卡数据源）：机票与火车各取前 N 条真实班次（单程价）。
 * 机票先要直达，直达没票再要平台中转方案；两者都没有才自拼多程兜底。
 * 价格脱敏（体验模式）的选项保留但 amount=null，上层标「待核价」。
 */
export async function lookupTransportOptions(args: {
  origin: string;
  originRegion?: string;
  destination: string;
  startDate?: string;
  endDate?: string;
  runner?: FlyAiRunner;
  limit?: number;
  /** 只查点名的方式（省掉用不上的查询）；缺省机票 + 火车都查 */
  modes?: Array<"flight" | "train">;
  /**
   * 用户明确要往返票（会话里先问过）：带返程日查往返总价；
   * 缺省或 false = 只查单程（价格标「单程」）。
   */
  roundTrip?: boolean;
}): Promise<{ flights: TransportOptionDetail[]; trains: TransportOptionDetail[] }> {
  const origin = (args.origin ?? "").trim();
  const destination = (args.destination ?? "").trim();
  if (!origin || !destination || normalizeName(origin) === normalizeName(destination)) {
    return { flights: [], trains: [] };
  }
  const runnerFn = args.runner ?? runner;
  const limit = args.limit ?? 3;
  // 往返查询必须有返程日；没有返程日就按单程查（不编一个返程日期）。
  const backDate = args.roundTrip && args.endDate ? args.endDate : undefined;
  // 用户说了「坐高铁」就不再查机票与转机航段——调用方的结果池只取火车，机票查了
  // 也是白查（2026-12-13 实测：偏好高铁时 6 次查询里 4 次是机票/枢纽航段）。
  const modes = args.modes?.length ? args.modes : ["flight", "train"];
  const wantFlight = modes.includes("flight");
  const wantTrain = modes.includes("train");
  try {
    // 机票：先让平台查直达（--journey-type 1）；直达没票再要平台的中转方案
    // （--journey-type 2）。中转城市/航段全部来自平台返回，不再自己按枢纽拼。
    const flightPromise = (async (): Promise<TransportOptionDetail[]> => {
      if (!wantFlight) return [];
      const direct = await searchTransportOptionsDetail(
        "search-flight", "flight", origin, destination, args.startDate, runnerFn, limit, 1, backDate,
      );
      if (direct.length > 0) return direct;
      // 往返查询为空（平台对部分日期组合直接回「暂无票源」）：退一次单程，
      // 让用户至少看到真实航班，卡面由 oneWay 标记如实写「单程」。
      if (backDate) {
        const oneWay = await searchTransportOptionsDetail(
          "search-flight", "flight", origin, destination, args.startDate, runnerFn, limit, 1,
        );
        if (oneWay.length > 0) return oneWay;
      }
      return searchTransportOptionsDetail(
        "search-flight", "flight", origin, destination, args.startDate, runnerFn, limit, 2,
      );
    })();
    const [flights, trains] = await Promise.all([
      flightPromise,
      wantTrain
        ? searchTransportOptionsDetail(
            "search-train", "train", origin, destination, args.startDate, runnerFn, limit,
            undefined, backDate,
          )
        : Promise.resolve([] as TransportOptionDetail[]),
    ]);
    if (wantFlight && flights.length === 0) {
      // 平台直飞/单票中转都没有：按多程真实班次拼接（最多 3 段），每段带真实
      // 航班号与时刻，中转城市来自数据本身，不编造。
      const chains = await lookupMultiHopTransfers({
        origin,
        destination,
        startDate: args.startDate,
        endDate: args.endDate,
        originRegion: args.originRegion,
        runnerFn,
      });
      for (const chain of chains) {
        const segs = chain.segments ?? [];
        flights.push({
          mode: "flight" as const,
          amount: chain.amount,
          ...(segs.length
            ? { no: segs.map((s) => s.no).filter((n): n is string => !!n).join(" / ") }
            : {}),
          ...(segs[0] ? { outbound: segs[0] } : {}),
          ...(segs.length > 1 ? { segments: segs } : {}),
          ...(chain.durationMin ? { durationMin: chain.durationMin } : {}),
          ...(chain.viaHub ? { viaHub: chain.viaHub } : {}),
          ...(chain.oneWay ? { oneWay: true } : {}),
        });
      }
    }
    return { flights: flights.slice(0, limit + 2), trains: trains.slice(0, limit) };
  } catch {
    return { flights: [], trains: [] };
  }
}

// ──────────────────────── 酒店多选项（预订选择卡） ────────────────────────

/** 预订选择卡的酒店选项：真实在售酒店与房价（脱敏/未命中时 amount=null）。 */
export interface HotelOptionDetail {
  name: string;
  /** 每晚价；null=平台未公布（体验模式脱敏），上层如实标「待核价」 */
  amount: number | null;
  rating?: number;
  /** 飞猪档次标签（舒适型/高档型…） */
  star?: string;
  address?: string;
  /** 位置卖点（interestsPoi，如「近宽窄巷子景区」） */
  near?: string;
  image?: string;
  bookingUrl?: string;
  /** 平台坐标（酒店选择卡算「距行程中心」） */
  latitude?: number;
  longitude?: number;
  /** 价格口径说明（实时价/待核价原因），卡面原样展示 */
  note?: string;
  /** 来自用户在筛选卡勾选的酒店（置顶展示） */
  fromPicks?: boolean;
}

function hotelOptionFromItem(item: Record<string, unknown>, opts?: { fromPicks?: boolean }): HotelOptionDetail | null {
  const name = strOf(item, "name");
  if (!name) return null;
  const price = parsePriceCny(item.price ?? item.adultPrice);
  const rating = parsePriceCny(item.rate ?? item.score);
  const detailUrl = strOf(item, "detailUrl") || strOf(item, "bookingUrl") || undefined;
  const lat = parsePriceCny(item.latitude);
  const lon = parsePriceCny(item.longitude);
  return {
    name,
    amount: Number.isFinite(price) && price > 0 ? Math.round(price) : null,
    ...(Number.isFinite(rating) && rating > 0 ? { rating } : {}),
    ...(strOf(item, "star") ? { star: strOf(item, "star") } : {}),
    ...(strOf(item, "address") ? { address: strOf(item, "address") } : {}),
    ...(strOf(item, "interestsPoi") ? { near: strOf(item, "interestsPoi") } : {}),
    ...(strOf(item, "mainPic") ? { image: strOf(item, "mainPic") } : {}),
    ...(detailUrl ? { bookingUrl: detailUrl } : {}),
    ...(Number.isFinite(lat) && Number.isFinite(lon) && lat !== 0 && lon !== 0
      ? { latitude: lat, longitude: lon }
      : {}),
    ...(opts?.fromPicks ? { fromPicks: true } : {}),
  };
}

/**
 * 目的地酒店候选列表（住宿卡 / 住宿选择卡数据源）：
 * 用户要求（档次 + 位置 + 诉求关键词）合成同一次 search-hotel 查询，一次就
 * 返回多家满足要求的在售酒店；勾选酒店先在池里按名匹配，只有「点名要住某家」
 * 且不在池里时才为它补一次同名查询（会话住宿卡不传名字，恒为一次调用）。
 * 价格按住/退日期查；脱敏或未公布时 amount=null。
 *
 * 传了 center 时按「行程中心」取候选：以 poiName 为检出锚点、评分优先，
 * 只保留 maxDistanceKm 以内（无坐标的保留在末位，不因缺坐标被误杀）。
 */
export async function lookupHotelOptions(args: {
  city: string;
  /** 用户勾选的酒店/民宿名（优先精确询价，≤3） */
  names?: string[];
  checkIn?: string;
  checkOut?: string;
  tier?: HotelTier;
  /** 用户诉求关键词（如「海景」「泳池」「市中心」）：与档次合并进同一次查询 */
  keywords?: string;
  /** 行程中心：按中心挑附近的在售酒店（住宿选择卡） */
  center?: { latitude: number; longitude: number };
  /** 中心检索锚点（如行程首站景点名），用于让平台按位置收敛房源 */
  poiName?: string;
  /** 距中心上限（公里；仅 center 在场时生效） */
  maxDistanceKm?: number;
  /** 卡面总条数上限（含勾选置顶），默认 5 */
  limit?: number;
  /** 测试注入：替换 flyai CLI runner */
  runner?: FlyAiRunner;
}): Promise<HotelOptionDetail[]> {
  const city = (args.city ?? "").trim();
  if (!city) return [];
  const runnerFn = args.runner ?? runner;
  const limit = Math.max(3, args.limit ?? 5);
  const centerMode = !!args.center;
  try {
    const out: HotelOptionDetail[] = [];
    const seen = new Set<string>();
    const push = (o: HotelOptionDetail | null): void => {
      if (!o) return;
      const k = normalizeName(o.name);
      if (!k || seen.has(k)) return;
      seen.add(k);
      out.push(o);
    };
    const picks = (args.names ?? []).map((n) => n.trim()).filter(Boolean).slice(0, 3);
    const kw = (args.keywords ?? "").trim();
    const poiName = (args.poiName ?? "").trim();
    const stars = HOTEL_TIER_STARS[args.tier ?? "mid"];
    const searchOpts = {
      stars,
      ...(centerMode && poiName ? { poiName } : {}),
      // 按中心选酒店时评分优先（城市全域按价升序会把远郊低价店排到前面）
      sort: (centerMode ? "rate_desc" : "price_asc") as "rate_desc" | "price_asc",
      checkIn: args.checkIn,
      checkOut: args.checkOut,
    };
    // 一次查询（2026-12-13 定稿）：档次与诉求关键词合成同一组筛选条件。
    // 此前 tierPool / kwPool 各打一次，一张住宿卡就是 2 次 CLI；用户要的是
    // 「一次调用返回多家满足要求的酒店」。
    const pool = await searchHotels(
      city,
      { ...searchOpts, ...(kw ? { keywords: kw } : {}) },
      runnerFn,
    );
    // 关键词过窄导致无结果：退回同档在售池（只再打一次，且仅在真的为空时）。
    const tierPool =
      kw && pool.length === 0 ? await searchHotels(city, searchOpts, runnerFn) : pool;
    const poolHitOf = (name: string): HotelItem | undefined =>
      tierPool.find((h) => sameName(h.name, name));
    // 只有「用户点名要住某家」且不在池里时，才为它补一次同名查询。
    const missedPicks = picks.filter((name) => !poolHitOf(name));
    const pickLists = missedPicks.length
      ? await Promise.all(
          missedPicks.map((name) =>
            searchHotels(city, { keywords: name, checkIn: args.checkIn, checkOut: args.checkOut }, runnerFn),
          ),
        )
      : [];
    const pickHitOf = (name: string): HotelItem | undefined => {
      const inPool = poolHitOf(name);
      if (inPool) return inPool;
      const idx = missedPicks.indexOf(name);
      return idx < 0 ? undefined : pickLists[idx]?.find((h) => sameName(h.name, name));
    };
    picks.forEach((name) => {
      const hit = pickHitOf(name);
      if (!hit) return;
      const opt = hotelOptionFromItem({
        ...hit,
        // searchHotels 已折好 price/rating/star，直接复用字段名
        price: hit.price,
        rate: hit.rating,
      } as Record<string, unknown>);
      if (opt) push({ ...opt, fromPicks: true });
    });
    // 池内酒店补齐。center 模式下先收更大的池，排序/距离过滤后再截断——不能
    // 边收边截，否则远郊低价店会把中心附近的好酒店挤出候选。
    const poolLimit = centerMode ? Math.max(limit * 4, 12) : limit;
    for (const it of tierPool) {
      if (out.length >= poolLimit) break;
      push(
        hotelOptionFromItem({
          ...it,
          // searchHotels 用的是 rating 字段；hotelOptionFromItem 读 rate
          rate: it.rating,
        } as Record<string, unknown>),
      );
    }
    if (!centerMode) {
      // 有实价的排前面，勾选置顶的永远最先
      return out
        .slice(0, limit)
        .sort((a, b) => {
          if (a.fromPicks !== b.fromPicks) return a.fromPicks ? -1 : 1;
          if (a.amount != null && b.amount != null) return a.amount - b.amount;
          if (a.amount != null) return -1;
          if (b.amount != null) return 1;
          return 0;
        });
    }
    const c = args.center!;
    const maxKm = args.maxDistanceKm ?? Infinity;
    return out
      .map((o) => ({
        o,
        km:
          o.latitude != null && o.longitude != null
            ? haversineKm(c.latitude, c.longitude, o.latitude, o.longitude)
            : null,
      }))
      .filter((s) => s.km == null || s.km <= maxKm)
      .sort((a, b) => {
        if (a.o.fromPicks !== b.o.fromPicks) return a.o.fromPicks ? -1 : 1;
        const ra = a.o.rating ?? 0;
        const rb = b.o.rating ?? 0;
        if (ra !== rb) return rb - ra;
        const ka = a.km ?? Infinity;
        const kb = b.km ?? Infinity;
        if (ka !== kb) return ka - kb;
        const aa = a.o.amount ?? Infinity;
        const ab = b.o.amount ?? Infinity;
        return aa - ab;
      })
      .slice(0, limit)
      .map((s) => s.o);
  } catch {
    return [];
  }
}

/** 两点球面距离（公里）。 */
function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/**
 * 大交通总价（单人）。默认单程；用户明确要往返（roundTrip=true）时按返程日
 * 查往返总价，往返无票再退一次单程（如实标单程），绝不把去程价冒充往返。
 * 机票与火车并行查询，按「耗时 ≤12h 的选项中取最低价」选型：火车 38 小时
 * 这种极端行程即使便宜也不作为默认推荐。
 * 出发地无直飞（直飞查询为空）时，自动按枢纽候选查两段转机实价并同池比价，
 * 如实标注「经 X 转机」；两段也查不到 → null，上层如实标「未含」。
 * 缺出发地/日期查不到 → null。
 */
export async function lookupTransportPrice(args: {
  origin?: string;
  originRegion?: string;
  destination: string;
  startDate?: string;
  endDate?: string;
  /**
   * 用户明确要往返票（会话里先问过）：带返程日查往返总价。
   * 缺省/false = 单程（标签与说明都写「单程」）。
   */
  roundTrip?: boolean;
  /** 测试注入：替换 flyai CLI runner */
  runner?: FlyAiRunner;
}): Promise<LiveTransportPrice | null> {
  const origin = (args.origin ?? "").trim();
  const destination = (args.destination ?? "").trim();
  if (!origin || !destination || normalizeName(origin) === normalizeName(destination)) return null;
  const runnerFn = args.runner ?? runner;
  // 往返查询必须有返程日；没有返程日就只查单程（不编一个返程日期）。
  const backDate = args.roundTrip && args.endDate ? args.endDate : undefined;
  try {
    // 机票：直达一次（--journey-type 1，往返时带返程日）；直达没票再让平台给
    // 中转方案（type 2）。往返无票时先退一次单程——最多 2 次直飞机票调用。
    const flightPromise = (async (): Promise<TransportOption | null> => {
      const direct = await searchTransportOption(
        "search-flight",
        "flight",
        origin,
        destination,
        args.startDate,
        runnerFn,
        { journeyType: 1, ...(backDate ? { backDate } : {}) },
      );
      if (direct) return direct;
      if (backDate) {
        const oneWay = await searchTransportOption(
          "search-flight", "flight", origin, destination, args.startDate, runnerFn, { journeyType: 1 },
        );
        if (oneWay) return oneWay;
      }
      return searchTransportOption(
        "search-flight", "flight", origin, destination, args.startDate, runnerFn, { journeyType: 2 },
      );
    })();
    const trainPromise = searchTransportOption(
      "search-train", "train", origin, destination, args.startDate, runnerFn,
      { ...(backDate ? { backDate } : {}) },
    );
    const [flight, train] = await Promise.all([flightPromise, trainPromise]);
    let pool: TransportOption[] = [flight, train].filter((o): o is TransportOption => !!o);
    if (!flight) {
      const transfers = await lookupMultiHopTransfers({
        origin,
        destination,
        startDate: args.startDate,
        endDate: args.endDate,
        originRegion: args.originRegion,
        runnerFn,
      });
      pool = [...pool, ...transfers];
    }
    const reasonable = pool.filter((o) => o.durationMin === 0 || o.durationMin <= 12 * 60);
    const candidates = reasonable.length > 0 ? reasonable : pool;
    if (candidates.length === 0) return null;
    const chosen = candidates.reduce((a, b) => (a.amount <= b.amount ? a : b));
    const alternatives = candidates
      .filter((o) => o !== chosen)
      .map((o) => `${o.label.replace(/（.*?）/g, "")}${o.viaHub ? `经${o.viaHub}` : ""} ¥${o.amount}`);
    const hours = chosen.durationMin > 0 ? Math.round(chosen.durationMin / 60) : 0;
    const durationNote = hours > 0 ? `，单程约 ${hours} 小时` : "";
    const transferNote = chosen.viaHub
      ? `${origin}无直飞${destination}航班，已按经${chosen.viaHub}转机计价（${chosen.legsNote ?? "两段单订"}），候机时间未含`
      : "";
    return {
      amount: chosen.amount,
      mode: chosen.mode,
      label: chosen.label,
      ...(chosen.viaHub ? { viaHub: chosen.viaHub } : {}),
      note:
        `单价按 1 人计，${chosen.oneWay ? "单程" : "往返"}总价${durationNote}` +
        (transferNote ? `；${transferNote}` : "") +
        (alternatives.length ? `；另一方案：${alternatives.join("、")}` : "") +
        "，以下单页为准",
    };
  } catch {
    return null;
  }
}
