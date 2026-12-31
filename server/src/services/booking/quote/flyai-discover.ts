/**
 * 飞猪 FlyAI 全场景发现（只读检索）：把 flyai CLI 的 8 条子命令收成一个统一入口。
 *
 * 为什么不只服务旅游规划：飞猪 CLI 本身就是全品类旅行检索能力（酒店/机票/火车票/
 * 景点/旅游商品/万豪套餐/万豪酒店/自然语言语义搜索）。规划 skill 只是把这些能力
 * 编排成完整流程的一个消费者；用户平时直接问「故宫门票多少钱」「三亚周边一日游」
 * 「万豪在三亚有哪些酒店」也应该能命中对应垂直场景，而不是被塞回规划或凭常识作答。
 *
 * 场景 → 子命令：
 *   hotel          → search-hotel            酒店列表（含实时价与详情链接）
 *   marriott_hotel → search-marriott-hotel   万豪集团旗下酒店
 *   flight         → search-flight           机票（含中转航段）
 *   train          → search-train            火车票
 *   attraction     → search-poi              景点/门票（ticketInfo.price）
 *   product        → keyword-search          旅游商品/玩乐/一日游/门票套餐
 *   package        → search-marriott-package 万豪酒店套餐
 *   auto           → ai-search               自然语言完整语义搜索
 *
 * 诚实边界：价格只取平台返回的完整数字（体验模式的「¥2x」脱敏价不算数）；
 * 平台没给的字段留空，不补造。调用失败/参数不足一律 ok:false 如实带原因。
 */

import {
  callFlyAi,
  createDefaultFlyAiRunner,
  isRecord,
  isTrialMode,
  parsePriceCny,
  strOf,
  type FlyAiRunner,
} from "./flyai-quote-source.js";

export const FLYAI_DISCOVER_SCENES = [
  "hotel",
  "marriott_hotel",
  "flight",
  "train",
  "attraction",
  "product",
  "package",
  "auto",
] as const;

export type FlyaiDiscoverScene = (typeof FLYAI_DISCOVER_SCENES)[number];

/** 场景中文名（工具回执/日志用）。 */
export const FLYAI_DISCOVER_SCENE_LABELS: Record<FlyaiDiscoverScene, string> = {
  hotel: "酒店",
  marriott_hotel: "万豪酒店",
  flight: "机票",
  train: "火车票",
  attraction: "景点门票",
  product: "旅游商品",
  package: "万豪套餐",
  auto: "语义搜索",
};

export interface FlyaiDiscoverInput {
  scene: FlyaiDiscoverScene;
  /** ai-search / keyword-search 的自然语言查询 */
  query?: string;
  /** 目的地城市（酒店/景点/万豪套餐） */
  city?: string;
  /** 定向关键词（景点名、商品词、酒店特色） */
  keyword?: string;
  /** 酒店商圈/地标 */
  poiName?: string;
  /** 定向酒店名 */
  hotelName?: string;
  /** 机票/火车票出发地 */
  from?: string;
  /** 机票/火车票目的地 */
  to?: string;
  /** 出发日期（YYYY-MM-DD 或完整时间） */
  departTime?: string;
  /** 回程日期（往返查询，flight/train） */
  backDate?: string;
  /** 出发日期范围起止（flight/train，与 departTime 二选一） */
  depDateStart?: string;
  depDateEnd?: string;
  /** 回程日期范围起止 */
  backDateStart?: string;
  backDateEnd?: string;
  /** 出发/到达时段（0-23，flight/train） */
  depHourStart?: number;
  depHourEnd?: number;
  arrHourStart?: number;
  arrHourEnd?: number;
  /** 总时长上限（小时，flight/train） */
  maxDurationHour?: number;
  /** 中转城市（flight/train，逗号分隔） */
  transferCity?: string;
  /** 1=直达 2=中转（flight/train） */
  journeyType?: string;
  checkInDate?: string;
  checkOutDate?: string;
  /** 航班号/车次 */
  code?: string;
  /** 舱位/席别 */
  seat?: string;
  maxPrice?: number;
  hotelStars?: string;
  hotelTypes?: string;
  hotelBedTypes?: string;
  /** 酒店/万豪排序；机票/火车票为 1-8 的排序编号 */
  sort?: string;
  /** 景点等级 1-5 */
  poiLevel?: number;
  /** 景点类型（nature/theme park/museum…） */
  category?: string;
  /** 最多返回条数（缺省 12，上限 20） */
  limit?: number;
}

