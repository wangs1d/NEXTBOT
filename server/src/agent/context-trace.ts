/**
 * 短期上下文观测账本（2026-12-31，短期记忆架构终稿 P0；12-31 夜间加采样持久化）。
 *
 * 每轮记录三层观测，供调参与回归诊断：
 *  - 窗口层：保留的 turn 组数 / 消息数 / token / 丢弃的 turn 组数 / cursor（最旧保留条的时间或序号）
 *  - 召回层：是否触发、线索类型、注入条数、注入 token、丢弃原因、来源分布
 *  - 组装层：稳定前缀 / 动态尾部 / 召回证据 的字符量（token 估算基于同一口径）
 *
 * 两层消费：
 *  - 进程内环形缓冲（最近 200 条 + 聚合计数，重启归零）→ /api/admin/context-trace；
 *  - 采样落盘 NDJSON（CONTEXT_TRACE_SAMPLE_RATE，默认 0.1；测试进程默认 0 不落盘），
 *    保留 cue / 来源 / drop reason / token 分布，重启不丢，用于真实流量调阈值。
 *    落盘异步 fire-and-forget，任何写失败都不得影响主链路。
 */

import { appendFile, existsSync, readFileSync, renameSync, statSync } from "node:fs";
import { join } from "node:path";
import { getDataDir } from "../config/data-dir.js";

export type WindowTrace = {
  sessionId?: string;
  keptMessages: number;
  keptTurns: number;
  droppedTurns: number;
  bodyTokens: number;
  tokenBudget: number;
  cursor?: string;
};

export type RecallTrace = {
  sessionId?: string;
  triggered: boolean;
  cue?: string;
  injected: number;
  tokens: number;
  droppedReason?: string;
  windowCovered?: boolean;
  /** 各来源命中条数（episodic/history/fact/...），用于分析真实流量里哪层在贡献 */
  sourceHits?: Record<string, number>;
  /** 丢弃原因分布（below_threshold/duplicate/limit/token_budget/...） */
  droppedReasons?: Record<string, number>;
  /** 召回耗时（毫秒） */
  durationMs?: number;
};

export type AssemblyTrace = {
  sessionId?: string;
  stableTokens: number;
  dynamicTokens: number;
  /** 统一回忆证据块（memoryRecall）token 估算 */
  recallTokens: number;
  windowMessages?: number;
};

export type ContextTrace = {
  ts: number;
  window?: WindowTrace;
  recall?: RecallTrace;
  assembly?: AssemblyTrace;
};

const MAX_TRACES = 200;
const traces: ContextTrace[] = [];

// 分层 token 累计（用于「各层 token 占比」观测）
const layerTokenTotals: Record<string, { tokens: number; samples: number }> = {};

// 聚合计数（进程级，供管理端只读观测接口；重启归零）
const recallStats = {
  calls: 0,
  triggered: 0,
  injectedCalls: 0,
  injectedItems: 0,
  totalTokens: 0,
  droppedReasons: {} as Record<string, number>,
};
const windowStats = {
  trims: 0,
  keptTurnsSum: 0,
  keptMessagesSum: 0,
  bodyTokensSum: 0,
  tokenBudgetSum: 0,
  samples: 0,
};

/** 简化 token 估算（与基准/裁剪口径一致：CJK 0.9/字符，其他 0.3/字符）。 */
export function estimateTextTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk * 0.9 + other * 0.3);
}

