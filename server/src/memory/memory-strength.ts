/**
 * 统一记忆强度模型（Memory Strength）——「像人」的记住 / 淡忘口径，唯一事实源。
 *
 * 对标主流：
 *  - ACT-R 激活（频率 + 新近度统一成激活量，越常被提取越难忘）；
 *  - Generative Agents：recency × importance × relevance 的加权评分；
 *  - MemoryBank / 艾宾浩斯：复习增强 + 遗忘曲线（复用 retention-policy.memoryDecayFactor）；
 *  - 睡眠神经科学（SHY）：情绪显著性 / 高光 / 用户显式“记住”的记忆抗遗忘，
 *    长期不用、低价值的记忆在夜间巩固中逐级降档 → 归档 → 删除。
 *
 * 本模型只做纯计算（零 IO），供 sleep cycle / 夜间巩固 / 记忆中心诊断共用，
 * 与 MemoryForgettingController 的连续打分口径保持同一套因子（不再两边各写一套）。
 *
 * 设计要点：
 *  - 时间只是衰减项之一，不是唯一判据：importance / 情绪显著性 / 访问频率都能把记忆留住；
 *  - 天花板 1.0，地板约 0.15（低价值节点长期不用的下限），档位阈值即按此分布校准（2767 节点实测：
 *    p50≈0.207，p75≈0.322，p90≈0.452）。
 */

import { clamp01Finite as clamp01 } from "../kernel/math.js";
import { memoryDecayFactor } from "./retention-policy.js";
import { emotionalSalience, emotionFromMetadata } from "../services/emotion-memory.js";

export interface MemoryStrengthNode {
  importance?: number;
  confidence?: number;
  frequencyScore?: number;
  accessCount?: number;
  timestamp?: string;
  lastAccessedAt?: string;
  correctness?: string;
  deletionStage?: string;
  emotionTags?: string[];
  userFeedbackScore?: number;
  metadata?: Record<string, unknown>;
}

export interface MemoryStrengthFactors {
  /** 访问频率分（frequencyScore/5，0-1） */
  frequency: number;
  /** 新近度（memoryDecayFactor：7 天半衰期 + 访问加成 + 情绪加成） */
  recency: number;
  importance: number;
  /** 情绪显著性/用户显式重视（0-1） */
  salience: number;
  /** 用户反馈分（0-1） */
  feedback: number;
}

export interface MemoryStrengthResult {
  /** 综合记忆强度 0-1 */
  strength: number;
  factors: MemoryStrengthFactors;
  /** 中文人话理由（可直接展示给用户：“为什么记得 / 为什么淡了”） */
  reasons: string[];
}

export const MEMORY_STRENGTH_WEIGHTS = {
  frequency: 0.25,
  recency: 0.4,
  importance: 0.2,
  feedback: 0.05,
  salience: 0.1,
} as const;

/**
 * 情绪/重要性显著性 0-1。
 * metadata.emotion（写入侧规则推断）优先 → emotionTags 兜底；
 * 再叠加 metadata.salience / userImportance / highSignal / pinned（用户显式重视）。
 */
export function nodeSalience(node: MemoryStrengthNode): number {
  const meta = node.metadata ?? {};
  let s = 0;
  const signal = emotionFromMetadata(meta);
  if (signal) {
    s = emotionalSalience(signal);
  } else if ((node.emotionTags ?? []).length > 0) {
    s = 0.35;
  }
  for (const key of ["salience", "userImportance"]) {
    const v = meta[key];
    if (typeof v === "number" && Number.isFinite(v)) s = Math.max(s, clamp01(v));
  }
  if (meta.highSignal === true) s = Math.max(s, 0.5);
  if (meta.pinned === true) s = 1;
  return clamp01(s);
}

const MS_PER_DAY = 86_400_000;

export function computeMemoryStrength(node: MemoryStrengthNode, now: number | Date = Date.now()): MemoryStrengthResult {
  const nowMs = now instanceof Date ? now.getTime() : now;
  const lastAccessTs = Date.parse(node.lastAccessedAt || node.timestamp || "");
  const idleDays = Number.isFinite(lastAccessTs) ? Math.max(0, (nowMs - lastAccessTs) / MS_PER_DAY) : 30;
  const salience = nodeSalience(node);
  const recency = memoryDecayFactor({
    ageDays: idleDays,
    accessCount: Math.max(0, node.accessCount ?? 0),
    emotionalSalience: salience,
  });
  const frequency = clamp01((node.frequencyScore ?? 0) / 5);
  const importance = clamp01(node.importance ?? 0);
  const feedback = clamp01(node.userFeedbackScore ?? 1);
  const factors: MemoryStrengthFactors = { frequency, recency, importance, salience, feedback };
  const w = MEMORY_STRENGTH_WEIGHTS;
  let strength = clamp01(
    w.frequency * frequency +
      w.recency * recency +
      w.importance * importance +
      w.feedback * feedback +
      w.salience * salience,
  );
  // 被取代/过期的旧事实与冲突标记：进一步压低强度（写侧仍可审计，但不再值得占记忆容量）
  const meta = node.metadata ?? {};
  if (meta.superseded === true) strength = clamp01(strength - 0.15);
  if (node.correctness === "rejected") strength = clamp01(strength - 0.2);
  else if (node.correctness === "suspected_error") strength = clamp01(strength - 0.08);

  const reasons: string[] = [];
  if (salience >= 0.6) reasons.push("带情绪显著性/用户显式重视，抗遗忘");
  else if (importance >= 0.7) reasons.push("高重要度记忆");
  if ((node.accessCount ?? 0) >= 2) reasons.push(`被回忆过 ${node.accessCount} 次，得到加固`);
  if (idleDays >= 14) reasons.push(`已 ${Math.round(idleDays)} 天未被想起`);
  if (node.correctness === "confirmed") reasons.push("已确认事实，受保护");
  return { strength, factors, reasons };
}

