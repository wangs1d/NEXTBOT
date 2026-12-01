/**
 * 画像批抽取运行指标（backlog 趋势）
 *
 * 为什么需要落盘而不是只用进程内计数：夜间任务每进程只跑一次，而「积压有没有
 * 在缩小」必须跨天比较——只放内存的话，重启就归零，运维看到的永远是「当前无
 * 积压」，恰恰是最容易骗人的读数。这里把每批运行结果追加到一个有界 JSON，
 * 让 `/system/memory-backlog` 能回答三个问题：
 *
 *   1. 最近一次批抽取是什么时候？还没跑过吗？
 *   2. 现在有多少 actor 还有积压、积压几天了？
 *   3. 积压是在缩小还是在扩大（按批次的趋势）？
 *
 * 写入是 best-effort：指标写失败绝不能影响记忆写入主链路。
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { getDataDir } from "../config/data-dir.js";
import { writeJsonAtomic } from "../storage/atomic-json.js";

/** 单次 actor 批抽取的一条运行记录 */
export interface ProfileConsolidationRun {
  /** 批次时间（同一晚的所有 actor 共享，用于聚合趋势） */
  batchAt: string;
  actorId: string;
  /** 本次实际处理的轮数（候选 + 补位） */
  processed: number;
  segments: number;
  backlogTurns: number;
  backlogChars: number;
  backlogDays: number;
  extractionFailed: boolean;
}

interface MetricsFile {
  version: 1;
  updatedAt: string;
  runs: ProfileConsolidationRun[];
}

/** 最多保留多少条运行记录（约 40 晚 × 若干 actor，足够看趋势且不无限增长） */
const MAX_RUNS = 400;
/** 趋势里最多展示多少个批次 */
const MAX_TREND_BATCHES = 20;

export interface ProfileBacklogActor {
  actorId: string;
  backlogTurns: number;
  backlogChars: number;
  backlogDays: number;
  at: string;
}

export interface ProfileBacklogSnapshot {
  ok: true;
  /** 指标文件最近一次写入时间；null = 从未记录（夜间任务没跑过或指标从未落盘） */
  updatedAt: string | null;
  /** 最近一次批次的开始时间 */
  lastBatchAt: string | null;
  /** 仍有积压的 actor 数 */
  actorsWithBacklog: number;
  totalBacklogTurns: number;
  totalBacklogChars: number;
  /** 最大积压天数（最久没被处理的那批对话） */
  maxBacklogDays: number;
  /** 每个 actor 的最新积压状态（只列有积压的，按天数降序） */
  actors: ProfileBacklogActor[];
  /**
   * 按批次的趋势（时间升序）。backlogTurns 为该批次「结束时」所有 actor 的积压总和，
   * actors 为该批次实际处理的 actor 数。
   */
  trend: Array<{ batchAt: string; backlogTurns: number; backlogChars: number; actors: number }>;
}

function metricsPath(): string {
  return (
    process.env.PROFILE_CONSOLIDATION_METRICS_FILE?.trim() ||
    join(getDataDir(), "profile-consolidation-metrics.json")
  );
}

function emptyFile(): MetricsFile {
  return { version: 1, updatedAt: "", runs: [] };
}

export async function readProfileConsolidationMetrics(
  file = metricsPath(),
): Promise<MetricsFile> {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8")) as MetricsFile;
    if (parsed && Array.isArray(parsed.runs)) {
      return { version: 1, updatedAt: parsed.updatedAt ?? "", runs: parsed.runs };
    }
  } catch {
    /* 无文件 / 坏 JSON → 空表，不阻塞读侧 */
  }
  return emptyFile();
}

/**
 * 批量追加一次夜间任务的全部 actor 结果（单次读写，避免每个 actor 各写一遍）。
 * 失败静默：指标是观测，不是业务流程的一部分。
 */
export async function recordProfileConsolidationRuns(
  runs: readonly ProfileConsolidationRun[],
  file = metricsPath(),
): Promise<void> {
  if (runs.length === 0) return;
  try {
    const current = await readProfileConsolidationMetrics(file);
    const merged = [...current.runs, ...runs].slice(-MAX_RUNS);
    await writeJsonAtomic(file, {
      version: 1,
      updatedAt: new Date().toISOString(),
      runs: merged,
    } satisfies MetricsFile);
  } catch {
    /* best-effort */
  }
}

/** 从运行记录聚合出当前积压与趋势（纯函数，便于单测）。 */
export function summarizeProfileBacklog(
  runs: readonly ProfileConsolidationRun[],
  updatedAt: string | null = null,
): ProfileBacklogSnapshot {
  // 每个 actor 只取最新一条，反映"当前"状态
  const latestByActor = new Map<string, ProfileConsolidationRun>();
  for (const run of runs) {
    const prev = latestByActor.get(run.actorId);
    if (!prev || run.batchAt >= prev.batchAt) latestByActor.set(run.actorId, run);
  }
  const actors: ProfileBacklogActor[] = [...latestByActor.values()]
    .filter((run) => run.backlogTurns > 0)
    .map((run) => ({
      actorId: run.actorId,
      backlogTurns: run.backlogTurns,
      backlogChars: run.backlogChars,
      backlogDays: run.backlogDays,
      at: run.batchAt,
    }))
    .sort((a, b) => b.backlogDays - a.backlogDays || b.backlogTurns - a.backlogTurns);

  // 批次趋势：同一 batchAt 的 actor 记录合成一个点
  const byBatch = new Map<string, { backlogTurns: number; backlogChars: number; actors: number }>();
  for (const run of runs) {
    const point = byBatch.get(run.batchAt) ?? { backlogTurns: 0, backlogChars: 0, actors: 0 };
    point.backlogTurns += run.backlogTurns;
    point.backlogChars += run.backlogChars;
    point.actors += 1;
    byBatch.set(run.batchAt, point);
  }
  const trend = [...byBatch.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .slice(-MAX_TREND_BATCHES)
    .map(([batchAt, point]) => ({ batchAt, ...point }));

  return {
    ok: true,
    updatedAt,
    lastBatchAt: trend.length > 0 ? trend[trend.length - 1]!.batchAt : null,
    actorsWithBacklog: actors.length,
    totalBacklogTurns: actors.reduce((sum, item) => sum + item.backlogTurns, 0),
    totalBacklogChars: actors.reduce((sum, item) => sum + item.backlogChars, 0),
    maxBacklogDays: actors.reduce((max, item) => Math.max(max, item.backlogDays), 0),
    actors,
    trend,
  };
}

/** 读取并聚合（路由层直接调用）。 */
export async function profileBacklogSnapshot(
  file = metricsPath(),
): Promise<ProfileBacklogSnapshot> {
  const data = await readProfileConsolidationMetrics(file);
  return summarizeProfileBacklog(data.runs, data.updatedAt || null);
}
