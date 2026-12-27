// 主动消息的对话级发射器（2026-11-25 表达层收口）。
//
// 主动消息不再发 `agent.proactive_message` 单泡——它和普通对话回复走**同一套
// 事件契约**：`chat.assistant_chunk` 逐泡落屏、`chat.assistant_done` 结构化收口
// （bubbles + renderBlocks/mediaCards）。信封构造、气泡 id、done 字段全部复用
// 对话侧已有实现（render/protocol + BubbleTracker + bubble-policy），本文件只做
// 「一次主动回复 → 一组事件」的映射，不新造协议、不新造渲染。
//
// 主动特有的语义（deliveryId / why / actionIntent / firedAt / notifyOn）放在
// done 的 `proactive` 字段里；对话侧不认识它，主动侧不重复实现分泡。
import { ServerEventType } from "@nextbot/agent-protocol";

import { BubbleTracker } from "./bubble-tracker.js";
import {
  buildRenderEnvelope,
  compactEnvelopeForWire,
  expandEnvelopeToDoneFields,
} from "../render/protocol.js";
import type { EnvelopeBlock, RenderEnvelope } from "../render/protocol.js";
import { splitSentences } from "../utils/text.js";
import type { MediaCardItem } from "../services/tool-result-processor.js";
import { stripUnknownProtocolTags } from "../utils/protocol-markers.js";
import { stripDisplayProtocol } from "../utils/stream-marker-guard.js";

/**
 * 统一 wire 出口不变式：所有 chat.assistant_chunk / chat.assistant_done 都必须
 * 经过这一层。已知展示协议（卡片块等）留给客户端；模型自造的方括号协议标签
 * 一律在序列化前剥掉——任何调用方（对话、主动推送、引导、离线镜像）漏接 guard
 * 也不可能把自造协议发到用户眼前。
 */
function sanitizeWireValue<T>(value: T): T {
  if (typeof value === "string") return stripUnknownProtocolTags(value) as T;
  if (Array.isArray(value)) return value.map((item) => sanitizeWireValue(item)) as T;
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = sanitizeWireValue(v);
    return out as T;
  }
  return value;
}

/**
 * 分泡：一句一泡太碎、整段一泡没节奏——两句一泡，最多三泡。
 * 主动内容是已经写好的整段，不需要流式 chunk：一次 done 带 bubbles 数组，
 * 客户端按泡定稿（_finalizeBubbles 已支持「无 chunk 的一次性分泡」）。
 */
export function bubbleTextsOf(text: string, max = 3): string[] {
  const sentences = splitSentences(text).map((s) => s.trim()).filter(Boolean);
  if (sentences.length <= 1) return sentences.length ? [sentences[0]!] : [];
  const per = Math.ceil(sentences.length / Math.min(max, Math.ceil(sentences.length / 2)));
  const out: string[] = [];
  for (let i = 0; i < sentences.length; i += per) out.push(sentences.slice(i, i + per).join(""));
  return out.slice(0, max);
}

/** done.proactive：主动消息在对话契约上的附加语义（对话轮缺省不存在） */
export type ProactiveTurnMeta = {
  deliveryId: string;
  /** 通知/长按详情的标题（对话气泡不用它） */
  title?: string;
  importance?: string;
  kind?: string;
  proposalId?: string;
  source?: string;
  /** 「为什么是现在」——长按详情与通知栏共用 */
  why?: string;
  /** 补推的到点提醒：气泡按原定时刻落屏 */
  firedAt?: number;
  display?: "popup";
  /** 多端横幅归属：只有这一端弹系统通知 */
  notifyOn?: "mobile" | "desktop";
  /** 「通知即界面」的动作视图（与通知栏同一 intent） */
  actionIntent?: Record<string, unknown>;
  /** 通知栏回话的应答：把 done 同时回写到原通知线程（同一条通知原地更新） */
  notificationReply?: {
    rootIntentId: string;
    round: number;
    /** 用户那句原话：客户端据此只落一条用户气泡 */
    userText?: string;
  };
};

