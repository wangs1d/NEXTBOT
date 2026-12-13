/**
 * 住宿选择卡（行程卡之后的确定性附卡）。
 *
 * 用户定稿：行程排好后单独出一张酒店卡，一次一张；卡上做三选一摘要比较，
 * 每行带「详情」入口进手机整页；数据只来自飞猪（flyai search-hotel 实时列表）。
 *
 * 数据边界（诚实优先）：
 *   - 名称/主图/评分/档次/地址/位置卖点/每晚价/飞猪详情页 = 列表字段，真实下发；
 *   - 房型、设施、图集不在 search-hotel 返回里（需要飞猪详情页），整页里如实
 *     引导「去飞猪看房型」，不编造房间与设施；
 *   - 体验模式价格脱敏时 nightly=null，卡面标「待核价」，绝不把脱敏价当实价。
 *
 * 距离口径：酒店坐标（平台返回）到行程中心（StoredTravelPlan.center）的
 * 直线距离，展示时标「距行程中心」而不是步行距离。
 */

import { addDaysISO, isValidISODate } from "./travel-date.js";
import {
  lookupHotelOptions,
  type HotelOptionDetail,
  type HotelTier,
} from "./travel-live-pricing.js";
import { travelMediaStore } from "./travel-media-store.js";
import type { StoredTravelPlan } from "./travel-plan-store.js";

/** 卡面最多展示几家（三选一，与设计稿一致）。 */
const MAX_HOTELS = 3;
/** 查询超时：飞猪慢时不拖住 done 帧，宁可不附卡也不让用户干等。 */
const LOOKUP_TIMEOUT_MS = 6_000;
/** 每家的图集上限（主图 + 媒体库官图）。 */
const MAX_IMAGES = 6;

export interface HotelSelectRow {
  name: string;
  /** 首图（主图或媒体库官图） */
  image?: string;
  /** 图集（整页轮播用；仅有主图时长度 1） */
  images?: string[];
  rating?: number;
  star?: string;
  address?: string;
  near?: string;
  latitude?: number;
  longitude?: number;
  /** 到行程中心的直线距离（公里，保留 1 位） */
  distanceKm?: number;
  /** 每晚价；null=平台未公布（体验模式脱敏） */
  nightly: number | null;
  /** 住宿总价（nightly × nights）；null=待核价 */
  total: number | null;
  bookingUrl?: string;
  /** 行程里本来就排了这家（默认选中） */
  fromPlan?: boolean;
}

export interface HotelSelectData {
  destination: string;
  checkIn: string;
  checkOut: string;
  nights: number;
  /** 「12月14日入住 · 12月18日退房 · 4 晚」 */
  dateLabel: string;
  center?: { latitude: number; longitude: number };
  /** 全部酒店都没有实价（体验模式脱敏） */
  pricePending: boolean;
  note: string;
  hotels: HotelSelectRow[];
}

export interface BuildHotelSelectCardInput {
  plan: StoredTravelPlan;
  timeoutMs?: number;
  /** 测试注入：替换飞猪查询 */
  lookup?: typeof lookupHotelOptions;
}

function normalizeName(name: string): string {
  return name.replace(/\s+/g, "").toLowerCase();
}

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

/** `2026-12-14` → `12月14日`（卡片日期标签；非法原样返回）。 */
function monthDayLabel(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return iso;
  return `${Number(m[2])}月${Number(m[3])}日`;
}

function tierOf(plan: StoredTravelPlan): HotelTier | undefined {
  const t = plan.budgetTier;
  if (t === "low") return "budget";
  if (t === "mid") return "mid";
  if (t === "high") return "luxury";
  return undefined;
}

/** 行程里排入的酒店名（按出现顺序去重，最多 MAX_HOTELS 个）。 */
export function planHotelNames(plan: StoredTravelPlan): string[] {
  const out: string[] = [];
  for (const day of plan.days ?? []) {
    for (const item of day.items ?? []) {
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (item.type !== "hotel" || !name) continue;
      if (!out.includes(name)) out.push(name);
      if (out.length >= MAX_HOTELS) return out;
    }
  }
  return out;
}

/** 行程里排入的第一站景点（作为飞猪「附近酒店」检索锚点；没有就退同城）。 */
function firstAttractionName(plan: StoredTravelPlan): string | undefined {
  for (const day of plan.days ?? []) {
    for (const item of day.items ?? []) {
      const name = typeof item.name === "string" ? item.name.trim() : "";
      if (item.type === "attraction" && name) return name;
    }
  }
  return undefined;
}

function withTimeout<T>(task: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`hotel lookup timeout ${timeoutMs}ms`)), timeoutMs);
    task.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function hotelRowOf(
  h: HotelOptionDetail,
  opts: {
    nights: number;
    city: string;
    center?: { latitude: number; longitude: number };
    picked: Set<string>;
  },
): HotelSelectRow {
  const media = travelMediaStore.imageUrls("hotel", h.name, undefined, opts.city);
  const pool = [h.image, ...media].filter(
    (u): u is string => typeof u === "string" && u.trim().length > 0,
  );
  const images = [...new Set(pool)].slice(0, MAX_IMAGES);
  const distanceKm =
    opts.center && h.latitude != null && h.longitude != null
      ? Math.round(
          haversineKm(opts.center.latitude, opts.center.longitude, h.latitude, h.longitude) * 10,
        ) / 10
      : undefined;
  return {
    name: h.name,
    ...(images[0] ? { image: images[0] } : {}),
    ...(images.length > 1 ? { images } : {}),
    ...(h.rating != null ? { rating: h.rating } : {}),
    ...(h.star ? { star: h.star } : {}),
    ...(h.address ? { address: h.address } : {}),
    ...(h.near ? { near: h.near } : {}),
    ...(h.latitude != null ? { latitude: h.latitude } : {}),
    ...(h.longitude != null ? { longitude: h.longitude } : {}),
    ...(distanceKm != null ? { distanceKm } : {}),
    nightly: h.amount,
    total: h.amount != null ? h.amount * opts.nights : null,
    ...(h.bookingUrl ? { bookingUrl: h.bookingUrl } : {}),
    ...(opts.picked.has(normalizeName(h.name)) || h.fromPicks ? { fromPlan: true } : {}),
  };
}