export interface FlyaiDiscoverItem {
  scene: FlyaiDiscoverScene;
  name: string;
  /** 实时价（元）；免费景点=0；未公布不填 */
  price?: number;
  /** 价格口径说明（体验模式/以页面为准/免费） */
  priceNote?: string;
  image?: string;
  rating?: number;
  description?: string;
  address?: string;
  /** 预订/详情跳转链接（飞猪官方） */
  bookingUrl?: string;
  /** 航班号/车次（含中转时以 / 连接） */
  code?: string;
  from?: string;
  to?: string;
  departTime?: string;
  arriveTime?: string;
  seat?: string;
  /** 景点等级（poiLevel） */
  level?: number;
  /** 平台榜单/星级等标签原文 */
  rankLabel?: string;
  /** 酒店品牌（飞猪 brandName；平台给了才有） */
  brandName?: string;
  /** 酒店装修/开业时间原文（飞猪 decorationTime，如 2025-11-12 / 2021） */
  decorationTime?: string;
  /** 周边位置卖点（飞猪 interestsPoi，如「近喀纳斯禾木山庄」） */
  interestsPoi?: string;
  latitude?: number;
  longitude?: number;
}

export interface FlyaiDiscoverResult {
  ok: boolean;
  scene: FlyaiDiscoverScene;
  /** 实际执行的 flyai 子命令 */
  command?: string;
  items: FlyaiDiscoverItem[];
  /** 归一解析出的条目总数（items 可能被 limit 截断） */
  total?: number;
  note?: string;
  error?: string;
}

/** 飞猪酒店排序合法值（与 search-hotel --help 一致）。 */
const HOTEL_SORTS = new Set(["price_asc", "price_desc", "rate_desc", "distance_asc", "no_rank"]);
/** 万豪套餐只支持价格排序。 */
const PACKAGE_SORTS = new Set(["price_asc", "price_desc"]);
/** 机票/火车票排序编号 1-8。 */
const JOURNEY_SORTS = new Set(["1", "2", "3", "4", "5", "6", "7", "8"]);

const DEFAULT_LIMIT = 12;
const MAX_LIMIT = 20;

/** 把外部传入的字符串归一成合法场景；不认识返回 null（调用方如实报错）。 */
export function parseFlyaiDiscoverScene(v: unknown): FlyaiDiscoverScene | null {
  if (typeof v !== "string") return null;
  const scene = v.trim().toLowerCase();
  return (FLYAI_DISCOVER_SCENES as readonly string[]).includes(scene)
    ? (scene as FlyaiDiscoverScene)
    : null;
}

function isoDate(v: string | undefined): string | undefined {
  const date = (v ?? "").trim().slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(date) ? date : undefined;
}

function positiveNumber(v: number | undefined): number | undefined {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : undefined;
}

/** 24 小时制时段（0-23）；越界/非整数一律忽略。 */
function hourOf(v: number | undefined): number | undefined {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 23 ? v : undefined;
}

/**
 * 输入 → CLI 参数。参数不足直接返回 error（不猜城市/不猜日期）。
 *
 * 所有筛选都来自调用方（模型从用户原话提取），这里不写死档次、星级、价格；
 * 排序缺省也用平台的 no_rank / 价格升序，不做额外偏好假设。
 */
