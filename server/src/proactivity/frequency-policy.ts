// 主动消息频率策略（2026-12-05 用户定调：硬闸全拆，只留去重）。
//
// 每日额度 / 社交额度 / 合并窗口都不再参与裁决：扫到什么、值不值得说，
// 交给评审模型判断；重复内容仍由已说过台账与 dedupKey 去重。
// 档位只作为「用户希望的频率偏好」一句话注入评审 prompt，以及设置页展示。
// 重要边界：用户自己设的闹钟/日程提醒、critical 消息不占额度——它们不是
// 「Agent 想说话」，而是用户点名要的触达；把这类也砍掉会直接伤到信任。
import type { FrequencyTier } from "./touchpoint-planner.js";
import type { ProactiveProposal } from "./pipeline-types.js";

export type FrequencyPolicy = {
  /** 设置页展示的中文档名（Muse 同款五档） */
  label: "安静" | "克制" | "标准" | "主动" | "黏人";
  /**
   * 历史字段：Agent 自发消息的每日总量上限。
   * 2026-12-05 起恒为 Infinity——硬闸全拆，值不值得说交给模型。
   */
  dailyTotal: number;
  /** 历史字段：闲聊/社交日上限；同样恒为 Infinity。 */
  socialDaily: number;
  /** 历史字段：同一时段合并窗口；恒为 0（不再攒批拖延）。 */
  mergeWindowMs: number;
};

/**
 * 五档（2026-12-05 用户定调：硬闸全拆，只留去重）：
 * 安静 / 克制 / 标准 / 主动 / 黏人不再对应任何每日额度或合并窗口——
 * 扫到的东西由评审模型自己判断值不值得说，频控不再替它做决定。
 * 档位保留为一句话偏好注入评审 prompt（见 bootstrap 的 frequencyPreference），
 * 以及设置页展示；额度字段保留为 Infinity、窗口为 0 以兼容旧调用点与诊断。
 */
export const FREQUENCY_POLICY: Record<FrequencyTier, FrequencyPolicy> = {
  quiet: { label: "安静", dailyTotal: Number.POSITIVE_INFINITY, socialDaily: Number.POSITIVE_INFINITY, mergeWindowMs: 0 },
  reserved: { label: "克制", dailyTotal: Number.POSITIVE_INFINITY, socialDaily: Number.POSITIVE_INFINITY, mergeWindowMs: 0 },
  normal: { label: "标准", dailyTotal: Number.POSITIVE_INFINITY, socialDaily: Number.POSITIVE_INFINITY, mergeWindowMs: 0 },
  chatty: { label: "主动", dailyTotal: Number.POSITIVE_INFINITY, socialDaily: Number.POSITIVE_INFINITY, mergeWindowMs: 0 },
  clingy: {
    label: "黏人",
    dailyTotal: Number.POSITIVE_INFINITY,
    socialDaily: Number.POSITIVE_INFINITY,
    mergeWindowMs: 0,
  },
};

export function policyOf(tier: FrequencyTier): FrequencyPolicy {
  return FREQUENCY_POLICY[tier] ?? FREQUENCY_POLICY.normal;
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
  "meeting_soon",
  "meeting_soon_early",
  "meeting_early",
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
