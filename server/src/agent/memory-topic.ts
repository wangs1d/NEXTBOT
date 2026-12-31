const TOPIC_RULES: ReadonlyArray<{ topic: string; patterns: RegExp[] }> = [
  { topic: "wallet", patterns: [/转账|汇款|钱包|余额|充值|支付|消费|红包|账单/i] },
  { topic: "calendar", patterns: [/日程|提醒|闹钟|安排|待办|会议|预约/i] },
  { topic: "world", patterns: [/世界|技能商店|自由市场|点数/i] },
  { topic: "entertainment", patterns: [/娱乐|音乐|电影|电视|综艺|KTV|唱歌/i] },
  { topic: "social", patterns: [/推文|发帖|评论|点赞|社交|动态/i] },
  { topic: "creative", patterns: [/文案|写作|翻译|润色|策划|故事|文章|ppt/i] },
  { topic: "tech", patterns: [/代码|编程|debug|脚本|自动化|rpa|部署|运维|api/i] },
  { topic: "info", patterns: [/搜索|调研|比价|查询|新闻|天气/i] },
  { topic: "life", patterns: [/外卖|点餐|订票|酒店|机票|电影|购物|网购/i] },
  { topic: "security", patterns: [/安全|风险|权限|审批|异常|诈骗|钓鱼/i] },
  { topic: "preference", patterns: [/记住|偏好|喜欢|讨厌|生日|纪念日|重要/i] },
];

/** 从用户/任务文本推断话题桶（统一窗口内软分区）。 */
export function inferMemoryTopic(text: string): string {
  const t = text.trim();
  if (!t) return "general";
  for (const { topic, patterns } of TOPIC_RULES) {
    if (patterns.some((p) => p.test(t))) return topic;
  }
  return "general";
}
