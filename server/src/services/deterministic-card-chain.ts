/**
 * done 阶段确定性附卡入口（决策层之上的薄壳）。
 *
 * 卡的取舍与顺序由 `render/decide.ts` 统一决定（媒体 → 行程/简报 → 天气 →
 * 注册业务卡 → 视频 → 搜索兜底）。本文件只负责把 handler 的分散回执归一成
 * 统一效果列表，再交给决策层；不再内联「先到先得 / break / 让位」。
 */

import { containsTravelItineraryCard } from "./tool-result-processor.js";
import { isTravelPlanTool } from "./travel-plan-tool-match.js";
import {
  collectCardPayloads,
  effectStatusOf,
  renderTurn,
} from "../render/index.js";
import type { TurnEffect } from "../render/types.js";
import { travelPlanStore } from "../skills/travel-planning/travel-plan-store.js";
import type { StoredTravelPlan } from "../skills/travel-planning/travel-plan-store.js";
import {
  buildBriefCardPayload,
  briefFromStoredPlan,
} from "../skills/travel-planning/travel-brief.js";

/** 一次真实工具执行的回执（来自 onExternalToolExecuted 或直跑 toolResult）。 */
export interface ExecutedToolReceipt {
  toolName: string;
  result: Record<string, unknown>;
}

/** 行程回执裁决产物：toolName/result 成对，拿不到行程时均为 undefined。 */
export interface TravelReceiptResolution {
  toolName?: "travel.plan-itinerary";
  result?: Record<string, unknown>;
}

const DEFAULT_TRAVEL_FALLBACK_WINDOW_MS = 60 * 1000;

/**
 * done 阶段行程回执裁决（单一事实源）：WS 对话路径与任务面收尾共用。
 *
 * 行程卡是确定性附卡（不依赖 LLM 转发），但「拿到行程原始数据」的链路有
 * 多条且都会漏拍：直跑回执挂在 reply.toolName，tool-loop 执行靠
 * onToolExecuted 捕获，而缓存重放 / 升级段边缘 / 旧构建 hook 断线时捕获
 * 会是空的——此前任务面收尾没有兜底，卡片就永远附不上（漏卡根因）。
 * 这里按优先级统一裁决：
 *   1. 本轮真实执行回执（直跑 toolResult 或 onToolExecuted 捕获，等价）；
 *      回执是瘦身摘要也直接放行——attachTravelItineraryCard 内部会按
 *      planId 从冷层补全量 days；
 *   2. 捕获为空 → 冷层近窗回捞兜底：只认窗口内新生成的行程，
 *      正文/目标点名目的地优先，否则取最新一份（规划轮正文可能不含
 *      目的地全名）。窗口默认 60s，任务面可放宽（执行可能排队）。
 */
export function resolveTravelReceipt(input: {
  /** 本轮所属用户：冷层回捞只在本 actor 的行程里找（无身份不回捞） */
  actorId: string;
  replyToolName?: string;
  replyToolResult?: Record<string, unknown>;
  executedReceipt?: Record<string, unknown>;
  goal?: string;
  finalText?: string;
  fallbackWindowMs?: number;
  nowMs?: number;
}): TravelReceiptResolution {
  const now = input.nowMs ?? Date.now();

  // 1. 本轮真实执行回执优先
  const executed =
    input.executedReceipt ??
    (isTravelPlanTool(input.replyToolName, input.replyToolResult)
      ? input.replyToolResult
      : undefined);
  if (executed && typeof executed === "object") {
    // 本轮确实尝试过规划：成功才附卡，失败不回捞旧行程误挂到失败轮
    if (typeof executed.ok !== "boolean" || executed.ok) {
      return { toolName: "travel.plan-itinerary", result: executed };
    }
    return {};
  }

  // 2. 冷层近窗回捞（捕获漏拍兜底）
  const window = input.fallbackWindowMs ?? DEFAULT_TRAVEL_FALLBACK_WINDOW_MS;
  if (!input.actorId) return {};
  const candidates = travelPlanStore
    .listSummariesForActor(input.actorId, 5)
    .filter((s) => now - s.createdAt < window);
  if (candidates.length === 0) return {};
  const haystack = `${input.goal ?? ""}\n${input.finalText ?? ""}`;
  const picked =
    candidates.find(
      (s) => s.destination && haystack.includes(s.destination),
    ) ?? candidates[0];
  const plan = travelPlanStore.getForActor(input.actorId, picked.planId);
  if (!plan || plan.days.length === 0) return {};
  return {
    toolName: "travel.plan-itinerary",
    result: plan as unknown as Record<string, unknown>,
  };
}

