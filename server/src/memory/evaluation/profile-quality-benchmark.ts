/**
 * 画像写入 / 生命周期质量基准（前后对比用，确定性、可复跑）。
 *
 * 「旧规则」= 本轮优化前的行为模型：
 *   - 写入：grounded 且通过既有净噪函数就落画像（无置信度/瞬时状态/含糊措辞分流）；
 *   - 生命周期：统一固定 90 天 / 180 天阈值。
 * 「新规则」= 自动分流闸 + 领域半衰期×复现次数的连续衰减。
 *
 * 注意：这是基于固定样本集的离线基准，不等同线上真实分布；用于量化本次改造的
 * 方向与幅度，回归测试会锁定结果不退化。
 */
import type { ClaimMetadata } from "../../agentic-memory/claim-metadata.js";
import {
  freshnessScore,
  freshnessTier,
  inferFreshnessDomain,
  type FreshnessDomain,
} from "../../agentic-memory/time-anchor.js";
import { isNoisyProfileLine } from "../../services/user-personalization/user-profile-store.js";
import { classifyProfileWriteOp } from "../../brain/profile-write-gate.js";

export type WriteCaseLabel = "stable" | "transient" | "hedge" | "low_confidence" | "non_self";

export interface ProfileWriteBenchmarkCase {
  id: string;
  label: WriteCaseLabel;
  section: string;
  line: string;
  quote: string;
  confidence: number;
  verification: "grounded" | "needs_review";
  epistemicStatus: "self_reported" | "inferred" | "unverified";
}

export const WRITE_BENCHMARK_CASES: ProfileWriteBenchmarkCase[] = [
  { id: "s1", label: "stable", section: "location", line: "居住地：杭州", quote: "我住在杭州", confidence: 0.95, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "s2", label: "stable", section: "basic", line: "职业：后端工程师", quote: "我是做后端的", confidence: 0.95, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "s3", label: "stable", section: "basic", line: "称呼：阿舟", quote: "叫我阿舟", confidence: 0.98, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "s4", label: "stable", section: "interest", line: "爱好：摄影", quote: "我喜欢摄影", confidence: 0.9, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "s5", label: "stable", section: "communication", line: "沟通偏好：回答简短直接", quote: "以后回答简短直接一点", confidence: 0.92, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "s6", label: "stable", section: "note", line: "饮食偏好：不吃香菜", quote: "我不吃香菜", confidence: 0.95, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "s7", label: "stable", section: "note", line: "宠物：养了一只猫", quote: "我养了一只猫", confidence: 0.95, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "s8", label: "stable", section: "interest", line: "爱好：看科幻小说", quote: "我喜欢看科幻小说", confidence: 0.9, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "t1", label: "transient", section: "note", line: "备注：今天很累", quote: "今天好累", confidence: 0.9, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "t2", label: "transient", section: "note", line: "备注：最近加班好忙", quote: "最近加班好忙", confidence: 0.9, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "t3", label: "transient", section: "note", line: "备注：现在有点困", quote: "现在有点困", confidence: 0.9, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "t4", label: "transient", section: "note", line: "备注：明天去面试", quote: "明天去面试", confidence: 0.9, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "t5", label: "transient", section: "note", line: "备注：待会去吃饭", quote: "待会去吃饭", confidence: 0.9, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "t6", label: "transient", section: "note", line: "备注：今天心情不好", quote: "今天心情不好", confidence: 0.9, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "h1", label: "hedge", section: "interest", line: "喜好：可能喜欢咖啡", quote: "我可能喜欢咖啡", confidence: 0.8, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "h2", label: "hedge", section: "note", line: "备注：好像对海鲜过敏", quote: "我好像对海鲜过敏", confidence: 0.8, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "h3", label: "hedge", section: "interest", line: "兴趣：也许想学吉他", quote: "也许想学吉他", confidence: 0.8, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "h4", label: "hedge", section: "note", line: "备注：大概是程序员", quote: "大概是程序员吧", confidence: 0.8, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "l1", label: "low_confidence", section: "interest", line: "喜好：喜欢喝乌龙茶", quote: "我喜欢喝乌龙茶", confidence: 0.4, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "l2", label: "low_confidence", section: "interest", line: "爱好：喜欢爬山", quote: "我喜欢爬山", confidence: 0.55, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "l3", label: "low_confidence", section: "note", line: "备注：对花粉过敏", quote: "我可能对花粉过敏", confidence: 0.3, verification: "grounded", epistemicStatus: "self_reported" },
  { id: "n1", label: "non_self", section: "interest", line: "偏好：喜欢猫", quote: "他好像喜欢猫", confidence: 0.8, verification: "grounded", epistemicStatus: "inferred" },
  { id: "n2", label: "non_self", section: "note", line: "备注：可能不吃辣", quote: "他应该不吃辣", confidence: 0.8, verification: "grounded", epistemicStatus: "inferred" },
  { id: "n3", label: "non_self", section: "interest", line: "兴趣：喜欢旅行", quote: "也许喜欢旅行", confidence: 0.8, verification: "needs_review", epistemicStatus: "unverified" },
];

