// 主动消息频率策略（Muse 对齐）：模型负责判断价值，系统负责保护注意力预算。
//
// 评审模型不能绕过全局间隔、每日上限、社交上限和 DND。这些闸门不是替模型
// 判断「值不值得说」，而是在消息已经被选中后，防止扫描故障、重复触发或离线
// 重试把用户淹没。用户设定的提醒、critical、明确订阅的时效事项仍走必达层。
// 重要边界：用户自己设的闹钟/日程提醒、critical 消息不占额度——它们不是
// 「Agent 想说话」，而是用户点名要的触达；把这类也砍掉会直接伤到信任。
import type { FrequencyTier } from "./touchpoint-planner.js";
import type { ProactiveProposal } from "./pipeline-types.js";

export type FrequencyPolicy = {
  /** 设置页展示的中文档名（Muse 同款五档） */
  label: "安静" | "克制" | "标准" | "主动" | "黏人";
  /**
   * Agent 自发消息的每日总量上限。事务性/用户点名事项由 essential 旁路。
   */
  dailyTotal: number;
  /** 闲聊/社交类消息的每日上限，与事务额度分账。 */
  socialDaily: number;
  /** 同一用户连续主动消息的最小间隔，同时作为批量合并窗口。 */
  mergeWindowMs: number;
};

/**
 * 五档频率保护。档位同时影响评审门槛和确定性的安全边界：
 * 安静/克制减少主动触达，主动/黏人提高额度，但任何档位都不能取消去重、
 * DND、离线幂等和同一时段的消息洪峰保护。
 */
export const FREQUENCY_POLICY: Record<FrequencyTier, FrequencyPolicy> = {
  quiet: { label: "安静", dailyTotal: 2, socialDaily: 2, mergeWindowMs: 120 * 60_000 },
  reserved: { label: "克制", dailyTotal: 5, socialDaily: 5, mergeWindowMs: 60 * 60_000 },
  normal: { label: "标准", dailyTotal: 10, socialDaily: 10, mergeWindowMs: 30 * 60_000 },
  chatty: { label: "主动", dailyTotal: 18, socialDaily: 18, mergeWindowMs: 15 * 60_000 },
  clingy: {
    label: "黏人",
    dailyTotal: Number.POSITIVE_INFINITY,
    socialDaily: Number.POSITIVE_INFINITY,
    mergeWindowMs: 10 * 60_000,
  },
};

export function policyOf(tier: FrequencyTier): FrequencyPolicy {
  return FREQUENCY_POLICY[tier] ?? FREQUENCY_POLICY.normal;
}

/**
 * 档位 → 评审口径。
 *
 * 这里把每一档翻成一条明确的评审标准，
 * 由 buildBriefingPrompt 替换默认的「门槛必须高」——判断权仍在模型手里，
 * 只是让它知道用户希望的门槛在哪。
 */
export const REVIEW_TIER_GUIDE: Record<FrequencyTier, string> = {
  quiet:
    "用户把频率偏好设为「安静」：只有确有必要打扰的新情况（行程变动、急事、需要他拿主意）才开口；其余请选 idea 或 silent。",
  reserved:
    "用户把频率偏好设为「克制」：明显有价值才开口，日常小进展默认进「想法」（idea），不弹通知。",
  normal:
    "用户把频率偏好设为「标准」：主动消息的门槛要有一定高度——真正有意义的新情况，或需要用户拿主意时才开口。",
  chatty:
    "用户把频率偏好设为「主动」：门槛适度放低——有价值的新变化、有意思的进展、与近期关注相关的事都可以开口说；不必等到「非打扰不可」，但不要编造、不要重复已说过的话。",
  clingy:
    "用户把频率偏好设为「黏人」：尽量开口——只要对用户有实际信息量、或能自然接一句，就可以说；确实无事可说时保持沉默，绝不编造。",
};

export function reviewGuideOf(tier: FrequencyTier): string {
  return REVIEW_TIER_GUIDE[tier] ?? REVIEW_TIER_GUIDE.normal;
}

/**
 * 档位 → 主动闲聊口径（通道 B · AgentChatService 用）。
 * 与评审口径同一份五档、同一个「档位即门槛」语义，只是措辞换成聊天的分寸：
 * 评审口径里的 idea / silent 是简报处置项，闲聊输出没有这两个选项，不能照搬。
 */
export const CHAT_TIER_GUIDE: Record<FrequencyTier, string> = {
  quiet: "用户把主动频率设为「安静」：默认别开口；只有真的惦记他、确实值得说一句时才说，其余保持沉默。",
  reserved: "用户把主动频率设为「克制」：大多数时候保持沉默，真想说什么时挑一句最值得说的。",
  normal: "用户把主动频率设为「标准」：有真的想说的就自然说一句；没有就沉默，不硬找话。",
  chatty: "用户把主动频率设为「主动」：不用等非说不可，有念头、有想接着聊的就可以随口搭一句。",
  clingy: "用户把主动频率设为「黏人」：想聊就聊，随口搭话、分享自己的念头都可以；但仍不要没话找话、不要重复。",
};

export function chatGuideOf(tier: FrequencyTier): string {
  return CHAT_TIER_GUIDE[tier] ?? CHAT_TIER_GUIDE.normal;
}

/**
 * 用户自己点名要的触达（闹钟/日程/行程/临会）与 critical：
 * 不受每日总量上限约束，也不参与「同一时段合并」的等待。
 */
const ESSENTIAL_KINDS = new Set<string>([
  // 用户自己设的提醒 / 闹钟 / 日程
  "reminder",
  "schedule_reminder",
  "schedule_upcoming",
  "schedule_pre_reminder",
  "alarm",
  "alarm_fallback",
  "alarm_wake",
  "timer",
  "wake",
  // 用药：漏一颗是会出事的，不能被「今天聊够了」挤掉
  "medication",
  "medication_miss",
  // 行程与通话
  "transfer_reminder",
  "travel",
  "trip",
  "flight",
  "hotel",
  "ride",
  "voip",
  "phone_call",
  // 用户点名让 Agent 跑的后台任务：结果是他要的，不该被"今天聊够了"压到明天
  "agent_task",
  "task_progress",
  // 每日固定节目（明日速览 / 月报 / 天气简报）：属于计划内容，不算「Agent 想聊天」
  "evening_digest",
  "digest",
  "monthly_report",
  "weather_brief",
  "weather_alert",
  // 快递状态（2026-12-13）：派送中/入柜/签收是用户等着的时效信息，到手就得说，
  // 不能被「今天聊够了」压到明天。每个状态只推一次（dedupKey 带 actorId 与状态）。
  "parcel_status",
]);

const ESSENTIAL_SOURCES = new Set<string>([
  "schedule",
  "reminder",
  "calendar",
  "alarm",
  "intelligent_reminder",
]);

export function isEssentialProactive(p: ProactiveProposal): boolean {
  if (p.importance === "critical") return true;
  if (ESSENTIAL_KINDS.has(p.kind)) return true;
  const source = String(p.source ?? "");
  if (ESSENTIAL_SOURCES.has(source)) return true;
  // 带前缀的命名族（action.bill_parcel / wellness.sleep_boundary）：取叶子再看一次
  const leaf = p.kind.split(/[.:]/).pop() ?? "";
  if (leaf !== p.kind && ESSENTIAL_KINDS.has(leaf)) return true;
  return false;
}
