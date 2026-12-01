import type { Database as SqliteDatabase } from "better-sqlite3";

import type { MemoryCompileTrace } from "./memory-context-compiler.js";
import { contentRevision } from "../agentic-memory/claim-metadata.js";
import { openAgenticSqlite } from "../agentic-memory/sqlite-store.js";

type TraceEntry = { at: number; sessionId: string; queryHash: string; revision: string; trace: MemoryCompileTrace };
const traces = new Map<string, TraceEntry>();
/** Bounded, transient diagnostics. No quotes, memory text or raw query are retained. */
export function recordMemoryInjectionTrace(actorId: string, sessionId: string, query: string, revision: string, trace: MemoryCompileTrace): void {
  const key = contentRevision([actorId, sessionId]);
  traces.delete(key);
  traces.set(key, { at: Date.now(), sessionId, queryHash: contentRevision(query), revision, trace });
  while (traces.size > 256) traces.delete(traces.keys().next().value!);
}
export function readMemoryInjectionTrace(actorId: string, sessionId: string, revision: string): TraceEntry | null {
  const entry = traces.get(contentRevision([actorId, sessionId]));
  return entry && Date.now() - entry.at < 30 * 60_000 && entry.revision === revision ? entry : null;
}

/* ───────────────────── 采样落盘（线上召回可观测性） ───────────────────── */

let traceDb: SqliteDatabase | null = null;
let traceDbFailed = false;

/**
 * 采样落盘的注入轨迹（无正文）。
 *
 * 动机：`recordMemoryInjectionTrace` 只在内存里保留 30 分钟/256 条，线上
 * 「写进去的记忆有没有被选中」无法统计——离线夹具只能证明算法，不证明真实召回。
 * 这里按 `AGENT_MEMORY_TRACE_SAMPLE_RATE`（默认 0.1）采样写入
 * `memory_injection_traces`：只存 actor、会话/查询哈希、字符数、被选 id 与
 * 每条候选的裁决原因，不存任何记忆正文或原话。
 *
 * 失败一律静默：可观测性不能反过来影响对话主链路。
 */
export function persistMemoryInjectionTrace(
  actorId: string,
  sessionId: string,
  query: string,
  revision: string,
  trace: MemoryCompileTrace,
): void {
  const rate = Number.parseFloat(process.env.AGENT_MEMORY_TRACE_SAMPLE_RATE ?? "0.1");
  if (!Number.isFinite(rate) || rate <= 0 || Math.random() >= rate) return;
  try {
    traceDb ??= openAgenticSqlite();
    traceDb.exec(`
      CREATE TABLE IF NOT EXISTS memory_injection_traces (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        actor_id TEXT NOT NULL,
        session_hash TEXT NOT NULL,
        query_hash TEXT NOT NULL,
        revision TEXT NOT NULL,
        chars INTEGER NOT NULL,
        estimated_tokens INTEGER NOT NULL,
        selected_ids TEXT NOT NULL,
        decisions TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_injection_traces_actor
        ON memory_injection_traces(actor_id, created_at);
    `);
    // 只保留裁决摘要（id/source/reason/selected），避免行过大。
    const decisions = trace.decisions.slice(0, 200).map((d) => ({
      id: d.id,
      source: d.source,
      reason: d.reason,
      selected: d.selected,
    }));
    traceDb
      .prepare(
        `INSERT INTO memory_injection_traces
         (actor_id, session_hash, query_hash, revision, chars, estimated_tokens, selected_ids, decisions, created_at)
         VALUES (?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        actorId,
        contentRevision([sessionId]),
        contentRevision([query]),
        revision,
        trace.chars,
        trace.estimatedTokens,
        JSON.stringify(trace.finalIds.slice(0, 200)),
        JSON.stringify(decisions),
        new Date().toISOString(),
      );
    // 低频清理：7 天前的轨迹即可撤回（只保留趋势，不留长期行为档案）。
    if (Math.random() < 0.02) {
      const cutoff = new Date(Date.now() - 7 * 86_400_000).toISOString();
      traceDb.prepare(`DELETE FROM memory_injection_traces WHERE created_at < ?`).run(cutoff);
    }
  } catch (err) {
    if (!traceDbFailed) {
      traceDbFailed = true;
      console.warn("[memory-trace] 采样落盘不可用（改为仅内存）：", err instanceof Error ? err.message : err);
    }
  }
}

/** 测试辅助：关闭并重置采样落盘连接（避免临时目录锁）。 */
export function resetMemoryInjectionTraceDbForTests(): void {
  try {
    traceDb?.close();
  } catch {
    /* 已关闭 */
  }
  traceDb = null;
  traceDbFailed = false;
}

/** 离线统计：拒绝原因分布、注入量、被选记忆去重数（供诊断脚本使用）。 */
export function readInjectionTraceStats(
  db: SqliteDatabase = openAgenticSqlite(),
  sinceIso = new Date(Date.now() - 7 * 86_400_000).toISOString(),
): {
  traces: number;
  avgChars: number;
  selectedDistinct: number;
  reasons: Array<{ reason: string; count: number }>;
} {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS traces, COALESCE(AVG(chars),0) AS avgChars FROM memory_injection_traces WHERE created_at >= ?`,
    )
    .get(sinceIso) as { traces: number; avgChars: number };
  const selected = new Set<string>();
  const reasons = new Map<string, number>();
  const rows = db
    .prepare(`SELECT selected_ids, decisions FROM memory_injection_traces WHERE created_at >= ?`)
    .all(sinceIso) as Array<{ selected_ids: string; decisions: string }>;
  for (const item of rows) {
    try {
      for (const id of JSON.parse(item.selected_ids) as string[]) selected.add(id);
    } catch {
      /* 坏行跳过 */
    }
    try {
      for (const d of JSON.parse(item.decisions) as Array<{ reason?: string; selected?: boolean }>) {
        if (d.selected || !d.reason) continue;
        reasons.set(d.reason, (reasons.get(d.reason) ?? 0) + 1);
      }
    } catch {
      /* 坏行跳过 */
    }
  }
  return {
    traces: row.traces,
    avgChars: Math.round(row.avgChars ?? 0),
    selectedDistinct: selected.size,
    reasons: [...reasons.entries()]
      .map(([reason, count]) => ({ reason, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 12),
  };
}
