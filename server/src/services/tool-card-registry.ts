/**
 * 工具结果 → 卡片注册表（B 阶段：结构化直出卡）。
 *
 * 解决「文本很难被触发」的另一半根因：带 schema 的工具结果不该依赖 LLM
 * 抄写成 markdown 列表再被正则猜回来。注册 builder 后，卡由代码从工具
 * 结构化回执**确定性构建**，LLM 的口头回复只作前导正文——LLM 写不写列表
 * 语法都不影响上卡。
 *
 * 与既有确定性路径的分工：
 *   - travel.plan-itinerary → attachTravelItineraryCard（双面板卡，含冷层回捞）
 *   - 媒体搜索 → mediaCards 结构化字段（chat.assistant_done 独立下发）
 *   - 网页搜索（search_web）**不出卡**：搜索回执只喂给模型做整合，
 *     由模型自己总结成正文（2026-11-05 用户定稿，两端一致，禁止搜索结果卡/来源列表）
 * 新工具按需在 BUILDERS 注册即可，builder 返回 null（结构异常/空数据）时
 * 自动回退既有文本路由，零破坏。
 *
 * 卡 payload 与 AgentResultFormatter 的 AgentResultPayload 同构
 * （前端 agent_result_parser.dart / AgentResultCard 直接消费，无需前端改动）。
 */
import { BROWSER_SESSION_SITES } from "./browser-session-sites.js";
import { platformSupportsCheckout } from "./shopping-platforms/index.js";
import { stableCardId } from "./card-identity.js";
import { rideMap3dEnabled } from "./ride-map-config.js";
import { buildParcelTrackingCardFromView } from "./parcel-tracking/parcel-card.js";
import type { ParcelTrackedView } from "./parcel-tracking/parcel-record.js";

/** 与 agent-result-formatter 的 items 类型推断一致：check/warn/num；条目只承载展示内容，不带网页跳转链接 */
export interface ToolCardItem {
  type: "check" | "warn" | "num";
  text: string;
  source?: string;
  /** 行首缩略图（比价卡商品主图等；客户端通用卡渲染为 40x40 圆角图） */
  thumbnailUrl?: string;
  /** A/B 对比类条目的分侧标注 */
  side?: string;
  sideLabel?: string;
  /** product_compare 卡：分侧大图（商品图/试色图），随 side 标注归属 */
  image?: string;
}

export interface ToolCardPayload {
  title: string;
  items: ToolCardItem[];
  footer?: string;
  /** 场景自带语义 cardId（如行程需求卡 req_days、快递卡 parcel_<单号>）；缺省内容寻址生成 */
  cardId?: string;
  /** 前端 _SpecializedCard 的卡型：weather/schedule/wallet/order/file 或空串=通用 */
  cardType: string;
  /** product_compare 卡：分侧大图头部（A/B 两列并排，试色/商品图） */
  sides?: Array<{
    side: string;
    label: string;
    priceLabel?: string;
    image?: string;
  }>;
  /** product_compare 卡：转置参数表（维度为行、sides 为列） */
  compare?: {
    dims: string[];
    rows: Array<{ label: string; values: string[] }>;
  };
  /** product_compare 卡：评测/试色视频条目 */
  videos?: Array<{ title: string; source?: string }>;
  /**
   * product_pick 卡（立场化推荐）：主推商品 + 备选定位。
   * sides/items/compare/videos 同时保留（兼容旧客户端 fallback 渲染）。
   */
  pick?: {
    productId: string;
    label: string;
    priceLabel?: string;
    image?: string;
    headline?: string;
    reasons: string[];
    cautions: string[];
    channels?: Array<{ name: string; priceCny: number }>;
  };
  alternatives?: Array<{
    productId: string;
    label: string;
    priceLabel?: string;
    image?: string;
    whenChoose?: string;
  }>;
  /**
   * price_compare 卡（跨平台实时比价 shopping.compare.prices）：
   * 分组报价结构化载荷（每组 = 该商品在某平台的最低价报价）。
   * items 同时保留（兼容旧客户端 fallback 渲染）。
   */
  priceCompare?: {
    query: string;
    groups: Array<{
      priceCny: number | null;
      platform: string;
      /** 平台中文来源名（京东/淘宝/拼多多…），缺省回退 platform id */
      platformLabel?: string;
      title: string;
      shop?: string;
      image?: string;
      similar?: boolean;
      /** 组规格 token（如 ["256g"]），卡片展示规格 chip 用 */
      specTokens?: string[];
      offerCount: number;
      /**
       * 商品直达链接（2026-11-13 P0-5 新增）：报价来源的审计凭据。
       * 旧实现把 url 只藏在 extra.shopping.items 里且注释写「客户端回传，
       * 不展示」——卡片层拿不到链接，就没法标注来源、也没法给购买按钮，
       * 用户因此问不出「这价格是哪来的」。现在下沉到分组结构里。
       */
      sourceUrl?: string;
      /** 抓取时刻（毫秒）：让用户知道这是实时价还是几分钟前的价 */
      fetchedAt?: number;
      /** 该平台能否真的下单（false = 只能跳原商品页，如什么值得买） */
      orderable?: boolean;
    }>;
    bestIndex?: number | null;
  };
  /**
   * 专用卡型的附加载荷（随卡 JSON 原样透传给前端，AgentResultData.extra 消费）：
   * 如 travel_guide_select 卡的分类候选（多图+推荐度+预选态）。
   */
  extra?: Record<string, unknown>;
  /** product_pick 卡：真实口碑摘要（小红书 UGC，归属主推；无口碑缺省） */
  ugc?: {
    platformLabel?: string;
    mentions?: number;
    pros?: string[];
    cons?: string[];
    posts?: Array<{ title: string }>;
  };
  /**
   * 结构化导航数据（仅 travel_nav 卡携带，2026-12-15）：客户端直读渲染 2D 路线导航卡，
   * 无需再从 items 文本里正则猜公里数/耗时。坐标为 WGS-84（与行程页同基准），
   * 只在结构化字段里走，绝不进 items 文本（坐标不进用户可见内容）。
   */
  travelNav?: {
    from: { latitude: number; longitude: number; name: string };
    to: { latitude: number; longitude: number; name: string };
    mode: string;
    distanceKm?: number;
    durationMin?: number;
    /** 真实路网折线 [lng, lat]（WGS-84）；空数组=拿不到路网，只标两端点 */
    routePoints: Array<[number, number]>;
    /** 高德网页导航兜底链接（页内轻应用不可用时用户仍能真实导航） */
    legUrl?: string;
    /** 页内逐段导航会话 id（客户端加载 /travel-map/mobile?navPlan=<id>） */
    navPlanId?: string;
  };
  /**
   * 操作按钮（客户端渲染为 AgentActionChoiceCard，点击经 chat.user_action 回传，
   * 由 LLM 按按钮 label 语义理解执行——通用按钮模式，无服务端 actionId 硬路由）。
   * 如支付确认卡：「我已完成支付，帮我确认」/「稍后再说」。
   */
  actions?: Array<{
    id: string;
    label: string;
    variant?: "primary" | "secondary" | "ghost";
    /** 卡内动作：非空时客户端走 card.action（只换这张卡、不发消息） */
    cardAction?: string;
    payload?: Record<string, unknown>;
  }>;
}

type ToolCardBuilder = (result: Record<string, unknown>) => ToolCardPayload | null;

function str(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function num(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/**
 * 降水一行（2026-11-04 用户定稿）：不报概率百分比，只说清「什么时候有雨」。
 * 有可信钟点段（rainWindow 达标 ≥40% 才会带）→「今天 下午 14–18 点有雨」；
 * 已下过 →「今天 下午 14–18 点的雨已下过」；无时段但概率确实高（≥60%）→
 * 退整天口径「今天有雨」；低概率又不给行（「降水 2%」是噪音）。
 */
function rainText(dayPrefix: string, pct: number, period: string): string | null {
  if (period) {
    // rainWindowSuffixText 两种尾巴：「下午 14–18 点最明显」/「下午 14–18 点已下过」
    if (period.endsWith("已下过")) {
      return `${dayPrefix} ${period.slice(0, -"已下过".length)}的雨已下过`;
    }
    return `${dayPrefix} ${period.replace(/最明显$/, "")}有雨`;
  }
  return pct >= 60 ? `${dayPrefix}有雨` : null;
}

/** ISO 时间「2026-09-10T08:00:00」→「09-10 08:00」；纯字符串截取，不经 Date，跨时区稳定 */
/**
 * 短时刻（MM-DD HH:mm）。给了 timezone 就按它折成用户本地钟点——日程落库是 UTC
 * ISO（toISOString），直接切字符串会整块早 8 小时（10:30 的闹钟写成 02:30，用户
 * 看卡只会认为数据是假的）。没给时区（叫车等其它卡）保持原样切片，不动旧口径。
 */
function shortTime(value: unknown, timezone?: string): string {
  const raw = str(value);
  const m = raw.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})/);
  if (!m) return raw;
  const sliced = `${m[2]}-${m[3]} ${m[4]}:${m[5]}`;
  const tz = timezone?.trim();
  if (!tz) return sliced;
  const d = new Date(raw);
  if (!Number.isFinite(d.getTime())) return sliced;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(d);
    const pick = (type: string): string => parts.find((p) => p.type === type)?.value ?? "";
    const hour = pick("hour") === "24" ? "00" : pick("hour");
    return `${pick("month")}-${pick("day")} ${hour}:${pick("minute")}`;
  } catch {
    // 时区非法：退回切字符串，绝不因此丢掉这张卡
    return sliced;
  }
}

/**
 * 导航卡（travel_nav，2026-12-15 用户定稿）。
 *
 * 卡面 = 2D 地图（客户端与叫车卡同源引擎，2026-12-15 统一 2D）+ 起终点/全程数据，
 * 点卡片直接进逐段导航。坐标为 WGS-84，只走结构化字段 travelNav。
 * 关键取舍：路网折线拿不到时**不出假线**——routePoints 空数组，卡面如实写
 * 「进入后由导航源规划」，用户点进去仍是真实导航。
 */
