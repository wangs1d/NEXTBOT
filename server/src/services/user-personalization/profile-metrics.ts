/**
 * 画像写入指标（Profile Metrics，2026-12-02）。
 *
 * 动机：画像写入的两处关键能力会**静默降级**——
 *   1. 语义同一性依赖本地嵌入端点，端点不可用时退化为纯归一文本去重；
 *   2. 实体同一性依赖坐标，坐标缺失时退化为名称判据。
 *
 * 降级本身是合理的设计（宁少拦不误杀），但**无声降级**意味着「线上去重能力
 * 掉了一个档次而没人知道」。本模块把降级与命中做成可读的计数快照，供
 * /api/profile/* 诊断接口与日志使用，不引入外部依赖、不做持久化。
 *
 * 刻意用进程内计数而非打点系统：画像写入是低频路径（每轮至多几次），
 * 计数足够回答「最近到底在用哪套判据」，接监控是后续增量。
 */

/** 语义同一性的判定结果分布 */
export type IdentityOutcome =
  | "semantic_update"
  | "semantic_drop"
  | "identity_drop"
  | "degraded_to_text"
  | "exact_drop";

const counters = new Map<IdentityOutcome, number>();

/** 最近一次降级发生的时间（ISO）与原因，供诊断接口直接展示 */
let lastDegradedAt: string | null = null;
let lastDegradedReason: string | null = null;
/** 嵌入端点是否曾成功过（用于区分「刚启动」与「真的挂了」） */
let semanticEverUsed = false;

/** 记一次判定结果。 */
export function recordIdentityOutcome(outcome: IdentityOutcome): void {
  counters.set(outcome, (counters.get(outcome) ?? 0) + 1);
  if (outcome === "semantic_update" || outcome === "semantic_drop") semanticEverUsed = true;
}

/** 记一次降级（嵌入端点不可用）。 */
export function recordIdentityDegradation(reason: string): void {
  counters.set("degraded_to_text", (counters.get("degraded_to_text") ?? 0) + 1);
  lastDegradedAt = new Date().toISOString();
  lastDegradedReason = reason.slice(0, 200);
}

/**
 * 健康度快照：给诊断接口 / 日志用。
 *
 * `semanticHealthy` 的判据是「用过」而不是「本轮可用」——嵌入端点按请求
 * 失败是常态，只有从未成功过才是配置问题。
 */
export function getIdentityMetrics(): {
  counts: Record<string, number>;
  semanticHealthy: boolean;
  lastDegradedAt: string | null;
  lastDegradedReason: string | null;
} {
  return {
    counts: Object.fromEntries(counters),
    semanticHealthy: semanticEverUsed,
    lastDegradedAt,
    lastDegradedReason,
  };
}

/** 测试用：清空计数。 */
export function resetIdentityMetrics(): void {
  counters.clear();
  lastDegradedAt = null;
  lastDegradedReason = null;
  semanticEverUsed = false;
}
