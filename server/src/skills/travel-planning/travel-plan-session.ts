import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";

import { requireActor } from "../../http/request-actor.js";

import { bypassChatRequestExtras } from "../../external-model/resolve-provider.js";
import { unifiedLlmClient } from "../../external-model/unified-llm.js";
import { travelPlanStore } from "./travel-plan-store.js";
import type {
  GuideCandidate,
  PlanningResult,
  PlanningService,
} from "./travel-planning-service.js";
import { auditChatCompletion } from "../../services/llm-token-audit.js";
import {
  extractWishlist,
  extractParty,
  paceForParty,
  extractPreferences,
  extractHotelFocus,
} from "./intent-parser.js";
import { findReservationRule } from "./travel-poi-dossier.js";
import { resolveOriginFromLocation } from "./travel-origin.js";
import { sameCity } from "./travel-context.js";
import {
  lookupAiTravelAdvice,
  lookupFlyaiFoodPicks,
  lookupFlyaiHotAttractions,
  lookupHotelOptions,
  lookupTransportOptions,
  type AiTravelPick,
  type AiTravelPlan,
  type FlyaiHotAttraction,
  type HotelTier,
} from "./travel-live-pricing.js";
import { buildHotelSelectData } from "./travel-hotel-select.js";
import { runWithFlyaiSession } from "../../services/booking/quote/flyai-response-cache.js";
// 行程卡之前的文本版规划：复用聊天链路同一投影函数（2026-10-25 老口径），
// 不在会话流另写一份。
import { buildTravelStoryText } from "../../services/tool-result-processor.js";
// 统一 Agent 人格：与聊天主链路同一份【人格】块（soul 冻结层 + 相处默契），
// 编排器的 say 口吻与正常对话保持一致（2026-12-12 用户要求：统一人格出口）。
import { buildPersonaPrompt } from "../../agent/soul-store.js";
import { getDataDir } from "../../config/data-dir.js";
import { sanitizeActorKey } from "../../agentic-memory/actor-key.js";
import type { LocationCoordinator } from "../../services/location-coordinator.js";
import fs from "node:fs";
import path from "node:path";

// 出发地主动定位用（2026-10-27）：runTurn/fallbackTurn 深处拿不到 deps，
// 路由注册期把 coordinator 绑到模块级。
let planSessionLocationCoordinator: LocationCoordinator | null = null;
function bindPlanSessionLocationCoordinator(coordinator: LocationCoordinator | null): void {
  planSessionLocationCoordinator = coordinator;
}

// ═══════════════════════════════════════════════════════════════════
// 行程规划会话（2026-12-13 起：一次 ai-search 包办中间内容）
//
// 用户一句话发起 → LLM 编排器只做「还缺什么信息」的最小对齐（目的地/天数/
// 出发地等，追问一律文字）；对齐后 1 次 flyai ai-search 出 Markdown 正文。
// 同时 1 次同城热榜补景点主图与门票实价，装配成我们自己的旅游卡片。
// 之后要交通/住宿才各查 1 次补进同一张卡，问句由编排器说（不写死话术）。
// 与 guide 路由并列：原来的筛选卡/交通卡/住宿卡流程与卡片全部保留，切路由即可。
// 调用账：不要交通酒店 = 2 次；都要 = 4 次（ai-search/热榜/交通/酒店各 1）。
//
// 会话持久化：内存 Map + 磁盘双层（data/travel-plan-sessions/<actorKey>/{id}.json，
// 按 actor 分区、单文件单会话、惰性读盘）。内存 2h TTL 清出后磁盘仍在，客户端可凭
// sessionId + 身份恢复对话；GET /travel/plan-sessions 只列本 actor 的历史会话，磁盘
// 30 天过期随清扫删除。跨 actor 的会话 id 读不到（天然 404）。
// 旧版（筛选卡/预算/草案）会话仍可恢复续聊，相关端点保留兼容。
// ═══════════════════════════════════════════════════════════════════

// ======================== 卡片 / 回执类型 ========================

/** 已确认的一问一答（编排器据此避免重复追问）。 */
export type PlanSessionAnswer = {
  /** 维度语义 id（编排器自拟，如 days/budget/transport/hotel/food/companions） */
  id: string;
  /** 问题原文（卡片 title） */
  question: string;
  /** 用户确认的答案 */
  answer: string;
};

/** 卡片顶部的进度摘要（已答/总数 + 已确认要点）。 */
export type PlanSessionProgress = {
  done: number;
  total: number;
  summary: string;
};

/** 档案栏「已定条」的一项：已确认的事实，或未定的关键维度（客户端灰显）。 */
export type PlanSessionDossierFact = {
  /** 维度 id（destination/days/origin/party/budget/transport/picks/stay/food） */
  id: string;
  /** 维度名（去哪儿 / 玩几天 / 和谁去…） */
  label: string;
  /** 结论展示文案；state=todo 时为空串 */
  value: string;
  /** set=已定 / todo=还缺 */
  state: "set" | "todo";
};

/** 档案栏五步进度轨的一项。 */
export type PlanSessionDossierStep = {
  id: "gather" | "guide" | "extras" | "budget" | "plan";
  label: string;
  state: "done" | "active" | "todo";
};

/**
 * 右侧行程档案栏快照：全部由会话状态确定性推出，不让编排器复述一遍，
 * 避免「卡片说一套、档案说一套」。钱与风险不下发——客户端手里已有
 * 预算卡与草案核实结果，从流里读比再算一份更不容易口径打架。
 */
export type PlanSessionDossier = {
  /** 行程头，如「成都 · 3 天 · 北京出发」 */
  head: string;
  steps: PlanSessionDossierStep[];
  facts: PlanSessionDossierFact[];
};

/** 卡面指标胶囊：服务端算好的成品文案 + 这条数的来源，客户端原样渲染不换算。 */
export type PlanSessionGuideMetric = {
  kind: "rating" | "price" | "distance" | "heat" | "favorite";
  label: string;
  source: string;
};

/** 筛选卡条目：名称挂真数指标 + 文字介绍 + 实拍图。没取到的指标不下发。 */
export type PlanSessionGuideItem = {
  name: string;
  intro: string;
  photos: string[];
  address?: string;
  metrics: PlanSessionGuideMetric[];
  /** 服务端恒 false：勾选全部交给用户，不替用户预选 */
  picked: boolean;
};

export type PlanSessionGuideCat = {
  // 2026-11-07 食物改为用户自行决定，不进规划：候选只剩景点/住宿两段
  key: "view" | "stay";
  label: string;
  items: PlanSessionGuideItem[];
  /** 这一段的排序依据，由实际参与排序的信号拼出来 */
  sortNote: string;
  /** 住宿段的落位参照点（离哪儿近），其余段不下发 */
  anchor?: { id: string; label: string; why: string };
};

/** 同行人 → 节奏的推断结论（卡片内展示，可改，不单独出问题卡）。 */
export type PlanSessionPaceInfer = {
  /** 推断的节奏档：松弛 / 均衡 / 紧凑 */
  pace: string;
  /** 具体到「每天几站、几点出门」的说明 */
  detail: string;
  /** 用户可改的三个档位 */
  options: string[];
};

export type PlanSessionCard =
  | {
      type: "guide";
      stage: string;
      title: string;
      destination: string;
      cats: PlanSessionGuideCat[];
    }
  | {
      /** 筛选卡之后的自选补充：直写非去不可的地方/酒店（可全部留空）。 */
      type: "wishlist";
      stage: string;
      title: string;
      sub: string;
      /** 筛选卡已勾选（展示用，用户可对照着补） */
      selected: { view: string[]; stay: string[] };
      /** 2026-11-07 食物改为用户自行决定，不进规划：不再有 food 输入位 */
      placeholders: { view: string; stay: string };
    }
  | {
      type: "choice";
      /** 维度语义 id（编排器生成，点选回传原样带回） */
      id: string;
      /** 阶段名（卡片头部，如「大交通」「住宿」） */
      stage: string;
      title: string;
      /** 是否多选 */
      multi: boolean;
      options: string[];
      /** 已知偏好回填提示（展示在卡片备注行，用户可改选） */
      prefill?: string[];
      /** 补充输入占位（吃的忌口 / 日期的自由输入） */
      placeholder?: string;
      /** 允许直接输入文本作答（天数日期） */
      allowNote?: boolean;
      progress?: PlanSessionProgress;
      /** 选项 → 推断结论（目前只有同行人卡：选了就顺带定节奏） */
      infer?: Record<string, PlanSessionPaceInfer>;
    }
  | {
      /**
       * 交通选择卡（2026-12-12 定稿）：用户文字答复出行方式后，飞猪 CLI
       * 按偏好查询的实价车次/航班，radio 单选。独立气泡，不与其它卡合框。
       */
      type: "transport";
      stage: string;
      title: string;
      origin: string;
      destination: string;
      /** 出行日期标签（如「12月20日出发」），日期未知则不下发 */
      dateLabel?: string;
      options: PlanSessionTransportOption[];
    }
  | {
      /**
       * 住宿选择卡：交通定稿后下发，payload 与 chat 卡 travel_hotel_select
       * 完全同构（cardType + extra.hotelSelect），客户端复用同一组件渲染，
       * 行内「详情」入口直接进飞猪数据整页。
       */
      type: "hotel";
      stage: string;
      title: string;
      payload: Record<string, unknown>;
    }
  | {
      /**
       * 旅游卡片（2026-12-13 新链路）：中间内容由一次 ai-search 直接以 Markdown
       * 给出，卡片只承载「可选交通 / 可选住宿」两段真数据，按用户明确要求才查、
       * 查到才补进同一张卡（客户端按 type=plan 整卡替换，不叠加）。
       *
       * 景点段已从新路由免去（2026-12-13 用户定稿）：景点探索完全由飞猪 Search
       * 完成、纯文字转述，不再装配 views 卡；views 归旧路由（guide）保留，先不做。
       */
      type: "plan";
      stage: string;
      title: string;
      destination: string;
      /** ai-search 的总结段（有才下发） */
      summary?: string;
      /** 景点段（已冻结：新路由不再装配；字段保留给旧路由） */
      views?: PlanSessionViewItem[];
      transport?: {
        label: string;
        dateLabel?: string;
        options: PlanSessionTransportOption[];
      };
      stay?: {
        label: string;
        items: PlanSessionStayItem[];
      };
    };

/** 旅游卡片的景点条目：AI 理由 + 飞猪链接，图/价来自同城热榜（一次查询）。 */
export type PlanSessionViewItem = {
  name: string;
  intro: string;
  photos: string[];
  /** 门票实价（元）；免费=0；未取到不下发 */
  price?: number;
  /** 价格口径（套票/门船票等），展示时与 price 一起读 */
  priceNote?: string;
  /** 飞猪落地页 */
  url?: string;
};

/** 旅游卡片的住宿条目：飞猪在售价 + 评分，图来自平台列表图。 */
export type PlanSessionStayItem = {
  name: string;
  photos: string[];
  rating?: number;
  amount?: number;
  note?: string;
  url?: string;
};

/** 交通选择卡的单个报价行（飞猪实价；amount=null 时卡面如实标「待核价」）。 */
export type PlanSessionTransportOption = {
  mode: "train" | "flight";
  /** 车次/航班号；多段中转用「 / 」拼接 */
  no?: string;
  /** 航司/车型 */
  carrier?: string;
  /** 席别/舱位（二等座/经济舱） */
  seat?: string;
  /** 出发时刻（HH:mm） */
  depart?: string;
  /** 到达时刻（HH:mm） */
  arrive?: string;
  /** 去程耗时（分钟） */
  durationMin?: number;
  /** 往返单人总价；null=平台未公布 */
  amount: number | null;
  /** amount 是去程单程价（往返查询无票源时的退路），卡面要如实标单程 */
  oneWay?: boolean;
  /** 中转枢纽/多段说明 */
  note?: string;
};

/** 预算确认卡明细：金额来自真实报价，null 表示该类目尚未接入计价。 */
export type PlanSessionBudgetItem = {
  key: "transport" | "hotel" | "ticket";
  label: string;
  amount: number | null;
  note?: string;
};

export type PlanSessionBudget = {
  currency: string;
  total: number;
  original: number;
  discount: number;
  items: PlanSessionBudgetItem[];
  pricingMode: string;
  warnings: string[];
  /** 未取到实时价、标「待核价」且不计入合计的条目数 */
  pendingItems?: number;
};

/** 相邻两站之间的真实交通腿（OSRM 路网优先，失败降级估算）。 */
export type PlanSessionDraftLeg = {
  mode: string;
  durationMin: number;
  distanceKm?: number;
  note?: string;
};

/** 方案里的单站：时间、停留时长、交通、开放/预约、以及该站的核实问题。 */
export type PlanSessionDraftStop = {
  time: string;
  endTime?: string;
  name: string;
  type: "hotel" | "attraction" | "restaurant";
  leg?: PlanSessionDraftLeg;
  /** 建议游览/用餐时长（分钟） */
  visitDuration?: number;
  /** 官方/POI 公示开放时间（占位文案不下发） */
  openingHours?: string;
  /** 需要提前预约/预订的提示（知识库或 POI 标注，含渠道口径） */
  booking?: string;
  /** 实时价展示文案（如 ¥68 / ¥644/晚 / 待核价） */
  price?: string;
  /** 该站的核实问题（闭馆日/停止入场/预约/开放时间未取到） */
  issues?: string[];
};

export type PlanSessionDraftDay = {
  label: string;
  /** 站点名串联（旧字段，列表摘要用） */
  stops: string;
  date?: string;
  theme?: string;
  /** 当天在路上合计分钟数（含酒店出发与返回） */
  travelMin?: number;
  items: PlanSessionDraftStop[];
};

/** 逐站核实结果（闭馆日/开放时段/停止入场/预约/密度）。 */
export type PlanSessionVerification = {
  summary: string | null;
  checkedAt: string;
  issues: Array<{
    level: "block" | "warn" | "info";
    kind: string;
    day: number;
    stop: number;
    name: string;
    message: string;
    suggestion?: string;
  }>;
};

export type PlanSessionDraft = {
  planId: string;
  title: string;
  destination: string;
  startDate: string;
  endDate: string;
  /** 逐日方案：每站带时间/交通/开放预约，可直接照着走 */
  days: PlanSessionDraftDay[];
  totalCost?: number;
  /** 核实闸结果：哪站闭馆、哪些要提前预约、哪段排太满 */
  verification?: PlanSessionVerification;
  /** 点名但没排进日程的地点（如实交代，不静默丢弃） */
  wishlistMissed?: string[];
};

export type PlanSessionTurn = {
  ok: true;
  sessionId: string;
  /**
   * gathering=还有问题待对齐 / guide_ready=待勾选筛选卡 /
   * wishlist_ready=待补充自选地点 /
   * ready=信息齐可生成 / budget_ready=已算好预算待确认 /
   * generated=用户确认后已出最终方案 /
   * ai_ready=ai-search 成稿已给（旅游卡片已出，等用户说要交通/住宿）/
   * plan_ready=交通/住宿按需补完，旅游卡片定稿
   */
  state:
    | "gathering"
    | "guide_ready"
    | "wishlist_ready"
    | "transport_ready"
    | "hotel_ready"
    | "ready"
    | "budget_ready"
    | "generated"
    | "ai_ready"
    | "plan_ready";
  /** Agent 话语（可为空串） */
  say: string;
  /** 本轮新增卡片（前端追加到流末尾） */
  cards: PlanSessionCard[];
  draft: PlanSessionDraft | null;
  /** budget_ready / generated 阶段的预算明细 */
  budget: PlanSessionBudget | null;
  /** 核实闸摘要（闭馆日/需预约/排太满；生成后随预算一起给，确认前就能看到风险） */
  verification?: PlanSessionVerification | null;
  /** 右侧档案栏快照（每轮随回执重算，客户端整栏替换） */
  dossier: PlanSessionDossier;
};

// ======================== 会话状态 ========================

/** 编排器产出的下一张问题卡（内部形态，出卡前还要过服务端护栏）。 */
type NextQuestion = {
  id: string;
  stage: string;
  title: string;
  multi: boolean;
  options: string[];
  placeholder?: string;
  allowNote?: boolean;
};

export type PlanSession = {
  id: string;
  /** 归属用户 actorId：会话按 actor 分区落盘，续聊/列表只限本 actor */
  actorId: string;
  createdAt: number;
  updatedAt: number;
  destination?: string;
  days?: number;
  startDate?: string;
  endDate?: string;
  /** 出发地（大交通实时价必需；未知则不报价，如实标「未含」） */
  origin?: string;
  /** 出发地来源：located=按用户定位补的默认值（预算/简报如实标注，不冒充用户原话） */
  originSource?: "located";
  /** 用户定位解析出的默认出发地（会话创建时从 LocationCoordinator 最近缓存被动读取；缓存为空时首轮回填会主动要一次 GPS） */
  locatedOrigin?: { city: string; region: string; locatedAt: number };
  /**
   * 待确认的出发地冲突（2026-12-11 兴义↔新沂事故）：用户输入的城市与已确认/
   * 定位出发地不一致时，不悄悄改口，先出一张确认卡；用户点选后按答复定值。
   */
  pendingOriginConfirm?: { existing: string; proposed: string };
  /** 每会话至多主动向客户端要一次 GPS（防止每轮都等 12s 定位超时） */
  originLocateAttempted?: boolean;
  /** 用户原始诉求（generate 时并入规划 input，extractPreferences 继续生效） */
  originalMessage: string;
  /**
   * 本轮走哪条路由（2026-12-13）：ai=对齐后一次 ai-search 出成稿 + 旅游卡片；
   * guide=原来的图文筛选卡 → 交通 → 住宿那套。缺省按 TRAVEL_PLAN_ROUTE，默认 ai。
   * 两条路由的卡片与端点都保留，切换只是改这一个字段。
   */
  route?: "ai" | "guide";
  /** 已确认问答（id 命中的维度不再出卡） */
  answers: PlanSessionAnswer[];
  /** 当前挂起的问题卡（客户端答完即由回执换下一张） */
  pendingQuestion?: { id: string; question: string };
  /** 对话历史（含点选回传，编排器的完整上下文） */
  history: Array<{ role: "user" | "assistant"; content: string }>;
  /** 编排器判定信息已齐（另有轮数封顶兜底） */
  ready: boolean;
  /** 已发出的追问卡轮数（防无限连环问） */
  questionTurns: number;
  draft: PlanSessionDraft | null;
  /** 已算好、待用户确认的预算明细 */
  budget?: PlanSessionBudget;
  budgetApproved: boolean;
  /** 种草筛选候选（首次信息齐时生成；目的地变化后重生成） */
  guide?: { destination: string; cats: PlanSessionGuideCat[] };
  guideSent: boolean;
  /**
   * 需求对齐后一次 ai-search 的成稿候选（景点/酒店/航班 + 理由）。
   * 只用于「优先入选 + 卡面介绍」，不承载价格/余票；null=没拿到，走原榜单。
   */
  aiPlan?: AiTravelPlan | null;
  /** 用户在筛选卡上勾选的条目（景点/住宿） */
  guideSelections?: { view: string[]; stay: string[] };
  /** 筛选后用户自己补的地点/酒店（自由输入，与勾选合并后进入规划） */
  extras?: { view: string[]; stay: string[]; note?: string };
  /** 已发出补充卡、还在等用户回（自由文本也当补充处理；2026-12-12 起新会话不再发补充卡，仅旧会话兼容） */
  awaitingExtras?: boolean;
  /**
   * 新链路（2026-12-13 定稿）：ai-search 成稿已给之后的两三步封闭问答。
   * extras=等用户说要不要交通/住宿；transport=等出行方式；stay=等住宿要求；
   * done=交通/住宿都处理完，卡片定稿。
   */
  planStage?: "extras" | "transport" | "stay" | "done";
  /** 已下发的旅游卡片快照（续轮整卡替换 / 刷新恢复） */
  planCard?: Extract<PlanSessionCard, { type: "plan" }>;
  /** 用户这两项要不要：问过就落值，不再重复问 */
  planWantsTransport?: boolean;
  planWantsStay?: boolean;
  /**
   * 已问过出行方式、还在等用户答复（2026-12-12 定稿：文字询问，不出选择卡）。
   * 答复由编排器记成 transport 维度答案，随后按偏好查飞猪实价下发交通卡。
   */
  awaitingTransport?: boolean;
  /** 用户已选的出行方式偏好（答案 → 枚举的确定性映射，同 budgetTierHintOf 口径） */
  transportPref?: "train" | "flight" | "any";
  /**
   * 用户要往返票（先问过再查）：true=按返程日查往返总价；false=单程；
   * 缺省=还没问过/没答（单程口径，绝不把去程价冒充往返）。
   */
  roundTrip?: boolean;
  /** 已问过住宿要求、还在等用户答复（文字询问；答完才查飞猪出住宿卡） */
  awaitingHotelPref?: boolean;
  /** 用户住宿要求（档次/位置/诉求关键词）：查询前先问，按这份要求查一次 */
  hotelPref?: { tier?: HotelTier; keywords?: string };
  /** 已下发交通卡、还在等点选（卡快照挂在会话上，刷新可恢复） */
  pendingTransportCard?: PlanSessionCard;
  /** 已下发住宿卡、还在等点选/跳过（payload 落盘，刷新可恢复） */
  pendingHotelCard?: PlanSessionCard;
  /** 住宿卡已下发、还在等点选/跳过（与 pendingHotelCard 同步置位，语义标记） */
  awaitingHotel?: boolean;
  /**
   * 出卡前纯文字规划已问过的核心维度（规范 id：origin/party/budget）。
   * 2026-12-12 定稿：没说清的核心维度至少文字问过一轮才准放行筛选卡；
   * 问过但用户没正面回答的不再追问（防查户口），视为放行。
   */
  askedDims?: string[];
};

/** 追问卡总数封顶：到顶后不再出卡，目的地在手就直接出方案。 */
const MAX_QUESTION_TURNS = 8;

// ═══ 出卡前的纯文字规划门槛（2026-12-12 定稿）═══
// 用户诉求：旅游卡片出现之前，先有一段纯文字的规划对话。硬护栏：没说清的
// 核心维度（出发地/同行人/预算）必须各用文字问过一轮才准放行筛选卡；
// 说清楚的不重复问；问过但没正面回答的不再追问（防查户口），视为放行。
// 行程卡之后的大交通/住宿走「文字问 → 答复 → 拉实价 → 出卡」的逐轮节奏，
// 不在此列。
const CORE_ASK_DIMS: ReadonlyArray<{
  id: "origin" | "party" | "budget";
  ask: string;
}> = [
  { id: "origin", ask: "从哪儿出发？" },
  { id: "party", ask: "几个人去？" },
  { id: "budget", ask: "预算大概多少？" },
];

/** 编排器自拟的维度 id → 规范核心维度 id（companions=party 之类别名归一）。 */
function canonicalAskDim(id: string): string | null {
  const key = id.trim().toLowerCase();
  if (!key) return null;
  if (key === "origin" || key.includes("出发")) return "origin";
  if (
    key === "party" ||
    key === "companions" ||
    key.includes("同行") ||
    key.includes("和谁") ||
    key.includes("几个人")
  ) {
    return "party";
  }
  if (key === "budget" || key.includes("预算") || key.includes("花费")) return "budget";
  return null;
}