function buildTravelNavCard(r: Record<string, unknown>): ToolCardPayload | null {
  const pointOf = (
    raw: unknown,
  ): { latitude: number; longitude: number; name: string } | null => {
    if (!raw || typeof raw !== "object") return null;
    const p = raw as Record<string, unknown>;
    const lat = num(p.latitude);
    const lng = num(p.longitude);
    if (lat == null || lng == null) return null;
    return { latitude: lat, longitude: lng, name: str(p.name) || "目的地" };
  };

  const from = pointOf(r.navFrom);
  const to = pointOf(r.navTo);
  if (!from || !to) return null;

  const modeRaw = str(r.mode) || "driving";
  const modeWord =
    modeRaw === "walking" ? "步行" : modeRaw === "transit" ? "公交" : modeRaw === "cycling" ? "骑行" : "驾车";
  const distanceKm = num(r.distanceKm);
  const durationMin = num(r.durationMin);

  const routePoints: Array<[number, number]> = Array.isArray(r.routePoints)
    ? (r.routePoints as unknown[])
        .map((p): [number, number] | null => {
          if (!Array.isArray(p) || p.length < 2) return null;
          const lng = Number((p as unknown[])[0]);
          const lat = Number((p as unknown[])[1]);
          return Number.isFinite(lat) && Number.isFinite(lng) ? [lng, lat] : null;
        })
        .filter((p): p is [number, number] => p !== null)
    : [];

  const items: ToolCardItem[] = [
    { type: "check", text: `${from.name} → ${to.name}` },
  ];
  if (distanceKm != null) items.push({ type: "num", text: `全程约 ${distanceKm} 公里` });
  const durationText = str(r.durationText) || (durationMin != null ? `${Math.round(durationMin)} 分钟` : "");
  if (durationText) items.push({ type: "num", text: `${modeWord}约 ${durationText}` });
  items.push({
    type: routePoints.length >= 2 ? "check" : "warn",
    text:
      routePoints.length >= 2
        ? `已按真实路网规划（${modeWord}）`
        : "路网数据暂不可用，进入后由导航源规划路线",
  });

  return {
    title: `导航 · 到 ${to.name}`,
    items,
    footer: "点卡片进入逐段导航（真实路况，可随时结束）",
    cardType: "travel_nav",
    travelNav: {
      from,
      to,
      mode: modeRaw,
      ...(distanceKm != null ? { distanceKm } : {}),
      ...(durationMin != null ? { durationMin } : {}),
      routePoints,
      ...(str(r.legUrl) ? { legUrl: str(r.legUrl) } : {}),
      ...(str(r.navPlanId) ? { navPlanId: str(r.navPlanId) } : {}),
    },
  };
}

/** 复合工具 action → 原细分工具名（卡片按名字回落到既有 builder） */
const TRAVEL_ACTION_TOOL: Record<string, string> = {
  plan: "travel.plan-itinerary",
  route: "travel.compute-route",
  depart: "travel.departure-advice",
  poi: "travel.search-poi",
  destination: "travel.destination-info",
  itinerary: "travel.get-itinerary",
  edit: "travel.edit-itinerary",
  approve: "travel.approve-plan",
  pickup: "travel.pickup-answer",
  ticket: "travel.parse-ticket",
  tickets: "travel.list-tickets",
  packing: "travel.packing-list",
};

const HOTEL_CARD_MAX_ROWS = 12;

/** `2026-12-30` → `12月30日`（非法原样返回）。 */
function flyaiMonthDay(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso.trim());
  return m ? `${Number(m[2])}月${Number(m[3])}日` : iso.trim();
}

function flyaiStayNights(checkIn: string, checkOut: string): number {
  const a = Date.parse(checkIn.slice(0, 10));
  const b = Date.parse(checkOut.slice(0, 10));
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= a) return 1;
  return Math.max(1, Math.round((b - a) / 86_400_000));
}

/**
 * 飞猪 search-hotel 不返回住宿类型字段，只按名称语义区分民宿/客栈与酒店：
 * 名称带「民宿/客栈/小院/山庄/农家/木屋/青旅/旅舍/别院/村舍/公寓/度假村」
 * 归「民宿/客栈」，其余归「酒店」。仅用于分组展示，不改原始条目与价格。
 */
function flyaiHotelCategory(
  name: string,
): { key: "homestay" | "hotel"; label: string } {
  if (/(民宿|客栈|小院|山庄|农家|木屋|青旅|旅舍|别院|村舍|公寓|度假村)/.test(name)) {
    return { key: "homestay", label: "民宿/客栈" };
  }
  return { key: "hotel", label: "酒店" };
}

/**
 * 飞猪酒店发现结果 → 住宿卡（复用 travel_hotel_select 富卡：主图/评分/档次/地址/
 * 晚价/飞猪详情页，点「详情」进整页看大图和下单入口）。
 *
 * 为什么不再退回通用列表卡：通用卡把酒店主图压成 40x40 小图标，看不到酒店长什么样，
 * 也没法进详情页；飞猪 search-hotel 每条本来就带 mainPic + detailUrl，直接渲染。
 * 这里只读不选（selectable=false）：用户是来问价的，不强行进入「选这家」的行程流程。
 */
function buildFlyaiHotelCard(r: Record<string, unknown>): ToolCardPayload | null {
  const rawItems = Array.isArray(r.items) ? r.items : [];
  type HotelRow = {
    name: string;
    image?: string;
    rating?: number;
    star?: string;
    address?: string;
    brandName?: string;
    decorationTime?: string;
    interestsPoi?: string;
    category: "homestay" | "hotel";
    categoryLabel: string;
    latitude?: number;
    longitude?: number;
    nightly: number | null;
    total: number | null;
    bookingUrl?: string;
  };
  const checkIn = str(r.checkInDate);
  const checkOut = str(r.checkOutDate);
  const hasStay = /^\d{4}-\d{2}-\d{2}/.test(checkIn) && /^\d{4}-\d{2}-\d{2}/.test(checkOut);
  const nights = hasStay ? flyaiStayNights(checkIn, checkOut) : 1;
  const hotels: HotelRow[] = [];
  for (const raw of rawItems.slice(0, HOTEL_CARD_MAX_ROWS)) {
    const it = (raw ?? {}) as Record<string, unknown>;
    const name = str(it.name).slice(0, 48);
    if (!name) continue;
    const price = num(it.price);
    const nightly = price != null && price >= 0 ? Math.round(price) : null;
    const rating = num(it.rating);
    const lat = num(it.latitude);
    const lon = num(it.longitude);
    const cat = flyaiHotelCategory(name);
    hotels.push({
      name,
      ...(str(it.image) ? { image: str(it.image) } : {}),
      ...(rating != null && rating > 0 ? { rating } : {}),
      ...(str(it.rankLabel) ? { star: str(it.rankLabel) } : {}),
      ...(str(it.address) ? { address: str(it.address) } : {}),
      ...(str(it.brandName) ? { brandName: str(it.brandName) } : {}),
      ...(str(it.decorationTime) ? { decorationTime: str(it.decorationTime) } : {}),
      ...(str(it.interestsPoi) ? { interestsPoi: str(it.interestsPoi) } : {}),
      category: cat.key,
      categoryLabel: cat.label,
      ...(lat != null ? { latitude: lat } : {}),
      ...(lon != null ? { longitude: lon } : {}),
      nightly,
      // 给了入住/退房日期按晚数算总价；没给日期就按单晚口径展示（不冒充多晚总价）
      total: nightly != null ? nightly * (hasStay ? nights : 1) : null,
      ...(str(it.bookingUrl) ? { bookingUrl: str(it.bookingUrl) } : {}),
    });
  }
  if (hotels.length === 0) return null;
  // 列表按住宿类型分段：民宿/客栈在前，酒店在后（组内保持飞猪原顺序）
  hotels.sort((a, b) => {
    const order = (c: HotelRow["category"]) => (c === "homestay" ? 0 : 1);
    return order(a.category) - order(b.category);
  });

  const destination = [str(r.city), str(r.keyword) || str(r.hotelName)]
    .filter((v, i, arr) => v && arr.indexOf(v) === i)
    .join(" ");
  const dateLabel = hasStay
    ? `${flyaiMonthDay(checkIn)}入住 · ${flyaiMonthDay(checkOut)}退房 · ${nights} 晚`
    : "单晚起价 · 具体日期以下单页为准";
  const pricePending = hotels.every((h) => h.nightly == null);
  const trialNote = str(r.note);
  const note = trialNote || "房型与含税价来自飞猪，以下单页实价为准";

  // 旧客户端兜底：通用卡仍能读出每家与报价
  const items: ToolCardItem[] = hotels.map((h) => ({
    type: h.nightly != null && h.nightly > 0 ? "num" : "check",
    text: [
      h.nightly != null ? `¥${h.nightly} 起` : "待核价",
      h.name,
      h.rating != null ? `· ${h.rating} 分` : "",
      h.star ? `· ${h.star}` : "",
    ]
      .filter(Boolean)
      .join(" "),
    ...(h.image ? { thumbnailUrl: h.image } : {}),
  }));

  return {
    title: destination ? `住哪 · ${destination}` : "住哪",
    items,
    footer: note,
    cardType: "travel_hotel_select",
    extra: {
      hotelSelect: {
        destination,
        checkIn: hasStay ? checkIn.slice(0, 10) : "",
        checkOut: hasStay ? checkOut.slice(0, 10) : "",
        nights,
        dateLabel,
        pricePending,
        note,
        // 查价浏览态：无单选/「选这家/跳过住宿」操作条，点行或「详情」进整页
        selectable: false,
        hotels,
      },
    },
  };
}

/** 飞猪发现类结果（酒店/机票/门票/商品）→ 专用卡或通用列表卡：名字 + 价格 + 评分。 */
function buildFlyaiDiscoverCard(r: Record<string, unknown>): ToolCardPayload | null {
  const rawItems = Array.isArray(r.items) ? r.items : [];
  if (rawItems.length === 0) return null;
  const scene = str(r.scene);
  // 酒店/万豪酒店：有任一主图或价格就走富住宿卡（真图可看可点详情）
  if (scene === "hotel" || scene === "marriott_hotel") {
    const hotelCard = buildFlyaiHotelCard(r);
    if (hotelCard) return hotelCard;
  }
  const sceneLabel = str(r.sceneLabel) || "飞猪";
  const items: ToolCardItem[] = [];
  for (const raw of rawItems.slice(0, 8)) {
    const it = (raw ?? {}) as Record<string, unknown>;
    const name = str(it.name).slice(0, 40);
    if (!name) continue;
    const price = num(it.price);
    const rating = num(it.rating);
    const parts = [
      price != null && price > 0 ? `¥${price} 起` : price === 0 ? "免费" : "价格以页面为准",
      name,
      rating != null ? `· ${rating} 分` : "",
    ].filter(Boolean);
    items.push({
      type: price != null && price > 0 ? "num" : "check",
      text: parts.join(" "),
      ...(str(it.image) ? { thumbnailUrl: str(it.image) } : {}),
    });
  }
  if (items.length === 0) return null;
  const count = num(r.count) ?? rawItems.length;
  const note = str(r.note);
  const footer = [note, "价格以飞猪页面为准"].filter(Boolean).join(" · ");
  return {
    title: `${sceneLabel}实时检索 · ${count} 条`,
    items,
    ...(footer ? { footer } : {}),
    cardType: "",
  };
}

/**
 * 快递单号查询/登记（parcel.track）→ `parcel_tracking` 卡（2026-12-31）。
 *
 * 与主动推送、动态页共用 `buildParcelTrackingCardFromView` 的载荷（extra.parcels
 * 里是同一份 ParcelTrackedView + badge），手机端 ParcelTrackingCard 直接渲染。
 * 工具回执里的 `parcel` 为空/缺单号时返回 null（调用方回退文本）。
 */