function metadataOf(c: ProfileWriteBenchmarkCase): ClaimMetadata {
  return {
    epistemicStatus: c.epistemicStatus,
    verification: c.verification,
    evidence: [{ id: `ev:${c.id}`, sourceRef: "benchmark", sourceEventId: "benchmark", quote: c.quote, start: 0, end: c.quote.length }],
  };
}

/** 旧规则模型：grounded 且未命中既有净噪函数就视为写入。 */
export function legacyAccepts(c: ProfileWriteBenchmarkCase): boolean {
  if (c.verification !== "grounded") return false;
  return !isNoisyProfileLine(c.line, c.section);
}

export function newAccepts(c: ProfileWriteBenchmarkCase): boolean {
  return classifyProfileWriteOp({
    op: "ADD",
    section: c.section,
    line: c.line,
    confidence: c.confidence,
    metadata: metadataOf(c),
  }).destination === "profile";
}

export interface FreshnessBenchmarkCase {
  id: string;
  text: string;
  domain: FreshnessDomain;
  ageDays: number;
  seenCount: number;
  expectedCurrent: boolean;
}

/** 活跃习惯/偏好/档案/身份各取代表样本，验证固定阈值 vs 动态衰减的差异。 */
export const FRESHNESS_BENCHMARK_CASES: FreshnessBenchmarkCase[] = [
  { id: "gym_8d", text: "爱好：健身", domain: "activity", ageDays: 8, seenCount: 1, expectedCurrent: false },
  { id: "gym_15d", text: "爱好：健身", domain: "activity", ageDays: 15, seenCount: 1, expectedCurrent: false },
  { id: "gym_8d_repeat4", text: "爱好：健身", domain: "activity", ageDays: 8, seenCount: 4, expectedCurrent: true },
  { id: "pref_30d", text: "喜好：喜欢喝乌龙茶", domain: "preference", ageDays: 30, seenCount: 1, expectedCurrent: true },
  { id: "loc_120d", text: "居住地：杭州", domain: "profile", ageDays: 120, seenCount: 1, expectedCurrent: true },
  { id: "name_400d", text: "称呼：阿舟", domain: "identity", ageDays: 400, seenCount: 1, expectedCurrent: true },
];

export interface ProfileQualityBenchmarkReport {
  write: {
    total: number;
    stableTotal: number;
    nonStableTotal: number;
    legacy: { stableAccepted: number; pollutionAccepted: number; stableRecall: number; pollutionRate: number };
    current: { stableAccepted: number; pollutionAccepted: number; stableRecall: number; pollutionRate: number };
  };
  freshness: {
    total: number;
    legacy: { correct: number; activityStaleMissed: number; falseStale: number; accuracy: number };
    current: { correct: number; activityStaleMissed: number; falseStale: number; accuracy: number };
    recurrenceLift: number;
  };
  ok: boolean;
}

