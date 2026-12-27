import type { ChatCompletionTool } from "openai/resources/chat/completions";

import { SNAPSHOT_CONSTANT_FIELDS } from "../brain/profile-router.js";
import { validProfileRecallPacket, profileRecallRevision, admitProfileCandidate, profileFactsForQuery, type ProfileRecallPacket } from "../brain/profile-context-recall.js";
import { primaryFactCandidate } from "./primary-memory-candidates.js";
import {
  getResidentCoreProfileSnapshot,
  EMPTY_RESIDENT_PROFILE,
  type ResidentCoreProfile,
} from "./resident-profile.js";
import type { MemoryFact } from "../memory-primary/types.js";
import { factCandidate, understandingCandidate, type MemoryContextCandidate } from "./memory-context-candidate.js";
import { profileFieldMatchesNeed, requestedProfileTimes, sensitiveMemoryAllowed } from "./memory-needs.js";
import { persistMemoryInjectionTrace, recordMemoryInjectionTrace } from "./memory-injection-trace.js";
import { contentRevision, readClaimMetadata } from "../agentic-memory/claim-metadata.js";
import { getMemoryComponents } from "../agentic-memory/index.js";
import { peekMemorySuppressionStore } from "../agentic-memory/memory-suppression.js";
import { getMemoryDocStore, pickMemoryDocLines } from "../agentic-memory/memory-doc.js";
import { buildEventRecallBlock } from "../agentic-memory/event-auto-recall.js";
import { planMemoryRecall, type MemoryRecallPlan } from "./recall-planner.js";
import { CAPABILITY_DOMAINS, type CapabilityDomain } from "./agent-capabilities.js";
import { getAgentRuntimeConfig } from "./agent-runtime-config.js";
import {
  buildCurrentTimePrompt,
} from "./prompt-builder.js";
import { buildTaskContextPrompt } from "./task-context.js";
import { buildSessionSkillChatTools } from "../skills/skill-openai-bridge.js";
import { compositeInvocationForAbsorbedTool } from "../external-model/composite-chat-tools.js";
import { SKILL_MANAGE_CHAT_TOOLS } from "../tools/skill-manage-tools.js";
import type { SkillManager } from "../skills/index.js";
import type { AgentMemorySyncService } from "../services/agent-memory-sync-service.js";
import { peekOnboardingHintRuntime } from "../services/onboarding-state.js";
import {
  buildSchedulePromptSnapshot,
} from "../services/schedule-prompt-snapshot.js";
import {
  buildTravelStatePrompt,
} from "../services/travel-prompt-snapshot.js";
import type { ScheduleTaskService } from "../services/schedule-task-service.js";
import { getChatThreadStore } from "../external-model/chat-thread-store.js";
import { getConversationTimelineService } from "../services/conversation-timeline.js";
import { getTaskPlanStore, taskPlanKey } from "./task-plan-store.js";
import type { VirtualPhoneService } from "../services/virtual-phone-service.js";
import type { TurnUnderstanding } from "./task-router.js";
import type {
  AgentPromptMemoryContext,
  AgentStreamOptions,
  ToolLoopAfterBatchInfo,
} from "../external-model/types.js";
import type { PersonalizationPromptSlice } from "../services/user-personalization/user-personalization-service.js";
import { dedupeMemoryLines, semanticFingerprint } from "../services/memory-record-utils.js";
import { compileMemoryContext } from "./memory-context-compiler.js";
import {
  buildConversationCoverage,
  compileTurnShortTermContext,
  conversationFingerprint,
} from "./turn-context-compiler.js";
import { markInjectedMemory } from "../services/memory-echo-guard.js";
import type { ShortTermMemoryGatewayService } from "../services/short-term-memory-gateway.js";
import { redactSensitiveText } from "../utils/redact.js";
import { stripDisplayProtocol } from "../utils/stream-marker-guard.js";

/**
 * 常驻核心画像已迁到独立模块（agent/resident-profile.ts，2026-12-27）：
 * 不再走编译器进每轮的【当前状态】尾块，而是作为稳定层最底部的慢变快照
 * （promptMemory.residentProfile）常驻——内容寻址、TTL 冷却刷新、revision 版本切换。
 * 这里只保留读取入口，并负责把已常驻的事实从本轮 typed 候选里剔除（防双写）。
 */
function resolveResidentProfile(actorId: string): ResidentCoreProfile {
  try {
    const primary = getMemoryComponents().primary;
    if (!primary) return EMPTY_RESIDENT_PROFILE;
    const suppressed = peekMemorySuppressionStore()?.suppressedFields(actorId) ?? new Set<string>();
    return getResidentCoreProfileSnapshot(primary, actorId, suppressed);
  } catch {
    return EMPTY_RESIDENT_PROFILE;
  }
}

/**
 * 追问锚点块（2026-10-10 语义化重写）：由模型判定的 reference 驱动。
 * 只说清「承接对象」帮指代对齐，不携带推进旧任务的压力——原「FU|anchor=...」
 * 密文 + 词表判定（把「你叫我什么？」误判成追问轮锚到上一条旅游回复）已退役。
 */
function buildFollowUpAnchorFromUnderstanding(
  understanding?: TurnUnderstanding,
): string | undefined {
  if (!understanding || understanding.reference === "none") return undefined;
  const target =
    understanding.reference === "prev_assistant"
      ? "你（Agent）上一条回复"
      : understanding.reference === "prev_user_request"
        ? "用户自己上一条请求"
        : "更早的对话/长期记忆";
  return [
    `【追问锚点】模型判定：用户这句话在承接${target}。`,
    "- 回应本句前先对齐承接对象（它指什么、哪个方案、哪个对象），别答成新话题；",
    "- 若用户本句实际开启了新话题，直接回应新话题，绝不把旧话题硬扯进来；",
    "- 锚点只影响指代消解，不构成继续旧任务的承诺。",
  ].join("\n");
}

/**
 * STM 会话情景记忆注入由 shortTermMemoryGateway.buildPromptContext 承担。
 */
// 2026-11-05：`extractUserTimezoneFromLocation` 已删除。把时区序列化进中文
// prompt 串、再用正则从里面抠回来，是结构性缺陷——文案一改、串被龄期后缀
// 拼接、或多段注入并存，就会静默退回服务器时区。时区现在由
// `PromptContextBuilder.setTimezoneProvider` 从 Actor 情境快照结构化读取。

/**
 * 【运行环境】块：用户此刻从哪类设备发消息（WS 连接自报 platform）。
 * 手机端=小屏移动场景：回复短、别发大段排版/表格，数据类内容仍用紧凑表格。
 * 电脑端=桌面场景：可正常交付卡片/多段内容；端型不改变聊天节奏，闲聊仍短句拆条。
 * 缺省（未登记/旧客户端/程序化调用）不注入——模型按对话语境自行判断，避免错误标注。
 */
export function buildDeviceEnvironmentBlock(
  deviceClass?: "desktop" | "mobile",
): string | undefined {
  if (deviceClass === "mobile") {
    return (
      "【运行环境】用户此刻在手机 App 上和你对话（小屏、可能不在电脑前）。" +
      "回复保持口语短句，不写长文/多级列表；但数据类内容（行情、指标、多对象对比）" +
      "仍用紧凑的 markdown 表格交付——小屏读表格比读段落清楚，这条不随端收窄。" +
      "手机端没有可视内置浏览器，但浏览器能力与桌面端一致：" +
      "购物比价/找最低价一律用 shopping（action=prices；服务端浏览器执行，免登录源与已登录平台自动组池，未登录也先出真实候选价，已导入 Cookie 自动注入；" +
      "撞到登录墙会把二维码推到聊天，用户扫码后继续），不要用 web_search（action=web）凑答案；" +
      "需要在网页上动手（登录态、点按钮、翻页、填表单）用 browser_task：只写 goal（要拿到什么），执行交给浏览器子 Agent，" +
      "结果与证据回到聊天——不要自己编排 click/type 步骤；" +
      "用户给了链接且要「打开看看」时，只读内容用 web_fetch，需要交互再用 browser_task(startUrl=...)；不要只查工具描述就放弃。" +
      "不要调用 shared_browser.*，也不要让用户去打开客户端「常用工具 → 浏览器」。"
    );
  }
  if (deviceClass === "desktop") {
    return (
      "【运行环境】用户此刻在电脑桌面端和你对话，可以正常交付结构化内容与卡片。" +
      "端型不改变聊天节奏：闲聊仍是口语短句、拆条短消息，不写长文/多级列表；" +
      "只有用户明确要攻略/对比/整理/报告，或数据类内容（行情、指标、多对象对比）" +
      "才展开分节或紧凑表格交付。"
    );
  }
  return undefined;
}