export type AssistantTurnInput = {
  sessionId: string;
  traceId: string;
  threadId?: string;
  finalText: string;
  mediaCards?: MediaCardItem[];
  renderBlocks?: ReadonlyArray<unknown>;
  /**
   * 结构化卡（2026-12-13 卡片通道）：主动推送卡（如快递状态卡）从这里进 done 帧
   * 的 `pushedCards` 与信封 card 块。与工具中途推送的卡同一口径——没有图片地址、
   * 只能经 blocks 渲染，所以不能塞进 mediaCards。
   */
  pushedCards?: Array<Record<string, unknown>>;
  /** 统一时间线排序键（epoch ms，2026-12-16 顺序统一）。 */
  order?: number;
  proactive: ProactiveTurnMeta;
};

/**
 * 只构造帧、不发送：投递层（WS 直推 / outreach 总线）各自决定怎么送。
 * 一次主动回合 = 一个 done 帧（多句时带 bubbles 数组）。
 */
export function buildAssistantTurnFrames(input: AssistantTurnInput): {
  frames: string[];
  messageId: string;
  bubbles: number;
} {
  // 主动消息成稿也走统一出口：先清已知展示协议与自造协议标签，再分泡/做信封
  const cleanFinalText = stripDisplayProtocol(input.finalText ?? "");
  const envelope = buildRenderEnvelope({
    finalText: cleanFinalText,
    ...(input.mediaCards?.length ? { mediaCards: input.mediaCards } : {}),
    ...(input.renderBlocks?.length ? { renderBlocks: input.renderBlocks } : {}),
    ...(input.pushedCards?.length ? { pushedCards: input.pushedCards } : {}),
  });
  const structured = envelope.blocks.some((b) => b.type !== "text");
  const baseMessageId = `assistant-${input.traceId}`;
  const tracker = new BubbleTracker(baseMessageId);
  // 有结构块 → 单条收口（卡片/媒体自带版式）；纯文本 → 按句分泡，>1 泡才带 bubbles。
  if (!structured) {
    const texts = bubbleTextsOf(envelope.finalText);
    if (texts.length > 1) for (const text of texts) tracker.appendStreamBlock(text, true);
  }
  const messageId = tracker.hasBubbles ? tracker.outboundDoneMessageId : baseMessageId;
  const frame = buildDoneFrame({
    sessionId: input.sessionId,
    traceId: input.traceId,
    ...(input.threadId ? { threadId: input.threadId } : {}),
    envelope,
    messageId,
    ...(typeof input.order === "number" ? { order: input.order } : {}),
    ...(tracker.hasBubbles ? { bubbles: tracker.snapshot } : {}),
    proactive: input.proactive,
    // 结构化卡（2026-12-13）：信封 blocks 供独立卡渲染，done 顶层 pushedCards 供
    // 客户端按 id 去重 / 回填对齐历史（与 chat-user-message 对话轮的 done 字段一致）。
    ...(input.pushedCards?.length ? { extra: { pushedCards: input.pushedCards } } : {}),
  });
  return { frames: [frame], messageId, bubbles: tracker.snapshot.length };
}

/** 唯一的 chunk 帧构造（对话流式与任何主动分段共用同一 wire 形状）。 */
export function buildChunkFrame(input: {
  sessionId: string;
  messageId: string;
  blockId: string;
  index: number;
  traceId: string;
  threadId?: string;
  chunk: string;
  sequence: number;
  phase: "interim" | "stream";
  kind?: "text";
  final?: boolean;
  /** 统一时间线排序键（epoch ms，2026-12-16 顺序统一）。 */
  order?: number;
}): string {
  return JSON.stringify(
    sanitizeWireValue({ type: ServerEventType.ChatAssistantChunk, payload: input }),
  );
}

/**
 * A2（2026-12-14 重复根治）：分泡轮的 done 只保留一种正文形态。
 *
 * done 帧历史上同时携带两套正文：`bubbles`（分泡，客户端按泡渲染）与
 * `renderEnvelope.blocks` 的顶层 text 块（v2 客户端按块渲染）。多泡轮客户端
 * 会剥掉 text 块去重（mobile_chat_controller._finalizeBubbles:4615），但
 * **单泡轮保留完整序列**（同处注释认为「渲染层按块直读不重复」）——一旦渲染
 * 层同时画泡文本与 text 块，同一段正文就出现两遍（实测「分泡的和整合的一起
 * 发出来」）。
 *
 * 出口收口：泡文本**完整覆盖**最终正文时（归一化后包含关系），把 wire 上
 * `renderEnvelope.blocks` 的 text 块**整块移除**——正文由泡承载。顶层
 * `finalText` 与 legacy `blocks` 原样保留：老客户端不认 bubbles，继续走旧字段
 * 链；通知 / 语音 / WAL 只读顶层 finalText，不受影响。
 *
 * 为什么是移除而不是置空：渲染层（message_body_renderer._buildEnvelopeBlocksBody）
 * 只要序列里有 text 块就「正文只按块渲染」，空 text 块会让单泡轮正文变空白。
 *
 * 泡文本不覆盖正文（纯卡轮正文在信封里、或泡是正文子集）时不清空，宁可保留
 * 冗余也不能让正文消失。
 */