/* ────────────────────────────────────────────────────────────
 * 手写行程检测（2026-10-08 确定性兜底）
 *
 * 失败模式（travel-plans 落盘自 9/28 零新增实证）：模型把完整行程手写成
 * markdown 表格/多方案清单，全程不调 travel.plan-itinerary → 行程卡整轮缺席，
 * 手机/桌面的行程卡点击界面形同虚设。检测走「领域词 × 结构特征」双闸：
 *   - 领域词（景点/门票/景区/攻略…）先行：排除日常日程表（会议/提醒带时间）
 *     的误触发——「明天的行程 09:00 开会」这类回复不该补跑旅游规划；
 *   - 结构特征（时间格 ≥4 / 多方案标题 / 多天标题）：只有真的写了行程表
 *     才命中，泛泛聊旅游不触发。
 * 误触发代价 = 多跑一次 10~30s 规划 + 多挂一张行程卡；漏触发代价 = 卡片缺席。
 * 结构特征保证误触发率极低，宁挂勿漏。
 * ──────────────────────────────────────────────────────────── */

const ITINERARY_TIME_CELL_RE = /\b\d{1,2}[:：]\d{2}\b/g;
const STRONG_TRAVEL_TOPIC_RE =
  /景点|景区|门票|游玩|旅游|攻略|自由行|民宿|青旅|骑行|漂流|徒步|登高|古城|古镇|温泉|滑雪|出海|夜景|小吃|美食街/;
const PLAN_OPTION_HEADING_RE = /方案\s*[A-Za-z0-9一二三四五六]/g;
const DAY_HEADING_RE = /Day\s*\d|第[一二三四五六七\d]+天/gi;

/** 回复是否为「模型手写的完整行程」（应附行程卡但没调规划工具）。 */
export function looksLikeHandwrittenItinerary(text: string): boolean {
  const t = text ?? "";
  if (!STRONG_TRAVEL_TOPIC_RE.test(t)) return false;
  const timeCells = t.match(ITINERARY_TIME_CELL_RE)?.length ?? 0;
  if (timeCells >= 4) return true;
  const planHeadings = t.match(PLAN_OPTION_HEADING_RE)?.length ?? 0;
  if (planHeadings >= 2) return true;
  const dayHeadings = t.match(DAY_HEADING_RE)?.length ?? 0;
  return dayHeadings >= 2;
}

/** 从用户原话 + 手写行程文本里嗅探天数（补跑入参用，best-effort：说不清就缺省）。 */
export function sniffItineraryDays(texts: ReadonlyArray<string>): number | undefined {
  const joined = texts.join("\n");
  if (/两日|两天|2天/.test(joined)) return 2;
  if (/三日|三天|3天/.test(joined)) return 3;
  if (/一日|一天|1天/.test(joined)) return 1;
  return undefined;
}

/**
 * 行程卡缺席自检判据（2026-10-12 贵阳轮「行程卡整轮缺席」埋点，纯函数便于回归）。
 *
 * 症状：行程规划轮结束时正文里**没有** travel_itinerary 卡——用户诉求未兑现，
 * 且下游出口闸会把该轮判成「工具全败」，模型于是手写逐日行程直穿气泡（无卡、
 * 裸 markdown）。事故形态：回执被 30s 预算击杀（ok=false）→ resolveTravelReceipt
 * 返回 {} → 无卡。
 *
 * 判据分两档，**硬档锚在确定性事实上**——不能只靠 LLM 的 travel_query（该字段
 * 来自路由模型，可能缺省/抖动；且事故里路由是成功的，与回执被杀无因果，单点
 * 兜底会漏报）：
 *   - "hard"：本轮真跑过规划工具 或 拿到过行程回执，却无卡 → 必然是 bug。
 *   - "soft"：路由判为行程轮 且 正文是一段手写行程 → 高置信嫌疑（事故原形态）。
 *   - null：有卡，或既没规划迹象也没手写行程（正常闲聊/引用旧方案）。
 *
 * @returns 命中档位；未命中返回 null。
 */
