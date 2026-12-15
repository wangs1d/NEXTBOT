/**
 * 内置 Skill：旅游规划（travel.*）
 *
 * 来源：3D-Travel 项目的人工智能行程规划引擎（规则引擎 + POI 缓存）
 * 被本项目 agent 直接接管：用户表达出行需求时，agent 调用以下 skill 完成规划。
 *
 * 能力组：
 *   - travel.plan-itinerary   主入口：生成完整行程（按天拆分景点/酒店/交通/价格，餐饮不进行程）
 *   - travel.search-poi       浏览目的地 POI（景点/酒店/餐厅）
 *   - travel.destination-info 目的地实用信息（签证/货币/最佳季节/应急等）
 *   - travel.compute-route    两点间交通计算
 *   - travel.get-itinerary    行程明细按需回查（冷层）
 *   - travel.edit-itinerary   聊天式行程编辑（删除/同类替换/字段微调）
 *
 * 数据流：缓存优先 → 网络实时搜索（国内高德 / 国外 Wikidata+OSM）；实时源无结果即诚实失败，
 * 不再有本地知识库/合成 POI 兜底（2026-12-10 知识库退役）。
 */
import type { SkillDefinition } from "../types.js";
import type { PlanningService, PlannedDay, POISummary, TripPreferences } from "./travel-planning-service.js";
import { travelItineraryStore } from "./travel-itinerary-store.js";
import { travelPlanStore, type StoredTravelPlan } from "./travel-plan-store.js";

import { extractDays, extractOrigin } from "./intent-parser.js";
import { resolveActorId } from "../../agent/actor-id.js";
import { resolveOriginFromContext, resolveOriginFromLocation, resolveOriginPointFromContext } from "./travel-origin.js";
import {
  decideOrigin,
  loadTravelContext,
  mergeTravelContext,
  saveTravelContext,
} from "./travel-context.js";
import { estimateTravelTime, type TravelModeHint } from "../../services/route-duration-service.js";
import {
  pricingService,
  formatQuotePriceInfo,
  type PriceQuote,
} from "./pricing-service.js";
import {
  lookupAiTravelAdvice,
  renderAiTravelPlanOwn,
  type AiTravelPlan,
} from "./travel-live-pricing.js";
import { travelMediaStore } from "./travel-media-store.js";

type Deps = {
  travelPlanningService: PlanningService;
  /** 旅行画像读取口（travel-upgrade-plan 画像引擎）：出片向/体验向等长期偏好，
   * 规划时静默并入偏好推断，用户无需每次重说。按 sessionId（=actorId）查询。 */
  getUserTravelProfile?: (sessionId?: string) => {
    photoDriven?: boolean;
    experienceDriven?: boolean;
    /** travel 双端②：攻略页「不感兴趣」累积的负向偏好（同类标签 + 具体 POI 名） */
    dislikeTags?: string[];
    dislikeNames?: string[];
    /** travel 双端③：旅行人格分型（徽章 + 每日密度微调） */
    persona?: { id: "shutter" | "explorer" | "curator" | "wanderer"; label: string; desc: string };
  } | undefined;
  /**
   * POI 打卡视频回填口（travel 视频下放）：行程落盘后后台补视频（fire-and-forget
   * 不阻塞规划），每景点最多 1 条真实相关播放页，命中写回 plan 冷层。
   * 未注入 = 不回填（视频块缺省，前端隐藏）。
   */
  poiVideoBackfill?: (plan: StoredTravelPlan) => void;
  /**
   * 一次飞猪 ai-search 成稿口（2026-12-14 新主链路）：用户原话直连一次 ai-search，
   * Markdown 成稿原文作为对话正文。缺省用真实 flyai CLI；测试注入假实现跑 mock。
   */
  aiSearchAdvice?: (query: string) => Promise<AiTravelPlan | null>;
};

/** 按条目类型选计价入口（edit-itinerary 的 replace 路径复用 HTTP comment 端点的口径） */
function quoteByType(
  service: typeof pricingService,
  name: string,
  tags: string[],
  type: "attraction" | "hotel" | "restaurant",
  destination: string,
): PriceQuote {
  const ctx = { destination, preferences: {} };
  if (type === "hotel") return service.quoteHotel(name, tags, ctx);
  if (type === "attraction") return service.quoteAttraction(name, tags, ctx);
  return service.quoteRestaurant(name, tags, ctx);
}

/**
 * 行程条目字段映射（StoredDayItem 结构，travel-planning-service 的 days → 落盘/快照）。
 * 原先在 itineraryStore 与 planStore 两处各抄一份完全相同的映射，现统一于此。
 * transportFromPrev/visitDuration 一并落盘：编辑局部重排与前端展示依赖。
 */
function mapDaysToStored(days: PlannedDay[] | undefined) {
  return (days ?? []).map((day) => ({
    date: day.date ?? "",
    items: (day.items ?? []).map((item) => ({
      type: item.type,
      name: item.name,
      startTime: item.startTime ?? item.name,
      latitude: item.latitude,
      longitude: item.longitude,
      address: item.address ?? "",
      priceInfo: item.priceInfo ?? "",
      description: item.description ?? "",
      tips: item.tips,
      images: item.images,
      splatUrl: item.splatUrl,
      transportFromPrev: item.transportFromPrev,
      visitDuration: item.visitDuration,
      // travel 双端②：「为什么推荐给你」随冷层/快照透传到攻略页
      recommendReason: item.recommendReason,
      // S4 字段贯通：核实闸（营业时间/结束时刻）与桌面编辑（按 ID 定位）都要这些，
      // 以前只落展示字段 → 冷层回读再核实时拿不到 openingHours，闸形同虚设
      itemId: item.itemId,
      poiId: item.poiId,
      endTime: item.endTime,
      openingHours: item.openingHours,
      phone: item.phone,
      rating: item.rating,
      tags: item.tags,
      why: item.why,
      photoTip: item.photoTip,
      pitfall: item.pitfall,
      bookingNote: item.bookingNote,
    })),
  }));
}

/** 字符串数组入参清洗（去空、去重、限长，模型给的形状不可信） */
function cleanNames(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: string[] = [];
  for (const v of raw) {
    const s = typeof v === "string" ? v.trim() : "";
    if (s && s.length <= 30 && !out.includes(s)) out.push(s);
    if (out.length >= 8) break;
  }
  return out.length > 0 ? out : undefined;
}

/**
 * 规划主线 F0：工具入参 → 规划服务结构化槽位。
 * 只透传真实存在的字段（缺省项由服务端从 input 正则兜底），不做任何猜测性填充。
 */
function planSlotsFromToolInput(
  input: Record<string, unknown>,
): Partial<import("./travel-planning-service.js").PlanningRequest> {
  const str = (v: unknown): string | undefined =>
    typeof v === "string" && v.trim() ? v.trim().slice(0, 40) : undefined;
  const party = str(input.party);
  const hotelFocus = str(input.hotelFocus);
  const names = cleanNames(input.wishlist);
  const foodNames = cleanNames(input.foodWishlist);
  const stayNames = cleanNames(input.stayWishlist);
  return {
    ...(str(input.origin) ? { origin: str(input.origin) } : {}),
    ...(str(input.startDate) ? { startDate: str(input.startDate) } : {}),
    ...(party && ["solo", "solo_female", "couple", "family", "friends"].includes(party)
      ? { party: party as TripPreferences["party"] }
      : {}),
    ...(names ? { wishlist: names } : {}),
    ...(foodNames ? { foodWishlist: foodNames } : {}),
    ...(stayNames ? { stayWishlist: stayNames } : {}),
    ...(hotelFocus && ["seaside", "airport", "station", "attraction", "downtown"].includes(hotelFocus)
      ? { hotelFocus: hotelFocus as TripPreferences["hotelFocus"] }
      : {}),
    ...(str(input.hotelFocusRef) ? { hotelFocusRef: str(input.hotelFocusRef) } : {}),
  };
}

/**
 * 规划结果 → 冷层槽位存档（F0）：结构化诉求 + 每项来源档位。
 * 简报卡（「这版怎么排的」）靠它区分「你说的」和「我们替你定的」。
 */
function planSlotsFromPreferences(prefs: TripPreferences | undefined): StoredTravelPlan["slots"] {
  if (!prefs) return undefined;
  const sources: Record<string, string> = {};
  for (const [key, tag] of Object.entries(prefs.sources ?? {})) {
    if (tag) sources[key] = tag;
  }
  return {
    ...(prefs.origin ? { origin: prefs.origin } : {}),
    ...(prefs.startDate ? { startDate: prefs.startDate } : {}),
    ...(prefs.party ? { party: prefs.party } : {}),
    ...(prefs.diningStyle ? { diningStyle: prefs.diningStyle } : {}),
    ...(prefs.hotelFocus ? { hotelFocus: prefs.hotelFocus } : {}),
    ...(prefs.hotelFocusRef ? { hotelFocusRef: prefs.hotelFocusRef } : {}),
    ...(prefs.wishlist?.length ? { wishlist: prefs.wishlist } : {}),
    ...(prefs.foodWishlist?.length ? { foodWishlist: prefs.foodWishlist } : {}),
    sources,
  };
}

/** 候选 POI 池映射（行程卡地图常驻展示用，两处写入共用） */
function mapPoisToStored(pois: POISummary[] | undefined) {
  return (pois ?? []).map((p) => ({
    id: p.id,
    name: p.name,
    type: p.type,
    latitude: p.latitude,
    longitude: p.longitude,
    address: p.address,
    rating: p.rating,
  }));
}

/**
 * 行程编辑后刷新结构化快照：让同一会话内随后产出的 travel_itinerary 卡直读改后数据。
 * 由 StoredTravelPlan 重建快照（候选 POI 池/偏好等编辑路径不涉及的字段留空）。
 */