/** 问题落入「已问过」账：只记核心维度，非核心维度不占门槛。 */
function recordAskedDim(session: PlanSession, questionId: string): void {
  const core = canonicalAskDim(questionId);
  if (!core) return;
  session.askedDims = session.askedDims ?? [];
  if (!session.askedDims.includes(core)) session.askedDims.push(core);
}

/** 核心维度是否已说清：origin 看会话值（含定位默认），其余看已确认问答。 */
function coreDimSettled(
  session: PlanSession,
  id: "origin" | "party" | "budget",
): boolean {
  if (id === "origin") return Boolean(session.origin);
  if (id === "party") return partyValueOf(session) != null;
  return answerValueOf(session, ["budget"], /预算|花费|住宿标准/) != null;
}

/** 还没说清、也没问过的核心维度（出卡门槛的判定输入，按追问优先序排好）。 */
function missingCoreDims(session: PlanSession): Array<{
  id: "origin" | "party" | "budget";
  ask: string;
}> {
  // 筛选卡已经出过（或已勾选）的会话不再回头补问——门槛只拦「首卡之前」。
  if (session.guideSent || session.guideSelections) return [];
  return CORE_ASK_DIMS.filter(
    (d) => !coreDimSettled(session, d.id) && !(session.askedDims ?? []).includes(d.id),
  );
}

// ======================== 会话存储（内存 + 磁盘双层） ========================

/** 内存 TTL：清出后磁盘仍在（可恢复），不是删除。 */
const SESSION_TTL_MS = 2 * 60 * 60 * 1000;
/** 磁盘留存期：30 天后随清扫删除（规划会话是短生命周期数据，不是档案）。 */
const SESSION_DISK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// 测试可用 TRAVEL_PLAN_SESSIONS_DIR 覆盖存储目录（默认 data/travel-plan-sessions）
const SESSIONS_DIR = path.resolve(
  process.env.TRAVEL_PLAN_SESSIONS_DIR || path.join(getDataDir(), "travel-plan-sessions"),
);
const sessions = new Map<string, PlanSession>();

/** actor → 目录名（与行程库同一净化规则）；缺省归入 _unassigned */
function actorBucket(actorId: string | undefined): string {
  return (actorId && sanitizeActorKey(actorId)) || "_unassigned";
}

function actorSessionsDir(actorId: string): string {
  return path.join(SESSIONS_DIR, actorBucket(actorId));
}

function sessionPath(actorId: string, id: string): string {
  return path.join(actorSessionsDir(actorId), `${path.basename(id)}.json`);
}

/** 每轮变更后落盘（同步写：规划是低频交互，与 travelPlanStore 同一口径）。 */
function saveSession(session: PlanSession): void {
  sessions.set(session.id, session);
  try {
    const dir = actorSessionsDir(session.actorId);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(sessionPath(session.actorId, session.id), JSON.stringify(session), "utf8");
  } catch (err) {
    console.error("[travel-plan-session] save failed:", err);
  }
}

/**
 * 旧会话兼容（2026-11-07 食物改为用户自行决定，不进规划）：
 * 历史落盘的 guide / 勾选 / 补充里可能还留着 food 段，读回时直接剥掉，
 * 保证恢复出来的卡与档案不再下发 food 分类。
 */
function dropLegacyFood(session: PlanSession): void {
  if (session.guide) {
    session.guide.cats = session.guide.cats.filter((c) => (c.key as string) !== "food");
  }
  for (const holder of [session.guideSelections, session.extras]) {
    if (holder) delete (holder as { food?: string[] }).food;
  }
}

/**
 * 内存未命中 → 惰性读本 actor 目录：服务重启 / 内存被 TTL 清出后凭 sessionId 仍可续聊。
 * 只读本 actor 目录，别的 actor 的同 id 会话读不到（天然 404）。
 */
function getSession(actorId: string, id: string): PlanSession | null {
  const cached = sessions.get(id);
  if (cached) return actorBucket(cached.actorId) === actorBucket(actorId) ? cached : null;
  if (!id || id.includes("/") || id.includes("\\") || id.includes("..")) return null;
  try {
    const parsed = JSON.parse(
      fs.readFileSync(sessionPath(actorId, id), "utf8"),
    ) as PlanSession;
    if (parsed?.id && Array.isArray(parsed.history)) {
      dropLegacyFood(parsed);
      sessions.set(parsed.id, parsed);
      return parsed;
    }
  } catch {
    // 不存在/损坏 → null
  }
  return null;
}

/** 双层清扫：内存 2h 清出（磁盘保留可恢复）；磁盘按 actor 子目录 30 天过期删除。 */
function pruneSessions(): void {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (now - s.updatedAt > SESSION_TTL_MS) sessions.delete(id);
  }
  try {
    if (!fs.existsSync(SESSIONS_DIR)) return;
    for (const entry of fs.readdirSync(SESSIONS_DIR, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const dir = path.join(SESSIONS_DIR, entry.name);
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith(".json")) continue;
        const p = path.join(dir, f);
        try {
          if (now - fs.statSync(p).mtimeMs > SESSION_DISK_TTL_MS) fs.rmSync(p, { force: true });
        } catch {
          // 单个文件失败不影响其余
        }
      }
    }
  } catch (err) {
    console.error("[travel-plan-session] prune failed:", err);
  }
}