/**
 * 内置浏览器当前页块：客户端回包附带的 URL（coordinator 已留存）注入动态层，
 * 让模型知道用户屏幕上那一层现实，不必靠猜或额外调工具。带龄期，旧页不冒充实时。
 */
export function buildClientSurfacesBlock(
  browserUrl: string,
  reportedAt: number,
  now = Date.now(),
): string | undefined {
  const target = compactUrlForPrompt(browserUrl);
  if (!target) return undefined;
  const age = reportedAt > 0 ? formatReportAge(now - reportedAt) : undefined;
  return `【用户界面】内置浏览器面板当前页：${target}${age ? `（最近一次上报 ${age}）` : ""}`;
}

/** host+path，去 query/hash（token/参数留在 URL 里不进 prompt），超长截断。 */
function compactUrlForPrompt(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return "";
  }
  if (!parsed.host) return "";
  const path = parsed.pathname === "/" ? "" : parsed.pathname;
  const compact = `${parsed.host}${path}`;
  return compact.length > 96 ? `${compact.slice(0, 95)}…` : compact;
}

function formatReportAge(deltaMs: number): string | undefined {
  if (!Number.isFinite(deltaMs) || deltaMs < 0) return undefined;
  const seconds = Math.floor(deltaMs / 1000);
  if (seconds <= 5) return "刚刚";
  if (seconds < 60) return `${seconds} 秒前`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  return `${Math.floor(minutes / 60)} 小时前`;
}


/**
 * 人格层行为约束块（2026-10-22 复审：能力总览不再进 prompt）。
 *
 * 原实现把 FeatureCatalog 的 12 生活域总览（每域 5 个工具名）+「调用
 * agent.query_capabilities」的场景映射注入每轮 prompt——违反红线 1（prompt
 * 禁写工具名与场景映射），且与环 2 域卡 / 环 3 tool_discover 职责重复。
 * 能力发现统一归 L2 域卡 + tool_discover；本块只保留与工具无关的行为约束。
 */
export function buildAgentBehaviorPrompt(): string {
  return [
    "【调度原则】简单问题直接回答；需要实时信息时先查再答；有能一次给出完整结果的一站式工具（如整段行程规划、导航、日程创建）就直接用它，不要先用搜索/比价/能力查询工具做前置调研，只有它明确不覆盖或失败时才拆用其它工具；复杂或多步骤任务交给后台任务执行流程处理。",
    "【执行约束】涉及消费、转账、桌面高权限操作或状态敏感任务时，必须先读取对应工具返回的实时状态，不凭记忆假设。",
    "【能力边界】本块不含完整工具清单；只有用户明确问「你会什么 / 能不能办某件事」时才查能力目录，正在办具体事项时不要先查能力或试探工具，直接调用对应业务工具（能办会执行，办不了会返回明确错误）；介绍能力以工具实际返回为准，不要凭印象夸大。",
  ].join("\n");
}

function compactPromptBlock(
  text: string | undefined,
  maxChars: number,
  importance?: "high" | "normal" | "low",
  preserve?: "head" | "tail" | "both",
): string | undefined {
  const trimmed = text?.trim();
  if (!trimmed) return undefined;
  // 低重要性内容压缩更激进（取 70% 上限），normal/high 保持原值。
  const effectiveLimit =
    importance === "low"
      ? Math.floor(maxChars * 0.7)
      : importance === "high"
        ? maxChars
        : maxChars;
  if (trimmed.length <= effectiveLimit) return trimmed;
  // 首尾保留模式：避免单纯截断丢掉末尾关键内容。
  // "both"：保留开场（最近在意的）+ 末尾（核心主题/淡忘），中间以省略号替换。
  if (preserve === "both") {
    const headLen = Math.floor(effectiveLimit * 0.6);
    const tailLen = Math.max(0, effectiveLimit - headLen - 6);
    const head = trimmed.slice(0, headLen).trimEnd();
    const tail = trimmed.slice(trimmed.length - tailLen).trimStart();
    return `${head}\n...[省略中间]...\n${tail}`;
  }
  if (preserve === "tail") {
    const tailLen = effectiveLimit - 3;
    return `...${trimmed.slice(trimmed.length - tailLen).trimStart()}`;
  }
  // default "head"
  return `${trimmed.slice(0, Math.max(0, effectiveLimit - 3)).trimEnd()}...`;
}

function compactSchemaField(text: string, maxChars: number): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  if (!trimmed) return "";
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

