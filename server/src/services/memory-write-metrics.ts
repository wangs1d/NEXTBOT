/**
 * 记忆写入运行指标（第五阶段：评估与调参 · 生产侧）。
 *
 * 回答四个运维/评估问题：
 *   1. 写入延迟：候选从入队到裁决/提交的 P50/P95（queueAgeMs + processingMs）；
 *   2. 裁决分布：auto_commit / pending / reject 各多少，哪种候选在被拦；
 *   3. 敏感内容是否被自动提交（`sensitiveAutoCommits` 恒为 0 是硬目标）；
 *   4. 用户纠正/遗忘/固定的频率（userCorrections 等，评估「纠正率」的分子）。
 *
 * 设计约束：
 *   - 进程内环形缓冲（有界、重启归零），P50/P95 是「当前进程窗口」；
 *   - 可选 JSONL 追加（`MEMORY_WRITE_METRICS_JSONL`）供跨重启聚合/离线分析；
 *   - 不落 actorId 与候选文本：指标不做用户画像，隐私面最小；
 *   - 全部 best-effort，指标写失败绝不影响记忆主链路。
 */

import { appendFileSync } from "node:fs";

import { resolveExtractorRevision } from "../agentic-memory/extractor-revision.js";

/** 一条候选的裁决样本（不含 actorId / 文本，隐私面最小）。 */
export interface MemoryWriteSample {
  at: string;
  /** 候选类型（profile_fact / preference / communication…） */
  kind: string;
  /** 敏感度 */
  sensitivity: "normal" | "private" | "restricted";
  /** 最终结果 */
  outcome: "committed" | "pending_confirmation" | "pending_review" | "rejected" | "commit_failed";
  /** 入队 → 开始处理（等待 + 排队） */
  queueAgeMs: number;
  /** 开始处理 → 出结果 */
  processingMs: number;
  /** 抽取器版本（按时段对比评估） */
  extractorRevision: string;
  /** 第六阶段：有效置信度（可解释，0-1；缺省=旧样本） */
  confidence?: number | null;
  /** 第六阶段：策略裁决原因（如 low_confidence / 自动学习已暂停） */
  reason?: string;
}

const MAX_SAMPLES = 2000;
const samples: MemoryWriteSample[] = [];

const counters = {
  duplicatesSkipped: 0,
  sensitiveAutoCommits: 0,
  userCorrections: 0,
  userForgets: 0,
  userPins: 0,
  extractFailures: 0,
};

function metricsJsonlPath(): string | null {
  const path = process.env.MEMORY_WRITE_METRICS_JSONL?.trim();
  return path || null;
}

/** 记一条候选裁决样本（best-effort）。 */
export function recordMemoryWriteSample(sample: MemoryWriteSample): void {
  samples.push(sample);
  if (samples.length > MAX_SAMPLES) samples.splice(0, samples.length - MAX_SAMPLES);
  if (sample.outcome === "committed" && sample.sensitivity !== "normal") {
    // 硬不变量：敏感内容不允许静默自动提交。出现即记录，供 /system/memory-write 报警。
    counters.sensitiveAutoCommits += 1;
  }
  const path = metricsJsonlPath();
  if (!path) return;
  try {
    appendFileSync(path, `${JSON.stringify(sample)}\n`, "utf8");
  } catch {
    /* 指标落地失败不影响写入 */
  }
}

/** 幂等键命中的重复候选数（入队侧）。 */
export function recordDuplicateSkips(count: number): void {
  if (count > 0) counters.duplicatesSkipped += count;
}

/** 用户在记忆中心发起的纠正/遗忘/固定（评估「用户纠正率」的分子）。 */
export function recordUserMemoryAction(action: "correct" | "forget" | "pin"): void {
  if (action === "correct") counters.userCorrections += 1;
  if (action === "forget") counters.userForgets += 1;
  if (action === "pin") counters.userPins += 1;
}

/** 抽取失败计数（评估写入延迟时要排除「模型失败」造成的空窗）。 */
export function recordExtractionFailure(): void {
  counters.extractFailures += 1;
}

interface LatencyStats {
  p50: number;
  p95: number;
  max: number;
  avg: number;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function latencyStats(values: number[]): LatencyStats {
  if (values.length === 0) return { p50: 0, p95: 0, max: 0, avg: 0 };
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q: number) => sorted[Math.max(0, Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q)))]!;
  const sum = sorted.reduce((n, v) => n + v, 0);
  return { p50: pick(0.5), p95: pick(0.95), max: sorted[sorted.length - 1]!, avg: Math.round(sum / sorted.length) };
}

