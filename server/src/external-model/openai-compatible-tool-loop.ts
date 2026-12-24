import { getDataDir } from "../config/data-dir.js";
import { DELEGATION_MODEL_RESULT_KEY } from "../agents/envelope.js";
// P3 时序归一：生成前跑一次场景 pre-plan，让场景持有的内容边界真正进 prompt
import {
  planPreRenderScene,
  buildSceneBoundaryBlock,
} from "../render/scenes/index.js";
import type OpenAI from "openai";
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import {
  recordLlmUsageByChars,
  recordToolCompactionByChars,
  type LlmAuditStage,
  type LlmInputBreakdown,
} from "../services/llm-token-audit.js";
import { currentBlockingStep, getTaskPlanStore, taskPlanKey } from "../agent/task-plan-store.js";
import { isMediaOnlyRequest, mediaToolNameForText, resolveTurnReferent } from "../agent/realtime-search-query.js";
import { recordTiming } from "../runtime/performance-metrics.js";
import { ToolSearchRunContext } from "../tools/tool-search/search-context.js";
import { recordToolSearchExecution } from "../tools/tool-search/handlers.js";
import { projectToolExposure } from "../tools/exposure/tool-exposure-policy.js";
import { recordThinkingLatency, effortSentFrom } from "./thinking-policy.js";
import { filterMediaModalityTools, filterTextSearchTools } from "../agent/web-search-consent.js";
import { classifyToolSensitivity } from "../security/sensitive-action.js";
import type {
  ChatCompletionMessageParam,
  ChatCompletionMessageToolCall,
  ChatCompletionTool,
} from "openai/resources/chat/completions";

import {
  AGENT_CAPABILITY_QUERY_CHAT_TOOLS,
  CALENDAR_CHAT_TOOLS,
  CLOCK_CHAT_TOOLS,
  INFO_WEB_CHAT_TOOLS,
  VOICE_CHAT_TOOLS,
} from "./builtin-chat-tools.js";
import { OBS_RECALL_CHAT_TOOL } from "./builtin-chat-tools.js";
import { normalizeTraditionalToSimplified } from "../utils/simplified-chinese.js";
import { BROWSER_SESSION_LIST_CHAT_TOOL } from "../tools/browser-session-chat-tools.js";
import {
  COMPOSITE_ABSORBED_TOOL_NAMES,
  COMPOSITE_CHAT_TOOLS,
  DIRECTLY_EXPOSED_COMPOSITE_TOOLS,
  resolveEffectiveToolName,
} from "./composite-chat-tools.js";
import { AGENT_TASKS_CHAT_TOOLS } from "../tools/agent-tasks-tools.js";
import {
  AGENT_UPDATE_HOMEPAGE_CHAT_TOOL,
  AGENT_UPDATE_IDENTITY_CHAT_TOOL,
} from "../tools/agent-identity-tools.js";
import { BILL_PARCEL_CHAT_TOOLS } from "../tools/bill-parcel-tools.js";
import { PROFILE_QUERY_CHAT_TOOLS } from "../tools/profile-query-tool.js";
import { openAiUserContentFromTurn } from "./build-user-message-content.js";
import { stripAllTimestampFrameLines } from "../utils/timestamp-frame.js";

/** prompt 诊断转储开关（2026-10-11）：环境变量 AGENT_PROMPT_TRACE=1，或 <cwd>/data/prompt-trace.flag 存在（免重启）。 */
function promptTraceEnabled(): boolean {
  if (process.env.AGENT_PROMPT_TRACE === "1") return true;
  try {
    return existsSync(join(getDataDir(), "prompt-trace.flag"));
  } catch {
    return false;
  }
}

/**
 * 截取「先回一句话」的确认语（2026-10-11）：取首句（到第一个句末标点/换行为止），
 * 超过 maxChars 时在句内最后一个逗号/顿号/分号处软截断（找不到则硬切）。
 * 用途：工具波前导话兜底推送（非流式波）只出一句确认，不把模型的思考/计划
 * 整段透给前端——「先一句话，完成后出结果」的展示契约。
 */
export function firstAckSentence(text: string, maxChars = 60): string {
  const trimmed = text.trim();
  if (!trimmed) return "";
  const first = (/^[\s\S]*?[。！？!?\n]/.exec(trimmed)?.[0] ?? trimmed).trim();
  if (first.length <= maxChars) return first;
  const head = first.slice(0, maxChars);
  const softIdx = Math.max(
    head.lastIndexOf("，"),
    head.lastIndexOf(","),
    head.lastIndexOf("、"),
    head.lastIndexOf("；"),
    head.lastIndexOf(";"),
  );
  return (softIdx > 12 ? head.slice(0, softIdx + 1) : head).trim();
}

import {
  OBS_RECALL_TOOL_NAME,
  archiveIfWorthwhile,
  buildObservationRecallHint,
  embedObsQuery,
  getObservationPack,
  type ArchivedObservation,
} from "./observation-pack.js";
import { modelSupportsVision } from "./vision-support.js";
import { guardImagePartsForModel } from "../vision/image-normalize.js";
import { getAgentRuntimeConfig } from "../agent/agent-runtime-config.js";
import { compactToolOutputForLlm } from "../tokenjuice/compactor.js";
import { slimToolForModel } from "../tools/tool-search/schema-slimmer.js";
import { buildExpertEntryChatTools } from "../agents/entry-tools.js";
import {
  executeBridge,
  isToolFaceMetaName,
  isToolSearchBridgeName,
  prepareTools,
  resolveInvokeTarget,
  searchResources,
  TOOL_INVOKE_NAME,
  type ResidentToolInfo,
} from "../gateway/index.js";
import {
  getCapabilityModuleChatTools,
  type CapabilityModuleDeps,
} from "../tools/capability-modules/index.js";
import { buildRecoveryHint } from "../agent/loop/tool-metadata.js";
import {
  isToolCallIdNotFoundError,
  isToolChoiceRejectedError,
  sanitizeChatMessagesForApi,
} from "./chat-thread-sanitize.js";
import {
  applyToolWaveCacheMessages,
  type PrefixCacheRequest,
} from "./prefix-cache.js";
import {
  TurnCreationDedupeLedger,
  creationSemanticKey,
  isSuccessfulCreationResult,
} from "./turn-creation-dedupe.js";
import {
  fingerprintRequestHead,
  reportPrefixWatchOutcome,
} from "./prefix-watchdog.js";
import {
  adaptOpenAiChatCompletionStream,
  consumeNormalizedStream,
  materializeOpenAiToolCalls,
  StreamIdleTimeoutError,
  stripInlineThinkBlocks,
  stripInternalControlTags,
  sanitizeAssistantVisibleText,
  detectToolProtocolResidue,
  createStreamTextPurifier,
  stripMetaSentences,
  type NormalChatChunk,
  type NormalToolCall,
  type NormalUsage,
} from "./stream-chat-helpers.js";
import type {
  ChatToolExecutionContext,
  StreamDeltaHandler,
  ToolLoopAfterBatchInfo,
  VisionFrame,
} from "./types.js";
import { executeWithToolLimit } from "../services/concurrency-limiter.js";
import {
  classifyToolFailure,
  UnifiedErrorCode,
} from "@nextbot/agent-protocol";
import {
  BOOKKEEPING_TOOL_NAMES,
  evaluateAndSelectStrategy,
  isPhotoDeliveryRound,
} from "../agent/synthesis-strategy.js";
import {
  RESIDENT_TOOL_NAMES,
  isStaticToolArchEnabled,
  isToolRecallEnabled,
  isDeferredPrimaryTurn,
} from "./tool-exposure-sets.js";
import { topToolMatchesForQuery } from "../tools/tool-search/index.js";
import { resolveVisibleToolCap, recordFaceGrowth, noteTurnStart, chooseFaceEviction } from "./visible-tool-stabilizer.js";
import { markTurnScaffold } from "./turn-scaffold.js";
import { recordTurnTrace, classifyToolOutcome, type ToolCallTraceEntry } from "./turn-trace.js";
import {
  fenceUntrustedToolContent,
  shouldFenceToolContent,
} from "./untrusted-content.js";
import { isHighRiskToolName } from "../services/agent-task-safety.js";

const TOOL_RESULT_VISION_INJECT_KEY = "_injectVisionUserMessage";

/**
 * 请求卡（tool_request）召回分数下限。低于预召回的 0.5：请求卡每轮仅一次、
 * 有出口检查与"如实说明"指令兜底，稍宽松换覆盖率；真实分布见
 * [openai-tool-loop] 请求卡日志，按线上数据再校准。
 */
const REQUEST_CARD_MIN_SCORE = 0.4;

/**
 * ObservationPack 总开关（SoL-Pi 借鉴）：大体积工具结果归档为 obs_N 句柄、
 * 压缩/折叠消息追加读回提示、obs_recall 分页读回。OBS_PACK_ENABLED=0 整体关闭
 * （工具 schema 一并不注入，历史提示里的句柄读回会得到「无归档」可恢复错误）。
 */
const OBS_PACK_ENABLED = process.env.OBS_PACK_ENABLED !== "0";

// 工具结果字符预算：在信息完整性和 token 节省之间取平衡。
// search_web 7000：2026-09-03 需求「检索/任务型回复要信息全面」，snippet 上限同步放宽到
// 400 字符，预算随之上调（原 5000），保证多来源标题+摘要不因截断丢细节。
// fetch_web 4500 / deep_search 6000：深读正文要支撑细节复述，截太狠等于白抓。
const TOOL_RESULT_PRESET_MAX_CHARS: Record<string, number> = {
  // 复合工具按最宽子分支给预算：web_search 含 web(7000)/images(1200)/videos(1200)，
  // 取 max；web_fetch 含 read(4500)/inspect/raw，取 4500。
  "web_search": 7000,
  "web_fetch": 4500,
  "search_web": 7000,
  "search_images": 1200,
  "search_videos": 1200,
  "fetch_web": 4500,
  // deep_search 返回正文，限制注入量避免整页内容灌给 LLM
  "deep_search": 6000,
  // hot_rankings 榜单项字段少，给足即可
  "hot_rankings": 1400,
  "info.inspect_webpage": 1000,
  "info.navigate_site": 1200,
  "browser.session.list": 600,
  "browser.fetch_page": 1000,
  // calendar 已复合为单入口（action 分流）：create/find_free_slots 此前无预算（不截断），
  // 复合后整族共享「不截断」语义，仅 list_tasks 曾被压到 800 也一并放开，避免误伤创建回执。
  "agent.query_capabilities": 900,
  "search": 5000,
  "describe": 800,
  "tool_discover": 1600,
  "shopping.order.search": 1500,
  "shopping.order.place": 1000,
  "shopping.order.track": 1000,
  "shopping.order.cancel": 800,
  // agent_browser —— 复合工具：extract_text 是主要信息获取工具（文本+可交互元素），
  // 给充足 budget；screenshot 的 base64 已在 service 层截断到 2000 字符，覆盖元数据即可。
  "agent_browser": 5000,
  // browser_task —— 委派型工具：回执是"结论+事实+证据+最近三步"，不是页面快照，
  // 给 3000 足够（answer 本身在 handler 内已压到 1600 字符）。
  "browser_task": 3000,
  // shared_browser.* —— 经 WS 桥转发到客户端浏览器执行，read_page 为主要信息获取工具
  "shared_browser.navigate": 600,
  "shared_browser.control": 300,
  "shared_browser.click": 300,
  "shared_browser.type": 300,
  "shared_browser.scroll": 300,
  "shared_browser.read_page": 5000,
};

// strip_keys：只去掉纯元数据字段，保留 LLM 决策需要的字段。
// 注意：url 必须保留（LLM 需要判断哪些结果值得 fetch_web 深读）。
const TOOL_RESULT_STRIP_KEYS: Record<string, string[]> = {
  search_web: ["provider", "fetchedAt", "notes"],
  search_images: ["provider", "notes"],
  search_videos: ["provider", "notes"],
  deep_search: ["provider", "notes"],
  hot_rankings: ["fetchedSources", "notes"],
  fetch_web: ["url"],
  "info.inspect_webpage": ["sameHostLinks"],
  "info.navigate_site": ["startUrl"],
};

/**
 * 上下文管线支撑工具：只回读已归档的历史结果，不产生新的外部数据。
 * 不写入 allToolExecResults（避免读回的旧内容虚增数据质量评分）。
 * brain.recall 同属此类（2026-11-10）：记忆召回的结果只进模型上下文、
 * 永不出卡。本集合只承担数据质量评估的排除口径。
 */
const SUPPORT_PLUMBING_TOOLS = new Set<string>([OBS_RECALL_TOOL_NAME, "brain.recall"]);

/**
 * 语音投递类工具（2026-12-16）：调用成功即代表「这一轮已经回复了用户」——
 * 语音条已经作为可见气泡落地，不能再走「工具结果已返回，直接回答用户的问题」
 * 的无 schema 汇总，否则模型会被强制把语音内容再用文字发一遍（两泡重复）。
 *
 * 2026-12-18 匹配修正：原实现用 `name.replace(/_/g, ".")` 归一化，把
 * `voice.send_message` 变成 `voice.send.message`，集合永远匹配不上 → 语音
 * 短路从未生效，模型被汇总提示词逼着又写了一段「发过去了，13秒…」。
 * 改成按 registry 名统一转下划线形态再比对（同时兼容点号与下划线命名）。
 */
const VOICE_DELIVERY_TOOL_NAMES = new Set<string>(["voice_send_message"]);

export function isVoiceDeliveryToolName(name: string): boolean {
  return VOICE_DELIVERY_TOOL_NAMES.has(name.replace(/\./g, "_"));
}

/**
 * 工具级后台配置（2026-12-05）：命中即把这次原始调用转后台执行。
 *
 * 主流做法（Mastra / MCP Tasks）是在工具配置层声明长任务，而不是让模型
 * 每次重新判断。这里只作用于 chat 面（main_chat），后台任务面不二次转后台。
 */
const AUTO_BACKGROUND_TOOL_POLICY: Record<string, (args: Record<string, unknown>) => boolean> = {
  // 浏览器任务天然是分钟级 Worker，chat 面一律转后台，避免阻塞当前轮
  browser_task: () => true,
  // 代码执行：显式长超时 / 大段代码 / 调用方标记 longRunning 才转后台，快脚本仍内联
  code_run: (args) =>
    Number(args.timeoutMs ?? 0) >= 30_000 ||
    String(args.code ?? "").length >= 1200 ||
    args.longRunning === true,
};

/** 导出供单测锁策略：工具名 + 参数 → 是否应自动转后台。 */
export function shouldAutoBackgroundTool(
  toolName: string,
  args: Record<string, unknown>,
  stage: string | undefined,
): boolean {
  if (!stage?.startsWith("main_chat")) return false;
  const policy = AUTO_BACKGROUND_TOOL_POLICY[toolName.replace(/\./g, "_")];
  return policy ? policy(args ?? {}) : false;
}

function getToolResultBudget(toolName: string): number | undefined {
  return TOOL_RESULT_PRESET_MAX_CHARS[toolName];
}

/**
 * 任务面工具结果预算缩放（B4，2026-09-08）：后台任务的最终产物是一段总结性回复，
 * 检索类结果不需要前台快查那么高的保真度——task_plane 阶段统一按比例收缩每工具
 * 字符预算（默认 ×0.6：search_web 7000→4200、deep_search 6000→3600），前台对话面
 * 不受影响。AGENT_TASK_TOOL_BUDGET_SCALE 可调（0-1]。
 */
function resolveToolBudgetScale(stage?: string): number {
  if (!stage || !stage.startsWith("task_plane")) return 1;
  const n = Number.parseFloat(process.env.AGENT_TASK_TOOL_BUDGET_SCALE ?? "");
  return Number.isFinite(n) && n > 0 && n <= 1 ? n : 0.6;
}

function getToolResultStripKeys(toolName: string): string[] | undefined {
  return TOOL_RESULT_STRIP_KEYS[toolName];
}

// 行动宣告兜底（「只宣告未兑现→文字判定强制续波」）已于 2026-10-06 整体下线：
// 文本正则判语义误伤两次（高危闸 substring、宣告闸「别让我看」），且工具调用
// 质量已由语义路由+出口自检（服务端事实判定）承担，不再用措辞猜承诺。

/**
 * 技能声明的执行超时（`SkillMetadata.timeoutMs`）查询钩子。
 *
 * 为什么要有这层：技能声明此前**只被 `skill-sandbox` 消费**，工具循环走自己这张
 * 硬编码表 —— 两处事实源必然漂移。2026-10-12 实盘量出漂移面：**10 个技能声明了
 * 30~120s，全部被 30s 默认值钳住**，其中 `travel.plan-itinerary` 声明 120s、实测
 * 冷启动需 57s，被 30s 击杀（ok=false）→ 行程回执缺失 → 行程卡整轮缺席。
 *
 * 契约：声明是**下界**（工具作者对「这个工具需要多久」的权威陈述），本文件的硬编码
 * 档与 30s 默认值只是通用兜底；两者取大 —— 所以新增慢工具**只需在技能里声明
 * `timeoutMs`，不必再改本文件**，也就不会再出现「声明了却没生效」。
 * 未注入（极简环境/部分单测）时返回 undefined，行为与旧版一致。
 */
let declaredSkillTimeoutResolver: ((toolName: string) => number | undefined) | null = null;

/** 由 bootstrap 注入真实查询（skillManager.list(true) 的 timeoutMs）。 */
export function setDeclaredSkillTimeoutResolver(
  fn: ((toolName: string) => number | undefined) | null,
): void {
  declaredSkillTimeoutResolver = fn;
}