export function buildFlyaiDiscoverArgs(
  input: FlyaiDiscoverInput,
): { args: string[] } | { error: string } {
  const city = (input.city ?? "").trim();
  const keyword = (input.keyword ?? "").trim();
  const query = (input.query ?? "").trim();
  const poiName = (input.poiName ?? "").trim();
  const hotelName = (input.hotelName ?? "").trim();

  switch (input.scene) {
    case "hotel":
    case "marriott_hotel": {
      if (!city) return { error: "查酒店需要 city（目的地城市）" };
      const cmd = input.scene === "hotel" ? "search-hotel" : "search-marriott-hotel";
      const args = [cmd, "--dest-name", city];
      const words = [hotelName, keyword].filter(Boolean).join(" ");
      if (words) args.push("--key-words", words);
      if (poiName) args.push("--poi-name", poiName);
      // 万豪子命令不支持星级/住宿类型筛选（--help 无这两个参数）
      if (input.scene === "hotel") {
        if (input.hotelStars?.trim()) args.push("--hotel-stars", input.hotelStars.trim());
        if (input.hotelTypes?.trim()) args.push("--hotel-types", input.hotelTypes.trim());
      }
      if (input.hotelBedTypes?.trim()) args.push("--hotel-bed-types", input.hotelBedTypes.trim());
      const maxPrice = positiveNumber(input.maxPrice);
      if (maxPrice) args.push("--max-price", String(maxPrice));
      const sort = input.sort && HOTEL_SORTS.has(input.sort) ? input.sort : "no_rank";
      args.push("--sort", sort);
      const checkIn = isoDate(input.checkInDate);
      const checkOut = isoDate(input.checkOutDate);
      if (checkIn) args.push("--check-in-date", checkIn);
      if (checkOut) args.push("--check-out-date", checkOut);
      return { args };
    }
    case "flight":
    case "train": {
      const from = (input.from ?? "").trim();
      const to = (input.to ?? "").trim();
      if (!from || !to) return { error: "查机票/火车票需要 from 和 to（城市）" };
      const cmd = input.scene === "flight" ? "search-flight" : "search-train";
      const args = [cmd, "--origin", from, "--destination", to];
      const dep = isoDate(input.departTime);
      if (dep) args.push("--dep-date", dep);
      const depStart = isoDate(input.depDateStart);
      const depEnd = isoDate(input.depDateEnd);
      if (depStart) args.push("--dep-date-start", depStart);
      if (depEnd) args.push("--dep-date-end", depEnd);
      const back = isoDate(input.backDate);
      if (back) args.push("--back-date", back);
      const backStart = isoDate(input.backDateStart);
      const backEnd = isoDate(input.backDateEnd);
      if (backStart) args.push("--back-date-start", backStart);
      if (backEnd) args.push("--back-date-end", backEnd);
      const journey = String(input.journeyType ?? "").trim();
      if (journey === "1" || journey === "2") args.push("--journey-type", journey);
      if (input.transferCity?.trim()) args.push("--transfer-city", input.transferCity.trim());
      for (const [flag, value] of [
        ["--dep-hour-start", input.depHourStart],
        ["--dep-hour-end", input.depHourEnd],
        ["--arr-hour-start", input.arrHourStart],
        ["--arr-hour-end", input.arrHourEnd],
      ] as const) {
        const hour = hourOf(value);
        if (hour != null) args.push(flag, String(hour));
      }
      const maxDuration = positiveNumber(input.maxDurationHour);
      if (maxDuration) args.push("--total-duration-hour", String(maxDuration));
      if (input.code?.trim()) args.push("--transport-no", input.code.trim());
      if (input.seat?.trim()) args.push("--seat-class-name", input.seat.trim());
      const maxPrice = positiveNumber(input.maxPrice);
      if (maxPrice) args.push("--max-price", String(maxPrice));
      const sort = input.sort && JOURNEY_SORTS.has(input.sort) ? input.sort : "3";
      args.push("--sort-type", sort);
      return { args };
    }
    case "attraction": {
      if (!city) return { error: "查景点需要 city（所在城市）" };
      const args = ["search-poi", "--city-name", city];
      if (keyword) args.push("--keyword", keyword);
      const level = positiveNumber(input.poiLevel);
      if (level && level <= 5) args.push("--poi-level", String(level));
      if (input.category?.trim()) args.push("--category", input.category.trim());
      return { args };
    }
    case "product": {
      if (!query) return { error: "查旅游商品需要 query（如「三亚 一日游」）" };
      return { args: ["keyword-search", "--query", query] };
    }
    case "auto": {
      if (!query) return { error: "语义搜索需要 query（完整自然语言需求）" };
      return { args: ["ai-search", "--query", query] };
    }
    case "package": {
      const words = keyword || query || hotelName;
      if (!words && !city) {
        return { error: "查万豪套餐需要 keyword / hotelName / city 至少一个" };
      }
      const args = ["search-marriott-package"];
      if (words) args.push("--keyword", words);
      if (hotelName) args.push("--hotel-name", hotelName);
      if (city) args.push("--province-or-city", city);
      if (input.sort && PACKAGE_SORTS.has(input.sort)) args.push("--sort-type", input.sort);
      return { args };
    }
    default:
      return { error: `未知场景：${String(input.scene)}` };
  }
}

