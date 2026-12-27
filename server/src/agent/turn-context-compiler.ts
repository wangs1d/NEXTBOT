import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

import { semanticFingerprint } from "../services/memory-record-utils.js";

/**
 * 本轮对话覆盖账本。
 *
 * 原始线程（含窗口外 rolling recap）是近期对话的唯一 Prompt 权威；其他记忆源
 * 只能补充它尚未覆盖的内容。指纹只做同源副本去重，不承担语义相关性判断。
 */
export type ConversationCoverage = {
  text: string;
  fingerprints: ReadonlySet<string>;
  turnIds: ReadonlySet<string>;
};

export type TurnShortTermContext = {
  workingMemorySummary?: string;
  sessionTaskContext?: string;
  trace: {
    coveredLinesDropped: number;
    crossSourceLinesDropped: number;
    coveredTurnIds: string[];
  };
};

/** 角色、时间帧和排版不属于记忆身份；去重前统一剥离。 */
export function conversationFingerprint(text: string): string {
  const normalized = text
    .trim()
    .replace(/^[-*]\s+/, "")
    .replace(/^\[ts:[^\]]+\]\s*/i, "")
    .replace(/^\[[^\]]*(?:session-recap|action-ledger|commitment-stack)[^\]]*\]\s*/i, "")
    .replace(/^(?:用户|助手|User|Assistant|Agent|U|A)\s*[:：|]\s*/i, "")
    .replace(/^\[\d{4}\/\d{1,2}\/\d{1,2}(?:\s+周.)?(?:\s+\d{1,2}:\d{2}(?::\d{2})?)?\]\s*/i, "")
    .replace(/^(?:用户|助手|User|Assistant|Agent|U|A)\s*[:：|]\s*/i, "")
    // 主库情景/原文候选的排版前缀：「（2026-12-25）…」「（2026-12-25 原始记录）…」
    .replace(/^[（(]\s*\d{4}[-/]\d{1,2}[-/]\d{1,2}[^）)]*[）)]\s*/, "")
    // 日志固化行在非方括号形态下的头：「日志固化 2026-12-25 20:07·用户：…」
    .replace(/^日志固化\s*[^·]*·\s*(?:用户|助手|Agent|fact|prefer|commit)\s*[:：]?\s*/i, "")
    .trim();
  return semanticFingerprint(normalized);
}

function messageText(message: ChatCompletionMessageParam): string {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      if (part && typeof part === "object" && "type" in part && part.type === "text" && "text" in part) {
        return typeof part.text === "string" ? part.text : "";
      }
      return "";
    })
    .filter(Boolean)
    .join("\n");
}

function messageTurnIds(message: ChatCompletionMessageParam): string[] {
  const metadata = (message as ChatCompletionMessageParam & {
    metadata?: { clientMessageId?: unknown; turnId?: unknown; messageId?: unknown };
  }).metadata;
  return [metadata?.turnId, metadata?.clientMessageId, metadata?.messageId]
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim());
}

/** 从同一份线程快照建立覆盖账本；recap 与近期原文都登记，但不会被再次发送。 */
export function buildConversationCoverage(
  messages: ChatCompletionMessageParam[],
): ConversationCoverage {
  const texts: string[] = [];
  const fingerprints = new Set<string>();
  const turnIds = new Set<string>();
  for (const message of messages) {
    const text = messageText(message).trim();
    const isRecap = message.role === "system" && /^(?:\[ts:[^\]]+\]\s*)?\[session-recap\]/i.test(text);
    if ((message.role !== "user" && message.role !== "assistant" && !isRecap) || !text) continue;
    texts.push(text);
    for (const id of messageTurnIds(message)) turnIds.add(id);
    for (const line of text.split(/\r?\n/)) {
      const fingerprint = conversationFingerprint(line);
      if (fingerprint) fingerprints.add(fingerprint);
    }
    const whole = conversationFingerprint(text);
    if (whole) fingerprints.add(whole);
  }
  return { text: texts.join("\n"), fingerprints, turnIds };
}

function substantive(line: string): boolean {
  const value = line.trim();
  if (!value) return false;
  if (/^【[^】]+】$/.test(value)) return false;
  if (/^\[[a-z][a-z0-9_-]*\]$/i.test(value)) return false;
  if (/^（.*）$/.test(value) && value.length < 160) return false;
  return true;
}

/**
 * 删除线程已经提供的同源行，保留块内其余新信息。若只剩标题/免责空壳则整块不注入。
 */
export function filterConversationCoveredLines(
  text: string | undefined,
  coverage: ConversationCoverage,
  additionalFingerprints?: ReadonlySet<string>,
): { text?: string; dropped: number } {
  if (!text?.trim()) return { dropped: 0 };
  const kept: string[] = [];
  let dropped = 0;
  for (const line of text.split(/\r?\n/)) {
    const fingerprint = conversationFingerprint(line);
    if (fingerprint && (coverage.fingerprints.has(fingerprint) || additionalFingerprints?.has(fingerprint))) {
      dropped += 1;
      continue;
    }
    kept.push(line);
  }
  const compacted = kept.join("\n").trim();
  return {
    text: kept.some(substantive) ? compacted || undefined : undefined,
    dropped,
  };
}

/**
 * 短期上下文唯一编译入口。
 *
 * 接口刻意不接收 daily digest、recentConversationHistory 或 episodic transcript：
 * 这些 transcript 副本没有第二种 Prompt 表示。工作记忆与会话任务态可以保留，
 * 但必须先经过线程覆盖去重，再进入最终 Prompt。
 */
export function compileTurnShortTermContext(input: {
  coverage: ConversationCoverage;
  workingMemorySummary?: string;
  sessionTaskContext?: string;
}): TurnShortTermContext {
  const working = filterConversationCoveredLines(input.workingMemorySummary, input.coverage);
  const workingFingerprints = new Set<string>();
  for (const line of working.text?.split(/\r?\n/) ?? []) {
    const fingerprint = conversationFingerprint(line);
    if (fingerprint) workingFingerprints.add(fingerprint);
  }
  const session = filterConversationCoveredLines(
    input.sessionTaskContext,
    input.coverage,
    workingFingerprints,
  );
  return {
    ...(working.text ? { workingMemorySummary: working.text } : {}),
    ...(session.text ? { sessionTaskContext: session.text } : {}),
    trace: {
      coveredLinesDropped: working.dropped + session.dropped,
      crossSourceLinesDropped: session.dropped,
      coveredTurnIds: [...input.coverage.turnIds],
    },
  };
}
