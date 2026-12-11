// 事实身份（2026-12-11，对齐 Muse「后台产出是评估结果，不是消息」）。
//
// 去重必须锚在**事实**上，而不是「当天」或「本轮提案」上：
//   - 同一条事实被重扫/重启/换链路读到时，身份不变 → 不会再推一次；
//   - 事实合法更新（来源版本变化）或新事件（事件实例不同）→ 身份变化 → 允许再评估。
//
// 旧实现用 `toISOString().slice(0,10)` 做日期桶，东八区每天 08:00 翻篇，
// 同一条未读会在 07:00 和 08:30 各被当成新材料再推一次；这是本次修复的根因。
// 身份直接落进 proposal 的 dedupKey / sourceKey + sourceVersion，评审库据此去重。

/** 未读会话的事实身份：同一会话同一封来信恒定；新来信（lastMessageAt 变化）才是新事实。 */
export function unreadFactId(actorId: string, conversationId: string, lastMessageAt: number): string {
  return `${actorId}|unread|${conversationId}|${lastMessageAt}`;
}

/** 目标结果的事实身份：goalId + 结果版本（缺省用 readyAt/createdAt）。 */
export function goalFactId(actorId: string, goalId: string, version: string | number): string {
  return `${actorId}|goal|${goalId}|${String(version)}`;
}