/** 取技能声明的执行超时（未注入/未声明/非法值 → undefined）。 */
export function resolveDeclaredSkillTimeoutMs(toolName: string): number | undefined {
  try {
    const v = declaredSkillTimeoutResolver?.(toolName);
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 生产同款注入器（单一事实源）：把 SkillManager 的技能声明接进超时解析。
 *
 * bootstrap 与回归单测**都调这个函数**，不各自复制 lambda —— 否则测试锁的是
 * 测试自己的写法，有人把 `list(true)` 改成 `list()`（漏掉禁用项）或改了取键
 * 方式，测试照样绿。测的就是跑的那条。
 */
export function declaredSkillTimeoutFromManager(manager: {
  list(includeDisabled?: boolean): Array<{ name: string; timeoutMs?: number }>;
}): (toolName: string) => number | undefined {
  return (toolName) => manager.list(true).find((m) => m.name === toolName)?.timeoutMs;
}

/**
 * 工具执行超时预算（对外入口）：通用兜底档 与 技能声明 取大。
 * 见 `declaredSkillTimeoutResolver` 的注释——声明是下界，兜底不得把它吃掉。
 */
export function resolveToolExecutionTimeoutMs(registryToolName: string): number {
  const base = resolveBaseToolExecutionTimeoutMs(registryToolName);
  const declared = resolveDeclaredSkillTimeoutMs(registryToolName);
  return declared !== undefined && declared > base ? declared : base;
}

/**
 * 通用兜底档（旧实现本体）：进程级默认值 + 少量「必须长于内层超时」的硬覆盖
 * + 按工具分级的 classTimeouts。技能声明由外层 `resolveToolExecutionTimeoutMs` 取大。
 */
function resolveBaseToolExecutionTimeoutMs(registryToolName: string): number {
  const fallback = Number.parseInt(process.env.TOOL_EXECUTION_TIMEOUT_MS ?? "30000", 10);
  const defaultMs = Number.isFinite(fallback) && fallback > 0 ? fallback : 30_000;
  // code.run 内部 spawn 超时上限 120s，外层需 ≥ 内层，避免外层先超时产生孤儿进程
  if (registryToolName === "code.run") {
    const sandboxMax = Number.parseInt(process.env.CODE_SANDBOX_TIMEOUT_MS ?? "30000", 10);
    const sandboxClamped = Math.min(Math.max(sandboxMax, 30_000), 120_000);
    return Math.max(defaultMs, sandboxClamped + 2_000);
  }
  // code.shell 与 code.run 同样 spawn 子进程，复用相同超时上限
  if (registryToolName === "code.shell") {
    const sandboxMax = Number.parseInt(process.env.CODE_SANDBOX_TIMEOUT_MS ?? "30000", 10);
    const sandboxClamped = Math.min(Math.max(sandboxMax, 30_000), 120_000);
    return Math.max(defaultMs, sandboxClamped + 2_000);
  }
  // shopping.order.* 走 Playwright 多步浏览器操作，耗时长，须独立超时不被 30s 默认截断
  // shopping.compare 是复合工具（prices/research/watch_*）：prices 是「自动拆解的
  // 动态流程」——客户端在线时多平台在内置浏览器里串行可视化操作（每平台一次完整
  // 搜索+提取），不在线时并行 headless；登录门还可能在工具调用内等用户扫码
  // （SHOPPING_LOGIN_WAIT_MS 默认 120s）——「停下等人」是流程的一部分，预算必须覆盖，
  // 绝不 30s 腰斩。复合后无法按动作区分，统一取最长的 prices 档。
  // shopping：购物统一复合入口（2026-12-23）——prices 比价、order_place 两阶段下单都在
  // 同一入口下；复合后按入口名取最长档（与下方按有效工具名的档位等价，保留旧档作兜底）。
  if (registryToolName === "shopping") return 300_000;
  if (registryToolName === "shopping.compare") return 300_000;
  if (registryToolName === "shopping.order.search") return 90_000;
  if (registryToolName === "shopping.order.place") return 180_000;
  if (registryToolName === "shopping.order.track") return 60_000;
  if (registryToolName === "shopping.order.cancel") return 90_000;
  // agent_browser 是复合工具（open/click/type/...）：open 须启动浏览器 + 导航，
  // wait_for 用户可设 60s 等待，取最长档；其余动作在 service 层内部已有 15s 上限。
  if (registryToolName === "agent_browser") return 65_000;
  // browser_task 内部是 Worker 循环（多步 × 每步动作+观察），默认预算 120s；
  // 超时上限须覆盖 deadlineMs 的最大档（600s）——交给 Worker 自己按步数收敛，
  // 外层不要先腰斩（腰斩会让 Worker 来不及回传 trace 与证据）。
  if (registryToolName === "browser_task") return 320_000;
  // shared_browser.* 经 WS 桥转发到客户端浏览器执行（含往返 + 页面加载），超时须覆盖协调器 30s
  if (registryToolName === "shared_browser.navigate") return 45_000;
  if (registryToolName.startsWith("shared_browser.")) return 35_000;
  // travel.plan-itinerary（行程规划）：冷启动（缓存未命中）要跑地理编码 + 实时
  // POI 搜索，实测 20~57s（2026-10-12 贵阳轮：解析+取数 48.9s，总计 56.7s）。
  // 技能自身声明 `timeoutMs: 120_000`（travel-planning-skills.ts），现由
  // `resolveToolExecutionTimeoutMs` 的「声明取大」机制通用兜住（同类 10 个技能一并
  // 受益）；此处保留显式档只为两件事：① 提供 `TOOL_TIMEOUT_TRAVEL_PLAN_MS` 环境变量
  // 旋钮；② 在未注入声明查询的环境（极简单测）下仍给足预算。
  // 注：必须放在 classTimeouts 之前——那张表末尾有 Math.min(classMs, defaultMs) 钳制。
  if (registryToolName === "travel.plan-itinerary") {
    const travelMs = Number.parseInt(
      process.env.TOOL_TIMEOUT_TRAVEL_PLAN_MS ?? "120000",
      10,
    );
    return Number.isFinite(travelMs) && travelMs > 0 ? travelMs : 120_000;
  }
  // travel 是复合工具（plan/route/depart/navigate/…，2026-12-15）：复合后无法按
  // action 区分预算（同 shopping.compare 口径），统一取规划档——plan 冷启动实测
  // 20~57s，30s 默认档会把行程规划腰斩成「规划未完成」。其余动作内部各有自己的
  // fetch/计算超时，拿到大预算不会真的等满。
  if (registryToolName === "travel") {
    const travelMs = Number.parseInt(
      process.env.TOOL_TIMEOUT_TRAVEL_PLAN_MS ?? "120000",
      10,
    );
    return Math.max(defaultMs, Number.isFinite(travelMs) && travelMs > 0 ? travelMs : 120_000);
  }
  // travel.navigate（专门导航，2026-12-15）：起点缺省时要现拉客户端 GPS（协调器
  // 12s 上限），再串地理编码 + 路网规划（各 3~8s）。30s 默认档在「冷 GPS + 慢路网」
  // 组合下会被腰斩成「导航失败」，而导航是时点性刚需，失败等于用户白等一轮。
  if (registryToolName === "travel.navigate") {
    const navMs = Number.parseInt(
      process.env.TOOL_TIMEOUT_TRAVEL_NAV_MS ?? "60000",
      10,
    );
    return Math.max(defaultMs, Number.isFinite(navMs) && navMs > 0 ? navMs : 60_000);
  }
  // bluetooth 是复合工具（2026-12-22；scan/paired/info/read/write/notify/pair/rfcomm/...）：
  // 复合后无法按 action 区分预算（同 travel / shopping.compare 口径），统一取最长档——
  // scan(transport=both) 两段扫描 + python 冷启动实测可到 20s+，notify 默认 10s、
  // pair 默认 30s、rfcomm 连接+监听可到 30s+；handler 内部已按 action 计算子进程超时
  // 并上限 55s，外层给 65s 兜底，避免外层先超时产生孤儿进程。
  if (registryToolName === "bluetooth") {
    const btMs = Number.parseInt(process.env.TOOL_TIMEOUT_BLUETOOTH_MS ?? "65000", 10);
    return Math.max(defaultMs, Number.isFinite(btMs) && btMs > 0 ? btMs : 65_000);
  }
  // home 是复合工具（2026-12-22；Home Assistant 适配：status/configure/areas/entities/state/
  // control/scenes/run_scene）：单次 HA REST 请求 12s 超时，control 可能串行多次服务调用 + 最多
  // 5s 状态轮询校验（verify 等待），冷启动/HA 在树莓派上慢时叠加可到 20s+。外层给 45s 兜底，
  // 避免外层先超时把已发出的控制打成失败；handler 内部每步都有自己的超时。
  if (registryToolName === "home") {
    const homeMs = Number.parseInt(process.env.TOOL_TIMEOUT_HOME_MS ?? "45000", 10);
    return Math.max(defaultMs, Number.isFinite(homeMs) && homeMs > 0 ? homeMs : 45_000);
  }
  // 按工具类别分级超时：快工具给短超时，防止上游慢响应把整个 turn 卡到 30s
  const classTimeouts: Record<string, number> = {
    // 天气 15s（2026-10-08 定位修复）：按需定位改为真等客户端 GPS（协调器 12s 超时），
    // 8s 预算会在 GPS fix 前把工具击杀，agent 只能拿旧缓存/记忆城市答天气
    "weather": Number.parseInt(process.env.TOOL_TIMEOUT_WEATHER_MS ?? "15000", 10),
    "weather.get_local": Number.parseInt(process.env.TOOL_TIMEOUT_WEATHER_MS ?? "15000", 10),
    // 2026-11-12 重排为 16s：内圈搜索 API 预算提到 14s（AnySearch web 垂直对新闻/
    // 人物类 query 实测 12~15s，5s 内圈击杀导致恒空结果），外圈须覆盖内圈 + 相关性
    // 闸门/转存开销；上游健康时 1~3s 返回，该预算只在慢查询时才贴到。
    // search_web（legacy 名，内部调用方 routeQuery/info-hub 仍在用）同步 16s，
    // 保证内圈 14s 不被外圈 6.5s 击杀（重蹈 8000>6500 的覆辙）。
    "search_web": Number.parseInt(process.env.TOOL_TIMEOUT_SEARCH_MS ?? "16000", 10),
    // 复合工具：web_search 一次可能落 images/images_batch/videos（12s 档）或 web（6.5s 档）。
    // 2026-11-12 重排为 16s：内圈搜索 API 预算提到 10s（AnySearch web 垂直对新闻/
    // 人物类 query 实测 12~15s，5s 内圈击杀导致恒空结果），外圈须覆盖内圈 + 相关性
    // 闸门/转存开销；上游健康时 1~3s 返回，该预算只在慢查询时才贴到。
    "web_search": Number.parseInt(process.env.TOOL_TIMEOUT_SEARCH_IMAGES_MS ?? "16000", 10),
    "web_fetch": Number.parseInt(process.env.TOOL_TIMEOUT_FETCH_MS ?? "15000", 10),
    // 图片搜索独立 12s 档：内部链路是「结果页抓取 ≤5s + 图片转存硬预算 6.5s ≈ 11.5s」，
    // 按外圈 12s 设计。曾共享 search_web 的 6.5s 档，慢源查询（如「科莫多」这类图片
    // 多在境外站 CDN 的小众目的地）必被外层击杀、items 归零，LLM 只能回「搜索超时」。
    "search_images": Number.parseInt(process.env.TOOL_TIMEOUT_SEARCH_IMAGES_MS ?? "12000", 10),
    // 视频搜索双源并行（Bing 直抓 10s + B站接口 8s），6.5s 共享档会在正常返回前掐断
    "search_videos": Number.parseInt(process.env.TOOL_TIMEOUT_SEARCH_VIDEOS_MS ?? "12000", 10),
    "video.grab": Number.parseInt(process.env.TOOL_TIMEOUT_VIDEO_GRAB_MS ?? "25000", 10),
    // video.find = 搜索候选 + 并发解析可播放流，整体耗时高于单链接 grab
    "video.find": Number.parseInt(process.env.TOOL_TIMEOUT_VIDEO_FIND_MS ?? "45000", 10),
    "fetch_web": Number.parseInt(process.env.TOOL_TIMEOUT_FETCH_MS ?? "15000", 10),
    "info.inspect_webpage": Number.parseInt(process.env.TOOL_TIMEOUT_FETCH_MS ?? "15000", 10),
    "info.navigate_site": Number.parseInt(process.env.TOOL_TIMEOUT_NAVIGATE_MS ?? "20000", 10),
    "voice.speak": Number.parseInt(process.env.TOOL_TIMEOUT_VOICE_MS ?? "20000", 10),
    "voice.send_message": Number.parseInt(process.env.TOOL_TIMEOUT_VOICE_MS ?? "20000", 10),
  };
  const classMs = classTimeouts[registryToolName];
  if (Number.isFinite(classMs) && classMs > 0) {
    // 快工具超时不大于全局默认，避免短任务被卡到 30s
    return Math.min(classMs, defaultMs);
  }
  return defaultMs;
}

/**
 * 当轮可见 apiTools → 常驻工具描述索引（discover/describe 回退查询用）。
 * registry 名 + LLM 名双口径，模型两种写法都能命中。
 * 非 function 形态的工具（custom 等）跳过——discover 回退只描述 function 工具。
 */
function toResidentToolIndex(
  apiTools: ChatCompletionTool[],
  resolveRegistryToolName: (name: string) => string,
): ResidentToolInfo[] {
  const out: ResidentToolInfo[] = [];
  for (const t of apiTools) {
    if (t.type !== "function" || !t.function?.name) continue;
    out.push({
      name: resolveRegistryToolName(t.function.name),
      alias: t.function.name,
      description: t.function.description ?? "",
      parameters: (t.function.parameters ?? {}) as Record<string, unknown>,
    });
  }
  return out;
}

/**
 * 桥接调用（tool_discover）超时上限。
 * 桥接只做检索与参数解析（真实工具执行另有 TOOL_TIMEOUT 竞速），但底层走
 * 桥接为纯进程内检索（毫秒级），此超时仅为极端情况下的兜底保险。
 * 默认 70s，env TOOL_BRIDGE_TIMEOUT_MS 可调。
 */
function resolveToolBridgeTimeoutMs(): number {
  const n = Number.parseInt(process.env.TOOL_BRIDGE_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 70_000;
}

function executeBridgeWithTimeout(
  bridgeName: string,
  args: Record<string, unknown>,
  catalog: Parameters<typeof executeBridge>[2],
  residentTools?: ResidentToolInfo[],
  runContext?: ToolSearchRunContext,
): Promise<Awaited<ReturnType<typeof executeBridge>>> {
  const timeoutMs = resolveToolBridgeTimeoutMs();
  return new Promise<Awaited<ReturnType<typeof executeBridge>>>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`tool bridge timeout: ${bridgeName} exceeded ${timeoutMs}ms`));
    }, timeoutMs);
    executeBridge(bridgeName, args, catalog, residentTools, runContext).then(
      (result) => {
        clearTimeout(timer);
        resolve(result);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * 工具真实超时错误（阶段0-2 修复）。
 * 此前 attemptExec 的 catch 会把任何异常都包装成 timeout: true——工具 handler 内部
 * 抛出的真实故障被谎报为「执行超时」并因此跳过重试。现在超时只由这个类型化错误
 * 表示，其余异常如实透传。
 */
class ToolExecutionTimeoutError extends Error {
  readonly isToolExecutionTimeout = true as const;
  constructor(toolName: string, timeoutMs: number) {
    super(`工具 "${toolName}" 执行超时 (${timeoutMs}ms)`);
    this.name = "ToolExecutionTimeoutError";
  }
}

export function isToolExecutionTimeoutError(err: unknown): err is ToolExecutionTimeoutError {
  return (
    err instanceof ToolExecutionTimeoutError ||
    (typeof err === "object" && err !== null && (err as { isToolExecutionTimeout?: boolean }).isToolExecutionTimeout === true)
  );
}

/**
 * 超时残留执行守卫（阶段0-1 修复）。
 * 超时 race 返回后底层工具仍在跑（handler 无 AbortSignal 可取消），此时并发限制器
 * 的信号量已释放——browser. 等单飞域若立刻放行下一个调用，会与
 * 残留执行并发，破坏互斥。守卫让后续同工具调用先等待残留落定（带上限，防真挂死
 * 永久阻塞）。key = 注册表工具名。
 */
const OVERRUN_GUARD_WAIT_CAP_MS = 60_000;
const overrunToolGuards = new Map<string, Promise<void>>();

/**
 * 预算击杀后的「越界任务」守护：被杀工具仍在后台跑，注册它以便下一轮同工具调用先
 * 等它收尾（避免并发重入），并在**它真正落定时**打一条自证日志。
 *
 * 这条日志是「预算不够 vs 能力不行」的判定锚点（2026-10-12 行程卡缺席事故）：
 * 击杀瞬间只能知道「撑满了预算」，真实耗时要等后台任务落定才知道 ——
 * `实际=56674ms 预算=30000ms` 一出，结论就是「上调预算」而不是「工具坏了」。
 * 此前守卫只是静默删除，这层证据完全缺失，bug 因此藏了半个月。
 */
function registerOverrunGuard(
  toolName: string,
  toolPromise: Promise<unknown>,
  startedAt: number,
  budgetMs: number,
): void {
  const finalize = (outcome: "ok" | "fail") => {
    overrunToolGuards.delete(toolName);
    const actual = Date.now() - startedAt;
    const over = actual - budgetMs;
    try {
      console.warn(
        `[tool-budget] 击杀后真实完成 tool=${toolName} 实际=${actual}ms 预算=${budgetMs}ms ` +
          `超出=+${over}ms 结果=${outcome}` +
          (over > 0
            ? ` → 预算不足（非执行失败）：请上调技能声明 timeoutMs 或本文件的分级档`
            : " → 预算实际够用，击杀由调度抖动/去重等待造成，观察即可"),
      );
    } catch {
      /* 遥测失败静默 */
    }
  };
  const guard = toolPromise.then(
    () => finalize("ok"),
    () => finalize("fail"),
  );
  overrunToolGuards.set(toolName, guard);
}

async function awaitOverrunGuardIfAny(toolName: string): Promise<void> {
  const guard = overrunToolGuards.get(toolName);
  if (!guard) return;
  await Promise.race([
    guard,
    new Promise<void>((resolve) => {
      const t = setTimeout(resolve, OVERRUN_GUARD_WAIT_CAP_MS);
      // 守卫等待不阻塞进程退出
      t.unref?.();
    }),
  ]);
}

/**
 * 截断 JSON 的最小修复（阶段0-3）：模型输出被 max_tokens/网络截断时 arguments
 * 常是半截对象（如 `{"query": "天气` ）。按字符串/括号嵌套状态补齐引号与闭合符。
 * 只做尽力而为；修复失败由调用方走「参数不合法→让模型重发」的可恢复路径。
 * （导出仅供单元测试）
 */
export function tryRepairTruncatedJsonObject(raw: string): Record<string, unknown> | null {
  const s = raw.trim();
  if (!s.startsWith("{")) return null;
  let inString = false;
  let escaped = false;
  const stack: string[] = [];
  for (const ch of s) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{" || ch === "[") stack.push(ch);
    else if (ch === "}" || ch === "]") stack.pop();
  }
  let candidate = s;
  if (inString) candidate += '"';
  // 孤键截断（如 {"query": 后无值、或 "key" 后无冒号）补不齐合法值，
  // 交给下方 JSON.parse 自然判负 → 走「让模型重发」路径，不给脏参数
  for (let i = stack.length - 1; i >= 0; i--) candidate += stack[i] === "{" ? "}" : "]";
  try {
    const parsed: unknown = JSON.parse(candidate);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/** 工具参数不合法时回填给 LLM 的可恢复错误（结构化 code + 自愈指引）。 */
function buildArgsMalformedResult(
  toolName: string,
  rawSnippet: string,
): { ok: false; result: Record<string, unknown> } {
  return {
    ok: false,
    result: {
      error:
        `工具 ${toolName} 的 arguments 不是合法 JSON（常见原因：模型输出被截断或格式错误）。` +
        `请重新完整调用 ${toolName}，确保 arguments 是一个合法的 JSON 对象后再执行。`,
      errorCode: UnifiedErrorCode.ToolArgsMalformed,
      rawArgsSnippet: rawSnippet.slice(0, 120),
    },
  };
}

/**
 * 失败工具结果的强约束 reminder。
 *
 * 为什么需要：LLM 在面对 user 期待型请求（如"打开微信"）时，训练倾向会让它
 * 即使看到 ok:false 的 tool result 也对用户宣称"已打开"，造成"假成功"。
 * 这里在 tool result content 后追加一条 system 级强约束，让 LLM 必须如实承认失败。
 *
 * 兜底提示由 tool-metadata.buildRecoveryHint 统一生成，覆盖所有有 alternatives 的工具。
 *
 * 设计原则：
 * - 仅对"用户易感知成败"或"有确定性替代"的工具生效
 * - 文案直白：禁止宣称成功 + 引用 error + 给出兜底路径
 * - 不替代 error 字段，是补充提示
 */
function buildToolFailureReminder(toolName: string, content: string): string {
  // 阶段2-2：优先按 JSON 解析 error/errorCode（compactToolOutputForLlm 产出为序列化
  // JSON 文本），解析失败再退回正则。此前纯正则抠 error 字符串，转义字符会截断匹配。
  let errSnippet = "";
  let errorCode = "";
  let resultAction = "";
  try {
    const parsed = JSON.parse(content) as Record<string, unknown>;
    if (typeof parsed?.error === "string") errSnippet = parsed.error;
    if (typeof parsed?.errorCode === "string") errorCode = parsed.errorCode;
    // 复合工具（travel）的失败回执带 action：区分「行程规划失败」与其它动作失败
    if (typeof parsed?.action === "string") resultAction = parsed.action;
  } catch {
    const errMatch = content.match(/"error"\s*:\s*"([^"]+)"/);
    if (errMatch) errSnippet = errMatch[1];
  }
  const errText = errSnippet ? errSnippet.slice(0, 120) : "见上方 error 字段";
  const code = classifyToolFailure(
    errorCode || errSnippet ? { error: errSnippet, errorCode: errorCode || undefined } : undefined,
  );
  // 结构化错误码前缀：LLM 提示与 metrics 共用一套词汇（TOOL_TIMEOUT / TOOL_DENIED / …）
  const codeTag = errorCode || code !== "TOOL_EXECUTION_FAILED" ? `[${errorCode || code}] ` : "";

  // 行程规划失败兜底（2026-10-12 贵阳轮实证）：travel.plan-itinerary 既无替代工具、
  // 也不在 HONEST_FAILURE_TOOLS，此前返回空提示——模型收到裸失败后自行手写逐日
  // 行程（markdown 原文直穿气泡：未经形态路由所以既没有卡片也没有地图），行程卡
  // 整轮缺席。此处明确禁止手写，要求如实报「规划未完成」并给出可重试的下一步。
  if (toolName === "travel.plan-itinerary" || (toolName === "travel" && resultAction === "plan")) {
    return (
      codeTag +
      "[失败恢复] 本轮行程规划未完成（超时或数据源不可用）。禁止手写或凭记忆编造逐日行程清单、预算表——" +
      "手写内容不生成行程卡与地图，用户点不开也订不了。请如实告知用户规划未完成，并给出可重试的下一步" +
      "（稍后重试、换目的地写法、或补齐天数/偏好），不要宣称已规划好。"
    );
  }

  // 通用恢复提示（覆盖所有有 alternatives / requireHonestFailure 的工具）
  const genericHint = buildRecoveryHint(toolName, errText);
  if (genericHint) {
    return codeTag + genericHint;
  }

  // 无 alternatives 且非 honest 的工具：不加提示（fallthrough 到原行为）
  return "";
}

/**
 * 清理消息数组中的孤立 tool 消息（tool_call_id 不匹配任何 assistant 消息的 tool_calls）。
 * 同时清理有 tool_calls 但缺少对应 tool 结果的孤立 assistant 消息。
 * 防止 Kimi/Moonshot 等 API 返回 "tool_call_id is not found" 错误。
 */
/** Moonshot `extra_body.thinking.type === "disabled"` 时须从历史消息中剥离 reasoning_content。 */
export function isThinkingDisabled(extraBody?: Record<string, unknown>): boolean {
  const thinking = extraBody?.thinking as { type?: string } | undefined;
  return thinking?.type === "disabled";
}

function repairMessagesAfterToolCallIdError(
  messages: ChatCompletionMessageParam[],
  stripReasoning: boolean,
): ChatCompletionMessageParam[] {
  const before = messages.length;
  const repaired = sanitizeChatMessagesForApi(messages, {
    stripReasoning,
    logPrefix: "[openai-tool-loop-repair]",
  });
  messages.length = 0;
  messages.push(...repaired);
  if (repaired.length !== before) {
    console.warn(
      `[openai-tool-loop] Repaired message history after tool_call_id error: ` +
      `${before} → ${repaired.length} messages`,
    );
  }
  return repaired;
}

/** Moonshot Kimi 等端点仅允许字母数字下划线连字符，将 registry 名 `a.b` 映射为 `a_b`。 */
function registryNameToApiToolName(name: string): string {
  return name.replace(/\./g, "_");
}

/**
 * 压缩 schema 文本中的冗余：换行/缩进→单空格；完全重复的句子只保留一次。
 * 无损：description 是给 LLM 看的自然语言，压缩空白/去重不改变语义；name/type/
 * required/enum 等语义键一律不动（见 compactSchemaDescriptions 只碰 description）。
 */
function compactSchemaText(text: string | undefined): string | undefined {
  if (!text) return text;
  const flat = text.replace(/\s+/g, " ").trim();
  // 去重：按句末标点切句，完全重复的句子（常见于工具描述里前后重复的引导语）
  // 只保留首次。只删“完全重复”，不做改写、不截断，避免丢信息。
  const sentences = flat.split(/(?<=[。！？!?])\s*/).filter(Boolean);
  const seen = new Set<string>();
  const kept: string[] = [];
  for (const sentence of sentences) {
    const key = sentence.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    kept.push(key);
  }
  return kept.length > 0 ? kept.join(" ") : flat;
}

/**
 * 递归压缩 JSON Schema 中所有层级的 description 字符串（只动 description 键，
 * 绝不触碰 name/type/enum/const 等语义值），用于工具 schema 发送前的无损瘦身。
 */
function compactSchemaDescriptions(node: unknown): unknown {
  if (Array.isArray(node)) return node.map((v) => compactSchemaDescriptions(v));
  if (node && typeof node === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      out[k] =
        k === "description" && typeof v === "string"
          ? compactSchemaText(v)
          : compactSchemaDescriptions(v);
    }
    return out;
  }
  return node;
}

export function prepareToolsForChatApi(tools: ChatCompletionTool[]): {
  apiTools: ChatCompletionTool[];
  resolveRegistryToolName: (apiName: string) => string;
  /**
   * 请求卡转正通道：把延迟目录工具转为 API 命名形态并登记映射。
   * 必须用它而不是局部 prepareToolsForChatApi——API→注册表名映射表在循环
   * 启动时由本闭包持有，旁路转换的工具调用回写时解析不回注册表名
   * （E2E 台架 B2 场景实锤：卡加载的工具调用报未知工具）。
   */
  registerApiTool: (tool: ChatCompletionTool) => ChatCompletionTool | undefined;
} {
  const apiToRegistry = new Map<string, string>();
  const toApiTool = (tool: ChatCompletionTool): ChatCompletionTool | undefined => {
    if (tool.type !== "function" || !tool.function?.name) return undefined;
    const registryName = tool.function.name;
    const apiName = registryNameToApiToolName(registryName);
    apiToRegistry.set(apiName, registryName);
    // 瘦身纪律（2026-12-01）：所有出站工具统一走 schema-slimmer —— 首句描述 +
    // 至多一句硬约束 + 压参数说明；检索语料走 search-text-registry 旁路，不受影响。
    const slim = slimToolForModel(tool) as Extract<ChatCompletionTool, { type: "function" }>;
    return {
      ...slim,
      function: {
        ...slim.function,
        name: apiName,
        description: compactSchemaText(slim.function.description),
        parameters: slim.function.parameters
          ? (compactSchemaDescriptions(slim.function.parameters) as typeof slim.function.parameters)
          : slim.function.parameters,
      },
    };
  };
  const apiTools: ChatCompletionTool[] = [];
  for (const tool of tools) {
    const converted = toApiTool(tool);
    if (converted) apiTools.push(converted);
  }
  return {
    apiTools,
    resolveRegistryToolName: (apiName) => apiToRegistry.get(apiName) ?? apiName,
    registerApiTool: toApiTool,
  };
}

/**
 * 会话级工具面稳定化（排序 + 快照）。tools 数组参与服务端请求前缀哈希，
 * 数组一变（顺序或成员），前缀缓存从 tools 位置整段作废。
 *
 * ## 演进史（别重复踩坑）
 *
 * 1. **2026-10-12 P0 根修**：旧快照只存「名字→序号」，contextual/light 档每轮按
 *    userText 重筛工具集，某个**中间工具落选**即被剔除、其后全部前移 → 前缀从该处
 *    分叉（实盘指纹：跨轮 hit 只有 ~2.2K 或 0，同循环内秒级连发 76-99%；探针证明
 *    同请求连发 MiniMax 命中 ≈100%）。当时的解是**会话级单调并集**：落选工具保留、
 *    新工具只追加尾部。
 *
 * 2. **2026-10-22 修正（本段）**：并集消掉了「中间落选」，但把**每轮域预载**也吸收
 *    进并集 → 工具面在会话内单调膨胀（实测 33 → 38 → 45，schema 13,860 → 19,480
 *    字符）。膨胀本身是次要的，真正代价是**数组每一轮都在变**：分段埋点实测 tools
 *    占进入输入 51.5%（最大单段），而缓存命中率只有 29.8%；同期工具集稳定的评测
 *    会话命中 98.5%。→ 并集只是把「每轮小幅分叉」换成了「每轮持续增长 + 持续分叉」。
 *
 * ## 现行契约（lock 模式，默认）
 *
 * - 首轮把可见集**冻结**为会话基准，此后逐字节复用，**不随本轮检索结果变化**；
 * - 本轮新召回的域预载工具**不进** tools 数组，仍留在延迟目录，经 tool_request
 *   转正（转正是显式 grow，可能是本地模型唯一缺的能力，故不能顺手丢掉）；
 * - `isHidden` 只影响本次返回、**不改快照**（安全闸 / 媒体模态收敛用：等待用户
 *   操作的轮次里外部动作族不能因快照而复现）；
 * - 唯一允许的增长是 `growNames`（请求卡转正、晋升常驻）。一次增长 = 一次前缀
 *   断点，但次数有界（每会话个位数），之后重新稳定。
 *
 * 冻结基准在**被裁剪过的轮次**（纯媒体请求）不建立——否则该会话会永久丢掉网页
 * 检索族。建立失败不致命，下一轮正常轮次再建。
 *
 * 回滚：`AGENT_TOOL_FACE=union` 恢复旧的单调并集（行为等价于 2026-10-12 版本）。
 * 作用域：只有前台对话面（main_chat*）走 lock；任务/计划每步工具面本就
 * 不同，冻结会直接切断多步执行，那里继续走并集。
 */
export type SessionToolFaceMode = "lock" | "union";

/** 工具面模式（默认 lock）。 */
export function resolveToolFaceMode(): SessionToolFaceMode {
  const raw = process.env.AGENT_TOOL_FACE?.trim().toLowerCase();
  return raw === "union" || raw === "legacy" ? "union" : "lock";
}

/** lock 作用域：前台对话面。任务面 stage 一律不走（见上方说明）。 */
const TOOL_FACE_LOCK_STAGES: ReadonlySet<string> = new Set(["main_chat", "main_chat_tools"]);

export function isToolFaceLockStage(stage: string | undefined): boolean {
  return TOOL_FACE_LOCK_STAGES.has(stage?.trim() || "main_chat_tools");
}

export interface SessionToolFaceOptions {
  /** Authoritative descriptors this turn. Frozen order must not freeze schemas/policies. */
  currentTools?: readonly ChatCompletionTool[];
  /** 缺省取 {@link resolveToolFaceMode}。 */
  mode?: SessionToolFaceMode;
  /** 允许吸收进会话基准的增量工具名（请求卡转正 / 晋升常驻）。仅 lock 模式生效。 */
  growNames?: ReadonlySet<string>;
  /** 本轮隐藏谓词（安全闸 / 模态收敛）。**不改快照**，只作用于本次返回。 */
  isHidden?: (name: string) => boolean;
  /** 本轮能否建立会话基准（false = 本轮工具面是被裁剪过的，不建）。缺省可建。 */
  allowFreeze?: boolean;
}

const SESSION_TOOLS_UNION_MAX = 48;
type SessionToolSnapshot = { tools: ChatCompletionTool[]; byName: Map<string, number> };
const SESSION_TOOL_ORDER = new Map<string, SessionToolSnapshot>();
const SESSION_TOOL_ORDER_MAX = 128;

function apiToolNameOf(tool: ChatCompletionTool): string {
  return tool.type === "function" ? (tool.function?.name ?? "") : "";
}

function sortedByName(tools: ChatCompletionTool[]): ChatCompletionTool[] {
  return [...tools].sort((a, b) => apiToolNameOf(a).localeCompare(apiToolNameOf(b)));
}

function extractUiToolResult(result: Record<string, unknown> | undefined): Record<string, unknown> {
  if (!result || typeof result !== "object") return {};
  if (DELEGATION_MODEL_RESULT_KEY in result) {
    const { [DELEGATION_MODEL_RESULT_KEY]: _omit, ...rest } = result;
    return rest;
  }
  return result;
}

function snapshotOf(tools: ChatCompletionTool[]): SessionToolSnapshot {
  return { tools, byName: new Map(tools.map((t, i) => [apiToolNameOf(t), i])) };
}

function applyHidden(
  tools: ChatCompletionTool[],
  isHidden: ((name: string) => boolean) | undefined,
): ChatCompletionTool[] {
  if (!isHidden) return tools;
  const kept = tools.filter((t) => !isHidden(apiToolNameOf(t)));
  return kept.length === tools.length ? tools : kept;
}

/**
 * 发现即转正（discover → tools 数组追加）：默认关闭。
 * P1-2 起执行通道由 tool_invoke 承担，转正只剩回滚价值。
 */
function discoverPromoteEnabled(): boolean {
  const raw = process.env.AGENT_TOOL_DISCOVER_PROMOTE?.trim().toLowerCase();
  return raw === "1" || raw === "on" || raw === "true";
}

/** 仅供测试使用：清空会话工具序快照 */
export function resetSessionToolOrderForTest(): void {
  SESSION_TOOL_ORDER.clear();
}

/**
 * 从会话工具面移除指定工具（2026-12-01 容量治理）。
 *
 * lock 模式「基准即真相」：光把工具从本轮入参里去掉不会生效，基准里还在。
 * 轮内转正超过上限时，用它把最久未用的非常驻工具真正摘掉，使 cap 对
 * 会话中后期同样有效（此前只有解析期能裁）。
 */
export function shrinkSessionToolFace(
  sessionId: string | undefined,
  drop: ReadonlySet<string>,
): boolean {
  if (!sessionId || drop.size === 0) return false;
  const snap = SESSION_TOOL_ORDER.get(sessionId);
  if (!snap) return false;
  const tools = snap.tools.filter((tool) => !drop.has(apiToolNameOf(tool)));
  if (tools.length === snap.tools.length) return false;
  SESSION_TOOL_ORDER.set(sessionId, snapshotOf(tools));
  return true;
}

/** 导出供测试锁定契约（lock = 首轮冻结；union = 旧单调并集，见上方块注释）。 */
export { stabilizeToolOrderForSession };

function stabilizeToolOrderForSession(
  apiTools: ChatCompletionTool[],
  sessionId: string | undefined,
  opts: SessionToolFaceOptions = {},
): ChatCompletionTool[] {
  const sorted = sortedByName(apiTools);
  const hide = opts.isHidden;
  if (!sessionId) return applyHidden(sorted, hide);

  // LRU 淘汰 + touch（命中也续位，活跃会话不被误逐）
  if (SESSION_TOOL_ORDER.size >= SESSION_TOOL_ORDER_MAX && !SESSION_TOOL_ORDER.has(sessionId)) {
    const oldest = SESSION_TOOL_ORDER.keys().next().value as string | undefined;
    if (oldest !== undefined) SESSION_TOOL_ORDER.delete(oldest);
  }
  let existing = SESSION_TOOL_ORDER.get(sessionId);
  if (existing) {
    SESSION_TOOL_ORDER.delete(sessionId);
    const current = new Map([...(opts.currentTools ?? []), ...sorted].map((tool) => [apiToolNameOf(tool), tool]));
    existing = snapshotOf(existing.tools.map((tool) => current.get(apiToolNameOf(tool)) ?? tool));
  }

  if (!existing) {
    // 被裁剪过的轮次（纯媒体请求）不建基准，否则整会话永久缺网页检索族。
    if (opts.allowFreeze === false) return applyHidden(sorted, hide);
    const snap = snapshotOf(sorted);
    SESSION_TOOL_ORDER.set(sessionId, snap);
    return applyHidden(snap.tools, hide);
  }

  const mode = opts.mode ?? resolveToolFaceMode();

  if (mode === "union") {
    // ── 旧行为（回滚通道）：单调并集，只增不减，超上限整表重置 ──
    const fresh = sorted.filter((t) => !existing.byName.has(apiToolNameOf(t)));
    if (fresh.length === 0) {
      SESSION_TOOL_ORDER.set(sessionId, existing);
      return applyHidden(existing.tools, hide);
    }
    if (existing.tools.length + fresh.length > SESSION_TOOLS_UNION_MAX) {
      const snap = snapshotOf(sorted);
      SESSION_TOOL_ORDER.set(sessionId, snap);
      return applyHidden(snap.tools, hide);
    }
    const tools = [...existing.tools, ...fresh];
    const byName = new Map(existing.byName);
    fresh.forEach((t, i) => byName.set(apiToolNameOf(t), existing.tools.length + i));
    const snap: SessionToolSnapshot = { tools, byName };
    SESSION_TOOL_ORDER.set(sessionId, snap);
    return applyHidden(snap.tools, hide);
  }

  // ── lock：基准即真相。本轮集合只用来识别 growNames 的增量，不参与收缩 ──
  let snap = existing;
  const grow = opts.growNames;
  if (grow && grow.size > 0) {
    const fresh = sorted.filter((t) => {
      const name = apiToolNameOf(t);
      return Boolean(name) && grow.has(name) && !existing.byName.has(name);
    });
    if (fresh.length > 0) {
      if (existing.tools.length + fresh.length > SESSION_TOOLS_UNION_MAX) {
        console.warn(
          `[openai-tool-loop] 会话工具面已达上限 ${SESSION_TOOLS_UNION_MAX}，本次不追加：${fresh
            .map(apiToolNameOf)
            .join(", ")}`,
        );
      } else {
        const tools = [...existing.tools, ...fresh];
        snap = { tools, byName: new Map(tools.map((t, i) => [apiToolNameOf(t), i])) };
        console.info(
          `[openai-tool-loop] 会话工具面 grow +${fresh.length} → ${tools.length}：${fresh
            .map(apiToolNameOf)
            .join(", ")}`,
        );
      }
    }
  }
  SESSION_TOOL_ORDER.set(sessionId, snap);
  return applyHidden(snap.tools, hide);
}

// 强制工具路由（forced tool choice）统一收口到 gateway/forced-tool.ts：
//   1. 直接时间/日期/位置问题 → clock_get_current_time（对话面轻量档跳过）
//   3. 时效性事实查询 → search_web
// 注：weather_get_local 已并入进程内延迟目录，由检索召回，不再强制路由。


/** world.* / AIP / 内置联网工具等（不含按会话合并的 Skill function 列表）。结果带模块级缓存。 */
let _builtinToolsCache: ChatCompletionTool[] | null = null;

/** 动态注入的 MCP 工具（由 bootstrap 阶段设置） */
let _mcpChatTools: ChatCompletionTool[] = [];

/** 能力模块依赖（由 bootstrap 阶段设置；为 null 时能力模块工具不并入） */
let _capabilityModuleDeps: CapabilityModuleDeps | null = null;

/** 动态注入的 Brain Center 工具（由 bootstrap 阶段设置；brain 未启用时为空数组） */
let _brainChatTools: ChatCompletionTool[] = [];

/** 动态注入的 Body Center 工具（由 bootstrap 阶段设置；body 未启用时为空数组） */
let _bodyChatTools: ChatCompletionTool[] = [];

/** 动态注入的记忆工具 schema（由 bootstrap 阶段设置；记忆网关未启用时为空数组） */
let _memoryChatTools: ChatCompletionTool[] = [];

/** 注入记忆工具 schema 列表（启动时调用一次；与 setBrainChatTools 对称） */
export function setMemoryChatTools(tools: ChatCompletionTool[]): void {
  _memoryChatTools = tools;
  _builtinToolsCache = null;
}

/** 注入 MCP ChatCompletionTool 列表（启动时调用一次） */
export function setMcpChatTools(tools: ChatCompletionTool[]): void {
  _mcpChatTools = tools;
  // 清除缓存，下次 getBuiltinAgentChatTools 调用会重新构建
  _builtinToolsCache = null;
}

/**
 * 注入能力模块依赖（启动时调用一次）。
 *
 * 注入后：
 *   - {@link getBuiltinAgentChatTools} 会把所有能力模块的 ChatCompletionTool 合并进总列表
 *
 * 与 {@link setMcpChatTools} 类似，调用后清缓存重建。
 */
export function setCapabilityModuleDeps(deps: CapabilityModuleDeps): void {
  _capabilityModuleDeps = deps;
  _builtinToolsCache = null;
}

/**
 * 注入 Brain Center 工具 schema 列表（启动时调用一次）。
 *
 * 仅当 BrainCenter 启用时由 bootstrap 传入 BRAIN_TOOLS；否则保持空数组，
 * brain.* 工具不会出现在 LLM 可见工具列表中。调用后清缓存重建。
 */
export function setBrainChatTools(tools: ChatCompletionTool[]): void {
  _brainChatTools = tools;
  _builtinToolsCache = null;
}

/**
 * 注入 Body Center 工具 schema 列表（启动时调用一次）。
 *
 * 仅当 BodyCenter 启用时由 bootstrap 传入 BODY_CHAT_TOOLS；否则保持空数组，
 * body.* 工具不会出现在 LLM 可见工具列表中。调用后清缓存重建。
 */
export function setBodyChatTools(tools: ChatCompletionTool[]): void {
  _bodyChatTools = tools;
  _builtinToolsCache = null;
}

export function getBuiltinAgentChatTools(): ChatCompletionTool[] {
  if (_builtinToolsCache) return _builtinToolsCache;
  const capabilityModuleTools = _capabilityModuleDeps
    ? getCapabilityModuleChatTools(_capabilityModuleDeps)
    : [];
  _builtinToolsCache = [
    ...[
      ...INFO_WEB_CHAT_TOOLS,
      ...(OBS_PACK_ENABLED ? [OBS_RECALL_CHAT_TOOL] : []),
      ...CALENDAR_CHAT_TOOLS,
      ...VOICE_CHAT_TOOLS,
      ...CLOCK_CHAT_TOOLS,
      ...AGENT_TASKS_CHAT_TOOLS,
      ...AGENT_UPDATE_IDENTITY_CHAT_TOOL,
      ...AGENT_UPDATE_HOMEPAGE_CHAT_TOOL,
      ...PROFILE_QUERY_CHAT_TOOLS,
      ...BILL_PARCEL_CHAT_TOOLS,
      ...AGENT_CAPABILITY_QUERY_CHAT_TOOLS,
      BROWSER_SESSION_LIST_CHAT_TOOL,
      ...capabilityModuleTools,
      ..._brainChatTools,
      ..._bodyChatTools,
      ..._memoryChatTools,
      ..._mcpChatTools,
    ].filter((tool) => {
      const name = tool.type === "function" ? tool.function?.name ?? "" : "";
      // 已被复合工具收编的细分入口不再暴露。
      // 语音细分工具例外：必须让模型直接看到 voice.send_message（发语音条）的
      // 精确语义，否则「用语音说晚安」会漏填复合 action。2026-12-16 起语音输出
      // 只有语音条一条路径（无气泡的 voice.speak 已删除），不再存在落到默认 speak
      // 导致「只出声、没语音条」的分支。
      return (
        !COMPOSITE_ABSORBED_TOOL_NAMES.has(name) ||
        DIRECTLY_EXPOSED_COMPOSITE_TOOLS.has(name)
      );
    }),
    ...COMPOSITE_CHAT_TOOLS,
    // 2026-12-23 全量收编：无现役复合入口的专家（code/picture/memory/plan/local_service）
    // 由 manifest.actionTools 派生入口 schema，作为主 Agent 常驻复合槽暴露。
    ...buildExpertEntryChatTools(),
  ];
  return _builtinToolsCache;
}

/**
 * 统一清除 builtin 工具缓存。
 *
 * 自我进化装载 / 卸载 Skill 后调用，确保下次 getBuiltinAgentChatTools()
 * 重新构建，新能力立即可见。
 */
export function invalidateBuiltinToolsCache(): void {
  _builtinToolsCache = null;
}

/**
 * 智能工具选择系统：基于用户输入上下文动态筛选相关工具，减少 Token 消耗和模型推理时间
 * 预期效果：减少 60-80% 的工具 Token，首字延迟降低 30-50%
 */

function extractUserTextFromMessages(messages: ChatCompletionMessageParam[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === 'user') {
      if (typeof msg.content === 'string' && msg.content.trim()) {
        return msg.content.trim();
      }
      if (Array.isArray(msg.content)) {
        const textPart = msg.content.find(part => 
          part.type === 'text' && (part as { text?: string })?.text?.trim()
        );
        if (textPart && typeof textPart === 'object' && 'text' in textPart) {
          return (textPart as { text: string }).text.trim();
        }
      }
    }
  }
  return null;
}

/**
 * 最近对话正文（最新在前）：只取 user/assistant 的自然语言，跳过 tool 消息和
 * 当前这轮用户消息——供代词锚定做近因匹配（见 resolveTurnReferent）。
 */
function collectRecentDialogueLines(
  messages: ChatCompletionMessageParam[],
  currentUserText: string,
  max = 10,
): string[] {
  const lines: string[] = [];
  let skippedCurrent = false;
  for (let i = messages.length - 1; i >= 0 && lines.length < max; i--) {
    const msg = messages[i];
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    let text = "";
    if (typeof msg.content === "string") {
      text = msg.content;
    } else if (Array.isArray(msg.content)) {
      text = msg.content
        .filter((part) => part.type === "text")
        .map((part) => (part as { text?: string }).text ?? "")
        .join(" ");
    }
    text = text.trim();
    if (!text) continue;
    if (!skippedCurrent && msg.role === "user" && text === currentUserText.trim()) {
      skippedCurrent = true;
      continue;
    }
    lines.push(text);
  }
  return lines;
}

/**
 * OpenAI 兼容 Chat Completions：流式输出 + tool_calls 多轮执行（Kimi / OpenAI 共用）。
 */
// ═══════════════════════════════════════════════════════════════════
// Plan-and-Execute 工具编排（2026-08-26 起替代已删除的 ReAct 多轮循环）
//
// 架构（每轮对话最多 3 类 LLM 调用，消除"每轮重发历史 + 全量 schema"的循环开销）：
//   ① PLAN      —— 单次带 schema 的规划调用：LLM 一次性列出本轮需要的全部工具
//                  调用（parallel_tool_calls），不再逐轮"想一步调一步"。
//   ② EXECUTE   —— 系统层并行执行全部 tool_calls，LLM 不参与调度。执行器内置
//                  轮内去重缓存（同工具+同参数只真实执行一次，用完即丢）与
//                  失败确定性重试（非超时失败自动重试 1 次）。
//   ③ SUMMARIZE —— 单次不带 schema 的汇总调用（流式）：工具结果已作为 tool
//                  消息在上下文里，不再重发工具 schema。
//
// 波次（wave）与 replan：
//   - 首个 PLAN 波次执行完毕后，若"全部成功 + 无元工具 + 强制联网已满足 +
//     未用交互式工具"，先做一次「充分性探测」（不带 schema，首行输出
//     NEED_MORE_TOOLS 可升级）；探测通过 → 直接 SUMMARIZE 收尾（2 次调用，
//     token 最省路径）。
//   - 存在失败 / 元工具（tool_discover 桥接）/ 交互式工具（浏览器/代码链路）
//     时，进入带 schema 的 replan 波次（2026-11-10 起**不限轮次**，与 Claude Code /
//     Codex 一致：循环到模型不再发 tool_calls；仅测试与内部原子编排显式传 maxRounds
//     收紧）：模型基于已有结果继续规划或直接给出最终回答（文本回复即流式返回）。
//   - 显式上限耗尽仍未收尾 → 直接结束本轮（不再发起兜底 SUMMARIZE，2026-11-08 删除）。
// ═══════════════════════════════════════════════════════════════════

/**
 * 循环终止契约（2026-11-10 彻底取消波次上限）：
 *
 * 主流 agent（Claude Code / Codex CLI / Cursor Agent）都不设"最多几轮"的业务闸，
 * 循环的唯一正常出口是**模型不再发出 tool_calls**——它给出正文即结束。可靠性的
 * 来源不是轮数上限，而是：单工具超时、轮内去重（同工具同参数只真跑一次）、
 * 失败回执交给模型自己换路、用户可随时打断。
 *
 * 本文件保留 `options.maxRounds` 只是给**测试与内部原子编排**（如
 * agent-task-orchestrator 每轮一个动作）显式收紧用；生产链路不传 = 不限。
 */

/**
 * 规划/循环内调用的可选输出 token 上限（仅「非思考」模型生效，思考模型的 reasoning
 * 空间不被压缩）。默认**不封顶**：历史上默认 3000，长回复（多来源汇总/攻略排版）会被
 * finish_reason=length 硬截成半句且无人检查，属静默截断。
 * 环境变量 `PLAN_CALL_MAX_OUTPUT_TOKENS` 设正整数可重新启用上限；未设 / 非法 / 0 均
 * 表示不封顶（0 = 显式关闭，旧实现 `raw >= 256` 会把 0 回落成 3000，已修复）。
 */
const PLAN_CALL_MAX_OUTPUT_TOKENS: number | undefined = (() => {
  const raw = Number.parseInt(process.env.PLAN_CALL_MAX_OUTPUT_TOKENS ?? "", 10);
  return Number.isFinite(raw) && raw > 0 ? raw : undefined;
})();

/**
 * 工具环波次是否走非流式请求。**默认流式**（2026-09-28 放流根修）：此前默认非流式
 * ——非思考模型的全部波次（含纯聊天的最终回复）都要整段生成完才一次性返回，前端
 * 无真流式可言（实测 TTFT=总耗时的 84%~92%）。改回流式后 usage（含 prefix cache
 * 计费）由 `stream_options.include_usage` 随流末 chunk 带回，token 审计不受损。
 * 设 `PLAN_NON_STREAMING=1` 可回退旧行为（应急开关）。
 */
const PLAN_NON_STREAMING = process.env.PLAN_NON_STREAMING === "1";


/** replan 历史瘦身：折叠旧波次工具结果时保留的结果要点长度（确定性截断，不经 LLM）。 */
const REPLAN_FOLD_DIGEST_CHARS = 160;

/**
 * 确定性安全截断：普通超长文本按 maxChars 截断；若截断点恰好落在 URL 中间
 * （http(s):// 已开始但未收尾），向后延伸到 URL 结束，避免 replan 规划拿到半截
 * URL 后自行脑补补齐（幻觉来源）。纯字符串操作，不经 LLM。
 */
export function safeTruncateDigest(raw: string, maxChars: number): string {
  if (raw.length <= maxChars) return raw;
  const cut = raw.slice(0, maxChars);
  const urlMatch = cut.match(/https?:\/\/\S*$/);
  if (urlMatch && urlMatch[0].length >= 10) {
    const rest = raw.slice(maxChars);
    const tail = rest.match(/^[^\s"',)}\]]*/);
    if (tail && tail[0].length > 0) {
      return cut + tail[0] + "…";
    }
  }
  return cut + "…";
}

/** summary 历史裁剪：保留最近 N 个用户回合（含其后的全部工具链），丢弃更早纯对话。 */
const SUMMARY_KEEP_USER_TURNS = 4;
/** summary 历史裁剪生效的消息数阈值：短对话不裁剪（避免丢失引用上下文）。 */
const SUMMARY_TRIM_MIN_MESSAGES = 14;
/**
 * 质量保护闸：当前用户消息命中「指代早期对话」的措辞（刚才/上面/之前/继续/深入等）时，
 * 禁止 summary 历史裁剪——模型需要完整历史来消解引用，裁剪会让它失去所指对象、
 * 基于猜测作答（幻觉）。命中的概率不高，命中一次省不了多少 token，宁可保留。
 */
const SUMMARY_TRIM_REFERENCE_CUES =
  /刚才|刚刚|刚说|刚聊|前面|上面|上一条|之前|上次|上一|刚才说|上面说|前面说|继续说|接着|继续|展开|深入|再看|回顾|再说一遍/i;

/** 工具执行结果（executeTool 的返回形状）。 */
type ToolExecOutcome = { ok: boolean; result: Record<string, unknown> };

/** 轮内去重缓存的参数键：对参数做稳定序列化（键排序），语义相同的参数命中同一键。 */
function stableArgsKey(args: Record<string, unknown>): string {
  const keys = Object.keys(args).sort();
  return keys.map((k) => `${k}=${JSON.stringify(args[k] ?? null)}`).join("&");
}

// ─── 执行压力软提示（2026-10-19 P0-B）───────────────────────────────────────
// 拆解不靠路由闸门（闸门是在信息最少的时刻猜复杂度），而靠执行中出现的
// 真实信号：连着做了几步、还在继续。命中时只在工具结果之后追加一条提醒，
// 让模型自己决定要不要把步骤写下来——判断权交给最了解上下文的那一方。
//
// 成本：闲聊轮永远凑不到 3 次工具调用 → 零触发、零 token；复杂轮多出的
// 只是一条几十字的 user 消息，且只发一次。
export const PLAN_NUDGE_THRESHOLD = 3;
const PLAN_NUDGE_TEXT =
  "[系统提示] 这件事已经连着执行了好几步。若还要继续多步，先用 plan.write 把接下来的步骤记下来" +
  "（用户能看见进度、后续也能接着做），再继续；如果马上就办完了，不用写。" +
  "其中需要用户自己动手的步骤（点外卖/购物付款/登录授权/到店取货），用 plan.set_status 置 " +
  "awaiting_confirm 并写清 handoff.instruction——停下来等他做，别替他操作。";

function planNudgeEnabled(): boolean {
  return process.env.PLAN_NUDGE_ENABLED !== "0";
}

/**
 * 尝试追加一条软提示。返回是否真的追加。
 * 已存在 TaskPlan 时不提示（已经在记了，再催就是噪音）。
 */
function tryPushPlanNudge(
  messages: ChatCompletionMessageParam[],
  planKey: string | undefined,
): boolean {
  if (!planNudgeEnabled()) return false;
  if (!planKey) return false;
  try {
    const store = getTaskPlanStore();
    if (!store) return false;
    if (store.get(planKey)) return false;
    messages.push({ role: "user", content: PLAN_NUDGE_TEXT });
    return true;
  } catch {
    return false;
  }
}

/** 判断一条 assistant 消息是否携带 tool_calls。 */
function isAssistantWithToolCalls(m: ChatCompletionMessageParam): boolean {
  if (m.role !== "assistant") return false;
  const calls = (m as { tool_calls?: unknown[] }).tool_calls;
  return Array.isArray(calls) && calls.length > 0;
}

/** 取 assistant tool_calls 的函数名列表（用于折叠摘要的标注）。 */
function assistantToolCallNames(m: ChatCompletionMessageParam): string {
  const calls = ((m as { tool_calls?: Array<{ function?: { name?: string } }> }).tool_calls ?? []).map(
    (c) => c.function?.name ?? "?",
  );
  return calls.length > 0 ? calls.join("/") : "工具";
}

/**
 * replan 历史瘦身：把「早于当前波次」的已完成工具链（assistant tool_calls + 其 tool
 * 回复）折叠为确定性摘要 user 消息，**保留最近 2 个波次的完整链**（2026-12-24 起）。
 * replan 规划只需「上一步拿到了什么」，不必重发全部细节。折叠是确定性截断（保留
 * 工具名 + 结果要点），不经过 LLM，杜绝幻觉；折叠预算由调用方传入（replan 默认 160，
 * 需要跨波取数的场景可放宽）。
 *
 * B2 前缀稳定（2026-09-08）：每条旧链各自折叠为**独立的一条消息**（而非合并成一条
 * 每次重写的汇总）。折叠文本只依赖本链内容 → 一旦生成即逐字节冻结，后续波次
 * 重入时已折叠消息不变（append-only），replan 请求的前缀缓存可命中到「上一波
 * 边界」，不再被合并重写打碎在更早位置。摘要预算跟随 digestChars 参数（summary
 * 传 400，replan 默认 160）。
 *
 * ObservationPack（SoL-Pi 借鉴）：传入 obsIdForToolCall 时，旧链中被归档过的结果
 * 在折叠行尾追加句柄标注（[obs_recall id="obs_N" 可分页读回原文]），replan 模型
 * 需要旧波细节时按句柄读回，不必重新执行原工具。标注只依赖链内容 → 前缀仍冻结。
 */
export function foldOldWaveToolChains(
  msgs: ChatCompletionMessageParam[],
  digestChars: number = REPLAN_FOLD_DIGEST_CHARS,
  obsIdForToolCall?: (toolCallId: string) => string | undefined,
): ChatCompletionMessageParam[] {
  // 定位所有工具链起点；**最近 2 条链原样保留**（2026-12-24 第四轮）：
  // 旧实现只保留最后一条，第 3 波起会把「上一波刚执行完、刚写进前缀缓存的
  // assistant(tool_calls)+tool」折叠成 user 摘要——分叉点每波后移一位，同轮缓存
  // 反复打穿（prefix-dbg.log 实测 diffAt 随波次 6→7→8→… 漂移）。保留最近 2 条后，
  // 上一波进入第 N 波时仍是完整原文，第 N 波只在更早的折叠区**追加**新折叠消息。
  const chainStarts: number[] = [];
  for (let i = 0; i < msgs.length; i++) {
    if (isAssistantWithToolCalls(msgs[i])) chainStarts.push(i);
  }
  if (chainStarts.length <= 1) return msgs;
  const keepFrom = chainStarts[Math.max(0, chainStarts.length - 2)];

  const out: ChatCompletionMessageParam[] = [];
  let i = 0;
  while (i < msgs.length) {
    const m = msgs[i];
    if (!isAssistantWithToolCalls(m)) {
      out.push(m);
      i += 1;
      continue;
    }
    // 收集完整链：assistant + 紧随其后的全部 tool 消息
    const chain: ChatCompletionMessageParam[] = [m];
    let j = i + 1;
    while (j < msgs.length && msgs[j].role === "tool") {
      chain.push(msgs[j]);
      j += 1;
    }
    if (i >= keepFrom) {
      // 最近 2 条链（当前波 + 上一波）：原样保留，保证上一波缓存不被本波打穿
      out.push(...chain);
    } else {
      // 旧波次链：折叠为独立、内容冻结的确定性摘要（URL 安全截断，防止规划拿半截 URL 脑补）
      const names = assistantToolCallNames(m);
      const lines: string[] = [];
      for (const tm of chain.slice(1)) {
        const raw = typeof tm.content === "string" ? tm.content : JSON.stringify(tm.content ?? "");
        const callId = (tm as { tool_call_id?: unknown }).tool_call_id;
        const obsId =
          obsIdForToolCall && typeof callId === "string" ? obsIdForToolCall(callId) : undefined;
        const obsSuffix = obsId ? ` [obs_recall id="${obsId}" 可分页读回原文]` : "";
        lines.push(`- ${names}[结果]: ${safeTruncateDigest(raw, digestChars)}${obsSuffix}`);
      }
      out.push({
        role: "user",
        content: "【历史工具结果摘要（早于当前规划轮，供参考）】\n" + lines.join(""),
      });
    }
    i = j;
  }
  return out;
}

/**
 * summary 历史裁剪：仅保留全部 system 消息 + 最近 N 个用户回合及其后的所有内容
 * （含全部工具链），丢弃更早的纯对话。工具结果永远完整保留，最终回答依赖的真实数据
 * 不丢；短对话（低于阈值）为无操作。若传入的当前用户文本命中「指代早期对话」的措辞，
 * 直接返回原历史（保护引用消解，防止上下文丢失导致的幻觉）。
 */
export function trimHistoryForSummary(
  msgs: ChatCompletionMessageParam[],
  keepUserTurns = SUMMARY_KEEP_USER_TURNS,
  protectUserText?: string,
): ChatCompletionMessageParam[] {
  if (protectUserText && SUMMARY_TRIM_REFERENCE_CUES.test(protectUserText)) {
    return msgs;
  }
  const userIdx: number[] = [];
  for (let i = 0; i < msgs.length; i++) {
    if (msgs[i].role === "user") userIdx.push(i);
  }
  if (msgs.length < SUMMARY_TRIM_MIN_MESSAGES || userIdx.length <= keepUserTurns) {
    return msgs;
  }
  const startIdx = userIdx[userIdx.length - keepUserTurns];
  const head = msgs.slice(0, startIdx).filter((m) => m.role === "system");
  return [...head, ...msgs.slice(startIdx)];
}

/** 单元素 async iterable：把非流式完整响应归一化为一个 chunk 喂给统一 consumer。 */
async function* singleChunkSource(chunk: NormalChatChunk): AsyncGenerator<NormalChatChunk> {
  yield chunk;
}

/**
 * 工具结果充分性提示：明确告诉 LLM「结果已完整」，减少不确定驱动的重复调用。
 */
/** 台账摘要字段优先序：先找工具自己声明的结论字段，再退到通用文本字段（content 兜底）。 */
const LEDGER_BRIEF_FIELDS = ["summary", "digest", "answer", "reply", "text", "content", "message", "title", "error"] as const;

/**
 * 从工具回执里抽一句「结论」，供本轮已完成台账使用（2026-12-19）。
 *
 * 只取一层结构化摘要字段，不做深度遍历：台账是给模型看自己做过什么的短提示，
 * 抽到噪声（id / url / route）比抽不到更糟。抽不到就只报工具名，不编内容。
 */
function briefToolOutcome(result: unknown, ok: boolean): string {
  let raw = "";
  if (result && typeof result === "object" && !Array.isArray(result)) {
    const obj = result as Record<string, unknown>;
    for (const key of LEDGER_BRIEF_FIELDS) {
      const hit = obj[key];
      if (typeof hit === "string" && hit.trim()) {
        raw = hit;
        break;
      }
    }
  } else if (typeof result === "string") {
    raw = result;
  }
  const text = raw.replace(/\s+/g, " ").trim();
  if (!text) return ok ? "" : "失败";
  return text.length > 48 ? `${text.slice(0, 48)}…` : text;
}

/**
 * 空收尾补偿指令（2026-12-19）：删除充分性探测后，模型偶发对**已成功**的工具
 * 结果零产出（空 content，或正文整段被净化）。上游确定性投影对搜索/天气类按
 * 产品口径返回空串，此时用户会拿到空回复——改前由探测那一轮兜住。
 *
 * 它只补偿「模型什么都没说」这一种失败，不做充分性判断、不触发 replan：最多
 * 补一次，且该次请求不带工具 schema，模型只能拿已有结果作答。正常路径零额外调用。
 */
const EMPTY_FINALIZE_INSTRUCTION =
  "工具已经执行完毕，结果就在上面的对话里。请直接回答用户的问题：给出结论和关键数据，不要再调用工具。";

/**
 * 真子专家终态收尾指令（2026-12-24 第四轮）：子专家已完成多步执行并返回结构化
 * 结论（终态信封），主 Agent 只需把结论转成给用户的自然回复，不再调用任何工具。
 * 该波请求已撤下工具 schema（模型无法续调），正常路径零额外调用——它替代的是
 * 原本带全量 schema 的收尾 replan 波，而不是新增一次 LLM 调用。
 */
const SPECIALIST_FINALIZE_INSTRUCTION =
  "上面的专家结论已经是最终结果。请直接基于它回答用户的问题，保留关键结论与数据，不要再调用任何工具。";

function buildToolSufficiencyHint(toolName: string, content: string | undefined): string {
  if (!content || content.length < 8) return "";
  // obs_recall 的「充分」语义不同：读回本身就是分页行为，引导按 nextOffset 翻页。
  if (toolName === OBS_RECALL_TOOL_NAME) {
    return "[系统提示] 读回完成。若返回的 nextOffset 不为 null 且还需要后续内容，用该 offset 继续分页；读完即基于原文作答。";
  }
  return (
    `[系统提示] ${toolName} 的结果已完整返回，不要重复同一查询。` +
    `但若这些摘要/片段不足以覆盖用户要的细节（如具体事件经过、正文内容、多主题盘点），` +
    `应继续用 fetch_web / deep_search 深读相关链接，而不是仅凭摘要直接收尾。`
  );
}

/**
 * 照片轮回复方式提示（2026-10-06）：挂在 search_images 成功结果上，在模型读
 * 结果的当下就定住回复形态——轮内直答路径也会被对话面的「搜到结果可充分展开」
 * 许可教成「已确认的/能说的/没查到的」分节盘点（真机事故形态）。每张照片下方
 * 由 image-caption-service 自动附一句画面解读，正文无需逐张复述。
 */
const PHOTO_REPLY_HINT =
  "[系统提示] 回复方式：本轮交付是图片本身，每张照片下方会自动附一句画面解读。" +
  "正文一两句话自然引入即可，不要按主题分节盘点，不要写「已确认的/能说的/没查到的」式小节，也不要逐张复述照片内容。";

/**
 * 搜图零结果提示（2026-11-19 根修）：search_images 执行成功但 items 为空
 * （图搜 API 无图片能力 / query 被形态闸拒绝 / 全部转存失败）。此前仍挂
 * PHOTO_REPLY_HINT 并判成纯图轮，模型照着演「图给你翻出来了」，用户端
 * 一张图都没有。这里在结果回填处显式说明，禁止声称已交图。
 */
const MEDIA_EMPTY_HINT =
  "[系统提示] 本轮 search_images 没有返回任何图片（items 为空）。禁止声称「图给你找来了/翻出来了」或描述照片内容；" +
  "用一两句如实说明这次没搜到，可以给一句换更具体说法的建议。";

/** search_images 结果里的图片条数；结构不可判定时返回 null（按旧语义处理）。 */
function searchImagesItemCount(value: unknown): number | null {
  if (!value || typeof value !== "object") return null;
  const items = (value as { items?: unknown }).items;
  return Array.isArray(items) ? items.length : null;
}

/**
 * 剥除正文中的请求卡标记（<tool_request>…</tool_request>）。
 * 静态架构下请求卡已在收尾分支被拦截续波，不会走到这里；legacy 回退模式下
 * 卡片无处理通道，标记会滞留在正文——统一剥除，防止协议标记透出到用户。
 */
function stripRequestCardTags(text: string): string {
  return text.replace(/<tool_request>[\s\S]*?<\/tool_request>/gi, "").trim();
}

export async function streamCompletionWithTools(
  client: OpenAI,
  model: string,
  messages: ChatCompletionMessageParam[],
  onDelta: StreamDeltaHandler,
  ctx: ChatToolExecutionContext,
  options?: {
    /** 规划波次上限（plan + replan 总次数）；fast 场景传 1 */
    maxRounds?: number;
    tools?: ChatCompletionTool[];
    toolSearchSourceTools?: ChatCompletionTool[];
    onAfterToolBatch?: (info: ToolLoopAfterBatchInfo) => void;
    /** Moonshot Kimi：如 `{ thinking: { type: "disabled" } }` */
    extraBody?: Record<string, unknown>;
    /**
     * 本轮模型是否接收 image_url（2026-12-13）。由 provider 层 supportsVisionForModel
     * 统一给出（BYOK 实测能力位优先、白名单兜底）；不传 = 回落模型名白名单判断。
     */
    supportsVision?: boolean;
    /**
     * 路由意图标签（来自 streamOpts.turnIntent，如 action_write）：仅作观测与
     * 策略注入用途。原「出口检查据此拦截」的行为已于 2026-11-08 随出口对账闸
     * 整体删除（已流式即定稿），字段保留以兼容调用方与 turn-trace。
     */
    turnIntent?: string;
    /** 画像指代映射（「老婆是刘浩存」）：代词轮据此做近因锚定 + 纯媒体轮确定性预执行。 */
    referentLines?: string[];
    /**
     * 生成前的渲染场景数据面（P3）：由数据持有方（如 evening-digest 服务）
     * 在模型生成之前解析并传入，供 planPreRenderScene 判定 pre 场景。
     * 允许传未决 Promise：综合阶段（工具波结束后）才 await，不阻塞流式开场。
     * 不传 = 只按回执 + 用户文本判定，明日预览等数据面场景不命中（保持原行为）。
     */
    renderPayloads?: Record<string, unknown> | Promise<Record<string, unknown> | undefined>;
    /**
     * 本轮是否已注入前置检索证据块（【实时检索结果】）。原供出口检查豁免判定，
     * 出口对账闸已于 2026-11-08 删除；字段保留以兼容调用方与 turn-trace 观测。
     */
    turnEvidenceInjected?: boolean;
    /** 路由置信度（观测用，进 turn-trace 便于量化路由误判率） */
    turnRouteConfidence?: number;
    /**
     * 确定性预执行工具调用（2026-10-10，根治「搜图轮时有时无」）。
     *
     * media_retrieval 轮此前把「要不要调 search_images」交给模型现场决定，
     * 决策非确定 → 同一句话时而出图时而零工具直答凭想象描述。与 realtime 的
     * 确定性前置检索同构：路由层判媒体意图 + 代码构造查询词后，循环开场先
     * 真搜一次，结果作为 assistant(tool_calls)+tool 消息对进上下文——模型从
     * 「决策者」降级为「叙述者」，仍可追加细化调用（轮级去重挡同参重复）。
     * 工具不在本轮可见集/查询词为空时跳过（出口闸仍兜底）。
     */
    deterministicToolCalls?: Array<{ name: string; args: Record<string, unknown> }>;
    promptCache?: PrefixCacheRequest;
    requestSystemMessages?: ChatCompletionMessageParam[];
    /** volatile 动态上下文（记忆/时间等），沉底注入到最新 user 消息尾部，保护前缀缓存 */
    tailDynamicContext?: string;
    /** 输出 token 上限（对应 OpenAI 的 max_tokens）；不传则不限制 */
    maxOutputTokens?: number;
    /**
     * 中断信号：透传到循环内每次 LLM 请求（规划轮 + 总结轮）。
     * 用户发新消息 abort 旧轮时，工具分支的流式请求同样会被中断——
     * 此前只有非工具分支传了 signal，工具分支挂死时只能吃满 SDK 默认超时。
     */
    signal?: AbortSignal;
    /** Token 用量审计打点信息（可选，内部自动记录每轮输入/输出） */
    audit?: { traceId?: string; sessionId?: string; stage?: LlmAuditStage; planKey?: string };
    /**
     * 允许吸收进会话工具面基准的工具名（注册表名）。缺省空 = 冻结后不再增长。
     *
     * 目前唯一生产来源是「晋升常驻」（近窗成功调用 ≥3 次的延迟工具）：它可能在
     * 会话中途跨过阈值，冻结会把这次晋升关在门外，要等下个会话才生效。请求卡
     * 转正在循环内部自行加入同一集合（见 faceGrowNames）。
     */
    toolFaceGrowNames?: readonly string[];
  },
): Promise<string> {
  const userText = extractUserTextFromMessages(messages) || "";
  // ── 代词指代锚定（2026-11-19 根修）──
  // 去路由化后「代词指谁」全交模型自由裁量，真机出现「看看他的照片」沿用三轮前
  // 搜过的成龙（最近话题里的老婆=刘浩存被忽略）。这里在进入工具决策前，用画像
  // 指代映射 + 最近对话做近因匹配，得到本轮唯一锚点：
  //   ① 作为系统提示注入本轮上下文（模型写正文/选参数时看得到）；
  //   ② 纯媒体轮（原话只含代词+找图诉求）由代码确定性预执行 search_images，
  //      查询词直接就是锚定实体——模型从「决策者」降级为「叙述者」，
  //      和 2026-10-10 media 预执行同构，只是实体来源换成对话状态而非词频。
  const turnReferent = options?.referentLines?.length
    ? resolveTurnReferent(
        userText,
        collectRecentDialogueLines(messages, userText),
        options.referentLines,
      )
    : null;
  if (turnReferent) {
    messages.push({
      role: "system",
      content:
        `【本轮指代】用户这轮用的是代词。按最近对话锚定：` +
        `${turnReferent.role ? `「${turnReferent.role}」= ` : ""}${turnReferent.entity}。` +
        `本轮涉及人/物的操作（搜图、查资料、发消息）都以 ${turnReferent.entity} 为准，` +
        `不要改用更早话题里出现过的其他人。`,
    });
  }
  const referentMediaRound =
    Boolean(turnReferent) && isMediaOnlyRequest(userText) && !options?.deterministicToolCalls?.length;
  const detToolCalls = options?.deterministicToolCalls?.length
    ? options.deterministicToolCalls
    : referentMediaRound && turnReferent
      ? [{ name: mediaToolNameForText(userText), args: { query: turnReferent.entity } }]
      : undefined;
  const synthesisTurnIntent =
    options?.turnIntent ?? (referentMediaRound ? "media_retrieval" : undefined);
  // B4 任务面预算缩放：task_plane 阶段按比例收缩每工具结果预算（前台对话面=1 不变）
  const toolBudgetScale = resolveToolBudgetScale(options?.audit?.stage);
  const budgetForTool = (toolName: string): number | undefined => {
    const preset = getToolResultBudget(toolName);
    return preset === undefined ? undefined : Math.round(preset * toolBudgetScale);
  };
  // 2026-11-10：fastProfile（extraBody 轻量档标记）不再参与波次预算——它现在的
  // 唯一语义留在 provider 层（是否跳过请求级强制 tool_choice），本循环不读。
  // ObservationPack（SoL-Pi 借鉴）：大结果句柄存储。传 sessionId 时跨对话轮复用
  // （后续轮可读回此前轮归档的结果），无 sessionId 则本轮独立。
  const obsPack = getObservationPack(options?.audit?.sessionId);
  // 波次上限（2026-11-10 起**默认不存在**）：undefined = 循环到模型自然收尾。
  // 只有测试与内部原子编排会显式传 maxRounds 收紧；生产链路（agent-core）不传。
  const waveLimit = options?.maxRounds;
  
  // ── handoff 工具面收缩（2026-10-19 根修，docs §10 的落地）──
  // 计划里有一步在等用户自己操作（点外卖/付款/授权）时，**外部动作类工具整族
  // 从工具面消失**——不是 prompt 劝模型"别下单"，而是让它看不见、也调不动。
  // 分级权威源是 security/sensitive-action.ts（act_external），不另造清单。
  //
  // 这不是"每轮都裁"：没有等待步时 handoffBlocking 为 null，工具面原样。
  // 能力损失的出口是显式的：把该步置 skipped/failed 即恢复（prompt 块里已经写了）。
  const planSessionKey = taskPlanKey({
    sessionId: options?.audit?.planKey ?? options?.audit?.sessionId,
  });
  const handoffBlocking = currentBlockingStep(planSessionKey);
  const isHandoffBlockedTool = (name: string): boolean =>
    Boolean(handoffBlocking) && classifyToolSensitivity(name) === "act_external";
  const keepHandoffVisible = (tools: ChatCompletionTool[]): ChatCompletionTool[] =>
    handoffBlocking ? tools.filter((t) => !isHandoffBlockedTool(apiToolNameOf(t))) : tools;

  const candidateTools = options?.tools ?? getBuiltinAgentChatTools();
  const exposure = await projectToolExposure(
    [...new Map([...(options?.toolSearchSourceTools ?? []), ...candidateTools].map((tool) => [apiToolNameOf(tool), tool])).values()],
    ctx.isToolAvailable,
  );
  const exposedByName = new Map(exposure.map((tool) => [apiToolNameOf(tool), tool]));
  const projectCandidates = (tools: ChatCompletionTool[]) => tools.flatMap((tool) => {
    const available = exposedByName.get(apiToolNameOf(tool));
    return available ? [available] : [];
  });
  const mergedRegistryTools = keepHandoffVisible(projectCandidates(candidateTools));
  const handoffFilteredSourceTools = options?.toolSearchSourceTools
    ? keepHandoffVisible(projectCandidates(options.toolSearchSourceTools))
    : undefined;
  // 冻结会话的候选面收窄（2026-12-13）：域预载/晋升常驻这类启发式注入进不了
  // 会话基准，但若仍算「候选可见」，prepareTools 会把它们从延迟目录里按可见集
  // 去重掉——冻结丢弃 + 目录排除 = 模型彻底够不到。这里只让基准内工具和显式
  // growNames（模态 pin / 点名技能）参与候选面，其余回流延迟目录走 tool_discover。
  const faceLockedPre = isToolFaceLockStage(options?.audit?.stage);
  const frozenFaceByName =
    faceLockedPre && options?.audit?.sessionId
      ? SESSION_TOOL_ORDER.get(options.audit.sessionId)?.byName
      : undefined;
  const growNameSet = new Set<string>(options?.toolFaceGrowNames ?? []);
  const prepareCandidateTools = frozenFaceByName
    ? mergedRegistryTools.filter((tool) => {
        const name = apiToolNameOf(tool);
        return frozenFaceByName.has(name) || growNameSet.has(name);
      })
    : mergedRegistryTools;
  const toolSearchPrepared = await prepareTools(prepareCandidateTools, handoffFilteredSourceTools);
  const registryTools = toolSearchPrepared.visibleTools;
  const deferredToolCatalog = toolSearchPrepared.deferredCatalog;
  const toolSearchRun = new ToolSearchRunContext();

  if (toolSearchPrepared.toolSearchActive) {
    console.info(
      `[tool-search] active: core=${toolSearchPrepared.coreToolCount} ` +
        `deferred=${toolSearchPrepared.deferredToolCount} ` +
        `visible=${registryTools.length} (BM25 index cached per turn)`,
    );
  }

  // ── 会话工具面冻结（2026-10-22，替换 10-12 的单调并集）──
  // 旧流程把「本轮可见集」与「会话基准」做并集 → 数组每轮增长且每轮都在变，
  // 前缀缓存从 tools 位置整段作废（实测命中 29.8%；工具集稳定的会话 98.5%）。
  // 新流程：首轮冻结、此后逐字节复用；本轮新召回的域工具留在延迟目录走
  // tool_request。契约与回滚开关见 stabilizeToolOrderForSession 上方注释。
  const faceLocked = isToolFaceLockStage(options?.audit?.stage);
  // 纯媒体轮的工具面被模态收敛裁剪过（网页检索族整族剥离），不能拿来当会话
  // 基准——否则该会话永久丢掉检索能力。这类轮次只借基准、不建基准；已建基准的
  // 会话则在返回时把被裁族隐藏（不改快照，下一轮自动复原）。
  const mediaOnlyTurn = isMediaOnlyRequest(userText);
  // 2026-10-22 根修（search_movies 三样本全挂的真根因）：原实现无条件套
  // filterTextSearchTools——它内部没有媒体轮守卫，导致 search_web/fetch_web/
  // internet.*/info.*/deep_search 在【每一轮】都被藏出可见集，而媒体三件套
  // 反而常在。模型想搜却看不到搜索工具，discover 也召不回（recall 注入的还是
  // 媒体工具），只能空转后如实说「查不到」。修复：藏匿只在真媒体轮生效——
  // 非媒体轮的工具可见性完全交给常驻清单与按需发现，不做输入侧预判剥离。
  const mediaHidden = (name: string): boolean => {
    if (!mediaOnlyTurn || !name) return false;
    const probe: ChatCompletionTool = {
      type: "function",
      function: { name, description: "", parameters: { type: "object", properties: {} } },
    };
    return filterMediaModalityTools(filterTextSearchTools([probe]), userText).length === 0;
  };
  // 允许吸收进基准的增量（请求卡转正会在循环内往同一集合里加名字）。
  const faceGrowNames = new Set<string>(options?.toolFaceGrowNames ?? []);
  const faceOpts: SessionToolFaceOptions = {
    currentTools: exposure,
    mode: faceLocked ? "lock" : "union",
    growNames: faceGrowNames,
    allowFreeze: !mediaOnlyTurn,
    isHidden: (name) => !exposedByName.has(name) || isHandoffBlockedTool(name) || mediaHidden(name),
  };
  let stableRegistryTools = stabilizeToolOrderForSession(
    registryTools,
    options?.audit?.sessionId,
    faceOpts,
  );
  const { resolveRegistryToolName, registerApiTool } = prepareToolsForChatApi([]);
  const apiFormByRegistry = new Map<string, ChatCompletionTool>();
  for (const rt of stableRegistryTools) {
    const at = registerApiTool(rt);
    if (at) apiFormByRegistry.set(apiToolNameOf(rt) ?? "", at);
  }
  // let：请求卡（tool_request）命中后按会话基准追加转正工具。
  let stableApiTools: ChatCompletionTool[] = stableRegistryTools
    .map((rt) => apiFormByRegistry.get(apiToolNameOf(rt) ?? ""))
    .filter((t): t is ChatCompletionTool => Boolean(t));
  /** 当前轮实际暴露给模型的 API 工具名清单（文本伪调用解析/归一用，含转正工具）。 */
  const currentKnownToolNames = (): string[] =>
    stableApiTools.map((t) => apiToolNameOf(t)).filter((name) => Boolean(name));
  /**
   * 延迟目录「discover 加载 schema → 原生 tool_calls」的转正落地（2026-11-11 根修）。
   *
   * tool_discover 的契约是「返回 schema，下一波模型直接按名调用」
   * （见 tools/tool-search/handlers.ts 单一通道注释），但此前桥分支只把结果当文本
   * 回填，没把工具写进 stableApiTools/tools 数组。对严格校验 function name 的
   * provider，模型下一波根本无法发出这个调用，延迟目录实际不可用。
   *
   * 这里只转正「本次真正下发了完整 schema」的工具（describe 的 name、discover 的
   * matches[].parameters），与请求卡走同一路径：faceGrowNames + stableRegistryTools。
   * 2026-12-01：容量满时不再"只跳过"——超过 visibleCap 会淘汰最久未用且本轮未调用
   * 的非常驻工具（常驻与桥不淘汰）。只跳过会让 cap 在会话中后期彻底失效。
   */
  // ── 可见面容量治理（2026-12-01）──
  // 此前 cap 只在解析期（resolve-chat-tools）生效；进入循环后转正只受 48 硬顶，
  // 会话中后期可见面单调上涨（20 → 48），token 与首字延迟随之线性增长。
  // 现在让 cap 对轮内增长同样生效：超限时摘掉「最久未转正 + 本轮未调用」的非常驻
  // 工具；常驻工具与桥永不淘汰（淘汰它们会让模型直接失去能力，比多付 token 更糟）。
  const residentFaceNames = new Set<string>(RESIDENT_TOOL_NAMES);
  const promotedOrder: string[] = [];
  const calledThisTurn = new Set<string>();
  /** tool_invoke 的改派目标（按 callId）：反馈/历史分要记在真正执行的工具上。 */
  const invokedTargetByCallId = new Map<string, string>();

  /**
   * tool_invoke 目标兜底：延迟目录只收录「本轮不可见」的工具，模型若对
   * 可见常驻工具（web_search / calendar 等）也走 tool_invoke，会得到
   * 「延迟目录里没有工具」的假失败——这里按注册名/API 名双口径找回可见工具，
   * 保证「发现→执行」与「可见直调」两条路都能到达同一执行器。
   */
  const findVisibleRegistryName = (rawName: string): string | null => {
    if (!rawName) return null;
    for (const tool of stableRegistryTools) {
      const apiName = apiToolNameOf(tool) ?? "";
      const registryName = resolveRegistryToolName(apiName);
      if (!registryName) continue;
      if (rawName === registryName || rawName === apiName || rawName === registryName.replace(/\./g, "_")) {
        return registryName;
      }
    }
    return null;
  };

  /** 从可见面摘掉一个已转正工具（同步基准快照 + 各类索引，避免复活）。 */
  const dropFaceTool = (regName: string): boolean => {
    const apiTool = apiFormByRegistry.get(regName);
    const apiName = apiTool ? apiToolNameOf(apiTool) : "";
    apiFormByRegistry.delete(regName);
    requestCardLoadedNames.delete(regName);
    faceGrowNames.delete(regName);
    const before = stableRegistryTools.length;
    stableRegistryTools = stableRegistryTools.filter((tool) => {
      const name = apiToolNameOf(tool) ?? "";
      return name !== apiName && resolveRegistryToolName(name) !== regName;
    });
    shrinkSessionToolFace(
      options?.audit?.sessionId,
      new Set([apiName, regName].filter((name): name is string => Boolean(name))),
    );
    stableApiTools = stableRegistryTools
      .map((rt) => apiFormByRegistry.get(apiToolNameOf(rt) ?? ""))
      .filter((t): t is ChatCompletionTool => Boolean(t));
    return stableRegistryTools.length < before;
  };

  const promoteDiscoveredTool = (name: string): void => {
    // P1-2（2026-12-01）：默认不再把发现的工具塞进 tools 数组——
    // 数组参与请求前缀，一改就整段失效，且严格校验 function name 的 provider
    // 也只需要一个恒定存在的 tool_invoke 即可。回滚：AGENT_TOOL_DISCOVER_PROMOTE=1。
    if (!discoverPromoteEnabled()) return;
    const stage = options?.audit?.stage ?? "";
    if (stage.startsWith("main_chat") && isHighRiskToolName(name)) return;
    const entry =
      deferredToolCatalog.byName.get(name) ??
      deferredToolCatalog.byApiName.get(name.replace(/\./g, "_"));
    const tool = entry?.tool;
    if (!tool) return;
    const regName = entry.registryName;
    const apiTool = registerApiTool(tool);
    if (!apiTool) return;
    const known = new Set(stableApiTools.map(apiToolNameOf));
    if (known.has(apiToolNameOf(apiTool))) return;

    const visibleCap = resolveVisibleToolCap();
    const verdict = chooseFaceEviction({
      faceSize: stableApiTools.length,
      cap: visibleCap,
      promotedOrder,
      isProtected: (candidate) => residentFaceNames.has(candidate),
      isCalled: (candidate) => {
        if (calledThisTurn.has(candidate)) return true;
        const candidateTool = apiFormByRegistry.get(candidate);
        const candidateApi = candidateTool ? apiToolNameOf(candidateTool) : candidate.replace(/\./g, "_");
        return calledThisTurn.has(candidateApi);
      },
    });
    if (verdict.needed) {
      if (!verdict.victim) {
        recordFaceGrowth("rejected");
        console.warn(
          `[openai-tool-loop] 可见面已达上限 ${visibleCap}，本轮无可淘汰的非常驻工具，discover 转正跳过：${regName || name}`,
        );
        return;
      }
      dropFaceTool(verdict.victim);
      const index = promotedOrder.indexOf(verdict.victim);
      if (index >= 0) promotedOrder.splice(index, 1);
      recordFaceGrowth("evicted");
    }

    if (stableRegistryTools.length + 1 > SESSION_TOOLS_UNION_MAX) {
      console.warn(
        `[openai-tool-loop] 工具面已满（${SESSION_TOOLS_UNION_MAX}），discover 转正跳过：${regName || name}`,
      );
      return;
    }
    if (regName) {
      requestCardLoadedNames.add(regName);
      faceGrowNames.add(regName);
      apiFormByRegistry.set(regName, apiTool);
      if (!promotedOrder.includes(regName)) promotedOrder.push(regName);
    }
    recordFaceGrowth("grown");
    stableRegistryTools = stabilizeToolOrderForSession(
      [...stableRegistryTools, tool],
      options?.audit?.sessionId,
      faceOpts,
    );
    stableApiTools = stableRegistryTools
      .map((rt) => apiFormByRegistry.get(apiToolNameOf(rt) ?? ""))
      .filter((t): t is ChatCompletionTool => Boolean(t));
  };
  // 首波可见集快照（acquisition 观测基准；不含波间动态转正的请求卡工具）
  const visibleAtStart = new Set(
    stableApiTools
      .map((t) => (t.type === "function" ? resolveRegistryToolName(t.function?.name ?? "") : ""))
      .filter(Boolean),
  );
  if (process.env.PA_TOOL_DEBUG === "1") {
    console.info(
      `[tool-dump] n=${stableApiTools.length} ` +
        stableApiTools.map((t) => (t.type === "function" ? t.function?.name : "")).join(","),
    );
  }
  // ── 调用即发现观测（2026-10-09 L3）──
  // 本轮经桥检索结果面出现过的延迟工具名：模型先 discover 再 call 的名字归
  // "deferred"（常规召回通道）；未检索就直呼的不可见名 = 幻觉转正
  // （hallucination_promoted，registry 层本就放行执行，这里补观测语义）。
  const bridgeSurfacedNames = new Set<string>();
  // L3 错误即检索的语料：用稳定 searchable 源（跨轮签名稳定 → BM25 catalog 缓存友好）
  const recallCorpus = handoffFilteredSourceTools ?? mergedRegistryTools;
  // L5 观测（2026-10-09 五层根修）：本轮召回链注入可见集的工具名（可见集 −
  // 常驻面 − 桥）——离线对账「预载转化率 / 晋升转化率」的基准集合。
  // 车道架构拆除后（2026-12-14）常驻面统一，calendar 等轻量常驻已在
  // RESIDENT_TOOL_NAMES 内，不再单独豁免。
  const residentCoreSet = new Set(RESIDENT_TOOL_NAMES);
  const recallInjectedNames = [...visibleAtStart]
    .filter((n) => !residentCoreSet.has(n) && !isToolFaceMetaName(n))
    .sort();
  const staticToolArch = isStaticToolArchEnabled();
  // ── 轮级 trace 收集（[turn-trace] 一行 JSON，见 turn-trace.ts）──
  const traceStartTs = Date.now();
  const traceToolCalls: ToolCallTraceEntry[] = [];
  const traceCallStartByCallId = new Map<string, number>();
  let traceRequestCard: { fired: boolean; loaded: string[]; blockedRisk?: string[] } | undefined;
  let traceWavesUsed = 0;
  let lastAssistantText = "";
  const thinkingDisabled = isThinkingDisabled(options?.extraBody);
  // 累积所有工具调用结果，供 summary 调用时做数据质量评估 + 策略注入
  const allToolExecResults: Array<{
    toolName: string;
    ok: boolean;
    input?: Record<string, unknown>;
    result: Record<string, unknown>;
  }> = [];

  // ── 答案留存闸已退役（2026-11-25 统一管道）──
  // 正文恒流式（I1）：所有波次的 content 一律经 onContentDelta → onDelta
  // 实时直推，done 只做封口附加（卡片与最后气泡同帧），不存在「答案留存到
  // done 才下发」的第二交付路径。
  // 轮内去重缓存：同一工具 + 同一参数在本轮对话内只真实执行一次（用完即丢，
  // 不跨轮持久——跨轮 TTL 结果缓存已整层拆除，2026-11-22：键不含 userText/actor，
  // 曾致天气「问明天仍回今天+明天」、图片「再来几张」复用同批图两次真机事故）。
  // 值为共享 Promise：同一波内并发出现的相同调用 await 同一个执行（含确定性重试），
  // 消除并行重复执行；失败结果落定后立即摘除，后续 replan 波次仍可重新执行。
  const turnDedupeCache = new Map<string, Promise<ToolExecOutcome>>();
  // 同轮创建类写操作语义去重账本（2026-12-24）：拦截「微调文案反复建同一日程/备忘」，
  // 幂等回放第一次成功结果，而不是让模型把同一事项落库 7 次。
  const creationDedupe = new TurnCreationDedupeLedger();
  // 请求卡（2026-09-19，MCP-Zero 式意图检索）：模型正文输出 <tool_request> 后
  // 由检索层从延迟目录转正工具，每轮最多一次。
  let requestCardUsed = false;
  const requestCardLoadedNames = new Set<string>();
  // 2026-10-22 架构定稿：全项目不再存在任何非 auto 的 tool_choice。
  // 原 forceRequiredNextWave（出口闸授权下一波 required）已彻底删除——
  // Anthropic 明确强制调用会让模型跳过 thinking、把推理挤进参数，
  // 且新模型对 any/tool 直接返 400。续波改为「auto + system 指令点名工具」。
  // 档3 委派引导状态：汇总探测报不足且命中探索型信号 → 向下一次 replan 波次
  // 前缀缓存命中统计（本调用内聚合，结束时打印一行，验证优化前后命中率变化）
  const prefixCacheStats = { hit: 0, miss: 0 };
  const accumulatePrefixCacheUsage = (usage?: NormalUsage) => {
    if (!usage) return;
    if (typeof usage.promptCacheHitTokens === "number") prefixCacheStats.hit += usage.promptCacheHitTokens;
    if (typeof usage.promptCacheMissTokens === "number") prefixCacheStats.miss += usage.promptCacheMissTokens;
  };
  const logPrefixCacheStats = () => {
    const total = prefixCacheStats.hit + prefixCacheStats.miss;
    if (total <= 0) return;
    console.info(
      `[prefix-cache] 本调用聚合: hit=${prefixCacheStats.hit} miss=${prefixCacheStats.miss} ` +
        `hitRate=${((prefixCacheStats.hit / total) * 100).toFixed(1)}%`,
    );
  };

  // 规划引导：Plan-and-Execute 要求模型在单次回复里一次性规划全部工具调用，
  // 减少串行波次（每多一波 = 多一次带 schema 的全量历史重发）。
  // 只在有工具可调时注入，纯对话场景不注入。
  // deferred-primary 轮（可见集=桥+轻量常驻+定向保底族，业务主力在延迟目录）追加
  // 两步走引导：先 discover 后 call。口径收口在 tool-exposure-sets.isDeferredPrimaryTurn
  // （轻量常驻子集/桥不计入），单点定义防漂移。
  const deferredPrimaryTurn = isDeferredPrimaryTurn(toolSearchPrepared);

  // 域卡（2026-10-01 S1 → 2026-10-22 迁出）：目录已并入 **system 段**
  // （见 abstract-chat-provider 的 domainCardsForTurn 注入点）。原因：挂在这里
  // 是一条轮内 system 消息，位置每轮后移，隐式前缀缓存永远命中不了，等于每轮
  // 全价重发 8.2k 字符；system 段是会话级冻结的，字节稳定才可命中。
  // 这里只保留「工具调用原则」（短、且随对话面/任务面变化，无法冻结）。
  if (stableApiTools.length > 0) {
    // 任务面用全量 Plan-and-Execute 研究纪律；对话面瘦身（2026-10-06 治啰嗦 P2-7）：
    // 闲聊/轻查询轮用不到「一次性并行规划/换角度补搜/code.run 分段读」三条例，
    // 常驻注入对短回复是纯下行压力——只保留与对话面工具真正相关的守则。
    const taskStage = (options?.audit?.stage ?? "").startsWith("task_plane");
    const planAndExecuteRules = taskStage
      ? "1. 一次性规划：把本轮需要的所有工具调用放在同一次回复里并行发出（独立的信息需求拆成多个并行调用），不要拆成多轮串行。\n" +
        "2. 不要用完全相同的 query 重复搜索；但对比/多主题/盘点类需求，或首轮结果覆盖不全时，应换角度拆多个 query 补搜，或用 web_fetch / web_search（action=deep）深读，把信息收齐再回答，不要急着收尾。\n" +
        "   例外（硬性）：web_search（action=images）一轮只调用一次，不适用「换角度拆多个 query 补搜」——多角度/对比/多主题出图用 web_search（action=images_batch）一次调用完成；同轮第二次会被服务端拦截并复用首次结果。\n" +
        "3. code.run 的 stdout/stderr 如果已包含答案，不要重跑同样代码。输出被截断(truncated=true)时，改用 code.write_file 写产物再 code.read_file 分段读，不要重跑。\n"
      // 2026-11-12 对话面补回并行要求（此前 2026-10-06 治啰嗦时整条删掉，只留任务面）：
      // 不带 schema 的 chat 面同样会一工具一波次——实测「wave=0/1/2 各 4-7s」，
      // 每波都要重付一次 prefill + 思考。但对话面不能照搬任务面那三条长守则，
      // 只保留「无依赖就并行、有依赖才分轮」这一句，且只在真的要调多个工具时生效，
      // 不会诱导闲聊轮去调工具（没有「应该调」的暗示，只有「要调就一起调」）。
      : "· 多工具并行：需要多个工具时，互不依赖的调用放在同一次回复里一次发出（如同时查天气、搜餐厅），不要分轮排队；只有存在先后依赖（先搜到结果再下单）才分轮。例外：web_search（action=images）一轮只调用一次，不要为不同侧面/关键词并行发起多次，多角度出图用 action=images_batch。\n";
    // 轮内脚手架（2026-10-22）：域卡/守则只在**本轮**有意义，标记后轮末写回会跳过，
    // 否则一份 8,266 字符的域卡会常驻历史、每轮重发（实测 ≈3,200 real tokens/轮），
    // 且位置随历史漂移，跨轮前缀缓存从注入点起整段作废。
    messages.push(
      markTurnScaffold({
        role: "system",
        content:
          "工具调用原则：\n" +
          (deferredPrimaryTurn
            ? "0. 本轮业务工具大部分在延迟目录中（可见的常驻工具可直接按名调用）：先用 tool_discover({domain:\"域名\"}) 按上方【能力域目录】拉取该域参数 schema（或 tool_discover({query}) 做语义检索），然后**不在本轮工具列表里的用 tool_invoke({name, arguments}) 调用**（已在列表里的直接调用即可）。发现和执行加起来也在总波次预算内，别一次 discover 完就收尾。\n"
            : "") +
          planAndExecuteRules +
          "4. 长任务：预计超过约 1 分钟、需要多步浏览器/代码/外部等待，或用户说「慢慢办/办完告诉我/后台查」时，用 background_task（action=start）交给后台，本轮只回执「已排进后台、完成会单独汇报」，不要在当前轮硬跑长流程。\n" +
          "5. 拿到工具结果后优先直接回答用户，不要为了「确认」再调一次工具。\n" +
          "6. 图片/照片类需求用 web_search（action=images），不要用 web_search（action=web）编造图片来源（如 duitang.com 这类假域名）——前端拿不到真实图片。一轮最多调一次 web_search（action=images）（多角度/对比出图用 action=images_batch）；搜到的每张照片会由视觉模型自动生成真实画面描述并展示在照片下方，正文**不要**逐张介绍照片、不要用「第一张图/第二张图」这类指代（你看不见图片内容，写了必然对不上），也不要把图片链接复述进正文；正文只写整体性的结论、建议或补充信息。\n" +
          "7. 如果此前（含更早轮次）就任务细节向用户追问过（目的地/时间/选项/偏好等），而用户本轮给出了答案、确认或补充（哪怕只有几个字如「先去A吧」「就这个」）：不要只回一句「好的/收到/不错」——立即调用对应工具把任务真正完成，拿到结果后再回复用户。只确认不兑现 = 任务失败。\n" +
          "8. 实数只认真值：价格/报价/库存/时刻/天气这类数字，只能来自本轮当场取到的数据。工具回执里出现「体验模式/脱敏/需登录/超时/0 条结果」时，不要把二手搜索结果当实时价，也不要自己估一个数——回执若写明了可取数的替代路径，照它当场再取一次；仍取不到就如实说这项没取到。" +
          (toolSearchPrepared.toolSearchActive
            ? "\n9. 当可见工具不足以完成任务时，在回复中输出 <tool_request>一句话描述你需要的能力</tool_request>（如 <tool_request>查一下下周三杭州的天气</tool_request>），系统会从延迟工具目录检索并加载对应工具供你下一轮直接调用（每轮最多一次）。拿到加载的工具后继续完成任务，不要只输出请求标记就停。"
            : ""),
      }),
    );
  }

  // 收尾叙述保底波（2026-11-09 根修）：**仅在调用方显式设了 waveLimit 时**才有
  // 意义——上限耗尽那一刻若本波刚执行完工具且整轮还没有面向用户的正文，允许一次
  // 额外叙述波，避免腰斩在「工具波→结果→正文」的中间。无上限时永远不会耗尽，
  // 也就永远不需要这波。这不是出口对账闸（已删）：闸是把已流出的正文塞回
  // messages 改稿；这里正文从未存在，不存在复述，也不注入任何指令。
  let narrationGraceWaves = 0;
  const waveBudget = (): number =>
    waveLimit === undefined ? Number.POSITIVE_INFINITY : waveLimit + narrationGraceWaves;

  // ── 无进展闸门（2026-12-19，确定性兜底）──
  // 删除充分性探测后，循环完全由模型「不再发 tool_calls」终止。若模型陷入原地
  // 重试，没有任何语义判断能安全打断它——这里只做**确定性**判定：签名 = 本波调用
  // （工具名 + 参数）+ 本波结果指纹。**只有两者都没变**才算无进展：
  //  · 同参但结果变了 = 合法轮询（wait_for 等元素出现、后台任务状态推进），
  //    不计入（2026-12-19 误伤修正，此前只看调用会把这类正常场景判成卡死）；
  //  · 连续两波无进展 → 下一波请求注入[重复调用]事实让模型自救；
  //  · 连续三波无进展 → 强制收尾（已流式送出的正文保留）。
  // 它不参与「答案够不够」的判断，只防死循环，因此不与「删闸门」冲突。
  let lastWaveSignature = "";
  let noProgressStreak = 0;
  // 空收尾补偿（任务完成性兜底）：整轮只补一次，补完仍空则如实收尾。
  // 收尾波「能力撤下」通用机制（2026-12-24 第四轮扩展）：
  // - emptyFinalizeUsed：空收尾补偿波（失败路径，最多一次）；
  // - specialistFinalizeUsed：真子专家终态回执收尾波——本波全部是「真子专家 LLM
  //   大脑产出的终态结论」时，下一波自动撤下工具 schema，主 Agent 只做无工具的
  //   自然语言成稿（省掉携带全量工具 schema 的重型 replan，schema 不再参与请求
  //   序列化 → 前缀缓存也不再为 25+ 工具描述付费）。这是与具体工具无关的能力层
  //   开关：任何满足条件的波次都走同一条收尾路径，失败/非终态回执不触发。
  let emptyFinalizeUsed = false;
  let specialistFinalizeUsed = false;
  // 本波新增回执在 allToolExecResults 里的起点（波次边界判定用）。
  let waveExecStart = 0;

  // ── 确定性媒体预执行（2026-10-10 根治「搜图轮时有时无」）──
  // 执行器：单次超时竞速（与主路径同源的超时预算与 abort 语义），轮级去重
  // 共享。去重键与主路径同款格式（${toolName}::${argsKey}）——模型 wave 0 发
  // 同参 search_images 时直接复用预执行结果，不重复执行；失败结果落定即摘除
  // 去重键，后续波次仍可重试（与主路径语义一致）。
  const executeDeterministicToolCall = async (
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<ToolExecOutcome> => {
    const dedupeKey = `${toolName}::${stableArgsKey(args)}`;
    const inflight = turnDedupeCache.get(dedupeKey);
    if (inflight) return inflight;
    const TOOL_TIMEOUT_MS = resolveToolExecutionTimeoutMs(toolName);
    const run = (async (): Promise<ToolExecOutcome> => {
      await awaitOverrunGuardIfAny(toolName);
      const callAbort = new AbortController();
      // 击杀自证起点（2026-10-12）：真实耗时由守护在后台落定时上报
      const attemptStartedAt = Date.now();
      const toolPromise = ctx.executeTool(toolName, args, { signal: callAbort.signal });
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          toolPromise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              callAbort.abort(new ToolExecutionTimeoutError(toolName, TOOL_TIMEOUT_MS));
              console.warn(
                `[tool-budget] 击杀 tool=${toolName} 预算=${TOOL_TIMEOUT_MS}ms（越界任务转后台收尾，真实耗时见同工具落定日志）`,
              );
              registerOverrunGuard(toolName, toolPromise, attemptStartedAt, TOOL_TIMEOUT_MS);
              reject(new ToolExecutionTimeoutError(toolName, TOOL_TIMEOUT_MS));
            }, TOOL_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    })();
    turnDedupeCache.set(dedupeKey, run);
    void run.then(
      (r) => {
        if (!r.ok) turnDedupeCache.delete(dedupeKey);
      },
      () => turnDedupeCache.delete(dedupeKey),
    );
    return run;
  };

  if (detToolCalls?.length && stableApiTools.length > 0) {
    for (let di = 0; di < detToolCalls.length; di++) {
      const det = detToolCalls[di];
      const detName = String(det?.name ?? "").trim();
      const detArgs = (det?.args ?? {}) as Record<string, unknown>;
      const detQuery = String(detArgs.query ?? "").trim();
      // 2026-10-10 P1 扩面：不再限定 query 形工具——travel.plan-itinerary 收
      // {input,destination,days}，任意非空参数即视为可执行（media/realtime 的
      // query 守卫语义由各自的 args 构造方保证，不受影响）。
      const detHasArgs = Object.values(detArgs).some(
        (v) => v != null && String(v).trim() !== "",
      );
      const apiName = registryNameToApiToolName(detName);
      const registryName = resolveRegistryToolName(apiName);
      // 工具必须在本轮可见集内（能力束裁剪后不可见 = 架构上不允许这轮动它）
      const visible = stableApiTools.some((t) => apiToolNameOf(t) === apiName);
      if (!detName || !visible || (!detQuery && !detHasArgs)) {
        console.info(
          `[openai-tool-loop] 确定性预执行跳过：${detName || "(空)"} visible=${visible} query="${detQuery.slice(0, 40)}" args=${detHasArgs}`,
        );
        continue;
      }
      const detStart = Date.now();
      ctx.onToolExecuteStart?.({ toolName: registryName, input: detArgs, effectiveTool: resolveEffectiveToolName(registryName, detArgs) });
      let exec: ToolExecOutcome;
      try {
        exec = await executeDeterministicToolCall(registryName, detArgs);
      } catch (e) {
        exec = { ok: false, result: { error: (e as Error)?.message ?? String(e), ...(isToolExecutionTimeoutError(e) ? { timeout: true, errorCode: "TOOL_TIMEOUT" } : {}) } };
      }
      const detDelegatedResult =
        exec.result && typeof exec.result === "object"
          ? (exec.result as Record<string, unknown>)[DELEGATION_MODEL_RESULT_KEY]
          : undefined;
      const detResultForLlm =
        detDelegatedResult && typeof detDelegatedResult === "object"
          ? (detDelegatedResult as Record<string, unknown>)
          : exec.result;
      const compacted = await compactToolOutputForLlm({
        toolName: registryName,
        ok: exec.ok,
        result: exec.ok ? detResultForLlm : { error: exec.result.error ?? exec.result },
        preferredMaxChars: budgetForTool(registryName),
        stripKeys: getToolResultStripKeys(registryName),
      });
      const detCallId = `det_${traceStartTs}_${di}`;
      // 与模型 tool_calls 相同的消息协议形态：assistant(tool_calls) + tool(result)
      messages.push({
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: detCallId,
            type: "function" as const,
            function: { name: apiName, arguments: JSON.stringify(detArgs) },
          },
        ],
      });
      const fenced = shouldFenceToolContent(registryName)
        ? fenceUntrustedToolContent(registryName, compacted.content)
        : compacted.content;
      const detEmptyPhoto =
        registryName === "search_images" && searchImagesItemCount(exec.result) === 0;
      const detPhotoHint =
        exec.ok && registryName === "search_images" && !detEmptyPhoto ? PHOTO_REPLY_HINT : "";
      const detFailureReminder = !exec.ok
        ? buildToolFailureReminder(registryName, compacted.content)
        : "";
      const detHints = [
        detPhotoHint,
        detEmptyPhoto ? MEDIA_EMPTY_HINT : "",
        detFailureReminder,
      ]
        .filter(Boolean)
        .join("\n");
      messages.push({
        role: "tool",
        tool_call_id: detCallId,
        content: detHints ? `${fenced}\n${detHints}` : fenced,
      });
      ctx.onToolExecuted?.({
        toolName: registryName,
        input: detArgs,
        ok: exec.ok,
        result: exec.result,
        effectiveTool: resolveEffectiveToolName(registryName, detArgs),
      });
      allToolExecResults.push({
        // 语义归一：策略评估/纯图轮判定/结果提取都按真实执行器名（与历史口径一致）
        toolName: resolveEffectiveToolName(registryName, detArgs),
        ok: exec.ok,
        input: detArgs,
        result: exec.result,
      });
      const detElapsed = Date.now() - detStart;
      const detBudgetMs = resolveToolExecutionTimeoutMs(registryName);
      traceToolCalls.push({
        name: registryName,
        ok: exec.ok,
        ms: detElapsed,
        budgetMs: detBudgetMs,
        outcome: classifyToolOutcome(exec.ok, exec.result),
        timedOut: classifyToolOutcome(exec.ok, exec.result) === "timeout",
        acquisition: "deterministic",
      });
      console.info(
        `[openai-tool-loop] 确定性媒体预执行：${registryName} ok=${exec.ok} ` +
          `ms=${detElapsed}${exec.ok ? "" : ` 预算=${detBudgetMs}ms（贴满即被预算击杀）`} query="${detQuery.slice(0, 40)}"`,
      );
    }
  }


  // 执行压力软提示计数（2026-10-19 P0-B）：本 loop 已执行过的工具调用数 + 有调用的波数
  let loopToolCallCount = 0;
  let wavesWithToolCalls = 0;
  let planNudgeSent = false;

  // 生成前场景边界（2026-11-09）：第 0 波就可能零工具直答（「明天什么安排」的
  // 数据已由 scheduleSnapshot 进上下文，模型不调工具，合成轮根本不会跑）——
  // pre 场景的【本轮渲染边界】必须在第 0 波请求前进 prompt，否则模型自己排
  // 版式（实证：## 📅 + 加粗列表直穿气泡）。payloads 允许未决 Promise
  // （明日预览取数 2.5s 内部超时，此刻早已 settle，await 零等待）。
  // 同轮合成轮的注入以 preWaveBoundaryBlock 为 existingInstruction 去重，不会双份。
  const preWavePayloads = await Promise.resolve(options?.renderPayloads).catch(
    () => undefined,
  );
  const preWaveScenePlan = planPreRenderScene({
    userText,
    ...(preWavePayloads ? { payloads: preWavePayloads } : {}),
  });
  const preWaveBoundaryBlock = buildSceneBoundaryBlock(preWaveScenePlan);
  if (preWaveBoundaryBlock) {
    // 同 tryPushPlanNudge：追加普通 user 消息（轮内脚手架，不改正文不换稿）
    messages.push({ role: "user", content: preWaveBoundaryBlock.trim() });
  }

  // 本轮已完成台账（2026-12-19 防返工）：每波把「调了什么、拿到什么」压成一行
  // 事实，下一波贴进进度行。能力有限的模型在第 3 波容易把第 1 波查过的天气再查
  // 一遍——ToolCallGuard 只拦「重复执行」，那一次 LLM 往返与等待已经花掉了。
  // 只喂事实，不喂「不要再查」这类指令（那属于替模型判断）。
  const turnLedger: string[] = [];
  const turnLedgerSeen = new Set<string>();
  noteTurnStart();
  for (let wave = 0; wave < waveBudget(); wave++) {
    traceWavesUsed = wave + 1;
    // 只在真有执行压力时出现：闲聊轮凑不到阈值 = 零触发、零 token。
    // 追加的是普通 user 消息（不改正文、不换稿），下一波自然带上。
    //
    // 判据必须是「串行依赖」而不是「调用个数」（2026-10-19 根修）：多步任务的本
    // 质是后一波依赖前一波结果；一轮里并行 4 个搜索是**一次查询的扇出**，不是四步。
    // 旧判据只看个数，会把「对比三个城市天气」这种单轮查询也催着去写计划。
    if (!planNudgeSent && wavesWithToolCalls >= 2 && loopToolCallCount >= PLAN_NUDGE_THRESHOLD) {
      if (tryPushPlanNudge(messages, planSessionKey)) planNudgeSent = true;
    }
    let retriedToolCallIdError = false;
    let stream: Awaited<ReturnType<OpenAI["chat"]["completions"]["create"]>>;
    // ③/④ 规划轮：非思考模型走非流式（协议更省、usage 确定、防正文烧 token）；
    // 思考模型（deepseek-reasoner 等）保持流式。输出上限默认不设（长回复不会被
    // max_tokens 硬截半句）；调用方显式传 maxOutputTokens 或设了
    // PLAN_CALL_MAX_OUTPUT_TOKENS（正整数）时才封顶。
    const planNonStreaming = PLAN_NON_STREAMING && thinkingDisabled;
    const planMaxTokens: number | undefined = options?.maxOutputTokens
      ? options.maxOutputTokens
      : thinkingDisabled
        ? PLAN_CALL_MAX_OUTPUT_TOKENS
        : undefined;
    // Token 用量审计：本轮发往 LLM 的输入规模（估算）
    let auditInputChars = 0;
    /**
     * 输入分段实测（2026-10-21）：把输入拆成 system / history / tools 三段。
     * 目的只有一个——回答「成本堆在哪一段」，因为瘦身只能砍最大的那一段，
     * 而 tools 与 history 的优化手段完全不同（砍工具 vs 缩历史）。
     * 只在工具循环（main_chat_tools）采集，量可控。
     */
    let auditBreakdown: LlmInputBreakdown | undefined;
    // LLM 计时（2026-09-28 延迟诊断配套）：波内 request → 首原始 chunk →
    // 首个可见 delta → 流结束，区分「API 排队/首 token 慢」与「生成长」。
    const waveTimingStart = Date.now();
    let waveFirstRaw: number | null = null;
    let waveFirstDelta: number | null = null;

    // 前缀看门狗（2026-10-12 P0 根修配套）：每次请求取分段指纹（tools/system/
    // history/tail），usage 到达后 reportPrefixWatchOutcome 自动归因——再出现
    // 命中率劣化，一条日志直击是 tools 抖动还是 system 漂移，不用人工排障。
    let headFps: ReturnType<typeof fingerprintRequestHead> | null = null;
    let reportedFps: ReturnType<typeof fingerprintRequestHead> | null = null;
    while (true) {
      waveExecStart = allToolExecResults.length;
      // ① replan 历史瘦身：wave>0 时把早于当前波次的旧工具链折叠为确定性摘要
      //（仅保留最近波次完整链），replan 规划不必重发旧波次全部细节。
      // ObservationPack：折叠行尾追加 obs_recall 句柄标注，旧波细节可按句柄读回。
      const sanitizedMessages = sanitizeChatMessagesForApi(
        wave > 0
          ? foldOldWaveToolChains(messages, REPLAN_FOLD_DIGEST_CHARS, (callId) =>
              obsPack.idForToolCall(callId),
            )
          : messages,
        {
          stripReasoning: thinkingDisabled,
          logPrefix: "[openai-tool-loop]",
        },
      );
      // ── 本轮进度/预算事实注入（2026-12-19）──
      // 2026-12-24 前缀缓存治理：进度行改为尾部独立 system 消息（不再改写 u_last），
      // tailDynamicContext 锚定在 u_last 之后、全轮内容不变 → 第 2 波起完整复用第 1 波前缀缓存。
      let progressLine: string | undefined;
      if (wave >= 1) {
        const elapsedSec = Math.max(0, Math.round((Date.now() - traceStartTs) / 1000));
        const progressParts = [
          `已用 ${elapsedSec} 秒`,
          `已执行 ${loopToolCallCount} 次工具调用`,
        ];
        if (waveLimit !== undefined) {
          progressParts.push(`波次 ${wave + 1}/${waveLimit}`);
        }
        // 已完成台账：给模型「这一轮我做过什么、拿到什么」的自证清单。
        const ledgerParts: string[] = [`[本轮进度] ${progressParts.join(" · ")}。`];
        if (turnLedger.length > 0) {
          const shown = turnLedger.slice(-6);
          const overflow = turnLedger.length - shown.length;
          ledgerParts.push(
            `[本轮已完成] ${shown.join("；")}${overflow > 0 ? `；另有 ${overflow} 项未列` : ""}`,
          );
        }
        if (noProgressStreak >= 1) {
          ledgerParts.push(
            "[重复调用] 最近几波用了完全相同的工具和参数，返回的内容也没有变化。下一步要么换参数或换工具，要么直接回答用户。",
          );
        }
        progressLine = ledgerParts.join("\n");
      }
      let requestMessages = options?.requestSystemMessages
        ? applyToolWaveCacheMessages(
            sanitizedMessages,
            options.requestSystemMessages,
            options.tailDynamicContext,
            progressLine,
          )
        : progressLine
          ? [...sanitizedMessages, { role: "system" as const, content: progressLine }]
          : sanitizedMessages;
      // 请求层图片守卫（2026-12-14 根修）：存量会话历史里可能已存着超过 8192px
      // 的图（入站旧校验只查字节数），它会让本波请求直接 400「image too large」，
      // 整轮降级成 agent 回「没见着正文/接收不到」。发出前就地归一化，不动落盘数据。
      requestMessages = await guardImagePartsForModel(requestMessages);
      headFps = fingerprintRequestHead({ tools: stableApiTools, messages: requestMessages });
      // 前缀分叉定位（PREFIX_DEBUG=1 开启，默认关）：与**本进程内上一次请求**
      // 逐条比对，直接报出「第几条消息开始不一样」。
      //
      // 为什么需要它：prefix-watchdog 只比对 tools / system 两段，而实测最大的
      // 分叉源恰恰在 messages 内部——(a) 尾部动态上下文挂在最后一条 user 上，
      // 该消息落库时是干净的，下一轮作为历史出现内容就变了；(b) [session-recap]
      // 以 system 消息插在头部且内容逐轮更新；(c) 历史被折叠/摘要后变短。
      // 三者都让「上一轮的请求」不再是「本轮请求」的前缀，而 watchdog 全看不见。
      if (process.env.PREFIX_DEBUG === "1") {
        const prev = (globalThis as any).__prevReq as
          | { texts: string[]; tools: string; sess: string }
          | undefined;
        const curTexts = requestMessages.map((m) => JSON.stringify(m));
        const curTools = JSON.stringify(stableApiTools);
        const sess = options?.audit?.sessionId ?? "-";
        let diffAt = -1;
        let reason = "";
        if (prev && prev.sess === sess) {
          if (prev.tools !== curTools) reason += "TOOLS ";
          const n = Math.min(prev.texts.length, curTexts.length);
          for (let i = 0; i < n; i++) {
            if (prev.texts[i] !== curTexts[i]) {
              diffAt = i;
              break;
            }
          }
          if (diffAt < 0 && curTexts.length < prev.texts.length) {
            diffAt = curTexts.length;
            reason += "SHRINK ";
          }
        }
        try {
          const brief = (m: ChatCompletionMessageParam | undefined): string => {
            if (!m) return "-";
            const raw = typeof m.content === "string" ? m.content : JSON.stringify(m.content);
            return `${m.role}:${(raw ?? "").slice(0, 60).replace(/\s+/g, " ")}`;
          };
          appendFileSync(
            "data/prefix-dbg.log",
            `${new Date().toISOString()} wave=${wave} msgs=${headFps.msgCount} ` +
              `tools=${headFps.toolsHash}(${headFps.toolCount}) system=${headFps.systemHash} ` +
              `history=${headFps.historyHash} tail=${headFps.tailHash} ` +
              `diffAt=${diffAt}(${diffAt >= 0 ? (requestMessages[diffAt] as { role?: string })?.role ?? "?" : "-"}) ${reason}\n` +
              (diffAt >= 0 && prev
                ? `  prev[${diffAt}]=${brief(JSON.parse(prev.texts[diffAt] ?? "null"))}\n` +
                  `  cur [${diffAt}]=${brief(requestMessages[diffAt])}\n`
                : "") +
              // PREFIX_DEBUG_FULL=1：整条请求逐条角色+预览，定位分叉结构用
              (process.env.PREFIX_DEBUG_FULL === "1"
                ? requestMessages
                    .map((m, i) => `  #${i} ${brief(m)}`)
                    .join("\n") + "\n"
                : ""),
          );
        } catch {
          // 诊断写盘失败不影响主流程
        }
        (globalThis as any).__prevReq = {
          texts: curTexts,
          tools: curTools,
          sess,
        };
      }
      try {
      // 请求层恒为 auto（2026-10-22 定稿，唯一发射点）：所有轮次、所有波次一律
      // 交给模型自决，服务端不因任何措辞预判收紧请求约束。
      // 收尾波（空收尾补偿 / 真专家终态收尾）不带工具：模型只能拿已有结果作答。
      const allowTools = !emptyFinalizeUsed && !specialistFinalizeUsed;
      const request = {
        model,
        messages: requestMessages,
        ...(allowTools
          ? {
              tools: stableApiTools,
              tool_choice: "auto" as const,
            }
          : {}),
          // 明确启用并行工具调用，让 LLM 在单轮内返回多个 tool_calls。
          // 配合工具描述里的并行引导，减少串行轮次。
          ...(allowTools ? { parallel_tool_calls: true } : {}),
          stream: planNonStreaming ? false : true,
          // 流式时随流末 chunk 带回 usage（含 DeepSeek prefix cache 命中/未命中
          // token），保住 token 审计与预算告警的数据源（非流式响应天然带 usage）。
          ...(planNonStreaming ? {} : { stream_options: { include_usage: true } }),
          ...(planMaxTokens ? { max_tokens: planMaxTokens } : {}),
          ...(options?.promptCache ?? {}),
          // ⚠️ OpenAI Node SDK v6 不识别 Python 风格的 `extra_body` 顶层字段——它会
          // 整个 body JSON.stringify 后把 `extra_body` 当作普通 key 发出去，导致
          // `thinking` 被埋到一层下，Moonshot 看不到 → k2.5 默认 thinking 仍开启
          // → 撞上 tool_choice='specified' 直接 400。直接 spread 到顶层。
          ...(options?.extraBody ?? {}),
        };
        stream = await client.chat.completions.create(
          request as Parameters<typeof client.chat.completions.create>[0],
          options?.signal ? { signal: options.signal } : undefined,
        );
        // tool_choice 恒为 auto，端点不会再因 tool_choice 拒绝请求，
        // 原 retriedToolChoice 降级分支随 required 一起删除（2026-10-22）。
        if (promptTraceEnabled()) {
          // 诊断转储（2026-10-11）：排「模型答错时间/自述泄漏」这类问题时，需要看
          // 模型实际收到的 system 与末尾消息。触发方式二选一：环境变量
          // AGENT_PROMPT_TRACE=1，或创建 <dataDir>/prompt-trace.flag（免重启开关，
          // 用完即删）。只在 tool-loop 请求处打印，量可控。
          const sys = requestMessages[0];
          const tail = requestMessages.slice(-2).map((m) => ({
            role: m.role,
            content: typeof m.content === "string" ? m.content.slice(0, 5000) : JSON.stringify(m.content)?.slice(0, 2000),
          }));
          // eslint-disable-next-line no-console
          console.log(
            `[prompt-trace] wave=${wave} model=${model} tool_choice=${JSON.stringify(request.tool_choice)} msgs=${requestMessages.length}\n` +
            `--- system(${typeof sys?.content === "string" ? sys.content.length : 0}ch) ---\n` +
            `${typeof sys?.content === "string" ? sys.content.slice(0, 9000) : JSON.stringify(sys?.content)}\n` +
            `--- tail ---\n${JSON.stringify(tail).slice(0, 12000)}`,
          );
        }
        const toolsChars = allowTools ? JSON.stringify(stableApiTools ?? []).length : 0;
        auditInputChars = JSON.stringify(requestMessages).length + toolsChars;
        // 分段：只统计文本部分（与审计口径一致——多模态 base64 无法按字符折算）
        const textCharsOf = (content: unknown): number => {
          if (typeof content === "string") return content.length;
          if (Array.isArray(content)) {
            let n = 0;
            for (const part of content) {
              const p = part as { text?: unknown } | null;
              if (typeof p?.text === "string") n += p.text.length;
            }
            return n;
          }
          return 0;
        };
        let historyChars = 0;
        for (let i = 1; i < requestMessages.length; i++) {
          const m = requestMessages[i] as { content?: unknown };
          historyChars += textCharsOf(m?.content);
        }
        auditBreakdown = {
          system: textCharsOf((requestMessages[0] as { content?: unknown } | undefined)?.content),
          history: historyChars,
          tools: toolsChars,
          toolCount: allowTools ? stableApiTools.length : 0,
        };
        break;
      } catch (e) {
        if (!retriedToolCallIdError && isToolCallIdNotFoundError(e)) {
          retriedToolCallIdError = true;
          repairMessagesAfterToolCallIdError(messages, thinkingDisabled);
          console.warn("[openai-tool-loop] Retrying completion after tool_call_id repair");
          continue;
        }
        // 2026-10-22：tool_choice 恒 auto，不再有「端点拒绝非 auto」的分支。
        throw e;
      }
    }

    let fullText = "";
    let fullReasoning = "";
    let finishReason: string | null = null;
    const normalizedToolCalls: NormalToolCall[] = [];
    // 本波次经净化后已直推 onDelta 的累计文本（2026-09-28 波内直推配套）：
    // 收尾全文/前导话推送时据此跳过已流过的部分，避免重复。
    let waveStreamedText = "";
    // 「先一句话后结果」闸门（2026-10-11）：本波一旦出现 tool_call 增量即关闸，
    // 此后的 content 不再直推前端——模型决定调工具后继续吐出的文本是思考/伴随话，
    // 透出去就是「先流式输出思考过程、最后被覆盖」事故的源头。关闸前已流出的
    // 文本 = 模型调工具前自然说出的确认语（先回一句话），发出后永不回收。
    let waveGateClosed = false;
    // 关闸后滞留的净化文本：最终波冲刷（补齐最终回复），工具波整段丢弃。
    let waveHeldText = "";
    // 波内直推的逐 delta 净化栈（与纯文本分支、汇总通道同一个出口对象工厂）：
    // 裸控制 token → 跨块控制标签/内部帧状态机 → 元话语整句过滤；think 块已在
    // consumer 咽喉剥过。
    const wavePurifier = createStreamTextPurifier();
    // 流末尾 chunk 的 usage（可能缺失）；声明在 try 外，供块外审计使用
    let streamUsage: NormalUsage | undefined;

    try {
      if (planNonStreaming) {
        // ④ 非流式规划响应：把完整 message 归一化为单个 NormalChatChunk 走同一 consumer。
        // 内容与流式完全一致（DSML 工具调用提取、reasoning 累积都在 consumer 内完成），
        // 但协议更省、usage 更确定（含 prefix cache token）。
        const resp = stream as OpenAI.Chat.Completions.ChatCompletion;
        const choice = resp.choices?.[0];
        const msg = choice?.message;
        const usageRaw = resp.usage as OpenAI.CompletionUsage | undefined;
        const usageExtras = usageRaw as unknown as Record<string, unknown> | undefined;
        const toolCalls: NormalToolCall[] = (
          (msg?.tool_calls ?? []) as Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
          }>
        ).map((tc, i) => ({
          index: i,
          id: tc.id ?? null,
          name: tc.function?.name,
          argumentsChunk: tc.function?.arguments,
        }));
        const chunk: NormalChatChunk = {
          content: typeof msg?.content === "string" && msg.content.length > 0 ? msg.content : undefined,
          reasoning: (msg as { reasoning_content?: string }).reasoning_content,
          finishReason: choice?.finish_reason ?? null,
          ...(toolCalls.length > 0 ? { toolCalls } : {}),
          ...(usageRaw
            ? {
                usage: {
                  inputTokens: usageRaw.prompt_tokens,
                  outputTokens: usageRaw.completion_tokens,
                  promptCacheHitTokens:
                    (usageExtras?.prompt_cache_hit_tokens as number | undefined) ??
                    ((usageExtras?.prompt_tokens_details as { cached_tokens?: number } | undefined)
                      ?.cached_tokens),
                  promptCacheMissTokens: usageExtras?.prompt_cache_miss_tokens as number | undefined,
                },
              }
            : {}),
        };
        const result = await consumeNormalizedStream(singleChunkSource(chunk), {
          onToolCallsComplete: (calls) => {
            for (const c of calls) normalizedToolCalls.push(c);
          },
          providerId: "openai-compatible",
          model,
          knownToolNames: currentKnownToolNames(),
        });
        fullText = result.content;
        fullReasoning = result.reasoning;
        finishReason = result.finishReason;
        streamUsage = result.usage;
      } else {
        // 流式消费走统一的 provider-agnostic helper：自动累积 content + reasoning_content
        // + tool_calls。任何 provider 的 chunk 只需先经 `adaptOpenAiChatCompletionStream`
        // 适配成 NormalChatChunk 即可。后续若要接入 Anthropic/Google，只换 adapter 即可。
        const result = await consumeNormalizedStream(
          adaptOpenAiChatCompletionStream(
            (async function* () {
              for await (
                const chunk of stream as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>
              ) {
                if (waveFirstRaw === null) waveFirstRaw = Date.now();
                yield chunk;
              }
            })(),
          ),
          {
            onContentDelta: (d) => {
              fullText += d;
              // 波内直推（2026-09-28 放流；2026-10-11 加闸门）：content delta 经
              // 逐 delta 净化后立即推给前端，最终波/前导话不再等收尾才整段推送。
              // 闸门规则：本波出现 tool_call 增量前 → 直推（确认语打字机透出）；
              // 关闸后 → 滞留 waveHeldText（工具波丢弃、最终波冲刷），思考过程
              // 不再透出。定稿文本即本出口的累计（流末 flush 见收尾）。
              const clean0 = wavePurifier(d);
              if (!clean0) return;
              // 繁→简出口正规化（2026-10-11）：累计（waveStreamedText/waveHeldText）
              // 与直推用同一归一文本，1:1 等长替换不破坏闸门滞留与残差对账。
              const clean = normalizeTraditionalToSimplified(clean0).text;
              if (waveGateClosed) {
                waveHeldText += clean;
                return;
              }
              if (waveFirstDelta === null) waveFirstDelta = Date.now();
              waveStreamedText += clean;
              onDelta(clean);
            },
            onToolCallDeltaSeen: () => {
              waveGateClosed = true;
            },
            onToolCallsComplete: (calls) => {
              for (const c of calls) normalizedToolCalls.push(c);
            },
            providerId: "openai-compatible",
            model,
            knownToolNames: currentKnownToolNames(),
          },
        );
        // eslint-disable-next-line no-console
        console.info(
          `[llm-timing] tool-wave model=${model} wave=${wave} ` +
            `firstRaw=${waveFirstRaw === null ? "-" : waveFirstRaw - waveTimingStart}ms ` +
            `firstDelta=${waveFirstDelta === null ? "-" : waveFirstDelta - waveTimingStart}ms ` +
            `total=${Date.now() - waveTimingStart}ms streamed=${waveStreamedText.length} raw=${fullText.length}`,
        );
        // 思考档位学习（2026-11-12）：工具轮每一波都是一次完整的 prefill+思考，
        // 首字延迟同样进样本池——否则只有 plain 分支在学，工具轮永远选不到档。
        {
          const ttft = waveFirstDelta ?? waveFirstRaw;
          if (ttft !== null && Number.isFinite(ttft)) {
            recordTiming("provider.ttft", ttft - waveTimingStart);
            recordThinkingLatency({
              providerId: "openai-compatible",
              model,
              effortSent: effortSentFrom(options?.extraBody),
              ttftMs: ttft - waveTimingStart,
            });
          }
        }
        fullText = result.content;
        fullReasoning = result.reasoning;
        finishReason = result.finishReason;
        streamUsage = result.usage;
      }
    } catch (e) {
      // 流式空闲超时：如果有 partial content 且没有 tool_calls，用 partial content 兜底。
      // tool_calls 不完整时不能兜底（会导致 LLM 收到半截 JSON 参数）。
      if (e instanceof StreamIdleTimeoutError && e.partialContent.trim() && normalizedToolCalls.length === 0) {
        // eslint-disable-next-line no-console
        console.warn(
          `[stream-idle-timeout] tool-loop model=${model} ` +
            `→ 使用 ${e.partialContent.length} 字符的 partial content 兜底`,
        );
        finishReason = "stop"; // 强制标记为正常结束
        // fullText 已通过 onContentDelta 累积，不需要额外处理
      } else {
        throw e;
      }
    }

    // 前缀缓存统计聚合（本调用内）
    accumulatePrefixCacheUsage(streamUsage);
    // 前缀看门狗归因上报：usage 到达点比对分段指纹，tools/system 变化即告警。
    // while(true) 重试会产生多次 create——以最后一次实际发出的请求为准。
    if (headFps && headFps !== reportedFps) {
      reportPrefixWatchOutcome({
        sessionId: options?.audit?.sessionId,
        stage: options?.audit?.stage,
        fingerprint: headFps,
        hitTokens: streamUsage?.promptCacheHitTokens,
        missTokens: streamUsage?.promptCacheMissTokens,
      });
      reportedFps = headFps;
    }

    // Token 用量审计：记录本轮实际 LLM 调用（工具循环内每次 round 一条），
    // 附带 API 真实返回的 usage（prompt/completion tokens）与 prefix cache 命中/未命中 token
    try {
      if (options?.audit && auditInputChars > 0) {
        recordLlmUsageByChars({
          stage: options.audit.stage ?? "main_chat_tools",
          sessionId: options.audit.sessionId,
          inputChars: auditInputChars,
          outputChars: (fullText?.length ?? 0) + (fullReasoning?.length ?? 0),
          model,
          promptCacheHitTokens: streamUsage?.promptCacheHitTokens,
          promptCacheMissTokens: streamUsage?.promptCacheMissTokens,
          ...(typeof streamUsage?.inputTokens === "number"
            ? { apiPromptTokens: streamUsage.inputTokens }
            : {}),
          ...(typeof streamUsage?.outputTokens === "number"
            ? { apiCompletionTokens: streamUsage.outputTokens }
            : {}),
          breakdown: auditBreakdown,
        });
      }
    } catch {
      /* 审计失败静默 */
    }

    // 仅把"正式回复"计入 lastAssistantText；以 tool_calls 结束的轮次中 fullText
    // 仅为思考前导话，**不进最终回复文本**（2026-10-11 闸门化：工具波透给前端的
    // 只有关闸前的单句确认语——波内直推流式透出 / 非流式波 firstAckSentence 兜底；
    // 关闸后的思考/伴随文本滞留丢弃，不再出站）。「确认语已出站、但不进最终文本」
    // 这对事实的收敛责任在展示侧：WS 层用 UtteranceAssembler（agent/utterance-assembler.ts）
    // 把确认语与结论装配成同一条发言，检索轮两段都保留（先应一句、停顿、再细说），
    // 记账轮等语义重复时裁掉确认语，避免"同一句话变成两条消息"。
    if (finishReason !== "tool_calls" || normalizedToolCalls.length === 0) {
      lastAssistantText = (lastAssistantText ? lastAssistantText + "\n" : "") + fullText;
    }

    if (finishReason !== "tool_calls" || normalizedToolCalls.length === 0) {
      // 对话结束：返回最终回复文本。
      // 剥离 [ts:] 时间戳帧（仅供 LLM 上下文，不应展示给用户）；
      // 用容错版本，连模型复述出的残缺帧（[ts 后断行/丢冒号）一并清掉。
      let finalText = stripAllTimestampFrameLines(lastAssistantText.trim()).trim();

      // （Coze 思路）已移除图片意图"自救"prompt 注入：
      //   - 不靠正则猜意图 / 不注入 prompt 逼模型重调 search_images。
      //   - 媒体是否展示完全由「模型是否真的调用了 search_images」这一服务端事实决定，
      //     search_images 常驻可见，服务端把工具结果确定性渲染成图廊（chat-user-message.ts）。
      //   - 普通问答时模型不该调图片工具就不调，从而彻底避免误返回照片。

      // ── 请求卡（2026-09-19，MCP-Zero 式意图检索 → 轮内转正）──
      // 模型在正文输出 <tool_request>能力描述</tool_request> 表示可见工具不足以
      // 完成任务：检索层对延迟目录做语义召回，命中工具追加进本轮 tools 数组
      // （会话排序基准自动吸收新工具），下一波模型原生 tool_calls 直调。
      // 取代"要求弱模型自觉写好检索词调 tool_discover"的两步协议——模型只说
      // 意图，检索层负责终审。每轮最多一次；未命中不续波（出口闸已删除，直接收尾）。
      if (
        staticToolArch &&
        !requestCardUsed &&
        toolSearchPrepared.toolSearchActive &&
        toolSearchPrepared.deferredCatalog.entries.length > 0 &&
        wave + 1 < waveBudget()
      ) {
        const cardMatch = /<tool_request>([\s\S]{1,300}?)<\/tool_request>/i.exec(fullText);
        if (cardMatch?.[1]?.trim()) {
          requestCardUsed = true;
          const intent = cardMatch[1].trim();
          let matches: Awaited<ReturnType<typeof searchResources>> = [];
          try {
            matches = await searchResources(
              toolSearchPrepared.deferredCatalog,
              intent,
              3,
              { includeSchema: true },
            );
          } catch {
            matches = [];
          }
          const known = new Set(stableApiTools.map(apiToolNameOf));
          const loaded: string[] = [];
          const alreadyVisible: string[] = [];
          // top-1 语义：请求卡表达的是模型当下的意图，加载=top-1（最小 schema 增量）；
          // top-1 已可见（预召回先注入）→ 指回直调；top-1 分数不足 → 不加载（出口闸已删除，直接收尾）。
          const best = matches.find((m) => m.score >= REQUEST_CARD_MIN_SCORE);
          if (best) {
            // 高危拦截（2026-09-19 P1-1）：资金/外发类工具不因请求卡自动转正进
            // 对话面——引导模型走 background_task（action=start）派发后台（人工审批兜底），
            // 防弱模型一句 <tool_request> 就把支付工具拉进可见集直接调用。
            const stage = options?.audit?.stage ?? "";
            if (stage.startsWith("main_chat") && isHighRiskToolName(best.name)) {
              requestCardUsed = true;
              traceRequestCard = { fired: true, loaded: [], blockedRisk: [best.name] };
              messages.push({ role: "assistant", content: fullText || "" });
              messages.push(markTurnScaffold({
                role: "system",
                content:
                  `你请求的能力（${best.name}）涉及资金或对外发送，属于高危操作，系统不会自动加载。` +
                  `如用户明确要求办理，请改用 background_task（action=start）把它派发为后台任务（会经人工审批），` +
                  `并先向用户复述将执行的操作内容；不要再次输出请求标记直接索要该工具。`,
              }));
              lastAssistantText = "";
              console.info(
                `[openai-tool-loop] 请求卡高危拦截：${best.name}（stage=${stage}）`,
              );
              continue;
            }
            const entry =
              toolSearchPrepared.deferredCatalog.byName.get(best.name) ??
              toolSearchPrepared.deferredCatalog.byApiName.get(best.name.replace(/\./g, "_"));
            const tool = entry?.tool;
            if (tool) {
              const apiTool = registerApiTool(tool);
              if (!apiTool || known.has(apiToolNameOf(apiTool))) {
                if (entry.registryName) alreadyVisible.push(entry.registryName);
              } else {
                loaded.push(entry.registryName);
                requestCardLoadedNames.add(entry.registryName);
                // 转正 = 显式 grow：lock 模式下这是唯一能把新工具吸收进会话基准的
                // 通道（一次增长 = 一次前缀断点，但之后重新稳定）。union 模式下
                // growNames 被忽略，行为与旧并集等价。
                faceGrowNames.add(entry.registryName);
                stableRegistryTools = stabilizeToolOrderForSession(
                  [...stableRegistryTools, tool],
                  options?.audit?.sessionId,
                  faceOpts,
                );
                if (entry.registryName) apiFormByRegistry.set(entry.registryName, apiTool);
                stableApiTools = stableRegistryTools
                  .map((rt) => apiFormByRegistry.get(apiToolNameOf(rt) ?? ""))
                  .filter((t): t is ChatCompletionTool => Boolean(t));
              }
            }
          }
          traceRequestCard = {
            fired: true,
            loaded,
            ...(alreadyVisible.length > 0 ? { alreadyVisible } : {}),
          };
          console.info(
            `[openai-tool-loop] 请求卡：intent="${intent.slice(0, 60)}" ` +
              `candidates=[${matches
                .map((m) => `${m.name}:${m.score.toFixed(2)}`)
                .join(", ")}] → loaded=[${loaded.join(", ")}]`,
          );
          if (loaded.length > 0) {
            messages.push({ role: "assistant", content: fullText || "" });
            messages.push(markTurnScaffold({
              role: "system",
              content:
                `已根据你的能力请求从延迟工具目录检索并加载：${loaded.join("、")}（完整 schema 已进入本轮工具列表）。` +
                `请立即调用合适的工具完成用户任务；若这些工具仍不匹配，请直接如实向用户说明，不要再次输出请求标记。`,
            }));
            lastAssistantText = "";
            continue;
          }
          if (alreadyVisible.length > 0) {
            messages.push({ role: "assistant", content: fullText || "" });
            messages.push(markTurnScaffold({
              role: "system",
              content:
                `你请求的能力对应的工具（${alreadyVisible.join("、")}）已经在你的可见工具列表中（系统预注入）。` +
                `请直接调用它完成任务，不要再输出请求标记。`,
            }));
            lastAssistantText = "";
            continue;
          }
        }
      }

      // ── 出口对账闸已整体删除（2026-11-08 用户指令）──
      // 原「单一出口检查」五道（explicit_action_no_attempt / discover_without_execution /
      // queued_without_content / substantive_tools_attempted_but_none_succeeded /
      // tools_ran_without_narration）与 legacy 出口自检链（assessTurnUnsatisfied：
      // queued_without_content / substantive_tools_attempted_but_none_succeeded /
      // explicit_action_no_attempt / no_attempt_and_hedged）全部退役。
      // 根因：续波把已流出的正文当草稿——messages.push(已流正文) + system 指令后
      // continue，模型在同一轮里再生成一稿更短/换措辞的复述（「你知道我在哪吗」
      // 第三泡事故），直接违反「已流式即定稿」。判责与修复记录见
      // .workbuddy/memory/2026-11-08.md。
      // 「该不该调工具」的判断权完全归还模型（tool_choice 恒 auto）。
      // 空正文整合兜底已于 2026-11-09 按用户指令删除：工具跑完零正文就如实收尾，
      // 全项目不再存在任何「在模型输出之后追加生成」的轮内兜底。
      // 道歉式兜底已彻底删除（2026-09-08 用户指令）：LLM 输出道歉/空文本时，不再用
      // lastToolOutputFallback（工具输出原文）替换回复——那会把工具原始 JSON 直接糊给
      // 用户，正是「先流式说没搜到、突然变成搜索结果卡」的直接源头。LLM 说没搜到就
      // 如实收尾，不靠兜底换货。
      const effectiveFinalText = normalizeTraditionalToSimplified(finalText).text;
      // ── 正文单一出口（2026-11-25 统一管道根修）────────────────────────────
      // 定稿文本 = 经 onDelta 放出的文本。此前这里另起一条整串净化链产出
      // sanitizedFinalText，与流式链（逐 delta 净化 + 繁转简）是两套过滤器、两种
      // 粒度，产出天然不同——流式过就以流式为准，差额丢给 WS 层比对两份文本去
      // 补推：markdown 整段重复渲染、末句滞留都出在这里。
      // 流式净化器是带缓冲的流变换：流结束必须 flush，缓冲（无句末标点的末句、
      // 待判的半截标签）经同一条出口放出，关闸后照旧进滞留。
      const emitWaveTail = (tail: string): void => {
        if (!tail) return;
        const clean = normalizeTraditionalToSimplified(tail).text;
        if (waveGateClosed) {
          waveHeldText += clean;
          return;
        }
        waveStreamedText += clean;
        onDelta(clean);
      };
      emitWaveTail(wavePurifier.flush());
      // 关闸滞留冲刷（2026-10-11）：最终波正常不关闸（无 tool_call 增量），
      // 此分支承接「流中出现 tool_call 增量但最终 stop」的罕见序——滞留的
      // 后半段正文属于最终回复，冲刷补齐，不丢内容。
      if (waveHeldText) {
        onDelta(waveHeldText);
        waveStreamedText += waveHeldText;
        waveHeldText = "";
      }
      let sanitizedFinalText: string;
      if (waveStreamedText.trim()) {
        sanitizedFinalText = stripRequestCardTags(
          stripAllTimestampFrameLines(waveStreamedText).trim(),
        );
      } else {
        // 没有任何流式产出（非流式规划波、正文整段被净化掉）→ 整串净化后一次放出。
        sanitizedFinalText = stripRequestCardTags(
          stripInternalControlTags(stripMetaSentences(stripInlineThinkBlocks(effectiveFinalText))),
        );
      }
      // 最终正文出口协议残渣闸门（与 chat handler / TurnFinalizer 同一把尺）：
      // 任何漏网的文本工具调用标记都不进气泡、不进历史。
      {
        const knownToolNames = currentKnownToolNames();
        if (detectToolProtocolResidue(sanitizedFinalText, { knownToolNames })) {
          console.warn(
            `[openai-tool-loop] stripped residual tool protocol markup before final delivery ` +
              `(model=${model} wave=${wave})`,
          );
        }
        sanitizedFinalText = sanitizeAssistantVisibleText(sanitizedFinalText, {
          knownToolNames,
        });
      }
      // ── 空收尾补偿（2026-12-19，任务完成性兜底）──
      // 模型本波零产出（空 content / 整段被净化）且本轮已有成功回执时，删除探测
      // 后没有任何机制替它作答；搜索/天气类又按产品口径不做文本投影，会留下空
      // 回复。这里只补一次**不带 schema** 的收尾请求：不是探测复活，不做「够不够」
      // 判断，也不给重试工具的机会。正常路径（有正文）永不触发。
      if (
        !emptyFinalizeUsed &&
        !sanitizedFinalText.trim() &&
        !waveStreamedText.trim() &&
        allToolExecResults.some((r) => r.ok)
      ) {
        emptyFinalizeUsed = true;
        console.info(
          `[plan-execute] wave=${wave} 模型对工具结果零产出 → 补一次无 schema 收尾请求`,
        );
        messages.push({ role: "user", content: EMPTY_FINALIZE_INSTRUCTION });
        continue;
      }
      if (!waveStreamedText.trim() && sanitizedFinalText) {
        onDelta(sanitizedFinalText);
      }
      messages.push({
        role: "assistant",
        content: sanitizedFinalText || null,
      });
      logPrefixCacheStats();
      recordTurnTrace({
        traceId: options?.audit?.traceId, sessionId: options?.audit?.sessionId,
        ts: traceStartTs,
        stage: options?.audit?.stage ?? "main_chat_tools",
        model,
        ...(options?.turnIntent ? { turnIntent: options.turnIntent } : {}),
        ...(options?.turnIntent
          ? { turnEvidenceInjected: options.turnEvidenceInjected === true }
          : {}),
        ...(options?.turnRouteConfidence !== undefined
          ? { routeConfidence: options.turnRouteConfidence }
          : {}),
        visibleTools: registryTools.length,
        deferredActive: toolSearchPrepared.toolSearchActive,
        deferredCount: toolSearchPrepared.deferredToolCount,
        ...(userText ? { query: userText.slice(0, 160) } : {}),
        waves: traceWavesUsed,
        toolCalls: traceToolCalls,
        ...(traceRequestCard ? { requestCard: traceRequestCard } : {}),
        finalTextChars: sanitizedFinalText.length,
        durationMs: Date.now() - traceStartTs,
      });
      return sanitizedFinalText;
    }

    // 把 NormalToolCall[] 物化为 OpenAI SDK 形态（保留 id 兜底 + parsedArgs 预解析）
    const toolCalls: ChatCompletionMessageToolCall[] = materializeOpenAiToolCalls(
      normalizedToolCalls,
      model,
    );

    const assistantWithTools: ChatCompletionMessageParam = {
      role: "assistant",
      content: fullText || null,
      tool_calls: toolCalls,
    };
    // Kimi k2.5 开启 thinking 时，带 tool_calls 的 assistant 须含 reasoning_content；关闭 thinking 时不得携带该字段
    if (!thinkingDisabled) {
      (assistantWithTools as { reasoning_content?: string }).reasoning_content =
        fullReasoning.trim() || " ";
    }
    messages.push(assistantWithTools);

    // 阶段2-3：工具波次的确认语兜底推送（2026-10-11 收紧）。流式波里模型的
    // 确认语已在关闸前经波内直推逐字透出（waveStreamedText 非空 → 跳过）；
    // 这里只承接非流式规划波（planNonStreaming）等整段未直推的场景。推送内容
    // 截为单句确认语（firstAckSentence）——「先回一句话」是展示契约，模型的
    // 多句思考/计划文本不再整段透给前端；完整正文仍按原样进对话上下文。
    if (finishReason === "tool_calls" && normalizedToolCalls.length > 0 && fullText.trim()) {
      const preamble = firstAckSentence(
        normalizeTraditionalToSimplified(
          stripInternalControlTags(stripMetaSentences(stripInlineThinkBlocks(fullText))),
        ).text,
      );
      // 波内已直推过前导话 → 不重复推（同最终收尾的跳过语义）。
      if (preamble && !waveStreamedText.trim()) {
        onDelta(preamble);
      }
    }

    const toolResults: ToolLoopAfterBatchInfo["toolResults"] = [];

    type ToolCallWorkItem = {
      tc: (typeof toolCalls)[number];
      registryToolName: string;
      parsedArgs: Record<string, unknown>;
      /** arguments 非合法 JSON 且修复失败：不执行，回填可恢复错误让模型重发 */
      argsMalformed?: boolean;
      /** 原始 arguments 文本（argsMalformed 时用于错误回执里的片段展示） */
      rawArguments?: string;
    };
    const workItems: ToolCallWorkItem[] = [];
    for (const tc of toolCalls) {
      if (tc.type !== "function") continue;
      const fn = tc.function;
      // 阶段0-3：此前 parse 失败静默吞成 {}——工具拿着空参数「成功执行」返回无关
      // 结果，用户视角即「工具随机抽风」。现在：截断先尽力修复；仍失败标记
      // argsMalformed，执行层短路并回填自愈指引。
      let args: Record<string, unknown> = {};
      let argsMalformed = false;
      const rawArguments = (fn.arguments ?? "").trim();
      if (rawArguments) {
        try {
          args = JSON.parse(rawArguments) as Record<string, unknown>;
        } catch {
          const repaired = tryRepairTruncatedJsonObject(rawArguments);
          if (repaired) {
            console.warn(
              `[openai-tool-loop] ${fn.name} arguments 被截断，最小修复成功（${rawArguments.length} → ${JSON.stringify(repaired).length} 字符）`,
            );
            args = repaired;
          } else {
            argsMalformed = true;
            console.warn(
              `[openai-tool-loop] ${fn.name} arguments JSON 解析失败且无法修复，将回填可恢复错误: ${rawArguments.slice(0, 120)}`,
            );
          }
        }
      }
      const registryToolName = resolveRegistryToolName(fn.name);
      const notifyToolName = registryToolName;
      ctx.onToolExecuteStart?.({
        toolName: notifyToolName,
        input: args,
        assistantPreamble: fullText.trim() || undefined,
        effectiveTool: resolveEffectiveToolName(notifyToolName, args),
      });
      workItems.push({
        tc,
        registryToolName,
        parsedArgs: args,
        ...(argsMalformed ? { argsMalformed: true as const, rawArguments } : {}),
      });
    }
    // 执行压力计数（P0-B）：本波真正要执行的工具调用数，供下一波判断是否软提示
    loopToolCallCount += workItems.length;
    if (workItems.length > 0) wavesWithToolCalls += 1;

    // 无进展闸门（确定性）：签名 = 本波调用（工具名 + 参数键值排序）+ **本波结果指纹**。
    //
    // 为什么必须带结果（2026-12-19 误伤修正）：只比「调用」会把合法轮询判成卡死。
    // agent_browser.wait_for 反复等同一个元素、后台任务状态轮询，参数本来就不变，
    // 但每次拿回的结果在变 = 有进展。签名里并入结果指纹后，「同参但结果变了」
    // 不算无进展，「同参且结果也没变」才计——判据从「看起来重复」收紧为「真的没进展」。
    // 结果指纹在执行后补（见下方 waveOutcomeDigest 汇总），这里只算调用部分。
    // 全部 malformed（不执行）的波不计入——它们不带 registryToolName 执行语义。
    const callableItems = workItems.filter((w) => !w.argsMalformed);
    const waveCallSignature = callableItems.length
      ? callableItems
          .map((w) => {
            const args = (w.parsedArgs ?? {}) as Record<string, unknown>;
            const normalized = Object.keys(args)
              .sort()
              .map((k) => `${k}=${JSON.stringify(args[k] ?? null)}`)
              .join(",");
            // 2026-12-24 语义签名：创建类工具按「归一化目标文本」出签，忽略文案/
            // 日期时间微调，防止改几个字就绕过无进展闸连建多条重复日程。
            const semantic = creationSemanticKey(w.registryToolName, args);
            return semantic
              ? `${w.registryToolName}(creation:${semantic})`
              : `${w.registryToolName}(${normalized})`;
          })
          .sort()
          .join("\u0001")
      : "";
    // 本波每次执行的结果指纹（成功与否 + 压缩后长度 + 首段文本）。只取首段足够
    // 区分「轮询拿到了新状态」与「原地打转」，不引入对结果语义的判断。
    const waveOutcomeDigest: string[] = [];

    const settledResults = await Promise.allSettled(
      workItems.map(async (item) => {
        traceCallStartByCallId.set(item.tc.id, Date.now());
        let targetToolName = item.registryToolName;
        let targetArgs = item.parsedArgs;

        // ── P1-2：延迟工具调度器（2026-12-01）──
        // tool_invoke({name, arguments}) → 改派给目标工具，走同一条执行管线
        // （超时 / 幂等 / 风险分级 / 审计 / 结果压缩），且**不动 tools 数组**。
        // 这样"发现"不再引起前缀分叉，也就不必为了 strict provider 去改数组。
        if (item.registryToolName === TOOL_INVOKE_NAME) {
          let dispatch = resolveInvokeTarget(item.parsedArgs, deferredToolCatalog);
          if (!dispatch.ok) {
            const rawName = typeof item.parsedArgs.name === "string" ? item.parsedArgs.name.trim() : "";
            const visibleName = findVisibleRegistryName(rawName);
            if (visibleName) {
              const entry = { registryName: visibleName };
              dispatch = resolveInvokeTarget(item.parsedArgs, {
                byName: new Map<string, unknown>([[rawName, entry], [visibleName, entry]]),
                byApiName: new Map<string, unknown>(),
                entries: [entry],
              });
            }
          }
          if (dispatch.ok) {
            const stage = options?.audit?.stage ?? "";
            if (stage.startsWith("main_chat") && isHighRiskToolName(dispatch.name)) {
              const result: Record<string, unknown> = {
                error: `工具「${dispatch.name}」涉及资金/下单，需要用户在前台确认后再执行。`,
                errorCode: "TOOL_REQUIRES_CONFIRMATION",
              };
              const compacted = await compactToolOutputForLlm({
                toolName: TOOL_INVOKE_NAME,
                ok: false,
                result,
                preferredMaxChars: 600,
              });
              return {
                exec: { ok: false, result },
                compacted,
                injectFrames: undefined,
                resultForWire: result,
                wireToolName: TOOL_INVOKE_NAME,
                obsHint: "",
              } as const;
            }
            targetToolName = dispatch.name;
            targetArgs = dispatch.args;
            invokedTargetByCallId.set(item.tc.id, dispatch.name);
          } else {
            const result: Record<string, unknown> = { error: dispatch.error, errorCode: "INVALID_TARGET", candidates: dispatch.candidates };
            const compacted = await compactToolOutputForLlm({
              toolName: TOOL_INVOKE_NAME,
              ok: false,
              result,
              preferredMaxChars: 600,
            });
            return {
              exec: { ok: false, result },
              compacted,
              injectFrames: undefined,
              resultForWire: result,
              wireToolName: TOOL_INVOKE_NAME,
              obsHint: "",
            } as const;
          }
        }

        // ── 工具级后台配置（2026-12-05）──
        // chat 面命中长工具（browser_task / 长 code.run）时不内联等，直接把
        // 原始调用交给后台执行，工具结果回执 queued；完成后走任务面既有投递链。
        if (
          !item.argsMalformed &&
          ctx.dispatchBackgroundTool &&
          shouldAutoBackgroundTool(targetToolName, targetArgs, options?.audit?.stage)
        ) {
          const dispatched = ctx.dispatchBackgroundTool({
            toolName: targetToolName,
            args: targetArgs,
          });
          if (dispatched?.taskId) {
            const result: Record<string, unknown> = {
              ok: true,
              taskId: dispatched.taskId,
              status: "queued",
              note: "已转后台执行，完成后会单独汇报；不要在本轮等待或重复调用。",
            };
            const compacted = await compactToolOutputForLlm({
              toolName: targetToolName,
              ok: true,
              result,
              preferredMaxChars: 600,
            });
            return {
              exec: { ok: true, result },
              compacted,
              injectFrames: undefined,
              resultForWire: result,
              wireToolName: targetToolName,
              obsHint: "",
            } as const;
          }
        }

        if (isToolSearchBridgeName(item.registryToolName)) {
          // 同参数轮内只真查一次：桥分支不经过下方普通工具去重。
          const bridgeKey = `bridge::${item.registryToolName}::${stableArgsKey(item.parsedArgs)}`;
          const inflightBridge = turnDedupeCache.get(bridgeKey) as
            | Promise<Awaited<ReturnType<typeof executeBridgeWithTimeout>>>
            | undefined;
          const bridge = await (inflightBridge ??
            (() => {
              const p = executeBridgeWithTimeout(
                item.registryToolName,
                item.parsedArgs,
                deferredToolCatalog,
                toResidentToolIndex(stableApiTools, resolveRegistryToolName),
                toolSearchRun,
              );
              // ToolSearchBridgeResult 运行时含 {ok, result} 超集，可安全复用去重缓存
              turnDedupeCache.set(bridgeKey, p as unknown as Promise<ToolExecOutcome>);
              return p;
            })());
          if (bridge.kind === "search" || bridge.kind === "describe" || bridge.kind === "discover") {
            if (bridge.ok) {
              // L3 观测：把本轮检索结果面出现过的工具名记入 surfaced 集，
              // 供 acquisition 区分「先检索再调用」与「未检索直呼」（幻觉转正）。
              for (const key of ["matches", "tools", "results"]) {
                const arr = (bridge.result as Record<string, unknown>)[key];
                if (!Array.isArray(arr)) continue;
                for (const item of arr) {
                  const raw = (item as { name?: unknown } | null)?.name;
                  if (typeof raw === "string" && raw) {
                    bridgeSurfacedNames.add(raw);
                    bridgeSurfacedNames.add(raw.replace(/\./g, "_"));
                  }
                }
              }
              // discover 契约落地：本次真正下发了 schema 的工具，立刻转正进可见集，
              // 否则「加载 schema → 下一波按名调用」在严格 provider 上根本走不通。
              const bridgeResult = bridge.result as Record<string, unknown>;
              if (bridge.kind === "describe") {
                const rawName = bridgeResult.name;
                if (typeof rawName === "string" && rawName) {
                  promoteDiscoveredTool(rawName);
                }
              } else if (bridgeResult.mode === "describe") {
                // tool_discover({ name }) 的载荷：schema 挂在 result.tool 下。
                const detail = bridgeResult.tool as { name?: unknown } | null | undefined;
                if (typeof detail?.name === "string" && detail.name) {
                  promoteDiscoveredTool(detail.name);
                }
              } else {
                const matches = bridgeResult.matches;
                if (Array.isArray(matches)) {
                  for (const m of matches) {
                    if (!m || typeof m !== "object") continue;
                    const rec = m as { name?: unknown; parameters?: unknown };
                    // 只有附了完整参数 schema 的才代表「已加载」，其余仍留延迟目录。
                    if (rec.parameters === undefined) continue;
                    if (typeof rec.name === "string" && rec.name) {
                      promoteDiscoveredTool(rec.name);
                    }
                  }
                }
              }
            }
            const compacted = await compactToolOutputForLlm({
              toolName: item.registryToolName,
              ok: bridge.ok,
              result: bridge.result,
              preferredMaxChars: budgetForTool(item.registryToolName),
              stripKeys: getToolResultStripKeys(item.registryToolName),
            });
            return {
              exec: { ok: bridge.ok, result: bridge.result },
              compacted,
              injectFrames: undefined,
              resultForWire: bridge.result,
              wireToolName: item.registryToolName,
              obsHint: "",
            } as const;
          }
        }

        // 阶段0-3：arguments 非法且修复失败 → 不执行，回填自愈指引（模型看到后重发调用）
        if (item.argsMalformed) {
          const malformed = buildArgsMalformedResult(targetToolName, item.rawArguments ?? "");
          const compacted = await compactToolOutputForLlm({
            toolName: targetToolName,
            ok: false,
            result: malformed.result,
            preferredMaxChars: 800,
          });
          return {
            exec: malformed,
            compacted,
            injectFrames: undefined,
            resultForWire: malformed.result,
            wireToolName: targetToolName,
            obsHint: "",
          } as const;
        }

        // ObservationPack（SoL-Pi 借鉴）：obs_recall 在循环层直接服务——纯内存切片，
        // 不进 ToolRegistry、不走超时竞速/确定性重试管线（与 tool_discover 桥接同类）。
        if (targetToolName === OBS_RECALL_TOOL_NAME) {
          // WP1.1：带 query 时先取语义向量（端点未配置/失败返回 null → 纯词面打分）
          let recallArgs: Record<string, unknown> = targetArgs;
          const recallQuery = typeof targetArgs?.query === "string" ? targetArgs.query.trim() : "";
          if (recallQuery) {
            try {
              const queryVector = await embedObsQuery(recallQuery);
              if (queryVector) recallArgs = { ...targetArgs, queryVector };
            } catch {
              /* 语义增强失败静默，词面打分兜底 */
            }
          }
          const recall = obsPack.recall(recallArgs);
          const exec: ToolExecOutcome = recall.ok
            ? { ok: true, result: recall.result }
            : { ok: false, result: { error: recall.error, errorCode: UnifiedErrorCode.ToolArgsMalformed } };
          const recallContent = JSON.stringify(exec.result);
          return {
            exec,
            compacted: {
              content: recallContent,
              rawBytes: recallContent.length,
              compactBytes: recallContent.length,
              compacted: false,
            },
            injectFrames: undefined,
            resultForWire: exec.result,
            wireToolName: OBS_RECALL_TOOL_NAME,
            obsHint: "",
          } as const;
        }

        // 创建类写操作同轮语义去重（在执行真正落库之前拦截）：
        // 语义目标（归一化标题/文本，忽略日期时间与标点微调）相同且本轮已成功创建过的，
        // 直接回放第一次成功结果（带 duplicateOfPreviousCall 标记），不重复执行。
        const creationKey = creationSemanticKey(targetToolName, targetArgs);
        if (creationKey) {
          const duplicated = creationDedupe.lookup(creationKey);
          if (duplicated) {
            console.warn(
              `[openai-tool-loop] 同轮重复创建拦截：${targetToolName} 语义目标已创建过，幂等回放首次结果（不重复落库）`,
            );
            const compacted = await compactToolOutputForLlm({
              toolName: targetToolName,
              ok: true,
              result: duplicated,
              preferredMaxChars: 600,
            });
            return {
              exec: { ok: true, result: duplicated },
              compacted,
              injectFrames: undefined,
              resultForWire: duplicated,
              wireToolName: targetToolName,
              obsHint: "",
            } as const;
          }
        }

        const TOOL_TIMEOUT_MS = resolveToolExecutionTimeoutMs(targetToolName);
        // 供可见面容量治理：本轮真正调用过的工具不参与淘汰。
        calledThisTurn.add(targetToolName);
        calledThisTurn.add(targetToolName.replace(/\./g, "_"));

        let exec: ToolExecOutcome;

        // 单次执行尝试：重型工具经并发限制器（code.run / voice.* 等），
        // 限流等待不占超时预算：只有 acquire 成功后才开始 Promise.race 计时。
        // 阶段0-1 修复：超时 timer 落定即清（此前每次调用泄漏一个 timer，输掉 race 的
        // promise 在工具结束后 reject 变成 unhandled rejection）；超时后底层工具仍在跑，
        // 信号量已随 race 落定而释放 → 登记残留守卫，同工具的后续调用先等它落定再进
        // 限制器，修复 browser. 单飞域的互斥破坏。
        // 2026-09-19 增强：超时落定同时 abort 单次调用信号并透传给 handler——
        // 子进程/HTTP 类工具可提前退出，不再"不等待但继续占着真实设备"。
        const attemptExec = async (): Promise<ToolExecOutcome> => {
          await awaitOverrunGuardIfAny(targetToolName);
          return executeWithToolLimit(targetToolName, async () => {
            const callAbort = new AbortController();
            // 击杀自证起点（2026-10-12）：真实耗时由守护在后台落定时上报
            const attemptStartedAt = Date.now();
            const toolPromise = ctx.executeTool(targetToolName, targetArgs, { signal: callAbort.signal });
            let timer: ReturnType<typeof setTimeout> | undefined;
            try {
              return await Promise.race([
                toolPromise,
                new Promise<never>((_, reject) => {
                  timer = setTimeout(() => {
                    callAbort.abort(new ToolExecutionTimeoutError(targetToolName, TOOL_TIMEOUT_MS));
                    // 击杀瞬间只能知道「撑满预算」；是不是「预算不够」要等越界任务落定
                    // （见 registerOverrunGuard 的落定日志）。这条 warn 保证击杀不再静默。
                    console.warn(
                      `[tool-budget] 击杀 tool=${targetToolName} 预算=${TOOL_TIMEOUT_MS}ms（越界任务转后台收尾，真实耗时见同工具落定日志）`,
                    );
                    registerOverrunGuard(targetToolName, toolPromise, attemptStartedAt, TOOL_TIMEOUT_MS);
                    reject(new ToolExecutionTimeoutError(targetToolName, TOOL_TIMEOUT_MS));
                  }, TOOL_TIMEOUT_MS);
                }),
              ]);
            } finally {
              if (timer) clearTimeout(timer);
            }
          });
        };

        // 完整执行流程（超时兜底 + 非超时失败确定性重试 1 次），作为共享 Promise 的载荷：
        // 同一波内并发的相同工具调用复用同一次执行，不再各自真实执行。
        const runExecWithRetry = async (): Promise<ToolExecOutcome> => {
          // 执行守卫（2026-10-19 handoff）：可见集已裁掉外部动作族，这里兜住
          // 「模型凭记忆直呼工具名」与 tool_call 桥按名转正两条侧门——
          // 等待用户操作期间，外部动作**一次真执行都不允许发生**（防重复下单）。
          if (isHandoffBlockedTool(targetToolName)) {
            return {
              ok: false,
              result: {
                error:
                  `【已收起】当前有一步在等用户自己操作（${handoffBlocking?.handoff?.instruction ?? ""}），` +
                  "外部动作类工具本轮不允许执行——不要替用户下单/支付/发送。用户回执后系统会继续；" +
                  "用户不做了就把该步置 skipped。",
                errorCode: UnifiedErrorCode.ToolDenied,
                toolName: targetToolName,
              },
            };
          }
          let exec: ToolExecOutcome;
          try {
            exec = await attemptExec();
          } catch (err) {
            if (isToolExecutionTimeoutError(err)) {
              // 真超时：时间预算已烧完，重试只会让前端再等一倍时间 → 不重试
              console.error(`[工具超时] ${targetToolName}: ${err.message}（残留执行已登记守卫）`);
              exec = {
                ok: false,
                result: {
                  error: `工具执行超时，请稍后重试。(${TOOL_TIMEOUT_MS}ms)`,
                  timeout: true,
                  errorCode: UnifiedErrorCode.ToolTimeout,
                  toolName: targetToolName
                }
              };
            } else {
              // 阶段0-2 修复：此前任何异常都被谎报为 timeout:true 且跳过重试；现在
              // 如实透传错误（ToolRegistry 内部已把 handler 异常转 {ok:false}，能走到
              // 这里的是 BodyGateway 等未包装路径的真实故障），交给下方确定性重试。
              const message = err instanceof Error ? err.message : String(err);
              console.error(`[工具执行异常] ${targetToolName}:`, message);
              exec = {
                ok: false,
                result: {
                  error: message,
                  errorCode: UnifiedErrorCode.ToolExecutionFailed,
                  toolName: targetToolName
                }
              };
            }
          }
          // 失败确定性重试：非超时失败（瞬时故障/网络抖动）自动重试至多 2 次，
          // 第二次带指数退避（500ms）——上游限流/瞬断在 500ms 窗口内恢复的概率
          // 显著高于立即重打；超时已烧完整个时间预算，不重试。
          const isTimeoutFailure =
            (exec.result as Record<string, unknown> | undefined)?.timeout === true;
          // 工具名未知是确定性失败（重试 N 次还是未知）：不进重试循环，走下方
          // 「错误即检索」回填候选。防模型幻觉一个名字就白烧 500ms 退避。
          const isUnknownToolFailure =
            (exec.result as Record<string, unknown> | undefined)?.errorCode ===
            UnifiedErrorCode.ToolUnknown;
          // 确定性参数/业务校验/路径不存在失败（tryDelegated 已附精确 paramSpec 或工具返回明确业务校验错）：
          // 原样盲重试 100% 同样失败（还会白等退避并重复建专家工单），直接交模型补参或如实告知
          const failResult = exec.result as Record<string, unknown> | undefined;
          const failMsg = typeof failResult?.error === "string" ? failResult.error : typeof failResult?.digest === "string" ? failResult.digest : "";
          const isParamMissingFailure =
            failResult?.needsParams === true ||
            /至少写\s*1\s*个步骤|缺少必填参数|ENOENT|no such file/i.test(failMsg);
          if (!exec.ok && !isTimeoutFailure && !isUnknownToolFailure && !isParamMissingFailure) {
            const retryDelaysMs = [0, 500];
            for (let attempt = 0; attempt < retryDelaysMs.length; attempt++) {
              const delay = retryDelaysMs[attempt];
              if (delay > 0) {
                await new Promise((r) => setTimeout(r, delay));
              }
              if (attempt > 0) {
                console.warn(
                  `[plan-execute] ${targetToolName} 第${attempt + 1}次重试（退避 ${delay}ms）: ` +
                    JSON.stringify(exec.result).slice(0, 200),
                );
              } else {
                console.warn(
                  `[plan-execute] ${targetToolName} 首次执行失败，确定性重试: ` +
                    JSON.stringify(exec.result).slice(0, 200),
                );
              }
              try {
                const retried = await attemptExec();
                exec = retried;
                if (retried.ok || classifyToolOutcome(false, retried.result) === "timeout") break;
              } catch (error) {
                const timedOut = isToolExecutionTimeoutError(error);
                exec = { ok: false, result: {
                  error: error instanceof Error ? error.message : String(error),
                  ...(timedOut ? { timeout: true, errorCode: "TOOL_TIMEOUT" } : { errorCode: "TOOL_EXECUTION_FAILED" }),
                } };
                if (timedOut) break;
              }
            }
          }
          // 错误即检索（2026-10-09 L3）：模型直呼了不存在的工具名——不让它停在
          // 「未知工具」死胡同里盲试或手写答案，错误回执直接携带 BM25 top-3
          // 候选名 + 指引。弱模型只需会读错误消息即可自愈（错误消息即检索结果）。
          if (isUnknownToolFailure && isToolRecallEnabled()) {
            const candidates = topToolMatchesForQuery(
              targetToolName.replace(/[_.]/g, " "),
              recallCorpus,
              3,
              visibleAtStart,
              // 幻觉名候选跳过绝对闸：名字 token 命中即证据（描述先验对英文名无重叠）
              { minScore: 0 },
            ).map((m) => m.name);
            if (candidates.length > 0) {
              exec = {
                ok: false,
                result: {
                  ...exec.result,
                  suggestions: candidates,
                  hint:
                    `工具「${targetToolName}」不存在。最接近的可用工具：${candidates.join("、")}。` +
                    `若其中之一匹配需求：先用 tool_discover 查看它的参数 schema，再正确调用；` +
                    `若都不匹配，请如实告知用户不要编造。`,
                },
              };
              console.info(
                `[openai-tool-loop] 未知名工具 ${targetToolName} → 错误即检索候选 [${candidates.join(", ")}]`,
              );
            }
          }
          return exec;
        };

        // 轮内去重缓存：同工具+同参数 → 共享同一次执行（含确定性重试）。
        // 替代旧 ReAct 循环的"重复搜索制动"——波次有界 + 去重，从源头消除重复执行。
        const dedupeKey = `${targetToolName}::${stableArgsKey(targetArgs)}`;

        const inflight = turnDedupeCache.get(dedupeKey);
        if (inflight) {
          // 命中（进行中或已成功落定）：直接复用同一次执行的结果
          exec = await inflight;
        } else {
          const shared = runExecWithRetry().then((settled) => {
            // 失败结果不驻留缓存：本轮后续 replan 波次仍可重新执行；
            // 同波内已在等待的并发调用持有同一 Promise 引用，不受删除影响。
            if (!settled.ok) turnDedupeCache.delete(dedupeKey);
            return settled;
          });
          turnDedupeCache.set(dedupeKey, shared);
          exec = await shared;
        }
        
        let injectFrames: VisionFrame[] | undefined;
        let resultForWire: Record<string, unknown>;
        const delegatedModelResult =
          exec.result && typeof exec.result === "object"
            ? (exec.result as Record<string, unknown>)[DELEGATION_MODEL_RESULT_KEY]
            : undefined;
        if (delegatedModelResult && typeof delegatedModelResult === "object") {
          // 委派结果双通道：LLM 只吃精简 envelope；onToolExecuted/allToolExecResults（卡片等）拿完整原始字段
          resultForWire = { ...(delegatedModelResult as Record<string, unknown>) };
        } else if (
          exec.ok &&
          exec.result &&
          Array.isArray((exec.result as Record<string, unknown>)[TOOL_RESULT_VISION_INJECT_KEY])
        ) {
          injectFrames = (exec.result as Record<string, unknown>)[TOOL_RESULT_VISION_INJECT_KEY] as VisionFrame[];
          resultForWire = { ...(exec.result as Record<string, unknown>) };
          delete resultForWire[TOOL_RESULT_VISION_INJECT_KEY];
        } else {
          resultForWire = exec.result;
        }
        if (creationKey && exec.ok && isSuccessfulCreationResult(resultForWire)) {
          creationDedupe.recordSuccess(creationKey, resultForWire);
        }
        // 自动检测工具结果中的图片(imageBase64)。
        // 视觉模型 → 转成多模态 image_url 注入;非视觉模型 → 注明图片未解析（PaddleOCR 已移除）。
        if (
          exec.ok &&
          resultForWire &&
          typeof (resultForWire as Record<string, unknown>).imageBase64 === "string"
        ) {
          const rw = resultForWire as Record<string, unknown>;
          const b64 = rw.imageBase64 as string;
          const mime = typeof rw.mimeType === "string" ? rw.mimeType : "image/png";
          // 视觉分流（2026-12-13）：优先 options.supportsVision（provider 层给出，
          // BYOK 为绑定实测能力位），未传时回落模型名白名单。两个注入点同判据。
          if (options?.supportsVision ?? modelSupportsVision(model)) {
            // 视觉模型:注入 image_url 让 LLM 直接看图
            const frame: VisionFrame = {
              sourceKind: "agent_attachment",
              sourceId: targetToolName,
              mimeType: mime,
              dataBase64: b64,
            };
            injectFrames = injectFrames ? [...injectFrames, frame] : [frame];
          } else {
            // 非视觉模型:明确告知图片未解析,避免模型误以为自己看过图
            (rw as Record<string, unknown>).imageNote =
              "（图片未解析：当前模型不支持视觉输入，无法读取图片内容）";
          }
          // 移除 base64 数据,避免压缩后以文本形式重复注入
          resultForWire = { ...rw };
          delete resultForWire.imageBase64;
        }
        const compacted = await compactToolOutputForLlm({
          toolName: targetToolName,
          ok: exec.ok,
          result: exec.ok ? resultForWire : { error: exec.result.error ?? exec.result },
          preferredMaxChars: budgetForTool(targetToolName),
          stripKeys: getToolResultStripKeys(targetToolName),
        });
        // ObservationPack（SoL-Pi 借鉴）：压缩确实省了大量字符时归档完整原文为
        // obs_N 句柄，并在 tool 消息尾部附读回提示——模型需要细节时按句柄分页
        // 读回，不必重新执行原工具。
        let archivedObs: ArchivedObservation | null = null;
        if (exec.ok) {
          archivedObs = archiveIfWorthwhile(
            obsPack,
            targetToolName,
            item.tc.id,
            compacted.rawText,
            compacted.content,
          );
        }
        // WP0 压缩遥测：记每工具压缩前/后规模（analyze-token-audit.mjs 按工具聚合节省率）。
        try {
          recordToolCompactionByChars({
            toolName: targetToolName,
            sessionId: options?.audit?.sessionId,
            rawChars: compacted.rawBytes,
            compactChars: compacted.compactBytes,
          });
        } catch {
          /* 遥测失败静默 */
        }
        return {
          exec,
          compacted,
          injectFrames,
          resultForWire,
          wireToolName: targetToolName,
          obsHint: archivedObs ? "\n" + buildObservationRecallHint(archivedObs) : "",
        } as const;
      }),
    );

    // 2026-09-05：escalate 哨兵短路已删除——升级/重放机制退役。
    // 2026-11-08：出口自检/出口对账闸整体删除（已流式即定稿）。

    // 本波最后一条成功工具消息的下标：充分性提示只追加一次。
    // 此前每条成功消息都重复追加同一段提示（5 个并行工具 = 5 份相同文本）。
    let lastOkToolIndex = -1;
    for (let i = 0; i < settledResults.length; i++) {
      const s = settledResults[i];
      if (s.status === "fulfilled" && s.value.exec.ok) lastOkToolIndex = i;
    }

    for (let i = 0; i < workItems.length; i++) {
      const item = workItems[i];
      const settled = settledResults[i];
      const exec = settled.status === "fulfilled" ? settled.value.exec : { ok: false, result: { error: settled.reason instanceof Error ? settled.reason.message : String(settled.reason) } };
      const compacted = settled.status === "fulfilled" ? settled.value.compacted : { content: JSON.stringify(exec.result), rawBytes: 0, compactBytes: 0, compacted: false };
      const injectFrames = settled.status === "fulfilled" ? settled.value.injectFrames : undefined;
      const wireToolName =
        settled.status === "fulfilled" ? settled.value.wireToolName : item.registryToolName;

      toolResults.push({ name: wireToolName, ok: exec.ok });
      // 结果指纹（无进展判定的后半段）：同参调用若拿回不同结果，说明是合法轮询
      // （等待元素出现 / 后台任务状态推进），不计为无进展。
      waveOutcomeDigest.push(
        `${exec.ok ? "ok" : "err"}:${compacted.content.length}:${compacted.content.slice(0, 120)}`,
      );
      // 台账只记「工具(action) → 一句结论」；同名同结论去重，避免并扇出重复占位。
      {
        const ledgerTarget = invokedTargetByCallId.get(item.tc.id) ?? wireToolName;
        const ledgerAction =
          typeof item.parsedArgs?.action === "string" ? String(item.parsedArgs.action) : "";
        const ledgerBrief = briefToolOutcome(exec.result, exec.ok);
        const ledgerEntry = `${ledgerTarget}${ledgerAction ? `(${ledgerAction})` : ""} ${
          exec.ok ? "→" : "✗"
        }${ledgerBrief ? ` ${ledgerBrief}` : ""}`;
        if (!turnLedgerSeen.has(ledgerEntry)) {
          turnLedgerSeen.add(ledgerEntry);
          turnLedger.push(ledgerEntry);
        }
      }
      const callStart = traceCallStartByCallId.get(item.tc.id);
      // 参数级失败观测（2026-10-10 L3 盲区）：args 非法 JSON / schema 校验不过
      // 单独标注——名字纠错（错误即检索）管不到参数错，重灾区工具靠此定位。
      const paramError =
        !exec.ok &&
        (() => {
          const code = classifyToolFailure(exec.result);
          return (
            code === UnifiedErrorCode.ToolArgsMalformed || code === UnifiedErrorCode.ValidationError
          );
        })();
      const callElapsed = callStart ? Date.now() - callStart : 0;
      if (!isToolSearchBridgeName(wireToolName) && !SUPPORT_PLUMBING_TOOLS.has(wireToolName)) {
        // tool_invoke 的实际执行对象是目标工具：反馈/历史分要记在目标工具上，
        // 否则调度器会吸走所有评分，"哪个工具真好用"就学不到了。
        const observedName = invokedTargetByCallId.get(item.tc.id) ?? wireToolName;
        recordToolSearchExecution(toolSearchRun, deferredToolCatalog, observedName, {
          callId: item.tc.id, ok: exec.ok && exec.result.ok !== false, latencyMs: callElapsed,
          infrastructureFailure: classifyToolOutcome(exec.ok, exec.result) === "timeout" || exec.result.retryable === true || exec.result.errorCode === "TOOL_UNAVAILABLE",
        });
      }
      const callBudgetMs = resolveToolExecutionTimeoutMs(wireToolName);
      traceToolCalls.push({
        name: wireToolName,
        ok: exec.ok,
        ms: callElapsed,
        budgetMs: callBudgetMs,
        outcome: classifyToolOutcome(exec.ok, exec.result),
        timedOut: classifyToolOutcome(exec.ok, exec.result) === "timeout",
        viaRequestCard: requestCardLoadedNames.has(wireToolName),
        ...(paramError ? { paramError: true } : {}),
        // tool_invoke 的执行对象是目标工具：观测口径按"经发现调用"记 deferred，
        // 不能落到 hallucination_promoted（否则调度器会把幻觉率指标整体污染）。
        acquisition: invokedTargetByCallId.has(item.tc.id)
          ? "deferred"
          : isToolFaceMetaName(wireToolName)
            ? "bridge"
            : visibleAtStart.has(wireToolName)
              ? "visible"
              : bridgeSurfacedNames.has(wireToolName) || requestCardLoadedNames.has(wireToolName)
                ? "deferred"
                : // 未检索/未转正就直呼的不可见名：registry 放行执行（L3 转正语义），
                  // 单独标注供「幻觉转正率」观测与晋升闭环对账。
                  "hallucination_promoted",
      });
      const resultForUiValue = extractUiToolResult(exec.result);
      ctx.onToolExecuted?.({
        toolName: wireToolName,
        input: item.parsedArgs,
        ok: exec.ok,
        result: resultForUiValue,
        effectiveTool: resolveEffectiveToolName(wireToolName, item.parsedArgs),
      });
      // 累积工具结果供 summary 调用做策略评估（input 供升级继承记录关键入参）。
      // 上下文管线支撑工具（obs_recall）只回读历史归档，不产生新数据，不参与评估，
      // 也不计入出口自检的「尝试过实质工具」判定（见 SUPPORT_PLUMBING_TOOLS）。
      if (!SUPPORT_PLUMBING_TOOLS.has(wireToolName)) {
        allToolExecResults.push({
          // 同确定性预执行：统一记真实执行器名，策略评估与纯图轮判定才认得出
          // web_search(action=images) 就是 search_images。
          toolName: resolveEffectiveToolName(wireToolName, item.parsedArgs),
          ok: exec.ok,
          input: item.parsedArgs,
          result: resultForUiValue,
        });
      }
      const toolContent = compacted.content;
      // 非视觉模型收到含图工具结果时,附"图片未解析"说明,让 LLM 明确自己看不到画面
      const imageNote = settled.status === "fulfilled"
        ? (settled.value.resultForWire as Record<string, unknown>)?.imageNote
        : undefined;
      const fullToolContent = typeof imageNote === "string" && imageNote.trim()
        ? `${toolContent}\n\n${imageNote}`
        : toolContent;
      // 不可信内容围栏（2026-09-19 P1-1）：外部数据进消息流前统一隔离，
      // 命中注入模式附加警示；元工具/系统回读结果跳过。
      const fencedToolContent = shouldFenceToolContent(wireToolName)
        ? fenceUntrustedToolContent(wireToolName, fullToolContent)
        : fullToolContent;
      const emptyPhoto =
        wireToolName === "search_images" && searchImagesItemCount(exec.result) === 0;
      // 对成功的工具结果追加信息充分性提示，减少 LLM 不必要的二次调用。
      // 只追加在本波最后一条成功消息上（内容与具体工具无关，逐条重复纯烧 token）。
      // 关键洞察：LLM 重复调用工具的根因是不确定结果是否足够回答。
      // 明确告诉 LLM「结果已完整」，让它直接回答而非重复调用。
      // 零结果图搜轮除外：「结果已完整」会盖掉换词重试的余地，改挂 MEDIA_EMPTY_HINT。
      const sufficiencyHint =
        exec.ok && i === lastOkToolIndex && !BOOKKEEPING_TOOL_NAMES.has(wireToolName) && !emptyPhoto
          ? buildToolSufficiencyHint(wireToolName, fullToolContent)
          : "";
      // 对失败的工具结果追加强约束 reminder，防止 LLM 忽略 error 字段后对用户撒谎。
      // 关键场景：工具调用返回 ok=false → LLM 必须如实承认失败。
      const failureReminder = !exec.ok
        ? buildToolFailureReminder(
            resolveEffectiveToolName(wireToolName, item.parsedArgs),
            fullToolContent,
          )
        : "";
      // 照片轮回复方式提示：search_images 真出了图才挂；零结果改挂如实说明提示。
      const photoReplyHint =
        exec.ok && wireToolName === "search_images" && !emptyPhoto ? PHOTO_REPLY_HINT : "";
      const emptyMediaHint = emptyPhoto ? MEDIA_EMPTY_HINT : "";
      // ObservationPack：压缩点归档成功时附读回提示（排在最前，紧贴被压缩的结果原文）。
      const obsHint = settled.status === "fulfilled" ? settled.value.obsHint : "";
      const appendedHints = [obsHint, sufficiencyHint, failureReminder, photoReplyHint, emptyMediaHint]
        .filter(Boolean)
        .join("\n");
      messages.push({
        role: "tool",
        tool_call_id: item.tc.id,
        content: appendedHints
          ? `${fencedToolContent}\n${appendedHints}`
          : fencedToolContent,
      });
      if (injectFrames?.length) {
        const frameHint = `（以下为 ${wireToolName} 返回的图像；请根据画面内容继续完成任务。）`;
        messages.push({
          role: "user",
          content: openAiUserContentFromTurn({
            text: frameHint,
            visionFrames: injectFrames,
          }),
        });
      }
    }

    // ── 无进展判定（执行后，调用 + 结果一起比）──
    // 两者都完全一致才计为「无进展」；任一变化（换了参数、换了工具、结果变了）
    // 都说明这一波推进了，streak 归零。
    if (!waveCallSignature) {
      noProgressStreak = 0;
      lastWaveSignature = "";
    } else {
      const fullSignature = `${waveCallSignature}\u0002${[...waveOutcomeDigest].sort().join("\u0001")}`;
      if (fullSignature === lastWaveSignature) {
        noProgressStreak += 1;
      } else {
        noProgressStreak = 0;
        lastWaveSignature = fullSignature;
      }
    }

    options?.onAfterToolBatch?.({
      roundIndex: wave,
      assistantText: fullText,
      toolResults,
    });

    // ── 真子专家终态收尾（2026-12-24 第四轮，通用能力撤下）──
    // 本波全部回执都是「真子专家 LLM 大脑产出的终态结论」（envelope.llmCalls>0，
    // 由 tryDelegated 透传）时：子专家已完成多步执行并整理出结构化结论，主 Agent
    // 不需要再带着全量工具 schema 做重型 replan。下一波撤下工具 schema，只留结论
    // 让模型自然成稿——这是与具体工具无关的能力层收尾机制，失败/非终态不触发。
    if (!specialistFinalizeUsed && !emptyFinalizeUsed) {
      const waveResults = allToolExecResults.slice(waveExecStart);
      const allSpecialistFinal =
        waveResults.length > 0 &&
        waveResults.every((r) => {
          if (!r.ok) return false;
          const d = (r.result as { delegation?: Record<string, unknown> }).delegation;
          if (!d || typeof d.specialistLlmCalls !== "number" || d.specialistLlmCalls <= 0) return false;
          return d.status === "completed" || d.status === "partial";
        });
      if (allSpecialistFinal) {
        specialistFinalizeUsed = true;
        messages.push({ role: "user", content: SPECIALIST_FINALIZE_INSTRUCTION });
        console.info(
          `[plan-execute] wave=${wave} 真子专家终态回执 ${waveResults.length} 条 → 收尾波撤下工具 schema（省 ${JSON.stringify(stableApiTools ?? []).length} 字符 schema 重发）`,
        );
        continue;
      }
    }

    // ── 终态回执短路（2026-12-19 工程调优）──
    // 回执声明 terminal=true = 「这份回执本身就是给用户的最终交付物」（典型：
    // travel.plan-itinerary 的 ai-search 成稿，解析→精简→润色→渲染全在工具内完成）。
    // 这类回执再做充分性探测/带 schema 的 replan/汇总，模型只会回读旧内容再生成
    // 一版正文、最终被上层成稿直出覆盖丢弃（实测 3 次探测 + 2 次 replan ≈5.6s，纯浪费）。
    // 直接收尾：不发起探测、不进 replan，把回执正文作为本轮定稿返回；上层照旧按回执
    // 直出成稿（单泡、stream_reset 逻辑不变）。
    const terminalExec = allToolExecResults.find((r) => {
      const res = r.result as Record<string, unknown> | undefined;
      return r.ok && res?.terminal === true;
    });
    if (terminalExec) {
      const receipt = terminalExec.result as Record<string, unknown>;
      const terminalText =
        typeof receipt.markdown === "string" && receipt.markdown.trim()
          ? receipt.markdown.trim()
          : lastAssistantText.trim();
      console.info(
        `[plan-execute] wave=${wave} ${terminalExec.toolName} 为终态回执 → 跳过充分性探测与 replan，直接收尾（正文 ${terminalText.length} 字）`,
      );
      logPrefixCacheStats();
      recordTurnTrace({
        traceId: options?.audit?.traceId, sessionId: options?.audit?.sessionId,
        ts: traceStartTs,
        stage: options?.audit?.stage ?? "main_chat_tools",
        model,
        ...(options?.turnIntent ? { turnIntent: options.turnIntent } : {}),
        ...(options?.turnIntent
          ? { turnEvidenceInjected: options.turnEvidenceInjected === true }
          : {}),
        ...(options?.turnRouteConfidence !== undefined
          ? { routeConfidence: options.turnRouteConfidence }
          : {}),
        visibleTools: registryTools.length,
        deferredActive: toolSearchPrepared.toolSearchActive,
        deferredCount: toolSearchPrepared.deferredToolCount,
        waves: traceWavesUsed,
        toolCalls: traceToolCalls,
        ...(traceRequestCard ? { requestCard: traceRequestCard } : {}),
        finalTextChars: terminalText.length,
        durationMs: Date.now() - traceStartTs,
      });
      return stripAllTimestampFrameLines(terminalText);
    }

    // ── 波次终止决策 ──
    // 无进展闸门（确定性）：连续三波「同工具 + 同参数 + **同结果**」→ 模型确实在
    // 原地打转（结果没变说明不是轮询等待），强制收尾。阈值放在 3 而不是 2：
    // 第 2 波只在请求里注入[重复调用]预警让模型自救，第 3 波仍无变化才切断——
    // 留一次自我纠正机会，避免把「换个说法还在等」的合法场景误杀。
    // 只判「是否真的重复」，不判「答案够不够」。
    if (noProgressStreak >= 3) {
      // 切断前先补一次收尾：模型原地打转且整轮没有正文，但已有成功回执时，
      // 让它在**不带工具**的请求里把已有结果讲清楚（只补一次）。这不是放开
      // 重试——该请求已撤下工具 schema，它无法继续调工具；补完仍空才如实收尾。
      if (
        !emptyFinalizeUsed &&
        !lastAssistantText.trim() &&
        allToolExecResults.some((r) => r.ok) &&
        wave + 1 < waveBudget()
      ) {
        emptyFinalizeUsed = true;
        console.info(
          `[plan-execute] wave=${wave} 无进展切断前补一次无 schema 收尾请求（成功回执 ${allToolExecResults.filter((r) => r.ok).length} 条）`,
        );
        messages.push({ role: "user", content: EMPTY_FINALIZE_INSTRUCTION });
        continue;
      }
      console.info(
        `[plan-execute] wave=${wave} 连续 ${noProgressStreak + 1} 波同工具同参（无进展），强制收尾`,
      );
      break;
    }
    // 正常出口在上一段的「模型不再发 tool_calls」分支；这里只处理显式上限
    // （测试/内部原子编排传了 maxRounds）耗尽的情形。无上限时 waveBudget()
    // 是 Infinity，本段恒不触发——不存在任何"跑够几轮就砍"的业务闸。
    const wavesRemaining =
      wave + 1 < waveBudget() ||
      (toolResults.length > 0 && !lastAssistantText.trim() && narrationGraceWaves === 0);
    if (!wavesRemaining) {
      // 显式上限耗尽仍有未收尾的工具链 → 直接结束（失败信息已在 tool 消息中）
      break;
    }
    if (waveLimit !== undefined && wave + 1 >= waveLimit && narrationGraceWaves === 0) {
      narrationGraceWaves = 1;
      console.info(
        `[plan-execute] wave=${wave} 显式上限耗尽但本波执行了工具且尚无正文 → 保留一次收尾叙述波`,
      );
    }

    // ── 语音条即回复（保留）──
    // 本波工具全是语音投递且都成功 → 直接收尾：`工具结果已返回，直接回答用户的
    // 问题` 这句汇总指令会逼模型把语音内容再以文字复述一遍。
    // 已有正文（过程话）原样带回，没有就空文本收尾。
    const onlyVoiceDelivery =
      toolResults.length > 0 &&
      toolResults.every((r) => r.ok && isVoiceDeliveryToolName(r.name));
    if (onlyVoiceDelivery) {
      console.info(
        `[plan-execute] wave=${wave} 语音条已落地（${toolResults.length} 条），本轮不再生成文字回复`,
      );
      return stripAllTimestampFrameLines(lastAssistantText.trim()).trim();
    }

    // ─────────── 2026-12-19 工程调优：删除充分性探测（probe）───────────
    // 旧行为：本波工具全部成功后，发起一次**无 schema** 的「够不够」探测
    // （提示词要求结果不足时首行输出 NEED_MORE_TOOLS）。通过 → 该次产出即答案并
    // 收尾；报不足 → 整次调用作废，再发一次带全量 schema 的 replan 波。
    //
    // 删除依据（对齐主流工具环 + Anthropic《Unhobbling agent harnesses》2026-12-08）：
    // ① 「结果够不够」是模型自己的下一步决策，框架不该用额外一次 LLM 调用替它
    //    二次推理——Claude Code / Codex 的循环都只由「模型不再调工具」终止；
    // ② 报不足时那次调用的产出被整段丢弃（成稿类工具必然误判，实测 3 探测 +
    //    2 replan ≈5.6s），且逃生口用【重要】措辞鼓励保守报不足，放大浪费；
    // ③ 探测通过时它的一次产出就是答案，本就不算多调用；删除后调用次数上界不变，
    //    只消除「报不足 → 作废 → 重发」这条级联。
    // 现在：全部成功直接进入下一波带 schema 的调用——模型要么继续调工具（续），
    // 要么作答（由「模型不再发 tool_calls」正常收尾，与主流一致）。
    // 失控兜底是确定性的：noProgress（同工具同参连续重复）与波次预算，不做语义判断。
    // 存在失败 / 元工具（tool_discover 桥接）/ 交互式工具 → 下一波带 schema 继续，
    // 模型基于已有结果继续规划或直接给出最终回答
  }

  // ── 兜底 SUMMARIZE 已整体删除（2026-11-08 用户指令）──
  // 波次耗尽 = 模型把预算全花在工具上、始终没给出正文。历史上这里会再发起一次
  // 无工具 schema 的"汇总收尾"，那一步脱离人格与当前轮事实，把上一轮的工具经历
  // 当成本轮发生的事拼出假叙事（"刚翻了一下，图片没出来"事故），弊远大于利。
  // 删除后本轮就以已流出的文本收场（通常为空），由上层按"本轮无回复"处理。
  logPrefixCacheStats();
  recordTurnTrace({
        traceId: options?.audit?.traceId, sessionId: options?.audit?.sessionId,
    ts: traceStartTs,
    stage: options?.audit?.stage ?? "main_chat_tools",
    model,
    ...(options?.turnIntent ? { turnIntent: options.turnIntent } : {}),
    ...(options?.turnIntent
      ? { turnEvidenceInjected: options.turnEvidenceInjected === true }
      : {}),
    ...(options?.turnRouteConfidence !== undefined
      ? { routeConfidence: options.turnRouteConfidence }
      : {}),
    visibleTools: registryTools.length,
    deferredActive: toolSearchPrepared.toolSearchActive,
    deferredCount: toolSearchPrepared.deferredToolCount,
    ...(recallInjectedNames.length > 0 ? { recallInjectedNames } : {}),
    ...(userText ? { query: userText.slice(0, 160) } : {}),
    waves: traceWavesUsed,
    toolCalls: traceToolCalls,
    ...(traceRequestCard ? { requestCard: traceRequestCard } : {}),
    finalTextChars: 0,
    durationMs: Date.now() - traceStartTs,
  });
  return "";

}