/** 取第一个有效的完整数字价；脱敏价（¥2x）与负数一律跳过。 */
function priceOf(...values: unknown[]): number | undefined {
  for (const v of values) {
    const n = parsePriceCny(v);
    if (Number.isFinite(n) && n >= 0) return Math.round(n);
  }
  return undefined;
}

function ratingOf(...values: unknown[]): number | undefined {
  for (const v of values) {
    const n = parsePriceCny(v);
    if (Number.isFinite(n) && n > 0) return n;
  }
  return undefined;
}

function nonEmpty(...values: string[]): string | undefined {
  for (const v of values) if (v) return v;
  return undefined;
}

/** 酒店 / 万豪酒店条目。 */
function parseHotelItem(
  item: Record<string, unknown>,
  scene: "hotel" | "marriott_hotel",
): FlyaiDiscoverItem | null {
  const name = nonEmpty(strOf(item, "name"), strOf(item, "hotelName"));
  if (!name) return null;
  const price = priceOf(item.price, item.adultPrice);
  const itemOut: FlyaiDiscoverItem = {
    scene,
    name,
    ...(price != null ? { price } : {}),
    priceNote: price != null ? "飞猪实时价，以下单页为准" : "价格以飞猪页面为准",
  };
  const image = nonEmpty(strOf(item, "mainPic"), strOf(item, "picUrl"), strOf(item, "imageUrl"));
  if (image) itemOut.image = image;
  const rating = ratingOf(item.rate, item.score);
  if (rating != null) itemOut.rating = rating;
  const address = strOf(item, "address");
  if (address) itemOut.address = address;
  const url = nonEmpty(strOf(item, "detailUrl"), strOf(item, "jumpUrl"));
  if (url) itemOut.bookingUrl = url;
  const rank = nonEmpty(strOf(item, "star"), strOf(item, "scoreDesc"));
  if (rank) itemOut.rankLabel = rank;
  const brandName = nonEmpty(strOf(item, "brandName"));
  if (brandName) itemOut.brandName = brandName;
  const decorationTime = nonEmpty(strOf(item, "decorationTime"));
  if (decorationTime) itemOut.decorationTime = decorationTime;
  const interestsPoi = nonEmpty(strOf(item, "interestsPoi"));
  if (interestsPoi) itemOut.interestsPoi = interestsPoi;
  // 飞猪 search-hotel 原生返回 latitude/longitude（字符串）；之前漏解析导致卡片拿不到坐标
  const lat = parsePriceCny(item.latitude);
  const lon = parsePriceCny(item.longitude);
  if (Number.isFinite(lat)) itemOut.latitude = lat;
  if (Number.isFinite(lon)) itemOut.longitude = lon;
  return itemOut;
}