export function recordContextTrace(trace: Omit<ContextTrace, "ts">): void {
  try {
    traces.push({ ts: Date.now(), ...trace });
    if (traces.length > MAX_TRACES) traces.splice(0, traces.length - MAX_TRACES);
    if (trace.window) {
      bumpLayer("window", trace.window.bodyTokens);
      windowStats.samples += 1;
      windowStats.keptTurnsSum += trace.window.keptTurns;
      windowStats.keptMessagesSum += trace.window.keptMessages;
      windowStats.bodyTokensSum += trace.window.bodyTokens;
      windowStats.tokenBudgetSum += trace.window.tokenBudget;
      if (trace.window.droppedTurns > 0) windowStats.trims += 1;
    }
    if (trace.recall) {
      bumpLayer("recall", trace.recall.tokens);
      recallStats.calls += 1;
      if (trace.recall.triggered) recallStats.triggered += 1;
      if (trace.recall.injected > 0) {
        recallStats.injectedCalls += 1;
        recallStats.injectedItems += trace.recall.injected;
        recallStats.totalTokens += trace.recall.tokens;
      } else {
        const reason = trace.recall.droppedReason ?? "unknown";
        recallStats.droppedReasons[reason] = (recallStats.droppedReasons[reason] ?? 0) + 1;
      }
    }
    if (trace.assembly) {
      bumpLayer("stablePrefix", trace.assembly.stableTokens);
      bumpLayer("dynamicTail", trace.assembly.dynamicTokens);
    }
    maybePersistTrace({ ts: Date.now(), ...trace });
  } catch {
    // 观测失败不影响主链路
  }
}

// ── 采样持久化（NDJSON）────────────────────────────────────────────────────

const MAX_TRACE_FILE_BYTES = 20 * 1024 * 1024;
const PERSIST_DEFAULT_SAMPLE_RATE = 0.1;

function isTestProcess(): boolean {
  if (/^test/.test(process.env.npm_lifecycle_event ?? "")) return true;
  if (process.env.NODE_TEST_CONTEXT) return true;
  return process.execArgv.some((arg) => arg === "--test" || arg.startsWith("--test="));
}

/** 采样率：显式 env 优先；测试进程默认 0（不写盘，避免测试互相干扰），生产默认 10%。 */
export function contextTraceSampleRate(): number {
  const raw = process.env.CONTEXT_TRACE_SAMPLE_RATE?.trim();
  if (raw !== undefined && raw !== "") {
    const n = Number.parseFloat(raw);
    if (Number.isFinite(n)) return Math.min(1, Math.max(0, n));
  }
  return isTestProcess() ? 0 : PERSIST_DEFAULT_SAMPLE_RATE;
}

export function contextTraceFilePath(): string {
  const raw = process.env.CONTEXT_TRACE_FILE?.trim();
  return raw || join(getDataDir(), "context-trace.ndjson");
}

let persistChain: Promise<void> = Promise.resolve();
let persistWritten = 0;
let persistFailures = 0;

/** 追加一条采样 trace（异步串行、失败静默；文件超上限先轮转到 .1）。 */
function maybePersistTrace(trace: ContextTrace): void {
  if (Math.random() >= contextTraceSampleRate()) return;
  const file = contextTraceFilePath();
  const line = `${JSON.stringify(trace)}\n`;
  persistChain = persistChain
    .then(
      () =>
        new Promise<void>((resolve) => {
          try {
            if (existsSync(file) && statSync(file).size > MAX_TRACE_FILE_BYTES) {
              try {
                renameSync(file, `${file}.1`);
              } catch {
                // 轮转失败就继续追加，不丢采样
              }
            }
            appendFile(file, line, (err) => {
              if (err) persistFailures += 1;
              else persistWritten += 1;
              resolve();
            });
          } catch {
            persistFailures += 1;
            resolve();
          }
        }),
    )
    .catch(() => {
      persistFailures += 1;
    });
}

/** 测试辅助：等待当前挂起的采样落盘完成。 */
export async function flushContextTracePersistenceForTest(): Promise<void> {
  await persistChain;
}

export function getContextTracePersistDiagnostics(): { written: number; failures: number; rate: number; file: string } {
  return { written: persistWritten, failures: persistFailures, rate: contextTraceSampleRate(), file: contextTraceFilePath() };
}