function refreshItinerarySnapshot(plan: StoredTravelPlan): void {
  if (!plan.destination) return;
  travelItineraryStore.set({
    toolName: "travel.edit-itinerary",
    ts: Date.now(),
    planId: plan.planId,
    ...(plan.dataQuality ? { dataQuality: plan.dataQuality } : {}),
    destination: plan.destination,
    title: plan.title,
    startDate: plan.startDate,
    endDate: plan.endDate,
    center: plan.center,
    // 海报区字段随编辑后冷层回读保留（封面/简介/叮嘱），海报不因编辑退回兜底
    ...(plan.intro ? { intro: plan.intro } : {}),
    ...(plan.packing ? { packing: plan.packing } : {}),
    ...(plan.coverImage ? { coverImage: plan.coverImage } : {}),
    // 旅行人格分型随编辑后快照保留（travel 双端③）
    ...(plan.persona ? { persona: plan.persona } : {}),
    days: plan.days.map((day) => ({
      date: day.date,
      items: day.items.map((item) => ({ ...item })),
    })),
  });
}

/**
 * B3 偏好记忆：召回同目的地历史行程中用户表达过的偏好标签。
 * 查询文本含目的地关键词的近期行程（≤2 份）→ 取 preferences 去重（≤6 个）。
 * 查不到返回空数组，不阻塞规划主流程。
 */
function recallSameDestinationPreferenceLabels(
  actorId: string,
  destOrInput: string,
  currentPrefs: string[],
): string[] {
  try {
    const summaries = travelPlanStore.listSummariesForActor(actorId, 8);
    const text = destOrInput.toLowerCase();
    const matched: string[] = [];
    for (const s of summaries) {
      const dest = (s.destination || "").toLowerCase();
      if (!dest || (!text.includes(dest) && !dest.includes(text))) continue;
      const plan = travelPlanStore.get(s.planId);
      for (const p of plan?.preferences ?? []) {
        const label = p.trim();
        if (label && !matched.includes(label) && !currentPrefs.includes(label)) {
          matched.push(label);
        }
      }
      if (matched.length >= 6) break;
    }
    return matched.slice(0, 6);
  } catch {
    return [];
  }
}

/**
 * 生成结果中按天行程的摘要（LLM 工具返回值）。
 *
 * 瘦身原则：本返回值会整体进入 LLM 上下文。行程明细（按天条目/时间/坐标/
 * 图片/评论/价格/贴士）一律不下发——前端经 travelItineraryStore →
 * travel_itinerary 卡结构化直读完整数据并展开双面板，全程不经过 LLM。
 * LLM 只需要知道「规划成功了、大致是什么」：目的地/天数/日期/总花费 +
 * 少量亮点名（让口头转述自然），外加展示指令（禁止复述 JSON/逐条罗列）。
 * 5 天行程可省数千 token/轮。
 */
function summarizeItinerary(result: unknown): Record<string, unknown> {
  const r = result as Record<string, unknown> | null;
  if (!r || typeof r !== "object") return { ok: false, error: "规划引擎未返回有效结果" };
  const days = Array.isArray(r.days) ? (r.days as Array<Record<string, unknown>>) : [];
  // 亮点：每天前 2 个条目名（只取名字，无任何明细），总量封顶 10 个
  const highlights: string[] = [];
  for (const day of days) {
    const items = Array.isArray(day?.items) ? (day.items as Array<Record<string, unknown>>) : [];
    for (const it of items.slice(0, 2)) {
      if (highlights.length >= 10) break;
      const name = typeof it?.name === "string" ? it.name.trim() : "";
      if (name) highlights.push(name);
    }
    if (highlights.length >= 10) break;
  }
  const pricing = r.pricingSummary as Record<string, unknown> | null | undefined;
  const totalFinal = Number(pricing?.totalFinal);
  // 核实闸（F3）：只带汇总 + 最多 3 条 block/warn 的一句话，明细留给行程页徽章
  const verification = r.verification as
    | { summary: string | null; issues: Array<{ level: string; kind: string; name: string; message: string; suggestion?: string }> }
    | undefined;
  const needFix = (verification?.issues ?? [])
    .filter((i) => i.level === "block" || i.level === "warn")
    .slice(0, 3)
    .map((i) => `${i.name}：${i.message}${i.suggestion ? `（建议${i.suggestion}）` : ""}`);
  const wishlistMissed = Array.isArray(r.wishlistMissed)
    ? (r.wishlistMissed as string[]).filter((n) => typeof n === "string" && n.trim())
    : [];
  const quality = typeof r.dataQuality === "string" ? r.dataQuality : "real";
  const qualityNote =
    quality === "synthetic"
      ? "（注意：当前为离线合成占位数据，请在回复中明确告知用户这是估算结果，建议联网后重新规划）"
      : "";
  return {
    ok: true,
    id: r.id,
    title: r.title,
    destination: r.destination,
    startDate: r.startDate,
    endDate: r.endDate,
    dayCount: days.length,
    ...(Number.isFinite(totalFinal) && totalFinal > 0 ? { totalCost: Math.round(totalFinal) } : {}),
    ...(highlights.length > 0 ? { highlights } : {}),
    dataQuality: quality,
    // 核实闸结论（F3）与心愿点未落位（F0）：模型必须如实提，但不能逐条罗列明细
    ...(verification?.summary ? { verification: verification.summary, needFix } : {}),
    ...(wishlistMissed.length > 0 ? { wishlistMissed } : {}),
    bookingHint:
      "预订后置（用户满意这版方案之前不要谈下单）：先用一句话问「这样行不行、要改哪里」，" +
      "用户明确说满意/就这么定之后，先调 travel.approve-plan 定稿，才用 travel_booking.search 实时比价（飞猪实时价，选项自带预订链接）" +
      "→ travel_booking.book 两阶段确认下单。未确认满意的行程，预订工具会被满意门拦下。",
    displayNote:
      qualityNote +
      "完整行程会以独立的行程卡附在回复最末尾，卡面直接逐日展示安排，" +
      "用户点卡片上的「打开行程规划」可进入双面板查看全部明细，卡片保留在回复中供随时回看。" +
      "请勿在回复中复述 JSON、逐条罗列行程或重复任何明细数据；" +
      "用一两句话自然告知用户行程已排好（目的地/天数/亮点一句带过）即可。" +
      (needFix.length
        ? `核实发现 ${verification?.summary ?? ""}：把这几条用人话提醒用户（哪天真去不了、要改哪站），不逐条罗列、不编造解决方案。`
        : "") +
      (wishlistMissed.length
        ? `用户点名的「${wishlistMissed.join("、")}」在目的地数据里没找到，必须如实说明并请用户确认名称或换点，不要假装排进去了。`
        : ""),
  };
}

/**
 * 正文图片必须是**绝对地址**：媒体库本地图存的是 `/travel/media/assets/...`
 * （相对路径，客户端卡片渲染有补全，但 Markdown 内联图 `![x](url)` 没有——
 * `_InlineImage` 直接把 url 交给 Image.network，相对路径会加载失败）。
 * 公开基址可用 NEXTBOT_PUBLIC_BASE_URL 覆盖，缺省按线上域名。
 */
const PUBLIC_MEDIA_BASE = (
  process.env.NEXTBOT_PUBLIC_BASE_URL?.trim().replace(/\/+$/, "") || "https://nextbot.top"
).replace(/\/+$/, "");

