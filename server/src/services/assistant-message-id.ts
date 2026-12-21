/**
 * 助手消息 ID 统一（2026-12-20 对齐主流 IM 的单消息 ID 体系）。
 *
 * 轮次关联只看 traceId / turnId（用户消息 id）；每条被投递的助手消息只有一个
 * 持久化 messageId：
 *   - 本轮第 1 条消息（首泡）  → `assistant-<用户消息id>`（规范基础 id）
 *   - 本轮第 N 条消息（N≥2）  → `assistant-<用户消息id>-b<N>`
 *
 * 历史遗留的 `-b1`（首泡别名）、`-bf`（追加泡别名）、`-hist-N`（旧回填）
 * 不再生成；读取侧一律经本模块折叠成规范 id，存量 WAL 由迁移脚本一次性清洗。
 */

export const ASSISTANT_ID_PREFIX = "assistant-";

/** 由轮次基础 id（`assistant-<uid>` 或裸 `<uid>`）生成第 index（0 起）条消息 id。 */
export function canonicalAssistantBubbleId(
  baseMessageId: string,
  index: number,
): string {
  const trimmed = baseMessageId.trim();
  const base = trimmed.startsWith(ASSISTANT_ID_PREFIX)
    ? trimmed
    : `${ASSISTANT_ID_PREFIX}${trimmed}`;
  return index <= 0 ? base : `${base}-b${index + 1}`;
}

/** 把任意助手消息 id（含旧 -b1/-bf/-hist-N）归一到所属轮的规范基础 id。 */
export function assistantBaseIdFromAny(messageId: string): string {
  const trimmed = messageId.trim();
  if (!trimmed.startsWith(ASSISTANT_ID_PREFIX)) return "";
  const rest = trimmed.slice(ASSISTANT_ID_PREFIX.length);
  const m = /^(.+?)(?:-b\d+|-bf|-hist-\d+)$/.exec(rest);
  const anchor = m ? m[1] : rest;
  return anchor ? `${ASSISTANT_ID_PREFIX}${anchor}` : "";
}

/** 把一轮的泡数组 id 按顺序重排为规范 id（首泡=基础 id，后续=-b2/-b3…）。 */
export function canonicalizeAssistantBubbles<T extends { id: string }>(
  baseMessageId: string,
  bubbles: ReadonlyArray<T>,
): T[] {
  return bubbles.map((b, index) => ({
    ...b,
    id: canonicalAssistantBubbleId(baseMessageId, index),
  }));
}