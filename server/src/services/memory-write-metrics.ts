/**
 * 记忆写入运行指标（精简版：候选/待确认队列已删除）。
 *
 * 只保留用户事后纠正/遗忘/固定频率与抽取失败计数，供 /system/memory-write 观测；
 * 画像写入默认直达落位，不再统计候选队列延迟或待确认分布。
 */

const counters = {
  userCorrections: 0,
  userForgets: 0,
  userPins: 0,
  extractFailures: 0,
};

/** 用户在记忆中心发起的纠正/遗忘/固定（评估「用户纠正率」的分子）。 */
export function recordUserMemoryAction(action: "correct" | "forget" | "pin"): void {
  if (action === "correct") counters.userCorrections += 1;
  if (action === "forget") counters.userForgets += 1;
  if (action === "pin") counters.userPins += 1;
}

/** 抽取失败计数。 */
export function recordExtractionFailure(): void {
  counters.extractFailures += 1;
}

export function resetMemoryWriteMetrics(): void {
  counters.userCorrections = 0;
  counters.userForgets = 0;
  counters.userPins = 0;
  counters.extractFailures = 0;
}

export interface MemoryWriteMetricsSnapshot {
  ok: true;
  counts: {
    userCorrections: number;
    userForgets: number;
    userPins: number;
    extractFailures: number;
  };
}

export function memoryWriteMetricsSnapshot(): MemoryWriteMetricsSnapshot {
  return { ok: true, counts: { ...counters } };
}