export function classifyTravelCardMissing(input: {
  finalText: string;
  /** 本轮真执行过 travel.plan-itinerary（含确定性预执行，无论成败）。 */
  travelPlanningAttempted: boolean;
  /** 本轮拿到过行程回执（travelReceiptResolution.toolName 非空）。 */
  travelReceiptPresent: boolean;
  /** 路由理解：是否行程轮（LLM 字段，可能 undefined）。 */
  travelQuery?: boolean;
  /**
   * 新路由（2026-12-14）：回执 source=flyai-ai-search，一次飞猪成稿直出正文，
   * 设计上就不出行程卡——漏卡告警不适用，免误报。
   */
  travelAiSearchDirect?: boolean;
}): "hard" | "soft" | null {
  if (input.travelAiSearchDirect) return null;
  if (containsTravelItineraryCard(input.finalText)) return null;
  if (input.travelPlanningAttempted || input.travelReceiptPresent) return "hard";
  if (input.travelQuery === true && looksLikeHandwrittenItinerary(input.finalText)) {
    return "soft";
  }
  return null;
}

/* ────────────────────────────────────────────────────────────
 * 行程轮 lead text 确定性收口（2026-11-12 用户定稿「简短介绍就行」）
 *
 * 背景：行程卡前的散文简介此前只有 prompt 软约束（summarizeItinerary
 * displayNote「一两句话」），模型超发时用户在行程卡前收到一整段长文
 * （真机实测取证）。这里在卡片版式归一化之后做确定性截断：带卡回复的
 * 散文只保留前两句（总量 ≤120 字），其余散文段丢弃。
 *
 * 只收口**带卡轮**：正文里没有任何卡片块时原样返回——纯文本行程轮
 * （漏卡态）的内容不被截丢，那是 classifyTravelCardMissing 的管辖范围。
 * 卡片块（[AGENT_RESULT_CARD_START]…[END]）逐字保留、相对顺序不变，
 * 只动散文段。
 * ──────────────────────────────────────────────────────────── */

const TRAVEL_LEAD_MAX_CHARS = 120;
const TRAVEL_LEAD_MAX_SENTENCES = 2;
const TRAVEL_CARD_BLOCK_RE =
  /\[AGENT_RESULT_CARD_START\][\s\S]*?\[AGENT_RESULT_CARD_END\]/g;

/**
 * 收口带卡回复的散文简介：保留第一段散文的前 2 句（≤120 字），其余散文段
 * 丢弃；卡片块原样保留、相对顺序不变。无卡文本原样返回。
 */
export function clampTravelLeadText(text: string): string {
  if (!text || !text.includes("[AGENT_RESULT_CARD_START]")) return text;
  const parts: Array<{ type: "text" | "card"; value: string }> = [];
  let last = 0;
  for (const match of text.matchAll(TRAVEL_CARD_BLOCK_RE)) {
    const start = match.index ?? 0;
    if (start > last) parts.push({ type: "text", value: text.slice(last, start) });
    parts.push({ type: "card", value: match[0] });
    last = start + match[0].length;
  }
  if (last < text.length) parts.push({ type: "text", value: text.slice(last) });

  const prose = parts
    .filter((p) => p.type === "text")
    .map((p) => p.value)
    .join(" ")
    .trim();
  if (!prose || prose.length <= TRAVEL_LEAD_MAX_CHARS) return text;

  // 取前 2 句（。！？!? 结尾切分）；首句自身超长时硬截加省略号
  const sentences = prose
    .split(/(?<=[。！？!?])/)
    .filter((s) => s.trim().length > 0);
  let kept = "";
  let keptCount = 0;
  for (const sentence of sentences) {
    if (keptCount >= TRAVEL_LEAD_MAX_SENTENCES) break;
    if (keptCount > 0 && kept.length + sentence.length > TRAVEL_LEAD_MAX_CHARS) {
      break;
    }
    kept += sentence;
    keptCount += 1;
  }
  if (!kept) kept = `${prose.slice(0, TRAVEL_LEAD_MAX_CHARS)}…`;
  kept = kept.trim();
  if (!kept.endsWith("…") && !/[。！？!?…]$/.test(kept)) kept += "…";

  // 重建：卡片块原位保留；第一段散文替换为收口版，其余散文段丢弃
  const out: string[] = [];
  let replaced = false;
  for (const part of parts) {
    if (part.type === "card") {
      if (out.length > 0) out.push("\n\n");
      out.push(part.value);
      continue;
    }
    if (replaced) continue;
    replaced = true;
    out.push(kept);
  }
  return out.join("").trim();
}