/** 景点条目（search-poi：门票价、免费状态、榜单、坐标）。 */
function parseAttractionItem(item: Record<string, unknown>): FlyaiDiscoverItem | null {
  const name = strOf(item, "name");
  if (!name) return null;
  const ticket = isRecord(item.ticketInfo) ? item.ticketInfo : null;
  const ticketPrice = ticket ? parsePriceCny(ticket.price) : NaN;
  const free = strOf(item, "freePoiStatus").toUpperCase() === "FREE";
  const itemOut: FlyaiDiscoverItem = {
    scene: "attraction",
    name,
    priceNote: free
      ? "免费景点"
      : Number.isFinite(ticketPrice) && ticketPrice >= 0
        ? "门票参考价，以飞猪页面为准"
        : "票价以飞猪页面为准",
  };
  if (free) itemOut.price = 0;
  else if (Number.isFinite(ticketPrice) && ticketPrice >= 0) itemOut.price = Math.round(ticketPrice);
  const image = strOf(item, "mainPic");
  if (image) itemOut.image = image;
  const description = strOf(item, "description");
  if (description) itemOut.description = description;
  const address = strOf(item, "address");
  if (address) itemOut.address = address;
  const rank = strOf(item, "listRank");
  if (rank) itemOut.rankLabel = rank;
  const level = parsePriceCny(item.poiLevel);
  if (Number.isFinite(level) && level > 0) itemOut.level = Math.round(level);
  const lat = parsePriceCny(item.latitude);
  const lon = parsePriceCny(item.longitude);
  if (Number.isFinite(lat)) itemOut.latitude = lat;
  if (Number.isFinite(lon)) itemOut.longitude = lon;
  return itemOut;
}

/** 机票/火车票条目：飞猪把中转 itinerary 的每一段都放进 journeys[0].segments。 */
function parseJourneyItem(
  item: Record<string, unknown>,
  scene: "flight" | "train",
): FlyaiDiscoverItem | null {
  const journey =
    Array.isArray(item.journeys) && isRecord(item.journeys[0])
      ? (item.journeys[0] as Record<string, unknown>)
      : null;
  const segments = journey && Array.isArray(journey.segments) ? journey.segments.filter(isRecord) : [];
  const first = segments[0];
  const last = segments[segments.length - 1];
  const code = segments
    .map((seg) => strOf(seg, "marketingTransportNo"))
    .filter(Boolean)
    .join(" / ");
  const from = first ? strOf(first, "depCityName") : "";
  const to = last ? strOf(last, "arrCityName") : "";
  if (!code && !from && !to) return null;
  const carrier = first ? strOf(first, "marketingTransportName") : "";
  const name = [carrier, code].filter(Boolean).join(" ") || `${from}→${to}`;
  const price = priceOf(item.adultPrice, item.ticketPrice, item.price);
  const itemOut: FlyaiDiscoverItem = {
    scene,
    name,
    priceNote: price != null ? "飞猪实时价，以下单页为准" : "价格以飞猪页面为准",
  };
  if (price != null) itemOut.price = price;
  if (code) itemOut.code = code;
  if (from) itemOut.from = from;
  if (to) itemOut.to = to;
  if (first) {
    const departTime = strOf(first, "depDateTime");
    if (departTime) itemOut.departTime = departTime;
    const seat = strOf(first, "seatClassName");
    if (seat) itemOut.seat = seat;
  }
  if (last) {
    const arriveTime = strOf(last, "arrDateTime");
    if (arriveTime) itemOut.arriveTime = arriveTime;
  }
  const url = strOf(item, "jumpUrl");
  if (url) itemOut.bookingUrl = url;
  return itemOut;
}

/**
 * 商品/套餐条目（keyword-search、search-marriott-package、ai-search 共用）。
 *
 * keyword-search 的条目是 `{ info: { title, picUrl, price, rate, jumpUrl } }`；
 * 套餐/语义搜索的返回层级不完全一致，这里同时读 item 与 item.info，
 * 认不出名字就跳过，不硬凑。
 */