export interface MemoryWriteMetricsSnapshot {
  ok: true;
  /** 当前进程使用的抽取器版本（env 覆盖时以覆盖值为准） */
  extractorRevision: string;
  window: { samples: number; since: string | null; until: string | null };
  counts: {
    processed: number;
    committed: number;
    pendingConfirmation: number;
    pendingReview: number;
    rejected: number;
    commitFailed: number;
    duplicatesSkipped: number;
    /** 硬目标：必须恒为 0 */
    sensitiveAutoCommits: number;
    userCorrections: number;
    userForgets: number;
    userPins: number;
    extractFailures: number;
  };
  latency: { queueAgeMs: LatencyStats; processingMs: LatencyStats };
  rates: {
    /** 自动提交率（committed / processed） */
    autoCommitRate: number | null;
    /** 用户纠正率（userCorrections / committed）——越低越好 */
    correctionRate: number | null;
  };
  byKind: Record<string, { processed: number; committed: number; pending: number; rejected: number }>;
  /** 第六阶段：有效置信度观测（低置信度转待确认是入口质量信号） */
  confidence: {
    samples: number;
    avg: number | null;
    min: number | null;
    p50: number | null;
    /** 因低置信度进入待确认的候选数 */
    lowConfidencePending: number;
  };
  /** 最近 20 条样本（已去标识） */
  recent: MemoryWriteSample[];
}

export function memoryWriteMetricsSnapshot(): MemoryWriteMetricsSnapshot {
  const recent = samples.slice(-20);
  const counts = {
    processed: samples.length,
    committed: 0,
    pendingConfirmation: 0,
    pendingReview: 0,
    rejected: 0,
    commitFailed: 0,
    duplicatesSkipped: counters.duplicatesSkipped,
    sensitiveAutoCommits: counters.sensitiveAutoCommits,
    userCorrections: counters.userCorrections,
    userForgets: counters.userForgets,
    userPins: counters.userPins,
    extractFailures: counters.extractFailures,
  };
  const byKind: MemoryWriteMetricsSnapshot["byKind"] = {};
  for (const sample of samples) {
    if (sample.outcome === "committed") counts.committed += 1;
    else if (sample.outcome === "pending_confirmation") counts.pendingConfirmation += 1;
    else if (sample.outcome === "pending_review") counts.pendingReview += 1;
    else if (sample.outcome === "rejected") counts.rejected += 1;
    else if (sample.outcome === "commit_failed") counts.commitFailed += 1;
    const bucket = (byKind[sample.kind] ??= { processed: 0, committed: 0, pending: 0, rejected: 0 });
    bucket.processed += 1;
    if (sample.outcome === "committed") bucket.committed += 1;
    else if (sample.outcome === "rejected") bucket.rejected += 1;
    else bucket.pending += 1;
  }
  const confidenceValues = samples
    .map((sample) => sample.confidence)
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
  const confidenceSorted = [...confidenceValues].sort((a, b) => a - b);
  const confidenceAvg = confidenceSorted.length > 0
    ? round4(confidenceSorted.reduce((sum, value) => sum + value, 0) / confidenceSorted.length)
    : null;
  const confidenceP50 = confidenceSorted.length > 0
    ? round4(confidenceSorted[Math.floor((confidenceSorted.length - 1) * 0.5)]!)
    : null;
  const since = samples[0]?.at ?? null;
  const until = samples[samples.length - 1]?.at ?? null;
  return {
    ok: true,
    extractorRevision: resolveExtractorRevision(),
    window: { samples: samples.length, since, until },
    counts,
    latency: {
      queueAgeMs: latencyStats(samples.map((s) => s.queueAgeMs)),
      processingMs: latencyStats(samples.map((s) => s.processingMs)),
    },
    rates: {
      autoCommitRate: counts.processed > 0 ? counts.committed / counts.processed : null,
      correctionRate: counts.committed > 0 ? counts.userCorrections / counts.committed : null,
    },
    byKind,
    confidence: {
      samples: confidenceValues.length,
      avg: confidenceAvg,
      min: confidenceSorted.length > 0 ? round4(confidenceSorted[0]!) : null,
      p50: confidenceP50,
      lowConfidencePending: samples.filter((sample) => sample.outcome === "pending_review" && sample.reason === "low_confidence").length,
    },
    recent,
  };
}

/** 测试用：清空窗口与计数器。 */
export function resetMemoryWriteMetrics(): void {
  samples.length = 0;
  counters.duplicatesSkipped = 0;
  counters.sensitiveAutoCommits = 0;
  counters.userCorrections = 0;
  counters.userForgets = 0;
  counters.userPins = 0;
  counters.extractFailures = 0;
}