function buildParcelTrackCard(r: Record<string, unknown>): ToolCardPayload | null {
  const raw = r.parcel;
  if (!raw || typeof raw !== "object") return null;
  const view = raw as Record<string, unknown>;
  if (!str(view.trackingNo)) return null;
  const provider = str(r.provider);
  const card = buildParcelTrackingCardFromView(view as unknown as ParcelTrackedView, {
    ...(provider ? { provider } : {}),
    timeline: true,
  });
  const items: ToolCardItem[] = (card.items ?? [])
    .filter((it) => str(it?.text))
    .map((it) => ({ type: "num" as const, text: String(it.text) }));
  if (items.length === 0) {
    // 暂无轨迹（刚下单未揽收）：卡面仍要给一条兜底文案，否则 decideToolCards 会跳过空卡
    items.push({ type: "num", text: card.footer || "已登记，等待物流轨迹" });
  }
  return {
    title: card.title,
    items,
    ...(card.footer ? { footer: card.footer } : {}),
    cardType: "parcel_tracking",
    extra: card.extra,
    cardId: card.cardId,
  };
}

const BUILDERS: Record<string, ToolCardBuilder> = {
  // 快递单号查询/登记（2026-12-31）：对话里给出单号 → 查物流 + 接入后台监测
  "parcel.track": buildParcelTrackCard,
  /**
   * 注意（2026-11-05 用户定稿）：search_web **不再注册 builder**。
   * 搜索回执只作为模型上下文，正文由模型自己总结；不允许出现「搜索结果」卡、
   * 来源清单或原始条目（桌面端与手机端一致）。历史上这里曾直接从 items 建
   * search_result 卡，已整体退役——不要再加回来。
   */

  /**
   * travel.destination-guide → travel_guide_select 卡（规划前种草选择卡）。
   *
   * 数据源：buildDestinationGuide 的 view[]（真实信号排序、带飞猪官图）。
   * 2026-12-11 用户定稿：景点卡只放景点选择；住宿由行程后的
   * travel_hotel_select 卡单独出（选完景点、排好行程再挑住处）。
   * - extra.guide 携带分类候选（多图+真数指标+排序依据），前端专用卡渲染可勾选网格；
   * - items 平铺兜底（旧客户端通用卡仍可渲染文字清单）；
   * - actions 走 AgentActionChoiceCard 同一回传链：确认按钮 label 由前端拼
   *   「就按这些去规划：必玩 A、B；住宿 C」，服务端把 user_action
   *   转写为用户消息，LLM 按语义把选中项填 wishlist/stayWishlist。
   * 勾选口径：一律 picked=false——选谁全部由用户定，服务端不替用户预选。
   */
  // ── 出行（2026-12-15 复合入口）──
  // travel.navigate 直接出 2D 路线导航卡；复合工具按 action 分派到原细分 builder
  // （plan 的行程双面板卡不走这里，见 render/cards.ts 的 travel_itinerary 特判）。
  "travel.navigate": buildTravelNavCard,
  travel: (r) => {
    const action = str(r.action);
    if (action === "navigate") return buildTravelNavCard(r);
    const toolName = action ? TRAVEL_ACTION_TOOL[action] : undefined;
    const inner = toolName ? BUILDERS[toolName] : null;
    return inner ? inner(r) : null;
  },

  "travel.destination-guide": (r) => {
    if (r.ok !== true) return null;
    const dest = str(r.destination) || "目的地";
    const view = Array.isArray(r.view)
      ? r.view.filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
      : [];
    // 2026-12-11 用户定稿：景点选择卡只放景点。住宿由行程后的
    // travel_hotel_select 卡单独出，不再混进这一张卡。
    if (!view.length) return null;
    // 指标胶囊由服务端算好（label 是成品文案、source 是这条数的出处），这里只透传不加工
    const guideMetrics = (x: Record<string, unknown>) =>
      (Array.isArray(x.metrics) ? x.metrics : [])
        .filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
        .map((m) => ({ kind: str(m.kind), label: str(m.label), source: str(m.source) }))
        .filter((m) => m.label);
    const guideItem = (x: Record<string, unknown>) => ({
      name: str(x.name),
      photos: Array.isArray(x.photos) ? x.photos.map((u) => str(u)).filter(Boolean).slice(0, 3) : [],
      intro: str(x.intro),
      address: str(x.address),
      metrics: guideMetrics(x),
      picked: false,
    });
    const sortNotes = (r.sortNotes ?? {}) as Record<string, unknown>;
    const cats = [
      {
        key: "view",
        label: "必玩景点",
        items: view.map(guideItem),
        sortNote: str(sortNotes.view),
      },
    ].filter((c) => c.items.length > 0);
    // 平铺兜底 items：旧客户端通用卡按文字清单渲染
    const items: ToolCardItem[] = [];
    for (const c of cats) {
      for (const it of c.items as Array<ReturnType<typeof guideItem>>) {
        const firstMetric = it.metrics[0]?.label;
        items.push({
          type: "check",
          text: `必玩 · ${it.name}${firstMetric ? `（${firstMetric}）` : ""}`,
          thumbnailUrl: it.photos[0],
          side: c.key,
          sideLabel: c.label,
        });
      }
    }
    return {
      title: `🌿 ${dest} · 景点挑选`,
      items,
      footer: `想去的打勾，不想要的勾掉 · 剩下的我按你的选择排行程`,
      cardType: "travel_guide_select",
      actions: [
        {
          id: "select_confirm",
          label: "就按勾选的去规划",
          variant: "primary",
          // 回传轮必须继续强制旅游规划技能：点按钮产生的 user_message 不带
          // 输入区胶囊，丢了强制项后模型会手写行程、确定性补卡也因未点名而不跑。
          payload: { multiSelect: true, forcedSkills: ["travel.plan-itinerary"] },
        },
        {
          id: "select_delegate",
          label: "全部交给你，直接规划",
          variant: "secondary",
          payload: { forcedSkills: ["travel.plan-itinerary"] },
        },
      ],
      extra: {
        guide: {
          destination: dest,
          cats: cats.map((c) => ({
            key: c.key,
            label: c.label,
            items: c.items,
            sortNote: c.sortNote,
          })),
        },
      },
    };
  },

  "weather.get_local": (r) => {
    const weatherText = str(r.weatherText);
    const summary = str(r.summary);
    if (!weatherText && !summary) return null;

    // 多日预报（2026-12-12 用户定稿）：逐日预报进卡片（每天一行），正文只给
    // 结论与建议，不再用 markdown 表格罗列数值。数据只取回执里的 dailyForecast，
    // 日期标签优先用服务端算好的 dayLabel（今天/明天/后天/周几）。
    const daily = Array.isArray(r.dailyForecast) ? r.dailyForecast : [];
    if (daily.length > 0) {
      const location = str(r.locationLabel);
      const forecast = daily.map((raw, i) => {
        const d = (raw ?? {}) as Record<string, unknown>;
        const date = str(d.date);
        return {
          dayLabel: str(d.dayLabel) || (i === 0 ? "今天" : date.slice(5).replace("-", "/")),
          date,
          weatherText: str(d.weatherText),
          minC: num(d.minC),
          maxC: num(d.maxC),
          rainPct: num(d.rainPct),
        };
      });
      const items: ToolCardItem[] = forecast.map((f) => {
        const range =
          f.minC != null && f.maxC != null ? `${Math.round(f.minC)}°–${Math.round(f.maxC)}°` : "";
        const rain = f.rainPct != null && f.rainPct >= 40 ? "有雨" : "";
        return {
          type: "num" as const,
          text: [f.dayLabel, f.weatherText, range, rain].filter(Boolean).join(" · "),
        };
      });
      if (items.length > 0) {
        return {
          title: `${location ? location + " " : ""}未来 ${daily.length} 天`,
          items,
          cardType: "weather_forecast",
          extra: { forecast },
        };
      }
    }

    // 通用单日聚焦回执（2026-11-21，focusDay="single"）：后天及更远，只构建那天的行——
    // 现象/气温区间/降雨；字段用中性 focus* 命名，不掺今日/明日/当前实况。
    if (str(r.focusDay) === "single") {
      const itemsS: ToolCardItem[] = [];
      if (weatherText) itemsS.push({ type: "num", text: weatherText });
      const rangeS = str(r.focusRangeC);
      if (rangeS) itemsS.push({ type: "num", text: `气温 ${rangeS}` });
      const rainS = num(r.focusRainPct);
      const dayLabelS = str(r.focusDayLabel) || "那天";
      const rainLineS = rainS != null ? rainText(dayLabelS, rainS, "") : null;
      if (rainLineS) itemsS.push({ type: "num", text: rainLineS });
      return {
        title: summary || `${str(r.locationLabel) ? str(r.locationLabel) + " " : ""}${dayLabelS}天气`,
        items: itemsS,
        cardType: "weather",
      };
    }

    // 明日聚焦回执（2026-11-05，focusDay="tomorrow"）：只构建明天的行——
    // 现象/气温区间/明天降雨，不掺今天与当前实况；字段名是 tomorrow* 专属命名。
    if (str(r.focusDay) === "tomorrow") {
      const itemsT: ToolCardItem[] = [];
      if (weatherText) itemsT.push({ type: "num", text: weatherText });
      const rangeT = str(r.tomorrowRangeC);
      if (rangeT) itemsT.push({ type: "num", text: `气温 ${rangeT}` });
      const rainTomorrowT = num(r.tomorrowRainPct);
      const rainLineT =
        rainTomorrowT != null
          ? rainText("明天", rainTomorrowT, str(r.tomorrowRainPeriod))
          : null;
      if (rainLineT) itemsT.push({ type: "num", text: rainLineT });
      return {
        title: summary || `${str(r.locationLabel) ? str(r.locationLabel) + " " : ""}明日天气`,
        items: itemsT,
        cardType: "weather",
      };
    }

    const items: ToolCardItem[] = [];
    if (weatherText) items.push({ type: "num", text: weatherText });
    // 点问温度的裁剪回执（2026-12-07，queryScope 含 temp）：卡上给一行当前温度。
    // 全量概览回执保持原有行构成（区间/湿度/风），不加当前温度行。
    if (str(r.queryScope).includes("temp")) {
      const cur = num(r.currentTempC);
      if (cur != null) items.push({ type: "num", text: `当前 ${Math.round(cur)}°` });
    }
    const range = str(r.todayRangeC);
    if (range) items.push({ type: "num", text: `气温 ${range}` });
    const humidity = num(r.humidityPct);
    if (humidity != null) items.push({ type: "num", text: `湿度 ${humidity}%` });
    const wind = num(r.windKmh);
    if (wind != null) items.push({ type: "num", text: `风速 ${wind} km/h` });
    const rain = num(r.peakRainPct);
    const rainToday = rain != null ? rainText("今天", rain, str(r.todayRainPeriod)) : null;
    if (rainToday) items.push({ type: "num", text: rainToday });
    const rainTomorrow = num(r.tomorrowRainPct);
    const rainTomorrowLine =
      rainTomorrow != null ? rainText("明天", rainTomorrow, str(r.tomorrowRainPeriod)) : null;
    if (rainTomorrowLine) items.push({ type: "num", text: rainTomorrowLine });
    const location = str(r.locationLabel);
    return {
      title: summary || `${location ? location + " " : ""}天气实况`,
      items,
      // 2026-11-04 用户定稿：着装不放卡片，留给 LLM 正文最后一句自然带出
      cardType: "weather",
    };
  },

  "wallet.get_balance": (r) => {
    const balance = num(r.balance);
    if (balance == null) return null;
    const currency = str(r.currency) || "CNY";
    return {
      title: "钱包余额",
      items: [{ type: "num", text: `${balance} ${currency}` }],
      footer: str(r.summary) || undefined,
      cardType: "wallet",
    };
  },

  // 2026-11-11 复合：calendar 单入口按 action 分流，日程列表卡只认 action=list_tasks 的回执。
  "calendar": (r) => {
    if (str(r.action) !== "list_tasks") return null;
    const tasks = Array.isArray(r.tasks) ? r.tasks : [];
    if (tasks.length === 0) return null;
    const items: ToolCardItem[] = tasks.slice(0, 8).map((t) => {
      const rec = (t ?? {}) as Record<string, unknown>;
      const title = str(rec.title) || str(rec.reminderMessage) || "（无标题）";
      // 时区必须跟着条目走：任务自带 timezone（设备时区），卡片按它折算，不猜不兜底
      const timeZone = str(rec.timezone) || undefined;
      const time = shortTime(rec.nextRunAt, timeZone) || shortTime(rec.runAt, timeZone);
      return { type: "num", text: time ? `${time} ${title}` : title };
    });
    const count = num(r.count) ?? tasks.length;
    return {
      title: "日程安排",
      items,
      footer: count > 8 ? `共 ${count} 项，仅显示前 8 项` : `共 ${count} 项`,
      cardType: "schedule",
    };
  },

  // 单平台商品搜索（shopping.order.search）：与跨平台比价卡同一版式——
  // 缩略图 + 报价行（卡内只展示，不跳页）+ 结算页免责。没有它，模型在比价超时
  // 后改调本工具的结果会退化成 LLM 手写价格列表（2026-10-25 小米 15 实测）。
  "shopping.order.search": (r) => {
    if (r.ok !== true) return null;
    const products = Array.isArray(r.products) ? r.products : [];
    if (products.length === 0) return null;
    const items: ToolCardItem[] = [];
    for (const raw of products) {
      if (items.length >= 6) break;
      const p = (raw ?? {}) as Record<string, unknown>;
      const price = num(p.price);
      const title = str(p.title);
      if (!title) continue;
      const image = str(p.imageUrl);
      const shop = str(p.shop);
      const priceText = price != null ? `¥${price}` : "价格待查";
      items.push({
        type: "num",
        text: [priceText, title.slice(0, 40), shop ? `（${shop.slice(0, 12)}）` : ""].filter(Boolean).join(" "),
        ...(image ? { thumbnailUrl: image } : {}),
      });
    }
    if (items.length === 0) return null;
    const platform = str(r.platform);
    const best = products
      .map((p) => num((p as Record<string, unknown>).price))
      .filter((v): v is number => v != null)
      .sort((a, b) => a - b)[0];
    return {
      title: `搜索结果：${str(r.query)}${platform ? ` · ${platform}` : ""}`,
      items,
      footer:
        best != null
          ? `最低 ¥${best} · 实时抓取，以下单结算页为准`
          : "实时抓取，以下单结算页为准",
      cardType: "",
    };
  },

  // 跨平台比价结果卡（2026-10-28 升级：专属 price_compare 卡型）。
  // 每组一行：缩略图 + 最低价 + 平台 + 商品名 + 店铺 + 疑似同款标注；
  // 卡内只展示报价，不带平台跳转。
  // items 保留为通用回退（旧客户端），结构化分组走 priceCompare 由专属卡消费。
  "shopping.compare.prices": (r) => {
    const groups = Array.isArray(r.groups) ? r.groups : [];
    if (groups.length === 0) return null;
    // 平台中文来源名（注明来源要求）：BROWSER_SESSION_SITES 的 label，未收录回退 id
    const labelOf = (p: string) =>
      (BROWSER_SESSION_SITES as Record<string, { label: string } | undefined>)[p]?.label ?? p;
    const items: ToolCardItem[] = [];
    const priceGroups: NonNullable<ToolCardPayload["priceCompare"]>["groups"] = [];
    // 手机端候选轮播卡自己的条目数组（含商品链接）：卡内点「就这家」时客户端
    // 要把 url 原样回传给 card.action，服务端才能直接去结算页，不必再问模型。
    const shopItems: Array<Record<string, unknown>> = [];
    // 未取到报价的平台（2026-11-13 P0-4）：写进卡里 = 用户看得见缺口，
    // 模型也没有空间去编一个「淘宝的价格」。
    const missingPlatforms: Array<Record<string, unknown>> = [];
    for (const raw of Array.isArray(r.unavailablePlatforms) ? r.unavailablePlatforms : []) {
      const rec = (raw ?? {}) as Record<string, unknown>;
      const platform = str(rec.platform);
      if (!platform) continue;
      missingPlatforms.push({
        platform,
        platformLabel: str(rec.label) || labelOf(platform),
        reason: str(rec.reason) || "no_data",
      });
    }
    let shown = 0;
    for (const g of groups) {
      if (shown >= 6) break;
      const rec = (g ?? {}) as Record<string, unknown>;
      const offers = Array.isArray(rec.offers) ? rec.offers : [];
      if (offers.length === 0) continue;
      // 抓取时刻按北京时间 HH:mm 下发（V5 卡面「实时抓取 22:10」），不写死。
      const clockOf = (ms: unknown): string => {
        if (typeof ms !== "number" || ms <= 0) return "";
        const d = new Date(ms + 8 * 3600_000);
        return `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
      };
      const best = (offers[0] ?? {}) as Record<string, unknown>;
      const price = num(best.priceCny);
      const platform = str(best.platform);
      const label = labelOf(platform);
      const title = str(best.title);
      const shop = str(best.shop);
      const image = str(best.imageUrl) || str(rec.imageUrl);
      const similar = rec.matchType === "similar";
      const specTokens = Array.isArray(rec.specTokens)
        ? rec.specTokens.filter((s): s is string => typeof s === "string" && !!s.trim()).slice(0, 3)
        : [];
      const priceText = price != null ? `¥${price}` : "价格待查";
      const parts = [
        priceText,
        `[${label}]`,
        title.slice(0, 40),
        shop ? `（${shop.slice(0, 12)}）` : "",
        similar ? "（疑似同款）" : "",
        offers.length > 1 ? ` 等${offers.length}家` : "",
      ].filter(Boolean);
      items.push({
        type: "num",
        text: parts.join(" "),
        ...(image ? { thumbnailUrl: image } : {}),
      });
      priceGroups.push({
        priceCny: price,
        platform: platform || "未知平台",
        // 平台中文来源名**无条件下发**（2026-11-13 P0-5）：旧实现只在
        // label !== platform 时才带，导致有些平台在卡片上不显示来源名。
        platformLabel: label,
        title: title.slice(0, 60),
        ...(shop ? { shop: shop.slice(0, 12) } : {}),
        ...(image ? { image } : {}),
        ...(similar ? { similar: true } : {}),
        ...(specTokens.length > 0 ? { specTokens } : {}),
        offerCount: offers.length,
        // 报价来源凭据：直达链接 + 抓取时刻（卡片层要能回答「这价格哪来的」）
        ...(str(best.url) ? { sourceUrl: str(best.url) } : {}),
        ...(typeof best.fetchedAt === "number" ? { fetchedAt: best.fetchedAt } : {}),
        // 这家能不能真的下单（false = 只能跳原商品页，如什么值得买）
        orderable: platformSupportsCheckout(platform),
      });
      shopItems.push({
        title: title.slice(0, 60),
        ...(price != null ? { price } : {}),
        platform: platform || "",
        // 平台中文名同样无条件下发（与 priceCompare.groups 保持一致）
        platformLabel: label,
        ...(shop ? { shop: shop.slice(0, 12) } : {}),
        ...(image ? { image } : {}),
        ...(similar ? { badge: "疑似同款" } : {}),
        // 商品直达链接：卡内下单的唯一凭据（客户端回传，不展示）
        ...(str(best.url) ? { url: str(best.url) } : {}),
        // 抓取时刻：卡片标注「价格来自哪、什么时候抓的」
        ...(typeof best.fetchedAt === "number" ? { fetchedAt: best.fetchedAt } : {}),
        ...(clockOf(best.fetchedAt) ? { fetchedAtLabel: clockOf(best.fetchedAt) } : {}),
        // 跨平台报价（V5 商品页「哪里买」真实卖家列表）：只收有真实价格的条目。
        offers: offers
          .map((o) => (o ?? {}) as Record<string, unknown>)
          .filter((o) => num(o.priceCny) != null)
          .map((o) => {
            const op = str(o.platform);
            return {
              platform: op,
              platformLabel: labelOf(op),
              ...(str(o.shop) ? { shop: str(o.shop).slice(0, 12) } : {}),
              price: num(o.priceCny),
              ...(str(o.url) ? { url: str(o.url) } : {}),
              ...(str(o.imageUrl) ? { image: str(o.imageUrl) } : {}),
              orderable: platformSupportsCheckout(op),
            };
          }),
        // 这家能不能真的下单（2026-11-06 改判据）：看 adapter 的 supportsCheckout
        // ——只有情报站（什么值得买）不可下单。苏宁这类「搜索免登录、结算要登录」
        // 的平台依然 true：登录在卡内扫码完成，不再一票否决（否则免登录源全被
        // 禁用，整张卡永远走不到「下单→扫码」那一步）。
        orderable: platformSupportsCheckout(platform),
      });
      shown += 1;
    }
    if (items.length === 0) return null;
    // footer 不再回显「最低价 ¥X 来自 平台」搜索源内容（与列表行重复，2026-10-28 移除），
    // 仅保留实时抓取免责说明；各组规格不一致（bestIndex=null）时补充说明，避免
    // 用户把 256GB 与 512GB 的报价误读成同一规格的最低价比。
    const bestIndex = typeof r.bestIndex === "number" ? r.bestIndex : null;
    // 什么值得买是「好价爆料」情报站，价格不等于结算页实时价——必须标出来，
    // 否则用户会把爆料价当成官方现价（苏宁等实时价源不需要这句）。
    const hasAggregatedPrice = priceGroups.some((g) => g.platform === "smzdm");
    const footer = [
      bestIndex == null && priceGroups.length > 1
        ? "各组规格不一致（如容量/数量不同），仅列报价不作最低价结论"
        : "",
      hasAggregatedPrice ? "含什么值得买爆料价（历史好价参考，非结算实时价）" : "",
      "信息为实时抓取，以下单结算页为准",
    ]
      .filter(Boolean)
      .join(" · ");
    return {
      title: `比价结果：${str(r.query)}`,
      items,
      footer,
      // cardType 保持 price_compare：手机端见到 extra.shopping 会渲染新轮播卡，
      // 旧客户端/历史消息继续走 price_compare 专用卡，契约不破。
      cardType: "price_compare",
      // 手机端候选轮播卡载荷（2026-11-06 设计稿）：一屏露出 2.5 张、逐卡吸附。
      // priceCompare 同时保留——历史消息与旧客户端仍按 price_compare 卡渲染。
      extra: {
        shopping: {
          stage: "candidates",
          title:
            priceGroups.length > 1 && priceGroups.length <= 4
              ? `${str(r.query)} · ${priceGroups.length}选一`
              : `比价结果：${str(r.query)}`,
          sortLabel: "按到手价",
          bestIndex,
          ...(bestIndex == null ? {} : { bestLabel: "最合适" }),
          items: shopItems,
          // 缺口显式化：没比到价的平台在卡内成行，模型不得替它们编价。
          ...(missingPlatforms.length > 0 ? { missingPlatforms } : {}),
          footer,
        },
      },
      // priceCompare：**只服务旧版本客户端**（2026-11-13 起新版客户端删掉了
      // 竖直列表卡，比价统一走上面的 extra.shopping 横向轮播卡）。
      // 保留它是为了让**没升级的 App** 仍能正常显示比价，不要当死代码删掉。
      ...(priceGroups.length > 0
        ? {
            priceCompare: {
              query: str(r.query),
              groups: priceGroups,
              // 仅当各组同规格可比时才标最低价（bestIndex=null 客户端不打章）
              bestIndex,
            },
          }
        : {}),
    };
  },

  // 降价监控建档/列表卡：watch 工具回执 watches[] → 每条监控一行
  // （盯什么/目标价/当前价）；footer 固定说明复查频率与推送去重策略。
  "shopping.compare.watch": (r) => {
    if (r.ok !== true) return null;
    const watches = Array.isArray(r.watches) ? r.watches : [];
    if (watches.length === 0) return null;
    const action = str(r.action);
    const items: ToolCardItem[] = watches.slice(0, 8).map((w) => {
      const rec = (w ?? {}) as Record<string, unknown>;
      const query = str(rec.query);
      const platform = str(rec.platform);
      const target = num(rec.targetPrice);
      const last = num(rec.lastPriceCny);
      const lastText = last != null ? `（当前 ¥${last}）` : "（待首次复查）";
      return {
        type: "num",
        text: `「${query || "（未命名）"}」@${platform || "?"} 目标 ≤¥${target ?? "?"}${lastText}`,
      };
    });
    const count = num(r.count) ?? watches.length;
    const title = action === "add" ? "降价监控 · 已建档" : "降价监控列表";
    const footer =
      (count > 8 ? `共 ${count} 条，仅显示前 8 条 · ` : "") +
      "每 60 分钟自动复查 · 到价即推，新低价需再降 2% 以上，同价位不打扰";
    return { title, items, footer, cardType: "" };
  },

  // 调研比价（shopping.compare.research）不再出卡（2026-11-05）：
  // 它的载荷是 web 调研的资料清单（标题 + 摘要），与搜索结果卡同形——
  // 资料只作模型素材，对比表由 LLM 正文承载（disclaimer 已要求整理成表）。

  // 本地订单列表：so_* 单号 + 状态 + 金额
  "shopping.order.list": (r) => {
    const orders = Array.isArray(r.orders) ? r.orders : [];
    if (orders.length === 0) return null;
    const statusLabel: Record<string, string> = {
      pending_payment: "待支付",
      paid: "已支付",
      shipped: "已发货",
      completed: "已完成",
      cancelled: "已取消",
      failed: "失败",
    };
    const items: ToolCardItem[] = orders.slice(0, 8).map((o) => {
      const rec = (o ?? {}) as Record<string, unknown>;
      const platform = str(rec.platform);
      const title = str(rec.title) || "（无标题）";
      const amount = num(rec.amountCny);
      const status = statusLabel[str(rec.status)] ?? (str(rec.status) || "未知");
      return {
        type: amount != null && amount > 0 ? "num" : "check",
        text: `[${platform}] ${title.slice(0, 36)} · ${status}${amount != null && amount > 0 ? ` ¥${amount}` : ""}`,
      };
    });
    const count = num(r.count) ?? orders.length;
    return {
      title: "购物订单",
      items,
      footer: count > 8 ? `共 ${count} 条，仅显示前 8 条` : `共 ${count} 条`,
      cardType: "order",
    };
  },

  /**
   * shopping.order.place（阶段一 needsConfirmation）→ 确认下单卡。
   *
   * 这是购物链路唯一的硬闸：卡上摊开商品/数量/单价/收货/合计 + 令牌倒计时，
   * 并明说「确认后只提交订单、不扣款」。阶段二（已提交）不出本卡。
   * 载荷里的 expiresAt 由服务端注入（禁止前端拿渲染时刻起算，否则历史消息
   * 回看时倒计时会重新跑）。
   */
  "shopping.order.place": (r) => {
    if (r.ok !== true || r.needsConfirmation !== true) return null;
    const platform = str(r.platform);
    const platformLabel =
      (BROWSER_SESSION_SITES as Record<string, { label: string } | undefined>)[platform]?.label ??
      platform;
    const itemTitle = str(r.itemTitle);
    const qty = num(r.quantity) ?? 1;
    const unit = num(r.unitPrice);
    const total = num(r.totalPrice);
    const address = str(r.addressSummary);
    const expiresAt = num(r.expiresAt);

    const rows: Array<{ k: string; v: string }> = [];
    if (itemTitle) rows.push({ k: "商品", v: itemTitle });
    rows.push({ k: "数量", v: `${qty} 件` });
    if (unit != null) rows.push({ k: "单价", v: `¥${unit}` });
    if (address) rows.push({ k: "收货", v: address });
    if (platformLabel) rows.push({ k: "渠道", v: platformLabel });

    return {
      title: "待你确认",
      items: rows.map((row) => ({ type: "num" as const, text: `${row.k}：${row.v}` })),
      footer: "确认后只提交订单，不会自动扣款",
      cardType: "shopping_confirm",
      extra: {
        shopping: {
          stage: "confirm",
          title: "待你确认",
          ...(expiresAt != null
            ? { expiresAt: new Date(expiresAt).toISOString() }
            : {}),
          rows,
          platformLabel,
          ...(str(r.itemImage) ? { image: str(r.itemImage) } : {}),
          ...(total != null ? { total: `¥${total}`, totalLabel: "合计" } : {}),
          note: "确认令牌有时效，过期需重新生成 · 确认后只提交订单，扣款在支付环节由你确认",
          // cardAction 是卡内动作的**唯一**触发凭据（2026-11-06）：客户端点击后
          // 经 card.action 送回，服务端只换这张卡，不再转写成用户消息。
          // 没有 cardAction 的按钮仍走老路（chat.user_action → 一轮问答）。
          buttons: [
            { label: "确认下单", variant: "primary", cardAction: "shopping.place.confirm" },
            { label: "先不下", variant: "secondary", cardAction: "local.dismiss" },
          ],
          actions: {
            platform,
            ...(str(r.item) ? { item: str(r.item) } : {}),
            ...(str(r.confirmationToken) ? { confirmationToken: str(r.confirmationToken) } : {}),
            // 商品摘要在确认 → 下单 → 汇总卡之间透传（客户端原样回传，不做解释）
            ...(itemTitle ? { title: itemTitle } : {}),
            ...(str(r.itemImage) ? { image: str(r.itemImage) } : {}),
            quantity: qty,
          },
        },
      },
    };
  },

  /**
   * shopping.order.status → 物流/订单状态卡。
   *
   * 节点按平台订单状态机推进（待支付→已支付→已发货→已签收），只渲染
   * 回执里真有的时间与物流摘要：平台没给承运商/运单号就不显示，
   * 不编造「顺丰 SF…」这种查不到的细节。
   */
  "shopping.order.status": (r) => {
    if (r.ok !== true) return null;
    const orders = Array.isArray(r.orders) ? r.orders : [];
    const first = (orders[0] ?? null) as Record<string, unknown> | null;
    if (!first) return null;

    const status = str(first.status);
    const rank: Record<string, number> = {
      pending_payment: 0,
      paid: 1,
      shipped: 2,
      completed: 3,
    };
    const current = rank[status] ?? 0;
    const labels = ["已下单", "已支付", "已发货", "已签收"];
    const createdAt = str(first.createdAt).replace("T", " ").slice(0, 16);
    const logistics = str(first.logisticsSummary);
    const nodes = labels.map((label, i) => ({
      label,
      state: i < current ? "done" : i === current ? "now" : "todo",
      ...(i === 0 && createdAt ? { detail: createdAt } : {}),
      ...(i === current && logistics ? { detail: logistics } : {}),
    }));
    const statusLabel =
      status === "pending_payment"
        ? "待支付"
        : status === "paid"
          ? "已支付"
          : status === "shipped"
            ? "运输中"
            : status === "completed"
              ? "已签收"
              : status === "cancelled"
                ? "已取消"
                : status === "failed"
                  ? "下单失败"
                  : "处理中";
    const title = str(first.itemTitle) || "订单物流";

    return {
      title,
      items: nodes.map((n) => ({
        type: (n.state === "todo" ? "num" : "check") as "num" | "check",
        text: `${n.label}${n.detail ? ` · ${n.detail}` : ""}`,
      })),
      footer: "状态取自平台订单页 · 平台未提供物流细节时不展示",
      cardType: "shopping_shipment",
      extra: {
        shopping: {
          stage: "shipment",
          title,
          statusLabel,
          nodes,
          // V5/V3 物流卡需要金额与单号；平台没回吐就不给（客户端回退旧卡），不编造。
          ...(num(first.totalPrice) != null ? { price: num(first.totalPrice) } : {}),
          ...(str(first.orderId) ? { orderNo: str(first.orderId) } : {}),
          ...(str(r.platform)
            ? {
                platformLabel:
                  (BROWSER_SESSION_SITES as Record<string, { label: string } | undefined>)[
                    str(r.platform)
                  ]?.label ?? str(r.platform),
              }
            : {}),
        },
      },
    };
  },

  /**
   * shopping.pay.submit → 支付卡（金额 + 收银台 + 已完成支付按钮）。
   *
   * 收银台已拉起（内置浏览器打开或 alipay-bot 代付）后，给用户
   * 「我已完成支付」/「稍后再说」按钮；点击经 chat.user_action 转为等价
   * user_message，由 LLM 调 shopping.pay.check 同步状态。按钮不直接触发
   * 资金动作——支付前的确认仍由两阶段 confirmationToken 把守。
   */
  // 支付下单卡（2026-11-10）：payment.create_order（微信/支付宝 native 收款码）。
  // 复用手机端 ShoppingPayCard 的 extra.shopping stage=pay 载荷（零客户端改动）：
  // 金额 + 订单号 + 二维码（服务端生成的 dataURI，手机卡内直接可扫）。
  // 「我已完成支付」走 card.action → payment.pay.check → queryOrder 原地换卡。
  // ── 预订族报价卡（2026-11-10）：travel_booking.search / ride_hailing.quote /
  // restaurant.search / home_service.search 共用 BookingService.search 的选项
  // 形状（BookingOption[]）。此前零卡片——四族报价全部塌成正文长文本。通用
  // 列表卡（cardType=""）手机端现成渲染，每行一个选项：价格 + 名称 + 价格来源
  // 如实标注（api/scraped/database/estimated），模拟报价必须带标记。
  // book 阶段仍由模型带着 optionId 走两阶段确认，卡不代点。
  // 机票单独出「航班卡」：航司/航班号/起降时刻/价格/预订链接结构化透出，
  // 通用列表卡只有一行价格+标题，用户要的「真实时刻和票价」看不出来。
  // 非机票结果（酒店/火车票）仍走通用报价卡。
  "travel_booking.search": (r) =>
    buildTravelFlightCard(r) ?? buildBookingSearchCard(r, { showSource: false }),
  // flyai 复合入口 / 其底层 discover：酒店/机票/景点/商品列表直出通用卡
  // （此前未注册 → 委派 delivery=card 的产物在用户端无卡可出）。
  "travel_booking.discover": buildFlyaiDiscoverCard,
  flyai: buildFlyaiDiscoverCard,
  // 叫车报价单独出「选择车型卡」：通用列表卡没有可点的车型入口，手机端
  // 报价只能看不能选（用户反馈）。卡内动作把 optionId + 起终点原样带回，
  // 由 card.action 的两阶段确认闭环，不再让用户打字「就选经济型」。
  "ride_hailing.quote": buildRideQuoteCard,
  "restaurant.search": buildBookingSearchCard,
  "home_service.search": buildBookingSearchCard,
  // 叫车下单：阶段一出统一确认卡（与购物同款 shopping_confirm），
  // 阶段二成功出订单/支付卡（有支付链接时复用统一支付卡 shopping_pay）。
  "ride_hailing.book": buildRideBookCard,

  // 统一支付模块（2026-11-13）：payment.pay 的下一步动作决定卡面——
  // 待授权→授权页 + 「我已授权，继续」；待确认→一键确认扣款；待付款→收款码；
  // 已支付→成功回执。卡内动作直接调用统一支付服务，不再经 LLM 转述。
  "payment.pay": (r) => {
    const intentId = str(r.intentId);
    if (!intentId) return null;
    const action = str(r.nextAction);
    const amount = num(r.amount);
    const subject = str(r.subject);
    const channelLabel = str(r.channelLabel) || "支付";
    const mode = str(r.mode);
    const qrImage = str(r.qrCodeDataUrl);
    const amountText = amount != null ? `¥${amount}` : "见收银台";
    const baseItems: ToolCardItem[] = [
      { type: "check", text: `事由：${subject || intentId}` },
      { type: amount != null ? "num" : "check", text: `金额：${amountText} · ${channelLabel}` },
    ];

    if (action === "authorize") {
      const url = str(r.authorizationUrl);
      return {
        title: "🔐 需要支付授权",
        items: [
          ...baseItems,
          ...(url ? [{ type: "warn" as const, text: `授权页：${url}` }] : []),
        ],
        footer: "打开授权页设置额度并点「同意授权」，回来后点下面继续；未授权前不会扣款",
        cardType: "",
        actions: [
          {
            id: "payment_authorized",
            label: "我已授权，继续",
            variant: "primary",
            cardAction: "payment.intent.resume",
            payload: { intentId },
          },
          { id: "payment_later", label: "稍后再说", variant: "secondary" },
        ],
      };
    }

    if (action === "confirm") {
      return {
        title: "💳 确认支付",
        items: [...baseItems, { type: "warn", text: "超过免确认额度：需要你点头才会扣款" }],
        footer: "确认后立即发起扣款，确认 10 分钟内有效",
        cardType: "",
        actions: [
          {
            id: "payment_confirm",
            label: `确认支付 ${amountText}`,
            variant: "primary",
            cardAction: "payment.intent.confirm",
            payload: { intentId, confirmToken: str(r.confirmToken) },
          },
          { id: "payment_later", label: "先不付", variant: "secondary" },
        ],
      };
    }

    if (action === "pay") {
      return {
        title: "💳 支付确认",
        items: baseItems,
        footer:
          mode === "mock"
            ? "【模拟支付】不会产生真实扣款；付款后点下面确认"
            : `请使用${channelLabel}完成付款，完成后点下面确认`,
        cardType: "shopping_pay",
        extra: {
          shopping: {
            stage: "pay",
            title: `${channelLabel} · 待支付`,
            amount: amount != null ? `${amount}` : "",
            amountLabel: "应付金额",
            orderNo: intentId,
            platformLabel: channelLabel,
            ...(qrImage ? { qrImage } : {}),
            note: mode === "mock" ? "模拟支付单，不产生真实资金" : "扫码完成付款 · 支付结果以渠道查询为准",
          },
        },
        actions: [
          {
            id: "payment_pay_done",
            label: "我已完成支付，帮我确认",
            variant: "primary",
            cardAction: "payment.intent.check",
            payload: { intentId },
          },
          { id: "payment_later", label: "稍后再说", variant: "secondary" },
        ],
      };
    }

    if (action === "paid") {
      return {
        title: "✅ 支付成功",
        items: baseItems,
        footer: `已确认到账 · ${channelLabel}`,
        cardType: "",
      };
    }

    return null;
  },

  "payment.create_order": (r) => {
    const outTradeNo = str(r.outTradeNo);
    if (!outTradeNo) return null;
    const provider = str(r.provider) === "alipay" ? "alipay" : "wechat";
    const providerName = provider === "alipay" ? "支付宝" : "微信支付";
    const amount = num(r.amount);
    const description = str(r.description);
    const qrImage = str(r.qrCodeDataUrl);
    const items: ToolCardItem[] = [
      { type: "check", text: `订单：${description || outTradeNo}` },
      {
        type: amount != null && amount > 0 ? "num" : "check",
        text: `金额：${amount != null ? `¥${amount}` : "见收银台"} · ${providerName}`,
      },
    ];
    return {
      title: "💳 支付确认",
      items,
      footer:
        str(r.instruction) ||
        `请使用${providerName}扫码完成付款，完成后点下方确认`,
      cardType: "shopping_pay",
      extra: {
        shopping: {
          stage: "pay",
          title: `${providerName} · 待支付`,
          amount: amount != null ? `${amount}` : "",
          amountLabel: "应付金额",
          orderNo: outTradeNo,
          platformLabel: providerName,
          // dataURI 二维码（服务端生成）：ShoppingPayCard 内嵌展示，手机直接扫
          ...(qrImage ? { qrImage } : {}),
          note: "我不保存你的支付信息，也不代你扣款 · 支付完成后点下面确认",
        },
      },
      actions: [
        {
          id: "payment_pay_done",
          label: "我已完成支付，帮我确认",
          variant: "primary",
          cardAction: "payment.pay.check",
          payload: { outTradeNo, provider },
        },
        { id: "payment_later", label: "稍后再说", variant: "secondary" },
      ],
    };
  },

  "shopping.pay.submit": (r) => {
    if (r.ok !== true) return null;
    const localOrderId = str(r.orderId) || str(r.localOrderId);
    if (!localOrderId) return null;
    const platform = str(r.platform);
    const amount = num(r.amountCny);
    const itemTitle = str(r.itemTitle);
    const items: ToolCardItem[] = [
      {
        type: "check",
        text: `订单：${itemTitle || localOrderId}`,
      },
      {
        type: amount != null && amount > 0 ? "num" : "check",
        text: `平台：${platform || "未知"}${amount != null && amount > 0 ? ` · 金额：¥${amount}` : ""}`,
      },
    ];
    return {
      title: "💳 支付确认",
      items,
      footer: "完成支付后点击确认，我会同步订单状态",
      cardType: "shopping_pay",
      // 手机端支付卡载荷：金额 + 订单号 + 收银台提示。二维码只在服务端
      // 真拿到平台码图时才下发（data URI），没有就不画假码。
      extra: {
        shopping: {
          stage: "pay",
          title: "订单已提交 · 待支付",
          amount: amount != null ? `${amount}` : "",
          amountLabel: "应付金额",
          orderNo: str(r.platformOrderId) || localOrderId,
          platformLabel: platform,
          note: "我不保存你的支付信息，也不代你扣款 · 支付完成后点下面确认",
        },
      },
      actions: [
        {
          id: "shopping_pay_done",
          label: "我已完成支付，帮我确认",
          variant: "primary",
          // 卡内动作：服务端直接查支付态并把这张卡推进到物流/订单态
          cardAction: "shopping.pay.check",
          payload: { localOrderId, platform },
        },
        { id: "shopping_pay_later", label: "稍后再说", variant: "secondary" },
      ],
    };
  },
};

/**
 * 复合工具 shopping.compare：按回执形状分派到原来的三个 builder。
 * 旧名（prices/research/watch）继续保留——历史事件与回放里的老工具名仍需能建卡，
 * 但新对话只会有 shopping.compare。
 */
BUILDERS["shopping.compare"] = (r) => {
  const name = Array.isArray(r.watches)
    ? "shopping.compare.watch"
    : Array.isArray(r.sources)
      ? "shopping.compare.research"
      : "shopping.compare.prices";
  return BUILDERS[name]?.(r) ?? null;
};

/** 预订族报价来源标签（价格按来源如实标注，估算不得当实价汇报）。 */
const BOOKING_PRICE_SOURCE_LABELS: Record<string, string> = {
  api: "实时接口",
  scraped: "页面代查",
  database: "价格库",
  list: "价格库",
  estimated: "估算",
};

/** 机票时刻「2026-12-20 23:10:00」→「12-20 23:10」；解析失败原样返回。 */
function shortFlightTime(v: string): string {
  const m = /^\d{4}-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})/.exec(v.trim());
  return m ? `${m[1]}-${m[2]} ${m[3]}:${m[4]}` : v.trim();
}

/**
 * travel_booking.search（机票）→ travel_flight 卡。
 *
 * 只处理 extra.type=flight 的选项：把航班号/航司/起降时刻/舱位/价格/预订链接
 * 结构化进 extra.flights，手机端专用卡按行渲染（时刻→票价→来源）。
 * 酒店/火车票结果返回 null 回落通用报价卡。
 */
function buildTravelFlightCard(r: Record<string, unknown>): ToolCardPayload | null {
  const rawOptions = Array.isArray(r.options) ? r.options : [];
  if (rawOptions.length === 0) return null;
  const flights: Array<{
    optionId: string;
    code: string;
    from: string;
    to: string;
    departTime: string;
    arriveTime: string;
    seat: string;
    amountCny: number | null;
    bookingUrl: string;
    priceSource: string;
    note: string;
  }> = [];
  for (const raw of rawOptions.slice(0, 8)) {
    const o = (raw ?? {}) as Record<string, unknown>;
    const extra = (o.extra ?? {}) as Record<string, unknown>;
    if (str(extra.type) !== "flight") continue;
    const code = str(extra.code);
    if (!code) continue;
    flights.push({
      optionId: str(o.id),
      code,
      from: str(extra.from),
      to: str(extra.to),
      departTime: str(extra.departTime),
      arriveTime: str(extra.arriveTime),
      seat: str(extra.seat),
      amountCny: num(o.amountCny),
      bookingUrl: str(extra.bookingUrl),
      priceSource: str(extra.priceSource),
      note: str(extra.priceNote),
    });
  }
  if (flights.length === 0) return null;
  const items: ToolCardItem[] = flights.map((f) => {
    const dep = f.departTime ? shortFlightTime(f.departTime) : "";
    const arr = f.arriveTime ? shortFlightTime(f.arriveTime) : "";
    const route = f.from && f.to ? `${f.from}→${f.to}` : "";
    const timeText = dep || arr ? `${dep}${arr ? ` – ${arr}` : ""}` : "";
    const priceText = f.amountCny != null && f.amountCny > 0 ? `¥${f.amountCny}` : "价格以平台为准";
    const source = BOOKING_PRICE_SOURCE_LABELS[f.priceSource] ?? "";
    return {
      type: f.amountCny != null && f.amountCny > 0 ? "num" : "check",
      text: [timeText, `${f.code}${route ? ` ${route}` : ""}`, f.seat, priceText, source ? `来源：${source}` : ""]
        .filter(Boolean)
        .join(" · "),
    };
  });
  const providerLabel = str(r.providerLabel) || str(r.provider) || "飞猪 FlyAI";
  return {
    title: "✈️ 实时航班",
    items,
    footer: `来源：${providerLabel} · 价格以下单页实价为准 · 点航班可去飞猪预订`,
    cardType: "travel_flight",
    extra: { flights },
  };
}

/**
 * 预订族报价 → 通用列表卡（travel/ride/restaurant/home_service 四族共用）。
 *
 * [opts.showSource] 缺省 true：行尾带「来源：X」，卡底 footer 带「来源：商家 ·
 * 汇总与未取到报价的源明细 · 价格按来源如实标注」。旅游族传 false（2026-12-13
 * 用户定稿）：footer 那段是给模型看的取数溯源（CLI 装没装、哪个源没取到、怎么
 * 安装），整段摊在用户卡面上是内部信息外泄——来源如实性仍由回执 note 交给模型
 * 在正文里转述，卡面只留报价本身。模拟报价标记不属于来源文案，照旧保留。
 */
function buildBookingSearchCard(
  r: Record<string, unknown>,
  opts: { showSource?: boolean } = {},
): ToolCardPayload | null {
  const showSource = opts.showSource ?? true;
  const rawOptions = Array.isArray(r.options) ? r.options : [];
  if (rawOptions.length === 0) return null;
  const providerLabel = str(r.providerLabel) || str(r.provider);
  const items: ToolCardItem[] = [];
  for (const raw of rawOptions.slice(0, 8)) {
    const o = (raw ?? {}) as Record<string, unknown>;
    const price = num(o.amountCny);
    const title = str(o.title).slice(0, 40);
    if (!title) continue;
    const desc = str(o.description).slice(0, 30);
    const extra = (o.extra ?? {}) as Record<string, unknown>;
    const sourceLabel = showSource
      ? (BOOKING_PRICE_SOURCE_LABELS[str(extra.priceSource)] ?? "")
      : "";
    const simulated = o.simulated === true;
    const parts = [
      price != null && price > 0 ? `¥${price}` : "价格以平台为准",
      title,
      desc ? `（${desc}）` : "",
      sourceLabel ? ` · 来源：${sourceLabel}` : "",
      simulated ? " · 模拟报价" : "",
    ].filter(Boolean);
    items.push({ type: price != null && price > 0 ? "num" : "check", text: parts.join(" ") });
  }
  if (items.length === 0) return null;
  const note = str(r.note);
  const footer = showSource
    ? [
        providerLabel ? `来源：${providerLabel}` : "",
        note,
        "价格按来源如实标注，下单结算以平台实价为准",
      ]
      .filter(Boolean)
      .join(" · ")
    : "";
  return {
    title: "📋 可选报价",
    items,
    ...(footer ? { footer } : {}),
    cardType: "",
  };
}

/** 网约车 provider key → 展示名（回执里没带 providerLabel 时兜底）。
 *  不再带「（官方 MCP）」这类实现细节：用户要的是「滴滴出行」，不是桥接方式。 */
const RIDE_PROVIDER_LABELS: Record<string, string> = {
  didi: "滴滴出行",
  simulated: "模拟网约车",
};

function rideProviderLabel(r: Record<string, unknown>): string {
  return str(r.providerLabel) || RIDE_PROVIDER_LABELS[str(r.provider)] || str(r.provider);
}

/** 去掉标题里重复的「（预估 ¥58）」价格括注——价格由卡面单独展示。 */
function stripPriceFromTitle(title: string): string {
  return title
    .replace(
      /\s*[（(]\s*(?:预估|模拟)?\s*(?:价|价格|估价)?\s*[:：]?\s*[¥￥]?\s*[\d.]+\s*元?\s*[）)]/g,
      "",
    )
    .trim();
}

/** 叫车报价 → 选择车型卡（每个车型一行 + 一个可点的选择动作）。 */
function buildRideQuoteCard(r: Record<string, unknown>): ToolCardPayload | null {
  const rawOptions = Array.isArray(r.options) ? r.options : [];
  if (rawOptions.length === 0) return null;
  const req = (r.rideRequest ?? {}) as Record<string, unknown>;
  const pickup = str(req.pickup);
  const dropoff = str(req.dropoff);
  const city = str(req.city);
  const scheduleAt = str(req.scheduleAt);
  const provider = str(r.provider);
  const providerLabel = rideProviderLabel(r);
  // 加值信息（2026-11-20）：滴图驾车路线（里程/耗时/轨迹）
  const routeRaw = (r.route ?? null) as Record<string, unknown> | null;

  const items: ToolCardItem[] = [];
  const rideOptions: Array<Record<string, unknown>> = [];
  for (const raw of rawOptions.slice(0, 6)) {
    const o = (raw ?? {}) as Record<string, unknown>;
    const optionId = str(o.id);
    const fullTitle = str(o.title);
    if (!optionId || !fullTitle) continue;
    const name = stripPriceFromTitle(fullTitle) || fullTitle;
    const price = num(o.amountCny);
    const priceLabel = price != null ? `¥${price}` : "价格以平台为准";
    let meta = str(o.description);
    if (meta.startsWith(name)) meta = meta.slice(name.length).replace(/^[\s·]+/, "");
    const route = pickup && dropoff ? `${pickup} → ${dropoff}` : "";
    if (route && meta.startsWith(route)) meta = meta.slice(route.length).replace(/^[\s·]+/, "");
    // 价格已单独展示：去掉描述尾部的「· 预估 ¥58」，避免同一行重复两次。
    meta = meta.replace(/\s*·?\s*预估\s*[¥￥]?\s*[\d.]+\s*元?\s*$/, "").trim();
    const simulated = o.simulated === true;
    const extra = (o.extra ?? {}) as Record<string, unknown>;

    items.push({
      type: "num",
      text: [priceLabel, name, meta ? `· ${meta}` : "", simulated ? "· 模拟报价" : ""]
        .filter(Boolean)
        .join(" "),
    });
    rideOptions.push({
      optionId,
      name,
      price: priceLabel,
      amountCny: price,
      description: meta,
      etaMinutes: num(o.etaMinutes),
      durationMinutes: num(o.durationMinutes),
      simulated,
      carType: str(extra.carType),
      action: {
        id: `ride_pick_${rideOptions.length}`,
        label: "就选这个",
        variant: "primary",
        cardAction: "ride.book.prepare",
        // 客户端不解释参数：起终点/城市/时间由服务端预埋，点选原样回传。
        payload: {
          optionId,
          dropoff,
          ...(pickup ? { pickup } : {}),
          ...(provider ? { provider } : {}),
          ...(city ? { city } : {}),
          ...(scheduleAt ? { scheduleAt } : {}),
        },
      },
    });
  }
  if (items.length === 0) return null;

  // 驾车路线摘要行（第一行，2026-11-20）：让用户下单前心里有数
  const routeDistance = str(routeRaw?.distanceText);
  const routeDuration = str(routeRaw?.durationText);
  if (routeDistance || routeDuration) {
    items.unshift({
      type: "check",
      text: [routeDistance, routeDuration].filter(Boolean).join(" · "),
    });
  }

  // 卡面只留「这一趟多少钱」，渠道实现/确认流程/免责说明一概不写
  // （「官方 MCP」「两阶段确认」「价格为预估…」用户不需要看到，2026-11-24）。
  const footer = scheduleAt ? `用车时间 ${shortTime(scheduleAt)}` : "";

  // 轨迹点压缩下发（前端画线用）：>400 点截断，[lat,lng] 对比对象省 40% 体积
  const rawPoints = Array.isArray(routeRaw?.points) ? (routeRaw!.points as Array<{ lat: number; lng: number }>) : [];
  const route = routeRaw
    ? {
        distanceText: routeDistance,
        durationText: routeDuration,
        ...(rawPoints.length > 0
          ? { points: rawPoints.slice(0, 400).map((p) => [p.lat, p.lng] as [number, number]) }
          : {}),
        // 起终点坐标（WGS-84）：没有轨迹时客户端也要能标出两端点
        ...(routeRaw.from ? { from: routeRaw.from } : {}),
        ...(routeRaw.to ? { to: routeRaw.to } : {}),
      }
    : null;

  return {
    title: "选车型",
    items,
    footer,
    cardType: "ride_quote",
    extra: {
      ride: {
        stage: "quote",
        // 配了 AMAP_JS_KEY 才用卡内 3D 地图（WebView + 高德 JS API），否则保持 flutter_map
        map3d: rideMap3dEnabled(),
        pickup,
        dropoff,
        providerLabel,
        scheduleAt,
        options: rideOptions,
        ...(route ? { route } : {}),
      },
    },
  };
}

/**
 * 叫车下单 → 阶段一确认卡（与购物同款 shopping_confirm，令牌倒计时 + 确认按钮）；
 * 阶段二成功 → 有支付链接时复用统一支付卡 shopping_pay，否则出订单回执卡。
 */
function buildRideBookCard(r: Record<string, unknown>): ToolCardPayload | null {
  if (r.ok !== true) return null;
  const simulated = r.simulated === true;
  const amount = num(r.amountCny);
  const providerLabel = rideProviderLabel(r);
  const orderId = str(r.orderId);

  if (r.needsConfirmation === true) {
    const optionTitle = stripPriceFromTitle(str(r.optionTitle)) || str(r.optionTitle);
    const pickup = str(r.pickup);
    const dropoff = str(r.dropoff);
    const scheduleAt = str(r.scheduleAt);
    const token = str(r.confirmationToken);
    const expiresInMs = num(r.expiresInMs);
    const optionId = str(r.optionId);

    const rows: Array<{ k: string; v: string }> = [];
    if (optionTitle) rows.push({ k: "车型", v: optionTitle });
    if (pickup) rows.push({ k: "上车点", v: pickup });
    if (dropoff) rows.push({ k: "目的地", v: dropoff });
    if (scheduleAt) rows.push({ k: "用车时间", v: shortTime(scheduleAt) });

    return {
      title: "确认叫车",
      items: rows.map((row) => ({ type: "num" as const, text: `${row.k}：${row.v}` })),
      footer: simulated ? "当前为模拟模式，不会真实下单或扣费" : "确认后立即叫车",
      cardType: "shopping_confirm",
      extra: {
        shopping: {
          stage: "confirm",
          title: "确认叫车",
          ...(expiresInMs != null && expiresInMs > 0 ? { expiresInMs } : {}),
          rows,
          ...(amount != null ? { total: `¥${amount}`, totalLabel: "预估车费" } : {}),
          buttons: [
            { label: "确认叫车", variant: "primary", cardAction: "ride.book.confirm" },
            { label: "先不叫", variant: "secondary", cardAction: "local.dismiss" },
          ],
          actions: {
            optionId,
            dropoff,
            ...(pickup ? { pickup } : {}),
            ...(str(r.city) ? { city: str(r.city) } : {}),
            ...(str(r.provider) ? { provider: str(r.provider) } : {}),
            ...(scheduleAt ? { scheduleAt } : {}),
            ...(token ? { confirmationToken: token } : {}),
          },
        },
      },
    };
  }

  const tracking = (r.tracking ?? {}) as Record<string, unknown>;
  const driver = str(tracking.driver);
  const plate = str(tracking.plate);
  const eta = num(tracking.etaMinutes);
  const paymentUrl = str(r.paymentUrl);

  const items: ToolCardItem[] = [
    ...(orderId ? [{ type: "check" as const, text: `订单：${orderId}` }] : []),
    ...(driver
      ? [{ type: "check" as const, text: `司机：${driver}${plate ? ` · ${plate}` : ""}` }]
      : []),
    ...(eta != null ? [{ type: "check" as const, text: `预计 ${eta} 分钟到达` }] : []),
    ...(amount != null
      ? [{ type: "num" as const, text: `预估车费：¥${amount}` }]
      : []),
  ];
  if (items.length === 0) items.push({ type: "check", text: "叫车请求已提交" });

  if (paymentUrl) {
    return {
      title: "订单已提交 · 待支付",
      items,
      footer: "支付链接已生成，请打开完成支付；支付结果以平台为准",
      cardType: "shopping_pay",
      extra: {
        shopping: {
          stage: "pay",
          title: `${providerLabel} · 待支付`,
          ...(amount != null ? { amount: `${amount}` } : {}),
          amountLabel: "应付金额",
          ...(orderId ? { orderNo: orderId } : {}),
          platformLabel: providerLabel,
          note: "Agent 不代付，支付页由你本人完成",
        },
      },
    };
  }

  return {
    title: simulated ? "已提交叫车（模拟）" : "已叫车",
    items,
    footer: simulated
      ? "模拟模式：不会产生真实订单与扣费"
      : "司机接单后可在对话里问「车到哪了」查看进度",
    cardType: "order",
  };
}

/** 查注册 builder；未注册返回 null */
export function lookupToolCardBuilder(toolName: string): ToolCardBuilder | null {
  return BUILDERS[toolName.trim()] ?? null;
}

/** 由结构化结果建卡 payload；结构异常/空数据返回 null（调用方回退文本路由） */
export function buildToolCard(
  toolName: string,
  result: Record<string, unknown>,
): ToolCardPayload | null {
  const builder = lookupToolCardBuilder(toolName);
  if (!builder) return null;
  try {
    return builder(result);
  } catch {
    return null;
  }
}

/**
 * 工具循环路径的天气结果确定性附卡（L1）。
 *
 * weather.get_local 已并入进程内延迟目录检索（不强制路由），常规对话轮 LLM
 * 在 tool-loop 内自主调用天气工具，末轮只输出口语正文、reply.toolName 为空 →
 * 单工具直跑路径的 processAssistantText({toolName,toolResult}) 拿不到回执，
 * 天气卡恒附不上（真实回归：天气回答恒为纯文本）。这里从 onExternalToolExecuted
 * 聚合的真实结果建 weather 卡；多次调用（多地对比）合并为一张多地卡，每个城市一行。
 * 正文已带结构化标记时不动（单工具直跑路径已附卡，防双重包裹）。
 */
export function attachWeatherResultCardFromExecuted(
  text: string,
  executed: ReadonlyArray<{ toolName: string; result: Record<string, unknown> }>,
): string {
  if (containsStructuredMarker(text)) return text;
  const weatherResults = executed
    .filter((mt) => mt.toolName === "weather.get_local")
    .map((mt) => mt.result);
  if (weatherResults.length === 0) return text;
  const payload =
    weatherResults.length === 1
      ? buildToolCard("weather.get_local", weatherResults[0])
      : buildMergedWeatherCard(weatherResults);
  if (!payload || payload.items.length === 0) return text;
  return buildCardMarker(payload, text);
}

/** 多次天气调用 → 一张多地 weather 卡：每个城市一行「地点 天气，气温」，建议取最后一条 */
function buildMergedWeatherCard(
  results: ReadonlyArray<Record<string, unknown>>,
): ToolCardPayload | null {
  const items: ToolCardItem[] = [];
  let title = "";
  for (const r of results) {
    const location = str(r.locationLabel);
    const weatherText = str(r.weatherText) || str(r.summary);
    const range = str(r.todayRangeC);
    if (!weatherText && !range) continue;
    const parts = [weatherText, range ? `气温 ${range}` : ""].filter(Boolean);
    const rain = num(r.peakRainPct);
    const rainLine = rain != null ? rainText("今天", rain, str(r.todayRainPeriod)) : null;
    if (rainLine) parts.push(rainLine);
    items.push({
      type: "num",
      text: `${location ? location + " " : ""}${parts.join("，")}`,
    });
    if (!title) title = str(r.summary) || (location ? `${location} 天气实况` : "天气实况");
  }
  if (items.length === 0) return null;
  return {
    title: results.length > 1 ? "多地天气" : title,
    items,
    // 2026-11-04 用户定稿：着装不放卡片，留给 LLM 正文最后一句自然带出
    cardType: "weather",
  };
}

/**
 * 已带「卡片/摘要类」标记的正文不重复附卡（防双重包裹）。
 * 注意 [RENDER_AS:xxx]（structured/brief 等正文形态声明）**不在拦截集**：
 * 富文本正文 + 尾部来源卡是并存的正确形态（结构化回答不排斥附上搜索来源），
 * 此前整段拦截会让带意图词的搜索轮次永远丢卡（真实场景回归发现）。
 */
const STRUCTURED_MARKERS = [
  "[AGENT_RESULT_CARD_START]",
  "[CONTENT_SUMMARY_V2_START]",
  "[IMAGE_RESULT_START]",
];

function containsStructuredMarker(text: string): boolean {
  return STRUCTURED_MARKERS.some((m) => text.includes(m));
}

/**
 * 与 agent-result-formatter 的 cardId 规则一致（cardType 非空才生成）。
 * 2026-11-12 根修：cardId 改为 payload 内容寻址（card-identity.ts）——
 * 同一张卡跨阶段重算（full 主链路 + done 兜底）cardId 恒一致，附卡去重
 * 才能幂等；时间戳随机 id 曾致提醒确认卡两端双卡。
 */
/**
 * ToolCardPayload → 客户端 AgentResultData JSON（与 buildCardMarker 内嵌的
 * 卡 JSON 逐字段一致，含内容寻址 cardId）。供「工具一返回就推结构化卡」
 * 的流式推卡与 done 帧定稿共用同一形态，两端渲染/动作回传不断层。
 */
export function toClientCardJson(
  payload: ToolCardPayload,
): Record<string, unknown> {
  // 场景自带语义 cardId（如行程需求卡 req_days）时保留；否则内容寻址生成
  const selfId = (payload as unknown as Record<string, unknown>).cardId;
  const cardId =
    typeof selfId === "string" && selfId.trim() ? selfId : stableCardId(payload);
  return {
    avatar: "NB",
    avatarStyle: "default",
    title: payload.title,
    items: payload.items,
    footer: payload.footer ?? "",
    cardType: payload.cardType,
    // 带按钮的确认卡（支付确认等）：非空时客户端渲染为 AgentActionChoiceCard
    actions: payload.actions ?? [],
    speak: "",
    cardId,
    // 扩展卡型的附加协议字段（product_compare 的分侧大图/转置对比表/视频入口；
    // product_pick 的立场化主推/备选定位/渠道价 CTA；
    // price_compare 的跨平台分组报价/决策页入口）
    ...(payload.sides ? { sides: payload.sides } : {}),
    ...(payload.compare ? { compare: payload.compare } : {}),
    ...(payload.videos ? { videos: payload.videos } : {}),
    ...(payload.pick ? { pick: payload.pick } : {}),
    ...(payload.alternatives ? { alternatives: payload.alternatives } : {}),
    ...(payload.ugc ? { ugc: payload.ugc } : {}),
    ...(payload.priceCompare ? { priceCompare: payload.priceCompare } : {}),
    ...(payload.extra ? { extra: payload.extra } : {}),
    ...(payload.travelNav ? { travelNav: payload.travelNav } : {}),
  };
}

export function buildCardMarker(payload: ToolCardPayload, leadText: string): string {
  const json = JSON.stringify(toClientCardJson(payload));
  const parts: string[] = [];
  if (leadText.trim()) parts.push(leadText.trim());
  parts.push(`[AGENT_RESULT_CARD_START]\n${json}\n[AGENT_RESULT_CARD_END]`);
  return parts.join("\n\n");
}

/**
 * 尝试把注册工具的结构化结果附卡到回复文本上。
 * 返回 null 表示未附卡（工具未注册/builder 建卡失败/正文已含结构化标记），
 * 调用方回退既有文本路由；返回值即最终文本（LLM 口头回复作前导 + 卡标记）。
 */
export function tryAttachToolResultCard(
  text: string,
  toolName: string | undefined,
  toolResult: Record<string, unknown> | undefined,
): string | null {
  if (!toolName || !toolResult || typeof toolResult !== "object") return null;
  if (!lookupToolCardBuilder(toolName)) return null;
  if (containsStructuredMarker(text)) return null;
  const payload = buildToolCard(toolName, toolResult);
  if (!payload || payload.items.length === 0) return null;
  return buildCardMarker(payload, text);
}