function absoluteMediaUrl(raw: string): string {
  const url = (raw ?? "").trim();
  if (!url) return "";
  if (/^https?:\/\//i.test(url)) return url;
  if (url.startsWith("//")) return `https:${url}`;
  if (url.startsWith("/")) return `${PUBLIC_MEDIA_BASE}${url}`;
  return url;
}

/**
 * 景点配图解析（2026-12-14 用户要求「推荐的景点各配一张图，放一张就行」）。
 *
 * 只用真实媒体：本地媒体库（飞猪官图优先 / 高德实拍兜底）直读为主，
 * 缺图按**单点小预算**补一次（整体 2.5s 封顶、最多 6 个景点），补不到就不配图——
 * 正文质量优先，绝不为配图把 20s 的主链再拖长。图库端口（必应/免版权图库）
 * 仍不下发（2026-12-11 用户定调）。
 */
async function resolveAttractionImages(
  plan: AiTravelPlan,
  city: string,
  service: PlanningService,
): Promise<Record<string, string>> {
  const names = [
    ...new Set(
      (plan.sections ?? [])
        .filter((s) => s.kind === "attractions")
        .flatMap((s) => s.items.map((i) => i.name.trim()))
        .filter(Boolean),
    ),
  ].slice(0, 6);
  const out: Record<string, string> = {};
  if (!names.length) return out;

  // 阶段1（2026-12-15 用户定调：别一个景点打一次）：一次城市级榜单换整批官图。
  // 原来 6 个景点各打一次 search-poi --keyword（单次 0.8~1.7s），3.5s 封顶后尾部
  // 必落空；现在一次 --city-name（30 分钟缓存）+ 按名匹配，整批同档完成。
  try {
    const batch = await Promise.race([
      service.batchAttractionImages(names, city),
      new Promise<Record<string, string>>((resolve) => setTimeout(() => resolve({}), 4_000)),
    ]);
    for (const [name, url] of Object.entries(batch)) {
      const abs = absoluteMediaUrl(url);
      if (abs) out[name] = abs;
    }
  } catch {
    /* 批量失败退回逐点兜底 */
  }

  // 阶段2：榜单里没覆盖的（飞猪未收录 / 名称对不上）才逐点兜底
  const missing = names.filter((n) => !out[n]);
  await Promise.all(
    missing.map(async (name) => {
      try {
        // 3.5s 封顶：这批是「榜单 10 条里没有」的长尾，一次 search-poi --keyword
        // 约 1.8s + 图片下载约 1.6s，2.5s 会把已经拿到的图掐掉（实测西溪湿地
        // 3.4s 完成却被 2.5s 截断）。批量已经把大多数景点变成零成本，长尾少而慢
        // 是可以接受的。
        await Promise.race([
          service.backfillMediaForPoi(name, "attraction", undefined, undefined, city),
          new Promise<null>((resolve) => setTimeout(() => resolve(null), 3_500)),
        ]);
        const url = absoluteMediaUrl(
          travelMediaStore.imageUrls("attraction", name, undefined, city)[0] ?? "",
        );
        if (url) out[name] = url;
      } catch {
        /* 取图失败不影响正文 */
      }
    }),
  );
  return out;
}


export function createTravelPlanningBuiltinSkills(deps: Deps): SkillDefinition[] {
  const { travelPlanningService, getUserTravelProfile, poiVideoBackfill, aiSearchAdvice } = deps;
  const askAiTravel = aiSearchAdvice ?? lookupAiTravelAdvice;

  /** 1. 生成完整行程（主入口） */
  const plan_itinerary: SkillDefinition = {
    metadata: {
      name: "travel.plan-itinerary",
      version: "1.0.0",
      displayName: "生成旅游行程规划",
      description:
        "一次飞猪 ai-search 直接出方案：把用户的出行原话原样传给飞猪实时语义搜索，拿回一份带景点/酒店/交通建议与真实链接的 Markdown 成稿，系统把它原文展示给用户。不追问目的地/天数/出发地，不生成按天的结构化行程卡——本工具返回的 Markdown 就是最终正文。" +
        "【先调用、后追问·2026-12-14 用户定稿】用户说了一句出行需求就**直接调用本工具**，调用前严禁追问「哪天出发/玩几天/几个人/预算多少/从哪出发」——这些信息用户没说就按原话去搜，飞猪成稿会按需求给建议。缺参数不构成追问理由，更不要因为 days/startDate 没给就先反问。" +
        "【强制调用】凡用户要出行安排、旅游攻略、行程建议（无论是表格还是清单），必须先调用本工具；严禁不调工具自己手写逐日行程。" +
        "触发表达包括但不限于「帮我规划去X的行程」「去X玩几天怎么安排」「X旅游攻略」「X自由行」「周末附近游玩」「十一去北京玩有什么攻略」「去大理玩三天怎么安排」「带娃去哪玩」；用户只回复目的地名称（如单独发「兴义」）或天数/偏好时也算规划请求，必须调用。" +
        "【参数】input 传用户原话（如「去成都玩5天，喜欢美食和古迹，预算中等」）；destination/origin/days/preferences 仅在模型已明确对齐时显式传入，没说就别猜、别因缺这些阻塞调用。用户点名的景点/酒店写进 input 即可。" +
        "【成稿后追问·服务端托管】成稿正文末尾的追问（要不要把大交通和住宿也一起看看）由服务端确定性追加，模型不要再自己写这句追问（正文会被成稿原文覆盖，写了也看不到）。用户答要看交通，就问高铁还是飞机、往返还是单程；用户答要看住宿，就问住宿有什么讲究（档次/位置/偏好），然后按下面的【交通/住宿实价】流程查实价。" +
        "【交通/住宿实价】用户答要交通/住宿后，用 travel_booking.search 按其原话查飞猪实时价出报价卡：交通 type=flight|train + from/to，住宿 type=hotel + city（+ keywords/poiName 等用户提到的条件），把用户的要求如实传进筛选参数，并向用户说明「以平台实价为准」。想下单再接 travel_booking.book 两阶段确认。" +
        "【不要查天气】本工具返回的 Markdown 已含出行安排与建议，规划轮不要再额外调用 web_search(weather/天气) 或任何天气工具、不要出天气卡（天气是老行程卡的顶栏需求，新链路不要）；用户单独问天气时才查。" +
        "生成后可配合 travel.destination-info 补充签证/货币等实用信息。",
      kind: "builtin",
      tags: ["travel", "行程规划", "旅游", "攻略", "itinerary", "自由行", "出行"],
      icon: "🗺️",
      parameters: [
        { name: "input", type: "string", required: true, description: "用户自然语言需求（如「去成都玩5天，喜欢美食和古迹」）" },
        { name: "destination", type: "string", required: false, description: "目的地（如 成都/大理/东京），input 已含时可不传" },
        { name: "days", type: "number", required: false, description: "行程天数（可选）。用户没说天数时不要追问，直接按原话调用本工具（ai-search 会按需求给建议）；明确说了就传，仅用于提升检索精度" },
        { name: "preferences", type: "array", required: false, description: "偏好标签数组（如 ['美食','古迹','亲子']）" },
        { name: "origin", type: "string", required: false, description: "出发地城市（大交通方式判定的前提）；未传时服务端按实时定位补并在回执标注「按定位」" },
        { name: "startDate", type: "string", required: false, description: "出发日 YYYY-MM-DD；未传按今天起排" },
        { name: "party", type: "string", required: false, enum: ["solo", "solo_female", "couple", "family", "friends"], description: "同行人构成（安全/节奏/住宿取向的判据）" },
        { name: "wishlist", type: "array", required: false, description: "用户点名的景点（必须排进日程；候选池没有的会自动定向补搜，补不到在回执里如实标注）" },
        { name: "foodWishlist", type: "array", required: false, description: "用户点名的餐厅（兼容入参；行程不含餐饮，仅记录，不排程）" },
        { name: "stayWishlist", type: "array", required: false, description: "用户点名的酒店/民宿（排序置顶 + 定向补搜；种草卡勾选回传）" },
        { name: "hotelFocus", type: "string", required: false, enum: ["seaside", "airport", "station", "attraction", "downtown"], description: "住宿落位诉求：靠海/近机场/近车站/近某景点/市中心" },
        { name: "hotelFocusRef", type: "string", required: false, description: "hotelFocus=attraction 时的参照景点名" },
        { name: "region", type: "string", required: false, enum: ["domestic", "overseas"], description: "目的地属于国内还是境外。你能从用户目的地直接判断时显式传入（如 马尔代夫=overseas、成都=domestic）；缺省由地名解析决定，解析结果优先于本参数" },
      ],
      outputSchema: {
        ok: "是否成功",
        source: "flyai-ai-search=一次飞猪搜索成稿",
        markdown: "成稿 Markdown（只取 ai-search 内容、服务端按自有格式重排渲染，2026-12-14 定稿）",
        destination: "目的地（模型显式传入时）",
        candidates: "解析出的候选 {attractions, hotels, flights}，供后续查实价出卡",
      },
      permissions: ["network:external"],
      // 冷启动（缓存未命中：地理编码+POI搜索）仍需 10~30s，保留 120s；
      // 图片/评论/视频已改为本地媒体库直读 + 后台离线回填，不再占用请求时间
      timeoutMs: 120_000,
    },
    handler: async (input, execContext) => {
      const rawInput = typeof input.input === "string" ? input.input.trim() : "";
      if (!rawInput) {
        return { ok: false, error: "缺少必填参数 input：请描述出行需求，如「去成都玩5天，喜欢美食和古迹」" };
      }

      // ── 新主链路（2026-12-14 用户定稿）：用户原话直连一次飞猪 ai-search ──
      // 不再跑 generateItinerary（地理编码+逐点 POI+排程+计价，冷启 10~30s），
      // 一次 ai-search 拿 Markdown 成稿原文当正文直出；解析出的酒店/交通候选
      // 供后续「要不要一起看交通/住宿」追问后按候选查实价出独立卡。
      // 不再追问天数/出发地、不出含 POI 的旅游总卡。
      // 失败/超时/限流 → 降级到下方老引擎，不让整条链路挂掉（诚实兜底）。
      {
        const explicitDest = typeof input.destination === "string" && input.destination.trim()
          ? input.destination.trim() : "";
        const explicitOrigin = typeof input.origin === "string" && input.origin.trim()
          ? input.origin.trim() : "";
        const explicitDays = typeof input.days === "number" && input.days > 0
          ? input.days : undefined;
        const qParts = [rawInput];
        // 模型对齐过但没写进原话的槽位补进 query，提升 ai-search 命中精度。
        if (explicitDest && !rawInput.includes(explicitDest)) qParts.push(`去${explicitDest}`);
        if (explicitOrigin && !rawInput.includes(explicitOrigin)) qParts.push(`从${explicitOrigin}出发`);
        if (explicitDays && !/\d+\s*天/.test(rawInput)) qParts.push(`${explicitDays}天`);
        const query = qParts.join("，");
        let aiPlan: AiTravelPlan | null = null;
        try {
          aiPlan = await askAiTravel(query);
        } catch {
          aiPlan = null;
        }
        if (aiPlan?.markdown?.trim()) {
          // 景点配图：查库直读 + 缺图小预算补一次，然后按（可能带图的）结构重排正文。
          // 缓存里存的是不带图的基础稿，这里重排不写回缓存，图随每次请求现场解析。
          //
          // 只在 **已经是自渲染稿** 时重排（ownRender）：若上游因形态漂移回退了原文，
          // 这里再 renderAiTravelPlanOwn 会把原文里解析不了的部分又丢一遍。
          const images = aiPlan.ownRender
            ? await resolveAttractionImages(aiPlan, explicitDest || "", travelPlanningService)
            : {};
          const markdown = Object.keys(images).length
            ? renderAiTravelPlanOwn(aiPlan, images)
            : aiPlan.markdown;
          return {
            ok: true,
            source: "flyai-ai-search",
            markdown,
            destination: explicitDest || undefined,
            // 解析候选：下游按需查实价出交通/住宿卡用；ai-search 本身不给结构化价格。
            candidates: {
              attractions: aiPlan.attractions,
              hotels: aiPlan.hotels,
              flights: aiPlan.flights,
            },
          };
        }
        // ai-search 没拿到正文 → 落到下方老引擎兜底（保留 needInput 追问与行程卡）。
      }

      // B3 偏好记忆：同目的地历史行程中用户表达过的偏好自动并入本次规划
      // （用户没重说也生效；跨目的地偏好不强并，避免旧旅程标签污染新需求）
      // agent-first（2026-12-11）：目的地直接沿用 agent/编排器传参，代码不再用嗅探
      // 覆盖（旧「原话闸」已退役）。缺失时交给规划引擎内部的 extractDestination 兜底
      // （agent 优先、缺失才兜底）。会话链路的目的地正确性由编排器 prompt 规则 0 保证。
      const destName =
        typeof input.destination === "string" && input.destination.trim()
          ? input.destination.trim()
          : undefined;
      const userPrefs = Array.isArray(input.preferences)
        ? input.preferences.filter((p): p is string => typeof p === "string")
        : undefined;
      const memoryPrefs = recallSameDestinationPreferenceLabels(
        resolveActorId(execContext),
        destName ?? rawInput,
        userPrefs ?? [],
      );
      const mergedPrefs = [...(userPrefs ?? []), ...memoryPrefs.filter((p) => !(userPrefs ?? []).includes(p))];

      // 天数缺口：不猜。
      // 此前服务端用 `days || 3` 兜底，用户只说「想去大理玩」也会被排成 3 天——
      // 表面正常，实际是代码替用户做了决定，且用户无从察觉这份行程是按默认值排的。
      // 这里只做「参数是否明确」的判断（不是语义分流、不看关键词）：
      // 明确才排；不明确就返回缺口 + 可选项，由模型向用户确认后再调用。
      const explicitDays =
        typeof input.days === "number" && input.days > 0 ? input.days : extractDays(rawInput);
      if (!explicitDays) {
        return {
          ok: false,
          needInput: [
            {
              key: "days",
              title: "打算玩几天？",
              hint: "天数决定每天排几个站、住几晚、预算按几晚算",
              options: [2, 3, 4, 5, 7].map((d) => ({ value: String(d), label: `${d} 天` })),
            },
          ],
          error: "缺少行程天数：先向用户确认玩几天（或几号到几号），拿到天数后再调用本工具。",
        };
      }

      try {
        // 出发地按定位兜底（2026-10-26）：模型没传、原话也没说时，用用户实时定位
        // 城市作默认出发地（简报卡如实标「按定位」），不再反问「从哪个城市出发」。
        // 用户定位在兴义这类无直飞城市时，计价层会自动给枢纽转机方案。
        const slots = planSlotsFromToolInput(input);
        const regionRaw = typeof input.region === "string" ? input.region.trim() : "";
        const region = (["domestic", "overseas"] as const).find((r) => r === regionRaw);
        let originRegion: string | undefined;
        // 写回单一事实源时沿用来路：定位兜底不能被下一轮改标成「用户确认」
        let originSourceForSave: "user" | "located" | undefined;
        // 出发地的单一事实源（2026-12-11 根修，兴义↔新沂事故）：本轮输入与已确认/
        // 定位出发地冲突时，不由模型悄悄改口，先出确认卡。语音输入把同音城市转写错
        // （兴义→新沂）时，这里就是唯一能拦住「前后两轮各说一个城市」的闸口。
        const ctxActor = resolveActorId(execContext);
        const travelCtxState = loadTravelContext(ctxActor, execContext?.sessionId);
        const statedOrigin = slots.origin ?? extractOrigin(rawInput, destName);
        // 只在本轮已给出出发地时才读一次定位（定位缓存命中零网络，且不主动要 GPS——
        // 用户既已明说，就不该为核对多等 12s；缓存缺失则跳过冲突核对）。
        let locatedCity: string | undefined;
        let locatedRegion: string | undefined;
        if (statedOrigin) {
          const loc = execContext?.clientLocation ?? execContext?.getLastKnownLocation?.();
          if (loc) {
            const resolved = await resolveOriginFromLocation(loc).catch(() => null);
            locatedCity = resolved?.city;
            locatedRegion = resolved?.region;
          }
        }
        const decision = decideOrigin({
          state: travelCtxState,
          stated: statedOrigin,
          located: locatedCity,
        });
        if (decision.kind === "confirm") {
          saveTravelContext(ctxActor, execContext?.sessionId, {
            ...(travelCtxState ?? { updatedAt: 0 }),
            pendingOrigin: { proposed: decision.proposed, existing: decision.existing, at: Date.now() },
          });
          return {
            ok: false,
            needInput: [
              {
                key: "origin",
                title: `从${decision.existing}还是${decision.proposed}出发？`,
                hint: `已确认/定位在${decision.existing}；你说的${decision.proposed}是另一个城市，确认一下再排`,
                options: [
                  { value: decision.existing, label: decision.existing },
                  { value: decision.proposed, label: decision.proposed },
                ],
              },
            ],
            error:
              `出发地冲突：已确认/定位在${decision.existing}，本轮输入是${decision.proposed}。` +
              "先用确认卡问清用户按哪个出发，拿到答复后再调用本工具；不要自行替换城市。",
          };
        }
        if (decision.kind === "resolved") {
          slots.origin = decision.origin;
          originSourceForSave = decision.source;
          saveTravelContext(ctxActor, execContext?.sessionId, decision.state);
          if (decision.source === "located") {
            originRegion = locatedRegion || undefined;
            console.log(`[travel.plan-itinerary] 出发地按定位兜底：${decision.origin}（${originRegion || "未知省份"}）`);
          }
        } else if (!statedOrigin) {
          const located = await resolveOriginFromContext(execContext);
          if (located) {
            slots.origin = located.city;
            originSourceForSave = "located";
            originRegion = located.region || undefined;
            console.log(`[travel.plan-itinerary] 出发地按定位兜底：${located.city}（${located.region || "未知省份"}）`);
          }
        }
        // 画像静默注入（travel-upgrade-plan 画像引擎）：UserFact 里的长期旅行
        // 偏好（出片向/体验向/负向偏好/人格分型）并入本次偏好推断；
        // 原文表达优先级更高（不覆盖）。任一字段存在即传（travel 双端②③）
        const profileHints = getUserTravelProfile?.(execContext?.sessionId);
        // 本用户全部行程已用过的封面：订一次规划就换一张没出现过的卡面图
        const planActorId = resolveActorId(execContext);
        const avoidCoverUrls = planActorId
          ? travelPlanStore.listCoverImages(planActorId)
          : [];
        const result = await travelPlanningService.generateItinerary({
          input: rawInput,
          // 进度流式：规划引擎各阶段经 travel-progress-bus 汇报，聊天侧按 sessionId 订阅下发
          sessionId: execContext?.sessionId,
          destination: destName,
          days: typeof input.days === "number" && input.days > 0 ? input.days : undefined,
          preferences: mergedPrefs.length > 0 ? mergedPrefs : undefined,
          ...(region ? { region } : {}),
          ...(avoidCoverUrls.length > 0 ? { avoidCoverUrls } : {}),
          // 规划主线 F0：结构化槽位（模型从对话里对齐/简报卡回传），优先级高于原文正则
          ...slots,
          ...(originRegion ? { originRegion, originSource: "located" as const } : {}),
          ...(profileHints &&
          (profileHints.photoDriven ||
            profileHints.experienceDriven ||
            (profileHints.dislikeTags?.length ?? 0) > 0 ||
            (profileHints.dislikeNames?.length ?? 0) > 0 ||
            profileHints.persona)
            ? { profileHints }
            : {}),
        });
        // 行程生成成功 = 出发地/目的地/日期已定：写回单一事实源，后续轮次和
        // system prompt 状态块读同一份，模型不再从定位/记忆/旧话里重新拼。
        mergeTravelContext(ctxActor, execContext?.sessionId, {
          ...(slots.origin ? { origin: slots.origin, originSource: originSourceForSave ?? "user" } : {}),
          destination: result.destination,
          ...(result.startDate ? { startDate: result.startDate } : {}),
          ...(result.endDate ? { endDate: result.endDate } : {}),
          days: result.days.length,
          clearPendingOrigin: true,
        });
        const quality = typeof result.dataQuality === "string" ? result.dataQuality : "real";
        // 写入结构化行程数据桥：travel_itinerary 卡前端可直接消费，无需文本正则
        travelItineraryStore.set({
          toolName: "travel.plan-itinerary",
          ts: Date.now(),
          planId: String(result.id ?? ""),
          dataQuality: quality,
          destination: result.destination,
          title: result.title,
          startDate: result.startDate ?? "",
          endDate: result.endDate ?? "",
          // 目的地地理编码中心：前端地图以真实目的地为中心初始化
          center: result.center,
          // 行程卡海报区文案：目的地一句话简介 + 出行随身物品叮嘱
          intro: result.travelInfo?.intro,
          packing: result.travelInfo?.packing,
          // 出发日天气摘要：行程桌面页顶栏天气胶囊（无天气数据时缺省，前端隐藏）
          weather: result.weather,
          // 行程卡海报区背景：目的地代表性封面（维基百科主图优先，见规划服务）
          coverImage: result.coverImage,
          // 旅行人格分型徽章（travel 双端③）：有分型才透传，前端无值隐藏
          ...(result.preferences?.persona ? { persona: result.preferences.persona } : {}),
          days: mapDaysToStored(result.days),
          // 候选 POI 池：景点/酒店摘要（含未排入日程的备选），前端地图一并展示
          pois: mapPoisToStored(result.pois),
        });
        // 冷层落盘：完整明细按 planId 持久化，供跨轮/跨重启的 travel.get-itinerary
        // 按需回查；LLM 上下文只留 summarizeItinerary 的极简回执
        const storedPlan: StoredTravelPlan = {
          planId: String(result.id ?? ""),
          actorId: resolveActorId(execContext),
          dataQuality: quality,
          destination: result.destination,
          title: result.title,
          startDate: result.startDate ?? "",
          endDate: result.endDate ?? "",
          // 目的地地理编码中心：行程路由域回读（编辑后刷新）时前端地图仍可定位
          center: result.center,
          requestInput: rawInput,
          preferences: Array.isArray(input.preferences)
            ? input.preferences.filter((p): p is string => typeof p === "string")
            : undefined,
          // 卡片海报区文案与候选 POI 池：冷层补齐后，planId 直读建卡（A4）不缺数据
          intro: result.travelInfo?.intro,
          packing: result.travelInfo?.packing,
          weather: result.weather,
          coverImage: result.coverImage,
          // 旅行人格分型（travel 双端③）：冷层也存，bootById 直读建卡不缺徽章数据
          ...(result.preferences?.persona ? { persona: result.preferences.persona } : {}),
          pois: mapPoisToStored(result.pois),
          totalCost: (result as { pricingSummary?: { totalFinal?: number } }).pricingSummary
            ?.totalFinal,
          // 预算档位（travel 双端⑥）：预算守门的判定依据（超支进晚间摘要）
          ...(result.preferences?.budget ? { budgetTier: result.preferences.budget } : {}),
          days: mapDaysToStored(result.days),
          // 交通大段（高铁/航班）：接驳提醒调度器的扫描数据源（travel-upgrade-plan P2）
          transferSegments: result.transferSegments,
          // 规划会话：接驳提醒推送给该会话（多端 fan-out 由 WS 注册表承担）
          sessionId: execContext?.sessionId,
          // 核实闸结果（F3）：桌面行程页与简报卡同一份事实
          verification: result.verification
            ? {
                issues: result.verification.issues,
                summary: result.verification.summary,
                checkedAt: result.verification.checkedAt,
              }
            : undefined,
          // 规划槽位与来源（F0）：简报卡回读时还原「这版怎么排的」
          slots: planSlotsFromPreferences(result.preferences),
          wishlistMissed: result.wishlistMissed,
          // 满意门：新行程一律 draft，用户确认满意后才允许进入预订
          status: "draft",
        };
        travelPlanStore.save(storedPlan);
        // POI 打卡视频回填（travel 视频下放）：落盘后后台逐景点补 1 条真实相关
        // 播放页（fire-and-forget，不阻塞规划回执；无命中站点不带视频）
        poiVideoBackfill?.(storedPlan);
        // 乐观锁基准：规划回执带 version，模型后续编辑（edit-itinerary）凭它做冲突校验
        const savedVersion = travelPlanStore.get(String(result.id ?? ""))?.version;
        return {
          ...summarizeItinerary(result),
          ...(savedVersion != null ? { version: savedVersion } : {}),
        };
      } catch (err) {
        return {
          ok: false,
          error: `行程规划失败：${err instanceof Error ? err.message : String(err)}`,
          hint: "规划失败不会生成估算/占位行程（真实数据保证）。可稍后重试（多为网络波动），换个表达方式描述目的地，或先用 travel.search-poi 确认目的地支持情况",
        };
      }
    },
  };

  /** 2. 浏览目的地 POI */
  const search_poi: SkillDefinition = {
    metadata: {
      name: "travel.search-poi",
      version: "1.0.0",
      displayName: "搜索目的地景点/酒店/餐厅",
      description:
        "搜索指定目的地的景点、酒店、餐厅三类 POI（含名称/评分/地址/坐标，命中缓存直接返回，未命中自动实时搜索并缓存）。" +
        "当用户想了解「X 有什么好玩的/好吃的/住的」或在规划前查看目的地的 POI 候选时调用。可与 travel.plan-itinerary 配合使用。" +
        "用户要订其中某家酒店时，用 travel_booking.search 实时比价（飞猪实时价）→ travel_booking.book 两阶段确认下单。",
      kind: "builtin",
      tags: ["travel", "POI", "景点", "酒店", "餐厅", "目的地", "搜索"],
      icon: "📍",
      parameters: [
        { name: "destination", type: "string", required: true, description: "目的地名称（如 成都/大理/东京）" },
        { name: "type", type: "string", required: false, enum: ["attraction", "hotel", "restaurant"], description: "只返回指定类型 POI" },
      ],
      outputSchema: {
        destination: "目的地",
        center: "中心坐标",
        attractions: "景点列表 [{id,name,latitude,longitude,address,rating,tags}]",
        hotels: "酒店列表",
        restaurants: "餐厅列表",
        fromCache: "是否命中缓存",
      },
      permissions: ["network:external"],
      timeoutMs: 30_000,
    },
    handler: async (input) => {
      const destination = typeof input.destination === "string" ? input.destination.trim() : "";
      if (!destination) {
        return { ok: false, error: "缺少必填参数 destination" };
      }
      try {
        const type = typeof input.type === "string" ? input.type : undefined;
        const result = await travelPlanningService.searchDestination(destination, type as any);
        const pick = (list: Array<Record<string, unknown>>) =>
          list.slice(0, 20).map((p) => ({
            id: p.id,
            name: p.name,
            latitude: p.latitude,
            longitude: p.longitude,
            address: p.address,
            rating: p.rating,
            tags: p.tags,
          }));
        return {
          ok: true,
          destination: result.destination,
          center: result.center,
          count: {
            attractions: result.attractions.length,
            hotels: result.hotels.length,
            restaurants: result.restaurants.length,
          },
          attractions: type && type !== "attraction" ? [] : pick(result.attractions as any),
          hotels: type && type !== "hotel" ? [] : pick(result.hotels as any),
          restaurants: type && type !== "restaurant" ? [] : pick(result.restaurants as any),
          fromCache: result.fromCache,
        };
      } catch (err) {
        return { ok: false, error: `POI 搜索失败：${err instanceof Error ? err.message : String(err)}` };
      }
    },
  };

  /** 2.5 规划前种草候选（小红书式选择卡数据源） */
  const destination_guide: SkillDefinition = {
    metadata: {
      name: "travel.destination-guide",
      version: "1.0.0",
      displayName: "目的地种草候选（规划前选择卡）",
      description:
        "【默认不调用·2026-12-14 用户定稿】行程规划请求**一律先调 travel.plan-itinerary**（用户原话直连 ai-search 直出成稿）：不要先调本工具、不要先问天数/日期/人数/预算、不要出「先挑景点」的勾选卡。只有用户**明确要求先看候选、想自己挑**（如「先列几个景点我挑」「有哪些值得去，列出来我选」）时才调用本工具：出完候选即停，不要接着生成行程。" +
        "调用时输出「种草选择卡」：景点/住宿两类候选，条数按游玩天数动态（每天 2 条 + 4 条多样化冗余位，1~6 天及以上对应 6~16 条），景点段热门优先置顶、尾部只补 ≤4 条小众分散项（按商圈与位置错开的好玩但没那么热门的选项），住宿按评分取前列，每条带实拍图（本地媒体库缓存，未命中自动抓取）与推荐度（评分换算）。" +
        "候选已按用户画像个性化（收藏置顶、「不感兴趣」负反馈降权、出片/体验向加分），不同用户看到的不一样的榜单。" +
        "用户挑完后：选中的景点传 travel.plan-itinerary 的 wishlist。餐饮不在候选里（吃由用户自己在地图上决定）。" +
        "用户不想挑就按返回数组的既有顺序代选并说明一句，不要反复追问。候选与实拍图来自真实地点库与图库抓取，不是榜单编造；每行的 metrics 只放真实取到的数（评分/报价/距离），拿不到就没有这条。",
      kind: "builtin",
      tags: ["travel", "种草", "候选", "规划前", "选择卡"],
      icon: "🌿",
      parameters: [
        { name: "destination", type: "string", required: true, description: "目的地名称（如 大理/成都）" },
        { name: "days", type: "number", required: false, description: "游玩天数（用户说了几天就传几；没说就不传，按 3 天算）。决定候选条数：每天 2 条 + 4 条冗余" },
        { name: "perCategory", type: "number", required: false, description: "每类条数显式覆盖（默认不传，按天数动态 6~16；用户明确要多挑/少挑时才传）" },
        {
          name: "hotelFocus",
          type: "string",
          required: false,
          description:
            "用户原话里的住宿落位诉求：seaside/airport/station/attraction/downtown（如「住得离洱海近点」=attraction+洱海）。传了才按离参照点重排住宿段。",
        },
        { name: "hotelFocusRef", type: "string", required: false, description: "落位参照点名称（hotelFocus=attraction 时必填）" },
        { name: "region", type: "string", required: false, enum: ["domestic", "overseas"], description: "目的地属于国内还是境外。你能从用户目的地直接判断时显式传入（如 马尔代夫=overseas、成都=domestic）；缺省由地名解析决定，解析结果优先于本参数" },
      ],
      outputSchema: {
        ok: "是否成功",
        destination: "目的地",
        view: "景点候选（条数按天数动态：每天 2 条 + 4 条冗余；热门优先置顶，尾部 ≤4 条小众分散项） [{name,address,tags,latitude,longitude,photos[],intro,metrics[{kind,label,source}],pricePending,priceNote}]",
        stay: "住宿候选（metrics 含「离锚点多远」，锚点见 stayAnchor）",
        stayAnchor: "住宿落位参照点 {id,label,why,latitude,longitude}，没取到可信参照点则为 null",
        sortNotes: "各段排序依据文案 {view,stay}（只描述实际参与排序的信号，view 含小众补位数）",
        fromCache: "POI 是否命中缓存",
      },
      permissions: ["network:external"],
      timeoutMs: 120_000,
    },
    handler: async (input, execContext) => {
      const destination = typeof input.destination === "string" ? input.destination.trim() : "";
      if (!destination) {
        return { ok: false, error: "缺少必填参数 destination" };
      }
      try {
        const per = Number(input.perCategory) || 0;
        const days = Number(input.days) > 0 ? Number(input.days) : undefined;
        const focusRaw = typeof input.hotelFocus === "string" ? input.hotelFocus.trim() : "";
        const hotelFocus = (["seaside", "airport", "station", "attraction", "downtown"] as const)
          .find((f) => f === focusRaw);
        // 画像静默注入（与 plan-itinerary 同源）：负反馈降权、出片/体验向加分，
        // 让「选一选」按用户情况个性化；查不到画像就不传，卡面退回热门序。
        const profileHints = getUserTravelProfile?.(execContext?.sessionId);
        const regionRaw = typeof input.region === "string" ? input.region.trim() : "";
        const region = (["domestic", "overseas"] as const).find((r) => r === regionRaw);
        const g = await travelPlanningService.buildDestinationGuide(destination, per, {
          ...(days ? { days } : {}),
          ...(region ? { region } : {}),
          ...(hotelFocus ? { hotelFocus } : {}),
          ...(hotelFocus && typeof input.hotelFocusRef === "string"
            ? { hotelFocusRef: input.hotelFocusRef.trim() }
            : {}),
          ...(profileHints &&
          (profileHints.photoDriven ||
            profileHints.experienceDriven ||
            (profileHints.dislikeTags?.length ?? 0) > 0 ||
            (profileHints.dislikeNames?.length ?? 0) > 0)
            ? { profileHints }
            : {}),
        });
        return {
          ok: true,
          destination: g.destination,
          center: g.center,
          view: g.view,
          stay: g.stay,
          stayAnchor: g.stayAnchor,
          sortNotes: g.sortNotes,
          fromCache: g.fromCache,
          hint: "让用户按类勾选；选中项 → plan-itinerary 的 wishlist(景点)/stayWishlist(住宿)；不想挑就按数组既有顺序代选（顺序已按真实评分与收藏加权）",
        };
      } catch (err) {
        return { ok: false, error: `种草候选获取失败：${err instanceof Error ? err.message : String(err)}` };
      }
    },
  };

  /** 3. 目的地实用信息 */
  const destination_info: SkillDefinition = {
    metadata: {
      name: "travel.destination-info",
      version: "1.0.0",
      displayName: "查询目的地实用信息",
      description:
        "查询目的地的实用出行信息：签证类型、货币汇率、时区、语言、电压插座、最佳旅行季节、紧急电话、海关禁忌与旅行小贴士。" +
        "当用户询问「去X需要签证吗」「X 用什么货币」「X 最佳旅游时间」「X 有什么注意事项」或规划行程后需要补充目的地常识时调用。",
      kind: "builtin",
      tags: ["travel", "签证", "货币", "最佳季节", "时差", "目的地", "攻略"],
      icon: "🛂",
      parameters: [
        { name: "destination", type: "string", required: true, description: "目的地名称（如 巴厘岛/东京/巴黎）" },
      ],
      outputSchema: {
        ok: "是否成功",
        destination: "目的地",
        visa: "签证要求 {required,type,notes}",
        currency: "货币 {name,code,symbol,rateToCNY}",
        timezone: "时区 {name,offset}",
        language: "主要语言数组",
        voltage: "电压",
        socket: "插座类型",
        bestSeason: "最佳季节 {months,description}",
        emergency: "紧急联系电话",
        customs: "海关/习俗禁忌",
        tips: "旅行小贴士数组",
      },
      permissions: [],
      timeoutMs: 10_000,
    },
    handler: async (input) => {
      const destination = typeof input.destination === "string" ? input.destination.trim() : "";
      if (!destination) {
        return { ok: false, error: "缺少必填参数 destination" };
      }
      try {
        const info = await travelPlanningService.getDestinationInfo(destination);
        return { ok: true, ...info };
      } catch (err) {
        return { ok: false, error: `目的地信息查询失败：${err instanceof Error ? err.message : String(err)}` };
      }
    },
  };

  /** 4. 两点间交通计算（2026-11-05：起点可缺省取实时定位，高德实时路况优先） */
  const compute_route: SkillDefinition = {
    metadata: {
      name: "travel.compute-route",
      version: "1.1.0",
      displayName: "计算两点间交通",
      description:
        "算两点之间的交通方式、耗时与距离（高德驾车含实时路况、短距自动按步行；起点可省略=按用户实时定位，用户没说从哪出发时别反问，直接调用）。" +
        "交通方式可显式指定（mode=walking/driving），不指定按距离自动选，不足 1.5 公里走步行。" +
        "适用表达：「从A到B多远/多久」「我这到XX多远」「走过去还是打车」「现在出发几点到」「两个景点之间怎么走」。" +
        "边界：要「几点出门」（结合天气与到达时间倒推）用 travel.departure-advice；叫车报价用 ride_hailing（action=quote）；" +
        "行程内逐段交通由 travel.plan-itinerary 自动排。" +
        "坐标串用「经度,纬度」，写成「纬度,经度」会自动纠正。",
      kind: "builtin",
      tags: ["travel", "交通", "路线", "距离", "耗时", "route", "多远", "多久", "当前位置"],
      icon: "🚗",
      parameters: [
        {
          name: "from",
          type: "string",
          required: false,
          description:
            "起点：地名（如「望京SOHO」「首都机场T3」）或坐标串「经度,纬度」（写成「纬度,经度」会自动纠正）。" +
            "省略=用用户当前实时定位（推荐：用户没说从哪出发时直接省略）。",
        },
        {
          name: "to",
          type: "string",
          required: true,
          description: "目的地：地名或坐标串「经度,纬度」；地名尽量带城市或地标，如「上海虹桥火车站」",
        },
        {
          name: "mode",
          type: "string",
          required: false,
          enum: ["auto", "walking", "driving"],
          description: "交通方式；缺省 auto=按直线距离自动选（≤1.5km 步行，其余驾车含实时路况）。用户明确说「走路/开车」时传对应值。",
        },
      ],
      outputSchema: {
        ok: "是否成功",
        from: "起点（省略时回填定位标签或「当前位置」）",
        originSource: "起点来源：given=用户/模型给定；current-location=用户实时定位",
        mode: "交通方式（walking/driving）",
        durationMin: "预计耗时（分钟；amap 驾车含实时路况）",
        distanceKm: "距离（公里）",
        routeSource: "路线数据来源：amap=高德实时；osrm=无路况兜底估算",
        note: "数据口径备注（如实转述给用户）",
        error: "失败原因（ok=false 时）",
      },
      permissions: ["network:external"],
      timeoutMs: 20_000,
    },
    handler: async (input, execContext) => {
      const to = typeof input.to === "string" ? input.to.trim() : "";
      if (!to) return { ok: false, error: "缺少必填参数 to（目的地）" };

      const fromRaw = typeof input.from === "string" ? input.from.trim() : "";
      const modeRaw = typeof input.mode === "string" ? input.mode.trim() : "";
      const mode: TravelModeHint =
        modeRaw === "walking" || modeRaw === "driving" ? modeRaw : "auto";

      let origin: string | { latitude: number; longitude: number };
      let fromLabel: string;
      let originSource: "given" | "current-location";
      if (fromRaw) {
        origin = fromRaw;
        fromLabel = fromRaw;
        originSource = "given";
      } else {
        const point = await resolveOriginPointFromContext(execContext);
        if (!point) {
          return {
            ok: false,
            needOrigin: true,
            error:
              "没拿到你的实时定位，算不了「从你这儿过去」的路程。请在 App/浏览器里允许定位，或者告诉我从哪里出发（如「从公司出发」）。",
          };
        }
        origin = { latitude: point.latitude, longitude: point.longitude };
        fromLabel = point.label || point.city || "当前位置";
        originSource = "current-location";
      }

      const est = await estimateTravelTime({
        origin,
        destination: to,
        mode,
        // 高德失败才走兜底：computeRoute 自带 OSRM→直线估算梯度
        osrmFallback: (from, dest) => travelPlanningService.computeRoute(from, dest),
      });
      if (!est) {
        return {
          ok: false,
          error: "路线计算失败（高德与兜底均不可用），请稍后重试或换更具体的地名",
        };
      }

      return {
        ok: true,
        from: fromLabel,
        to,
        originSource,
        mode: est.mode,
        durationMin: est.durationMin,
        distanceKm: est.distanceKm,
        routeSource: est.source,
        note:
          est.source === "amap"
            ? est.mode === "walking"
              ? "步行耗时来自高德步行路径规划"
              : "驾车耗时为高德实时路况估算"
            : "高德不可用，已降级为无实时路况的估算值（约）",
      };
    },
  };

  /** 5. 行程明细回查（冷层按需读取，替代把明细常驻上下文） */
  const get_itinerary: SkillDefinition = {
    metadata: {
      name: "travel.get-itinerary",
      version: "1.0.0",
      displayName: "回查已生成的行程明细",
      description:
        "按 planId 或目的地回查已生成的行程明细（分天条目：时间/名称/价格/地址/贴士）。" +
        "行程规划完成后对话中只保留摘要，用户追问行程细节（如「第一天住哪」「第二天怎么安排」「酒店多少钱」）" +
        "或要求调整某天安排时调用此工具按需读取。不传 day 返回逐天概览（条目名级），传 day 返回该天完整明细。" +
        "两者都不传时返回最近几份行程列表（供确认用户指的是哪份）。",
      kind: "builtin",
      tags: ["travel", "行程", "回查", "明细", "itinerary"],
      icon: "🔎",
      parameters: [
        { name: "planId", type: "string", required: false, description: "行程 ID（回执中的 id 字段，如 plan-1788076649218）" },
        { name: "destination", type: "string", required: false, description: "目的地（无 planId 时按目的地匹配最近一份）" },
        { name: "day", type: "number", required: false, description: "天序号（1 起）。传入时返回该天完整明细，否则返回逐天概览" },
      ],
      outputSchema: {
        ok: "是否成功",
        plan: "行程概要 {planId,title,destination,startDate,endDate,dayCount,totalCost}",
        days: "逐天概览 [{date, items:[{type,name,startTime,priceInfo}]}]（不传 day 时）",
        dayDetail: "单天完整明细（传 day 时）：{date, items:[…含地址/描述/贴士/坐标]}",
        hint: "展示提示",
      },
      permissions: [],
      timeoutMs: 5_000,
    },
    handler: async (input, execContext) => {
      const actorId = resolveActorId(execContext);
      const planId = typeof input.planId === "string" ? input.planId.trim() : "";
      const destination = typeof input.destination === "string" ? input.destination.trim() : "";
      const day = typeof input.day === "number" && input.day > 0 ? Math.floor(input.day) : 0;

      let plan = planId ? travelPlanStore.getForActor(actorId, planId) : null;
      if (!plan && destination) plan = travelPlanStore.findByDestinationForActor(actorId, destination);
      if (!plan) {
        const recent = travelPlanStore.listSummariesForActor(actorId, 5);
        if (recent.length === 0) {
          return { ok: false, error: "还没有已保存的行程", hint: "可先用 travel.plan-itinerary 生成行程" };
        }
        return {
          ok: true,
          recentPlans: recent,
          hint: "未指定 planId/destination，以上是最近生成的行程列表；请确认后带上 planId 再查明细",
        };
      }

      const overview = {
        planId: plan.planId,
        title: plan.title,
        destination: plan.destination,
        startDate: plan.startDate,
        endDate: plan.endDate,
        dayCount: plan.days.length,
        // 乐观锁基准：模型编辑（edit-itinerary 的 version 参数）以此为准
        ...(plan.version != null ? { version: plan.version } : {}),
        ...(plan.totalCost != null ? { totalCost: plan.totalCost } : {}),
      };

      if (day > 0) {
        const d = plan.days[day - 1];
        if (!d) {
          return { ok: true, plan: overview, error: `只有 ${plan.days.length} 天，没有第 ${day} 天` };
        }
        return {
          ok: true,
          plan: overview,
          dayDetail: d,
          hint: "以上是完整天明细，仅用于回答用户本次追问；不要逐条复述，对话保持自然",
        };
      }

      // 概览：条目名级（不含描述/贴士/坐标），控制 token；index 供 edit-itinerary 定位
      return {
        ok: true,
        plan: overview,
        days: plan.days.map((d, dayIdx) => ({
          day: dayIdx + 1,
          date: d.date,
          items: d.items.map((it, itemIdx) => ({
            index: itemIdx + 1,
            type: it.type,
            name: it.name,
            startTime: it.startTime,
            priceInfo: it.priceInfo,
          })),
        })),
        hint: "day=天数（1 起），items[].index=条目序号（1 起）——两者即 travel.edit-itinerary 的定位参数。需要完整明细时带上 day 参数再调",
      };
    },
  };

  /** 5.5 接驳应答落盘（travel-upgrade-plan P2）：用户对接驳提醒说「要/不要」后，
   *  模型先调本工具把状态写回行程段（防调度器重复打扰），再说/走 ride_hailing。 */
  const pickup_answer: SkillDefinition = {
    metadata: {
      name: "travel.pickup-answer",
      version: "1.0.0",
      displayName: "记录接驳应答",
      description:
        "用户对接驳提醒（高铁/航班到站前询问是否预约滴滴）作出答复后，把答复落盘。" +
        "用户明确说需要接驳/要叫车 → accepted=true；明确拒绝/自己安排 → accepted=false。" +
        "落盘后若 accepted=true，继续调用 ride_hailing（action=quote）→ ride_hailing（action=book）真实下单" +
        "（scheduleAt 用票面到达时刻；起点=到达车站/机场，终点=行程酒店）。",
      kind: "builtin",
      tags: ["travel", "接驳", "滴滴", "pickup", "transfer"],
      icon: "🚕",
      parameters: [
        { name: "planId", type: "string", required: true, description: "行程 ID（接驳提醒事件里的 planId）" },
        { name: "segmentNo", type: "string", required: true, description: "车次/航班号（提醒事件 segment.no）" },
        { name: "accepted", type: "boolean", required: true, description: "用户是否需要接驳" },
      ],
      outputSchema: {
        ok: "是否成功",
        hint: "后续动作提示",
      },
      permissions: [],
      timeoutMs: 5_000,
    },
    handler: async (input) => {
      const planId = typeof input.planId === "string" ? input.planId.trim() : "";
      const segmentNo = typeof input.segmentNo === "string" ? input.segmentNo.trim() : "";
      const accepted = input.accepted === true;
      if (!planId || !segmentNo) {
        return { ok: false, error: "缺少 planId 或 segmentNo" };
      }
      const ok = travelPlanStore.setTransferPickupState(planId, segmentNo, accepted ? "confirmed" : "dismissed");
      if (!ok) return { ok: false, error: `行程 ${planId} 中没有车次/航班 ${segmentNo}` };
      return {
        ok: true,
        hint: accepted
          ? "已记录需要接驳。现在继续 ride_hailing（action=quote，起点=到达车站/机场，终点=行程酒店，scheduleAt=票面到达时刻），用户确认选项后 ride_hailing（action=book）下单"
          : "已记录不需要接驳，后续该段行程不再提醒",
      };
    },
  };

  /** 6. 编辑行程（聊天式修改：添加/删除/替换/微调单条目） */
  const edit_itinerary: SkillDefinition = {
    metadata: {
      name: "travel.edit-itinerary",
      version: "1.1.0",
      displayName: "编辑已有行程",
      description:
        "对已生成的行程做单条目修改，支持四种动作：" +
        "add（添加条目，如「第二天帮我加个博物馆」，按名称/关键词定位 POI 后插入并重排当天时间；行程不含餐饮，不能添加餐厅）、" +
        "remove（删除条目，如「第二天太赶了去掉一个景点」）、" +
        "replace（同类替换条目，可带意见，如「这个景点换成安静点的」，按坐标找同类替代并重新计价）、" +
        "update（修改名称/时间/地址等字段）。" +
        "定位参数 day/item 均从 1 起，可用 travel.get-itinerary 的 days[].day 与 items[].index。" +
        "version 建议传上一次回执中的行程版本号：若行程刚被用户在面板上改过会返回冲突错误，此时应告知用户。" +
        "用户要求改行程/换地点/删掉某项时调用；需要多处修改时逐次调用（每次一个动作）。",
      kind: "builtin",
      tags: ["travel", "行程", "编辑", "修改", "替换", "添加", "itinerary"],
      icon: "✏️",
      parameters: [
        { name: "planId", type: "string", required: true, description: "行程 ID（回执中的 id 字段）" },
        { name: "action", type: "string", required: true, enum: ["add", "remove", "replace", "update"], description: "动作：add=添加 / remove=删除 / replace=同类替换 / update=修改字段" },
        { name: "day", type: "number", required: true, description: "天序号（1 起，对应 get-itinerary 的 day）" },
        { name: "item", type: "number", required: false, description: "条目序号（1 起，add 不需要；其余动作为必填，对应 get-itinerary 的 items[].index）" },
        { name: "type", type: "string", required: false, enum: ["attraction", "hotel"], description: "add 时的条目类型（景点/酒店）" },
        { name: "name", type: "string", required: false, description: "add 时的地点名称或关键词（如「博物馆」「海底捞」），引擎自动定位 POI" },
        { name: "version", type: "number", required: false, description: "乐观锁版本号：传本次会话中见到的行程 version（规划/get-itinerary/编辑回执均返回），不一致时返回冲突错误" },
        { name: "comment", type: "string", required: false, description: "replace 时的替换意见（如「想要海景」「安静一点」）" },
        { name: "patch", type: "object", required: false, description: "update 时的字段补丁 {name?,startTime?,address?,priceInfo?,description?}" },
      ],
      outputSchema: {
        ok: "是否成功",
        planId: "行程 ID",
        action: "执行的动作",
        edited: "被修改条目的摘要 {name,startTime,priceInfo}",
        added: "add 时的新条目摘要",
        replacement: "replace 时的新条目摘要",
        version: "保存后的最新版本号（下次编辑带上）",
        dayCount: "修改后总天数",
        dayScheduleNote: "重排后当天偏晚时的提示（可选）",
        hint: "展示提示",
      },
      permissions: ["network:external"],
      timeoutMs: 60_000,
    },
    handler: async (input, execContext) => {
      const planId = typeof input.planId === "string" ? input.planId.trim() : "";
      const action = typeof input.action === "string" ? input.action.trim() : "";
      const dayIdx = typeof input.day === "number" && input.day > 0 ? Math.floor(input.day) - 1 : -1;
      const itemIdx = typeof input.item === "number" && input.item > 0 ? Math.floor(input.item) - 1 : -1;
      if (!planId || !action) {
        return { ok: false, error: "缺少必填参数 planId / action" };
      }
      if (!["add", "remove", "replace", "update"].includes(action)) {
        return { ok: false, error: `未知动作：${action}（支持 add/remove/replace/update）` };
      }
      const plan = travelPlanStore.getForActor(resolveActorId(execContext), planId);
      if (!plan) {
        return { ok: false, error: `行程不存在：${planId}`, hint: "可用 travel.get-itinerary 不带参数列出最近行程" };
      }
      // 乐观锁（A6）：模型带上它会话中见到的版本号，与面板编辑互斥——
      // 版本不一致说明行程刚被用户改过，拒绝覆盖并让模型转告用户
      const expectVersion = typeof input.version === "number" ? Math.floor(input.version) : undefined;
      if (expectVersion != null && plan.version != null && plan.version !== expectVersion) {
        return {
          ok: false,
          conflict: true,
          error: `行程版本冲突：当前版本 ${plan.version}，你基于版本 ${expectVersion} 编辑——行程可能刚被用户在行程面板上修改过。请先告知用户存在修改，再决定是否重新编辑（可先用 travel.get-itinerary 读取最新内容）`,
          currentVersion: plan.version,
        };
      }
      const day = plan.days[dayIdx];
      if (!day && action !== "add") {
        return { ok: false, error: `定位失败：行程只有 ${plan.days.length} 天，没有第 ${dayIdx + 1} 天` };
      }
      if (action === "add") {
        if (!day) {
          return { ok: false, error: `定位失败：行程只有 ${plan.days.length} 天，没有第 ${dayIdx + 1} 天` };
        }
        const type = typeof input.type === "string" ? input.type.trim() : "";
        if (type === "restaurant") {
          return { ok: false, error: "行程不含餐饮，不能添加餐厅条目", hint: "餐饮由专门的美食卡承接；行程里只排景点/酒店" };
        }
        if (!(["attraction", "hotel"] as const).includes(type as "attraction")) {
          return { ok: false, error: "add 需要有效参数 type：attraction/hotel" };
        }
        const nameOrKeyword = typeof input.name === "string" ? input.name.trim() : "";
        if (!nameOrKeyword) {
          return { ok: false, error: "add 需要有效参数 name：地点名称或关键词（如「博物馆」「市中心酒店」）" };
        }
        const poiType = type as "attraction" | "hotel";
        const typeLabel = poiType === "attraction" ? "景点" : "酒店";
        let candidates: Awaited<ReturnType<typeof travelPlanningService.searchPois>> = [];
        try {
          candidates = await travelPlanningService.searchPois(plan.destination, poiType, nameOrKeyword, 5);
        } catch (err) {
          return { ok: false, error: `候选搜索失败：${err instanceof Error ? err.message : String(err)}` };
        }
        if (candidates.length === 0) {
          return {
            ok: false,
            error: `「${plan.destination}」未找到匹配的${typeLabel}（关键词：${nameOrKeyword}）`,
            hint: "可换个说法重试，或用 travel.search-poi 浏览候选列表",
          };
        }
        const exact = candidates.find((c) => c.name.trim().toLowerCase() === nameOrKeyword.toLowerCase());
        const poi = exact ?? candidates[0]!;
        // 同天查重：同名地点已在当天时拒绝追加（时间轴会出现两条同名行程）
        if (day.items.some((it) => it.name.trim().toLowerCase() === poi.name.trim().toLowerCase())) {
          return {
            ok: false,
            error: `第 ${dayIdx + 1} 天已排入「${poi.name}」，不能重复添加`,
            hint: "调整时间用 update，换同类地点用 replace，或改添加到其他天",
          };
        }
        const quote = quoteByType(pricingService, poi.name, poi.tags || [], poiType, plan.destination);
        day.items.push({
          type: poiType,
          name: poi.name,
          // 占位时刻：局部重排会按新坐标与当天时钟重算
          startTime: "19:00",
          latitude: poi.latitude,
          longitude: poi.longitude,
          address: poi.address || "",
          priceInfo: formatQuotePriceInfo(quote),
          description: travelPlanningService.describePoi(poi, poiType),
        });
        // 局部重排（P0）：新条目起的当天时间轴按真实坐标重算
        await travelPlanningService.retimeDayAfterEdit(day.items, day.items.length - 1);
        travelPlanStore.save(plan);
        refreshItinerarySnapshot(plan);
        const added = day.items[day.items.length - 1]!;
        const dayEndMin = day.items.length > 0 ? Number(added.startTime.slice(0, 2)) * 60 + Number(added.startTime.slice(3, 5)) : 0;
        return {
          ok: true,
          planId,
          action,
          added: { name: added.name, type: added.type, startTime: added.startTime, priceInfo: added.priceInfo },
          ...(plan.version != null ? { version: plan.version } : {}),
          dayCount: plan.days.length,
          ...(dayEndMin > 22 * 60 ? { dayScheduleNote: "该天安排已到深夜，建议提醒用户考虑删减其他条目或换到其他天" } : {}),
          displayNote:
            "行程已添加并保存，前端行程卡数据已同步刷新。请勿复述条目 JSON；" +
            "用一两句话告知用户加了什么（哪天、什么地点、大概排在几点）即可。",
        };
      }
      const item = day?.items[itemIdx];
      if (!item) {
        return { ok: false, error: `定位失败：第 ${dayIdx + 1} 天没有第 ${itemIdx + 1} 个条目（该天共 ${day?.items.length ?? 0} 项）` };
      }
      const before = { name: item.name, startTime: item.startTime, priceInfo: item.priceInfo };

      try {
        if (action === "remove") {
          day!.items.splice(itemIdx, 1);
          // 局部重排（P0）：删除点之后的条目交通腿/时间按新相邻关系重算
          if (day!.items.length > itemIdx) {
            await travelPlanningService.retimeDayAfterEdit(day!.items, itemIdx);
          }
        } else if (action === "replace") {
          const comment = typeof input.comment === "string" ? input.comment.trim() : "";
          if (!(["attraction", "hotel"] as const).includes(item.type as "attraction")) {
            return { ok: false, error: `该条目类型（${item.type}）不支持替换` };
          }
          const poi = await travelPlanningService.findAlternativePoi(
            item.type as "attraction" | "hotel",
            item.latitude,
            item.longitude,
            item.name,
            comment,
          );
          if (!poi) {
            return { ok: false, error: "未找到可替换的同类地点（附近搜索无结果），可稍后重试或改用 update 直接修改" };
          }
          const type = item.type as "attraction" | "hotel";
          const quote = quoteByType(pricingService, poi.name, poi.tags || [], type, plan.destination);
          day!.items[itemIdx] = {
            ...item,
            name: poi.name,
            latitude: poi.latitude,
            longitude: poi.longitude,
            address: poi.address || item.address,
            priceInfo: formatQuotePriceInfo(quote),
            description: travelPlanningService.describePoi(poi, type),
            images: poi.images && poi.images.length > 0 ? poi.images : [],
            reviews: [],
            videos: [],
          };
          // 局部重排（P0）：新坐标变了，被替换条目起的交通腿与时间全部按新位置重算
          await travelPlanningService.retimeDayAfterEdit(day!.items, itemIdx);
        } else {
          // update：字段补丁（字段级白名单，与 HTTP itemPatchSchema 一致的子集）
          const patch = (input.patch ?? {}) as Record<string, unknown>;
          // startTime 只收 24 小时制时刻（HH:MM 或 YYYY-MM-DD HH:MM，retime 同口径）：
          // 时间段/说明文字会让前端时间解析得到 240 分钟停留或 25:54 这类跨午夜显示
          const timeRe =
            /^(?:\d{4}-\d{2}-\d{2}[T ])?([01]\d|2[0-3]):[0-5]\d(?::\d{2})?$/;
          if (patch.startTime != null && !timeRe.test(String(patch.startTime).trim())) {
            return {
              ok: false,
              error: `update 的 startTime 需为 24 小时制 HH:MM（如 09:30），收到：「${String(patch.startTime).slice(0, 20)}」`,
              hint: "游玩时长用 visitDuration（分钟），说明文字放 description",
            };
          }
          const allowed = ["name", "startTime", "address", "priceInfo", "description"] as const;
          let applied = 0;
          for (const key of allowed) {
            const v = patch[key];
            if (typeof v === "string" && v.trim()) {
              (item as unknown as Record<string, unknown>)[key] = v.trim();
              applied += 1;
            }
          }
          if (applied === 0) {
            return { ok: false, error: "update 需要至少一个有效字段：name/startTime/address/priceInfo/description" };
          }
        }

        travelPlanStore.save(plan);
        // 同步刷新结构化快照：同一会话随后再出 travel_itinerary 卡时拿到的是改后数据
        refreshItinerarySnapshot(plan);
        const afterItems = plan.days[dayIdx]!.items;
        const editedItem =
          action === "remove" ? before : (afterItems[Math.min(itemIdx, afterItems.length - 1)] ?? before);
        return {
          ok: true,
          planId,
          action,
          edited: action === "remove" ? before : { name: editedItem.name, startTime: editedItem.startTime, priceInfo: editedItem.priceInfo },
          ...(action === "replace" ? { replacement: { name: editedItem.name } } : {}),
          ...(plan.version != null ? { version: plan.version } : {}),
          dayCount: plan.days.length,
          displayNote:
            "行程已修改并保存，前端行程卡数据已同步刷新。请勿复述条目 JSON；" +
            "用一两句话告知用户改了什么（哪天、哪个条目、换成了什么）即可。",
        };
      } catch (err) {
        return { ok: false, error: `行程编辑失败：${err instanceof Error ? err.message : String(err)}` };
      }
    },
  };

  /** 8. 满意门定稿（travel 主线 F5：用户说满意了，才打开预订闸） */
  const approve_plan: SkillDefinition = {
    metadata: {
      name: "travel.approve-plan",
      version: "1.0.0",
      displayName: "确认行程方案",
      description:
        "用户对这版行程明确表示满意/就按这个走时调用，把行程置为已定稿（approved）。" +
        "预订闸按目的地+最近 2 小时判定：未定稿时 travel_booking.search/book 会拒绝报价与下单，" +
        "所以「订酒店/买车票」之前必须先调本工具——但只能在用户真的表态满意之后调，" +
        "用户还在提修改意见时不要调（那版还没定）。" +
        "planId 缺省时按 destination（或最近一份行程）定位。",
      kind: "builtin",
      tags: ["travel", "行程", "满意", "定稿", "预订"],
      icon: "✅",
      parameters: [
        { name: "planId", type: "string", required: false, description: "行程 ID（回执中的 planId）" },
        { name: "destination", type: "string", required: false, description: "目的地（planId 缺失时按目的地定位最近一份行程）" },
      ],
      outputSchema: {
        ok: "是否成功",
        planId: "已定稿的行程 ID",
        summary: "定稿结论",
        next: "下一步（预订）指引",
      },
      permissions: [],
      timeoutMs: 5_000,
    },
    handler: async (input: Record<string, unknown>, execContext) => {
      const actorId = resolveActorId(execContext);
      const planId = typeof input.planId === "string" ? input.planId.trim() : "";
      const destination = typeof input.destination === "string" ? input.destination.trim() : "";
      // 指名了就只认那一份：定稿是有后果的动作（打开预订闸），不能找不到就
      // 顺手把最近一份别的行程定了
      const plan = planId
        ? travelPlanStore.getForActor(actorId, planId)
        : destination
          ? travelPlanStore.findRecentForDestinationForActor(actorId, destination)
          : travelPlanStore.getForActor(actorId, travelPlanStore.listSummariesForActor(actorId, 1)[0]?.planId ?? "");
      if (!plan) {
        return { ok: false, error: "没找到对应行程（这轮还没规划过行程？）" };
      }
      const already = plan.status === "approved";
      if (!travelPlanStore.approvePlan(plan.planId)) {
        return { ok: false, error: `行程定稿失败：${plan.planId} 存档不可写` };
      }
      return {
        ok: true,
        planId: plan.planId,
        destination: plan.destination,
        title: plan.title,
        ...(plan.totalCost ? { totalCost: plan.totalCost } : {}),
        summary: `${plan.destination}这版行程已定稿${already ? "（此前已确认）" : ""}`,
        next:
          "现在可以按这版预订：travel_booking.search 实时比价（酒店用行程里的入住日与城市，" +
          "机票/车票用出发地与日期）→ 把选项讲给用户 → travel_booking.book 两阶段确认下单。",
        displayNote:
          "用户已确认这版方案。用一句话回应（如「那就按这版走，要不要我把酒店和车票也订上？」），" +
          "不要复述行程明细。",
      };
    },
  };

  // destination_guide（本地种草选择卡）已冻结（2026-12-13 用户定稿）：新路由的
  // 景点探索完全由飞猪 Search 完成、纯文字转述，本地景点/地图卡归旧路由（guide）
  // 先不做。定义体保留，不再注册进模型可见面；恢复 = 把它加回本数组。
  return [plan_itinerary, search_poi, destination_info, compute_route, get_itinerary, pickup_answer, edit_itinerary, approve_plan];
}

/**
 * 注册旅游规划内置 Skills 到 SkillManager。
 */
export function registerTravelPlanningBuiltinSkills(
  register: (skill: SkillDefinition) => void,
  deps: Deps,
): void {
  for (const s of createTravelPlanningBuiltinSkills(deps)) {
    register(s);
  }
}