/* ───────────────────────────── 档位阈值（唯一口径） ───────────────────────────── */

/**
 * 夜间巩固（睡眠）的强度门：强度低于门 + 闲置达到天数，才推进一档。
 * 校准依据（2026-12-21 线上 2767 节点分布：p25=0.162 / p50=0.207 / p75=0.322 / p90=0.452）：
 *  - downrank 0.32 ≈ 中位偏上：长期不用的记忆先降权（仍可召回，只是分量变轻）；
 *  - cold 0.24：进一步归档；
 *  - softDelete 0.18：进入 30 天可恢复的软删除；
 *  - soft_deleted 满 30 天：硬删除（物理清理，级联删边/版本）。
 * 高情绪显著性（salience≈1）长期不用的 S 下限约 0.33 → 自然免疫 downrank；
 * confirmed / pinned 直接豁免（与 nextGraphRetentionStage 一致）。
 */
export const STRENGTH_GATES = {
  downrank: 0.32,
  cold: 0.24,
  softDelete: 0.18,
  downrankIdleDays: 7,
  coldIdleDays: 14,
  softDeleteIdleDays: 30,
  hardDeleteAfterSoftDays: 30,
} as const;

/** 每夜每个 actor 最多推进的档位数占该 actor 节点数的比例（防止一夜雪崩式清库） */
export const NIGHTLY_STAGE_CHANGE_MAX_RATIO = 0.05;
/** 每 actor 活跃节点硬预算：超出后按强度升序把最弱的降权（从机制上保证节点数有界） */
export const ACTOR_ACTIVE_NODE_BUDGET = 3000;
/** 派生层（知识提炼 / 联想推测）最多占总节点的比例 */
export const ACTOR_DERIVED_NODE_RATIO_BUDGET = 0.15;
/** 夜间「回放加固」的最低强度 */
export const REINFORCE_MIN_STRENGTH = 0.5;

export type StrengthRetentionStage = "downranked" | "cold" | "soft_deleted" | "hard_deleted";

/**
 * 根据记忆强度 + 闲置天数给出应推进到的下一档（null = 留在原档）。
 * 幂等：同一档位变更 24h 内不会重复推进。
 */
export function resolveStrengthRetentionStage(
  node: MemoryStrengthNode,
  strength: number,
  now: number = Date.now(),
): StrengthRetentionStage | null {
  if (node.correctness === "confirmed" || node.metadata?.pinned === true) return null;
  const lastAccess = Date.parse(node.lastAccessedAt || node.timestamp || "");
  const lastTransition = Date.parse(
    String(node.metadata?.retentionStageChangedAt ?? node.lastAccessedAt ?? node.timestamp ?? ""),
  );
  if (!Number.isFinite(lastAccess) || !Number.isFinite(lastTransition)) return null;
  const idleDays = Math.max(0, (now - lastAccess) / MS_PER_DAY);
  const sinceTransitionDays = Math.max(0, (now - lastTransition) / MS_PER_DAY);
  // 幂等：同一档位至少停留 1 天，重启/重复调度不会反复推进
  if (now - lastTransition < MS_PER_DAY) return null;

  switch (node.deletionStage) {
    case "active":
      return idleDays >= STRENGTH_GATES.downrankIdleDays && strength < STRENGTH_GATES.downrank
        ? "downranked"
        : null;
    case "downranked":
      return idleDays >= STRENGTH_GATES.coldIdleDays && strength < STRENGTH_GATES.cold ? "cold" : null;
    case "cold":
      return idleDays >= STRENGTH_GATES.softDeleteIdleDays && strength < STRENGTH_GATES.softDelete
        ? "soft_deleted"
        : null;
    case "soft_deleted":
      return sinceTransitionDays >= STRENGTH_GATES.hardDeleteAfterSoftDays ? "hard_deleted" : null;
    default:
      return null;
  }
}