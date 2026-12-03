// 主动消息频率策略（2026-12-03 用户定调）：低 / 中 / 高三档，每档给一套
// 「每天最多几条 + 社交闲聊占几条 + 同一时段等多久合并」。
//
// 为什么收口成一张表：此前预算散在 FrequencyGovernor（社交日预算）与触点计划
// （slots）两处，用户设置页的三档文案与实际行为各说各话；这里成为唯一口径，
// 频控、合并窗口与设置页说明都读同一张表。
//
// 重要边界：用户自己设的闹钟/日程提醒、critical 消息不占额度——它们不是
// 「Agent 想说话」，而是用户点名要的触达；把这类也砍掉会直接伤到信任。
import type { FrequencyTier } from "./touchpoint-planner.js";
import type { ProactiveProposal } from "./pipeline-types.js";

export type FrequencyPolicy = {
  /** 设置页展示的中文档名（Muse 同款五档） */
  label: "安静" | "克制" | "标准" | "主动" | "黏人";
  /**
   * Agent 自发消息的每日总量上限（不含用户提醒/闹钟/critical）。
   * 计数口径 = 真正送达的一条（同一时段合并后算一条）。
   *
   * 这是**天花板不是目标**（Muse 的设计）：实际说不说由牵挂账本与冷却决定，
   * 账本里没记下任何想说的话时，额度再高也不开口。
   */
  dailyTotal: number;
  /** 其中「闲聊/社交」最多几条（打招呼、接话、兴趣分享…） */
  socialDaily: number;
  /** 同一时段合并窗口：新消息先等这么久，攒到多条就一次说完 */
  mergeWindowMs: number;
};

/**
 * 五档标定值（2026-12-03 用户实证后收紧）：
 * 安静 2 / 克制 5 / 标准 10 / 主动 18 / 黏人不设上限。
 *
 * 内部键沿用 quiet/normal/chatty 三个历史值，新增 reserved（克制）与
 * clingy（黏人）——老用户已存的档位无需迁移，`chatty` 语义正好是「主动」。
 *
 * 收紧依据（用户实拍）：短信扫描、备案回执、离线关怀三条不同来源的消息在 11 分钟
 * 内各走各的 kind，分 kind 冷却一条都拦不住，锁屏上叠了三条。合并窗口同时充当
 * **最小间隔**（见 FrequencyGovernor.agentGapRemainingMs）：标准档 30 分钟内最多
 * 开口一次，攒到的一起说。
 */
export const FREQUENCY_POLICY: Record<FrequencyTier, FrequencyPolicy> = {
  // 合并窗口是「后台扫描到的东西先攒多久再说」：档位越安静，攒得越久；
  // 粘人档也不做「来一条推一条」，仍有 10 分钟去重窗口。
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