export type PersistedContextTraceSummary = {
  file: string;
  exists: boolean;
  lines: number;
  recall: {
    calls: number;
    triggered: number;
    injectedCalls: number;
    injectedItems: number;
    totalTokens: number;
    avgTokensWhenInjected: number;
    cues: Record<string, number>;
    droppedReasons: Record<string, number>;
    sourceHits: Record<string, number>;
  };
  window: {
    samples: number;
    trims: number;
    avgKeptTurns: number;
    avgBodyTokens: number;
  };
  assembly: {
    samples: number;
    avgStableTokens: number;
    avgDynamicTokens: number;
    avgRecallTokens: number;
  };
  recent: ContextTrace[];
};

/**
 * 读取持久化 trace 聚合（管理端 /api/admin/context-trace 只读消费）。
 * 只读文件尾部最多 maxLines 行（避免大文件阻塞）；文件不存在/损坏返回空聚合。
 */
export function readPersistedContextTrace(opts: { maxLines?: number } = {}): PersistedContextTraceSummary {
  const file = contextTraceFilePath();
  const maxLines = Math.max(1, opts.maxLines ?? 5000);
  const summary: PersistedContextTraceSummary = {
    file,
    exists: false,
    lines: 0,
    recall: { calls: 0, triggered: 0, injectedCalls: 0, injectedItems: 0, totalTokens: 0, avgTokensWhenInjected: 0, cues: {}, droppedReasons: {}, sourceHits: {} },
    window: { samples: 0, trims: 0, avgKeptTurns: 0, avgBodyTokens: 0 },
    assembly: { samples: 0, avgStableTokens: 0, avgDynamicTokens: 0, avgRecallTokens: 0 },
    recent: [],
  };
  let raw = "";
  try {
    if (!existsSync(file)) return summary;
    summary.exists = true;
    raw = readFileSync(file, "utf8");
  } catch {
    return summary;
  }
  const lines = raw.split("\n").filter((l) => l.trim());
  summary.lines = lines.length;
  const tail = lines.slice(-maxLines);
  const recent: ContextTrace[] = [];
  let winTurns = 0;
  let winTokens = 0;
  let asmStable = 0;
  let asmDynamic = 0;
  let asmRecall = 0;
  for (const line of tail) {
    let t: ContextTrace;
    try {
      t = JSON.parse(line) as ContextTrace;
    } catch {
      continue;
    }
    if (t.recall) {
      const r = t.recall;
      summary.recall.calls += 1;
      if (r.triggered) summary.recall.triggered += 1;
      if (r.cue) summary.recall.cues[r.cue] = (summary.recall.cues[r.cue] ?? 0) + 1;
      if (r.injected > 0) {
        summary.recall.injectedCalls += 1;
        summary.recall.injectedItems += r.injected;
        summary.recall.totalTokens += r.tokens;
      }
      for (const [k, v] of Object.entries(r.droppedReasons ?? {})) {
        summary.recall.droppedReasons[k] = (summary.recall.droppedReasons[k] ?? 0) + v;
      }
      if (r.injected === 0 && r.droppedReason) {
        summary.recall.droppedReasons[r.droppedReason] = (summary.recall.droppedReasons[r.droppedReason] ?? 0) + 1;
      }
      for (const [k, v] of Object.entries(r.sourceHits ?? {})) {
        summary.recall.sourceHits[k] = (summary.recall.sourceHits[k] ?? 0) + v;
      }
    }
    if (t.window) {
      summary.window.samples += 1;
      if (t.window.droppedTurns > 0) summary.window.trims += 1;
      winTurns += t.window.keptTurns;
      winTokens += t.window.bodyTokens;
    }
    if (t.assembly) {
      summary.assembly.samples += 1;
      asmStable += t.assembly.stableTokens;
      asmDynamic += t.assembly.dynamicTokens;
      asmRecall += t.assembly.recallTokens;
    }
    recent.push(t);
  }
  const round = (n: number) => Math.round(n * 10) / 10;
  if (summary.recall.injectedCalls > 0) {
    summary.recall.avgTokensWhenInjected = Math.round(summary.recall.totalTokens / summary.recall.injectedCalls);
  }
  if (summary.window.samples > 0) {
    summary.window.avgKeptTurns = round(winTurns / summary.window.samples);
    summary.window.avgBodyTokens = round(winTokens / summary.window.samples);
  }
  if (summary.assembly.samples > 0) {
    summary.assembly.avgStableTokens = round(asmStable / summary.assembly.samples);
    summary.assembly.avgDynamicTokens = round(asmDynamic / summary.assembly.samples);
    summary.assembly.avgRecallTokens = round(asmRecall / summary.assembly.samples);
  }
  summary.recent = recent.slice(-50);
  return summary;
}