/* ────────────────────────────────────────────────────────────
 * 简报卡（travel 主线 F1：规划直出后把假设摊开 + 一次偏好问询）
 *
 * 为什么确定性附卡而不是让模型转述：用户要的是「点一下就能把这版改掉」，
 * 模型口头追问会漏、会把按钮文案改写成另一句话（回传后槽位就对不上）。
 * 卡面数据全部来自冷层存档（slots.sources / verification / pois），
 * 不重跑解析——读到的就是刚才真正用来排程的那一版。
 * ──────────────────────────────────────────────────────────── */

const TRAVEL_BRIEF_MARKER = '"cardKind":"travel_brief"';

/** 正文里是否已有简报卡（同一轮只附一张）。 */
export function containsTravelBriefCard(text: string): boolean {
  return (text ?? "").includes(TRAVEL_BRIEF_MARKER);
}

/** 行程回执 → 冷层存档（回执只有 planId 时直读；冷层回捞路径已是全量 plan）。 */
export function resolveTravelPlan(result?: Record<string, unknown>, actorId?: string): StoredTravelPlan | null {
  if (!result) return null;
  const planId = typeof result.planId === "string" ? result.planId : "";
  if (planId) {
    const stored = actorId
      ? travelPlanStore.getForActor(actorId, planId)
      : travelPlanStore.get(planId);
    if (stored) return stored;
  }
  const asPlan = result as unknown as StoredTravelPlan;
  return Array.isArray(asPlan.days) && typeof asPlan.destination === "string"
    ? asPlan
    : null;
}

/**
 * 候选心愿点：POI 池里有、这版没排上的真景点（优先高分 3 个）。
 * 让用户点一下就有得改，而不是逼用户凭空想名字。餐饮不进行程，不做候选。
 */
function briefCandidates(plan: StoredTravelPlan): Array<{ name: string; type?: string }> {
  const placed = new Set<string>();
  for (const d of plan.days ?? []) {
    for (const it of d.items ?? []) {
      if (it.name) placed.add(it.name.trim());
    }
  }
  const pool = (plan.pois ?? []).filter((p) => p.name && !placed.has(p.name.trim()));
  const byRating = (a: { rating?: number }, b: { rating?: number }) =>
    (b.rating ?? 0) - (a.rating ?? 0);
  return pool
    .filter((p) => p.type === "attraction")
    .sort(byRating)
    .slice(0, 3)
    .map((p) => ({ name: p.name, type: p.type }));
}

/** 简报卡块（无内容可说时返回 null）；调用方负责拼到正文末尾。 */
export function buildTravelBriefCardBlock(plan: StoredTravelPlan): string | null {
  const issues: Array<{ level: "block" | "warn" | "info"; message: string }> = (
    plan.verification?.issues ?? []
  ).map((i) => ({ level: i.level, message: i.message }));
  for (const missed of plan.wishlistMissed ?? []) {
    issues.unshift({
      level: "warn",
      message: `你点名的「${missed}」这版没排进去：当地没搜到对得上的地点，给个更全的名字我就补进去。`,
    });
  }
  const payload = buildBriefCardPayload({
    brief: briefFromStoredPlan(plan),
    destination: plan.destination,
    candidates: briefCandidates(plan),
    issues,
    status: plan.status,
    totalCost: plan.totalCost,
  });
  if (!payload) return null;
  return `[AGENT_RESULT_CARD_START]\n${JSON.stringify(payload)}\n[AGENT_RESULT_CARD_END]`;
}

/**
 * 行程卡之后附简报卡。没有行程卡（规划失败/未规划）不附——
 * 简报是「这版怎么排的」，没有版本就没什么可摊开的。
 */
export function attachTravelBriefCard(
  text: string,
  travelResult?: Record<string, unknown>,
  actorId?: string,
): string {
  if (!containsTravelItineraryCard(text) || containsTravelBriefCard(text)) return text;
  const plan = resolveTravelPlan(travelResult, actorId ?? (typeof travelResult?.actorId === "string" ? travelResult.actorId : undefined));
  if (!plan) return text;
  const block = buildTravelBriefCardBlock(plan);
  if (!block) return text;
  return `${text}\n\n${block}`;
}

/**
 * 行程卡之后附住宿选择卡。只认「有行程卡 + 真酒店候选」的轮次；
 * 酒店查询是异步的，由 handler 先构建好载荷再传入（查询慢/空 → 不附）。
 */