function splitPromptLines(block: string | undefined): string[] {
  return (block ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function dedupePromptBlock(block: string | undefined, existingFingerprints: Set<string>): string | undefined {
  if (!block) return undefined;
  const lines = dedupeMemoryLines(splitPromptLines(block), { preferLatest: false });
  const kept = lines.filter((line) => {
    const fp = conversationFingerprint(line) || semanticFingerprint(line) || line;
    if (existingFingerprints.has(fp)) return false;
    existingFingerprints.add(fp);
    return true;
  });
  return kept.length > 0 ? kept.join("\n") : undefined;
}

/**
 * 本轮寻址块（2026-09-29 P0-1 缓存优化）：用户最新消息命中的理解话题/事实
 * 字段清单，沉底注入动态层。等价承接旧版「← 本轮提问相关，基于此回答」的
 * 逐条寻址标记——标记原在稳定层逐行移动，每轮改变稳定层字节，打断 DeepSeek
 * 前缀缓存（实测改一行命中 98%→27%）。无命中返回 undefined 零注入。
 */
export function formatTurnAddressingBlock(
  matchedTopics: string[],
  matchedFields: string[],
): string | undefined {
  const topics = [...new Set(matchedTopics.filter(Boolean))].slice(0, 6);
  const fields = [...new Set(matchedFields.filter(Boolean))].slice(0, 6);
  if (topics.length === 0 && fields.length === 0) return undefined;
  const lines: string[] = [
    "【本轮寻址】",
    "（本轮用户消息涉及以下档案条目，回答对应问题时直接引用其当前值）",
  ];
  if (topics.length > 0) lines.push(`- 理解话题：${topics.join("、")}`);
  if (fields.length > 0) lines.push(`- 事实字段：${fields.join("、")}`);
  return lines.join("\n");
}

export function formatNarrativeRecallPrompt(text: string | undefined): string | undefined {
  const trimmed = text?.trim();
  if (!trimmed) return undefined;

  const rawLines = trimmed
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  const items: string[] = [];
  for (const line of rawLines) {
    if (items.length >= 6) break;

    // 跳过系统头/任务复述/说明行（非用户记忆内容）
    if (
      /^(记忆重构结果|当前任务|以下内容为|以下为与|以下为|Mem0|记忆图联想|长期叙事|履历摘录|【)/i.test(line)
    ) {
      continue;
    }

    // 提取真实记忆正文：支持 reconstructRecall 事实行 / 长期叙事摘录编号行 / 普通行
    let content = line;
    const numbered = line.match(/^\d+\.\s*\[[^\]]+\]\s*(.+)$/);
    const bracketNum = line.match(/^\[\d+\]\s*(.+)$/);
    if (numbered?.[1]) content = numbered[1];
    else if (bracketNum?.[1]) content = bracketNum[1];

    // HumanLike 图会记录 HermesLoop 对话节点；它们对"上次聊了什么/最后说了什么"很关键，
    // 不能整条过滤。先把日志壳转成可读对话记忆，再进入 prompt。
    let conversationLogLine = content;
    if (content.startsWith('{"line":')) {
      try {
        const parsed = JSON.parse(content) as { line?: unknown };
        if (typeof parsed.line === "string") {
          conversationLogLine = parsed.line;
        }
      } catch {
        /* keep raw content */
      }
    }
    const directAssistantDone = conversationLogLine.match(
      /^(?:HermesLoop|EvolutionLoop): assistantDone user="(.+?)" reply="(.+?)"$/i,
    );
    if (directAssistantDone?.[1] && directAssistantDone?.[2]) {
      content = `对话记录：用户说「${directAssistantDone[1]}」，Agent 回复「${directAssistantDone[2]}」`;
    }

    // 过滤无信息量的工具日志 / 时间戳（保留已转换的 assistantDone 对话节点）
    if (content.length < 2) continue;
    if (
      /^\[ts:|^Tool interaction (succeeded|failed)|^\{"line":"(?:HermesLoop|EvolutionLoop): toolBatch/i.test(content)
    ) {
      continue;
    }

    items.push(compactSchemaField(content, 200));
  }

  if (items.length === 0) return undefined;

  return [`NR|hits=${items.length}`, ...items.map((item, index) => `- r${index + 1}|${item}`)].join(
    "\n",
  );
}

export type BuildPromptContextInput = {
  actorId: string;
  profileRecall?: ProfileRecallPacket;
  sessionId?: string;
  userText?: string;
  narrativeRecall?: string;
  interruptedContext?: string;
  userLocation?: string;
  /**
   * 发送消息的设备类别：desktop | mobile。WS 连接自报，
   * 注入【运行环境】块让模型感知手机/电脑（手机端短回复、不引导桌面操作）。
   * 缺省（程序化调用方/旧客户端）不注入。
   */
  deviceClass?: "desktop" | "mobile";
  personalization?: PersonalizationPromptSlice;
  /**
   * 当前 thread 非 system 消息数：供【初次见面】冷启动引导判定是否首轮。
   * 缺省 undefined 按首轮处理（宁可少问一句，不误判成新会话反复破冰）。
   */
  threadMessageCount?: number;
  /**
   * 本轮语义理解标记（2026-10-10 词表判定退役）：L1 路由 LLM 产出的追问锚定/
   * 记忆召回/日程/旅行等语境标记。追问锚点、scheduleSnapshot、travelState、
   * 各上下文块压缩档统一读取本轮语义理解；缺省（路由失败）时按普通轮处理。
   */
  understanding?: TurnUnderstanding;
  recallPlan?: MemoryRecallPlan;
  /**
   * 当前工作记忆摘要（来自 WorkingMemoryCortex.toSummary）。
   * 作为独立块注入 system prompt，不再拼入 narrativeRecall，
   * 避免被 formatNarrativeRecallPrompt 的条目上限截断或块结构被拍平。
   */
  workingMemorySummary?: string;
  onToolLoopAfterBatch?: (info: ToolLoopAfterBatchInfo) => void;
  /** 深度优化：用户画像（来自 OnlineLearningCortex），注入 prompt 让 LLM 感知用户偏好/习惯/否定模式 */
  userPattern?: {
    topics: string[];
    preferredToolDomain?: string;
    negativeFeedbackCount: number;
    learningActive?: boolean;
  };
  /**
   * 深度优化：工具规划链（来自 ToolPlanningCortex），约束 LLM 工具选择顺序和范围。
   * complex 路由时由 ToolPlanningCortex.planTools 产出，让 LLM 按规划顺序调用工具，
   * 避免乱试或遗漏关键工具。
   */
  toolPlan?: {
    task: string;
    toolChain: Array<{ name: string; purpose: string; critical?: boolean }>;
    reasoning: string;
    estimatedTokens: number;
    estimatedCalls: number;
  };
  /**
   * 语义意图理解结果（LLM 解析）。注入 system prompt，让主 LLM 明确用户真实意图。
   */
  semanticIntent?: string;
  /**
   * 用户显式选择的技能（工具名）。非空时注入【本轮指定技能】硬指令块，
   * 要求模型必须调用对应工具；普通轮缺省。
   */
  forcedSkills?: string[];
  /**
   * 本轮轮面（agent-core 决策结果）：顺嘴搭车块只允许进对话面（chat），
   * 任务面交付形态单一、旁注会污染结构化输出，故按轮面门控。
   */
  plane?: string;
};

export type PromptContextLayers = {
  /** Stable prefix: identity, durable persona, values, and ability boundaries. */
  stable: AgentPromptMemoryContext;
  /** Session context: user/project state that can change across sessions but not every token. */
  context: AgentPromptMemoryContext;
  /** Turn-volatile context: time, recalls, task hints, emotion, and current tool plan. */
  volatile: AgentPromptMemoryContext;
};

function pickPromptContextLayers(memory: AgentPromptMemoryContext): PromptContextLayers {
  const stable: AgentPromptMemoryContext = {};
  const context: AgentPromptMemoryContext = {};
  const volatile: AgentPromptMemoryContext = {};

  for (const [key, value] of Object.entries(memory) as Array<
    [keyof AgentPromptMemoryContext, string | undefined]
  >) {
    if (!value) continue;
    if (
      key === "persona" ||
      key === "agentCaps"
    ) {
      stable[key] = value;
    } else if (
      key === "residentProfile" ||
      key === "relationshipGuidance" ||
      key === "skillIndex"
    ) {
      context[key] = value;
    } else if (key === "replyStyleMode") {
      // 联合类型字段（"chat" | "task"），不能走下方 string 兜底
      volatile.replyStyleMode = value as AgentPromptMemoryContext["replyStyleMode"];
    } else {
      volatile[key] = value;
    }
  }

  return { stable, context, volatile };
}

function flattenPromptContextLayers(layers: PromptContextLayers): AgentPromptMemoryContext {
  return {
    ...layers.stable,
    ...layers.context,
    ...layers.volatile,
  };
}

export class PromptContextBuilder {
  constructor(
    private readonly deps: {
      agentMemorySyncService: AgentMemorySyncService | null;
      skillManager: SkillManager | null;
      virtualPhoneService: VirtualPhoneService | null;
      scheduleTaskService?: ScheduleTaskService | null;
      shortTermMemoryGateway?: ShortTermMemoryGatewayService | null;
    },
  ) {}

  /**
   * 用户兴趣关注列表拉取器（InterestWatcher.listForPrompt 的薄包装）。
   * 仅为本轮明确涉及的话题生成候选，统一参与验证、去重和预算；不全量注入。
   */
  private interestListProvider: ((actorId: string) => string | null) | null = null;

  /**
   * 注入用户兴趣列表拉取器（InterestWatcher 接线；通常经 agent-core 转发）。
   * 无列表时不注入任何 prompt 块（零开销）。
   */
  setInterestListProvider(fn: ((actorId: string) => string | null) | null): void {
    this.interestListProvider = fn;
  }

  /**
   * 当下状态拉取器（WorldBoard.current 格式化，agent-core 转发注入）。
   * 每轮注入【当下状态】块：屏幕焦点/在线状态 + 顺嘴纪律锚点。
   * 无新鲜信号返回 null（零注入）。
   */
  private currentStateProvider: ((actorId: string) => string | null) | null = null;

  setCurrentStateProvider(fn: ((actorId: string) => string | null) | null): void {
    this.currentStateProvider = fn;
  }

  /**
   * 用户时区拉取器（Actor 情境快照的 `resolveClock().timezone`）。
   *
   * 【当前时间】块必须与用户屏幕上的钟一致：这个 provider 是唯一来源，不再
   * 从位置串里反解。未注入时 buildCurrentTimePrompt 回退服务器时区（旧行为，
   * 仅用于程序化调用/测试）。
   */
  private timezoneProvider: ((actorId: string) => string | undefined) | null = null;

  setTimezoneProvider(fn: ((actorId: string) => string | undefined) | null): void {
    this.timezoneProvider = fn;
  }

  /** 读用户时区（provider 异常绝不影响 prompt 装配）。 */
  private resolveUserTimezone(actorId: string): string | undefined {
    if (!this.timezoneProvider) return undefined;
    try {
      const tz = this.timezoneProvider(actorId)?.trim();
      return tz || undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * 顺嘴机会拉取器（主动性搭车通道，agent-core 经 proactivityHub 转发注入）。
   * 返回即交付——每轮至多一条挂起意图；仅对话面调用（plane=chat 门控在
   * assembleMemory 内做）。provider 内部自带频控/TTL。
   */
  private turnAsideProvider: ((actorId: string) => string | null) | null = null;

  setTurnAsideProvider(fn: ((actorId: string) => string | null) | null): void {
    this.turnAsideProvider = fn;
  }

  /** 用户界面可见面（内置浏览器当前页等）；返回 null = 不注入。 */
  private clientSurfacesProvider: ((actorId: string) => string | null) | null = null;

  setClientSurfacesProvider(fn: ((actorId: string) => string | null) | null): void {
    this.clientSurfacesProvider = fn;
  }

  /**
   * 待办的权威读取（2026-11-12）：来自 commitments 表。
   * KV memory_open_loops / memory_commitments 两槽 2026-11-12 停写，
   * 2026-11-30 读路径整体下线（旧槽为冻结账，会复活已触达提醒）。
   */
  private commitmentsProvider: ((actorId: string) => string | null) | null = null;

  setCommitmentsProvider(fn: ((actorId: string) => string | null) | null): void {
    this.commitmentsProvider = fn;
  }

  /**
   * 提醒触达回执拉取器（统一回执层，2026-11-30）：来自 ReminderDeliveryLedger。
   * 弹窗/推送已送达的提醒以回执块注入——对话面对「刚提醒过的事」有权威事实，
   * 不再靠模型从承诺原文反推。无送达记录返回 null（零注入）。
   */
  private deliveryReceiptProvider: ((actorId: string) => string | null) | null = null;

  setDeliveryReceiptProvider(fn: ((actorId: string) => string | null) | null): void {
    this.deliveryReceiptProvider = fn;
  }

  /**
   * 在办目标拉取器（GoalBoard 接线，agent-core 转发注入）。
   *
   * 每轮注入【在办目标】块（仅 active 前 3 条）：让对话面知道「我正在替用户办
   * 这件事」，用户问「那事怎么样了」时可直接读台账，不必靠记忆模糊召回。
   * 无活跃目标返回 null（零注入）。块只进动态层——目标进度随步骤变，
   * 放稳定层会打断整个前缀缓存。
   */
  private activeGoalsProvider: ((actorId: string) => string | null) | null = null;

  setActiveGoalsProvider(fn: ((actorId: string) => string | null) | null): void {
    this.activeGoalsProvider = fn;
  }

  build(input: BuildPromptContextInput): AgentStreamOptions | undefined {
    const layers = pickPromptContextLayers(this.assembleMemory(input));
    const memory = flattenPromptContextLayers(layers);
    // #7 记忆注入审计日志（诊断用，可 grep "mem-inject-audit"）：记录本轮实际注入了哪些
    // 记忆块。v3 起长期注入只走恒驻速览 + brain.recall，门控字段已随 recallGate 管道拆除。
    if (memory) {
      const injected = (Object.keys(memory) as (keyof AgentPromptMemoryContext)[])
        .filter((k) => memory[k] != null && memory[k] !== "")
        .join(",");
      console.log(`[mem-inject-audit] actor=${input.actorId} injected=[${injected}]`);
    }
    const hasMemory = this.hasMemoryContent(memory);
    const chatToolsExtra = this.sessionSkillTools(input.actorId);
    const toolLoop =
      input.onToolLoopAfterBatch != null
        ? { onAfterToolBatch: input.onToolLoopAfterBatch }
        : undefined;

    if (!hasMemory && !toolLoop && (!chatToolsExtra || chatToolsExtra.length === 0)) {
      return undefined;
    }

    return {
      ...(hasMemory ? { promptContext: { memory } } : {}),
      ...(toolLoop ? { toolLoop } : {}),
      ...(chatToolsExtra?.length ? { chatToolsExtra } : {}),
    };
  }

  private assembleMemory(input: BuildPromptContextInput): AgentPromptMemoryContext {
    const config = getAgentRuntimeConfig();
    const userText = input.userText?.trim() ?? "";
    // 本轮语义理解标记（L1 路由产出）：追问/锚定/日程/旅行判定全部读此处，
    // 缺省（路由失败）按「无特殊处理」执行——误注入=串台，漏注入=少点可选上下文。
    // 本变量是本轮路由语义，与长期用户理解档案的候选不同。
    const turnUnderstanding = input.understanding;
    const recallPlan = input.recallPlan ?? planMemoryRecall({
      text: userText,
      threadMessageCount: input.threadMessageCount,
      understanding: turnUnderstanding,
    });
    const followUpTurn = turnUnderstanding?.isFollowUp === true;

    // KV 长期字段读路径已整体下线（2026-11-30）：DEFAULT_AGENT_PROMPT_MEMORY_KEYS
    // 清空，memory_summary/commitments/open_loops 等槽位不再进 prompt。
    let fromKv: AgentPromptMemoryContext = {};
    // 待办权威读取（2026-11-12 写入收敛、2026-11-30 读路径收口）：唯一来源
    // commitmentsProvider（commitments 表）。KV memory_open_loops /
    // memory_commitments 两槽停写且读路径整体下线——旧槽是冻结账，无时间戳的
    // 行永不过期，已弹窗送达的提醒曾借这条路复活成「未完成事项」。
    if (this.commitmentsProvider) {
      try {
        const block = this.commitmentsProvider(input.actorId) ?? undefined;
        if (block) fromKv.memoryOpenLoops = block;
      } catch (err) {
        console.log(`[PromptContextBuilder] 待办读取失败（忽略）: ${err}`);
      }
    }

    // 提醒触达回执（统一回执层，2026-11-30）：独立于 KV 快照的权威回执源。
    // 弹窗/推送已送达的提醒进回执块，模型据此不再把已触达提醒当未完成事项重提。
    if (this.deliveryReceiptProvider) {
      try {
        const receipt = this.deliveryReceiptProvider(input.actorId);
        if (receipt) fromKv.reminderDeliveryReceipt = receipt;
      } catch (err) {
        console.log(`[PromptContextBuilder] 触达回执读取失败（忽略）: ${err}`);
      }
    }

    const agentCaps = config.memoryPrompt.agentCapsInPrompt
      ? buildAgentBehaviorPrompt()
      : undefined;

    // 压缩为一句指令（原头尾两段长指令 ~120 字符，语义不变）。
    const interruptedContext = input.interruptedContext?.trim()
      ? `【上一轮被打断的旧回复残留，仅供背景；不要承接/提及/道歉，直接干净地回答用户新消息】\n${input.interruptedContext.trim()}`
      : undefined;

    // 长期字段按本轮相关度过滤；短期上下文只保留线程尚未覆盖的工作状态。
    // P2-1 元认知：同步读记忆目录缓存（cognize 阶段刷新，60s TTL；未命中为空串跳过注入）
    // 长期记忆读路径：按轮召回 typed 候选，经编译器裁决进动态层；常驻核心画像
    // （称呼/沟通偏好/理解/配偶/宠物/计划/作息/饮食偏好）单独走 resident-profile
    // 快照进稳定层最底部（2026-12-27），与本轮召回互不占预算、互不双写。
    // 追问锚点（2026-10-10 语义化重写）：原「FU|anchor=...」密文 + 词表判定退役。
    // 仅当模型判定本轮话头锚定上文（reference ≠ none）时注入，锚文本改用自然
    // 语言说清「承接对象」——只解决指代对齐，不催促推进旧任务（「你叫我什么？」
    // 被硬编码判成追问轮、锚到上一条旅游回复导致答非所问的教训）。
    const followUpAnchor = buildFollowUpAnchorFromUnderstanding(turnUnderstanding);
    // 【时间感知·日程态】（2026-11-05 二轮泛化，数据驱动、无场景开关）：
    // 只要有待触发的日程/提醒就每轮注入权威快照（绝对触发时间+实时剩余时间），
    // 没有则零注入。不再按 schedule_query/追问轮/临近提醒逐场景开闸——打补丁式
    // 条件换个场景就漏（真实事故：00:39 闲聊轮复读「七分钟后那觉」实际只剩 1 分钟）。
    // schedule_query 明确查询时切换 7 天视野（extended），由快照函数内部裁决空态。
    const scheduleSnapshot =
      this.deps.scheduleTaskService != null
        ? buildSchedulePromptSnapshot(
            this.deps.scheduleTaskService,
            input.actorId,
            turnUnderstanding?.scheduleQuery === true,
          ) || undefined
        : undefined;
    // 静默为空告警（2026-11-12 根修「提醒在对话面失忆」）：任务库里有 active 任务、
    // 快照却为空，几乎只有一种解释——sessionId 与 actorId 身份不匹配（创建侧与
    // prompt 侧解析不一致）。此前静默空串零告警，提醒从对话面蒸发无人知晓。
    if (
      scheduleSnapshot === undefined &&
      this.deps.scheduleTaskService != null &&
      this.deps.scheduleTaskService.listAllTasks().some((t) => t.status === "active")
    ) {
      console.warn(
        `[schedule-snapshot] 快照为空但任务库存在 active 任务（疑似 sessionId/actorId 不匹配）` +
          `actorId=${input.actorId} sessionIds=[${[...new Set(this.deps.scheduleTaskService.listAllTasks().map((t) => t.sessionId))].slice(0, 5).join(",")}]`,
      );
    }
    // 行程状态热层：仅模型判定本轮在问行程/旅行时注入一行回执列表（目的地/日期/planId），
    // 完整明细不进上下文，由 travel.get-itinerary 按需回查（见 travel-prompt-snapshot.ts）
    const travelState =
      turnUnderstanding?.travelQuery === true
        ? buildTravelStatePrompt(input.actorId, input.sessionId)
        : undefined;
    const taskContext =
      config.memoryPrompt.taskContextInPrompt && userText
        ? compactPromptBlock(buildTaskContextPrompt(userText, turnUnderstanding), 320)
        : undefined;
    // 追问场景扩容：900 → 1500 字，保留更多任务脉络
    const shortTermTaskContextLimit = followUpTurn ? 1500 : 900;
    const shortTermTaskContext =
      input.sessionId && this.deps.shortTermMemoryGateway
        ? compactPromptBlock(
            this.deps.shortTermMemoryGateway.buildPromptContext(input.sessionId, userText, turnUnderstanding),
            shortTermTaskContextLimit,
          )
        : undefined;
    // 当日日志检索块已随 agent-core recallGate 管道拆除（2026-10-22）：
    // journal 搜索自 v3 起从未随门控运行（恒空），不再保留装配分支。
    const toneGuidance = compactPromptBlock(input.personalization?.toneGuidance, 480);
    // 常驻核心画像：稳定层最底部的慢变快照（称呼/沟通偏好/理解/配偶/宠物/计划/作息/饮食偏好）。
    // 先取快照（TTL 冷却），typed 候选把已常驻的事实剔除——同一事实不在稳定层与动态尾块各说一遍。
    const residentProfile = resolveResidentProfile(input.actorId);
    // Profile records stay typed until compilation; no Markdown render/parse round trip.
    const typedCandidates = this.buildTypedProfileCandidates(input, residentProfile);
    const components = getMemoryComponents();
    const hasKnownUser = (components.factStore?.getActiveFacts(input.actorId).length ?? 0) > 0 ||
      (components.primary?.listFacts(input.actorId, { status: "active", limit: 1 }).length ?? 0) > 0 ||
      (components.understandingStore?.getActiveUnderstandings(input.actorId).length ?? 0) > 0;
    // 仿人记忆连续性：提升阈值让更多召回记忆能被 LLM 看到，避免关键上下文被截断
    const narrativeRecall = compactPromptBlock(formatNarrativeRecallPrompt(input.narrativeRecall), 800);
    // 工作记忆只保留线程未覆盖的状态；近期原文与 rolling recap 由线程窗口唯一提供。
    const workingMemorySummaryLimit = followUpTurn ? 300 : 600;
    const rawWorkingMemorySummary = compactPromptBlock(
      input.workingMemorySummary ? stripDisplayProtocol(input.workingMemorySummary) : input.workingMemorySummary,
      workingMemorySummaryLimit,
    );
    let conversationCoverage = buildConversationCoverage([]);
    if (input.sessionId) {
      try {
        conversationCoverage = buildConversationCoverage(getChatThreadStore().thread(input.sessionId, ""));
      } catch {
        // 覆盖账本读取失败时保持空集，不影响主回复；不会转而注入第二份近期历史。
      }
    }
    const shortTerm = compileTurnShortTermContext({
      coverage: conversationCoverage,
      workingMemorySummary: rawWorkingMemorySummary,
      sessionTaskContext: shortTermTaskContext,
    });
    const workingMemorySummary = shortTerm.workingMemorySummary;
    const sessionTaskContext = shortTerm.sessionTaskContext;
    // followUpAnchor 追问场景扩容：180 → 400 字，增加指代消解线索
    const followUpAnchorLimit = followUpTurn ? 400 : 180;
    const compactFollowUpAnchor = compactPromptBlock(followUpAnchor, followUpAnchorLimit);
    // extended（schedule_query 7 天视野 5 条 + 引用纪律脚注）行更长，预算放宽，防截断。
    // 2026-12-05：行尾补 taskId、加使用纪律后普通档也常超 400 字——截断会把
    // id= 与「不要主动播报」的约束一起切掉，直接放大原问题，所以两档统一放宽。
    const compactScheduleSnapshot = compactPromptBlock(
      scheduleSnapshot,
      turnUnderstanding?.scheduleQuery === true ? 900 : 700,
    );
    const compactTravelState = compactPromptBlock(travelState, 300);
    // 手机端对话式首启引导（2026-11-07）优先：账号级状态机给出「该接哪一步」
    // 的意图（只给状态，不教措辞），跑完自动消失。引导未激活时回退到原来的
    // 冷启动破冰提示（画像空 + 会话首轮，双重门控，零常驻成本）。
    const introHint = peekOnboardingHintRuntime()?.hintForTurn(input.actorId);
    const onboardingHint =
      introHint ??
      (!hasKnownUser &&
      userText &&
      (input.threadMessageCount == null || input.threadMessageCount <= 1)
        ? "【初次见面】\n你还不认识这位用户。可以自然地了解一个称呼或对方最近在忙什么——问一句就好，别连环盘问，下轮也别重复问。"
        : undefined);

    // 深度优化：工具规划链注入（来自 ToolPlanningCortex），约束 LLM 工具选择顺序和范围
    let toolPlanBlock: string | undefined;
    if (input.toolPlan && input.toolPlan.toolChain.length > 0) {
      try {
        const tp = input.toolPlan;
        const lines: string[] = [
          `【建议工具链】`,
          `任务：${tp.task}`,
          `依据：${tp.reasoning}`,
          `建议按以下顺序调用工具：`,
          ...tp.toolChain.map((t, i) =>
            `  ${i + 1}. ${t.name} — ${t.purpose}${t.critical ? '（关键路径）' : ''}`,
          ),
          // 「预估 token/调用次数」行已删：内部估算值对 LLM 决策无信息量，纯占字符。
        ];
        toolPlanBlock = lines.join("\n");
      } catch (err) {
        console.log(`[PromptContextBuilder] toolPlan 注入失败（忽略）: ${err}`);
      }
    }

    // 在办目标（2026-10-19 三层尺度架构）：GoalBoard 活跃目标摘要，只取前 3 条
    // （裁剪在 provider 内做）。让对话面知道「我正在替用户办这件事」——
    // 这是「同一性」问题，不是主动性问题。无活跃目标时零注入。
    let activeGoalsBlock: string | undefined;
    if (this.activeGoalsProvider) {
      try {
        activeGoalsBlock = this.activeGoalsProvider(input.actorId) ?? undefined;
      } catch (err) {
        console.log(`[PromptContextBuilder] 在办目标注入失败（忽略）: ${err}`);
      }
    }

    // 会话级任务步骤（TaskPlanStore 进程级单例）：本轮有 plan 才注入完整步骤表。
    // 与【在办目标】互补——goal 是跨会话意图，plan 是本会话执行路径（通常几轮内归档）。
    let taskPlanBlock: string | undefined;
    try {
      const planStore = getTaskPlanStore();
      const planKey = taskPlanKey({ actorId: input.actorId, sessionId: input.sessionId });
      if (planStore && planKey) taskPlanBlock = planStore.buildPromptBlock(planKey);
    } catch (err) {
      console.log(`[PromptContextBuilder] 任务步骤注入失败（忽略）: ${err}`);
    }

    const seenMemory = new Set<string>(conversationCoverage.fingerprints);
    const dedupedNarrativeRecall = dedupePromptBlock(narrativeRecall, seenMemory);
    // 对话时间线事实：首次对话/累计轮次/最近对话（ConversationTimelineService，
    // 每轮 turn-lifecycle 更新；无记录返回 null 零注入）。
    let conversationTimeline: string | undefined;
    try {
      conversationTimeline =
        getConversationTimelineService()?.getTimelineForPrompt(input.actorId) ?? undefined;
    } catch (err) {
      console.log(`[PromptContextBuilder] 时间线注入失败（忽略）: ${err}`);
    }

    // 互斥：shortTermTaskContext 非空时跳过 taskContext，避免语义重叠字段同时以完整长度注入
    const effectiveTaskContext = sessionTaskContext ? undefined : taskContext;

    // 当下状态（P0 2026-10-01「顺嘴要贴此刻」）：状态板 current 层格式化注入，
    // 陈旧信号 provider 内自判不注入。失败零阻塞。
    let currentUserState: string | undefined;
    if (this.currentStateProvider) {
      try {
        currentUserState = this.currentStateProvider(input.actorId) ?? undefined;
      } catch (err) {
        console.log(`[PromptContextBuilder] 当下状态注入失败（忽略）: ${err}`);
      }
    }

    // 顺嘴机会（P1 主动性搭车通道）：挂起的 low 意图织入回复末尾。仅对话面
    // （任务面旁注会污染结构化交付）；取走即交付，provider 内自带频控/TTL。
    let turnAside: string | undefined;
    if (this.turnAsideProvider && input.plane === "chat") {
      try {
        turnAside = this.turnAsideProvider(input.actorId) ?? undefined;
      } catch (err) {
        console.log(`[PromptContextBuilder] 顺嘴机会注入失败（忽略）: ${err}`);
      }
    }

    // 事件回忆（L0）：只在对话面、用户出现时间回溯意图且命中真实事件时注入；
    // 无命中零注入，失败静默（事件层不可用不影响本轮 prompt）。
    let eventRecallBlock: string | undefined;
    if (input.plane === "chat" && recallPlan.channels.includes("event")) {
      try {
        eventRecallBlock = buildEventRecallBlock(input.actorId, userText, input.understanding);
      } catch (err) {
        console.log(`[PromptContextBuilder] 事件回忆注入失败（忽略）: ${err}`);
      }
    }

    // 长尾事实召回（structured_facts tail:*）：用户过去表达过的偏好/习惯，
    // 仅在与本轮话题强相关时带出；定位是往事背景，不是本轮指令。
    let tailFactsRecallBlock: string | undefined;
    if (input.plane === "chat" && recallPlan.channels.includes("tailFacts") && !getMemoryComponents().primary) {
      try {
        tailFactsRecallBlock =
          getMemoryComponents().factStore?.renderTailRecallBlock(input.actorId, userText) ??
          undefined;
      } catch (err) {
        console.log(`[PromptContextBuilder] 长尾事实召回失败（忽略）: ${err}`);
      }
    }

    // 用户界面可见面：每轮取最近上报，空则不注入（不写占位、不推断）。
    let clientSurfaces: string | undefined;
    if (this.clientSurfacesProvider) {
      try {
        clientSurfaces = this.clientSurfacesProvider(input.actorId) ?? undefined;
      } catch (err) {
        console.log(`[PromptContextBuilder] 界面可见面注入失败（忽略）: ${err}`);
      }
    }


    const promptMemory: AgentPromptMemoryContext = {
      ...fromKv,
      // 【当前时间】每轮注入（2026-10-07 用户拍板，撤 10-06 按需闸对本块的控制）：
      // 一行动态文本，走动态层不伤 prefix cache；缺它模型会拿「没有注入时间」当
      // 借口拒绝办事（真机实证：「明天天气」轮自称无时间无天气权限）。
      // 【对话时间轴】同样改为每轮注入（2026-10-23 删除按需闸，见 abstract-chat-provider）。
      // 2026-12-27：确定性词表预检索分类器已整体拆除，「要不要联网检索」交还模型
      // 在工具循环里按 system 提示自行调用 search_web/web_search；这里不再有前置证据块。
      currentTime: buildCurrentTimePrompt(new Date(), this.resolveUserTimezone(input.actorId)),
      ...(buildDeviceEnvironmentBlock(input.deviceClass)
        ? { deviceEnvironment: buildDeviceEnvironmentBlock(input.deviceClass) }
        : {}),
      ...(clientSurfaces ? { clientSurfaces } : {}),
      ...(currentUserState ? { currentUserState } : {}),
      ...(turnAside ? { turnAside } : {}),
      ...(fromKv.taskContext || effectiveTaskContext || sessionTaskContext
        ? { taskContext: [fromKv.taskContext, effectiveTaskContext, sessionTaskContext].filter(Boolean).join("\n\n") }
        : {}),
      ...(toneGuidance
        ? { toneGuidance }
        : {}),
      ...(input.personalization?.relationshipGuidance
        ? { relationshipGuidance: input.personalization.relationshipGuidance }
        : {}),
      ...(agentCaps ? { agentCaps } : {}),
      ...(dedupedNarrativeRecall
        ? { narrativeRecall: dedupedNarrativeRecall }
        : {}),
      ...(eventRecallBlock ? { eventRecall: eventRecallBlock } : {}),
      ...(tailFactsRecallBlock ? { tailFactsRecall: tailFactsRecallBlock } : {}),
      // 原始线程已覆盖的近期对话不会在这里产生第二份 Prompt 表示。
      ...(workingMemorySummary ? { workingMemorySummary } : {}),
      ...(onboardingHint ? { onboardingHint } : {}),
      ...(interruptedContext ? { interruptedContext: interruptedContext } : {}),
      ...(compactFollowUpAnchor ? { followUpAnchor: compactFollowUpAnchor } : {}),
      ...(compactScheduleSnapshot ? { scheduleSnapshot: compactScheduleSnapshot } : {}),
      // 在办目标 / 会话步骤（2026-10-19）：只进动态层。goal 进度随步骤变、
      // plan 随执行变，放稳定层会逐轮打断前缀缓存（实测代价 3-4K/轮）。
      ...(activeGoalsBlock ? { activeGoals: activeGoalsBlock } : {}),
      ...(taskPlanBlock ? { taskPlan: taskPlanBlock } : {}),
      ...(compactTravelState ? { travelState: compactTravelState } : {}),
      ...(toolPlanBlock ? { toolPlan: toolPlanBlock } : {}),
      // 承诺板已整体下线（2026-10-23）：不再有未兑现承诺块。待办/承诺类信息
      // 仍经 KV memory_commitments / memory_open_loops 与 epitome 条目注入。
      ...(conversationTimeline ? { conversationTimeline } : {}),
      ...(input.semanticIntent ? { semanticIntent: input.semanticIntent } : {}),
      ...(input.forcedSkills?.length
        ? { forcedSkillDirective: this.buildForcedSkillDirective(input.forcedSkills) }
        : {}),
      // 2026-08-20 修复「对话面第二句说没拿到定位」：
      // 此前 assembleMemory 只用 input.userLocation 提取时区给 currentTime,从未把它
      // 写进 promptMemory。LLM 在对话面查天气/位置类问题时,系统 prompt 缺失
      // 【用户位置】块,工具调用只能传空参,工具返回「没有拿到真实定位」错误,LLM 在
      // 第二句(正文气泡)复述工具错误为「没拿到你的定位」,与同会话前面对话
      // 矛盾。修复:在 promptMemory 顶层注入 userLocation 字段,下游 prompt-builder
      // (行 672/785) 会自动格式化为「【用户位置】\n${userLocation}」块。
      // 注:userIsStatingData 已在 agent-core.ts:846-848 提前过滤「陈述具体数据」
      // 场景,这里不需要再判定。
      ...(input.userLocation ? { userLocation: input.userLocation } : {}),
      ...(residentProfile.block ? { residentProfile: residentProfile.block } : {}),
      ...(this.buildSkillIndexPrompt(userText) ?? {}),
    };

    // 读侧唯一裁决：跨块去重 + 全局预算。各 builder 只负责生产候选，
    // 是否最终进 prompt 由编译器按权威序统一决定（超预算跳过该候选后继续）。
    // Facts and understandings remain typed all the way to rendering. Markdown is only
    // a projection, not a second fact authority. Lists must not bypass selection/budget.
    const compiled = compileMemoryContext(promptMemory,
      Date.now(), recallPlan.budgetChars, {
        candidates: typedCandidates,
        conversationFingerprints: conversationCoverage.fingerprints,
        residentFingerprints: new Set(residentProfile.fingerprints),
      });
    try {
      recordMemoryInjectionTrace(input.actorId, input.sessionId ?? "", userText, profileRecallRevision(input.actorId), compiled.trace);
      persistMemoryInjectionTrace(input.actorId, input.sessionId ?? "", userText, profileRecallRevision(input.actorId), compiled.trace);
    } catch { /* diagnostics must not affect the reply */ }
    if (compiled.dedupedLines > 0 || compiled.droppedFields.length > 0) {
      console.log(
        `[mem-compile] actor=${input.actorId} deduped=${compiled.dedupedLines} ` +
          `dropped=[${compiled.droppedFields.join(",")}] chars=${compiled.chars}/${compiled.budgetChars}`,
      );
    }
    const finalMemory = compiled.memory;

    // 恒带字段保真：称呼这类「每轮都要用」的字段必须在最终 prompt 里至少出现
    // 一次。校验对象只能是真正进 prompt 的注入位（常驻画像稳定块 + 编译后的
    // 【当前状态】动态块）——候选块本身不进 prompt。
    const constantFieldValues = new Map<string, string>();
    for (const field of SNAPSHOT_CONSTANT_FIELDS) {
      const legacyFact = components.factStore?.getFact(input.actorId, field);
      if (legacyFact) {
        constantFieldValues.set(field, legacyFact.value);
        continue;
      }
      const primaryFact = components.primary
        ?.listFacts(input.actorId, { status: "active", limit: 100 })
        .find((f) => f.predicate === field && f.temporal === "current");
      if (primaryFact) constantFieldValues.set(field, primaryFact.value);
    }
    this.checkResidentProfileFields(
      constantFieldValues,
      [finalMemory.residentProfile, finalMemory.memoryCurrentState].filter(Boolean).join("\n"),
    );

    // 防召回循环：登记本轮实际注入的记忆条目。写入整合链路
    // （memory-consolidation-service）会据此过滤"模型复述注入记忆"产生的
    // 回声候选——注入回上下文的内容不再被提取为新记忆（OpenClaw 2.0 同款结构）。
    try {
      markInjectedMemory(input.actorId, finalMemory.residentProfile);
      markInjectedMemory(input.actorId, finalMemory.memoryCurrentState);
      markInjectedMemory(input.actorId, finalMemory.memoryPending);
      markInjectedMemory(input.actorId, finalMemory.memoryRecall);
    } catch (err) {
      console.log(`[PromptContextBuilder] 注入记忆登记失败（忽略）: ${err}`);
    }

    // 注入 prompt 前对 memory/facts 等用户内容字段做 PII 脱敏（手机号/邮箱/IP/身份证/银行卡）
    return this.redactMemoryFields(finalMemory);
  }

  private buildTypedProfileCandidates(
    input: BuildPromptContextInput,
    resident: ResidentCoreProfile = EMPTY_RESIDENT_PROFILE,
  ): MemoryContextCandidate[] {
    const query = input.userText?.trim() ?? "";
    const times = requestedProfileTimes(query);
    const result = new Map<string, MemoryContextCandidate>();
    try {
      const components = getMemoryComponents();
      const store = components.factStore;
      const fields = new Set(store?.matchFactsInText(input.actorId, query).map((fact) => fact.field) ?? []);
      const suppressed = peekMemorySuppressionStore()?.suppressedFields(input.actorId) ?? new Set<string>();
      const packet = validProfileRecallPacket(input.profileRecall, input.actorId, query, input.sessionId) ? input.profileRecall : undefined;
      // 单一事实源：主库有该用户事实时，画像事实只来自统一召回内核（packet）；旧 factStore 仅作主库为空时的迁移期兜底。
      const primary = components.primary;
      let primaryActive: MemoryFact[] = [];
      let primaryActiveFields = new Set<string>();
      if (primary) {
        try {
          primaryActive = primary.listFacts(input.actorId, { status: "active", limit: 500 })
            .filter((f) => f.temporal === "current" && (f.entity || "user") === "user");
          primaryActiveFields = new Set(primaryActive.map((f) => f.predicate));
        } catch { /* ignore */ }
      }
      const primaryHasData = primaryActiveFields.size > 0;
      // 主库长期事实不再每轮预取；本轮事实画像只走稳定层常驻核心画像，其余由模型按需调 brain.recall
      const primarySync = { candidates: [] as MemoryContextCandidate[], activeCurrentFields: primaryHasData ? primaryActiveFields : new Set<string>() };
      const isLegacyFact = (c: MemoryContextCandidate) => c.source === "fact" && c.kind !== "memory_primary" && c.field &&
        c.temporal === "current" && primarySync.activeCurrentFields.has(c.field);
      for (const candidate of packet?.candidates ?? []) {
        if (isLegacyFact(candidate)) continue;
        if (candidate.field && suppressed.has(candidate.field) && !candidate.explicit) continue;
        result.set(candidate.id, candidate);
      }
      for (const c of primarySync.candidates) {
        // 与 packet 同 id 时保留 packet 的显式标记（OR），合并 relevance 取较高者
        const prev = result.get(c.id);
        result.set(c.id, prev ? { ...c, explicit: c.explicit || prev.explicit, relevance: Math.max(c.relevance, prev.relevance), required: c.required || prev.required } : c);
      }
      // 主库存在时，长尾事实只认统一召回内核 packet；「常驻核心画像」已独立渲染进
      // 稳定层最底部（agent/resident-profile.ts，慢变快照），不再作为 typed 候选进
      // 本轮动态编译器——否则既会和稳定块双写，又占 1200 字预算挤掉本轮召回。
      const pool = primary ? [] : profileFactsForQuery(store, input.actorId, query);
      const availableFields = new Set(pool.map((fact) => fact.field));
      for (const fact of pool) {
        // 主库已有该谓词 active current 值时，legacy structured_facts 旧值不再重复/冲突注入
        if (fact.temporal === "current" && primarySync.activeCurrentFields.has(fact.field)) continue;
        const resident = SNAPSHOT_CONSTANT_FIELDS.includes(fact.field) && fact.temporal === "current";
        const explicit = fields.has(fact.field) || profileFieldMatchesNeed(fact.field, query, availableFields) || (fact.value.length >= 2 && query.includes(fact.value));
        if (!resident && (!explicit || !times.has(fact.temporal))) continue;
        if (!sensitiveMemoryAllowed(fact.category, fact.field, query)) continue;
        if (suppressed.has(fact.field) && !explicit) continue;
        const candidate = factCandidate(fact, resident ? 1 : 0.99, resident ? "resident_address" : "lexical", explicit);
        candidate.required = resident;
        if (suppressed.has(fact.field) && candidate.metadata) candidate.metadata = { ...candidate.metadata, usagePolicy: "only_when_asked" };
        result.set(candidate.id, candidate);
      }
      if (!primary) {
        for (const note of components.understandingStore?.matchTopicsInText(input.actorId, query) ?? []) {
          if (!sensitiveMemoryAllowed("", `${note.topic} ${note.note}`, query)) continue;
          result.set(note.id, understandingCandidate(note, 0.97, "lexical", true));
        }
      }
      const life = primary ? null : components.lifeModel;
      const entities = life?.matchEntitiesInText(input.actorId, query) ?? [];
      const selfId = life?.findEntityByName(input.actorId, "我")?.id;
      const edges = life?.getEdges(input.actorId, { status: "active" }).filter((edge) => edge.kind !== "self_agent" && edge.fromEntityId === selfId) ?? [];
      const names = new Map((life?.listEntities(input.actorId) ?? []).map((entity) => [entity.id, entity]));
      for (const edge of edges) {
        const entity = names.get(edge.toEntityId);
        if (!entity || edge.sensitivity === "sensitive" || entity.sensitivity === "sensitive") continue;
        if (!entities.some((hit) => hit.id === entity.id) && !(edge.subKind && query.includes(edge.subKind))) continue;
        result.set(edge.id, { id: edge.id, source: "relationship", section: "state", text: `用户的${edge.subKind ?? edge.kind}：${entity.canonicalName}`,
          explicit: true, relevance: 0.94, reason: "explicit_relationship", confidence: Math.min(edge.confidence, entity.confidence), metadata: readClaimMetadata(null) });
      }
      // 程序性记忆（做事规则）和「我和他之间」记忆行与其它候选一起进编译器：
    // 统一走预算/去重/injection trace/回声防护，不再在编译后直接追加。
    try {
      const primaryForRecall = components.primary;
      if (primaryForRecall && query) {
        const procs = primaryForRecall.searchProcedures(input.actorId, query, { limit: 3 });
        for (const p of procs) {
          const id = `proc:${p.id}`;
          result.set(id, {
            id, source: "recall", section: "recall",
            text: `用户此前的做事要求（仅在适用时照做）：${p.instruction}`,
            relevance: 0.84, reason: "procedure", explicit: false, updatedAt: p.updatedAt,
          });
        }
      }
      if (query) {
        const docLines = pickMemoryDocLines(getMemoryDocStore().peekText(input.actorId), query, 3);
        for (const line of docLines) {
          const id = `mdoc:${contentRevision(line)}`;
          result.set(id, {
            id, source: "recall", section: "recall",
            text: `我们之间：${line}`,
            relevance: 0.8, reason: "memory_doc", explicit: false,
          });
        }
      }
    } catch { /* 附加候选失败不影响主召回 */ }
    const interests = this.interestListProvider?.(input.actorId);
      for (const raw of interests?.split("\n") ?? []) {
        const topic = raw.replace(/^[-*]\s*/, "").split(/[：:（(｜|]/)[0]?.trim();
        if (!topic || topic.length < 2 || !query.includes(topic)) continue;
        const id = `interest:${contentRevision(raw)}`;
        result.set(id, { id, source: "profile", section: "state", text: `关注话题：${raw.replace(/^[-*]\s*/, "")}`,
          relevance: 0.9, explicit: true, reason: "explicit_interest", metadata: readClaimMetadata(null) });
      }
    } catch { /* unavailable memory is not permission to invent one */ }
    // 已进稳定层【常驻画像】的事实不再作为本轮动态候选注入（同一事实双写 = 既浪费
    // 动态预算又让模型把同一件事读两遍）；编译器还会按 residentFingerprints 拦同源行。
    for (const id of resident.factIds) result.delete(id);
    return [...result.values()].filter((candidate) => admitProfileCandidate(input.actorId, candidate));
  }

  /**
   * 恒带字段保真检查（2026-11-13；2026-12-27 随常驻画像迁稳定层更新）。
   *
   * 「称呼」是每轮回复都要用的字段（SNAPSHOT_CONSTANT_FIELDS）。它必须在本轮
   * prompt 里**至少出现一次**：通常在稳定层【常驻画像】块里（主库路径），
   * 或在编译器【当前状态】动态块里（legacy 路径）。两处都缺 = 这一轮 Agent
   * 不知道该怎么称呼用户——这正是「称呼：王哥 剔掉了」担心的后果。
   *
   * 这里只告警不改数据：真出现缺失，说明渲染链路上有别的 bug，应该被看见
   * 而不是被静默补值掩盖。
   */
  private checkResidentProfileFields(
    injectedValues: ReadonlyMap<string, string>,
    renderedBlock: string | undefined,
  ): void {
    if (injectedValues.size === 0) return;
    const text = renderedBlock ?? "";
    for (const field of SNAPSHOT_CONSTANT_FIELDS) {
      const value = injectedValues.get(field);
      if (!value) continue;
      if (!text.includes(`${field}：${value}`)) {
        console.warn(
          `[PromptContextBuilder] 恒带字段「${field}」在本轮 prompt 中缺失` +
            `（常驻画像/当前状态块里都找不到「${field}：${value}」）`,
        );
      }
    }
  }

  /**
   * 用户显式选择的技能指令块：把「必须用这个技能」从模型自觉变成本轮硬约束。
   * 技能显示名取自 SkillManager，缺失时回退工具名（不阻断执行）。
   */
  private buildForcedSkillDirective(forcedSkills: readonly string[]): string {
    const labels = forcedSkills.map((name) => {
      const label = this.deps.skillManager?.get(name)?.displayName ?? name;
      // 被复合工具收编的技能/旧工具名（travel.plan-itinerary → travel + action=plan）：
      // 直接告诉模型真实工具与动作，避免点名后还在找不存在的同名工具而犹豫。
      const inv = compositeInvocationForAbsorbedTool(name);
      return inv ? `${label}（调用 ${inv.tool}，action=${inv.action}）` : label;
    });
    return (
      `【本轮指定技能·最高优先级】\n本轮必须使用：${labels.join("、")}。\n` +
      "动作顺序：本轮只调用这一个工具——在它之前不要输出面向用户的正文、不要先追问（缺的信息按用户原话交给工具处理），" +
      "也不要先或并行调用搜索、比价、天气查询、能力查询等任何其它工具（该工具一次会给出完整结果，拿到回执后再决定要不要补别的）；" +
      "不得自行手写结果、不得跳过工具或改用其它路径替代；拿到回执后再决定要说什么，工具回执是唯一事实源。"
    );
  }

  /**
   * 构建可复用技能轻量索引（Level 0 渐进式召回）。
   *
   * 参考 skill_index 设计：只注入 name + description + skillType + tags 的
   * 紧凑列表（上限 20 条 / 总 500 字符），不含 doc 全文。让 LLM 感知"我有这些
   * 沉淀的技能"，遇到相关任务时先用 skill.view 工具加载全文（Level 1）再复用。
   *
   * 2026-09-29 P0-1：技能索引在稳定层，按本轮 userText 相关性重排会让稳定层
   * 逐轮变字节（同 grounded 标记问题）。改为纯名称序（确定性），技能发现走
   * Level 1 的 skill.view 按需加载，不依赖索引排序的先后。
   */
  private buildSkillIndexPrompt(_userText: string | undefined): { skillIndex: string } | undefined {
    if (!this.deps.skillManager) return undefined;
    let manifests;
    try {
      manifests = this.deps.skillManager.list(true);
    } catch {
      return undefined;
    }
    if (!manifests || manifests.length === 0) return undefined;

    const sorted = [...manifests].sort((a, b) => a.name.localeCompare(b.name));

    const lines: string[] = [];
    for (const m of sorted.slice(0, 20)) {
      const skillType = m.skillType ?? "code";
      const desc = m.description.replace(/\s+/g, " ").slice(0, 80);
      const tags = (m.tags ?? []).slice(0, 3).join("/");
      lines.push(`- ${m.name}（${skillType}）：${desc}${tags ? `｜${tags}` : ""}`);
    }
    const indexBlock = lines.join("\n");
    if (indexBlock.length > 500) {
      // 超出上限：按行截断到 500 字符
      const truncated: string[] = [];
      let len = 0;
      for (const line of lines) {
        if (len + line.length + 1 > 500) break;
        truncated.push(line);
        len += line.length + 1;
      }
      return {
        skillIndex: `【可复用技能索引】\n${truncated.join("\n")}`,
      };
    }
    return {
      skillIndex: `【可复用技能索引】\n${indexBlock}`,
    };
  }

  /**
   * 对注入 prompt 的 memory/facts 等用户内容字段做 PII 脱敏。
   * 覆盖承载用户记忆/事实/画像的字段（手机号→***PHONE***、邮箱→***EMAIL***、
   * IP→***IP***、身份证→***ID***、银行卡→***BANK***）。
   * 不脱敏能力说明/时间/人格内核等非用户内容字段。
   */
  private redactMemoryFields(ctx: AgentPromptMemoryContext): AgentPromptMemoryContext {
    const redact = (v: string | undefined): string | undefined =>
      v ? redactSensitiveText(v) : undefined;
    return {
      ...ctx,
      residentProfile: redact(ctx.residentProfile),
      memoryCurrentState: redact(ctx.memoryCurrentState),
      memoryPending: redact(ctx.memoryPending),
      memoryRecall: redact(ctx.memoryRecall),
      memoryCommitments: redact(ctx.memoryCommitments),
      reminderDeliveryReceipt: redact(ctx.reminderDeliveryReceipt),
      narrativeRecall: redact(ctx.narrativeRecall),
      taskContext: redact(ctx.taskContext),
      travelState: redact(ctx.travelState),
      workingMemorySummary: redact(ctx.workingMemorySummary),
      journalRecall: redact(ctx.journalRecall),
    };
  }

  private hasMemoryContent(memory: AgentPromptMemoryContext): boolean {
    return (
      Boolean(memory.persona) ||
      Boolean(memory.residentProfile) ||
      Boolean(memory.memoryCurrentState) ||
      Boolean(memory.memoryPending) ||
      Boolean(memory.memoryRecall) ||
      Boolean(memory.agentCaps) ||
      Boolean(memory.narrativeRecall) ||
      Boolean(memory.memoryCommitments) ||
      Boolean(memory.memoryOpenLoops) ||
      Boolean(memory.interruptedContext) ||
      Boolean(memory.userLocation) ||
      Boolean(memory.taskContext) ||
      Boolean(memory.relationshipGuidance) ||
      Boolean(memory.toneGuidance) ||
      Boolean(memory.followUpAnchor) ||
      Boolean(memory.scheduleSnapshot) ||
      Boolean(memory.travelState) ||
      Boolean(memory.toolPlan) ||
      Boolean(memory.skillIndex) ||
      Boolean(memory.forcedSkillDirective) ||
      Boolean(memory.currentTime) ||
      Boolean(memory.deviceEnvironment) ||
      Boolean(memory.clientSurfaces) ||
      Boolean(memory.workingMemorySummary) ||
      Boolean(memory.semanticIntent)
    );
  }

  /**
   * 会话技能工具公开入口（2026-10-10 P0-1）：对话面语料装配
   * （agent-core.buildChatLaneExplicitOpts）需要把技能工具并进语料，
   * 否则技能族（travel.* / alipay.* / merchant.* … 全部技能）在对话面
   * 既不可见、也进不了延迟目录（tool_discover 召回不到）。
   * 与 build() 产出的 chatToolsExtra 同一数据源，调用方负责按名去重。
   */
  getChatSkillTools(actorId: string): ChatCompletionTool[] {
    return this.sessionSkillTools(actorId) ?? [];
  }

  private sessionSkillTools(actorId: string): ChatCompletionTool[] | undefined {
    const tools: ChatCompletionTool[] = [];
    if (this.deps.skillManager) {
      const sessionTools = buildSessionSkillChatTools(this.deps.skillManager);
      tools.push(...sessionTools);
    }
    // 技能管理工具（skill.list / skill.view / skill.manage）始终暴露：
    // 让 LLM 自主查询轻量索引、按需加载 procedural 全文、沉淀/修补经验。
    // 与 PromptContextBuilder.buildSkillIndexPrompt 的 Level 0 索引配套使用。
    tools.push(...SKILL_MANAGE_CHAT_TOOLS);
    return tools.length ? tools : undefined;
  }
}