function parseProductItem(
  item: Record<string, unknown>,
  scene: FlyaiDiscoverScene,
): FlyaiDiscoverItem | null {
  const info = isRecord(item.info) ? item.info : null;
  const title = nonEmpty(
    info ? strOf(info, "title") : "",
    strOf(item, "title"),
    strOf(item, "name"),
    strOf(item, "productName"),
    strOf(item, "hotelName"),
    info ? strOf(info, "name") : "",
  );
  if (!title) return null;
  const price = priceOf(
    info ? info.price : undefined,
    item.price,
    item.adultPrice,
    item.salePrice,
    info ? info.adultPrice : undefined,
  );
  const itemOut: FlyaiDiscoverItem = {
    scene,
    name: title,
    priceNote: price != null ? "飞猪实时价，以下单页为准" : "价格以飞猪页面为准",
  };
  if (price != null) itemOut.price = price;
  const image = nonEmpty(
    info ? strOf(info, "picUrl") : "",
    info ? strOf(info, "mainPic") : "",
    strOf(item, "mainPic"),
    strOf(item, "picUrl"),
    strOf(item, "imageUrl"),
  );
  if (image) itemOut.image = image;
  const rating = ratingOf(
    info ? info.rate : undefined,
    info ? info.score : undefined,
    item.rate,
    item.score,
  );
  if (rating != null) itemOut.rating = rating;
  const description = nonEmpty(
    info ? strOf(info, "subTitle") : "",
    strOf(item, "description"),
    strOf(item, "intro"),
    strOf(item, "subTitle"),
  );
  if (description) itemOut.description = description;
  const url = nonEmpty(
    info ? strOf(info, "jumpUrl") : "",
    strOf(item, "jumpUrl"),
    strOf(item, "detailUrl"),
  );
  if (url) itemOut.bookingUrl = url;
  return itemOut;
}

function parseDiscoverItem(
  scene: FlyaiDiscoverScene,
  item: Record<string, unknown>,
): FlyaiDiscoverItem | null {
  switch (scene) {
    case "hotel":
    case "marriott_hotel":
      return parseHotelItem(item, scene);
    case "flight":
    case "train":
      return parseJourneyItem(item, scene);
    case "attraction":
      return parseAttractionItem(item);
    case "product":
    case "package":
    case "auto":
      return parseProductItem(item, scene);
    default:
      return null;
  }
}

function clampLimit(v: number | undefined): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return DEFAULT_LIMIT;
  return Math.max(1, Math.min(MAX_LIMIT, Math.round(v)));
}

/**
 * 执行一次发现检索。
 *
 * @param runner 测试可注入桩；缺省走 flyai CLI
 */
export async function discoverFlyai(
  input: FlyaiDiscoverInput,
  runner: FlyAiRunner = createDefaultFlyAiRunner(),
): Promise<FlyaiDiscoverResult> {
  const built = buildFlyaiDiscoverArgs(input);
  if ("error" in built) {
    return { ok: false, scene: input.scene, items: [], error: built.error };
  }
  const command = built.args[0] ?? "";
  const res = await callFlyAi(runner, built.args);
  if ("error" in res) {
    return {
      ok: false,
      scene: input.scene,
      command,
      items: [],
      error: `飞猪 FlyAI：${res.error}`,
    };
  }

  const parsed: FlyaiDiscoverItem[] = [];
  for (const raw of res.items) {
    const item = parseDiscoverItem(input.scene, raw);
    if (item) parsed.push(item);
  }
  const items = parsed.slice(0, clampLimit(input.limit));
  const trial = isTrialMode(res.systemMessage);
  const notes: string[] = [];
  if (trial) notes.push("飞猪体验模式：结果条数与价格可能受限/脱敏，以飞猪页面为准");
  if (parsed.length === 0) {
    notes.push(
      trial
        ? "体验模式下未取到可用条目（配置 FLYAI_API_KEY 解锁完整结果）"
        : "飞猪本次未返回可用条目（平台没给数据≠确实没有，可换个关键词再试）",
    );
  }
  return {
    ok: true,
    scene: input.scene,
    command,
    items,
    total: parsed.length,
    ...(notes.length > 0 ? { note: notes.join("；") } : {}),
  };
}