export function attachTravelHotelSelectCard(
  text: string,
  hotelSelectCard?: Record<string, unknown>,
): string {
  if (!hotelSelectCard) return text;
  if (!containsTravelItineraryCard(text)) return text;
  if (text.includes('"cardType":"travel_hotel_select"')) return text;
  return `${text}\n\n[AGENT_RESULT_CARD_START]\n${JSON.stringify(hotelSelectCard)}\n[AGENT_RESULT_CARD_END]`;
}

export interface DeterministicCardChainInput {
  /** 本轮所属用户（行程冷层回捞按 actor 限定） */
  actorId: string;
  /** processAssistantText 之后的正文（LLM 口语回复，可能已含 L2 卡块）。 */
  text: string;
  /** 行程：toolName + 已解析出完整 days 的回执（冷层回捞由 handler 完成后传入）。 */
  travelToolName?: string;
  travelResult?: Record<string, unknown>;
  /** 住宿选择卡载荷（handler 异步查飞猪后构建；缺省不附）。 */
  hotelSelectCard?: Record<string, unknown>;
  /** tool-loop 聚合的天气回执（按执行顺序）。 */
  weatherResults?: ReadonlyArray<ExecutedToolReceipt>;
  /** tool-loop 聚合的搜索回执（按执行顺序）。搜索不再出卡（2026-11-05 退役），
   *  仅作为轮内 effect 记账保留，供决策层/埋点统计用。 */
  searchResults?: ReadonlyArray<ExecutedToolReceipt>;
  /**
   * 本轮搜索类媒体（search_images/search_images_batch/search_videos）是否有
   * 真实产出（extractMediaCards 组装出卡）。用于判定本轮主形态是否为媒体。
   */
  searchMediaHasItems?: boolean;
  /** 其余注册工具回执（wallet/calendar/shopping…，按执行顺序）。 */
  registryResults?: ReadonlyArray<ExecutedToolReceipt>;
  /** 视频抓取回执（loop 捕获在前、直跑兜底在后；取最后一条）。 */
  videoResults?: ReadonlyArray<ExecutedToolReceipt>;
  /** 本轮执行失败的业务工具：只作效果记账/统计，失败不再出空态卡（2026-11-06 退役）。 */
  failedToolNames?: ReadonlyArray<string>;
}

/** 把附卡链的输入归一成决策层认的统一效果列表。 */
function chainEffects(input: DeterministicCardChainInput): TurnEffect[] {
  const effects: TurnEffect[] = [];
  if (input.travelToolName === "travel.plan-itinerary" && input.travelResult) {
    effects.push({
      tool: input.travelToolName,
      status: effectStatusOf(input.travelResult),
      result: input.travelResult,
    });
  }
  for (const list of [
    input.weatherResults,
    input.searchResults,
    input.registryResults,
    input.videoResults,
  ]) {
    for (const receipt of list ?? []) {
      effects.push({
        tool: receipt.toolName,
        status: effectStatusOf(receipt.result),
        result: receipt.result,
      });
    }
  }
  for (const tool of input.failedToolNames ?? []) {
    effects.push({ tool, status: "error" });
  }
  return effects;
}

/**
 * 按渲染决策层的结果附加全部确定性卡片，返回最终文本与结构化卡载荷。
 * 顺序/取舍由 `decideRender` 决定，这里不再有「先到先得 / 让位」。
 */
export function applyDeterministicCards(input: DeterministicCardChainInput): {
  text: string;
  cards: Array<Record<string, unknown>>;
} {
  // P2 出口归一：与主链路共用 renderTurn 的 cards-only 模式（正文已定稿，
  // 绝不重跑 applyBodyForm / decision.text）。决策只算一次、口径一致。
  const rendered = renderTurn(
    {
      text: input.text,
      effects: chainEffects(input),
      mediaCardCount: input.searchMediaHasItems === true ? 1 : 0,
    },
    "cards-only",
  );
  // 简报卡（travel_brief）已于 2026-12-12 按用户定稿删除：行程卡直接收尾，
  // 不再附「行程速览」。attachTravelBriefCard 保留导出仅为兼容旧测试。
  let text = rendered.text;
  text = attachTravelHotelSelectCard(text, input.hotelSelectCard);
  return { text, cards: collectCardPayloads(text) };
}

/** 兼容入口：只要最终文本的调用方。 */
export function attachDeterministicCards(input: DeterministicCardChainInput): string {
  return applyDeterministicCards(input).text;
}