function bumpLayer(name: string, tokens: number): void {
  const cur = layerTokenTotals[name] ?? { tokens: 0, samples: 0 };
  cur.tokens += Math.max(0, Math.round(tokens));
  cur.samples += 1;
  layerTokenTotals[name] = cur;
}

export function getContextTraces(): ContextTrace[] {
  return traces.slice();
}

export function getLayerTokenTotals(): Record<string, { tokens: number; samples: number; avg: number }> {
  const out: Record<string, { tokens: number; samples: number; avg: number }> = {};
  for (const [k, v] of Object.entries(layerTokenTotals)) {
    out[k] = { ...v, avg: v.samples > 0 ? Math.round(v.tokens / v.samples) : 0 };
  }
  return out;
}

/** 聚合观测快照（管理端 /api/admin/context-trace 只读消费）：窗口/召回/分层 token。 */
export function getContextTraceStats(): {
  traces: number;
  layers: Record<string, { tokens: number; samples: number; avg: number }>;
  recall: {
    calls: number;
    triggered: number;
    injectedCalls: number;
    injectedItems: number;
    totalTokens: number;
    avgTokensWhenInjected: number;
    droppedReasons: Record<string, number>;
  };
  window: {
    samples: number;
    trims: number;
    avgKeptTurns: number;
    avgKeptMessages: number;
    avgBodyTokens: number;
    avgTokenBudget: number;
  };
} {
  const round = (n: number) => Math.round(n * 10) / 10;
  return {
    traces: traces.length,
    layers: getLayerTokenTotals(),
    recall: {
      ...recallStats,
      droppedReasons: { ...recallStats.droppedReasons },
      avgTokensWhenInjected:
        recallStats.injectedCalls > 0 ? Math.round(recallStats.totalTokens / recallStats.injectedCalls) : 0,
    },
    window: {
      samples: windowStats.samples,
      trims: windowStats.trims,
      avgKeptTurns: windowStats.samples > 0 ? round(windowStats.keptTurnsSum / windowStats.samples) : 0,
      avgKeptMessages: windowStats.samples > 0 ? round(windowStats.keptMessagesSum / windowStats.samples) : 0,
      avgBodyTokens: windowStats.samples > 0 ? round(windowStats.bodyTokensSum / windowStats.samples) : 0,
      avgTokenBudget: windowStats.samples > 0 ? round(windowStats.tokenBudgetSum / windowStats.samples) : 0,
    },
  };
}

export function clearContextTraces(): void {
  traces.length = 0;
  for (const k of Object.keys(layerTokenTotals)) delete layerTokenTotals[k];
  recallStats.calls = 0;
  recallStats.triggered = 0;
  recallStats.injectedCalls = 0;
  recallStats.injectedItems = 0;
  recallStats.totalTokens = 0;
  recallStats.droppedReasons = {};
  windowStats.trims = 0;
  windowStats.keptTurnsSum = 0;
  windowStats.keptMessagesSum = 0;
  windowStats.bodyTokensSum = 0;
  windowStats.tokenBudgetSum = 0;
  windowStats.samples = 0;
}
