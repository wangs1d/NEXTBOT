/**
 * 智能行程规划服务
 *
 * 架构：实时搜索 + 持久化共享缓存
 *
 * 数据流：
 *   用户输入 → 解析目的地/天数 → 查缓存 → 命中?直接返回 : 调POI源搜索→存缓存→返回
 *
 * API来源：
 *   - 高德 v3 place/text: 国内 POI 搜索（景点/酒店/餐厅/咖啡茶馆，extensions=all 带实拍图）
 *   - Wikidata: 国际 POI 免 key 实时源（景点/酒店/餐厅/咖啡，见 wikidata-service.ts）
 *   - Nominatim / Photon: 仅地理编码（地名→坐标），不作为 POI 源
 *
 * 缓存：POICacheManager（文件持久化 + 内存加速，全局共享）
 */

import { haversineMeters } from "../../services/geo-utils.js";
import { wgs84ToGcj02 } from "../../services/reverse-geocode-service.js";
import type { Coordinates, AgentTrace } from './types.js';
import type { TravelPersona } from '../../services/user-personalization/user-personalization-service.js';
import https from 'node:https';
import { poiCache, type CacheEntry, type RawPOI } from './poi-cache-manager.js';
import { searchWikidataPois, lookupPlaceByLabel, isChinaCountryQid } from './wikidata-service.js';
import { isPlausiblePoiName } from './poi-name-filter.js';
import { pricingService, formatQuotePriceInfo, type MemberTier, type PriceQuote, type BoundPlatform, type PricingContext } from './pricing-service.js';
import { travelMediaStore, type PoiMediaType } from './travel-media-store.js';
import { fetchStockPhotoUrls } from './stock-photos.js';
import { WIKI_BLOCKED_PATTERNS, isCleanImageUrl } from './image-url-filters.js';
import {
  destinationCoverStore,
  destinationCoverKey,
  type CoverPoolRecord,
  type DestinationCoverSource,
} from './travel-destination-cover-store.js';
import { compressImage } from '../../services/image-caption-service.js';
import { resolvePrimaryLlmClientConfig, bypassChatRequestExtras } from '../../external-model/resolve-provider.js';
import { modelSupportsVision } from '../../external-model/vision-support.js';
import OpenAI from 'openai';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { WeatherService, type WeatherBrief } from '../../services/weather-service.js';
import { amapDrivingRoute, amapWalkingRoute, isInChinaRoute } from '../../services/route-duration-service.js';
import { isDomesticCoordinate } from '../../services/country-polygons.js';
import { knowledgeBase } from './knowledge-base.js';
import { extractDays, extractDestination, extractPreferences } from './intent-parser.js';
import { addDaysISO, daysFromToday, isValidISODate, localTodayISO } from './travel-date.js';
import { verifyItinerary, summarizeIssues, type DossierIssue } from './travel-poi-dossier.js';
import { travelFavoritesStore } from './travel-favorites-store.js';
import { travelPlanStore, type StoredTravelPlan } from './travel-plan-store.js';
import {
  lookupAttractionPrice,
  lookupHotelPrice,
  lookupTransportPrice,
  lookupFlyaiHotAttractions,
  lookupHotelOptions,
  restaurantCostOf,
} from './travel-live-pricing.js';
import { emitTravelProgress } from './travel-progress-bus.js';
import { gcj02ToWgs84 } from './coord-transform.js';
import {
  normalizePlaceQuery,
  pickBestPlaceCandidate,
  isLandmarkPoiType,
  validatePoiPlacement,
} from './place-resolver.js';
import { auditChatCompletion } from "../../services/llm-token-audit.js";

/** 编排阶段的交通腿结果（OSRM 或 haversine 估算） */
type TransportLeg = {
  mode: string;
  durationMin: number;
  distanceKm: number;
  note?: string;
  /** 车程来源：amap/osrm 是真实路网，estimate 是直线推算（展示必须标「约」） */
  source?: 'amap' | 'osrm' | 'estimate';
};

/**
 * 交通段正则抽取（travel-upgrade-plan P2，导出供测试与调度器复用）。
 * 车次：G/D/C/K/T/Z + 1-4 位数字；航班：两位航司码 + 3-4 位数字。
 * 诚实边界：只抽数量与类型，用户没给的时刻绝不构造（depTime/arrTime 留空，
 * 调度器对无时刻段降级为行程当日早间提醒）。
 */
export function extractTransferSegments(input: string, destination: string): TransferSegment[] {
  if (!input) return [];
  const out: TransferSegment[] = [];
  const seen = new Set<string>();
  // 车次（去程语义：出现在规划输入里 = 用户将乘坐前往目的地）
  const trainRe = /(?<![A-Za-z0-9])([GDC_KTZ])\s?(\d{1,4})(?![0-9])/g;
  for (const m of input.toUpperCase().matchAll(trainRe)) {
    const no = `${m[1]}${m[2]}`;
    if (seen.has(no)) continue;
    seen.add(no);
    out.push({ type: 'train', role: 'arrival', no, from: '出发地', to: destination || '目的地' });
  }
  // 航班号：IATA 航司两位码 + 3-4 位数字（CA1832 / MU5137）
  const flightRe = /(?<![A-Za-z0-9])([A-Z0-9]{2})(\d{3,4})(?![0-9])/g;
  for (const m of input.toUpperCase().matchAll(flightRe)) {
    const no = `${m[1]}${m[2]}`;
    if (seen.has(no)) continue;
    // 车次字母（G/D/C/K/T/Z）开头的两位已被 trainRe 吃掉，这里只收真航班形态
    if (/^[GDC_KTZ]\d+$/.test(no)) continue;
    seen.add(no);
    out.push({ type: 'flight', role: 'arrival', no, from: '出发地', to: destination || '目的地' });
  }
  return out.slice(0, 4);
}

/** 单个时段的天气语境（供天气×时段智能排程） */
interface SlotWeatherCtx {
  rainy: boolean;
  hot: boolean;
  cold: boolean;
  precipPct: number;
}

/** 整日天气语境：上午/下午/晚间三段 + 全天聚合（天气获取失败时为 null，按中性天气排程） */
interface TripWeatherCtx {
  morning: SlotWeatherCtx;
  afternoon: SlotWeatherCtx;
  evening: SlotWeatherCtx;
  /** 白天（上午或下午）有雨 → 全天内景区分需室内优先 */
  isRainyDay: boolean;
  isHotDay: boolean;
  isColdDay: boolean;
  /** 一句话摘要（提示文案用） */
  summary: string;
}

/** 单个行程日的天气包：时段化语境 + 当天一句话摘要（天气获取失败 ctx=null，按中性天气排程） */
interface TripDayWeather {
  ctx: TripWeatherCtx | null;
  summary?: string;
}

/** 降雨相关 WMO 天气码（Open-Meteo） */
const RAIN_WEATHER_CODES = new Set([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82, 95, 96, 99]);

// ==================== 行程级二级缓存 ====================
// 相同的 目的地+天数+偏好 组合，在 POI 缓存未刷新时整份行程直接复用。
// POI 缓存 set 时 createdAt 变化 → 行程缓存自然失效；图片回写不进 createdAt，
// 二次规划仍享受图片命中（见 collectMediaForDays）。
const ITINERARY_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const ITINERARY_CACHE_MAX = 48;
const itineraryCache = new Map<
  string,
  { ts: number; poiUpdatedAt: string; result: PlanningResult }
>();

/** 写入行程缓存（超过上限踢掉最旧的） */
function cacheItinerary(key: string, entry: { ts: number; poiUpdatedAt: string; result: PlanningResult }): void {
  itineraryCache.set(key, entry);
  if (itineraryCache.size <= ITINERARY_CACHE_MAX) return;
  let oldestKey: string | null = null;
  let oldestTs = Infinity;
  for (const [k, v] of itineraryCache) {
    if (v.ts < oldestTs) { oldestTs = v.ts; oldestKey = k; }
  }
  if (oldestKey) itineraryCache.delete(oldestKey);
}

// ======================== 类型定义 ========================

export interface PlanningRequest {
  input: string;
  destination?: string;
  days?: number;
  preferences?: string[];
  /** 用户会员等级（normal/silver/gold/diamond/platinum） */
  memberTier?: MemberTier;
  /** 已绑定的外部平台账户（Booking/Agoda/携程/美团 等，OAuth 授权后传入） */
  boundPlatforms?: BoundPlatform[];
  /** 会话 ID（可选）：传入时通过 travel-progress-bus 向聊天侧流式汇报规划进度 */
  sessionId?: string;
  /** 归属用户 actorId（可选）：收藏加权等按 actor 取数；缺省不跨用户加权 */
  actorId?: string;
  /**
   * 同一目的地已有行程用过的封面 URL：本次规划要换一张没被用过的目的地形象照。
   * 调用方（行程工具/规划会话）从 travelPlanStore 摘出来后传入；缺省不避让。
   */
  avoidCoverUrls?: string[];
  /** 用户画像提示（UserFact travel 类别；原文未说的 style 用它兜底；含 POI 负向偏好与人格分型，travel 双端②③） */
  profileHints?: {
    photoDriven?: boolean;
    experienceDriven?: boolean;
    /** 攻略页「不感兴趣」累积的同类标签：命中候选降权（同类衰减） */
    dislikeTags?: string[];
    /** 点过不感兴趣的 POI 名：命中候选重罚（下轮排除向） */
    dislikeNames?: string[];
    /** 旅行人格分型：攻略页徽章 + 每日景点密度微调 */
    persona?: TravelPersona;
  };
  /** 交通大段（对话中收集到的车次/航班；未提供时从 input 正则兜底抽取） */
  transfers?: TransferSegment[];
  // ===== 规划主线 F0：结构化槽位（工具入参/简报卡回传；优先级高于 input 正则） =====
  /** 出发地城市 */
  origin?: string;
  /** 出发地所在省级行政区（定位回填时携带，供无直飞时选转机枢纽） */
  originRegion?: string;
  /** 预订选择卡用户选定的往返大交通（有实价才传入；预算直接用该价，不再现查） */
  selectedTransport?: {
    mode: 'flight' | 'train';
    amount: number;
    label: string;
    note?: string;
    viaHub?: string;
  };
  /** 出发地来源：located=按用户 GPS 定位补的默认值（简报卡如实标注「按定位」） */
  originSource?: 'located';
  /** 出发日 YYYY-MM-DD；未传则按本地今天兜底 */
  startDate?: string;
  /** 同行人构成 */
  party?: TripPreferences['party'];
  /** 心愿景点（必须排进日程；未在 POI 池命中的会如实回报「没找到」） */
  wishlist?: string[];
  /** 点名餐厅 */
  foodWishlist?: string[];
  /** 点名酒店/民宿（种草卡勾选；排序置顶 + 定向补搜） */
  stayWishlist?: string[];
  /** 住宿落位诉求（与 hotelFocusRef 配对使用） */
  hotelFocus?: TripPreferences['hotelFocus'];
  /** 住宿落位参照点（hotelFocus='attraction' 时的景点名） */
  hotelFocusRef?: string;
}

/**
 * 从用户自然语言解析出的结构化偏好
 * （与 request.preferences 并集：自由文本标签 + 抽取出的语义标签 + 目的地常识 + 默认值）
 */
export interface TripPreferences {
  /** 原始自由文本标签 */
  raw: string[];
  /** 靠海/海景/海滨/沙滩 */
  seaside: boolean;
  /** 酒店带泳池（内置或室外） */
  pool: boolean;
  /** 想要更多游玩/活动项目（拉满每天景点数） */
  activities: boolean;
  /** 适合带小孩/亲子 */
  kids: boolean;
  /** 适合带老人 */
  elderly: boolean;
  /** 节奏：relaxed(2个景点/天) / balanced(3个) / intensive(4个) */
  pace: 'relaxed' | 'balanced' | 'intensive';
  /** 活动类型偏好：culture / nature / entertainment / mixed（自动从目的地下发） */
  activityMix: 'culture' | 'nature' | 'entertainment' | 'mixed';
  /** 预算档位：low / mid / high */
  budget?: 'low' | 'mid' | 'high';
  /** 菜系偏好：中餐/海鲜/西餐/日料/... */
  cuisine?: string;
  /** 住宿档次（提取自"豪华/精品/经济"等） */
  hotelTier?: 'budget' | 'mid' | 'luxury';
  /** 出片向：漂亮饭/网红打卡/机位优先（原文或用户画像 travel_style=photo_driven） */
  photoDriven: boolean;
  /** 体验向：项目/玩法优先（原文或用户画像 travel_style=experience_driven） */
  experienceDriven: boolean;
  // ===== 规划主线 F0 新增槽位（全部可缺省；缺省即由 brief 层推断/追问） =====
  /** 心愿景点：用户点名的地点必须排进日程（原文或简报卡回传） */
  wishlist?: string[];
  /** 点名餐厅：用户说要吃的那几家 */
  foodWishlist?: string[];
  /** 点名酒店/民宿：种草卡勾选回传（排序置顶 + 定向补搜） */
  stayWishlist?: string[];
  /** 吃饭倾向：本地人常去 / 网红打卡 / 搭配 */
  diningStyle?: 'local' | 'trendy' | 'mixed';
  /** 同行人构成（画像与原文都可给） */
  party?: 'solo' | 'solo_female' | 'couple' | 'family' | 'friends';
  /** 出发地城市（大交通方式判定的前提） */
  origin?: string;
  /** 出发日 YYYY-MM-DD（原文说了才非空；没说由服务侧按本地今天兜底并标注来源） */
  startDate?: string;
  /** 住宿落位诉求：靠海 / 近机场 / 近车站 / 近某景点 / 市中心 */
  hotelFocus?: 'seaside' | 'airport' | 'station' | 'attraction' | 'downtown';
  /** hotelFocus=attraction 时的参照点名称 */
  hotelFocusRef?: string;
  /** 旅行人格分型（travel 双端③）：UserFact 聚合，控制每日景点密度并随载荷下发 */
  persona?: TravelPersona;
  /**
   * 偏好来源标签：user=用户原文说 / destination=目的地常识 / default=系统默认 /
   * profile=用户画像 / asked=简报卡追问后用户答的 / located=按用户 GPS 定位补的默认出发地。
   * Partial：extractPreferences 全量初始化，但离线兜底/合成路径只写它关心的
   * 几档（缺项按「未标注」处理，读侧统一兜 default）。
   */
  sources: Partial<Record<keyof Omit<TripPreferences, 'raw' | 'sources' | 'persona'>, 'user' | 'destination' | 'default' | 'profile' | 'asked' | 'located'>>;
}

/**
 * 目的地实用信息（用户没主动问也补上）
 */
export interface TravelInfo {
  destination: string;
  visa: { required: boolean; type: '免签' | '落地签' | '电子签' | '需签证' | '另纸签'; notes?: string };
  currency: { name: string; code: string; symbol: string; rateToCNY?: number };
  timezone: { name: string; offset: string };
  language: string[];
  voltage: string;
  socket: string;
  bestSeason: { months: string[]; description: string };
  emergency: { police?: string; ambulance?: string; touristHotline?: string; chinaEmbassy?: string };
  customs: string[];
  tips: string[];
  /** 目的地一句话简介（行程卡海报区展示；知识库未命中时缺省，前端隐藏该行） */
  intro?: string;
  /** 出行随身物品叮嘱（行程卡「记得带」胶囊；知识库命中取条目，否则按通用模板） */
  packing?: string[];
}

export interface PlannedDay {
  date: string;
  items: ItineraryItem[];
  /** 当天天气一句话摘要（逐日预报；天气获取失败缺省，前端隐藏式消费） */
  dayWeather?: string;
  /** 当天主题线（剧本式攻略：如「出片打卡日」「海滨躺平日」；模板生成，可缺省） */
  theme?: string;
}

/**
 * 交通大段（高铁/航班，travel-upgrade-plan P2 接驳提醒的数据源）。
 * 由规划对话中用户提供（车次/航班号 + 票面时间），或 Agent 经 transfers 入参传入；
 * RE 兜底从规划输入里抽取（有车次没时刻时 depTime/arrTime 留空，调度器降级处理）。
 */
export interface TransferSegment {
  type: 'flight' | 'train';
  /** arrival=到达目的地 / departure=返程离开 */
  role: 'arrival' | 'departure';
  /** 车次号（G123）或航班号（CA1832） */
  no: string;
  /** 出发时间（ISO；票面未提供时留空） */
  depTime?: string;
  /** 到达时间（ISO；接驳提醒按它倒推触发时刻） */
  arrTime?: string;
  from: string;
  to: string;
  /** 用户已确认需要接驳（确认后调度器不再问） */
  pickupConfirmed?: boolean;
  /** 用户已拒绝，本段行程内不再打扰 */
  pickupDismissed?: boolean;
}

/** 剧本式攻略的横向聚合视图（电脑端四 Tab 展示；全部来自真实数据，宁缺毋滥） */
export interface TripGuide {
  /** 出片清单：有 photo 属性或社媒热度 hot 的景点 */
  photoSpots: Array<{ name: string; photoTip?: string; bestTime?: string; image?: string; tags?: string[] }>;
  /** 漂亮饭清单：有 prettyFood 属性或社媒热度 hot 的餐厅 */
  prettyFood: Array<{ name: string; vibe?: string; signature?: string; avgPrice?: number; image?: string; tags?: string[] }>;
  /** 避雷清单：tips 中含避坑语义的条目 */
  pitfalls: Array<{ name: string; tip: string }>;
}

export interface ItineraryItem {
  itemId: string;
  /** 对应 POI 缓存中的原始 id（用于图片复用/缓存回写） */
  poiId?: string;
  type: 'hotel' | 'attraction' | 'restaurant';
  name: string;
  /** 英文规范名（Wikidata en label）：下游图搜/视频检索用，缺失则用 name */
  nameEn?: string;
  description: string;
  startTime: string;
  endTime?: string;
  /** 从前一个item过来的交通方式+时长+距离（首项无） */
  transportFromPrev?: {
    mode: string;
    durationMin: number;
    distanceKm?: number;
    note?: string;
    source?: 'amap' | 'osrm' | 'estimate';
  };
  /** 建议游览时长（分钟） */
  visitDuration?: number;
  /** 当地小贴士（用户没问也补） */
  tips?: string[];
  /** 一句话种草：为什么去（30 字内，模板化生成自真实数据，不虚构） */
  why?: string;
  /** 出片建议：机位/时段（来自 POI.photo 属性，无数据省略） */
  photoTip?: string;
  /** 避坑提示（来自 tips 中含避坑语义的条目，无则省略） */
  pitfall?: string;
  /** 画像推荐理由（travel 双端②：「为什么推荐给你」，与排序同源的信号命中才有） */
  recommendReason?: string;
  /** 预订提示（酒店/付费景点） */
  bookingNote?: string;
  latitude: number;
  longitude: number;
  rating: number;
  priceInfo: string;
  address: string;
  phone: string;
  openingHours: string;
  tags: string[];
  images: string[];
  /** 3D 高斯溅射（3DGS）沉浸式实景素材 URL */
  splatUrl?: string;
  // 酒店特有
  pricePerNight?: number;
  starRating?: number;
  rooms?: Array<{ name: string; pricePerNight: number; capacity: number; amenities: string[]; image: string }>;
  // 景点特有
  ticketPrice?: number;
  category?: string;
  // 餐厅特有
  avgPrice?: number;
  priceLevel?: number;
  cuisine?: string;
  menuItems?: Array<Record<string, unknown>>;
  // 真实价格 + 优惠明细（来自 PricingService）
  priceQuote?: PriceQuote;
}

/**
 * 核实闸产出（travel 主线 F3）：问题清单 + 一行汇总 + 逐日核验时间戳。
 * 只描述冲突与建议，不改行程本身——改由用户或桌面端编辑路径决定。
 */
export interface ItineraryVerification {
  issues: DossierIssue[];
  /** 「2 处时间冲突 · 1 处需调整」；零问题为 null（不硬凑话） */
  summary: string | null;
  /** 核验基准日（内置预约知识会过期，展示时需带「以官方为准」） */
  checkedAt: string;
}

export interface PlanningResult {
  id: string;
  title: string;
  description: string;
  startDate: string;
  endDate: string;
  destination: string;
  center: Coordinates;
  days: PlannedDay[];
  pois: POISummary[];
  preferences: TripPreferences;
  /** 剧本式攻略聚合视图（出片/漂亮饭/避雷，电脑端四 Tab；无数据为空数组） */
  guide?: TripGuide;
  /** 交通大段（高铁/航班，接驳提醒数据源；用户没提供车次/航班时空缺省） */
  transferSegments?: TransferSegment[];
  /** 行程附加实用信息（用户没问也补） */
  travelInfo: TravelInfo;
  /** 整体价格汇总（货币/总原价/总优惠/总实付/价格模式） */
  pricingSummary?: {
    currency: 'CNY' | 'USD' | 'IDR' | 'JPY' | 'THB' | 'EUR' | 'HKD';
    totalOriginal: number;
    totalDiscount: number;
    totalFinal: number;
    memberTier?: MemberTier;
    boundPlatforms?: BoundPlatform[];
    pricingMode: 'real-api' | 'real-database' | 'estimated';
    warnings: string[];
    /** 未取到实时价、标「待核价」的条目数（不计入合计） */
    pendingItems?: number;
    /** 分项合计（酒店已乘晚数）：住宿行/门票行按它展示，避免酒店条目出清后
     *  会话预算把住宿显示成 ¥0（总额里其实已含房费）。 */
    breakdown?: { hotel: number; tickets: number; food: number };
    /** 往返大交通实时价（已计入合计；单人；viaHub=无直飞时的转机经停枢纽） */
    transport?: { amount: number; label: string; note: string; viaHub?: string };
  };
  fromCache: boolean;
  /** 出发日天气一句话摘要（Open-Meteo 实时预报；天气获取失败缺省，前端隐藏天气胶囊） */
  weather?: string;
  /**
   * 目的地代表性封面（行程卡海报区背景）：目的地本身的形象照，非任何单个
   * POI 的照片。解析链见 resolveDestinationCover（图库 → 图片搜索端口补库 →
   * 景点实拍；2026-12-10 维基家族整链退役）。
   * 解析失败缺省 undefined —— 海报退回条目实拍/渐变兜底，不放占位图。
   */
  coverImage?: string;
  /** 数据可信度：real=实时API数据 / synthetic=离线合成占位（前端需明示用户） */
  dataQuality?: "real" | "synthetic";
  /**
   * 核实闸结果（travel 主线 F3）：逐站开放时间/闭馆日/停止入场/预约/密度核查。
   * 建议闸不是硬拦截——冲突如实列出，改不改由用户决定（桌面端在站点上打徽章）。
   */
  verification?: ItineraryVerification;
  /** 心愿点里最终没能排进日程的名字（简报卡如实交代「没找到」，不静默丢弃） */
  wishlistMissed?: string[];
}

export interface POISummary {
  id: string;
  name: string;
  type: 'attraction' | 'hotel' | 'restaurant';
  latitude: number;
  longitude: number;
  address: string;
  /** 真实评分；高德没给就不下发（曾兜底 4.5，会伪装成高分） */
  rating?: number;
  cost?: string;
  description?: string;
  /** 3D 高斯溅射（3DGS）沉浸式实景素材 URL */
  splatUrl?: string;
}

// ======================== OpenStreetMap / 高德地图 配置 ========================

// POI 名称可信度过滤（真实数据保证）：抽出至 poi-name-filter.ts，
// 与各 POI 数据源共用同一份黑名单。

/**
 * 配图查询限定词：给图搜补一个类型词（「同兴山庄 酒店」「黄鹤楼 景点」）。
 * 通用名 POI 不加限定词时图搜会返回大量不相关实拍（停车场/街景）；
 * 名称已含该词时不再重复（「XX酒店」不再拼成「XX酒店 酒店」）。
 */
function imageQualifierFor(type: string, poiName: string): string | undefined {
  const labels: Array<[RegExp, string]> = [
    [/^(attraction|sight|shopping|indoor|other)$/, '景点'],
    [/^(hotel|stay)$/, '酒店'],

    [/^(restaurant|food)$/, '美食'],
  ];
  const row = labels.find(([re]) => re.test(type || ''));
  if (!row) return undefined;
  const label = row[1];
  return (poiName || '').includes(label) ? undefined : label;
}

/**
 * POI 图搜查询词（2026-12-09 上下游对称修复）：
 * 目的地必须参与查询，否则景区同名 POI 会被最出名的那一个抢走——
 * 「国家博物馆 景点」实测返回北京中国国家博物馆，「Medhu Ziyaaraiy 景点」
 * 返回北京世界公园，整批图片与马尔代夫行程完全无关。
 */
function buildPoiImageQuery(
  destination: string | undefined,
  poiName: string,
  qualifier?: string,
  nameEn?: string,
  domestic = false,
): string {
  const name = (poiName || '').replace(/[()（）·•・]/g, ' ').replace(/\s+/g, ' ').trim();
  const dest = (destination || '').replace(/\s+/g, '').trim();
  // 境外 POI 优先用英文规范名（Wikidata en label）：中文通用名（「国家博物馆」）
  // 在任何中文图搜里都会被本国同名地标抢走，加目的地也压不住。
  const en = (nameEn || '').replace(/\s+/g, ' ').trim();
  if (dest && dest !== '未指定' && !domestic && en) {
    // 英文规范名自身即可唯一锚定；再拼中文类别词（「景点」）反而会污染英文检索
    return en;
  }
  const parts: string[] = [];
  if (dest && dest !== '未指定' && !name.includes(dest)) parts.push(dest);
  if (name) parts.push(name);
  if (qualifier) parts.push(qualifier);
  return parts.join(' ');
}

/**
 * 图库搜词（Unsplash/Pexels，2026-12-02 接入）：图库站收录的是风格化摄影图，
 * 具体 POI（尤其中文长尾）命中率极低，所以查询词用「目的地 + 英文类别词」，
 * 返回目的地相符的专业高清图。景点先试专名（知名地标图库有收录）。
 */
function stockQueryFor(type: string, poiName: string, destination?: string): string {
  const cat: Record<string, string> = {
    hotel: 'luxury hotel resort',
    restaurant: 'restaurant food dining',
    cafe: 'coffee shop cafe',
  };
  const dest = (destination ?? '').trim();
  if (type === 'attraction') {
    const name = (poiName || '').trim();
    // 中文专名在图库站基本无收录，直接走目的地词；拉丁专名才值得试
    const nameIsLatin = name.length > 0 && !/[\u4e00-\u9fa5]/.test(name);
    if (nameIsLatin) return dest ? `${dest} ${name}` : name;
    return dest ? `${dest} landmark` : 'landmark travel';
  }
  return dest ? `${dest} ${cat[type] ?? 'travel'}` : (cat[type] ?? 'travel scenic');
}

const OSM_NOMINATIM_BASE = 'https://nominatim.openstreetmap.org/search';

// ===== Wikimedia 图片搜索配置 =====
// 文件名黑名单 WIKI_BLOCKED_PATTERNS 与图库水印站黑名单
// STOCK_WATERMARK_HOST_SUFFIXES / isStockWatermarkHost 共享自 image-url-filters.ts。
const WIKI_MIN_WIDTH = 640;
const WIKI_MIN_HEIGHT = 480;
const WIKI_GPS_MAX_RADIUS_KM = 50; // EXIF GPS 校验半径

/** 一次抓取的候选上限（多图轮播够用；过多会拖慢后台回填） */
const BING_MAX_IMAGES = 4;
/** Wikimedia 可达性探测：单次上限 3s、结果缓存 10 分钟（与熔断窗口同宽） */
const WIKI_IMAGES_PROBE_TIMEOUT_MS = 3000;
const WIKI_IMAGES_PROBE_TTL_MS = 10 * 60 * 1000;

// ===== 封面终审视觉侧车（2026-10-15）=====
// 主模型无视觉能力时（当前 MiniMax-M3），用 SiliconFlow 的 Qwen3-VL 看图
// 终审——质量闸从「必应首图抽签」恢复为「看图把关」（水印/街景/行政区图
// 都拦得住）。复用既有 SILICONFLOW_API_KEY，TRAVEL_COVER_VLM_MODEL 可换型号。
const COVER_VLM_SIDECAR_BASE_URL = 'https://api.siliconflow.cn/v1';
// Qwen2.5-VL 系已从 SF 下架（models.list 实证），现役为 Qwen3-VL；
// 选图只需输出一个序号，8B 最快最省，TRAVEL_COVER_VLM_MODEL 可换
// （SF 可用：Qwen3-VL-8B/32B-Instruct、Qwen3-VL-30B-A3B-Instruct）
const COVER_VLM_SIDECAR_MODEL =
  process.env.TRAVEL_COVER_VLM_MODEL || 'Qwen/Qwen3-VL-8B-Instruct';

/** 图片搜索端口：宿主可注入既有搜索服务（SearchApi→Bing + VLM 重排）；未注入时配图链直接落空 */
export interface TravelImageSearchPort {
  /** 按查询词取真实图片 URL（返回空数组表示无结果，不抛错） */
  searchImages(query: string, limit?: number): Promise<string[]>;
}

/**
 * 视频/评论能力已于 2026-10-12 下线（评论的数据来源是视频评论区，无视频即无评论）。
 * 媒体库现只承载照片一类。对应的存储端口、过滤函数与装配注入一并移除。
 */

/** 备用地理编码（Photon，OSM 数据的免费检索服务），Nominatim 失败时切换而非直接抛错 */
const PHOTON_GEOCODE_BASE = 'https://photon.komoot.io/api';
/** 地理编码超时：冷启动主要延迟来源，从 20s 压到 8s（Overpass 6s / OSRM 5s 同量级） */
const GEOCODE_REQUEST_TIMEOUT_MS = 8000;
const PHOTON_REQUEST_TIMEOUT_MS = 6000;
// POI 源（2026-10-27 起）：国内 → 高德（AMAP_WEB_KEY）；
// 国际 → Wikidata 免 key 实时发现（wikidata-service.ts，大陆网络实测可达）。
// 缺失品类如实为空，绝不合成占位；实时源全挂即抛错诚实失败（2026-12-10 知识库兜底退役）。
const USER_AGENT = 'TravelPlanner3D/1.0 (Educational Project)';

/**
 * 封面候选关键词预排序（按文件名打分，分高者排前；同分保持原序）。
 * 2026-09-28 选图升级的兜底闸：VLM 不可用/超时时，保证「洱海全景」排在
 * 「太和街道全景」前面——旅游代表性词加分，街道/行政区词减分。
 */
export function scoreCoverCandidate(url: string): number {
  let name = url;
  try {
    name = decodeURIComponent(url);
  } catch { /* 保留原串 */ }
  let score = 0;
  // 旅游代表性意象（自然风光/地标）
  for (const [re, s] of [
    [/湖|lake/i, 4],
    [/海|江|河|溪/, 3],
    [/海湾|海滩|沙滩|bay|beach/i, 3],
    [/雪山|山|mountain|mont/i, 2],
    [/古城|古镇|老街|old\s?town|heritage/i, 3],
    [/塔|pagoda|temple|寺|庙|教堂|cathedral|宫殿|palace|fort/i, 2],
    [/天际线|skyline|全景|panorama/i, 1],
    [/风景|风光|景色|scenery|landscape|view/i, 2],
    [/日落|日出|黄昏|sunset|sunrise|黄昏|dusk|dawn/i, 2],
    [/公园|park|花园|garden/i, 1],
  ] as Array<[RegExp, number]>) {
    if (re.test(name)) score += s;
  }
  // 非旅游代表性/用户明确嫌弃的意象
  for (const [re, s] of [
    [/街道|街景|马路|道路|street|roadway/i, -5],
    [/行政|区政府|办公楼|district|townhall|municipal/i, -4],
    [/路口|交叉口|立交|高架|intersection|overpass/i, -4],
    [/室内|interior|会议室|conference/i, -3],
    [/特写|人像|closeup|portrait/i, -2],
    [/地图|示意图|map|chart/i, -3],
    [/婚礼|wedding|宴会|banquet/i, -3],
    // 黑白/单色摄影几乎必是历史档案或艺术作品而非当代旅游形象照
    [/黑白|单色|monochrome|black.?and.?white|b&w/i, -6],
    [/绘画|画室|艺术作品|painting|artwork|sculpture|雕塑/i, -5],
  ] as Array<[RegExp, number]>) {
    if (re.test(name)) score += s;
  }
  return score;
}

// ======================== 高德地图配置 ========================

/** 从环境变量读取高德API Key */
const AMAP_KEY = process.env.AMAP_WEB_KEY || '';
/** 高德POI搜索基础URL */
const AMAP_POI_BASE = 'https://restapi.amap.com/v3/place/text';

/**
 * 地理编码中心点与高德权威坐标的最大允许偏差（米）。
 *
 * 县级市内部本就可能跨十几公里（如兴义市含下五屯/清水河/桔山等片区分隔 20km+），
 * 但**同一个查询词**在高德与 Nominatim 上应当指向同一个「中心」，不该差出
 * 20km。实测「贵州兴义」在 Nominatim 上落在清水河镇，与高德的兴义市中心
 * 相距 19.3km —— 正是这个偏差让用户看到「离九华苑 20 多公里」。
 * 阈值取 8km：既能挡住这类跨片区的脏坐标，又不至于误杀冷门地名的正常偏差。
 */
const CENTER_DRIFT_TOLERANCE_METERS = 8_000;
/** 高德请求超时 */
const AMAP_REQUEST_TIMEOUT_MS = 8000;

/**
 * 高德全局节流队列（2026-10-15）：个人开发者 QPS=3，规划链路并发 7 路
 * （3 类×2页 + 茶歇池）会触发 CUQPS_HAS_EXCEEDED_THE_LIMIT——实测第 2 页与
 * 茶歇池整批被限流丢掉。所有 amapSearchPOI 的 HTTP 请求统一进队列，相邻
 * 请求间隔 ≥350ms；CUQPS 命中时由调用方退避后原参重试（见 fetchAmapPage）。
 */
const AMAP_MIN_INTERVAL_MS = 350;
let amapQueueTail: Promise<void> = Promise.resolve();
function amapThrottledFetch(url: string): Promise<Response> {
  const run = amapQueueTail.then(
    () => fetch(url, { signal: AbortSignal.timeout(AMAP_REQUEST_TIMEOUT_MS) }),
    () => fetch(url, { signal: AbortSignal.timeout(AMAP_REQUEST_TIMEOUT_MS) }), // 前序失败不阻塞后续
  );
  amapQueueTail = run.then(
    () => new Promise<void>((r) => setTimeout(r, AMAP_MIN_INTERVAL_MS)),
    () => new Promise<void>((r) => setTimeout(r, AMAP_MIN_INTERVAL_MS)),
  );
  return run;
}

/** CUQPS 退避时长：躲过限流窗口后原参重试一次 */
const AMAP_CUQPS_BACKOFF_MS = 1200;

/**
 * 坐标国内外判定：多边形主信号 + 矩形围栏救海岸线/海岛漏判。
 *
 * 2026-12-11 厦门事故：厦门岛 [24.48,118.08] 落在 Natural Earth 简化 admin0
 * 多边形外（海岸/海岛精度漏判），isDomesticCoordinate 返回 false。旧口径
 * `polygon ?? rect` 只在 null（数据缺失）时回落矩形，false 不回落 → 厦门被判
 * 国外 → 走 Wikidata POI（429）+ Wikimedia 图（不可达），而非高德 POI + 高德
 * 实拍图。改为：多边形 true 即国内；false/null 一律回落矩形围栏（产品口径
 * 「宁可判国内，也不让境内 POI 走国外源」）。矩形对边境的误纳仍由主链路的
 * Wikidata gazetteer 否决兜住（马尔代夫事故路径不受影响）。
 */
function isDomesticPoint(lat: number, lon: number): boolean {
  return isDomesticCoordinate(lat, lon) === true || isInChinaRoute(lat, lon);
}

/**
 * Nominatim 多候选择优（纯函数，可单测）。
 * 地名歧义时第一个结果常是乡镇/小区/POI 而非城市本身：
 *   1) 过滤掉明显非聚落类（建筑物/设施）候选
 *   2) 行政中心类（city/town/village/municipality/county）优先
 *   3) 同类中按 Nominatim 的 importance 降序，缺省保序
 */
export function pickBestNominatim(
  candidates: Array<Record<string, unknown>>,
  _query: string,
): Record<string, unknown> | null {
  if (!candidates.length) return null;
  const CITY_CLASSES = new Set(['place']);
  const CITY_TYPES = new Set(['city', 'town', 'village', 'municipality', 'county', 'borough', 'suburb']);
  const scored = candidates.map((item, idx) => {
    const cls = String(item.class ?? '');
    const type = String(item.type ?? '');
    const importance = typeof item.importance === 'number' ? item.importance : 0;
    let score = importance * 10 - idx * 0.1; // 同分保序
    if (CITY_CLASSES.has(cls) && CITY_TYPES.has(type)) score += 100;
    else if (cls === 'boundary' || cls === 'administrative') score += 50;
    else if (CITY_TYPES.has(type)) score += 30;
    return { item, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored[0]!.item;
}

/**
 * 高德POI类型编码（2026-10-15 按实测三级分类修正）：
 * - 景点: 110000 风景名胜 | 140100 博物馆 | 140200 展览馆 | 080501 游乐场
 * - 酒店: 060000
 * - 餐厅: 050000
 */
const AMAP_POI_TYPES: Record<string, string> = {
  // 2026-10-15 实测修正：旧集合 130000|190100~190500 是套错的分类面码（高德
  // 三级分类 110000=风景名胜、140100=博物馆、080501=游乐场），死码过滤失效后
  // keywords 模糊匹配漏进道路/居委会等脏 POI（「公园新村路」实证）。
  attraction: '110000|140100|140200|080501', // 风景名胜族 + 博物馆/展览馆 + 游乐场
  hotel: '060000',
  restaurant: '050000',
};

/**
 * 目的地位置后缀剥离：「外滩附近」→「外滩」、「西湖周边」→「西湖」。
 * 这层后缀只表达范围，不参与地名解析；带着它做地理编码/城市名提取，
 * 高德会把整串当城市名（无效），进而忽略 city 参数返回全国 POI。
 */
function stripDestinationSuffix(name: string): string {
  return normalizePlaceQuery(name);
}

/** 省级/地州级行政区（高德 city 参数可直接收，但检索范围是整片区域而非单城） */
const ADMIN_PROVINCE_NAMES = new Set([
  '北京', '上海', '天津', '重庆',
  '河北', '山西', '辽宁', '吉林', '黑龙江', '江苏', '浙江', '安徽', '福建', '江西',
  '山东', '河南', '湖北', '湖南', '广东', '海南', '四川', '贵州', '云南', '陕西',
  '甘肃', '青海', '台湾', '内蒙古', '广西', '西藏', '宁夏', '新疆', '香港', '澳门',
]);

function isAdminRegionName(name: string): boolean {
  const n = name.trim();
  if (!n) return false;
  return ADMIN_PROVINCE_NAMES.has(n) || /(?:省|自治区|特别行政区|自治州|地区|盟)$/.test(n);
}

// ======================== 排序/评分权重配置 ========================

/**
 * 每日景点数上限（travel 双端③密度口径收口为纯函数，buildDaysFast 与单测共用）：
 * 节奏档位打底，想多玩 +1，带老人 -1，人格分型微调——体验沉浸/挑剔策展/随性漫游
 * 留出慢下来的空间，出片收集家（shutter）保持默认密度（打卡点多拍才尽兴）。
 * 下限 2 不破底线。
 */
export function paceCapFor(preferences: Pick<TripPreferences, 'pace' | 'activities' | 'elderly' | 'persona'>): number {
  const paceCap: Record<TripPreferences['pace'], number> = { relaxed: 2, balanced: 3, intensive: 4 };
  let cap = paceCap[preferences.pace];
  if (preferences.activities) cap += 1;
  if (preferences.elderly) cap = Math.max(2, cap - 1);
  if (preferences.persona && preferences.persona.id !== 'shutter') cap = Math.max(2, cap - 1);
  return cap;
}

/**
 * 心愿名与 POI 名的匹配（用户说「都江堰」，池子里是「都江堰景区」/「都江堰市…」）。
 * 只做包含式匹配、不做模糊编辑距离：点名匹配错一个点，行程里就塞进用户没要的地方。
 */
function wishNameMatch(poiName: string, wanted: string): boolean {
  const a = (poiName || "").toLowerCase().replace(/\s+/g, "");
  const b = (wanted || "").toLowerCase().replace(/\s+/g, "");
  if (!a || !b) return false;
  return a === b || a.includes(b) || b.includes(a);
}

/**
 * 评分与排序权重集中配置（替代散落在排序函数里的魔法数字）。
 * 调整排序手感只改这里；语义见各字段名与使用处注释。
 */
const SCORING = {
  /** 收藏命中加权（「type:name」精确匹配） */
  favoriteBoost: 3,
  /**
   * 用户点名加权（景点心愿 / 点名餐厅）。分值刻意远大于评级量纲（0~5）：
   * 「用户说要去」必须压过算法认为的好玩，这是决策权归还的硬保证。
   */
  wishlistBoost: 100,
  /** 吃饭取向（local=本地人常去 / trendy=网红打卡）：命中加分、反向减分 */
  diningStyle: { match: 3, mismatch: -2 },
  /** 酒店偏好加分 */
  hotel: { seaside: 5, pool: 4, kids: 2, elderly: 2, luxuryTier: 3, budgetTier: 3 },
  /** 餐厅偏好加分（目的地排序阶段） */
  restaurant: { cuisineMatch: 4, seaside: 2 },
  /** 景点偏好加分 + 天气×室内外修正 */
  attraction: {
    activities: 2, seaside: 3, kids: 2,
    indoorRainy: 5, indoorHot: 3, outdoorRainy: -5, outdoorHot: -2,
    nightView: 1.5, eveningOnly: 1,
    // travel 双端②：画像信号（负向衰减 + 出片/体验向加分）。负罚只影响排序不删除
    //（保留兜底池），名称重罚下轮排除向、标签轻罚同类衰减
    dislikeName: -8, dislikeTag: -1.5, photoBoost: 1.5, experienceBoost: 1.5,
  },
  /** 体验向词根（travel 双端②）：与 user-profile-facts 的 experience_driven 信号同源，
   *  用于排序加分与「为什么推荐给你」理由标注，两处共用同一判据（同源才同话术） */
  experienceTagRe: /(户外|徒步|露营|潜水|滑雪|漂流|蹦极|越野|垂钓|温泉|乐园|游乐|探险|刺激|互动|outdoor|hiking|camping|diving|ski|rafting)/i,
  /** 顺路餐厅选择：距离(distWeight) + 评分(ratingWeight) + 偏好加分 - 复用惩罚 */
  routePick: {
    distanceWeight: 0.6,
    distanceBase: 100,
    distanceScale: 1.5,
    ratingWeight: 0.25,
    /** 无评分 POI 的内部打分基准：只参与排序，绝不上卡面（卡面宁缺毋滥） */
    ratingFallback: 4.0,
    ratingScale: 5,
    cuisineMatch: 15,
    seasideMatch: 8,
    budgetMatch: 5,
    /** 筛选卡点名餐厅：高于距离分上限（100×0.6），确保用户勾选的店能排进去 */
    wishMatch: 80,
    reusePenalty: 10,
  },
} as const;

// ======================== 主服务类 ========================

/** 卡面指标胶囊：label 上卡，source 是这条数字的真实出处（hover 才显示）。 */
export interface GuideMetric {
  kind: 'rating' | 'price' | 'distance' | 'heat' | 'favorite';
  label: string;
  source: string;
}

/** 住宿/餐饮的落位参照点（由用户原话或候选几何推得，拿不到就不下发）。 */
export interface GuideAnchor {
  id: string;
  /** 参照点名称，如「宽窄巷子景区」「成都市中心」 */
  label: string;
  /** 这个锚是怎么来的（用户明示 / 本屏首选景点 / 目的地中心） */
  why: string;
  latitude: number;
  longitude: number;
}

/**
 * 种草选择卡候选条目（travel.destination-guide 数据源）
 *
 * 铁律：卡面每个数字都必须来自真实数据源。取不到的字段一律不下发
 * （不发 0、不发空串、不发派生百分比），由展示层「有就放、没有就不放」。
 */
export interface GuideCandidate {
  name: string;
  /** 英文规范名（Wikidata en label）：图搜用，展示仍用 name */
  nameEn?: string;
  /** 真实评分（高德 biz_ext.rating / 飞猪住客评分）；未取到不下发 */
  rating?: number;
  address: string;
  tags: string[];
  latitude?: number;
  longitude?: number;
  photos: string[];
  /** 文字介绍：优先用飞猪官方简介，取不到时按真实属性（等级/商圈/评分/菜系）生成 */
  intro?: string;
  /** 实时价（景点门票/酒店房价/餐饮人均）；null=查不到 → 前端标「待核价」 */
  price?: number | null;
  /** 价格说明（实时价/人均/待核价原因），只作为 price metric 的 source 原料 */
  priceNote?: string;
  /** 价格是否为真实可计入报价（false=待核价） */
  pricePending?: boolean;
  /** 已按「有什么才放什么」装配好的指标胶囊 */
  metrics: GuideMetric[];
  /** 社媒热度（仅已完整规划过的目的地非空） */
  heat?: { level: 'hot' | 'mid'; source?: string };
  /** 用户自己收藏过（本机收藏库，不是舆论计数） */
  favorite?: boolean;
  /** 飞猪热门榜命中：榜单名次原文（如「四川亲子景点榜第1名」），排序加权的来源标注 */
  hotRank?: string;
  /** 景区等级（4/5 = 4A/5A，飞猪榜单侧数据） */
  poiLevel?: number;
}

export class PlanningService {

  /** 当天行程最晚结束时间（分钟，21:00）。超预算的景点顺延丢弃，时钟不再绕回次日。 */
  private static readonly DAY_END_MIN = 21 * 60;

  /** 交通腿缓存（坐标 ~100m 网格），OSRM 结果 24h 复用 */
  private legCache = new Map<string, { transport: TransportLeg; ts: number }>();

  /** OSRM 熔断：不可用时 10 分钟内直接走本地估算，避免编排被外网超时拖住 */
  private osrmDisabledUntil = 0;

  /** 同目的地并发搜索去重：key → in-flight Promise（防缓存击穿打出 N 份外网请求） */
  private inFlightSearches = new Map<string, Promise<CacheEntry>>();

  /** 城市中心坐标缓存（判断「目的地是城市还是远郊景区」用，进程内复用） */
  private cityCenterCache = new Map<string, Coordinates>();

  /**
   * Wikimedia 可达性探测缓存。
   *
   * 本机网络下 commons/zh.wikipedia 实测 http=000（每次 10~12s 超时）。链路里
   * 每个 POI 都要先跑一遍 Wikimedia 才会返回空 —— 后台回填是 3 并发 × 2 次重试，
   * 等于每个 POI 白烧 ~24s。用一次轻量探测把它变成「窗口内直接跳过」。
   */
  private wikiImagesProbedAt = 0;
  private wikiImagesReachableCache = false;

  /**
   * @param weatherService 可选天气服务（未注入则跳过天气感知，按中性天气排程）
   * @param imageSearch 可选图片搜索端口（未注入时端口级落空，直接走国内高德/国外 Wikimedia 兜底）
   * @param heatEnricher 可选社交热度回填器（未注入则跳过网红/出片属性回填）
   *
   * 2026-10-12：原第三/四个构造参数（videoSearch / reviewSearch）随视频能力下线移除。
   */
  constructor(
    private readonly weatherService?: WeatherService,
    private readonly imageSearch?: TravelImageSearchPort,
    private readonly heatEnricher?: import('./travel-heat-enricher.js').TravelHeatEnricher,
  ) {}

  /**
   * 高德真实路网：≤1.5km 走步行（驾车会把 1km 判成 3 分钟，实际是 15 分钟），
   * 其余走驾车含实时路况。无 key / 超限 / 失败返回 null，交给下一级。
   */
  private async amapTransport(
    fromLat: number, fromLon: number, toLat: number, toLon: number,
  ): Promise<TransportLeg | null> {
    if (!process.env.AMAP_WEB_KEY) return null;
    const origin = `${fromLon.toFixed(6)},${fromLat.toFixed(6)}`;
    const destination = `${toLon.toFixed(6)},${toLat.toFixed(6)}`;
    const walk = this.haversineKm(fromLat, fromLon, toLat, toLon) <= 1.5;
    const r = walk
      ? await amapWalkingRoute(origin, destination)
      : await amapDrivingRoute(origin, destination);
    if (!r || !(r.durationMin > 0)) return null;
    return {
      mode: walk ? '步行' : '驾车',
      durationMin: r.durationMin,
      distanceKm: r.distanceKm,
      source: 'amap',
      ...(r.distanceKm > 30 ? { note: '距离较远，建议预留更多时间' } : {}),
    };
  }

  /**
   * 编排阶段的交通腿查询：高德路径规划 → OSRM → 直线推算（带 24h 缓存）。
   * 前两级都拿不到才允许估算，估算腿标 source=estimate，展示侧要印「约」。
   * OSRM 一次失败即熔断 10 分钟（只熔断 OSRM 这一级，不影响高德）。
   */
  private async transportLeg(fromLat: number, fromLon: number, toLat: number, toLon: number): Promise<TransportLeg> {
    const key = `${fromLat.toFixed(3)},${fromLon.toFixed(3)}|${toLat.toFixed(3)},${toLon.toFixed(3)}`;
    const hit = this.legCache.get(key);
    if (hit && Date.now() - hit.ts < 24 * 3600 * 1000) return hit.transport;

    let transport: TransportLeg | null = await this.amapTransport(fromLat, fromLon, toLat, toLon);
    if (!transport && Date.now() >= this.osrmDisabledUntil) {
      const osrm = await this.osrmRoute(fromLat, fromLon, toLat, toLon);
      if (osrm) {
        transport = osrm;
      } else {
        this.osrmDisabledUntil = Date.now() + 10 * 60 * 1000;
      }
    }
    transport ??= this.computeTransport(fromLat, fromLon, toLat, toLon);

    this.legCache.set(key, { transport, ts: Date.now() });
    // 简单容量上限：FIFO 淘汰
    if (this.legCache.size > 500) {
      const oldest = this.legCache.keys().next().value;
      if (oldest) this.legCache.delete(oldest);
    }
    return transport;
  }

  /**
   * 本地评论聚合分与 POI 原始评分混合：
   * 媒体库无评论 → 原样返回；评论 <5 条按数量线性加权，≥5 条以本地评论为主。
   */
  private effectiveRating(poi: RawPOI, type: 'attraction' | 'hotel' | 'restaurant'): number {
    const agg = travelMediaStore.aggregate(type, poi.name);
    if (!agg || agg.ratingCount === 0) return poi.rating || 0;
    const w = Math.min(1, agg.ratingCount / 5);
    const base = poi.rating || 0;
    return base > 0 ? base * (1 - w) + agg.ratingAvg * w : agg.ratingAvg;
  }

  /**
   * 主入口：根据用户输入生成完整行程
   */
  /** 规划进度上报（sessionId 缺省时为 no-op） */
  private reportProgress(sessionId: string | undefined, stage: string, message: string): void {
    emitTravelProgress(sessionId, stage, message);
  }

  /** 本 actor 的收藏键集合（C5 收藏加权；无 actorId 时为空集，不跨用户加权） */
  private favoriteKeysForActor(actorId?: string): Set<string> {
    try {
      return travelFavoritesStore.favoriteKeys(actorId);
    } catch {
      return new Set();
    }
  }

  /**
   * POI 缓存过期后台刷新（stale-while-revalidate）：
   * 命中缓存但已过 TTL 时先用旧数据服务当前请求，同时异步重搜并写缓存。
   * in-flight 去重保证并发触发只打一份外网请求；失败静默（旧数据仍可用）。
   */
  private refreshStaleCacheInBackground(destName: string, entry: CacheEntry): void {
    if (!poiCache.isStale(entry)) return;
    const normalizedKey = entry.queryKey || destName.toLowerCase().trim();
    console.log(`[PlanningService] POI 缓存已过期(${destName})，后台刷新中（本次请求继续用旧数据）`);
    void this.searchAndCache(destName, normalizedKey).catch((err: unknown) => {
      console.warn(`[PlanningService] 后台刷新失败(${destName}):`, err instanceof Error ? err.message : String(err));
    });
  }

  /** 由 POI raw.source 推导数据可信度（缓存命中同样适用：raw 随缓存落盘）。
   *  2026-12-10 知识库兜底退役后只有 real/synthetic 两态。 */
  private deriveDataQuality(data: CacheEntry['data']): 'real' | 'synthetic' {
    const all = [...data.attractions, ...data.hotels, ...data.restaurants];
    if (all.some((p) => p.raw?.source === 'fallback')) return 'synthetic';
    return 'real';
  }

  async generateItinerary(request: PlanningRequest): Promise<PlanningResult> {
    const t0 = Date.now();
    console.log(`[PlanningService] 开始规划: "${request.input}"`);

    // 1. 解析用户输入
    const destName = extractDestination(request.input, request.destination);
    const dayCount = request.days || extractDays(request.input) || 0;
    if (!dayCount) {
      // 无默认天数：绝不替用户猜。
      // 此前这里是 `|| 3`，用户只说「想去大理玩」会被静默排成 3 天，
      // 用户看到一份完整行程却不知道天数是代码猜的。缺口由工具层返回，
      // 这里只作为最后一道防线抛错（正常链路不会走到）。
      throw new Error("缺少行程天数：需先确认玩几天后再生成行程");
    }
    const preferences = extractPreferences(request.input, request.preferences, destName, request.profileHints, {
      // 结构化槽位（工具入参 / 简报卡回传）与原文同权，来源标 'user'
      explicit: {
        origin: request.origin,
        startDate: request.startDate,
        party: request.party,
        wishlist: request.wishlist,
        foodWishlist: request.foodWishlist,
        stayWishlist: request.stayWishlist,
        hotelFocus: request.hotelFocus,
        hotelFocusRef: request.hotelFocusRef,
      },
    });
    // 旅行人格分型（travel 双端③）不进 extractPreferences（原文/画像优先级在那里已定），
    // 直接随 preferences 下发：排程密度 + 载荷透传共用这一份
    preferences.persona = request.profileHints?.persona;
    // 定位回填的出发地不是用户说的：来源标 located，简报卡如实显示「按定位」而非冒充原话
    if (request.originSource === 'located' && request.origin) {
      preferences.origin = preferences.origin || request.origin;
      if (preferences.origin === request.origin) preferences.sources.origin = 'located';
    }
    const normalizedDest = destName.toLowerCase().trim();

    this.reportProgress(request.sessionId, "resolve", `正在规划「${destName}」${dayCount}天行程，解析偏好中…`);

    console.log(
      `[PlanningService] 目的地: ${destName}, 天数: ${dayCount}, 偏好: ` +
      `海边=${preferences.seaside} 泳池=${preferences.pool} 活动=${preferences.activities} ` +
      `节奏=${preferences.pace} 混合=${preferences.activityMix} ` +
      `餐系=${preferences.cuisine ?? '-'} 档次=${preferences.hotelTier ?? '-'}` +
      (preferences.raw.length ? ` 原文=[${preferences.raw.join(',')}]` : '')
    );

    // 2. 查缓存
    let cacheEntry = poiCache.get(normalizedDest);
    let fromCache = !!cacheEntry;

    // 旧缓存可能建立在错误中心上（「外滩」曾被解析到惠州同名村庄，整城 POI 全错）。
    // 用当前权威坐标复核：中心偏差 >30km 直接判脏、清缓存并重建。
    if (cacheEntry) {
      const authoritative = await this.geocode(destName).catch(() => null);
      if (
        authoritative &&
        this.haversineKm(
          cacheEntry.center.latitude,
          cacheEntry.center.longitude,
          authoritative.center.latitude,
          authoritative.center.longitude,
        ) > 30
      ) {
        console.warn(
          `[PlanningService] 「${destName}」缓存中心与权威坐标偏差过大，清除旧缓存并重建 POI`,
        );
        poiCache.invalidate(normalizedDest);
        cacheEntry = null;
        fromCache = false;
      }
    }

    if (!cacheEntry) {
      // 3. 缓存未命中 → 实时搜索
      console.log(`[PlanningService] 缓存未命中，开始实时搜索...`);
      this.reportProgress(request.sessionId, "search", `正在搜索「${destName}」的景点/酒店/餐厅（实时数据）…`);
      cacheEntry = await this.searchAndCache(destName, normalizedDest, request.sessionId, dayCount);
      fromCache = false;
    } else {
      console.log(`[PlanningService] 缓存命中! (已访问${cacheEntry.accessCount}次)`);
      this.reportProgress(request.sessionId, "search", `已命中「${destName}」本地缓存，正在编排行程…`);
      // 过期不阻塞：本次先用旧数据出结果，后台刷新（set 会更新 createdAt，
      // 行程级二级缓存随之自然失效，下次请求拿到新数据）
      this.refreshStaleCacheInBackground(destName, cacheEntry);
    }

    // 搜索完成即播报真实统计：让用户看到规划基于多少家真实 POI，而不是黑盒转圈
    this.reportProgress(
      request.sessionId,
      "search",
      `已找到 ${cacheEntry.data.attractions.length} 个景点 · ${cacheEntry.data.hotels.length} 家酒店 · ` +
      `${cacheEntry.data.restaurants.length} 家餐厅，开始编排行程`,
    );

    // 真实数据保证（防御）：历史遗留缓存若混有合成占位 POI，拒绝编排并提示重新搜索
    if (this.deriveDataQuality(cacheEntry.data) === "synthetic") {
      throw new Error(`「${destName}」的本地缓存含占位数据，已拒绝生成估算行程；POI 缓存将自动刷新，请稍后重试`);
    }

    // 3.5 生成日期范围（提前：逐日天气需要 startDate 对齐预报日期）
    // 起日取用户说明的出发日（未说过/已过期则回退本地今天）；旧实现用
    // toISOString 截 UTC 日，东八区凌晨会得到「昨天」，Day1 排进过去。
    const startHint = isValidISODate(preferences.startDate ?? "") ? preferences.startDate! : "";
    const startDate: string =
      startHint && (daysFromToday(startHint) ?? -1) >= 0 ? startHint : localTodayISO();
    const endDate: string = addDaysISO(startDate, dayCount - 1);

    // 3.6 天气感知：Day1 实况（结果摘要/兜底）+ 逐日预报（每天按当天天气排程；
    // 2026-10-15 根修——旧实现只拉当天逐小时，多天行程 Day2+ 全用 Day1 天气分槽）。
    // 失败降级为中性天气，不阻塞规划。两组天气请求相互独立，并发拉取；
    // 茶歇候选池、心愿点补搜也在此处一并起跑（心愿点补搜在行程缓存命中时
    // 不 await，直接返回避免白搜；未命中路径在用点处 await）。
    const cafePoolPromise = this.searchCafePool(cacheEntry.center, destName);
    const wishSupplementPromise = this.searchWishlistPois(
      preferences,
      { attractions: cacheEntry.data.attractions, restaurants: cacheEntry.data.restaurants, hotels: cacheEntry.data.hotels },
      destName,
      cacheEntry.center,
    );
    const [weatherCtx, perDayWeather] = await Promise.all([
      this.fetchDestinationWeather(cacheEntry.center, destName),
      this.fetchPerDayWeather(cacheEntry.center, destName, startDate, dayCount),
    ]);
    // 排序聚合语境：任一天有雨/高温即整体修正室内外偏好（只排序不删除，保守不逐日翻烧饼）
    const rankedWeatherCtx: TripWeatherCtx = (() => {
      const ctxs = perDayWeather.map(d => d?.ctx).filter((c): c is TripWeatherCtx => !!c);
      const base = weatherCtx ?? ctxs[0];
      if (!base) return {
        morning: { rainy: false, hot: false, cold: false, precipPct: 0 },
        afternoon: { rainy: false, hot: false, cold: false, precipPct: 0 },
        evening: { rainy: false, hot: false, cold: false, precipPct: 0 },
        isRainyDay: false, isHotDay: false, isColdDay: false, summary: '',
      };
      return {
        ...base,
        isRainyDay: base.isRainyDay || ctxs.some(c => c.isRainyDay),
        isHotDay: base.isHotDay || ctxs.some(c => c.isHotDay),
        isColdDay: base.isColdDay || ctxs.some(c => c.isColdDay),
      };
    })();
    // 3.6 语义属性打标（室内/室外/夜景/夜间专属，幂等，兼容旧缓存无标签数据）
    // 茶歇候选池（咖啡/茶馆）已在上方与天气并发起跑，buildDaysFast 消费
    this.enrichPoiAttributes(cacheEntry.data.attractions);
    this.enrichPoiAttributes(cacheEntry.data.hotels);
    this.enrichPoiAttributes(cacheEntry.data.restaurants);

    // 4. 行程级二级缓存：同 目的地+天数+偏好+天气 且 POI 数据未刷新时整体复用
    //    （省去重排序+编排+图片匹配，二次规划毫秒级返回；天气签名变化自动重算）
    //    key 只取结构化字段：preferences.raw 是用户原文标签（换个说法就变），
    //    放进 key 会导致缓存永不命中；sources 仅是标签来源审计，同理排除。
    const weatherSig = perDayWeather
      .map(d => {
        const c = d?.ctx;
        return c
          ? `${c.morning.rainy ? 1 : 0}${c.afternoon.rainy ? 1 : 0}${c.evening.rainy ? 1 : 0}${c.isHotDay ? 1 : 0}`
          : 'N';
      })
      .join('');
    const prefSig = JSON.stringify([
      preferences.seaside, preferences.pool, preferences.activities, preferences.kids, preferences.elderly,
      preferences.pace, preferences.activityMix, preferences.budget ?? '', preferences.cuisine ?? '', preferences.hotelTier ?? '',
      // travel 双端②③：出片/体验向 + 人格分型 + 负向偏好都影响排序结果，必须进签名，
      // 否则行程级缓存会吃掉新画像的效果（点完「不感兴趣」再规划还是老顺序）
      preferences.photoDriven, preferences.experienceDriven,
      preferences.persona?.id ?? '',
      (request.profileHints?.dislikeTags ?? []).join(','),
      (request.profileHints?.dislikeNames ?? []).join(','),
      // 规划主线 F0：心愿点/点名餐厅/吃饭取向/同行人/住宿落位都会改变排序与落位结果，
      // 不进签名就会被行程缓存吃掉（用户点完「把青城山排进去」再规划还是老行程）
      (preferences.wishlist ?? []).join(','),
      (preferences.foodWishlist ?? []).join(','),
      (preferences.stayWishlist ?? []).join(','),
      preferences.diningStyle ?? '',
      preferences.party ?? '',
      `${preferences.hotelFocus ?? ''}:${preferences.hotelFocusRef ?? ''}`,
      // 出发地决定往返大交通实时价，必须进签名，否则换出发地仍返回旧交通价
      preferences.origin ?? '',
      // 预订选择卡（2026-10-27）：用户选定的班次决定交通价与行程交通段，
      // 改选后必须重算，不能吃旧缓存的交通价/接驳时刻
      request.selectedTransport
        ? `${request.selectedTransport.mode}:${request.selectedTransport.amount}:${request.selectedTransport.label}`
        : '',
      (request.transfers ?? []).map((s) => `${s.type}:${s.role}:${s.no}:${s.depTime ?? ''}`).join(','),
    ]);
    const itinKey =
      `itin|${normalizedDest}|${dayCount}|${startDate}|${prefSig}|${weatherSig}`;
    const cachedItin = itineraryCache.get(itinKey);
    if (
      cachedItin &&
      cachedItin.poiUpdatedAt === cacheEntry.createdAt &&
      Date.now() - cachedItin.ts < ITINERARY_CACHE_TTL_MS
    ) {
      console.log(`[PlanningService] 【行程缓存命中】直接返回 ${destName} ${dayCount}天行程（免重算+免抓图）`);
      // 深拷贝返回：调用方（编辑链路/序列化）一旦 mutate 不得污染缓存内对象
      const reused = structuredClone(cachedItin.result);
      // 缓存里那份行程的封面可能已被同目的地的另一份行程占用：缓存命中也要换一张，
      // 否则同一目的地多次规划在资料库里仍是同一张图。新 planId 避免覆盖缓存里的旧行程。
      const avoidCoverUrls = (request.avoidCoverUrls ?? []).filter(Boolean);
      if (reused.coverImage && avoidCoverUrls.includes(reused.coverImage)) {
        const distinct = await this.resolveDestinationCover(destName, cacheEntry.center, [], {
          avoidUrls: avoidCoverUrls,
        });
        if (distinct && !avoidCoverUrls.includes(distinct)) {
          reused.coverImage = distinct;
          // 新 planId 避免这份「换了封面的副本」覆盖缓存里对应的旧行程
          reused.id = `plan-${Date.now()}`;
        }
      }
      return reused;
    }

    // 6. 心愿点补搜：点名地点没进候选池时定向搜索补上（用户点名的必须能排进去）；
    // 已与天气并发起跑，此处只等结果
    const wishSupplement = await wishSupplementPromise;

    // 6.5 依据偏好+天气对POI排序/筛选（只排序不删除，保留回退池）
    const ranked = this.rankPOIsByPreferences(
      [...cacheEntry.data.attractions, ...wishSupplement.attractions],
      [...cacheEntry.data.hotels, ...wishSupplement.hotels],
      [...cacheEntry.data.restaurants, ...wishSupplement.restaurants],
      preferences,
      rankedWeatherCtx,
      { dislikeTags: request.profileHints?.dislikeTags, dislikeNames: request.profileHints?.dislikeNames },
      request.actorId
    );
    // 住宿落位参照点（F0：住哪儿跟着「为什么住这儿」走——靠机场/车站/某景点）
    const hotelAnchor = await this.resolveHotelFocusAnchor(preferences, ranked.attractions, cacheEntry.center, destName);
    const tParsed = Date.now() - t0;

    // 7. 提取目的地实用信息（用户没问也补）
    const travelInfo = this.extractTravelInfo(destName);

    // 8. 构建每天的行程（两阶段：先构建数据，再并行获取图片）
    const pricingCtx: import('./pricing-service.js').PricingContext = {
      destination: destName,
      preferences: { hotelTier: preferences.hotelTier, budget: preferences.budget },
      memberTier: request.memberTier,
      boundPlatforms: request.boundPlatforms,
      startDate,
    };

    // === 阶段1.5：目的地代表性封面解析（与阶段1并行，不增加串行耗时）===
    // 行程卡海报区背景必须是「目的地本身最具代表性的真实照片」（维基百科条目
    // 主图优先，见 resolveDestinationCover），它是目的地级形象照而非某个 POI
    // 的照片；磁盘缓存命中时微秒级返回，首次解析约 1~10s 且全程有界。
    let coverSettled = false;
    const coverPromise: Promise<string | undefined> = this
      .resolveDestinationCover(destName, cacheEntry.center,
        ranked.attractions.slice(0, 3).map((a) => a.name),
        { avoidUrls: (request.avoidCoverUrls ?? []).filter(Boolean) })
      .then((url) => { coverSettled = true; return url; });

    // === 阶段1：构建行程数据（聚类+交通腿+排时，交通腿走 OSRM 缓存）===
    this.reportProgress(request.sessionId, "schedule", "正在按天气与偏好编排每日行程…");
    console.log(`[PlanningService] 阶段1：构建行程数据...`);
    const tBuild0 = Date.now();
    const cafes = await cafePoolPromise;
    const { days: daysRaw, pois, farPoiNames } = await this.buildDaysFast(
      dayCount, startDate,
      ranked.attractions, ranked.hotels, ranked.restaurants,
      cacheEntry.center, preferences, travelInfo, pricingCtx,
      perDayWeather, cafes, request.sessionId, hotelAnchor ?? undefined
    );
    const tBuild = Date.now() - tBuild0;

    // === 阶段2：媒体装配（纯本地读：媒体库/POI 缓存直图，网络抓取已移出请求路径）===
    this.reportProgress(request.sessionId, "media", "正在装配图片与点评…");
    const tMedia0 = Date.now();
    // 茶歇 cafe 不在缓存三桶（attractions/hotels/restaurants）里，findCachedPOIImages
    // 查不到——这里把 cafe 已抓到的实拍图按 poiId 透传进媒体装配。2026-12-02
    // FSQ photos 退役后国际茶歇同样无图进 missing，与其他 POI 同走
    // Wikimedia → Unsplash/Pexels 图库 → 必应 的后台回填链。
    const cafeImagesByPoiId = new Map<string, string[]>(
      cafes.filter(c => (c.images?.length ?? 0) > 0).map(c => [c.id, c.images!]),
    );
    const { imageMap, missing } = this.collectMediaForDays(daysRaw, cacheEntry, cafeImagesByPoiId);

    // 海报封面：阶段1期间并行解析，此时仍未完成才需要等待并汇报进度
    // （缓存命中时已就绪，秒回）。解析失败保持 undefined，海报由前端退回
    // 条目实拍/渐变兜底——宁可没有也不放与地点不符的占位图。
    if (!coverSettled) {
      this.reportProgress(request.sessionId, "media", `正在获取「${destName}」的代表性实景照片…`);
    }
    const coverImage = await coverPromise;

    const days = this.enrichDaysWithMedia(daysRaw, imageMap);
    const tMedia = Date.now() - tMedia0;

    // 缺图 POI 交给后台回填（TRAVEL_MEDIA_BACKFILL=off 时关闭自动抓取，
    // 由管理员经 /travel/media/backfill 手动触发或后台上传），不阻塞本次请求
    if (missing.length > 0 && PlanningService.AUTO_BACKFILL_ENABLED) {
      this.backfillMediaBackground(missing, cacheEntry);
    }

    // 8. 实时计价：静态基价全部替换成飞猪/高德实时价；取不到的标「待核价」
    this.reportProgress(request.sessionId, "pricing", "正在核对门票/房价/餐饮/大交通实时价…");
    const livePricing = await this._applyLivePricing(days, {
      destination: destName,
      startDate,
      endDate,
      ctx: pricingCtx,
      data: cacheEntry.data,
      origin: preferences.origin ?? request.origin,
      originRegion: request.originRegion,
      selectedTransport: request.selectedTransport,
    });
    const pricingSummary = this._summarizePricing(days, pricingCtx, livePricing);

    // 8.45 住宿条目出清（2026-12-02 用户定稿）：酒店不是行程站点——每日时间线
    // 只留景点/餐饮/茶歇，住宿信息走预订卡与「住哪儿」落位。住宿锚定依旧生效：
    // 交通腿从酒店起算、房费由 _summarizePricing 计入总价，都在上面计价阶段
    // 完成（彼时酒店条目还在，实时房价查询与报价汇总不受影响）。
    // 仅当天完全没有实质条目时保留「酒店自由活动」占位，保证任何一天都不会空白。
    for (const day of days) {
      if (day.items.some(it => it.type !== 'hotel')) {
        day.items = day.items.filter(it => it.type !== 'hotel');
      }
    }

    // 8.5 剧本式攻略（travel-upgrade-plan）：逐站 why/photoTip/pitfall 标注 + 每日
    //     主题线 + 横向聚合清单（出片/漂亮饭/避雷）。全模板化生成，数据只来自
    //     POI 真实属性（photo/socialHeat/prettyFood/tips），拿不到就空——不造假。
    this.annotateItineraryStory(days, cacheEntry.data);
    // 画像推荐理由（travel 双端②）：与排序同源的信号命中才写，无信号不写——宁缺毋滥
    this.annotateProfileReasons(days, cacheEntry.data, preferences, {
      dislikeTags: request.profileHints?.dislikeTags,
      dislikeNames: request.profileHints?.dislikeNames,
    });
    const guide = this.buildGuide(days, cacheEntry.data);

    // 8.6 交通大段（接驳提醒数据源）：调用方传入优先，正则从规划输入兜底抽取
    const transferSegments = this.resolveTransferSegments(request);

    // 8.65 核实闸（F3）：逐站核对开放时间/闭馆日/停止入场/预约/当日密度。
    //      只出建议不删点——排程已经过聚类与时间预算，静默改点比冲突更难解释。
    const verification = this.verifyPlan(days, preferences);
    // 顺路闸/天气降级的「全局说明」并入核实清单：用户能看到「为什么没排某些点、
    // 这次有没有按天气微调」，而不是静默降级后毫不知情。
    const globalIssues: DossierIssue[] = [];
    if (farPoiNames && farPoiNames.length > 0) {
      globalIssues.push({
        level: 'warn',
        kind: 'route',
        day: 0,
        stop: 0,
        name: farPoiNames[0]!,
        message: `${farPoiNames.length} 个景点距住宿超出单日合理通勤半径（${farPoiNames.slice(0, 5).join('、')}${farPoiNames.length > 5 ? ' 等' : ''}），为保证顺路未排入行程`,
        suggestion: '如需前往，建议调整住宿位置，或告诉我为这些景点单独安排一天',
      });
    }
    if (perDayWeather.every(d => !d)) {
      globalIssues.push({
        level: 'info',
        kind: 'weather',
        day: 0,
        stop: 0,
        name: destName,
        message: '逐日天气预报获取失败，本次编排未按每日天气调整（早晚时段/室内外）',
        suggestion: '可稍后重新生成行程，或出发前查看目的地天气手动微调',
      });
    }
    if (globalIssues.length > 0) {
      verification.issues = [...verification.issues, ...globalIssues];
      verification.summary = summarizeIssues(verification.issues);
    }
    if (verification.summary) {
      this.reportProgress(request.sessionId, "verify", `核实发现 ${verification.summary}`);
      console.log(`[PlanningService] 核实闸: ${verification.summary}`);
    }

    const result: PlanningResult = {
      id: `plan-${Date.now()}`,
      title: this.buildTitle(destName, dayCount, preferences),
      description: request.input,
      startDate,
      endDate,
      destination: destName,
      center: cacheEntry.center,
      days,
      pois,
      preferences,
      guide,
      transferSegments: transferSegments.length ? transferSegments : undefined,
      travelInfo,
      pricingSummary,
      fromCache,
      coverImage,
      weather: weatherCtx?.summary || undefined,
      dataQuality: this.deriveDataQuality(cacheEntry.data),
      verification,
      wishlistMissed: wishSupplement.missed.length
        ? [...new Set(wishSupplement.missed.map((m) => m.name))]
        : undefined,
    };

    // 8.7 社交热度后台回填（fire-and-forget：小红书/抖音聚合 + LLM 名单内归类，
    //     7 天去重；失败静默不影响本次行程返回）
    this.heatEnricher?.maybeEnrich(destName, cacheEntry);

    // 9. 写入行程级二级缓存（POI 数据刷新时由 createdAt 差异自然失效）。
    //    缓存内存深拷贝：调用方持有的是原始对象，mutate 不影响缓存。
    cacheItinerary(itinKey, {
      ts: Date.now(),
      poiUpdatedAt: cacheEntry.createdAt,
      result: structuredClone(result),
    });

    console.log(
      `[PlanningService] 规划完成: ${destName} ${dayCount}天 | 解析+取数 ${tParsed}ms, 编排 ${tBuild}ms, 媒体装配 ${tMedia}ms, 总计 ${Date.now() - t0}ms` +
      ` | 图片 ${imageMap.size} 个POI本地直读, 缺图 ${missing.length} 个转后台回填`,
    );

    return result;
  }

  /**
   * Skill 只读入口：搜索目的地 POI（景点/酒店/餐厅）。
   * 走缓存优先 → 网络实时搜索（国内高德 / 国外 Wikidata），返回扁平 POI 摘要列表。
   */
  /**
   * 规划前种草候选（选择卡数据源）：景点/住宿两类 POI 按真实信号排前列并带实拍图。
   * 2026-11-07 食物改为用户自行决定，不进规划：不再产美食候选段。
   * 图源：媒体库已有 → 直接用；未命中 → 必应抓取（并发 6）→ 本地化落盘。
   * 单点失败不带图，宁缺毋假。卡面数字只有两条来路：真实评分（高德/飞猪）与
   * 本店实时报价；取不到就是没有这条指标，价格显示「待核价」——绝不拿同城同档
   * 中位数冒充某家酒店的报价。
   */
  /** 由 POI 的 keytag/星级推导酒店档次（用于同城同档市场均价） */
  private _hotelTierOfPoi(poi: RawPOI): 'budget' | 'mid' | 'luxury' {
    const raw = (poi.raw ?? {}) as Record<string, unknown>;
    const keytag = typeof raw.keytag === 'string' ? raw.keytag : '';
    const star = Number((raw as { star?: unknown }).star);
    if (/豪华|五星|五星级/.test(keytag) || star >= 5) return 'luxury';
    if (/高档|四星|五星|舒适/.test(keytag) || (star >= 3 && star <= 4)) return 'mid';
    return 'budget';
  }

  /** 无官方简介时，用真实属性（等级/商圈/评分）拼一句介绍，不编造卖点。 */
  private _guideIntro(poi: RawPOI, type: 'view' | 'stay'): string {
    const raw = (poi.raw ?? {}) as Record<string, unknown>;
    const keytag = typeof raw.keytag === 'string' ? raw.keytag.trim() : '';
    const area =
      (typeof raw.business_area === 'string' && raw.business_area.trim()) ||
      (typeof raw.adname === 'string' && raw.adname.trim()) ||
      '';
    const rating = Number(poi.rating) || 0;
    if (type === 'view') {
      const kind = keytag || '当地热门景点';
      const hint = /5A|4A/.test(kind)
        ? '建议预留半天'
        : /湖|山|自然|风景/.test(kind)
          ? '适合慢逛拍照'
          : /博物馆|纪念馆|古迹|寺/.test(kind)
            ? '适合午后或雨天'
            : '';
      const parts = [kind + (area ? `，位于${area}` : '')];
      if (rating > 0) parts.push(`游客评分 ${rating.toFixed(1)}`);
      if (hint) parts.push(hint);
      return parts.join(' · ');
    }
    const kind = keytag ? `${keytag}酒店` : '酒店';
    const stayParts = [kind + (area ? `，位于${area}` : '')];
    if (rating > 0) stayParts.push(`住客评分 ${rating.toFixed(1)}`);
    return stayParts.join(' · ');
  }

  async buildDestinationGuide(
    destination: string,
    per = 0,
    opts: {
      /** 用户原话里的住宿落位诉求（extractHotelFocus 的产物） */
      hotelFocus?: TripPreferences['hotelFocus'];
      hotelFocusRef?: string;
      /** 游玩天数：条数按天动态（每天 2 条 + 4 条多元化冗余位），per 显式传入时优先生效 */
      days?: number;
      /** 归属用户 actorId：收藏加权按本 actor 取数；缺省不跨用户加权 */
      actorId?: string;
      /** 用户画像（getUserTravelProfile 产物）：负反馈降权 + 出片/体验向加分，
       *  让「选一选」卡按用户情况个性化，而不是全用户同一份热门榜 */
      profileHints?: {
        photoDriven?: boolean;
        experienceDriven?: boolean;
        dislikeTags?: string[];
        dislikeNames?: string[];
      };
      /** 本轮用户原文偏好（extractPreferences 产物）：靠海/泳池/体验向等直接
       *  参与景点排序与住宿选型，让「我说要浮潜」在卡面上有落点 */
      prefs?: Pick<
        TripPreferences,
        'seaside' | 'pool' | 'experienceDriven' | 'activities' | 'kids' | 'hotelTier' | 'stayWishlist'
      >;
    } = {},
  ): Promise<{
    destination: string;
    center: Coordinates;
    view: GuideCandidate[];
    stay: GuideCandidate[];
    /** 住宿段的落位参照点；坐标不可用时为 null，整段就不出距离理由 */
    stayAnchor: GuideAnchor | null;
    /** 每段「这几条是按什么排出来的」——由实际参与排序的信号拼出 */
    sortNotes: Record<'view' | 'stay', string>;
    fromCache: boolean;
  }> {
    // 条数动态（2026-10-27）：按游玩天数取「每天 2 条 + 4 条多元化冗余位」，
    // per 显式传入时优先；没传天数按 3 天（=10 条，与旧默认一致）。上下限 6~16。
    const dayN = Number(opts.days) > 0 ? Math.floor(Number(opts.days)) : 3;
    const dayBasedPer = Math.min(16, Math.max(6, dayN * 2 + 4));
    const perCat = Math.min(16, Math.max(6, Math.floor(per) || dayBasedPer));
    // 飞猪热门榜与 POI 搜索并发起跑：热门加权、官图种子、实价预填都吃它（30 分钟缓存）
    const hotListPromise = lookupFlyaiHotAttractions(destination, 12);
    // POI 库整体不可用不能让筛选卡一起挂：热搜榜自带坐标/票价/简介，足够撑起
    // 一张可勾选的景点卡。此前 searchDestination 抛错 → buildGuideCandidates
    // catch → 整张卡静默消失（2026-12-11 复测）。
    let dest: Awaited<ReturnType<PlanningService['searchDestination']>>;
    try {
      dest = await this.searchDestination(destination);
    } catch (err) {
      console.warn(
        `[PlanningService] 种草候选 POI 搜索失败，改走飞猪热搜榜：${err instanceof Error ? err.message : String(err)}`,
      );
      dest = {
        destination,
        center: { latitude: 0, longitude: 0 },
        attractions: [],
        hotels: [],
        restaurants: [],
        fromCache: false,
      };
    }
    const favKeys = this.favoriteKeysForActor(opts.actorId);
    // 排序键只用真实信号，缺失一律沉底，末位用原始搜索序（同输入必同序，不抖）。
    const favRank = (p: RawPOI, type: 'attraction' | 'hotel' | 'restaurant') =>
      favKeys.has(`${type}:${p.name}`) ? 1 : 0;
    const heatRank = (p: RawPOI) =>
      p.socialHeat?.level === 'hot' ? 2 : p.socialHeat?.level === 'mid' ? 1 : 0;
    const ratingRank = (p: RawPOI) =>
      Number.isFinite(Number(p.rating)) && Number(p.rating) > 0 ? Number(p.rating) : -1;
    // 画像信号（travel 双端②同源权重）：负反馈降权、出片/体验向加分。
    // 只影响「选一选」卡的入选排序，不删除（保留兜底池）。
    const hints = opts.profileHints ?? {};
    /** 本轮原话偏好：靠海/泳池/体验向；没传就是空，排序完全退回热度+评分。 */
    const prefs = opts.prefs;
    const dislikeNames = new Set(hints.dislikeNames ?? []);
    const dislikeTags = hints.dislikeTags ?? [];
    // 飞猪热门榜（与 searchDestination 并发拉取，此处只等结果）：
    // 平台榜单热度是最强的「热门」信号，压过本地评分/社媒热度
    const hotList = await hotListPromise;
    const normPoiName = (s: string) =>
      s.toLowerCase().replace(/[（(][^）)]*[）)]/g, '').replace(/[\s·・.,，。:：\-—_/\\|'"“”‘’]/g, '');
    const hotByName = new Map<string, (typeof hotList)[number]>();
    for (const h of hotList) {
      const n = normPoiName(h.name);
      if (n) hotByName.set(n, h);
    }
    /** AMap POI 名 ↔ 飞猪榜单名的模糊对齐（「成都武侯祠博物馆」↔「武侯祠」） */
    const hotHit = (p: RawPOI): (typeof hotList)[number] | null => {
      const n = normPoiName(p.name);
      if (!n) return null;
      const exact = hotByName.get(n);
      if (exact) return exact;
      for (const [k, h] of hotByName) {
        if ((k.length >= 4 && n.includes(k)) || (n.length >= 4 && k.includes(n))) return h;
      }
      return null;
    };
    const guideScore = (p: RawPOI) => {
      const hay = `${p.name} ${(p.tags || []).join(' ')}`.toLowerCase();
      let s = Math.max(ratingRank(p), 0) + heatRank(p) * 0.5;
      if (favKeys.has(`attraction:${p.name}`)) s += SCORING.favoriteBoost;
      if (dislikeNames.has(p.name)) s += SCORING.attraction.dislikeName;
      if (dislikeTags.some((t) => t && hay.includes(t.toLowerCase()))) s += SCORING.attraction.dislikeTag;
      if (hints.photoDriven && (p.photo?.spot || p.socialHeat?.level === 'hot')) s += SCORING.attraction.photoBoost;
      if (hints.experienceDriven && SCORING.experienceTagRe.test(hay)) s += SCORING.attraction.experienceBoost;
      // 本轮原话偏好直接参与排序（此前只吃画像 hints，用户本轮说的靠海/浮潜全丢）
      if (prefs?.experienceDriven && SCORING.experienceTagRe.test(hay)) s += SCORING.attraction.experienceBoost;
      if (prefs?.seaside && /(海|滩|湾|岛|浮潜|潜水|冲浪|beach|bay|coast|seaside|ocean|reef)/i.test(hay)) {
        s += SCORING.attraction.seaside;
      }
      if (prefs?.pool && /(泳池|游泳池|水上乐园|pool|swimming|water ?park)/i.test(hay)) {
        s += SCORING.attraction.activities;
      }
      // 热门榜命中加权：榜单名次越靠前加得越多，5A/4A 等级再吃一小笔
      const hot = hotHit(p);
      if (hot) {
        const rankNo = Number(/第(\d+)名/.exec(hot.rankLabel)?.[1] ?? NaN);
        const rankBonus = Number.isFinite(rankNo) ? Math.max(0, 1 - rankNo * 0.1) : 0.5;
        s += 3 + rankBonus + (hot.poiLevel ? hot.poiLevel * 0.2 : 0);
      }
      return s;
    };
    /** 榜单条目对本轮诉求的匹配分（榜单本身只有名次，没有用户诉求维度）。 */
    const hotReqScore = (h: (typeof hotList)[number]): number => {
      const hay = `${h.name} ${h.description ?? ''}`.toLowerCase();
      let v = 0;
      if (prefs?.experienceDriven && SCORING.experienceTagRe.test(hay)) v += 2;
      if (prefs?.seaside && /(海|滩|湾|岛|浮潜|潜水|冲浪|beach|bay|coast|reef)/i.test(hay)) v += 2;
      return v;
    };
    /**
     * 景点段候选（2026-12-10 用户定调：直接从飞猪热门榜按 listRank 名次找对应景点）：
     * 热门层 = 榜单全量按名次排列——池内命中复用 POI 元数据成卡，池外条目用榜单
     * 自带坐标/票价/简介/官图直出；榜单没覆盖满（flyai 掉线/境外无榜单）时按
     * 本地分数从池内补位。小众层沿用原规则（≤4 条：商圈/区县不重复 +
     * 离已选直线 ≥2km）垫尾。约束太紧补不满时按分补位。
     */
    const takeDiverseView = (): {
      hot: Array<{ h: (typeof hotList)[number] | null; poi: RawPOI | null }>;
      niche: RawPOI[];
      nicheCount: number;
    } => {
      const scored = dest.attractions
        .map((p, idx) => ({ p, idx, s: guideScore(p) }))
        .sort((a, b) => b.s - a.s || a.idx - b.idx);
      const nicheSlots = Math.min(4, Math.floor(perCat * 0.4));
      const popularN = Math.min(perCat - nicheSlots, Math.max(scored.length, hotList.length));
      const rankNo = (h: (typeof hotList)[number]) =>
        Number(/第(\d+)名/.exec(h.rankLabel)?.[1] ?? NaN);
      // 用户本轮点名的玩法优先（浮潜/潜水/海边），同分再按榜单名次——不然
      // 说了半天诉求，榜单还是按平台热度原样排。
      const ordered = [...hotList].sort(
        (a, b) => hotReqScore(b) - hotReqScore(a) || (rankNo(a) || 99) - (rankNo(b) || 99),
      );
      const takenPois = new Set<string>();
      const hot: Array<{ h: (typeof hotList)[number] | null; poi: RawPOI | null }> = [];
      // 榜单层：池内命中 → 复用 POI；池外条目必须有坐标才能成卡（缺坐标进不了地图/行程）
      for (const h of ordered) {
        if (hot.length >= popularN) break;
        const poi = dest.attractions.find((p) => !takenPois.has(p.name) && hotHit(p) === h) ?? null;
        if (poi) takenPois.add(poi.name);
        if (poi || (h.latitude != null && h.longitude != null)) hot.push({ h, poi });
      }
      for (const x of scored) {
        if (hot.length >= popularN) break;
        if (takenPois.has(x.p.name)) continue;
        hot.push({ h: hotHit(x.p), poi: x.p });
        takenPois.add(x.p.name);
      }
      const poiOf = (x: { poi: RawPOI | null }): RawPOI | null => x.poi;
      const hotPois = hot.map(poiOf).filter((p): p is RawPOI => !!p);
      const bizOf = (p: RawPOI) => {
        const raw = p.raw as Record<string, unknown> | undefined;
        return (
          (typeof raw?.business_area === 'string' && raw.business_area.trim()) ||
          (typeof raw?.adname === 'string' && raw.adname.trim()) ||
          ''
        );
      };
      const kmBetween = (a: RawPOI, b: RawPOI) =>
        this.haversineKm(a.latitude, a.longitude, b.latitude, b.longitude);
      const pickedBiz = new Set(hotPois.map(bizOf).filter(Boolean));
      const nicheWant = Math.min(nicheSlots, scored.length);
      const niche: typeof scored = [];
      const deferred: typeof scored = [];
      for (const cand of scored) {
        if (niche.length >= nicheWant) break;
        if (takenPois.has(cand.p.name)) continue;
        const biz = bizOf(cand.p);
        const farEnough = [...hotPois, ...niche.map((x) => x.p)].every(
          (q) => kmBetween(cand.p, q) >= 2,
        );
        const bizFree = !biz || (!pickedBiz.has(biz) && !niche.some((x) => bizOf(x.p) === biz));
        if (farEnough && bizFree) {
          niche.push(cand);
          if (biz) pickedBiz.add(biz);
        } else {
          deferred.push(cand);
        }
      }
      for (const cand of deferred) {
        if (niche.length >= nicheWant) break;
        niche.push(cand);
      }
      return { hot, niche: niche.map((x) => x.p), nicheCount: niche.length };
    };
    const viewTake = takeDiverseView();
    // 2026-11-14 用户定稿：种草只选游玩地点，不再把住宿混进筛选卡
    // （住宿已在预订卡按真实房价选过）。
    type HotAttraction = (typeof hotList)[number];
    const jobs: Array<{
      type: PoiMediaType;
      poi: RawPOI | null;
      cand: GuideCandidate;
      hot: HotAttraction | null;
      /** 榜单直出且票价已在构建时预填：价格池跳过，不再重复查 */
      pricePrefilled?: boolean;
    }> = [];
    const pushPoolJob = (poi: RawPOI, hot: HotAttraction | null): void => {
      const rating = Number(poi.rating);
      const favorite = favRank(poi, 'attraction') === 1;
      jobs.push({
        type: 'attraction',
        poi,
        hot,
        cand: {
          name: poi.name,
          nameEn: poi.nameEn,
          // 高德没给评分时不再兜底成 4.0：没有真数就没有这条指标
          ...(Number.isFinite(rating) && rating > 0 ? { rating } : {}),
          address: typeof poi.address === 'string' ? poi.address : '',
          tags: Array.isArray(poi.tags) ? poi.tags : [],
          latitude: poi.latitude,
          longitude: poi.longitude,
          photos: travelMediaStore.imageUrls('attraction', poi.name, undefined, dest.destination).slice(0, 3),
          intro: this._guideIntro(poi, 'view'),
          ...(poi.socialHeat ? { heat: { level: poi.socialHeat.level, ...(poi.socialHeat.source ? { source: poi.socialHeat.source } : {}) } } : {}),
          ...(favorite ? { favorite: true } : {}),
          ...(hot?.rankLabel ? { hotRank: hot.rankLabel } : {}),
          ...(hot?.poiLevel ? { poiLevel: hot.poiLevel } : {}),
          metrics: [],
        },
      });
    };
    // 榜单层在前（按 listRank 名次）：池内命中复用 POI 元数据，池外用榜单数据直出
    for (const entry of viewTake.hot) {
      if (entry.poi) {
        pushPoolJob(entry.poi, entry.h);
        continue;
      }
      const h = entry.h!;
      jobs.push({
        type: 'attraction',
        poi: null,
        hot: h,
        ...(h.price != null ? { pricePrefilled: true } : {}),
        cand: {
          name: h.name,
          address: '',
          tags: [],
          latitude: h.latitude ?? undefined,
          longitude: h.longitude ?? undefined,
          photos: [],
          intro: h.description?.slice(0, 180),
          ...(h.price != null
            ? {
                price: h.price,
                pricePending: false,
                priceNote: h.price === 0 ? '免费景点' : '飞猪实时票价，以下单页为准',
              }
            : {}),
          ...(h.rankLabel ? { hotRank: h.rankLabel } : {}),
          ...(h.poiLevel ? { poiLevel: h.poiLevel } : {}),
          metrics: [],
        },
      });
    }
    for (const poi of viewTake.niche) pushPoolJob(poi, hotHit(poi));
    // 缺图的补抓（并发 6；单点失败不影响整体）：补到 3 张为止，
    // 卡面每行按「错落三图」排版，只有 1 张的行会显得空。
    const missing = jobs.filter((j) => j.cand.photos.length < 3);
    let cursor = 0;
    const workers = Array.from({ length: Math.min(6, missing.length) }, async () => {
      while (cursor < missing.length) {
        const job = missing[cursor++];
        try {
          const need = 3 - job.cand.photos.length;
          const urls = await this.fetchReachableImages(
            job.cand.name,
            imageQualifierFor(job.type, job.cand.name),
            dest.destination,
            job.cand.nameEn,
            job.cand.latitude != null ? Number(job.cand.latitude) : undefined,
            job.cand.longitude != null ? Number(job.cand.longitude) : undefined,
          );
          if (urls.length) {
            await travelMediaStore.localizeAndAttach(
              job.type,
              job.cand.name,
              urls.slice(0, need),
              job.cand.latitude != null && job.cand.longitude != null
                ? { latitude: Number(job.cand.latitude), longitude: Number(job.cand.longitude) }
                : undefined,
              undefined,
              dest.destination,
            );
            job.cand.photos = travelMediaStore
              .imageUrls(job.type, job.cand.name, undefined, dest.destination)
              .slice(0, 3);
          }
        } catch (e) {
          console.log(`[PlanningService] 种草候选补图失败 ${job.cand.name}: ${e instanceof Error ? e.message : String(e)}`);
        }
      }
    });
    // 飞猪官图种子入库（curated 级，压过历史 web 图）：与补图/查价池并发
    const seedJobs = jobs.filter((j) => !!j.hot?.mainPic);
    let seedCursor = 0;
    const seedWorkers = Array.from({ length: Math.min(4, seedJobs.length) }, async () => {
      while (seedCursor < seedJobs.length) {
        const job = seedJobs[seedCursor++]!;
        const pic = job.hot?.mainPic;
        if (!pic) continue;
        try {
          await travelMediaStore.localizeAndAttach(
            job.type,
            job.cand.name,
            [pic],
            job.cand.latitude != null && job.cand.longitude != null
              ? { latitude: Number(job.cand.latitude), longitude: Number(job.cand.longitude) }
              : undefined,
            undefined,
            dest.destination,
            'curated',
          );
        } catch { /* 官图入库失败不影响主链路 */ }
      }
    });

    // 实时价 + 官方简介：景点走飞猪门票（榜单已带回实价的直接预填，省一次
    // CLI 往返）。与补图/官图三池并发（补图 6 路 + 官图 4 路 + 价格 4 路），
    // 单点失败只让该项「待核价」。
    let priceCursor = 0;
    const priceWorkers = Array.from({ length: Math.min(4, jobs.length) }, async () => {
      while (priceCursor < jobs.length) {
        const job = jobs[priceCursor++]!;
        const { cand } = job;
        try {
          if (job.pricePrefilled) continue;
          const hot = job.hot;
          if (hot?.price != null) {
            // 热门榜已带回实价（与逐点查价同源 ticketInfo）：直接预填
            cand.price = hot.price;
            cand.pricePending = false;
            cand.priceNote = hot.price === 0 ? '免费景点' : '飞猪实时票价，以下单页为准';
            if (hot.description) cand.intro = hot.description.slice(0, 180);
            continue;
          }
          const live = await lookupAttractionPrice(cand.name, dest.destination);
          cand.price = live.amount;
          cand.pricePending = live.amount == null;
          cand.priceNote = live.note;
          if (live.description) cand.intro = live.description.slice(0, 180);
          if (live.mainPic) {
            await travelMediaStore
              .localizeAndAttach(
                'attraction',
                cand.name,
                [live.mainPic],
                cand.latitude != null && cand.longitude != null
                  ? { latitude: Number(cand.latitude), longitude: Number(cand.longitude) }
                  : undefined,
                undefined,
                dest.destination,
                'curated',
              )
              .catch(() => undefined);
          }
        } catch {
          cand.price = null;
          cand.pricePending = true;
          cand.priceNote = '实时价查询失败，待核价';
        }
      }
    });
    // 三池收敛后统一刷新卡面照片：官图（curated）按优先级排前，「错落三图」生效
    await Promise.all([...workers, ...seedWorkers, ...priceWorkers]);
    for (const j of jobs) {
      j.cand.photos = travelMediaStore
        .imageUrls(j.type, j.cand.name, undefined, dest.destination)
        .slice(0, 3);
    }

    const out: Record<'view' | 'stay', GuideCandidate[]> = { view: [], stay: [] };
    // jobs 已按「榜单名次 → 小众垫尾」的最终展示序构建，原序即输出序
    out.view = jobs.map((j) => j.cand);

    // 住宿段：默认不出（2026-11-14 定稿只挑游玩地点）；只有用户本轮明确说了
    // 「靠海 / 私人泳池」这类住宿诉求时才给——用户点名了诉求就必须有落点，
    // 否则卡片里完全看不出「我说的话被听见了」。候选走飞猪实时酒店，价与评分真实。
    if (prefs && (prefs.seaside || prefs.pool)) {
      const kw = [prefs.seaside ? '海景' : '', prefs.pool ? '泳池' : '']
        .filter(Boolean)
        .join(' ');
      try {
        const hotels = await lookupHotelOptions({
          city: dest.destination,
          keywords: kw,
          limit: 6,
        });
        out.stay = hotels.map((h) => {
          const media = travelMediaStore
            .imageUrls('hotel', h.name, undefined, dest.destination)
            .slice(0, 3);
          return {
            name: h.name,
            address: h.address ?? '',
            tags: [h.star ?? '', h.near ?? ''].filter(Boolean),
            photos: h.image ? [h.image, ...media.filter((u) => u !== h.image)].slice(0, 3) : media,
            intro: [h.near, h.star].filter(Boolean).join(' · '),
            ...(h.rating != null ? { rating: h.rating } : {}),
            ...(h.amount != null
              ? { price: h.amount, pricePending: false, priceNote: '飞猪实时房价，以下单页为准' }
              : { price: null, pricePending: true, priceNote: '实时房价待核价' }),
            metrics: [],
          } satisfies GuideCandidate;
        });
      } catch (e) {
        console.warn(
          `[PlanningService] 住宿候选（${kw}）获取失败: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }

    // 住宿落位锚点：用户原话 → 本屏首选景点 → 目的地中心 → 不下发。
    const stayAnchor = await this._guideStayAnchor(
      opts,
      dest.attractions,
      out.view,
      dest.destination,
      dest.center,
    );
    // 用户明确点了落位诉求（「住得离她近点」「赶早班机」）才按距离重排住宿段；
    // 没点就维持喜好序，距离只作为「为什么是这家」的理由展示在行上。
    const stayDistanceLed = !!(stayAnchor && opts.hotelFocus);
    if (stayAnchor && stayDistanceLed) {
      const rank = (c: GuideCandidate) => {
        const d = this._guideDistanceMeters(c, stayAnchor);
        return d == null ? Number.MAX_SAFE_INTEGER : d;
      };
      out.stay = [...out.stay].sort((a, b) => rank(a) - rank(b));
    }
    this._assembleGuideMetrics(out, stayAnchor);

    return {
      destination: dest.destination,
      center: dest.center,
      view: out.view,
      stay: out.stay,
      stayAnchor,
      sortNotes: {
        view: this._guideSortNote(out.view, null, false, viewTake.nicheCount),
        stay: this._guideSortNote(out.stay, stayAnchor, stayDistanceLed),
      },
      fromCache: dest.fromCache,
    };
  }

  /** 住宿落位锚点（拿不到可信坐标就返回 null，让整段没有距离理由）。 */
  private async _guideStayAnchor(
    opts: { hotelFocus?: TripPreferences['hotelFocus']; hotelFocusRef?: string },
    attractions: RawPOI[],
    view: GuideCandidate[],
    destName: string,
    center: Coordinates,
  ): Promise<GuideAnchor | null> {
    const top = view.find((v) => Number.isFinite(v.latitude) && Number.isFinite(v.longitude));
    if (opts.hotelFocus) {
      const resolved = await this.resolveHotelFocusAnchor(
        { hotelFocus: opts.hotelFocus, hotelFocusRef: opts.hotelFocusRef } as TripPreferences,
        attractions,
        center,
        destName,
      );
      if (resolved && Number.isFinite(resolved.latitude) && Number.isFinite(resolved.longitude)) {
        return {
          id: 'user',
          label: resolved.label,
          why: this._guideAnchorWhy(opts.hotelFocus),
          latitude: resolved.latitude,
          longitude: resolved.longitude,
        };
      }
    }
    if (top) {
      return {
        id: 'top-view',
        label: top.name,
        why: `本屏首选景点「${top.name}」，先按离它近排`,
        latitude: top.latitude!,
        longitude: top.longitude!,
      };
    }
    if (Number.isFinite(center.latitude) && Number.isFinite(center.longitude) && (center.latitude || center.longitude)) {
      return {
        id: 'center',
        label: `${destName}中心`,
        why: '没取到可用参照点，先按离目的地中心近排',
        latitude: center.latitude,
        longitude: center.longitude,
      };
    }
    return null;
  }

  private _guideAnchorWhy(focus: TripPreferences['hotelFocus']): string {
    switch (focus) {
      case 'airport':
        return '你说要离机场近';
      case 'station':
        return '你说要离车站近';
      case 'downtown':
        return '你说要住市区';
      default:
        return '你原话里点名的参照点';
    }
  }

  /**
   * 装配卡面指标胶囊：有什么真数才放什么，顺序=（住宿）距离 → 评分 → 价格 → 热度 → 收藏。
   * 客户端拿到数组原样渲染，不再做任何换算。
   */
  private _assembleGuideMetrics(
    out: Record<'view' | 'stay', GuideCandidate[]>,
    anchor: GuideAnchor | null,
  ): void {
    for (const [catKey, list] of Object.entries(out) as Array<
      ['view' | 'stay', GuideCandidate[]]
    >) {
      const withDistance = catKey === 'stay' && !!anchor;
      for (const cand of list) {
        const metrics: GuideMetric[] = [];
        if (withDistance) {
          const meters = this._guideDistanceMeters(cand, anchor!);
          if (meters != null) {
            metrics.push({
              kind: 'distance',
              label: `离${anchor!.label} ${this._guideDistanceText(meters)}`,
              source: `与「${anchor!.label}」的直线距离估算（未算路网绕行），按双方坐标算`,
            });
          }
        }
        if (cand.rating != null) {
          metrics.push({
            kind: 'rating',
            label: `${catKey === 'stay' ? '住客' : ''}评分 ${cand.rating.toFixed(1)}`,
            source:
              catKey === 'stay'
                ? '飞猪住客评分（同名命中该酒店才取）'
                : '高德用户评分',
          });
        }
        if (cand.price != null && !cand.pricePending) {
          metrics.push({
            kind: 'price',
            label:
              cand.price === 0
                ? '免费'
                : `¥${Math.round(cand.price)}${catKey === 'stay' ? '/晚' : ' 起'}`,
            source: cand.priceNote || '实时报价',
          });
        } else {
          metrics.push({
            kind: 'price',
            label: '待核价',
            source: cand.priceNote || '未取到本店报价',
          });
        }
        if (cand.heat) {
          metrics.push({
            kind: 'heat',
            label: cand.heat.level === 'hot' ? '社媒热议' : '社媒在聊',
            source: `${cand.heat.source || '社媒聚合'}（小红书/抖音搜索归纳，非人数统计）`,
          });
        }
        if (cand.favorite) {
          metrics.push({ kind: 'favorite', label: '你收藏过', source: '本机收藏清单' });
        }
        cand.metrics = metrics;
      }
    }
  }

  /** 直线距离（米）；没有可信坐标返回 null。排序用，不做阈值裁剪。 */
  private _guideDistanceMeters(
    cand: GuideCandidate,
    anchor: GuideAnchor,
  ): number | null {
    if (!Number.isFinite(cand.latitude) || !Number.isFinite(cand.longitude)) return null;
    const km = this.haversineKm(cand.latitude!, cand.longitude!, anchor.latitude, anchor.longitude);
    if (!Number.isFinite(km)) return null;
    return Math.round(km * 1000);
  }

  /**
   * 距离文案：3km 内才谈步行时间——再远的「步行约 40 分」是噪声；
   * 超过 1km 用 km 一位小数，否则取整到 10m。
   */
  private _guideDistanceText(meters: number): string {
    if (meters < 1000) {
      const shown = Math.round(meters / 10) * 10;
      const min = Math.max(1, Math.round(((shown || meters) / 1000) * 14));
      return `${shown || meters}m · 走约 ${min} 分`;
    }
    const km = meters / 1000;
    return km <= 3 ? `${km.toFixed(1)}km · 走约 ${Math.max(1, Math.round(km * 14))} 分` : `${km.toFixed(1)}km`;
  }

  /** 「这几条是怎么排出来的」——只描述实际参与排序的信号，一个都不吹。 */
  private _guideSortNote(
    list: GuideCandidate[],
    anchor: GuideAnchor | null,
    distanceLed: boolean,
    nicheCount = 0,
  ): string {
    if (list.length === 0) return '';
    const rated = list.filter((i) => i.rating != null).length;
    const heated = list.filter((i) => i.heat).length;
    const faved = list.filter((i) => i.favorite).length;
    const hot = list.filter((i) => i.hotRank).length;
    const parts: string[] = [];
    if (faved) parts.push('你收藏过的排最前');
    if (hot) parts.push(`${hot} 条按飞猪热门榜名次排列`);
    if (distanceLed && anchor) parts.push(`再按离${anchor.label}近`);
    parts.push(
      rated
        ? `${rated}/${list.length} 条有真实评分，按评分排`
        : '这一屏没取到评分，按搜索原序',
    );
    if (heated) parts.push(`${heated} 条带社媒热度`);
    if (nicheCount > 0) parts.push(`含 ${nicheCount} 条小众分散项（商圈与位置错开）`);
    if (!faved && rated < list.length && !distanceLed) parts.push('没取到评分的按搜索原序补位');
    return parts.join(' · ');
  }

  async searchDestination(destName: string, type?: 'attraction' | 'hotel' | 'restaurant'): Promise<{
    destination: string;
    center: Coordinates;
    attractions: RawPOI[];
    hotels: RawPOI[];
    restaurants: RawPOI[];
    fromCache: boolean;
  }> {
    const normalizedDest = destName.toLowerCase().trim();
    let cacheEntry: CacheEntry | null = null;
    let fromCache = false;
    try {
      cacheEntry = poiCache.get(normalizedDest);
      fromCache = !!cacheEntry;
      if (!cacheEntry) {
        cacheEntry = await this.searchAndCache(destName, normalizedDest);
      } else {
        // 过期后台刷新：当前请求继续用旧数据，不阻塞
        this.refreshStaleCacheInBackground(destName, cacheEntry);
      }
    } catch (err) {
      // 2026-12-10 知识库降级退役：实时搜索失败即诚实失败，绝不编造 0,0 占位中心
      console.warn(`[PlanningService] searchDestination 实时搜索失败(${destName}):`, err instanceof Error ? err.message : String(err));
      throw new Error(`目的地「${destName}」实时 POI 搜索失败，请稍后重试`);
    }
    return {
      destination: destName,
      center: cacheEntry.center,
      attractions: cacheEntry.data.attractions,
      hotels: cacheEntry.data.hotels,
      restaurants: cacheEntry.data.restaurants,
      fromCache,
    };
  }

  /**
   * 公开入口：为 POI 生成行程条目描述文本（替代条目替换时复用规划引擎的文案口径）。
   * 只依赖 name/tags，searchPois 候选（无 id）与完整 RawPOI 均可传入。
   */
  describePoi(
    poi: Pick<RawPOI, 'name'> & Partial<Pick<RawPOI, 'tags' | 'rating' | 'address'>>,
    type: 'attraction' | 'hotel' | 'restaurant',
  ): string {
    return this.generateDescription(poi, type);
  }

  /**
   * 公开入口：编辑后对该天局部重排（替换/新增/删除条目后时间轴修复）。
   *
   * 从 fromItemIndex 起按条目新坐标重算交通腿（复用 transportLeg：OSRM 优先 + 24h
   * 缓存，未涉及编辑点的腿全部缓存命中）并顺序重排 startTime，修掉「替换后坐标变了
   * 但时间还是旧的」的错位；重排复用编排期的口径——餐厅按午/晚餐时段锚定，景点受
   * 当天预算（DAY_END_MIN）口径约束：编辑路径不丢弃条目，只保证时间轴自洽，
   * 超预算信息通过返回值 dayEndMin 透出，由调用方决定是否提示用户。
   *
   * keepFirstStartTime=true 时保留 fromItemIndex 条目的原 startTime 作为锚点
   * （HTTP 面板新增条目显式指定时间时使用），其余场景一律按新坐标顺推。
   */
  async retimeDayAfterEdit<
    T extends {
      type: string;
      startTime: string;
      latitude: number;
      longitude: number;
      visitDuration?: number;
      anchor?: boolean;
      transportFromPrev?: {
        mode: string;
        durationMin: number;
        distanceKm?: number;
        note?: string;
        source?: 'amap' | 'osrm' | 'estimate';
      };
    },
  >(
    items: T[],
    fromItemIndex: number,
    opts?: { keepFirstStartTime?: boolean },
  ): Promise<{ dayEndMin: number }> {
    const parseMin = (hhmm: string): number => {
      // 兼容 "HH:MM" 与 "YYYY-MM-DD HH:MM"（取其中的时刻部分）
      const m = /(\d{1,2}):(\d{2})/.exec(hhmm ?? '');
      if (!m) return 9 * 60;
      return Math.min(23 * 60 + 59, Number(m[1]) * 60 + Number(m[2]));
    };
    const formatTime = (min: number) =>
      `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(Math.round(min % 60)).padStart(2, '0')}`;
    const defaultPrefs: TripPreferences = {
      raw: [], seaside: false, pool: false, activities: false, kids: false, elderly: false,
      pace: 'balanced', activityMix: 'mixed', photoDriven: false, experienceDriven: false,
      sources: {
        seaside: 'default', pool: 'default', activities: 'default', kids: 'default',
        elderly: 'default', pace: 'default', activityMix: 'default',
        budget: 'default', cuisine: 'default', hotelTier: 'default',
        photoDriven: 'default', experienceDriven: 'default',
      },
    };
    const visitOf = (it: T): number =>
      it.type === 'restaurant' ? 75 : it.visitDuration ?? this.inferVisitDuration('attraction', defaultPrefs);
    const setLeg = (it: T, leg: TransportLeg | undefined): void => {
      if (!leg) return;
      it.transportFromPrev = {
        mode: leg.mode,
        durationMin: leg.durationMin,
        ...(leg.distanceKm != null ? { distanceKm: leg.distanceKm } : {}),
        ...(leg.note ? { note: leg.note } : {}),
        ...(leg.source ? { source: leg.source } : {}),
      };
    };

    let clock = 9 * 60;
    let prevPoint: { lat: number; lon: number } | null = null;

    for (let i = 0; i < items.length; i++) {
      const it = items[i]!;

      // 未触及前缀：只推进时钟与位置基点
      if (i < fromItemIndex) {
        clock = Math.max(clock, parseMin(it.startTime) + (it.type === 'hotel' ? 60 : visitOf(it)));
        prevPoint = { lat: it.latitude, lon: it.longitude };
        continue;
      }

      // 酒店条目：保留原时刻（编排期只把酒店放在 08:00 锚点），只重算入腿
      if (it.type === 'hotel') {
        if (prevPoint) {
          setLeg(it, await this.transportLeg(prevPoint.lat, prevPoint.lon, it.latitude, it.longitude));
        }
        clock = Math.max(clock, parseMin(it.startTime) + 60);
        prevPoint = { lat: it.latitude, lon: it.longitude };
        continue;
      }

      const leg = prevPoint
        ? await this.transportLeg(prevPoint.lat, prevPoint.lon, it.latitude, it.longitude)
        : undefined;

      // 时间锚点条目（it.anchor）：时刻被用户/预订钉住不可动 —— 只重算交通腿，
      // 时钟对齐到锚点时刻后顺推（设计稿「随时重排，时间锚点不动」的服务端语义）
      if (it.anchor) {
        setLeg(it, leg);
        clock = Math.max(clock, parseMin(it.startTime)) + visitOf(it);
        prevPoint = { lat: it.latitude, lon: it.longitude };
        continue;
      }

      // 显式锚点：保留该条目原 startTime，只重算其交通腿，之后按此时钟顺推
      if (opts?.keepFirstStartTime && i === fromItemIndex) {
        it.startTime = it.startTime || formatTime(clock);
        setLeg(it, leg);
        clock = parseMin(it.startTime) + visitOf(it);
        prevPoint = { lat: it.latitude, lon: it.longitude };
        continue;
      }

      if (it.type === 'restaurant') {
        // 午/晚餐锚定（与编排期一致）：原 startTime 在 15 点前视为午餐。
        // 窗口只往后推：到达时刻晚于窗口上限就按到达吃，不把人拽回 13:00。
        const arrival = clock + (leg?.durationMin ?? 0);
        const lunch = parseMin(it.startTime) < 15 * 60;
        const mealTime = lunch
          ? Math.max(arrival, 11 * 60)
          : Math.max(arrival, 17.5 * 60);
        it.startTime = formatTime(mealTime);
        setLeg(it, leg);
        clock = mealTime + 75;
      } else {
        const arrival = clock + (leg?.durationMin ?? 0);
        it.startTime = formatTime(arrival);
        setLeg(it, leg);
        clock = arrival + visitOf(it);
      }
      prevPoint = { lat: it.latitude, lon: it.longitude };
    }

    return { dayEndMin: clock };
  }

  /**
   * 公开入口：按类型+坐标找「同类替代 POI」（行程面板「提意见换一个」）。
   * 复用现有 POI 源周边搜索（以条目坐标为圆心，不做地理编码）：
   * 排除同名 POI → 按 comment 关键词粗略加权（命中名称/标签越多越靠前）→
   * 关键词全不命中时自然回退「距离最近」→ 取排序后第一个。
   * 找不到候选（网络失败/无结果）返回 null，由调用方决定 404 语义。
   */
  async findAlternativePoi(
    type: 'attraction' | 'hotel' | 'restaurant',
    latitude: number,
    longitude: number,
    excludeName: string,
    comment?: string,
  ): Promise<RawPOI | null> {
    const center: Coordinates = { latitude, longitude };
    let candidates: RawPOI[] = [];
    try {
      if (type === 'hotel') candidates = await this.searchHotels(center, '');
      else if (type === 'restaurant') candidates = await this.searchRestaurants(center, '');
      else candidates = await this.searchAttractions(center, '');
    } catch (err) {
      console.warn(`[PlanningService] 替代 POI 搜索失败(${type}):`, err instanceof Error ? err.message : String(err));
      return null;
    }
    const exclude = excludeName.trim().toLowerCase();
    const pool = candidates.filter(p => p.name && p.name.trim().toLowerCase() !== exclude);
    if (pool.length === 0) return null;

    // comment 关键词粗略分词（保留 ≥2 字符 token），命中名称/标签加分
    const keywords = (comment ?? '')
      .split(/[\s，。！？、,.!?;；:：()（）[\]【】]+/)
      .map(t => t.trim().toLowerCase())
      .filter(t => t.length >= 2);
    const scored = pool.map(poi => {
      const hay = `${poi.name} ${(poi.tags || []).join(' ')}`.toLowerCase();
      let score = keywords.reduce((acc, kw) => (hay.includes(kw) ? acc + 100 : acc), 0);
      score -= this.haversineKm(latitude, longitude, poi.latitude, poi.longitude);
      return { poi, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored[0]?.poi ?? null;
  }

  /**
   * 公开入口：搜索目的地指定类型 POI（行程面板「单项编辑器」备选搜索）。
   * 走 searchDestination 的缓存/实时网络全链路，可按关键词粗滤名称/标签，
   * 逐条用 PricingService 报价生成 priceInfo，最多返回 limit 条。
   */
  async searchPois(
    destination: string,
    type: 'attraction' | 'hotel' | 'restaurant',
    keyword?: string,
    limit: number = 8,
  ): Promise<Array<{
    name: string;
    type: 'attraction' | 'hotel' | 'restaurant';
    latitude: number;
    longitude: number;
    address: string;
    priceInfo: string;
    tags: string[];
    /** 3D 高斯溅射（3DGS）沉浸式实景素材 URL（缓存 POI 带有时透传） */
    splatUrl?: string;
  }>> {
    const result = await this.searchDestination(destination, type);
    const bucket = type === 'hotel' ? result.hotels : type === 'restaurant' ? result.restaurants : result.attractions;
    const kw = keyword?.trim().toLowerCase() ?? '';
    const matched = kw
      ? bucket.filter(p => `${p.name} ${(p.tags || []).join(' ')}`.toLowerCase().includes(kw))
      : bucket;
    const pricingCtx: PricingContext = { destination, preferences: {} };
    return matched.slice(0, Math.max(1, limit)).map(p => {
      const quote = type === 'hotel'
        ? pricingService.quoteHotel(p.name, p.tags || [], pricingCtx)
        : type === 'attraction'
          ? pricingService.quoteAttraction(p.name, p.tags || [], pricingCtx)
          : pricingService.quoteRestaurant(p.name, p.tags || [], pricingCtx);
      return {
        name: p.name,
        type,
        latitude: p.latitude,
        longitude: p.longitude,
        address: p.address,
        priceInfo: formatQuotePriceInfo(quote),
        tags: p.tags || [],
        ...(p.splatUrl ? { splatUrl: p.splatUrl } : {}),
      };
    });
  }

  /**
   * Skill 只读入口：获取目的地实用信息（签证/货币/最佳季节/通信等），无匹配时返回默认。 */
  async getDestinationInfo(destName: string): Promise<TravelInfo> {
    return this.extractTravelInfo(destName);
  }

  /**
   * Skill 只读入口：计算两点间交通（模式/时长/距离）。
   * from/to 支持 "纬度,经度" 或 "地名"（自动地理编码）。
   */
  async computeRoute(from: string | Coordinates, to: string | Coordinates): Promise<{
    mode: string;
    durationMin: number;
    distanceKm: number;
    note?: string;
  }> {
    const resolve = async (p: string | Coordinates): Promise<Coordinates> => {
      if (typeof p !== 'string') return p;
      const trimmed = p.trim();
      const parts = trimmed.split(',').map(s => Number(s.trim()));
      if (parts.length === 2 && !Number.isNaN(parts[0]) && !Number.isNaN(parts[1])) {
        return { latitude: parts[0], longitude: parts[1] };
      }
      const geo = await this.geocode(trimmed);
      return geo.center;
    };
    const [fromC, toC] = await Promise.all([resolve(from), resolve(to)]);

    // 国内首选高德真实路网（含实时路况），其次 OSRM（免费、无需 key），
    // 都拿不到才允许直线估算（估价腿，展示侧要印「约」）
    const viaAmap = await this.amapTransport(
      fromC.latitude, fromC.longitude, toC.latitude, toC.longitude,
    );
    if (viaAmap) {
      console.log(`[PlanningService] 高德路网路线: ${viaAmap.distanceKm.toFixed(1)}km / ${viaAmap.durationMin}min`);
      return viaAmap;
    }
    const viaOSRM = await this.osrmRoute(
      fromC.latitude, fromC.longitude, toC.latitude, toC.longitude,
    );
    if (viaOSRM) {
      console.log(`[PlanningService] OSRM 路网路线: ${viaOSRM.distanceKm.toFixed(1)}km / ${viaOSRM.durationMin}min`);
      return viaOSRM;
    }
    return this.computeTransport(fromC.latitude, fromC.longitude, toC.latitude, toC.longitude);
  }

  /**
   * OSRM 开放路由服务：返回两点间真实路网（驾车优先）的耗时/距离。
   * - 服务器地址可用 env TRAVEL_ROUTE_API_BASE 覆盖（默认公共 demo 节点）
   * - 任何失败（网络/超时/无路由）返回 null，由调用方降级到 haversine 估算
   */
  private async osrmRoute(
    fromLat: number, fromLon: number, toLat: number, toLon: number,
  ): Promise<TransportLeg | null> {
    try {
      const base = (process.env.TRAVEL_ROUTE_API_BASE || 'https://router.project-osrm.org').replace(/\/+$/, '');
      const url =
        `${base}/route/v1/driving/${fromLon},${fromLat};${toLon},${toLat}` +
        `?overview=false&alternatives=false&steps=false`;

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      let res: Response;
      try {
        res = await fetch(url, { signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) return null;
      const data = await res.json() as {
        code?: string;
        routes?: Array<{ distance?: number; duration?: number }>;
      };
      const route = data?.routes?.[0];
      if (data?.code !== 'Ok' || !route) return null;

      const km = (route.distance ?? 0) / 1000;
      if (!(km > 0)) return null;
      const durationMin = Math.max(1, Math.round((route.duration ?? 0) / 60));
      // 按真实距离分档推断交通方式（与 haversine 估算的口径一致）
      const mode = km < 1 ? '步行' : km < 5 ? '打车/Grab' : km < 30 ? '包车/网约车' : '城际交通';
      return { mode, durationMin, distanceKm: km, source: 'osrm' as const, note: km < 1 ? '短距离' : undefined };
    } catch {
      return null; // 网络/超时/解析失败 → 上层降级
    }
  }

  /** Skill 只读入口：健康自检（缓存数据量 + 内置知识覆盖） */
  async healthCheck(): Promise<{
    cachedDestinations: number;
    poiCacheStats: { memoryEntries: number; fileEntries: number };
  }> {
    const stats = poiCache.getStats();
    return {
      cachedDestinations: poiCache.listCachedDestinations().length,
      poiCacheStats: { memoryEntries: stats.memoryEntries, fileEntries: stats.fileEntries },
    };
  }

  /**
   * 将 agent 返回的 itinerary 转换为 PlanningResult
   * - 已是 PlanningResult 格式（含 id/days/destination）→ 直接用
   * - LLM 输出格式（含 days）→ 包装为 PlanningResult（补齐缺失字段）
   * - 其他/空 → 返回 null 触发降级
   */
  private toPlanningResult(
    itinerary: unknown,
    request: PlanningRequest,
  ): PlanningResult | null {
    if (!itinerary || typeof itinerary !== 'object') return null;
    const obj = itinerary as Record<string, unknown>;

    // 已是 PlanningResult 格式
    if ('id' in obj && 'days' in obj && 'destination' in obj) {
      return itinerary as PlanningResult;
    }

    // LLM 输出格式 { days: [...] } → 包装
    if ('days' in obj && Array.isArray(obj.days)) {
      const destName = request.destination || extractDestination(request.input, request.destination);
      const startDate = localTodayISO();
      return {
        id: `plan-agent-${Date.now()}`,
        title: request.input.slice(0, 50),
        description: request.input,
        startDate,
        endDate: startDate,
        destination: destName,
        center: { latitude: 0, longitude: 0 },
        days: obj.days as PlannedDay[],
        pois: [],
        preferences: extractPreferences(request.input, request.preferences, destName),
        travelInfo: this.extractTravelInfo(destName),
        fromCache: false,
      };
    }

    return null;
  }

  /**
   * 把静态基价报价替换成实时价（飞猪门票/房价、高德餐饮人均、飞猪往返大交通）。
   * 查不到的条目写 pending 占位，由汇总层剔除并在卡面标「待核价」。
   */
  private async _applyLivePricing(
    days: PlannedDay[],
    opts: {
      destination: string;
      startDate: string;
      endDate: string;
      ctx: PricingContext;
      data: CacheEntry['data'];
      origin?: string;
      /** 出发地所在省级行政区：无直飞时据此选转机枢纽（省会优先） */
      originRegion?: string;
      /** 预订选择卡用户选定的往返大交通（有实价时预算直接用，不再现查） */
      selectedTransport?: {
        mode: 'flight' | 'train';
        amount: number;
        label: string;
        note?: string;
        viaHub?: string;
      };
    },
  ): Promise<{
    pending: number;
    marketHotels: number;
    transport: { amount: number; label: string; note: string; viaHub?: string } | null;
  }> {
    const { destination, startDate, endDate, ctx, data } = opts;
    const nights = Math.max(1, days.length - 1);
    const checkOut = addDaysISO(startDate, nights);

    const poiByName = new Map<string, RawPOI>();
    const poiById = new Map<string, RawPOI>();
    for (const p of [...data.attractions, ...data.hotels, ...data.restaurants]) {
      poiByName.set(p.name, p);
      poiById.set(p.id, p);
    }

    const hotelNames = new Set<string>();
    const attractionNames = new Set<string>();
    for (const day of days) {
      for (const it of day.items) {
        if (it.type === 'hotel') hotelNames.add(it.name);
        else if (it.type === 'attraction') attractionNames.add(it.name);
      }
    }

    const attractionPrices = new Map<
      string,
      Awaited<ReturnType<typeof lookupAttractionPrice>>
    >();
    const hotelPrices = new Map<string, Awaited<ReturnType<typeof lookupHotelPrice>>>();
    const attractionList = [...attractionNames].slice(0, 12);
    const hotelList = [...hotelNames].slice(0, 4);

    // 逐关键字门票查询可能被飞猪风控整体 403（城市榜检索不受影响）。失败时
    // 回落到同一份城市热门榜里已带的实时票价，避免整趟门票全部「待核价」。
    const hotListPromise = attractionList.length
      ? lookupFlyaiHotAttractions(destination, 12).catch(() => [])
      : Promise.resolve([] as Awaited<ReturnType<typeof lookupFlyaiHotAttractions>>);

    // 往返大交通实价与门票/房价池并发（互不依赖）：串行等是冷启动耗时大头之一
    const transportPromise: Promise<{ amount: number; label: string; note: string; viaHub?: string } | null> =
      opts.selectedTransport
        ? // 预订卡用户已选定班次：预算直接用所选实价，不再现查（label 已含车次/航班号）
          Promise.resolve({
            amount: opts.selectedTransport.amount,
            label: opts.selectedTransport.label,
            note: opts.selectedTransport.note ?? '',
            ...(opts.selectedTransport.viaHub ? { viaHub: opts.selectedTransport.viaHub } : {}),
          })
        : opts.origin
          ? lookupTransportPrice({
              origin: opts.origin,
              originRegion: opts.originRegion,
              destination,
              startDate,
              endDate,
            })
              .then((t) => (t ? { amount: t.amount, label: t.label, note: t.note, ...(t.viaHub ? { viaHub: t.viaHub } : {}) } : null))
              .catch(() => null)
          : Promise.resolve(null);

    const tasks: Array<() => Promise<void>> = [
      ...attractionList.map((name) => async () => {
        const live = await lookupAttractionPrice(name, destination);
        attractionPrices.set(name, live);
        // 官图种子（curated 级）后台入库：本轮装配已过，下一轮规划/详情页直接吃本地资产
        if (live.mainPic) {
          const poi = poiByName.get(name);
          void travelMediaStore
            .localizeAndAttach(
              'attraction',
              name,
              [live.mainPic],
              poi ? { latitude: poi.latitude, longitude: poi.longitude } : undefined,
              undefined,
              destination,
              'curated',
            )
            .catch(() => undefined);
        }
      }),
      ...hotelList.map((name) => async () => {
        const poi = poiByName.get(name);
        const live = await lookupHotelPrice(name, destination, {
          tier: poi ? this._hotelTierOfPoi(poi) : 'mid',
          checkIn: startDate,
          checkOut,
        });
        hotelPrices.set(name, live);
        if (live?.kind === 'exact' && live.mainPic) {
          void travelMediaStore
            .localizeAndAttach(
              'hotel',
              name,
              [live.mainPic],
              poi ? { latitude: poi.latitude, longitude: poi.longitude } : undefined,
              undefined,
              destination,
              'curated',
            )
            .catch(() => undefined);
        }
      }),
    ];
    let cursor = 0;
    await Promise.all(
      Array.from({ length: Math.min(4, tasks.length) }, async () => {
        while (cursor < tasks.length) await tasks[cursor++]!();
      }),
    );

    // 同一 POI 可能在多天出现，待核价按「类型+名称」去重计数（不重复吓用户）
    const pendingKeys = new Set<string>();
    const hotList = await hotListPromise;
    const normPoi = (s: string) =>
      (s || '').toLowerCase().replace(/[（(][^）)]*[）)]/g, '').replace(/[\s·・.,，。:：\-—_/\\|'"“”‘’]/g, '');
    const hotByName = new Map(hotList.filter((h) => h.price != null).map((h) => [normPoi(h.name), h]));
    const hotPriceOf = (name: string) => {
      const n = normPoi(name);
      if (!n) return null;
      const exact = hotByName.get(n);
      if (exact) return exact;
      for (const [k, h] of hotByName) {
        if ((k.length >= 3 && n.includes(k)) || (n.length >= 3 && k.includes(n))) return h;
      }
      return null;
    };
    let marketHotels = 0;
    for (const day of days) {
      for (const it of day.items) {
        if (it.type === 'hotel') {
          const live = hotelPrices.get(it.name);
          if (live && live.kind === 'exact' && live.amount != null) {
            // 本店实价：可计入合计
            const q = pricingService.quoteLivePrice(live.amount, 'hotel', it.name, ctx, {
              note: '飞猪实时房价，以下单页为准',
            });
            it.priceQuote = q;
            it.priceInfo = this._formatPriceInfo(q);
            it.pricePerNight = q.finalPrice;
            it.rooms = [
              { name: '标准间', pricePerNight: q.finalPrice, capacity: 2, amenities: ['WiFi', '空调', '独立卫浴'], image: '' },
              { name: '豪华房', pricePerNight: Math.round(q.finalPrice * 1.4), capacity: 2, amenities: ['WiFi', '空调', '独立卫浴', '观景窗'], image: '' },
            ];
          } else if (live && live.kind === 'market') {
            // 同城同档中位数不是本店报价：只作参考展示，不进合计。
            // 此前把 reference 当 basis 走 quoteLivePrice，pricePending=false，
            // 非本店价被直接算进 totalCost——预算虚高且无法追溯来源。
            it.priceQuote = pricingService.quotePending('hotel', it.name, ctx, '未取到本店报价，仅同城同档参考');
            it.priceInfo = live.reference != null
              ? `参考 ¥${Math.round(live.reference)}（同城同档中位数，非本店价）`
              : '待核价';
            it.pricePerNight = 0;
            it.rooms = [];
            marketHotels++;
            pendingKeys.add(`hotel:${it.name}`);
          } else {
            it.priceQuote = pricingService.quotePending('hotel', it.name, ctx, '未取到该酒店实时房价，待核价');
            it.priceInfo = '待核价';
            it.pricePerNight = 0;
            pendingKeys.add(`hotel:${it.name}`);
          }
        } else if (it.type === 'attraction') {
          const live = attractionPrices.get(it.name);
          const hot = live?.amount == null ? hotPriceOf(it.name) : null;
          if (live && live.amount != null) {
            const q = pricingService.quoteLivePrice(live.amount, 'attraction', it.name, ctx, {
              note: live.note,
            });
            it.priceQuote = q;
            it.priceInfo = this._formatPriceInfo(q);
            it.ticketPrice = q.finalPrice;
          } else if (hot && hot.price != null) {
            const q = pricingService.quoteLivePrice(hot.price, 'attraction', it.name, ctx, {
              note: hot.price === 0 ? '免费景点' : '飞猪榜单实时票价，以下单页为准',
            });
            it.priceQuote = q;
            it.priceInfo = this._formatPriceInfo(q);
            it.ticketPrice = q.finalPrice;
          } else {
            it.priceQuote = pricingService.quotePending(
              'attraction',
              it.name,
              ctx,
              live?.note ?? '未取到实时票价，待核价',
            );
            it.priceInfo = '待核价';
            it.ticketPrice = 0;
            pendingKeys.add(`attraction:${it.name}`);
          }
        } else if (it.type === 'restaurant') {
          const poi = (it.poiId ? poiById.get(it.poiId) : undefined) ?? poiByName.get(it.name);
          const cost = restaurantCostOf(poi?.raw);
          if (cost != null) {
            const q = pricingService.quoteLivePrice(cost, 'restaurant', it.name, ctx, {
              note: '高德人均消费',
            });
            it.priceQuote = q;
            it.priceInfo = this._formatPriceInfo(q);
            it.avgPrice = q.finalPrice;
            it.priceLevel = q.finalPrice < 50 ? 1 : q.finalPrice < 100 ? 2 : 3;
            it.menuItems = [
              { name: '招牌推荐', price: q.finalPrice, desc: '人均参考', image: '', isSignature: true, tag: '招牌' },
              { name: '经典菜', price: Math.round(q.finalPrice * 0.7), desc: '单点参考', image: '', isSignature: true, tag: '必点' },
            ];
          } else {
            it.priceQuote = pricingService.quotePending('restaurant', it.name, ctx, '未公布人均，待核价');
            it.priceInfo = '待核价';
            it.avgPrice = 0;
            pendingKeys.add(`restaurant:${it.name}`);
          }
        }
      }
    }

    let transport = await transportPromise;

    return { pending: pendingKeys.size, marketHotels, transport };
  }

  /**
   * 汇总整个行程的价格：按 dayCount 折算酒店晚数、聚合景点/餐厅
   */
  private _summarizePricing(
    days: PlannedDay[],
    ctx: import('./pricing-service.js').PricingContext,
    live?: {
      pending: number;
      marketHotels: number;
      transport: { amount: number; label: string; note: string; viaHub?: string } | null;
    },
  ): PlanningResult['pricingSummary'] {
    let totalOriginal = 0, totalFinal = 0;
    let hotelFinal = 0, ticketFinal = 0, foodFinal = 0;
    const warnings: string[] = [];
    const nightCount = Math.max(1, days.length - 1);

    const hotelQuotes: PriceQuote[] = [];
    const attractionQuotes: PriceQuote[] = [];
    const restaurantQuotes: PriceQuote[] = [];
    const pendingQuoteKeys = new Set<string>();

    days.forEach(day => {
      (day.items || []).forEach(it => {
        const quote = it.priceQuote;
        if (!quote) return;
        // 待核价不计入合计（金额不可信，宁可少算也不虚报）；同一 POI 多天出现只计一次
        if (quote.pricePending) {
          pendingQuoteKeys.add(`${it.type}:${it.name}`);
          return;
        }
        if (it.type === 'hotel') {
          // hotel: 价格只算一次（取首次），qty = nightCount
          if (hotelQuotes.length === 0) {
            hotelQuotes.push(quote);
            hotelFinal += quote.finalPrice * nightCount;
            totalOriginal += quote.originalPrice * nightCount;
            totalFinal += quote.finalPrice * nightCount;
          }
        } else if (it.type === 'attraction') {
          attractionQuotes.push(quote);
          ticketFinal += quote.finalPrice;
          totalOriginal += quote.originalPrice;
          totalFinal += quote.finalPrice;
        } else if (it.type === 'restaurant') {
          restaurantQuotes.push(quote);
          foodFinal += quote.finalPrice;
          totalOriginal += quote.originalPrice;
          totalFinal += quote.finalPrice;
        }
      });
    });

    // 大交通（实时往返价，单人）
    if (live?.transport) {
      totalOriginal += live.transport.amount;
      totalFinal += live.transport.amount;
    }

    // 价格模式提示：只要有实时价就是 real-api；全程未取到则如实标 estimated
    const hasLive = [...hotelQuotes, ...attractionQuotes, ...restaurantQuotes].some(
      (q) => q.priceSource === 'api',
    );
    const mode: 'real-api' | 'real-database' | 'estimated' = hasLive
      ? 'real-api'
      : (process.env.PRICING_MODE as 'real-api' | 'real-database' | 'estimated') || 'real-database';
    if (mode === 'estimated') {
      warnings.push('当前为估算价，建议在预订平台核对后再下单');
    } else {
      warnings.push('未取到实时价，以下价格为参考价');
    }
    const pendingTotal = Math.max(live?.pending ?? 0, pendingQuoteKeys.size);
    if (pendingTotal > 0) {
      warnings.push(`${pendingTotal} 个条目未取到实时价，已标「待核价」且不计入合计`);
    }
    if (live?.marketHotels) {
      warnings.push('酒店实时价未命中时按同城同档在售中位数参考，卡面已标注');
    }
    if (live?.transport) {
      warnings.push(`${live.transport.label}已计入合计：${live.transport.note}`);
    }

    // 绑定平台提示
    if (ctx.boundPlatforms && ctx.boundPlatforms.length) {
      const names = ctx.boundPlatforms.map(p => p.displayName).filter(Boolean);
      if (names.length) {
        warnings.push(`已应用绑定平台优惠：${names.join('、')}`);
      }
    } else {
      warnings.push('未绑定任何平台账户，价格为非会员参考价；绑定 Booking/Agoda/携程/美团 等平台可享真实会员优惠');
    }

    return {
      currency: 'CNY',
      totalOriginal,
      totalDiscount: totalOriginal - totalFinal,
      totalFinal,
      memberTier: ctx.memberTier,
      boundPlatforms: ctx.boundPlatforms,
      pricingMode: mode,
      warnings,
      pendingItems: pendingTotal,
      breakdown: { hotel: Math.round(hotelFinal), tickets: Math.round(ticketFinal), food: Math.round(foodFinal) },
      ...(live?.transport ? { transport: live.transport } : {}),
    };
  }


  // ======================== 行程附加实用信息 ========================

  /**
   * 提供目的地实用信息：签证、货币、时区、最佳季节、紧急、禁忌、贴士
   * 用户没问也补
   */
  private extractTravelInfo(destName: string): TravelInfo {
    const info = this.findKnownTravelInfo(destName);
    if (info) return info;
    // 兜底：通用模板
    return {
      destination: destName,
      visa: { required: false, type: '免签', notes: '请以最新使领馆公告为准' },
      currency: { name: '当地货币', code: 'XXX', symbol: '' },
      timezone: { name: '当地时间', offset: 'UTC+0' },
      language: ['当地官方语言'],
      voltage: '220V / 50Hz',
      socket: '双孔欧标（建议带万能转换头）',
      bestSeason: { months: ['全年'], description: '请按当地气候选择合适季节出行' },
      emergency: { police: '110', ambulance: '120', touristHotline: '请查询当地旅游热线', chinaEmbassy: '请查询中国驻当地使馆电话' },
      customs: ['尊重当地风俗', '遵守公共场所秩序'],
      tips: ['建议出发前购买旅游保险', '保留好护照/签证/票据复印件'],
      packing: ['证件/身份证', '充电器与转换插头', '常用药品', '防晒/雨具按季节'],
    };
  }

  private findKnownTravelInfo(destName: string): TravelInfo | null {
    // KnownTravelInfo 为结构类型（visa.type 未收窄为字面量联合），数据文件即 schema 来源
    return knowledgeBase.findKnownTravelInfo(destName) as TravelInfo | null;
  }

  // ======================== 实时搜索 + 缓存写入 ========================

  /**
   * 调用POI搜索API并存入缓存（同 key 并发共享同一个 Promise，防缓存击穿：
   * Nominatim 有 1 req/s 使用政策，并发重复请求容易触发限流拉长所有请求）。
   */
  private async searchAndCache(destName: string, normalizedKey: string, sessionId?: string, dayCount = 3): Promise<CacheEntry> {
    const inFlight = this.inFlightSearches.get(normalizedKey);
    if (inFlight) {
      console.log(`[PlanningService] 并发去重: 复用「${destName}」进行中的搜索请求`);
      return inFlight;
    }
    const task = this.doSearchAndCache(destName, normalizedKey, sessionId, dayCount).finally(() => {
      this.inFlightSearches.delete(normalizedKey);
    });
    this.inFlightSearches.set(normalizedKey, task);
    return task;
  }

  private async doSearchAndCache(destName: string, normalizedKey: string, sessionId?: string, dayCount = 3): Promise<CacheEntry> {
    console.log(`[PlanningService] 正在搜索: ${destName} ...`);

    // Step 1: 地理编码 → 获取中心坐标
    const geoResult = await this.geocode(destName);
    const center = geoResult.center;
    console.log(`[PlanningService] 地理编码成功: [${center.longitude}, ${center.latitude}]`);

    // Step 2: 根据国内外分流选择数据源。
    // 以「中心点是否落在国内」作为国内外主信号（真实国家多边形优先，矩形围栏兜底）。
    // 国外否决（2026-12-10 马尔代夫事故，知识库坐标表退役后由 Wikidata 实时接管）：
    // 高德会把「马尔代夫」地理编码到河北保定同名水库——坐标落在国内多边形内但
    // 目的地明明是国外。用 Wikidata 行政区划 gazetteer（真实源）做否决：命中实体
    // 且所属国家 ≠ 中国 → 强制走国外分支。不再靠关键词表跳过——坐标判定国内的
    // 订单一律查一次真实源否决（动态、不依赖名单）。
    let domestic = isDomesticPoint(center.latitude, center.longitude);
    if (domestic) {
      const gaz = await lookupPlaceByLabel(destName).catch(() => null);
      if (gaz?.countryQid && !isChinaCountryQid(gaz.countryQid)) {
        console.warn(
          `[PlanningService] Wikidata 判定「${destName}」位于境外（${gaz.countryQid}），高德同名地点否决，按国外规划`,
        );
        domestic = false;
      }
    }
    let attractions: RawPOI[], hotels: RawPOI[], restaurants: RawPOI[];

    if (domestic) {
      // ===== 国内：高德地图 POI 搜索（真实源强制，失败诚实报错，无本地兜底）=====
      console.log(`[PlanningService] 检测到国内目的地，使用高德地图API`);
      const amapResult = await this.searchWithAmap(center, destName);
      attractions = amapResult.attractions;
      hotels = amapResult.hotels;
      restaurants = amapResult.restaurants;
    } else {
      // ===== 国外：Wikidata 免 key 全品类（景点/酒店/餐厅）=====
      // 无 FSQ 后 Wikidata 是唯一免 key 的国外实时源；覆盖不均（马尔代夫餐厅
      // 为 0），缺的类目如实为空，不编造。
      console.log(`[PlanningService] 检测到国外目的地，使用 Wikidata 免 key POI 源`);
      const [a, h, r] = await Promise.all([
        this.searchAttractions(center, destName),
        this.searchHotels(center, destName),
        this.searchRestaurants(center, destName),
      ]);
      attractions = a;
      hotels = h;
      restaurants = r;

      // 国内冷门地名（泸沽湖/西江千户苗寨等）会被漏判为国际；Wikidata 无景点时
      // 回落高德（能搜到即按国内处理）。高德只懂国内，若坐标已被同名碰撞污染，
      // 空结果会让下游诚实报错而不是灌进错误数据，可接受。
      if (attractions.length === 0 && AMAP_KEY) {
        console.warn(`[PlanningService] Wikidata 无景点，回落高德搜索（可能是漏判的国内目的地）...`);
        const amapResult = await this.searchWithAmap(center, destName);
        attractions = amapResult.attractions;
        hotels = amapResult.hotels;
        restaurants = amapResult.restaurants;
      }
    }

    // Step 2.4: 类别缺口二次搜索（按行程需求补齐，结果合并）：
    // 首轮 25km 半径对度假海岛/郊区古城常偏浅——酒店餐厅远在半径外，而景点
    // 数量不足会让「第 2 天起无景点可排」。以天数推导需求下限（景点 4/天、
    // 餐厅 2/天、酒店至少 10 家候选），不足的类别放宽到 60km 重查并按名去重合并。
    const needAttractions = Math.min(32, dayCount * 4);
    const needHotels = 10;
    const needRestaurants = Math.min(24, dayCount * 2 + 4);
    if (
      !domestic &&
      (attractions.length < needAttractions ||
        hotels.length < needHotels ||
        restaurants.length < needRestaurants)
    ) {
      const WIDE_RADIUS = 60000;
      const needAttr = attractions.length < needAttractions;
      const needHotel = hotels.length < needHotels;
      const needRest = restaurants.length < needRestaurants;
      console.warn(
        `[PlanningService] 类别缺口(景点${attractions.length}/${needAttractions} 酒店${hotels.length}/${needHotels} ` +
        `餐厅${restaurants.length}/${needRestaurants}，${dayCount}天)，扩大到 ${WIDE_RADIUS / 1000}km 二次搜索...`,
      );
      this.reportProgress(sessionId, 'search', `部分类别结果不足，正在扩大范围重搜…`);
      const [a2, h2, r2] = await Promise.all([
        needAttr ? this.searchAttractions(center, destName, WIDE_RADIUS) : Promise.resolve<RawPOI[]>([]),
        needHotel ? this.searchHotels(center, destName, WIDE_RADIUS) : Promise.resolve<RawPOI[]>([]),
        needRest ? this.searchRestaurants(center, destName, WIDE_RADIUS) : Promise.resolve<RawPOI[]>([]),
      ]);
      // 合并而非替换：首轮结果是精确半径内的更相关结果，二次结果按名去重后追加
      const mergeByName = (base: RawPOI[], extra: RawPOI[]): RawPOI[] => {
        const seen = new Set(base.map(p => (p.name || '').trim().toLowerCase()).filter(Boolean));
        for (const p of extra) {
          const k = (p.name || '').trim().toLowerCase();
          if (!k || seen.has(k)) continue;
          seen.add(k);
          base.push(p);
        }
        return base;
      };
      if (needAttr) attractions = mergeByName(attractions, a2);
      if (needHotel) hotels = mergeByName(hotels, h2);
      if (needRest) restaurants = mergeByName(restaurants, r2);
    }

    console.log(
      `[PlanningService] 搜索完成: 景点${attractions.length} 酒店${hotels.length} 餐厅${restaurants.length}` +
      ` (数据源: ${domestic ? '高德' : 'Wikidata'})`
    );

    // Step 3: 所有实时源都返回空 → 抛错诚实失败（2026-12-10 知识库兜底退役）：
    // 绝不生成本地数据撑起的行程，绝不合成占位。
    if (attractions.length === 0 && hotels.length === 0 && restaurants.length === 0) {
      throw new Error(
        `目的地「${destName}」的实时 POI 搜索无结果（高德/Wikidata 均未命中），已拒绝生成行程；请稍后重试或换个目的地表达`,
      );
    }

    // Step 4: 写入缓存（内存+文件持久化，全局共享）。
    // 「景点+餐厅双空、只有酒店」的残缺结果不缓存：这正是 2026-10-11
    // 「新疆行程只有酒店」事故的污染源，7 天 TTL 内该目的地的行程一直是残缺版。
    const coreCategoriesEmpty = attractions.length === 0 && restaurants.length === 0;
    if (coreCategoriesEmpty) {
      console.warn(`[PlanningService] 跳过 POI 缓存写入（核心类别（景点+餐厅）全空，防残缺结果污染）`);
      return {
        destination: destName,
        queryKey: normalizedKey,
        data: { attractions, hotels, restaurants },
        center,
        createdAt: new Date().toISOString(),
        lastAccessedAt: new Date().toISOString(),
        accessCount: 0,
      };
    }
    // set 第一参数是目的地原文（内部自会 normalize）；传 normalizedKey 会把
    // hex 串当目的地再 hash 一遍，刷新结果落进永远读不到的双重 key 下，
    // 表现为「后台刷新成功但下次请求仍用陈旧坏缓存」。
    const entry = poiCache.set(destName, { attractions, hotels, restaurants }, center);

    return entry;
  }

  /**
   * 真实数据保证（2026-12-10 知识库 POI 兜底退役）：实时源失败即诚实失败，
   * 绝不回退到本地地点表撑行程、绝不合成占位。
   */

  // ======================== OpenStreetMap API 调用 ========================

  /**
   * 高德 POI 权威地标查询（2026-12-09）。
   *
   * 高德 geocode 对「外滩」这类地标会命中同名村庄（实测：惠州市惠城区外滩村），
   * 而 place/text 的排序结果里第一名就是上海黄浦区的外滩（风景名胜）。
   * 只有「名称完全一致 + 类型属于风景名胜/旅游景点/博物馆」才采信，
   * 避免把「上海虹桥站」这类同名交通设施当成城市中心。
   */
  private async lookupAmapLandmark(
    query: string,
  ): Promise<{ center: Coordinates; displayName: string; city?: string } | null> {
    if (!AMAP_KEY) return null;
    const name = stripDestinationSuffix(query);
    // 高德只覆盖国内；纯外文地名直接跳过，省一次请求
    if (!name || !/[\u4e00-\u9fa5]/.test(name)) return null;
    try {
      const url = `${AMAP_POI_BASE}?key=${AMAP_KEY}` +
        `&keywords=${encodeURIComponent(name)}&offset=10&page=1&extensions=base`;
      const res = await amapThrottledFetch(url);
      if (!res.ok) return null;
      const j = (await res.json()) as {
        status?: string;
        pois?: Array<{
          name?: string;
          location?: string;
          type?: string;
          cityname?: string;
          adname?: string;
        }>;
      };
      if (j.status !== '1' || !Array.isArray(j.pois)) return null;
      // 只在地标类候选里挑（风景名胜/旅游景点/博物馆）：同名村庄、住宅区、
      // 「外滩新村」这类绝不能当成城市锚点。
      const landmarks = j.pois.filter((p) => isLandmarkPoiType(p.type));
      const picked = pickBestPlaceCandidate(name, landmarks);
      if (!picked) return null;
      const hit = picked.candidate;
      const [lng, lat] = (hit.location ?? '').split(',').map(Number);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
      // 高德坐标 GCJ-02 → 内部统一 WGS-84
      const wgs = gcj02ToWgs84(lat, lng);
      const displayName = `${hit.cityname ?? ''}${hit.adname ?? ''}${hit.name ?? name}`;
      console.log(
        `[Geocode] 高德地标权威命中: ${displayName} [${lng},${lat}] → WGS[${wgs.longitude.toFixed(6)},${wgs.latitude.toFixed(6)}]`,
      );
      return {
        center: { latitude: wgs.latitude, longitude: wgs.longitude },
        displayName,
        city: hit.cityname,
      };
    } catch {
      return null;
    }
  }

  /** 中心点逆地理 → 真实城市名（高德 city 参数用，避免拿地标名当城市名） */
  private async reverseGeocodeCity(center: Coordinates): Promise<string | null> {
    if (!AMAP_KEY) return null;
    try {
      // 内部坐标是 WGS-84；高德 regeo 只认 GCJ-02
      const gcj = wgs84ToGcj02(center.latitude, center.longitude);
      const url = `https://restapi.amap.com/v3/geocode/regeo?key=${AMAP_KEY}` +
        `&location=${gcj.longitude},${gcj.latitude}&extensions=base`;
      const res = await fetch(url, { signal: AbortSignal.timeout(6000) });
      const j = (await res.json()) as {
        status?: string;
        regeocode?: { addressComponent?: { city?: unknown; province?: unknown } };
      };
      if (j.status !== '1' || !j.regeocode) return null;
      const comp = j.regeocode.addressComponent ?? {};
      const pick = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
      return pick(comp.city) || pick(comp.province) || null;
    } catch {
      return null;
    }
  }

  /**
   * 高德检索的 city 参数（关键）：必须是高德认识的城市名。
   * 旧实现直接把「外滩/外滩附近」当 city 传，高德判为无效城市后**忽略限定**
   * 返回全国 POI（实测第一条是丽江酒店），整份行程因此排到完全无关的城市。
   */
  private async resolveAmapCity(destName: string, center: Coordinates): Promise<string> {
    const cleaned = stripDestinationSuffix(destName) || destName.trim();
    // 省/自治区/自治州：用户要的就是整片区域，保留原行政区名作为 city
    if (isAdminRegionName(cleaned)) return this.extractCityName(cleaned);
    // 城市/地标：用中心点逆地理拿真实城市名；拿不到再退回字符串推断
    const city = await this.reverseGeocodeCity(center);
    return city || this.extractCityName(cleaned);
  }

  /**
   * 城市中心坐标（WGS-84）。用于判断「中心点离它所属城市有多远」：
   *   - 近（<40km）→ 城市游：按城市检索，返回全城地标；
   *   - 远（如泸沽湖距丽江市区 ~100km）→ 远郊景区游：按中心周边检索，
   *     否则按城市检索会把「丽江古城/玉龙雪山」当成泸沽湖的行程。
   * 失败返回 null（调用方按城市游处理，保持既有行为）。
   */
  private async geocodeCityCenter(cityName: string): Promise<Coordinates | null> {
    const key = cityName.trim();
    if (!key) return null;
    const cached = this.cityCenterCache.get(key);
    if (cached) return cached;
    if (!AMAP_KEY) return null;
    try {
      const url = `https://restapi.amap.com/v3/geocode/geo?key=${AMAP_KEY}` +
        `&address=${encodeURIComponent(key)}`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const j = (await res.json()) as {
        status?: string;
        geocodes?: Array<{ location?: string; level?: string }>;
      };
      const loc = j.geocodes?.[0]?.location;
      if (j.status !== '1' || !loc || !loc.includes(',')) return null;
      const [lng, lat] = loc.split(',').map(Number);
      if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
      const wgs = gcj02ToWgs84(lat, lng);
      const center = { latitude: wgs.latitude, longitude: wgs.longitude };
      this.cityCenterCache.set(key, center);
      return center;
    } catch {
      return null;
    }
  }

  /**
   * Nominatim 地理编码：地名 → 经纬度
   */
  private async geocode(query: string): Promise<{ center: Coordinates; displayName: string; amap?: boolean; countryQid?: string }> {
    // 「外滩附近」这类带范围的写法先剥后缀，否则会被整串当成地名/城市名
    const cleanQuery = stripDestinationSuffix(query) || query;
    // 0. Wikidata gazetteer 实时优先（2026-12-10 本地坐标表退役）：行政区划实体
    //    的中心坐标由 QLever 实时给出并带 6h 缓存，与本地表同级的可信度且不依赖
    //    人工维护。「巴厘岛」类同名碰撞由 gazetteer 的行政级别打分 + 下游
    //    verifyGeocodedCenter 拦截。

    // 0.5 通用地名解析：QLever 的 Wikidata 标签索引（中/英 + 行政后缀变体）。
    // 坐标表只是缓存，不再靠人工扩充来保证国外地名正确。明确属于国外的地名
    // 直接采用 QLever 坐标，绝不再让高德按同名国内地点抢答（2026-12-10
    // 「马尔代夫 → 河北王快水库」事故）。QLever 不可达时静默走原链路。
    const gaz = await lookupPlaceByLabel(cleanQuery);
    if (gaz?.countryQid && !isChinaCountryQid(gaz.countryQid)) {
      console.log(
        `[Geocode] QLever 地名命中: ${cleanQuery} → ${gaz.countryQid} ` +
        `[${gaz.center.longitude}, ${gaz.center.latitude}]`,
      );
      return { center: gaz.center, displayName: cleanQuery, countryQid: gaz.countryQid };
    }

    // 高德地理编码其次（有 key 时）：国内网络下 Nominatim/Photon 都不稳，
    // 冷门目的地（泸沽湖等，不在坐标表内）曾因 geocode 失败整城检索失败
    // （2026-10-25 实测）。高德返回 GCJ-02，出边界即转 WGS-84，保证中心与
    // POI/地图/算路同为 WGS-84。
    // 注意高德只懂国内：其结果落在国内属预期（含漏判为国外的国内冷门地名），
    // 真国外目的地由上方坐标表兜住，不在此分支。
    if (AMAP_KEY) {
      try {
        // 2026-12-09 事故修复：「外滩」经高德 geocode 返回惠州惠城区的同名村庄
        // （level=村庄），用它做中心后 POI 检索整城跑偏。地标类地名先问高德
        // 自己的 POI 搜索：存在同名风景名胜且与 geocode 结果相距 >25km 时，
        // 以 POI 坐标为准（「外滩」→ 上海黄浦区外滩）。
        const landmark = await this.lookupAmapLandmark(cleanQuery);
        const url = `https://restapi.amap.com/v3/geocode/geo?key=${AMAP_KEY}&address=${encodeURIComponent(cleanQuery)}`;
        const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
        const j = await res.json() as { status?: string; geocodes?: Array<{ location?: string; formatted_address?: string }> };
        const loc = j.geocodes?.[0]?.location;
        if (j.status === '1' && loc && loc.includes(',')) {
          const [lng, lat] = loc.split(',').map(Number);
          if (Number.isFinite(lat) && Number.isFinite(lng)) {
            const wgs = gcj02ToWgs84(lat, lng);
            if (
              landmark &&
              this.haversineKm(
                wgs.latitude,
                wgs.longitude,
                landmark.center.latitude,
                landmark.center.longitude,
              ) > 25
            ) {
              console.warn(
                `[Geocode] 「${cleanQuery}」geocode=${lat.toFixed(4)},${lng.toFixed(4)} 与同名地标` +
                `（${landmark.displayName}）相距过远，采用高德 POI 权威坐标`,
              );
              return { ...landmark, amap: true, countryQid: gaz?.countryQid };
            }
            const amapCenter = { latitude: wgs.latitude, longitude: wgs.longitude };
            // QLever 已给出国内坐标时，高德若偏出 300km 视为同名误命中，改用 QLever
            if (gaz) {
              const driftKm = this.haversineKm(
                amapCenter.latitude,
                amapCenter.longitude,
                gaz.center.latitude,
                gaz.center.longitude,
              );
              if (driftKm > 300) {
                console.warn(
                  `[Geocode] 「${cleanQuery}」高德与 QLever 相距 ${driftKm.toFixed(0)}km，采用 QLever 坐标`,
                );
                return { center: gaz.center, displayName: cleanQuery, countryQid: gaz.countryQid };
              }
            }
            return {
              center: amapCenter,
              displayName: j.geocodes?.[0]?.formatted_address ?? cleanQuery,
              amap: true,
              countryQid: gaz?.countryQid,
            };
          }
        }
        if (landmark) return { ...landmark, amap: true, countryQid: gaz?.countryQid };
      } catch (e) {
        console.warn('[Geocode] 高德地理编码失败(' + cleanQuery + '):', e instanceof Error ? e.message : String(e));
      }
    }
    // 高德不可用/无结果时，QLever 已解析出的国内坐标就是最可靠的锚点
    if (gaz) {
      return { center: gaz.center, displayName: cleanQuery, countryQid: gaz.countryQid };
    }

    const url = `${OSM_NOMINATIM_BASE}?` +
      `q=${encodeURIComponent(cleanQuery)}&format=json&limit=3&addressdetails=1&accept-language=zh`;

    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(GEOCODE_REQUEST_TIMEOUT_MS),
      });

      const data = await res.json() as Array<Record<string, unknown>>;

      if (data && data.length > 0) {
        // 多候选择优：歧义地名（如「大理」可能命中乡镇/小区）取第一个会定错位。
        // 优先行政中心类结果（city/town/municipality），同类中取 importance 最高者。
        const item = pickBestNominatim(data, cleanQuery);
        if (item) {
          const lat = parseFloat(String(item.lat));
          const lon = parseFloat(String(item.lon));

          // 2026-11-13 脏数据防线：Nominatim/Photon 的首个命中**必须自证**。
          // 实测事故：「贵州兴义」经 Nominatim 拿到 (25.2613404, 104.8558378)，
          // 该点实际落在兴义市**清水河镇**（距市中心 19.3km），却被当作城市中心
          // 永久写进 POI 缓存 → 一切基于它的距离计算全错（用户实测「离九华苑
          // 20 多公里」，真实值 0.16km）。
          // 这里用高德逆地理反查该坐标：地址里必须出现查询名里的地名片段，
          // 否则判定为「撞名/脏数据」，拒绝这个坐标。
          const verified = await this.verifyGeocodedCenter(lat, lon, cleanQuery);
          const drift = await this.verifyCenterAgainstAmap(lat, lon, cleanQuery);
          if (!verified.ok || !drift.ok) {
            console.warn(
              `[OSM] 地理编码结果未通过校验(${query} → ${lat},${lon}: ` +
                `${verified.reason}${drift.ok ? "" : " / " + drift.reason})，丢弃该坐标`,
            );
          } else {
            return {
              center: { latitude: lat, longitude: lon },
              displayName: String(item.display_name ?? '') || query,
            };
          }
        }
      }

      throw new Error('未找到地理位置');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[OSM] 地理编码失败(${query}):`, msg);
      // 备用 geocoder（2026-12-10 知识库坐标兜底退役）：冷门地名走 Photon
      const photon = await this.geocodeByPhoton(cleanQuery);
      if (photon) {
        const verified = await this.verifyGeocodedCenter(
          photon.center.latitude,
          photon.center.longitude,
          cleanQuery,
        );
        const drift = await this.verifyCenterAgainstAmap(
          photon.center.latitude,
          photon.center.longitude,
          cleanQuery,
        );
        if (verified.ok && drift.ok) {
          console.log(`[OSM] Photon 备用命中: ${photon.displayName} [${photon.center.longitude}, ${photon.center.latitude}]`);
          return photon;
        }
        console.warn(
          `[OSM] Photon 结果未通过校验(${query} → ${photon.center.latitude},${photon.center.longitude}: ` +
            `${verified.reason}${drift.ok ? "" : " / " + drift.reason})，丢弃该坐标`,
        );
      }
      // 诚实失败：绝不返回猜测坐标。历史版本兜底到「中国中心」——那会让整个行程
      // 建在错误的坐标上（假数据），现已改为向上抛错由调用方明确告知用户。
      throw new Error(`无法定位目的地「${query}」（地理编码服务不可用或地名无法识别）`);
    }
  }

  /**
   * 地理编码结果的地名自证（2026-11-13 新增）。
   *
   * 背景：Nominatim/Photon 的首个命中可能是「撞名」的脏数据——「贵州兴义」曾被
   * 解析到兴义市清水河镇（距市中心 19.3km），该坐标被当作城市中心写进 POI 缓存后，
   * 一切基于它的检索与距离计算全错（实测用户问「离九华苑多远」得到 20+ 公里，
   * 真实值 0.16 公里）。
   *
   * 校验方式：用高德逆地理反查该坐标，检查返回地址里是否出现查询名中的地名片段。
   * 高德是国内权威源，key 缺失时跳过校验（保持既有行为，不因缺 key 阻断功能）。
   *
   * 判定规则：
   *   - 查询名里能提取出长度 ≥2 的中文地名片段 → 地址必须包含其中之一；
   *   - 查询名是纯英文/数字（如 "Kyoto"）→ 无法做中文片段匹配，放行；
   *   - 高德反查失败或无 key → 放行（不因外部服务故障阻断主链路）。
   */
  private async verifyGeocodedCenter(
    lat: number,
    lon: number,
    query: string,
  ): Promise<{ ok: boolean; reason: string }> {
    if (!AMAP_KEY) return { ok: true, reason: "no-amap-key" };
    // 提取查询名里的中文地名片段（去掉省/市/区等行政后缀词后仍留有专名）
    const segments = extractPlaceNameSegments(query);
    if (segments.length === 0) return { ok: true, reason: "no-chinese-segment" };

    try {
      // 候选点（Nominatim/Photon）是 WGS-84，高德 regeo 只认 GCJ-02
      const gcj = wgs84ToGcj02(lat, lon);
      const url = `https://restapi.amap.com/v3/geocode/regeo?key=${AMAP_KEY}` +
        `&location=${gcj.longitude},${gcj.latitude}&extensions=base&output=JSON`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const j = await res.json() as {
        status?: string;
        regeocode?: { formatted_address?: string; addressComponent?: Record<string, unknown> };
      };
      if (j.status !== "1" || !j.regeocode) {
        // 反查失败：无法证伪，放行（外部服务故障不该阻断主链路）
        return { ok: true, reason: "regeo-unavailable" };
      }
      const addr = String(j.regeocode.formatted_address ?? "");
      const comp = j.regeocode.addressComponent ?? {};
      const haystack = [
        addr,
        String(comp.province ?? ""),
        String(comp.city ?? ""),
        String(comp.district ?? ""),
        String(comp.township ?? ""),
      ].join(" ");
      // 按片段长度从长到短匹配：先看完整地名（「贵州兴义」），再看碎片。
      // 顺序很关键 —— 碎片（「州兴义」）在同市不同镇都会命中，没有区分力；
      // 只有完整地名命中才说明坐标落在用户说的那个地方。
      const ordered = [...segments].sort((a, b) => b.length - a.length);
      const hit = ordered.find((seg) => haystack.includes(seg));
      if (!hit) {
        return { ok: false, reason: `地址「${addr || "未知"}」不含查询地名片段` };
      }
      // 命中的是完整地名还是碎片？碎片命中说明只能确认「同一行政区」，
      // 不能确认「同一个地方」——不足以证明坐标正确，放行让上游决定，
      // 但把这个事实如实记进 reason 供排障。
      const isFragment = hit.length < ordered[0]!.length;
      return { ok: true, reason: `matched:${hit}${isFragment ? "(fragment)" : ""}` };
    } catch {
      return { ok: true, reason: "regeo-error" };
    }
  }

  /**
   * 候选中心点与高德权威 geocode 结果的距离一致性校验（2026-11-13）。
   *
   * 这是比「地址含地名片段」强得多的判据：直接拿同一个查询词去问高德
   * 「这个地名在哪」，再量两个坐标的间距。
   *
   * 实测事故：「贵州兴义」经 Nominatim 拿到清水河镇的坐标，与高德 geocode
   * 给出的兴义市中心相距 19.3km —— 远超人能感知的「同一个市」的合理偏差
   * （县级市内部本就可能跨十几公里，故阈值取 8km）。这个距离差正是用户
   * 看到「离九华苑 20 多公里」的根源。
   *
   * 高德不可用时返回 ok（不因外部服务故障阻断主链路）。
   */
  private async verifyCenterAgainstAmap(
    lat: number,
    lon: number,
    query: string,
  ): Promise<{ ok: boolean; reason: string; distanceMeters?: number }> {
    if (!AMAP_KEY) return { ok: true, reason: "no-amap-key" };
    try {
      const url = `https://restapi.amap.com/v3/geocode/geo?key=${AMAP_KEY}` +
        `&address=${encodeURIComponent(query)}&output=JSON`;
      const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
      const j = await res.json() as {
        status?: string;
        geocodes?: Array<{ location?: string; formatted_address?: string }>;
      };
      const loc = j.geocodes?.[0]?.location;
      if (j.status !== "1" || !loc || !loc.includes(",")) {
        return { ok: true, reason: "amap-geocode-unavailable" };
      }
      const [refLng, refLat] = loc.split(",").map(Number);
      if (!Number.isFinite(refLat) || !Number.isFinite(refLng)) {
        return { ok: true, reason: "amap-geocode-parse-failed" };
      }
      // 高德 geocode 返回 GCJ-02；候选点（Nominatim/Photon）是 WGS-84。
      // 统一转成 WGS-84 再比距离，避免把 ~500m 的坐标系偏移误判成地点差异。
      const refWgs = gcj02ToWgs84(refLat, refLng);
      const best = haversineMeters(
        { latitude: lat, longitude: lon },
        { latitude: refWgs.latitude, longitude: refWgs.longitude },
      );
      if (best > CENTER_DRIFT_TOLERANCE_METERS) {
        return {
          ok: false,
          reason: `与高德权威坐标相距 ${Math.round(best)}m（超过 ${CENTER_DRIFT_TOLERANCE_METERS}m 容差）`,
          distanceMeters: Math.round(best),
        };
      }
      return { ok: true, reason: `within-tolerance:${Math.round(best)}m`, distanceMeters: Math.round(best) };
    } catch {
      return { ok: true, reason: "amap-geocode-error" };
    }
  }

  /**
   * Photon 备用地理编码（photon.komoot.io，免费、无需 Key）。
   * 失败返回 null 由调用方继续降级，绝不抛错。
   * 只接受政区/地物级结果（osm_key=place/boundary）：Photon 盲取首个命中会
   * 「按名字撞库」——「巴厘岛」曾定位到宿迁的「巴厘岛假日酒店」
   * （osm_key=tourism，2026-10-25），POI 检索会整城建在错误坐标上。
   */
  private async geocodeByPhoton(query: string): Promise<{ center: Coordinates; displayName: string } | null> {
    try {
      const url = `${PHOTON_GEOCODE_BASE}?q=${encodeURIComponent(query)}&limit=5`;
      const res = await fetch(url, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(PHOTON_REQUEST_TIMEOUT_MS),
      });
      const json = await res.json() as {
        features?: Array<{
          geometry?: { coordinates?: [number, number] };
          properties?: Record<string, unknown>;
        }>;
      };
      const hit = (json.features ?? []).find((f) => {
        const osmKey = f.properties?.osm_key;
        const coords = f.geometry?.coordinates;
        return (
          (osmKey === 'place' || osmKey === 'boundary') &&
          Array.isArray(coords) && Number.isFinite(coords[0]) && Number.isFinite(coords[1])
        );
      });
      if (!hit) return null;
      const coords = hit.geometry!.coordinates!;
      const p = hit.properties ?? {};
      const displayName = [p.name, p.city, p.country].filter((v) => typeof v === 'string' && v).join(', ') || query;
      return { center: { latitude: coords[1]!, longitude: coords[0]! }, displayName };
    } catch {
      return null;
    }
  }

  // ======================== 国际 POI 实时发现（Wikidata 免 key，全品类） ========================

  /**
   * 国际 POI 实时发现：Wikidata 免 key（大陆网络实测可达，见 wikidata-service.ts）。
   * 景点/酒店/餐厅/咖啡都走 P31 类目检索；覆盖不均但都是真实地点（马尔代夫
   * 50km 内 40 家酒店、曼谷 628 家酒店/25 家餐厅），拿不到就如实为空，
   * 全空时上游抛错诚实失败（2026-12-10 知识库兜底退役）。
   */
  private async searchIntlPoi(
    center: Coordinates,
    kind: 'attraction' | 'hotel' | 'restaurant' | 'cafe',
    radius: number,
    limit: number,
  ): Promise<RawPOI[]> {
    const wd = await searchWikidataPois(center, kind, Math.round(radius / 1000), limit);
    const maxLength = kind === 'hotel' ? 60 : kind === 'restaurant' ? 50 : 30;
    return wd.filter(p => isPlausiblePoiName(p.name, { maxLength }));
  }

  /** 国际景点：Wikidata 免 key（30 条覆盖 5 天 × intensive 4 景/天编排上限） */
  private async searchAttractions(center: Coordinates, _cityHint: string, radius = 25000): Promise<RawPOI[]> {
    return this.searchIntlPoi(center, 'attraction', radius, 30);
  }

  /** 国际酒店：Wikidata 免 key（12 条覆盖 5 晚住宿 + 去重余量） */
  private async searchHotels(center: Coordinates, _cityHint: string, radius = 25000): Promise<RawPOI[]> {
    return this.searchIntlPoi(center, 'hotel', radius, 12);
  }

  /** 国际餐厅：Wikidata 免 key（每天午+晚两餐 × 5 天 = 10 餐，20 个留去重余量） */
  private async searchRestaurants(center: Coordinates, _cityHint: string, radius = 20000): Promise<RawPOI[]> {
    return this.searchIntlPoi(center, 'restaurant', radius, 20);
  }

  /** 国际咖啡/茶座：Wikidata 免 key（覆盖很少，拿不到就走酒店/餐厅茶歇兜底） */
  private async searchCafes(center: Coordinates, radius = 15000): Promise<RawPOI[]> {
    return this.searchIntlPoi(center, 'cafe', radius, 10);
  }

  /**
   * 茶歇候选池（国内外分流）：国内走高德咖啡/茶馆（050000 餐饮服务下），
   * 国际走 Wikidata 咖啡类目。规划编排用，不进 POI 主缓存（量小、随行随搜）。
   */
  private async searchCafePool(center: Coordinates, destName: string): Promise<RawPOI[]> {
    try {
      // 坐标即事实：中心点落在国内就走高德，避免用国外源搜出一批无关咖啡馆
      if (isDomesticPoint(center.latitude, center.longitude)) {
        const cityHint = await this.resolveAmapCity(destName, center);
        // 浅池：每天至多 1 次茶歇 × 5 天 = 5，10 个留足余量
        const list = await this.amapSearchPOI('咖啡厅|咖啡馆|茶馆|茶室|甜品', cityHint, 'restaurant', 10, 1, {
          center,
          maxDistanceKm: 60,
        });
        return list.filter(p => isPlausiblePoiName(p.name));
      }
      return await this.searchCafes(center);
    } catch (err) {
      console.warn(`[PlanningService] 茶歇候选池搜索失败（不影响主流程）: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  }


  // ======================== 高德地图 API 调用 ========================

  /**
   * 高德POI关键词搜索（国内目的地使用）
   * 文档: https://lbs.amap.com/api/webservice/guide/api/search
   */
  private async amapSearchPOI(
    keywords: string | undefined,
    city: string,
    poiType: 'attraction' | 'hotel' | 'restaurant',
    limit: number = 10,
    pages: number = 1,
    scope?: { center?: Coordinates; maxDistanceKm?: number },
  ): Promise<RawPOI[]> {
    if (!AMAP_KEY) {
      console.warn('[Amap] 未配置 AMAP_WEB_KEY，跳过高德搜索');
      return [];
    }

    const typeCode = AMAP_POI_TYPES[poiType] || '';
    const collected: Array<{
      id: string;
      name: string;
      location: string; // "lng,lat"（GCJ-02）
      address: string;
      tel?: string;
      type?: string;
      typecode?: string;
      pname?: string;
      cityname?: string;
      adname?: string;
      adcode?: string;
      rating?: string;
      cost?: string;
      /** extensions=all 返回的实拍图（title/url）——规划条目真实照片的第一手来源 */
      photos?: Array<{ title?: string; url?: string }>;
      biz_ext?: { rating?: string; cost?: string };
    }> = [];

    // 分页拉取：单页 25 条上限，多页攒够候选池（多天行程每天 2~4 个景点，
    // 池子不足会导致后面几天无景点可排）。任一页提前耗尽即停。
    for (let page = 1; page <= pages; page++) {
      const params = new URLSearchParams({
        key: AMAP_KEY,
        city,
        types: typeCode,
        output: 'json',
        offset: '25',
        page: String(page),
        citylimit: 'true', // 城市无效时高德会忽略 city 返回全国结果，citylimit 再兜一层
        extensions: 'all', // 深度信息：biz_ext.rating/cost（base 档两者皆缺）；photos 供国内兜底（fetchAmapPoiPhotos 单独取，不随搜索种子）
      });
      // 不传 keywords = 按分类检索：高德按 POI 权重返回城市里的地标级结果
      // （上海顺序实测：外滩→迪士尼→东方明珠）。旧的关键词汤（旅游景点|公园|…）
      // 会让排序被「公园」等通用词带偏，前 25 条全是郊野公园。
      if (keywords) params.set('keywords', keywords);

      const url = `${AMAP_POI_BASE}?${params.toString()}`;
      console.log(`[Amap] 搜索${poiType}: keywords="${keywords || '(按分类)'}", city="${city}", page=${page}`);

      try {
        // 单页请求：走全局节流队列；CUQPS 限流退避后原参重试一次
        const fetchPage = async (): Promise<{ status?: string; info?: string; pois?: typeof collected }> => {
          const res = await amapThrottledFetch(url);
          if (!res.ok) {
            console.warn(`[Amap] HTTP ${res.status}: ${url.slice(0, 80)}`);
            return { status: '0', info: `HTTP_${res.status}` };
          }
          return (await res.json()) as { status?: string; info?: string; pois?: typeof collected };
        };
        let data = await fetchPage();
        if (data.status !== '1' && /CUQPS/i.test(data.info || '')) {
          await new Promise((r) => setTimeout(r, AMAP_CUQPS_BACKOFF_MS));
          data = await fetchPage();
        }

        if (data.status !== '1' || !data.pois || data.pois.length === 0) {
          if (page === 1) console.warn(`[Amap] 无结果或错误: ${data.info || 'unknown'}`);
          break;
        }

        collected.push(...data.pois);
        if (collected.length >= limit) break;
        if (data.pois.length < 25) break; // 末页提前耗尽
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`[Amap] 搜索失败(${keywords}):`, msg);
        break;
      }
    }

    if (collected.length === 0) return [];
    console.log(`[Amap] 找到 ${collected.length} 个${poiType} (共${pages}页)`);

    // limit 同时约束总池深（单页 offset=25 时 push 后才检查翻页，需显式截断）
    const mapped = collected.slice(0, limit).flatMap((poi, idx): RawPOI[] => {
      const parts = (poi.location || ',').split(',').map(Number);
      const lon: number = parts[0] ?? 0;
      const lat: number = parts[1] ?? 0;
      // 无名 POI 直接丢弃（历史版本兜底生成「地点N」占位名——那是编造数据，已移除）
      const name = (poi.name || '').trim();
      if (!name) return [];
      // 坐标系统一（关键）：高德返回 GCJ-02「火星坐标」，直接入库会让国内 POI
      // 在 WGS-84 底图（Carto/Esri/OSM/OSRM）上整体偏移 300~700 米。
      // 入库前统一转 WGS-84，全链路（缓存/行程/地图/算路）单边 WGS-84。
      const wgs = gcj02ToWgs84(lat, lon);
      // 评分优先 biz_ext.rating（all 档才有），base 档的顶层 rating 仅兜底。
      // 两档都没给就是没有——不兜底成 4.0，假评分会流到卡面指标与排序里。
      // 实拍图不随搜索种子（2026-10-15 定调：避免门脸/示意图污染首批卡面），
      // POI 一律无图进装配 → missing → 后台回填：搜索端口 → 国内高德实拍 /
      // 国外 Wikimedia（见 fetchRealImages）。
      const amapRating = poi.biz_ext?.rating
        ? parseFloat(poi.biz_ext.rating)
        : (poi.rating ? parseFloat(poi.rating) : NaN);
      return [{
        id: `amap-${poi.id || idx}`,
        poiId: poi.id,
        name,
        latitude: Number.isFinite(wgs.latitude) ? wgs.latitude : 0,
        longitude: Number.isFinite(wgs.longitude) ? wgs.longitude : 0,
        address: poi.address || `${poi.cityname || ''}${poi.adname || ''}${name}`,
        type: poiType,
        city: poi.cityname || undefined,
        adcode: poi.adcode || undefined,
        source: 'amap' as const,
        rating: Number.isFinite(amapRating) && amapRating > 0 ? amapRating : undefined,
        tags: [
          poi.type || poiType,
          poi.typecode || '',
          poi.pname || '',
          poi.cityname || '',
          poi.adname || '',
        ].filter(Boolean),
        images: [],
        raw: { ...poi, source: 'amap', coordSystem: 'wgs84 (converted from gcj02)' },
      }];
    });

    // 统一落位校验（对所有数据源同口径）：名称可信 + 城市一致 + 距离合理。
    // 这一步是「地点错」的最后一道闸：city 参数失效时高德会返回全国 POI，
    // 名称闸只能滤掉机构名，城市/距离校验才能把跨城结果挡在缓存之外。
    const strictCity = city && !isAdminRegionName(city) ? city : undefined;
    const kept = mapped.filter((poi) => {
      if (!(poi.latitude !== 0 && Number.isFinite(poi.latitude) && Number.isFinite(poi.longitude))) {
        return false;
      }
      // 高德 keywords 检索会带出挂错类目的机构/地名（「河滨公园居委会」实证），统一过名称闸
      if (!isPlausiblePoiName(poi.name)) return false;
      const verdict = validatePoiPlacement(
        { name: poi.name, city: poi.city, latitude: poi.latitude, longitude: poi.longitude },
        {
          city: strictCity,
          center: scope?.center,
          // 有明确城市归属时不做距离淘汰（大城市远郊/海岛也在同城）；
          // 城市字段缺失才用距离兜底识别「city 失效返回全国结果」。
          maxDistanceKm: poi.city ? undefined : scope?.maxDistanceKm,
        },
      );
      if (!verdict.ok) {
        console.warn(`[Amap] 丢弃不可信 POI「${poi.name}」: ${verdict.reason}`);
        return false;
      }
      return true;
    });
    if (kept.length < mapped.length) {
      console.log(`[Amap] 落位校验: ${kept.length}/${mapped.length} 条通过（城市="${city}"）`);
    }
    return kept;
  }

  /**
   * 通过高德API搜索国内目的地的全部POI
   * 浅池编排（2026-10-15 用户定调）：每类 1 页收够编排量即可——聚类/选酒店/
   * 顺路选餐只需一个浅候选池，多拉是浪费。实拍图随 extensions=all 同批返回
   * （photos 仅 URL 数组，payload 极轻），只服务最终入选条目，不二次逐条拉详情
   * （那会在 QPS 节流下多出 15+ 请求、多等 ~5s）。池子有 7 天缓存，冷启动才走网络。
   */
  private async searchWithAmap(center: Coordinates, destName: string): Promise<{
    attractions: RawPOI[];
    hotels: RawPOI[];
    restaurants: RawPOI[];
  }> {
    // city 必须是高德认识的城市名：「外滩」当城市名会失效并返回全国 POI
    const cityHint = await this.resolveAmapCity(destName, center);
    console.log(`[Amap] 检索城市限定: "${cityHint}"（目的地「${destName}」）`);

    // 目的地 vs 城市的距离决定检索半径（通用分流，不针对单个地名）：
    //   外滩/西湖/故宫 离城市中心 <40km → 城市游，按城市取全城地标；
    //   泸沽湖/千户苗寨 离所属市区 >40km → 远郊景区游，按中心周边取，
    //   否则「泸沽湖」会排进丽江古城/玉龙雪山这类 100km 外的城市景点。
    const cityCenter = await this.geocodeCityCenter(cityHint);
    const kmToCity = cityCenter
      ? this.haversineKm(center.latitude, center.longitude, cityCenter.latitude, cityCenter.longitude)
      : 0;
    if (kmToCity > 40) {
      const [a2, h2, r2] = await Promise.all([
        this.amapAroundPOI(center, 'attraction', 25),
        this.amapAroundPOI(center, 'hotel', 12),
        this.amapAroundPOI(center, 'restaurant', 20),
      ]);
      if (a2.length > 0) {
        console.warn(
          `[Amap] 「${destName}」距 ${cityHint} 中心 ${kmToCity.toFixed(0)}km，按远郊景区周边检索` +
          `（景点${a2.length} 酒店${h2.length} 餐厅${r2.length}）`,
        );
        return { attractions: a2, hotels: h2, restaurants: r2 };
      }
      console.warn(`[Amap] 远郊景区周边检索无景点，回落城市检索（${cityHint}）`);
    }

    // 落位校验半径：城市级宽松 200km、省级 800km。只用来挡住「city 失效返回全国
    // 结果」这类量级错误，不干扰同城内远郊/海岛的正常结果。
    const maxDistanceKm = isAdminRegionName(cityHint) ? 800 : 200;
    const scope = { center, maxDistanceKm };

    // 景点按分类取（不传 keywords）：高德按 POI 权重返回城市地标级景点，
    // 比「旅游景点|公园|…」关键词汤更贴近用户预期；分类检索为空才回落关键词。
    const attractionsTask = (async (): Promise<RawPOI[]> => {
      const byType = await this.amapSearchPOI(undefined, cityHint, 'attraction', 25, 1, scope);
      if (byType.length > 0) return byType;
      console.warn('[Amap] 分类景点检索为空，回落关键词检索');
      return this.amapSearchPOI(
        '旅游景点|景点|景区|公园|名胜|古迹|博物馆|古镇|古城|寺庙|海滩|雪山|湖泊',
        cityHint, 'attraction', 25, 1, scope,
      );
    })();

    const [attractions, hotels, restaurants] = await Promise.all([
      attractionsTask,
      // 酒店：主酒店优选（质心距离+评分）12 个候选足够
      this.amapSearchPOI('酒店|宾馆|民宿|客栈|度假村|旅馆', cityHint, 'hotel', 12, 1, scope),
      // 餐厅：每天午+晚两餐 × 5 天 = 10 餐，20 个留去重余量
      this.amapSearchPOI('餐厅|美食|饭店|小吃|火锅|烧烤|咖啡|茶馆|特色菜|当地菜', cityHint, 'restaurant', 20, 1, scope),
    ]);

    // 自然地名（泸沽湖/西江千户苗寨等）extractCityName 推不出有效城市 →
    // 文本搜索 city 参数无效返回空。此时用地理编码坐标做周边搜索（50km，
    // 不需要 city），行程场景本来就以中心周边为半径。
    if (attractions.length === 0 && hotels.length === 0 && restaurants.length === 0) {
      console.warn(`[PlanningService] 文本搜索空（city="${cityHint}" 疑似无效），改坐标周边搜索...`);
      const [a2, h2, r2] = await Promise.all([
        this.amapAroundPOI(center, 'attraction', 25),
        this.amapAroundPOI(center, 'hotel', 12),
        this.amapAroundPOI(center, 'restaurant', 20),
      ]);
      return { attractions: a2, hotels: h2, restaurants: r2 };
    }

    return { attractions, hotels, restaurants };
  }

  /** 高德周边搜索（place/around）：自然地名的行程检索兜底，按中心 50km。
   * 本 key 的 around 接口 type 参数不生效（实测传任何分类码都返回全类），
   * 改用 keywords 搜索 + POI type 字段白名单双重过滤保证分类纯净。 */
  private async amapAroundPOI(
    center: Coordinates,
    type: 'attraction' | 'hotel' | 'restaurant',
    limit: number,
  ): Promise<RawPOI[]> {
    const KW: Record<'attraction' | 'hotel' | 'restaurant', string> = {
      attraction: '景区|风景名胜|公园|景点',
      hotel: '酒店|民宿|客栈|宾馆',
      restaurant: '餐厅|美食|饭店|小吃',
    };
    const TYPE_OK: Record<'attraction' | 'hotel' | 'restaurant', RegExp> = {
      attraction: /风景名胜|公园|观景|景点|古迹|博物馆|植物园|动物园|广场|宗教/,
      hotel: /住宿|酒店|宾馆/,
      restaurant: /餐饮/,
    };
    // 内部中心点是 WGS-84；高德 around 只认 GCJ-02
    const gcjCenter = wgs84ToGcj02(center.latitude, center.longitude);
    const location = `${gcjCenter.longitude},${gcjCenter.latitude}`;
    const url =
      `${AMAP_POI_BASE.replace('/place/text', '/place/around')}?key=${AMAP_KEY}` +
      `&location=${encodeURIComponent(location)}&radius=50000&offset=25` +
      `&page=1&extensions=all&keywords=${encodeURIComponent(KW[type])}`;
    try {
      const res = await amapThrottledFetch(url);
      const j = (await res.json()) as { status?: string; pois?: Array<Record<string, unknown>> };
      if (j.status !== '1' || !Array.isArray(j.pois)) return [];
      // 复用 amapSearchPOI 的行映射（via 构造同款 RawPOI）：字段结构一致
      const rows: RawPOI[] = [];
      j.pois.slice(0, limit).forEach((poi, idx) => {
        const ll = String(poi.location ?? '').split(',');
        const lng = Number(ll[0]);
        const lat = Number(ll[1]);
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) return;
        const wgs = gcj02ToWgs84(lat, lng);
        rows.push({
          id: `amap-${poi.id || `around-${idx}`}`,
          poiId: String(poi.id ?? ''),
          name: String(poi.name ?? ''),
          latitude: wgs.latitude,
          longitude: wgs.longitude,
          address: Array.isArray(poi.address) ? String(poi.address[0] ?? '') : String(poi.address ?? ''),
          type,
          city: typeof poi.cityname === 'string' ? poi.cityname : undefined,
          adcode: typeof poi.adcode === 'string' ? poi.adcode : undefined,
          source: 'amap-around' as const,
          rating: Number((poi as { biz_ext?: { rating?: unknown } }).biz_ext?.rating) || undefined,
          tags: String(poi.type ?? '').split(';').filter(Boolean),
          raw: { ...poi, source: 'amap-around', coordSystem: 'wgs84 (converted from gcj02)' },
        });
      });
      // 双重过滤：POI 的 type 字段白名单（高德真实分类）+ 名称黑名单保底
      // （杂项的正身分别在 hotel/restaurant 类）
      const NAME_BAD = /酒店|宾馆|民宿|客栈|美宿|旅馆|度假村|餐厅|餐馆|川菜|火锅|烧烤|汤锅|粉面|写真|旅拍|摄影|工作室|菜馆|厨房|饭店/;
      const filtered = rows.filter((r) => {
        if (!isPlausiblePoiName(r.name)) return false;
        if (NAME_BAD.test(r.name) && type !== 'hotel') return false;
        if (type === 'hotel' && !/酒店|民宿|客栈|宾馆|旅馆/.test(r.name)) return false;
        if (!TYPE_OK[type].test((r.tags ?? []).join(';'))) return false;
        // around 本身半径 50km，这里再校验一次到中心的距离，挡住接口异常返回的远点
        const verdict = validatePoiPlacement(
          { name: r.name, latitude: r.latitude, longitude: r.longitude },
          { center, maxDistanceKm: 55 },
        );
        return verdict.ok;
      });
      console.log(`[Amap] around(${type}) 命中 ${filtered.length}/${rows.length} 条 @${location}`);
      return filtered;
    } catch (e) {
      console.warn(`[Amap] around 搜索失败(${type}):`, e instanceof Error ? e.message : String(e));
      return [];
    }
  }

  /**
   * 住宿落位参照点（规划主线 F0）。缺省不返回锚（沿用景点加权质心）：
   *   attraction → 在候选景点里按名匹配参照点（零额外请求，命中即以它为锚）；
   *   airport / station → 按需搜一次枢纽 POI（国内高德，失败退回 null）；
   *   downtown → 目的地中心；seaside → 交给酒店名称侧的海景加权，不需要坐标锚。
   */
  private async resolveHotelFocusAnchor(
    prefs: TripPreferences,
    attractions: RawPOI[],
    center: Coordinates,
    destName: string,
  ): Promise<{ label: string; latitude: number; longitude: number } | null> {
    const focus = prefs.hotelFocus;
    if (!focus || focus === 'seaside') return null;
    if (focus === 'downtown') {
      return { label: `${destName}市中心`, latitude: center.latitude, longitude: center.longitude };
    }
    if (focus === 'attraction') {
      const ref = (prefs.hotelFocusRef || prefs.wishlist?.[0] || attractions[0]?.name || '').trim();
      const hit = ref ? attractions.find((a) => wishNameMatch(a.name, ref)) : undefined;
      if (!hit) return null;
      return { label: hit.name, latitude: hit.latitude, longitude: hit.longitude };
    }
    if (!isDomesticPoint(center.latitude, center.longitude)) return null;
    const keywords = focus === 'airport' ? '机场' : '火车站|高铁站|动车站';
    try {
      const cityHint = await this.resolveAmapCity(destName, center);
      const list = await this.amapSearchPOI(keywords, cityHint, 'attraction', 6, 1, {
        center,
        maxDistanceKm: 200,
      });
      const named = list.filter((p) => (focus === 'airport' ? /机场/i.test(p.name) : /(火车站|高铁站|动车站|站)/.test(p.name)));
      // 多个枢纽（如「成都站/成都东站」）取离目的地中心最近的：那是行程真正的落位点
      let best = named[0];
      let bestKm = Infinity;
      for (const p of named) {
        const km = this.haversineKm(center.latitude, center.longitude, p.latitude, p.longitude);
        if (km < bestKm) {
          bestKm = km;
          best = p;
        }
      }
      return best ? { label: best.name, latitude: best.latitude, longitude: best.longitude } : null;
    } catch (err) {
      console.warn(`[PlanningService] 枢纽落位检索失败（退回景点质心）:`, err instanceof Error ? err.message : err);
      return null;
    }
  }

  /**
   * 心愿点补搜（规划主线 F0：用户点名的地方必须进得了行程）。
   *
   * 目的地粗搜的浅池（25 景点 / 20 餐厅）不含所有点名 POI——「想去青城山」规划成都
   * 时池子里可能根本没有它。这里对没命中池子的点名项做一次定向搜索补进候选池
   * （排序阶段的心愿加权随之生效）。补不上的名字如实返回，由简报卡交代，
   * 不静默丢弃、也不用相似名称糊上去。
   *
   * 仅国内（高德关键词检索）补搜；国际目的地无文本检索接口，如实标未命中。
   */
  private async searchWishlistPois(
    prefs: TripPreferences,
    pool: { attractions: RawPOI[]; restaurants: RawPOI[]; hotels: RawPOI[] },
    destName: string,
    center: Coordinates,
  ): Promise<{
    attractions: RawPOI[];
    restaurants: RawPOI[];
    hotels: RawPOI[];
    missed: Array<{ name: string; type: 'attraction' | 'restaurant' | 'hotel' }>;
  }> {
    const wanted: Array<{ name: string; type: 'attraction' | 'restaurant' | 'hotel' }> = [
      ...(prefs.wishlist ?? []).map((name) => ({ name, type: 'attraction' as const })),
      ...(prefs.foodWishlist ?? []).map((name) => ({ name, type: 'restaurant' as const })),
      ...(prefs.stayWishlist ?? []).map((name) => ({ name, type: 'hotel' as const })),
    ].filter((w) => {
      const name = w.name.trim();
      if (name.length < 2) return false;
      // 「XX 附近/周边/一带的酒店」是位置偏好（hotelFocus/hotelFocusRef 已承接），
      // 不是可检索的 POI 名：拿去搜必然搜不到，还会被当成「没排进去」误导用户。
      return !/附近|周边|一带|旁边|边上|区域|商圈|市中心|市区/.test(name);
    });
    if (wanted.length === 0) return { attractions: [], restaurants: [], hotels: [], missed: [] };

    const alreadyIn = (w: { name: string; type: 'attraction' | 'restaurant' | 'hotel' }): boolean => {
      const list = w.type === 'attraction' ? pool.attractions : w.type === 'hotel' ? pool.hotels : pool.restaurants;
      return list.some((p) => wishNameMatch(p.name, w.name));
    };
    const missing = wanted.filter((w) => !alreadyIn(w));
    if (missing.length === 0) return { attractions: [], restaurants: [], hotels: [], missed: [] };

    if (!isDomesticPoint(center.latitude, center.longitude)) {
      console.log(`[PlanningService] 心愿点未命中候选池（国际目的地无关键词补搜接口）: ${missing.map((m) => m.name).join('、')}`);
      return { attractions: [], restaurants: [], hotels: [], missed: missing };
    }

    const cityHint = this.extractCityName(destName);
    // 高德关键词检索对部分景区收录不上（如「亚特兰蒂斯水世界」），而这些
    // 恰好常是用户从飞猪热门榜勾选的（榜单有坐标/票价/简介）。兜底用同一份
    // 热门榜按名对齐，保证「用户勾过的地方」真能进池，而不是静默丢掉。
    const hotList =
      missing.some((w) => w.type === 'attraction')
        ? await lookupFlyaiHotAttractions(destName, 12).catch(() => [])
        : [];
    const found = await Promise.all(
      missing.map(async (w) => {
        try {
          const list = await this.amapSearchPOI(w.name, cityHint, w.type, 3, 1);
          // 只接受名称真正对得上的结果：关键词检索会带出同名机构/分店，
          // 拿「附近」的杂项冒充用户点名的地点，比排不进去更糟
          const hit = list.find((p) => wishNameMatch(p.name, w.name));
          if (hit) return { ...hit, tags: [...(hit.tags ?? []), '心愿点'] };
        } catch { /* 高德失败继续走飞猪热门榜兜底 */ }
        if (w.type === 'attraction') {
          const h = hotList.find(
            (x) =>
              wishNameMatch(x.name, w.name) &&
              Number.isFinite(x.latitude) &&
              Number.isFinite(x.longitude),
          );
          if (h) {
            const poi: RawPOI = {
              id: `flyai-hot-${h.name}`,
              name: h.name,
              latitude: h.latitude!,
              longitude: h.longitude!,
              address: '',
              type: 'attraction',
              source: 'flyai-hot',
              tags: ['心愿点', '飞猪热门榜'],
              ...(h.description ? { raw: { description: h.description } } : {}),
            };
            return poi;
          }
        }
        return null;
      }),
    );
    const attractions: RawPOI[] = [];
    const restaurants: RawPOI[] = [];
    const hotels: RawPOI[] = [];
    const missed: Array<{ name: string; type: 'attraction' | 'restaurant' | 'hotel' }> = [];
    missing.forEach((w, i) => {
      const p = found[i];
      if (!p) {
        missed.push(w);
        return;
      }
      (w.type === 'attraction' ? attractions : w.type === 'hotel' ? hotels : restaurants).push(p);
    });
    if (attractions.length + restaurants.length + hotels.length > 0) {
      console.log(`[PlanningService] 心愿点补搜入池: ${[...attractions, ...restaurants, ...hotels].map((p) => p.name).join('、')}`);
    }
    if (missed.length > 0) {
      console.log(`[PlanningService] 心愿点补搜仍未命中: ${missed.map((m) => m.name).join('、')}`);
    }
    return { attractions, restaurants, hotels, missed };
  }

  /**
   * 从目的地名称中提取城市名（用于高德API的city参数）
   * 处理如 "云南大理" → "大理", "云南丽江" → "丽江"
   */
  private extractCityName(destName: string): string {
    // 常见省份前缀去除
    const provincePrefixes = [
      '云南','四川','浙江','江苏','山东','河南','湖北','湖南','广东','福建','安徽',
      '江西','河北','山西','辽宁','吉林','黑龙江','陕西','甘肃','青海','贵州','台湾',
      '内蒙古','广西','西藏','宁夏','新疆','海南','香港','澳门',
    ];
    let city = destName.trim();
    for (const prefix of provincePrefixes) {
      if (city.startsWith(prefix)) {
        city = city.slice(prefix.length).trim();
        break;
      }
    }
    // 如果提取后太短，返回原始名称
    return city.length >= 2 ? city : destName.trim();
  }

  // ======================== 行程构建 ========================

  /**
   * Haversine 距离（公里）
   */
  private haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
    const R = 6371;
    const toRad = (d: number) => (d * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLon = toRad(lon2 - lon1);
    const a = Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
    return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  /**
   * 根据两点距离推算交通方式与时长
   */
  private computeTransport(fromLat: number, fromLon: number, toLat: number, toLon: number): { mode: string; durationMin: number; distanceKm: number; note?: string; source: 'estimate' } {
    const km = this.haversineKm(fromLat, fromLon, toLat, toLon);
    if (km < 1) {
      return { mode: '步行', durationMin: Math.max(5, Math.round(km * 14)), distanceKm: km, source: 'estimate', note: '短距离' };
    }
    if (km < 5) {
      return { mode: '打车/Grab', durationMin: Math.round(km * 3 + 5), distanceKm: km, source: 'estimate' };
    }
    if (km < 30) {
      return { mode: '包车/网约车', durationMin: Math.round(km * 1.5 + 5), distanceKm: km, source: 'estimate' };
    }
    return { mode: '城际交通', durationMin: Math.round(km * 1.0 + 15), distanceKm: km, source: 'estimate', note: '距离较远，建议预留更多时间' };
  }

  /**
   * 估算游览/用餐时长（分钟）
   */
  private inferVisitDuration(type: 'hotel' | 'attraction' | 'restaurant', prefs: TripPreferences): number {
    if (type === 'hotel') return 30; // 入住/退房办理
    if (type === 'restaurant') return 75;
    // attraction
    let base = 120;
    if (prefs.pace === 'relaxed') base = 150;
    else if (prefs.pace === 'intensive') base = 90;
    if (prefs.activities) base += 30; // 体验型更久
    return base;
  }

  /**
   * 根据偏好为每个 item 生成小贴士（用户没问也补）
   */
  private generateItemTips(
    poi: RawPOI,
    type: 'hotel' | 'attraction' | 'restaurant',
    prefs: TripPreferences,
    travelInfo: TravelInfo
  ): string[] {
    const tips: string[] = [];
    if (type === 'hotel') {
      tips.push('建议提前1-2周预订，价格更优且可选房型更多');
      if (prefs.pool) tips.push('可向酒店确认泳池开放时间，部分需另付费');
      if (prefs.seaside) tips.push('海景房建议指定高层，体验更佳');
    } else if (type === 'attraction') {
      if (prefs.activities) tips.push('建议提前在官方渠道购票，避免现场排队');
      tips.push('建议工作日上午或下午4点后错峰，避开旅行团');
      const tagStr = (poi.tags || []).join(' ');
      if (/temple|寺庙/.test(tagStr)) tips.push('需着装得体，覆盖肩膀与膝盖');
      if (/beach|海/.test(tagStr)) tips.push('请做好防晒并看管好个人物品');
    } else if (type === 'restaurant') {
      tips.push('高峰期建议提前订位或错峰前往');
      if (prefs.cuisine) tips.push(`本地推荐尝试${prefs.cuisine}菜`);
    }
    if (travelInfo.tips.length) {
      // 抽 1 条目的地通用贴士
      tips.push(travelInfo.tips[0] ?? '请遵守当地秩序');
    }
    return tips.slice(0, 3);
  }

  /**
   * 酒店/付费景点的预订提示
   */
  private generateBookingNote(
    poi: RawPOI,
    type: 'hotel' | 'attraction' | 'restaurant',
    prefs: TripPreferences
  ): string | undefined {
    if (type === 'hotel') {
      const season = prefs.kids ? '亲子房通常需提前确认床型' : '旺季建议提前2周以上预订';
      return season;
    }
    if (type === 'attraction') {
      const tagStr = (poi.tags || []).join(' ');
      if (/fee|ticket|paid|门票/.test(tagStr)) {
        return '建议通过官方/合作平台预订电子票，凭二维码入场';
      }
    }
    return undefined;
  }

  /**
   * 根据偏好+天气对POI进行重排序（不删除，只把更匹配的放前面）
   *
   * 天气感知（B3）：雨天/高温时把室内景点前置、室外景点后置；
   * 夜景/夜间专属景点小幅前置，具体晚间分槽在 buildDaysFast 中进一步处理。
   * 画像信号（travel 双端②）：dislikeNames/dislikeTags 负向衰减、出片/体验向加分
   * （photoDriven/experienceDriven 已并入 prefs，出片加分要求有真实机位或热度数据）。
   */
  private rankPOIsByPreferences(
    attractions: RawPOI[],
    hotels: RawPOI[],
    restaurants: RawPOI[],
    prefs: TripPreferences,
    weather?: TripWeatherCtx | null,
    hints?: { dislikeTags?: string[]; dislikeNames?: string[] },
    actorId?: string
  ): { attractions: RawPOI[]; hotels: RawPOI[]; restaurants: RawPOI[] } {
    const dislikeNames = new Set(hints?.dislikeNames ?? []);
    const dislikeTags = hints?.dislikeTags ?? [];
    const favKeys = this.favoriteKeysForActor(actorId);
    const score = (poi: RawPOI, type: 'attraction' | 'hotel' | 'restaurant'): number => {
      const hay = `${poi.name} ${(poi.tags || []).join(' ')}`.toLowerCase();
      let s = this.effectiveRating(poi, type); // 本地评论聚合分混合（媒体库优先）
      // C5 收藏加权：本 actor 收藏过的地点（type:name 精确匹配，餐厅与景点同名互不污染）
      if (favKeys.has(`${type}:${poi.name}`)) s += SCORING.favoriteBoost;
      // 规划主线 F0：用户点名的景点/餐厅直接置顶（压过评级量纲）
      const wished = type === 'attraction' ? prefs.wishlist : type === 'restaurant' ? prefs.foodWishlist : type === 'hotel' ? prefs.stayWishlist : undefined;
      if (wished?.some((w) => wishNameMatch(poi.name, w))) s += SCORING.wishlistBoost;
      if (type === 'hotel') {
        if (prefs.seaside && /(海|滩|湾|beach|bay|coast|seaside|ocean)/i.test(hay)) s += SCORING.hotel.seaside;
        if (prefs.pool && /(泳池|游泳池|pool|swimming)/i.test(hay)) s += SCORING.hotel.pool;
        if (prefs.kids && /(亲子|家庭|儿童|kid|family)/i.test(hay)) s += SCORING.hotel.kids;
        if (prefs.elderly && /(无障碍|电梯|安静|elevator|accessible)/i.test(hay)) s += SCORING.hotel.elderly;
        if (prefs.hotelTier === 'luxury' && /(豪华|五星|resort|residence)/i.test(hay)) s += SCORING.hotel.luxuryTier;
        if (prefs.hotelTier === 'budget' && /(青旅|民宿|客栈|经济|hostel)/i.test(hay)) s += SCORING.hotel.budgetTier;
      } else if (type === 'restaurant') {
        if (prefs.cuisine) {
          const re = new RegExp(prefs.cuisine, 'i');
          if (re.test(hay)) s += SCORING.restaurant.cuisineMatch;
        }
        if (prefs.seaside && /(海|海景|beach|seafood|海鲜)/i.test(hay)) s += SCORING.restaurant.seaside;
        // 吃饭取向（本地人常去 vs 网红打卡）：画像派生也算，命中加分、走反减分
        if (prefs.diningStyle === 'local' || prefs.diningStyle === 'trendy') {
          const localRe = /(本地|老字号|苍蝇馆子|地道|街坊|居民|社区|老店|人少)/i;
          const trendyRe = /(网红|打卡|漂亮饭|ins|小红书|排队|米其林|黑珍珠)/i;
          const want = prefs.diningStyle === 'local' ? localRe : trendyRe;
          const shun = prefs.diningStyle === 'local' ? trendyRe : localRe;
          if (want.test(hay)) s += SCORING.diningStyle.match;
          if (shun.test(hay)) s += SCORING.diningStyle.mismatch;
        }
      } else if (type === 'attraction') {
        if (prefs.activities) s += SCORING.attraction.activities; // 想看"有什么好玩的" → 把景点都前置
        if (prefs.seaside && /(海|滩|湾|岛|beach|coast|reef|dive|潜水|冲浪)/i.test(hay)) s += SCORING.attraction.seaside;
        if (prefs.kids && /(乐园|动物园|主题|family|amusement|zoo)/i.test(hay)) s += SCORING.attraction.kids;
        // travel 双端②：负向偏好衰减——点过「不感兴趣」的 POI 重罚，同类标签轻降权
        if (dislikeNames.has(poi.name)) s += SCORING.attraction.dislikeName;
        if (dislikeTags.some((t) => t && hay.includes(t.toLowerCase()))) s += SCORING.attraction.dislikeTag;
        // 出片向：有实测机位数据或社交热度 hot 才加分（无数据不加分，宁缺毋滥）
        if (prefs.photoDriven && (poi.photo?.spot || poi.socialHeat?.level === 'hot')) s += SCORING.attraction.photoBoost;
        // 体验向：玩法/户外类标签命中加分
        if (prefs.experienceDriven && SCORING.experienceTagRe.test(hay)) s += SCORING.attraction.experienceBoost;
        if (weather) {
          const t = poi.tags || [];
          if (t.includes('indoor')) {
            // 雨天/高温 → 室内景点优先
            if (weather.isRainyDay) s += SCORING.attraction.indoorRainy;
            if (weather.isHotDay) s += SCORING.attraction.indoorHot;
          } else if (t.includes('outdoor')) {
            if (weather.isRainyDay) s += SCORING.attraction.outdoorRainy;
            if (weather.isHotDay) s += SCORING.attraction.outdoorHot;
          }
          // 夜景/夜间专属：整体小幅前置（晚间分槽时进一步放大）
          if (t.includes('nightview')) s += SCORING.attraction.nightView;
          if (t.includes('eveningOnly')) s += SCORING.attraction.eveningOnly;
        }
      }
      return s;
    };

    const sortBy = (arr: RawPOI[], t: 'attraction' | 'hotel' | 'restaurant') =>
      [...arr].sort((a, b) => score(b, t) - score(a, t));

    return {
      attractions: sortBy(attractions, 'attraction'),
      hotels: sortBy(hotels, 'hotel'),
      restaurants: sortBy(restaurants, 'restaurant'),
    };
  }

  /**
   * 天气感知取数：拉取目的地当天/预报天气 → 时段化语境。
   * 失败时返回 null（按中性天气排程），绝不阻塞规划主流程。
   */
  private async fetchDestinationWeather(center: Coordinates, destName: string): Promise<TripWeatherCtx | null> {
    if (!this.weatherService) return null;
    try {
      const brief = await this.weatherService.getBrief(center.latitude, center.longitude, 'auto', destName);
      const ctx = this.buildWeatherContext(brief);
      console.log(
        `[PlanningService] 天气感知: ${destName} ${brief.weatherText} ${brief.todayMinC.toFixed(0)}-${brief.todayMaxC.toFixed(0)}°C | ` +
        `上午${ctx.morning.rainy ? '☔' : '☀'} 下午${ctx.afternoon.rainy ? '☔' : '☀'} 晚间${ctx.evening.rainy ? '☔' : '☀'} ` +
        `室内优先=${ctx.isRainyDay} 高温=${ctx.isHotDay}`
      );
      return ctx;
    } catch (err) {
      console.warn(`[PlanningService] 天气获取失败，按中性天气规划: ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  /**
   * 逐日天气感知（2026-10-15 根修）：Open-Meteo 一次请求 forecast_days=N，
   * 按行程日期对齐，折叠为 上午/下午/晚间 三段语境——多天行程每天用自己的
   * 天气排程（旧实现只拉当天，Day2+ 全用 Day1 天气）。
   * 失败/预报未覆盖的日期 → null（中性天气），绝不阻塞规划主流程。
   */
  private async fetchPerDayWeather(
    center: Coordinates,
    destName: string,
    startDate: string,
    dayCount: number,
  ): Promise<Array<TripDayWeather | null>> {
    if (!this.weatherService) return Array.from({ length: dayCount }, () => null);
    // open-meteo 从本机访问偶发慢（首击可到 9s+），一次失败即全程按中性天气排
    // 会静默丢掉「按天气排程」能力——重试一次再降级（降级本身会进核实提醒）
    let forecast: Awaited<ReturnType<typeof this.weatherService.getMultiDayForecast>> | null = null;
    for (let attempt = 0; attempt < 2 && !forecast; attempt++) {
      try {
        forecast = await this.weatherService.getMultiDayForecast(center.latitude, center.longitude, dayCount, "auto", startDate);
      } catch (err) {
        if (attempt > 0) {
          console.warn(`[PlanningService] 逐日天气获取失败（已重试），按中性天气规划: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
    if (!forecast) return Array.from({ length: dayCount }, () => null);
    try {
      const byDate = new Map(forecast.days.map(d => [d.date, d]));
      const out: Array<TripDayWeather | null> = [];
      for (let i = 0; i < dayCount; i++) {
        const date = new Date(new Date(startDate).getTime() + i * 86400000).toISOString().split('T')[0] ?? '';
        const day = byDate.get(date);
        if (!day || day.hourly.length === 0) { out.push(null); continue; }
        out.push({
          ctx: this.foldHourlyToCtx(day.hourly),
          summary: `${day.weatherText}，${Math.round(day.minC)}–${Math.round(day.maxC)}°C，降水概率 ${Math.round(day.rainPct)}%`,
        });
      }
      console.log(
        `[PlanningService] 逐日天气: ${destName} ` +
        out.map((d, i) => `D${i + 1}${d?.ctx ? (d.ctx.isRainyDay ? '☔' : d.ctx.isHotDay ? '🔥' : '☀') : '∅'}`).join(' '),
      );
      return out;
    } catch (err) {
      console.warn(`[PlanningService] 逐日天气获取失败，按中性天气规划: ${err instanceof Error ? err.message : String(err)}`);
      return Array.from({ length: dayCount }, () => null);
    }
  }

  /** 将逐小时行折叠为 上午/下午/晚间 三时段天气语境（逐日复用；buildWeatherContext 的行级抽取） */
  private foldHourlyToCtx(rows: Array<{
    hour?: string;
    time?: string;
    temperatureC: number;
    precipitationProbabilityPct?: number;
    weatherCode: number;
  }>): TripWeatherCtx {
    const slotCtx = (hours: number[]): SlotWeatherCtx => {
      const sel = rows.filter(r => {
        const h = parseInt((r.hour || r.time || '').split(':')[0] || '0', 10);
        return hours.includes(h);
      });
      const precipPct = sel.length ? Math.max(...sel.map(r => r.precipitationProbabilityPct ?? 0)) : 0;
      const maxTemp = sel.length ? Math.max(...sel.map(r => r.temperatureC ?? -999)) : -999;
      const hasRain = sel.some(r => RAIN_WEATHER_CODES.has(r.weatherCode));
      return { rainy: hasRain || precipPct >= 60, hot: maxTemp >= 32, cold: maxTemp <= 5, precipPct };
    };
    const morning = slotCtx([9, 10, 11, 12]);
    const afternoon = slotCtx([13, 14, 15, 16]);
    const evening = slotCtx([18, 19, 20, 21]);
    return {
      morning,
      afternoon,
      evening,
      isRainyDay: morning.rainy || afternoon.rainy,
      isHotDay: morning.hot || afternoon.hot,
      isColdDay: morning.cold || afternoon.cold,
      summary: '',
    };
  }

  /**
   * 行程实时信号 · 目的地天气（供 /travel/plans/:planId/signal 查询）。
   * 返回一句话摘要 + 当日是否雨天；未注入天气服务/失败 → null，绝不阻塞。
   */
  async signalWeather(
    center: Coordinates,
  ): Promise<{ weatherText: string; rainy: boolean } | null> {
    if (!this.weatherService) return null;
    try {
      const brief = await this.weatherService.getBrief(center.latitude, center.longitude, 'auto');
      const ctx = this.buildWeatherContext(brief);
      return { weatherText: brief.weatherText, rainy: ctx.isRainyDay };
    } catch {
      return null;
    }
  }

  /** 将 Open-Meteo 逐小时预报折叠为 上午/下午/晚间 三时段天气语境 */
  private buildWeatherContext(brief: WeatherBrief): TripWeatherCtx {
    const slotCtx = (hours: number[]): SlotWeatherCtx => {
      const rows = brief.hourlyForecast.filter(f => {
        const h = parseInt((f.hour || f.time || '').split(':')[0] || '0', 10);
        return hours.includes(h);
      });
      const precipPct = rows.length ? Math.max(...rows.map(r => r.precipitationProbabilityPct ?? 0)) : 0;
      const maxTemp = rows.length ? Math.max(...rows.map(r => r.temperatureC ?? -999)) : -999;
      const hasRain = rows.some(r => RAIN_WEATHER_CODES.has(r.weatherCode));
      return { rainy: hasRain || precipPct >= 60, hot: maxTemp >= 32, cold: maxTemp <= 5, precipPct };
    };
    const morning = slotCtx([9, 10, 11, 12]);
    const afternoon = slotCtx([13, 14, 15, 16]);
    const evening = slotCtx([18, 19, 20, 21]);
    return {
      morning,
      afternoon,
      evening,
      isRainyDay: morning.rainy || afternoon.rainy,
      isHotDay: morning.hot || afternoon.hot,
      isColdDay: morning.cold || afternoon.cold,
      summary: `${brief.weatherText}，${brief.todayMinC.toFixed(0)}–${brief.todayMaxC.toFixed(0)}°C`,
    };
  }

  /**
   * 语义属性打标（B1）：根据 名称 + 原始 tags + 已有标签 推导 室内/室外/混合、夜景、夜间专属。
   * 幂等（已含目标标签则跳过），随缓存/内存复用，供天气×时段排序与分槽使用。
   */
  private enrichPoiAttributes(list: RawPOI[]): void {
    if (!list) return;
    for (const poi of list) {
      const existing = poi.tags || [];
      if (existing.includes('indoor') || existing.includes('outdoor') || existing.includes('mixed')) {
        continue; // 已打标，跳过
      }
      const rawTags = (poi.raw as { tags?: Record<string, unknown> } | undefined)?.tags;
      const hay = `${poi.name} ${existing.join(' ')} ${rawTags ? Object.values(rawTags).join(' ') : ''}`;

      // 室内（博物馆/水族馆/商场/展览/剧院/购物/温泉等）
      const indoorRe = /(博物馆|美术馆|科技馆|科学馆|水族馆|海洋馆|图书馆|展览|展馆|展厅|剧院|演出剧场|商场|购物中心|商城|购物|免税|室内|乐园室内|蜡像|纪念馆|艺术馆|画廊|电影院|影城|冰雪世界|水世界|温泉|水疗|spa|书店|密室|剧本杀|保龄球|健身房|室内冰场)/i;
      // 室外（公园/海滩/山/湖/塔/峡谷/瀑布/草原/森林/观景台等）
      const outdoorRe = /(公园|海滩|沙滩|海滨|海边|山|峰|湖|江|河|海景|塔|寺庙|古寺|大佛|峡谷|瀑布|草原|森林|湿地|观景台|观景|缆车|索道|动物园|植物园|户外|游乐场|过山车|漂流|潜水|冲浪|骑行|徒步|露营|景区|风景|岛|湾|沙滩浴场)/i;

      const tags = new Set<string>(existing);
      if (indoorRe.test(hay) && !outdoorRe.test(hay)) tags.add('indoor');
      else if (outdoorRe.test(hay) && !indoorRe.test(hay)) tags.add('outdoor');
      else tags.add('mixed');

      // 夜景/晚上适合（观景台/夜市/灯光秀/酒吧/摩天轮等）
      const nightRe = /(夜景|观景台|观景塔|夜市|灯光秀|灯光|灯会|烟花|烟花秀|酒吧|club|夜店|江景|海景餐厅|天台|露台|屋顶|夜游|游船|摩天轮|演出|演艺|show)/i;
      if (nightRe.test(hay)) tags.add('nightview');

      // 仅夜间开放（夜市/酒吧/夜店/夜间演出）
      const eveningOnlyRe = /(夜市|酒吧|夜店|club|夜间演出|夜场|灯会|烟花秀|夜游)/i;
      if (eveningOnlyRe.test(hay)) tags.add('eveningOnly');

      poi.tags = Array.from(tags);
    }
  }

  /** 单个景点在某时段天气下的适宜分（用于分槽贪心指派） */
  private slotScore(a: RawPOI, rainy: boolean, hot: boolean): number {
    const t = a.tags || [];
    if (t.includes('indoor')) return (rainy || hot) ? 3 : 1;
    if (t.includes('outdoor')) return rainy ? 0 : 2;
    return 1; // mixed / 未知 → 中性
  }

  /**
   * 按 天气×时段 拆分当天景点（B4）：
   * - eveningOnly / nightview → 晚间槽（夜景/夜市夜间游玩）
   * - 其余景点按上午/下午天气贪心指派（雨天/高温把室内放对应槽，晴天室外优先）
   * - 各槽内保持地理聚类原有顺序（不重排，减小路程）
   */
  private splitAttractionsBySlot(
    dayAttrs: RawPOI[],
    weather?: TripWeatherCtx | null
  ): { morning: RawPOI[]; afternoon: RawPOI[]; evening: RawPOI[] } {
    const evening: RawPOI[] = [];
    const rest: RawPOI[] = [];
    for (const a of dayAttrs) {
      const t = a.tags || [];
      if (t.includes('eveningOnly')) { evening.push(a); continue; }
      if (t.includes('nightview') && evening.length < 1) { evening.push(a); continue; }
      rest.push(a);
    }

    const n = rest.length;
    const morningCap = Math.ceil(n / 2);
    const morning: RawPOI[] = [];
    const afternoon: RawPOI[] = [];
    const mRain = weather?.morning.rainy ?? false;
    const mHot = weather?.morning.hot ?? false;
    const aRain = weather?.afternoon.rainy ?? false;
    const aHot = weather?.afternoon.hot ?? false;
    for (const a of rest) {
      if (morning.length >= morningCap) { afternoon.push(a); continue; }
      if (afternoon.length >= n - morningCap) { morning.push(a); continue; }
      (this.slotScore(a, aRain, aHot) > this.slotScore(a, mRain, mHot) ? afternoon : morning).push(a);
    }
    return { morning, afternoon, evening };
  }

  /** 生成"为何这样排"的天气/时段说明文案（B5，追加到条目贴士） */
  private slotNote(
    entry: { slot?: 'morning' | 'afternoon' | 'evening'; poi: RawPOI },
    weather: TripWeatherCtx | null | undefined,
    slot: 'morning' | 'afternoon' | 'evening'
  ): string {
    if (!weather) return '';
    const t = entry.poi.tags || [];
    const w = slot === 'morning' ? weather.morning : slot === 'evening' ? weather.evening : weather.afternoon;
    const notes: string[] = [];
    if (w.rainy && t.includes('indoor')) notes.push('今日有雨，已为您改排室内');
    if (slot === 'evening' && (t.includes('nightview') || t.includes('eveningOnly'))) notes.push('此景点适合傍晚/晚间前往，已安排在夜晚时段');
    if (weather.isHotDay && slot !== 'evening' && !t.includes('indoor')) notes.push('白天较热，注意防晒补水');
    if (w.rainy && !t.includes('indoor') && t.includes('outdoor')) notes.push('预计有雨，请备好雨具');
    return notes.join('；');
  }

  /**
   * 依据偏好生成行程标题，例如「巴厘岛7日游·海景泳池」
   */
  private buildTitle(destName: string, dayCount: number, prefs: TripPreferences): string {
    const base = `${destName}${dayCount}日游`;
    const tags: string[] = [];
    if (prefs.seaside) tags.push('海景');
    if (prefs.pool) tags.push('泳池');
    if (prefs.kids) tags.push('亲子');
    if (prefs.elderly) tags.push('适老');
    if (prefs.cuisine) tags.push(prefs.cuisine);
    if (prefs.hotelTier === 'luxury') tags.push('豪华');
    else if (prefs.hotelTier === 'budget') tags.push('经济');
    if (prefs.pace === 'relaxed') tags.push('休闲');
    else if (prefs.pace === 'intensive') tags.push('深度');
    return tags.length ? `${base}·${tags.join('/')}` : base;
  }

  // ======================== 剧本式攻略 + 交通大段（travel-upgrade-plan） ========================

  /**
   * 逐站攻略标注（模板化，数据全部来自 POI 真实属性，缺省静默）：
   * - why：评分/热度/品类组成的一句话种草（30 字内），无任何依据就不写
   * - photoTip：POI.photo（机位/最佳时段）→「机位：… · 最佳时段：…」
   * - pitfall：tips 中含避坑语义（排队/收费/小心/避雷/注意）的第一条
   * 同时按当天组成生成主题线（photoDriven 时优先出片措辞）。
   */
  private annotateItineraryStory(days: PlannedDay[], data: CacheEntry['data']): void {
    for (const day of days) {
      const themes: string[] = [];
      for (const it of day.items) {
        // why：评分是唯一可靠依据；热度标签只是措辞修饰
        const whyParts: string[] = [];
        if (it.rating >= 4.5) whyParts.push(`评分 ${it.rating.toFixed(1)} 的高分之选`);
        else if (it.rating >= 4.0) whyParts.push(`评分 ${it.rating.toFixed(1)} 口碑不错`);
        if (it.type === 'restaurant' && it.tags?.some((t) => /特色|本地|老字号|招牌/.test(t))) {
          whyParts.push('本地特色味道');
        }
        if (whyParts.length) it.why = whyParts.slice(0, 2).join('，');
        // photoTip：来自回填的 photo 属性
        const meta = this.findCachedSocialMeta(data, it);
        if (meta?.photo?.spot || meta?.photo?.bestTime) {
          it.photoTip = [meta.photo.spot ? `机位：${meta.photo.spot}` : '', meta.photo.bestTime ? `最佳时段：${meta.photo.bestTime}` : '']
            .filter(Boolean)
            .join(' · ');
        }
        // pitfall：tips 中的避坑语义
        it.pitfall = it.tips?.find((t) => /排队|收费|小心|避雷|注意|陷阱|强制|套票/.test(t));
        // 主题线素材
        if (it.type === 'restaurant') themes.push('食');
        else if (it.photoTip || (it.tags?.some((t) => /夜景|日落|日出|湖|海|花/.test(t)))) themes.push('景');
        else themes.push('游');
      }
      const eat = themes.filter((t) => t === '食').length;
      const view = themes.filter((t) => t === '景').length;
      const parts: string[] = [];
      if (view >= 2) parts.push('出片漫游');
      else if (view === 1) parts.push('轻漫游');
      if (eat >= 2) parts.push('吃好喝好');
      else if (eat === 1) parts.push('风味一餐');
      if (day.items.some((i) => i.tags?.some((t) => /夜景|夜市|夜间/.test(t)))) parts.push('夜色收尾');
      day.theme = parts.length ? parts.join(' · ') : undefined;
    }
  }

  /** 从 POI 缓存数据桶找回填的社交属性（ItineraryItem 不冗余存，按 poiId 回查） */
  private findCachedSocialMeta(
    data: CacheEntry['data'],
    it: ItineraryItem,
  ): { socialHeat?: { level: 'hot' | 'mid' }; photo?: { spot?: string; bestTime?: string }; prettyFood?: { vibe?: string; signature?: string } } | null {
    if (!it.poiId) return null;
    const bucket = it.type === 'restaurant' ? data.restaurants : data.attractions;
    const poi = bucket.find((p) => p.id === it.poiId);
    return poi ? { socialHeat: poi.socialHeat, photo: poi.photo, prettyFood: poi.prettyFood } : null;
  }

  /**
   * 画像推荐理由（travel 双端②「为什么推荐给你」）：只给 attraction 条目写，
   * 判据与 rankPOIsByPreferences 完全同源（出片=有实测机位/热度 hot，体验=词根命中），
   * 排序因为什么加分，理由就说同一件事；负向衰减不写理由（不解释「为什么没去」）。
   * 无信号命中 → 不写字段，前端隐藏（宁缺毋滥）。
   */
  private annotateProfileReasons(
    days: PlannedDay[],
    data: CacheEntry['data'],
    prefs: TripPreferences,
    hints?: { dislikeTags?: string[]; dislikeNames?: string[] },
  ): void {
    if (!prefs.photoDriven && !prefs.experienceDriven) return;
    for (const day of days) {
      for (const it of day.items) {
        if (it.type !== 'attraction' || it.recommendReason) continue;
        const meta = this.findCachedSocialMeta(data, it);
        if (prefs.photoDriven && (meta?.photo?.spot || meta?.socialHeat?.level === 'hot')) {
          it.recommendReason = meta?.photo?.spot ? '按你的出片偏好挑的，有实测机位' : '按你的出片偏好挑的热门打卡地';
          continue;
        }
        if (prefs.experienceDriven && SCORING.experienceTagRe.test(`${it.name} ${(it.tags || []).join(' ')}`)) {
          it.recommendReason = '按你的口味挑的体验型玩法';
        }
      }
    }
  }

  /** 横向聚合清单：出片 / 漂亮饭 / 避雷（全部来自真实数据，无则空数组） */
  private buildGuide(days: PlannedDay[], data: CacheEntry['data']): TripGuide {
    const photoSpots: TripGuide['photoSpots'] = [];
    const prettyFood: TripGuide['prettyFood'] = [];
    const pitfalls: TripGuide['pitfalls'] = [];
    const seen = new Set<string>();
    for (const day of days) {
      for (const it of day.items) {
        if (seen.has(it.name)) continue;
        seen.add(it.name);
        const meta = this.findCachedSocialMeta(data, it);
        const isHot = meta?.socialHeat?.level === 'hot';
        if (it.type === 'attraction' && (it.photoTip || isHot)) {
          photoSpots.push({
            name: it.name,
            ...(it.photoTip ? { photoTip: it.photoTip } : {}),
            ...(meta?.photo?.bestTime ? { bestTime: meta.photo.bestTime } : {}),
            ...(it.images?.[0] ? { image: it.images[0] } : {}),
            // 标签随载荷下发（travel 双端①）：攻略页「不感兴趣」反馈按标签写回同类负向偏好
            ...(it.tags?.length ? { tags: it.tags.slice(0, 4) } : {}),
          });
        }
        if (it.type === 'restaurant' && (meta?.prettyFood || isHot)) {
          prettyFood.push({
            name: it.name,
            ...(meta?.prettyFood?.vibe ? { vibe: meta.prettyFood.vibe } : {}),
            ...(meta?.prettyFood?.signature ? { signature: meta.prettyFood.signature } : {}),
            ...(it.avgPrice ? { avgPrice: it.avgPrice } : {}),
            ...(it.images?.[0] ? { image: it.images[0] } : {}),
            ...(it.tags?.length ? { tags: it.tags.slice(0, 4) } : {}),
          });
        }
        if (it.pitfall) pitfalls.push({ name: it.name, tip: it.pitfall });
      }
    }
    return { photoSpots, prettyFood, pitfalls };
  }

  /** 交通大段：调用方传入优先；否则从规划输入正则兜底（车次/航班号） */
  private resolveTransferSegments(request: PlanningRequest): TransferSegment[] {
    if (request.transfers?.length) return request.transfers;
    return extractTransferSegments(request.input, request.destination || '');
  }

  /**
   * 核实编排结果（travel 主线 F3）。密度上限沿用 paceCapFor——「排得太满必然崩」
   * 既是编排约束也是核实口径，两处必须同一个数，否则核实天天喊超编而编排天天超编。
   * 餐厅时间来自排程约定（12:00 午餐）而非场馆公示，默认不核实。
   */
  private verifyPlan(days: PlannedDay[], preferences: TripPreferences): ItineraryVerification {
    const issues = verifyItinerary({
      days: days.map((d) => ({
        date: d.date,
        items: d.items.map((it) => ({
          name: it.name,
          type: it.type,
          startTime: it.startTime,
          ...(it.endTime ? { endTime: it.endTime } : {}),
          ...(it.visitDuration != null ? { visitDuration: it.visitDuration } : {}),
          openingHours: it.openingHours,
          tags: it.tags,
          priceInfo: it.priceInfo,
        })),
      })),
      maxStopsPerDay: paceCapFor(preferences),
    });
    return { issues, summary: summarizeIssues(issues), checkedAt: localTodayISO() };
  }

  /**
   * 将原始POI数据构建为每天的行程项目
   *
   * 改进点：
   * 1. 按地理位置聚类分配景点（而非按索引切片）
   * 2. 每天内用最近邻算法优化游览顺序（减少往返路程）
   * 3. 每天合理分配午餐/晚餐餐厅
   * 4. 根据实际交通时间动态安排时间点
   */

  // ======================== 两阶段优化：快速构建 + 并行图片 ========================

  /**
   * 阶段1：快速构建行程数据（不获取图片，纯数据操作，<100ms完成）
   * 图片在阶段2通过 collectMediaForDays 本地装配（评论/视频能力已下线）
   */
  private async buildDaysFast(
    dayCount: number,
    startDate: string,
    attractions: RawPOI[],
    hotels: RawPOI[],
    restaurants: RawPOI[],
    center: Coordinates,
    preferences: TripPreferences,
    travelInfo: TravelInfo,
    pricingCtx: import('./pricing-service.js').PricingContext,
    perDayWeather: Array<TripDayWeather | null>,
    cafes: RawPOI[],
    sessionId?: string,
    /** 住宿落位参照点（用户说「住得离机场/某景点近」时替代景点质心） */
    hotelAnchor?: { label: string; latitude: number; longitude: number } | null
  ): Promise<{ days: PlannedDay[]; pois: POISummary[]; farPoiNames?: string[] }> {
    const allPois: POISummary[] = [];

    // A4：过滤非法坐标（(0,0)/非有限值/越界），避免把 POI 画到错误位置
    const isValidCoord = (p: RawPOI): boolean =>
      isFinite(p.latitude) && isFinite(p.longitude) &&
      !(p.latitude === 0 && p.longitude === 0) &&
      Math.abs(p.latitude) <= 90 && Math.abs(p.longitude) <= 180;
    attractions = attractions.filter(isValidCoord);
    hotels = hotels.filter(isValidCoord);
    restaurants = restaurants.filter(isValidCoord);

    const toSummary = (poi: RawPOI, type: 'attraction' | 'hotel' | 'restaurant'): POISummary | null => {
      if (!isValidCoord(poi)) return null;
      return {
        id: poi.id, name: poi.name, type,
        latitude: poi.latitude, longitude: poi.longitude,
        address: poi.address, rating: poi.rating,
        cost: poi.tags?.[0], description: poi.tags?.join(','),
        splatUrl: poi.splatUrl,
      };
    };
    attractions.forEach(a => { const s = toSummary(a, 'attraction'); if (s) allPois.push(s); });
    hotels.forEach(h => { const s = toSummary(h, 'hotel'); if (s) allPois.push(s); });
    restaurants.forEach(r => { const s = toSummary(r, 'restaurant'); if (s) allPois.push(s); });
    cafes.forEach(c => { const s = toSummary(c, 'restaurant'); if (s) allPois.push(s); });

    const paceCap: Record<TripPreferences['pace'], number> = { relaxed: 2, balanced: 3, intensive: 4 };
    const maxAttractionsPerDay = paceCapFor(preferences);

    if (preferences.activityMix !== 'mixed') {
      const want = preferences.activityMix;
      attractions = [...attractions].sort((a, b) => {
        const tagA = `${a.name} ${(a.tags || []).join(' ')}`.toLowerCase();
        const tagB = `${b.name} ${(b.tags || []).join(' ')}`.toLowerCase();
        const score = (h: string) => {
          if (want === 'culture' && /(museum|church|temple|castle|monument|memorial|historic|寺庙|古迹|博物馆|文化)/.test(h)) return 2;
          if (want === 'nature' && /(park|garden|nature|mountain|volcano|beach|water|森林|山|湖|海|自然|风景|公园)/.test(h)) return 2;
          if (want === 'entertainment' && /(mall|amusement|theme_park|zoo|market|乐园|购物|娱乐)/.test(h)) return 2;
          return 0;
        };
        return score(tagB) - score(tagA);
      });
    }

    // 住宿锚定与优选（2026-10-15「从住宿开始规划」）：先定酒店，再围绕酒店
    // 聚类/编排每天行程。旧实现盲取搜索结果第一个（可能离全部景点几十公里）。
    let primaryHotel = this.pickPrimaryHotel(hotels, attractions, preferences, hotelAnchor ?? undefined);
    // 起点优先用酒店（第一天入住后出发、其余天从酒店往返），无酒店退回目的地中心
    let startPoint: Coordinates = primaryHotel
      ? { latitude: primaryHotel.latitude, longitude: primaryHotel.longitude }
      : center;

    // 顺路闸（2026-10-25）：省/跨市级目的地（如「新疆」）的 POI 池会混进上千公里
    // 外的景点，聚类后出现「住乌鲁木齐、当天往返泽普」的荒谬路线。以住宿为锚，
    // 把超出单日合理通勤半径的景点移出编排（心愿点豁免、保留在 pois 候选池可见，
    // 不删除），并把「为什么没排」写进核实提醒；随后基于留下的景点重选主酒店。
    let farPoiNames: string[] = [];
    if (attractions.length > dayCount) {
      const wishedSet = new Set((preferences.wishlist ?? []).map(w => w.trim().toLowerCase()));
      const anchorDist = (a: RawPOI) => this.haversineKm(startPoint.latitude, startPoint.longitude, a.latitude, a.longitude);
      const withinRadius = (km: number) => attractions.filter(a => wishedSet.has((a.name || '').trim().toLowerCase()) || anchorDist(a) <= km);
      let near = withinRadius(150);
      if (near.length < dayCount) near = withinRadius(400);
      if (near.length > 0 && near.length < attractions.length) {
        const nearSet = new Set(near);
        farPoiNames = attractions.filter(a => !nearSet.has(a)).map(a => a.name).slice(0, 8);
        console.log(
          `[PlanningService] 顺路闸: ${attractions.length - near.length} 个景点距住宿超出合理通勤半径，` +
          `移出编排（心愿点不受限）：${farPoiNames.join('、')}`
        );
        attractions = near;
        primaryHotel = this.pickPrimaryHotel(hotels, attractions, preferences, hotelAnchor ?? undefined);
        startPoint = primaryHotel
          ? { latitude: primaryHotel.latitude, longitude: primaryHotel.longitude }
          : center;
      }
    }

    // 地理聚类分配景点（farthest-first 初始化 + 空簇回收 + 每天内 NN+2-opt 排序）
    const clusteredDays = this.clusterAttractionsByGeo(attractions, dayCount, startPoint, maxAttractionsPerDay, preferences.wishlist);
    // 餐厅去重：按名称去除重复
    const seenRestNames = new Set<string>();
    const dedupedRestaurants = restaurants.filter(r => {
      const key = (r.name || '').trim().toLowerCase();
      if (key && !seenRestNames.has(key)) { seenRestNames.add(key); return true; }
      return false;
    });
    const usedRestaurantIds = new Set<string>();
    const restaurantUsageCount = new Map<string, number>();
    // 茶歇候选与正餐分池分账：候选池独立，避免同一杯咖啡被两轮选择互斥占位
    const usedCafeIds = new Set<string>();
    const cafeUsageCount = new Map<string, number>();

    /**
     * 第一步：确定每天访问序列（酒店→上午景点→午餐→茶歇→下午景点→晚餐→晚间景点）。
     * 午/晚餐先按位置锚定（午餐靠上午最后景点、晚餐靠下午最后景点），时间后面统一排。
     * 景点拆分采用 天气×时段 槽位法（B4，逐日语境）：夜间专属/夜景→晚间，其余按当天上午/下午天气贪心指派。
     * 茶歇（吃玩休息节奏）：当天下午 hot/rainy 必排室内咖啡/茶馆；晴天 relaxed 排、intensive 不排。
     * 每日午/晚餐无条件安排（即使当天暂无景点，也保证「每天都是完整的一天」）。
     */
    interface DaySequence {
      date: string;
      hotel?: RawPOI;
      entries: Array<{ kind: 'attraction' | 'lunch' | 'tea' | 'dinner'; poi: RawPOI; slot?: 'morning' | 'afternoon' | 'evening'; note?: string }>;
    }
    const sequences: DaySequence[] = [];
    for (let i = 0; i < dayCount; i++) {
      const date = new Date(new Date(startDate).getTime() + i * 86400000).toISOString().split('T')[0] ?? startDate;
      const dayAttrs = clusteredDays[i] || [];
      const dayWx = perDayWeather[i]?.ctx ?? null;
      const { morning: morningAttrs, afternoon: afternoonAttrs, evening: eveningAttrs } = this.splitAttractionsBySlot(dayAttrs, dayWx);

      const entries: DaySequence['entries'] = [];
      for (const attr of morningAttrs) entries.push({ kind: 'attraction', poi: attr, slot: 'morning' });

      // 午餐：靠近上午最后一个景点（顺路用餐）；无景点时锚定酒店/目的地中心。
      // 雨天优先室内（商场/美食广场类），晴天原序。
      if (dedupedRestaurants.length > 0) {
        const lunchRef = morningAttrs.length > 0
          ? morningAttrs[morningAttrs.length - 1]!
          : (afternoonAttrs.length > 0 ? afternoonAttrs[0]! : primaryHotel ?? null);
        if (lunchRef) {
          const lunchRest = this.pickRestaurantOnRoute(
            dedupedRestaurants, lunchRef.latitude, lunchRef.longitude,
            usedRestaurantIds, preferences, restaurantUsageCount,
            dayWx?.morning.rainy || dayWx?.afternoon.rainy ? 'indoor' : undefined,
          );
          if (lunchRest) {
            usedRestaurantIds.add(lunchRest.id);
            restaurantUsageCount.set(lunchRest.id, (restaurantUsageCount.get(lunchRest.id) || 0) + 1);
            entries.push({ kind: 'lunch', poi: lunchRest });
          }
        }
      }

      // 茶歇/午休：插在午餐与下午景点之间，锚定下午第一个景点（顺路）。
      // hot/rainy 必排（贴士写明原因）；晴天仅 relaxed 节奏排；intensive 晴天不排。
      const aWx = dayWx?.afternoon;
      const teaMandatory = !!(aWx && (aWx.hot || aWx.rainy));
      const teaOptional = !teaMandatory && preferences.pace === 'relaxed';
      if ((teaMandatory || teaOptional) && cafes.length > 0) {
        const teaRef = afternoonAttrs.length > 0 ? afternoonAttrs[0]! : primaryHotel ?? null;
        if (teaRef) {
          const cafe = this.pickRestaurantOnRoute(cafes, teaRef.latitude, teaRef.longitude, usedCafeIds, preferences, cafeUsageCount);
          if (cafe) {
            usedCafeIds.add(cafe.id);
            cafeUsageCount.set(cafe.id, (cafeUsageCount.get(cafe.id) || 0) + 1);
            const teaNote = aWx?.rainy
              ? '午后有雨，安排室内茶歇避雨休整'
              : aWx?.hot
                ? '午后炎热，安排茶歇避暑补水'
                : '节奏舒缓：午后茶歇小憩';
            entries.push({ kind: 'tea', poi: cafe, note: teaNote });
          }
        }
      }

      for (const attr of afternoonAttrs) entries.push({ kind: 'attraction', poi: attr, slot: 'afternoon' });

      // 晚餐：靠近下午最后一个景点（顺路用餐）；无下午景点时退回上午最后景点
      if (dedupedRestaurants.length > 0) {
        const dinnerRef = afternoonAttrs.length > 0
          ? afternoonAttrs[afternoonAttrs.length - 1]!
          : (morningAttrs.length > 0 ? morningAttrs[morningAttrs.length - 1]! : primaryHotel ?? null);
        if (dinnerRef) {
          const dinnerRest = this.pickRestaurantOnRoute(dedupedRestaurants, dinnerRef.latitude, dinnerRef.longitude, usedRestaurantIds, preferences, restaurantUsageCount);
          if (dinnerRest) {
            usedRestaurantIds.add(dinnerRest.id);
            restaurantUsageCount.set(dinnerRest.id, (restaurantUsageCount.get(dinnerRest.id) || 0) + 1);
            entries.push({ kind: 'dinner', poi: dinnerRest });
          }
        }
      }

      // B4：晚间景点（夜景/夜市/夜间演出等）排到晚餐后，夜晚时段游览
      for (const attr of eveningAttrs) entries.push({ kind: 'attraction', poi: attr, slot: 'evening' });

      sequences.push({ date, hotel: primaryHotel, entries });
    }

    /**
     * 第二步：先并行算完所有交通腿（高德真实路网 → OSRM → 估算，带缓存），
     * 再进容量预排 —— 预排和正式排时读同一份 legMap，两边口径才可能一致
     * （历史上分叉过：预排用 haversine×1.25、排时用真实路网，同一天两种结论）。
     * 腿按「起点POI→终点POI」配对缓存（替代旧的 天:序号 键）：补位/顺延改变条目
     * 序号后腿仍然有效，试排与重排无需重算。
     */
    const legKey = (fromId: string, toId: string) => `${fromId}->${toId}`;
    const legMap = new Map<string, TransportLeg>();
    const pendingLegs: Array<{ key: string; fromLat: number; fromLon: number; toLat: number; toLon: number }> = [];
    const seenPair = new Set<string>();
    sequences.forEach((seq) => {
      let prev: { id: string; lat: number; lon: number } | null = seq.hotel
        ? { id: 'hotel', lat: seq.hotel.latitude, lon: seq.hotel.longitude }
        : null;
      seq.entries.forEach((entry) => {
        if (prev) {
          const key = legKey(prev.id, entry.poi.id);
          if (!seenPair.has(key)) {
            seenPair.add(key);
            pendingLegs.push({
              key,
              fromLat: prev.lat, fromLon: prev.lon,
              toLat: entry.poi.latitude, toLon: entry.poi.longitude,
            });
          }
        }
        prev = { id: entry.poi.id, lat: entry.poi.latitude, lon: entry.poi.longitude };
      });
    });
    if (pendingLegs.length > 0) {
      this.reportProgress(sessionId, 'route', `正在计算 ${pendingLegs.length} 段真实路网交通耗时…`);
    }
    // 高德个人 key 有 QPS 上限：限 4 并发发出，整批并发会被限流，然后静默退回直线估算
    const forEachThrottled = async <T>(items: T[], fn: (item: T) => Promise<void>, concurrency = 4): Promise<void> => {
      let cursor = 0;
      await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (cursor < items.length) await fn(items[cursor++]!);
      }));
    };
    await forEachThrottled(pendingLegs, async (leg) => {
      legMap.set(leg.key, await this.transportLeg(leg.fromLat, leg.fromLon, leg.toLat, leg.toLon));
    });
    /** 配对腿优先；顺延/补位新出现的配对没算过，才降级估算（source=estimate，展示标「约」） */
    const legBetween = (
      fromPoint: { lat: number; lon: number } | null, fromId: string, toId: string,
      toLat: number, toLon: number,
    ): TransportLeg | undefined => {
      if (!fromPoint) return undefined;
      return legMap.get(legKey(fromId, toId))
        ?? this.computeTransport(fromPoint.lat, fromPoint.lon, toLat, toLon);
    };

    /**
     * 第 1.5 步：容量预排（顺延而非丢弃）。
     * 逐天试装：当天装不下的景点顺延到下一天（保持 上午段→午餐前 / 晚餐后 的结构位），
     * 末天装不下的进入 overflow 池，第四步补位时统一再分配。
     * 修复「第一天排满、后面几天没内容」：景点不再因某天预算满而凭空消失。
     */
    const dayEndCap = (dayIdx: number, slot?: string) => {
      if (slot === 'evening') return PlanningService.DAY_END_MIN + 90;
      // 暴雨日提前收工（吃玩休息节奏 2026-10-15）：下午降水概率 ≥80% 且判雨时，
      // 下午槽上限提前 90 分钟——装不下的景点走既有顺延/补位机制挪到其它天，
      // 而不是冒雨硬排。
      const wx = perDayWeather[dayIdx]?.ctx;
      if (slot === 'afternoon' && wx?.afternoon.rainy && wx.afternoon.precipPct >= 80) {
        return PlanningService.DAY_END_MIN - 90;
      }
      return PlanningService.DAY_END_MIN;
    };
    /** 单站停留：景点按节奏推断，茶歇 45 分，午/晚餐 75 分（用餐本就是大概量级） */
    const dwellMinOf = (entry: DaySequence['entries'][number]): number =>
      entry.kind === 'attraction'
        ? this.inferVisitDuration('attraction', preferences)
        : entry.kind === 'tea' ? 45 : 75;

    /**
     * 单天时钟推进 —— 容量预排与正式排时共用这一份，两边不可能再出两种结论。
     * 到达 = 上一站结束 + 本段真实车程；本站起点不早于到达（饭点窗口只往后推，
     * 不把人往前拽到还没走到的地方）；超出当日预算的回给调用方处理。
     */
    const walkDayClock = (
      seq: DaySequence, dayIdx: number,
    ): {
      placed: Array<{ entry: DaySequence['entries'][number]; start: number; dwell: number; leg?: TransportLeg }>;
      overflow: DaySequence['entries'];
      endMin: number;
    } => {
      const placed: Array<{ entry: DaySequence['entries'][number]; start: number; dwell: number; leg?: TransportLeg }> = [];
      const overflow: DaySequence['entries'] = [];
      let t = 9 * 60;
      let prev: { lat: number; lon: number } | null = seq.hotel
        ? { lat: seq.hotel.latitude, lon: seq.hotel.longitude }
        : null;
      let prevId = 'hotel';
      for (const entry of seq.entries) {
        const leg = legBetween(prev, prevId, entry.poi.id, entry.poi.latitude, entry.poi.longitude);
        const arrival = t + (leg?.durationMin ?? 0);
        const dwell = dwellMinOf(entry);
        const start = entry.kind === 'attraction'
          ? arrival
          : entry.kind === 'lunch'
            ? Math.max(arrival, 11 * 60)
            : entry.kind === 'tea'
              ? Math.max(arrival, 13.5 * 60)
              : Math.max(arrival, 17.5 * 60);
        // 预算闸只管景点：午/晚餐是结构位，挤掉它等于当天没饭吃，
        // 晚到就晚吃（到达时刻已含真实车程），不删
        if (prev && entry.kind === 'attraction' && start + dwell > dayEndCap(dayIdx, entry.slot)) {
          overflow.push(entry);
          continue; // 装不下：不推进时钟、不更新锚点
        }
        placed.push({ entry, start, dwell, leg });
        prev = { lat: entry.poi.latitude, lon: entry.poi.longitude };
        prevId = entry.poi.id;
        t = start + dwell;
      }
      return { placed, overflow, endMin: t };
    };
    const overflowPool: DaySequence['entries'] = [];
    const normName = (n: string) => (n || '').trim().toLowerCase();
    for (let i = 0; i < dayCount; i++) {
      const seq = sequences[i]!;
      // 溢出的只有景点（预算闸不管餐饮）
      const overflow = walkDayClock(seq, i).overflow;
      if (overflow.length === 0) continue;
      // 顺延项必须从当天序列真正移除：旧实现只把副本插进下一天、原件仍留在当天，
      // 两边都排得下时同一景点会重复出现（同天/跨天）。
      const overflowSet = new Set(overflow);
      seq.entries = seq.entries.filter(e => !overflowSet.has(e));
      if (i + 1 < dayCount) {
        // 顺延到下一天：常规景点插到午餐前（上午段），晚间景点插到晚餐后；
        // 下一天已有同名景点时不再插入（聚类输入已按名去重，这里挡补位/顺延路径）
        const next = sequences[i + 1]!;
        const nextNames = new Set(next.entries.map(e => normName(e.poi.name)));
        const morningLike = overflow
          .filter(e => e.slot !== 'evening' && !nextNames.has(normName(e.poi.name)))
          .map(e => ({ ...e, slot: 'morning' as const }));
        const eveningLike = overflow.filter(e => e.slot === 'evening' && !nextNames.has(normName(e.poi.name)));
        let insertAt = next.entries.findIndex(e => e.kind === 'lunch');
        if (insertAt < 0) insertAt = next.entries.findIndex(e => e.kind === 'dinner');
        if (insertAt < 0) insertAt = next.entries.length;
        next.entries.splice(Math.max(0, insertAt), 0, ...morningLike);
        if (eveningLike.length > 0) {
          const dinIdx = next.entries.findIndex(e => e.kind === 'dinner');
          next.entries.splice(dinIdx < 0 ? next.entries.length : dinIdx + 1, 0, ...eveningLike);
        }
        console.log(`[PlanningService] Day${i + 1} 装不下 ${overflow.length} 个景点，顺延到 Day${i + 2}`);
      } else {
        overflowPool.push(...overflow);
      }
    }

    const formatTime = (min: number) =>
      `${String(Math.floor(min / 60) % 24).padStart(2, '0')}:${String(Math.round(min % 60)).padStart(2, '0')}`;

    /**
     * 第三步：排时间（单天纯函数，可重复执行供试排）。
     * 时钟推进走 walkDayClock（与第 1.5 步容量预排同一份口径）：装不下的进
     * dropped（不再静默消失，第四步补位）。
     */
    const timeDay = (dayIdx: number): { items: ItineraryItem[]; endMin: number; dropped: DaySequence['entries'] } => {
      const seq = sequences[dayIdx]!;
      const items: ItineraryItem[] = [];

      if (dayIdx === 0 && seq.hotel) {
        const checkin = this.convertToItemSync(seq.hotel, 'hotel', seq.date, '08:00', preferences, travelInfo, pricingCtx);
        checkin.tips = [...(checkin.tips || []), '第一天办理入住、寄存行李后出发；早餐建议在酒店或出发途中解决'];
        items.push(checkin);
      } else if (dayIdx > 0 && seq.hotel && seq.entries.length > 0) {
        // 后续每天以「从酒店出发」开篇：起点锚定住宿，时间线/地图上能看出每天从哪出发
        const depart = this.convertToItemSync(seq.hotel, 'hotel', seq.date, '08:30', preferences, travelInfo, pricingCtx);
        depart.tips = [...(depart.tips || []), '从酒店出发，开始今天的行程'];
        items.push(depart);
      }

      const { placed, overflow, endMin } = walkDayClock(seq, dayIdx);
      const dropped = overflow;
      const currentTimeMin = endMin;

      for (const { entry, start, dwell, leg } of placed) {
        const item = this.convertToItemSync(
          entry.poi,
          entry.kind === 'attraction' ? 'attraction' : 'restaurant',
          seq.date, formatTime(start), preferences, travelInfo, pricingCtx,
        );
        if (leg) item.transportFromPrev = leg;
        if (entry.kind === 'attraction') {
          // B5：追加"为何这样排"的天气/时段说明（逐日语境：用当天天气，不再全行程共用 Day1）
          const slotNoteText = this.slotNote({ slot: entry.slot, poi: entry.poi }, perDayWeather[dayIdx]?.ctx ?? null, entry.slot ?? 'morning');
          if (slotNoteText) item.tips = [...(item.tips || []), slotNoteText];
        } else if (entry.kind === 'tea') {
          item.tips = [...(item.tips || []), entry.note || '午后茶歇，稍作休整'];
          // 茶歇在时间线上只占 45 分钟：条目时长/结束时刻跟着排程走，
          // 不能沿用餐厅默认 75 分钟，否则方案里会和下一站时间重叠。
          item.visitDuration = dwell;
          item.endTime = `${seq.date}T${formatTime(start + dwell)}:00`;
        }
        items.push(item);
      }

      // 每天以酒店收尾（住宿锚点）：
      // - 有实质行程（≥1 个非酒店条目）→ 追加「返回酒店休整」；
      // - 当天完全没排进行程点（POI 池不足）→ 追加酒店自由活动锚点，
      //   保证任何一天都不会是空白，用户也能在地图/时间线上看到每天的住宿。
      // 房费只计一次（_summarizePricing 取首个酒店报价 × 晚数），不会因逐日条目重复计价。
      if (seq.hotel) {
        const hasNonHotelItem = items.some(it => it.name !== seq.hotel!.name);
        if (hasNonHotelItem) {
          // 时刻必须单调：末站到晚就如实更晚，不为了「22 点前回酒店」把收尾排到末站之前
          const retTimeMin = currentTimeMin + 30;
          const retItem = this.convertToItemSync(seq.hotel, 'hotel', seq.date, formatTime(retTimeMin), preferences, travelInfo, pricingCtx);
          retItem.tips = [...(retItem.tips || []), '今日行程结束，返回酒店休整'];
          // 次日早餐提示（末天收尾无「次日」，不加）
          if (dayIdx < dayCount - 1) {
            retItem.tips = [...(retItem.tips || []), '次日早餐建议在酒店解决，或出发前顺路吃本地早点'];
          }
          items.push(retItem);
        } else if (items.length === 0) {
          const leisureItem = this.convertToItemSync(seq.hotel, 'hotel', seq.date, formatTime(10 * 60), preferences, travelInfo, pricingCtx);
          leisureItem.tips = [
            ...(leisureItem.tips || []),
            '当天实时数据未覆盖足够的景点，建议酒店休闲或自由探索周边；可在行程里手动添加想去的地点',
          ];
          items.push(leisureItem);
        }
      }

      return { items, endMin: currentTimeMin, dropped };
    };

    const days: PlannedDay[] = [];
    const dayDropped: DaySequence['entries'][] = [];
    for (let i = 0; i < dayCount; i++) {
      const r = timeDay(i);
      days.push({ date: sequences[i]!.date, items: r.items, dayWeather: perDayWeather[i]?.summary });
      dayDropped.push(r.dropped);
    }
    // 末天顺延出来的景点并入补位池
    if (overflowPool.length > 0 && dayCount > 0) {
      dayDropped[dayCount - 1]!.push(...overflowPool);
    }

    /**
     * 第四步：每日完整性补位。
     * 被时间预算挤出的景点按「地理最近且有余额的天」尝试回填：对该天试排，
     * 试排能容纳（该景点不再被挤出）才接受。保证多天行程里景点均匀铺满，
     * 而不是集中在头几天、后面几天空空荡荡。
     */
    const nearestDistToDay = (d: number, poi: RawPOI): number => {
      const seq = sequences[d]!;
      const points: Coordinates[] = seq.entries.map(e => ({ latitude: e.poi.latitude, longitude: e.poi.longitude }));
      if (seq.hotel) points.push({ latitude: seq.hotel.latitude, longitude: seq.hotel.longitude });
      if (points.length === 0) points.push(center);
      return Math.min(...points.map(p => this.haversineKm(p.latitude, p.longitude, poi.latitude, poi.longitude)));
    };
    for (let srcDay = 0; srcDay < dayCount; srcDay++) {
      const from = dayDropped[srcDay]!;
      if (from.length === 0) continue;
      const stillDropped: DaySequence['entries'] = [];
      for (const entry of from) {
        // 已在任何一天排入的景点不再补位：补位只做「挪位」，不做「复制」
        const alreadyScheduled = days.some(d =>
          d.items.some(it => it.poiId === entry.poi.id || normName(it.name) === normName(entry.poi.name)));
        if (alreadyScheduled) {
          console.log(`[PlanningService] 补位跳过「${entry.poi.name}」：已排入其他天`);
          continue;
        }
        let placed = false;
        const order = Array.from({ length: dayCount }, (_, d) => d)
          .sort((a, b) => nearestDistToDay(a, entry.poi) - nearestDistToDay(b, entry.poi));
        for (const d of order) {
          const seq = sequences[d]!;
          const trialEntry: DaySequence['entries'][number] = { ...entry, slot: entry.slot === 'evening' ? 'evening' : 'morning' };
          const trial = [...seq.entries];
          let insertAt = trialEntry.slot === 'evening'
            ? trial.findIndex(e => e.kind === 'dinner') + 1
            : trial.findIndex(e => e.kind === 'lunch');
          if (insertAt <= 0) insertAt = trial.length;
          trial.splice(insertAt, 0, trialEntry);
          const saved = seq.entries;
          seq.entries = trial;
          const ret = timeDay(d);
          if (!ret.dropped.some(de => de.poi.id === trialEntry.poi.id)) {
            days[d] = { date: seq.date, items: ret.items, dayWeather: perDayWeather[d]?.summary };
            dayDropped[d] = ret.dropped;
            placed = true;
            console.log(`[PlanningService] 补位: 「${trialEntry.poi.name}」排入 Day${d + 1}`);
            break;
          }
          seq.entries = saved; // 试排失败回滚，尝试下一天
        }
        if (!placed) stillDropped.push(entry);
      }
      dayDropped[srcDay] = stillDropped;
    }

    /**
     * 第五步：顺延/补位改变了邻接关系，最终序列里会冒出预取时还不存在的配对。
     * 给这些配对补算真实路网再重排一次时刻，最终顺序里的腿就不再有「猜」的；
     * 仍拿不到的（无 key / 两级都挂）才留在 estimate，展示侧标「约」。
     */
    const latePairs: Array<{ key: string; fromLat: number; fromLon: number; toLat: number; toLon: number }> = [];
    const lateSeen = new Set<string>();
    sequences.forEach((seq) => {
      let prev: { id: string; lat: number; lon: number } | null = seq.hotel
        ? { id: 'hotel', lat: seq.hotel.latitude, lon: seq.hotel.longitude }
        : null;
      seq.entries.forEach((entry) => {
        if (prev) {
          const key = legKey(prev.id, entry.poi.id);
          if (!legMap.has(key) && !lateSeen.has(key)) {
            lateSeen.add(key);
            latePairs.push({ key, fromLat: prev.lat, fromLon: prev.lon, toLat: entry.poi.latitude, toLon: entry.poi.longitude });
          }
        }
        prev = { id: entry.poi.id, lat: entry.poi.latitude, lon: entry.poi.longitude };
      });
    });
    if (latePairs.length > 0) {
      await forEachThrottled(latePairs, async (leg) => {
        legMap.set(leg.key, await this.transportLeg(leg.fromLat, leg.fromLon, leg.toLat, leg.toLon));
      });
      for (let i = 0; i < dayCount; i++) {
        const r = timeDay(i);
        days[i] = { date: sequences[i]!.date, items: r.items, dayWeather: perDayWeather[i]?.summary };
      }
    }

    const attractionTotal = days.reduce((n, d) => n + d.items.filter(it => it.type === 'attraction').length, 0);
    const mealTotal = days.reduce((n, d) => n + d.items.filter(it => it.type === 'restaurant').length, 0);
    const daysWithAttractions = days.filter(d => d.items.some(it => it.type === 'attraction')).length;
    this.reportProgress(
      sessionId,
      'schedule',
      `已编排完成：${dayCount} 天 · ${attractionTotal} 个景点 · ${mealTotal} 次用餐`,
    );
    console.log(
      `[PlanningService] 每日完整性: ${daysWithAttractions}/${dayCount} 天有景点安排，` +
      `补位后仍未排入 ${dayDropped.reduce((n, l) => n + l.length, 0)} 个景点（POI 池/时间预算所限）`,
    );

    return { days, pois: allPois, ...(farPoiNames.length ? { farPoiNames } : {}) };
  }

  /**
   * 住宿锚定优选（2026-10-15「从住宿开始规划」）：旧实现盲取搜索结果第一个，
   * 可能离全部景点几十公里。这里以景点加权质心距离为主权重，叠加评分、
   * 偏好匹配与名称可信度综合选主酒店，之后每天行程围绕该酒店聚类编排。
   */
  private pickPrimaryHotel(
    hotels: RawPOI[],
    attractions: RawPOI[],
    prefs: TripPreferences,
    /** 落位参照点（机场/车站/指定景点/市中心）：给了就以它为锚，不再用景点质心 */
    anchor?: { label: string; latitude: number; longitude: number }
  ): RawPOI | undefined {
    if (hotels.length === 0) return undefined;

    // 用户在筛选卡里点名的酒店是明确决定，直接采用（距离/评分不再推翻用户选择）
    for (const wanted of prefs.stayWishlist ?? []) {
      const hit = hotels.find((h) => wishNameMatch(h.name, wanted));
      if (hit) return hit;
    }

    // 景点加权质心：排序靠前的景点（代表性强/评分高）权重更高
    let wSum = 0;
    let latSum = 0;
    let lonSum = 0;
    attractions.slice(0, 12).forEach((a, i) => {
      const w = 12 - i;
      wSum += w;
      latSum += a.latitude * w;
      lonSum += a.longitude * w;
    });
    const cLat = anchor?.latitude ?? (wSum > 0 ? latSum / wSum : (attractions[0]?.latitude ?? hotels[0]!.latitude));
    const cLon = anchor?.longitude ?? (wSum > 0 ? lonSum / wSum : (attractions[0]?.longitude ?? hotels[0]!.longitude));

    let best = hotels[0]!;
    let bestScore = -Infinity;
    for (const h of hotels) {
      // 距离主权重：每远 1km 扣 10 分，10km 外归零；有落位锚时距离即用户诉求，权重翻倍
      const dist = this.haversineKm(cLat, cLon, h.latitude, h.longitude);
      const distScore = anchor ? Math.max(0, 160 - dist * 16) : Math.max(0, 100 - dist * 10);
      const blended = this.effectiveRating(h, 'hotel');
      let score = distScore + (blended > 0 ? blended : SCORING.routePick.ratingFallback) * 6;

      const hay = `${h.name} ${(h.tags || []).join(' ')}`.toLowerCase();
      if (prefs.seaside && /(海|滩|湾|beach|bay|coast|seaside|ocean)/i.test(hay)) score += SCORING.hotel.seaside;
      if (prefs.pool && /(泳池|游泳池|pool|swimming)/i.test(hay)) score += SCORING.hotel.pool;
      if (prefs.hotelTier === 'luxury' && /(豪华|五星|resort|residence)/i.test(hay)) score += SCORING.hotel.luxuryTier;
      if (prefs.hotelTier === 'budget' && /(青旅|民宿|客栈|经济|hostel)/i.test(hay)) score += SCORING.hotel.budgetTier;
      // 名称可信度加分：正规酒店业态词（压民宿公寓/杂项噪音）
      if (/(酒店|饭店|宾馆|度假村|hotel|resort|suites|inn)/i.test(hay)) score += 6;

      if (score > bestScore) {
        bestScore = score;
        best = h;
      }
    }
    return best;
  }

  /**
   * 选择距离参考点最近且未被使用的餐厅（顺路餐厅）
   * 综合评分 = 距离(60%) + 评分(25%) + 偏好匹配(15%)
   * 结合用户喜好（菜系/预算/海景）和网上推荐（评分/评价数）
   */
  private pickRestaurantOnRoute(
    restaurants: RawPOI[],
    refLat: number,
    refLon: number,
    usedIds: Set<string>,
    prefs: TripPreferences,
    usageCount?: Map<string, number>,
    /** 雨天传 'indoor'：给已打 indoor 标签的候选加分（无室内候选时自然回落） */
    indoorHint?: 'indoor'
  ): RawPOI | null {
    if (restaurants.length === 0) return null;

    let candidates = restaurants.filter(r => !usedIds.has(r.id));
    if (candidates.length === 0) {
      if (!usageCount || usageCount.size === 0) return null;
      let minUse = Infinity;
      for (const [, count] of usageCount) {
        if (count < minUse) minUse = count;
      }
      candidates = restaurants.filter(r => (usageCount.get(r.id) || 0) <= minUse);
      if (candidates.length === 0) candidates = restaurants;
    }

    let best = candidates[0] ?? null;
    let bestScore = -Infinity;
    for (const r of candidates) {
      const dist = this.haversineKm(refLat, refLon, r.latitude, r.longitude);
      const distScore = Math.max(0, SCORING.routePick.distanceBase - dist * SCORING.routePick.distanceScale);
      // 评分采用本地评论聚合分混合（无本地评论时退回默认口径）
      const blended = this.effectiveRating(r, 'restaurant');
      const ratingScore = (blended > 0 ? blended : SCORING.routePick.ratingFallback) * SCORING.routePick.ratingScale;
      let prefScore = 0;
      const hay = `${r.name} ${(r.tags || []).join(' ')}`.toLowerCase();
      if (prefs.cuisine) {
        const re = new RegExp(prefs.cuisine, 'i');
        if (re.test(hay)) prefScore += SCORING.routePick.cuisineMatch;
      }
      if (prefs.seaside && /(海|海景|beach|seafood|海鲜)/i.test(hay)) prefScore += SCORING.routePick.seasideMatch;
      if (prefs.budget === 'low' && /(小吃|快餐|平价|local|经济)/i.test(hay)) prefScore += SCORING.routePick.budgetMatch;
      if (prefs.budget === 'high' && /(精致|高档|fine|dining|luxury)/i.test(hay)) prefScore += SCORING.routePick.budgetMatch;
      // 筛选卡点名的餐厅优先排入（用户明确选过，压过顺路距离分）
      if (prefs.foodWishlist?.some((w) => wishNameMatch(r.name, w))) prefScore += SCORING.routePick.wishMatch;
      if (indoorHint === 'indoor' && (r.tags || []).includes('indoor')) prefScore += SCORING.routePick.cuisineMatch;

      const usePenalty = (usageCount?.get(r.id) || 0) * SCORING.routePick.reusePenalty;
      const totalScore =
        distScore * SCORING.routePick.distanceWeight + ratingScore * SCORING.routePick.ratingWeight + prefScore - usePenalty;
      if (totalScore > bestScore) {
        bestScore = totalScore;
        best = r;
      }
    }
    return best;
  }

  /**
   * 阶段2（请求路径内）：媒体装配 —— 纯本地读，不发任何网络请求。
   *
   * 取图优先级：媒体库本地上传/精选图 > POI 缓存中已落盘的回填图（wikimedia）。
   * 两级都未命中的 POI 进入 missing 列表，交由 backfillMediaBackground 离线回填。
   * 同时从媒体库带出评论（最新3条）与视频（≤5条）供行程卡片直读。
   */
  private collectMediaForDays(
    days: PlannedDay[],
    entry: CacheEntry | null,
    /** 缓存三桶之外的图源直通（茶歇 cafe 等）：poiId → 实拍图，查缓存无果后兜底 */
    extraImagesByPoiId?: Map<string, string[]>,
  ): {
    imageMap: Map<string, string[]>;
    missing: Array<{ poiId?: string; type: ItineraryItem['type']; name: string; nameEn?: string; latitude: number; longitude: number }>;
  } {
    // 收集所有唯一 POI（含坐标，去重）
    const poiSet = new Map<string, {
      poiId?: string;
      type: ItineraryItem['type'];
      name: string;
      nameEn?: string;
      lat: number;
      lon: number;
    }>();
    for (const day of days) {
      for (const item of day.items) {
        const key = `${item.type}-${item.itemId}`;
        if (!poiSet.has(key)) {
          poiSet.set(key, {
            poiId: item.poiId,
            type: item.type,
            name: item.name,
            nameEn: item.nameEn,
            lat: item.latitude,
            lon: item.longitude,
          });
        }
      }
    }

    const imageMap = new Map<string, string[]>();
    const missing: Array<{ poiId?: string; type: ItineraryItem['type']; name: string; nameEn?: string; latitude: number; longitude: number }> = [];

    for (const [key, info] of poiSet) {
      // 1. 媒体库按来源档逐级读：本地上传 → 飞猪官图(curated) → 端口/高德回填(web)
      //    → wikimedia。只认 user/wikimedia 会让 2026-12-10 新链写入的图全部不可见。
      let images = travelMediaStore.imageUrls(info.type, info.name, 'user', entry?.destination);
      if (images.length === 0) {
        images = travelMediaStore.imageUrls(info.type, info.name, 'curated', entry?.destination);
      }
      if (images.length === 0) {
        images = travelMediaStore.imageUrls(info.type, info.name, 'web', entry?.destination);
      }
      if (images.length === 0) {
        images = travelMediaStore.imageUrls(info.type, info.name, 'wikimedia', entry?.destination);
      }
      // 2. POI 缓存中已落盘的回填图（旧数据兜底）
      if (images.length === 0 && info.poiId) {
        images = this.findCachedPOIImages(entry, info.type, info.poiId);
      }
      // 3. 缓存外直通图源（茶歇 cafe 等）：POI 搜索时已抓到的实拍图
      if (images.length === 0 && info.poiId && extraImagesByPoiId) {
        images = extraImagesByPoiId.get(info.poiId) ?? [];
      }

      // 只有**完全没图**的 POI 才进回填队列（视频/评论已下线，不再是回填判据）
      if (images.length > 0) imageMap.set(key, images);
      else {
        missing.push({
          poiId: info.poiId,
          type: info.type,
          name: info.name,
          nameEn: info.nameEn,
          latitude: info.lat,
          longitude: info.lon,
        });
      }
    }

    console.log(`[PlanningService] 媒体装配(本地直读): ${imageMap.size}/${poiSet.size} 个POI有图`);
    return { imageMap, missing };
  }

  /** 自动回填开关：TRAVEL_MEDIA_BACKFILL=off 时只走管理员手动触发/本地上传 */
  private static readonly AUTO_BACKFILL_ENABLED =
    (process.env.TRAVEL_MEDIA_BACKFILL ?? 'on').toLowerCase() !== 'off';

  /**
   * POI 媒体补全：补齐**照片**（缺图才补，已有就跳过）。
   * 供 /travel/media/backfill 与旅行数据维护服务调用。
   *
   * 返回本次实际新增的数量——调用方（数据维护服务）据此汇报「补了什么、补了几条」。
   *
   * 2026-10-12：视频与评论随视频能力下线移除，媒体库只剩照片一类；
   * 但返回结构保留 videos/reviews 恒为 0，避免调用方（维护服务 + 其前端快照接口）
   * 为了一个永远是 0 的字段去改类型。
   */
  async backfillMediaForPoi(
    name: string,
    type: ItineraryItem['type'],
    latitude?: number,
    longitude?: number,
    destination?: string,
    nameEn?: string,
  ): Promise<{ images: number; videos: number; reviews: number }> {
    const coords =
      latitude !== undefined && longitude !== undefined ? { latitude, longitude } : undefined;
    const before = travelMediaStore.aggregate(type, name, destination);

    if (!before || before.imageCount === 0) {
      // 统一图源链（2026-12-10）：端口 → 国内高德实拍 / 国外 Wikimedia
      let fetched = await this.fetchSingleWithRetry(name, type, latitude, longitude, destination, nameEn);
      if (fetched.length === 0) {
        // 长尾 POI 高清图库图（Unsplash/Pexels）：目的地+类别词
        fetched = await this.fetchStockImagesFor(type, name, destination);
      }
      if (fetched.length > 0) {
        const localized = await travelMediaStore.localizeAndAttach(type, name, fetched, coords, undefined, destination);
        return { images: localized.length, videos: 0, reviews: 0 };
      }
    }
    return { images: 0, videos: 0, reviews: 0 };
  }

  /**
   * 阶段2.5（后台，不阻塞请求）：缺图 POI 的离线回填。
   * Wikimedia 抓取（复用原有校验链）成功后同时写入媒体库与 POI 缓存，
   * 下次规划请求路径内直接命中。同目的地同时只跑一轮（并发 3）。
   */
  private backfillInFlight = new Set<string>();
  private backfillMediaBackground(
    missing: Array<{ poiId?: string; type: ItineraryItem['type']; name: string; nameEn?: string; latitude: number; longitude: number }>,
    entry: CacheEntry | null,
  ): void {
    const tag = entry?.destination ?? 'unknown';
    if (this.backfillInFlight.has(tag)) {
      console.log(`[PlanningService] 后台媒体回填进行中，跳过本次: ${tag}`);
      return;
    }
    this.backfillInFlight.add(tag);
    console.log(`[PlanningService] 后台媒体回填启动: ${tag}，${missing.length} 个POI（不阻塞当前请求）`);

    void (async () => {
      const CONCURRENCY = 3;
      let cursor = 0;
      const worker = async (): Promise<void> => {
        while (true) {
          const idx = cursor++;
          if (idx >= missing.length) return;
          const info = missing[idx]!;
          const coords = { latitude: info.latitude, longitude: info.longitude };
          try {
            // 三类媒体各自判断「缺不缺」、互不阻塞：缺图补图、缺视频抓视频、
            // 缺评论抓口碑。任一失败只影响自己那一项，不牵连其余。
            const agg = travelMediaStore.aggregate(info.type, info.name, entry?.destination);

            if (!agg || agg.imageCount === 0) {
              // 统一图源链（2026-12-10）：端口 → 国内高德实拍 / 国外 Wikimedia
              let fetched = await this.fetchSingleWithRetry(info.name, info.type, info.latitude, info.longitude, entry?.destination, info.nameEn);
              if (fetched.length === 0) {
                // 长尾 POI 高清图库图（Unsplash/Pexels）：目的地+类别词，专业摄影图
                fetched = await this.fetchStockImagesFor(info.type, info.name, entry?.destination);
              }
              if (fetched.length > 0) {
                // 先落地本机（内容寻址去重）再回写 POI 缓存：这样载荷里带的就是本地
                // 资产路径，前端不再依赖第三方图床，弱网/离线也能出图。
                const localized = await travelMediaStore.localizeAndAttach(
                  info.type,
                  info.name,
                  fetched,
                  coords,
                  undefined,
                  entry?.destination,
                );
                // 同步写回 POI 缓存（请求路径内的旧数据兜底层）
                if (entry && info.poiId) {
                  poiCache.updatePOIImages(entry.destination, info.type, info.poiId, localized);
                }
              }
            }

          } catch { /* 单点失败不影响整体 */ }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, missing.length) }, () => worker()));
      console.log(`[PlanningService] 后台媒体回填完成: ${tag}`);
    })().finally(() => this.backfillInFlight.delete(tag));
  }

  /**
   * 图库高清图（Unsplash/Pexels，2026-12-02 接入）：长尾 POI 的质量主力源。
   * 查询词 = 目的地 + 类别词（图库站不收录具体小 POI，专名搜索必空）；
   * 失败静默为空，由调用方继续走国内高德/国外 Wikimedia 兜底。
   */
  private async fetchStockImagesFor(
    type: string,
    poiName: string,
    destination?: string,
  ): Promise<string[]> {
    const query = stockQueryFor(type, poiName, destination);
    try {
      const hits = await fetchStockPhotoUrls(query, 3);
      if (hits.length > 0) return hits;
    } catch { /* 图库源不可用，走下方端口兜底 */ }
    // 2026-12-09 实测：Pexels 无 key（401）、Unsplash napi 403，图库源整条链路
    // 返回空，调用方只能落到裸必应。这里把同一个「目的地+类别」查询词交给已经
    // 可用的图片搜索端口，至少保证配图真实、清晰、与目的地对齐。
    if (this.imageSearch) {
      try {
        const viaPort = await this.imageSearch.searchImages(query, 3);
        const clean = (viaPort ?? []).filter(
          (u) => typeof u === 'string' && /^https?:/i.test(u) && isCleanImageUrl(u),
        );
        if (clean.length > 0) {
          console.log(`[StockPhotos] 图库源不可用，图片搜索端口补位 "${query}": ${clean.length} 张`);
          return clean.slice(0, 3);
        }
      } catch { /* 端口失败则交调用方继续兜底 */ }
    }
    return [];
  }

  /**
   * 单 POI 图片抓取：失败自动重试 1 次（300ms 起指数退避）
   * 仅由后台回填调用，不再出现在请求路径上。
   */
  private async fetchSingleWithRetry(
    poiName: string,
    type: string,
    lat?: number,
    lon?: number,
    destination?: string,
    nameEn?: string,
  ): Promise<string[]> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        const images = await this.fetchRealImages(poiName, type, lat, lon, destination, nameEn);
        if (images.length > 0) return images;
      } catch (err) {
        lastErr = err;
        if (attempt < 2) {
          await new Promise((r) => setTimeout(r, 300 * attempt));
        }
      }
    }
    // 第二次结果若无图也返回空，交由上层跳过；网络失败则抛出
    if (lastErr !== undefined) throw lastErr;
    return [];
  }

  /**
   * 从 POI 缓存条目中取出某 POI 已落盘的图片
   */
  private findCachedPOIImages(
    entry: CacheEntry | null,
    type: ItineraryItem['type'],
    poiId?: string,
  ): string[] {
    if (!entry || !poiId) return [];
    const listKey = `${type}s` as keyof CacheEntry['data'];
    const list = entry.data[listKey];
    if (!list) return [];
    // 2026-10-15 高德实拍图退役：新搜索不再种子实拍图，但 7 天期磁盘缓存里
    // 还烤着旧的高德图 URL（aos-comment.amap.com / store.is.autonavi.com），
    // 读取时按 host 过滤丢弃，缓存自然过期后这段就是空过滤。
    // 2026-12-02 FSQ 实拍图同款退役：400x300 平台小图观感差，缓存里烤着的
    // FSQ URL（4sqi.net/foursquare.com）同样读取时丢弃，交给图库回填链。
    return (list.find((p) => p.id === poiId)?.images ?? [])
      .filter((u) => !/^https?:\/\/[^/]*(amap|autonavi)\.com\//i.test(u))
      .filter((u) => !/4sqi\.net|foursquare/i.test(u));
  }

  /**
   * 将本地媒体装配回行程数据：只挂图片。
   * 2026-10-12：评论/视频能力下线后，这里不再有第二类媒体可装配。
   */
  private enrichDaysWithMedia(
    daysRaw: PlannedDay[],
    imageMap: Map<string, string[]>,
  ): PlannedDay[] {
    return daysRaw.map(day => ({
      ...day,
      items: day.items.map(item => {
        const images = imageMap.get(`${item.type}-${item.itemId}`);
        if (!images || images.length === 0) return item;
        return { ...item, images };
      }),
    }));
  }

  /**
   * 同步版本 convertToItem（纯数据构建）
   * 图片/评论/视频在阶段2通过 collectMediaForDays 本地装配
   */
  private convertToItemSync(
    poi: RawPOI,
    type: ItineraryItem['type'],
    date: string,
    time: string,
    preferences: TripPreferences,
    travelInfo: TravelInfo,
    pricingCtx: import('./pricing-service.js').PricingContext
  ): ItineraryItem {
    const startTime = `${date}T${time}:00`;
    const images: string[] = []; // 图片留空，阶段2并行填充

    const visitMin = this.inferVisitDuration(type, preferences);
    const [hh, mm] = time.split(':').map(n => parseInt(n, 10));
    const endTotalMin = (hh ?? 0) * 60 + (mm ?? 0) + visitMin;
    const endTime = `${date}T${String(Math.floor(endTotalMin / 60) % 24).padStart(2, '0')}:${String(endTotalMin % 60).padStart(2, '0')}:00`;

    let priceQuote: PriceQuote;
    if (type === 'hotel') priceQuote = pricingService.quoteHotel(poi.name, poi.tags || [], pricingCtx);
    else if (type === 'attraction') priceQuote = pricingService.quoteAttraction(poi.name, poi.tags || [], pricingCtx);
    else priceQuote = pricingService.quoteRestaurant(poi.name, poi.tags || [], pricingCtx);

    const priceInfo = this._formatPriceInfo(priceQuote);

    const baseItem: ItineraryItem = {
      itemId: `${type}-${poi.id}-${Date.now()}`,
      poiId: poi.id,
      type,
      name: poi.name,
      nameEn: poi.nameEn,
      description: this.generateDescription(poi, type, preferences),
      startTime,
      endTime,
      visitDuration: visitMin,
      tips: this.generateItemTips(poi, type, preferences, travelInfo),
      bookingNote: this.generateBookingNote(poi, type, preferences),
      latitude: poi.latitude,
      longitude: poi.longitude,
      rating: poi.rating || 0,
      priceInfo,
      address: poi.address || `${poi.name}地址`,
      phone: (() => { const t = (poi.raw?.tags) as Record<string,string>|undefined; return t?.['phone'] || t?.['contact:phone'] || t?.['telephone'] || '暂无公开电话'; })(),
      openingHours: (() => {
        const osmHours = (poi.raw?.tags as Record<string,string>|undefined)?.['opening_hours'];
        if (osmHours) return osmHours;
        return type === 'hotel' ? '24小时前台 · 14:00入住 12:00退房' :
               type === 'attraction' ? '开放时间请以现场公示为准' : '开放时间请以现场公示为准';
      })(),
      tags: this.generateTags(type, poi.rating || 0, preferences),
      images,
      splatUrl: poi.splatUrl,
      priceQuote,
    };

    if (type === 'hotel') {
      baseItem.pricePerNight = priceQuote.finalPrice;
      baseItem.starRating = (poi.rating && poi.rating > 0) ? Math.min(5, Math.max(1, Math.round(poi.rating))) : undefined;
      const amenitySet = new Set<string>(['WiFi', '空调', '独立卫浴']);
      const osmAmenities = (poi.raw?.tags) as Record<string,string> | undefined;
      if (osmAmenities) {
        if (osmAmenities['swimming_pool']) amenitySet.add('泳池');
        if (osmAmenities['wifi'] || osmAmenities?.['internet_access']) amenitySet.add('WiFi');
        if (osmAmenities['parking']) amenitySet.add('停车场');
        if (osmAmenities['restaurant']) amenitySet.add('餐厅');
        if (osmAmenities['air_conditioning']) amenitySet.add('空调');
      }
      if (preferences.seaside) amenitySet.add('海景房');
      if (preferences.pool) amenitySet.add('泳池');
      if (preferences.kids) amenitySet.add('亲子设施');
      if (preferences.elderly) amenitySet.add('无障碍');
      const amenities = Array.from(amenitySet);
      baseItem.rooms = [
        { name: '标准间', pricePerNight: priceQuote.finalPrice, capacity: 2, amenities, image: '' },
        { name: '豪华房', pricePerNight: Math.round(priceQuote.finalPrice * 1.4), capacity: 2, amenities: [...amenities, '观景窗'], image: '' },
      ];
    } else if (type === 'attraction') {
      baseItem.ticketPrice = priceQuote.finalPrice;
      baseItem.category = this.inferCategory(poi.tags || [], preferences);
    } else if (type === 'restaurant') {
      baseItem.avgPrice = priceQuote.finalPrice;
      baseItem.priceLevel = baseItem.avgPrice < 50 ? 1 : baseItem.avgPrice < 100 ? 2 : 3;
      baseItem.cuisine = preferences.cuisine || this.inferCuisine(poi.tags || [], poi.name);
      baseItem.menuItems = [
        { name: '招牌推荐', price: priceQuote.finalPrice, desc: '招牌菜品', image: '', isSignature: true, tag: '招牌' },
        { name: '经典菜', price: Math.round(priceQuote.finalPrice * 0.7), desc: '经典做法', image: '', isSignature: true, tag: '必点' },
      ];
    }

    return baseItem;
  }

  /**
   * 按地理位置将景点聚类到各天，并在每天内优化游览顺序
   *
   * 算法：
   * 1. K-means 聚类：将景点按位置分到 N 天（N=dayCount）
   * 2. 每天内最近邻排序：从酒店/中心出发，每次选最近的下一个点
   */
  private clusterAttractionsByGeo(
    attractions: RawPOI[],
    dayCount: number,
    startPoint: Coordinates,
    maxPerDay: number,
    /** 心愿点名单，透传给逐日截断（点名的地方不被容量截掉） */
    wishedNames?: string[]
  ): RawPOI[][] {
    // 去重：按名称（忽略大小写/空格）去除重复景点
    const seenNames = new Set<string>();
    const deduped: RawPOI[] = [];
    for (const a of attractions) {
      const key = (a.name || '').trim().toLowerCase();
      if (key && !seenNames.has(key)) {
        seenNames.add(key);
        deduped.push(a);
      }
    }
    attractions = deduped;

    if (attractions.length === 0) return Array.from({ length: dayCount }, () => []);

    const result: RawPOI[][] = Array.from({ length: dayCount }, () => []);

    // 如果景点少于天数：按距起点远近顺序逐日分配（避免全堆在第一天）
    if (attractions.length <= dayCount) {
      const sorted = [...attractions].sort((a, b) =>
        this.haversineKm(startPoint.latitude, startPoint.longitude, a.latitude, a.longitude) -
        this.haversineKm(startPoint.latitude, startPoint.longitude, b.latitude, b.longitude));
      sorted.forEach((attr, idx) => {
        result[idx % dayCount]?.push(attr);
      });
      this.reorderDays(result, dayCount, startPoint, maxPerDay, wishedNames);
      return result;
    }

    // ===== Step 1: farthest-first 初始化聚类中心（确定性与散布性兼顾）=====
    // 首个中心取距起点最近的景点；其后每轮选「距已有中心最小距离最大」的点，
    // 避免旧网格初始化（经度只按 i%3 摆 3 列）在天数>3 时中心重叠、聚出空簇。
    const centroids: Array<{ lat: number; lon: number }> = [];
    {
      const first = attractions.reduce((best, a) => {
        const d = this.haversineKm(startPoint.latitude, startPoint.longitude, a.latitude, a.longitude);
        const bd = this.haversineKm(startPoint.latitude, startPoint.longitude, best.latitude, best.longitude);
        return d < bd ? a : best;
      }, attractions[0]!);
      centroids.push({ lat: first.latitude, lon: first.longitude });
      while (centroids.length < dayCount) {
        let far = attractions[0]!;
        let farDist = -1;
        for (const a of attractions) {
          const minD = Math.min(...centroids.map(c => this.haversineKm(a.latitude, a.longitude, c.lat, c.lon)));
          if (minD > farDist) {
            farDist = minD;
            far = a;
          }
        }
        centroids.push({ lat: far.latitude, lon: far.longitude });
      }
    }

    // ===== Step 2: K-means 迭代（最多10轮）=====
    const clusters: number[] = new Array(attractions.length).fill(0);

    for (let iter = 0; iter < 10; iter++) {
      // 分配每个点到最近的中心
      let changed = false;
      for (let i = 0; i < attractions.length; i++) {
        const a = attractions[i]!;
        let bestCluster = 0;
        let bestDist = Infinity;
        for (let c = 0; c < dayCount; c++) {
          const dist = this.haversineKm(a.latitude, a.longitude, centroids[c]!.lat, centroids[c]!.lon);
          if (dist < bestDist) {
            bestDist = dist;
            bestCluster = c;
          }
        }
        if (clusters[i] !== bestCluster) {
          clusters[i] = bestCluster;
          changed = true;
        }
      }

      // 更新聚类中心
      for (let c = 0; c < dayCount; c++) {
        const members = attractions.filter((_, i) => clusters[i] === c);
        if (members.length > 0) {
          centroids[c] = {
            lat: members.reduce((s, m) => s + m.latitude, 0) / members.length,
            lon: members.reduce((s, m) => s + m.longitude, 0) / members.length,
          };
        }
      }

      if (!changed) break; // 收敛
    }

    // ===== Step 3: 将聚类结果分配到每天 =====
    for (let i = 0; i < attractions.length; i++) {
      const cluster = clusters[i] ?? 0;
      result[cluster]?.push(attractions[i]!);
    }

    // ===== Step 3.5: 空簇回收：从最大簇借走离空簇中心最近的点 =====
    for (let c = 0; c < dayCount; c++) {
      if ((result[c]?.length ?? 0) > 0) continue;
      let biggest = -1;
      let biggestLen = 1;
      for (let d = 0; d < dayCount; d++) {
        if ((result[d]?.length ?? 0) > biggestLen) {
          biggestLen = result[d]!.length;
          biggest = d;
        }
      }
      if (biggest < 0) break;
      let stealIdx = -1;
      let stealDist = Infinity;
      for (let j = 0; j < result[biggest]!.length; j++) {
        const p = result[biggest]![j]!;
        const d = this.haversineKm(p.latitude, p.longitude, centroids[c]!.lat, centroids[c]!.lon);
        if (d < stealDist) {
          stealDist = d;
          stealIdx = j;
        }
      }
      if (stealIdx >= 0) {
        result[c]!.push(result[biggest]!.splice(stealIdx, 1)[0]!);
      }
    }

    // ===== Step 4: 每天内按最近邻 + 2-opt 优化顺序 =====
    this.reorderDays(result, dayCount, startPoint, maxPerDay, wishedNames);

    // 处理未被分配的景点（被 maxPerDay 截断的，重新分配到有空位的日期）
    // 用 ID 集合追踪已分配的景点，避免重复添加
    const assignedIds = new Set<string>();
    for (let d = 0; d < dayCount; d++) {
      for (const poi of result[d] ?? []) {
        if (poi.id) assignedIds.add(poi.id);
      }
    }
    const unassigned = attractions.filter(a => !assignedIds.has(a.id));
    const touchedDays = new Set<number>();
    unassigned.forEach((attr) => {
      // 找有空位且距离该景点最近的日期加入
      let bestDay = -1;
      let bestDist = Infinity;
      for (let d = 0; d < dayCount; d++) {
        if ((result[d]?.length ?? 0) >= maxPerDay) continue;
        const dayPois = result[d] ?? [];
        if (dayPois.length === 0) {
          bestDay = d;
          break;
        }
        // 计算到该日期已有景点的最近距离
        const minDist = Math.min(...dayPois.map(p => this.haversineKm(p.latitude, p.longitude, attr.latitude, attr.longitude)));
        if (minDist < bestDist) {
          bestDist = minDist;
          bestDay = d;
        }
      }
      if (bestDay >= 0) {
        result[bestDay]!.push(attr);
        touchedDays.add(bestDay);
      }
    });

    // 补位后受影响的天重跑排序（否则补进去的点会破坏最优邻接序）
    if (touchedDays.size > 0) {
      this.reorderDays(result, dayCount, startPoint, maxPerDay, wishedNames);
    }

    console.log(`[PlanningService] 地理聚类完成: ${result.map((d, i) => `Day${i+1}:${d.length}个景点`).join(', ')}`);
    return result;
  }

  /**
   * 每天内排序：从起点最近邻出发，再做 2-opt 改进（开放式路径，消除交叉），
   * 最后截断到 maxPerDay。天数少、点少，2-opt 全量扫描代价可忽略。
   */
  private reorderDays(
    result: RawPOI[][],
    dayCount: number,
    startPoint: Coordinates,
    maxPerDay: number,
    /** 心愿点名单：截断只砍非心愿点（用户点名的地方不能因为「今天排满了」被丢掉） */
    wishedNames?: string[]
  ): void {
    const wished = (p: RawPOI | undefined): boolean =>
      !!p && (wishedNames ?? []).some((w) => wishNameMatch(p.name, w));
    const pathLen = (arr: RawPOI[]): number => {
      let s = 0;
      let prev: Coordinates = startPoint;
      for (const p of arr) {
        s += this.haversineKm(prev.latitude, prev.longitude, p.latitude, p.longitude);
        prev = { latitude: p.latitude, longitude: p.longitude };
      }
      return s;
    };

    for (let d = 0; d < dayCount; d++) {
      const dayPois = result[d]!;
      if (dayPois.length <= 1) continue;

      // 最近邻：从起点出发
      const ordered: RawPOI[] = [];
      const visited = new Set<number>();
      let current: Coordinates = startPoint;
      for (let count = 0; count < dayPois.length; count++) {
        let bestIdx = -1;
        let bestDist = Infinity;
        for (let j = 0; j < dayPois.length; j++) {
          if (visited.has(j)) continue;
          const dist = this.haversineKm(current.latitude, current.longitude, dayPois[j]!.latitude, dayPois[j]!.longitude);
          if (dist < bestDist) {
            bestDist = dist;
            bestIdx = j;
          }
        }
        if (bestIdx >= 0) {
          visited.add(bestIdx);
          const chosen = dayPois[bestIdx]!;
          ordered.push(chosen);
          current = { latitude: chosen.latitude, longitude: chosen.longitude };
        }
      }

      // 2-opt 改进：若反转某段能缩短路径则采纳（有守卫上限，防极端退化）
      let improved = true;
      let guard = 0;
      while (improved && guard++ < 20) {
        improved = false;
        const base = pathLen(ordered);
        for (let i = 0; i < ordered.length - 1; i++) {
          for (let k = i + 1; k < ordered.length; k++) {
            const cand = [...ordered.slice(0, i), ...ordered.slice(i, k + 1).reverse(), ...ordered.slice(k + 1)];
            if (pathLen(cand) < base - 1e-9) {
              ordered.length = 0;
              ordered.push(...cand);
              improved = true;
              break;
            }
          }
          if (improved) break;
        }
      }

      // 截断只砍非心愿点：尾部排不进去时，与窗口内最后一个「非心愿」点位交换位置，
      // 保住用户点名的地方（路径顺序仍连续——换的是同一条游览序列上的槽位）
      const kept = ordered.slice(0, maxPerDay);
      for (let i = maxPerDay; i < ordered.length; i++) {
        if (!wished(ordered[i])) continue;
        const swapIdx = [...kept].reverse().findIndex((p) => !wished(p));
        if (swapIdx < 0) break; // 窗口内全是心愿点：容量所限，只能顺延到别的天
        const from = kept.length - 1 - swapIdx;
        const tmp = kept[from]!;
        kept[from] = ordered[i]!;
        ordered[i] = tmp;
      }
      result[d] = kept; // 限制每天最大数量
    }
  }

  /**
   * 格式化价格显示文本
   *  - 优惠时：¥实付 (原价¥xx · 优惠yy)
   *  - 无优惠：¥原价
   *  - 免费：免费
   */
  private _formatPriceInfo(q: PriceQuote): string {
    return formatQuotePriceInfo(q);
  }

  // ======================== 辅助方法 ========================

  private generateImages(type: string, poiName: string, lat?: number, lon?: number): Promise<string[]> {
    return this.fetchRealImages(poiName, type, lat, lon);
  }

  /**
   * 可达源配图：宿主注入的搜索端口（search-api/上游聚合）。
   *
   * 2026-12-10 必应直抓退役（用户定调：图源统一 + 质量升级）：链路收敛为
   * 飞猪官图（curated 种子）→ 搜索端口 → Wikimedia 兜底。返回空数组表示
   * 端口没拿到图，由调用方决定是否再试 Wikimedia（兜底）。
   */
  private async fetchReachableImages(
    poiName: string,
    qualifier?: string,
    destination?: string,
    nameEn?: string,
    lat?: number,
    lon?: number,
  ): Promise<string[]> {
    const domestic = lat != null && lon != null && isDomesticPoint(lat, lon);
    const query = buildPoiImageQuery(destination, poiName, qualifier, nameEn, domestic);
    if (!(poiName || '').replace(/[()（）·•・]/g, ' ').trim()) return [];
    if (this.imageSearch) {
      try {
        const viaPort = await this.imageSearch.searchImages(query, BING_MAX_IMAGES);
        // 端口结果此前只校验协议，水印站/图标类 URL 全放行；与原必应分支共用同一道净化
        const clean = (viaPort ?? []).filter((u) => typeof u === 'string' && /^https?:/i.test(u) && isCleanImageUrl(u));
        if (clean.length > 0) {
          console.log(`[ImageSearch] ${query}: 搜索端口命中 ${clean.length} 张`);
          return clean.slice(0, BING_MAX_IMAGES);
        }
      } catch { /* 端口失败：交调用方走 Wikimedia 兜底 */ }
    }
    return [];
  }

  /**
   * Wikimedia 是否可达（带 10 分钟窗口缓存）。
   *
   * 探测本身用极轻量的 siteinfo 查询，且复用已有的双通道 `wikimediaJson`
   * （直连 + v6 代理并行取首个非空），所以"不可达"也能在 3s 内判定，
   * 而不是等完整搜索链跑完的 10~12s。
   */
  private async wikiImagesReachable(): Promise<boolean> {
    const now = Date.now();
    if (now - this.wikiImagesProbedAt < WIKI_IMAGES_PROBE_TTL_MS) {
      return this.wikiImagesReachableCache;
    }
    this.wikiImagesProbedAt = now;
    const probe = await this.wikimediaJson(
      'https://commons.wikimedia.org/w/api.php?action=query&format=json&meta=siteinfo',
      WIKI_IMAGES_PROBE_TIMEOUT_MS,
    );
    this.wikiImagesReachableCache = probe != null;
    console.log(
      this.wikiImagesReachableCache
        ? '[ImageSearch] Wikimedia 可达，兜底源已启用（10 分钟内复用该结论）'
        : '[ImageSearch] Wikimedia 不可达，配图仅走可达源（10 分钟内不再探测）',
    );
    return this.wikiImagesReachableCache;
  }

  /**
   * 高德 POI 实拍（国内兜底，2026-12-10 恢复）：搜索端口落空时用
   * v3 place/text extensions=all 的 photos（商家/游客实拍）补位。
   * 命中判定 = 名称互含 + 坐标 ≤15km（lat/lon 是 POI 自身坐标，同一地点
   * 距离应极小；主要防同名不同城）。失败/未命中返回空，不抛错。
   */
  private async fetchAmapPoiPhotos(
    poiName: string,
    lat?: number,
    lon?: number,
  ): Promise<string[]> {
    if (!AMAP_KEY) return [];
    const name = poiName.replace(/[（(].*?[)）]/g, '').trim();
    if (!name || !/[\u4e00-\u9fa5]/.test(name)) return [];
    try {
      const params = new URLSearchParams({
        key: AMAP_KEY,
        keywords: name,
        offset: '10',
        page: '1',
        output: 'json',
        extensions: 'all', // photos 只在 all 档返回
      });
      const res = await amapThrottledFetch(`${AMAP_POI_BASE}?${params.toString()}`);
      if (!res.ok) return [];
      const j = (await res.json()) as {
        status?: string;
        pois?: Array<{
          name?: string;
          location?: string;
          photos?: Array<{ title?: string; url?: string }>;
        }>;
      };
      if (j.status !== '1' || !Array.isArray(j.pois)) return [];
      let best: (typeof j.pois)[number] | null = null;
      for (const p of j.pois) {
        const pn = (p.name || '').trim();
        if (!pn) continue;
        if (!pn.includes(name) && !name.includes(pn)) continue;
        if (lat != null && lon != null && p.location) {
          const [lngC, latC] = p.location.split(',').map(Number);
          if (Number.isFinite(latC) && Number.isFinite(lngC)) {
            // 高德返回 GCJ-02，与内部 WGS-84 坐标比对前先转换
            const wgs = gcj02ToWgs84(latC, lngC);
            if (this.haversineKm(lat, lon, wgs.latitude, wgs.longitude) > 15) continue;
          }
        }
        best = p;
        break;
      }
      if (!best) return [];
      const urls = (best.photos ?? [])
        .map((p) => (p.url ?? '').trim())
        .filter((u) => /^https?:/i.test(u));
      return [...new Set(urls)].slice(0, 4);
    } catch {
      return [];
    }
  }

  /**
   * 获取 POI 的真实图片（多重地理+名称校验，确保图片对应真实地点）
   *
   * 三阶段策略（从最准确到兜底）：
   * 1. **搜索端口**：宿主注入的图片搜索（SearchApi→Bing + VLM 重排），质量最高
   * 2. **国内 = 高德实拍 / 国外 = Wikimedia geosearch → 文本搜索**：
   *    geosearch 在 POI 坐标 1.5km 范围内搜索带图片的 Wiki 实体（准确度最高），
   *    文本搜索 + 名称匹配兜底
   * 3. **过滤规则**：
   *    - 最小尺寸 640x480（排除图标/标记/小图）
   *    - 文件名黑名单：map、icon、logo、flag、pin、marker、symbol、svg
   *    - 名称白名单：必须包含 POI 名关键词（中文或英文/拼音）
   *    - GPS 校验（如有 EXIF GPS，必须在 POI 50km 范围内）
   */
  private async fetchRealImages(
    poiName: string,
    type: string,
    lat?: number,
    lon?: number,
    destination?: string,
    nameEn?: string,
  ): Promise<string[]> {
    if (!poiName) return [];

    const MIN_WIDTH = WIKI_MIN_WIDTH;
    const MIN_HEIGHT = WIKI_MIN_HEIGHT;
    const MAX_RADIUS_KM = WIKI_GPS_MAX_RADIUS_KM;
    const poiNameClean = poiName.replace(/[()（）·•・]/g, '').trim();
    const poiNameHasCJK = /[\u4e00-\u9fa5]/.test(poiNameClean);
    const nameEnClean = (nameEn ?? '').replace(/[()（）·•・]/g, '').trim();
    // 文本检索同样要带目的地：坐标锚定（geosearch）不受影响，纯文本路必须自证归属
    const destClean = (destination ?? '').replace(/\s+/g, '').trim();
    const textQuery =
      destClean && destClean !== '未指定' && !poiNameClean.includes(destClean)
        ? `${destClean} ${nameEnClean || poiNameClean}`
        : nameEnClean || poiNameClean;

    const isBlocked = (filename: string): boolean =>
      WIKI_BLOCKED_PATTERNS.some(p => p.test(filename));

    /**
     * 计算字符串相似度（基于字符集合重合度）
     */
    const similarity = (a: string, b: string): number => {
      if (!a || !b) return 0;
      const setA = new Set(a.toLowerCase().replace(/\s+/g, ''));
      const setB = new Set(b.toLowerCase().replace(/\s+/g, ''));
      let intersect = 0;
      setA.forEach(c => { if (setB.has(c)) intersect++; });
      return intersect / Math.max(setA.size, setB.size);
    };

    /**
     * 从图片信息中提取名称关键词
     */
    const extractNameFromTitle = (title: string): string => {
      return title
        .replace(/^File:/i, '')
        .replace(/\.(jpg|jpeg|png|webp|gif|svg)$/i, '')
        .replace(/[_-]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    };

    /**
     * 校验图片元数据是否符合 POI
     * [fromGeo] 候选来自 geosearch（已按坐标 1.5km 锚定地点）：中文 POI 名 vs
     * 拉丁文件名的字符集相似度恒为 0——那是跨语言，不是不匹配；此时跳过名称
     * 门槛（GPS 校验仍然兜底）。文本搜索候选无坐标锚定，维持严格名称校验。
     */
    const validateImage = (imageinfo: any, fileTitle: string, fromGeo = false): boolean => {
      const filename = fileTitle.replace(/^File:/i, '');

      // 1. 名称黑名单
      if (isBlocked(filename)) return false;

      // 2. 尺寸过滤
      const w = imageinfo?.width || 0;
      const h = imageinfo?.height || 0;
      if (w > 0 && h > 0 && (w < MIN_WIDTH || h < MIN_HEIGHT)) return false;

      // 3. 名称相似度（至少 30% 字符重合；地理候选跨语言时豁免）
      const nameInTitle = extractNameFromTitle(fileTitle);
      const sim = Math.max(
        similarity(poiNameClean, nameInTitle),
        nameEnClean ? similarity(nameEnClean, nameInTitle) : 0,
      );
      const titleHasCJK = /[\u4e00-\u9fa5]/.test(nameInTitle);
      const crossLanguage = poiNameHasCJK && !titleHasCJK;
      if (sim < 0.3 && !(fromGeo && crossLanguage)) return false;

      // 4. EXIF GPS 校验（如有，必须在 50km 内）
      if (lat !== undefined && lon !== undefined && imageinfo?.metadata) {
        const meta = Array.isArray(imageinfo.metadata) ? imageinfo.metadata : [];
        // Wikimedia 返回的 metadata 数组里可能包含 GPS 字段
        const gpsLat = parseFloat(String(meta.find((m: any) => m?.name === 'GPSLatitude')?.value || 'NaN'));
        const gpsLon = parseFloat(String(meta.find((m: any) => m?.name === 'GPSLongitude')?.value || 'NaN'));
        if (!isNaN(gpsLat) && !isNaN(gpsLon)) {
          const dist = this.haversineKm(lat, lon, gpsLat, gpsLon);
          if (dist > MAX_RADIUS_KM) {
            console.log(`[ImageFilter] 拒绝: ${filename} (GPS距离${dist.toFixed(1)}km超限)`);
            return false;
          }
        }
      }

      return true;
    };

    try {
      // ===== 阶段0：可达源优先（实测连通性决定顺序，不是"哪个源更权威"）=====
      // Wikimedia 在本机网络下每次都要白等 10~12s 超时，放前面等于让每个 POI
      // 先付一轮罚金；必应图片实测 0.55s。宿主注入的搜索端口优先于内置抓取。
      const reachable = await this.fetchReachableImages(poiName, imageQualifierFor(type, poiName), destination, nameEn, lat, lon);
      if (reachable.length > 0) return reachable;

      // Wikimedia 只做国外（2026-12-10 用户定调）：国内 POI 的兜底换回高德实拍
      // （v3 place/text extensions=all 的 photos，商家/游客实拍），先经搜索端口
      // ——端口图质量更高（用户确认），高德只补位。
      if (lat != null && lon != null && isDomesticPoint(lat, lon)) {
        const amapPhotos = await this.fetchAmapPoiPhotos(poiName, lat, lon);
        if (amapPhotos.length > 0) {
          console.log(`[ImageSearch] ${poiName}: 高德实拍兜底 ${amapPhotos.length} 张`);
        }
        return amapPhotos;
      }

      // Wikimedia 是兜底源：不可达时直接跳过，别让每个 POI 都先付一轮超时罚金
      if (!(await this.wikiImagesReachable())) {
        console.log(`[ImageSearch] ${poiName}: 跳过 Wikimedia（本机网络不可达）`);
        return [];
      }

      // ===== 阶段1：Wikimedia geosearch（按坐标）=====
      // geosearch 返回的是百科「条目」标题，需先取条目配图清单得到 File: 标题，
      // 再查 Commons imageinfo（旧实现把条目标题直接当 Commons File 查，必然落空）
      if (lat !== undefined && lon !== undefined) {
        const geoResults = await this.wikimediaGeosearch(poiName, lat, lon, 1500);
        if (geoResults.length > 0) {
          console.log(`[ImageSearch] ${poiName}: geosearch命中${geoResults.length}个实体`);
          const validImages = await this.fetchImagesFromWikiArticles(
            geoResults,
            (info, title) => validateImage(info, title, true),
          );
          if (validImages.length >= 2) return validImages;
          // 不够则继续尝试
          if (validImages.length === 1) {
            const stage2 = await this.wikimediaTextSearch(textQuery, lat, lon, validateImage);
            return [...validImages, ...stage2].slice(0, 4);
          }
        }
      }

      // ===== 阶段2：Wikimedia 文本搜索 + 坐标校验 =====
      const textResults = await this.wikimediaTextSearch(textQuery, lat, lon, validateImage);
      if (textResults.length > 0) return textResults;

      // 阶段3 全部失败，返回空数组（前端将回退到地标通用图）
      console.log(`[ImageSearch] ${poiName}: 未找到匹配的真实图片`);
      return [];
    } catch (err) {
      console.warn(`[ImageSearch] ${poiName} 失败:`, err instanceof Error ? err.message : err);
      return [];
    }
  }

  /**
   * 维基百科条目 → 条目配图（两段式）：
   * en.wikipedia prop=images 取条目内 File: 清单 → Commons imageinfo 取真实 URL。
   * 图片经过过滤器初筛（旗帜/地图/站点图标等全站共用文件不进入校验）。
   */
  private async fetchImagesFromWikiArticles(
    articleTitles: string[],
    validate?: (info: any, fileTitle: string) => boolean,
  ): Promise<string[]> {
    if (articleTitles.length === 0) return [];
    const fileTitles: string[] = [];
    const params = new URLSearchParams({
      action: 'query',
      titles: articleTitles.slice(0, 10).join('|'),
      prop: 'images',
      imlimit: '40',
      format: 'json',
      origin: '*',
    });
    const data = await this.wikimediaJson(`https://en.wikipedia.org/w/api.php?${params.toString()}`, 5000) as {
      query?: { pages?: Record<string, { images?: Array<{ title: string }> }> };
    } | null;
    if (!data) return [];
    {
      const pages = data.query?.pages || {};
      for (const pageId in pages) {
        for (const img of pages[pageId]?.images ?? []) {
          const title = img.title;
          if (!title || !/^File:/i.test(title)) continue;
          const lower = title.toLowerCase();
          if (
            /flag|map|icon|logo|symbol|coat[_-]?of[_-]?arms|locator|pictogram|edit-?|ambox|question_book|padlock|commons-logo|wikipedia|wikivoyage|wikidata|osm|notice/.test(lower)
          ) {
            continue;
          }
          if (!fileTitles.includes(title)) fileTitles.push(title);
        }
      }
    }
    if (fileTitles.length === 0) return [];
    return await this.fetchImageUrlsByTitles(fileTitles, validate);
  }

  /** VLM 排序单次看图的独立超时（与候选池/补库预算分开计） */
  private static readonly COVER_VLM_TIMEOUT_MS = 12_000;

  /**
   * Wikimedia/Wikidata API 取 JSON：默认出口与 IPv6 定向两路并发，任一路先
   * 拿到合法 JSON 即用（默认出口结果优先）。原因：国内网络 IPv4 出口到
   * Wikimedia 常被重置或静默丢包（实测 ECONNRESET ~11s / 无响应），而
   * 移动/联通 IPv6 出口可达（实测 <1s）；Node fetch 默认解析走不通，等它
   * 失败再串行重试会把延迟翻倍。两路都落空返回 null，调用方按「未命中」处理。
   */
  private async wikimediaJson(urlStr: string, timeoutMs: number): Promise<any | null> {
    const winner = await this.firstNonNull([
      this.wikimediaFetchJson(urlStr, timeoutMs),
      this.wikimediaV6Json(urlStr, timeoutMs),
    ]);
    return winner ?? null;
  }

  /** 任一路先拿到非空 JSON 即胜出；全部落空返回 undefined（各路按契约不 reject） */
  private async firstNonNull(ps: Array<Promise<any | null>>): Promise<any | null | undefined> {
    return new Promise((resolve) => {
      let pending = ps.length;
      let settled = false;
      for (const p of ps) {
        p.then((v) => {
          if (settled) return;
          if (v != null) {
            settled = true;
            resolve(v);
          } else if (--pending === 0) {
            settled = true;
            resolve(undefined);
          }
        });
      }
    });
  }

  /** 默认网络栈的 fetch：网络层失败（超时/重置/拒连）或 HTTP ≥400 返回 null */
  private async wikimediaFetchJson(urlStr: string, timeoutMs: number): Promise<any | null> {
    try {
      const res = await fetch(urlStr, {
        headers: { 'User-Agent': USER_AGENT },
        signal: AbortSignal.timeout(timeoutMs),
      });
      return res.ok ? await res.json() : null;
    } catch {
      return null;
    }
  }

  /** IPv6 定向请求（node:https，family=6）：主机无 IPv6 记录或网络不通时快速失败返回 null */
  private wikimediaV6Json(urlStr: string, timeoutMs: number): Promise<any | null> {
    return new Promise((resolve) => {
      let u: URL;
      try {
        u = new URL(urlStr);
      } catch {
        return resolve(null);
      }
      const req = https.request(
        {
          host: u.hostname,
          family: 6,
          path: `${u.pathname}${u.search}`,
          method: 'GET',
          headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            try {
              if ((res.statusCode ?? 500) >= 400) return resolve(null);
              resolve(JSON.parse(Buffer.concat(chunks).toString('utf-8')));
            } catch {
              resolve(null);
            }
          });
        },
      );
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(null));
      req.end();
    });
  }

  /**
   * 强制刷新目的地封面（管理端）：驱逐缓存 → 重建本地图库（候选池含网搜
   * 风景源 + VLM 排序）→ 新旧不同时登记升级映射。历史卡片烤死的旧
   * URL 经 /travel/media/assets 与 /travel/media/remote 出口的升级映射自动
   * 换发新封面；客户端海报另会活取当前封面，磁盘缓存也不会钉死旧图。
   * 解析失败返回 url: undefined（不回写旧值，下次规划自然重试）。
   */
  async refreshDestinationCover(
    destName: string,
    center?: Coordinates,
    attractionNames: string[] = [],
  ): Promise<{ url?: string; changed: boolean }> {
    const stale = destinationCoverStore.peek(destName);
    destinationCoverStore.evict(destName);
    // 强制刷新同时重建本地图库（旧图文件仍在磁盘，历史卡片地址不受影响）
    destinationCoverStore.resetPool(destName);
    const url = await this.resolveDestinationCover(destName, center, attractionNames);
    // 驱逐后 resolveDestinationCover 内部看不到旧图，升级映射在此登记
    if (url && stale && stale.url !== url) {
      destinationCoverStore.markSuperseded(destName, stale.url);
    }
    return { url, changed: !!url && !!stale && stale.url !== url };
  }

  /**
   * 存量行程封面分流（2026-12-05）：用户的所有行程卡面图要求互不相同——
   * 不论是否同一目的地。按创建先后保留第一份的封面，其余凡是与前面重复的
   * 一律换成没出现过的封面。
   *
   * 两个阶段：
   *   1. 先用本地预置图库里没被用过的图即时分流（纯内存，零网络）——调用方在拼
   *      资料库响应前同步执行这一段，本次响应就能看到部分卡片换图；
   *   2. 图库不够的再补库/解析新图（网络，后台进行），完成后下次刷新即生效。
   *
   * 幂等：封面已互不相同的用户直接跳过；同一 actor 同时只跑一份。失败静默。
   */
  async diversifyPlanCoversForActor(actorId: string): Promise<number> {
    if (!actorId || this.coverDiversifyInFlight.has(actorId)) return 0;
    this.coverDiversifyInFlight.add(actorId);
    try {
      const summaries = travelPlanStore
        .listSummariesForActor(actorId, 50)
        .filter((s) => !!s.coverImage && !!s.destination);
      // 旧→新：每张卡面图只归最早那份行程
      summaries.sort((a, b) => a.createdAt - b.createdAt);
      const assigned = new Set<string>();
      const assignedHashes = new Set<string>();
      const duplicated: typeof summaries = [];
      for (const s of summaries) {
        const cover = s.coverImage!;
        const hash = this.localAssetHash(cover);
        if (assigned.has(cover) || (hash && assignedHashes.has(hash))) duplicated.push(s);
        else {
          assigned.add(cover);
          if (hash) assignedHashes.add(hash);
        }
      }
      if (duplicated.length === 0) return 0;

      let updated = 0;
      // 阶段1：本地图库里还没用过的图直接分流（无网络）
      const pending: typeof summaries = [];
      for (const s of duplicated) {
        const next = this.pickPooledCover(s.destination, assigned, assignedHashes);
        if (next && travelPlanStore.updateCover(s.planId, next.url)) {
          assigned.add(next.url);
          const hash = next.sha256 ?? this.localAssetHash(next.url);
          if (hash) assignedHashes.add(hash);
          updated++;
        } else {
          pending.push(s);
        }
      }
      if (pending.length === 0) return updated;

      // 阶段2：图库不够 → 补库/解析新图（后台继续，不阻塞本次响应）
      for (const s of pending) {
        const plan = travelPlanStore.getForActor(actorId, s.planId);
        if (!plan) continue;
        const url = await this.resolveDestinationCover(
          plan.destination || s.destination,
          plan.center,
          this.attractionNamesOf(plan),
          { avoidUrls: [...assigned] },
        );
        if (!url) continue;
        const hash = this.localAssetHash(url);
        if (assigned.has(url) || (hash && assignedHashes.has(hash))) continue;
        if (travelPlanStore.updateCover(s.planId, url)) {
          assigned.add(url);
          if (hash) assignedHashes.add(hash);
          updated++;
        }
      }
      return updated;
    } catch (err) {
      console.warn(
        "[ImageSearch] 存量行程封面分流失败:",
        err instanceof Error ? err.message : err,
      );
      return 0;
    } finally {
      this.coverDiversifyInFlight.delete(actorId);
    }
  }

  /**
   * 启动后的封面分流维护：延迟扫描所有 actor，把存量「多份行程同图」逐份换成
   * 没出现过的封面（不区分目的地）。延迟是为了不跟启动期初始化抢网络；失败
   * 静默，下次启动或打开资料库时再补。TRAVEL_COVER_DIVERSIFY=off 可关闭。
   */
  scheduleCoverDiversification(delayMs = 15_000): void {
    if ((process.env.TRAVEL_COVER_DIVERSIFY ?? "on").toLowerCase() === "off") return;
    const timer = setTimeout(() => {
      void this.diversifyAllPlanCovers();
    }, delayMs);
    timer.unref?.();
  }

  /** 全量扫描（启动维护）：逐个 actor 执行封面分流，单 actor 失败不影响其它 */
  async diversifyAllPlanCovers(): Promise<number> {
    let updated = 0;
    for (const actorId of travelPlanStore.listActorIds()) {
      updated += await this.diversifyPlanCoversForActor(actorId);
    }
    // 预热图库：有行程但图库不满 6 张的目的地，启动后顺手补齐（限 6 个，低并发）
    await this.warmDestinationPools();
    return updated;
  }

  /**
   * 预热目的地预置图库：把「有历史行程、但图库还不满」的目的地补到目标张数，
   * 这样之后打开资料库/再规划时封面选择全是本地零网络。单次最多处理 6 个
   * 目的地，避免启动期大规模抓图；剩余的下次启动或首次规划时自然补齐。
   */
  async warmDestinationPools(limit = 6): Promise<number> {
    const dests = new Map<string, string>();
    for (const s of travelPlanStore.listSummaries(50)) {
      const dest = (s.destination ?? "").trim();
      if (dest) dests.set(destinationCoverKey(dest), dest);
    }
    let warmed = 0;
    for (const [key, dest] of dests) {
      if (warmed >= limit) break;
      if (destinationCoverStore.listPool(key).length >= PlanningService.COVER_POOL_TARGET) continue;
      const plan = travelPlanStore.findByDestination(dest);
      await this.fillDestinationPool(
        dest,
        plan ? this.attractionNamesOf(plan) : [],
        PlanningService.COVER_POOL_TARGET,
      );
      warmed++;
    }
    return warmed;
  }

  /** 从行程里取前 3 个景点名：换封面时作为候选池的景点锚定词 */
  private attractionNamesOf(plan: Pick<StoredTravelPlan, "days">): string[] {
    const names: string[] = [];
    for (const day of plan.days ?? []) {
      for (const item of day.items ?? []) {
        if (item.type === "attraction" && item.name) names.push(item.name);
        if (names.length >= 3) return names;
      }
    }
    return names;
  }

  /** 同一 actor 的封面分流任务只跑一份（防止资料库/行程列表并发触发叠加） */
  private coverDiversifyInFlight = new Set<string>();

  /** 候选池内存缓存：同一目的地多次规划/补库时不必重复打外网 */
  private coverPoolCache = new Map<string, { urls: string[]; webHits: string[]; ts: number }>();
  private static readonly COVER_POOL_TTL_MS = 12 * 60 * 60 * 1000;

  /** 目的地图库补库任务（同目的地并发去重） */
  private poolFillInFlight = new Map<string, Promise<number>>();
  /** 上一次后台补库尝试时间：失败后 1 小时内不再重复触发，避免每次规划都白等网络 */
  private poolWarmAt = new Map<string, number>();
  private static readonly COVER_POOL_WARM_TTL_MS = 60 * 60 * 1000;
  /** 本地图库：首次目标 6 张、耗尽后每次再扩 6 张、单目的地上限 24 张 */
  private static readonly COVER_POOL_TARGET = 6;
  private static readonly COVER_POOL_GROW_STEP = 6;
  private static readonly COVER_POOL_HARD_LIMIT = 24;
  /** 单次补库时间预算（与行程编排行并行，不额外拖慢主流程） */
  private static readonly COVER_POOL_BUILD_DEADLINE_MS = 14_000;

  /**
   * 解析本次行程要用的封面（本地预置图库优先）。
   *
   * 2026-12-05 用户要求：每一次旅游规划的卡面图都不重复——不论是否同一目的地。
   * 数据流：
   *   1. 目的地图库（pool）里挑一张 URL 和文件内容都没被该用户其它行程用过的；
   *   2. 图库为空或都已被用 → 补库（首次一次生成 6 张，落本机），再挑；
   *   3. 图库仍不够 → 用该目的地的景点实拍兜底；
   *   4. 最后才退回旧主封面（宁可重复也不让卡片空白）。
   *
   * 除首次补库/图库耗尽补库外，后续规划的封面选择零网络。
   */
  private async resolveDestinationCover(
    destName: string,
    center: Coordinates | undefined,
    attractionNames: string[] = [],
    opts: { avoidUrls?: readonly string[] } = {},
  ): Promise<string | undefined> {
    const avoid = new Set((opts.avoidUrls ?? []).filter(Boolean));
    const avoidHashes = this.assetHashesOf(avoid);

    // 0. 旧版数据只有主封面：先收进图库，避免升级后第一单又去外网重抓
    if (destinationCoverStore.listPool(destName).length === 0) {
      const canonical = destinationCoverStore.peek(destName);
      if (canonical) {
        const hash = this.localAssetHash(canonical.url);
        const origin = canonical.originUrl ?? (/^https?:/i.test(canonical.url) ? canonical.url : undefined);
        destinationCoverStore.addToPool(destName, {
          url: canonical.url,
          ...(origin ? { originUrl: origin } : {}),
          ...(hash ? { sha256: hash } : {}),
          source: canonical.source,
        });
      }
    }

    // 1. 本地图库优先
    const pooled = this.pickPooledCover(destName, avoid, avoidHashes);
    if (pooled) {
      this.ensureCanonicalFromPool(destName, pooled);
      this.maybeWarmPoolInBackground(destName, attractionNames);
      return pooled.url;
    }

    // 2. 图库为空/全被用过 → 补库
    const existing = destinationCoverStore.listPool(destName);
    const firstBuild = existing.length === 0;
    // 首次只等第一张（和老链路一样只等一张下载），图库其余在后台慢慢补到 6 张；
    // 图库被用光的场景才同步扩容，避免卡片卡在“没有可用新图”。
    const target = firstBuild
      ? 1
      : Math.min(
          PlanningService.COVER_POOL_HARD_LIMIT,
          existing.length + PlanningService.COVER_POOL_GROW_STEP,
        );
    const t0 = Date.now();
    const added = await this.fillDestinationPool(destName, attractionNames, target);
    if (added > 0) {
      const after = this.pickPooledCover(destName, avoid, avoidHashes);
      if (after) {
        this.ensureCanonicalFromPool(destName, after);
        if (firstBuild) {
          // 首张已可用：剩余图库异步补齐，不拖慢本次规划
          void this.fillDestinationPool(
            destName,
            attractionNames,
            PlanningService.COVER_POOL_TARGET,
          );
        }
        console.log(
          `[ImageSearch] 目的地封面「${destName}」: 本地图库 ${destinationCoverStore.listPool(destName).length} 张` +
          `（本次补 ${added} 张）${avoid.size > 0 ? `，避让已用封面 ${avoid.size} 张` : ''}` +
          ` (${Date.now() - t0}ms)`,
        );
        return after.url;
      }
    }

    // 3. 图库不够 → 该目的地景点实拍兜底（本机已有）
    const poiCover = this.pickPoiFallbackCover(destName, attractionNames, avoid, avoidHashes);
    if (poiCover) return poiCover;

    // 4. 最后退回旧主封面（避免卡片空白）
    const cached = destinationCoverStore.peek(destName);
    if (cached && !avoid.has(cached.url) && !this.coverContentUsed(cached.url, avoid)) {
      return cached.url;
    }
    return cached?.url;
  }

  /** 图库不满时后台补齐（失败 1 小时内不重复触发；不阻塞当前规划） */
  private maybeWarmPoolInBackground(
    destName: string,
    attractionNames: string[],
  ): void {
    if (destinationCoverStore.listPool(destName).length >= PlanningService.COVER_POOL_TARGET) return;
    const key = destinationCoverKey(destName);
    const last = this.poolWarmAt.get(key) ?? 0;
    if (Date.now() - last < PlanningService.COVER_POOL_WARM_TTL_MS) return;
    this.poolWarmAt.set(key, Date.now());
    void this.fillDestinationPool(
      destName,
      attractionNames,
      PlanningService.COVER_POOL_TARGET,
    );
  }

  /** 主封面缺失或过期时用图库里这张补齐（兼容 /travel/media/destination-cover 与老卡片） */
  private ensureCanonicalFromPool(destName: string, entry: CoverPoolRecord): void {
    if (destinationCoverStore.get(destName)) return;
    destinationCoverStore.set(destName, {
      url: entry.url,
      source: entry.source,
      ...(entry.originUrl ? { originUrl: entry.originUrl } : {}),
    });
  }

  /** 从本地图库挑一张该用户还没用过的封面（同步、零网络） */
  private pickPooledCover(
    destination: string,
    avoidUrls: Set<string>,
    avoidHashes: Set<string>,
  ): CoverPoolRecord | null {
    for (const item of destinationCoverStore.listPool(destination)) {
      if (avoidUrls.has(item.url)) continue;
      // 存量池可能混入图库水印站/图标类图（马尔代夫池实测摄图网水印图）：读取时剔掉，
      // 不再当封面；新图入库前也会被同一道过滤器拦下。
      if (item.originUrl && !isCleanImageUrl(item.originUrl)) continue;
      if (destinationCoverStore.resolveSuperseded(item.url)) continue;
      const hash = item.sha256 ?? this.localAssetHash(item.url);
      if (hash && avoidHashes.has(hash)) continue;
      return item;
    }
    return null;
  }

  /**
   * 补齐目的地预置图库：候选池 → 关键词预排序 → VLM 排序 → 并发下载落本地。
   * 同一个目的地同时只跑一份补库任务；返回本次新增张数。
   */
  private async fillDestinationPool(
    destName: string,
    attractionNames: string[],
    target: number,
  ): Promise<number> {
    const key = destinationCoverKey(destName);
    const running = this.poolFillInFlight.get(key);
    if (running) return running;
    const task = this.doFillDestinationPool(destName, attractionNames, target)
      .finally(() => this.poolFillInFlight.delete(key));
    this.poolFillInFlight.set(key, task);
    return task;
  }

  private async doFillDestinationPool(
    destName: string,
    attractionNames: string[],
    target: number,
  ): Promise<number> {
    const t0 = Date.now();
    const deadline = PlanningService.COVER_POOL_BUILD_DEADLINE_MS;
    try {
      const existing = destinationCoverStore.listPool(destName);
      if (existing.length >= target) return 0;
      const existingOrigins = destinationCoverStore.poolOrigins(destName);
      const existingHashes = new Set<string>();
      for (const item of existing) {
        const hash = item.sha256 ?? this.localAssetHash(item.url);
        if (hash) existingHashes.add(hash);
      }

      // 候选池（进程内 12h 复用）
      const pool = await this.collectCoverCandidatesCached(destName, attractionNames, () =>
        Math.max(2_000, deadline - (Date.now() - t0)));
      const candidates = pool.urls.filter((u) => !!u && !existingOrigins.has(u));
      if (candidates.length === 0) return 0;

      // 关键词预排序 + VLM 排序（VLM 不可用/失败回退关键词序）
      const ranked = [...candidates].sort((a, b) => scoreCoverCandidate(b) - scoreCoverCandidate(a));
      const review = ranked.slice(0, 8);
      for (const u of pool.webHits) {
        if (review.length >= 10) break;
        if (!review.includes(u) && candidates.includes(u)) review.push(u);
      }
      const vlmOrder = await this.rankCoversWithVlm(destName, review);
      const ordered = vlmOrder
        ? [...vlmOrder.filter((u) => candidates.includes(u)), ...ranked.filter((u) => !vlmOrder.includes(u))]
        : ranked;

      const dirKey = `dest-cover-${destName}-pool`;
      let added = 0;
      let cursor = 0;
      const worker = async (): Promise<void> => {
        for (;;) {
          const idx = cursor++;
          if (idx >= ordered.length) return;
          if (added >= target - existing.length) return;
          if (Date.now() - t0 > deadline) return;
          const candidate = ordered[idx]!;
          if (!isCleanImageUrl(candidate)) continue;
          if (existingOrigins.has(candidate)) continue;
          if (destinationCoverStore.poolOrigins(destName).has(candidate)) continue;

          const local = await travelMediaStore.saveRemoteAsset(dirKey, candidate, 8_000);
          const url = local ?? candidate;
          const hash = local ? this.localAssetHash(local) : null;
          if (local && hash && (existingHashes.has(hash) || this.poolHasHash(destName, hash))) {
            this.removeLocalAsset(local);
            continue;
          }
          const vlmIdx = vlmOrder ? vlmOrder.indexOf(candidate) : -1;
          const source: DestinationCoverSource =
            vlmIdx >= 0 && vlmIdx < 3 ? 'vlm-pick' : 'web-search';
          const ok = destinationCoverStore.addToPool(destName, {
            url,
            originUrl: candidate,
            ...(hash ? { sha256: hash } : {}),
            source,
          });
          if (!ok) {
            if (local) this.removeLocalAsset(local);
            continue;
          }
          existingOrigins.add(candidate);
          if (hash) existingHashes.add(hash);
          added++;
          if (existing.length + added >= target) return;
        }
      };
      // 并发下载：首张（target=existing+1）只跑 1 路，图库批量补才开 3 路
      const concurrency = target - existing.length >= 3 ? 3 : 1;
      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      return added;
    } catch (err) {
      console.warn(`[ImageSearch] 目的地图库补库失败「${destName}」:`, err instanceof Error ? err.message : err);
      return 0;
    }
  }

  /** 图库里是否已有同内容图（补库并发去重用） */
  private poolHasHash(destination: string, hash: string): boolean {
    return destinationCoverStore.listPool(destination).some((v) => v.sha256 === hash);
  }

  /**
   * 景点实拍兜底：图库候选耗尽时，用本机媒体库里该目的地景点的真实照片补一张。
   * 同时登记进目的地图库，后续行程可复用。
   */
  private pickPoiFallbackCover(
    destName: string,
    attractionNames: string[],
    avoidUrls: Set<string>,
    avoidHashes: Set<string>,
  ): string | null {
    for (const name of attractionNames) {
      const entry = travelMediaStore.get('attraction', name, destName);
      for (const img of entry?.images ?? []) {
        const url = img.url?.trim();
        if (!url || !url.startsWith('/travel/media/assets/')) continue;
        if (avoidUrls.has(url) || destinationCoverStore.resolveSuperseded(url)) continue;
        const hash = this.localAssetHash(url);
        if (hash && avoidHashes.has(hash)) continue;
        destinationCoverStore.addToPool(destName, {
          url,
          ...(img.originUrl ? { originUrl: img.originUrl } : {}),
          ...(hash ? { sha256: hash } : {}),
          source: 'wikimedia',
        });
        return url;
      }
    }
    return null;
  }

  /** 候选池缓存：命中直接复用（同一目的地的第二次及以后规划不重复打外网） */
  private async collectCoverCandidatesCached(
    destName: string,
    attractionNames: string[],
    remaining: () => number,
  ): Promise<{ urls: string[]; webHits: string[] }> {
    const key = destinationCoverKey(destName);
    const hit = this.coverPoolCache.get(key);
    if (hit && Date.now() - hit.ts < PlanningService.COVER_POOL_TTL_MS) {
      return { urls: [...hit.urls], webHits: [...hit.webHits] };
    }
    const pool = await this.collectCoverCandidates(destName, attractionNames, remaining);
    if (pool.urls.length > 0) {
      this.coverPoolCache.set(key, { urls: [...pool.urls], webHits: [...pool.webHits], ts: Date.now() });
      if (this.coverPoolCache.size > 32) {
        const oldest = [...this.coverPoolCache.entries()].sort((a, b) => a[1].ts - b[1].ts)[0];
        if (oldest) this.coverPoolCache.delete(oldest[0]);
      }
    }
    return pool;
  }

  /** 本地资产 URL → 绝对路径（仅 /travel/media/assets/<dir>/<file> 形态） */
  private localAssetPath(url: string): string | null {
    const m = /^\/travel\/media\/assets\/([^/]+)\/([^/]+)$/.exec(url?.trim() ?? '');
    return m ? travelMediaStore.resolveAssetPath(m[1]!, m[2]!) : null;
  }

  /** 本地资产内容哈希（远程 URL/读不到返回 null） */
  private localAssetHash(url: string): string | null {
    const file = this.localAssetPath(url);
    if (!file) return null;
    try {
      return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    } catch {
      return null;
    }
  }

  /** 该封面内容是否已被 avoid 里的某张卡面用过（同图不同 URL 也算；远程/读不到视为未用过） */
  private coverContentUsed(url: string, avoid: Set<string>): boolean {
    const hash = this.localAssetHash(url);
    if (!hash) return false;
    return this.assetHashesOf(avoid).has(hash);
  }

  /** 一组封面里本地资产的哈希集合（远程地址自然跳过） */
  private assetHashesOf(urls: Iterable<string>): Set<string> {
    const out = new Set<string>();
    for (const url of urls) {
      const hash = this.localAssetHash(url);
      if (hash) out.add(hash);
    }
    return out;
  }

  /** 删除本地资产文件（重复图的清理入口） */
  private removeLocalAsset(url: string): void {
    const file = this.localAssetPath(url);
    if (!file) return;
    try {
      fs.unlinkSync(file);
    } catch {
      // 文件已不在 → 视为清理完成
    }
  }


  /**
   * 封面候选池（2026-12-10 维基家族整链退役）：只走宿主图片搜索端口——
   * 「目的地 风景/旅游」网搜 + 招牌景点名网搜，全部并行发起，各自带独立超时
   * （慢源不拖垮快源），去重后截断到 maxCandidates。
   * 维基百科条目主图 / Wikidata P18 / Commons geosearch·文本搜索不再参与封面
   * （用户定调：图源统一 + 封面去图库站）。
   *
   * 返回 urls（候选池）与 webHits（网搜风景命中——供视觉终审名单补位，
   * 见 resolveDestinationCover）。
   */
  private async collectCoverCandidates(
    destName: string,
    attractionNames: string[],
    remaining: () => number,
    maxCandidates = 16,
  ): Promise<{ urls: string[]; webHits: string[] }> {
    const clean = destName.replace(/[（(].*?[)）]/g, '').trim() || destName;
    // 行程招牌景点名搜索（2026-09-28 用户反馈「大理应该是洱海」）：目的地级
    // 搜索词在图库站命中质量不稳定，而行程排序前几的景点名（洱海/崇圣寺三塔）
    // 搜出来的必然是该景点本身——把「用户要的画面」确定性拉进候选池的最短路径。
    const attractionTasks: Array<Promise<string[]>> = [
      // 网搜风景候选（2026-10-15「贵阳封面是张灰暗岩刻」）：按「{目的地} 风景」
      // 拿旅游风景照，与招牌景点同级进优先桶。URL 无 host 限制风险：终选封面
      // 经 saveRemoteAsset 落盘本机，客户端只接触本机资产路径。
      this.coverWebSearchCandidates(clean),
      ...attractionNames
        .filter((n) => n && n.trim() && n.trim() !== clean)
        .slice(0, 3)
        .map((name) => this.portImageSearch(`${clean} ${name.trim()}`, 2)),
    ];
    const tasks = attractionTasks;
    // 网搜风景任务在 attractionTasks[0]（tasks 中的下标据此推算）
    const webSearchIdx = tasks.length - attractionTasks.length;
    const settled = await Promise.allSettled(
      tasks.map((p, i) =>
        this.raceDeadline(
          i === 0 ? p : new Promise<string[]>((resolve) => setTimeout(() => resolve(p as Promise<string[]>), i * 300)),
          Math.max(2_000, remaining()),
        ),
      ),
    );
    // 景点名搜到的图与网搜风景排池首（与目的地强锚定，保证进入 VLM 视野
    // 前 6），其余来源按原顺序跟随，去重后截断
    const attractionResults: string[][] = [];
    const otherResults: string[][] = [];
    let webHits: string[] = [];
    for (let i = 0; i < settled.length; i++) {
      const r = settled[i]!;
      if (r.status !== 'fulfilled' || !Array.isArray(r.value)) continue;
      if (i === webSearchIdx) {
        webHits = r.value;
        // 网搜风景与招牌景点同级进优先桶（attractionResults 排池首）；
        // webHits 另行记录供终审名单补位。曾漏 push 进桶——Wikimedia 不可达
        // 时池子直接空掉，封面刷新恒返 undefined（2026-10-15 探针实证）。
        if (r.value.length > 0) attractionResults.push(r.value);
        continue;
      }
      const bucket = i > webSearchIdx ? attractionResults : otherResults;
      bucket.push(r.value);
    }
    const pool: string[] = [];
    const seen = new Set<string>();
    for (const list of [...attractionResults, ...otherResults]) {
      for (const url of list) {
        if (!url || seen.has(url)) continue;
        seen.add(url);
        pool.push(url);
      }
    }
    const urls = pool.slice(0, maxCandidates);
    const seenUrls = new Set(urls);
    return {
      urls,
      // 网搜风景里被截断挤掉的也要记录（终审补位名单只收最终池内的 URL）
      webHits: webHits.filter((u) => seenUrls.has(u)),
    };
  }

  /** 宿主图片搜索端口直查（封面招牌景点名用）；无端口/失败返回空 */
  private async portImageSearch(query: string, limit: number): Promise<string[]> {
    if (!this.imageSearch) return [];
    try {
      const urls = await this.imageSearch.searchImages(query, limit);
      return (urls ?? []).filter(
        (u) => typeof u === 'string' && /^https?:/i.test(u) && isCleanImageUrl(u),
      );
    } catch {
      return [];
    }
  }

  /**
   * 网搜风景候选（2026-10-15）：封面候选池的网搜补充源。宿主注入的图片
   * 搜索端口（search-api/上游聚合）。两组查询词串行补量，上限 6 张。
   * 返回空数组表示无结果，绝不抛出。
   */
  private async coverWebSearchCandidates(destName: string): Promise<string[]> {
    const queries = [`${destName} 风景`, `${destName} 旅游`];
    const out: string[] = [];
    for (const q of queries) {
      if (out.length >= 6) break;
      // 端口结果统一过滤（水印站 + 图标/地图类文件名 + 去重）
      const pushable = (u: unknown): u is string =>
        typeof u === 'string' && /^https?:/i.test(u)
        && isCleanImageUrl(u) && !out.includes(u);
      // 端口限时 4.5s 竞速（上游搜索 API 慢/挂起不让整链陪葬）
      let portUrls: string[] = [];
      if (this.imageSearch) {
        portUrls = await Promise.race([
          this.imageSearch.searchImages(q, 6).catch(() => [] as string[]),
          new Promise<string[]>((resolve) => setTimeout(() => resolve([]), 4_500)),
        ]) ?? [];
      }
      out.push(...portUrls.filter(pushable));
    }
    return out.slice(0, 6);
  }

  /**
   * 封面候选字节加载（终审看图用）：本地资产直读；远程 URL 走
   * resolveOrFetchRemote 双路下载+磁盘缓存（普通 fetch 在国内 IPv4 出口到
   * wikimedia 全超时——caption 服务 loadImageBytes 的 plain fetch 正因此
   * 拿不到候选图导致终审静默跳过，2026-09-28 改走双路）。
   * 返回压缩后的 base64（宽 ≤640），任何一步失败返回 null。
   */
  private async loadCoverBytes(url: string): Promise<{ base64: string; mime: string } | null> {
    try {
      let buf: Buffer;
      let mime = 'image/jpeg';
      const local = url.match(/^\/travel\/media\/assets\/([^/]+)\/([^/]+)$/);
      if (local) {
        const full = travelMediaStore.resolveAssetPath(local[1]!, local[2]!);
        if (!full) return null;
        buf = await fs.promises.readFile(full);
      } else if (/^https?:\/\//i.test(url)) {
        const hit = await travelMediaStore.resolveOrFetchRemote(url, 15_000);
        if (!hit) return null;
        buf = await fs.promises.readFile(hit.file);
        mime = hit.mime;
      } else {
        return null;
      }
      if (buf.length === 0) return null;
      const compressed = await compressImage(buf, mime);
      return compressed ?? { base64: buf.toString('base64'), mime };
    } catch {
      return null;
    }
  }

  /**
   * 视觉模型排序：把候选封面按「适合做 {目的地} 旅游行程卡封面」的程度从高到低
   * 排序，供本地图库一次预生成多张（不只是挑一张）。主模型不支持视觉/未配置/
   * 超时/失败一律返回 null（调用方回退关键词预排序）。整体失败绝不抛出。
   *
   * 这道闸是选图质量的最终保证：Commons 文本搜索存在同名污染（如「大理」
   * 命中画家 Salvador Dalí 的作品），关键词打分器识别不了这类语义错误，
   * 只有看图才能拒掉。
   */
  private async rankCoversWithVlm(destName: string, urls: string[]): Promise<string[] | null> {
    if (urls.length < 2) return null;
    // 终审通道：主模型有视觉能力直用；无视觉（当前 MiniMax-M3，主链终审恒
    // 缺席——贵阳封面水印图漏网根因之一）降级 SiliconFlow Qwen2.5-VL 侧车，
    // 复用既有 SILICONFLOW_API_KEY（TRAVEL_COVER_VLM_MODEL 可换型号）。
    // 两路都不可用才回退关键词预排序。
    const cfg = resolvePrimaryLlmClientConfig();
    let apiKey = '';
    let baseURL = '';
    let model = '';
    let mainModel = false;
    if (cfg?.apiKey && cfg.model && modelSupportsVision(cfg.model)) {
      apiKey = cfg.apiKey;
      baseURL = cfg.baseURL;
      model = cfg.model;
      mainModel = true;
    } else if (process.env.SILICONFLOW_API_KEY?.trim()) {
      apiKey = process.env.SILICONFLOW_API_KEY.trim();
      baseURL = COVER_VLM_SIDECAR_BASE_URL;
      model = COVER_VLM_SIDECAR_MODEL;
    }
    if (!apiKey || !baseURL || !model) return null;
    try {
      // 并行取字节（串行 6 张曾把终审拖到 15s+）；有一张拿不到就无法保证
      // 序号对齐，整批放弃——曾静默 return null，闸悄悄失效无人知，留痕
      const bytes = await Promise.all(urls.map((u) => this.loadCoverBytes(u)));
      const images: Array<{ base64: string; mime: string }> = [];
      for (let i = 0; i < bytes.length; i++) {
        const img = bytes[i];
        if (!img) {
          console.info(`[ImageSearch] 封面终审放弃: 候选 ${i + 1} 字节加载失败 ${urls[i]}`);
          return null;
        }
        images.push(img);
      }
      const content: OpenAI.Chat.Completions.ChatCompletionContentPart[] = [
        {
          type: 'text',
          text:
            `以下是 ${images.length} 张「${destName}」的候选封面照片（按顺序编号 1~${images.length}）。` +
            '请为旅游行程卡把这些照片从最适合到最不适合排序：最能代表目的地旅游形象（地标/自然风光/城市天际线），' +
            '构图美观、画面干净；排除普通街景、行政区照片、特写人像、室内、杂乱场景，以及画面中带水印/站标/署名文字的图片。',
        },
        ...images.map((img) => ({
          type: 'image_url' as const,
          image_url: { url: `data:${img.mime};base64,${img.base64}` },
        })),
      ];
      const systemPrompt =
        '你是旅游内容选图师。用户给出候选照片和目的地名，你只输出 JSON：' +
        '{"order": [序号...]}。序号是 1 起始的整数，按「最适合做封面」到「最不适合」排序，' +
        '必须包含全部候选且不重复；不要输出任何其他文字。';
      const client = new OpenAI({
        apiKey,
        baseURL,
        timeout: PlanningService.COVER_VLM_TIMEOUT_MS,
        maxRetries: 0,
      });
      const resp = await client.chat.completions.create({
        model,
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content },
        ],
        temperature: 0.2,
        // 思考特性附加参数只对主模型生效（provider 档案表按主模型声明）；
        // SF 侧车是 OpenAI 兼容端点，多余参数可能 400
        ...(mainModel ? bypassChatRequestExtras() : {}),
      });
      // 视觉选图：base64 图片未计入（只统计文本规模），token 偏低估
      auditChatCompletion({
        stage: "travel_plan",
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content },
        ],
        completion: resp,
        model,
      });
      const raw = (resp.choices?.[0]?.message?.content ?? '').trim();
      const m = raw.match(/"order"\s*:\s*\[([^\]]*)\]/);
      if (!m) {
        console.info(`[ImageSearch] 封面排序无有效输出（回退预排序）: ${raw.slice(0, 120) || '(空)'}`);
        return null;
      }
      const idxs = m[1]!
        .split(',')
        .map((s) => Number(s.trim()))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= urls.length)
        .map((n) => n - 1);
      if (idxs.length === 0) {
        console.info(`[ImageSearch] 封面排序序号无效（回退预排序）: ${m[1]}`);
        return null;
      }
      const seen = new Set<number>();
      const ordered: string[] = [];
      for (const idx of idxs) {
        if (seen.has(idx)) continue;
        seen.add(idx);
        ordered.push(urls[idx]!);
      }
      // VLM 可能漏掉部分候选：按原顺序补齐，保证排序完整
      for (let i = 0; i < urls.length; i++) {
        if (!seen.has(i)) ordered.push(urls[i]!);
      }
      return ordered;
    } catch (err) {
      console.info(
        `[ImageSearch] 封面排序失败（回退预排序）: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    }
  }

  /** 在 ms 毫秒预算内竞速：超时返回 null（底层请求留给 AbortSignal 自行收尾） */
  private async raceDeadline<T>(p: Promise<T>, ms: number): Promise<T | null> {
    if (ms <= 500) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms); });
    try {
      return await Promise.race([p, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Wikimedia 地理搜索：返回指定坐标 1.5km 范围内的所有 Wiki 条目标题
   */
  private async wikimediaGeosearch(poiName: string, lat: number, lon: number, radiusMeters: number = 1500): Promise<string[]> {
    const url = `https://en.wikipedia.org/w/api.php?action=query&list=geosearch&gscoord=${lat}|${lon}&gsradius=${radiusMeters}&gslimit=10&format=json&origin=*`;
    const data = await this.wikimediaJson(url, 4000) as { query?: { geosearch?: Array<{ title: string }> } } | null;
    if (!data) return [];
    return (data.query?.geosearch || []).map(g => g.title);
  }

  /**
   * Wikimedia 文本搜索：搜索 "POI名"，返回匹配的图片文件名
   */
  private async wikimediaTextSearch(poiName: string, lat?: number, lon?: number, validate?: (img: any, title: string) => boolean): Promise<string[]> {
    const query = encodeURIComponent(poiName);
    const url = `https://commons.wikimedia.org/w/api.php?action=query&list=search&srsearch=${query}&srnamespace=6&srlimit=20&format=json&origin=*`;
    const data = await this.wikimediaJson(url, 5000) as { query?: { search?: Array<{ title: string }> } } | null;
    if (!data) return [];
    const titles = (data.query?.search || []).map(s => s.title);
    return await this.fetchImageUrlsByTitles(titles, validate);
  }

  /**
   * 批量获取多个文件名的真实图片URL（带尺寸+元数据过滤）
   */
  private async fetchImageUrlsByTitles(titles: string[], validate?: (img: any, title: string) => boolean): Promise<string[]> {
    if (titles.length === 0) return [];
    const validUrl = validate || (() => true);

    // Wikimedia API 一次最多50个 title
    const chunks: string[][] = [];
    for (let i = 0; i < titles.length; i += 50) chunks.push(titles.slice(i, i + 50));

    const imageUrls: string[] = [];
    for (const chunk of chunks) {
      const params = new URLSearchParams({
        action: 'query',
        titles: chunk.join('|'),
        prop: 'imageinfo',
        iiprop: 'url|size|extmetadata',
        iiurlwidth: '1200',
        format: 'json',
        origin: '*',
      });
      const url = `https://commons.wikimedia.org/w/api.php?${params.toString()}`;
      const data = await this.wikimediaJson(url, 5000) as {
        query?: { pages?: Record<string, { title: string; imageinfo?: Array<any> }> }
      } | null;
      if (!data) continue;
      {
        const pages = data.query?.pages || {};
        for (const pageId in pages) {
          const page = pages[pageId];
          if (!page?.imageinfo?.[0]) continue;
          const info = page.imageinfo[0];
          const thumbUrl = info.thumburl || info.url;
          if (!thumbUrl) continue;
          if (validUrl(info, page.title)) {
            imageUrls.push(thumbUrl);
            if (imageUrls.length >= 5) return imageUrls;
          }
        }
      }
    }
    return imageUrls;
  }

  private generateDescription(poi: Pick<RawPOI, 'name'> & Partial<Pick<RawPOI, 'tags' | 'rating' | 'address'>>, type: string, prefs: TripPreferences = { raw: [], seaside: false, pool: false, activities: false, kids: false, elderly: false, pace: 'balanced', activityMix: 'mixed', photoDriven: false, experienceDriven: false, sources: { seaside: 'default', pool: 'default', activities: 'default', kids: 'default', elderly: 'default', pace: 'default', activityMix: 'default', budget: 'default', cuisine: 'default', hotelTier: 'default', photoDriven: 'default', experienceDriven: 'default' } }): string {
    const tags = poi.tags || [];
    const tagStr = tags.slice(0, 3).join('、');

    // 防御：如果 poi.name 异常长（> 25字，可能包含用户输入）则截断显示
    const safeName = poi.name && poi.name.length <= 25
      ? poi.name
      : (poi.name ? poi.name.slice(0, 20) + '...' : '该地点');

    switch (type) {
      case 'attraction': {
        const base = `${safeName}是当地热门景点${tagStr ? `，属于${tagStr}类别` : ''}，风景优美，值得专程前往游览。`;
        if (prefs.activities) return `${base}本次行程优先为你安排体验型游玩项目，建议预留充足时间。`;
        return base;
      }
      case 'hotel': {
        const notes: string[] = [];
        if (prefs.seaside) notes.push('近海/海景');
        if (prefs.pool) notes.push('自带泳池');
        if (prefs.kids) notes.push('亲子设施齐全');
        if (prefs.elderly) notes.push('无障碍/安静');
        const noteStr = notes.length ? `，匹配你提到的${notes.join('、')}` : '';
        return `${safeName}位置便利，设施齐全${noteStr}，是当地受欢迎的住宿选择。`;
      }
      case 'restaurant': {
        const cuisine = prefs.cuisine ? `主打${prefs.cuisine}` : '本地风味';
        return `${safeName}是当地知名美食地点，${cuisine}，深受食客喜爱。`;
      }
      default:
        return `${safeName}，值得一去的好地方。`;
    }
  }

  private generateTags(type: string, rating: number, prefs: TripPreferences = { raw: [], seaside: false, pool: false, activities: false, kids: false, elderly: false, pace: 'balanced', activityMix: 'mixed', photoDriven: false, experienceDriven: false, sources: { seaside: 'default', pool: 'default', activities: 'default', kids: 'default', elderly: 'default', pace: 'default', activityMix: 'default', budget: 'default', cuisine: 'default', hotelTier: 'default', photoDriven: 'default', experienceDriven: 'default' } }): string[] {
    const tags: string[] = [];
    if (type === 'attraction') {
      tags.push('热门景点', '必打卡');
      if (prefs.activities) tags.push('游玩项目');
      if (prefs.seaside) tags.push('海景相关');
      if (prefs.kids) tags.push('亲子推荐');
      if (rating >= 4.6) tags.push('高评分推荐');
    } else if (type === 'hotel') {
      tags.push('优质住宿');
      if (prefs.seaside) tags.push('海景房');
      if (prefs.pool) tags.push('自带泳池');
      if (prefs.kids) tags.push('亲子友好');
      if (prefs.elderly) tags.push('适老');
      if (prefs.hotelTier === 'luxury') tags.push('豪华');
      else if (prefs.hotelTier === 'budget') tags.push('经济实惠');
      if (rating >= 4.6) tags.push('高评分推荐');
    } else if (type === 'restaurant') {
      tags.push('美食推荐');
      if (prefs.cuisine) tags.push(prefs.cuisine);
      if (rating >= 4.6) tags.push('高分必吃');
    }
    return tags;
  }

  /**
   * 兼容旧接口：仅给免费/付费标记。所有真实价格由 PricingService 提供
   */
  private inferPrice(type: string, poi: RawPOI): string {
    if (type === 'attraction') {
      const hasFee = poi.tags?.some(t =>
        t.includes('fee') || t.includes('ticket') || t.includes('paid')
      );
      return hasFee ? '需门票' : '免费';
    }
    // 酒店/餐厅的真实价格 + 优惠统一在 convertToItem 里通过 PricingService 计算
    return '请以实时报价为准';
  }

  private parseCost(priceStr: string | undefined | null): number | null {
    if (!priceStr) return null;
    const m = priceStr.match(/(\d+)/);
    return m && m[1] ? parseInt(m[1]) : null;
  }

  private inferCategory(tags: string[], prefs: TripPreferences = { raw: [], seaside: false, pool: false, activities: false, kids: false, elderly: false, pace: 'balanced', activityMix: 'mixed', photoDriven: false, experienceDriven: false, sources: { seaside: 'default', pool: 'default', activities: 'default', kids: 'default', elderly: 'default', pace: 'default', activityMix: 'default', budget: 'default', cuisine: 'default', hotelTier: 'default', photoDriven: 'default', experienceDriven: 'default' } }): string {
    if (tags.some(t => /park|garden|nature|beach|water|mountain|volcano/.test(t))) {
      return prefs.seaside ? '海岛自然风光' : '自然风光';
    }
    if (tags.some(t => /museum|church|temple|castle|monument|memorial|historic/.test(t))) return '历史文化';
    if (tags.some(t => /mall|shop|market|amusement|theme_park|zoo/.test(t))) return '休闲娱乐';
    return '综合景点';
  }

  private inferCuisine(tags: string[], name: string): string {
    if (tags.some(t => /chinese|asian|japanese|korean|italian|french|thai|indian|mexican/.test(t))) {
      const match = tags.find(t => /chinese|asian|japanese|korean|italian|french|thai|indian|mexican/.test(t));
      if (match) return match.charAt(0).toUpperCase() + match.slice(1);
    }
    return '本地特色';
  }
}

/**
 * 从目的地名里提取可用于「地名自证」的片段（2026-11-13）。
 *
 * 目标：拿这些片段去反查地址里找 —— 地址里出现任一片段即说明这个坐标确实
 * 落在用户说的地方。做法：
 *   1. 剥掉行政后缀（省/市/区/县/镇/乡/街道/村…）与常见修饰词；
 *   2. 剩下的连续中文块按 2~6 字切分（地名通常 2~4 字），取子串集合；
 *   3. 长度 <2 的片段没有辨识度（「兴」这种），丢弃。
 *
 * 例：「贵州兴义」→ 剥「州」得「贵州兴义」→ 片段含 ["贵州兴义", "九华苑"] 类子串；
 *     「下五屯九华苑」→ 片段含 ["下五屯九华苑", "五屯九华苑", "九华苑"]。
 */
export function extractPlaceNameSegments(query: string): string[] {
  const cleaned = query
    .replace(/[省市区县镇乡村街道弄]/g, " ")
    .replace(/[\s·,，.。、_-]+/g, " ")
    .trim();
  if (!cleaned) return [];
  const out = new Set<string>();
  for (const chunk of cleaned.split(/\s+/)) {
    const zh = chunk.replace(/[^\u4e00-\u9fa5]/g, "");
    if (zh.length < 2) continue;
    for (let len = Math.min(zh.length, 6); len >= 2; len--) {
      for (let i = 0; i + len <= zh.length; i++) {
        out.add(zh.slice(i, i + len));
      }
    }
  }
  return [...out];
}
