/**
 * 到点提醒展示文案（2026-11-25 用户定调）：文案只由模型在创建时写好，
 * 投递层不再二次改写口吻，也不做「到点提醒」式兜底——没有文案就原样返回空串，
 * 由装配层的到点组稿经一次 LLM 补写。
 */
export function formatReminderDisplayMessage(subject: string): string {
  return subject.trim();
}
