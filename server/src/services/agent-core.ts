import { randomUUID } from "node:crypto";

import {
  buildPersonaMoodBlock,
  resolvePersonaMood,
  resolveRelationshipTier,
} from "../agent/persona-core.js";
import { buildPersonaPrompt } from "../agent/soul-store.js";
import { AGENT_NAME_KV_KEY, buildIdentityNameLine, parseAgentIdentityKv } from "./agent-identity.js";
import { TurnBudget } from "../agent/turn-budget.js";
import { normalizeSentence, sentenceSet, stripSentencesAlreadySaid } from "../utils/text.js";
import { buildLlmUnavailableFallback } from "../utils/llm-error-fallback.js";
import type { ComputeQuotaService } from "./compute-quota-service.js";
import type { AgentMemorySyncService } from "./agent-memory-sync-service.js";
import type { ToolMediaCard, ToolRegistry } from "../tools/tool-registry.js";
import type { VirtualPhoneService } from "./virtual-phone-service.js";
import type { ScheduleTaskService } from "./schedule-task-service.js";
import type { PhoneBridgeCoordinator } from "./phone-bridge-coordinator.js";
import type { LocationCoordinator } from "./location-coordinator.js";
import type { ActorContextService } from "./actor-context-service.js";
import type { LocationHistoryService } from "./location-history-service.js";
import type { PlaceSemanticsService } from "./place-semantics-service.js";
import type { TaskCompletionPushPort } from "./task-completion-push.js";
import { getHistoryLanding } from "../proactivity/history-landing.js";
import type { TurnLocationHook } from "./turn-location-hook.js";
import { selectPromptLocation, shouldAwaitTurnLocationRefresh } from "./turn-location-hook.js";
import { getAgentRuntimeConfig } from "../agent/agent-runtime-config.js";
import { planMemoryRecall, type MemoryRecallPlan } from "../agent/recall-planner.js";
import { seedIdentityMarkdown } from "../agent/identity-markdown-seeder.js";
import { isActorDisabled } from "./user-disable-gate.js";

/**
 * 本模式职责人格（chat/task 双面差异化 persona）。
 *
 * 设计动机：对话面与任务面是同一套基座人格的两个"脑"，但职责不同——由 agent-core
 * 依据路由 mode 在 system prompt 中注入各自【本模式职责】块，让同一人格各有侧重：
 * - CHAT_PLANE_ROLE_GUIDANCE：偏对话流畅与活人感。负责闲聊、节奏衔接、轻量直答；
 * - TASK_PLANE_ROLE_GUIDANCE：偏逻辑推理与工具调用。负责后台任务、多步收敛、
 *   产出可复述的事实结论。
 * 对应「每轮只一个脑主导」：chat 对话面直答；task 任务面用工具办。
 */
// 2026-09-23：三个职责指导语迁至 agent/role-guidance.ts（内容在该模块演进），
// 此处保留引用；迁出原因见该模块头注（评测台架需与生产共享同一份源字符串）。
export { CHAT_PLANE_ROLE_GUIDANCE, TASK_PLANE_ROLE_GUIDANCE, FOREGROUND_ROLE_GUIDANCE } from "../agent/role-guidance.js";
import { CHAT_PLANE_ROLE_GUIDANCE, TASK_PLANE_ROLE_GUIDANCE, FOREGROUND_ROLE_GUIDANCE } from "../agent/role-guidance.js";

/**
 * 前台小工具集白名单（2026-09-06 P0 修复，原生 function calling）。
 *
 * 契约：前台可见工具为提醒/日程直写（calendar 且 action=create，
 * 2026-09-08：简单写操作对话面当场办成，不派后台、不出任务回执）+
 * task.dispatch（派后台）+ search_web（快查），以 explicit profile 注入
 * （chatToolsBuiltin 即最终可见集，无延迟目录、无 contextual 筛选）。
 * schema 常驻换来"写动作/派发/查证走 API 结构化 tool_calls 通道"——替代依赖
 * 模型自觉遵守的 [dispatch:...] 文本协议。
 * 注册表侧 task.dispatch 的 launch 回调由 bootstrap 晚绑定（create-app-services）。
 */
let _foregroundToolWhitelist: ChatCompletionTool[] | null = null;
const FOREGROUND_INLINE_TOOL_NAMES = new Set(["calendar"]);
/**
 * 日历/提醒创建类工具（2026-09-24）：本轮任一成功返回 → 该轮按「办妥确认轮」
 * 执法回复风格闸（不吃结构豁免），堵"订阅确认写成五段导购"的废话出口。
 */
/** 确认轮工具集（WS 层同源消费：分泡轮说话算话裁决的确认轮例外，见 bubble-tracker.ts） */
export const CALENDAR_CONFIRM_TOOLS = new Set(["calendar"]);
function getForegroundChatToolWhitelist(userText?: string): ChatCompletionTool[] {
  const base = (() => {
    if (_foregroundToolWhitelist) return _foregroundToolWhitelist;
    const searchWeb = getBuiltinAgentChatTools().filter(
      (tool) =>
        tool.type === "function" &&
        (tool.function?.name === "web_search" || tool.function?.name === "web_fetch"),
    );
    const inlineWriteTools = getBuiltinAgentChatTools().filter(
      (tool) =>
        tool.type === "function" && tool.function && FOREGROUND_INLINE_TOOL_NAMES.has(tool.function.name),
    );
    const backgroundTask = getBuiltinAgentChatTools().find(
      (tool) => tool.type === "function" && tool.function?.name === "background_task",
    );
    _foregroundToolWhitelist = [
      ...inlineWriteTools,
      ...(backgroundTask ? [backgroundTask] : []),
      ...searchWeb,
    ];
    return _foregroundToolWhitelist;
  })();
  return base;
}

/**
 * fast 对话模式的单次输出 token 上限。
 * 默认关闭（不传 max_tokens）：fast 也承担复杂任务完成后的对外汇报，需保留足够的表述空间；
 * 如需重新限制，显式设 FAST_MAX_OUTPUT_TOKENS 为正整数即可（0 表示关闭）。
 */
