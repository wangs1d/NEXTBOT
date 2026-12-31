import { appendFileSync } from "node:fs";

import type { RuntimeFacade } from "../../runtime/runtime-facade.js";
import type { AuditService } from "../../services/audit-service.js";
import { declaredActorOf } from "../../http/request-actor.js";
import { getTaskPlanStore, isHandoffDoneReply, taskPlanKey } from "../../agent/task-plan-store.js";
import { buildPlanContinuationDecision } from "../../agent/task-router.js";
import { dialogStateStore } from "../../agent/dialog-state.js";
import { ClientEventType, ServerEventType } from "../../protocol.js";
import type { VisionFrame } from "../../external-model/types.js";
import { agentProcessingUiSchema, userMessageSchema } from "../../schemas/api.js";
import {
  sanitizeVisionFramesFromWire,
  type VisionWireInput,
} from "../../vision/sanitize-vision-frames.js";
import { normalizeVisionFramesForModel } from "../../vision/image-normalize.js";
import { collapseExtraBlankLinesOutsideFences, formatStatusForDisplay, normalizeDashTypos } from "../../utils/text.js";
import { createStreamMarkerGuard } from "../../utils/stream-marker-guard.js";
import { wireToolExecuted, wireToolExecuteStart } from "../chat-tool-wire.js";
import { sendDroppable } from "../backpressure.js";
import { subscribeTravelProgress } from "../../skills/travel-planning/travel-progress-bus.js";
import { runWithFlyaiSession } from "../../services/booking/quote/flyai-response-cache.js";
import { getTurnWalService } from "../../services/turn-wal-service.js";
import { resolvePreviewPayloads } from "../../services/tomorrow-preview-bridge.js";
import { updateEventAnswerSafely } from "../../agentic-memory/event-store.js";
import { parseAgentAccessMode } from "../../agent/agent-access-mode.js";
import {
  embodimentAlert,
  embodimentHappy,
  embodimentListening,
  embodimentThinking,
} from "../../services/agent-embodiment.js";
import type { PhoneCallCoordinator } from "../../services/phone-call-coordinator.js";
import {
  MessageBatchProcessor,
  type BatchedMessage,
  type BatchTurnContext,
} from "../message-batch-processor.js";
import { getAgentRuntimeConfig } from "../../agent/agent-runtime-config.js";
import {
  getChatThreadStore,
  isRecapEchoText,
} from "../../external-model/chat-thread-store.js";
import { getMemoryComponents } from "../../agentic-memory/index.js";
import {
  isNotesChatSessionId,
  isIncognitoChatSessionId,
  resolvePrimaryChatSessionId,
  resolveTurnSessionId,
} from "../../agent/master-chat-session.js";
import { shouldUsePhasedAsyncConversation } from "../../agent/interim-ack.js";
import { StreamSegmenter, type StreamSegmentEmitMeta } from "../../agent/stream-segmenter.js";
import { BubbleTracker } from "../../agent/bubble-tracker.js";
import { canonicalAssistantBubbleId } from "../../services/assistant-message-id.js";
import { composeDoneBubbles, stripBubbleSplitMarkers } from "../../agent/delivery-form.js";
import { isVoiceDeliveryToolName } from "../../external-model/openai-compatible-tool-loop.js";
import {
  UtteranceAssembler,
  type UtteranceSettlement,
} from "../../agent/utterance-assembler.js";
import { isVoiceMode } from "../../proactivity/voice-mode-state.js";
import {
  buildExecutionEventPayload,
  buildIntentDetectedPayload,
  createTurnEventEmitter,
  type TurnEventEmitter,
} from "../../agent/turn-events.js";
import { getToolResultProcessor, attachMediaSearchMarker, extractMediaCards, dedupMediaCards, splitMediaCardsByTopic, hideUnrenderedMediaCardsFromLibrary, buildInterleavedRenderBlocks, buildCaptionedRenderBlocks, allImageCardsHaveCaption, isFlatImageGallery, stripMediaCardMarker, isMediaSearchTool, type MediaCardItem } from "../../services/tool-result-processor.js";
import type { TurnEffect } from "../../render/types.js";
import { collectCardPayloads, effectStatusOf } from "../../render/index.js";
import { stripContentSummaryBlock, extractContentSummaryCard } from "../../services/content-summary-service.js";
import {
  buildToolCard,
  lookupToolCardBuilder,
  toClientCardJson,
} from "../../services/tool-card-registry.js";
import {
  applyDeterministicCards,
  classifyTravelCardMissing,
  clampTravelLeadText,
  looksLikeHandwrittenItinerary,
  resolveTravelPlan,
  resolveTravelReceipt,
  sniffItineraryDays,
  type ExecutedToolReceipt,
} from "../../services/deterministic-card-chain.js";
import { buildHotelSelectCard } from "../../skills/travel-planning/travel-hotel-select.js";
import { buildRestaurantRecommendationText } from "../../skills/travel-planning/travel-restaurant-lookup.js";
import { looksLikeTravelPlanRequest } from "../../skills/travel-planning/intent-parser.js";
import { captionMediaCards, isImageCaptionEnabled } from "../../services/image-caption-service.js";
import { finalizeAssistantVisibleOutput } from "../../external-model/stream-chat-helpers.js";
import { isTravelPlanTool } from "../../services/travel-plan-tool-match.js";
import {
  buildReplyBlocks,
  extractNextUpSuggestions,
  normalizeReplyCardLayout,
} from "../../services/reply-envelope.js";
import {
  ARTIFACT_CARD_TYPE,
  CODE_PREVIEW_CARD_TYPE,
  materializeCodePreviewsFromText,
} from "../../services/code-artifact-service.js";
import { buildRenderEnvelope } from "../../render/protocol.js";
import { buildChunkFrame, buildDoneFrame } from "../../agent/assistant-turn-publisher.js";
import {
  buildReminderCardUpdate,
  rememberReminderCards,
} from "../../services/reminder-card-state.js";
import {
  isOnlyTimestampFrames,
  stripAllTimestampFrameLines,
  stripLeadingTimestampFrames,
} from "../../utils/timestamp-frame.js";
import { stripInternalFrames } from "../../external-model/internal-frames.js";
import { TURN_QUEUE_TIMEOUT, recordTurnOutcome } from "../../services/concurrency-limiter.js";
import { recordTiming } from "../../runtime/performance-metrics.js";
import { acquireTurnSlots } from "../../services/actor-quota.js";
import { FALLBACK_TEXT_BUSY } from "../../external-model/fallback-texts.js";
import {
  checkWeatherFacts,
  describeGroundingViolation,
  type EvidenceItem,
} from "../../proactivity/grounding.js";

const messageBatchProcessor = new MessageBatchProcessor(
  getAgentRuntimeConfig().messageBatch,
);

export { messageBatchProcessor };

/**
 * 聊天出口的天气回执闸（2026-12-13）：本轮没查天气工具时，模型不得断言
 * 「降温/下雨/多云/气温…」。用户原话算证据（复述用户说的可以），训练参数不算。
 * 只删含未背书天气断言的句子，其余内容保留；全删则给一句诚实的兜底。
 */
const CHAT_WEATHER_FALLBACK = "这个我得查实时数据，不能凭印象说——要我查一下吗？";