function newSessionId(): string {
  return `ps-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

// ======================== LLM 编排器 ========================

type Orchestration = {
  updates: {
    destination: string | null;
    origin: string | null;
    days: number | null;
    startDate: string | null;
    endDate: string | null;
  };
  /** 用户在消息里直接交代/修改的维度（覆盖 answers 旧值） */
  answerUpdates: Array<{ id: string; question: string; answer: string }>;
  say: string;
  ready: boolean;
  progress: PlanSessionProgress;
  question: NextQuestion | null;
};

function knownStateText(session: PlanSession): string {
  const parts: string[] = [
    session.destination ? `目的地=${session.destination}` : "目的地=未知",
    session.origin ? `出发地=${session.origin}` : "出发地=未知",
  ];
  if (session.days) parts.push(`天数=${session.days}天`);
  else if (session.startDate && session.endDate) {
    parts.push(`日期=${session.startDate}~${session.endDate}`);
  } else parts.push("天数/日期=未知");
  return parts.join("；");
}

/**
 * 编排器（一次 LLM 调用/轮）：提取本轮信息 + 决定回应、下一张问题卡、
 * ready 判定。问题与选项全部按上下文生成，服务端不提供任何题目模板；
 * 无 key/调用失败返回 null 走降级路径。
 */
async function orchestrateTurn(session: PlanSession): Promise<Orchestration | null> {
  // 统一模型调用层：用该账号绑定的模型（平台不兜底模型）。
  const resolved = unifiedLlmClient(session.actorId);
  if (!resolved) return null;
  const { client: openai, config } = resolved;
  const model = config.model;
  const now = new Date();
  const two = (v: number): string => String(v).padStart(2, "0");
  const today = `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`;
  const qa =
    session.answers.length > 0
      ? session.answers.map((a) => `- ${a.question}：${a.answer}`).join("\n")
      : "（暂无）";
  const located = session.locatedOrigin;
  const locAgeMin = located ? Math.floor((Date.now() - located.locatedAt) / 60_000) : 0;
  const locAgeText =
    locAgeMin < 60 ? `${Math.max(1, locAgeMin)} 分钟前` : `${Math.floor(locAgeMin / 60)} 小时前`;
  const locationBlock = located
    ? `【用户定位】${located.region ? `${located.region} · ` : ""}${located.city}（GPS 定位于 ${locAgeText}）。这是系统后台定位，不是用户说的话。\n`
    : "";
  // 行程卡后的大交通追问是会话层用固定话术问的：明确告诉编排器这一维怎么记，
  // 否则它常常不把「坐高铁」写进 answerUpdates，会话层只能原样再问一遍。
  const transportBlock = session.awaitingTransport
    ? "【待答问题】上一轮已用文字问过大交通方式（高铁还是飞机，也可以「都看看」）。用户本轮答复了出行方式就必须写进 answerUpdates：id 固定 transport、question 写「大交通」、answer 写「高铁」「飞机」或「都看看」。\n"
    : "";
  // 新路由（ai，2026-12-14 用户要求保留）：成稿后「要不要交通/住宿」由编排器
  // 自然发问，会话层不写死问法；这里只交代当前阶段问什么。旧路由 guide 不进
  // 这些阶段（planStage 为空），零注入不打扰。
  const planStageBlock =
    session.planStage === "transport"
      ? "【成稿后·大交通】方案正文已经交给用户，不要再问目的地、天数、景点、酒店。用一句话问用户想坐高铁还是飞机、往返还是单程，不要出问题卡。\n"
      : session.planStage === "stay"
        ? "【成稿后·住宿】方案正文已经交给用户，不要再问目的地、天数、景点、交通。用一句话问用户住宿有什么讲究（档次/位置/偏好），不要出问题卡。\n"
        : session.planStage === "extras"
          ? "【成稿后】方案正文已经交给用户，不要再问目的地、天数、景点。用一句话问用户交通和住宿要不要一起看看（顺着用户这句已说要的那项问细节也行），不要出问题卡。\n"
          : "";

  // 统一人格（与聊天主链路同一份）：约束编排器 say 的口吻，让规划对话的
  // 语气与正常聊天一致；块缺失（soul 文档不存在）时零注入不挡路。
  const persona = buildPersonaPrompt({ actorId: session.actorId });

  const system =
    (persona ? `${persona}\n\n` : "") +
    "你是行程规划会话的编排器，逐轮决定「回复什么、信息还缺什么、下一张问题卡问什么」。" +
    `今天是 ${today}。\n` +
    `【当前已知】${knownStateText(session)}\n` +
    `【已确认问答】\n${qa}\n` +
    locationBlock +
    transportBlock +
    planStageBlock +
    "\n只输出 JSON：\n" +
    '{"updates":{"destination":"目的地|null","origin":"出发城市|null","days":天数|null,"startDate":"YYYY-MM-DD|null","endDate":"YYYY-MM-DD|null"},' +
    '"answerUpdates":{"维度id":{"question":"维度名","answer":"用户给的答案"}},' +
    '"say":"口语回应","ready":false,' +
    '"progress":{"done":2,"total":4,"summary":"已确认要点"},' +
    '"question":{"id":"维度id","stage":"2-4字阶段名","title":"口语问题","multi":false,' +
    '"options":["选项"],"placeholder":"可选自由输入占位","allowNote":false}|null}\n' +
    "硬规则：\n" +
    "0. 本轮用户原话是最高权威：【当前已知】/【已确认问答】只用于决定「不再追问」，绝不能当作用户不改主意的证据。用户点名了目的地/天数/日期（包括换目的地——如「不去贵阳了，帮我规划去厦门」「帮我规划去厦门玩的行程」这类与已知不同的新城市），必须把新值写进 updates 对应字段，并在 say 里自然确认（「好，这次按厦门来」）；只有用户本轮没提到的字段才填 null，禁止编造。\n" +
    "1. updates 只填本轮用户消息里新增或明确修改的信息；「5、6天」这类未定的模糊表达不填 days。\n" +
    "2. 用户在消息里直接交代或修改的维度写进 answerUpdates（覆盖旧值）；点选回答已自动记录，不必重复写。\n" +
    "3. 【已确认问答】和对话历史里出现过的信息一律视为已知：绝不再问、say 里不反问。「随便/都行/到地再说」也算已确认，不再问该维度。\n" +
    "4. question 只问规划行程确实需要、且目前还不知道的信息。目的地未定时 question=null，用 say 文字问去哪儿；天数/日期未定时优先问它。\n" +
    "5. 用户给过模糊表达的顺着它问：选项必须贴合用户原话与目的地（说了「5、6天」→ options [\"5天\",\"6天\"]、title「5天还是6天？」），禁止与上下文无关的通用选项。\n" +
    "6. 每轮最多一问；options 2~6 个、每个 ≤8 字；multi 仅在确实可多选时 true；天数/日期类问题可给 placeholder（如「或直接说日期，如：10月1日出发」）并 allowNote=true。\n" +
    "7. 预算类问题 question.id 固定写 budget；选项带档位词锚点（经济/舒适/品质/豪华），可加口语后缀（如「舒适 · 性价比」），保证下游规划引擎能识别；必给 placeholder（如「或直接填个大概预算，如：人均 3000」）并 allowNote=true，用户可以不选档位、只填金额作答。用户自报了金额时，answerUpdates 的 budget 答案写成「自报¥N · 档位」，档位由你结合目的地与天数判断（经济/舒适/品质/豪华），金额原样保留。\n" +
    "8. 问得像朋友聊天，不要查户口：目的地+天数/日期之外，最多再挑 2 个有用的维度问（出发地/预算/大交通/同行人…按需取用），其余交给生成引擎。具体玩哪些景点、住哪家酒店、吃什么由下一步的图文筛选卡负责，绝对不要问这些。同行人类问题的 question.id 固定写 party，options 给 2~5 个同行人（一个人/情侣/朋友/带父母/带孩子…，选项要写成能认出同行关系的词，卡片才能顺手给出节奏推断）。同行人已知后绝不再单独问节奏：节奏按同行人自动定（情侣、家人→松弛；朋友→紧凑；独自→均衡），卡片会把推断结果显示出来让用户改。只有用户主动说「想紧凑/想放松」或与同行人明显矛盾时，在 say 里确认一句即可，不出节奏卡。\n" +
    "8.1 大交通要按真实票价算，必须先有出发地：用户没说出发地时，优先把【用户定位】城市当默认出发地——updates.origin 直接填该城市，say 里顺带自然说一句「按你的定位从X出发」，绝不出 origin 问题卡；只有【用户定位】缺失时才问「从哪儿出发」（question.id 固定用 origin，multi=false），选项可给几个常见城市或让用户直接说。用户明确表示不坐大交通/不用管交通，就不必再问。\n" +
    "9. 信息足够出方案时 ready=true 且 question=null。硬性前提：目的地与天数/日期都已定，而且出发地、同行人、预算这三个维度里用户没说清的每一个都已经文字问过（说清的不重复问；问过但用户没正面回答的视为放弃，不再追问）。还有没问过的核心维度时：不出 question 卡、ready=false，在 say 里用一句自然的话把缺的维度一次性问完（如「从哪儿出发？几个人去？预算大概多少？」），问哪个提哪个，缺几个问几个，不啰嗦。\n" +
    "10. progress.done=已确认维度数、total=预计总数（3~6）、summary 用「 · 」串已确认要点（如「新疆 · 5天 · 舒适」）。\n" +
    "11. say ≤40 字、口语化、不复读用户原话、不列清单；ready 时 say 表达「信息齐了，我来出方案」，并顺口一句邀请——之后要看交通或住宿可以继续说（不要展开问细节）。";

  const history = session.history.slice(-16).map((h) => ({
    role: h.role,
    content: h.content.slice(0, 300),
  }));

  const baseParams = {
    model,
    temperature: 0.3,
    max_tokens: 700,
    response_format: { type: "json_object" as const },
    messages: [{ role: "system", content: system }, ...history],
  };
  const requestContent = async (extra: Record<string, unknown>): Promise<string> => {
    const response = await openai.chat.completions.create({
      ...baseParams,
      ...extra,
    } as never);
    auditChatCompletion({
      stage: "travel_plan",
      messages: baseParams.messages,
      completion: response,
      model,
    });
    return response.choices[0]?.message?.content?.trim() ?? "";
  };

  try {
    let parsed = tryParseJson(await requestContent(bypassChatRequestExtras()));
    if (!parsed) {
      // deepseek-flash 实测缺陷：json_object + 关思考在长提示词下整段空白 content。
      // 去掉思考开关（保留 json_object）重试一次即可拿到正常 JSON。
      console.warn("[travel-plan-session] 编排器首轮输出空白/不可解析，开思考重试一次");
      parsed = tryParseJson(await requestContent({}));
    }
    if (!parsed) return null;
    return normalizeOrchestration(parsed, session);
  } catch (err) {
    console.warn(
      "[travel-plan-session] 编排失败（走降级路径）:",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}

/** 从模型输出里抠 JSON：容忍 ```json 围栏和前后杂文。 */
function tryParseJson(text: string): Record<string, unknown> | null {
  const t = text.replace(/```(?:json)?/gi, "").trim();
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(t.slice(start, end + 1));
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** LLM 输出做钳制与兜底，坏字段静默丢弃而不是整轮失败。 */
export function normalizeOrchestration(
  raw: Record<string, unknown>,
  session: PlanSession,
): Orchestration {
  const upd = (raw.updates ?? {}) as Record<string, unknown>;
  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  const updates = {
    destination:
      typeof upd.destination === "string" && upd.destination.trim()
        ? upd.destination.trim().slice(0, 40)
        : null,
    origin:
      typeof upd.origin === "string" && upd.origin.trim()
        ? upd.origin.trim().slice(0, 40)
        : null,
    days:
      typeof upd.days === "number" && upd.days > 0 && upd.days <= 30
        ? Math.round(upd.days)
        : null,
    startDate:
      typeof upd.startDate === "string" && dateRe.test(upd.startDate)
        ? upd.startDate
        : null,
    endDate: typeof upd.endDate === "string" && dateRe.test(upd.endDate) ? upd.endDate : null,
  };

  const answerUpdates: Array<{ id: string; question: string; answer: string }> = [];
  const rawAnswers = (raw.answerUpdates ?? {}) as Record<string, unknown>;
  for (const [id, val] of Object.entries(rawAnswers)) {
    const answer =
      typeof val === "string"
        ? val.trim()
        : typeof val === "object" &&
            val !== null &&
            typeof (val as { answer?: unknown }).answer === "string"
          ? ((val as { answer: string }).answer).trim()
          : "";
    if (!id || !answer) continue;
    const question =
      typeof val === "object" &&
      val !== null &&
      typeof (val as { question?: unknown }).question === "string"
        ? ((val as { question: string }).question).trim().slice(0, 20)
        : id;
    answerUpdates.push({ id: id.slice(0, 24), question, answer: answer.slice(0, 60) });
  }

  let question: NextQuestion | null = null;
  const q = raw.question;
  if (q !== null && q !== undefined && typeof q === "object") {
    const o = q as Record<string, unknown>;
    const title = typeof o.title === "string" ? o.title.trim().slice(0, 40) : "";
    const options = Array.isArray(o.options)
      ? (o.options as unknown[])
          .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
          .map((v) => v.trim().slice(0, 12))
          .slice(0, 6)
      : [];
    const placeholder =
      typeof o.placeholder === "string" && o.placeholder.trim()
        ? o.placeholder.trim().slice(0, 40)
        : undefined;
    const allowNote = o.allowNote === true;
    if (title && (options.length >= 2 || (allowNote && placeholder))) {
      const rawId = typeof o.id === "string" && o.id.trim() ? o.id.trim().slice(0, 24) : "more";
      const id = /^(origin|departure|departureCity|depart|from)$/i.test(rawId)
        ? "origin"
        : /^(budget|yusuan|预算)$/i.test(rawId)
          ? "budget"
          : rawId;
      // 预算卡必须留自由填写入口：LLM 漏给 placeholder/allowNote 时确定性补上
      const budgetFill = id === "budget";
      const effAllowNote = allowNote || budgetFill;
      const effPlaceholder =
        placeholder ?? (budgetFill ? "或直接填个大概预算，如：人均 3000" : undefined);
      question = {
        id,
        stage:
          typeof o.stage === "string" && o.stage.trim()
            ? o.stage.trim().slice(0, 12)
            : "还想确认",
        title,
        multi: o.multi === true,
        options,
        ...(effPlaceholder ? { placeholder: effPlaceholder } : {}),
        ...(effAllowNote ? { allowNote: true } : {}),
      };
    }
  }

  return {
    updates,
    answerUpdates,
    say: typeof raw.say === "string" ? raw.say.trim().slice(0, 120) : "",
    ready: raw.ready === true,
    progress: clampProgress(raw.progress, session),
    question,
  };
}

/** LLM 进度做钳制；拿不到就按会话状态确定性兜底。 */
function clampProgress(raw: unknown, session: PlanSession): PlanSessionProgress {
  const p = (raw ?? {}) as { done?: unknown; total?: unknown; summary?: unknown };
  const done =
    typeof p.done === "number" && Number.isFinite(p.done)
      ? Math.max(0, Math.min(8, Math.round(p.done)))
      : 0;
  let total =
    typeof p.total === "number" && Number.isFinite(p.total)
      ? Math.max(1, Math.min(8, Math.round(p.total)))
      : 5;
  if (total < done) total = Math.min(8, done);
  const summary =
    typeof p.summary === "string" && p.summary.trim()
      ? p.summary.trim().slice(0, 40)
      : stateSummary(session);
  return { done, total, summary };
}

function stateSummary(session: PlanSession): string {
  const parts: string[] = [];
  if (session.destination) parts.push(session.destination);
  const days = effectiveDays(session);
  if (days) parts.push(`${days}天`);
  for (const a of session.answers) {
    const v = a.answer.split("（")[0]!.trim();
    if (v && !/^(先不选|到地再说|随便|都行)/.test(v) && parts.length < 4) parts.push(v);
  }
  return parts.join(" · ");
}

/** 口语出发地 → 城市名（「从北京出发」→ 北京；「北京/天津都行」取第一个）。 */
function normalizeOrigin(text: string): string {
  const first = text.split(/[、,，/／（(]/)[0]!.trim();
  return first
    .replace(/^从/, "")
    .replace(/(出发|起飞|走|过去|过来)$/g, "")
    .trim()
    .slice(0, 20);
}

function applyOriginAnswer(session: PlanSession): void {
  if (session.origin) return;
  const hit = session.answers.find(
    (a) => a.id === "origin" || /出发地|从哪|哪儿出发|从哪里出发/.test(a.question),
  );
  if (!hit) return;
  const value = normalizeOrigin(hit.answer);
  if (value && !/^(不想|不用|不要|随便|都行|先不选|到地再说)/.test(value)) {
    session.origin = value;
  }
}

/**
 * 出发地确认卡已点选：只在答复能对上冲突的任一侧时定值，其它答复（如用户补充
 * 说明）不猜，保留待确认状态等下一轮。
 */
export function applyOriginConfirmAnswer(session: PlanSession): void {  const pending = session.pendingOriginConfirm;
  if (!pending) return;
  const ans = session.answers.find((a) => a.id === "origin_confirm");
  if (!ans) return;
  const picked = normalizeOrigin(ans.answer);
  if (!picked || /^(不想|不用|不要|随便|都行|先不选|到地再说)/.test(picked)) return;
  if (sameCity(picked, pending.proposed)) {
    session.origin = pending.proposed;
    session.originSource = undefined;
  } else if (sameCity(picked, pending.existing)) {
    session.origin = pending.existing;
    session.originSource =
      session.locatedOrigin && sameCity(session.locatedOrigin.city, pending.existing)
        ? "located"
        : undefined;
  } else {
    return;
  }
  session.pendingOriginConfirm = undefined;
  // 消费掉的确认答复不能留档：answers 是整会话累积的，留下的旧答复会在下一次
  // 冲突出卡时被 applyOriginConfirmAnswer 当成「用户已点选」直接定值，等于用户
  // 没确认就被静默改口。
  session.answers = session.answers.filter((a) => a.id !== "origin_confirm");
}

/**
 * 出发地按定位兜底：编排器/正则都没拿到出发地时，用本 actor 的定位城市当默认出发地
 * （标 located，简报/预算如实标注）。两级来源都限定 session.actorId：
 *   1. 会话创建时被动读到的本 actor 最近定位缓存（locatedOrigin）；
 *   2. 缓存为空时向本 actor 自己的在线设备要一次 GPS（requestLocation，每会话至多
 *      一次——防每轮都等 12s 超时）。该 actor 无在线设备返回 null，维持反问兜底。
 * say 没提及时补一句说明。回填后 filterQuestion 自然拦掉 origin 卡。
 */
export async function backfillOriginFromLocation(
  session: PlanSession,
  say: string,
  opts: { retry?: boolean } = {},
): Promise<string> {
  if (session.origin) return say;
  // retry=true：交通阶段专用。会话创建时那一次定位可能因为 App 刚启动/无权限而
  // 拿不到（真机会话里 originLocateAttempted=true 但 origin 仍为空），到拉机票时
  // 再试一次；仍失败就继续让上层文字反问，不做任何编造。
  if (!session.locatedOrigin && (!session.originLocateAttempted || opts.retry)) {
    session.originLocateAttempted = true;
    const coordinator = planSessionLocationCoordinator;
    if (coordinator) {
      const loc = await coordinator.requestLocation(session.actorId, "travel.origin").catch(() => null);
      if (loc) {
        const resolved = await resolveOriginFromLocation(loc).catch(() => null);
        if (resolved) {
          session.locatedOrigin = { ...resolved, locatedAt: Date.now() };
          console.log(`[travel-plan-session] 出发地主动定位成功：${resolved.city}（${resolved.region || "未知省份"}）`);
        }
      }
    }
  }
  if (!session.locatedOrigin) return say;
  const { city } = session.locatedOrigin;
  session.origin = city;
  session.originSource = "located";
  return say.includes(city) ? say : `${say}出发地按你的定位取${city}。`;
}

function applyAnswerUpdates(
  session: PlanSession,
  updates: Array<{ id: string; question: string; answer: string }>,
): void {
  for (const u of updates) {
    const i = session.answers.findIndex((a) => a.id === u.id);
    if (i >= 0) {
      session.answers[i] = {
        id: u.id,
        question: u.question || session.answers[i]!.question,
        answer: u.answer,
      };
    } else {
      session.answers.push({ id: u.id, question: u.question || u.id, answer: u.answer });
    }
  }
}

// ======================== 降级路径（LLM 不可用） ========================

/** 从自由文本里解析起止日期（支持 2026-10-01 / 10月1日）。 */
function parseDateRange(note: string): {
  startDate?: string;
  endDate?: string;
  days?: number;
} {
  const now = new Date();
  const yearNow = now.getFullYear();
  const two = (v: number): string => String(v).padStart(2, "0");
  const valid = (m: number, d: number): boolean =>
    m >= 1 && m <= 12 && d >= 1 && d <= 31;

  const isoMatches = [...note.matchAll(/(\d{4})-(\d{1,2})-(\d{1,2})/g)].map((m) => ({
    year: Number(m[1]),
    month: Number(m[2]),
    day: Number(m[3]),
  }));
  const cnMatches = [...note.matchAll(/(?:(\d{4})年)?(\d{1,2})月(\d{1,2})[日号]?/g)].map((m) => ({
    year: m[1] ? Number(m[1]) : undefined,
    month: Number(m[2]),
    day: Number(m[3]),
  }));
  const matches = (isoMatches.length > 0 ? isoMatches : cnMatches).filter((d) =>
    valid(d.month, d.day),
  );
  if (matches.length === 0) return {};

  const normalize = (m: { year?: number; month: number; day: number }): string => {
    let year = m.year ?? yearNow;
    const stamp = Date.UTC(year, m.month - 1, m.day);
    if (m.year == null && stamp < Date.UTC(yearNow, now.getMonth(), now.getDate())) {
      year += 1;
    }
    return `${year}-${two(m.month)}-${two(m.day)}`;
  };
  const startDate = normalize(matches[0]!);
  if (matches.length >= 2) {
    const endDate = normalize(matches[1]!);
    const start = Date.parse(`${startDate}T00:00:00Z`);
    const end = Date.parse(`${endDate}T00:00:00Z`);
    const days =
      !Number.isNaN(start) && !Number.isNaN(end) && end >= start
        ? Math.round((end - start) / 86_400_000) + 1
        : undefined;
    return { startDate, endDate, ...(days ? { days } : {}) };
  }
  return { startDate };
}

/** 只给了出发日期 + 天数时补齐返回日（天气窗口/草案展示用）。 */
function deriveEndFromStart(session: PlanSession): void {
  if (session.days && session.startDate && !session.endDate) {
    const start = Date.parse(`${session.startDate}T00:00:00Z`);
    if (!Number.isNaN(start)) {
      const end = new Date(start + (session.days - 1) * 86_400_000);
      const two = (v: number): string => String(v).padStart(2, "0");
      session.endDate = `${end.getUTCFullYear()}-${two(end.getUTCMonth() + 1)}-${two(end.getUTCDate())}`;
    }
  }
}

/**
 * 降级轮：正则抓目的地/天数/日期，只用文字问最关键的缺口，不出卡
 * （问题卡全部由编排器生成，没有编排器就没有卡）。
 */
async function fallbackTurn(
  session: PlanSession,
  service?: PlanningService,
): Promise<PlanSessionTurn> {
  const lastUser =
    [...session.history].reverse().find((h) => h.role === "user")?.content ?? "";
  const prevAssistant =
    [...session.history].reverse().find((h) => h.role === "assistant")?.content ?? "";
  // 裸城市名（「上海」/「三亚市」/「上海，坐高铁」前半句）：降级轮里既可能是
  // 目的地也可能是出发地，归属由上下文决定，绝不当成两处同时落值。
  // 带天数/人数/价格/出行方式/动词的一律不算城市（「四天」「都看看」「两个人」
  // 「帮我规划去三亚玩」不能被当成出发地）。
  const cityStop =
    /[天日人号月年元块晚次位我你他她帮想不要去来到看玩找订从规划旅游度假出差逛街说给和与及]|都看|都行|随便|高铁|火车|飞机|航班|动车/;
  const cityOf = (raw: string): string => {
    const t = raw.trim().replace(/市$/, "");
    return /^[\u4e00-\u9fa5]{2,8}$/.test(t) && !cityStop.test(t) ? t : "";
  };
  const bareCity = cityOf(lastUser);
  // 「上海，坐高铁」这种一句答两件事：前半句是城市，后半句交给出行方式词表。
  const headCity = cityOf(lastUser.split(/[，,。！？：:；;\s]/)[0] ?? "");
  let destinationFromBareCity = false;
  const destMatch =
    /去([^，。！？\s]{2,12}?)(玩|旅游|度假|出差|待|逛|$)/.exec(lastUser) ??
    /^([^，。！？\s\d]{2,8})\s*[\d一二三四五六七八九十]+\s*(?:天|日)/.exec(lastUser.trim()) ??
    /^([^，。！？\s]{2,8})(三日|三天|四日|四天|五日|五天|两日|两天)游?$/.exec(lastUser.trim());
  if (destMatch) {
    session.destination = destMatch[1]!.trim();
  } else if (!session.destination && bareCity && /目的地|想去哪儿/.test(prevAssistant)) {
    // 上一轮刚问过目的地、用户只回一个城市名：这就是目的地（旧正则漏这种答法，
    // 真机会话「三亚4天，想挑热门景点」→ 反问目的地后死循环即此形态）。
    session.destination = bareCity;
    destinationFromBareCity = true;
  }
  const dayMatch = /(\d+)\s*天/.exec(lastUser);
  if (dayMatch) session.days = Math.min(30, Math.max(1, Number(dayMatch[1])));
  const range = parseDateRange(lastUser);
  if (range.startDate) session.startDate = range.startDate;
  if (range.endDate) session.endDate = range.endDate;
  if (!session.days && range.days) session.days = range.days;
  const originMatch =
    /从([^，。！？\s]{2,10}?)(?:出发|起飞|走)/.exec(lastUser) ??
    /^([^，。！？\s]{2,8})出发/.exec(lastUser.trim());
  if (originMatch?.[1] && originMatch[1] !== session.destination) {
    session.origin = normalizeOrigin(originMatch[1]);
  } else if (
    !session.origin &&
    !destinationFromBareCity &&
    session.destination &&
    (session.awaitingTransport || /从哪|出发地|哪座城市出发/.test(prevAssistant))
  ) {
    // 大交通阶段回一个城市名（「上海」或「上海，坐高铁」）：就是出发地。没有这层
    // 兜底，降级轮会一直反问「从哪座城市出发」，机票/车次永远不会发起查询。
    const candidate = headCity || bareCity;
    const city = candidate ? normalizeOrigin(candidate) : "";
    if (city && !sameCity(city, session.destination)) session.origin = city;
  }
  // 出行方式词表落值：降级轮没有编排器，答复进不了 answers，不在这里记下来
  // 就会反复问「高铁还是飞机」。
  if (session.awaitingTransport && !session.transportPref) {
    const pref = transportPrefOf(lastUser);
    if (pref) session.transportPref = pref;
  }
  // 往返/单程同样在这个阶段先落值（问过才查，不默认往返）。
  if (session.awaitingTransport) {
    const rt = roundTripOf(lastUser);
    if (rt != null) session.roundTrip = rt;
  }
  // 住宿要求：降级轮同样先落值再查（一次 search-hotel 出住宿卡）。
  if (session.awaitingHotelPref) {
    session.hotelPref = hotelPrefOf(lastUser);
    session.awaitingHotelPref = false;
    session.history.push({ role: "user", content: `（答复）住宿要求：${lastUser || "按默认"}`.slice(0, 200) });
    const hotelTurn = await hotelStageTurn(session, "记下了。");
    if (hotelTurn) return hotelTurn;
  }
  // 降级路径的大交通收口（严格一步一卡）：偏好在这轮答复里落值后，直接拉
  // 飞猪实价、下发交通卡。没有这一步，降级轮只回 state=ready → 客户端自动
  // 再触发生成 → planFinishTurn 又文字问一遍，行程卡后的交通选择永远轮空。
  if (session.awaitingTransport && session.transportPref && session.destination) {
    const turn = await tryTransportCardTurn(session, session.transportPref);
    if (turn) return turn;
  }
  deriveEndFromStart(session);

  const days = effectiveDays(session);
  let ready = Boolean(session.destination) && days != null;
  session.ready = ready;
  let say = !session.destination
    ? "想去哪儿玩？直接告诉我目的地。"
    : days == null
      ? `${session.destination}好地方！打算玩几天？说天数或日期都行。`
      : "信息差不多齐了，我来出一版方案。";
  if (session.destination) say = await backfillOriginFromLocation(session, say);
  // 卡前文字规划门槛（与编排器路径同一口径，2026-12-12 用户定稿）：没说清的
  // 核心维度一次性问完（合成一句自然的文字）；问过没答的不再追问。
  if (ready) {
    const missingCore = missingCoreDims(session);
    if (missingCore.length > 0) {
      ready = false;
      session.ready = false;
      missingCore.forEach((d) => recordAskedDim(session, d.id));
      say = missingCore.map((d) => d.ask).join("");
    }
  }
  // 降级轮（编排器不可用/超时）按路由分流（2026-12-14）：ai 路由同样走直出——
  // 原话一次 ai-search、Markdown 直接出，不出卡；guide 路由回到原来的筛选卡。
  if (planRouteOf(session) === "ai") {
    return await directAiTurn(session, lastUser);
  } else if (ready && service && !session.guideSent && !session.guideSelections) {
    const guideTurn = await tryGuideTurn(session, service, []);
    if (guideTurn) return guideTurn;
    say = `${say}（这次的候选没取到，我先按口碑排序；想挑哪里直接说也行）`;
  }
  session.history.push({ role: "assistant", content: say });
  return {
    ok: true,
    sessionId: session.id,
    state: ready ? "ready" : "gathering",
    say,
    cards: [],
    draft: null,
    budget: null,
    dossier: buildDossier(session, ready ? "ready" : "gathering"),
  };
}

// ======================== 轮处理 ========================

/** 天数：显式天数优先；只给了起止日期时按日期差推导。 */
function effectiveDays(session: PlanSession): number | null {
  if (session.days) return session.days;
  if (session.startDate && session.endDate) {
    const start = Date.parse(`${session.startDate}T00:00:00Z`);
    const end = Date.parse(`${session.endDate}T00:00:00Z`);
    if (!Number.isNaN(start) && !Number.isNaN(end) && end >= start) {
      return Math.max(1, Math.round((end - start) / 86_400_000) + 1);
    }
  }
  return null;
}

/**
 * 节奏档的口语说明（密度上限与 paceCapFor 一致：2/3/4 站）。
 * 同行人定了就直接给结论，用户点「改」才展开这三档。
 */
const PACE_INFER_TEXT: Record<
  "relaxed" | "balanced" | "intensive",
  { pace: string; detail: string }
> = {
  relaxed: { pace: "松弛", detail: "每天 2–3 站 · 慢一点出门 · 留午休" },
  balanced: { pace: "均衡", detail: "每天 3 站 · 正常作息" },
  intensive: { pace: "紧凑", detail: "每天 4 站 · 早出晚归" },
};

const PARTY_QUESTION_TITLE = /和谁|同行|谁一起|几个人|带谁|谁去|同伴/;
const PACE_QUESTION_TITLE = /节奏|特种兵|慢逛|怎么玩|怎么走|走多快/;

function isPartyQuestion(q: { id: string; title: string }): boolean {
  return q.id === "party" || PARTY_QUESTION_TITLE.test(q.title);
}

/** 同行人已知（点选答过，或原话/历史里读得出来）：节奏就不再单独问。 */
function partyKnown(session: PlanSession): boolean {
  if (session.answers.some((a) => a.id === "party")) return true;
  const text = [
    session.originalMessage,
    ...session.history.map((h) => h.content),
    ...session.answers.map((a) => a.answer),
  ].join("；");
  return Boolean(extractParty(text));
}

/** 同行人各选项 → 节奏推断（判不出同行人的选项不挂，避免瞎猜）。 */
export function paceInferForOptions(
  options: string[],
): Record<string, PlanSessionPaceInfer> | undefined {
  const out: Record<string, PlanSessionPaceInfer> = {};
  const alternatives = [
    PACE_INFER_TEXT.relaxed.pace,
    PACE_INFER_TEXT.balanced.pace,
    PACE_INFER_TEXT.intensive.pace,
  ];
  for (const option of options) {
    const party = extractParty(option);
    const pace = party ? paceForParty(party) : undefined;
    if (!pace) continue;
    out[option] = {
      pace: PACE_INFER_TEXT[pace].pace,
      detail: PACE_INFER_TEXT[pace].detail,
      options: alternatives,
    };
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

// ======================== 右侧行程档案栏 ========================

/** 五步进度轨：与规划流的真实阶段一一对应。 */
const DOSSIER_STEPS: Array<{ id: PlanSessionDossierStep["id"]; label: string }> = [
  { id: "gather", label: "问答" },
  { id: "guide", label: "挑想去" },
  { id: "extras", label: "补心愿" },
  { id: "budget", label: "核预算" },
  { id: "plan", label: "出方案" },
];

/** 会话状态 → 当前停在哪一步（generated 视为五步全走完）。 */
const DOSSIER_ACTIVE_INDEX: Record<PlanSessionTurn["state"], number> = {
  gathering: 0,
  guide_ready: 1,
  wishlist_ready: 2,
  transport_ready: 2,
  hotel_ready: 3,
  ready: 3,
  budget_ready: 3,
  generated: 5,
  // 新链路：成稿已出=安排阶段，交通/住宿补完=方案定稿
  ai_ready: 1,
  plan_ready: 5,
};

/** 没点选、但原话里读得出的同行人 → 档案栏文案。 */
const PARTY_DOSSIER_LABEL: Record<
  NonNullable<ReturnType<typeof extractParty>>,
  string
> = {
  solo: "一个人",
  solo_female: "一个人",
  couple: "和伴侣",
  family: "带家人",
  friends: "和朋友",
};

/** 「先不选/随便」这类占位回答不算已定。 */
const UNANSWERED = /^(先不选|到地再说|随便|都行|不用|再说|没想好)/;

/** 维度答案（点选与原话交代都算），命不中或属占位回答返回 null。 */
function answerValueOf(
  session: PlanSession,
  ids: string[],
  titleHint: RegExp,
): string | null {
  const hit = session.answers.find((a) => ids.includes(a.id) || titleHint.test(a.question));
  if (!hit) return null;
  const v = hit.answer.split("（")[0]!.trim();
  return v && !UNANSWERED.test(v) ? v : null;
}

/** 同行人文案：点选优先，其次从原话里认（认出来就不该再出现在「还缺」里）。 */
function partyValueOf(session: PlanSession): string | null {
  const answered = answerValueOf(session, ["party"], PARTY_QUESTION_TITLE);
  if (answered) return answered.split("、")[0]!.trim();
  const fromText = extractParty(
    [session.originalMessage, ...session.answers.map((a) => a.answer)].join("；"),
  );
  return fromText ? PARTY_DOSSIER_LABEL[fromText] : null;
}

/** 节奏档：走规划引擎同一套识别（用户明说优先，其次同行人默认）。 */
function paceValueOf(session: PlanSession): string | null {
  const pace = extractPreferences(
    composePlanningInput(session),
    undefined,
    session.destination ?? "",
  ).pace;
  return pace ? PACE_INFER_TEXT[pace].pace : null;
}

/** 地名串展示：最多列 3 个，其余折成「等 N 处」。 */
function briefNames(names: string[]): string {
  const unique = [...new Set(names.map((n) => n.trim()).filter(Boolean))];
  if (unique.length === 0) return "";
  const head = unique.slice(0, 3).join("、");
  return unique.length > 3 ? `${head} 等 ${unique.length} 处` : head;
}

function dossierFactsOf(session: PlanSession): PlanSessionDossierFact[] {
  const facts: PlanSessionDossierFact[] = [];
  // 关键维度恒挂（没定就标 todo，让用户看见还欠什么）
  const core = (id: string, label: string, value: string | null | undefined): void => {
    const v = (value ?? "").trim();
    facts.push({ id, label, value: v, state: v ? "set" : "todo" });
  };
  // 选问维度只在已定时出现
  const optional = (id: string, label: string, value: string | null | undefined): void => {
    const v = (value ?? "").trim();
    if (v) facts.push({ id, label, value: v, state: "set" });
  };

  const days = effectiveDays(session);
  core("destination", "去哪儿", session.destination);
  core(
    "days",
    "玩几天",
    days
      ? `${days} 天${session.startDate ? ` · ${session.startDate.slice(5)} 起` : ""}`
      : session.startDate
        ? `${session.startDate.slice(5)} 出发`
        : null,
  );
  core(
    "origin",
    "从哪儿走",
    session.origin
      ? `${session.origin}${session.originSource === "located" ? "（定位）" : ""}出发`
      : null,
  );
  const party = partyValueOf(session);
  const pace = paceValueOf(session);
  core("party", "和谁去", party ? [party, pace].filter(Boolean).join(" · ") : null);
  optional("budget", "预算档", answerValueOf(session, ["budget"], /预算|花费|住宿标准/));
  optional("transport", "大交通", answerValueOf(session, ["transport", "traffic"], /交通|怎么去|往返/));
  optional(
    "picks",
    "想去",
    briefNames([...(session.guideSelections?.view ?? []), ...(session.extras?.view ?? [])]),
  );
  optional(
    "stay",
    "住",
    briefNames([...(session.guideSelections?.stay ?? []), ...(session.extras?.stay ?? [])]) ||
      answerValueOf(session, ["stay"], /住宿|酒店|住哪/),
  );
  return facts.slice(0, 9);
}

/**
 * 档案栏快照：头 + 五步轨 + 已定条。会话状态一变就重算，客户端整栏替换，
 * 不留本地副本（避免刷新恢复、重进页面时两处不一致）。
 */
export function buildDossier(
  session: PlanSession,
  state: PlanSessionTurn["state"],
): PlanSessionDossier {
  const active = DOSSIER_ACTIVE_INDEX[state] ?? 0;
  const days = effectiveDays(session);
  return {
    head: [
      session.destination ?? "目的地待定",
      days ? `${days} 天` : null,
      session.origin ? `${session.origin}出发` : null,
    ]
      .filter(Boolean)
      .join(" · "),
    steps: DOSSIER_STEPS.map((s, i) => ({
      id: s.id,
      label: s.label,
      state: (i < active ? "done" : i === active ? "active" : "todo") as PlanSessionDossierStep["state"],
    })),
    facts: dossierFactsOf(session),
  };
}

/**
 * 服务端硬护栏：没拿到目的地不出卡（文字问）；已答过的维度不再出卡
 * （改答案走 answerUpdates，不走重问）；天数已有定值时不再出天数卡。
 */
export function filterQuestion(
  session: PlanSession,
  q: NextQuestion | null,
): NextQuestion | null {
  if (!q) return null;
  if (!session.destination) return null;
  if (session.answers.some((a) => a.id === q.id)) {
    console.warn(`[travel-plan-session] 编排器想重问已答维度「${q.id}」，已拦截`);
    return null;
  }
  // 同行人已知时节奏是推论，不是新题：不再单出一张节奏卡（改节奏在同行人卡里）。
  if ((q.id === "pace" || PACE_QUESTION_TITLE.test(q.title)) && partyKnown(session)) {
    console.warn(`[travel-plan-session] 同行人已知，节奏卡「${q.title}」已拦截`);
    return null;
  }
  if ((q.id === "days" || q.id === "dates") && effectiveDays(session) != null) {
    return null;
  }
  if (q.id === "origin" && session.origin) {
    return null;
  }
  return q;
}

/** 两类候选的展示名（与主对话种草卡一致）。 */
// 2026-11-07 食物改为用户自行决定，不进规划：候选只剩景点/住宿两段
const GUIDE_LABELS: Record<"view" | "stay", string> = {
  view: "必玩景点",
  stay: "住宿推荐",
};

/** 两段筛选的先后顺序：先景点、再住宿，每段一张独立卡。 */
// 2026-11-14 用户定稿：默认只选游玩地点（住宿已在预订卡用真实房价选过）。
// 2026-12-11：用户本轮明确要「靠海 / 私人泳池」时，住宿段重新出现并排在景点之后。
const GUIDE_SHORT_LABELS: Record<"view" | "stay", string> = {
  view: "景点",
  stay: "住宿",
};

const GUIDE_STAGE_TITLES: Record<"view" | "stay", (dest: string) => string> = {
  view: (d) => `${d} · 先挑想去的景点`,
  stay: (d) => `${d} · 再挑住的地方`,
};

/** 每段卡出场时的引导语（段间过渡与打字岔开的召回都用它）。 */
const GUIDE_STAGE_INVITE: Record<"view" | "stay", string> = {
  view: "点卡片右上角挑想去的景点——",
  stay: "接着挑住的地方——",
};

/**
 * 分段筛选进行到哪段：有候选但还没勾定的一段；全部勾完返回 null。
 * 「勾定」= guideSelections 里该段有勾选（每段至少勾一处或交给代选）。
 */
function pendingGuideStage(session: PlanSession): "view" | "stay" | null {
  if (!session.guideSent || !session.guide) return null;
  // 按候选里实际存在的段依次检查（view 永远排在 stay 前，因为 buildGuideCandidates
  // 按 view→stay 组装 cats）。此前只遍历 GUIDE_ORDER=["view"]：一旦景点段为空、
  // 只剩住宿候选，pendingGuideStage 恒为 null → 整张筛选卡被静默跳过，用户
  // 在手机端就「看不到挑一挑的卡片」，直接跳去预算（2026-12-11 复测确认）。
  for (const cat of session.guide.cats) {
    if (cat.items.length === 0) continue;
    if ((session.guideSelections?.[cat.key]?.length ?? 0) === 0) return cat.key;
  }
  return null;
}

/** 当前段的筛选卡：只带这一段的候选，标题与口播都按段走。 */
function guideCardForStage(
  session: PlanSession,
  stage: "view" | "stay",
): PlanSessionCard | null {
  const cat = session.guide?.cats.find((c) => c.key === stage);
  if (!session.guide || !cat) return null;
  return {
    type: "guide",
    stage: "挑一挑",
    title: GUIDE_STAGE_TITLES[stage](session.guide.destination),
    destination: session.guide.destination,
    cats: [cat],
  };
}

/**
 * 会话状态标签（GET /:id 与 GET /travel/plan-sessions 共用，口径必须一致）。
 * 与客户端 _PlanningStageState 的恢复渲染分支一一对应。
 */
function sessionStateLabel(session: PlanSession): PlanSessionTurn["state"] {
  if (session.budgetApproved) return "generated";
  if (session.planCard) return session.planStage === "done" ? "plan_ready" : "ai_ready";
  if (session.pendingHotelCard) return "hotel_ready";
  if (session.pendingTransportCard) return "transport_ready";
  if (session.budget) return "budget_ready";
  if (session.awaitingExtras) return "wishlist_ready";
  if (session.ready && pendingGuideStage(session)) return "guide_ready";
  if (session.ready) return "ready";
  return "gathering";
}

/**
 * 恢复用的「当前挂起卡」：交通卡 / 住宿卡快照挂在会话上可确定性重建；
 * 文字追问没有卡（2026-12-12 定稿），恢复后客户端退化成「继续说一句」。
 */
function resumeCardFor(session: PlanSession): PlanSessionCard | null {
  if (session.budgetApproved) return null;
  if (session.planCard) {
    // 景点段已免去（2026-12-13）：交通/住宿段都没查到时不下发空景点卡
    return session.planCard.transport || session.planCard.stay ? session.planCard : null;
  }
  if (session.pendingHotelCard) return session.pendingHotelCard;
  if (session.pendingTransportCard) return session.pendingTransportCard;
  if (session.awaitingExtras) return null;
  if (session.ready) {
    const stage = pendingGuideStage(session);
    return stage ? guideCardForStage(session, stage) : null;
  }
  return null;
}

/**
 * 信息齐后、出方案前的候选生成：真实候选（文字介绍 + 实拍图 + 实时价），
 * 全量存进 session.guide，由三段筛选卡逐段下发。生成失败返回 false 走
 * 「直接出方案」，不让筛选环节挡住主链路。
 */
async function buildGuideCandidates(
  session: PlanSession,
  service: PlanningService,
): Promise<boolean> {
  if (!session.destination) return false;
  try {
    // 落位诉求从用户原话里抽（「住得离兵马俑近点」）：抽到才按距离重排住宿段。
    const focus = extractHotelFocus(composePlanningInput(session));
    // 本轮原文里的游玩/住宿诉求（靠海、私人泳池、浮潜、潜水方便…）必须参与
    // 候选排序与住宿选型——此前只抽 hotelFocus，其余偏好全丢，用户说了半天
    // 需求，卡片里看不出任何对应（2026-12-11 反馈）。
    const prefs = extractPreferences(
      composePlanningInput(session),
      preferencesOf(session),
      session.destination,
    );
    // 需求对齐后一次性问 ai-search（2026-12-13 定稿）：拿景点/酒店/航班的
    // 候选与理由，卡面只再去补价格、图片、余票。失败/限流/解析不出就整段
    // 跳过（session.aiPlan=null），完全不挡原热榜路径。
    if (session.aiPlan === undefined && session.destination) {
      session.aiPlan = await lookupAiTravelAdvice(
        `帮我做一份旅游方案：${composePlanningInput(session)}。` +
          `目的地是${session.destination}，请分别给出景点、酒店、航班的候选，每个附一句推荐理由。`,
        undefined,
        { actorId: session.actorId },
      );
    }
    const g = await service.buildDestinationGuide(session.destination, 6, {
      actorId: session.actorId,
      prefs,
      ...(focus ? { hotelFocus: focus.focus, hotelFocusRef: focus.ref } : {}),
      // 一次成稿的候选（2026-12-13）：只影响「优先入选 + 卡面理由」，
      // 价格/图片仍由 search-poi 逐点补齐；拿不到就完全不传，走原榜单。
      ...(session.aiPlan?.attractions?.length
        ? { aiPicks: session.aiPlan.attractions }
        : {}),
    });
    const toItems = (list: GuideCandidate[]): PlanSessionGuideItem[] =>
      list.map((c) => ({
        name: c.name,
        intro: c.intro ?? "",
        photos: c.photos,
        ...(c.address ? { address: c.address } : {}),
        metrics: c.metrics,
        picked: false,
      }));
    // 2026-12-12 定稿：景点卡只放景点（住宿由交通定稿后的住宿卡单独出）。
    const cats = (
      [
        {
          key: "view",
          label: GUIDE_LABELS.view,
          items: toItems(g.view),
          sortNote: g.sortNotes.view,
        },
      ] as PlanSessionGuideCat[]
    ).filter((c) => c.items.length > 0);
    if (cats.length === 0) return false;
    session.guide = { destination: g.destination, cats };
    return true;
  } catch (err) {
    console.warn(
      "[travel-plan-session] 筛选候选生成失败，直接出方案:",
      err instanceof Error ? err.message : err,
    );
    return false;
  }
}

/**
 * 从会话原话提炼一句需求回执，让用户看到「我说的话有被接住」。
 * 只列真正影响本轮候选/住宿的诉求，没说到就不硬凑。
 */
function requirementPhrase(session: PlanSession): string {
  const prefs = extractPreferences(
    composePlanningInput(session),
    preferencesOf(session),
    session.destination,
  );
  const bits: string[] = [];
  if (prefs.seaside) bits.push("靠海");
  if (prefs.pool) bits.push("带泳池");
  if (prefs.experienceDriven) bits.push("浮潜/潜水这类玩法");
  return bits.length > 0 ? `按你说的${bits.join("、")}，` : "";
}

/**
 * 信息齐后进入「挑一挑」的唯一入口（正常轮 / 编排器降级轮共用）。
 *
 * 候选生成成功且有可勾选的段 → 返回 guide_ready 回执；生成失败/候选为空
 * 返回 null，由调用方如实告诉用户「这轮候选没取到、先按口碑排」，绝不
 * 静默跳过（2026-12-11 复测：编排器 401 降级时直接出预算，卡片从未出现过）。
 */
async function tryGuideTurn(
  session: PlanSession,
  service: PlanningService | undefined,
  cards: PlanSessionCard[],
): Promise<PlanSessionTurn | null> {
  if (!service || session.guideSent || session.guideSelections) return null;
  const built = await buildGuideCandidates(session, service);
  if (!built) return null;
  session.guideSent = true;
  session.ready = true;
  session.pendingQuestion = undefined;
  const stage = pendingGuideStage(session);
  if (!stage) return null;
  const guideCard = guideCardForStage(session, stage);
  if (!guideCard) return null;
  // 文字版介绍先行（2026-12-12 定稿）：目的地概述写在文内；美食推荐挪到
  // 生成轮的文本版规划里（2026-12-12 复核定稿），不再在景点卡轮插入。
  const days = effectiveDays(session);
  const guideSay =
    `${session.destination}${days ? ` ${days} 天` : ""}的必玩景点整理好了。` +
    `${requirementPhrase(session)}${GUIDE_STAGE_INVITE[stage]}`;
  session.history.push({ role: "assistant", content: guideSay });
  return {
    ok: true,
    sessionId: session.id,
    state: "guide_ready",
    say: guideSay,
    cards: [...cards.filter((c) => c.type !== "choice"), guideCard],
    draft: null,
    budget: null,
    dossier: buildDossier(session, "guide_ready"),
  } satisfies PlanSessionTurn;
}

// 补心愿卡已于 2026-12-12 删除（buildWishlistCard）：追问一律文字，不再出补充卡。

// ═══════════════════════════════════════════════════════════════════
// ai 路由（2026-12-13 用户定稿）：一次 ai-search 包办中间内容
//
// 用户 query（+ 最少追问对齐）→ 1 次 ai-search（Markdown 原文当对话正文）
// → 1 次同城热榜（景点主图/门票实价）→ 我们的旅游卡片；之后要交通/住宿才各查
// 1 次补进同一张卡。问句一律由编排器说，本段不写死任何一句询问。
// 这是与 guide 路由并列的一条路由（session.route / TRAVEL_PLAN_ROUTE）：原来的
// 筛选卡 → 交通卡 → 住宿卡 流程与卡片原样保留，切换只是改路由字段。
// ═══════════════════════════════════════════════════════════════════

/** 会话走哪条路由：显式字段优先，其次环境开关，缺省 ai（2026-12-13 起）。 */
function planRouteOf(session: PlanSession): "ai" | "guide" {
  if (session.route === "ai" || session.route === "guide") return session.route;
  return process.env.TRAVEL_PLAN_ROUTE?.trim().toLowerCase() === "guide" ? "guide" : "ai";
}

/**
 * ai-search 正文兜底清洗：只做换行归一，**保留 Markdown 标题层级**。
 *
 * 2026-12-14 修：此前把 `### 标题` 拍成 `【标题】` 纯文本——客户端的结构化正文
 * 渲染器本来就认 `#{1,6}` 标题（StructuredAssistantMessageBody →
 * content_summary_detail_formatter 的 markdownHeader 分支），拍平之后板块层级
 * 消失、所有字号一个样，用户反馈的「明显没用自己的 Markdown 渲染结构化信息」
 * 就是这一层造成的。井号交还给渲染器，服务端不再代客户端决定排版。
 */
function sanitizeAiMarkdown(md: string): string {
  return md
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 景点/酒店同名归一（去括号备注与标点，兼容「亚龙湾海景酒店」这类长名包含短名）。 */
function planNameKey(name: string): string {
  return (name ?? "")
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, "")
    .replace(/[\s·・.,，。:：\-—_/\\|'"“”‘’]/g, "")
    .trim();
}

function planSameName(a: string, b: string): boolean {
  const x = planNameKey(a);
  const y = planNameKey(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 2 && long.includes(short);
}

/**
 * 用户对「要不要交通/酒店」的确定性解析（不依赖编排器，省一轮 LLM）。
 * 只认封闭词表：点名方式/往返/否定都按字面落值；听不出来返回 null 交回编排器。
 */
function planExtrasIntent(text: string): {
  allNone: boolean;
  wantsAll: boolean;
  transport: boolean | null;
  hotel: boolean | null;
  pref: "train" | "flight" | "any" | null;
  roundTrip: boolean | null;
} {
  const v = (text ?? "").trim();
  const negTransport =
    /(不用|不要|不需要|先不|别)[^，。；]{0,6}(交通|高铁|动车|火车|机票|飞机|航班|车票)/.test(v) ||
    /(交通|高铁|动车|火车|机票|飞机|航班|车票)[^，。；]{0,4}(不用|不要|不需要|先不)/.test(v);
  const negStay =
    /(不用|不要|不需要|先不|别|不住)[^，。；]{0,6}(酒店|住宿|民宿)/.test(v) ||
    /(酒店|住宿|民宿)[^，。；]{0,4}(不用|不要|不需要|先不)/.test(v);
  const mentionTransport = /(高铁|动车|火车|车票|机票|飞机|航班|交通|怎么去|怎么到)/.test(v);
  const mentionStay = /(酒店|住宿|民宿|住的地方|住哪)/.test(v);
  const allNone =
    /^(都不用|都不要|都不需要|都别|不用了|不用了|算了|就这|就这样)/.test(v) ||
    /都不(用|要|需要)/.test(v);
  const wantsTrain = /高铁|动车|火车|列车/.test(v);
  const wantsFlight = /飞机|机票|航班|直飞/.test(v);
  const pref =
    wantsTrain && wantsFlight
      ? "any"
      : wantsTrain
        ? "train"
        : wantsFlight
          ? "flight"
          : /都看看|都可以|随便|不限|无所谓/.test(v)
            ? "any"
            : null;
  return {
    allNone,
    wantsAll: /都要|都来|全要|都需要|一起查|都查|都看看|都安排/.test(v),
    transport: mentionTransport ? !negTransport : null,
    hotel: mentionStay ? !negStay : null,
    pref,
    roundTrip: roundTripOf(v),
  };
}

/** 景点段装配：ai-search 点名优先（理由 + 飞猪链接），同城热榜补主图与门票价。 */
/**
 * 景点段卡片装配（已冻结，2026-12-13 用户定稿）：新路由不再出本地装配的景点卡，
 * 景点探索完全由飞猪 Search 完成、纯文字转述（composePlanViewsText）。本函数保留
 * 给旧路由（guide）能力，先不做。
 */
async function buildPlanViews(session: PlanSession): Promise<PlanSessionViewItem[]> {
  const city = session.destination?.trim();
  if (!city) return [];
  // 每城 1 次：榜单序即热度序，同时带来主图与门票实价
  const hot = await lookupFlyaiHotAttractions(city, 12);
  const picks = session.aiPlan?.attractions ?? [];
  const used = new Set<number>();
  const out: PlanSessionViewItem[] = [];
  const push = (h: (typeof hot)[number] | null, pick?: AiTravelPick): void => {
    const name = (pick?.name ?? h?.name ?? "").trim();
    if (!name) return;
    const intro = (pick?.reason ?? "").trim() || h?.description || h?.rankLabel || "";
    out.push({
      name,
      intro: intro.slice(0, 120),
      photos: h?.mainPic ? [h.mainPic] : [],
      ...(h?.price != null
        ? {
            price: h.price,
            // 榜单票价可能是套票（门船票+项目），口径如实带上，不冒充单门票
            priceNote: h.price === 0 ? "免费景点" : "飞猪在售价（套票口径），以下单页为准",
          }
        : {}),
      ...(pick?.url ? { url: pick.url } : {}),
    });
  };
  for (const pick of picks) {
    if (out.length >= 6) break;
    const idx = hot.findIndex((h, i) => !used.has(i) && planSameName(h.name, pick.name));
    if (idx >= 0) used.add(idx);
    push(idx >= 0 ? hot[idx]! : null, pick);
  }
  for (let i = 0; i < hot.length && out.length < 6; i++) {
    if (used.has(i)) continue;
    push(hot[i]!);
  }
  return out;
}

/**
 * 飞猪 Search 纯文字转述（2026-12-13 用户定稿）：新路由景点探索不再装配卡，
 * 城市级榜单直接转文字清单（榜单序 + 门票实价），AI 点名候选排前。价格口径
 * 如实标注（飞猪在售价，套票/联票以下单页为准），不编条目。热榜取不到返回
 * 空串（ai-search 正文仍可独立成稿）。
 *
 * C（2026-12-14 提速）：拆成「取热榜」与「成文」两步——取热榜只依赖城市，
 * 可与 ai-search 并行出网（见 startPlanTurn）。
 */

/**
 * C（2026-12-14 提速）：热榜查询独立出来，供与 ai-search 并行出网。
 *
 * 这一段只依赖城市，与 ai-search 的成稿无任何数据依赖（ai-search 的候选只
 * 影响**排序与推荐理由**）。原先 startPlanTurn 先 `await` 20s 成稿、再
 * `await` 热榜，白等一次往返；并行后总耗时从「成稿 + 热榜」降到
 * 「max(成稿, 热榜)」，每轮省 2~4s——用户少等一点，打断就少一次。
 */
async function fetchPlanHotAttractions(city: string): Promise<FlyaiHotAttraction[]> {
  return lookupFlyaiHotAttractions(city, 12);
}

/** 热榜 + ai-search 候选 → 文本转述（纯函数，便于并行后单独调用）。 */
function composePlanViewsText(
  hot: FlyaiHotAttraction[],
  aiPlan: AiTravelPlan | null | undefined,
): string {
  const picks = aiPlan?.attractions ?? [];
  const used = new Set<number>();
  const lines: string[] = [];
  const pushText = (h: FlyaiHotAttraction | null, pick?: AiTravelPick): void => {
    const name = (pick?.name ?? h?.name ?? "").trim();
    if (!name || lines.length >= 6) return;
    const bits = [pick?.reason?.trim() || h?.rankLabel || ""];
    if (h?.price != null) bits.push(h.price === 0 ? "免费" : `门票约¥${h.price}`);
    const label = bits.filter(Boolean).join(" · ");
    lines.push(`${lines.length + 1}. ${name}${label ? `（${label}）` : ""}`);
  };
  for (const pick of picks) {
    const idx = hot.findIndex((h, i) => !used.has(i) && planSameName(h.name, pick.name));
    if (idx >= 0) used.add(idx);
    pushText(idx >= 0 ? hot[idx]! : null, pick);
  }
  for (let i = 0; i < hot.length && lines.length < 6; i++) {
    if (used.has(i)) continue;
    pushText(hot[i]!);
  }
  if (lines.length === 0) return "";
  return `【飞猪实时热门】\n${lines.join("\n")}\n（价格为飞猪在售价，套票/联票以下单页为准；想去哪个直接说名字）`;
}

/** 交通段：按用户点名的方式查 1 次飞猪，ai-search 建议过的航班号排前。 */
async function buildPlanTransport(
  session: PlanSession,
  pref: "train" | "flight" | "any",
): Promise<{ label: string; dateLabel?: string; options: PlanSessionTransportOption[] } | null> {
  if (!session.origin || !session.destination) return null;
  const roundTrip = session.roundTrip ?? Boolean(session.endDate);
  const { flights, trains } = await lookupTransportOptions({
    origin: session.origin,
    destination: session.destination,
    ...(session.startDate ? { startDate: session.startDate } : {}),
    ...(session.endDate ? { endDate: session.endDate } : {}),
    roundTrip,
    limit: 4,
    modes: pref === "train" ? ["train"] : pref === "flight" ? ["flight"] : ["flight", "train"],
  });
  const pool =
    pref === "train" ? trains : pref === "flight" ? flights : [...trains, ...flights];
  const options = pool.slice(0, 4).map(transportOptionOf);
  if (options.length === 0) return null;
  const aiNos = (session.aiPlan?.flights ?? [])
    .map((f) => (f.name ?? "").replace(/\s/g, "").toUpperCase())
    .filter(Boolean);
  if (aiNos.length) {
    const aiRank = (o: PlanSessionTransportOption): number => {
      const no = (o.no ?? "").replace(/\s/g, "").toUpperCase();
      if (!no) return 99;
      const i = aiNos.findIndex((n) => no.includes(n) || n.includes(no));
      return i >= 0 ? i : 99;
    };
    options.sort((a, b) => aiRank(a) - aiRank(b));
  }
  const modeLabel =
    pref === "train" ? "火车" : pref === "flight" ? "机票" : "机票/火车";
  return {
    label: `${session.origin} → ${session.destination} · ${roundTrip ? "往返" : "单程"}${modeLabel}实价`,
    ...(session.startDate
      ? { dateLabel: `${session.startDate.slice(5).replace("-", ".")} 出发` }
      : {}),
    options,
  };
}

/** 住宿段：按用户要求查 1 次飞猪，ai-search 点名的酒店排前（价仍用实价）。 */
async function buildPlanStay(
  session: PlanSession,
  pref: { tier?: HotelTier; keywords?: string },
): Promise<{ label: string; items: PlanSessionStayItem[] } | null> {
  const city = session.destination?.trim();
  if (!city) return null;
  const nights = Math.max(1, (effectiveDays(session) ?? 2) - 1);
  const hotels = await lookupHotelOptions({
    city,
    ...(session.startDate ? { checkIn: session.startDate } : {}),
    ...(session.endDate ? { checkOut: session.endDate } : {}),
    ...(pref.tier ? { tier: pref.tier } : {}),
    ...(pref.keywords ? { keywords: pref.keywords } : {}),
    limit: 4,
  });
  const toItem = (h: (typeof hotels)[number]): PlanSessionStayItem => ({
    name: h.name,
    photos: h.image ? [h.image] : [],
    ...(h.rating ? { rating: h.rating } : {}),
    ...(h.amount != null ? { amount: h.amount } : {}),
    ...(h.near || h.address ? { note: h.near || h.address } : {}),
    ...(h.bookingUrl ? { url: h.bookingUrl } : {}),
  });
  const items: PlanSessionStayItem[] = [];
  const used = new Set<string>();
  const push = (item: PlanSessionStayItem): void => {
    used.add(planNameKey(item.name));
    items.push(item);
  };
  // ai-search 点名的优先（只是排序）：查到实价用实价，没查到就保留名字与理由、价留空
  for (const pick of session.aiPlan?.hotels ?? []) {
    if (items.length >= 4) break;
    const hit = hotels.find((h) => planSameName(h.name, pick.name));
    if (hit) push(toItem(hit));
    else
      push({
        name: pick.name,
        photos: [],
        ...(pick.reason ? { note: pick.reason } : {}),
        ...(pick.url ? { url: pick.url } : {}),
      });
  }
  for (const h of hotels) {
    if (items.length >= 4) break;
    if (used.has(planNameKey(h.name))) continue;
    push(toItem(h));
  }
  if (items.length === 0) return null;
  return { label: `${nights} 晚 · 飞猪在售价`, items };
}

/** 只有文字、没有新卡的问句回执（卡片沿用上一版，不再重复下发）。 */
function planAskTurn(
  session: PlanSession,
  say: string,
  state: PlanSessionTurn["state"],
  card: Extract<PlanSessionCard, { type: "plan" }>,
): PlanSessionTurn {
  session.history.push({ role: "assistant", content: say.slice(0, 200) });
  return {
    ok: true,
    sessionId: session.id,
    state,
    say,
    cards: [card],
    draft: null,
    budget: null,
    dossier: buildDossier(session, state),
  };
}

/**
 * 信息齐后的第一站：一次 ai-search 成稿正文 + 一次飞猪 Search 热榜文字转述
 * （2026-12-13 用户定稿：景点探索完全由飞猪 Search 完成，不再装配本地景点卡，
 * 旅游卡 views 归旧路由冻结）。卡片仅作交通/住宿两段的后续载体，本轮不随
 * cards 下发。正文与热榜都拿不到返回 null，由调用方如实说明并留待下一轮重试。
 */
async function startPlanTurn(
  session: PlanSession,
  /** 编排器本轮的话：作为成稿后的引导语（不写死问法），空则只给成稿。 */
  leadSay?: string,
): Promise<PlanSessionTurn | null> {
  const city = session.destination?.trim();
  if (!city) return null;
  // C（2026-12-14 提速）：热榜只依赖城市，先起请求，与 ai-search 并行出网。
  // 原本「先等 20s 成稿、再等热榜」是白等一次往返；这里拿回两份再拼，
  // 成稿仍按它解析出的候选给热榜排序，语义不变。
  const hotPromise = fetchPlanHotAttractions(city).catch((err: unknown) => {
    console.warn(
      "[travel-plan-session] 热榜并行查询失败，正文只出成稿:",
      err instanceof Error ? err.message : err,
    );
    return [] as FlyaiHotAttraction[];
  });
  // 没拿到就下一轮再试（同会话内命中缓存的失败结果，不会重复出网）
  if (!session.aiPlan) {
    session.aiPlan = await lookupAiTravelAdvice(
      `帮我做一份${city}的旅游方案：${composePlanningInput(session)}。` +
        `请按景点、酒店、航班分段给建议，每个都写一句推荐理由。`,
      undefined,
      { actorId: session.actorId },
    );
  }
  const hotText = composePlanViewsText(await hotPromise, session.aiPlan);
  const md = session.aiPlan ? sanitizeAiMarkdown(session.aiPlan.markdown) : "";
  if (!md && !hotText) return null;
  const days = effectiveDays(session);
  const card: Extract<PlanSessionCard, { type: "plan" }> = {
    type: "plan",
    stage: "行程方案",
    title: [city, days ? `${days} 天` : null, session.origin ? `${session.origin}出发` : null]
      .filter(Boolean)
      .join(" · "),
    destination: city,
    ...(session.aiPlan?.summary ? { summary: session.aiPlan.summary } : {}),
  };
  session.planCard = card;
  session.planStage = "extras";
  session.ready = true;
  session.pendingQuestion = undefined;
  // 成稿之后的引导语由编排器说（prompt 已交代 ready 时顺口邀请）；会话层不留固定话术。
  const lead = (leadSay ?? "").trim();
  const say = [md, hotText, lead].filter(Boolean).join("\n\n") || `${city}的行程我来安排。`;
  session.history.push({ role: "assistant", content: say.slice(0, 400) });
  session.updatedAt = Date.now();
  return {
    ok: true,
    sessionId: session.id,
    state: "ai_ready",
    say,
    cards: [],
    draft: null,
    budget: null,
    dossier: buildDossier(session, "ai_ready"),
  };
}

/**
 * 成稿之后的续轮：要不要交通/住宿 → 方式/住宿要求 → 按需各查 1 次。
 * 听不出诉求返回 null（可能在改天数/目的地，交回编排器）。
 */
async function continuePlanTurn(
  session: PlanSession,
  userText: string,
  /** 编排器本轮的话：用它当问句，会话层不写死问法。 */
  leadSay?: string,
): Promise<PlanSessionTurn | null> {
  const stage = session.planStage;
  const plan = session.planCard;
  if (!stage || stage === "done" || !plan || plan.type !== "plan") return null;
  const intent = planExtrasIntent(userText);
  const lead = (leadSay ?? "").trim();

  if (stage === "extras") {
    if (!intent.allNone && !intent.wantsAll && intent.transport === null && intent.hotel === null) {
      return null;
    }
    session.planWantsTransport = intent.allNone
      ? false
      : (intent.transport ?? intent.wantsAll);
    session.planWantsStay = intent.allNone ? false : (intent.hotel ?? intent.wantsAll);
  }

  // 交通：要才问方式、要才查；出发地缺失先按定位补一次
  if (session.planWantsTransport && !plan.transport) {
    const pref =
      session.transportPref ?? intent.pref ?? transportPrefOfShortReply(userText) ?? transportPrefOf(userText);
    if (!pref) {
      session.planStage = "transport";
      return planAskTurn(
        session,
        lead || `交通想坐高铁还是飞机？往返还是单程${
          session.endDate ? `（返程按 ${session.endDate.slice(5).replace("-", ".")} 算）` : ""
        }？`,
        "ai_ready",
        plan,
      );
    }
    session.transportPref = pref;
    session.roundTrip = intent.roundTrip ?? session.roundTrip ?? Boolean(session.endDate);
    if (!session.origin) {
      await backfillOriginFromLocation(session, "", { retry: true }).catch(() => "");
    }
    if (!session.origin) {
      session.planStage = "transport";
      return planAskTurn(session, "你从哪个城市出发？说一句我就去拉交通实价。", "ai_ready", plan);
    }
    const section = await buildPlanTransport(session, pref);
    if (section) plan.transport = section;
    session.answers = session.answers.filter((a) => a.id !== "transport");
    session.answers.push({
      id: "transport",
      question: "大交通",
      answer: `${pref === "train" ? "高铁" : pref === "flight" ? "飞机" : "高铁/飞机"}${
        session.roundTrip ? "往返" : "单程"
      }`,
    });
  }

  // 住宿：要才问要求、要才查
  if (session.planWantsStay && !plan.stay) {
    const pref = session.hotelPref ?? hotelPrefOf(userText);
    if (!pref.tier && !pref.keywords && stage !== "stay") {
      session.planStage = "stay";
      return planAskTurn(
        session,
        lead || "住宿有什么要求？档次和位置说一句就行。",
        "ai_ready",
        plan,
      );
    }
    session.hotelPref = pref;
    const section = await buildPlanStay(session, pref);
    if (section) plan.stay = section;
    session.answers = session.answers.filter((a) => a.id !== "stay");
    session.answers.push({
      id: "stay",
      question: "住宿",
      answer:
        [
          pref.tier ? { budget: "经济", mid: "舒适", luxury: "高档" }[pref.tier] : "",
          pref.keywords,
        ]
          .filter(Boolean)
          .join(" · ") || "按默认",
    });
  }

  const transportPending = Boolean(session.planWantsTransport) && !plan.transport;
  const stayPending = Boolean(session.planWantsStay) && !plan.stay;
  session.planCard = plan;
  // 卡面只承载交通/住宿两段（景点段已免去，2026-12-13）：两段都没查到就不下发空壳卡
  const planCards = plan.transport || plan.stay ? [plan] : [];
  if (transportPending || stayPending) {
    // 查询没结果：如实说明，不编价、不挡定稿
    session.planStage = "done";
    const miss = transportPending ? "交通这次没查到合适班次" : "住宿这次没查到合适房源";
    const say = `${miss}，出发前我再帮你比一次。`;
    session.history.push({ role: "assistant", content: say.slice(0, 200) });
    return {
      ok: true,
      sessionId: session.id,
      state: "plan_ready",
      say,
      cards: planCards,
      draft: null,
      budget: null,
      dossier: buildDossier(session, "plan_ready"),
    };
  }
  session.planStage = "done";
  // 景点段已不在卡上（2026-12-13 定稿：飞猪 Search 文字转述），卡面只承载交通/住宿
  const bits = [...(plan.transport ? ["交通"] : []), ...(plan.stay ? ["住宿"] : [])];
  const say = bits.length
    ? `这版${bits.join("、")}都齐了，价格都是飞猪实时查到的，点条目能进飞猪页。想改天数、换景点或再看别的酒店，直接说。`
    : "这版方案齐了。想改天数、换景点或再看别的酒店，直接说。";
  session.history.push({ role: "assistant", content: say.slice(0, 200) });
  return {
    ok: true,
    sessionId: session.id,
    state: "plan_ready",
    say,
    cards: planCards,
    draft: null,
    budget: null,
    dossier: buildDossier(session, "plan_ready"),
  };
}

/**
 * 口语出行方式答案 → 偏好枚举（确定性小词表映射，同 budgetTierHintOf 口径）。
 *
 * 「都看看/都行/随便」必须优先于单一出行方式词判定：用户常把两种说法连在一起
 * （「飞机高铁都看看」），旧实现先命中「高铁」→ 只查火车，上海→三亚这类没有
 * 直达火车的航线就被判成「查不到交通」，机票一次都没查过（2026-12-12 实测）。
 * 同时提到高铁和飞机也按 both 处理。
 */
export function transportPrefOf(
  answer: string,
): "train" | "flight" | "any" | null {
  const v = (answer ?? "").trim();
  const wantsTrain = /高铁|火车|动车|列车|铁路|坐车/.test(v);
  const wantsFlight = /飞机|航班|直飞|飞行|坐飞机|起飞/.test(v);
  if (/都看|都行|都可以|随便|不限|无所谓|都要|两边/.test(v)) return "any";
  if (wantsTrain && wantsFlight) return "any";
  if (wantsTrain) return "train";
  if (wantsFlight) return "flight";
  return null;
}

/**
 * 行程卡后的出行方式追问是道封闭题（高铁 / 飞机 / 都看看）：整句就是这个
 * 答案时直接落值。
 *
 * 主链路此前只认编排器写进 answers 的结构化答复——实测取证用户答「坐高铁」，
 * 编排器连着两轮没记这一维，会话层只会原样反问「高铁还是飞机」，第三遍才去
 * 查价（每遍还白跑一次编排 LLM）。这里不做开放文本理解：去掉口头语与语气
 * 尾巴后必须恰好等于一个方式词才算；带了别的信息（改天数/换目的地）或含否定
 * 的句子一律不认，仍由编排器负责。
 */
export function transportPrefOfShortReply(
  text: string,
): "train" | "flight" | "any" | null {
  const compact = (text ?? "").replace(/[\s，,。.！!？?~～、]+/g, "");
  // 「坐飞机，往返」这类「方式 + 往返/单程」的合并短答同样算封闭题：
  // 往返那一维由 roundTripOf 单独取，这里只负责方式词。
  const m =
    /^(?:好的|好|嗯|行|那就|那|就|还是|我|我们|想|要|优先|坐|乘|搭|选|用)*(高铁|火车|动车|列车|飞机|航班|都看看|都行|都可以|随便|不限|都要)(?:吧|呗|啦|呀|哦|走|去|出发)*(?:往返|来回|双程|单程)?(?:吧|呗|啦|呀|哦)*$/.exec(
      compact,
    );
  return m ? transportPrefOf(m[1]!) : null;
}

/**
 * 往返/单程答案 → 布尔（确定性词表）。先判单程再判往返：
 * 「往返」与「返程」只差一字，而「单程/只去/不用返程」必须优先命中。
 * 两个词都没出现返回 null（没答这一维，由调用方决定默认口径）。
 */
export function roundTripOf(answer: string): boolean | null {
  const v = (answer ?? "").trim();
  if (!v) return null;
  if (/单程|只去|不回来|不用返程|不要返程|没有返程|不回/.test(v)) return false;
  if (/往返|来回|双程|返程|回程|回来/.test(v)) return true;
  return null;
}

/** 住宿要求 → 查询参数（档次 + 酒店诉求关键词）；「随便/没要求」返回空对象。 */
export function hotelPrefOf(answer: string): { tier?: HotelTier; keywords?: string } {
  const v = (answer ?? "").trim();
  const out: { tier?: HotelTier; keywords?: string } = {};
  if (/经济|青旅| hostel|便宜|省钱|学生|民宿|客栈/i.test(v)) out.tier = "budget";
  else if (/豪华|高档|五星|高端|奢华|度假村/.test(v)) out.tier = "luxury";
  else if (/舒适|舒服|中档|三星|四星|普通|干净/.test(v)) out.tier = "mid";
  const kw = Array.from(
    new Set(
      (v.match(
        /海景|靠海|海边|泳池|温泉|亲子|安静|干净|市中心|近地铁|地铁|景区|机场|车站|步行街|大床|双床|早餐/g,
      ) ?? []).map((k) => (/靠海|海边/.test(k) ? "海景" : k)),
    ),
  ).slice(0, 3);
  if (kw.length > 0) out.keywords = kw.join(" ");
  return out;
}

/**
 * 从已确认答案里找出行方式：优先 transport 维度 id；编排器改用其它 id 时
 * 按问题措辞（交通/出行/怎么去）兜底，答案词表不匹配不误判。
 */
function transportAnswerOf(session: PlanSession): string | null {
  const byId = session.answers.find((a) => a.id === "transport");
  if (byId && transportPrefOf(byId.answer)) return byId.answer;
  const byWording = session.answers.find(
    (a) =>
      a.id !== "transport" &&
      /交通|出行|怎么去|高铁还是飞机/.test(a.question) &&
      transportPrefOf(a.answer),
  );
  return byWording?.answer ?? null;
}

/** 飞猪报价 → 交通卡单行（时间/耗时/中转说明都来自平台字段，不编造）。 */
function transportOptionOf(
  t: import("./travel-live-pricing.js").TransportOptionDetail,
): PlanSessionTransportOption {
  const seg = t.segments?.[0] ?? t.outbound;
  const transferNote = t.viaHub
    ? `经${t.viaHub}转机`
    : t.segments && t.segments.length > 1
      ? `${t.segments.length} 段行程`
      : undefined;
  const notes = [
    // 往返查询无票源、按去程单程查到的价：不能让用户把它当成往返价
    ...(t.oneWay ? ["单程"] : []),
    ...(transferNote ? [transferNote] : []),
  ];
  return {
    mode: t.mode,
    ...(t.no ? { no: t.no } : {}),
    ...(t.carrier ? { carrier: t.carrier } : {}),
    ...(seg?.seat ? { seat: seg.seat } : {}),
    ...(seg?.dep ? { depart: seg.dep } : {}),
    ...(seg?.arr ? { arrive: seg.arr } : {}),
    ...(t.durationMin ? { durationMin: t.durationMin } : {}),
    amount: t.amount,
    ...(t.oneWay ? { oneWay: true } : {}),
    ...(notes.length ? { note: notes.join(" · ") } : {}),
  };
}

/**
 * 出行方式偏好在手 → 飞猪查实价 → 下发交通选择卡。
 * 信息没凑齐（缺出发地）返回 null，由调用方文字续问；查询为空也返回
 * null 并如实告知（放行生成，订票时再比价）。
 */
async function tryTransportCardTurn(
  session: PlanSession,
  pref: "train" | "flight" | "any",
): Promise<PlanSessionTurn | null> {
  // 出发地在会话早期没拿到时，这里是唯一一次「还能补救」的时机：先按定位再试
  // 一次，避免明明能拿到机票却因为一个空字段直接放弃（真机会话取证：origin 为空
  // 导致飞猪一次都没被调用，用户只觉得「机票查不到」）。
  if (!session.origin) {
    await backfillOriginFromLocation(session, "", { retry: true }).catch(() => "");
  }
  if (!session.origin || !session.destination) return null;
  const prefLabel = pref === "train" ? "高铁/火车" : pref === "flight" ? "机票" : "高铁和机票";
  // 先问过再查（2026-12-13 定稿）：往返与否由用户答复决定；有返程日且用户没
  // 说单程时按往返查总价，用户说单程就只查去程。
  const roundTrip = session.roundTrip ?? (session.endDate ? true : false);
  const tripLabel = roundTrip ? "往返" : "单程";
  let options: PlanSessionTransportOption[] = [];
  try {
    const { flights, trains } = await lookupTransportOptions({
      origin: session.origin,
      destination: session.destination,
      ...(session.startDate ? { startDate: session.startDate } : {}),
      ...(session.endDate ? { endDate: session.endDate } : {}),
      roundTrip,
      limit: 4,
      // 用户点名了方式就只查那一种：下面的结果池本来也只取这一种
      modes: pref === "train" ? ["train"] : pref === "flight" ? ["flight"] : ["flight", "train"],
    });
    const pool =
      pref === "train"
        ? trains
        : pref === "flight"
          ? flights
          : [...trains, ...flights];
    options = pool.slice(0, 5).map(transportOptionOf);
    // ai-search 建议过的航班号优先展示（只是排序，价格/余票仍以 search-flight 为准）
    const aiNos = (session.aiPlan?.flights ?? [])
      .map((f) => (f.name ?? "").replace(/\s/g, "").toUpperCase())
      .filter(Boolean);
    if (aiNos.length) {
      const aiRank = (o: PlanSessionTransportOption): number => {
        const no = (o.no ?? "").replace(/\s/g, "").toUpperCase();
        if (!no) return 99;
        const i = aiNos.findIndex((n) => no.includes(n) || n.includes(no));
        return i >= 0 ? i : 99;
      };
      options.sort((a, b) => aiRank(a) - aiRank(b));
    }
  } catch {
    options = [];
  }
  session.awaitingTransport = false;
  if (options.length === 0) {
    // 规划卡先行（2026-12-12 定稿）：没查到实价不挡路，住宿接着挑，订票前再比。
    const missSay = `${session.origin}到${session.destination}这会儿没查到合适的${prefLabel}${tripLabel}实价，先接着挑住宿，出发前我再帮你比一次。`;
    const hotelTurn = await hotelStageTurn(session, missSay);
    if (hotelTurn) return hotelTurn;
    session.history.push({ role: "assistant", content: missSay.slice(0, 200) });
    return {
      ok: true,
      sessionId: session.id,
      state: "generated",
      say: missSay,
      cards: [],
      draft: null,
      budget: null,
      dossier: buildDossier(session, "generated"),
    } satisfies PlanSessionTurn;
  }
  const dateLabel = session.startDate
    ? `${session.startDate.slice(5).replace("-", ".")} 出发`
    : undefined;
  const card: PlanSessionCard = {
    type: "transport",
    stage: "大交通",
    title: `${session.origin} → ${session.destination} · ${tripLabel}${prefLabel}报价`,
    origin: session.origin,
    destination: session.destination,
    ...(dateLabel ? { dateLabel } : {}),
    options,
  };
  session.pendingTransportCard = card;
  const say = `去${session.destination}的${tripLabel}${prefLabel}实价拉好了（${session.origin}出发），选一班我就接着排住宿。`;
  session.history.push({ role: "assistant", content: say.slice(0, 200) });
  return {
    ok: true,
    sessionId: session.id,
    state: "transport_ready",
    say,
    cards: [card],
    draft: null,
    budget: null,
    dossier: buildDossier(session, "transport_ready"),
  } satisfies PlanSessionTurn;
}

/** 交通卡点选回传 → 记账 + 下发住宿选择卡（查不到住宿就放行生成）。 */
async function transportPickTurn(
  session: PlanSession,
  values: string[],
): Promise<PlanSessionTurn> {
  const pending = session.pendingTransportCard;
  session.pendingTransportCard = undefined;
  let label = "按你选的来";
  const idx = Number(values[0]);
  if (
    pending &&
    pending.type === "transport" &&
    Number.isInteger(idx) &&
    idx >= 0 &&
    idx < pending.options.length
  ) {
    const opt = pending.options[idx]!;
    label =
      `${opt.mode === "train" ? "火车" : "机票"} ${opt.no ?? ""}`.trim() +
      (opt.amount != null ? `，${opt.oneWay ? "单程" : "往返"}约 ¥${opt.amount}/人` : "");
  }
  session.answers = session.answers.filter((a) => a.id !== "transport_pick");
  session.answers.push({
    id: "transport_pick",
    question: "大交通",
    answer: label.slice(0, 80),
  });
  session.history.push({
    role: "user",
    content: `（点选）大交通：${label}`.slice(0, 200),
  });

  const hotelTurn = await hotelStageTurn(session, "交通定好了。");
  if (hotelTurn) return hotelTurn;
  session.awaitingHotel = false;
  const say = "交通记下了。住宿日期还没定，我先按行程核价，住宿连在方案里一起出。";
  session.history.push({ role: "assistant", content: say.slice(0, 200) });
  return {
    ok: true,
    sessionId: session.id,
    state: "ready",
    say,
    cards: [],
    draft: null,
    budget: null,
    dossier: buildDossier(session, "ready"),
  } satisfies PlanSessionTurn;
}

/** 住宿卡点选 / 跳过 → 记账 + 放行生成（state=ready，客户端自动 generate）。 */
async function hotelPickTurn(
  session: PlanSession,
  cardId: string,
  values: string[],
  note?: string,
): Promise<PlanSessionTurn> {
  session.pendingHotelCard = undefined;
  session.awaitingHotel = false;
  const hotelName = (values[0] ?? "").trim() || (note ?? "").trim();
  const answer =
    cardId === "hotel_pick" && hotelName
      ? hotelName.slice(0, 80)
      : "先跳过，住宿连在行程里核价";
  session.answers = session.answers.filter((a) => a.id !== "hotel_pick");
  session.answers.push({ id: "hotel_pick", question: "住宿", answer });
  session.history.push({
    role: "user",
    content: `（点选）住宿：${answer}`.slice(0, 200),
  });
  session.ready = false;
  const say =
    cardId === "hotel_pick"
      ? `住宿就定${hotelName}，大交通和住宿都齐了。行程卡在上面，想调整随时说。`
      : "好，住宿先跳过。行程卡在上面，想调整随时说。";
  session.history.push({ role: "assistant", content: say.slice(0, 200) });
  return {
    ok: true,
    sessionId: session.id,
    state: "generated",
    say,
    cards: [],
    draft: null,
    budget: null,
    dossier: buildDossier(session, "generated"),
  } satisfies PlanSessionTurn;
}

/**
 * 方案收尾轮（2026-12-13 定稿）：先把完整行程卡交出去，交通/住宿是它之后
 * 「新增卡片 + 追问」的环节——不在这张卡之前拦人问要求。
 *
 *   - 方式与往返都已在信息收集期答过 → 直接按偏好查实价，把交通卡接在行程卡
 *     后面（同轮下发；仍是一步一卡，只是不再重复追问）；
 *   - 否则 → 本轮只出行程卡 + 文字问「方式 / 往返」，答复后才去查价。
 */
async function planFinishTurn(
  session: PlanSession,
  baseSay: string,
): Promise<PlanSessionTurn> {
  session.budgetApproved = true;
  if (session.transportPref && session.roundTrip != null) {
    const turn = await tryTransportCardTurn(session, session.transportPref);
    if (turn) {
      saveSession(session);
      // 交通卡（或住宿问题）与行程卡同轮下发：口播把方案摘要放在最前面。
      return {
        ...turn,
        say: `${baseSay}\n\n${turn.say}`,
        draft: session.draft,
        verification: session.draft?.verification ?? null,
        budget: null,
      };
    }
  }
  session.awaitingTransport = true;
  const askParts: string[] = [];
  if (!session.transportPref) askParts.push("想坐高铁还是飞机（也可以说「都看看」）");
  if (session.roundTrip == null) {
    askParts.push(
      session.endDate
        ? `往返还是单程（返程我按 ${session.endDate.slice(5).replace("-", ".")} 算总价）`
        : "往返还是单程",
    );
  }
  saveSession(session);
  return {
    ok: true,
    sessionId: session.id,
    state: "generated",
    say: `${baseSay}\n\n行程卡在上面了。接着定大交通——${askParts.join("，")}？说一句我就去拉实价。`,
    cards: [],
    draft: session.draft,
    budget: null,
    verification: session.draft?.verification ?? null,
    dossier: buildDossier(session, "generated"),
  } satisfies PlanSessionTurn;
}

/**
 * 住宿阶段的唯一入口（2026-12-13 定稿）：先问要求，再按这份要求查一次飞猪。
 *   - 还没问过（hotelPref 未落值）→ 只出文字问题，不查数据；
 *   - 已问过 → 一次 search-hotel 出多家候选，下发住宿卡；
 *   - 查不到 → 如实说明并放行，不挡行程卡。
 */
async function hotelStageTurn(
  session: PlanSession,
  prefix: string,
): Promise<PlanSessionTurn | null> {
  if (!session.hotelPref) {
    session.awaitingHotelPref = true;
    session.awaitingHotel = false;
    session.awaitingTransport = false;
    const ask = `${prefix}住宿有什么要求？档次（经济/舒适/高档）、想住哪一带、有没有海景/泳池这类讲究——说一句我按你的要求去飞猪查。`;
    session.history.push({ role: "assistant", content: ask.slice(0, 200) });
    return {
      ok: true,
      sessionId: session.id,
      state: "gathering",
      say: ask,
      cards: [],
      draft: session.draft,
      budget: null,
      dossier: buildDossier(session, "gathering"),
    } satisfies PlanSessionTurn;
  }
  session.awaitingHotelPref = false;
  const card = await buildSessionHotelCard(session);
  if (card) {
    session.pendingHotelCard = card;
    session.awaitingHotel = true;
    const say = `${prefix}住宿我按你的要求（飞猪在售价）挑了几家，点行内「详情」能看整页，选中或跳过都行。`;
    session.history.push({ role: "assistant", content: say.slice(0, 200) });
    return {
      ok: true,
      sessionId: session.id,
      state: "hotel_ready",
      say,
      cards: [card],
      draft: session.draft,
      budget: null,
      dossier: buildDossier(session, "hotel_ready"),
    } satisfies PlanSessionTurn;
  }
  session.awaitingHotel = false;
  const missSay = `${prefix}按这些要求没查到合适的在售酒店，订房前我再帮你比一次；行程卡在上面，想调整随时说。`;
  session.history.push({ role: "assistant", content: missSay.slice(0, 200) });
  return {
    ok: true,
    sessionId: session.id,
    state: "generated",
    say: missSay,
    cards: [],
    draft: session.draft,
    budget: null,
    dossier: buildDossier(session, "generated"),
  } satisfies PlanSessionTurn;
}

/**
 * 景点定稿 → 住宿卡（飞猪在售候选）。日期未知不编日期，直接跳过住宿卡
 * 放行生成（行程后的确定性附卡链会再出一次）。
 * 查询参数来自用户先答过的住宿要求（档次/位置关键词），一次查询出多家。
 */
async function buildSessionHotelCard(
  session: PlanSession,
): Promise<PlanSessionCard | null> {
  const city = session.destination?.trim();
  const days = effectiveDays(session);
  if (!city || !session.startDate || !days) return null;
  const data = await buildHotelSelectData({
    city,
    checkIn: session.startDate,
    nights: Math.max(1, days - 1),
    ...(session.hotelPref?.tier ? { tier: session.hotelPref.tier } : {}),
    ...(session.hotelPref?.keywords ? { keywords: session.hotelPref.keywords } : {}),
    timeoutMs: 6_000,
  });
  if (!data) return null;
  // ai-search 建议过的酒店优先排（只是排序；房价仍来自这次 search-hotel 的实价）
  const aiHotels = (session.aiPlan?.hotels ?? [])
    .map((h) => (h.name ?? "").toLowerCase().replace(/[（(][^）)]*[）)]/g, "").replace(/\s/g, ""));
  const aiRank = (name: string): number => {
    const n = (name ?? "").toLowerCase().replace(/[（(][^）)]*[）)]/g, "").replace(/\s/g, "");
    if (!n) return 99;
    const i = aiHotels.findIndex((h) => h && (n.includes(h) || h.includes(n)));
    return i >= 0 ? i : 99;
  };
  const rows = [...data.hotels].sort((a, b) => aiRank(a.name) - aiRank(b.name));
  data.hotels = rows;
  return {
    type: "hotel",
    stage: "住宿挑选",
    title: `${city} · 住宿挑选`,
    payload: {
      title: "住哪",
      items: rows.map((r) => ({
        type: "num",
        text: `${r.name}${r.rating != null ? ` · ${r.rating} 分` : ""} · ${
          r.nightly != null ? `¥${r.nightly}/晚` : "待核价"
        }`,
      })),
      footer: data.note,
      cardType: "travel_hotel_select",
      extra: { hotelSelect: data },
    },
  };
}

/**
 * 景点筛选全部勾完：记账 → 直接放行生成（2026-12-13 定稿）。
 *
 * 顺序口径：先把完整行程卡（旅游卡片）交给用户，交通/住宿是在它之后「新增
 * 卡片 + 追问」的环节——不在行程卡之前把用户拦下来问要求。问过才查仍然成立：
 * 追问发生在行程卡之后，答复后才会去打飞猪实价。
 * 信息收集期已答过的方式/往返偏好先记下，行程卡出完直接按这份偏好查价。
 */
async function finalizeGuideTurn(
  session: PlanSession,
  selections: { view: string[]; stay: string[] },
  persist = false,
): Promise<PlanSessionTurn> {
  session.guideSelections = selections;
  session.extras = undefined;
  session.awaitingExtras = false;
  session.ready = true;
  session.awaitingTransport = false;
  session.pendingQuestion = undefined;
  const parts: string[] = [];
  if (selections.view.length) parts.push(`必玩 ${selections.view.join("、")}`);
  if (selections.stay.length) parts.push(`住宿 ${selections.stay.join("、")}`);
  session.history.push({ role: "user", content: `（筛选）${parts.join("；")}` });
  session.answers = session.answers.filter((a) => a.id !== "guide");
  session.answers.push({ id: "guide", question: "想玩哪些", answer: parts.join("；") });

  // 偏好已知（信息收集期编排器问过大交通）→ 先记下，行程卡出完直接拉实价。
  const transportAnswer = transportAnswerOf(session);
  const pref = transportAnswer ? transportPrefOf(transportAnswer) : null;
  if (pref) session.transportPref = pref;
  const knownTrip = roundTripOf(session.answers.map((a) => a.answer).join("；"));
  if (knownTrip != null) session.roundTrip = knownTrip;

  const say = `就按这几处来排：${parts.join("；")}。我去核实时价、排行程和预算。`;
  session.history.push({ role: "assistant", content: say });
  if (persist) saveSession(session);
  return {
    ok: true,
    sessionId: session.id,
    state: "ready",
    say,
    cards: [],
    draft: null,
    budget: null,
    dossier: buildDossier(session, "ready"),
  } satisfies PlanSessionTurn;
}

function uniqNames(list: Array<string | undefined>): string[] {
  const out: string[] = [];
  for (const raw of list) {
    const name = (raw ?? "").trim();
    if (name.length < 2 || name.length > 40) continue;
    if (!out.some((x) => x.toLowerCase() === name.toLowerCase())) out.push(name);
  }
  return out.slice(0, 12);
}

/**
 * 记录用户自选补充（卡片输入或自由文本抠出的名字）。
 * 只并入 extras，不动筛选卡勾选本身——两处来源在生成时合并。
 * 返回本次新增的名字（去重后），用于回话。
 */
function recordExtras(
  session: PlanSession,
  input: { view?: string[]; stay?: string[]; note?: string },
): string[] {
  const cur = session.extras ?? { view: [], stay: [] };
  const before = new Set([...cur.view, ...cur.stay].map((n) => n.toLowerCase()));
  const merged = {
    view: uniqNames([...cur.view, ...(input.view ?? [])]),
    stay: uniqNames([...cur.stay, ...(input.stay ?? [])]),
    ...(input.note?.trim()
      ? { note: input.note.trim().slice(0, 200) }
      : cur.note
        ? { note: cur.note }
        : {}),
  };
  session.extras = merged;
  return [...merged.view, ...merged.stay].filter(
    (n) => !before.has(n.toLowerCase()),
  );
}

/** 合并后的心愿清单（筛选勾选 + 自选补充），生成时交给规划引擎。 */
function mergedWishlists(session: PlanSession): {
  view: string[];
  stay: string[];
} {
  const sel = session.guideSelections;
  const ext = session.extras;
  return {
    view: uniqNames([...(sel?.view ?? []), ...(ext?.view ?? [])]),
    stay: uniqNames([...(sel?.stay ?? []), ...(ext?.stay ?? [])]),
  };
}

/**
 * 新路由（ai）完整链路（2026-12-14 用户定稿）：
 *   首句：用户原话 → 一次飞猪 ai-search → Markdown 原文直出，进入 extras 追问阶段；
 *   成稿后：复用编排器（planStageBlock）自然追问要不要交通/住宿、方式、住宿要求，
 *           按需各查一次飞猪，出「独立交通卡 / 独立住宿卡」；
 *   旅游总卡（type=plan，含 POI/位置）只服务旧路由 guide，新路由全程不出。
 */
async function directAiTurn(
  session: PlanSession,
  userText?: string,
): Promise<PlanSessionTurn> {
  const raw = (userText ?? session.originalMessage ?? "").trim();
  const stage = session.planStage;

  // ── 首句成稿：原话直接丢给一次 ai-search，Markdown 当正文，进入追问阶段 ──
  if (!stage) {
    // 太短补一层壳只是为了满足 ai-search 的最小 query 长度，不改语义。
    const query = raw.length >= 6 ? raw : `帮我规划${raw}的旅游方案`;
    const plan = await lookupAiTravelAdvice(query, undefined, { actorId: session.actorId });
    const md = plan ? sanitizeAiMarkdown(plan.markdown) : "";
    if (!md) {
      // 诚实失败：取不到就是取不到，不编方案、不出卡、不留假条目。
      const say = "这次没取到飞猪的方案，稍后再说一句，我再查一次。";
      session.history.push({ role: "assistant", content: say });
      session.updatedAt = Date.now();
      return {
        ok: true,
        sessionId: session.id,
        state: "gathering",
        say,
        cards: [],
        draft: null,
        budget: null,
        dossier: buildDossier(session, "gathering"),
      };
    }
    session.aiPlan = plan;
    session.planStage = "extras";
    session.ready = true;
    session.pendingQuestion = undefined;
    // 成稿后的第一句追问交给编排器（planStageBlock extras 生效），会话层不写死问法。
    const orch = await orchestrateTurn(session);
    const lead = (orch?.say ?? "").trim();
    const say = [md, lead || "交通和住宿要不要我一起看看？"].join("\n\n");
    session.history.push({ role: "assistant", content: say.slice(0, 400) });
    session.updatedAt = Date.now();
    return {
      ok: true,
      sessionId: session.id,
      state: "ai_ready",
      say,
      cards: [],
      draft: null,
      budget: null,
      dossier: buildDossier(session, "ai_ready"),
    };
  }

  // ── 成稿后追问：复用编排器产出话术（planStageBlock 按阶段生效）──
  const orch = await orchestrateTurn(session);
  const lead = (orch?.say ?? "").trim();
  if (orch?.answerUpdates) applyAnswerUpdates(session, orch.answerUpdates);
  const intent = planExtrasIntent(raw);

  // extras：定这两项要不要，问法沿用编排器本轮的话。
  if (stage === "extras") {
    if (intent.allNone) {
      session.planStage = "done";
      const say = lead || "好，那就按这版来，想改随时说。";
      session.history.push({ role: "assistant", content: say.slice(0, 200) });
      session.updatedAt = Date.now();
      return {
        ok: true,
        sessionId: session.id,
        state: "plan_ready",
        say,
        cards: [],
        draft: null,
        budget: null,
        dossier: buildDossier(session, "plan_ready"),
      };
    }
    session.planWantsTransport = intent.allNone ? false : (intent.transport ?? intent.wantsAll);
    session.planWantsStay = intent.allNone ? false : (intent.hotel ?? intent.wantsAll);
    if (session.planWantsTransport) session.planStage = "transport";
    else if (session.planWantsStay) session.planStage = "stay";
    else {
      session.planStage = "done";
      const say = lead || "还想调整什么？直接说。";
      session.history.push({ role: "assistant", content: say.slice(0, 200) });
      session.updatedAt = Date.now();
      return {
        ok: true,
        sessionId: session.id,
        state: "plan_ready",
        say,
        cards: [],
        draft: null,
        budget: null,
        dossier: buildDossier(session, "plan_ready"),
      };
    }
  }

  // 交通：要才问方式、要才查；查到出「独立交通卡」（transport_ready）。
  const transportSettled = session.answers.some((a) => a.id === "transport_pick");
  if (
    session.planWantsTransport &&
    !session.pendingTransportCard &&
    !transportSettled
  ) {
    const pref =
      session.transportPref ??
      intent.pref ??
      transportPrefOfShortReply(raw) ??
      transportPrefOf(raw);
    if (!pref) {
      session.planStage = "transport";
      const ask = lead || "交通想坐高铁还是飞机？往返还是单程？";
      session.history.push({ role: "assistant", content: ask.slice(0, 200) });
      session.updatedAt = Date.now();
      return {
        ok: true,
        sessionId: session.id,
        state: "ai_ready",
        say: ask,
        cards: [],
        draft: null,
        budget: null,
        dossier: buildDossier(session, "ai_ready"),
      };
    }
    session.transportPref = pref;
    session.roundTrip = intent.roundTrip ?? session.roundTrip ?? Boolean(session.endDate);
    const turn = await tryTransportCardTurn(session, pref);
    if (turn) {
      session.planStage = "stay";
      return turn;
    }
  }

  // 住宿：要才问要求、要才查；查到出「独立住宿卡」（hotel_ready）。
  const hotelSettled = session.answers.some((a) => a.id === "hotel_pick");
  if (session.planWantsStay && !session.pendingHotelCard && !hotelSettled) {
    const pref = { ...(session.hotelPref ?? {}), ...hotelPrefOf(raw) };
    const known = pref.tier || pref.keywords || /^(随便|都行|默认|不限|随意)$/.test(raw.trim());
    if (!known) {
      session.planStage = "stay";
      const ask = lead || "住宿有什么要求？档次和位置说一句就行。";
      session.history.push({ role: "assistant", content: ask.slice(0, 200) });
      session.updatedAt = Date.now();
      return {
        ok: true,
        sessionId: session.id,
        state: "ai_ready",
        say: ask,
        cards: [],
        draft: null,
        budget: null,
        dossier: buildDossier(session, "ai_ready"),
      };
    }
    session.hotelPref = pref;
    const turn = await hotelStageTurn(session, "");
    if (turn) {
      session.planStage = "done";
      return turn;
    }
  }

  session.planStage = "done";
  const say = lead || "这版就到这儿，想改天数、换地方或再看别的酒店，直接说。";
  session.history.push({ role: "assistant", content: say.slice(0, 200) });
  session.updatedAt = Date.now();
  return {
    ok: true,
    sessionId: session.id,
    state: "plan_ready",
    say,
    cards: [],
    draft: null,
    budget: null,
    dossier: buildDossier(session, "plan_ready"),
  };
}


/**
 * 统一轮处理（消息轮 / 点选轮同一链路）：编排器产出回应 + 下一张问题
 * 卡 + ready 判定，护栏过滤违规问题。天气卡不在这里穿插，挪到出最终
 * 方案（approve）那一轮末尾。
 *
 * 内容 → 结构化参数（目的地/天数/日期）的转化**只由编排器（LLM）负责**：
 * 会话层不做正则嗅探、不做地名提取——任何「绕过大脑」的消息吞没（extras
 * 阶段吞进心愿清单、guide 阶段吞进备注）都会把「帮我规划去厦门」变成
 * 旧目的地贵阳的备注，2026-12-10 事故即此形态。所以每条非琐碎消息都
 * 必须先过编排器；确定性代码只做**状态失效**（目的地变了清空旧候选），
 * 不做内容理解。
 */
async function runTurn(
  session: PlanSession,
  service?: PlanningService,
  /** 本轮用户原话（只有消息轮有；点选轮没有新原话）。 */
  userText?: string,
): Promise<PlanSessionTurn> {
  // 新路由（ai，2026-12-14 用户定稿）：用户原话直连一次飞猪 ai-search，
  // Markdown 原文直接当正文出，不追问、不出卡。编排器与旅游卡片只归旧路由 guide。
  // 必须在编排器之前分流——一旦掉进 orch / fallbackTurn 就会重新追问并可能出卡。
  if (planRouteOf(session) === "ai") {
    return await directAiTurn(session, userText);
  }
  // 新一轮信息进入：上一版预算/草案作废，重新对齐后由客户端再触发生成。
  // 2026-12-12 定稿：交通/住宿选择在行程卡之后进行——这些定稿轮只补账，
  // 不作废已出的规划卡（含「等住宿要求答复」这一轮，2026-12-13）。
  if (
    !session.awaitingTransport &&
    !session.awaitingHotelPref &&
    !session.pendingTransportCard &&
    !session.pendingHotelCard
  ) {
    session.draft = null;
    session.budget = undefined;
    session.budgetApproved = false;
  }

  // 能走到这里说明是旧路由 guide（新路由 ai 已在 runTurn 入口直出返回）。

  const orch = await orchestrateTurn(session);
  if (!orch) return await fallbackTurn(session, service);

  // 先落点选答复：出发地确认卡（origin_confirm）若已答，按答复定值再处理本轮更新，
  // 否则下文会把它当成又一次「冲突」重复出卡。
  applyOriginConfirmAnswer(session);
  const prevDestination = session.destination;
  const prevDays = session.days;
  const prevStart = session.startDate;
  const prevEnd = session.endDate;
  if (orch.updates.destination) session.destination = orch.updates.destination;
  if (orch.updates.days) session.days = orch.updates.days;
  if (orch.updates.startDate) session.startDate = orch.updates.startDate;
  if (orch.updates.endDate) session.endDate = orch.updates.endDate;
  deriveEndFromStart(session);
  // 需求变了（目的地/天数/日期）：旧成稿与旧卡片都不再代表当前需求，整段重来
  if (
    session.planCard &&
    (session.destination !== prevDestination ||
      session.days !== prevDays ||
      session.startDate !== prevStart ||
      session.endDate !== prevEnd)
  ) {
    session.planCard = undefined;
    session.planStage = undefined;
    session.planWantsTransport = undefined;
    session.planWantsStay = undefined;
    session.aiPlan = undefined;
  }
  applyAnswerUpdates(session, orch.answerUpdates);
  // 出发地：与已确认/定位值冲突时不覆盖，出确认卡（2026-12-11 根修）。
  // 语音输入把「兴义」转写成同音「新沂」时，用户下一轮听到的就是这张卡，
  // 而不是模型自行改口后的一版错行程。
  if (orch.updates.origin) {
    const proposed = normalizeOrigin(orch.updates.origin);
    const current = session.origin ?? session.locatedOrigin?.city;
    if (!proposed) {
      /* 空值忽略 */
    } else if (!current || sameCity(current, proposed)) {
      session.origin = proposed;
      session.originSource = undefined;
      session.pendingOriginConfirm = undefined;
    } else if (session.pendingOriginConfirm) {
      /* 已有待确认卡：保持原样，不重复出卡 */
    } else {
      // 新冲突：清掉上一张出发地确认卡的陈旧答复，只认本轮之后用户的操作。
      session.answers = session.answers.filter((a) => a.id !== "origin_confirm");
      session.pendingOriginConfirm = { existing: current, proposed };
    }
  }
  applyOriginAnswer(session);

  let ready = Boolean(session.destination) && orch.ready;
  // 出发地冲突待确认时不接定位兜底（会把冲突值悄悄定成定位城市），也不往下排。
  let say = session.pendingOriginConfirm
    ? orch.say
    : await backfillOriginFromLocation(session, orch.say);
  if (session.pendingOriginConfirm) {
    ready = false;
    say = `出发地先对一下：我这边定位/已确认的是${session.pendingOriginConfirm.existing}，你说的是${session.pendingOriginConfirm.proposed}，按哪个走？`;
  }
  // 目的地换了：旧候选和勾选全部作废，重新出一版筛选卡
  if (session.destination !== prevDestination) {
    session.guide = undefined;
    session.guideSent = false;
    session.guideSelections = undefined;
    session.extras = undefined;
    session.awaitingExtras = false;
    session.awaitingTransport = false;
    session.transportPref = undefined;
    session.roundTrip = undefined;
    session.awaitingHotelPref = false;
    session.hotelPref = undefined;
    session.pendingTransportCard = undefined;
    session.pendingHotelCard = undefined;
    session.awaitingHotel = false;
  }

  // 交通卡已下发、用户却用文字回（没点按钮）：车次/航班号原样匹配就算点选，
  // 不做语义理解——号码是平台字段，字符串对上即真。
  if (session.pendingTransportCard && session.pendingTransportCard.type === "transport") {
    const pendingCard = session.pendingTransportCard;
    const lastUser =
      [...session.history].reverse().find((h) => h.role === "user")?.content ?? "";
    const pickIdx = pendingCard.options.findIndex(
      (o) => o.no && o.no.length >= 3 && lastUser.includes(o.no),
    );
    if (pickIdx >= 0) {
      session.pendingTransportCard = undefined;
      const turn = await transportPickTurn(session, [String(pickIdx)]);
      session.updatedAt = Date.now();
      return turn;
    }
  }

  // 大交通偏好阶段（2026-12-13 定稿）：先问「方式 + 往返/单程」，用户答复后
  // 才按这份要求查价。行程还没生成（筛选卡刚勾完）时只落值并放行生成——客户端
  // 随即调 generate，预算的大交通直接按这份偏好查；行程已出（旧会话/恢复）则
  // 当场拉实价下发交通卡。绝不默认先查往返。
  if (session.awaitingTransport && session.destination) {
    const transportAnswer = transportAnswerOf(session);
    const pref =
      session.transportPref ??
      (transportAnswer ? transportPrefOf(transportAnswer) : null) ??
      // 编排器没把这句答复记进 answers（实测「坐高铁」连丢两轮 → 原样反问两遍）：
      // 追问是封闭题，整句就是方式词时直接落值，不再空转一轮 LLM 只为反问。
      transportPrefOfShortReply(userText ?? "");
    const tripAns =
      roundTripOf(userText ?? "") ??
      roundTripOf(session.answers.map((a) => a.answer).join("；"));
    if (pref) {
      session.transportPref = pref;
      // 用户没单独说往返/单程：有返程日按往返（全程总价），没返程日按单程。
      session.roundTrip = session.roundTrip ?? tripAns ?? (session.endDate ? true : false);
      if (!session.draft) {
        session.awaitingTransport = false;
        session.ready = true;
        const prefText =
          pref === "train" ? "高铁" : pref === "flight" ? "机票" : "高铁和机票";
        const say = `好，大交通按${prefText}${session.roundTrip ? "往返" : "单程"}查实价，我接着排行程和预算。`;
        session.history.push({ role: "assistant", content: say });
        return {
          ok: true,
          sessionId: session.id,
          state: "ready",
          say,
          cards: [],
          draft: null,
          budget: null,
          dossier: buildDossier(session, "ready"),
        } satisfies PlanSessionTurn;
      }
      const turn = await tryTransportCardTurn(session, pref);
      if (turn) {
        session.updatedAt = Date.now();
        return turn;
      }
    }
    // 信息没凑齐（缺出发地/偏好没听懂）：文字续问，不出卡、不放行生成。
    // 行程卡已经出好，这里只补大交通的信息。
    const miss: string[] = [];
    if (!session.origin) miss.push("从哪座城市出发");
    if (!pref) miss.push("想坐高铁还是飞机（也可以说「都看看」）");
    const reask = `行程已经在上面了，大交通还差一点：${miss.join("，还有，")}。说一句我就去拉实价。`;
    session.pendingQuestion = undefined;
    session.ready = false;
    session.history.push({ role: "assistant", content: reask });
    return {
      ok: true,
      sessionId: session.id,
      state: "gathering",
      say: reask,
      cards: [],
      draft: null,
      budget: null,
      dossier: buildDossier(session, "gathering"),
    } satisfies PlanSessionTurn;
  }

  // 住宿要求阶段（2026-12-13 定稿）：住宿卡下发前先问要求，答完才按这份要求
  // 一次查飞猪（档次/位置关键词合成同一次 search-hotel），不问不查。
  if (session.awaitingHotelPref && !session.pendingHotelCard) {
    const said =
      userText?.trim() ||
      [...session.answers].reverse().find((a) => /住宿|酒店|住哪/.test(a.question))?.answer ||
      "";
    // 「随便/都行」= 没有特别要求：空对象也是「问过」，按默认同档池查。
    session.hotelPref = hotelPrefOf(said);
    session.awaitingHotelPref = false;
    session.answers = session.answers.filter((a) => a.id !== "hotel_pref");
    session.answers.push({ id: "hotel_pref", question: "住宿要求", answer: said || "按默认" });
    session.history.push({ role: "user", content: `（答复）住宿要求：${said || "按默认"}`.slice(0, 200) });
    const turn = await hotelStageTurn(session, "记下了。");
    if (turn) {
      session.updatedAt = Date.now();
      return turn;
    }
  }
  // ready 却天数/日期两头空：判不住，降回 gathering 并文字补问天数。
  if (ready && effectiveDays(session) == null) {
    ready = false;
    if (!orch.question) say = "天数还没定——打算玩几天？直接说天数或日期都行。";
  }

  const cards: PlanSessionCard[] = [];

  const capReached = session.questionTurns >= MAX_QUESTION_TURNS;
  // 卡前纯文字规划门槛（2026-12-12 定稿）：目的地+天数齐了还不够，没说清的
  // 核心维度（出发地/同行人/预算）至少各用文字问过一轮，才准放行筛选卡；
  // 说清楚的不重复问，问过没答的不再追问（防查户口）。轮数封顶时放行。
  // 目的地/天数还没定时不参与——那两问的优先级高于核心维度。
  const missingCore =
    session.destination && effectiveDays(session) != null
      ? missingCoreDims(session)
      : [];
  if (missingCore.length > 0 && !capReached) ready = false;
  const originConfirm = session.pendingOriginConfirm;
  let question: NextQuestion | null = originConfirm
    ? {
        id: "origin_confirm",
        stage: "gathering",
        title: `从${originConfirm.existing}还是${originConfirm.proposed}出发？`,
        multi: false,
        options: [originConfirm.existing, originConfirm.proposed],
      }
    : ready || capReached
      ? null
      : filterQuestion(session, orch.question);
  // 一次性问齐（2026-12-12 用户定稿）：缺的核心维度不管几个，都合成一句
  // 自然的文字一轮问完，不一问一答挤牙膏；编排器的单题让位。问过即记账，
  // 说清的不重复问，问过没答的不再追问。
  let askedCore = false;
  if (!originConfirm && missingCore.length > 0 && !capReached) {
    askedCore = true;
    question = null;
    missingCore.forEach((d) => recordAskedDim(session, d.id));
    const ask = missingCore.map((d) => d.ask).join("");
    say = say ? `${say}${ask}` : ask;
  }
  if (question) {
    session.questionTurns += 1;
    session.pendingQuestion = { id: question.id, question: question.title };
    recordAskedDim(session, question.id);
    // 2026-12-12 定稿：追问一律文字询问，不再出选择卡（含「几个人一起去」）。
    // 题目与选项并进 say，由客户端按普通文本气泡渲染；答复照常进编排器。
    const optionText =
      question.options.length > 0
        ? `（${question.options.slice(0, 4).join(" / ")}）`
        : "";
    const askText = `${question.title}${optionText}`;
    say = say ? `${say}${askText}` : askText;
  } else {
    session.pendingQuestion = undefined;
  }

  // 追问轮数封顶：不再出卡，目的地在手就直接出方案，避免查户口循环。
  if (!ready && !originConfirm && capReached && session.destination) {
    ready = true;
    say = "该确认的都确认得差不多了，我先按现在这些信息出方案，不合适再调。";
    session.pendingQuestion = undefined;
  }

  // 编排器给了过渡语却没给下一问、也没判 ready：不能把用户晾在「没有卡可点」
  // 的空轮里。目的地和天数都在手时按 ready 继续，筛选/预算由后端确定性接管。
  // 刚问完核心维度的轮不放行（用户还没答复，等下一轮）。
  if (!ready && !question && !askedCore && session.destination && effectiveDays(session) != null) {
    ready = true;
  }

  if (!say) {
    say = ready
      ? "信息齐了，我来算一版预算。"
      : session.destination
        ? `${session.destination}安排上，还有一两个想确认的。`
        : "想去哪儿玩？";
  }

  // 旧路由（guide，2026-12-14）：先出「必玩/住宿」图文筛选卡，勾选后再生成行程。
  // 新路由（ai）已在 runTurn 入口分流直出，旅游卡片只在这一条路由上产生。
  {
    let guideMissed = false;
    if (ready && service && !session.guideSent && !session.guideSelections) {
      const guideTurn = await tryGuideTurn(session, service, cards);
      if (guideTurn) return guideTurn;
      guideMissed = true;
    }
    if (guideMissed) {
      const stuckSay = "这次没取到可勾选的景点/住宿候选，我还没去排行程。稍后再说一句，我就再查一次。";
      session.pendingQuestion = undefined;
      session.ready = false;
      session.history.push({ role: "assistant", content: stuckSay });
      return {
        ok: true,
        sessionId: session.id,
        state: "gathering",
        say: stuckSay,
        cards: cards.filter((c) => c.type !== "choice"),
        draft: null,
        budget: null,
        dossier: buildDossier(session, "gathering"),
      };
    }
  }

  // 分段筛选进行中、用户却先打了字：说的景点照收进补充心愿，再续发当前段的卡。
  const stage = pendingGuideStage(session);
  if (ready && service && stage && session.guide) {
    const lastUser =
      [...session.history].reverse().find((h) => h.role === "user")?.content ?? "";
    const added = recordExtras(session, {
      view: extractWishlist(lastUser, session.destination),
      note: lastUser,
    });
    const say = added.length
      ? `${added.slice(0, 6).join("、")}记下了，会并入心愿。${GUIDE_STAGE_INVITE[stage]}`
      : GUIDE_STAGE_INVITE[stage];
    session.pendingQuestion = undefined;
    session.history.push({ role: "assistant", content: say });
    return {
      ok: true,
      sessionId: session.id,
      state: "guide_ready",
      say,
      cards: [...cards.filter((c) => c.type !== "choice"), guideCardForStage(session, stage)!],
      draft: null,
      budget: null,
      dossier: buildDossier(session, "guide_ready"),
    };
  }

  // 补充阶段（大脑已裁决本轮）：目的地没换且信息已齐 → 按心愿补充收尾；
  // 换了城上面已清空 awaitingExtras 走重开筛选；编排器认为还缺信息则
  // 落到下面的 gathering 出问题卡。
  if (ready && session.awaitingExtras) {
    const lastUser =
      [...session.history].reverse().find((h) => h.role === "user")?.content ?? "";
    const added = recordExtras(session, {
      view: extractWishlist(lastUser, session.destination),
      note: lastUser,
    });
    session.awaitingExtras = false;
    session.ready = true;
    const say2 = added.length
      ? `加上 ${added.slice(0, 6).join("、")}，我去核实时价、排行程和预算。`
      : "好，就按勾选的来，我先算一版实时预算。";
    session.history.push({ role: "assistant", content: say2.slice(0, 200) });
    return {
      ok: true,
      sessionId: session.id,
      state: "ready",
      say: say2,
      cards: cards.filter((c) => c.type !== "choice"),
      draft: null,
      budget: null,
      dossier: buildDossier(session, "ready"),
    } satisfies PlanSessionTurn;
  }

  session.ready = ready;
  session.history.push({
    role: "assistant",
    content: (
      say + (session.pendingQuestion ? `（问题卡·${session.pendingQuestion.question}）` : "")
    ).slice(0, 220),
  });

  return {
    ok: true,
    sessionId: session.id,
    state: ready ? "ready" : "gathering",
    say,
    cards,
    draft: null,
    budget: null,
    dossier: buildDossier(session, ready ? "ready" : "gathering"),
  };
}

/** 点选/自由输入回传 → 问答记录 + 历史（编排器下一轮据此继续）。 */
function recordChoiceAnswer(
  session: PlanSession,
  cardId: string,
  values: string[],
  note?: string,
): void {
  const pending = session.pendingQuestion;
  const text = (note ?? "").trim();
  const answer =
    values.length > 0
      ? values.join("、") + (text ? `（补充：${text}）` : "")
      : text || "先不选，到地再说";
  // 客户端答的可能是流里的旧卡：只有对上挂起卡才用它的问法并清挂起。
  const label = pending && pending.id === cardId ? pending.question : cardId;
  const entry: PlanSessionAnswer = {
    id: cardId,
    question: label,
    answer: answer.slice(0, 80),
  };
  const i = session.answers.findIndex((a) => a.id === cardId);
  if (i >= 0) session.answers[i] = entry;
  else session.answers.push(entry);
  session.history.push({
    role: "user",
    content: `（点选）${entry.question}：${entry.answer}`.slice(0, 200),
  });
  if (pending && pending.id === cardId) session.pendingQuestion = undefined;
}

// ======================== 草案与真实生成 ========================

/** 预算档位 → 规划引擎能识别的偏好原文（extractPreferences 关键词映射）。 */
const BUDGET_TIER_HINT: Record<string, string> = {
  经济: "预算经济；住宿经济",
  舒适: "预算适中",
  品质: "预算高端",
  豪华: "预算豪华；住宿豪华酒店",
};

/**
 * 口语预算答案 → 引擎档位关键词（与 extractPreferences 同词表）。
 * 编排器生成的选项是自然语言（「不差钱随便玩」），这里兜住同义表达，
 * 避免落回引擎默认档；自报金额的答案由编排器补写成「自报¥N · 档位」，
 * 靠档位词命中，纯金额判不出档位时返回 null（走引擎默认档）。
 */
export function budgetTierHintOf(answer: string): string | null {
  const v = answer.split("（")[0]!.trim();
  if (BUDGET_TIER_HINT[v]) return BUDGET_TIER_HINT[v]!;
  if (/经济|便宜|省钱|穷游/.test(v)) return BUDGET_TIER_HINT["经济"]!;
  if (/不差钱|豪华|高端|奢|五星|品质/.test(v)) return "预算高端";
  if (/舒适|中端|四星|中等|适中/.test(v)) return BUDGET_TIER_HINT["舒适"]!;
  return null;
}

function composePlanningInput(session: PlanSession): string {
  const parts: string[] = [session.originalMessage];
  // 会话里用户说过的每句话都保留（extractPreferences 直接吃自然语言）。
  for (const h of session.history) {
    if (h.role !== "user" || h.content.startsWith("（点选）")) continue;
    if (h.content !== session.originalMessage && !parts.includes(h.content)) {
      parts.push(h.content);
    }
  }
  for (const a of session.answers) {
    const v = a.answer.trim();
    if (!v || /^(先不选|到地再说|随便|都行)/.test(v)) continue;
    if (a.id === "budget") {
      const hint = budgetTierHintOf(v);
      if (hint) parts.push(hint);
    }
    parts.push(`${a.question}：${v}`);
  }
  const days = effectiveDays(session);
  if (days) parts.push(`行程${days}天`);
  if (session.startDate) parts.push(`${session.startDate}出发`);
  if (session.endDate) parts.push(`${session.endDate}返回`);
  return parts.join("；");
}

function preferencesOf(session: PlanSession): string[] {
  const prefs = new Set<string>();
  for (const a of session.answers) {
    const v = a.answer.trim();
    if (v && !/^(先不选|到地再说|随便|都行)/.test(v)) prefs.add(v);
  }
  return [...prefs];
}

/**
 * 预算明细：与 _summarizePricing 同口径（住宿首条 × 晚数、门票逐条累加）。
 * 大交通（往返票）当前没有真实报价源，amount 置 null，由卡面如实标注。
 * 餐饮不在行程与预算里（2026-12-11 用户定稿：吃由专门的美食卡承接）。
 */
function buildBudget(result: PlanningResult, session: PlanSession): PlanSessionBudget {
  const nights = Math.max(1, result.days.length - 1);
  let hotel = 0;
  let tickets = 0;
  // 优先用定价阶段的分项合计：酒店条目在出清后已不在 day.items 里，
  // 从列表回算是 0，会把「住宿」显示成 ¥0（总额里其实已含房费）。
  const pricing = result.pricingSummary;
  if (pricing?.breakdown) {
    hotel = pricing.breakdown.hotel;
    tickets = pricing.breakdown.tickets;
  } else {
    let hotelSeen = false;
    for (const day of result.days) {
      for (const item of day.items) {
        const quote = item.priceQuote;
        if (!quote) continue;
        if (item.type === "hotel") {
          if (!hotelSeen) {
            hotel += quote.finalPrice * nights;
            hotelSeen = true;
          }
        } else if (item.type === "attraction") {
          tickets += quote.finalPrice;
        }
      }
    }
  }
  const total = pricing?.totalFinal ?? hotel + tickets;
  const transport = pricing?.transport;
  return {
    currency: pricing?.currency ?? "CNY",
    total,
    original: pricing?.totalOriginal ?? total,
    discount: pricing?.totalDiscount ?? 0,
    items: [
      transport
        ? {
            key: "transport",
            label: transport.label,
            amount: transport.amount,
            note: transport.note,
          }
        : {
            key: "transport",
            label: "交通",
            amount: null,
            note: session.origin
              ? "已按出发地查询，暂未取到实时票价，按实际购票计算"
              : "未提供出发地，往返大交通未计入；补充出发地可接实时票价",
          },
      { key: "hotel", label: "住宿", amount: hotel, note: `${nights} 晚 · 实时房价` },
      { key: "ticket", label: "门票", amount: tickets, note: "实时票价" },
    ],
    pricingMode: pricing?.pricingMode ?? "estimated",
    warnings: pricing?.warnings ?? [],
    ...(pricing?.pendingItems ? { pendingItems: pricing.pendingItems } : {}),
  };
}

/** ISO 时刻 → HH:mm（方案卡只展示钟点）。 */
function clockOf(iso?: string): string {
  if (!iso) return "";
  const m = /T(\d{2}:\d{2})/.exec(iso);
  return m ? m[1]! : iso;
}

function buildVerification(result: PlanningResult): PlanSessionVerification | undefined {
  const v = result.verification;
  if (!v) return undefined;
  return {
    summary: v.summary,
    checkedAt: v.checkedAt,
    issues: v.issues.map((i) => ({
      level: i.level,
      kind: i.kind,
      day: i.day,
      stop: i.stop,
      name: i.name,
      message: i.message,
      ...(i.suggestion ? { suggestion: i.suggestion } : {}),
    })),
  };
}

/** 逐日方案：时间、两站间交通、停留时长、开放/预约、以及该站核实问题。 */
function buildDraftDays(result: PlanningResult): PlanSessionDraftDay[] {
  const issues = result.verification?.issues ?? [];
  return result.days.map((day, dayIdx) => {
    const items: PlanSessionDraftStop[] = day.items.map((it, stopIdx) => {
      const booking: string[] = [];
      if (it.bookingNote) booking.push(it.bookingNote);
      if (it.type === "attraction") {
        const rule = findReservationRule(it.name, it.openingHours);
        if (rule && rule.required !== "no" && !booking.includes(rule.advice)) {
          booking.push(rule.advice);
        }
      }
      const stopIssues = issues
        .filter((x) => x.day === dayIdx && x.stop === stopIdx)
        .map((x) => (x.suggestion ? `${x.message}（${x.suggestion}）` : x.message));
      const openingHours =
        it.openingHours && !/以现场公示为准/.test(it.openingHours)
          ? it.openingHours
          : undefined;
      return {
        time: clockOf(it.startTime),
        ...(it.endTime ? { endTime: clockOf(it.endTime) } : {}),
        name: it.name,
        type: it.type,
        ...(it.transportFromPrev ? { leg: it.transportFromPrev } : {}),
        ...(it.visitDuration ? { visitDuration: it.visitDuration } : {}),
        ...(openingHours ? { openingHours } : {}),
        ...(booking.length > 0 ? { booking: booking.join("；") } : {}),
        ...(it.priceInfo ? { price: it.priceInfo } : {}),
        ...(stopIssues.length > 0 ? { issues: stopIssues } : {}),
      };
    });
    const travelMin = day.items.reduce(
      (sum, it) => sum + (it.transportFromPrev?.durationMin ?? 0),
      0,
    );
    return {
      label: `Day ${dayIdx + 1}`,
      stops: day.items.slice(0, 6).map((it) => it.name).join(" → ") || "当日暂无安排",
      ...(day.date ? { date: day.date } : {}),
      ...(day.theme ? { theme: day.theme } : {}),
      travelMin,
      items,
    };
  });
}

/** 真实生成：复用 PlanningService 主链路 + travelPlanStore 落盘 */
async function generateDraft(
  session: PlanSession,
  service: PlanningService,
): Promise<{ draft: PlanSessionDraft; budget: PlanSessionBudget }> {
  const wish = mergedWishlists(session);
  const input = composePlanningInput(session);
  // 同行人既决定默认节奏（planning-service 的 paceForParty），也决定住宿/餐饮取向；
  // 原文里说过就结构化传下去，避免只靠 input 正则二次解析。
  const party = extractParty(input);
  // 本用户全部行程已用过的封面：订一次规划就换一张没出现过的卡面图
  const avoidCoverUrls = session.actorId
    ? travelPlanStore.listCoverImages(session.actorId)
    : [];
  const result = await service.generateItinerary({
    actorId: session.actorId,
    input,
    destination: session.destination,
    days: effectiveDays(session) ?? undefined,
    preferences: preferencesOf(session),
    ...(avoidCoverUrls.length > 0 ? { avoidCoverUrls } : {}),
    // 结构化槽位：勾选 + 自选补充都真正进入规划（wishlist 会定向补搜并置顶）
    ...(wish.view.length ? { wishlist: wish.view } : {}),
    ...(wish.stay.length ? { stayWishlist: wish.stay } : {}),
    ...(party ? { party } : {}),
    ...(session.origin ? { origin: session.origin } : {}),
    ...(session.origin && session.originSource === "located" && session.locatedOrigin
      ? { originRegion: session.locatedOrigin.region || undefined, originSource: "located" as const }
      : {}),
    ...(session.startDate ? { startDate: session.startDate } : {}),
    // 用户先答过往返/单程：预算的大交通按同一口径查（往返=返程日总价）。
    ...(session.roundTrip != null ? { roundTrip: session.roundTrip } : {}),
  });
  const planId = String(result.id ?? "");
  if (planId) {
    travelPlanStore.save({
      planId,
      actorId: session.actorId,
      dataQuality: typeof result.dataQuality === "string" ? result.dataQuality : "real",
      destination: result.destination,
      title: result.title,
      startDate: result.startDate ?? "",
      endDate: result.endDate ?? "",
      center: result.center,
      requestInput: session.originalMessage,
      preferences: preferencesOf(session),
      intro: result.travelInfo?.intro,
      packing: result.travelInfo?.packing,
      weather: result.weather,
      coverImage: result.coverImage,
      pois: result.pois.map((p) => ({
        id: p.id,
        name: p.name,
        type: p.type,
        latitude: p.latitude,
        longitude: p.longitude,
        address: p.address,
        rating: p.rating,
      })),
      totalCost: result.pricingSummary?.totalFinal,
      ...(result.verification ? { verification: result.verification } : {}),
      ...(result.wishlistMissed?.length ? { wishlistMissed: result.wishlistMissed } : {}),
      slots: {
        ...(session.origin ? { origin: session.origin } : {}),
        ...(session.originSource === "located" && session.origin ? { sources: { origin: "located" } } : {}),
        ...(session.startDate ? { startDate: session.startDate } : {}),
        ...(party ? { party } : {}),
        ...(result.preferences?.diningStyle
          ? { diningStyle: result.preferences.diningStyle }
          : {}),
        ...(result.preferences?.hotelFocus
          ? { hotelFocus: result.preferences.hotelFocus }
          : {}),
        ...(result.preferences?.hotelFocusRef
          ? { hotelFocusRef: result.preferences.hotelFocusRef }
          : {}),
        ...(wish.view.length ? { wishlist: wish.view } : {}),
      },
      days: result.days.map((day) => ({
        date: day.date ?? "",
        items: day.items.map((item) => ({
          itemId: item.itemId,
          poiId: item.poiId,
          type: item.type,
          name: item.name,
          startTime: item.startTime ?? item.name,
          endTime: item.endTime,
          latitude: item.latitude,
          longitude: item.longitude,
          address: item.address ?? "",
          phone: item.phone,
          rating: item.rating,
          openingHours: item.openingHours,
          tags: item.tags,
          priceInfo: item.priceInfo ?? "",
          description: item.description ?? "",
          bookingNote: item.bookingNote,
          why: item.why,
          photoTip: item.photoTip,
          pitfall: item.pitfall,
          tips: item.tips,
          images: item.images,
          splatUrl: item.splatUrl,
          transportFromPrev: item.transportFromPrev,
          visitDuration: item.visitDuration,
        })),
      })),
    });
  }
  const verification = buildVerification(result);
  const draft: PlanSessionDraft = {
    planId,
    title: result.title || `${result.destination}行程`,
    destination: result.destination,
    startDate: result.startDate ?? "",
    endDate: result.endDate ?? "",
    days: buildDraftDays(result),
    ...(result.pricingSummary?.totalFinal != null
      ? { totalCost: result.pricingSummary.totalFinal }
      : {}),
    ...(verification ? { verification } : {}),
    ...(result.wishlistMissed?.length ? { wishlistMissed: result.wishlistMissed } : {}),
  };
  const budget = buildBudget(result, session);
  session.draft = draft;
  session.budget = budget;
  session.budgetApproved = false;
  return { draft, budget };
}

// ======================== 路由注册 ========================

const startSchema = z.object({
  message: z.string().min(1).max(600),
  /** 路由（2026-12-13）：ai=一次 ai-search 成稿；guide=原来的筛选卡流程。缺省 ai。 */
  route: z.enum(["ai", "guide"]).optional(),
});

const messageTurnSchema = z.object({
  message: z.string().min(1).max(600),
});

const choiceTurnSchema = z.object({
  cardId: z.string().min(1).max(40),
  values: z.array(z.string().min(1).max(30)).max(8),
  note: z.string().max(80).optional(),
});

// 2026-11-07 食物改为用户自行决定，不进规划：不再接收 food；旧客户端多传的
// food 由 zod 默认剥掉（不是 strict，静默忽略，不报错）。
const guideSelectSchema = z.object({
  view: z.array(z.string().min(1).max(40)).max(20).optional(),
  stay: z.array(z.string().min(1).max(40)).max(20).optional(),
  /** 「全部交给你」：按推荐度代选 */
  delegate: z.boolean().optional(),
});

/** 筛选后的自选补充：全部字段可空（用户直接跳过也合法）。 */
const extrasSchema = z.object({
  view: z.array(z.string().min(1).max(40)).max(12).optional(),
  stay: z.array(z.string().min(1).max(40)).max(12).optional(),
  note: z.string().max(200).optional(),
});

/** 统一 503：规划服务未装配 */
function requireService(
  deps: { travelPlanningService?: PlanningService },
  reply: FastifyReply,
): boolean {
  if (!deps.travelPlanningService) {
    void reply.code(503).send({ ok: false, error: "规划服务未装配，规划会话不可用" });
    return false;
  }
  return true;
}

/**
 * 请求归属 actor（2026-12-12）：只认请求凭据的裁决结果，不再读 query/body
 * 自报值——规划会话按 actor 分区，冒充别人邮箱即可继续/查看别人的行程规划。
 * 身份不足时写好 401 并返回 null。
 */
function actorIdOf(request: FastifyRequest, reply: FastifyReply): string | null {
  return requireActor(request, reply, { mode: "device" });
}

/** 规划会话摘要（GET /travel/plan-sessions 与资料库聚合共用，口径必须一致）。 */
export type PlanSessionSummary = {
  id: string;
  createdAt: number;
  updatedAt: number;
  destination: string | null;
  days: number | null;
  startDate: string | null;
  endDate: string | null;
  originalMessage: string;
  state: string;
  turnCount: number;
  lastUserMessage: string;
};

/**
 * 本 actor 规划会话摘要列表（按最近更新倒序）。
 * 从 /travel/plan-sessions 处理器抽出：资料库聚合端点复用同一份逻辑，避免两处口径漂移。
 */
export function listPlanSessionSummaries(actorId: string, limit = 30): PlanSessionSummary[] {
  pruneSessions();
  const list: PlanSessionSummary[] = [];
  const actorDir = actorSessionsDir(actorId);
  try {
    if (fs.existsSync(actorDir)) {
      for (const f of fs.readdirSync(actorDir)) {
        if (!f.endsWith(".json")) continue;
        try {
          const parsed = JSON.parse(
            fs.readFileSync(path.join(actorDir, f), "utf8"),
          ) as PlanSession;
          if (!parsed?.id || !Array.isArray(parsed.history)) continue;
          if (actorBucket(parsed.actorId) !== actorBucket(actorId)) continue;
          const lastUser = [...parsed.history].reverse().find((h) => h.role === "user");
          list.push({
            id: parsed.id,
            createdAt: parsed.createdAt,
            updatedAt: parsed.updatedAt,
            destination: parsed.destination ?? null,
            days: effectiveDays(parsed),
            startDate: parsed.startDate ?? null,
            endDate: parsed.endDate ?? null,
            originalMessage: parsed.originalMessage,
            state: sessionStateLabel(parsed),
            turnCount: parsed.history.length,
            lastUserMessage: lastUser?.content ?? parsed.originalMessage,
          });
        } catch {
          // 单个损坏文件跳过，不挡列表
        }
      }
    }
  } catch (err) {
    console.error("[travel-plan-session] list failed:", err);
  }
  list.sort((a, b) => b.updatedAt - a.updatedAt);
  return list.slice(0, Math.min(Math.max(limit, 1), 100));
}

/**
 * 规划会话路由的飞猪缓存作用域（2026-12-13）：对齐聊天链 runWithFlyaiSession 的
 * 口径——「缓存只在当前对话内有效」。规划页的一次「对话」就是一个规划会话（ps_*）。
 *
 * 为什么需要：两层飞猪缓存（flyai-response-cache 的原文缓存、travel-live-pricing
 * 的估价缓存）都只在有会话作用域时生效；规划页走 HTTP 直连，此前从未建立作用域
 * → 缓存整体旁路，同一会话里「筛选卡查过的门票、生成时查过的交通/住宿、每次
 * 重新生成的美食检索」每一步都真打 CLI。实测一次 13 步的规划会话打了 63 次，
 * 其中 31 次是同参数重复。建立作用域后这些直接命中会话内缓存；TTL 到期照样
 * 重新问飞猪（酒店/交通 60s、景点 10 分钟），换个会话必然是最新数据。
 *
 * 用 onRoute 包 handler：AsyncLocalStorage 的上下文只沿同一条异步链传播，
 * 放在 preHandler 钩子里到不了 handler。
 */
export function bindPlanSessionFlyaiScope(app: FastifyInstance): void {
  app.addHook("onRoute", (route) => {
    const routePath = String(route.routePath ?? "");
    if (!routePath.startsWith("/travel/plan-session") || routePath.endsWith("/_meta")) return;
    const handler = route.handler as unknown as (
      this: FastifyInstance,
      request: FastifyRequest,
      reply: FastifyReply,
    ) => unknown;
    const scoped = function (this: FastifyInstance, request: FastifyRequest, reply: FastifyReply) {
      const sessionId = (request.params as { id?: string } | undefined)?.id;
      // 发起会话时还没有会话 id：用只活在本请求内的临时作用域
      const scope = sessionId ? `plan:${sessionId}` : `plan:new:${request.id}`;
      return runWithFlyaiSession(scope, () => handler.call(this, request, reply));
    };
    route.handler = scoped as unknown as typeof route.handler;
  });
}

/**
 * 规划会话路由域（v3 旅游界面规划流专用）：
 *   POST /travel/plan-session           {message} 一句话发起
 *   POST /travel/plan-session/:id/turn  {message} 继续说 / {cardId,values,note} 点选回传
 *   POST /travel/plan-session/:id/guide {view?,stay?,delegate?} 提交筛选卡勾选
 *   POST /travel/plan-session/:id/generate   真实生成（10~120s，客户端显示 typing）
 *   GET   /travel/plan-sessions        历史会话列表（规划界面的历史对话入口）
 *   GET   /travel/plan-session/:id      会话状态 + history（刷新恢复 / 继续上次规划）
 */
export function registerTravelPlanSessionRoutes(
  app: FastifyInstance,
  deps: { travelPlanningService?: PlanningService; locationCoordinator?: LocationCoordinator },
): void {
  // 飞猪缓存作用域先于路由注册：onRoute 只包得到之后注册的路由
  bindPlanSessionFlyaiScope(app);
  // 回填/主动定位需要 coordinator（runTurn 等深处拿不到 deps），注册期绑定一次
  bindPlanSessionLocationCoordinator(deps.locationCoordinator ?? null);
  app.get("/travel/plan-session/_meta", async () => ({
    domain: "travel-plan-session",
    endpoints: [
      "POST   /travel/plan-session            {message} 一句话发起规划会话",
      "POST   /travel/plan-session/:id/turn   {message} 或 {cardId,values,note?} 追加一轮（每轮至多一张问题卡，题目与选项由 LLM 编排器生成）",
      "POST   /travel/plan-session/:id/guide  {view?,stay?,delegate?} 提交筛选卡勾选（景点→住宿两段依次勾选）",
      "POST   /travel/plan-session/:id/extras {view?,stay?,note?} 提交筛选后的自选补充（可空）",
      "POST   /travel/plan-session/:id/generate   信息齐后真实生成并返回预算明细（待确认）",
      "POST   /travel/plan-session/:id/approve    用户确认预算后下发最终草案",
      "GET    /travel/plan-session/:id        会话状态 + history + dossier + resumeCard（刷新恢复 / 继续上次规划；限本 actor）",
      "GET    /travel/plan-sessions?userId=&limit=30  本 actor 历史规划会话列表（按最近更新排序）",
    ],
    note: "会话按 actor 分区落盘 data/travel-plan-sessions/<actorKey>/{id}.json：内存 2h 清出可恢复，磁盘 30 天过期；列表与续聊只限本 actor，跨 actor 会话 id 一律 404。两条路由并存（2026-12-14）：POST /travel/plan-session 可带 route=ai（默认，用户原话直连一次飞猪 ai-search，Markdown 原文直接出正文，不追问、不出卡）或 route=guide（原来的图文筛选卡 → 交通卡 → 住宿卡 → 生成，旅游卡片只在这条路由上产生），也可用环境变量 TRAVEL_PLAN_ROUTE 定默认；筛选卡/交通卡/住宿卡与 /guide、/generate 全部保留",
  }));

  // 历史规划会话列表（旅游界面「规划」tab 的历史对话入口）：只列本 actor 目录
  app.get("/travel/plan-sessions", async (request, reply) => {
    const query = (request.query ?? {}) as { limit?: string };
    const actorId = actorIdOf(request, reply);
    if (!actorId) return;
    const limit = Math.min(Math.max(Number(query.limit) || 30, 1), 100);
    return { ok: true, sessions: listPlanSessionSummaries(actorId, limit) };
  });

  // 一句话发起
  app.post("/travel/plan-session", async (request, reply) => {
    if (!requireService(deps, reply)) return;
    const body = startSchema.safeParse(request.body);
    if (!body.success) {
      return reply.code(400).send({ ok: false, error: body.error.flatten() });
    }
    pruneSessions();
    const actorId = actorIdOf(request, reply);
    if (!actorId) return;
    const message = body.data.message.trim();
    // 出发地被动兜底：只读本 actor 的最近定位缓存（getLastKnown），逆地理出城市
    // 存会话——编排器与回填据此用定位出发地，不再反问「从哪个城市出发」。
    // 只读本 actor 缓存，绝不跨 actor、也绝不在创建时向客户端要 GPS。
    let locatedOrigin: PlanSession["locatedOrigin"];
    if (deps.locationCoordinator) {
      const latest = deps.locationCoordinator.getLastKnown(actorId);
      if (latest) {
        const resolved = await resolveOriginFromLocation(latest).catch(() => null);
        if (resolved) {
          locatedOrigin = { ...resolved, locatedAt: Date.now() - latest.ageMs };
          console.log(
            `[travel-plan-session] 出发地按定位兜底：${resolved.city}（${resolved.region || "未知省份"}，` +
              `定位于 ${Math.round(latest.ageMs / 60_000)} 分钟前）`,
          );
        }
      }
    }
    const session: PlanSession = {
      id: newSessionId(),
      actorId,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      originalMessage: message,
      answers: [],
      history: [{ role: "user", content: message }],
      ready: false,
      questionTurns: 0,
      draft: null,
      budgetApproved: false,
      guideSent: false,
      ...(body.data.route ? { route: body.data.route } : {}),
      ...(locatedOrigin ? { locatedOrigin } : {}),
    };
    sessions.set(session.id, session);
    // 发起即落盘：哪怕首轮编排失败/进程中断，会话也已留痕可恢复
    saveSession(session);
    const turn = await runTurn(session, deps.travelPlanningService);
    session.updatedAt = Date.now();
    saveSession(session);
    return turn;
  });

  // 继续对话 / 点选回传
  app.post<{ Params: { id: string } }>("/travel/plan-session/:id/turn", async (request, reply) => {
    if (!requireService(deps, reply)) return;
    const __actor = actorIdOf(request, reply);
    if (!__actor) return;
    const session = getSession(__actor, request.params.id);
    if (!session) {
      return reply.code(404).send({ ok: false, error: "会话不存在或已过期，请重新发起" });
    }
    session.updatedAt = Date.now();

    const asChoice = choiceTurnSchema.safeParse(request.body);
    if (asChoice.success) {
      const { cardId, values, note } = asChoice.data;

      // 交通卡点选 → 记账 + 拉住宿候选 → 住宿选择卡（2026-12-12 定稿顺序）。
      if (cardId === "transport_pick") {
        const turn = await transportPickTurn(session, values);
        session.updatedAt = Date.now();
        saveSession(session);
        return turn;
      }
      // 住宿卡点选 / 跳过 → 记账 + 放行生成（客户端拿到 state=ready 自动 generate）。
      if (cardId === "hotel_pick" || cardId === "hotel_skip") {
        const turn = await hotelPickTurn(session, cardId, values, note);
        session.updatedAt = Date.now();
        saveSession(session);
        return turn;
      }

      recordChoiceAnswer(session, cardId, values, note);
      const turn = await runTurn(session, deps.travelPlanningService);
      session.updatedAt = Date.now();
      saveSession(session);
      return turn;
    }

    const asMessage = messageTurnSchema.safeParse(request.body);
    if (asMessage.success) {
      const message = asMessage.data.message.trim();
      session.history.push({ role: "user", content: message.slice(0, 600) });
      // 补充阶段只有「就这样/没有了」类跳过短语走快捷收尾；其余消息一律
      // 先过编排器（大脑）——可能是换目的地/改需求，直接吞进心愿清单会把
      // 「帮我规划去厦门」变成旧目的地贵阳的心愿备注（2026-12-10 事故）。
      // runTurn 里目的地变化会自动作废旧候选、重开筛选。
      if (session.awaitingExtras) {
        const skip = /^(没有|没了|不用|不补|就这样|直接|开始|算吧|可以了|没有其他)/.test(message);
        if (skip) {
          session.awaitingExtras = false;
          session.ready = true;
          const say = "好，就按勾选的来，我先算一版实时预算。";
          session.history.push({ role: "assistant", content: say });
          session.updatedAt = Date.now();
          saveSession(session);
          return {
            ok: true,
            sessionId: session.id,
            state: "ready",
            say,
            cards: [] as PlanSessionCard[],
            draft: null,
            budget: null,
            dossier: buildDossier(session, "ready"),
          } satisfies PlanSessionTurn;
        }
      }
      const turn = await runTurn(session, deps.travelPlanningService, message);
      session.updatedAt = Date.now();
      saveSession(session);
      return turn;
    }
    return reply.code(400).send({ ok: false, error: "body 需为 {message} 或 {cardId,values,note?}" });
  });

  // 筛选卡确认（分段）：每段勾选当即记账，最后一段勾完才进入补心愿。
  app.post<{ Params: { id: string } }>(
    "/travel/plan-session/:id/guide",
    async (request, reply) => {
      const __actor = actorIdOf(request, reply);
      if (!__actor) return;
      const session = getSession(__actor, request.params.id);
      if (!session) {
        return reply.code(404).send({ ok: false, error: "会话不存在或已过期，请重新发起" });
      }
      const body = guideSelectSchema.safeParse(request.body);
      if (!body.success) {
        return reply.code(400).send({ ok: false, error: body.error.flatten() });
      }
      if (!session.guide) {
        return reply.code(409).send({ ok: false, error: "候选已失效，请重新发起规划" });
      }
      const stage = pendingGuideStage(session);
      if (!stage) {
        return reply.code(409).send({ ok: false, error: "筛选已完成，继续后面的步骤即可" });
      }
      session.updatedAt = Date.now();
      const allowed = (key: "view" | "stay"): Set<string> =>
        new Set(session.guide!.cats.find((c) => c.key === key)?.items.map((i) => i.name) ?? []);
      const pick = (key: "view" | "stay", list?: string[]): string[] =>
        (list ?? []).filter((n) => allowed(key).has(n)).slice(0, 20);
      const merged = (): { view: string[]; stay: string[] } => ({
        view: session.guideSelections?.view ?? [],
        stay: session.guideSelections?.stay ?? [],
      });

      if (body.data.delegate) {
        // 「全部交给你」：剩余各段按推荐序代选（景点3/住宿2），直接进补心愿。
        const topN: Record<"view" | "stay", number> = { view: 3, stay: 2 };
        const selections = merged();
        // 按候选里实际存在的段代选（含「靠海/泳池」诉求才出现的住宿段），
        // 不能只遍历 GUIDE_ORDER=["view"]，否则住宿段永远空着。
        for (const cat of session.guide.cats) {
          const key = cat.key;
          if (selections[key].length > 0) continue;
          if (cat.items.length > 0) {
            selections[key] = cat.items.slice(0, topN[key]).map((i) => i.name);
          }
        }
        return await finalizeGuideTurn(session, selections, true);
      }

      const picks = pick(stage, body.data[stage]);
      if (picks.length === 0) {
        return reply
          .code(400)
          .send({ ok: false, error: `至少勾选一处${GUIDE_SHORT_LABELS[stage]}，或选择「全部交给你」` });
      }
      session.guideSelections = { ...merged(), [stage]: picks };
      session.history.push({
        role: "user",
        content: `（筛选·${GUIDE_SHORT_LABELS[stage]}）${picks.join("、")}`,
      });
      const next = pendingGuideStage(session);
      if (next) {
        const pickedSay = picks.slice(0, 6).join("、");
        const say = `${GUIDE_SHORT_LABELS[stage]}就按这几处：${pickedSay}。${GUIDE_STAGE_INVITE[next]}`;
        session.history.push({ role: "assistant", content: say });
        saveSession(session);
        return {
          ok: true,
          sessionId: session.id,
          state: "guide_ready",
          say,
          cards: [guideCardForStage(session, next)!],
          draft: null,
          budget: null,
          dossier: buildDossier(session, "guide_ready"),
        } satisfies PlanSessionTurn;
      }
      return await finalizeGuideTurn(session, session.guideSelections!, true);
    },
  );

  /**
   * 筛选后的自选补充：{view?,stay?,note?}，全部可空。
   * 名字并入心愿清单，note 进入规划输入（可由 extractPreferences 识别附近/落位等诉求）。
   */
  app.post<{ Params: { id: string } }>(
    "/travel/plan-session/:id/extras",
    async (request, reply) => {
      const __actor = actorIdOf(request, reply);
      if (!__actor) return;
      const session = getSession(__actor, request.params.id);
      if (!session) {
        return reply.code(404).send({ ok: false, error: "会话不存在或已过期，请重新发起" });
      }
      if (!session.guideSelections) {
        return reply
          .code(409)
          .send({ ok: false, error: "还没完成筛选，先勾选必玩/住宿" });
      }
      const body = extrasSchema.safeParse(request.body);
      if (!body.success) {
        return reply.code(400).send({ ok: false, error: body.error.flatten() });
      }
      session.updatedAt = Date.now();
      const note = body.data.note?.trim() ?? "";
      const added = recordExtras(session, {
        view: body.data.view,
        stay: body.data.stay,
        note: note || undefined,
      });
      session.awaitingExtras = false;
      session.ready = true;
      if (added.length > 0 || note) {
        session.history.push({
          role: "user",
          content: `（补充心愿）${[...added, note].filter(Boolean).join("；")}`.slice(0, 200),
        });
      }
      const say =
        added.length > 0
          ? `加上 ${added.slice(0, 6).join("、")}，我去核实时价、排行程和预算。`
          : note
            ? "记下了，我按这个偏好去排，先算一版实时预算。"
            : "好，就按勾选的来，我先算一版实时预算。";
      session.history.push({ role: "assistant", content: say });
      saveSession(session);
      return {
        ok: true,
        sessionId: session.id,
        state: "ready",
        say,
        cards: [] as PlanSessionCard[],
        draft: null,
        budget: null,
        dossier: buildDossier(session, "ready"),
      } satisfies PlanSessionTurn;
    },
  );

  // 真实生成（与聊天 travel.plan-itinerary 同一引擎与冷层）。
  // 2026-12-12 定稿：预算确认卡删除——直接下发最终方案，交通阶段同轮接续。
  app.post<{ Params: { id: string } }>("/travel/plan-session/:id/generate", async (request, reply) => {
    if (!requireService(deps, reply)) return;
    const __actor = actorIdOf(request, reply);
    if (!__actor) return;
    const session = getSession(__actor, request.params.id);
    if (!session) {
      return reply.code(404).send({ ok: false, error: "会话不存在或已过期，请重新发起" });
    }
    session.updatedAt = Date.now();
    if (!session.destination) {
      return reply.code(400).send({ ok: false, error: "还没确定目的地，先告诉我想去哪儿" });
    }
    try {
      // 美食推荐只依赖目的地，和行程生成互不依赖：先发出去，行程出来后再收。
      // 原先排在生成之后串行等，那 7 次查询白拖十几秒（调用数不变）。
      const foodPicks = lookupFlyaiFoodPicks(session.destination ?? "").catch(() => []);
      const { budget, draft } = await generateDraft(session, deps.travelPlanningService!);
      session.updatedAt = Date.now();
      saveSession(session);
      const total = budget.total > 0 ? `¥${budget.total.toLocaleString("zh-CN")}` : "待核价";
      const transportItem = budget.items.find((i) => i.key === "transport");
      const transportAmount = transportItem?.amount;
      // 无直飞按枢纽转机计价时，say 里直接点明（「经贵阳转机」），明细在行程卡。
      // 往返查询无票源、按去程单程计到的价，标签带「单程」——摘要同样不能说成往返。
      const transportLabel = transportItem?.label ?? "";
      const viaHub = transportAmount ? /（经(.+?)）/.exec(transportLabel)?.[1] : undefined;
      const transportNote = transportAmount
        ? `含${/单程/.test(transportLabel) ? "单程" : "往返"}大交通${viaHub ? `（经${viaHub}转机）` : ""}`
        : "大交通未含";
      const pendingNote = budget.pendingItems ? `，${budget.pendingItems} 项待核价未计入` : "";
      const verifyNote = draft.verification?.summary
        ? `；${draft.verification.summary}已列进最终方案`
        : "";
      // 行程卡之前先推文本版规划（老口径 2026-10-25，复用聊天链路同一投影函数）；
      // 美食推荐并入文本（2026-12-12 复核定稿，不再在景点卡轮插入）。
      const story = buildTravelStoryText(draft as unknown as Record<string, unknown>);
      let foodLine = "";
      // 失败已在发起处兜成空数组：美食查询失败不挡主链路
      const picks = await foodPicks;
      if (picks.length > 0) {
        foodLine = `**吃的推荐**：${picks
          .slice(0, 3)
          .map((p) => p.name)
          .join("、")}——都不占行程，想去随时说，我帮你导航。`;
      }
      const planText = [story, foodLine]
        .filter((s) => s.trim().length > 0)
        .join("\n\n");
      const baseSay = planText
        ? `方案出好了：住宿/门票${transportAmount ? "/交通" : ""}合计约 ${total}（${transportNote}${pendingNote}）${verifyNote}。\n\n${planText}`
        : `方案出好了：住宿/门票${transportAmount ? "/交通" : ""}合计约 ${total}（${transportNote}${pendingNote}）${verifyNote}，逐日明细都在行程卡里。`;
      return await planFinishTurn(session, baseSay);
    } catch (err) {
      return reply.code(502).send({
        ok: false,
        error: err instanceof Error ? err.message : "生成失败，请稍后重试",
        hint: "生成失败不产出估算行程（真实数据保证），可稍后重试或调整需求",
      });
    }
  });

  // 预算确认（兼容入口）：2026-12-12 起预算卡删除，generate 已直接出方案；
  // 旧会话恢复在 budget_ready 时仍可走这里，逻辑与 planFinishTurn 同一口径。
  app.post<{ Params: { id: string } }>("/travel/plan-session/:id/approve", async (request, reply) => {
    const __actor = actorIdOf(request, reply);
    if (!__actor) return;
    const session = getSession(__actor, request.params.id);
    if (!session) {
      return reply.code(404).send({ ok: false, error: "会话不存在或已过期，请重新发起" });
    }
    session.updatedAt = Date.now();
    if (!session.draft || !session.budget) {
      return reply.code(400).send({ ok: false, error: "预算还没算好，先完成信息对齐" });
    }
    // 文本版规划与 generate 同一口径（复用聊天链路投影函数）。
    const story = buildTravelStoryText(session.draft as unknown as Record<string, unknown>);
    return await planFinishTurn(
      session,
      story
        ? `方案出好了。先给你文字版：\n\n${story}`
        : "方案出好了：每站的时刻、两站间距离、开放与预约提醒都写在卡片里。",
    );
  });

  // 会话状态（客户端刷新恢复 / 继续上次规划）：带 history 让客户端重建对话流，
  // dossier 整份快照、resumeCard 是当前挂起卡（choice 卡选项不落盘、重建不了时为 null）
  app.get<{ Params: { id: string } }>("/travel/plan-session/:id", async (request, reply) => {
    const __actor = actorIdOf(request, reply);
    if (!__actor) return;
    const session = getSession(__actor, request.params.id);
    if (!session) {
      return reply.code(404).send({ ok: false, error: "会话不存在或已过期" });
    }
    const state = sessionStateLabel(session);
    return {
      ok: true,
      sessionId: session.id,
      state,
      destination: session.destination ?? null,
      origin: session.origin ?? null,
      days: effectiveDays(session),
      answers: session.answers,
      guideSelections: session.guideSelections ?? null,
      extras: session.extras ?? null,
      draft: session.draft,
      budget: session.budget ?? null,
      history: session.history,
      dossier: buildDossier(session, state),
      resumeCard: resumeCardFor(session),
    };
  });
}
