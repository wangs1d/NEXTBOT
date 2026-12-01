// 投递点的话题键归一：发件人优先（message_watch），否则摘要前缀（去空白）。
// 话题键目前只用于 outcome 记录（按话题维度留存学习信号）。
// 历史注：原 TopicDismissTracker（同话题连续 dismiss → mute_suggest 建议）已随
// mute_suggest 种类一起删除（2026-12-01），本文件仅保留 topicKeyOfProposal。
/** 投递点的话题键归一：发件人优先（message_watch），否则摘要前缀（去空白） */
export function topicKeyOfProposal(p: {
  title: string;
  summary: string;
  detail?: Record<string, string>;
}): string | undefined {
  const sender = p.detail?.["发件人"] ?? p.detail?.["sender"];
  if (sender && sender.trim()) return `发件人:${sender.trim()}`.slice(0, 40);
  const base = (p.summary || p.title).replace(/\s+/g, "");
  return base.slice(0, 16) || undefined;
}