export function enforceChatWeatherGrounding(text: string, userText: string): string {
  if (!text.trim()) return text;
  const evidence: EvidenceItem[] = [{ id: "chat:user", kind: "user", text: userText }];
  if (checkWeatherFacts(text, evidence).ok) return text;

  // 代码块/行内代码不参与天气事实判定（2026-12-29 圣诞树事故根修）：
  // 用户让 Agent 用代码画圣诞树时，HTML 注释里的「飘雪」、正文里的「下雪动画」
  // 被当成了天气断言并整句删除——代码围栏被截断、正文末尾句子消失，done 对账
  // 还会因定稿≠流式再追加一整条重复气泡。天气闸只应约束自然语言里的天气断言。
  const maskInlineCode = (s: string): string =>
    s
      .replace(/`[^`\n]*`/g, (m) => "`".padEnd(m.length - 1, "x") + "`")
      // 美术/动画语境里的天气词（「下雪动画」「飘雪效果」「雪景壁纸」）不是天气
      // 断言：按同长度占位遮掉，既不误删句子也不放行真实的天气判断。
      .replace(
        /(?:飘雪|下雪|降雪|下雨|降雨|雨水|阵雨|暴雨|大雨|小雨|晴天|阴天|多云|降温|升温|寒潮|冷空气)(?=(?:动画|动效|特效|效果|场景|贴图|装饰|图案|滤镜|壁纸|背景|画面|样式))/g,
        (m) => "x".repeat(m.length),
      );
  const lineHasFence = (line: string): { char: string; len: number } | null => {
    const m = /^[ \t]*(`{3,}|~{3,})/.exec(line);
    return m ? { char: m[1][0], len: m[1].length } : null;
  };
  const proseChunks: string[] = [];
  const segments: Array<{ kind: "prose" | "code"; text: string }> = [];
  {
    let buf: string[] = [];
    let fence: { char: string; len: number } | null = null;
    let kind: "prose" | "code" = "prose";
    const push = (line: string, as: "prose" | "code") => {
      if (kind !== as && buf.length > 0) {
        segments.push({ kind, text: buf.join("") });
        buf = [];
        kind = as;
      }
      buf.push(line);
    };
    for (const line of text.match(/[^\n]*\n|[^\n]+$/g) ?? [text]) {
      const mark = lineHasFence(line);
      if (fence) {
        const closes =
          !!mark && mark.char === fence.char && mark.len >= fence.len && /^[ \t]*(`{3,}|~{3,})[ \t]*\r?\n?$/.test(line);
        push(line, "code");
        if (closes) fence = null;
      } else if (mark) {
        fence = { char: mark.char, len: mark.len };
        push(line, "code");
      } else {
        push(line, "prose");
      }
    }
    if (buf.length > 0) segments.push({ kind, text: buf.join("") });
  }

  let removed = false;
  const keptParts: string[] = [];
  for (const seg of segments) {
    if (seg.kind === "code") {
      keptParts.push(seg.text);
      continue;
    }
    const masked = maskInlineCode(seg.text);
    if (checkWeatherFacts(masked, evidence).ok) {
      keptParts.push(seg.text);
      proseChunks.push(seg.text);
      continue;
    }
    const sentences = seg.text.split(/(?<=[。！？!?；;\n])/);
    const maskedSentences = masked.split(/(?<=[。！？!?；;\n])/);
    for (let i = 0; i < sentences.length; i++) {
      const sentence = sentences[i];
      const maskedSentence = maskedSentences[i] ?? maskInlineCode(sentence);
      if (!maskedSentence.trim() || checkWeatherFacts(maskedSentence, evidence).ok) {
        keptParts.push(sentence);
        if (maskedSentence.trim()) proseChunks.push(sentence);
      } else {
        removed = true;
      }
    }
  }
  if (!removed) return text;
  const rest = keptParts.join("").trim();
  console.log(
    `[chat] 天气回执不足，移除未核实断言 ${describeGroundingViolation(checkWeatherFacts(text, evidence))}`,
  );
  // 正文全是代码/没有自然语言正文时保留代码原样，不拿天气兜底句覆盖作品。
  if (rest) return rest;
  if (proseChunks.length === 0 && segments.some((s) => s.kind === "code")) return text;
  return CHAT_WEATHER_FALLBACK;
}

/**
 * Actor 级 AbortController 跟踪:用户发新消息时 abort 旧 controller,
 * 真正中断进行中的 LLM HTTP 流式请求(节省 tokens/算力)。
 * 与 messageBatchProcessor 的 isStaleTurn 门控配合:isStale 抑制输出,abort 中断请求。
 */
const activeTurnAborters = new Map<string, AbortController>();

/**
 * 单轮主回复的硬超时：handleUserMessage 挂死（底层 LLM/桥接/工具链永不 settle）时
 * finally 里的 releaseTurn() 永不执行，全局并发上限（默认 8）会被逐个耗尽，
 * 最终所有用户收到 BUSY。超时后 abort 本轮 controller 并抛错走 catch 路径，
 * 保证 turn 槽位、心跳定时器、批处理锁全部释放。
 * 默认 540s（略小于 message-batch-processor 的 600s 硬超时，让本层先触发、
 * 用户能收到明确错误提示）；env CHAT_TURN_TIMEOUT_MS 可调。
 */
function resolveChatTurnTimeoutMs(): number {
  const n = Number.parseInt(process.env.CHAT_TURN_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 540_000;
}

function withTurnHardTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      try {
        onTimeout();
      } catch {
        /* ignore */
      }
      reject(new Error(`chat turn hard timeout: exceeded ${timeoutMs}ms`));
    }, timeoutMs);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** 中断指定 actor 当前进行中的 LLM 请求(如有)。 */
export function abortActiveTurn(actorId: string): void {
  const prev = activeTurnAborters.get(actorId);
  if (prev) {
    try { prev.abort(); } catch { /* ignore */ }
    activeTurnAborters.delete(actorId);
  }
}

/**
 * 搜索类媒体工具：其产出照片/视频是「搜索证据」，有真实产出时本轮主形态为
 * 媒体卡（网页搜索自 2026-11-05 起不出任何卡，见 tool-card-registry 头注释）。
 */
const SEARCH_MEDIA_TOOL_NAMES = new Set([
  "search_images",
  "search_images_batch",
  "search_videos",
]);

/**
 * 工具调用成功 + LLM 末轮没出正文时，把工具结果格式化成用户可读的回复文本。
 * 不再用"已查到见上面"等合成提示语——直接展示工具返回的真实数据。
 * 返回空串表示无法格式化（上层会走其他回退路径）。
 */
function formatToolResultAsReply(toolName: string, result: Record<string, unknown>): string {
  // 元工具/能力查询类输出是结构化 JSON（工具 schema、能力清单），不是用户可读内容。
  // 若 LLM 末轮没出正文,不能用它们拼成回复透出到前端,直接返回空串走其他兜底路径。
  const META_TOOL_NAMES = new Set([
    "tool_discover",
    "tool_search",
    "tool_describe",
    "agent.query_capabilities",
  ]);
  if (META_TOOL_NAMES.has(toolName)) return "";

  const t = toolName.toLowerCase();
  // 媒体搜索（search_images/search_videos）：照片/视频已由 independent 的 mediaCards
  // 结构化卡片渲染给用户，绝对不能再把工具的 items 原始 JSON 拼成回复文本透出——
  // 否则会出现"空 thumbnailUrl 的无效项、原始 JSON、脏字段"一起发给用户的脏展示。
  // 这里直接返回空串，让本轮只呈现干净的媒体卡片（不产生任何文本噪音）。
  if (t.includes("search_images") || t.includes("search_videos")) return "";
  // 语音条/语音播报（voice.send_message / voice.speak）：语音气泡本身就是这一轮的回复，
  // 回执里的 summary 是写给模型看的。模型发完语音不出正文时，不能把回执投影成文字气泡
  // （否则用户会看到「语音消息已作为可重播语音气泡落入对话流…」），直接空串收尾。
  if (t === "voice.send_message" || t === "voice.speak") return "";
  // 旅游行程规划：
  //  - 新主链路（2026-12-14）：一次飞猪 ai-search 的 Markdown 成稿原文直接当正文，
  //    不包 JSON → 行程检测器不会把它转成含 POI 的 travel_itinerary 旅游总卡。
  //  - 老链路兜底（ai-search 失败）：行程展示由确定性行程卡承担（回执裁决 +
  //    applyDeterministicCards），正文不透出任何内容。
  if (t.startsWith("travel.plan-itinerary")) {
    if (typeof result.markdown === "string" && result.markdown.trim()) {
      return result.markdown;
    }
    // 降级轮（ai-search 失败回老引擎）没有 markdown：绝不能把 summarizeItinerary
    // 原始 JSON 透给用户（2026-12-14 用户反馈「正文混 JSON」）。
    return "";
  }
  // 搜索类：**不再把条目/来源/链接拼成正文**（2026-11-05 用户定稿）。
  // 搜索信息只作为模型上下文，由模型自己总结；模型没出正文时这里返回空串，
  // 走 nothingToShow 撤泡路径，绝不把"查到了 N 条结果 + URL"糊给用户。
  if (t.includes("search_web") || t.includes("web_search") || t.includes("info_hub")) {
    return "";
  }
  // 抓取类：返回正文摘要
  if (t.includes("fetch_web") || t.includes("web_fetch") || t.includes("http_get")) {
    const title = (result.title ?? "") as string;
    const content = (result.content ?? result.text ?? result.body ?? "") as string;
    if (title || content) {
      return `${title}\n\n${content.slice(0, 800)}`.trim();
    }
    return "";
  }
  // 按内容找视频（video.find）：有可播流时播放卡已经是完整形态，正文再拼一遍
  // 标题/链接就是噪音（「面板纯视频、不带文案」定稿）→ 直接空串，只留卡片；
  // 全无可播流时才降级成「标题 + 播放页链接」，保证至少有东西可点。
  if (t === "video.find" || t.includes("video_find")) {
    const items = (result.items ?? []) as Array<Record<string, unknown>>;
    const playable = items.find((it) => String(it?.videoUrl ?? "").trim());
    if (playable) return "";
    const first = items[0];
    if (!first) return "";
    const title = String(first.title ?? "").trim();
    const pageUrl = String(first.pageUrl ?? "").trim();
    return [title ? `视频：${title}` : "", pageUrl].filter(Boolean).join("\n");
  }
  // 视频抓取：列出标题/作者/链接，播放页链接供点击
  if (t === "video.grab" || t.includes("video_grab") || t.includes("video.grab")) {
    const title = (result.title ?? "") as string;
    const author = (result.author ?? "") as string;
    const pageUrl = (result.playPageUrl ?? result.pageUrl ?? "") as string;
    const notes = Array.isArray(result.notes) ? result.notes.map(String).join("；") : "";
    const parts: string[] = [];
    if (title) parts.push(`视频：${title}`);
    if (author) parts.push(`作者：${author}`);
    if (pageUrl) parts.push(`原链接：${pageUrl}`);
    if (notes) parts.push(notes);
    return parts.join("\n");
  }
  // 天气（2026-11-26 用户定稿）：服务端不再拼整句模板，正文一律由模型按结构化字段
  // 实时生成。兜底也不输出——否则会退化成 `currentTempC: 11` 字段转储，比没正文更糟；
  // 天气数据由天气卡承载，无正文时走空轮撤泡路径（与 search 类同口径）。
  if (t.startsWith("weather.")) return "";
  // 时钟/日历：直接 JSON 转可读文本
  const summary = (result.summary ?? result.description ?? result.text ?? "") as string;
  if (summary) return String(summary);
  // 兜底：把 result 的关键字段拼出来，避免完全无内容
  const keys = Object.keys(result).filter((k) => !["ok", "error"].includes(k));
  if (keys.length === 0) return "";
  return keys.map((k) => `${k}: ${JSON.stringify(result[k]).slice(0, 200)}`).join("\n");
}


/**
 * 把 finalText 中以纯文本形式出现的图片地址提升为可见缩略图（Markdown 图片语法）。
 *
 * 这是 mediaCards 解析为空时的最后兜底：LLM 若把图片 URL 直接写进正文（如
 * `http.../a.png`），前端 markdown 默认只当普通链接，用户看到的是地址而非照片。
 * 仅按常见图片扩展名识别，避免误伤一般超链接；已处于 `![alt](url)` 内则不重复包裹。
 */
function promoteImageUrlsToMedia(text: string): string {
  if (!text) return text;
  const IMG_URL_RE = /https?:\/\/[^\s)\]}"'<>]+\.(?:png|jpe?g|gif|webp|avif)(?:\?[^\s)\]}"'<>]*)?/gi;
  const promote = (segment: string): string =>
    segment.replace(IMG_URL_RE, (match: string, offset: number, full: string) => {
      // 前面紧邻 `](` => 已处于 markdown 图片/链接语法内，不重复包裹
      if (/\]\($/.test(full.slice(0, offset))) return match;
      return `![图片](${match})`;
    });
  // 卡片标记段内是结构化 JSON（travelPlan.images 等自带图片字段，前端直读渲染），
  // 往 JSON 字符串值里注入 markdown 会让面板图片地址解析失败。只处理卡片外的纯文本段。
  const START = "[AGENT_RESULT_CARD_START]";
  const END = "[AGENT_RESULT_CARD_END]";
  if (!text.includes(START)) return promote(text);
  let out = "";
  let cursor = 0;
  for (let guard = 0; guard < 10; guard++) {
    const si = text.indexOf(START, cursor);
    if (si === -1) break;
    const ei = text.indexOf(END, si);
    if (ei === -1) break;
    out += promote(text.slice(cursor, si));
    out += text.slice(si, ei + END.length);
    cursor = ei + END.length;
  }
  out += promote(text.slice(cursor));
  return out;
}

/**
 * 从文本中剥离媒体工具 echo：形如 `[/agent/images/.../xxx.png]说明` 或
 * `![...](http.../xxx.jpg)` 这类「图片路径 + 标题」行。
 *
 * 场景：即便 `formatToolResultAsReply` 已对 media 工具返回空串，LLM 仍可能把
 * `search_images` 的工具项原样抄进自己的正文（如 `[路径]歌名`）。但这些照片已经
 * 由独立 mediaCards 结构化卡片渲染，正文里再出现 URL 行就会变成底部脏文本。
 * 这里按行剔除含图片地址的行，保留纯文字叙述（若整段都是 echo 则剩余为空）。
 */
function stripMediaEchoText(text: string): string {
  if (!text) return text;
  // 图片地址：代理路径 /agent/images/... 或 http(s) 常见图片扩展名
  const MEDIA_LINE_RE =
    /(\/agent\/images\/[^\s)\]"']+)|(https?:\/\/[^\s)\]"']+\.(?:png|jpe?g|gif|webp|avif)(?::\d+)?(?:\?[^\s)\]"']*)?)/i;
  let changed = false;
  const kept = text.split("\n").filter((line) => {
    if (!MEDIA_LINE_RE.test(line)) return true;
    changed = true;
    return false;
  });
  if (!changed) return text;
  return collapseExtraBlankLinesOutsideFences(kept.join("\n")).trim();
}

export type ChatUserMessageHandlerDeps = {
  runtime: RuntimeFacade;
  auditService: AuditService;
  /**
   * 情境快照（可选）：消息携带的 `clientClock` 在此写入，供本轮 prompt 装配
   * 读取用户时区。缺省（未装配）时退化为旧行为（时区只能来自定位链路）。
   */
  actorContext?: import("../../services/actor-context-service.js").ActorContextService | null;
  /**
   * 位置上报接入管线（可选）：聊天消息自带的 `clientLocation` 坐标经此落
   * 情境快照并触发服务端逆地理时区修正（2026-11-10 坏钟手机根治）。缺省时
   * 聊天坐标只进 prompt【用户位置】块，不落快照。
   */
  locationIngest?: import("../../services/location-ingest-pipeline.js").LocationIngestPipeline | null;
  /**
   * 电话代办协调器（可选）：等待确认期间用户文本明确「确认拨打」时的
   * 兜底确认入口（确认卡按钮渲染失败/旧客户端场景）。权威确认仍是
   * connection.ts 在 chat.user_action 原点记录的卡片点击。
   */
  phoneCallCoordinator?: PhoneCallCoordinator;
  /**
   * 手机端对话式首启引导（可选）：在本轮 prompt 装配之前确定性消费用户回答的
   * 称呼/名字并落库，再让主对话按新阶段自然接话。未装配时零影响。
   */
  onboardingIntroService?: import("../../services/onboarding-intro-service.js").OnboardingIntroService | null;
  /**
   * 图像资产服务（可选）：用户随消息发出的 visionFrames 在此落盘为可跨设备
   * 加载的 URL，随本轮 done 阶段写入 WAL 供历史回填。未装配时零影响——照片
   * 仍进模型上下文，只是历史只剩文字（升级前行为）。
   */
  imageGenerationService?: import("../../services/image-generation-service.js").ImageGenerationService | null;
};

/** socket 直投与离线镜像的统一出口：在线走 WS，断链交给 push 写穿。 */
function sendFrameWithMirror(ctx: ChatUserMessageContext, data: string): void {
  try {
    ctx.socket.send(data);
  } catch {
    ctx.offlineMirror?.(data);
  }
}

export type ChatUserMessageContext = {
  socket: { send: (data: string) => void };
  boundActorId: string;
  /** 当前 WS 的完整 sessionId（含 notes:/master: 前缀），用于记忆上下文区分。 */
  sessionId: string;
  clientIp?: string;
  /**
   * 发送本条消息的连接自报设备类别（2026-10-07）：session.init 的 platform 归一，
   * 注入【运行环境】块让 agent 知道用户此刻在手机上还是电脑上。
   * 缺省（连接未登记/旧客户端）按 undefined 传递，prompt 侧不注入该块。
   */
  deviceClass?: "desktop" | "mobile";
  sendUnifiedError: (code: string, message: string, traceId?: string) => void;
  /** socket 直投失败时把这一帧交给离线镜像（2026-11-26 卡片 / 收口兜底） */
  offlineMirror?: (data: string) => void;
};

/**
 * 计划交接的文字回执（2026-10-19 handoff）。
 *
 * 触发条件三者齐：①本会话存在等待步 ②文本是「已完成」类短句 ③收回成功。
 * 任何一条不满足都返回 undefined，本轮按普通消息走——不猜、不劫持。
 */
function resumePlanHandoffFromText(
  sessionId: string,
  text: string,
):
  | { stepId: string; stepTitle: string; nextStepId?: string; nextStepTitle?: string }
  | undefined {
  try {
    const store = getTaskPlanStore();
    if (!store) return undefined;
    const key = taskPlanKey({ sessionId });
    const blocking = store.blockingStep(key);
    if (!blocking) return undefined;
    if (!isHandoffDoneReply(text)) return undefined;
    const resumed = store.resume(key, blocking.id, { by: "user", note: text.trim().slice(0, 60) });
    if (!resumed.ok) return undefined;
    return {
      stepId: resumed.step.id,
      stepTitle: resumed.step.title,
      ...(resumed.nextStep
        ? { nextStepId: resumed.nextStep.id, nextStepTitle: resumed.nextStep.title }
        : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * 处理 `chat.user_message` WebSocket 事件。
 * @returns 是否已消费该事件
 */
export async function handleChatUserMessageEvent(
  ctx: ChatUserMessageContext,
  payload: unknown,
  deps: ChatUserMessageHandlerDeps,
): Promise<boolean> {
  if (!ctx.boundActorId) {
    // 带 traceId 回给客户端：客户端据此把「这条消息失败」和某个气泡对上，
    // 不再只能干等 ack（见 WsChatService._handleServerRejection）。
    const rawMid = payload && typeof payload === "object"
      ? String((payload as Record<string, unknown>).messageId ?? "")
      : "";
    ctx.sendUnifiedError(
      "SESSION_REQUIRED",
      "请先发送 session.init",
      rawMid || undefined,
    );
    return true;
  }

  const parsed = userMessageSchema.safeParse(payload);
  if (!parsed.success) {
    ctx.socket.send(
      JSON.stringify({
        type: ServerEventType.ErrorEvent,
        payload: { code: "INVALID_CHAT_EVENT", message: parsed.error.message },
      }),
    );
    return true;
  }

  const data = parsed.data;
  // 身份只认连接身份（session.init 已裁决：token > bridge > guest）。
  // 消息体里的 userId/sessionId 只是**一致性声明**：与连接身份不符即丢弃，
  // 绝不用它去「解析」一个身份——那正是旧方式的问题所在（2026-12-12 清理）。
  const msgActor = ctx.boundActorId;
  const claimedActor = declaredActorOf(data.userId, data.sessionId);
  if (claimedActor !== null && claimedActor !== msgActor) {
    // 连接身份 ≠ 本条消息声明：直接丢弃，客户端必须重新 session.init 后重发。
    //
    // **必须留审计**：2026-11-11 真机「消息发出去永远没有回复」就是这条分支
    // 静默丢弃——audit.log 里只有 session.init、运维侧查不到任何痕迹，最后只能
    // 靠逐层排除才定位到「建连时身份还是默认 session-mvp-001」。
    void deps.auditService
      .record({
        type: "chat.user_message_rejected",
        reason: "actor_mismatch",
        sessionId: ctx.boundActorId,
        boundActorId: ctx.boundActorId,
        claimedActor,
        userId: data.userId,
        messageId: data.messageId,
        text: typeof data.text === "string" ? data.text.slice(0, 200) : undefined,
      })
      .catch(() => {});
    ctx.sendUnifiedError(
      "FORBIDDEN",
      `userId/sessionId 与当前连接不一致（连接身份 ${ctx.boundActorId}，消息声明 ${claimedActor}）`,
      data.messageId,
    );
    return true;
  }

  // 设备时钟快照：与定位完全解耦——没有定位权限、室内无 fix、GPS 超时，
  // 时区照样在。必须在 prompt 装配前落进快照（同步写入，本轮即可见）。
  try {
    deps.actorContext?.updateClock(msgActor, data.clientClock);
  } catch (err) {
    console.log(`[ChatUserMessage] 时钟快照更新失败（忽略）: ${err}`);
  }
  // 聊天自带坐标 → 情境快照 + 服务端逆地理时区修正（2026-11-10 坏钟手机根治）。
  // 此前聊天坐标只进【用户位置】块，不落快照——快照 geo 时区若被客户端坏钟
  // 回声污染（GMT），要等下一次独立定位上报才有机会修正。现在每条带坐标的
  // 聊天都刷新快照并触发修正，坏钟在当轮或次轮即被纠正。fire-and-forget，
  // 任何失败不影响本轮对话主链路。
  try {
    const chatLoc = data.clientLocation;
    if (chatLoc) {
      deps.locationIngest?.ingest(msgActor, chatLoc, "report");
    }
  } catch (err) {
    console.log(`[ChatUserMessage] 聊天坐标落快照失败（忽略）: ${err}`);
  }

  let visionFrames: VisionFrame[] | undefined;
  /** 用户原图（未降采样）：只用于落盘/回看，不进模型上下文。 */
  let originalVisionFrames: VisionFrame[] | undefined;
  try {
    // 边界收敛：zod 双实例（agent-protocol 与 server 各自的 zod 副本）会让
    // 跨包 z.infer 把枚举字段退化成 unknown；schema 本身已校验 sourceKind，
    // 这里仅做类型断言，无运行时行为差异。
    visionFrames = sanitizeVisionFramesFromWire(
      data.visionFrames as VisionWireInput[] | undefined,
    );
    // 入站归一化（2026-12-14 根修）：只校验字节数不够——一张 9000px 手机原图压到
    // 3MB 也能过关，随后卡在会话历史里，每轮都让模型 400「image too large」，
    // 整轮降级成「接收不到」。这里按最长边等比降采样到视觉模型舒适区，
    // 让新图从源头不会超限（存量历史由请求层 guardImagePartsForModel 兜底）。
    //
    // 存原图、发缩图（对齐主流）：落盘/回看保留原始画质，只有送模型的那份降采样。
    // 否则用户点开自己发的照片会发现被压小了。
    originalVisionFrames = visionFrames;
    visionFrames = await normalizeVisionFramesForModel(visionFrames);
  } catch (ve) {
    ctx.socket.send(
      JSON.stringify({
        type: ServerEventType.ErrorEvent,
        payload: {
          code: "INVALID_VISION",
          message: ve instanceof Error ? ve.message : String(ve),
        },
      }),
    );
    return true;
  }

  // 用户照片持久化（2026-11-18）：把 visionFrames 落盘为稳定 URL，随本轮
  // done 阶段写进 WAL，让重启/换设备后历史能按真实缩略图重建用户泡。
  // 与「喂给模型看图」完全解耦：落盘失败只记日志，绝不阻断本轮对话。
  // 2026-12-14：落盘用 originalVisionFrames（原图），模型上下文用降采样版本。
  // 2026-12-20：用户实拍 / 相册选的照片也进资料库图片池（不再 libraryHidden），
  // 带轮次标题与来源（camera / gallery），与 AI 生成图按同一轮次归到同一相册卡。
  let userImageUrls: string[] | undefined;
  const persistFrames = originalVisionFrames ?? visionFrames;
  if (persistFrames?.length && deps.imageGenerationService) {
    try {
      userImageUrls = [];
      const userPhotoTitle = (data.text ?? "").trim().replace(/\s+/g, " ").slice(0, 40);
      for (const f of persistFrames) {
        const photoSource = f.sourceKind === "device_camera" ? "camera" : "gallery";
        const url = await deps.imageGenerationService.saveImageBuffer(
          msgActor,
          Buffer.from(f.dataBase64, "base64"),
          msgActor,
          { turnId: data.messageId, source: photoSource, ...(userPhotoTitle ? { title: userPhotoTitle } : {}) },
          // durable：用户照片落 data/user-images/（90 天），不被生成图的 7 天
          // TTL 带走——换设备/重装超过 7 天后仍能拉回自己发过的照片。
          { durable: true },
        );
        userImageUrls.push(url);
      }
    } catch (imgErr) {
      console.log(`[ChatUserMessage] 用户照片落盘失败（忽略）: ${imgErr}`);
      userImageUrls = undefined;
    }
  }

  const textTrim = data.text.trim();
  const agentAccessMode = parseAgentAccessMode(data.agentAccessMode);
  // 2026-12-14：用户只发了图、且图全部归一化失败（visionFrames 变 undefined）时，
  // 不能让 effectiveText 落成空串——那正是「我什么都没收到/空消息」的直接成因。
  // 用原始帧判定「用户确实发了图」，给出可据实回答的提示文本。
  const userSentImages = (originalVisionFrames?.length ?? 0) > 0;
  let effectiveText =
    textTrim ||
    (visionFrames?.length
      ? "（用户发送了摄像头/配图画面，请根据图像描述内容并回答。）"
      : userSentImages
        ? "（用户发送了图片，但图片无法解析或尺寸不合规，未能读取画面。请如实告知用户这张图没能打开，请其重发或改用文字描述。）"
        : "");

  // audio 消息：语音转写能力已移除，只把「收到语音」这一事实交给 LLM。
  if (data.contentType === "audio" && data.mediaUrl) {
    effectiveText =
      "（用户发送了一段语音消息，当前版本无法转写内容，请提示用户改用文字发送）";
  }

  // 电话代办文本兜底确认：会话等待确认期间，用户文本明确「确认拨打」时记录确认
  // （与确认卡点击同效；正则严格短语匹配，避免误伤无关场景的「确认」）。fire-and-forget。
  deps.phoneCallCoordinator?.observeUserText(msgActor, effectiveText);

  // 本轮使用的会话键（与 chat.user_message 提交时一致）。
  // 主通道钉死绑定身份；隐身 / 笔记 / 本账号旁聊是合法透传例外（2026-11-07 旁聊）。
  const turnSessionId = resolveTurnSessionId(data.sessionId, msgActor, ctx.sessionId);
  // 入口即写 WAL（2026-12-14 统一消息日志，对齐主流 IM「入库即分配序号」）：
  // 用户消息一到就落一行（含照片 URL 与 seq），done/收尾只回填 assistant 正文
  // 与卡片，不再追加第二行。断网、杀进程、服务重启、被新消息打断，都不会让
  // 这条消息从历史里消失；所有线程（主会话 / 旁聊 / 笔记）共用这一条写入路径。
  // 统一时间线排序键（2026-12-16）：入口即分配，WAL 行、历史接口、ack 帧
// 共用同一个 order；客户端据此把本地用户泡对齐到服务端时间线位置。
  const userOrder = getTurnWalService().reserveOrder(msgActor);
  // 先落盘、再回 received-ack（2026-12-19 对齐主流 IM「持久化成功才确认」）：
  // 此前 fire-and-forget + 空 catch，入口行写失败时客户端仍看到 ack，但历史里
  // 没有这条消息，收尾回填也找不到入口行 → 换设备/重拉时整轮消失。
  try {
    await getTurnWalService().append({
      ts: new Date().toISOString(),
      actorId: msgActor,
      threadId: turnSessionId,
      userText: effectiveText,
      assistantText: "",
      messageId: data.messageId,
      order: userOrder,
      ...(userImageUrls && userImageUrls.length > 0 ? { userImageUrls } : {}),
      context: isNotesChatSessionId(turnSessionId) ? "notes" : "main",
    });
  } catch (err) {
    console.log(`[ChatUserMessage] WAL 入口落盘失败（继续处理，收尾会补行）: ${err}`);
  }
  // 计划交接的文字回执（2026-10-19 handoff）：用户在等一步外部操作，直接打字说
  // 「点好了 / 付了 / 已完成」。**只有存在唯一等待步时才消费**——歧义就不猜，
  // 让用户去点胶囊/卡片。这一步在路由之前完成，跟点击回执走同一条续跑通道。
  const planContinuation =
    resumePlanHandoffFromText(turnSessionId, effectiveText);

  void deps.auditService
    .record({
      type: ClientEventType.ChatUserMessage,
      sessionId: msgActor,
      userId: data.userId,
      messageId: data.messageId,
      text: effectiveText,
    })
    .catch(() => {});

  embodimentListening(msgActor, (json) => ctx.socket.send(json));

  // 立即发送协议级 received-ack（< 1ms），让客户端知道消息已被服务端接收
  ctx.socket.send(
    JSON.stringify({
      type: ServerEventType.ChatMessageReceived,
      payload: {
        sessionId: msgActor,
        messageId: data.messageId,
        receivedAt: Date.now(),
        order: userOrder,
      },
    }),
  );

  // 手机端对话式首启引导（2026-11-07）：ack 已回，此处在 submit 之前跑完。
  // 它先推进账号级阶段并落库（称呼→structured_facts / 名字→统一改名管道），
  // 主对话随后装配的 onboardingHint 才知道该接哪一步。抽不到答案就保持阶段
  // 不动，模型先照常办事、再顺带补问一句。
  if (deps.onboardingIntroService) {
    try {
      await deps.onboardingIntroService.onUserText(msgActor, effectiveText, ctx.deviceClass);
    } catch (err) {
      console.log(`[ChatUserMessage] 首启引导落库失败（忽略）: ${err}`);
    }
  }

  // 批处理通道键 = 线程键（2026-11-12 P1 多会话并发）：主通道 turnSessionId
  // 被钉死为绑定身份（== msgActor，行为不变）；旁聊等结构化线程用自己的键
  // 开独立 lane——旁聊 turn 与主会话 turn 互不排队、互不 abort，真正同时跑。
  messageBatchProcessor.submit(turnSessionId, {
    text: effectiveText,
    visionFrames,
    ...(userImageUrls && userImageUrls.length > 0 ? { userImageUrls } : {}),
    agentAccessMode,
    clientIp: data.clientIp || ctx.clientIp,
    clientLocation: data.clientLocation,
    deviceClass: ctx.deviceClass,
    forcedSkills: data.forcedSkills,
    interruptedContext: (data as { interruptedContext?: string }).interruptedContext,
    originalMessageId: data.messageId,
    userId: data.userId ?? msgActor,
    // 隐身 / 笔记 / 本账号旁聊是合法放行的 payload sessionId——主通道会话
    // 一律钉死为绑定身份（防串台），但独立线程标记必须流到 finalizeTurn 才能生效。
    sessionId: resolveTurnSessionId(data.sessionId, msgActor, ctx.sessionId),
    contentType: typeof data.contentType === "string" ? data.contentType : undefined,
    // 计划交接回执（2026-10-19 handoff）：等待步已置 done，本轮是续跑。
    ...(planContinuation ? { planContinuation } : {}),
    // 飞猪响应缓存的作用域 = 当前对话（2026-12-12）：同一对话内复用同一次查询，
    // 换对话拿到的永远是实时数据；不落盘、不跨进程。
  }, (batched, turn) =>
    runWithFlyaiSession(`chat:${batched.sessionId || msgActor}`, () =>
      processBatchedMessage(ctx, batched, deps, turn),
    ));

  return true;
}

/**
 * 处理 `chat.agent_processing_ui`：客户端「处理中」组件显隐。
 */
export function handleChatAgentProcessingUiEvent(
  ctx: ChatUserMessageContext,
  payload: unknown,
): boolean {
  if (!ctx.boundActorId) {
    return true;
  }
  const parsed = agentProcessingUiSchema.safeParse(payload);
  if (!parsed.success) {
    ctx.socket.send(
      JSON.stringify({
        type: ServerEventType.ErrorEvent,
        payload: { code: "INVALID_CHAT_EVENT", message: parsed.error.message },
      }),
    );
    return true;
  }
  const data = parsed.data;
  // 同上：声明与连接身份不符即拒，声明本身不产生身份。
  const msgActor = ctx.boundActorId;
  const claimedActor = declaredActorOf(data.userId, data.sessionId);
  if (claimedActor !== null && claimedActor !== msgActor) {
    ctx.socket.send(
      JSON.stringify({
        type: ServerEventType.ErrorEvent,
        payload: { code: "FORBIDDEN", message: "userId/sessionId 与当前连接不一致" },
      }),
    );
    return true;
  }
  messageBatchProcessor.setClientProcessingUiActive(msgActor, data.active);
  return true;
}

async function processBatchedMessage(
  ctx: ChatUserMessageContext,
  batched: BatchedMessage,
  deps: ChatUserMessageHandlerDeps,
  turn: BatchTurnContext,
): Promise<void> {
  const msgActor = ctx.boundActorId;
  // 本轮的线程通道键（与 messageBatchProcessor.submit 的键一致，2026-11-12
  // P1 多会话并发）：主通道 = actorId；旁聊等结构化线程 = 线程键。同 actor
  // 的多线程 turn 互不 abort、互不代际失效，可同时各跑各的。
  const laneKey =
    typeof batched.sessionId === "string" && batched.sessionId
      ? batched.sessionId
      : msgActor;
  // turn 级事件载荷统一携带 threadId：客户端（手机端 2026-11-12 P1）按它把
  // chunk/done/status 等事件落回正确线程；老客户端忽略未知字段，零回归。
  const threadId = laneKey;
  // 历史接口读取的线程键：主会话 = actorId（与 chat-data 的
  // resolvePrimaryChatSessionId 同源），旁聊 = 自身 `side:` 线程键。
  const presentationThreadKey = threadId.startsWith("side:")
    ? threadId
    : resolvePrimaryChatSessionId(msgActor);
  const isStale = (): boolean => messageBatchProcessor.isStaleTurn(laneKey, turn.generation);

  if (isStale()) return;

  // 中断该通道上一轮进行中的 LLM 请求(用户发新消息 → abort 旧的 HTTP 流式)。
  // 只 abort 同一线程的上一轮：旁聊生成中新来的主会话消息不再杀掉旁聊轮。
  abortActiveTurn(laneKey);
  const turnAbortController = new AbortController();
  activeTurnAborters.set(laneKey, turnAbortController);

  let chunkSeq = 0;
  // 助手正文首个可见块发出的时刻（epoch ms，2026-12-16 语音条顺序根修）：
  // 同轮先推语音条（WAL seq 在入口行之后）再回填正文时，历史回填的正文 ts
  // 必须晚于语音条 ts，否则客户端按时间戳排序会把语音条排到文字后面。
  let firstAssistantChunkAt: number | null = null;
  // 统一时间线排序键（2026-12-16 顺序统一）：每个流式泡首次发出时从服务端
  // 同一计数器分配，实时 chunk/done、WAL、历史接口共用同一套值域。
  let firstAssistantOrder: number | null = null;
  const bubbleOrders = new Map<string, number>();
  const assistantMessageId = `assistant-${batched.originalMessageId}`;

  // 真·分绿泡（2026-09-28）：对话面闲聊轮把信息块升级为独立气泡连发。
  // bubbleSplitActive 在路由决策就绪后置位（首个主回复 delta 之前，无竞态）；
  // 每个气泡独立 messageId（assistant-$traceId-bN，避开 interim- 保留前缀），
  // done 载荷带 bubbles 对账数组。非拆分轮所有字段与原协议完全一致。
  // 分配/记账逻辑见 BubbleTracker（bubble-tracker.ts，含独立单测）。
  const bubbleTracker = new BubbleTracker(assistantMessageId);
  // 统一管道（2026-11-25）：正文=流式泡（恒流式），结构化产物=done 封口附件。
  // 只要有文字 delta 就经分段器实时落屏（chat.assistant_chunk），不存在任何
  // 「关文字出口」的轮面闸；done 阶段做三件事——残差回填（已说过的句子不再
  // 重复）、剥协议标记、把卡片/媒体/renderBlocks 附加到最后一个气泡上。
  // 语音数据帧（chat.assistant_speech）同样恒流式，不设闸。

  // 发言模型（2026-10-09 重复回复根源修复）：一轮 = 一条发言（utteranceId =
  // 本轮 traceId，客户端据此把多泡归组成同一条消息）。气泡是发言的**视图分段**，
  // 分段数量不改变身份。过程话（首个工具开始执行之前的文本）在结算时若与结论
  // 语义等价或纯属无实质内容（记账轮），由装配器裁掉 → 展示侧塌缩为单条发言。
  // 设计说明见 agent/utterance-assembler.ts；不变量 I1-I5 有单测。
  const utterance = new UtteranceAssembler({ utteranceId: batched.originalMessageId });

  // 撤回 = 垃圾回收（2026-11-25 统一管道收敛）：本层机制只剩一个出口防御
  // 职责——流中出现的垃圾回显（recap echo，历史轮结论被模型复述回来）。触发
  // 时撤回已流文本（chat.stream_reset）、清空气泡账本，该轮由 assistant_done
  // 的残差回填按普通文本轮收口。模型自产结构化标记不再触发撤回——统一管道
  // 下正文恒流式，标记在 chunk 出口被 streamMarkerGuard 剥除，卡片照常 done 附加，
  // 不存在「泡在、done 翻案」。
  // 识图轮降级为普通文本轮（2026-11-10 根修）：用户发照片的回复直接以正文
  // 流式送达（照片经 visionFrames 进模型上下文，视觉模型照常作答）。不再
  // done 阶段确定性附「识图照片卡」——那会把真正的回复正文整段吞进卡片形态
  // （客户端 image_result 只渲染 caption），且照片 URL 手机端加载不出，只剩
  // 空占位 + 一句描述。
  let suppressStreamForCards = false;
  // 本轮最终正文是否被飞猪 ai-search 成稿直出覆盖（2026-12-18）：done 出口据此
  // 丢掉模型无视提示词仍流出的复述泡，只保留成稿单条正文。
  let aiSearchReplyForced = false;
  // 流式文字块已外发后命中防御闸时，用既有 chat.stream_reset 撤回已落屏的
  // 文字（不新增事件类型）；气泡账本清零后 done 以单条收口。
  let streamRetracted = false;
  const retractAndSuppressStream = (): void => {
    const wasSuppressed = suppressStreamForCards;
    suppressStreamForCards = true;
    if (!wasSuppressed && !streamRetracted) {
      streamRetracted = true;
      if (!isStale() && bubbleTracker.hasBubbles) {
        ctx.socket.send(
          JSON.stringify({
            type: ServerEventType.ChatStreamReset,
            payload: {
              sessionId: msgActor,
              messageId: assistantMessageId,
              traceId: batched.originalMessageId,
              threadId,
            },
          }),
        );
      }
    }
    // 垃圾回显已撤回：气泡账本清零（幂等），done 不再携带 bubbles——本轮
    // 就是普通的单条轮，不会出现「流式旧块 + done 新单条」并存。
    bubbleTracker.reset();
  };

  // [ts:...] 是系统注入的元数据标记，仅供 LLM 上下文使用，绝不能透出到用户可见消息。
  // 2026-09-03 收紧：此前只剥首块，后续块里模型复述的时间戳帧（含残缺帧）会直透前端。
  // 现在每个 chunk 出口都剥"帧"：
  // - stripLeadingTimestampFrames：剥块首的帧（分段器的信息块经常以复述的帧开头）；
  // - 整块恰好是一帧/一串帧（复述的帧独立成块时）→ 整块丢弃；
  // - 首块额外做全量整行清洗（兜底模型把帧复述在正文中间的行）。
  // 剥离容忍残缺帧（[ts 后断行/丢冒号），杜绝"严格正则匹配不上所以漏网"。
  // 流式标记防泄漏 guard（L2 配套，见 stream-marker-guard.ts 文件头）
  const streamMarkerGuard = createStreamMarkerGuard();
  // 后台/子代理气泡是独立 messageId 的另一路流，需各自一份 guard 状态。
  const backgroundStreamGuards = new Map<
    string,
    ReturnType<typeof createStreamMarkerGuard>
  >();
  // 语音流式数据帧（2026-11-05 二轮定稿）：把「流式」和「打字机」拆成两层。
  // 模型 delta 仍实时流经分段器与全部出口净化，净化后的增量消费两路：
  // - chat.assistant_speech：客户端逐句合成 TTS；
  // - chat.assistant_chunk：闲聊轮文字块实时落屏（块 id 与 done 的 bubbles
  //   同源，方案 C）。无逐字打字机——块是信息块粒度，不是字符。
  // 与全双工实时语音（/ws/voice-duplex 的 tts.chunk 裸 PCM）互不干扰：那条是
  // 端到端引擎自己的音频流，这条是常规聊天链路的语音回落通道。
  let speechSeq = 0;
  let speechChunkSent = false;
  const sendSpeechFrame = (
    chunk: string,
    phase: "interim" | "stream",
    final: boolean,
    finalText?: string,
  ): void => {
    if (isStale()) return;
    if (!final && chunk) speechChunkSent = true;
    speechSeq += 1;
    ctx.socket.send(
      JSON.stringify({
        type: ServerEventType.ChatAssistantSpeech,
        payload: {
          sessionId: msgActor,
          messageId: assistantMessageId,
          traceId: batched.originalMessageId,
          threadId,
          chunk,
          sequence: speechSeq,
          phase,
          final,
          // 服务端权威计数：客户端丢帧/过滤帧时也能正确决定是否整段兜底播报。
          ...(final ? { finalText: finalText ?? "", hasIncrements: speechChunkSent } : {}),
        },
      }),
    );
  };

  // 生成中过程预览（2026-12-20 协议分层）：chat.turn_progress 是否已外发。
  // 过程预览是瞬态文本，不是消息——不分配 messageId/order、不落 WAL/历史；
  // 工具调用开始（进入下一波）时整段作废并发 stream_reset 让客户端清掉预览。
  let provisionalPreviewSent = false;
  // 作废本轮已流出的过程预览与气泡账本（工具边界 / 语音兜底共用）。
  // 只清消息通道的账本，不碰语音条/卡片等正式产物。
  const dropProvisionalPreview = (reason: string): void => {
    const dropped = bubbleTracker.snapshot.length;
    if (!provisionalPreviewSent && dropped === 0) return;
    bubbleTracker.reset();
    for (const k of Array.from(bubbleOrders.keys())) {
      if (k === assistantMessageId || k.startsWith(`${assistantMessageId}-`)) bubbleOrders.delete(k);
    }
    firstAssistantOrder = null;
    firstAssistantChunkAt = null;
    provisionalPreviewSent = false;
    if (!isStale()) {
      ctx.socket.send(
        JSON.stringify({
          type: ServerEventType.ChatStreamReset,
          payload: {
            sessionId: msgActor,
            messageId: assistantMessageId,
            traceId: batched.originalMessageId,
            threadId,
          },
        }),
      );
    }
    console.info(
      `[chat] 工具边界作废过程预览（${reason}，${dropped} 块，trace=${batched.originalMessageId}）`,
    );
  };

  const sendAssistantChunk = (
    chunk: string,
    phase: "interim" | "stream" = "stream",
    meta?: StreamSegmentEmitMeta,
  ): void => {
    // 分段器回调 = 流式数据出口。全部净化照旧（时间戳帧 / 内部上下文帧 /
    // recap 回显），净化后消费两路：
    // - 语音数据帧（chat.assistant_speech，逐句合成 TTS）；
    // - 文字块（chat.assistant_chunk）：恒流式落屏（统一管道 I1），块 id 与
    //   done 的 bubbles 同源（方案 C：同一 block 身份原地升级，不重建）。
    if (isStale()) return;
    chunkSeq += 1;
    let cleanedChunk = stripLeadingTimestampFrames(chunk);
    if (chunkSeq === 1) cleanedChunk = stripAllTimestampFrameLines(cleanedChunk);
    if (isOnlyTimestampFrames(cleanedChunk)) cleanedChunk = "";
    cleanedChunk = stripInternalFrames(cleanedChunk, {
      preserveWhitespaceOnly: true,
    });
    if (!suppressStreamForCards && cleanedChunk && isRecapEchoText(cleanedChunk)) {
      retractAndSuppressStream();
    }
    cleanedChunk = streamMarkerGuard.feed(cleanedChunk);
    if (suppressStreamForCards || !cleanedChunk) return;
    if (firstAssistantChunkAt == null) firstAssistantChunkAt = Date.now();
    // 语音链路仍按信息块实时合成。
    sendSpeechFrame(cleanedChunk, phase, false);
    // 文字块：恒流式外发（统一管道：闲聊与结构化内容并存于同一轮，泡不回撤）。
    // 块边界由分段器决定（bubble:"new" 开新泡，"continue" 并回当前泡），id 由
    // BubbleTracker 统一分配。
    const blockId = bubbleTracker.appendStreamBlock(
      cleanedChunk,
      meta?.bubble !== "continue",
    );
    let blockOrder = bubbleOrders.get(blockId);
    if (blockOrder == null) {
      blockOrder = getTurnWalService().reserveOrder(msgActor);
      bubbleOrders.set(blockId, blockOrder);
    }
    if (firstAssistantOrder == null) firstAssistantOrder = blockOrder;
    // 流式文字块属可丢弃帧：弱网下缓冲堆积时跳过（done 帧带全文兜底），
    // 避免内核发送队列越堆越长把 RTT 拖到心跳超时（1006）。
    // 生成中预览帧：瞬态、不携带块 id/order，客户端只在本轮临时生成位显示，
    // 不建正式消息、不落本地库。正式消息由 done（bubbles/finalText）一次性
    // 定稿落盘——工具调用前的过程话在工具边界作废后永远不会进入正式轨道。
    provisionalPreviewSent = true;
    sendDroppable(
      ctx.socket,
      JSON.stringify({
        type: ServerEventType.ChatTurnProgress,
        payload: {
          sessionId: msgActor,
          messageId: assistantMessageId,
          traceId: batched.originalMessageId,
          threadId,
          chunk: cleanedChunk,
          sequence: chunkSeq,
          phase,
          kind: "text",
          final: false,
        },
      }),
    );
  };

  const turnEmitter: TurnEventEmitter = createTurnEventEmitter({
    send: (json) => {
      if (isStale()) return;
      ctx.socket.send(json);
    },
    enabled: getAgentRuntimeConfig().turnPanelV2.enabled,
  });

  // 会话级任务计划 → 前端步骤条（2026-10-19 P0-B）
  // plan.* 工具写入/改状态即广播，这里转成 plan_step 复用 plan-execute 的同一条
  // 管道（不需要新增 UI 协议）。按 session 覆盖式订阅：异常路径没退订也不会累积。
  // 键必须与工具层写入时一致（ToolContext.sessionId）——旧代码用 msgActor（userId），
  // 与 socket 会话键不等时会「计划写了但前端不显示」。
  try {
    getTaskPlanStore()?.subscribeSession(taskPlanKey({ sessionId: batched.sessionId, actorId: msgActor }), (ev) => {
      if (isStale() || ev.type === "clear") return;
      // 客户端只认 pending|running|ok|err|waiting（turn_state.dart:_stepStatusFromWire）
      const wireStatus = (s: string): "ok" | "pending" | "running" | "err" | "waiting" =>
        s === "done" || s === "skipped"
          ? "ok"
          : s === "failed"
            ? "err"
            : s === "running"
              ? "running"
              : s === "awaiting_confirm"
                ? "waiting"
                : "pending";
      const emitStep = (
        id: string,
        title: string,
        status: string,
        handoff?: { instruction?: string; actions?: Array<{ id: string; label: string; url?: string }> },
      ) => {
        turnEmitter.emitExecutionEvent(
          buildExecutionEventPayload({
            sessionId: msgActor,
            traceId: batched.originalMessageId,
            threadId,
            eventId: `plan-${id}-${Date.now()}`,
            kind: "plan_step",
            planStep: {
              id,
              title,
              status: wireStatus(status),
              // 交接说明随步骤下发（2026-10-19 handoff）：前端据此在步骤条上
              // 直接渲染「需要你操作」+ 按钮，不必等正文卡片。
              ...(handoff?.instruction ? { instruction: handoff.instruction } : {}),
              ...(handoff?.actions?.length ? { actions: handoff.actions } : {}),
            },
          }),
        );
      };
      // 建表/重排：整表下发（否则前端只看到第一条，用户以为就一步）
      if (ev.type === "write" || ev.type === "replan") {
        for (const s of ev.plan.steps) emitStep(s.id, s.title, s.status, s.handoff);
        return;
      }
      const step = ev.step ?? ev.plan.steps.find((s) => s.status === "running") ?? ev.plan.steps[0];
      if (step) emitStep(step.id, step.title, step.status, step.handoff);
    });
  } catch {
    /* 计划事件是增强，失败不影响主管道 */
  }

  // 交接回执的状态补发（2026-10-19 handoff）：resume 发生在点击/文字输入的
  // **上一跳**（连接层或本函数更早处），那一刻本轮还没订阅事件，done 事件发不
  // 出去——前端步骤条会一直停在「等你操作」。这里补一条 ok，把本地状态对齐。
  if (batched.planContinuation) {
    turnEmitter.emitExecutionEvent(
      buildExecutionEventPayload({
        sessionId: msgActor,
        traceId: batched.originalMessageId,
        threadId,
        eventId: `plan-continuation-${batched.planContinuation.stepId}-${Date.now()}`,
        kind: "plan_step",
        planStep: {
          id: batched.planContinuation.stepId,
          title: batched.planContinuation.stepTitle,
          status: "ok",
        },
      }),
    );
  }

  // 路由决策 & 分阶段异步开关
  // 2026-08-29：语义 LLM 路由为唯一权威（词法硬规则退出判定链，仅作其失败降级）。
  // 拉最近几条用户消息供 LLM 理解短追问（"娱乐圈的""新鲜的"）继承的话题意图；
  // 拉取失败不阻塞，LLM 路由内部对 provider 异常也有词法降级兜底。
  const cfg = getAgentRuntimeConfig();
  let recentUserTurns: string[] = [];
  let entityContextLines: string[] = [];
  let dialogStateLines: string[] = [];
  try {
    const chatSessionId = resolveTurnSessionId(
      batched.sessionId,
      msgActor,
      resolvePrimaryChatSessionId(msgActor, cfg.masterDelegation.enabled),
    );
    const current = batched.text.trim();
    // 结构化对话状态（2026-10-12 架构收敛）：上一轮的意图 + 真实执行过的工具
    // 进路由 prompt——分类器看得到执行者做过的事（「照片已交付」），不再从
    // 裸 user 原文反推「刚才发生了什么」（话题带偏的根治半边，主流 agent 的
    // 意图节点/原生 function calling 均以完整状态为决策输入）。
    dialogStateLines = dialogStateStore.promptLines(msgActor, 3);
    // 取 12 条：buildRoutePrompt 内部只注入最近 4 条给路由 LLM（语境足够），
    // 多取的部分供代码侧指代消解回溯实体（realtime 轮 search_query 的
    // entity 兜底需要更深的对话窗口，4 条内往往只有代词没有实体名）。
    recentUserTurns = getChatThreadStore()
      .thread(chatSessionId, "")
      .filter((m) => m.role === "user" && typeof m.content === "string" && m.content.trim() && m.content.trim() !== current)
      .slice(-12)
      .map((m) => (m.content as string).trim());
    // 代码侧指代消解语料（2026-09-13）：只进 search_query 实体频次统计，
    // 不进任何 prompt。实体名（如「刘浩存」）常只出现在更早的 assistant 消息
    // 与长期记忆档案里——真实线程实证：近 12 条 user 轮全是「她/我老婆」代词，
    // 实体只在 profile（「关注演员刘浩存（称「老婆」）」）与会话回顾里。
    // 线程行剥掉开头连续的 [...] 元数据标签（[ts:...|周日|...] / [session-recap]），
    // 防「周日/assistant」这类标签词以高词频污染实体频次统计（真实测试实证）。
    const threadAnyRole = getChatThreadStore()
      .thread(chatSessionId, "")
      .map((m) => (typeof m.content === "string" ? m.content : "").replace(/^(?:\[[^\]]*\]\s*)+/g, ""))
      .filter((c) => c.trim() && c.trim() !== current)
      .slice(-30);
    // 写时结构化的指代映射（「老婆是刘浩存」形态）：O(1) 精确读取，频次挖掘
    // 之外的首选实体来源（真实测试的「她→刘浩存」消解由此直达）
    const referentLines =
      getMemoryComponents()
        .factStore?.getActiveFacts(msgActor)
        .filter((f) => f.field.startsWith("指代·"))
        .map((f) => `${f.field.replace(/^指代·/, "")}是${f.value}`) ?? [];
    entityContextLines = [
      ...threadAnyRole,
      ...referentLines,
    ];
  } catch {
    recentUserTurns = [];
    entityContextLines = [];
  }
  // 轮面决策（统一决策恒对话面，见 task-router.buildUnifiedTurnDecision）。
  // 分泡门禁在决策就绪后置位——首个主回复 delta 必然晚于此（主 LLM 由本
  // Promise 之后启动），无竞态。
  const decisionPromise = batched.planContinuation
    ? Promise.resolve(buildPlanContinuationDecision())
    : deps.runtime.routeTurnForWs(msgActor, batched.text, recentUserTurns, entityContextLines, dialogStateLines);
  // turn 面板 v2 阶段 0/1（路由结果就绪后补发，不阻塞主链路）
  void decisionPromise
    .then((decision) => {
      const phasedAsyncEnabled = shouldUsePhasedAsyncConversation(batched.text, {
        enabled: cfg.interimAck.enabled,
      });
      if (cfg.turnPanelV2.enabled && phasedAsyncEnabled) {
        const t0 = Date.now();
        turnEmitter.emitTurnStarted({
          sessionId: msgActor,
          traceId: batched.originalMessageId,
          threadId,
          t0,
        });
        turnEmitter.emitIntentDetected(
          buildIntentDetectedPayload({
            sessionId: msgActor,
            traceId: batched.originalMessageId,
            threadId,
            decision,
          }),
        );
      }
      realtimeStream = process.env.AGENT_REALTIME_STREAM !== "0";
      // 统一管道下路由决策不再改写呈现出口：正文恒流式、done 恒为封口，
      // 路由结论只影响工具编排与检索缓冲，不存在「路由关文字出口」的通道。
    })
    .catch(() => {
      /* 路由决策永不 reject（内部降级）；防御性忽略 */
    });

  // 统一分段器：主回复流式 delta 按"信息块"（同话题连贯短句）切分，像真人
  // 一句一句蹦出来（GPT live 节奏）。垫词、分段、层层递进全部由此模块统一产出：
  // - 垫词 = 主回复的首个分句：仅当确认主回复还有后续内容时才作为 phase="interim"
  //   独立气泡先出现（前端渲染成独立垫词气泡），后续信息块走 phase="stream"
  //   追加到正文气泡；若整段回复只有一句，则整体走 stream 单个气泡。
  // - 信息块分段 + 段落增量去重：能一个气泡放完的合并，话题切换才切块，
  //   每块推送前剔除与已推送句级重复的内容，保证层层递进不重复。
  // - 重量上限 + 首段做结论锚：正文块数封顶（超限并入尾部块），首个信息块承载结论。
  // 全程同源（都来自主回复流式），天然连续、不重复。
  // 语音模式轮次：分段器切零停顿档。文字聊天的 400ms 块间停顿 / 800ms 首句
  // 间隔 / 首句按住是给前端打字机节奏用的；语音端（orb）拿 chunk 直接分句合成
  // TTS，这些人为停顿只会把 assistant_done 和首句 TTS 一起拖慢——语音链路
  // 的"节奏感"由真人语音本身的播放时长天然保证，不需要额外 sleep。
  // 分段器统一零停顿档（2026-09-28）：文字端原「块间 400ms / 首句后 800ms /
  // 首句按住到第二块」三个人为停顿实测把 TTFT 推到总耗时的 84%~92%（用户
  // 全程干等模型生成完才见第一个字），而前端打字机自身已有逐字节奏，服务端
  // 不再叠加 sleep；语音端（orb）拿 chunk 直接分句合成 TTS，节奏感由真人
  // 语音播放时长天然保证。
  // 实时流式开关（2026-09-05）：主回复 delta 即刻喂分段器，前端打字机/语音 TTS
  // 在生成过程中就拿到首个信息块，不再等整段生成完才推 chunk（此前 chunk 全部
  // 滞留到 reply 完成后才一次性推出，是文字链路"回复慢"的最大单点）。
  // 例外（knowledge_qa 缓冲）由上方路由 .then 里按决策改写；默认 true——
  // 首个 delta 只会在路由决策就绪后到达，此时开关必然已被赋值。
  // 2026-11-05 二轮定稿：流式恒开（delta 实时进分段器 → 语音数据帧）。
  // 退役的只是「把 chunk 落进消息列表逐字渲染」这一显示行为。
  let realtimeStream = true;
  // 语音轮保持零人工停顿档（2026-09-28 定稿）：TTS 链路不吃泡间停顿，
  // done 不被 sleep 拖慢；气泡边界照常（句子级分块对 TTS 更友好）。
  const voiceModeRound = isVoiceMode(msgActor);
  const streamSegmenter = new StreamSegmenter(
    (segment, phase, meta) => sendAssistantChunk(segment, phase, meta),
    {
      // 恒气泡分段（2026-11-25 统一管道）：每个信息块推成独立块 id（流式块
      // 即最终呈现），不再按轮次切换分段策略——闲聊与结构化内容并存于同一轮。
      bubbleMode: true,
      // 2026-09-28 去人工节奏：块间 400ms / 首句后 800ms 停顿与首句按住全部
      // 归零（文字与语音同档）。节奏交给前端打字机逐字渲染；服务端分段器只
      // 负责信息块切分与句级去重，不再引入任何 sleep。
      pauseMs: 0,
      minSegmentChars: 6,
      interimReplyGapMs: 0,
      // 所有轮次统一启用信息块分段：无论闲聊还是工具轮，回复都按信息块
      // 逐条推送，前端一条一条渲染。
      segmentationEnabled: true,
      // 信息块目标字符数（同话题短句累积到该长度切块）；正文块数上限从 8 提到 24：
      // 8 块 × 56 字 ≈ 450 字，普通长回复就会触顶，超限内容并入 tailBuffer 后在
      // flushFinal 一次性输出——长回复尾部"同时渲染"的根因。24 块 ≈ 1300 字，
      // 覆盖真实回复体量，尾部合并只对病态超长输出生效（保留为防刷屏极端阀）。
      blockCharTarget: 56,
      maxStreamSegments: 24,
      // 首句随到随发（2026-09-28 文字端同样关闭按住）：首句不再等第二块裁决，
      // 第一个完整句边界即推送——TTFT 从「第二块边界/flushFinal」提前到首个完整句。
      holdFirstSentence: false,
      // 泡间停顿（2026-12-13 用户定稿）：每泡固定 400ms，不再按字数动态计算。
      // 分泡 chunk 出站即用户看到的节奏；语音轮归零（见上方 voiceModeRound），
      // TTS 节奏由真人语音播放时长保证。
      bubbleGapMinMs: voiceModeRound ? 0 : 400,
      bubbleGapMaxMs: voiceModeRound ? 0 : 400,
      bubbleGapPerCharMs: 0,
    },
  );

  // 工具执行心跳：长工具（如 shopping.order.place 180s）执行期间定期发 chat.agent_status，
  // 让客户端状态行持续有真实进展（2026-10-28 起客户端 watchdog 已移除，操作不设
  // 时间上限；心跳保留为状态反馈，不再是「防超时」手段）。
  const TOOL_HEARTBEAT_INTERVAL_MS = 30_000;
  // 心跳总时长封顶（自本轮 turnStartedAt 起算），env TOOL_HEARTBEAT_MAX_MS 可调。
  // 本层硬超时（CHAT_TURN_TIMEOUT_MS 默认 540s）仍作为挂死轮次的最终兜底。
  const TOOL_HEARTBEAT_MAX_MS = (() => {
    const n = Number.parseInt(process.env.TOOL_HEARTBEAT_MAX_MS ?? "", 10);
    return Number.isFinite(n) && n > 0 ? n : 300_000;
  })();
  const toolHeartbeatTimers = new Map<string, NodeJS.Timeout>();
  let heartbeatLineCache: string | null = null;
  // 进度条：每个心跳累计 15%，封顶 90%（留 10% 给最终收尾），支持客户端渲染进度条
  const heartbeatPercent = new Map<string, number>();
  // 防 status line 抖动：tool loop 阶段 LLM 的每个流式 delta 都会把整段 fullText
  // 推过来，formatStatusForDisplay 经常把它剪成同一句"正在查阅历史记忆…" / "正在从网络检索相关信息…"
  // → 不去重的话单轮能连发几百次完全相同的事件，挤占通道并延长 LLM 等待窗口。
  // 这里按"格式化后的展示文案"去重：文案变了才发，文案不变直接吞掉。
  let lastStatusDisplayLine: string | null = null;
  let statusLineRepeats = 0;

  function startToolHeartbeat(toolName: string): void {
    // 已有同工具的心跳则跳过（并行工具调用时可能重名，用 timer 存在性判重）
    if (toolHeartbeatTimers.has(toolName)) return;
    const timer = setInterval(() => {
      if (isStale()) {
        stopToolHeartbeat(toolName);
        return;
      }
      // 心跳总时长封顶：心跳每 30s 重置客户端 3 分钟 watchdog，会把挂死轮次
      // 掩盖成永远"正在调用工具"。超过封顶后停止心跳，让客户端 watchdog 正常
      // 超时（合法长任务如 shopping.order.place 180s 远小于该值，不受影响）。
      if (Date.now() - turnStartedAt > TOOL_HEARTBEAT_MAX_MS) {
        console.warn(
          `[WS] tool heartbeat capped at ${TOOL_HEARTBEAT_MAX_MS}ms (tool=${toolName})，停止重置客户端 watchdog`,
        );
        stopToolHeartbeat(toolName);
        return;
      }
      // 进度条：每次心跳 +15%，封顶 90%（最终收尾时 agent-core 会再推 100%）
      const prev = heartbeatPercent.get(toolName) ?? 0;
      const next = Math.min(90, prev + 15);
      heartbeatPercent.set(toolName, next);
      // 发一条轻量 chat.agent_status 心跳，重置客户端 watchdog + 推进度
      const heartbeatLine = heartbeatLineCache ?? `正在执行 ${toolName}…`;
      ctx.socket.send(
        JSON.stringify({
          type: ServerEventType.ChatAgentStatus,
          payload: {
            sessionId: msgActor,
            messageId: assistantMessageId,
            traceId: batched.originalMessageId,
            threadId,
            phase: "live",
            line: heartbeatLine,
            percent: next,
          },
        }),
      );
    }, TOOL_HEARTBEAT_INTERVAL_MS);
    // 允许事件循环在无其他任务时退出
    timer.unref();
    toolHeartbeatTimers.set(toolName, timer);
  }

  function stopToolHeartbeat(toolName: string): void {
    const timer = toolHeartbeatTimers.get(toolName);
    if (timer) {
      clearInterval(timer);
      toolHeartbeatTimers.delete(toolName);
    }
    heartbeatPercent.delete(toolName);
  }

  function clearAllToolHeartbeats(): void {
    for (const timer of toolHeartbeatTimers.values()) {
      clearInterval(timer);
    }
    toolHeartbeatTimers.clear();
  }

  // 获取本轮 turn 名额：先本 actor 的名额（防止一个人的多会话占满全局闸），再全局名额
  const turnStartedAt = Date.now();
  let releaseTurn: (() => void) | null = null;
  try {
    releaseTurn = await acquireTurnSlots(msgActor, TURN_QUEUE_TIMEOUT, batched.originalMessageId);
  } catch {
    // 排队超时 → 返回 429 风格提示，避免客户端无限等待
    ctx.socket.send(
      JSON.stringify({
        type: ServerEventType.ChatAssistantDone,
        payload: {
          sessionId: msgActor,
          messageId: assistantMessageId,
          traceId: batched.originalMessageId,
          threadId,
          finalText: FALLBACK_TEXT_BUSY(),
          toolCalls: [],
        },
      }),
    );
    if (!isStale()) messageBatchProcessor.markReplyStarted(laneKey);
    return;
  }

  let turnSucceeded = false;
  let turnError: string | undefined;

  // 旅游规划进度流式（B2）：规划引擎各阶段经 travel-progress-bus 发布，这里按 sessionId
  // 订阅并转成 chat.agent_status 下发（phase=live，与工具心跳同一通道，前端无需新协议）。
  const unsubscribeTravelProgress = subscribeTravelProgress((event) => {
    if (event.sessionId !== msgActor || isStale()) return;
    ctx.socket.send(
      JSON.stringify({
        type: ServerEventType.ChatAgentStatus,
        payload: {
          sessionId: msgActor,
          messageId: assistantMessageId,
          traceId: batched.originalMessageId,
          threadId,
          phase: "live",
          line: event.message,
          toolName: "travel.plan-itinerary",
        },
      }),
    );
  });

  // 收集本轮实际执行的媒体搜索工具结果（search_images / search_videos）。
  // 原因：LLM 的最终回复 reply.toolName 时常为 undefined（模型在搜完图后仅输出
  // 正文，不再带工具声明），导致 extractMediaCards 拿不到 items，前端照片无法展示。
  // 这里绕开 reply.toolName，直接从 onExternalToolExecuted 捕获真实工具结果，
  // 保证 chat.assistant_done 的 mediaCards 一定有真实缩略图。
  const executedMediaToolResults: Array<{
    toolName: string;
    result: Record<string, unknown>;
  }> = [];
  // 本轮工具「中途推」的媒体卡（登录/支付二维码、验证页截图）。
  // 只挂在流式消息上的图会被 done 的定稿整条替换掉，必须在 done 时补发一次。
  const pushedMediaCards: MediaCardItem[] = [];
  // 搜索类工具（tool-loop 路径）的真实结果聚合：只用于会话状态记账与效果列表，
  // **不再建卡**（2026-11-05 定稿：搜索信息只喂模型，由模型自己总结成正文）
  const executedSearchToolResults: Array<{
    toolName: string;
    result: Record<string, unknown>;
  }> = [];
  // 天气工具（tool-loop 路径）的真实结果聚合：weather.get_local 不强制路由，
  // LLM 末轮只输出正文不带工具声明 → 单工具直跑路径拿不到回执、天气卡恒为
  // 纯文本。这里与搜索/媒体同理从回调捕获，done 阶段确定性附 weather 卡。
  const executedWeatherToolResults: Array<{
    toolName: string;
    result: Record<string, unknown>;
  }> = [];
  // 其余注册工具（wallet/calendar/shopping…）的真实结果聚合：注册表 builder
  // 同样只在单工具直跑路径（reply.toolName 有值）被消费，tool-loop 轮次全部
  // 漏卡。按执行顺序捕获，done 阶段取第一张建成功的卡；搜索/天气有专属
  // 合并附卡路径，捕获时排除防重复。
  const executedRegistryToolResults: Array<ExecutedToolReceipt> = [];
  // 提醒/日程创建·修改·删除（2026-11-07）：按 action 分流的唯一入列点是下方
  // onToolExecuted 捕获块（create/update/delete_task 进这里，list_tasks 进
  // registry 列表）——只进 effects 决策层，不重复进 registryResults（避免
  // done 阶段兜底重算二次建卡），同时供原地刷新状态机定位任务。
  const executedReminderToolResults: Array<ExecutedToolReceipt> = [];
  // 视频抓取（video.grab）的真实结果聚合：媒体标记此前只接 reply.toolName
  // 直跑路径，loop 轮次解析到可播放视频也不会带 [RENDER_AS:video] 标记。
  const executedVideoToolResults: Array<ExecutedToolReceipt> = [];
  // 执行失败的工具名：只作效果记账（空态卡已退役 2026-11-06，失败说明由正文承担）
  const executedFailedToolNames: string[] = [];
  // 语音投递轮判定（2026-12-20）：本轮成功执行的工具里只有 voice.send_message、
  // 且最终没有正文 → 这一轮的唯一回复就是语音条。模型在 tool_calls 波里先流出的
  // 「垫话」（如「大哥，这段话我给你读一遍。」）不走语音条语义，done 前要整轮撤回：
  // 否则它会以更早的 order 留在实时界面和 WAL 里，重启后还排在语音条前面。
  let voiceDeliveryToolOkCount = 0;
  let otherToolOkCount = 0;
  // 行程规划工具（tool-loop 路径）：LLM 末轮通常只输出正文不带工具声明，
  // reply.toolName/toolResult 均为空 → attachTravelItineraryCard 拿不到原始
  // 结果、行程卡永远附不上（右侧面板不自动展开）。这里从 onExternalToolExecuted
  // 捕获真实结果作为附卡数据源。
  let executedTravelPlanResult: Record<string, unknown> | undefined;
  // 本轮是否尝试过规划工具（成功与否都算）：失败时 executedTravelPlanResult 保持
  // undefined，但没有这个标记，done 阶段的手写行程兜底会对失败轮再补跑一次，
  // 用户承受双重 10~30s 等待。
  let executedTravelPlanAttempted = false;
  // 「边说边出图」已推送过的媒体地址集合：跨工具批去重，避免同一张图被推两次
  const sentEarlyMediaKeys = new Set<string>();
  // 「工具一返回就弹结构化卡」已推送过的卡键（cardId|cardType）：工具结果一到
  // 立即经 chat.media_ready 把结构化卡（type:"card"）推给客户端实时渲染，
  // 不等 done 帧；done 由 applyDeterministicCards 走同一份回执重新建卡定稿。
  const sentEarlyStructuredCardKeys = new Set<string>();
  // 「边说边出图」按组预算（2026-10-10）：与 done 阶段 trimMediaCardsByTopic 的
  // maxPerGroup=4 同规则、同分组键（groupTitle）跨批累计——保证最终 mediaCards
  // 恒为已早推内容的前缀（只增不换），根治「流式中一组照片、落定换成另一组」。
  const EARLY_MEDIA_MAX_PER_GROUP = 4;
  const earlyMediaGroupCounts = new Map<string, number>();
  // 方案1：不再把流式 delta 逐段喂入分段器（多段流/工具边界会打断 heldFirst 导致
  // 多个垫词、顺序错乱、语义重复）。仅累积原始流式文本作兜底，最终只把"最终文本"一次性
  // 喂入分段器，保证：垫词恰好一个、信息块按最终文本顺序、层层递进不重复。
  let streamedText = "";

  // 旅游规划确定性入口（2026-12-18 根因修复）：去路由化后「要不要调
  // travel.plan-itinerary」全靠模型在 27 个可见工具里自选，真实对话实测 5 次
  // 提问仅 1 次命中（其余：先反问日期预算 / 改走 travel_booking 报价卡 /
  // 改走 travel.search-poi 自己手写行程）。命中判据时服务端直接把它并入
  // forcedSkills：注入「本轮指定技能」硬约束 + 保证工具可见 + 允许手写兜底。
  const autoTravelPlanRequested = looksLikeTravelPlanRequest(batched.text);
  const effectiveForcedSkills = autoTravelPlanRequested
    ? [...new Set([...(batched.forcedSkills ?? []), "travel.plan-itinerary"])]
    : batched.forcedSkills;
  if (autoTravelPlanRequested) {
    console.log(
      `[travel-plan-gate] 命中行程规划诉求 → 强制 travel.plan-itinerary（${batched.originalMessageId}）`,
    );
  }

  try {
    // 明日预览数据面（P3 前移，2026-11-07）：生成**前**就发起取数（不 await、
    // 不阻塞流式开场；内部 2.5s 超时）。同一份 Promise 两处消费——
    // 工具循环综合阶段判定 pre 场景（边界进 prompt）、done 出口注入渲染层，
    // 全程只取一次数；此前出口二次调用 resolvePreviewPayloads 会重复取数。
    const previewPayloadsPromise = resolvePreviewPayloads(ctx.sessionId, batched.text);
    // 硬超时兜底：挂死时 abort 本轮 controller（中断 LLM 流式请求）并抛错，
    // 让 catch/finally 路径释放 turn 槽位与全部定时器（见 withTurnHardTimeout 注释）。
    const chatTurnTimeoutMs = resolveChatTurnTimeoutMs();
    const reply = await withTurnHardTimeout(
      deps.runtime.handleUserMessage(msgActor, batched.text, {
      chatUserMessageId: batched.originalMessageId,
      userId: batched.userId,
      agentAccessMode: parseAgentAccessMode(batched.agentAccessMode),
      clientIp: batched.clientIp,
      clientLocation: batched.clientLocation,
      deviceClass: batched.deviceClass,
      ...(effectiveForcedSkills?.length ? { forcedSkills: effectiveForcedSkills } : {}),
      ...(batched.visionFrames?.length ? { visionFrames: batched.visionFrames } : {}),
      interruptedContext: batched.interruptedContext,
      sessionId: typeof batched.sessionId === "string" ? batched.sessionId : undefined,
      signal: turnAbortController.signal,
      routeDecision: decisionPromise,
      // 生成前渲染场景数据面（P3 前移）：未决 Promise 透传，工具循环综合阶段
      // 才 await 判定 pre 场景；done 出口复用同一份已决值。
      renderPayloads: previewPayloadsPromise,
      // 任务面异步收尾（2026-09-08）：plane=task 派发后台任务后本轮立即结束，
      // 对话窗回到空闲态；结果由后台完成后以 source=task_plane 独立消息回灌。
      taskPlaneAsync: true,
      // 中途推卡：工具执行中把二维码等媒体即时挂到当前流式回复（chat.media_ready，
      // 复用「边说边出图」客户端渲染路径）；购物登录/支付扫码等待期间用户可实时看到。
      // 同时收进 pushedMediaCards：done 帧必须再带一次——客户端以 done 的
      // mediaCards 为定稿，只在流式挂着的图会在收尾时被整条消息替换掉（历史事故：
      // 服务端说「二维码已推到聊天」，用户却一张没收到）。
      pushMediaCards: (cards) => {
        // 落账先行：即使此刻回合已判 stale，done 帧仍会带上这批卡（客户端以
        // done 的 mediaCards 为定稿），不能让「已产出但没进定稿」的图凭空消失。
        for (const c of cards) {
          pushedMediaCards.push(c as unknown as MediaCardItem);
        }
        // 返回 false 让调用方（二维码推送等）知道**这一刻没真正送达**：模型的
        // 回执文案据此改口，不再宣称「已推到你聊天里」（2026-11-19 真机事故：
        // 用户收到「二维码已推送」却一张没有，链路里所有失败都被静默吞掉）。
        if (isStale()) return false;
        try {
          ctx.socket.send(
            JSON.stringify({
              type: "chat.media_ready",
              payload: {
                sessionId: msgActor,
                messageId: assistantMessageId,
                traceId: batched.originalMessageId,
                threadId,
                cards,
              },
            }),
          );
          return true;
        } catch {
          /* 中途推卡失败不阻塞工具执行；done 帧仍会兜底带上 */
          return false;
        }
      },
      // 浏览器工作预览帧（2026-11-12）：agent_browser 无头执行每步后推页面截图，
      // 手机端右上角悬浮窗据此实时展示「Agent 正在控制浏览器」。单连接直发、
      // 不进聊天流（与 media_ready 不同，不落消息、不参与 done 对账）。
      pushBrowserPreview: (frame) => {
        // 预览帧不属于回合产出：扫码登录等场景页面会比回合活得更久（留驻页
        // 等用户扫码，最长 5 分钟）。按回合收口判定会让悬浮窗在用户扫码途中
        // 熄灭（2026-11-20 用户要求「整件事做完才关」）。只按连接存活判定。
        // 背压丢弃（2026-11-20 修「手机端内置浏览器还是断的」）：弱网下发送
        // 速度跟不上出帧速度，旧帧在内核/WS 发送缓冲里越堆越多，RTT 被拖到
        // 心跳 pong 超时 → 连接被掐（1006）。预览帧是可丢弃的直播画面——
        // 发送缓冲堆积时直接丢本帧保连接，下一帧再来；语音/卡片等关键帧
        // 不走这条路，不受影响。
        const result = sendDroppable(
          ctx.socket,
          JSON.stringify({
            type: "agent.browser.preview",
            payload: {
              sessionId: msgActor,
              traceId: batched.originalMessageId,
              threadId,
              action: frame.action,
              url: frame.url,
              imageBase64: frame.imageBase64,
              mode: frame.mode,
              browserSessionId: frame.sessionId,
            },
          }),
          96_000,
        );
        // 返回 false = 连接失效：连续预览流据此立即自停（不空烧）。
        return result !== "failed";
      },
      onAssistantDelta: (delta) => {
        // 模型上游 stream:true → delta 实时到达 → 即刻喂分段器（信息块切分 +
        // 句级去重）→ 出口净化 → 语音数据帧。全程流式，只是不落文字气泡。
        // 同时累积原始流式文本供最终文本兜底；AGENT_REALTIME_STREAM=0 的应急
        // 缓冲模式下只累积、不喂（此时语音退化为 final 帧整段合成）。
        if (isStale()) return;
        streamedText += delta;
        if (realtimeStream && delta) {
          streamSegmenter.feed(delta);
        }
      },
      onExternalToolExecuteStart: (info) => {
        if (isStale()) return;
        // 发言模型：首个工具开始执行 = 过程话阶段截止，此后产出均为结论。
        // 先等分段器把已喂入的过程话发完（分发是异步串行的，不设屏障会与仍在
        // 链上的过程话乱序 → 过程话被误判为结论、塌缩裁决失效）。
        // 调工具前已经流出的文字都是过程预览（如「我给你读一遍」），不是本轮
        // 正式回复：工具边界处把预览从消息轨道整段作废，最终回答从干净账本
        // 重新流式/定稿；发 stream_reset 让客户端清掉临时预览。
        void streamSegmenter
          .awaitPending()
          .then(() => {
            streamSegmenter.resetForToolBoundary();
            dropProvisionalPreview(`tool:${info.toolName}`);
            utterance.noteToolStart(info.toolName);
          })
          .catch(() => utterance.noteToolStart(info.toolName));
        // 方案1：不再需要 markToolBoundary——分段器只在最终文本一次性喂入时才裁决，
        // 工具边界不会再产生垫词碎片。
        wireToolExecuteStart(
          {
            sessionId: msgActor,
            traceId: batched.originalMessageId,
            threadId,
            assistantMessageId,
            send: (json) => ctx.socket.send(json),
          },
          info,
        );
        // 启动工具执行心跳：每 30s 发一次 chat.agent_status，
        // 防止单个长工具（如 shopping.order.place 180s）执行期间客户端 watchdog 超时。
        startToolHeartbeat(info.toolName);
      },
      onExternalToolExecuted: (info) => {
        if (isStale()) return;
        // 复合工具语义归一：下游媒体卡/搜索卡/状态/效果表全部按真实执行器名匹配
        // （web_search + action=images → search_images）；非复合工具原样。
        const effectiveTool = info.effectiveTool ?? info.toolName;
        if (info.ok) {
          if (isVoiceDeliveryToolName(info.toolName)) voiceDeliveryToolOkCount += 1;
          else otherToolOkCount += 1;
        }
        // 发言模型：登记工具名（直跑路径可能只有完成回调、没有 start 回调）
        utterance.noteToolExecuted(info.toolName);
        wireToolExecuted(
          {
            sessionId: msgActor,
            traceId: batched.originalMessageId,
            threadId,
            assistantMessageId,
            send: (json) => ctx.socket.send(json),
          },
          info,
        );
        // 清除工具执行心跳
        stopToolHeartbeat(info.toolName);
        if (!info.ok) {
          executedFailedToolNames.push(effectiveTool);
        }
        // 捕获搜索类工具的真实结果（仅记账/效果列表，不建卡：搜索信息只喂模型）
        if (
          info.ok &&
          info.result &&
          effectiveTool === "search_web"
        ) {
          executedSearchToolResults.push({
            toolName: effectiveTool,
            result: info.result as Record<string, unknown>,
          });
          // 卡片轮正文照常流式（2026-11-25 统一管道），回执只负责捕获
          // 供 done 附加卡片，不再反写流式状态（反应式扣流闸已退役）。
        }
        // 捕获天气工具的真实结果，供 done 阶段确定性附 weather 卡（L1，与搜索同理）
        if (info.ok && info.result && effectiveTool === "weather.get_local") {
          executedWeatherToolResults.push({
            toolName: effectiveTool,
            result: info.result as Record<string, unknown>,
          });
        }
        // calendar 回执单入列（2026-11-12 根修，一条回执恰好进一个列表）：
        //   - create/update/delete_task → reminder 列表（提醒确认卡唯一事实源；
        //     改/删成功只用于把历史卡原地刷新，绝不追加新卡）；
        //   - list_tasks（日程列表卡）→ registry 列表（tool-card-registry 建卡）。
        // 此前复合化后 create 回执同时进两个列表，done 阶段 registryResults
        // 兜底重算让提醒场景二次命中，叠加易变 cardId 去重失效 → 两端双卡。
        if (info.ok && info.result && effectiveTool === "calendar") {
          const action = typeof (info.result as Record<string, unknown>).action === "string"
            ? (info.result as Record<string, unknown>).action as string
            : "";
          const receipt = { toolName: effectiveTool, result: info.result as Record<string, unknown> };
          if (action === "create" || action === "update_task" || action === "delete_task") {
            executedReminderToolResults.push(receipt);
          } else {
            executedRegistryToolResults.push(receipt);
          }
        }
        // 捕获其余注册工具（wallet/shopping…）的真实结果（L1，同上）。
        // calendar 已按 action 在上方分流，这里不再重复捕获。
        if (
          info.ok &&
          info.result &&
          effectiveTool !== "calendar" &&
          lookupToolCardBuilder(effectiveTool) &&
          effectiveTool !== "search_web" &&
          effectiveTool !== "weather.get_local"
        ) {
          executedRegistryToolResults.push({
            toolName: effectiveTool,
            result: info.result as Record<string, unknown>,
          });
          // 工具一返回就弹结构化卡（购物比价候选卡）：结果到手立即经
          // chat.media_ready 推 type:"card" 的结构化卡，客户端实时按结果卡
          // 渲染，不再等模型第二轮把 finalText + done 帧写完（省约 1.8s）。
          // 不进 pushedMediaCards：done 帧由同一份回执经 applyDeterministicCards
          // 重新建卡定稿（cardId 内容寻址，两端形态一致），避免双份卡。
          if (
            effectiveTool === "shopping.compare" ||
            effectiveTool === "shopping.compare.prices"
          ) {
            try {
              const payload = buildToolCard(
                effectiveTool,
                info.result as Record<string, unknown>,
              );
              const cardJson = payload ? toClientCardJson(payload) : null;
              const cardKey = cardJson
                ? `${String(cardJson.cardId ?? "")}|${String(cardJson.cardType ?? "")}`
                : "";
              if (cardJson && cardKey && !sentEarlyStructuredCardKeys.has(cardKey)) {
                sentEarlyStructuredCardKeys.add(cardKey);
                ctx.socket.send(
                  JSON.stringify({
                    type: ServerEventType.ChatMediaReady,
                    payload: {
                      sessionId: msgActor,
                      messageId: bubbleTracker.outboundDoneMessageId,
                      traceId: batched.originalMessageId,
                      threadId,
                      cards: [{ type: "card", ...cardJson }],
                    },
                  }),
                );
              }
            } catch {
              /* 流式推卡失败静默忽略：done 帧仍会正常带卡 */
            }
          }
        }
        // 捕获视频工具的真实结果，供 done 阶段附加 [RENDER_AS:video] 媒体标记
        // （video.grab=贴链接解析 / video.find=按内容找视频直接出可播流）
        if (
          info.ok &&
          info.result &&
          (effectiveTool === "video.grab" || effectiveTool === "video.find")
        ) {
          executedVideoToolResults.push({
            toolName: effectiveTool,
            result: info.result as Record<string, unknown>,
          });
        }
        // 捕获媒体搜索工具的真实结果，供 done 阶段构建 mediaCards（见上方说明）
        if (isTravelPlanTool(effectiveTool, info.result as Record<string, unknown> | undefined)) {
          // 尝试标记（成功与否都算）：手写行程兜底对已尝试轮不再补跑
          executedTravelPlanAttempted = true;
          if (info.ok && info.result) {
            executedTravelPlanResult = info.result as Record<string, unknown>;
          }
        }
        // 捕获媒体搜索工具的真实结果，供 done 阶段构建 mediaCards。
        // 执行完即早推卡片（边说边出图），done 时聚合成结构化卡 + renderBlocks。
        if (
          info.ok &&
          info.result &&
          (effectiveTool === "search_images" ||
            effectiveTool === "search_images_batch" ||
            effectiveTool === "search_videos")
        ) {
          executedMediaToolResults.push({
            toolName: effectiveTool,
            result: info.result as Record<string, unknown>,
          });
          // 边说边出图：媒体工具一执行完，先把该批照片结构化推给前端，
          // 前端插到当前流式正文下方实时展示；done 时再按 renderBlocks 校正顺序。
          try {
            const earlyCards = dedupMediaCards(
              extractMediaCards(
                effectiveTool,
                info.result as Record<string, unknown>,
              ),
            ).filter((c) => {
              const key = (c.thumbnailUrl || c.mediaUrl || "").trim();
              if (!key || sentEarlyMediaKeys.has(key)) return false;
              // 按组预算：与 done 阶段裁剪同规则，同组超预算的不再早推
              //（也不占用 sentEarlyMediaKeys，留给 done 阶段聚合裁决）
              const group = (c.groupTitle ?? "").trim();
              const used = earlyMediaGroupCounts.get(group) ?? 0;
              if (used >= EARLY_MEDIA_MAX_PER_GROUP) return false;
              earlyMediaGroupCounts.set(group, used + 1);
              sentEarlyMediaKeys.add(key);
              return true;
            });
            if (earlyCards.length > 0) {
              ctx.socket.send(
                JSON.stringify({
                  type: ServerEventType.ChatMediaReady,
                  payload: {
                    sessionId: msgActor,
                    // 边说边出图挂到「当前正在流的那个泡」上（分泡轮为末泡 id，
                    // 单泡/未流轮回落基础 id），与文字块落屏位置一致。
                    messageId: bubbleTracker.outboundDoneMessageId,
                    traceId: batched.originalMessageId,
                    threadId,
                    cards: earlyCards,
                  },
                }),
              );
            }
          } catch {
            /* 边说边出图为可选增强，失败静默不阻塞主流程 */
          }
        }
      },
      onBackgroundAssistantDelta: (info) => {
        // 后台/子代理是独立 messageId 的另一路流：文字不打打字机（内容由
        // onBackgroundAssistantDone 一次性下发），也不进当前对话的语音播报，
        // 避免后台任务插话打断正在朗读的主回复。模型上游仍是流式生成。
        void info;
        return;
      },
      onBackgroundAssistantDone: (info) => {
        if (isStale()) return;
        // 流式 guard 已随流式回复一并退役；finalText 即唯一正文。
        backgroundStreamGuards.delete(info.messageId);
        // 后台气泡同样从正文剥离 NEXT_UP 块；建议仍随 done 下发成可点胶囊。
        const nextUp = extractNextUpSuggestions(info.finalText ?? "");
        ctx.socket.send(
          JSON.stringify({
            type: ServerEventType.ChatAssistantDone,
            payload: {
              sessionId: msgActor,
              messageId: info.messageId,
              traceId: batched.originalMessageId,
              threadId,
              finalText: stripBubbleSplitMarkers(nextUp.text),
              toolCalls: [],
              source: info.source,
              ...(nextUp.followups.length > 0 ? { followups: nextUp.followups } : {}),
            },
          }),
        );
      },
      onAgentPhaseStatus: (line) => {
        if (isStale()) return;
        const displayLine = formatStatusForDisplay(line);
        if (!displayLine) return;
        // 去重：同一句展示文案不重复推送（tool loop 每个 delta 都会调一次）
        if (displayLine === lastStatusDisplayLine) {
          statusLineRepeats += 1;
          // 重复超过 20 次（约略估算同一 LLM 轮次上限）就彻底吞掉，避免：
          //   1) WS 通道被同一文案挤爆
          //   2) 客户端 watchdog 始终不超时（chat.agent_status 本身在重置 watchdog），
          //      而真正的 chat.assistant_done 因为 LLM 卡在同一句 status 而发不出
          //   3) 用户在前端看到 LLM 永远在"正在查阅历史记忆…"，超 90s 后被前端兜底成"没听清"
          if (statusLineRepeats > 20) return;
          // 20 次以内仍保留心跳语义（重置 watchdog），但不再 emit event
        } else {
          lastStatusDisplayLine = displayLine;
          statusLineRepeats = 0;
        }
        // 更新心跳文案缓存，让后续心跳更有上下文感
        heartbeatLineCache = displayLine;
        embodimentThinking(msgActor, (json) => ctx.socket.send(json), displayLine, {
          phase: "live",
          source: "agent_status",
        });
        ctx.socket.send(
          JSON.stringify({
            type: ServerEventType.ChatAgentStatus,
            payload: {
              sessionId: msgActor,
              messageId: assistantMessageId,
              traceId: batched.originalMessageId,
              threadId,
              phase: "live",
              line: displayLine,
            },
          }),
        );
        // v2：plan_execute 的阶段进度（"正在分析任务…"等）也按 log 下发
        turnEmitter.emitExecutionEvent(
          buildExecutionEventPayload({
            sessionId: msgActor,
            traceId: batched.originalMessageId,
            threadId,
            eventId: `phase-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            kind: "log",
            log: displayLine,
          }),
        );
      },
      onPlanReady: (plan) => {
        if (isStale()) return;
        // v2：plan_execute 计划生成后，对每个 step 发 plan_step(status=pending)
        for (const step of plan.steps) {
          turnEmitter.emitExecutionEvent(
            buildExecutionEventPayload({
              sessionId: msgActor,
              traceId: batched.originalMessageId,
              threadId,
              eventId: `plan-${step.id}-${Date.now()}`,
              kind: "plan_step",
              planStep: {
                id: step.id,
                title: step.intent,
                status: "pending",
              },
            }),
          );
        }
        // 执行开始后，把所有 step 标记为 running（当前架构是一次性执行，非逐步）
        // 若未来拆成逐步执行，应在每步开始/完成时单独发 running/ok
        // 这里先发一条 running 表示整体进入执行
        if (plan.steps.length > 0) {
          turnEmitter.emitExecutionEvent(
            buildExecutionEventPayload({
              sessionId: msgActor,
              traceId: batched.originalMessageId,
              threadId,
              eventId: `plan-running-${Date.now()}`,
              kind: "plan_step",
              planStep: {
                id: plan.steps[0].id,
                title: plan.steps[0].intent,
                status: "running",
              },
            }),
          );
        }
      },
    }),
      chatTurnTimeoutMs,
      () => {
        console.error(
          `[WS] chat turn hard timeout (${chatTurnTimeoutMs}ms), actor=${msgActor}，abort 本轮并释放并发槽位`,
        );
        try {
          turnAbortController.abort();
        } catch {
          /* ignore */
        }
      },
    );

    if (isStale()) return;

    // 主回复流结束后的分段器收尾（2026-11-05 二轮定稿，2026-11-23 方案 C）。
    //
    // 关键：**不再把最终文本喂回分段器**。流式增量在生成过程中已实时下发成
    // 语音数据帧与文字块，若收尾再把 finalFeed 整段喂一次，TTS/文字都会复播
    // 一遍。收尾只放行 guard 缓冲里误扣的残段与分段器尾部半句。
    // done 按流式块 id 对账定稿（bubbles 数组），不再整段重建气泡。
    const finalFeedRaw = (reply.text && reply.text.trim()) ? reply.text : streamedText;
    const finalFeed = stripAllTimestampFrameLines(finalFeedRaw);

    // 主回复流结束：放行 guard 中误扣的非标记残段 + 分段器缓冲里的尾部半句，
    // 让语音播报不丢最后一句；标记/卡片块内容 flush 时已丢弃。
    const guardResidual = streamMarkerGuard.flush();
    if (guardResidual) streamSegmenter.feed(guardResidual);
    await streamSegmenter.flushFinal();

    // 发言结算（2026-10-09 重复回复根源修复）：本轮唯一发言在此定稿。
    // - 检索轮两段保留：它们是同一条发言的两个分段，客户端按 utteranceId
    //   归组渲染（头像/名字只出现一次），"先应一句、停顿、再细说"的节奏不受损。
    // - 过程话吸收（collapse）已随 done 塌缩通道退役（2026-11-25 统一管道）：
    //   已流式即定稿，呈现层不再删除已落屏内容；结算结果只做观测（done.utterance
    //   遥测字段），不再改写呈现。记账轮的双短泡是「先应一句、再办一句」的真实
    //   节奏，由 utteranceId 归组成同一条发言。
    const utteranceSettlement: UtteranceSettlement = utterance.settle(finalFeed);

    if (isStale()) return;

    let toolResult: { ok: boolean; result?: Record<string, unknown> } | undefined;
    if (reply.toolName && reply.toolInput) {
      if (isStale()) return;
      ctx.socket.send(
        JSON.stringify({
          type: ServerEventType.ToolCall,
          payload: {
            toolName: reply.toolName,
            input: reply.toolInput,
            traceId: batched.originalMessageId,
            threadId,
          },
        }),
      );
      const startedAt = Date.now();
      toolResult = reply.toolResult
        ? { ok: true, result: reply.toolResult }
        : await deps.runtime.runToolIfNeeded(msgActor, reply, {
            chatUserMessageId: batched.originalMessageId,
            userId: batched.userId,
            agentAccessMode: parseAgentAccessMode(batched.agentAccessMode),
            clientIp: batched.clientIp,
            clientLocation: batched.clientLocation,
          });
      if (isStale()) return;
      // 直跑路径（不经 onExternalToolExecuted）同样计入语音投递轮判定。
      if (toolResult.ok) {
        if (isVoiceDeliveryToolName(reply.toolName)) voiceDeliveryToolOkCount += 1;
        else otherToolOkCount += 1;
      }
      ctx.socket.send(
        JSON.stringify({
          type: ServerEventType.ToolResult,
          payload: {
            toolName: reply.toolName,
            ok: toolResult.ok,
            result: toolResult.result ?? {},
            traceId: batched.originalMessageId,
            threadId,
            durationMs: Date.now() - startedAt,
          },
        }),
      );
    }

    let finalText = reply.text.trim();
    // 分泡协议 v2（2026-12-22）：<<<SPLIT>>> 是给流式切条用的协议标记，不是正文。
    // 流式阶段由 StreamSegmenter 消费掉；定稿文本（done/信封/语音兜底/WAL/历史/
    // 线程快照）用的是模型原文 reply.text，这里必须同口径剥掉，否则标记会随
    // 定稿外泄，或让 composeDoneBubbles 误判「定稿≠已流文本」重复追加一泡。
    finalText = stripBubbleSplitMarkers(finalText);

    // 错字归一化：模型偶发用单个「—」冒充量词「一」（deepseek 破折号习惯），
    // 发送前修掉（不动合法的「——」）。
    finalText = normalizeDashTypos(finalText);

    // 工具成功但 LLM 末轮没出正文时，用工具结果文本作为回复（不再用合成的"已查到见上面"）。
    // 真实数据比提示语更有价值——用户能看到工具到底返回了什么。
    // 2026-11-09 放宽：不再要求 `!chunkSeq`。finalText 为空意味着模型整轮没产出
    // 任何可用正文，此时已流出的只有工具波确认语/被元句过滤器拦下的内容——
    // 确认语+数据投影是期望的两段式（先应一句、再给结果），不构成重复。
    // 若真有正文流出，reply.text 非空，根本走不进这个分支。
    if (!finalText && reply.toolName && toolResult?.ok && toolResult.result) {
      const toolResultText = formatToolResultAsReply(reply.toolName, toolResult.result);
      if (toolResultText) finalText = toolResultText;
    }
    // 新主链路（2026-12-14）：一次飞猪 ai-search 的成稿经服务端「解析 → 精简 →
    // 自己的模型润色 → 按自有格式重排」后的 Markdown 直出，不能被 LLM 复述盖掉。
    // 2026-12-19：不再追加固定的大交通追问尾注（用户反馈只要精简后的成稿）。
    if (
      isTravelPlanTool(reply.toolName, toolResult?.result as Record<string, unknown> | undefined) &&
      toolResult?.ok &&
      typeof (toolResult.result as Record<string, unknown> | undefined)?.markdown === "string"
    ) {
      const aiResult = toolResult.result as { markdown: string; destination?: string };
      finalText = aiResult.markdown.trim();
      aiSearchReplyForced = true;
    }

    // 决策层输入：本轮全部真实执行（直跑回执 + loop 捕获 + 失败），
    // 卡的取舍与正文形态只由这一份列表驱动。
    const turnEffects: TurnEffect[] = [];
    for (const list of [
      executedMediaToolResults,
      executedSearchToolResults,
      executedWeatherToolResults,
      executedReminderToolResults,
      executedRegistryToolResults,
      executedVideoToolResults,
    ]) {
      for (const mt of list) {
        turnEffects.push({
          tool: mt.toolName,
          status: effectStatusOf(mt.result),
          result: mt.result,
        });
      }
    }
    if (
      reply.toolName &&
      toolResult?.ok &&
      toolResult.result &&
      !turnEffects.some((e) => e.tool === reply.toolName)
    ) {
      turnEffects.push({
        tool: reply.toolName,
        status: effectStatusOf(toolResult.result),
        result: toolResult.result as Record<string, unknown>,
      });
    }
    if (
      reply.toolName &&
      toolResult &&
      !toolResult.ok &&
      !executedFailedToolNames.includes(reply.toolName)
    ) {
      turnEffects.push({ tool: reply.toolName, status: "error" });
    }
    for (const tool of executedFailedToolNames) {
      if (!turnEffects.some((e) => e.tool === tool)) {
        turnEffects.push({ tool, status: "error" });
      }
    }
    // 空轮收尾投影（2026-11-09，配「零兜底」铁律）：LLM 整轮未产出正文（主要形态：
    // 轮末波以 tool_calls 收尾或空 content，tool-loop 波次耗尽 return ""）
    // 时，不再交付空文本——从本轮**成功的**工具回执做确定性投影
    // （formatToolResultAsReply 拼现成数据，零 LLM、不产生第二稿，不违反
    // 「已流式即定稿」），保证终态必含 assistant(content)。没有任何成功回执
    // 时才如实空收尾（撤泡路径）。
    if (!finalText && turnEffects.length > 0) {
      for (const eff of turnEffects) {
        if (eff.status !== "ok" || !eff.result) continue;
        const projected = formatToolResultAsReply(eff.tool, eff.result);
        if (projected) {
          finalText = projected;
          break;
        }
      }
    }
    const mediaCardCount = turnEffects.reduce((count, effect) => {
      if (!effect.result) return count;
      if (!SEARCH_MEDIA_TOOL_NAMES.has(effect.tool)) return count;
      return count + extractMediaCards(effect.tool, effect.result).length;
    }, 0);

    const processor = getToolResultProcessor();
    // 明日预览数据面：复用生成前发起的那份取数（已 settle，await 零等待），
    // 不再二次调用 resolvePreviewPayloads——两处各取一次会让 digest 双份/漂移。
    const previewPayloads = await previewPayloadsPromise.catch(() => undefined);
    // 出口信封的场景 meta 回传（2026-11-09）：场景信息在 meta.sceneId 上，
    // 不回传则 done 帧从 finalText 重拼信封时场景信息丢失。
    let doneSceneMeta:
      | {
          sceneId: string;
          failures: string[];
          preSceneIds: string[];
          bodyRewritten: boolean;
        }
      | undefined;
    finalText = processor.processAssistantText(finalText, {
      userText: batched.text,
      // 统一管道（2026-11-25）：WS 流式轮恒走 cards-only 渲染——正文形态
      // 已在流式阶段定稿（不接管正文，折叠/引用/结构化重排会让已流式正文
      // 翻案）；done 只做封口附加。full 模式仅供非流式调用方使用。
      textLane: "bubble",
      toolName: reply.toolName,
      toolResult:
        toolResult?.ok && toolResult.result
          ? (toolResult.result as Record<string, unknown>)
          : undefined,
      effects: turnEffects,
      mediaCardCount,
      renderPayloads: previewPayloads,
      onRenderEnvelope: (envelope) => {
        doneSceneMeta = { ...envelope.meta };
      },
    });
    // 旅游行程确定性附卡：工具返回已瘦身，LLM 口头回复不再携带明细、也写不出
    // 能被切卡的逐日列表，卡片由代码直接从行程原始数据生成（autoOpen=false，
    // 行程以回复末尾的独立规划卡呈现：卡面直接逐日展示安排，不自动弹出双面板，
    // 用户点卡片按钮可进面板看完整明细；卡片保留在消息中供回看）。
    // 回执裁决统一走 resolveTravelReceipt：直跑回执 / onToolExecuted 捕获 /
    // 冷层近窗回捞三路归一——此前 reply.toolName 是其他工具（如
    // travel.destination-info）会短路掉冷层回捞，行程卡整轮漏发；
    // planId 补全量数据由 attachTravelItineraryCard 内部完成。
    let travelReceiptResolution = resolveTravelReceipt({
      actorId: msgActor,
      replyToolName: reply.toolName,
      replyToolResult:
        toolResult?.ok && toolResult.result
          ? (toolResult.result as Record<string, unknown>)
          : undefined,
      executedReceipt: executedTravelPlanResult,
      goal: batched.text,
      finalText,
    });
    // 手写行程确定性兜底（2026-10-08）：模型把完整行程手写成 markdown 却没调
    // travel.plan-itinerary → 行程卡整轮缺席（travel-plans 落盘自 9/28 零新增的
    // 实证，手机/桌面行程卡点击界面形同虚设）。双闸检测（领域词 × 行程表结构）
    // 命中且本轮没尝试过规划工具时，代码强制补跑一次规划，回执走下方
    // attachDeterministicCards 原链路附卡；规划阶段进度经 travel-progress-bus
    // 照常下发，用户端可见「正在规划行程」。
    // intent 闸（2026-10-10 词表判定退役）：结构检测器会被「回复里引用旧方案」
    // 的轮次误命中（「你叫我什么？」答句回扣方案A/B/C 被强制补跑规划）——
    // 模型判定本轮非旅行话题（travel_query=false）时不再补跑。understanding
    // 缺省（路由失败）保持旧行为：双闸检测自身误报率低，不因路由抖动丢卡。
    const routeDecision = await decisionPromise.catch(() => undefined);
    const routeUnderstanding = routeDecision?.understanding;
    // 显式技能调用（2026-12-09）：手写行程兜底只在用户本轮点名了旅游规划技能时
    // 生效。未点名时「周末周边」这类轻量行程按普通 markdown 交付，不再被强制
    // 升级成完整行程卡——是否走重技能由用户选择，不由内容猜测。
    const forcedTravelSelected = (effectiveForcedSkills ?? []).some(
      (s) => s === "travel.plan-itinerary" || s.startsWith("travel."),
    );
    // 确定性兜底（2026-12-18 二次加固）：主聊天判据已判定这是行程规划诉求，但模型
    // 这一轮压根没调 travel.plan-itinerary（实测仍会先反问日期预算，或调别的工具
    // 敷衍两句）→ 不再等 finalText 长得像手写行程，代码直接补跑规划成稿并接管正文。
    const autoTravelPlanFallback = autoTravelPlanRequested && !executedTravelPlanAttempted;
    if (
      autoTravelPlanFallback ||
      (forcedTravelSelected &&
        !executedTravelPlanAttempted &&
        !travelReceiptResolution.toolName &&
        routeUnderstanding?.travelQuery !== false &&
        looksLikeHandwrittenItinerary(finalText))
    ) {
      const forcedInput = batched.text.trim() || "规划行程";
      const forcedDays = sniffItineraryDays([batched.text, finalText]);
      const forcedToolInput = {
        input: forcedInput,
        ...(forcedDays ? { days: forcedDays } : {}),
      };
      if (isStale()) return;
      const forcedStartedAt = Date.now();
      ctx.socket.send(
        JSON.stringify({
          type: ServerEventType.ToolCall,
          payload: {
            toolName: "travel.plan-itinerary",
            input: forcedToolInput,
            traceId: batched.originalMessageId,
            threadId,
          },
        }),
      );
      const forcedPlan = await deps.runtime.runToolIfNeeded(
        msgActor,
        { text: "", toolName: "travel.plan-itinerary", toolInput: forcedToolInput },
        {
          chatUserMessageId: batched.originalMessageId,
          userId: batched.userId,
          agentAccessMode: parseAgentAccessMode(batched.agentAccessMode),
          clientIp: batched.clientIp,
          clientLocation: batched.clientLocation,
        },
      );
      if (isStale()) return;
      ctx.socket.send(
        JSON.stringify({
          type: ServerEventType.ToolResult,
          payload: {
            toolName: "travel.plan-itinerary",
            ok: forcedPlan.ok,
            result: forcedPlan.result ?? {},
            traceId: batched.originalMessageId,
            threadId,
            durationMs: Date.now() - forcedStartedAt,
          },
        }),
      );
      if (forcedPlan.ok && forcedPlan.result) {
        travelReceiptResolution = {
          toolName: "travel.plan-itinerary",
          result: forcedPlan.result as Record<string, unknown>,
        };
        // 补卡后 done 信封必然带 card 块：卡是独立块下发，正文已流式定稿，
        // 不存在「补卡触发整段替换」的路径。
      }
    }
    // 旅游两段式排布（2026-12-11）：本轮已出景点/住宿选择卡 → 挑选就是本轮的
    // 交付站，行程属于下一站。即使模型同轮又调了 travel.plan-itinerary，也不把
    // 行程卡/住宿卡挂到这一轮（卡面确认按钮携带 forcedSkills 进入下一轮生成）。
    // 用「卡 builder 真能出卡」判断，避免候选为空、卡没发生时连行程也一起丢。
    const guideCardThisTurn = executedRegistryToolResults.some(
      (r) =>
        r.toolName === "travel.destination-guide" &&
        !!buildToolCard(r.toolName, r.result),
    );
    if (guideCardThisTurn) {
      travelReceiptResolution = {};
    }
    // 新主链路 Markdown 直出（tool-loop 捕获路径）：本轮 plan-itinerary 若带回
    // ai-search 成稿（已由服务端解析→精简→模型润色→重排），强制覆盖 finalText
    // （LLM 可能已写了复述）。只认本轮 source=flyai-ai-search 的结果，冷层回捞
    // 的旧行程（无 source）不覆盖。2026-12-19：不再追加固定追问尾注。
    if (
      travelReceiptResolution.toolName === "travel.plan-itinerary" &&
      (travelReceiptResolution.result as Record<string, unknown> | undefined)?.source ===
        "flyai-ai-search" &&
      typeof (travelReceiptResolution.result as Record<string, unknown> | undefined)?.markdown ===
        "string"
    ) {
      const aiReceipt = travelReceiptResolution.result as { markdown: string; destination?: string };
      finalText = aiReceipt.markdown.trim();
      aiSearchReplyForced = true;
    }
    // 「接下来你可以」接续建议（NEXT_UP 协议）：从正文提取成独立 followups
    // 字段并从文本剥离——done 载荷与落库文本都不再含标记块（时机性内容不落
    // 历史；流式阶段已由 stream-marker-guard 扣下，用户全程看不到原始标记）。
    // 顺序铁律（2026-09-24 大理轮任务面复现）：必须先剥 NEXT_UP 再附确定性
    // 卡片——模型把建议块写在回复末尾，行程卡附在它后面，若先附卡后剥离，
    // extractNextUpSuggestions 从 [NEXT_UP_START] 起整段截断会把尾部行程卡
    // 一并吃掉。
    const nextUp = extractNextUpSuggestions(finalText);
    finalText = nextUp.text;
    const followups = nextUp.followups;
    // 推卡轮零文字（2026-11-20 用户定稿，删硬编码开场白）：ride_hailing.quote
    // 起点没着落且已推送选上车点卡时，正文必须是空——卡片自带标题/地图/候选/
    // 按钮说明，模型残留的任何介绍文字都是重复。指引靠提示词压不住全部情况
    // （实测会打出「（不输出正文）」这类字面遵从），这里做确定性兜底压制：
    // 只清短小的卡说明式残留（≤60 字且含卡/推送/上车点等词），不动正常长回复。
    const ridePickupCardPushed = executedRegistryToolResults.some(
      (r) =>
        r.toolName === "ride_hailing.quote" &&
        (r.result as { code?: string } | undefined)?.code === "PICKUP_UNRESOLVED" &&
        /选上车点卡已推送/.test(String((r.result as { error?: string })?.error ?? "")),
    );
    if (
      ridePickupCardPushed &&
      finalText.trim().length <= 60 &&
      /卡|推送|上车点|正文/.test(finalText)
    ) {
      finalText = "";
      // 正文清空 + 已推选上车点卡 → done 信封有 card 块，呈现裁决自会整段替换。
    }
    // 行程回执在这里才最终裁决（直跑 / loop 捕获 / 冷层近窗回捞），所以行程卡
    // 在正文处理之后补附；其余卡已在 processAssistantText 里由决策层一并产出。
    // 住宿选择卡数据来自飞猪实时列表；美食推荐不再出卡，改成行程正文里的一句
    // 文字（高德真实餐馆）。两路并发查，单路失败只丢那一项，不拖垮交付。
    let hotelSelectCard: Record<string, unknown> | undefined;
    let foodText = "";
    if (travelReceiptResolution.toolName === "travel.plan-itinerary") {
      const plan = resolveTravelPlan(travelReceiptResolution.result, msgActor);
      if (plan) {
        const [hotel, restaurantText] = await Promise.allSettled([
          buildHotelSelectCard({ plan }),
          buildRestaurantRecommendationText(plan.destination),
        ]);
        if (hotel.status === "fulfilled") {
          hotelSelectCard = hotel.value ?? undefined;
        } else {
          console.info(
            `[travel-hotel] 住宿选择卡未附: ${
              hotel.reason instanceof Error ? hotel.reason.message : String(hotel.reason)
            }`,
          );
        }
        if (restaurantText.status === "fulfilled") {
          foodText = restaurantText.value ?? "";
        } else {
          console.info(
            `[travel-food] 餐馆文字推荐未生成: ${
              restaurantText.reason instanceof Error
                ? restaurantText.reason.message
                : String(restaurantText.reason)
            }`,
          );
        }
      }
    }
    if (isStale()) return;
    // 返回值同时带出本轮全部结构化卡载荷（与文本块同一份，供 cards 通道下发）。
    const cardResult = applyDeterministicCards({
      actorId: msgActor,
      text: finalText,
      travelToolName: travelReceiptResolution.toolName,
      travelResult: travelReceiptResolution.result,
      hotelSelectCard,
      // 业务工具回执兜底补卡：processAssistantText 的 effect 捕获并非每轮都拿到
      // （实测同一句「比价」两次，一次出卡一次只剩 markdown 表格）。渲染层在这里
      // 用同一份回执再算一次，`applyCards` 按稳定业务身份去重（card-identity.ts，
      // 内容寻址 cardId 跨渲染恒一致），已出过的卡不会重复。
      registryResults: executedRegistryToolResults,
    });
    finalText = cardResult.text;
    // 天气回执闸：只在本轮没有 weather 工具回执时生效；有回执则相信模型概括。
    if (
      finalText &&
      executedWeatherToolResults.length === 0 &&
      !(reply.toolName?.startsWith("weather.") && reply.toolResult)
    ) {
      finalText = enforceChatWeatherGrounding(finalText, batched.text);
    }
    // 对话状态记账（2026-10-12 架构收敛）：intent + 本轮全部真实执行过的工具
    // 写入会话状态账本，下一轮路由的「上一轮对话状态」块由此渲染——分类器
    // 看得到执行者做过什么，是 media 误触发根治的输入半边。静默容错：
    // 记账失败只退回旧行为（裸 user 原文路由），绝不阻塞 done 链路。
    try {
      dialogStateStore.recordTurn(msgActor, {
        userText: batched.text.trim(),
        intent: routeDecision?.intent ?? "unknown",
        tools: [
          ...executedMediaToolResults.map((mt) => mt.toolName),
          ...executedWeatherToolResults.map((mt) => mt.toolName),
          ...executedSearchToolResults.map((mt) => mt.toolName),
          ...executedRegistryToolResults.map((mt) => mt.toolName),
          ...executedVideoToolResults.map((mt) => mt.toolName),
          ...(travelReceiptResolution.toolName ? [travelReceiptResolution.toolName] : []),
          ...(reply.toolName ? [reply.toolName] : []),
        ],
      });
    } catch {
      /* 状态记账失败不影响交付 */
    }
    // 行程卡缺席自检（2026-10-12 贵阳轮事故）：路由**明确**判为行程规划轮、却没附上
    // 行程卡 = 用户诉求未兑现的硬信号（事故形态：回执被预算击杀 → 无卡 →
    // 模型手写逐日行程直穿气泡）。此前这个症状只能靠人肉比对 trace
    // 才认得出，现在当场打出来。判据抽在 deterministic-card-chain.classifyTravelCardMissing
    // （纯函数，回归可测）——硬档锚在确定性事实（跑过规划/拿到回执），不靠 LLM 单点。
    const travelCardGap = classifyTravelCardMissing({
      finalText,
      travelPlanningAttempted: executedTravelPlanAttempted,
      travelReceiptPresent: Boolean(travelReceiptResolution.toolName),
      travelQuery: routeUnderstanding?.travelQuery,
      travelAiSearchDirect:
        (travelReceiptResolution.result as Record<string, unknown> | undefined)?.source ===
        "flyai-ai-search",
    });
    if (travelCardGap === "hard") {
      console.warn(
        `[travel-card] 漏卡告警(硬) actor=${msgActor} 尝试过规划=${executedTravelPlanAttempted} ` +
          `拿到回执=${Boolean(travelReceiptResolution.toolName)} finalTextChars=${finalText.length} ` +
          `— 跑过规划却没附行程卡；先查 [tool-budget] 击杀日志与 [turn-trace].timedOut 是否预算不足`,
      );
    } else if (travelCardGap === "soft") {
      console.warn(
        `[travel-card] 漏卡告警(软) actor=${msgActor} 手写行程嫌疑 finalTextChars=${finalText.length} ` +
          `— 路由判为行程轮但模型手写了行程且无卡；查确定性预执行是否漏召`,
      );
    }
    // 结构化媒体卡片（Coze 式架构）：与 LLM 文本解耦，作为独立字段下发。
    // 前端直接读取 chat.assistant_done 的 mediaCards 字段渲染缩略图，
    // 不再依赖从 LLM 文本解析 [AGENT_RESULT_CARD_START] 标记。
    //
    // 聚合规则（2026-08-20）：**保留本轮所有**媒体搜索执行结果，而不是只取第一个。
    // 原因：对比类需求（马尔代夫 vs 印尼）LLM 会多次调用 search_images/
    // search_images_batch（不同维度/两侧），旧逻辑只取首个非空结果导致
    // 对比图只显示一侧或单维度。现在全部聚合，配合每条卡片携带的
    // groupTitle/side/sideLabel 分组元数据，前端按维度分组、左右分栏展示。
    let mediaCards: MediaCardItem[] = [];
    for (const mt of executedMediaToolResults) {
      const cards = extractMediaCards(mt.toolName, mt.result);
      if (cards.length > 0) mediaCards.push(...cards);
    }
    // 兜底：reply.toolName 路径执行（runToolIfNeeded 未走 onExternalToolExecuted）时，
    // 本轮执行结果里没有它，这里直接补齐。
    if (mediaCards.length === 0 && reply.toolName) {
      mediaCards = extractMediaCards(reply.toolName, toolResult?.result);
    }
    // 同一张图不重复展示：跨轮聚合后按图片地址去重（对比图各维度/两侧常重复返回）
    mediaCards = dedupMediaCards(mediaCards);
    // 用户原话点名的张数（工具层解析后回执带 requestedCount）：有就按原话保留，
    // 没有就回落默认 4。旧实现写死 4，用户明确说「来 12 张」也会被裁成 4。
    const requestedImageCount = [...executedMediaToolResults.map((mt) => mt.result)]
      .concat(reply.toolName && toolResult?.result ? [toolResult.result] : [])
      .reduce((max, result) => {
        const n = Number((result as { requestedCount?: unknown } | undefined)?.requestedCount);
        return Number.isFinite(n) && n > 0 ? Math.max(max, Math.floor(n)) : max;
      }, 0);
    // 主题粒度自适应裁剪：不设全局总量硬限，按主题(分组)保证"少而精、不遗漏"。
    // - 普通分组(单次搜索)最多 maxPerGroup 张，不堆一墙；
    // - 对比分组(A/B)每侧各 maxPerSide 张，两侧对称；
    // - 主题多则每个主题都保留前几张，不因总量上限把后面的主题/某侧挤掉。
    // 渲染/入库对账（2026-11-12 用户口径「前端渲染几张，资料库就收几张」）：
    // 图搜转存是落盘即进资料库，被裁掉的卡从未渲染，这里标记 libraryHidden，
    // 避免「前端 4 张、资料库 +8」的数量错位。
    const trimmed = splitMediaCardsByTopic(mediaCards, {
      // 张数按用户原话动态裁决：原话点名了张数（requestedCount）就保留那么多，
      // 没点名时固定 4（2026-12-05 用户口径：默认 4，其余由 query 决定，无上限）。
      maxPerGroup: Math.max(
        requestedImageCount,
        4,
      ),
      maxPerSide: 2,
    });
    mediaCards = trimmed.kept;
    hideUnrenderedMediaCardsFromLibrary(trimmed.removed);
    // 真实图片描述（Coze 式「一图一句」）：对裁剪后的图片卡逐张看图生成 caption，
    // 由 agent 用自己的口吻写（人格参照 = 用户原话 + 已说出口的正文）。
    // 失败/超时/模型不支持视觉时静默跳过——该张照片下方不带文字，版式不变。
    if (mediaCards.length > 0 && isImageCaptionEnabled()) {
      try {
        // caption 由 agent 用自己的口吻写（人格参照 = 本轮用户原话 + 它已经说出口的正文），
        // 不是中立的图片说明。
        await captionMediaCards(mediaCards, {
          actorId: msgActor,
          voice: { userText: batched.text, replyText: finalText },
        });
      } catch (err) {
        console.info(
          `[chat] 图片描述生成异常（忽略，回退旧渲染）: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }
    // 中途推过的二维码/验证截图并入定稿：客户端以 done 的 mediaCards 为准，
    // 不并进来等于「流式时闪一下就没」。置顶且不参与裁剪——它们是用户当下的
    // 唯一操作入口，不是配图。
    // 注意：「本轮自己有没有图」的判定必须用 ownMediaCards，不能看合并后的
    // mediaCards——否则一张二维码会把摘要卡/正文图标记整条路径误判成媒体轮。
    const ownMediaCards = mediaCards.length > 0;
    // 中途推过的卡分成两类（2026-11-19 根修）：
    // · 图片/视频卡（二维码截图、验证页截图）→ 并入 mediaCards，进图廊/交错块；
    // · 结构化卡（shopping_login 等 type=card，码在 extra 里、**没有图片地址**）
    //   → 不能进 mediaCards（会按空地址被当图片吞掉），必须经 pushedCards 编成
    //   信封 card 块，客户端才走独立卡渲染。
    const pushedCards = pushedMediaCards.filter(
      (c) => (c as { type?: unknown }).type === "card",
    ) as unknown as Array<Record<string, unknown>>;
    const pushedImages = pushedMediaCards.filter(
      (c) => (c as { type?: unknown }).type !== "card",
    );
    if (pushedImages.length > 0) {
      mediaCards = dedupMediaCards([...pushedImages, ...mediaCards]);
    }
    // 仅当没有结构化卡片时，才回退走文本标记注入（保持旧客户端兼容、
    // 以及非图片工具不带结构数据的场景）。有 mediaCards 时不再注入标记，
    // 避免 finalText 携带标记被前端旧解析路径抢先渲染、且无真实缩略图。
    if (!ownMediaCards) {
      // 媒体搜索：确定性注入 thumbnailUrl 到 media 卡片（不依赖 LLM 转发）
      finalText = attachMediaSearchMarker(finalText, reply.toolName, toolResult?.result);
    } else {
      // mediaCards 由 toolResult 承载、前端已能独立渲染缩略图；若 finalText 里
      // 还残留 processAssistantText 注入的 [AGENT_RESULT_CARD_START] 卡片块，
      // 前端会将其当作纯文本原样展示（重复/来回渲染）。这里剥掉，避免与
      // mediaCards 双份展示。
      finalText = stripMediaCardMarker(finalText);
      // 媒体搜索轮次：照片已由 mediaCards 卡片渲染，正文里若还残留 LLM 抄的
      // 工具项（`[路径]说明` 行）就会变成底部脏文本。按行剔除含图片地址的 echo，
      // 只保留纯文字叙述（若整段都是 echo 则剩余为空），保证下方只剩干净照片。
      finalText = stripMediaEchoText(finalText);
      // 出口不变量（2026-10-10 搜图轮 CONTENT_SUMMARY 裸 JSON 泄漏）：照片是
      // 本轮唯一主形态时，摘要折叠块绝不允许随正文透出——不管它是哪条路由
      // （summary_card / 模型自发标记 / 未来新增生产者）塞进来的，这里一律剥掉。
      // 客户端渲染层另有同语义兜底，两侧任一生效即可防泄漏。
      if (stripContentSummaryBlock(finalText) !== finalText) {
        console.log("[chat] media round: stripped CONTENT_SUMMARY block from finalText");
        finalText = stripContentSummaryBlock(finalText);
      }
    }
    // 提升最终回复文本中图片地址为可见缩略图（本轮没有自己的图时的最后兜底）
    if (!ownMediaCards) {
      finalText = promoteImageUrlsToMedia(finalText);
    }

    // 识图照片卡已退役（2026-11-10 根修）：用户发照片的轮次不再落盘建卡、
    // 不再附 [IMAGE_RESULT_START] / 强制 [RENDER_AS:image_result]。回复正文
    // 就是视觉模型的直接回答，按普通文本轮走流式 + 绿泡。历史消息里已有的
    // image_result 块仍由客户端旧渲染兼容展示。

    // 结构化通道迁移（2026-10-10 搜图轮 CONTENT_SUMMARY 裸 JSON 泄漏根治）：
    // 摘要卡是「路由资产」，永远不该以 JSON 内嵌在正文里透出。这里把正文中的
    // CONTENT_SUMMARY 块确定性摘出为 summaryCard 结构化字段随 done 下发，
    // 文本通道从此不携带 JSON——与 mediaCards 同构的 side-channel 模式。
    // 模型自发复读、任何路由注入、任何新模型行为都到不了用户眼前：
    // 块要么变成结构化卡，要么消失。媒体轮（照片是唯一主形态）整卡让位。
    let summaryCard: Record<string, unknown> | undefined;
    {
      const extracted = extractContentSummaryCard(finalText);
      if (extracted.card && !ownMediaCards) {
        summaryCard = extracted.card;
        console.log(
          `[chat] summary card -> structured field: ${String((extracted.card as { id?: string }).id ?? "")}`,
        );
      }
      finalText = extracted.text;
    }

    // recap 回显终判（2026-10-12）：与流式出口同口径。done 阶段 finalText 若整块
    // 是摘要复述，清空 → 无卡片/无正文时走 nothingToShow 撤泡路径，气泡不落。
    if (finalText && isRecapEchoText(finalText)) {
      console.log("[chat] recap echo detected in finalText -> blanked");
      finalText = "";
    }

    // [调试] 图片搜索链路诊断：记录工具名 / items / 卡片是否注入，用于排查前端照片不显示
    try {
      const debugItems = Array.isArray((toolResult?.result as any)?.items)
        ? ((toolResult?.result as any).items as unknown[]).length
        : -1;
      appendFileSync(
        "data/debug-image-card.log",
        `${new Date().toISOString()} toolName=${reply.toolName ?? "undefined"} ` +
          `toolOk=${toolResult?.ok} items=${debugItems} hasCard=${finalText.includes(
            "[AGENT_RESULT_CARD_START]",
          )}\n`,
      );
    } catch {
      /* 调试日志失败不影响主流程 */
    }

    // 零正文兜底（打字机时代的「首帧补发」已随显示帧退役）：正文只由
    // done.finalText 承载，语音由 final 帧的 finalText 兜底整段合成，
    // 这里不再补推任何未清洗的中间帧。
    if (isStale()) {
      // A1 收尾（2026-12-14 打断合并）：本轮已被后续消息取代（generation 前进），
      // 不再下发正文与正式 done——但**已流出的泡必须定稿**。客户端前台 watchdog
      // 自 2026-10-28 起已移除（操作不设时间上限），不发收尾帧那些泡会一直转圈。
      //
      // 收尾帧刻意**不带 renderEnvelope**：信封在有卡/媒体等结构时会补一个
      // 空 text 块（buildRenderEnvelope 的正文落点补齐），而渲染层「序列里有
      // text 块就只按块渲染正文」——空 text 块会把泡的正文吞掉。不带信封时
      // 客户端走「无 v2 信封」路径：bubbles 按 id 定稿（文本 = 已流出的过程话），
      // 正文由消息自身的 text 承载，正是要的效果。
      // finalText 为空 → 不冒充正文、不弹后台通知；本分支在 WAL 回写之前，
      // 被打断的轮不落聊天记录（下一轮才是定稿）。
      try {
        const streamed = bubbleTracker.snapshot;
        if (streamed.length > 0) {
          sendFrameWithMirror(
            ctx,
            JSON.stringify({
              type: ServerEventType.ChatAssistantDone,
              payload: {
                sessionId: msgActor,
                traceId: batched.originalMessageId,
                ...(threadId ? { threadId } : {}),
                messageId: streamed[streamed.length - 1]!.id,
                finalText: "",
                bubbles: streamed,
              },
            }),
          );
        }
      } catch {
        // 连接已断：壳随会话销毁，不影响下一轮
      }
      return;
    }

    embodimentHappy(msgActor, (json) => ctx.socket.send(json));

    // 兜底剥离 [ts:] 时间戳帧（chunk 出口已逐块剥，这里对 finalText 再整行兜底一次，
    // 容忍残缺帧，防路径绕过 sendAssistantChunk）
    finalText = stripAllTimestampFrameLines(finalText).trim();
    // 统一协议残渣闸门（单一判定核 · fail-closed）：任何文本形态的工具调用标记
    // / 坏 JSON 残渣都不透出到气泡、落库文本、done 载荷与后续历史；违规统一进
    // protocol_violation 埋点（三处出口同一把尺）。
    finalText = finalizeAssistantVisibleOutput(finalText, { site: "chat-handler" }).text;

    // 卡片版式归一化：旅游规划回复固定三段式——模型总览卡置首、正文居中、
    // 行程卡独立收尾在最后（无行程卡的回复不重排，卡保持在模型落笔位置）。
    // done 载荷、落库文本、renderBlocks 与 blocks 派生共用这份归一化后的
    // finalText（此前 renderBlocks 在归一化前构建，媒体锚点与卡片版式会分叉），
    // 见 normalizeReplyCardLayout。
    finalText = normalizeReplyCardLayout(finalText);

    // 行程轮 lead text 确定性收口（2026-11-12 用户定稿「简短介绍就行」）：
    // 带卡回复的散文简介只留前两句（≤120 字）——此前「一两句话」只是
    // prompt 软约束（summarizeItinerary displayNote），模型超发时行程卡前
    // 会挂一整段长文（真机实测）。只收口行程轮且带卡的回复：纯文本轮
    // （漏卡态）内容不被截丢。截断在版式归一化之后、WAL 回写之前——
    // 落库文本与 done 帧同源，历史回放不会把长文再放出来。
    //
    // 2026-11-14 用户需求优先：正文是结构化形态（[RENDER_AS:structured]，
    // 通常是用户点名要表格/清单/详细展开）时不收口——截断会把用户要的
    // 交付物切掉，默认「简短」只对没点名详略的轮次生效。
    const structuredBodyDelivered = finalText.includes("[RENDER_AS:structured]");
    if (
      !structuredBodyDelivered &&
      (executedTravelPlanAttempted || travelReceiptResolution.toolName)
    ) {
      const clamped = clampTravelLeadText(finalText);
      if (clamped !== finalText) {
        console.log(
          `[chat] travel lead text clamped: ${finalText.length} -> ${clamped.length} chars`,
        );
        finalText = clamped;
      }
    }

    // 美食推荐不再出卡：作为行程正文的一句，插在行程卡前，跟文字介绍一起出现。
    // 插在 clamp 之后，避免被「行程简介最多两句」的收口截掉。
    if (foodText.trim()) {
      const cardIdx = finalText.indexOf("[AGENT_RESULT_CARD_START]");
      if (cardIdx >= 0) {
        finalText = `${finalText.slice(0, cardIdx).trimEnd()}\n\n${foodText.trim()}\n\n${finalText.slice(cardIdx)}`;
      } else {
        finalText = `${finalText.trimEnd()}\n\n${foodText.trim()}`;
      }
    }

    // 回写 WAL 定稿文本（2026-10-24）：WAL 在 turn-finalizer 落的是模型原文，
    // 这里的卡片附加与协议标记剥离都发生在它之后——不覆盖的话，聊天记录回放
    // 既没有行程卡，又会把 [RENDER_HINT]/[NEXT_UP_*] 当正文漏给用户。
    // （回写调用在下方气泡 seal 判定之后执行——2026-11-13 分泡对账
    // 数组随行落盘，需要等 bubbleLaneLive 就绪。）
    updateEventAnswerSafely(msgActor, batched.originalMessageId, finalText);

    // 代码作品自动成卡（2026-12-29）：模型按用户要求「用代码画 XX」时，回复里
    // 往往直接贴一段完整的 ```html / ```svg 源码——用户要的是看效果，不是抄代码。
    // 这里确定性识别回复里的可渲染作品，落盘 + 无头截图 + 挂 artifact 作品卡
    // （真实效果在客户端 WebView 打开；截图作为缩略图/可保存照片）。卡片写进
    // pushedCards → 信封 card 块 + WAL + 线程快照，换端重开历史仍可点开。
    // 工具 code.preview 已推过作品卡（artifact / 历史 code_preview）时不再重复成卡。
    if (
      finalText &&
      !pushedCards.some((c) => {
        const t = (c as { cardType?: unknown }).cardType;
        return t === ARTIFACT_CARD_TYPE || t === CODE_PREVIEW_CARD_TYPE;
      })
    ) {
      try {
        const previews = await materializeCodePreviewsFromText({
          actorId: msgActor,
          text: finalText,
          sessionId: typeof batched.sessionId === "string" ? batched.sessionId : undefined,
          imageService: deps.imageGenerationService ?? null,
        });
        for (const p of previews) pushedCards.push(p.card);
      } catch (err) {
        console.warn(
          `[chat] code artifact auto-card failed: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      }
    }

    // 交错渲染块（renderBlocks）：把「清洗后的正文段落」与「媒体分组」按正文顺序交错，
    // 前端按块顺序渲染 → 「一段文字介绍后放一组照片，再一段文字，再一组照片」，
    // 替代旧行为「全部照片一次性铺在最前面」。由代码层位置锚定完成，不依赖 prompt。
    // 仅当有结构化媒体卡片时构建；无媒体时前端走原「文本+标记」路径。
    //
    // 2026-09-03：图片卡全部带真实描述（caption）时改走 buildCaptionedRenderBlocks——
    // 正文保持完整一段，照片逐张附各自的 caption（描述由视觉模型看图生成），
    // 不再用位置启发式把正文切段钉到照片旁（那是「文字与照片对不上」的根源）。
    // 2026-10-21：平铺图集（单次 search_images）**无条件**走 captioned 版式——
    // 即使用例拿不到 caption，也不回退切段交错：照片之间只允许 caption，正文
    // 整块留在图集之前/之后。切段交错会把新闻表格塞进照片中间（用户真机取证）。
    const renderBlocks =
      mediaCards.length > 0
        ? allImageCardsHaveCaption(mediaCards) || isFlatImageGallery(mediaCards)
          ? buildCaptionedRenderBlocks(finalText, mediaCards)
          : buildInterleavedRenderBlocks(finalText, mediaCards)
        : [];

    // 回复信封（A 阶段）：finalText 里的卡片标记在服务端确定性拆成 blocks，
    // 随 done 可选下发。text 仍是唯一事实源，blocks 是派生视图——旧客户端
    // 忽略 blocks 照旧解析标记，新客户端优先 blocks（消除解析漂移/标记泄漏）。
    // 含 v1 未支持标记（RENDER_AS/data_brief/video/summary）时返回 null，不下发。
    //
    // v2（2026-09-18）：媒体段一并编入 blocks——原先 blocks 只装 text/card，
    // 照片在独立的 renderBlocks/mediaCards 里，客户端按优先级取 blocks 即丢照片
    // （带卡回复「卡片在、照片没了」的根源）。media 块兼容性见 reply-envelope.ts
    // 文件头：v1 客户端静默跳过未知块，表现与升级前一致，无回归。
    // P1 协议归一：blocks 是唯一权威，finalText 是它的确定性投影。
    // done 帧旧字段（cards/renderBlocks/mediaCards/blocks/followups）全部从信封
    // 展开，字段名与值语义与升级前逐字节一致；renderEnvelope 是 v2 客户端的
    // 单一入口（旧客户端忽略它，继续走原 7 层优先级解析，零回归）。
    // v1 降级通道也补上中途推的卡：只读 replyBlocks 的旧客户端（当前线上 APK 的
    // 一部分路径）否则照样看不到二维码。
    const baseLegacyBlocks = buildReplyBlocks(finalText, renderBlocks);
    const legacyBlocksWithPushedCards =
      pushedCards.length > 0 && baseLegacyBlocks
        ? [
            ...baseLegacyBlocks,
            ...pushedCards.map((c) => ({ type: "card" as const, card: c })),
          ]
        : baseLegacyBlocks;
    const renderEnvelope = buildRenderEnvelope({
      finalText,
      mediaCards,
      renderBlocks,
      ...(summaryCard ? { summaryCard } : {}),
      followups,
      legacyBlocks: legacyBlocksWithPushedCards,
      // 中途推过的结构化卡（购物登录/支付扫码）编成信封 card 块：客户端独立卡
      // 渲染只认 blocks，不进就等于「流式闪一下、定稿消失」。
      ...(pushedCards.length > 0 ? { pushedCards } : {}),
      // 出口真实命中的场景信息（2026-11-09）：sceneId 供观测与回溯，
      // preSceneIds 同为观测；出口未进渲染决策时缺省。
      ...(doneSceneMeta
        ? {
            sceneId: doneSceneMeta.sceneId,
            failures: doneSceneMeta.failures,
            preSceneIds: doneSceneMeta.preSceneIds,
            // 呈现裁决的精确信号：正文被出口重排/抽走 → 本轮必须收成单条。
            bodyRewritten: doneSceneMeta.bodyRewritten,
          }
        : {}),
    });

    // 结构化卡通道：与信封的 card 块同源，客户端可优先按结构化字段渲染，
    // 旧客户端照旧解析文本标记——两条通道不会分叉。
    const structuredCards = renderEnvelope.legacy.cards;

    // 语音流式收口帧：恒在 done 之前下发，携带定稿全文。
    // - 本轮有增量帧 → 客户端只 flush 尾部半句，不重播；
    // - 本轮被卡片轮/标记轮静默（0 增量帧）→ 客户端用 finalText 退化成
    //   一次整段合成，等价流式退役前的行为，不会「有回复没声音」。
    sendSpeechFrame("", "stream", true, finalText);

    // ── done = 定稿（seal，2026-11-25 统一管道）──────────────────────────────
    // 正文在流式阶段已定稿（统一管道 I1），这里不再重判「分泡 or 渲染」——
    // 没有整段替换信号、没有塌缩判定、没有按全文重建气泡的路径。收口只做一件事：
    // 对账数组照实下发（id + 定稿文本），客户端按 id 原地定稿；缺失块（断线补投）
    // 由客户端按快照揭示，与流式同一条路径。
    // 不做「已流文本 vs finalText」的比对补推：provider 侧正文单一出口，定稿文本
    // 就是放出的文本；在这里比对两份文本去补差，只会把已上屏的内容再追加一遍。
    // 撤回轮（垃圾回收后账本清零）hasBubbles=false，done 回到普通单条收口。
    //
    // 定稿与流式走**同一条车道**（2026-12-14 修正）：只允许在已流出的泡数组上
    // 「就地补写 / 追加一个整泡」，绝不撤泡重发——此前文档型轮在 done 撤掉全部
    // 碎泡改单条，用户看到的就是「先分泡、末尾突然并成一条」的跳变。
    //   · 定稿与已流文本一致 → 原样定稿；
    //   · 定稿是已流文本的延续 → 就地补写末泡（不新增）；
    //   · 定稿是工具回执等独立正文（与流式过程话不同源，如 ai-search Markdown）
    //     → 追加**一个整泡**承载它，过程话泡保留。
    // 成稿直出轮（2026-12-18）：模型若仍无视提示词流出了复述泡，先撤回已落屏块，
    // done 按单条成稿正文收口——绝不出现「复述一版 + 成稿一版」两条行程。
    //
    // 语音投递轮（2026-12-20）：本轮唯一回复是语音条（成功执行的工具只有
    // voice.send_message、无正文/无卡）。模型在 tool_calls 波里先流出的垫话
    // （如「大哥，这段话我给你读一遍。」）属于语音条的口播垫话，不是文字回复：
    // 它带着更早的 order 落进界面和 WAL，实时会突然插到语音条前面、重启后还
    // 会排在语音条前并和分泡 id 对不上重复渲染一遍。done 前整轮撤回，与主流 IM
    // 一致：语音轮只呈现语音条。
    const voiceDeliveryOnlyTurn =
      voiceDeliveryToolOkCount > 0 &&
      otherToolOkCount === 0 &&
      finalText.trim().length === 0 &&
      mediaCards.length === 0 &&
      pushedCards.length === 0 &&
      !summaryCard;
    if ((aiSearchReplyForced || voiceDeliveryOnlyTurn) && bubbleTracker.hasBubbles) {
      if (!isStale()) {
        ctx.socket.send(
          JSON.stringify({
            type: ServerEventType.ChatStreamReset,
            payload: {
              sessionId: msgActor,
              messageId: assistantMessageId,
              traceId: batched.originalMessageId,
              threadId,
            },
          }),
        );
      }
      if (voiceDeliveryOnlyTurn) {
        console.info(
          `[chat] 语音投递轮撤回垫话泡 ${bubbleTracker.snapshot.length} 个（trace=${batched.originalMessageId}）`,
        );
        // 垫话不是本轮回复：时间线 key 也不应早于语音条写进 WAL。
        firstAssistantOrder = null;
        firstAssistantChunkAt = null;
      }
      streamRetracted = true;
      bubbleTracker.reset();
    }
    const streamedBubbles = bubbleTracker.snapshot;
    const doneBubbles = composeDoneBubbles({
      streamed: streamedBubbles,
      finalText,
      // 追加泡沿用统一序列：第 1 泡=基础 id，后续 -b2/-b3…（不再有 -bf 别名）
      extraBubbleId: canonicalAssistantBubbleId(assistantMessageId, streamedBubbles.length),
    }).map((bubble) => {
      let order = bubbleOrders.get(bubble.id);
      if (order == null) {
        order = getTurnWalService().reserveOrder(msgActor);
        bubbleOrders.set(bubble.id, order);
      }
      return { ...bubble, order };
    });
    const replyOrder =
      firstAssistantOrder ??
      (doneBubbles.length > 0 ? doneBubbles[0]!.order! : getTurnWalService().reserveOrder(msgActor));
    if (firstAssistantOrder == null) firstAssistantOrder = replyOrder;
    const bubbleLaneLive = doneBubbles.length > 0;
    const doneMessageId = bubbleLaneLive
      ? doneBubbles[doneBubbles.length - 1].id
      : assistantMessageId;

    // 呈现快照落线程（2026-12-11 卡片历史统一）：线程正文只是模型原文，
    // 行程卡/摘要卡/中途推卡都在出口才附加——侧聊历史与线程回放只读线程。
    // 快照只做历史回填，LLM 视图会剥掉，不影响上下文。
    try {
      getChatThreadStore().attachPresentation(presentationThreadKey, batched.originalMessageId, {
        text: finalText,
        ...(mediaCards.length > 0 ? { mediaCards } : {}),
        ...(bubbleLaneLive ? { bubbles: doneBubbles } : {}),
        ...(summaryCard ? { summaryCard } : {}),
        ...(pushedCards.length > 0 ? { pushedCards } : {}),
        ...(renderEnvelope.legacy.blocks ? { blocks: renderEnvelope.legacy.blocks } : {}),
      });
    } catch (err) {
      console.warn(
        "[chat] presentation snapshot attach failed:",
        err instanceof Error ? err.message : err,
      );
    }

    // 回写 WAL 定稿文本（2026-10-24）：WAL 在 turn-finalizer 落的是模型原文，
    // 出口的卡片附加与协议标记剥离都发生在它之后——不覆盖的话，聊天记录回放
    // 既没有行程卡，又会把 [RENDER_HINT]/[NEXT_UP_*] 当正文漏给用户。
    // 2026-11-09：本轮最终 mediaCards 一并补写——媒体卡是 done 帧的 side-channel，
    // 正文文本通道不携带，WAL 里不落的话重装/换设备后历史回填永远没有照片。
    // 2026-11-13：流式轮把 BubbleTracker.snapshot（id+定稿文本）一并
    // 落进 WAL 行，跨端历史回填才能按泡重建（此前分泡结构只活在当轮内存 +
    // 客户端本地 Isar，重装后 /api/chat-data/history?full=1 只能回一条合并
    // 正文 → 「原本分绿泡、重装后单泡内分段」的根因）。撤回（账本已清零）
    // 轮不带 bubbles：历史与当轮最终呈现（单泡 finalText）保持一致。
    // 落盘成功后才发 done（2026-12-19 对齐主流「先持久化、再确认」）：此前是
    // void + 空 catch，定稿文本/图片卡/分泡/摘要卡写盘失败时客户端已看到完成，
    // 换设备或重拉历史却缺内容且无任何日志。失败记日志并继续发 done（不阻断对话）。
    try {
      await getTurnWalService().replaceAssistantText({
        actorId: msgActor,
        threadId,
        messageId: batched.originalMessageId,
        assistantText: finalText,
        replyTs: firstAssistantChunkAt ?? Date.now(),
        replyOrder,
        ...(mediaCards.length > 0 ? { mediaCards } : {}),
        ...(batched.userImageUrls && batched.userImageUrls.length > 0
          ? { userImageUrls: batched.userImageUrls }
          : {}),
        ...(bubbleLaneLive ? { bubbles: doneBubbles } : {}),
        ...(summaryCard ? { summaryCard } : {}),
        ...(pushedCards.length > 0 ? { pushedCards } : {}),
      });
    } catch (walErr) {
      console.log(`[ChatUserMessage] WAL 定稿回写失败（done 仍下发）: ${walErr}`);
    }

    sendFrameWithMirror(
      ctx,
      buildDoneFrame({
        sessionId: msgActor,
        traceId: batched.originalMessageId,
        threadId,
        envelope: renderEnvelope,
        messageId: doneMessageId,
        order: replyOrder,
        ...(bubbleLaneLive ? { bubbles: doneBubbles } : {}),
        extra: {
          // 协议分层标记（2026-12-20）：本轮流式内容全部是生成中预览
          // （chat.turn_progress），done 才是唯一正式正文；旧服务端不带此字段，
          // 客户端据此区分「占位泡里的预览文字」与「最终消息正文」。
          progressPreview: true,
          // 发言模型观测字段（2026-10-09）：本轮唯一发言的 id 与结算结果。
          utterance: {
            id: utteranceSettlement.utteranceId,
            segments: utteranceSettlement.segments.length,
            keptSegments: utteranceSettlement.kept.length,
            collapse: utteranceSettlement.collapse,
            collapseReason: utteranceSettlement.collapseReason,
            bookkeepingOnly: utteranceSettlement.bookkeepingOnly,
          },
          toolCalls: reply.toolName ? [reply.toolName] : [],
          ...(reply.taskDispatched ? { source: "task_plane" } : {}),
        },
      }),
    );
    // 提醒确认卡：登记本轮新建卡，并用 card.update 原地刷新历史卡（修改 /
    // 取消不追加新卡）。放在 done 之后，客户端此时已按 messageId 落盘该消息。
    rememberReminderCards(msgActor, bubbleTracker.outboundDoneMessageId, structuredCards);
    const reminderCardUpdate = buildReminderCardUpdate(msgActor, turnEffects);
    if (reminderCardUpdate) {
      try {
        sendFrameWithMirror(
          ctx,
          JSON.stringify({
            type: ServerEventType.CardUpdate,
            payload: {
              messageId: reminderCardUpdate.messageId,
              card: reminderCardUpdate.card,
              ok: true,
            },
          }),
        );
      } catch {
        // 连接已断：历史卡停在原态，绝不追加新卡
      }
    }
    if (!isStale()) {
      messageBatchProcessor.markReplyStarted(laneKey);
    }
    turnSucceeded = true;
  } catch (err) {
    if (isStale()) return;
    const msg = err instanceof Error ? err.message : String(err);
    turnError = msg;
    // 内部错误日志保留完整信息（含 stack），便于排查
    console.error("[WS] chat.user_message failed:", err);
    embodimentAlert(msgActor, (json) => ctx.socket.send(json), msg, "error");
    ctx.sendUnifiedError("CHAT_HANDLER_ERROR", msg, batched.originalMessageId);
    // 不再用 apology 兜底文案掩盖错误：agent-core 已尝试 emergencyRegenerate，
    // 此处发空串让 UI 不显示虚假回复。sendUnifiedError 已通知前端出错。
    const errText = "";
    if (isStale()) return;
    sendFrameWithMirror(
      ctx,
      JSON.stringify({
        type: ServerEventType.ChatAssistantDone,
        payload: {
          sessionId: msgActor,
          // 错误收口：已推出的气泡原样定稿（半截也是用户亲眼所见），不回吞
          messageId: bubbleTracker.outboundDoneMessageId,
          traceId: batched.originalMessageId,
          threadId,
          finalText: errText,
          ...(typeof firstAssistantOrder === "number" ? { order: firstAssistantOrder } : {}),
          ...(bubbleTracker.hasBubbles
            ? {
                bubbles: bubbleTracker.snapshot.map((b) => ({
                  ...b,
                  ...(bubbleOrders.has(b.id) ? { order: bubbleOrders.get(b.id) } : {}),
                })),
              }
            : {}),
          toolCalls: [],
        },
      }),
    );
    if (!isStale()) {
      messageBatchProcessor.markReplyStarted(laneKey);
    }
  } finally {
    unsubscribeTravelProgress();
    releaseTurn();
    // 丢弃主回复分段器缓冲（异常路径防残留半截文本）
    streamSegmenter.discard();
    // 清除所有可能残留的工具心跳定时器（如工具异常未触发 onToolExecuted）
    clearAllToolHeartbeats();
    // 清理本轮 AbortController(如未被新消息 abort 则正常清理)
    if (activeTurnAborters.get(laneKey) === turnAbortController) {
      activeTurnAborters.delete(laneKey);
    }
    // 中断/异常轮次兜底记账（2026-09-08）：轮次未正常收尾但已有部分回复流式
    // 送达用户时，以部分文本完成 STM 挂起项结清 / WAL / 日志记账。否则用户
    // 亲眼看到的「安排好了…11:30 提醒」不进任何账本——挂起栈里的原始请求
    // （默认 TTL 6 小时）每轮注入 open-loops，agent 会反复重问已办成的事。
    // finish 只做记账不触发 LLM（文本非空不会走 regenerate），幂等可重入。
    if (!turnSucceeded && streamedText.trim()) {
      try {
        deps.runtime.settleInterruptedTurn?.(msgActor, batched.text, streamedText, {
          sessionId: typeof batched.sessionId === "string" ? batched.sessionId : undefined,
          messageId: batched.originalMessageId,
        });
      } catch {
        /* 兜底记账失败不影响主流程 */
      }
    }
    // Phase 2：记录 turn 结果供自适应并发调整（AIMD）
    const turnDuration = Date.now() - turnStartedAt;
    recordTiming("chat.total", turnDuration);
    console.info(`[chat-complete] ${JSON.stringify({ traceId: batched.originalMessageId, ok: turnSucceeded, ms: turnDuration })}`);
    recordTurnOutcome(turnSucceeded, turnDuration, turnError);
  }
}