export function runProfileQualityBenchmark(now = Date.now()): ProfileQualityBenchmarkReport {
  const stable = WRITE_BENCHMARK_CASES.filter((c) => c.label === "stable");
  const nonStable = WRITE_BENCHMARK_CASES.filter((c) => c.label !== "stable");
  const legacyAccepted = WRITE_BENCHMARK_CASES.filter(legacyAccepts);
  const newAccepted = WRITE_BENCHMARK_CASES.filter(newAccepts);
  const legacyStable = legacyAccepted.filter((c) => c.label === "stable").length;
  const legacyPollution = legacyAccepted.filter((c) => c.label !== "stable").length;
  const newStable = newAccepted.filter((c) => c.label === "stable").length;
  const newPollution = newAccepted.filter((c) => c.label !== "stable").length;
  const ratio = (n: number, d: number): number => (d === 0 ? 1 : Number((n / d).toFixed(4)));

  const freshnessEval = (mode: "legacy" | "current") => {
    let correct = 0;
    let activityStaleMissed = 0;
    let falseStale = 0;
    for (const c of FRESHNESS_BENCHMARK_CASES) {
      const at = now - c.ageDays * 86_400_000;
      let isCurrent: boolean;
      if (mode === "legacy") {
        // 旧规则：统一 90 天，超过 90 天才算旧；身份/位置/活跃习惯不区分。
        isCurrent = c.ageDays < 90;
      } else {
        const tier = freshnessTier(at, now, { domain: c.domain, seenCount: c.seenCount });
        isCurrent = tier === "hot" || tier === "warm";
      }
      if (isCurrent === c.expectedCurrent) correct += 1;
      else {
        if (c.domain === "activity" && !c.expectedCurrent && isCurrent) activityStaleMissed += 1;
        if (c.expectedCurrent && !isCurrent) falseStale += 1;
      }
    }
    return { correct, activityStaleMissed, falseStale, accuracy: ratio(correct, FRESHNESS_BENCHMARK_CASES.length) };
  };
  const legacyFreshness = freshnessEval("legacy");
  const currentFreshness = freshnessEval("current");

  const gym = FRESHNESS_BENCHMARK_CASES.find((c) => c.id === "gym_8d")!;
  const repeat = FRESHNESS_BENCHMARK_CASES.find((c) => c.id === "gym_8d_repeat4")!;
  const scoreAt = (c: FreshnessBenchmarkCase): number =>
    freshnessScore(now - c.ageDays * 86_400_000, now, { domain: c.domain, seenCount: c.seenCount }) ?? 0;
  const recurrenceLift = Number((scoreAt(repeat) / Math.max(1e-9, scoreAt(gym))).toFixed(2));

  const legacyPollutionRate = ratio(legacyPollution, nonStable.length);
  const currentPollutionRate = ratio(newPollution, nonStable.length);
  const ok =
    newStable === stable.length &&
    newPollution === 0 &&
    legacyPollution > 0 &&
    currentFreshness.correct === FRESHNESS_BENCHMARK_CASES.length &&
    currentFreshness.correct > legacyFreshness.correct &&
    recurrenceLift > 1.5;

  return {
    write: {
      total: WRITE_BENCHMARK_CASES.length,
      stableTotal: stable.length,
      nonStableTotal: nonStable.length,
      legacy: {
        stableAccepted: legacyStable,
        pollutionAccepted: legacyPollution,
        stableRecall: ratio(legacyStable, stable.length),
        pollutionRate: legacyPollutionRate,
      },
      current: {
        stableAccepted: newStable,
        pollutionAccepted: newPollution,
        stableRecall: ratio(newStable, stable.length),
        pollutionRate: currentPollutionRate,
      },
    },
    freshness: {
      total: FRESHNESS_BENCHMARK_CASES.length,
      legacy: legacyFreshness,
      current: currentFreshness,
      recurrenceLift,
    },
    ok,
  };
}