/**
 * 通用酒店候选查询（2026-12-12 抽出）：plan-session 交通定稿后的住宿卡与
 * 行程卡后的确定性附卡共用同一份 lookup + 行组装，口径一致不另编数据。
 */
export async function buildHotelSelectData(args: {
  city: string;
  checkIn: string;
  nights: number;
  /** 优先精确询价的酒店名（用户勾选/行程排入，≤3） */
  names?: string[];
  tier?: HotelTier;
  /** 用户住宿要求关键词（海景/泳池/市中心…）：与档次合并进同一次飞猪查询 */
  keywords?: string;
  center?: { latitude: number; longitude: number };
  poiName?: string;
  maxDistanceKm?: number;
  timeoutMs?: number;
  lookup?: typeof lookupHotelOptions;
}): Promise<HotelSelectData | null> {
  const city = (args.city ?? "").trim();
  const startDate = (args.checkIn ?? "").trim();
  if (!city || !isValidISODate(startDate)) return null;
  const nights = Math.max(1, args.nights);
  const checkOut = addDaysISO(startDate, nights);

  const names = (args.names ?? []).filter((n) => typeof n === "string" && n.trim());
  const picked = new Set(names.map(normalizeName));
  const lookup = args.lookup ?? lookupHotelOptions;

  let hotels: HotelOptionDetail[] = [];
  try {
    hotels = await withTimeout(
      lookup({
        city,
        names,
        checkIn: startDate,
        checkOut,
        ...(args.tier ? { tier: args.tier } : {}),
        ...(args.keywords ? { keywords: args.keywords } : {}),
        ...(args.center
          ? {
              center: args.center,
              maxDistanceKm: args.maxDistanceKm ?? 12,
              ...(args.poiName ? { poiName: args.poiName } : {}),
            }
          : {}),
        limit: MAX_HOTELS,
      }),
      args.timeoutMs ?? LOOKUP_TIMEOUT_MS,
    );
  } catch {
    return null;
  }
  if (!Array.isArray(hotels) || hotels.length === 0) return null;

  const rows = hotels
    .slice(0, MAX_HOTELS)
    .map((h) => hotelRowOf(h, { nights, city, center: args.center, picked }));
  if (rows.length === 0) return null;

  const pricePending = rows.every((r) => r.nightly == null);
  const note = pricePending
    ? "飞猪体验模式价格已脱敏，房价以下单页为准"
    : "房型与含税价来自飞猪，以下单页实价为准";

  return {
    destination: city,
    checkIn: startDate,
    checkOut,
    nights,
    dateLabel: `${monthDayLabel(startDate)}入住 · ${monthDayLabel(checkOut)}退房 · ${nights} 晚`,
    ...(args.center ? { center: args.center } : {}),
    pricePending,
    note,
    hotels: rows,
  };
}

/**
 * 行程 → 酒店选择卡载荷（extra.hotelSelect）；拿不到酒店时返回 null。
 *
 * 候选 = 行程里排的酒店（同名精确查，置顶）+ 同城同档在售酒店补齐，
 * 与规划期「住宿候选」同一口径，不另编酒店。
 */
export async function buildHotelSelectCard(
  input: BuildHotelSelectCardInput,
): Promise<Record<string, unknown> | null> {
  const plan = input.plan;
  const city = (plan.destination ?? "").trim();
  const startDate = (plan.startDate ?? "").trim();
  if (!city || !isValidISODate(startDate)) return null;
  const nights = Math.max(1, (plan.days?.length ?? 1) - 1);

  const center =
    plan.center && Number.isFinite(plan.center.latitude) && Number.isFinite(plan.center.longitude)
      ? plan.center
      : undefined;
  const data = await buildHotelSelectData({
    city,
    checkIn: startDate,
    nights,
    names: planHotelNames(plan),
    tier: tierOf(plan),
    ...(center ? { center } : {}),
    ...(firstAttractionName(plan) ? { poiName: firstAttractionName(plan)! } : {}),
    timeoutMs: input.timeoutMs,
    lookup: input.lookup,
  });
  if (!data) return null;
  const rows = data.hotels;

  return {
    title: "住哪",
    // 旧客户端兜底：通用卡也能读出三家与报价
    items: rows.map((r) => ({
      type: "num",
      text: `${r.name}${r.rating != null ? ` · ${r.rating} 分` : ""} · ${
        r.nightly != null ? `¥${r.nightly}/晚` : "待核价"
      }`,
    })),
    footer: data.note,
    cardType: "travel_hotel_select",
    extra: { hotelSelect: data },
  };
}
