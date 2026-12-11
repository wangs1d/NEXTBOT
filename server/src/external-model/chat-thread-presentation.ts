import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

import { readUserMessageClientId } from "./chat-thread-client-id.js";

/**
 * 对话呈现快照（2026-12-11 卡片历史统一）。
 *
 * 线程里的 assistant 正文是模型原文（卡片标记与 side-channel 卡在出口才附加），
 * 侧聊历史又只能读线程——于是「当轮看得见、重启/换设备就没了」。
 * 这里把出口定稿的呈现形态作为消息 metadata 落盘：正文（含卡片标记）、
 * 媒体卡、分泡数组、summaryCard、中途推送卡、信封 blocks。
 *
 * 与 `__ts` / `__clientMessageId` 同类：只属于线程内部，**绝不进 LLM 上下文**，
 * 发往模型前由 `stripPersistedPresentationField` 剥掉；历史接口按需读取。
 */
export type ThreadPresentationSnapshot = {
  /** 出口定稿正文（含 [AGENT_RESULT_CARD_START] 卡片标记的完整文本）。 */
  text?: string;
  mediaCards?: unknown[];
  bubbles?: Array<{ id: string; text: string }>;
  summaryCard?: Record<string, unknown>;
  pushedCards?: unknown[];
  blocks?: unknown[];
};

/** 落盘 metadata 字段名（线程内部元数据，绝不进 LLM 上下文正文）。 */
export const PERSISTED_PRESENTATION_FIELD = "__presentation";

export function readThreadPresentation(
  msg: ChatCompletionMessageParam,
): ThreadPresentationSnapshot | null {
  const raw = (msg as unknown as Record<string, unknown>)[PERSISTED_PRESENTATION_FIELD];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  return raw as ThreadPresentationSnapshot;
}

/** 给消息对象打上呈现快照（覆盖写；只在内存线程对象上调用）。 */
export function tagThreadPresentation(
  msg: ChatCompletionMessageParam,
  snapshot: ThreadPresentationSnapshot,
): void {
  (msg as unknown as Record<string, unknown>)[PERSISTED_PRESENTATION_FIELD] = snapshot;
}

/** LLM 视图克隆时剥掉呈现快照（发往模型的消息不带线程内部元数据）。 */
export function stripPersistedPresentationField<T extends ChatCompletionMessageParam>(
  msg: T,
): T {
  if (
    (msg as unknown as Record<string, unknown>)[PERSISTED_PRESENTATION_FIELD] ===
    undefined
  ) {
    return msg;
  }
  const cloned = { ...msg } as T & Record<string, unknown>;
  delete cloned[PERSISTED_PRESENTATION_FIELD];
  return cloned;
}

/**
 * 按本轮 clientMessageId 把呈现快照挂到该轮的 assistant 消息上。
 *
 * 定位口径与「删除这一轮」一致：先找带该 id 的 user 消息，再取其后第一条
 * assistant（允许 content 为 null——纯卡轮正文天然为空）。找不到返回 false，
 * 调用方静默降级（历史回放继续走正文标记）。
 */
export function attachPresentationToThreadTurn(
  msgs: ChatCompletionMessageParam[],
  clientMessageId: string | undefined,
  snapshot: ThreadPresentationSnapshot,
): boolean {
  const id = clientMessageId?.trim();
  if (!id) return false;
  let userIndex = -1;
  for (let i = msgs.length - 1; i >= 0; i--) {
    const msg = msgs[i];
    if (msg?.role === "user" && readUserMessageClientId(msg) === id) {
      userIndex = i;
      break;
    }
  }
  if (userIndex < 0) return false;
  for (let i = userIndex + 1; i < msgs.length; i++) {
    const msg = msgs[i];
    if (!msg) continue;
    if (msg.role === "user") break;
    if (msg.role !== "assistant") continue;
    tagThreadPresentation(msg, snapshot);
    return true;
  }
  return false;
}
