/**
 * 可解释置信度（第六阶段，2026-12-20；方案 §5.4）。
 *
 * 「置信度不能只靠单次模型分数」：
 *   effectiveConfidence =
 *     sourceReliability × linguisticCertainty × temporalFreshness
 *     + confirmationLift
 *     - contradictionPenalty
 *
 * 设计约束：
 *   - 纯函数、零 IO，写入侧（candidatesFromProfileOps）与测试共用同一份口径；
 *   - 每个因子都产出中文人话理由，供记忆中心「为什么这么确定」展示；
 *   - 典型用户自述（原话直陈、证据新鲜）仍落在 0.95，不改变既有自动写入行为；
 *     只有「说法含糊 / 旧观察 / 冲突」才会被压到自动提交阈值之下。
 */

export interface EffectiveConfidenceEvidence {
  quote: string;
  observedAt?: string;
  sourceType?: "user_text" | "user_edit" | "observation" | "import";
  /** 来源 id（同来源重复证据不算独立确认） */
  sourceId?: string;
}

export interface EffectiveConfidenceInput {
  /** 抽取器给出的基础分（0-1）；null 表示系统判定而非模型打分 */
  baseConfidence: number | null;
  epistemicStatus?: "self_reported" | "inferred" | "unverified";
  evidence: EffectiveConfidenceEvidence[];
  /** 独立来源数（缺省按 evidence 去重统计） */
  independentSources?: number;
  /** 是否与既有记忆存在冲突 / 纠正 / 被替代 */
  hasContradiction?: boolean;
  /** 当前时间（测试可注入） */
  now?: number | Date;
}

export interface EffectiveConfidenceFactors {
  sourceReliability: number;
  linguisticCertainty: number;
  temporalFreshness: number;
  confirmationLift: number;
  contradictionPenalty: number;
}

export interface EffectiveConfidenceResult {
  score: number | null;
  factors: EffectiveConfidenceFactors;
  /** 中文人话理由（可直接展示给用户） */
  reasons: string[];
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** 强烈不确定（第二人称/自述里表示自己也没把握） */
// 注意「别忘了」是记忆请求不是不确定（fact-birthday replay 抓到的误伤），要排除
const STRONG_HEDGE_RE = /不确定|拿不准|说不准|记不清|记不太清|记不得|不记得|不太清楚|(?<!别)(?<!不要)忘了/;
/** 一般含糊措辞 */
const HEDGE_RE = /可能|也许|好像|似乎|大概|或许|说不定|估计|差不多|应该是/;

const SOURCE_RELIABILITY: Record<NonNullable<EffectiveConfidenceEvidence["sourceType"]>, number> = {
  user_edit: 1,
  user_text: 1,
  import: 0.9,
  observation: 0.65,
};

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function round3(value: number): number {
  return Math.round(value * 1000) / 1000;
}

function sourceReliability(evidence: EffectiveConfidenceEvidence[]): number {
  if (evidence.length === 0) return 0.95; // 旧候选可能没带 sourceType：按中性处理
  // 只要有用户原话/用户编辑证据，就按最可靠来源计（写入闸门已另行要求必须含用户证据）
  let best = 0;
  for (const item of evidence) {
    const value = item.sourceType ? SOURCE_RELIABILITY[item.sourceType] : 0.95;
    if (value > best) best = value;
  }
  return best || 0.95;
}

function linguisticCertainty(evidence: EffectiveConfidenceEvidence[]): { factor: number; reason?: string } {
  const text = evidence.map((item) => item.quote ?? "").join("\n");
  if (!text.trim()) return { factor: 1 };
  // 含糊措辞要能把典型自述（0.95）压到自动提交阈值（0.72）之下 → 进待确认，而不是当事实落库
  if (STRONG_HEDGE_RE.test(text)) return { factor: 0.6, reason: "原话里表达不太确定（记不清/不确定）" };
  if (HEDGE_RE.test(text)) return { factor: 0.74, reason: "原话用了推测措辞（可能/好像/应该）" };
  return { factor: 1 };
}

function temporalFreshness(
  evidence: EffectiveConfidenceEvidence[],
  nowMs: number,
): { factor: number; reason?: string } {
  let newest = 0;
  for (const item of evidence) {
    const parsed = item.observedAt ? Date.parse(item.observedAt) : NaN;
    if (Number.isFinite(parsed) && parsed > newest) newest = parsed;
  }
  if (newest <= 0) return { factor: 1 };
  const ageDays = Math.max(0, (nowMs - newest) / DAY_MS);
  if (ageDays <= 30) return { factor: 1 };
  // 长期事实衰减很慢：30 天后每多一天 -0.002，最低 0.88（约 90 天触底）
  const factor = Math.max(0.88, 1 - (ageDays - 30) * 0.002);
  return { factor: round3(factor), reason: `证据已过去 ${Math.floor(ageDays)} 天，时效略降` };
}

/**
 * 计算可解释置信度。baseConfidence 为 null 时返回 score=null（系统判定，不打分）。
 */
export function computeEffectiveConfidence(input: EffectiveConfidenceInput): EffectiveConfidenceResult {
  const evidence = input.evidence ?? [];
  const reliability = sourceReliability(evidence);
  const certainty = linguisticCertainty(evidence);
  const nowMs = input.now == null ? Date.now() : (input.now instanceof Date ? input.now.getTime() : input.now);
  const freshness = temporalFreshness(evidence, nowMs);

  const explicitSources = input.independentSources;
  const derivedSources = new Set(evidence.map((item) => item.sourceId || item.quote).filter(Boolean)).size;
  const sources = Math.max(1, explicitSources ?? derivedSources);
  const lift = round3(Math.min(0.08, Math.max(0, sources - 1) * 0.04));
  const penalty = input.hasContradiction ? 0.12 : 0;

  const factors: EffectiveConfidenceFactors = {
    sourceReliability: reliability,
    linguisticCertainty: certainty.factor,
    temporalFreshness: freshness.factor,
    confirmationLift: lift,
    contradictionPenalty: penalty,
  };

  const reasons: string[] = [];
  if (input.baseConfidence == null) {
    return { score: null, factors, reasons };
  }

  if (input.epistemicStatus === "inferred") reasons.push("属于语境推断而非用户字面陈述");
  else if (input.epistemicStatus === "self_reported") reasons.push("用户原话直接陈述");
  if (certainty.reason) reasons.push(certainty.reason);
  if (freshness.reason) reasons.push(freshness.reason);
  if (lift > 0) reasons.push(`${sources} 条独立证据相互印证 +${lift.toFixed(2)}`);
  if (penalty > 0) reasons.push(`涉及旧值纠正/冲突 -${penalty.toFixed(2)}`);
  if (reasons.length === 0) reasons.push("用户原话直接陈述，证据充分");

  const score = clamp01(
    input.baseConfidence * reliability * certainty.factor * freshness.factor + lift - penalty,
  );

  return { score: round3(score), factors, reasons };
}

/** 人话置信度标签（不直接向用户暴露模型分数）。 */
export function confidenceLabel(score: number | null | undefined): string {
  if (score == null || !Number.isFinite(score)) return "";
  if (score >= 0.9) return "很确定";
  if (score >= 0.75) return "比较确定";
  if (score >= 0.6) return "还需确认";
  return "不太确定";
}