function stripEnvelopeTextCoveredByBubbles(
  envelope: RenderEnvelope,
  bubbles: ReadonlyArray<{ id: string; text: string }> | undefined,
): RenderEnvelope {
  if (!bubbles || bubbles.length === 0) return envelope;
  const norm = (s: string): string => s.replace(/\s+/gu, "");
  const bubbleBody = norm(bubbles.map((b) => b.text).join(""));
  const finalBody = norm(envelope.finalText);
  if (!bubbleBody || !finalBody) return envelope;
  if (!bubbleBody.includes(finalBody)) return envelope;

  // 必须**移除** text 块，不能只把 text 置空：客户端渲染层的规则是
  // 「序列里有 text 块 → 正文只按块渲染（message.text 视为同一份投影）」，
  // 留一个空 text 块会让单泡轮正文直接变空白。移除后 hasTextBlock=false，
  // 渲染层先画气泡正文再接卡/媒体；纯文本轮 blocks 清空 → 客户端
  // hasV2RenderEnvelope 判 false，回退顶层 finalText，同样有正文。
  const blocks: EnvelopeBlock[] = envelope.blocks.filter((block) => block.type !== "text");
  return blocks.length === envelope.blocks.length ? envelope : { ...envelope, blocks };
}

/**
 * 唯一的 done 帧构造：信封字段只在这里展开一次。
 * `extra` 给对话轮的 utterance/toolCalls/source 等追加字段，主动轮不传。
 */
export function buildDoneFrame(input: {
  sessionId: string;
  traceId: string;
  threadId?: string;
  envelope: RenderEnvelope;
  messageId: string;
  bubbles?: Array<{ id: string; text: string; order?: number }>;
  /** 统一时间线排序键（epoch ms，2026-12-16 顺序统一）。 */
  order?: number;
  proactive?: ProactiveTurnMeta;
  extra?: Record<string, unknown>;
}): string {
  // A2：带分泡时只让泡承载正文（顶层 finalText / legacy blocks 照旧下发兜底）。
  const wireEnvelope = stripEnvelopeTextCoveredByBubbles(input.envelope, input.bubbles);
  return JSON.stringify(
    sanitizeWireValue({
      type: ServerEventType.ChatAssistantDone,
      payload: {
        sessionId: input.sessionId,
        ...expandEnvelopeToDoneFields(input.envelope),
        // 零块信封不上 wire（2026-12-25 根因修正）：本轮没有任何可渲染块
        // （空正文无结构轮/纯文本分泡轮被收口后）时，连 `renderEnvelope` 都不带——
        // 免得线格式里出现一个空信封（客户端只能靠判空猜「这轮什么都没产出」）。
        ...(wireEnvelope.blocks.length > 0
          ? { renderEnvelope: compactEnvelopeForWire(wireEnvelope) }
          : {}),
        messageId: input.messageId,
        traceId: input.traceId,
        ...(input.threadId ? { threadId: input.threadId } : {}),
        ...(typeof input.order === "number" ? { order: input.order } : {}),
        ...(input.bubbles?.length ? { bubbles: input.bubbles } : {}),
        ...(input.proactive ? { proactive: input.proactive } : {}),
        ...(input.extra ?? {}),
      },
    }),
  );
}

/**
 * 发射一次完整的 assistant 回合：结构化内容从同一个 reply 信封投影。
 * 主动内容已是成稿，不走 chunk 伪流式——done 即终态，客户端按泡定稿。
 */
export function publishAssistantTurn(
  send: (json: string) => boolean | void,
  input: AssistantTurnInput,
): { messageId: string; bubbles: number } {
  const built = buildAssistantTurnFrames(input);
  for (const frame of built.frames) send(frame);
  return { messageId: built.messageId, bubbles: built.bubbles };
}