function chatMaxOutputTokens(): number | undefined {
  const raw = process.env.FAST_MAX_OUTPUT_TOKENS?.trim();
  if (!raw) return undefined;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/**
 * 对话面工具波次（2026-11-10 取消上限，与主流 agent 对齐）。
 *
 * 曾经的三道闸（执行面写死 3 波、env 夹 1-4、fastProfile→1）全部删除：多步任务
 * （比价 → 结算 → 确认 → 支付、查页 → 改参 → 再查）没有固定轮数可言，写死
 * 波次只会把链路腰斩在中间。现在循环的唯一出口是模型不再发 tool_calls，
 * 可靠性靠单工具超时 + 轮内去重 + 用户可打断，而不是"跑够几轮就砍"。
 * 因此这里不再有 AGENT_CHAT_LANE_MAX_ROUNDS，也不再向 toolLoop 传 maxRounds。
 */

import type { AgentReply } from "../agent/types.js";
import { PromptContextBuilder, formatNarrativeRecallPrompt } from "../agent/prompt-context-builder.js";
import { prefetchUnifiedRecall } from "../agent/unified-recall.js";
import type { SkillManager } from "../skills/index.js";
import type { MoodInferenceService } from "./mood-inference-service.js";
import type { ClientPushPort } from "../ports/client-push-port.js";
import type { LifeSignalHubService } from "./life-signal-hub-service.js";
import { ServerEventType } from "../protocol.js";
import type {
  PersonalizationPromptSlice,
  UserPersonalizationService,
} from "./user-personalization/user-personalization-service.js";
import {
  type TaskExecutionPlan,
  planExecuteSessionId,
  runPlanExecuteLoop,
  shouldPlanExecute,
} from "../agent/plan-execute-loop.js";
import type {
  AgentStreamOptions,
  ChatToolExecutionContext,
  ChatUserTurn,
  ExternalChatProvider,
  StreamDeltaHandler,
  ToolExecutedInfo,
  ToolExecuteStartInfo,
  ToolLoopAfterBatchInfo,
  VisionFrame,
} from "../external-model/types.js";
import type { ActorModelBindingStore } from "../external-model/actor-model-bindings.js";
import { noteSessionActor } from "../external-model/unified-llm.js";
import {
  createChatProviderResolver,
  type ChatProviderResolver,
} from "../external-model/chat-provider-resolver.js";
import {
  isApologyStyleFallback,
  FALLBACK_TEXT_BACKGROUND_FAILED,
  buildTaskFailureNotice,
} from "../external-model/fallback-texts.js";
import {
  buildDomainPreloadTools,
  buildResidentTools,
  buildResidentSlimTools,
  dedupeToolsByName,
  isStaticToolArchEnabled,
  isToolRecallEnabled,

  toolsMatchingCapabilityBeam,
} from "../external-model/tool-exposure-sets.js";
import { getPromotedToolNames } from "../tools/tool-search/tool-promotion.js";
import { toolsInDomain } from "../tools/tool-search/tool-category.js";
import { getBuiltinAgentChatTools } from "../external-model/openai-compatible-tool-loop.js";
import { compositeInvocationForAbsorbedTool } from "../external-model/composite-chat-tools.js";
import { describeMemoryAge, semanticFingerprint } from "./memory-record-utils.js";

/** 记忆 domain → 注入 prompt 时的中文类型标签（分类显性化，P4）。 */
const MEMORY_DOMAIN_LABELS: Record<string, string> = {
  episodic: "事件",
  semantic: "事实",
  procedural: "技能",
  emotional: "情绪",
  narrative: "经历",
  relationship: "关系",
  world: "状态",
  personality: "特质",
};
import type { NarrativeMemoryPort } from "./narrative-memory-port.js";
import type { ShortTermMemoryGatewayService } from "./short-term-memory-gateway.js";
import { getDailyJournalService } from "./daily-journal-service.js";
import { resolveUserLocationPrompt } from "../services/user-location-service.js";
import type { ClientLocationWire } from "../types/client-location.js";
import { type LlmExecutionMode, type RouteDecision, buildUnifiedTurnDecision } from "../agent/task-router.js";
import {
  isForegroundDispatchMode,
  isForegroundTagProtocolEnabled,
} from "../agent/task-router.js";
import {
  isSessionBudgetExceeded,
  isDailyBudgetExceeded,
} from "./llm-budget-guard.js";
import { extractContentSummaryCard } from "./content-summary-service.js";
import {
  allImageCardsHaveCaption,
  attachTravelItineraryCard,
  attachVideoMediaMarker,
  buildCaptionedRenderBlocks,
  buildInterleavedRenderBlocks,
  isFlatImageGallery,
  dedupMediaCards,
  extractMediaCards,
  resolveVideoMediaSource,
  stripResidualRenderDeclarations,
  splitMediaCardsByTopic,
  hideUnrenderedMediaCardsFromLibrary,
  type MediaCardItem,
} from "./tool-result-processor.js";
import { captionMediaCards, isImageCaptionEnabled } from "./image-caption-service.js";
import { normalizeReplyCardLayout, buildReplyBlocks, extractNextUpSuggestions } from "./reply-envelope.js";
import {
  buildRenderEnvelope,
  expandEnvelopeToDoneFields,
  compactEnvelopeForWire,
} from "../render/protocol.js";
import { createStreamMarkerGuard } from "../utils/stream-marker-guard.js";
import { attachTravelBriefCard, resolveTravelReceipt } from "./deterministic-card-chain.js";
import { TASK_PLANE_FALLBACK_BUDGET } from "../agent/task-router.js";
import { isActionableTaskRequest } from "../agent/task-intent.js";
import { isDirectCurrentTimeQuestion, isMediaOnlyRequest, type TravelPlanRequest } from "../agent/realtime-search-query.js";
import { needsToolChoiceRequired } from "../gateway/forced-tool.js";
import { buildCurrentTimePrompt } from "../agent/prompt-builder.js";
import {
  isExplicitNoWebRequest,
  filterWebSearchTools,
  filterTextSearchTools,
  filterMediaModalityTools,
  NO_WEB_TURN_NOTE,
} from "../agent/web-search-consent.js";
import { recordBackgroundOutcome } from "./task-plane-metrics.js";
import {
  DispatchTagStreamFilter,
  parseDispatchTags,
  stripDispatchTags,
} from "../agent/dispatch-tag.js";
import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { TaskTier, buildModelOverrideOpts } from "../config/model-routing.js";
import type { BrainCenter } from "../brain/index.js";
import type { EmotionVector, MemoryRecallItem } from "../brain/types.js";
import { parseAgentAccessMode, type AgentAccessMode } from "../agent/agent-access-mode.js";
import { TurnLifecycle } from "../agent/turn-lifecycle.js";
import {
  resolvePrimaryChatSessionId,
  resolveTurnSessionId,
  isNotesChatSessionId,
} from "../agent/master-chat-session.js";
import { getChatThreadStore } from "../external-model/chat-thread-store.js";
import { stripInternalControlTags, ToolIntentWithoutToolsError } from "../external-model/stream-chat-helpers.js";
import { AgentTaskOrchestrator } from "./agent-task-orchestrator.js";
import type { AgentTaskOrchestratorDeps, RunTaskOptions } from "./agent-task-orchestrator.js";
import type { AgentTask } from "./agent-task-types.js";
import { getAgentTaskStore } from "./agent-task-store.js";
import { getRuntimeKernel } from "../agent/runtime-kernel.js";
import { getTaskHub } from "../task-plane/task-hub.js";
import { broadcastTaskUpdate } from "../task-plane/task-events.js";
import { acquireBgTaskSlots } from "./actor-quota.js";
import { ToolContextFactory } from "../agent/execution/tool-context-factory.js";
import { createDelegationPlane } from "../delegation/bootstrap.js";
import { deliverDelegationResult } from "../delegation/completion-delivery.js";
import { pushApprovalCardToThread } from "./approval-chat-card.js";
import type { JobRecord } from "../delegation/job-store.js";
import { getDataDir } from "../config/data-dir.js";
import { join } from "node:path";
import { getTurnWalService } from "./turn-wal-service.js";
import { filterSubagentOwnedTools, isSubagentFaceActive } from "../agents/face.js";
import { subagentSlotForPrivateTool } from "../agents/registry.js";
import { resolveSubagentMode, type DelegationPlane } from "../delegation/plane.js";
import { CODE_SANDBOX_CHAT_TOOLS } from "../tools/capability-modules/code-sandbox/chat-tools.js";
import { getToolCallGuard } from "./tool-call-guard.js";
import { TurnFinalizer } from "../agent/execution/turn-finalizer.js";
import { ToolPolicyResolver } from "../agent/execution/tool-policy-resolver.js";
import { appendLearningDecisionGuidance } from "../agent/execution/narrative-recall-composer.js";

export type { AgentReply } from "../agent/types.js";

/**
 * forcedSkills 名称 → 本轮必须可见的工具名集合。
 *
 * forcedSkills 传的是技能/旧细分工具名（`travel.plan-itinerary`、卡片按钮载荷等），
 * 模型侧只暴露复合工具（`travel` + action=plan）。按名精确匹配前先归一到复合
 * 宿主工具名，保证「点名了就必须在手上」对复合收编技能同样成立。
 */
function createPrivateToolSchemaResolver(toolRegistry: ToolRegistry | undefined): (tool: string) => Record<string, unknown> | undefined {
  let cache: Map<string, Record<string, unknown>> | null = null;
  return (tool: string) => {
    if (!cache) {
      cache = new Map<string, Record<string, unknown>>();
      const ingest = (list: Array<{ function?: { name?: string; parameters?: unknown } }>) => {
        for (const item of list) {
          const name = item.function?.name;
          const params = item.function?.parameters;
          if (name && params && typeof params === "object") cache!.set(name, params as Record<string, unknown>);
        }
      };
      try { ingest(getBuiltinAgentChatTools() as never); } catch { /* 忽略单源异常 */ }
      try { ingest(CODE_SANDBOX_CHAT_TOOLS as never); } catch { /* 忽略 */ }
      const sm = toolRegistry?.getSkillManager();
      if (sm) {
        for (const manifest of sm.list(true)) {
          const params = (manifest as unknown as { parameters?: unknown }).parameters;
          if (manifest.name && params && typeof params === "object" && !cache.has(manifest.name)) {
            cache.set(manifest.name, params as Record<string, unknown>);
          }
        }
      }
    }
    return cache.get(tool);
  };
}

function resolveForcedToolNames(forcedSkills: readonly string[] | undefined): Set<string> {
  const wanted = new Set<string>();
  for (const raw of forcedSkills ?? []) {
    const name = raw.trim();
    if (!name) continue;
    wanted.add(name);
    const host = compositeInvocationForAbsorbedTool(name)?.tool;
    if (host) wanted.add(host);
  }
  return wanted;
}

// P0 时间窗口查询感知的词表加料（TIME_WINDOW_WORD_RE / EVENT_INQUIRY_RE /
// META_CONVERSATION_RECALL_RE / enrichMemoryRecallQuery）已随词表判定退役
// （2026-10-10）：召回触发由 understanding 闸单点承担，检索 query 回归用户
// 原文——recall-gate 原则「禁止加料，加料是召回串台的根因」。

export type HandleUserMessageOptions = {
  onAssistantDelta?: StreamDeltaHandler;
  onExternalToolExecuteStart?: (info: ToolExecuteStartInfo) => void;
  onExternalToolExecuted?: (info: ToolExecutedInfo) => void;
  onToolLoopAfterBatch?: (info: ToolLoopAfterBatchInfo) => void;
  onBackgroundAssistantDelta?: (info: { messageId: string; delta: string; source: string }) => void;
  onBackgroundAssistantDone?: (info: { messageId: string; finalText: string; source: string }) => void;
  /**
   * 工具执行中途向聊天流推送媒体卡片（如购物登录/支付二维码）。
   * WS 聊天主路径装配（chat.media_ready 挂到当前流式回复）；程序化调用方缺省为空。
   */
  pushMediaCards?: (cards: ToolMediaCard[]) => boolean | void;
  /**
   * Agent 浏览器工作预览帧（2026-11-12）：agent_browser 无头执行每步后推页面
   * 截图（agent.browser.preview 事件）。WS 聊天主路径装配；程序化调用方缺省为空。
   */
  pushBrowserPreview?: (frame: {
    sessionId: string;
    action: string;
    url: string;
    imageBase64: string;
    mode: string;
  }) => boolean | void;
  chatUserMessageId?: string;
  userId?: string;
  clientIp?: string;
  clientLocation?: ClientLocationWire;
  /**
   * 发送消息的设备类别（2026-10-07）：desktop | mobile。WS 层从连接注册表取
   * （session.init 自报 platform），注入【运行环境】块让模型感知手机/电脑——
   * 手机端回复要短、不引导桌面操作；缺省不注入（程序化调用方/旧客户端）。
   */
  deviceClass?: "desktop" | "mobile";
  /**
   * 用户显式选择的技能（工具名数组）。有值时本轮为「点名执行」：对应工具强制
   * 进入可见集，并注入本轮指定技能指令；为空表示普通轮（由模型自行决定）。
   */
  forcedSkills?: string[];
  visionFrames?: VisionFrame[];
  onAgentPhaseStatus?: (line: string) => void;
  /** plan_execute 计划生成后回调（v2 分阶段对话交互） */
  onPlanReady?: (plan: { goal: string; steps: { id: string; intent: string; successCriteria?: string; suggestedTools?: string[] }[] }) => void;
  interruptedContext?: string;
  /** 默认沙箱；`full` 时允许高权限工具 */
  agentAccessMode?: AgentAccessMode;
  /** 为 true 时禁用 fast_chat 捷径（工具/记忆/人设与 App 对齐） */
  preferFullPipeline?: boolean;
  /** 当前会话 sessionId；用于区分主会话 vs 笔记会话的记忆上下文。 */
  sessionId?: string;
  /**
   * 中断信号:用户发新消息时,调用方 abort 此 signal,
   * agent-core 透传到 provider.streamCompletion,真正中断进行中的 LLM HTTP 流式请求。
   */
  signal?: AbortSignal;
  /**
   * 外层(WS 层)已计算的路由决策。传入时 agent-core 复用，同轮不重复调语义路由（缓存兜底）。
   * 允许传未决 Promise：agent-core 与记忆认知（cognize）并行等待，路由 LLM 调用
   * 不再阻塞 cognize 启动（未传时 agent-core 内部自行调用，向后兼容）。
   */
  routeDecision?: RouteDecision | Promise<RouteDecision>;
  /**
   * 生成前的渲染场景数据面（P3 前移，2026-11-07）：允许传未决 Promise——聊天出口
   * 在生成前就发起取数（不阻塞流式开场），工具循环在综合阶段（工具波结束后）
   * 才 await 判定 pre 场景；出口阶段复用同一份已决值，全程只取一次数。
   * 不传 = 只按回执 + 用户文本判定，数据面场景（明日预览）不命中（保持原行为）。
   */
  renderPayloads?: Record<string, unknown> | Promise<Record<string, unknown> | undefined>;
  /**
   * 任务面异步收尾（2026-09-08，仅 WS 对话路径开启）：plane=task 时派发后台任务后
   * 本轮立即结束（reply.taskDispatched=true、text 为空），对话窗马上回到空闲态——
   * 发送按钮不再在任务整个执行期间停在「工作态」；任务结果由后台完成后以
   * source=task_plane 的独立消息回灌。未开启时保持旧行为（本轮等待任务完成并
   * 交付结果文本），agent 中继/HTTP/link 等程序化调用方不受影响。
   */
  taskPlaneAsync?: boolean;
};

type ShortTermTurnContext = {
  activeTaskId?: string;
  resumedTask: boolean;
};

/**
 * 自动转后台的直接工具结果 → 用户可读文本。
 * browser_task 回 answer、code.run 回 stdout/stderr；其余回退 JSON 摘要。
 */
export function formatBackgroundToolResult(
  _toolName: string,
  result: Record<string, unknown>,
): string {
  const pick = (keys: string[]): string => {
    for (const key of keys) {
      const value = result[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
    return "";
  };
  // 2026-12-24 根修：真实执行输出（stdout/output/content）优先于 summary 壳话。
  // 此前 summary 排在 stdout 前，代码沙箱的「代码执行完成（exit=0）」摘要盖掉了
  // 斐波那契真实结果 75025，后台交付只剩壳话。answer/text 这类面向用户的成稿仍最优先。
  const direct = pick(["answer", "text", "stdout", "output", "content", "summary"]);
  const stderr = typeof result.stderr === "string" ? result.stderr.trim() : "";
  const body = direct || stderr || JSON.stringify(result, null, 2);
  const clipped =
    body.length > 8000 ? `${body.slice(0, 8000)}\n…（结果过长已截断）` : body;
  if (!clipped || clipped === "{}") return "";
  return clipped;
}

export class AgentCore {
  private readonly promptContextBuilder: PromptContextBuilder;
  private readonly turnLifecycle: TurnLifecycle;
  private readonly toolContextFactory: ToolContextFactory;
  /** 专家子 Agent 委派编排面（AGENT_SUBAGENT=observe|on 才装配；默认 off 灰度关闭） */
  private delegationPlane?: DelegationPlane;
  /** 自动转后台工具调用的取消句柄（taskId → AbortController） */
  private readonly backgroundToolAborts = new Map<string, AbortController>();
  private readonly turnFinalizer: TurnFinalizer;
  private readonly toolPolicyResolver: ToolPolicyResolver;
  private readonly agentTaskOrchestrator: AgentTaskOrchestrator | null = null;
  /**
   * 按 actor 的用户自有模型绑定仓（云端连接版 BYOK，bootstrap 注入）：
   * 用户对话轮优先走 actor 绑定的自有 provider，无绑定回落运营方 externalChat。
   */
  private actorModelBindings: ActorModelBindingStore | null = null;
  /** 统一 chat 模型出口（BYOK 优先、无绑定回落平台）——与主动性模块共用同一实现 */
  private chatResolver: ChatProviderResolver | null = null;
  private phoneBridgeCoordinator: PhoneBridgeCoordinator | null = null;
  private locationCoordinator: LocationCoordinator | null = null;
  private locationHistory: LocationHistoryService | null = null;
  /** 地点语义（家/公司）：prompt 里的「在家/在公司」与常去地点语义标签都读它 */
  private placeSemantics: PlaceSemanticsService | null = null;
  private actorContext: ActorContextService | null = null;
  /**
   * 每轮位置感知钩子（2026-11-22）：prompt 装配前把「当前位置」拉齐到本轮
   * （与【当前时间】同级的动态注入）。未注入时退回「只读快照」旧行为。
   */
  private turnLocationHook: TurnLocationHook | null = null;
  private moodInferenceService: MoodInferenceService | null = null;
  private wsRegistry: ClientPushPort | null = null;
  /** 任务完成系统推送端口（bootstrap 晚绑定：主动推送服务在装配下段创建） */
  private taskCompletionPush: TaskCompletionPushPort | null = null;
  /** 委派结果交付幂等（同一工单终态只交付一次） */
  private readonly deliveredDelegationJobs = new Set<string>();
  private lifeSignalHubService: LifeSignalHubService | null = null;
  /** BrainCenter 引用：可用时走 cognize() 端到端认知入口替代认知层切片 */
  private brainCenter: BrainCenter | null = null;
  /** 主动性模块（ProactivityHub）：对话轮观察等主动触发的统一入口 */
  private proactivityHub: import("../proactivity/proactivity-hub.js").ProactivityHub | null = null;
  constructor(
    private readonly toolRegistry: ToolRegistry,
    private readonly externalChat: ExternalChatProvider | null = null,
    private readonly computeQuotaService: ComputeQuotaService | null = null,
    private readonly agentMemorySyncService: AgentMemorySyncService | null = null,
    private readonly userPersonalizationService: UserPersonalizationService | null = null,
    private readonly skillManager: SkillManager | null = null,
    private readonly narrativeMemory: NarrativeMemoryPort | null = null,
    private readonly virtualPhoneService: VirtualPhoneService | null = null,
    private readonly scheduleTaskService: ScheduleTaskService | null = null,
    private readonly shortTermMemoryGateway: ShortTermMemoryGatewayService | null = null,
    moodInferenceService: MoodInferenceService | null = null,
    lifeSignalHubService: LifeSignalHubService | null = null,
  ) {
    this.moodInferenceService = moodInferenceService;
    this.lifeSignalHubService = lifeSignalHubService;
    this.promptContextBuilder = new PromptContextBuilder({
      agentMemorySyncService: this.agentMemorySyncService,
      skillManager: this.skillManager,
      virtualPhoneService: this.virtualPhoneService,
      scheduleTaskService: this.scheduleTaskService,
      shortTermMemoryGateway: this.shortTermMemoryGateway,
    });
    this.turnLifecycle = new TurnLifecycle({
      narrativeMemory: this.narrativeMemory,
      computeQuotaService: this.computeQuotaService,
      userPersonalizationService: this.userPersonalizationService,
      agentMemorySyncService: this.agentMemorySyncService,
      shortTermMemoryGateway: this.shortTermMemoryGateway,
      // 画像聚合器经 brainCenter 惰性取（构造序：turnLifecycle 先于 brainCenter 赋值）
      getUserProfileAggregator: () => this.brainCenter?.getUserProfileAggregator() ?? null,
    });
    this.toolContextFactory = new ToolContextFactory({
      toolRegistry: this.toolRegistry,
      getBrainCenter: () => this.brainCenter,
      // 敏感工具（金额/不可逆）守卫：TTL 内同参成功幂等回放 + 审计落盘
      toolCallGuard: getToolCallGuard(),
      // 工具级后台配置：chat 面命中长工具时，由工具循环直接转后台（不走 LLM 重决策）
      dispatchBackgroundTool: (input) => this.dispatchAutoBackgroundTool(input),
    });
    // 专家子 Agent 试点（travel）：重域长 action 交后台任务面（复用 TaskHub 回灌），轻 action 内联单发 + 信封回执。
    // 开关 AGENT_SUBAGENT=off(默认) | observe | on；off 时不装配，运行时与旧路径完全一致。
    const subagentMode = resolveSubagentMode();
    if (subagentMode !== "off") {
      const plane = createDelegationPlane({
        mode: subagentMode,
        // 工单与 task-plane 台账同目录落盘（2026-12-31 归并）：终态/等确认状态活过重启，
        // dedupe 缓存与审批上下文不再随进程蒸发
        jobStorePath: join(getDataDir(), "task-plane", "delegation-jobs.json"),
        invokeTool: (tool, args, call) =>
          this.toolContextFactory.execute(
            tool,
            args,
            {
              actorId: call.actorId,
              sessionId: call.sessionId,
              source: "subagent",
              ...(call.chatUserMessageId ? { chatUserMessageId: call.chatUserMessageId } : {}),
              ...(call.userText ? { userText: call.userText } : {}),
            },
            call.signal,
          ),
        privateToolSchemaFor: createPrivateToolSchemaResolver(this.toolRegistry),
        onCompleted: (job) => {
          if (job.envelope) {
            const errMsg =
              job.envelope.status !== "completed" && job.envelope.error?.message
                ? ` err=${String(job.envelope.error.message).replace(/\s+/g, " ").slice(0, 160)}`
                : "";
            const digestMsg =
              job.envelope.status !== "completed" && job.envelope.digest
                ? ` digest=${String(job.envelope.digest).replace(/\s+/g, " ").slice(0, 160)}`
                : "";
            console.info(
              `[Delegation] job=${job.jobId} agent=${job.agentId} status=${job.envelope.status} delivery=${job.envelope.delivery} ms=${job.envelope.cost.ms}${errMsg}${digestMsg}`,
            );
          }
          // 主轮只拿到 accepted 回执的工单：终态必须把结果回传给用户（此前只打日志 → 无下文）。
          if (job.resultPending && !job.handoffTaskId) {
            try {
              this.deliverDelegationJobResult(job);
            } catch (err) {
              console.error(`[Delegation] job=${job.jobId} 结果交付失败: ${String(err)}`);
            }
          }
        },
        // 工单挂起等用户（2027-01-01 审批卡接线）：confirm 类动作把确认卡直接
        // 推进对话流（此前只发内部事件，用户毫无感知，工单挂到过期）。
        onNeedsUser: (job, next) => {
          if (next.kind !== "confirm") return;
          try {
            this.deliverDelegationApprovalCard(job, next);
          } catch (err) {
            console.error(`[Delegation] job=${job.jobId} 确认卡投递失败: ${String(err)}`);
          }
        },
      });
      this.delegationPlane = plane;
      this.toolContextFactory.setDelegation(plane);
    }
    this.toolPolicyResolver = new ToolPolicyResolver({
      getBrainCenter: () => this.brainCenter,
    });
    this.turnFinalizer = new TurnFinalizer({
      turnLifecycle: this.turnLifecycle,
      shortTermMemoryGateway: this.shortTermMemoryGateway,
      getBrainCenter: () => this.brainCenter,
    });

    // 初始化状态机编排器(桌面自动化任务,外部状态机驱动 LLM 多轮调用)
    if (this.externalChat && this.toolRegistry) {
      const orchestratorDeps: AgentTaskOrchestratorDeps = {
        provider: this.externalChat,
        toolRegistry: this.toolRegistry,
        // 任务转 awaiting_approval（2027-01-01 审批卡接线）：确认卡直接进对话流
        onApprovalRequired: (task, reason) => {
          try {
            this.deliverTaskApprovalCard(task, reason);
          } catch (err) {
            console.error(`[TaskApproval] task=${task.id} 确认卡投递失败: ${String(err)}`);
          }
        },
      };
      this.agentTaskOrchestrator = new AgentTaskOrchestrator(orchestratorDeps);
      // 2026-09-05 双面架构：LoopOrchestrator（React/PlanExecute 双策略 + LLM 进展评估）
      // 已删除。任务面唯一引擎 = 工具循环（波内一次性规划 + 并行工具 + 出口自检续波），
      // 显式 plan 调用仅在 AGENT_PLAN_EXECUTE_LOOP 开启时叠加（见 runStandardLlmPath）。
    }
  }

  /** 专家子 Agent 委派编排面（未开启 AGENT_SUBAGENT 时为 undefined；供路由/健康检查/基准读取）。 */
  getDelegationPlane(): DelegationPlane | undefined {
    return this.delegationPlane;
  }

  /** 已投递过确认卡的工单（防重复终态/重放触发双卡） */
  private readonly deliveredApprovalCards = new Set<string>();

  /**
   * 子 Agent 挂起等确认 → 审批卡直接进对话流（2027-01-01，Muse/豆包式）：
   * 落 WAL+线程 + WS 直投 + 离线系统推送；用户在卡上批准/拒绝后经
   * card.action approval.resolve 续跑（ApprovalInboxService 分发）。
   */
  private deliverDelegationApprovalCard(job: JobRecord, next: { kind: string; confirm?: { title?: string; expiresAt?: string } }): void {
    const actorId = job.actorId?.trim();
    const confirm = next.confirm;
    if (!actorId || !confirm) return;
    if (this.deliveredApprovalCards.has(job.jobId)) return;
    this.deliveredApprovalCards.add(job.jobId);
    if (this.deliveredApprovalCards.size > 500) {
      const oldest = this.deliveredApprovalCards.values().next().value;
      if (oldest !== undefined) this.deliveredApprovalCards.delete(oldest);
    }
    const registry = this.wsRegistry;
    const title = `需要确认：${confirm.title ?? job.agentId}`;
    const summary = `专家「${job.agentId}」办这件事时需要你确认「${confirm.title ?? job.action}」这个动作；批准后继续执行，拒绝则不执行。`;
    pushApprovalCardToThread(
      actorId,
      {
        source: "delegation",
        id: job.jobId,
        title,
        summary,
        spend: true,
        risk: "涉及资金",
        expiresAt: confirm.expiresAt ? Date.parse(confirm.expiresAt) || null : null,
      },
      {
        send: (aid, frame) => (registry ? registry.trySend(aid, frame) : false),
        land: (input) => getHistoryLanding().land(input),
        push: (input) => this.taskCompletionPush?.(input),
        reserveOrder: (aid) => getTurnWalService().reserveOrder(aid),
      },
      job.sessionId,
    );
    console.info(`[Delegation] job=${job.jobId} 确认卡已推进对话流 actor=${actorId}`);
  }

  /**
   * 任务面任务转 awaiting_approval → 审批卡直接进对话流（2027-01-01）。
   * 批准/拒绝经 card.action approval.resolve → ApprovalInboxService → 编排器真续跑。
   */
  private deliverTaskApprovalCard(task: AgentTask, reason: string): void {
    const actorId = task.actorId?.trim();
    if (!actorId) return;
    const registry = this.wsRegistry;
    pushApprovalCardToThread(
      actorId,
      {
        source: "task",
        id: task.id,
        title: `需要审批：${task.goal.slice(0, 40)}`,
        summary: `任务「${task.goal.slice(0, 60)}」执行中需要你审批：${reason}。批准后继续执行，拒绝则终止任务。`,
        spend: /(¥|￥|\d+\s*元)|购买|下单|支付|付款|充值|买票|订票|代订/.test(task.goal),
        expiresAt: null,
      },
      {
        send: (aid, frame) => (registry ? registry.trySend(aid, frame) : false),
        land: (input) => getHistoryLanding().land(input),
        push: (input) => this.taskCompletionPush?.(input),
        reserveOrder: (aid) => getTurnWalService().reserveOrder(aid),
      },
      task.sessionId,
    );
    console.info(`[TaskApproval] task=${task.id} 确认卡已推进对话流 actor=${actorId}`);
  }

  /**
   * 委派终态结果回传用户（2026-12-29 根修）：主轮当时只拿到「正在查」的 accepted
   * 回执，结果现在才出来——落对话历史（WAL + 模型线程）+ 卡片 + WS 直投 + 离线推送。
   */
  private deliverDelegationJobResult(job: JobRecord): void {
    if (this.deliveredDelegationJobs.has(job.jobId)) return;
    this.deliveredDelegationJobs.add(job.jobId);
    if (this.deliveredDelegationJobs.size > 500) {
      const oldest = this.deliveredDelegationJobs.values().next().value;
      if (oldest !== undefined) this.deliveredDelegationJobs.delete(oldest);
    }
    const registry = this.wsRegistry;
    const res = deliverDelegationResult(job, {
      send: (actorId, frame) => (registry ? registry.trySend(actorId, frame) : false),
      land: (input) => getHistoryLanding().land(input),
      push: (input) => this.taskCompletionPush?.(input),
      reserveOrder: (actorId) => getTurnWalService().reserveOrder(actorId),
    });
    console.info(
      `[Delegation] job=${job.jobId} 结果交付 actor=${job.actorId} thread=${job.sessionId} online=${res.delivered} messageId=${res.messageId ?? ""} textChars=${res.text?.length ?? 0}`,
    );
  }

  /** 注入按 actor 的用户自有模型绑定仓（云端连接版 BYOK；bootstrap 装配）。 */
  setActorModelBindings(store: ActorModelBindingStore): void {
    this.actorModelBindings = store;
    this.chatResolver = null; // 绑定仓换了重解析器
  }

  /**
   * 该 actor 本轮应使用的 chat provider：BYOK 优先、无绑定回落运营方 externalChat。
   * 单一实现在 external-model/chat-provider-resolver.ts——主动性各模块（情报判定 /
   * 成稿 / 主动开口 / 分支浓缩）与用户轮共用同一个出口，归属不再分裂。
   */
  private chatProviderFor(actorId: string): ExternalChatProvider | null {
    this.chatResolver ??= createChatProviderResolver({
      bindings: () => this.actorModelBindings,
      // 2026-12-13 运营方兜底删除（产品定调：模型 key 全部用户自配）：无绑定 → null，
      // 轮次吃「模型服务还没配置好」引导文案。平台 env provider 只留给平台侧统一服务。
    });
    return this.chatResolver(actorId);
  }

  /** 在 bootstrap 注册手机桥接后注入，用于按轮检测手机是否在线。 */
  setPhoneBridgeCoordinator(coordinator: PhoneBridgeCoordinator): void {
    this.phoneBridgeCoordinator = coordinator;
  }

  /** 在 bootstrap 注册位置协调器后注入：Agent 需要位置时按需向客户端请求实时 GPS。 */
  setLocationCoordinator(coordinator: LocationCoordinator): void {
    this.locationCoordinator = coordinator;
  }

  /** 在 bootstrap 注册位置历史后注入：常去地点背景由 DBSCAN 纯算法挖掘（零 LLM）。 */
  setLocationHistory(service: LocationHistoryService | null): void {
    this.locationHistory = service;
  }

  /** 注入地点语义（家/公司/常去地点）：prompt 的位置块与常去地点块读它。 */
  setPlaceSemantics(service: PlaceSemanticsService | null): void {
    this.placeSemantics = service;
  }

  /**
   * 注入 Actor 情境快照（持续感知 State 层）。
   *
   * 同时把时区读取接到 PromptContextBuilder：【当前时间】块从此只认快照，
   * 不再从位置串里正则反解。定位链路整体失效时，时间仍然是对的。
   */
  setActorContext(service: ActorContextService | null): void {
    this.actorContext = service;
    this.promptContextBuilder.setTimezoneProvider(
      service ? (actorId: string) => service.resolveClock(actorId).timezone : null,
    );
  }

  /**
   * 注入每轮位置感知钩子（2026-11-22，bootstrap 在快照/协调器之后装配）。
   *
   * 与 setActorContext 分开：钩子还依赖 LocationCoordinator 与地点语义，
   * 三者装配顺序由 bootstrap 决定；这里只消费成品，不在 setter 里拼装。
   */
  setTurnLocationHook(hook: TurnLocationHook | null): void {
    this.turnLocationHook = hook;
  }

  /** 在 bootstrap 注册情绪感知后注入，用于按轮分析用户消息情绪。 */
  setMoodInferenceService(service: MoodInferenceService | null): void {
    this.moodInferenceService = service;
  }

  /** 在 bootstrap 注册 WS 连接注册表后注入，用于将情绪事件推送给客户端。 */
  setWsRegistry(registry: ClientPushPort | null): void {
    this.wsRegistry = registry;
    // 任务面回执广播（2026-09-08）：TaskHub 生命周期变更 → chat.task_update。
    // 监听器随 registry 生命周期注入/清除；开关关闭时 broadcastTaskUpdate 自行短路。
    getTaskHub().setChangeListener(
      registry
        ? (record) => broadcastTaskUpdate(registry, record)
        : null,
    );
  }

  /** 任务完成系统推送：晚绑定注入；未注入时任务完成只走 WS 直投。 */
  setTaskCompletionPush(port: TaskCompletionPushPort | null): void {
    this.taskCompletionPush = port;
  }

  /** 在 bootstrap 注册 LifeSignalHub 后注入，用于在情绪推理后发布 mood 信号。 */
  setLifeSignalHubService(service: LifeSignalHubService | null): void {
    this.lifeSignalHubService = service;
  }

  /**
   * 注入 BrainCenter。可用时 handleUserMessage 走 cognize() 端到端认知入口，
   * 替代原切片式 moodInference + buildShortTermTurnContext（意图路由已退役）。
   * BRAIN_CENTER_ENABLED=0 时 brainCenter 为 null，降级到原切片路径。
   */
  setBrainCenter(brain: BrainCenter | null): void {
    this.brainCenter = brain;
    if (brain) {
      brain.registerRuntimeKernel(getRuntimeKernel());
    }
  }

  /**
   * 推送 MoodInferred WS 事件 + 发布 mood LifeSignal。
   * 统一 cognize 路径（用 EmotionVector 映射）和降级路径（用 MoodInference 结果）的副作用。
   */
  private emitMoodInferred(
    sessionId: string,
    mood: {
      sentimentScore: number;
      confidence: number;
      emotionTags: string[];
      agentNote: string;
      timestamp: string;
    },
  ): void {
    const registry = this.wsRegistry;
    const lifeSignalHub = this.lifeSignalHubService;
    const payload = {
      type: ServerEventType.MoodInferred,
      payload: {
        sessionId,
        sentimentScore: mood.sentimentScore,
        confidence: mood.confidence,
        emotionTags: mood.emotionTags,
        agentNote: mood.agentNote,
        timestamp: mood.timestamp,
      },
    };
    try {
      registry?.trySend(sessionId, JSON.stringify(payload));
    } catch {
      // 静默失败，不影响主流程
    }
    try {
      lifeSignalHub?.publish({
        id: `mood-${mood.timestamp}-${Date.now()}`,
        actorId: sessionId,
        source: "agent_inference",
        kind: "mood",
        title: mood.sentimentScore < -0.2 ? "情绪偏低" : "情绪积极",
        summary: mood.emotionTags.length > 0
          ? `检测到情绪：${mood.emotionTags.join("、")}`
          : "情绪状态变化",
        tags: mood.emotionTags,
        importance: mood.sentimentScore < -0.5 ? "high" : "medium",
        evidence: [mood.agentNote ?? "对话情感分析"],
        metrics: {
          sentimentScore: mood.sentimentScore,
          confidence: mood.confidence,
        },
        metadata: { mood },
        occurredAt: mood.timestamp,
      });
    } catch {
      // 静默失败，不影响主流程
    }
  }

  private phoneBridgeOnlineFor(actorId: string): boolean {
    return this.phoneBridgeCoordinator?.hasExecutor(actorId) ?? false;
  }

  private streamAccessFields(
    actorId: string,
    opts?: HandleUserMessageOptions,
  ): { agentAccessMode: AgentAccessMode; phoneBridgeOnline: boolean } {
    return {
      agentAccessMode: parseAgentAccessMode(opts?.agentAccessMode),
      phoneBridgeOnline: this.phoneBridgeOnlineFor(actorId),
    };
  }

  private buildShortTermTurnContext(sessionId: string, text: string): ShortTermTurnContext {
    if (!this.shortTermMemoryGateway || text.length < 8) {
      return {
        resumedTask: false,
      };
    }

    const sync = this.shortTermMemoryGateway.syncTaskForTurn(sessionId, text);
    return {
      activeTaskId: sync.task.taskId,
      resumedTask: sync.resumed,
    };
  }

  /**
   * 对话面的轻量子孙：不激活任务（避免闲聊污染任务栈）。
   * 记忆架构重构后不再构造召回 query（原 buildRecallQuery 拼接链已删除——
   * 任务/偏好/openLoops 加料是召回串台根因）；长期检索由 recall-gate 门控，
   * query 只用用户原文。
   */
  private buildChatShortTermTurnContext(_sessionId: string, _text: string): ShortTermTurnContext {
    return {
      resumedTask: false,
    };
  }

  /**
   * 路由用最近用户消息（短追问任务意图继承，2026-08-29）：
   * "娱乐圈的""新鲜的"这类短追问需沿用上一轮 complex 的任务意图。
   * 只取纯文本 user 消息、过滤掉与当前消息相同的重复条目；
   * 拉取失败返回 undefined，路由退化为无上下文判定。
   */
  private getRecentUserTurnsForRouting(
    actorId: string,
    sessionId: string | undefined,
    currentText: string,
  ): string[] | undefined {
    try {
      const chatSessionId = resolveTurnSessionId(
        sessionId,
        actorId,
        resolvePrimaryChatSessionId(
          actorId,
          getAgentRuntimeConfig().masterDelegation.enabled,
        ),
      );
      const current = currentText.trim();
      return getChatThreadStore()
        .thread(chatSessionId, "")
        .filter(
          (m) =>
            m.role === "user" &&
            typeof m.content === "string" &&
            m.content.trim() &&
            m.content.trim() !== current,
        )
        .slice(-4)
        .map((m) => (m.content as string).trim());
    } catch {
      return undefined;
    }
  }

  /**
   * WS 层决策入口（2026-10-21 去路由化）：不再调用意图路由 LLM，直接返回
   * 统一轮面决策。WS 层只把它用于分泡/面板事件，不阻塞主回复。
   * 计划续跑等确定性 task 决策由 WS 层自行构造后直接传给 generateReply。
   */
  async routeTurnForWs(
    _sessionId: string,
    _text: string,
    _recentUserTurns: string[] = [],
    _entityContextLines: string[] = [],
    _dialogStateLines: string[] = [],
  ): Promise<import("../agent/task-router.js").RouteDecision> {
    return buildUnifiedTurnDecision();
  }

  /** 注入主动性模块（对话内主动触发等能力的统一入口） */
  setProactivityHub(hub: import("../proactivity/proactivity-hub.js").ProactivityHub | null): void {
    this.proactivityHub = hub;
    // 复杂任务完成恭喜接线：编排器持有同一 hub
    this.agentTaskOrchestrator?.setProactivityHub(hub);
    // 顺嘴搭车通道（2026-10-01）：hub 的挂起 low 意图经 prompt builder 织入
    // 对话面回复末尾；取走即交付（每轮至多一条，频控/TTL 在队列内）
    this.promptContextBuilder.setTurnAsideProvider(
      hub ? (actorId: string) => hub.takeTurnAsideForTurn(actorId) : null,
    );
  }

  /**
   * 注入当下状态拉取器（WorldBoard.current 格式化，bootstrap 接线）。
   * 每轮对话面注入【当下状态】块：屏幕焦点/在线状态，顺嘴的 grounded 依据。
   */
  setCurrentStateProvider(fn: ((actorId: string) => string | null) | null): void {
    this.promptContextBuilder.setCurrentStateProvider(fn);
  }

  /**
   * 注入用户兴趣列表拉取器（InterestWatcher 接线）。
   * 转发到 PromptContextBuilder，每轮注入【用户兴趣关注列表】块，
   * 让 agent 知道用户长期关注什么。
   */
  setInterestListProvider(
    fn: ((actorId: string) => string | null) | null,
  ): void {
    this.promptContextBuilder.setInterestListProvider(fn);
  }

  /**
   * 判定当前轮是否"真正切换了话题"（STM 解析为 topic_switch，无任务延续/无指代）。
   * 命中时抑制长期记忆注入，避免旧话题/跨会话记忆串台。
   */
  // v3 退役：isTopicSwitchTurn 曾是长期记忆注入的第三道闸（STM 焦点=topic_switch 即杀），
  // 实测把白名单命中轮次也压掉（换措辞召回注入率 1/10 的元凶）。情节记忆不再无邀请
  // 推送后该判定失去意义；防串台由「画像常驻 + 工具拉取 + 窄线索兜底」结构性承担。

  async handleUserMessage(
    actorId: string,
    text: string,
    opts?: HandleUserMessageOptions,
  ): Promise<AgentReply> {
    // 管理员禁用门：被禁用主体拒绝对话（跨进程读账号文件，mtime 缓存）。
    if (await isActorDisabled(actorId)) {
      throw new Error("该账号已被管理员禁用，如有疑问请联系部署者");
    }

    const sessionId = opts?.sessionId ?? actorId;
    // 统一模型调用层：登记会话→账号，摘要器等只拿得到 sessionId 的旁路按它取绑定。
    noteSessionActor(sessionId, actorId);

    // 身份/记忆 Markdown 文档懒种子：每个 actor 每进程只做一次（启动种子已覆盖老 actor），
    // 在构建 prompt 前确保 SOUL/USER/MEMORY.md 已写入 KV，让本轮回复即可感知。
    if (this.agentMemorySyncService) {
      try {
        await seedIdentityMarkdown(this.agentMemorySyncService, actorId);
      } catch (e) {
        console.error(`[AgentCore] 身份/记忆懒种子失败(${actorId}):`, e);
      }
    }

    // 用户开口即打断小脑：清空该 actor 的 defer 队列 + 设 60s 抑制窗口，
    // 让"用户开口时 Agent 不抢话"从注释变成可执行逻辑。
    // 小脑未注册时（BRAIN_NEURO_ENABLED=0）interruptProactive 为空操作。
    this.brainCenter?.interruptProactive(actorId);

    // === 对话认知入口 ===
    // 2026-10-21 去路由化：入口层不再有「意图理解/平面判定」LLM 调用。
    // 普通轮固定统一决策（buildUnifiedTurnDecision），工具常驻可见，
    // 「这轮办不办事」由主模型原生 tool_calls 决定；任务面只剩计划续跑
    // 与模型主动 task.dispatch 两类确定性入口。
    // BrainCenter 可用时走 cognize 端到端认知入口（仅提供记忆/情绪/画像上下文），
    // 不可用时（BRAIN_CENTER_ENABLED=0）降级到原切片路径。
    let route: RouteDecision;
    let shortTermTurn: ShortTermTurnContext;
    /** 轻量路径不产出初步响应；needsToolLoop 恒为 true 强制走 streamCompletion/工具循环 */
    let cognitiveResponse = "";
    /** 是否走工具循环：恒为 true（当前主链路统一经 streamCompletion 生成回复） */
    let cognitiveNeedsToolLoop = true;
    /** cognize 阶段 1 已召回的记忆条目；非空时 standard path 复用，避免重复 MemoryCortex.recall */
    let cognitiveRecallItems: MemoryRecallItem[] | undefined;
    let cognitiveRecallPlan: MemoryRecallPlan | undefined;
    /** cognize 阶段 1 情绪向量（透出给 runStandardLlmPath → promptContext.memory.emotionState） */
    let cognitiveEmotion: import("../brain/types.js").EmotionVector | null = null;
    // 阶段计时（2026-09-28 延迟诊断配套，见下方 routed 分支内赋值与 preMain 汇总日志）
    let turnT0 = 0;
    let turnRouteDone = 0;
    let turnCognizeDone = 0;
    // ctxTiming：上下文装配成员级计时（>100ms 才打，定位冷会话装配黑洞）
    const ctxTiming = <T,>(label: string, p: Promise<T>): Promise<T> => {
      const s = Date.now();
      return p.then(
        (v) => {
          if (Date.now() - s > 100) {
            // eslint-disable-next-line no-console
            console.info(`[ctx-timing] ${label} ${Date.now() - s}ms`);
          }
          return v;
        },
        (e) => {
          // eslint-disable-next-line no-console
          console.info(`[ctx-timing] ${label} FAILED ${Date.now() - s}ms`);
          throw e;
        },
      );
    };

    // 去路由化（2026-10-21）：投机前置搜索整体退役。它此前对任何 ≥6 字符的
    // 消息无条件发起（含「你还记得 不错不错」这类闲聊），白烧 2~6s 并把无关
    // 网页条目灌进上下文。检索改由模型按需调用 search_* 工具完成；
    // 显式禁网轮仍由 isExplicitNoWebRequest 剥工具。
    const webSearchForbidden = isExplicitNoWebRequest(text);

    if (this.brainCenter && text?.trim()) {
      // 阶段计时（2026-09-28 延迟诊断配套）：t0 → 路由就绪 → cognize 就绪 →
      // 上下文装配完 → 主调用派发（绝对时间戳跨日志行关联）。声明在外层供
      // preMain 汇总日志读取（brainCenter 缺席的降级路径保持 0）。
      turnT0 = Date.now();
      // 去路由化（2026-10-21）：前置意图路由退役。普通轮固定统一决策，
      // 「要不要用工具」交给主模型原生 tool_calls；只有计划续跑等显式传入的
      // 确定性决策（opts.routeDecision）仍可为 task 面。
      route = opts?.routeDecision
        ? await opts.routeDecision
        : buildUnifiedTurnDecision();
      const cognizePromise = this.brainCenter
        .cognize({
          actorId,
          text,
          sessionId,
        })
        .catch((err): import("../brain/types.js").CognitiveResult | null => {
          console.log(
            `[AgentCore] BrainCenter.cognize 失败，降级使用轻量记忆路径：${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          return null;
        });
      turnRouteDone = Date.now();

      // 情绪推断已下线（2026-11-01 提速）：不再每轮额外打一次 LLM（mood-inference）。
      // 情绪基调由主模型直接从上下文判断（system 的【人格·状态】/最近对话即上下文），
      // 少一次同 key 并发调用，主回复首字节平均提前 0.9~3s。

      // 去路由化后 rule/brain 分类仅保留为诊断日志，不再参与门控。
      const shouldGoTaskPlane = route.plane === "task";

      let brainCognition: import("../brain/types.js").CognitiveResult | null = null;
      // cognize 护栏（2026-10-21 去路由化提速）：前置路由门删除后，主回复前
      // 唯一的大并行等待就是它。外部依赖抖动时不得楔死整轮，默认 1200ms，
      // 超时按既有降级路径先行（AGENT_COGNIZE_TIMEOUT_MS 可调）。
      const cognizeGuardMs = (() => {
        const n = Number.parseInt(process.env.AGENT_COGNIZE_TIMEOUT_MS ?? "", 10);
        return Number.isFinite(n) && n > 0 ? n : 1200;
      })();
      // 护栏定时器在 cognize 先返回时必须清掉：原实现不清，cognize 0.6s 就返回了
      // 也会在 1.2s 后照常打「超时」日志，排查时极易误判成每轮都被护栏卡住。
      let cognizeGuardTimer: NodeJS.Timeout | undefined;
      brainCognition = await Promise.race([
        cognizePromise.finally(() => {
          if (cognizeGuardTimer) clearTimeout(cognizeGuardTimer);
        }),
        new Promise<null>((resolve) => {
          cognizeGuardTimer = setTimeout(() => {
            // eslint-disable-next-line no-console
            console.warn(
              `[turn-timing] cognize 护栏超时（${cognizeGuardMs}ms），主回复降级先行`,
            );
            resolve(null);
          }, cognizeGuardMs);
          cognizeGuardTimer.unref?.();
        }),
      ]);
      turnCognizeDone = Date.now();

      // 对话内推入后台感知底座：完全后台化——只采集对话内容，由 ProactivityHub
      // 后台零 LLM 规则判决定是否主动 speak/act，不进入对话 prompt，不阻塞主回复。
      this.proactivityHub?.observeConversationTurn(actorId, text);

      route = {
        ...route,
        reasons: [
          ...route.reasons,
          ...(brainCognition ? [`brain=${brainCognition.route.mode}:${brainCognition.rationale}`] : []),
          ...(shouldGoTaskPlane ? ["task_plane_background_executor"] : []),
        ],
        segmentable: shouldGoTaskPlane ? false : route.segmentable,
      };
      shortTermTurn = this.buildChatShortTermTurnContext(sessionId, text);
      cognitiveResponse = brainCognition?.response ?? "";
      cognitiveNeedsToolLoop = true; // 强制走 streamCompletion/工具循环
      cognitiveRecallItems = brainCognition?.recallItems;
      cognitiveRecallPlan = brainCognition?.recallPlan;
      cognitiveEmotion = brainCognition?.emotion ?? null;
    } else {
      // === 降级：原切片路径（BRAIN_CENTER_ENABLED=0 时）===
      // 情绪推断已下线（2026-11-01 提速）：理由同上，主模型看上下文即可。
      route = opts?.routeDecision
        ? await opts.routeDecision
        : buildUnifiedTurnDecision();
      shortTermTurn = this.buildChatShortTermTurnContext(sessionId, text);
    }

    const perfStartTime = Date.now();

    if (!this.chatProviderFor(actorId)?.isEnabled()) {
      // 2026-11-10 根修：这里原本拼的是 `已收到：${text}。当前可用工具：${registry.list()}`
      // —— 把工具清单当正文吐给用户（真机截图复现：新账号没有 BYOK key 时，
      // 一句问候换回一屏工具名）。工具名属于内部事实，任何情况下都不该出现在
      // 对话正文里；用户需要的是「为什么不能聊、去哪儿修」。
      const fallback =
        "模型服务还没配置好，我现在没法正常回答。" +
        "请到「设置 → 模型」里绑定一个可用的 API Key，配好之后就能聊了。";
      // eslint-disable-next-line no-console
      console.warn(
        `[agent-core] 无可用 chat provider，已回退配置引导文案 actor=${actorId}`,
      );
      this.turnLifecycle.finalizeTurn({
        actorId,
        userText: text,
        assistantText: fallback,
        sessionId,
      });
      return { text: fallback };
    }

    // cognize 已产出最终响应且无需工具循环 → 直接返回（跳过 streamCompletion/工具循环）
    // 仅 fast_chat/direct_llm 模式适用；master/plan/state_machine 路径需走执行层
    //
    // ⚠️ Apology/空内容检测：cognize LLM 偶尔会自己生成 "抱歉，我无法..." 这种 apology
    // 风格回复（尤其信息不足时），或返回空串。直接返回会让用户看到 fallback 风格回复，
    // 而非真正的对话内容。命中时强制走 streamCompletion 重建回复，让主 LLM 用完整上下文
    // （含 narrativeRecall/personalization）重新组织语言。
    if (
      cognitiveResponse &&
      cognitiveResponse.trim() &&
      !cognitiveNeedsToolLoop &&
      !isApologyStyleFallback(cognitiveResponse) &&
      (route.plane === "chat")
    ) {
      // prose 改写全部退役——模型文本即权威，人格风格由 system 的【人格】+
      // 【人格·状态】承担（与本路径消费的 thread 同源），出口不再做任何润色。
      // 此分支当前为死代码（cognitiveNeedsToolLoop 恒 true，默认引擎 response 恒空），
      // 保留结构供未来产出 response 的认知引擎使用。
      this.turnLifecycle.finalizeTurn({
        actorId,
        userText: text,
        assistantText: cognitiveResponse,
        sessionId,
      });
      // 流式分片：cognize response 一次性返回，不分片
      opts?.onAssistantDelta?.(cognitiveResponse);
      return { text: cognitiveResponse, streamedChunks: false };
    }
    // cognize 返回 apology 或空内容 → 记日志，让流程继续走 streamCompletion 重建回复
    if (cognitiveResponse && isApologyStyleFallback(cognitiveResponse)) {
      console.log(
        `[AgentCore] cognize 返回 apology 风格回复，降级走 streamCompletion 重建：` +
          `"${cognitiveResponse.slice(0, 80)}" route=${route.plane}`,
      );
    }

    // 性能监控：前置准备阶段
    const prepStartTime = Date.now();

    // 2026-09-05：userLocation / 常去地点改为每轮无条件注入（对话面同样注入）。
    // 旧的两道闸门（fast 跳过、userIsStatingData 跳过）撤销——反问 bug 的根因是注入
    // 文案没禁止反问，已在 resolveUserLocationPrompt 措辞层根治；再跳过注入只会让
    // LLM 失去位置背景、反过来向用户问"你在哪"。

    // 2026-07-29 修复 C1：计算当前 thread store 中实际消息数（不含 system），
    // 用于判断 narrativeRecall 末尾的 [最近对话] 块是否与 msgs 重复。
    // 12 条 ≈ 6 轮 user/assistant 配对；超过此值说明 LLM 已能从 msgs 看到最近对话。
    // 失败时返回 -1（关闭 dedup 判定，保持原行为）。
    const threadMessageCount = this.peekThreadMessageCount(actorId, sessionId);

    // 2026-07-29 修复 D：fast_chat 也注入 narrativeRecall（复用 cognize 召回结果），
    // 解决追问被误判 fast_chat 时 LLM 只有 thread messages、缺乏长期记忆/工作记忆导致答非所问。
    // （原"跳过 userLocation"已于 2026-09-05 撤销，对话面同样注入位置/常去地点背景。）
    //
    // 2026-08-11 修复 E（思路 A）：工作记忆摘要 + 最近对话回顾不再拼入 narrativeRecall，
    // 而是作为独立字段透传给 PromptContextBuilder，作为独立块注入 system prompt。
    // 原实现把它们拼到 narrativeRecall 末尾，被 formatNarrativeRecallPrompt 的 slice(0,4)
    // 当作召回条目丢弃、块结构被拍平、hint 被正则误杀 → agent 看到的上下文跳转、不能针对当前话回复。
    // 话题切换门控：用户真正切换话题（无任务延续/无指代，STM 解析为 topic_switch）时，
    // 抑制长期记忆召回，避免把旧话题/跨会话记忆注入当前新话题（串台根治）。
    // 仅抑制长期记忆（narrativeRecall），当前会话的【最近对话回顾】/STM 上下文仍正常注入。
    //
    // v3 记忆架构读路径（2026-10-22 管道拆除，2026-12-27 对齐 Muse 式按需召回）：
    // 长期记忆进上下文只走两条有意路径——
    //   1. 常驻核心画像快照（residentProfile，稳定层最底部，慢变，无每轮检索开销）；
    //   2. brain.recall 工具按需检索（对话面常驻，模型在需要用户记忆时主动调用）。
    // 主循环不在首字前做每轮动态召回 / LLM 查询改写 / LLM 精排——闲聊轮零召回开销。
    // 原 recallGate / suppressNarrativeRecall / semanticRecallHit 三个恒定门控变量
    // （v3 起即硬编码 trigger:false / true / false）连同下游恒空分支已删除：
    //   - narrativeRecall / recentConversationHistory：恒 undefined（主循环不再生产，
    //     跨会话衔接交给恒驻速览与 brain.recall 工具）；
    //   - journal 当日检索：从未随门控运行过（恒空），整段拆除。
    // 系统不擅自注入旧记忆；话题级防串台由「画像常驻 + 工具拉取」结构性承担。

    // 指代映射（2026-11-19 根修）：画像结构化事实里的「指代·老婆=刘浩存」。
    // 工具循环用它 + 最近对话做代词近因锚定；读本地事实库，同步、零 LLM。
    let referentLines: string[] = [];
    try {
      const { getMemoryComponents } = await import("../agentic-memory/index.js");
      referentLines = (getMemoryComponents().factStore?.getActiveFacts(actorId) ?? [])
        .filter((f) => f.field.startsWith("指代·"))
        .map((f) => `${f.field.replace(/^指代·/, "")}是${f.value}`)
        .filter((line) => line.length > 2);
    } catch {
      /* 记忆组件未装配 → 不做指代锚定，回退模型判断 */
    }

    // 每轮位置钩子（2026-11-22）：位置不再只是「上次上报的快照」，而是和
    // 【当前时间】同级的本轮感知——并行发起（不串行拖慢记忆/画像装配），
    // 位置块解析等它结束后再读快照，保证拿到的是本轮刷新后的状态。
    // 2026-12-24 延迟治理：仅位置敏感诉求（或消息自带位置需对齐语义）同步等待设备 GPS；
    // 普通短任务/记忆问答 budgetMs=0 后台刷新、立即读当前快照，消除每轮固定 2.6s 空等。
    const locationBudgetMs =
      opts?.clientLocation || shouldAwaitTurnLocationRefresh(text) ? undefined : 0;
    const locationRefresh = this.turnLocationHook
      ? ctxTiming(
          "locationHook",
          this.turnLocationHook.run(actorId, {
            reason: route.plane === "task" ? "task" : "chat",
            ...(locationBudgetMs !== undefined ? { budgetMs: locationBudgetMs } : {}),
          }),
        )
      : null;
    const resolveLocationForPrompt = (): Promise<string | undefined> =>
      (locationRefresh ?? Promise.resolve(null)).then(() =>
        this.resolveUserLocationForPrompt(actorId, opts),
      );

    // 近期对话只有原始线程这一份权威来源：recentConversationHistory 通道已随 v3 拆除，
    // 本次把残留的恒 undefined 占位一并删除（BrainCenter 内部仍用它做召回 query 扩展/意识推断）。
    const [narrativeRecall, userLocation, personalization] =
      route.plane === "chat"
      ? await Promise.all([
          // 对话面记忆注入（v3）：主循环恒 undefined；cognize 召回结果经
          // appendLearningDecisionGuidance 走 belief 提示，长期检索走 brain.recall 工具
          Promise.resolve(undefined) as Promise<string | undefined>,
          // 2026-09-05：对话面也注入位置背景（纯缓存/按需 RPC，零 LLM）
          ctxTiming("userLocation", resolveLocationForPrompt()),
          // 2026-09-29 画像接通对话面：chat 面注入文件画像（轻量切片零副作用；
          // 模板画像不注入）。语气不走 toneGuidance（mood/风格闸单点管）。
          ctxTiming(
            "userProfileChat",
            this.userPersonalizationService?.getProfileOnlySlice(actorId) ??
              Promise.resolve({} as PersonalizationPromptSlice),
          ),
        ])
      : await Promise.all([
          // 任务面同 v3 语义：主循环不擅自注入长期记忆
          Promise.resolve(undefined) as Promise<string | undefined>,
          // 2026-09-05：每轮无条件注入（缓存/按需 RPC，零 LLM；措辞层已禁止反问）
          resolveLocationForPrompt(),
          this.userPersonalizationService?.getPromptSlice(actorId, text) ?? Promise.resolve({}),
        ]);

    // 位置证据门已下线（2026-12-01）：presence is not residence——定位落到计划目标
    // 城市也可能只是出差/旅行，不足以改写住址；计划转现状只认用户显式复述
    // （统一抽取的 changeKind=correction / confirmPlan 的显式证据）。

    const enrichedNarrativeRecall = appendLearningDecisionGuidance(
      narrativeRecall,
      cognitiveRecallItems,
    );

    const prepDuration = Date.now() - prepStartTime;
    if (turnT0 > 0) {
      // eslint-disable-next-line no-console
      console.info(
        `[turn-timing] session=${sessionId?.slice(0, 24)} routeMs=${turnRouteDone - turnT0} ` +
          `cognizeExtraMs=${turnCognizeDone - turnRouteDone} ctxMs=${prepDuration} ` +
          `preMainMs=${Date.now() - turnT0} ctxDoneAt=${Date.now()}`,
      );
    }

    const access = this.streamAccessFields(actorId, opts);
    const orchestrateOpts = this.buildOrchestrateOpts(
      actorId,
      text,
      opts,
      enrichedNarrativeRecall,
      personalization,
      access,
      sessionId,
      shortTermTurn,
    );

    try {
      let result: AgentReply;

      // 一切任务轮统一走 plan-and-execute。

if (route.plane === "task") {
        // 任务面（2026-09-08 异步收尾改造，2026-09-09 复杂度门控）：真后台派发只留给
        // 重型任务（multi-step / pro 档，budget≥3）——登记 TaskHub（对话流即出
        // 「任务回执」状态屏）后本轮立即结束，对话窗马上回到空闲态；结果由后台完成后
        // 以 source=task_plane 的独立消息回灌（dispatchBackgroundTask 内置
        // chat.task_update 生命周期广播 + 结果投递 + 离线 outbox 重放，用户中途继续
        // 对话不丢结果）。轻任务（realtime_lookup/media_retrieval，flash 档单点执行）
        // 不出回执：落到下方 launchComplexBackgroundTask 原地同步执行，结果当轮直接
        // 回复，且走正常 provider 路径、用户原话正常落 thread——修「重新找」类短指代
        // 下一轮失忆（后台 ephemeral 执行不写 user 消息，路由层读不到上一轮）。
        // 仅 WS 对话路径开启（opts.taskPlaneAsync）；agent 中继/HTTP/link 等程序化
        // 调用方保持旧行为（本轮等待任务完成并交付结果文本）。派发通道未就绪时
        // 回退原地执行，任务不被静默丢弃。
        // 重活阈值（2026-10-07 修正）：2026-09-23 预算整体 +1（realtime/media
        // 2→3、multi-step 3→4）后本闸未跟调，`budget >= 3` 恒真导致轻任务也
        // 全量进后台出回执——「简单任务当轮直接完成返回」失效。现对齐路由表：
        // 只有 pro 档（multi_step_task，budget=4）才算重活派后台；flash 档
        //（realtime_lookup/media_retrieval，budget=3）一律原地同步执行当轮回复。
        const heavyTaskPlane = route.tier === "pro" || route.budget >= 4;
        if (opts?.taskPlaneAsync && heavyTaskPlane) {
          const dispatchedTaskId = this.dispatchBackgroundTask(actorId, {
            sessionId,
            ...(opts.chatUserMessageId ? { chatUserMessageId: opts.chatUserMessageId } : {}),
            goal: text,
            source: "route_task_plane",
            // 路由派发按意图档位走完整通道：realtime/media=delegate 能力束注入
            //（search_web/search_images 直接可见），multi-step=planner。快速通道桥
            // 工具两跳召回不可靠，是「任务没真办、口头编结果」的根因（2026-09-09）。
            turnPlan: { budget: route.budget, capabilities: route.capabilities, tier: route.tier },
            fullChannel: true,
            // 外部轮已装配的上下文（2026-09-09）：后台 ephemeral 执行 msgs=[] 不读
            // thread，以下块是后台执行唯一的记忆来源；route 复用外部语义路由结果，
            // 避免内层对裸 goal 重新路由（短 goal 可能被改判 chat 面而跳过工具）。
            route,
            narrativeRecall: enrichedNarrativeRecall,
            userLocation,
            personalization,
            shortTermTurn,
            orchestrateToolCtx: orchestrateOpts,
            cognitiveEmotion,
          });
          if (dispatchedTaskId) {
            this.turnLifecycle.finalizeTurn({
              actorId,
              userText: text,
              assistantText: "",
              sessionId,
              understanding: route.understanding,
            });
            return { text: "", streamedChunks: false, taskDispatched: true };
          }
          console.warn("[AgentCore] 任务面异步派发通道未就绪，回退原地执行任务面");
        }
        // 后台 plan-and-execute 执行，完成后结果作为本轮完整回复回灌对话。
        // 执行期间用户可继续发消息（新消息走新 turn，任务不继承外层 signal，不被中断）。
        const complexResult = await this.launchComplexBackgroundTask(actorId, text, opts, {
          narrativeRecall: enrichedNarrativeRecall,
          userLocation,
          personalization,
          orchestrateOpts,
          sessionId,
          shortTermTurn,
          cognitiveEmotion,
          turnPlan: { budget: route.budget, capabilities: route.capabilities, tier: route.tier },
          webSearchForbidden,
        });

// complex 任务已完成，返回最终结果
        result = {
          text: complexResult,
          streamedChunks: true,
        };
        return result;
      }

      // fast 路径：同步执行（秒回）
      const standardStartTime = Date.now();

      result = await this.runStandardLlmPath(actorId, text, "chat", opts, {
        narrativeRecall: enrichedNarrativeRecall,
        userLocation,
        personalization,
        orchestrateToolCtx: orchestrateOpts,
        sessionId,
        shortTermTurn,
        recallPlan: cognitiveRecallPlan,
        cognitiveEmotion,
        referentLines,
        webSearchForbidden,
        forcedSkills: opts?.forcedSkills,
      });

      const standardDuration = Date.now() - standardStartTime;

      // 记录标准模式性能
      this.recordPerformanceMetrics('standard_llm', {
        totalDuration: Date.now() - perfStartTime,
        preparationDuration: prepDuration,
        llmDuration: standardDuration,
        textLength: text.length,
        plane: route.plane,
        hasTools: !!result.toolName,
        modelCallsConsumed: 1, // 简化统计
        success: true,
      });

      return result;
      
    } catch (err) {
      // 用户发新消息或取消导致的中断:不触发降级/emergencyRegenerate,直接返回空串。
      // 调用方(chat-user-message)通过 isStale() 门控,不会推送此空结果给用户。
      if (err instanceof Error && (err.name === "AbortError" || opts?.signal?.aborted)) {
        console.log("[AgentCore] LLM 请求被中断(用户发新消息或取消),跳过重生成");
        return { text: "", streamedChunks: false };
      }

      const errorDuration = Date.now() - perfStartTime;

      // 记录错误性能指标
      this.recordPerformanceMetrics('error', {
        totalDuration: errorDuration,
        preparationDuration: prepDuration,
        textLength: text.length,
        plane: route.plane,
        success: false,
        error: err instanceof Error ? err.message : String(err),
      });

      if (route.plane === "task") {
        console.error("[AgentCore] Master Agent orchestration failed, falling back to standard mode:", err);
        try {
          return await this.runStandardLlmPath(actorId, text, "chat", opts, {
            narrativeRecall: enrichedNarrativeRecall,
            userLocation,
            personalization,
            orchestrateToolCtx: orchestrateOpts,
            sessionId,
            shortTermTurn,
            recallPlan: cognitiveRecallPlan,
            referentLines,
            forcedSkills: opts?.forcedSkills,
          });
        } catch (retryErr) {
          // 降级也失败：不再用 apology 兜底文案，尝试一次最小化 LLM 调用生成回复
          console.error("[AgentCore] direct_llm 降级也失败，尝试最小化重生成:", retryErr);
          const emergencyText = await this.emergencyRegenerate(actorId, text, opts?.onAssistantDelta);
          this.finalizeEmergencyReply(actorId, text, sessionId, emergencyText, opts?.chatUserMessageId);
          return { text: emergencyText, streamedChunks: false };
        }
      }
      // 非 master 模式失败：不再用 apology 兜底文案，尝试一次最小化 LLM 调用生成回复
      console.error("[AgentCore] runStandardLlmPath 失败，尝试最小化重生成:", err);
      const emergencyText = await this.emergencyRegenerate(actorId, text, opts?.onAssistantDelta);
      this.finalizeEmergencyReply(actorId, text, sessionId, emergencyText, opts?.chatUserMessageId);
      return { text: emergencyText, streamedChunks: false };
    }
  }

  /**
   * 性能监控记录器
   */
  private recordPerformanceMetrics(
    mode: string,
    metrics: Record<string, unknown>
  ): void {
    const logData = {
      timestamp: new Date().toISOString(),
      mode,
      ...metrics,
    };
    
    // 可选：发送到外部监控系统（如 Prometheus、Datadog 等）
    if (process.env.PERFORMANCE_MONITORING_ENABLED === '1') {
      this.sendToMonitoringSystem(logData).catch((err) => {
        // 静默处理监控上报失败
      });
    }
  }

  /**
   * 发送性能数据到外部监控系统（可扩展实现）
   */
  private async sendToMonitoringSystem(data: Record<string, unknown>): Promise<void> {
    // TODO: 集成到你的监控系统
    // 示例：
    // await fetch('https://your-monitoring-api.com/metrics', {
    //   method: 'POST',
    //   body: JSON.stringify(data),
    //   headers: { 'Content-Type': 'application/json' }
    // });
    
    // 当前仅记录到控制台，可后续扩展
    if (process.env.NODE_ENV === 'development') {
      // 开发环境可在此添加调试逻辑
    }
  }

  /**
   * 服务重启后自动恢复未完成的自主任务（状态机任务，AgentTaskOrchestrator 主循环）。
   *
   * 恢复 pending / planning / executing / verifying 的任务（从持久化的断点继续执行）；
   * 跳过 paused（用户主动暂停，保持暂停待手动恢复）和 awaiting_approval（等待人工审批，不得自动放行）。
   * 任务进度通过 WS 推送 ChatExecutionEvent（kind=task_progress）。
   *
   * @returns 恢复的任务数量
   */
  resumeAutonomousTasks(): number {
    const orchestrator = this.agentTaskOrchestrator;
    const registry = this.wsRegistry;
    if (!orchestrator) {
      console.warn("[agent-core] orchestrator 未初始化，跳过自主任务恢复");
      return 0;
    }

    const store = getAgentTaskStore();
    const runnable = store.list().filter(
      (t) =>
        t.status === "pending" ||
        t.status === "planning" ||
        t.status === "executing" ||
        t.status === "verifying",
    );
    if (runnable.length === 0) return 0;

    const options: RunTaskOptions = {
      onProgress: (event) => {
        if (!registry) return;
        try {
          registry.trySend(
            event.sessionId,
            JSON.stringify({
              type: ServerEventType.ChatExecutionEvent,
              payload: {
                kind: "task_progress",
                ...event,
              },
            }),
          );
        } catch {
          // 静默失败
        }
        // 2026-11-05 文字打字机退役（模型仍流式生成）：失败提示改为一次性终态下发，不再推 delta。
        if (event.type === "task_failed") {
          try {
            registry.trySend(
              event.sessionId,
              JSON.stringify({
                type: ServerEventType.ChatAssistantDone,
                payload: {
                  sessionId: event.sessionId,
                  messageId: event.taskId,
                  finalText: FALLBACK_TEXT_BACKGROUND_FAILED(),
                  source: "task_resume",
                },
              }),
            );
          } catch {
            /* ignore */
          }
        }
      },
    };

    let restored = 0;
    for (const task of runnable) {
      if (orchestrator.resumeTask(task.id, options)) {
        restored += 1;
        console.log(
          `[agent-core] 重启恢复自主任务 ${task.id} (status=${task.status}, goal=${task.goal.slice(0, 60)})`,
        );
      }
    }
    if (restored > 0) {
      console.log(`[agent-core] 共自动恢复 ${restored} 个未完成的自主任务`);
    }
    return restored;
  }

  /**
   * 外部触发器提交一个后台自主任务（地理围栏 agent_task 动作的执行面）。
   * 复用任务状态机的完整骨架：持久化 + WS 进度推送 + 完成主动告知。
   * 返回 taskId；orchestrator 未初始化（无 LLM 通道）时返回 null。
   */
  submitAutonomousTask(actorId: string, goal: string, sessionId?: string): string | null {
    const orchestrator = this.agentTaskOrchestrator;
    if (!orchestrator) {
      console.warn("[agent-core] orchestrator 未初始化，丢弃外部提交的自主任务");
      return null;
    }
    const registry = this.wsRegistry;
    const sid = sessionId?.trim() || actorId;
    const options: RunTaskOptions = {
      onProgress: (event) => {
        if (!registry) return;
        try {
          registry.trySend(
            event.sessionId,
            JSON.stringify({
              type: ServerEventType.ChatExecutionEvent,
              payload: {
                kind: "task_progress",
                ...event,
              },
            }),
          );
        } catch {
          // 静默失败
        }
      },
    };
    const taskId = orchestrator.createAndRun(
      {
        actorId,
        sessionId: sid,
        goal,
        tags: ["geofence"],
      },
      options,
    );
    console.log(`[agent-core] 外部自主任务已入队 ${taskId} (goal=${goal.slice(0, 60)})`);
    return taskId;
  }

  async runToolIfNeeded(
    actorId: string,
    reply: AgentReply,
    opts?: {
      sessionId?: string;
      chatUserMessageId?: string;
      userId?: string;
      clientIp?: string;
      clientLocation?: ClientLocationWire;
      agentAccessMode?: AgentAccessMode;
      /** 中途推卡：购物等长工具把二维码即时呈现给用户（聊天主路径装配） */
      pushMediaCards?: (cards: ToolMediaCard[]) => boolean | void;
      /** Agent 浏览器预览帧（agent_browser 无头执行时推页面截图） */
      pushBrowserPreview?: (frame: {
        sessionId: string;
        action: string;
        url: string;
        imageBase64: string;
        mode: string;
      }) => void;
    },
  ): Promise<{ ok: boolean; result?: Record<string, unknown> }> {
    if (!reply.toolName || !reply.toolInput) return { ok: true };
    // 工具调用前置安全检查统一由 BrainCenter + AgentTaskSafety 负责（含原 RuntimeKernel.checkToolAction 的工具名规则）
    const brainSafety = this.brainCenter?.checkSafety(
      { tool: reply.toolName, args: reply.toolInput },
      { actorId, sessionId: opts?.sessionId ?? actorId },
    );
    // 聊天/回复工具链的单一权限权威是出口策略：Brain 只保留绝对拒绝（deny），
    // require_approval 交给 EgressPolicy 决定（自带确认放行 / 生成确认卡 / 已授权放行）。
    if (brainSafety && brainSafety.severity === "denied") {
      return {
        ok: false,
        result: {
          error: brainSafety.reason,
          severity: brainSafety.severity,
          blockedBy: "brain_center",
        },
      };
    }
    // Task 12 工具下沉：先尝试 BodyGateway 路由（前缀匹配 → BodyModule.act + 反射弧硬安全门），
    // 未下沉工具（hasRoute=false）走原 toolRegistry 直连路径。
    // BodyGateway 内部对未覆盖的具体工具会自动降级到 fallbackToolRegistry（仍走 toolRegistry.execute）。
    const bodyGw = this.brainCenter?.getBodyGateway();
    if (bodyGw && bodyGw.hasRoute(reply.toolName)) {
      return bodyGw.execute({
        tool: reply.toolName,
        args: reply.toolInput,
        actorId,
        source: "runToolIfNeeded",
      });
    }
    return this.toolRegistry.execute(reply.toolName, reply.toolInput, {
      sessionId: opts?.sessionId ?? actorId,
      userId: opts?.userId,
      chatUserMessageId: opts?.chatUserMessageId,
      clientIp: opts?.clientIp,
      clientLocation: opts?.clientLocation,
      agentAccessMode: opts?.agentAccessMode,
      phoneBridgeOnline: this.phoneBridgeOnlineFor(actorId),
      // 按需位置：自主任务/日程触发的工具（如天气）缺经纬度时也能向客户端请求实时 GPS
      requestLocation: (reason, locOpts) =>
        this.locationCoordinator?.requestLocation(
          actorId,
          reason ?? `tool:${reply.toolName}`,
          locOpts,
        ) ?? Promise.resolve(null),
      getLastKnownLocation: () => this.locationCoordinator?.getLastKnown(actorId) ?? null,
      // 中途推卡：购物等长工具把二维码即时呈现给用户（聊天主路径装配）
      pushMediaCards: opts?.pushMediaCards,
      // 浏览器预览帧：agent_browser 无头执行时推页面截图（手机悬浮窗画面源）
      pushBrowserPreview: opts?.pushBrowserPreview,
    });
  }

  private isTaskMode(mode: LlmExecutionMode): boolean {
    return mode === "task";
  }

  private isChatMode(mode: LlmExecutionMode): boolean {
    return mode === "chat";
  }

  private pickToolNamespace(toolName: string): string | null {
    if (!toolName) return null;
    const dotIndex = toolName.indexOf(".");
    if (dotIndex > 0) return toolName.slice(0, dotIndex);
    const underscoreIndex = toolName.indexOf("_");
    if (underscoreIndex > 0) return toolName.slice(0, underscoreIndex);
    return toolName === "unknown" ? null : "misc";
  }

  /**
   * 把 cognize 阶段已召回的 MemoryRecallItem[] 拼接为 narrative recall 字符串（复用召回结果，替代 prepareNarrativeRecall）。
   * P0/P4：每条带「[相对时间·记忆类型]」前缀（程序化计算，杜绝 LLM 生成时间标签失真），
   * 让 LLM 清楚知道每条记忆是什么时候发生的、属于哪类记忆，回答时不会张冠李戴。
   */

  /**
   * Prompt 阶段的位置注入（全链路零 LLM）。
   *
   * 2026-11-22 架构修正：位置刷新从本方法剥离到 `TurnLocationHook`——每轮在
   * 上下文装配阶段并行跑一次（快路径缓存命中零等待，过期才在预算内向设备要
   * 一次 fix）。本方法只负责**读**与**裁决**，职责单一：
   *   1. 本轮显式带入（少数程序化调用方）优先；
   *   2. 其次读快照（钩子本轮可能刚更新；WS 每次上报也会刷新）；
   *   3. 快照空（进程刚重启）才落魄盘历史的最近一条；
   *   4. 快照/历史超过最大可用龄期 → 一律不注入（旧坐标不得冒充当前位置）；
   *   5. 都没有 → 不注入（位置可缺席，时间不受影响）。
   * 龄期一律如实标注，绝不把旧位置说成实时。
   */
  private async resolveUserLocationForPrompt(
    actorId: string,
    opts?: { clientIp?: string; clientLocation?: ClientLocationWire },
  ): Promise<string | undefined> {
    // 选择与龄期裁决收敛到 selectPromptLocation（唯一口）：消息自带 → 快照 →
    // 落盘历史，三者同口径比较；超龄一律不选，旧坐标不得冒充当前位置。
    const selected = selectPromptLocation({
      ...(opts?.clientLocation ? { clientLocation: opts.clientLocation } : {}),
      snapshot: this.actorContext?.get(actorId)?.location ?? null,
      historySample: this.locationHistory?.latest(actorId) ?? null,
    });
    if (!selected) return undefined;
    const { location, observedAt } = selected;

    // 语义刷新：getPlaces 命中 TTL 缓存时零成本；未命中只读本地历史 + 已缓存 POI，
    // 不发网络请求（POI 缺失时后台预热，下一轮可用）。
    if (this.placeSemantics) {
      try {
        await this.placeSemantics.getPlaces(actorId);
      } catch {
        /* 语义计算失败：位置块退回纯坐标描述，不影响本轮 */
      }
    }

    const prompt = await resolveUserLocationPrompt({
      clientIp: opts?.clientIp,
      clientLocation: location,
    });
    if (!prompt) return prompt;

    // 家/公司等常驻语义不在此处注入——它们是长期画像事实，归 USER_PROFILE.md 的
    // 常驻地点栏（见 syncPlacesToProfile）。本块只报「此刻在哪」，两者职责分开。
    if (observedAt == null) return prompt;
    const ageMin = Math.floor((Date.now() - observedAt) / 60_000);
    if (ageMin < 5) return prompt;
    const ageText = ageMin < 60 ? `${ageMin} 分钟前` : `${Math.floor(ageMin / 60)} 小时前`;
    return `${prompt}（定位时间：${ageText}，非实时）`;
  }

  // 常去地点不占 prompt 动态块（2026-11-19）：位置历史/地点语义更新时由装配层
  // 投影进用户画像，画像注入门控按本轮 query 相关性召回；精确地址走 place 工具。
  // 今日足迹/出行习惯同理，统一由 place 工具 action=timeline / habits 按需回查。

  // buildRecentConversationHistoryBlock 已随 recallGate 管道拆除（2026-10-22）：跨会话开放环路经恒驻速览与 brain.recall 承担。

  /**
   * 2026-07-29 修复 C1 配套：窥探当前 thread store 中的非 system 消息条数。
   * - 成功：返回 user/assistant 消息总数（不含 system）
   * - 失败：返回 -1（关闭 dedup 判定，保持原追加行为）
   *
   * 调用栈：narrativeRecall 准备阶段，用于判断 [最近对话] 块是否与 msgs 重复。
   * 不修改 thread store，纯查询。
   */
  private peekThreadMessageCount(actorId: string, sessionId?: string): number {
    try {
      const chatSessionId = resolvePrimaryChatSessionId(
        actorId,
        getAgentRuntimeConfig().masterDelegation.enabled,
      );
      const threadStore = getChatThreadStore();
      const messages = threadStore.thread(chatSessionId, "");
      let count = 0;
      for (const m of messages) {
        if (m && (m.role === "user" || m.role === "assistant")) count++;
      }
      return count;
    } catch (err) {
      console.log(`[AgentCore] peekThreadMessageCount 失败（忽略，关闭 dedup）: ${err}`);
      return -1;
    }
  }

  private buildOrchestrateOpts(
    actorId: string,
    userText: string,
    opts: HandleUserMessageOptions | undefined,
    narrativeRecall: string | undefined,
    personalization: PersonalizationPromptSlice,
    access: { agentAccessMode: AgentAccessMode; phoneBridgeOnline: boolean },
    sessionId: string,
    shortTermTurn: ShortTermTurnContext,
  ) {
    const onBatchFromCaller = opts?.onToolLoopAfterBatch;

    return {
      chatUserMessageId: opts?.chatUserMessageId,
      sessionId,
      userId: opts?.userId,
      clientIp: opts?.clientIp,
      clientLocation: opts?.clientLocation,
      agentAccessMode: access.agentAccessMode,
      phoneBridgeOnline: access.phoneBridgeOnline,
      // 端型透传到工具上下文：手机端不连云端浏览器，报价代查等据此让位
      deviceClass: opts?.deviceClass,
      toolRankingHint: this.toolPolicyResolver.resolveRankingHint(actorId),
      visionFrames: opts?.visionFrames,
      interruptedContext: opts?.interruptedContext,
      narrativeRecall,
      personalization,
      // 恒 undefined（recallGate 管道已于 2026-10-22 拆除）：KV 长期字段注入与否
      // 由 prompt-context-builder 的 longTermEnabled 决定，长期检索统一走 brain.recall。
      onToolExecuteStart: opts?.onExternalToolExecuteStart,
      onAgentStatusLine: opts?.onAgentPhaseStatus,
      onToolExecuted: (info: ToolExecutedInfo) => {
        opts?.onExternalToolExecuted?.(info);
      },
      onToolLoopAfterBatch: onBatchFromCaller,
      // 记忆架构重构：thread 消息数透传给 prompt 装配层（长期快照注入门控用）
      threadMessageCount: this.peekThreadMessageCount(actorId, sessionId),
    };
  }

  /**
   * 任务面提交（2026-09-05 双面架构）：后台 plan-and-execute 执行任务，返回最终结果文本。
   *
   * 与对话面的衔接契约（TaskHub）：
   *   - 提交即登记 TaskRecord（绑定 replyAnchorId），出口事件与结果都属于任务本身，
   *     用户中途继续对话（新 turn）不会让结果丢失；
   *   - 结果非空兜底：杜绝"调用工具但结果空转"→ 前端只有进度、正文缺失的残链；
   *   - 后台执行不继承外层 signal（避免用户发新消息时中断后台任务）。
   */
  private launchComplexBackgroundTask(
    actorId: string,
    text: string,
    opts: HandleUserMessageOptions | undefined,
    ctx: {
      narrativeRecall?: string;
      userLocation?: string;
      orchestrateOpts: ReturnType<AgentCore["buildOrchestrateOpts"]>;
      personalization: PersonalizationPromptSlice;
      sessionId: string;
      shortTermTurn: ShortTermTurnContext;
      cognitiveEmotion?: import("../brain/types.js").EmotionVector | null;
      /** 路由层 TurnPlan：任务面预算/能力/档位 */
      turnPlan?: { budget: number; capabilities: string[]; tier: string };
      /** 路由意图标签（透传给执行层，前置检索/误判转任务共用） */
      routeIntent?: string;
      /** 路由置信度（2026-09-23 观测补全，透传 turn-trace） */
      routeConfidence?: number;
      /**
       * realtime_lookup 轮由路由器生成的搜索词（2026-09-13 根修）：realtime 意图
       * 路由到任务面，前置检索必须随行透传到这里，再传给 runStandardLlmPath——
       * 否则「扣子式先搜后答」只存在于对话面，任务面 realtime 轮退化为模型自决
       * （可推脱不搜、凭 thread 旧回复复读）。
       */
      routeSearchQuery?: string;
      /** travel_planning 轮由路由器代码构造的行程请求参数（确定性预执行用）。 */
      routeTravelPlanRequest?: TravelPlanRequest;
      /** 投机并行搜索结果（路由无查询词的保守降级轮复用），见 handleUserMessage。 */
      specEvidence?: Promise<string | null>;
      /** 显式禁网轮（2026-09-23）：跳过证据注入、剥离联网工具、注入禁网说明。 */
      webSearchForbidden?: boolean;
    },
  ): Promise<string> {
    const onDelta = opts?.onAssistantDelta;
    // 后台执行不继承外层 signal（turn 已返回占位，避免用户发新消息时中断后台任务）
    const bgOpts: HandleUserMessageOptions | undefined = opts
      ? { ...opts, signal: undefined }
      : opts;

    // TaskHub 登记：任务面对话面接缝的唯一记录（进度摘要注入路由、结果归属任务）。
    // quiet=true（2026-09-09）：原地同步执行的任务只记账（路由摘要/取消/进度），
    // 不广播 chat.task_update「任务回执」——回执只属于真后台派发，轻任务当轮
    // 直接回复，不再出现「后台正在任务」状态屏。
    const taskHub = getTaskHub();
    const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const record = taskHub.submit({
      taskId,
      sessionId: ctx.sessionId,
      ...(opts?.chatUserMessageId ? { replyAnchorId: opts.chatUserMessageId } : {}),
      goal: text,
      quiet: true,
    });
    // 提交即出一条状态行，盖住路由/brief 装配/首次规划的无反馈窗口
    opts?.onAgentPhaseStatus?.("开始处理任务…");

    // 返回 Promise，在任务面完成时 resolve 最终结果文本
    return new Promise<string>((resolve, reject) => {
      const run = async (): Promise<void> => {
        try {
          const result = await this.runStandardLlmPath(actorId, text, "task", bgOpts, {
            narrativeRecall: ctx.narrativeRecall,
            userLocation: ctx.userLocation,
            orchestrateToolCtx: ctx.orchestrateOpts,
            personalization: ctx.personalization ?? {},
            sessionId: ctx.sessionId,
            shortTermTurn: ctx.shortTermTurn,
            cognitiveEmotion: ctx.cognitiveEmotion,
            turnPlan: ctx.turnPlan,
            taskHubTaskId: taskId,
          });
          // 结果兜底：任务面必须产出非空最终文本
          const trimmed = (result.text ?? "").trim();
          if (trimmed) {
            taskHub.setState(taskId, "done");
            resolve(trimmed);
            return;
          }
          console.warn(`[AgentCore][task-plane] "${text}" 返回空结果，尝试应急重生成`);
          const emergencyText = await this.emergencyRegenerate(actorId, text, onDelta);
          const finalText = emergencyText.trim();
          taskHub.setState(taskId, finalText ? "done" : "failed");
          resolve(finalText);
        } catch (err) {
          taskHub.setState(taskId, "failed");
          reject(err);
        }
      };

      // 任务面在主线程并发执行（event loop 非阻塞，用户可继续对话）。
      // 旧 runComplexTaskInWorker 的 worker_threads 包装从未启用（useWorker 恒 false），已删除。
      void run().catch((err) => {
        console.error("[AgentCore] 任务面执行异常:", err);
        reject(err);
      });
    });
  }

  /**
   * 确认卡批准后的动作续跑入口（2026-12-25）：出口策略确认卡点了「批准」，
   * 由收件箱服务调用这里按原工具+参数执行一次（source=approval_card，脑内安全门
   * 只保留 deny，出口策略凭已签发的一次性 grant 放行）。
   */
  async executeApprovedEgressAction(input: {
    actorId: string;
    sessionId?: string;
    tool: string;
    args?: Record<string, unknown>;
  }): Promise<{ ok: boolean; result: Record<string, unknown> }> {
    const ctx = this.toolContextFactory.create({
      actorId: input.actorId,
      userId: input.actorId,
      sessionId: input.sessionId ?? input.actorId,
      source: "approval_card",
      userText: "用户已在确认卡中批准执行",
    });
    return ctx.executeTool(input.tool, input.args ?? {});
  }

  private async runStandardLlmPath(
    actorId: string,
    text: string,
    mode: LlmExecutionMode,
    opts: HandleUserMessageOptions | undefined,
    ctx: {
      narrativeRecall?: string;
      recallPlan?: MemoryRecallPlan;
      userLocation?: string;
      /** 后台派发路径（dispatchBackgroundTask）可不传：执行层逐项可选化 */
      orchestrateToolCtx?: ReturnType<AgentCore["buildOrchestrateOpts"]>;
      personalization?: PersonalizationPromptSlice;
      sessionId: string;
      shortTermTurn?: ShortTermTurnContext;
      /**
       * r5: cognize 阶段已评估的情绪，由本函数格式化为方向化短字符串
       * 注入 promptContext.memory.emotionState。
       * 缺失（无 BrainCenter / cognize 未跑）时跳过注入。
       */
      cognitiveEmotion?: import("../brain/types.js").EmotionVector | null;
      /** 路由层 TurnPlan：任务面预算/能力/档位（对话面不传） */
      turnPlan?: { budget: number; capabilities: string[]; tier: string };
      /** TaskHub 任务记录 id（任务面传入，用于进度摘要回写） */
      taskHubTaskId?: string;
      /**
       * token 审计 stage 覆盖（2026-10-01 goal 派发归因）：后台派发方指定时
       * 优先于 task_plane_light/full——goal 步骤任务单列 goal_plan_stage，
       * 主动性成本线在 usage 台账里可见。
       */
      auditStageOverride?: string;
      /** 路由意图标签（对话面误判转任务的自检输入） */
      routeIntent?: string;
      /** 路由置信度（2026-09-23 观测补全，透传 turn-trace） */
      routeConfidence?: number;
      /** realtime_lookup 轮由路由器生成的搜索词（前置检索用，见 runFreshEvidenceSearch）。 */
      routeSearchQuery?: string;
      /** 画像指代映射（「老婆是刘浩存」），工具循环做代词锚定用。 */
      referentLines?: string[];
      /** travel_planning 轮由路由器代码构造的行程请求参数（确定性预执行用）。 */
      routeTravelPlanRequest?: TravelPlanRequest;
      /**
       * 投机并行搜索（2026-09-13）：路由判定期间已用用户原话发起的搜索 Promise。
       * 路由产出查询词时弃用（用更准的 route_query 重搜）；路由保守降级/超时
       * 无查询词时直接复用——保守降级轮不再零证据裸奔。
       */
      specEvidence?: Promise<string | null>;
      /** 显式禁网轮（2026-09-23）：跳过证据注入、剥离联网工具、注入禁网说明。 */
      webSearchForbidden?: boolean;
      /** 用户显式选择的技能（工具名）：强制可见 + 本轮指定技能指令。 */
      forcedSkills?: string[];
      /** ephemeral 执行（后台任务派发用）：不自动落 thread，由派发方显式并入 */
      ephemeralTurn?: boolean;
      /**
       * 后台派发路径的工具结果捕获（orchestrateToolCtx 缺位时的 media 卡片数据源）：
       * dispatchBackgroundTask 用它收集 search_images/search_videos 结果，随任务
       * 结果消息投递 mediaCards（否则照片任务只有文字、卡片永远到不了客户端）。
       */
      backgroundOnToolExecuted?: (info: ToolExecutedInfo) => void;
      /**
       * 快速通道（2026-09-05）：跳过 planner，可见工具 = 桥工具（tool_discover/
       * tool_call），一切业务工具由 tool router（BM25 目录）按需召回——执行侧
       * 上下文零业务 schema。默认快速起步，失败由派发方升级完整通道。
       */
      toolRecallOnly?: boolean;
      /**
       * 单轮 LLM 主路径预算（阶段2-1）：首次进入时自动创建并占用主调用槽位，
       * 升级重跑（意图升级）经 tryUpgrade 扣减，默认上限 3 次。
       * 递归时随 {...ctx} 透传同一实例，保证整轮共享预算。
       */
      turnBudget?: TurnBudget;
    },
  ): Promise<AgentReply> {
    const provider = this.chatProviderFor(actorId)!;
    // 预算入口：外部未携带（首次进入/后台派发）则新建并登记主调用
    const turnBudget = ctx.turnBudget ?? new TurnBudget();
    if (!ctx.turnBudget) turnBudget.consumeMainPath();
    /** 本轮是否执行过任何工具（出口诚实闸的「动作」一侧证据）。 */
    let toolExecutedThisTurn = false;
    /** 任务面进度步数（task.status / 回执 progressLine 用，2026-09-19 P0-2） */
    let taskProgressSteps = 0;
    /** 本轮是否注入过前置检索证据（搜索宣称一致性闸的「已搜」一侧证据）。 */
    let evidenceInjected = false;

    /**
     * 本轮实际发起过的工具调用摘要（A2 升级段轨迹延续）：onToolExecuteStart 在
     * 工具真正执行前触发，含工具名 + 模型填写的参数；截断参数防长输入刷屏。
     */
    const attemptedToolCalls: string[] = [];
    /** 本轮工具轨迹（事件记忆 L0 的 kind/status/payload 原料；只留最近 16 条）。 */
    const toolTraces: ToolExecutedInfo[] = [];
    const toolCtx: ChatToolExecutionContext = this.toolContextFactory.create(
      {
        actorId,
        sessionId: ctx.sessionId,
        userId: opts?.userId,
        chatUserMessageId: opts?.chatUserMessageId,
        clientIp: opts?.clientIp,
        clientLocation: opts?.clientLocation,
        userText: text,
        source: "runStandardLlmPath",
        access: {
          agentAccessMode: ctx.orchestrateToolCtx?.agentAccessMode,
          phoneBridgeOnline: ctx.orchestrateToolCtx?.phoneBridgeOnline,
          deviceClass: ctx.orchestrateToolCtx?.deviceClass,
          // 按需位置：位置类工具（weather.get_local 等）在缺少经纬度时可向客户端请求实时 GPS。
          requestLocation: (reason, locOpts) =>
            this.locationCoordinator?.requestLocation(
              actorId,
              reason ?? "tool:standard-llm-path",
              locOpts,
            ) ?? Promise.resolve(null),
          getLastKnownLocation: () => this.locationCoordinator?.getLastKnown(actorId) ?? null,
              // 中途推卡：购物等长工具把二维码即时呈现给用户（聊天主路径装配）
          pushMediaCards: opts?.pushMediaCards,
          // 浏览器预览帧：agent_browser 无头执行时推页面截图（手机悬浮窗画面源）
          pushBrowserPreview: opts?.pushBrowserPreview,
        },
      },
      {
        onToolExecuteStart: (info) => {
          toolExecutedThisTurn = true;
          if (attemptedToolCalls.length < 12) {
            attemptedToolCalls.push(
              `${info.toolName}(${JSON.stringify(info.input ?? {}).slice(0, 120)})`,
            );
          }
          if (ctx.taskHubTaskId) {
            taskProgressSteps += 1;
            getTaskHub().setProgressThrottled(
              ctx.taskHubTaskId,
              `第${taskProgressSteps}步：正在使用 ${info.toolName}`,
            );
          }
          opts?.onExternalToolExecuteStart?.(info);
        },
        onAgentStatusLine: opts?.onAgentPhaseStatus,
        // 两个回调都要执行（2026-09-17 修复，原 `??` 二选一会导致后台捕获恒空）：
        // 任务面派发必带 orchestrateToolCtx（其 onToolExecuted 承担轨迹捕获/
        // 自我学习/外部回执），而 backgroundOnToolExecuted 是派发方收集
        // media/行程回执的数据源——二者职责不同，不能互相短路。
        onToolExecuted: (info: ToolExecutedInfo) => {
          if (toolTraces.length < 16) toolTraces.push(info);
          ctx.orchestrateToolCtx?.onToolExecuted?.(info);
          ctx.backgroundOnToolExecuted?.(info);
        },
      },
    );

    const onBatchFromCaller = ctx.orchestrateToolCtx?.onToolLoopAfterBatch;
    // 触发源治理（2026-12-28）：BYOK 弱模型（绑定探针实测不回原生 tool_calls）走
    // lite 档——只给小工具集（白名单 ~3 个）+ 禁 tool_discover + 波次上限 2，配合
    // provider 侧低温度（0.4），不再把 25 个工具 + 全量 agent 提示词塞给弱模型。
    const liteToolProfile =
      (provider as { liteToolProfile?: () => boolean }).liteToolProfile?.() === true;
    const toolExposureProfile = this.toolPolicyResolver.resolveExposureProfile(mode);
    const toolRankingHint = this.toolPolicyResolver.resolveRankingHint(actorId);
    // 2026-09-06 P0 修复：前台回归原生 function calling——task.dispatch + search_web
    // 小工具集常驻（explicit 白名单），派发/查证走 API 结构化 tool_calls 通道，
    // 由模型训练对齐保证格式，runtime 直接执行。旧 [dispatch:...] 文本标签协议
    // 依赖模型自觉遵守自创格式，"模型不写标签 = 静默零工具"（调不到工具的根因），
    // 退役为 AGENT_FOREGROUND_TAG_PROTOCOL=1 灰度回退项。
    const foregroundTagMode =
      this.isChatMode(mode) && isForegroundDispatchMode() && isForegroundTagProtocolEnabled();
    const dispatchFilter = foregroundTagMode ? new DispatchTagStreamFilter() : null;
    // 对话面 explicit 轮可见集（2026-10-09 工具链根修）：Core 常驻 ∪ 域信号
    // 预召回。此前可见集是纯静态白名单，长尾工具（travel.* / media.* 等）
    // 藏在延迟目录，模型不知道自己看不见、不主动 discover 就
    // 手写答案（travel 手写行程 → 旅游卡缺席；profile.update / weather.get_local
    // 同款教训）。预召回与任务面 router-first 共用同一原语，把「用户这句话涉及
    // 的域」的工具确定性拉进本轮可见集；纯闲聊零工具隔离分支在其上游，不受影响。
    // 晋升常驻解析（2026-10-09 L4）：per-actor 高频成功工具（≥3 次/48h）转常驻。
    // 语料缺失（生产/测试注册表差异）自动跳过；与 Core/预载重名由下游 uniqueTools 收敛。
    const buildPromotedChatTools = (
      corpus: ChatCompletionTool[],
      excludeNames: ReadonlySet<string>,
    ): ChatCompletionTool[] => {
      if (!isToolRecallEnabled()) return [];
      const byName = new Map<string, ChatCompletionTool>();
      for (const t of corpus) {
        const name = t.type === "function" ? t.function?.name ?? "" : "";
        if (name) byName.set(name, t);
      }
      return getPromotedToolNames(actorId)
        .filter((name) => !excludeNames.has(name) && byName.has(name))
        .map((name) => byName.get(name) as ChatCompletionTool);
    };
    // 手机端没有可视内置浏览器（shared_browser.* 依赖客户端 WebView2）：
    // 整族从可见集与延迟目录剥离，浏览器任务统一由服务端远端浏览器承担
    // （agent_browser.* / 购物比价的 headless 兜底）。
    const isSharedBrowserTool = (tool: ChatCompletionTool): boolean =>
      tool.type === "function" && (tool.function?.name ?? "").startsWith("shared_browser.");
    const filterDeviceUnavailableTools = (
      tools: ChatCompletionTool[],
    ): ChatCompletionTool[] =>
      opts?.deviceClass === "mobile"
        ? tools.filter((tool) => !isSharedBrowserTool(tool))
        : tools;
    const buildChatExplicitOpts = () => {
      const webForbidden = ctx.webSearchForbidden === true;
      // 2026-10-10 P0-1 修复（技能族在对话面集体失踪）：本函数返回的
      // chatToolsExtra 在对象展开顺序里位于 promptContextBuilder.build() 之后，
      // 直接覆盖了后者产出的 chatToolsExtra = sessionSkillTools(actorId)。
      // 技能工具（travel.* / alipay.* / merchant.* / picture.* 等全部技能族，
      // kind:"builtin"）不在 getBuiltinAgentChatTools() 静态注册表，只走
      // sessionSkillTools 通道——被覆盖后对话面既看不见、也进不了延迟目录
      // （tool_discover 语料同源），模型只剩 search_web（马尔代夫行程轮实证）。
      // 任务面语料 [...chatToolsBuiltin, ...chatToolsExtra] 不受影响，故只有
      // 对话面复现。修复：语料并集 = builtin ∪ sessionSkillTools，按名去重。
      const chatSkillTools = this.promptContextBuilder.getChatSkillTools(actorId);
      // 2026-12-23 全量收编：AGENT_SUBAGENT=on 时专家私有工具整体退出主 Agent 语料
      // （私有工具只在所属专家上下文可见），主 Agent 可见面只由 24 常驻槽 + 循环元工具构成。
      const corpusMerged = filterSubagentOwnedTools(filterDeviceUnavailableTools(dedupeToolsByName([
        ...getBuiltinAgentChatTools(),
        ...chatSkillTools,
      ])));
      const corpusSafe = webForbidden
        ? filterWebSearchTools(corpusMerged)
        : corpusMerged;
      // 纯媒体轮（2026-10-21 根修，双面同口径）：用户只要照片/视频时，
      // 文字检索族与另一模态整族不可见——搜图轮不再顺手搜新闻、正文不再
      // 写成「照片/视频/待验证」的盘点。
      const corpusLane = isMediaOnlyRequest(text)
        ? filterMediaModalityTools(filterTextSearchTools(corpusSafe), text)
        : corpusSafe;
      const coreTools = buildResidentTools(corpusLane);
      const coreFilteredRaw = webForbidden ? filterWebSearchTools(coreTools) : coreTools;
      // 循环元工具 obs_recall 不占 24 常驻槽，但压缩结果的原文读回句柄必须固定可见。
      const obsPinTools = corpusLane.filter(
        (t) => t.type === "function" && t.function?.name === "obs_recall",
      );
      const coreFiltered = dedupeToolsByName([...coreFilteredRaw, ...obsPinTools]);
      const coreNames = new Set(
        coreFiltered
          .map((d) => (d.type === "function" ? d.function?.name : ""))
          .filter(Boolean),
      );
      const promotedTools = buildPromotedChatTools(corpusLane, coreNames);
      // 纯媒体轮：模态工具**确定性常驻**（2026-11-05 根修，真机事故）。
      //
      // 事故链：用户「搜索几张刘亦菲的照片」→ 可见集 17 个工具里没有 search_images
      // → 模型答「图像这块我这边没接上，没有能拿到图的路子」。
      // 三个成因叠加，缺一不可修：
      //   1. search_images 2026-10-21 起不在 chat 常驻（第 46 行注释：移入延迟目录，
      //      指望 BM25 域预载兜底）；
      //   2. 会话工具面 lock 冻结（stabilizeToolOrderForSession）把「本轮新召回」
      //      整批丢弃——首轮若是闲聊，基准里就没有它，之后再也进不来；
      //   3. 域预载对中文口语词面不稳（该轮实测召回的是 period.* 经期族，
      //      media 域一个没中），而 neural 检索同时熔断（embed fetch failed）。
      // 结论：媒体意图的模态**不能靠概率召回**。模态由用户原话确定性决定，
      // 与 filterMediaModalityTools 的收敛口径同源——既然已把另一模态整族剥掉，
      // 就必须保证留下的这一个真的在手上。
      const mediaPinnedTools = (() => {
        if (!isMediaOnlyRequest(text)) return [] as ChatCompletionTool[];
        // 复合化后图片/视频均收编进 web_search（action=images/images_batch/videos）：
        // 它已是核心常驻工具时无需 pin；不在核心集时才补进本轮可见面。
        if (coreNames.has("web_search")) return [] as ChatCompletionTool[];
        const pinned = corpusLane.find(
          (tool) => tool.type === "function" && tool.function?.name === "web_search",
        );
        return pinned ? [pinned] : [];
      })();
      const preloadTools = buildDomainPreloadTools(text, corpusLane, coreNames);
      // 显式技能调用（2026-12-09）：用户点名的技能工具强制进本轮可见集（全量
      // schema），不再依赖 BM25 域预载或模型自行 tool_discover——「点名了就必须
      // 在手上」是结构性保证，而不是概率召回。
      const forcedSkillTools = (() => {
        const wanted = resolveForcedToolNames(ctx.forcedSkills);
        if (wanted.size === 0) return [] as ChatCompletionTool[];
        // 2026-12-23 全量收编：被点名的细分技能若已归专家私有（如 travel.plan 收进
        // travel 槽、picture.* 收进 picture 槽），映射到宿主专家槽名保证本轮直达。
        for (const n of [...wanted]) {
          const slot = subagentSlotForPrivateTool(n);
          if (slot) wanted.add(slot);
        }
        // travel.* 等细分技能名已被复合工具收编（模型侧只有 travel，action=plan），
        // 必须按宿主复合工具名匹配，否则点名「保证可见」是空操作。
        return corpusLane.filter(
          (t) => t.type === "function" && wanted.has(t.function?.name ?? ""),
        );
      })();
      return {
        toolExposureProfile: "explicit" as const,
        chatToolsBuiltin: dedupeToolsByName([
          ...coreFiltered,
          ...mediaPinnedTools,
          // 显式指定技能优先于预载：点名工具必须在可见集
          ...forcedSkillTools,
          // 域预载（2026-10-09 L1）
          ...preloadTools,
          // 晋升常驻（2026-10-09 L4）：该 actor 近窗真实成功调用 ≥3 次的延迟工具
          // 直接常驻可见集——预载/top-K/两波 discover 都不需要，晋升工具已是主力。
          ...promotedTools,
        ]),
        chatToolsExtra: corpusLane,
        // 会话工具面冻结（2026-10-22）：首轮冻结后可见集不再吸收新工具，故凡是
        // 「本轮才被召回到」的工具都必须显式声明为可增长项，否则冻结会把它们
        // 静默吃掉（事故现场：预载注入的 4 个工具全部未进可见集，turn-trace 里
        // recallInjectedNames 却仍记为「已注入」，转化率统计一并失真）。
        // 2026-12-13 收窄（用户定稿）：只有用户显式意图（模态 pin / 点名技能）
        // 才允许扩面；域预载与晋升常驻属于启发式召回，会话中途扩面会让 tools
        // 数组逐轮变化、前缀缓存整段作废（实测冷 TTFT 7.2s vs 热 0.17s），
        // 它们统一留在延迟目录走 tool_discover 桥接。
        ...((): { toolFaceGrowNames?: string[] } => {
          const growNames = [
            ...new Set(
              [...mediaPinnedTools, ...forcedSkillTools]
                .map((t) => (t.type === "function" ? t.function?.name ?? "" : ""))
                .filter(Boolean),
            ),
          ];
          return growNames.length > 0 ? { toolFaceGrowNames: growNames } : {};
        })(),
        // 2026-11-10：不传 toolLoop.maxRounds——工具循环默认不限轮次，
        // 由模型自然收尾（见 openai-compatible-tool-loop 的终止契约）。
      };
    };
    // 长期记忆按需召回（Muse 式：常驻核心画像 + 模型按需调 brain.recall）：
    // 首字前不再做全量动态召回/LLM 改写/LLM 精排——闲聊和普通轮零召回开销；
    // 用户问到画像/当前对话之外的个人记忆时，由模型在工具循环里调 brain.recall。
    // 联网检索同理（模型自决 search_web/web_search），不做确定性词表预检索。
    // 本地时钟问句只走本地时钟证据，绝不入搜索引擎（2026-10-11 快照事故口径不变）。
    const directClockQuestion = isDirectCurrentTimeQuestion(text);
    const routeDecision = opts?.routeDecision ? await opts.routeDecision : undefined;
    const recallPlan = ctx.recallPlan ?? planMemoryRecall({
      text,
      threadMessageCount: ctx.orchestrateToolCtx?.threadMessageCount,
      understanding: routeDecision?.understanding,
    });
    // 统一召回权威源（2026-12-31）：首字前一次预取——显式线索/回指/实体线索与
    // 无明显线索的隐式语义自动召回都在 unified-recall 内完成融合/去重/门控；
    // 900ms 超时保护，超时由 builder 同步降级兜底，绝不阻塞主回复。
    let unifiedRecallResult: import("../agent/unified-recall.js").UnifiedRecallResult | undefined;
    if (this.isChatMode(mode) && ctx.sessionId && text) {
      try {
        unifiedRecallResult = await prefetchUnifiedRecall(
          {
            actorId,
            sessionId: ctx.sessionId,
            query: text,
            scene: "prompt",
            understanding: routeDecision?.understanding,
            ...(ctx.narrativeRecall
              ? { legacyNarrativeBlock: formatNarrativeRecallPrompt(ctx.narrativeRecall) }
              : {}),
            deps: { gateway: this.shortTermMemoryGateway ?? null },
          },
          { timeoutMs: 900 },
        );
      } catch {
        // 召回失败/超时：builder 同步降级（仍是同一权威模块的本地路径）
      }
    }
    const baseStreamOpts = this.isChatMode(mode)
      ? ({
          ...(this.promptContextBuilder.build({
            actorId,
            sessionId: ctx.sessionId,
            userText: text,
            understanding: routeDecision?.understanding,
            recallPlan,
            threadMessageCount: ctx.orchestrateToolCtx?.threadMessageCount,
            unifiedRecall: unifiedRecallResult,
            narrativeRecall: ctx.narrativeRecall,
            interruptedContext: opts?.interruptedContext,
            userLocation: ctx.userLocation,
            deviceClass: opts?.deviceClass,
            personalization: ctx.personalization ?? {},
            // 单一调用点在对话面分支（isChatMode），plane 固定 chat：
            // 顺嘴搭车块按轮面门控只进对话面
            plane: "chat",
            forcedSkills: ctx.forcedSkills,
          }) ?? {}),
          // 前台工具暴露（2026-09-19 静态改造）：
          // - 静态架构（默认）：chat Core 静态常驻（感知只读 + 单步轻动作 +
          //   task.dispatch，~20 个），延迟目录保持可达（tool_discover/
          //   tool_request 转正），取代"4 工具白名单 + 能力域关键词临时注入"——
          //   同轮面恒同一可见集，行为可复现、schema 前缀缓存稳定。
          // - legacy 回退（AGENT_TOOL_ARCH=legacy）：旧 4 工具白名单 + 零目录。
          // - tagProtocol 灰度回退时保持零工具。
          // 去路由化（2026-10-21）：纯闲聊零工具隔离删除。工具常驻可见，
          // 「这轮要不要用工具」由模型原生 tool_calls 决定；推销感只靠职责块
          // 与提示词治理，不再用「看不见工具」这种结构性手段。
          ...(foregroundTagMode
            ? { toolExposureProfile: "none" as const }
            : liteToolProfile
              ? {
                  // 弱模型 lite 档：原生 tool_calls 通道都被实测判定不可用，工具面收到最小白名单
                  toolExposureProfile: "explicit" as const,
                  chatToolsBuiltin: getForegroundChatToolWhitelist(text),
                  disableToolSearch: true,
                  toolLoop: { maxRounds: 2 },
                }
              : isStaticToolArchEnabled()
                ? buildChatExplicitOpts()
                : {
                    toolExposureProfile: "explicit" as const,
                    chatToolsBuiltin: getForegroundChatToolWhitelist(text),
                    disableToolSearch: true,
                    toolLoop: { maxRounds: 2 },
                  }),
          maxOutputTokens: chatMaxOutputTokens(),
          toolRankingHint,
          // 代词指代锚定（2026-11-19）：画像映射透传进工具循环，漏传 = 锚定静默失效
          ...(ctx.referentLines?.length ? { referentLines: ctx.referentLines } : {}),
        } satisfies AgentStreamOptions)
      : {
          ...(this.promptContextBuilder.build({
            actorId,
            sessionId: ctx.sessionId,
            userText: text,
            understanding: routeDecision?.understanding,
            recallPlan,
            threadMessageCount: ctx.orchestrateToolCtx?.threadMessageCount,
            unifiedRecall: unifiedRecallResult,
            narrativeRecall: ctx.narrativeRecall,
            interruptedContext: opts?.interruptedContext,
            userLocation: ctx.userLocation,
            deviceClass: opts?.deviceClass,
            personalization: ctx.personalization ?? {},
            onToolLoopAfterBatch: onBatchFromCaller,
            forcedSkills: ctx.forcedSkills,
          }) ?? {}),
          toolExposureProfile,
          toolRankingHint,
        };
    // ── 扣子式前置检索（2026-09-13 根修）：realtime_lookup 由程序先搜、证据注入 ──
    // 旧模式的失败链：搜不搜全靠模型自觉 → 提示词恳求 + 出口闪避闸都是缝补，
    // 实测（「刘浩存在哪」轮）模型仍可凭对话回声直答。根修对齐扣子的
    // 「搜索插件节点 → LLM 节点」结构：路由器已判定 realtime_lookup 并生成
    // search_query（结合最近对话解决指代），这里**确定性**执行一次真实搜索，
    // 把证据块注入 system 上下文——模型拿到的是已检索的事实，没有「要不要搜」
    // 的选择权。search 失败静默跳过（回退模型自决）。
    // 2026-09-23 两处收紧（工具自决权改造）：
    //   1) 显式禁网轮直接跳过整块（用户指令 > 架构的"必先搜"）；
    //   2) 投机证据（speculative，查询词=用户原话）只准任务面消费——对话面注入
    //      投机证据会教模型「搜索是系统的事」（误路由轮零工具直答的根源之一），
    //      且拿原话当查询词的搜索质量差，常把垃圾条目灌进闲聊 prompt。
    //      对话面只认 route_query（消解过的精确查询词）。
    // 2026-10-11 时间问题重定向（实盘探针实证）：路由把「现在几点」消解成
    // 搜索词「当前北京时间」走网页搜索，搜回来的是网页快照里爬取时刻的旧时间，
    // 模型照抄快照答了「2026-05-08 周五 17:22」（真实日期 2026-10-11，差 5 个月）。
    // 时间是确定性事实，证据源是**本地时钟**，绝不入搜索引擎。
    // 去路由化（2026-10-21）：前置网页/投机检索整体退役，证据只剩本地时钟一条
    // （时间是确定性事实，绝不入搜索引擎）。网页与媒体检索全部交给模型按需调用
    // search_* 工具，媒体轮的证据源只有 search_images 的真实结果。
    // 2026-12-27：确定性词表预检索（search-need-signal）整条拆除——把「要不要搜」
    // 还给模型判断，避免词表漏判/误判（如把认字问句当外部事实去搜）阻塞首字。
    if (!ctx.webSearchForbidden && directClockQuestion) {
      const evidence = this.buildClockEvidence(actorId, baseStreamOpts.promptContext?.memory?.currentTime);
      if (evidence) {
        const memory = (baseStreamOpts.promptContext ??= {}).memory;
        if (memory) {
          memory.webEvidence = evidence;
          evidenceInjected = true;
          console.info(`[AgentCore] 本地时钟证据已注入（source=clock_local）：${text.slice(0, 40)}`);
        }
      }
    }
    // 显式禁网轮（2026-09-23）：说明注入 + 联网工具剥离说明（工具集过滤在下方
    // chatToolsBuiltin / task Core 构建处执行），让模型知道这轮"没搜索"是用户要求。
    if (ctx.webSearchForbidden) {
      const memory = (baseStreamOpts.promptContext ??= {}).memory;
      if (memory) {
        memory.taskContext = [memory.taskContext, NO_WEB_TURN_NOTE].filter(Boolean).join("\n");
      }
      console.info(`[AgentCore] 显式禁网轮：联网工具已剥离、前置检索已跳过：${text.slice(0, 36)}`);
    }
    // 本模式职责人格注入（fast/complex 差异化，不依赖 feature flag）：
    // fast 偏对话活人感、complex 偏推理与工具，让同一人格在不同"脑"上各有侧重。
    if ((baseStreamOpts.promptContext ??= {}).memory) {
      const mem = baseStreamOpts.promptContext.memory;
      if (!mem.modeRoleGuidance) {
        // 去路由化（2026-10-21）：不再按 routeIntent 切纯闲聊职责版。工具常驻
        // 可见，职责块统一用工具纪律版；「不揽活」由该块最后一条承担，两处
        // 口径不再依赖路由猜意图。
        mem.modeRoleGuidance = this.isChatMode(mode)
          ? isForegroundDispatchMode()
            ? FOREGROUND_ROLE_GUIDANCE
            : CHAT_PLANE_ROLE_GUIDANCE
          : TASK_PLANE_ROLE_GUIDANCE;
      }
      // 风格豁免开关（2026-09-06，2026-09-11 分层化后仍沿用）：
      // 【说话方式·伙伴面】（调子菜单 few-shot/收放开关/禁句）只属于对话面；
      // 任务面（complex）交付不受限，不注入伙伴面，交付风格由
      // TASK_PLANE_ROLE_GUIDANCE 自己承担（管家底色两层职责块都注入）。
      mem.replyStyleMode = this.isChatMode(mode) ? "chat" : "task";
    }
    const runtimeKernel = getRuntimeKernel(actorId);
    // r5: 注入情绪到 promptContext.memory（方向化短字符串，不堆 prompt）：
    // - emotionState: 仅当情绪显著时输出（强负/强正/高唤醒），让模型基于情绪调语气
    // 中性情绪 → 跳过（避免噪声污染 prompt）
    const memoryBeforeSanitize = baseStreamOpts.promptContext?.memory;
    const cogEmo = ctx.cognitiveEmotion;
    // 人格：正文块（soul-store 唯一出口）常驻稳定层，mood 动态块每轮只出一个。
    if (memoryBeforeSanitize) {
      const personaTier = resolveRelationshipTier(ctx.personalization?.rapport);
      // 称呼从主库事实取（唯一权威源；旧的 memory.userFacts 注入块已删除）
      const { getMemoryComponents } = await import("../agentic-memory/index.js");
      const alias = getMemoryComponents().factStore?.getFact(actorId, "称呼")?.value?.trim();
      // 名字自我认知：agent.update_identity 写入的 agent.name KV 不在 memoryKeys 配置内，定点拉取
      const identity = parseAgentIdentityKv(
        this.agentMemorySyncService?.getSnapshot(actorId, [AGENT_NAME_KV_KEY]).entries[
          AGENT_NAME_KV_KEY
        ],
      );
      const persona = buildPersonaPrompt({
        actorId,
        userAlias: alias || undefined,
        identityLine: identity ? buildIdentityNameLine(identity) : undefined,
        selfName: identity?.displayName,
      });
      if (persona) memoryBeforeSanitize.persona = persona;
      memoryBeforeSanitize.personaMood = buildPersonaMoodBlock(
        resolvePersonaMood({
          tier: personaTier,
          valence: cogEmo?.valence,
          arousal: cogEmo?.arousal,
          isTaskPlane: !this.isChatMode(mode),
          userText: text,
          humorTolerance: ctx.personalization?.humorTolerance,
        }),
      );
    }
    if (memoryBeforeSanitize && cogEmo) {
      const v = cogEmo.valence;
      const a = cogEmo.arousal;
      if (v < -0.3 || v > 0.5 || a > 0.7) {
        // 2026-11-05：只报事实不给行为指令（「回复宜温和」这类写法在替 soul 说话，
        // 叠多了就是把模型压回模板腔）。情绪怎么接，soul + 模型自己判断。
        const shade = v < -0.5 ? "（很低）" : v < -0.3 ? "（偏低）" : v > 0.5 ? "（很高涨）" : a > 0.7 ? "（很激动）" : "";
        memoryBeforeSanitize.emotionState =
          `对方情绪：${cogEmo.label}${shade}`;
      }
    }
    const runtimePlan = runtimeKernel.planTurn(text, baseStreamOpts.promptContext?.memory);
    const sanitizedMemory = runtimeKernel.sanitizePromptMemory(
      baseStreamOpts.promptContext?.memory,
      runtimePlan,
    );
    const effectiveMemory = sanitizedMemory;
    const isMinimalMode = runtimeKernel.isMinimalMode();
    // 2026-09-05 模型路由：对话面 → Flash；任务面按 TurnPlan.tier——轻预算单点任务
    // （realtime/media，tier=fast）也走 Flash，仅多步/写操作（tier=complex）上 Pro。
    // 取代旧"mode=complex 一律 reasoner"的粗粒度路由（省 token）。
    const resolvedTier: TaskTier =
      mode === "chat" || ctx.turnPlan?.tier === "flash" ? TaskTier.FLASH : TaskTier.PRO;
    // ── 答案留存闸已退役（2026-11-25 统一管道）──
    // 正文恒流式：所有轮次（含任务面/证据轮）的答案一律波内直推，done 只做
    // 封口附加。任务面的过程反馈走 chat.agent_status/execution_event 结构化
    // 事件，与正文流式互不挤占。
    const streamOpts: AgentStreamOptions = {
      ...baseStreamOpts,
      traceId: opts?.chatUserMessageId,
      ...(effectiveMemory ? { promptContext: { memory: effectiveMemory } } : { promptContext: undefined }),
      ...(runtimePlan.promptMode === "conversation_only"
        ? {
            systemPromptOverride:
              "You are a helpful, safe assistant. Reply in the user's language. Follow the current user request and conversation context.",
          }
        : {}),
      // minimal 模式下：通过 RuntimeKernel.buildSessionSystem() 生成薄身份 system，
      // suppressRuntimeSuffixes=true 跳过身份/风格/时间戳说明后缀，
      // functionalSuffixes=true 保留功能性后缀（工具说明/主 Agent 调度/用户可见进度/访问权限）
      ...(isMinimalMode
        ? {
            systemPromptOverride: runtimeKernel.buildSessionSystem() ?? undefined,
            suppressRuntimeSuffixes: true,
            functionalSuffixes: runtimePlan.functionalSuffixes !== false,
          }
        : {}),
      // 2026-08-30 修复：对话面不允许 RuntimeKernel 把 profile 覆盖成 scoped。
      // scoped 会让 buildExtraBody 丢掉 fastProfile 标志（仅 contextual/light 注入）
      // → 工具循环里 fastProfile 的失败续波保底（失败时 maxWaves+1）整个失效、
      // maxWaves 从 1 静默变 4，且可见工具被 filterScopedTools 砍到只剩
      // pinned（提醒/搜索/照片关键词轮必然命中，恰是续波需求最高的轮次）。
      // RK 的 pinned 工具已通过下方 pinnedToolNames 合并保留，对话面无需 profile 劫持。
      toolExposureProfile: this.isChatMode(mode)
        ? baseStreamOpts.toolExposureProfile
        : (runtimePlan.toolExposureProfile ?? baseStreamOpts.toolExposureProfile),
      // 任务面能力束（2026-09-05）：路由层 TurnPlan.capabilities 透传给工具解析层，
      // delegate profile 按它裁剪注入的工具族（search/media 轻任务不再全量注入），
      // 其余工具进 BM25 延迟目录按需召回。
      ...(this.isChatMode(mode) ? {} : { toolCapabilities: ctx.turnPlan?.capabilities }),
      // 会话级任务计划主键（2026-10-19 handoff）：plan.* 用 ToolContext.sessionId 写入，
      // 工具循环内拿不到那个值——这里显式下发，保证「写 / 注入 / 软提示 / 工具面收缩 /
      // 执行守卫」五处同一把钥匙（此前各拼各的，导致计划写了不显示、软提示一直催）。
      ...(ctx.sessionId ? { planSessionKey: ctx.sessionId } : {}),
      // 语感治理 A（2026-10-06）：对话面主生成显式置位采样放开（temp 0.85 +
      // frequency_penalty 0.4，env 可调）；任务面不置位保持默认采样。
      ...(this.isChatMode(mode) ? { chatSamplingBoost: true } : {}),
      turnEvidenceInjected: evidenceInjected,
      // 生成前渲染场景数据面（P3 前移）：Promise 原样透传（工具循环综合阶段才
      // await，不阻塞流式开场），provider 白名单转发，漏掉 = pre 场景判定不到
      // 数据面、明日预览边界恒不注入。
      ...(opts?.renderPayloads !== undefined ? { renderPayloads: opts.renderPayloads } : {}),
      pinnedToolNames: runtimePlan.enabled
        ? [...(baseStreamOpts.pinnedToolNames ?? []), ...runtimePlan.pinnedToolNames]
        : baseStreamOpts.pinnedToolNames,
      // 工具波次（2026-11-10 彻底取消上限）：对话面与任务面都不再传 maxRounds，
      // 循环到模型自然收尾。多步链路（比价→结算→确认→支付）本来就没有固定轮数，
      // 任何"预算"在长链路面前都只是把任务砍半。中断手段仍是用户发新消息 abort
      // 与单工具超时，不是轮数闸。
      maxThreadMessages: runtimePlan.promptMode === "conversation_only"
        ? Number.parseInt(process.env.AGENT_RUNTIME_KERNEL_MAX_THREAD_MESSAGES ?? "12", 10)
        : baseStreamOpts.maxThreadMessages,
      // 透传中断信号:用户发新消息时 abort,provider 底层 fetch 真正中断 HTTP 流式
      ...(opts?.signal ? { signal: opts.signal } : {}),
      // 2026-08-02 模型路由：Fast/Complex 同用 deepseek-flash（deepseek-reasoner 已下线），
      // 差异只在思考链——PRO 档显式 disableThinking:false 放开思考（provider 对 flash
      // 未显式表态时默认下发 thinking:disabled，保快档秒回语义）。
      ...buildModelOverrideOpts(resolvedTier),
      ...(resolvedTier === TaskTier.PRO ? { disableThinking: false } : {}),
    };

    let full = "";
    let modelCallsConsumed = 1;
    // 任务面引擎选择（2026-10-21 收敛）：复杂任务走显式「计划→执行」，简单任务仍由
    // 工具循环一波内并行规划。判定 = 任务面 && requiresExplicitPlan（多步/多分句/长任务），
    // 不再对所有任务无条件加计划调用，也不再用无计划的逐步波次冒充规划。
    // 规划轮自身已收敛为「紧凑 system + 无工具 schema」（见 plan-execute-loop），
    // 不再重发整套 chat 底板；关闭开关：AGENT_PLAN_EXECUTE_LOOP=0。
    // 旧 ReactLoopStrategy / LoopOrchestrator（含每轮 LLM 进展评估）已删除。
    // 2026-10-21 执行策略分层（去路由化后的对应改造）：
    // 任务/多步动作轮走显式「计划→执行」；单步查询与闲聊仍走一波内并行
    // （等价于一步计划），不额外付一次规划调用。
    // 判据是确定性的复杂度信号（requiresExplicitPlan）+ 动作信号，不是意图路由。
    // 动作信号 = 祈使结构（isActionableTaskRequest）∪ 提醒/闹钟句式
    // （needsToolChoiceRequired）：planner 升级的误判代价只是一次规划调用
    // （可逆、慢而不错），与请求层 tool_choice 强制的不可逆误判不同，
    // 因此这里沿用宽信号，不随 2026-10-22 的事前门收窄而收窄。
    // 单工具直出轮跳过任务拆解（2026-12-19 工程调优）：本轮已被【本轮指定技能】
    // 钉死为一次性交付技能（如确定性行程规划闸给出的 travel.plan-itinerary），
    // 任务拆解轮对「一次工具调用出成品」没有增量——省掉这次 task_plane_plan 模型
    // 调用（实测 1.7s）。工具选择仍由主模型在工具环 wave0 自行决定，不是路由前置。
    const forcedOneShotTravel = (ctx.forcedSkills ?? []).some(
      (s) => s === "travel.plan-itinerary" || s === "travel.plan" || s === "travel",
    );
    const useExplicitPlanner =
      !forcedOneShotTravel &&
      shouldPlanExecute(text) &&
      (mode === "task" ||
        (this.isChatMode(mode) &&
          (isActionableTaskRequest(text) || needsToolChoiceRequired(text))));
    let pePlan: TaskExecutionPlan | null = null;
    let peExhausted = false;

    // 任务面工具装配（车道架构拆除后统一语义，2026-12-14）：
    // - 轻任务束（realtime/media 等非 full 束）：路由表判出的 capabilities 直接
    //   投影为可见集全 schema——「路由判需要搜索」在结构上保证「搜索工具必然
    //   可见」，不再依赖 BM25 拿用户原话二次猜（原话弱召回=漏召→模型凭常识
    //   直答的根源），discover 波次随之从流程消失。
    // - full 束（multi_step/后台派发/保守降级）：桥 + 轻量常驻子集 + 域预载，
    //   全量语料进 BM25 目录按需召回。
    let execStreamOpts = streamOpts;
    // 2026-10-10 编排器协同：去掉 !useExplicitPlanner 短路——plan-execute 路径
    // 同样走任务面工具装配（runPlanExecuteLoop 拿 execStreamOpts 作
    // baseStreamOpts，计划步 suggestedTools 经 resolveSuggestedToolDefinitions
    // 转正进执行轮可见集）。此前编排器路径绕过整个可见集组装，可见集退化成
    // 「全量 builtin 直塞」，预载/晋升在编排器轮全部失活。
    if (this.isTaskMode(mode)) {
      const corpus = filterSubagentOwnedTools(filterDeviceUnavailableTools([
        ...(streamOpts.chatToolsBuiltin ?? getBuiltinAgentChatTools()),
        ...(streamOpts.chatToolsExtra ?? []),
      ]));
      if (isStaticToolArchEnabled()) {
        // 显式禁网轮（2026-09-23）：束与目录语料一并剥联网检索族，防 tool_discover
        // 把搜索工具召回回来绕过开关。
        const webForbidden = ctx.webSearchForbidden === true;
        // 媒体轮（2026-10-21 根修）：用户只索图时工具面只有媒体工具，文字检索族
        // （search_web/deep_search/fetch_web/hot_rankings/info.*）从可见集与延迟
        // 目录里一起消失——「没要求查资料」不再靠模型自觉，而是没有可查的工具。
        const mediaOnlyRound =
          ctx.routeIntent === "media_retrieval" || isMediaOnlyRequest(text);
        const corpusSafe = webForbidden
          ? filterWebSearchTools(corpus)
          : mediaOnlyRound
            ? filterMediaModalityTools(filterTextSearchTools(corpus), text)
            : corpus;
        // 轻任务束确定性注入：束轮可见集恒同集（同 intent 同投影），前缀缓存稳定。
        // schema 走瘦身（首句描述、剥字段说明，与 travel 保底同款）——束的价值在
        // 「确定性可达」不在参数手册，全 schema 会把束轮输入抬高数 k token。
        const caps = ctx.turnPlan?.capabilities ?? [];
        const lightBeam =
          caps.length > 0 && !caps.includes("full")
            ? // 2026-10-22 定稿：束投影全量 schema（架构文档 5.1.4）——束的价值
              // 在「确定性可达」，schema 瘦身省下的 token 抵不过参数错误的重试。
              toolsMatchingCapabilityBeam(corpusSafe, caps)
            : [];
        // 2026-12-23 全量收编：任务面恒并入 24 常驻槽（+ obs_recall pin）——束轮/预载轮
        // 不再只给束或瘦身常驻，主 Agent 每轮都握着完整 24 槽专家入口。
        const residentCore = (): ChatCompletionTool[] => {
          if (!isSubagentFaceActive()) return [];
          const res = buildResidentTools(corpusSafe);
          const obs = corpusSafe.filter(
            (t) => t.type === "function" && t.function?.name === "obs_recall",
          );
          return dedupeToolsByName([...res, ...obs]);
        };
        if (lightBeam.length > 0 && !isSessionBudgetExceeded(ctx.sessionId ?? undefined, actorId)) {
          execStreamOpts = {
            ...streamOpts,
            toolExposureProfile: "explicit",
            chatToolsBuiltin: dedupeToolsByName([...residentCore(), ...lightBeam]),
            chatToolsExtra: corpusSafe,
          };
        } else {
          // deferred-primary（2026-09-23 token 优化，车道拆除后为主路径）：可见集 =
          // 轻量常驻子集 + 域信号预载（2026-10-01 S2：词面 top-5 域多数票 ≥3 →
          // 预载该域全族瘦身 schema，travel 硬编码的泛化——所有"模型自觉会写"的
          // 域统一覆盖），其余全量语料进 BM25 目录按需召回（能力面经域卡+域拉取
          // 可达）。
          const domainPreload = buildDomainPreloadTools(text, corpusSafe);
          // travel 意图强制可见（2026-10-10 P1）：确定性预执行要求工具在本轮
          // 可见集内（预执行器守卫），而域预载是词面多数票——「下周去三亚」这类
          // 弱词面轮可能 miss。判出 travel_planning 后 travel 全族确定性并入，
          // 与「路由判需要 → 工具必然可见」的束投影同一条结构保证。
          const travelForcePreload =
            ctx.routeIntent === "travel_planning"
              ? // 2026-10-22 定稿：travel 强制预载全量 schema（架构文档 5.1.4）。
                toolsInDomain(corpusSafe, "travel")
              : [];
          // 轻量常驻（2026-10-10 ②）：router-first 不再是纯预载——「提醒/回复/
          // 记一下」类短口语动作的 BM25 词面召回天然弱（通词被 IDF 闸杀、强票位
          // 被长描述族占走，benchmark 三条实证 miss），轻动作/感知工具确定性
          // 常驻；与预载/晋升重名由下方去重收敛。
          const lightTools = buildResidentSlimTools(corpusSafe);
          // 显式技能调用（2026-12-09）：点名技能在任务面同样强制可见。
          const forcedSkillTools = (() => {
            const wanted = resolveForcedToolNames(ctx.forcedSkills);
            if (wanted.size === 0) return [] as ChatCompletionTool[];
            // 2026-12-23 全量收编：被点名细分技能映射到宿主专家槽名保证本轮直达。
            for (const n of [...wanted]) {
              const slot = subagentSlotForPrivateTool(n);
              if (slot) wanted.add(slot);
            }
            return corpusSafe.filter(
              (t) => t.type === "function" && wanted.has(t.function?.name ?? ""),
            );
          })();
          const preloadNames = new Set(
            [...domainPreload, ...travelForcePreload, ...lightTools, ...forcedSkillTools]
              .map((d) => (d.type === "function" ? d.function?.name : "") ?? "")
              .filter(Boolean),
          );
          // 晋升常驻（2026-10-09 L4，双面共用）：高频成功工具进 deferred-primary 可见集
          execStreamOpts = {
            ...streamOpts,
            toolExposureProfile: "explicit",
            chatToolsBuiltin: dedupeToolsByName([
              ...residentCore(),
              ...domainPreload,
              ...travelForcePreload,
              ...forcedSkillTools,
              ...lightTools,
              ...buildPromotedChatTools(corpusSafe, preloadNames),
            ]),
            chatToolsExtra: corpusSafe,
          };
        }
      } else {
        // legacy（AGENT_TOOL_ARCH=legacy 回滚档）：空可见集 + 全量目录语料，
        // prepareToolsWithToolSearch 会把全量工具视为 deferred 并自动注入
        // tool_discover 桥。per-turn LLM planner 暗门已删（2026-10-01）：
        // 每轮一次规划调用是被否决的架构，legacy 档统一桥召回语义。
        if (corpus.length > 0) {
          execStreamOpts = {
            ...streamOpts,
            toolExposureProfile: "explicit",
            chatToolsBuiltin: [],
            chatToolsExtra: corpus,
          };
        }
      }
    }

    const userTurn: ChatUserTurn = {
      text,
      ...(opts?.visionFrames?.length ? { visionFrames: opts.visionFrames } : {}),
      // 把 WS 客户端的 messageId 透传为 ChatUserTurn.clientMessageId；
      // provider 会在把 user 消息 push 进 thread 时登记到反向索引，供后续编辑/重发按 id 命中。
      ...(opts?.chatUserMessageId ? { clientMessageId: opts.chatUserMessageId } : {}),
    };

    const chatSessionId = resolveTurnSessionId(
      opts?.sessionId,
      actorId,
      resolvePrimaryChatSessionId(
        actorId,
        getAgentRuntimeConfig().masterDelegation.enabled,
      ),
    );

    if (useExplicitPlanner) {
      const chatKey = opts?.chatUserMessageId ?? randomUUID();
      const peSessionId = planExecuteSessionId(actorId, chatKey);

      const result = await runPlanExecuteLoop({
        provider,
        planSessionId: peSessionId,
        userText: text,
        visionFrames: opts?.visionFrames,
        onDelta: (delta) => opts?.onAssistantDelta?.(delta),
        onPhaseStatus: opts?.onAgentPhaseStatus,
        onPlanReady: opts?.onPlanReady,
        toolCtx,
        // 2026-10-10 编排器协同：任务面工具装配（router-first/轻量常驻/预载/
        // 晋升）对 plan-execute 路径同样生效，计划步 suggestedTools 才有语料
        // 可转正（此前编排器拿的是未装配的 streamOpts，绕过了整个可见集组装）。
        baseStreamOpts: execStreamOpts,
        onToolBatchForExecute: onBatchFromCaller,
      });
      full = result.finalText;
      modelCallsConsumed = Math.max(1, result.modelCalls);
      pePlan = result.plan;
      peExhausted = result.exhaustedRetries;
      provider.clearSession?.(peSessionId);
      provider.appendThreadTurn?.(chatSessionId, userTurn, full);
    } else {
      const mergedStreamOpts: AgentStreamOptions | undefined =
        execStreamOpts || onBatchFromCaller || opts || provider.id === "moonshot-kimi"
          ? {
              ...(execStreamOpts ?? {}),
              ...(onBatchFromCaller
                ? {
                    toolLoop: {
                      ...(execStreamOpts?.toolLoop ?? {}),
                      onAfterToolBatch: onBatchFromCaller,
                    },
                  }
                : {}),
              // 后台任务（dispatch 派发）以 ephemeral 执行：不自动落 thread，
              // 由 dispatchBackgroundTask 以单条任务记录显式并入（防 user 消息重复）
              ...(ctx.ephemeralTurn ? { ephemeralTurn: true } : {}),
              // B1 度量打标：任务面按档位分 stage（fast=先轻后重段1，complex=升级段/完整通道）；
              // 前台对话轮不传，由 provider 按分支落 main_chat / main_chat_tools；
              // 派发方显式指定（goal 派发归因）时优先
              ...(ctx.auditStageOverride
                ? { auditStage: ctx.auditStageOverride }
                : ctx.taskHubTaskId
                  ? {
                      auditStage:
                        ctx.turnPlan?.tier === "flash" ? "task_plane_light" : "task_plane_full",
                    }
                  : {}),
              agentAccessMode: ctx.orchestrateToolCtx?.agentAccessMode,
              phoneBridgeOnline: ctx.orchestrateToolCtx?.phoneBridgeOnline,
              ...(provider.id === "moonshot-kimi" ? { disableThinking: true } : {}),
            }
          : undefined;

      // 前台（fast）：小工具集直答/派发（原生 tool_calls；tagProtocol 灰度时零工具 + 标签）。
      // 任务面（complex，one-shot 引擎）：工具循环 + 出口自检续波。
      //
      // 工具意图升级（2026-09-11 根修）：模型在无工具轮次用 DSML 文本形式发起
      // 工具调用（如对话面轮次想调某个延迟目录工具）时，provider 非工具
      // 分支提取出调用但无执行器，抛 ToolIntentWithoutToolsError。此处捕获并升级
      // 到任务面重跑同一句消息——与下方两个出口闸同构；重跑走任务面（mode=task）
      // 不再进本 catch，天然只触发一次。
      try {
        full = await provider.streamCompletion(
          chatSessionId,
          userTurn,
          (delta) => opts?.onAssistantDelta?.(dispatchFilter ? dispatchFilter.feed(delta) : delta),
          toolCtx,
          mergedStreamOpts,
        );
      } catch (err) {
        if (err instanceof ToolIntentWithoutToolsError && this.isChatMode(mode)) {
          // 阶段2-1：升级重跑纳入 TurnBudget，防止闸门叠加导致最坏耗时无上界
          if (!turnBudget.tryUpgrade("tool_intent_upgrade")) {
            throw err;
          }
          const intentNames = err.toolCalls
            .map((c) => c.name ?? "?")
            .filter(Boolean)
            .slice(0, 3)
            .join(", ");
          console.info(
            `[AgentCore] 对话面工具意图升级转任务面：${text.slice(0, 48)}` +
              (intentNames ? `（意图工具：${intentNames}）` : ""),
          );
          return this.runStandardLlmPath(actorId, text, "task", opts, {
            ...ctx,
            turnBudget,
            turnPlan: { budget: TASK_PLANE_FALLBACK_BUDGET, capabilities: ["full"], tier: "flash" },
          });
        }
        throw err;
      }

      // ── [dispatch:...] 标签出口（2026-09-05 前后台架构）──
      // 从完整回复解析派发请求 → 送后台；最终文本剥标签（流式已逐块剥离，
      // 这里对 flush 残尾与整体做兜底），保证用户可见文本与记忆/journal 无标签。
      let dispatchedViaTag = 0;
      if (dispatchFilter) {
        const tail = dispatchFilter.flush();
        if (tail && opts?.onAssistantDelta) opts.onAssistantDelta(tail);
        full = stripDispatchTags(full);
        const requests = parseDispatchTags(full);
        dispatchedViaTag = requests.length;
        for (const req of requests) {
          console.info(`[AgentCore] 前台标签派发：${req.goal.slice(0, 60)}`);
          this.dispatchBackgroundTask(actorId, {
            sessionId: ctx.sessionId,
            chatUserMessageId: opts?.chatUserMessageId,
            goal: req.note ? `${req.goal}\n（补充：${req.note}）` : req.goal,
            source: "dispatch_tag",
          });
        }
      }

    }

    const reply = await this.turnFinalizer.finish(actorId, text, full, {
      streamedChunks: true,
      modelCallsConsumed,
      planExecuteUsed: useExplicitPlanner,
      pePlan,
      peExhausted,
      messageId: opts?.chatUserMessageId,
      sessionId: opts?.sessionId,
      toolTraces,
    });
    if (attemptedToolCalls.length > 0) {
      reply.attemptedToolCalls = attemptedToolCalls;
    }
    return reply;
  }

  /**
   * 前置检索执行器（扣子式 search-before-LLM 的「插件节点」）。
   *
   * 用路由器生成的 search_query 走 ToolRegistry 里注册的 search_web
   * （与模型自调完全同一条生产链路：anysearch API 直出 + 兜底相关性闸门），
   * 把真实返回压缩为证据块。带硬超时：检索拖长时宁可放弃证据块
   * （回退模型自决 + 出口闸），也不阻塞对话轮。
   *
   * 返回值三态（2026-09-13）：
   *   - 证据块文本：搜到条目，注入为「本轮事实唯一依据」；
   *   - 零结果标注块：搜索真实执行了但 0 条相关——同样注入，让模型如实说
   *     「搜过、查不到」，而不是谎称「搜过了，全是旧闻」（虚构搜索见闻）；
   *   - null：检索本身失败/超时（非确定性结论），跳过注入，回退模型自决。
   */
  /**
   * 时间问题的确定性证据块（2026-10-11，零网络）：与 system 的【当前时间】块
   * 同一来源（本轮已装配的 currentTime 优先，缺失时现场构造），绝不做网页搜索
   * ——网页快照里的时间是爬取时刻的旧值（实盘实证：差 5 个月）。证据块非空
   * 还保证 realtime 出口闸的「已有证据块零工具直答」豁免照常成立。
   */
  private buildClockEvidence(actorId: string, currentTimeBlock?: string): string {
    // 兜底路径同样必须带用户时区——此前这里 `buildCurrentTimePrompt(new Date())`
    // 裸调，直接用服务器时区，与 system 的【当前时间】块可能差 8-13 小时。
    const line =
      currentTimeBlock?.trim() ||
      buildCurrentTimePrompt(new Date(), this.actorContext?.resolveClock(actorId).timezone);
    return [
      "【实时证据｜本地时钟（刚刚生成，权威）】",
      /^当前时间/.test(line) ? line : `当前时间：${line}`,
      "当前时间/今天日期/星期几一律以上面为准（与 system 的【当前时间】块一致）；禁止引用任何网页快照或搜索结果里的时间。",
    ].join("\n");
  }

  

  /**
   * 前后台架构：派发后台任务（2026-09-05）。
   *
   * task.dispatch 工具的唯一执行端：立即登记 TaskHub 并返回
   * taskId（前台不阻塞，继续与用户对话）。后台以 ephemeral 会话执行
   * （不继承外层 signal、不重复写 user 消息进 thread），完成后：
   *   - 结果以新 messageId（assistant-task-<id>）经 wsRegistry 直推为独立
   *     assistant 消息——只含结果本体（2026-09-09 起不带标识头），不经过
   *     WS turn 的 isStale 门控，用户中途继续对话也不会丢结果；
   *   - 交换以单条 assistant 角色「任务记录」显式并入对话 thread，后续
   *     轮次上下文可见（不伪造 user 轮，防任务原文被当成用户发言）。
   *
   * @returns taskId（launch 未就绪/provider 不可用时返回 null）
   */
  /**
   * 用户取消后台任务（2026-09-08 对话面回执配套）。
   *
   * 软取消语义：标记 TaskHub 记录为 cancelled 并广播；执行闭包在
   * 排队出列/每次流式增量/收尾投递三处检查该标记——排队中直接短路不跑，
   * 已在跑的 LLM 轮自然跑完但不投递结果、不并对话 thread（有界浪费，
   * 换取不动 runStandardLlmPath 的信号量契约）。
   *
   * @returns 是否成功标记（任务不存在/会话不符/已是终态返回 false）
   */
  cancelBackgroundTask(actorId: string, taskId: string): boolean {
    const taskHub = getTaskHub();
    const record = taskHub.get(taskId);
    if (!record || record.sessionId !== actorId) return false;
    if (
      record.state === "done" ||
      record.state === "failed" ||
      record.state === "cancelled"
    ) {
      return false;
    }
    taskHub.setState(taskId, "cancelled");
    // 自动转后台的直接工具调用：取消即中止执行（协作式，handler 可消费 signal）
    this.backgroundToolAborts.get(taskId)?.abort();
    this.backgroundToolAborts.delete(taskId);
    console.info(`[AgentCore] 后台任务已取消 ${taskId} (goal=${record.goal.slice(0, 60)})`);
    return true;
  }

  /**
   * 工具级后台配置的执行端：直接跑这一次原始工具调用（不经 LLM 重决策），
   * 结果交给 dispatchBackgroundTask 既有收尾链路（thread 并入 / WS 直推 / 系统推送）。
   */
  private async runBackgroundDirectTool(
    actorId: string,
    sessionId: string,
    taskId: string,
    call: { name: string; args: Record<string, unknown> },
    isCancelled: () => boolean,
  ): Promise<string> {
    const hub = getTaskHub();
    hub.setProgress(taskId, `执行 ${call.name}`);
    const controller = new AbortController();
    this.backgroundToolAborts.set(taskId, controller);
    try {
      const ctx = this.toolContextFactory.create({
        actorId,
        sessionId,
        source: "auto_background_tool",
        ...(typeof call.args.query === "string" && call.args.query.trim()
          ? { userText: call.args.query.trim().slice(0, 500) }
          : {}),
      });
      const out = await ctx.executeTool(call.name, call.args, { signal: controller.signal });
      if (isCancelled()) return "";
      if (!out.ok) {
        const reason =
          typeof out.result?.error === "string" && out.result.error.trim()
            ? out.result.error.trim()
            : `${call.name} 执行失败`;
        throw new Error(reason);
      }
      const text = formatBackgroundToolResult(call.name, out.result);
      if (!text) throw new Error(`${call.name} 没有返回可用结果`);
      return text;
    } finally {
      this.backgroundToolAborts.delete(taskId);
    }
  }

  /**
   * 工具级后台配置入口（2026-12-05）：工具循环判定某次调用属于长工具后，
   * 把「原始工具调用」交给后台直接执行。返回 taskId 表示已接管。
   */
  private dispatchAutoBackgroundTool(input: {
    actorId: string;
    sessionId?: string;
    chatUserMessageId?: string;
    userText?: string;
    toolName: string;
    args: Record<string, unknown>;
  }): { taskId: string } | null {
    const preview = JSON.stringify(input.args ?? {}).slice(0, 180);
    const goal = `后台执行 ${input.toolName}${preview && preview !== "{}" ? `：${preview}` : ""}`;
    const taskId = this.dispatchBackgroundTask(input.actorId, {
      sessionId: input.sessionId,
      ...(input.chatUserMessageId ? { chatUserMessageId: input.chatUserMessageId } : {}),
      goal,
      source: "auto_background_tool",
      directToolCall: { name: input.toolName, args: input.args },
    });
    return taskId ? { taskId } : null;
  }

  dispatchBackgroundTask(
    actorId: string,
    input: {
      sessionId?: string;
      chatUserMessageId?: string;
      goal: string;
      source?: string;
      /**
       * 路由层 TurnPlan（2026-09-09）：route_task_plane 派发传入，取代默认快速通道
       * 预算，让后台执行按意图档位（realtime/media=3 flash、multi-step=4 pro）运行。
       */
      turnPlan?: { budget: number; capabilities: string[]; tier: string };
      /**
       * 完整通道起步（2026-09-09）：跳过「桥工具快速通道先试」——快速通道只有
       * tool_discover 桥 + Flash 档，业务工具靠 BM25 召回两跳，弱模型
       * 经常跳过直接口头编结果（照片任务不真搜的根因）。路由派发恒为 true。
       */
      fullChannel?: boolean;
      /**
       * 外部轮上下文（2026-09-09）：后台 ephemeral 执行 msgs=[] 不读 thread，
       * 以下 prompt 块是后台执行唯一的记忆来源，缺省即「失忆执行」（「重新找」
       * 看不到上一轮的根因之一）。由调用方（handleUserMessage 任务面派发）透传。
       */
      route?: RouteDecision;
      narrativeRecall?: string;
      userLocation?: string;
      personalization?: PersonalizationPromptSlice;
      shortTermTurn?: ShortTermTurnContext;
      orchestrateToolCtx?: ReturnType<AgentCore["buildOrchestrateOpts"]>;
      cognitiveEmotion?: import("../brain/types.js").EmotionVector | null;
      /**
       * 自动重跑代数（2026-09-23 重启恢复）：restart-recovery 重派被打断任务时
       * 传入（上一代 +1），TaskHub 台账据此累计，达上限不再自动重跑。
       */
      restartCount?: number;
      /**
       * 工具级后台配置（2026-12-05）：直接执行这一次原始工具调用，
       * 不再跑 LLM 任务面。用于 browser_task / code.run 等长工具自动转后台。
       */
      directToolCall?: { name: string; args: Record<string, unknown> };
      /**
       * token 审计 stage 覆盖（2026-10-01）：goal 计划步骤传 "goal_plan_stage"
       * 单列归因（usage 台账可见主动性执行成本），缺省按任务面 light/full 分档。
       */
      auditStage?: string;
    },
  ): string | null {
    const provider = this.chatProviderFor(actorId);
    if (!provider?.isEnabled()) return null;
    // 预算闸门（2026-09-19 P1-2）：会话/单日 token 超限时拒绝新的重活派发——
    // 已在跑的任务不中断，只不再叠加。返回 null 让 task.dispatch 向用户如实说明。
    if (isSessionBudgetExceeded(input.sessionId, actorId) || isDailyBudgetExceeded(actorId)) {
      console.warn(
        `[AgentCore] 预算超限，拒绝后台任务派发 (goal=${input.goal.slice(0, 60)})`,
      );
      return null;
    }
    const sessionId = input.sessionId?.trim() || actorId;
    const taskHub = getTaskHub();
    const taskId = `task-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    taskHub.submit({
      taskId,
      sessionId,
      ...(input.chatUserMessageId ? { replyAnchorId: input.chatUserMessageId } : {}),
      goal: input.goal,
      ...(input.restartCount && input.restartCount > 0 ? { restartCount: input.restartCount } : {}),
      ...(input.directToolCall ? { directToolCall: input.directToolCall } : {}),
    });
    console.info(
      `[AgentCore] 后台任务已派发 ${taskId} (source=${input.source ?? "task.dispatch"}, goal=${input.goal.slice(0, 60)})`,
    );

    const registry = this.wsRegistry;
    const messageId = `assistant-task-${taskId}`;
    /** 软取消检查：cancelled 后停止一切向对话面的投递（增量/结果/thread 并入）。 */
    const isCancelled = (): boolean =>
      getTaskHub().get(taskId)?.state === "cancelled";
    let seq = 0;
    // 任务面流式出口此前是裸 delta：模型按 render 协议写在回复末尾的
    // [NEXT_UP_START] 块（以及错写变体）会原样推给用户，done 再替换才消失。
    // 与 WS 对话面同构挂上流式标记 guard，块内容全程不出口。
    const streamGuard = createStreamMarkerGuard();
    const sendChunk = (text: string): void => {
      // 2026-11-05 文字打字机退役（模型仍流式生成）：任务面结果只由下方 ChatAssistantDone 下发。
      void text;
      return;
    };
    const pushDelta = (delta: string): void => {
      if (!delta || isCancelled()) return;
      const safe = streamGuard.feed(delta);
      if (!safe) return;
      sendChunk(safe);
    };
    /** 收尾前放行被误扣的普通残段；未闭合的标记块一律丢弃。 */
    const flushStream = (): void => {
      const tail = streamGuard.flush();
      if (tail) sendChunk(tail);
    };
    const pushDone = (
      finalText: string,
      mediaCards: MediaCardItem[] = [],
      followups: string[] = [],
      ok = true,
    ): void => {
      // 定稿前放行流式 guard 扣留的普通残段（未闭合的标记块直接丢弃）。
      flushStream();
      try {
        // 投递失败（用户离线：trySend false / registry 缺失）即丢弃这一路 WS 直投。
        // 任务结果已由 appendTaskRecord 落盘到对话 thread，重开 App 拉历史可见；
        // 不再入 TaskOutbox 等重连重放（2026-11-24 用户拍板：重连不补投旧内容）。
        // 回复信封 blocks（v2 统一序列）：与 WS 对话路径同构——媒体段按交错锚定
        // 编入 blocks，卡片与照片同一条序列下发。原先 blocks 只装 text/card，
        // 客户端优先 blocks 即丢任务结果照片；renderBlocks 一并下发，旧客户端
        // 与历史回放（blocks 不落盘）走原字段回退。
        // 结构化通道迁移（2026-10-10）：正文中的 CONTENT_SUMMARY 块摘出为
        // summaryCard 字段，文本通道不携带 JSON（与 WS 对话路径同构）。
        let summaryCard: Record<string, unknown> | undefined;
        {
          const extracted = extractContentSummaryCard(finalText);
          if (extracted.card && mediaCards.length === 0) {
            summaryCard = extracted.card;
          }
          finalText = extracted.text;
        }
        // 平铺图集无条件走 captioned 版式（2026-10-21）：照片之间只允许各自的
        // caption，正文整块放在图集前；caption 缺失也不再切段交错。
        const renderBlocks =
          mediaCards.length > 0
            ? allImageCardsHaveCaption(mediaCards) || isFlatImageGallery(mediaCards)
              ? buildCaptionedRenderBlocks(finalText, mediaCards)
              : buildInterleavedRenderBlocks(finalText, mediaCards)
            : [];
        // P1 统一出口：任务面与 WS 对话面共用同一个信封投影，字段不再分叉。
        const taskEnvelope = buildRenderEnvelope({
          finalText,
          mediaCards,
          renderBlocks,
          ...(summaryCard ? { summaryCard } : {}),
          followups,
          legacyBlocks: buildReplyBlocks(finalText, renderBlocks),
        });
        // WS 连接注册表的键是 actor（主会话 = actorId，旁聊线程键 side:… 只走载荷
        // threadId 路由）：多窗口旁聊里派出的后台任务此前用 sessionId(=side:…) 当键
        // 恒投不达，结果只落库不弹屏。这里统一投 actorId + 携带 threadId。
        const delivered =
          registry?.trySend(
            actorId,
            JSON.stringify({
              type: ServerEventType.ChatAssistantDone,
              payload: {
                sessionId: actorId,
                ...(sessionId !== actorId ? { threadId: sessionId } : {}),
                messageId,
                toolCalls: [],
                source: "task_plane",
                ...expandEnvelopeToDoneFields(taskEnvelope),
                // 零块信封不上 wire（2026-12-25）：与 buildDoneFrame 同一口径
                ...(taskEnvelope.blocks.length > 0
                  ? { renderEnvelope: compactEnvelopeForWire(taskEnvelope) }
                  : {}),
              },
            }),
          ) ?? false;
        // 离线才推系统通知 → 同一条结果必须进聊天记录（2026-12-03 用户定调）：
        // appendTaskRecord 只进模型线程（且是 system 角色），`/history?full=1`
        // 从 WAL 反解，不写这里的话用户点开通知只看得到 110 字摘要、翻不到正文。
        // 走对话历史落账管线（统一出口）；留底失败不影响推送与结果投递。
        if (!delivered) {
          getHistoryLanding().land({
            actorId,
            ...(sessionId !== actorId ? { threadId: sessionId } : {}),
            messageId,
            text: finalText,
            source: "task_offline",
            kind: "agent_task",
          });
        }
        // 任务跑完→系统推送（2026-11-24 用户拍板）：在线已 WS 送达就不重复弹；
        // 离线推一次标题+摘要，失败即丢。结果本身已在 thread 落盘，重开 App 可见。
        this.taskCompletionPush?.({
          actorId,
          text: finalText,
          ok,
          onlineDelivered: delivered,
        });
      } catch {
        /* 信封构造异常：结果同样已在 thread 落盘，不补投 */
      }
    };

    void (async () => {
      // A3 后台任务并发闸：先等本 actor 的名额（一个人的几个任务不能排空整条 bg
      // 通道，云端多用户时别人只能干等），再等全局槽位；超出的任务在此 FIFO 排队
      // （acquire 无超时）。排队期间 TaskHub 仍为 running，进度行注明等待槽位。
      getTaskHub().setProgress(taskId, "等待并行执行槽位");
      const releaseTaskSlot = await acquireBgTaskSlots(actorId, 0);
      // 排队期间被取消：出列即短路，不再执行（已广播 cancelled 回执）
      if (isCancelled()) {
        releaseTaskSlot();
        return;
      }
      const firstAttemptStart = Date.now();
      // 派发上下文兜底（2027-01-01）：模型主动 task.dispatch 的 launch 只透传 goal/note，
      // 后台 ephemeral 执行（msgs=[] 不读 thread）曾全程「失忆」——画像/位置全靠模型
      // 把 goal 写全。这里对缺省字段做廉价兜底：画像轻量切片（纯存储、零 LLM、零学习
      // 副作用）+ 用户位置（快照/按需 RPC）。路由派发等已带上下文的调用方原样透传不受影响。
      const carriedPersonalization =
        input.personalization ??
        ((await this.userPersonalizationService?.getProfileOnlySlice(actorId).catch(
          () => ({}) as PersonalizationPromptSlice,
        )) as PersonalizationPromptSlice | undefined) ??
        {};
      const carriedUserLocation =
        input.userLocation ??
        (await this.resolveUserLocationForPrompt(actorId).catch(() => undefined));
      // 外部轮上下文透传（2026-09-09）：ephemeral 执行 msgs=[] 不读 thread，记忆/
      // 召回/位置等全部依赖这些 prompt 块；两段执行（首跑 + 升级重跑）共用。
      const carriedTurnCtx = {
        ...(input.narrativeRecall ? { narrativeRecall: input.narrativeRecall } : {}),
        ...(carriedUserLocation ? { userLocation: carriedUserLocation } : {}),
        ...(Object.keys(carriedPersonalization).length > 0
          ? { personalization: carriedPersonalization }
          : {}),
        ...(input.shortTermTurn ? { shortTermTurn: input.shortTermTurn } : {}),
        ...(input.orchestrateToolCtx ? { orchestrateToolCtx: input.orchestrateToolCtx } : {}),
        ...(input.cognitiveEmotion ? { cognitiveEmotion: input.cognitiveEmotion } : {}),
      };
      /** 媒体结果捕获：search_images/search_videos 结果随任务结果消息投递 mediaCards。 */
      const capturedMedia: Array<{ toolName: string; result: Record<string, unknown> }> = [];
      /** 行程回执捕获：travel.plan-itinerary 执行回执，收尾时确定性附行程卡（与 WS 对话路径同构）。 */
      const capturedTravel: Array<{ toolName: string; result: Record<string, unknown> }> = [];
      // ── 里程碑进度推送（2027-01-01 v3：事件驱动 + 全程至多一条）──
      // 大多数任务不推任何里程碑：完成即无缝衔接回复终局。仅当长任务中途出现
      // 实质进展（progressLine 变更 + 内容去重 + 防抖门槛）且用户在线时，最多
      // 推一条「有新进展」，其余细节走可查通道（progressLine / task.status）。
      // 仅在线 WS 直投；离线不推不补投（终局必有系统推送兜底）。
      const MILESTONE_FIRST_MIN_MS = 90_000;
      const MILESTONE_MIN_GAP_MS = 180_000;
      const MILESTONE_MAX = 1;
      let milestoneCount = 0;
      let lastMilestoneAt = 0;
      let lastMilestoneLine = "";
      const milestoneGoalHead =
        input.goal.slice(0, 40) + (input.goal.length > 40 ? "…" : "");
      const sendMilestone = (progress: string): void => {
        const milestoneText = `「${milestoneGoalHead}」有新进展：${progress}。办好后会把结果发你。`;
        milestoneCount += 1;
        const milestoneEnvelope = buildRenderEnvelope({
          finalText: milestoneText,
          mediaCards: [],
          renderBlocks: [],
          legacyBlocks: buildReplyBlocks(milestoneText, []),
        });
        const delivered =
          this.wsRegistry?.trySend(
            actorId,
            JSON.stringify({
              type: ServerEventType.ChatAssistantDone,
              payload: {
                sessionId: actorId,
                ...(sessionId !== actorId ? { threadId: sessionId } : {}),
                messageId: `assistant-task-progress-${taskId}-${milestoneCount}`,
                toolCalls: [],
                source: "task_plane_progress",
                ...expandEnvelopeToDoneFields(milestoneEnvelope),
              },
            }),
          ) ?? false;
        console.info(
          `[AgentCore] 任务里程碑进度${delivered ? "已送达" : "未送达(离线丢弃)"} ${taskId} (#${milestoneCount}): ${progress}`,
        );
      };
      const unsubscribeMilestone = getTaskHub().addExtraListener((record, kind) => {
        if (record.taskId !== taskId || kind !== "progress") return;
        if (isCancelled() || milestoneCount >= MILESTONE_MAX) return;
        const line = (record.progressLine ?? "").trim();
        // 内部排队术语不透出；内容与上次推送相同不推（去重）
        if (!line || line === "等待并行执行槽位" || line === lastMilestoneLine) return;
        const now = Date.now();
        // 防抖：首条距任务开始 ≥90s，后续距上一条 ≥180s——工具密集时不会连续弹
        const minGap = lastMilestoneAt > 0 ? MILESTONE_MIN_GAP_MS : MILESTONE_FIRST_MIN_MS;
        if (now - Math.max(lastMilestoneAt, record.startedAt) < minGap) return;
        lastMilestoneLine = line;
        lastMilestoneAt = now;
        sendMilestone(line);
      });
      try {
        // 快速通道（默认起步，2026-09-05 先轻后重）：tool router 召回执行
        //（可见集=桥工具，零业务 schema）+ Flash 档；段1 即流式（A4，2026-09-08）：
        // 产出直接推给用户（pushDone 以完整 finalText 收尾同一 messageId），升级段延续同一消息流。
        // 路由派发（fullChannel）跳过快速通道：delegate 能力束直接注入业务工具，
        // 避免「Flash + 桥两跳召回」弱链路跳过工具口头编结果。
        let finalText = "";
        if (input.directToolCall) {
          // 工具级后台配置：直接执行原始工具调用，不再跑 LLM 任务面。
          finalText = await this.runBackgroundDirectTool(
            actorId,
            sessionId,
            taskId,
            input.directToolCall,
            isCancelled,
          );
        } else {
        let result = await this.runStandardLlmPath(
          actorId,
          input.goal,
          "task",
          {
            sessionId,
            ...(input.chatUserMessageId ? { chatUserMessageId: input.chatUserMessageId } : {}),
            onAssistantDelta: pushDelta,
            // 复用外部轮语义路由（2026-09-09）：内层不再对裸 goal 重新路由——
            // 省一次路由 LLM 调用，且防短 goal 被改判 chat 面而跳过工具。
            ...(input.route ? { routeDecision: input.route } : {}),
          },
          {
            sessionId,
            turnPlan:
              input.turnPlan ?? { budget: TASK_PLANE_FALLBACK_BUDGET, capabilities: ["full"], tier: "flash" },
            taskHubTaskId: taskId,
            ephemeralTurn: true,
            ...(input.auditStage ? { auditStageOverride: input.auditStage } : {}),
            // 记忆注入（2026-09-09）：ephemeral 不读 thread，上下文全靠外部轮透传。
            ...carriedTurnCtx,
            // 媒体捕获必须挂 ctx.backgroundOnToolExecuted：runStandardLlmPath 的
            // toolCtx 只接 ctx 层回调（orchestrateToolCtx / backgroundOnToolExecuted），
            // opts.onExternalToolExecuted 在后台路径不会被读取（挂错层 = 卡片恒空）。
            backgroundOnToolExecuted: (info) => {
              if (info.ok && info.result) {
                const effective = info.effectiveTool ?? info.toolName;
                capturedMedia.push({ toolName: effective, result: info.result });
                if (effective === "travel.plan-itinerary") {
                  capturedTravel.push({ toolName: effective, result: info.result });
                }
              }
            },
            ...(input.fullChannel ? {} : { toolRecallOnly: true }),
          },
        );
        finalText = (result.text ?? "").trim();
        const firstAttemptedTools = result.attemptedToolCalls ?? [];
        const firstAttemptMs = Date.now() - firstAttemptStart;
        if (!finalText || isApologyStyleFallback(finalText)) {
          // 分级升级（A2，2026-09-08）：废除无差别整轮重放（旧"先轻后重"残留，
          // 与双面架构"升级重放→换路续波"原则相悖）。
          // - 段1 已真实调用过工具 → 召回是好的、败在收尾：保留桥召回（toolRecallOnly，
          //   免 planner + 免全量 schema），把已尝试的调用轨迹带入升级段 prompt，
          //   相同调用在 60s TTL 缓存内直接复用结果，不重复执行；
          // - 段1 零工具调用 → 大概率召回失败：维持完整通道（planner 显式注入）。
          const carryTrace = firstAttemptedTools.length > 0;
          if (carryTrace) {
            pushDelta("\n\n");
          }
          console.info(
            `[AgentCore] 后台任务首轮未收尾，升级重跑（${carryTrace ? "延续已执行轨迹" : "完整重规划"}）：${input.goal.slice(0, 60)}`,
          );
          const upgradedGoal = carryTrace
            ? `${input.goal}\n\n[系统备注] 此前一次快速执行已调用过：${firstAttemptedTools.slice(0, 6).join("；")}，但未产出有效回复。请在其基础上继续完成任务并给出最终回复；相同调用的结果已被缓存，可直接重发获取，不要从零重复无关步骤。`
            : input.goal;
          result = await this.runStandardLlmPath(
            actorId,
            upgradedGoal,
            "task",
            {
              sessionId,
              ...(input.chatUserMessageId ? { chatUserMessageId: input.chatUserMessageId } : {}),
              onAssistantDelta: pushDelta,
              ...(input.route ? { routeDecision: input.route } : {}),
            },
            {
              sessionId,
              turnPlan: { budget: 3, capabilities: ["full"], tier: "pro" },
              taskHubTaskId: taskId,
              ephemeralTurn: true,
              ...(input.auditStage ? { auditStageOverride: input.auditStage } : {}),
              // 升级段同样透传外部轮上下文（失忆执行会在升级段复发）。
              ...carriedTurnCtx,
              backgroundOnToolExecuted: (info) => {
                if (info.ok && info.result) {
                  const effective = info.effectiveTool ?? info.toolName;
                  capturedMedia.push({ toolName: effective, result: info.result });
                  if (effective === "travel.plan-itinerary") {
                    capturedTravel.push({ toolName: effective, result: info.result });
                  }
                }
              },
              ...(carryTrace ? { toolRecallOnly: true } : {}),
            },
          );
          finalText = (result.text ?? "").trim();
          recordBackgroundOutcome(
            finalText ? "upgraded_ok" : "failed",
            firstAttemptMs,
            input.goal,
          );
        } else {
          recordBackgroundOutcome("direct_ok", firstAttemptMs, input.goal);
        }
        }
        // 已取消：轮次自然跑完但一切投递/记账短路——结果不进对话、不并 thread，
        // TaskHub 终态维持 cancelled（不被 done/failed 覆盖）。
        if (isCancelled()) {
          console.info(`[AgentCore] 后台任务取消后收尾，结果不再投递 ${taskId}`);
          return;
        }
        taskHub.setState(taskId, finalText ? "done" : "failed");
        // 媒体卡片聚合：search_images/search_videos 真实执行结果转结构化卡片，
        // 随任务结果消息投递（否则照片任务只有文字描述，卡片到不了客户端）。
        let mediaCards: MediaCardItem[] = [];
        for (const mt of capturedMedia) {
          const cards = extractMediaCards(mt.toolName, mt.result);
          if (cards.length > 0) mediaCards.push(...cards);
        }
        // 渲染/入库对账（2026-11-12 用户口径「前端渲染几张，资料库就收几张」）：
        // 被裁掉的卡从未渲染，标记 libraryHidden，与对话面同规则。
        const trimmed = splitMediaCardsByTopic(dedupMediaCards(mediaCards), {
          maxPerGroup: 4,
          maxPerSide: 2,
        });
        mediaCards = trimmed.kept;
        hideUnrenderedMediaCardsFromLibrary(trimmed.removed);
        // 真实图片描述（Coze 式「一图一句」，2026-10-06 补接）：任务面照片轮此前
        // 只在 WS 对话面路径（chat-user-message）生成 caption，任务面收尾漏接
        // ——用户要的「每张照片一句解读」在照片任务上永远缺席（真链取证）。
        // 失败/超时静默跳过，卡片保持无 caption 走旧渲染，与对话面降级策略一致。
        if (mediaCards.length > 0 && isImageCaptionEnabled()) {
          try {
            await captionMediaCards(mediaCards, {
              actorId,
              voice: { userText: input.goal, replyText: finalText },
            });
          } catch (err) {
            console.info(
              `[AgentCore] 任务面图片描述生成异常（忽略，回退旧渲染）: ${
                err instanceof Error ? err.message : String(err)
              }`,
            );
          }
        }
        // 结果不带「[后台任务·目标]」标识头（2026-09-09 产品决策）：对话面已有
        // 任务回执交代来龙去脉，结果气泡只呈现结果本体。归属仍由对话 thread 的
        // 单条「任务记录」承接（LLM 上下文可见，用户不可见）。
        if (finalText) {
          // 任务面结果不走 WS 管线的 processAssistantText（那里才做声明清洗/
          // 渲染路由），这里补齐同构的出口处理：剥模型复述的展示形态声明行
          // （[RENDER_HINT:xxx]/[RENDER_AS:xxx]，否则原样透出到用户屏幕）、
          // 附行程卡、版式归一化——与 WS 对话路径同构。
          finalText = stripResidualRenderDeclarations(finalText);
          // 「接下来你可以」接续建议剥离（2026-09-24 大理轮）：与 WS 对话面出口
          // 同构（chat-user-message extractNextUpSuggestions）。任务面收尾此前
          // 漏接这层——模型按 render 协议写在回复末尾的 [NEXT_UP_START] 块原样
          // 透出到用户屏幕并随任务记录固化进对话历史。建议句改随 done 载荷
          // 下发成可点胶囊；落库文本用剥后的 finalText，不再污染 LLM 上下文。
          // 顺序铁律：先剥 NEXT_UP 再附行程卡——模型把建议块写在回复末尾，
          // 行程卡附在它后面，若先附卡后剥离，extractNextUpSuggestions 从
          // [NEXT_UP_START] 起整段截断会把尾部行程卡一并吃掉（真机复现实证）。
          const nextUp = extractNextUpSuggestions(finalText);
          finalText = nextUp.text;
          // 行程回执裁决与 WS 对话路径同构（resolveTravelReceipt）：捕获漏拍
          // （缓存重放/升级段边缘）时按冷层近窗回捞兜底。任务面执行可能在
          // 并发闸排队，窗口放宽到 10 分钟，目标/正文点名目的地优先。
          const travelReceipt = capturedTravel[capturedTravel.length - 1];
          const resolvedTravel = resolveTravelReceipt({
            actorId,
            executedReceipt: travelReceipt?.result,
            goal: input.goal,
            finalText,
            fallbackWindowMs: 10 * 60 * 1000,
          });
          console.info(
            `[AgentCore] 任务面收尾附卡检查: capturedTravel=${capturedTravel.length} capturedMedia=${capturedMedia.length} tool=${travelReceipt?.toolName ?? resolvedTravel.toolName ?? "none"}`,
          );
          if (resolvedTravel.toolName && resolvedTravel.result) {
            finalText = attachTravelItineraryCard(
              finalText,
              resolvedTravel.toolName,
              resolvedTravel.result,
            );
            // 简报卡与对话面同构：把「这版按哪些假设排的」摊开 + 一键补心愿点
            finalText = attachTravelBriefCard(finalText, resolvedTravel.result, actorId);
          }
          // 视频媒体卡（2026-10-02）：video.grab/video.find 回执带可播放流时附
          // [RENDER_AS:video] 媒体标记，与 WS 对话面 attachDeterministicCards 的
          // videoResults 同构。任务面此前漏接——贴链接解析出无水印直链只能口头转述，
          // 客户端出不了内联播放器（真机复现：task_plane_light 轮解析成功但回复是纯文本直链）。
          const videoReceipt = [...capturedMedia]
            .reverse()
            .find((mt) => resolveVideoMediaSource(mt.toolName, mt.result) !== null);
          if (videoReceipt) {
            finalText = attachVideoMediaMarker(
              finalText,
              videoReceipt.toolName,
              resolveVideoMediaSource(videoReceipt.toolName, videoReceipt.result) ?? undefined,
            );
          }
          finalText = normalizeReplyCardLayout(finalText);
          // 对话 thread 以单条「任务记录」并入（ephemeral 执行不自动落 thread）。
          // 2026-09-08 改造：不再伪造 user 轮「[后台任务] <原文>」+ assistant 回复对
          // ——user 轮会让后续对话把任务原文当作用户说过的话接茬（说媒事故根因之一）。
          try {
            provider.appendTaskRecord?.(
              resolvePrimaryChatSessionId(
                actorId,
                getAgentRuntimeConfig().masterDelegation.enabled,
              ),
              input.goal,
              finalText,
            );
          } catch {
            /* thread 并入失败不影响结果投递 */
          }
          pushDone(finalText, mediaCards, nextUp.followups);
        } else {
          // 结构化失败回执（2026-09-19 P0-2）：执行跑完但没产出有效结果——
          // 带目标回显 + 下一步指引，且与成功路径同样并入对话 thread，
          // 否则对话面对「没办成」失忆，用户追问时模型只能靠回执猜。
          const notice = buildTaskFailureNotice(input.goal);
          try {
            provider.appendTaskRecord?.(
              resolvePrimaryChatSessionId(
                actorId,
                getAgentRuntimeConfig().masterDelegation.enabled,
              ),
              input.goal,
              notice,
            );
          } catch {
            /* thread 并入失败不影响结果投递 */
          }
          pushDone(notice, [], [], false);
        }
      } catch (err) {
        // 取消后的异常（含短路退出触发的竞态）不覆盖 cancelled 终态、不投递兜底文案
        if (!isCancelled()) {
          taskHub.setState(taskId, "failed");
          getTaskHub().setProgressThrottled(taskId, "执行失败");
          console.error("[AgentCore] 后台任务执行失败:", err);
          const notice = buildTaskFailureNotice(input.goal, err);
          try {
            provider.appendTaskRecord?.(
              resolvePrimaryChatSessionId(
                actorId,
                getAgentRuntimeConfig().masterDelegation.enabled,
              ),
              input.goal,
              notice,
            );
          } catch {
            /* thread 并入失败不影响结果投递 */
          }
          pushDone(notice, [], [], false);
        }
      } finally {
        unsubscribeMilestone();
        releaseTaskSlot();
      }
    })();
    return taskId;
  }

  /**
   * 中断/异常轮次的最小化兜底记账（2026-09-08）。
   *
   * 背景：轮次被新消息打断或异常失败时，各执行路径的 catch 直接返回空结果，
   * turnFinalizer.finish 整体跳过——已流式送达用户的部分回复不进任何账本：
   * 短期记忆挂起栈里的原始请求无法结清（默认 TTL 6 小时，期间每轮注入 open-loops，
   * agent 会反复重问已办成的事，实测「安排好了 11:30 提醒」后仍被追问「要提前多久」）、
   * turn WAL / 当日日志缺失该轮。
   *
   * 本方法以「已送达的部分回复」完成最小化收尾：STM 挂起项结清、WAL/日志记账、
   * 高信号记忆种植。只做记账，不触发任何 LLM 调用。幂等安全：reconcile/入栈均为
   * 去重幂等操作，重复调用无副作用。
   *
   * @param partialAssistantText 已流式送达用户的部分回复（空串时为无操作）
   */
  settleInterruptedTurn(
    actorId: string,
    userText: string,
    partialAssistantText: string,
    meta?: { sessionId?: string; messageId?: string },
  ): void {
    const trimmed = partialAssistantText.trim();
    if (!trimmed) return;
    void this.turnFinalizer
      .finish(actorId, userText, trimmed, {
        streamedChunks: true,
        modelCallsConsumed: 1,
        planExecuteUsed: false,
        pePlan: null,
        peExhausted: false,
        ...(meta?.messageId ? { messageId: meta.messageId } : {}),
        ...(meta?.sessionId ? { sessionId: meta.sessionId } : {}),
      })
      .catch((err) => {
        console.warn("[AgentCore] 中断轮次兜底记账失败(忽略):", err);
      });
  }

  /**
   * 紧急重生成：当主流程 + 降级都失败时，用最小化 prompt 直接调 LLM 生成回复。
   * 不再用 apology 兜底文案——让 agent 真正回复内容，哪怕是简短的。
   * 返回空串（而非 apology）让上层用工具结果拼接，调用方需处理空串。
   */
  private async emergencyRegenerate(
    actorId: string,
    userText: string,
    onAssistantDelta?: (delta: string) => void,
  ): Promise<string> {
    try {
      const provider = this.chatProviderFor(actorId);
      if (!provider?.isEnabled()) return "";
      const text = await provider.streamCompletion(
        `emergency-${actorId}-${Date.now()}`,
        { text: userText },
        (delta) => onAssistantDelta?.(delta),
        undefined,
        {
          ephemeralTurn: true,
          disableThinking: true,
          maxThreadMessages: 3,
        },
      );
      return text.trim();
    } catch (err) {
      console.error("[AgentCore] emergencyRegenerate 也失败:", err);
      // 已绑定 Key 但调用不可用（鉴权/余额/限流/故障等）：按错误类型回一句简短兜底，
      // 不再返回空串让用户干等无回应。
      return buildLlmUnavailableFallback(err);
    }
  }

  /** 应急重生成产出的兜底正文：补做轮次收尾（WAL/线程/画像记账），与正常轮一致。 */
  private finalizeEmergencyReply(
    actorId: string,
    userText: string,
    sessionId: string | undefined,
    assistantText: string,
    messageId?: string,
  ): void {
    const trimmed = (assistantText ?? "").trim();
    if (!trimmed) return;
    try {
      this.turnLifecycle.finalizeTurn({
        actorId,
        userText,
        assistantText: trimmed,
        sessionId,
        ...(messageId ? { messageId } : {}),
      });
    } catch (err) {
      console.warn("[AgentCore] 兜底回复收尾失败(忽略):", err);
    }
  }


private async finishLlmTurn(
    actorId: string,
    userText: string,
    assistantText: string,
    meta: {
      streamedChunks: boolean;
      modelCallsConsumed: number;
      planExecuteUsed: boolean;
      pePlan: TaskExecutionPlan | null;
      peExhausted: boolean;
      messageId?: string;
      sessionId?: string;
    },
    onAssistantDelta?: (delta: string) => void,
  ): Promise<AgentReply> {
    const outputSafety = this.brainCenter?.checkOutputSafety(assistantText, {
      actorId,
      sessionId: meta.sessionId,
      userText,
    });
    let sanitizedOutput = outputSafety?.sanitized ?? assistantText;

    // 剥离 LLM 回显的内部信号标签前缀（根源净化已在 provider 推流咽喉完成，
    // 这里是最终兜底，双保险防标签透出）：
    //  - 话题切换标签：[话题切换，只答这个] / [Topic switched — don't revisit.]
    //  - 停止/待用户输入信号：[STOP needs a message from the user]
    // 零 token 程序层剥离，不做重生成。
    sanitizedOutput = stripInternalControlTags(sanitizedOutput);

    // 钩子 3：RuntimeKernel 后置校验（零 token，程序层拦截违规输出）
    // 全程不向 LLM 发任何约束 prompt，纯规则匹配。违规时记录日志但不阻断输出（避免循环重生成）
    const runtimeKernel = getRuntimeKernel(actorId);
    if (runtimeKernel.isMinimalMode()) {
      const postResult = runtimeKernel.postValidate(sanitizedOutput);
      if (!postResult.ok) {
        console.warn(
          `[RuntimeKernel.postValidate] 输出违规，命中 ${postResult.hitPatterns.length} 条规则：`,
          postResult.violations,
        );
        // 当前策略：仅记录日志，不重生成（避免循环 + 失败时仍要给用户回复）
        // 后续如需重生成，可在此处加 retry 逻辑
      }
    }

    const trimmed = sanitizedOutput.trim();
    if (!trimmed) {
      // 空响应修复：不再用兜底文案，而是重新调用一次 LLM 强制出文本。
      // 根因：某些轮次 LLM 只返回 tool_calls 没有文本 delta，streamCompletion 返回空字符串。
      // 重新调用（不带工具上下文）让 LLM 基于对话历史生成自然回复。
      console.warn("[AgentCore] finishLlmTurn 收到空响应，重新调用 LLM 强制出文本");
      try {
        const provider = this.chatProviderFor(actorId);
        if (provider?.isEnabled()) {
          const regenerateText = await provider.streamCompletion(
            `regen-${actorId}-${Date.now()}`,
            { text: `${userText}\n\n[系统提示：上一轮没有生成回复文本，请直接用自然语言回答用户]` },
            (delta) => onAssistantDelta?.(delta),
            undefined,
            {
              ephemeralTurn: true,
              disableThinking: true,
              maxThreadMessages: 4,
            },
          );
          const regenTrimmed = regenerateText.trim();
          if (regenTrimmed) {
            return {
              text: regenTrimmed,
              streamedChunks: meta.streamedChunks,
            };
          }
        }
      } catch (regenErr) {
        console.error("[AgentCore] 重新调用 LLM 也失败:", regenErr);
        const fallback = buildLlmUnavailableFallback(regenErr);
        this.finalizeEmergencyReply(
          actorId,
          userText,
          meta.sessionId,
          fallback,
          meta.messageId,
        );
        return {
          text: fallback,
          streamedChunks: false,
        };
      }
      // 重新调用也失败：返回空串让上层用工具结果拼接，不用 apology 文案
      return {
        text: "",
        streamedChunks: false,
      };
    }


    const { quotaSuffix } = this.turnLifecycle.finalizeTurn({
      actorId,
      userText,
      assistantText: trimmed,
      sessionId: meta.sessionId,
      modelCallsConsumed: meta.modelCallsConsumed,
      planExecuteUsed: meta.planExecuteUsed,
      pePlan: meta.pePlan,
      peExhausted: meta.peExhausted,
      messageId: meta.messageId,
    });

    if (this.shortTermMemoryGateway && meta.sessionId) {
      this.shortTermMemoryGateway.reconcileTaskAfterTurn(meta.sessionId, userText, trimmed);
      getDailyJournalService()?.appendTurn(actorId, meta.sessionId, userText, trimmed);
    }

    return {
      text: quotaSuffix ? `${trimmed}\n\n${quotaSuffix}` : trimmed,
      streamedChunks: meta.streamedChunks,
    };
  }
}
