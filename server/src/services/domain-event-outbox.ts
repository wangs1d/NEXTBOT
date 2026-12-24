/**
 * 持久化领域事件 Outbox（2026-12-25 后台架构统一 P0）。
 *
 * 设计对应：
 *  - Hook 只做「同步入箱」：调用方在落库/写钩子里 enqueue，不抽 LLM、不干重活；
 *  - 事件落 SQLite（与 agentic-memory 同库不同表），进程重启/崩溃不丢；
 *  - 幂等 id：同一 (kind, actor, sourceRef, payload) 重复入箱只保留一条；
 *  - 消费端单飞 drain：成功标 done，失败按指数退避重排，超过 maxAttempts 进死信；
 *  - 入箱后通过 onEnqueued 立即唤醒进程内 worker（毫秒级），后台定时 drain 只做崩溃恢复兜底。
 *
 * 这一层只存领域事件与投递状态，不承载任何业务语义；业务分支在 consumer 里。
 */
import { createHash } from "node:crypto";
import type { Database as SqliteDatabase } from "better-sqlite3";

import { openAgenticSqlite } from "../agentic-memory/sqlite-store.js";

export type DomainEventStatus = "pending" | "done" | "dead";

export interface DomainEventInput {
  actorId: string;
  kind: string;
  sourceRef?: string;
  payload: unknown;
  /** 额外去重盐（默认只用 kind/actor/sourceRef/payload）；同源同载荷重放自动幂等 */
  dedupeKey?: string;
}

export interface DomainEventRecord {
  id: string;
  actorId: string;
  kind: string;
  sourceRef?: string;
  payload: unknown;
  attempts: number;
  status: DomainEventStatus;
  nextAt: number;
  processedAt: number | null;
  error?: string;
  createdAt: number;
}

export interface DomainEventDrainResult {
  processed: number;
  succeeded: number;
  failed: number;
  dead: number;
}

export interface DomainEventOutboxStats {
  total: number;
  pending: number;
  done: number;
  dead: number;
  /** 已终态事件的成功率：done / (done + dead)，无终态事件时为 null。 */
  successRate: number | null;
  /** 未终态事件（pending/dead）里最早的入箱时间；没有则 null。 */
  oldestOpenAt: number | null;
  byKind: Record<string, { total: number; pending: number; done: number; dead: number }>;
}

export interface DomainEventOutboxOptions {
  db?: SqliteDatabase;
  dbPath?: string;
  now?: () => number;
  /** 最大尝试次数（含首次），超过进 dead；默认 5 */
  maxAttempts?: number;
  /** 基础退避（毫秒），第 n 次失败后等待 base * 2^(n-1)，封顶 maxBackoffMs */
  baseBackoffMs?: number;
  maxBackoffMs?: number;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS domain_event_outbox (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  source_ref TEXT,
  payload TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','done','dead')),
  next_at INTEGER NOT NULL DEFAULT 0,
  processed_at INTEGER,
  error TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_domain_event_due
  ON domain_event_outbox(status, next_at, created_at);
CREATE INDEX IF NOT EXISTS idx_domain_event_actor
  ON domain_event_outbox(actor_id, kind, status);
`;

type Row = {
  id: string;
  actor_id: string;
  kind: string;
  source_ref: string | null;
  payload: string;
  attempts: number;
  status: string;
  next_at: number;
  processed_at: number | null;
  error: string | null;
  created_at: number;
};

function rowToRecord(row: Row): DomainEventRecord {
  let payload: unknown = null;
  try {
    payload = JSON.parse(row.payload);
  } catch {
    payload = row.payload;
  }
  return {
    id: row.id,
    actorId: row.actor_id,
    kind: row.kind,
    sourceRef: row.source_ref ?? undefined,
    payload,
    attempts: row.attempts,
    status: row.status === "done" || row.status === "dead" ? row.status : "pending",
    nextAt: row.next_at,
    processedAt: row.processed_at,
    error: row.error ?? undefined,
    createdAt: row.created_at,
  };
}

export class DomainEventOutbox {
  private readonly db: SqliteDatabase;
  private readonly now: () => number;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly onEnqueuedListeners = new Set<(id: string) => void>();
  private draining = false;

  constructor(options: DomainEventOutboxOptions = {}) {
    this.db = options.db ?? openAgenticSqlite(options.dbPath);
    this.now = options.now ?? (() => Date.now());
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 5);
    this.baseBackoffMs = Math.max(0, options.baseBackoffMs ?? 1000);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? 5 * 60_000);
    this.db.exec(SCHEMA_SQL);
  }

  /** 入箱。重复（同 id）返回 duplicate=true 且不重复触发 onEnqueued。 */
  enqueue(input: DomainEventInput): { id: string; duplicate: boolean } {
    const actorId = String(input.actorId ?? "").trim();
    const kind = String(input.kind ?? "").trim();
    if (!actorId || !kind) throw new Error("DomainEventOutbox.enqueue 需要非空 actorId/kind");
    const payloadJson = JSON.stringify(input.payload ?? null);
    const id = createHash("sha256")
      .update(
        JSON.stringify([
          kind,
          actorId,
          input.sourceRef ?? "",
          input.dedupeKey ?? "",
          payloadJson,
        ]),
      )
      .digest("hex");
    const now = this.now();
    const res = this.db
      .prepare(
        `INSERT INTO domain_event_outbox
           (id, actor_id, kind, source_ref, payload, attempts, status, next_at, created_at)
         VALUES (?, ?, ?, ?, ?, 0, 'pending', ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .run(id, actorId, kind, input.sourceRef ?? null, payloadJson, now, now);
    const inserted = res.changes > 0;
    if (inserted) {
      for (const listener of this.onEnqueuedListeners) {
        try {
          listener(id);
        } catch {
          /* 唤醒失败不影响入箱：定时 drain 仍会兜底 */
        }
      }
    }
    return { id, duplicate: !inserted };
  }

  /** 入箱后立即回调（worker 用它做进程内即时唤醒；不保证跨进程）。 */
  setOnEnqueued(listener: ((id: string) => void) | null): void {
    this.onEnqueuedListeners.clear();
    if (listener) this.onEnqueuedListeners.add(listener);
  }

  /** 兼容旧命名：与 setOnEnqueued 等价（多个监听器累加，返回取消函数）。 */
  addOnEnqueued(listener: (id: string) => void): () => void {
    this.onEnqueuedListeners.add(listener);
    return () => this.onEnqueuedListeners.delete(listener);
  }

  /**
   * 单飞消费到期 pending 事件。handler 抛错 → attempts+1，退避重排；达到上限 → dead。
   * 返回本批统计；调用方可循环 drain 直到 processed=0。
   */
  async drain(
    handler: (event: DomainEventRecord) => void | Promise<void>,
    options: { limit?: number; now?: number } = {},
  ): Promise<DomainEventDrainResult> {
    const out: DomainEventDrainResult = { processed: 0, succeeded: 0, failed: 0, dead: 0 };
    if (this.draining) return out;
    this.draining = true;
    try {
      const limit = Math.max(1, Math.min(1000, options.limit ?? 100));
      const now = options.now ?? this.now();
      const rows = this.db
        .prepare(
          `SELECT * FROM domain_event_outbox
           WHERE status = 'pending' AND next_at <= ?
           ORDER BY created_at ASC, rowid ASC LIMIT ?`,
        )
        .all(now, limit) as Row[];
      for (const row of rows) {
        // 可能在 await 期间被其它路径处理/删除：再确认一次状态
        const current = this.db
          .prepare(`SELECT status FROM domain_event_outbox WHERE id = ?`)
          .get(row.id) as { status: string } | undefined;
        if (!current || current.status !== "pending") continue;
        const event = rowToRecord(row);
        out.processed += 1;
        const attempts = event.attempts + 1;
        try {
          await handler(event);
          this.db
            .prepare(
              `UPDATE domain_event_outbox
               SET status = 'done', attempts = ?, processed_at = ?, error = NULL
               WHERE id = ?`,
            )
            .run(attempts, this.now(), event.id);
          out.succeeded += 1;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (attempts >= this.maxAttempts) {
            this.db
              .prepare(
                `UPDATE domain_event_outbox
                 SET status = 'dead', attempts = ?, processed_at = ?, error = ?
                 WHERE id = ?`,
              )
              .run(attempts, this.now(), message.slice(0, 1000), event.id);
            out.failed += 1;
            out.dead += 1;
          } else {
            const backoff = Math.min(
              this.maxBackoffMs,
              this.baseBackoffMs * 2 ** Math.max(0, attempts - 1),
            );
            this.db
              .prepare(
                `UPDATE domain_event_outbox
                 SET attempts = ?, next_at = ?, error = ?
                 WHERE id = ?`,
              )
              .run(attempts, this.now() + backoff, message.slice(0, 1000), event.id);
            out.failed += 1;
          }
        }
      }
      return out;
    } finally {
      this.draining = false;
    }
  }

  pendingCount(actorId?: string): number {
    const row = (
      actorId === undefined
        ? this.db
            .prepare(`SELECT count(*) AS n FROM domain_event_outbox WHERE status = 'pending'`)
            .get()
        : this.db
            .prepare(
              `SELECT count(*) AS n FROM domain_event_outbox WHERE status = 'pending' AND actor_id = ?`,
            )
            .get(actorId)
    ) as { n: number };
    return row.n;
  }

  deadCount(): number {
    const row = this.db
      .prepare(`SELECT count(*) AS n FROM domain_event_outbox WHERE status = 'dead'`)
      .get() as { n: number };
    return row.n;
  }

  /** 运行态汇总（/system/background 与测试用）：终态成功率、死信、积压与按事件类型拆分。 */
  stats(actorId?: string): DomainEventOutboxStats {
    const where = actorId === undefined ? "" : " WHERE actor_id = ?";
    const params = actorId === undefined ? [] : [actorId];
    const rows = this.db
      .prepare(`SELECT kind, status, count(*) AS n FROM domain_event_outbox${where} GROUP BY kind, status`)
      .all(...params) as Array<{ kind: string; status: string; n: number }>;
    const out: DomainEventOutboxStats = {
      total: 0,
      pending: 0,
      done: 0,
      dead: 0,
      successRate: null,
      oldestOpenAt: null,
      byKind: {},
    };
    for (const row of rows) {
      const n = Number(row.n) || 0;
      out.total += n;
      if (row.status === "pending") out.pending += n;
      else if (row.status === "done") out.done += n;
      else if (row.status === "dead") out.dead += n;
      const bucket = (out.byKind[row.kind] ??= { total: 0, pending: 0, done: 0, dead: 0 });
      bucket.total += n;
      if (row.status === "pending") bucket.pending += n;
      else if (row.status === "done") bucket.done += n;
      else if (row.status === "dead") bucket.dead += n;
    }
    const terminal = out.done + out.dead;
    out.successRate = terminal > 0 ? Number((out.done / terminal).toFixed(4)) : null;
    const oldest = (
      actorId === undefined
        ? this.db
            .prepare(`SELECT min(created_at) AS t FROM domain_event_outbox WHERE status IN ('pending','dead')`)
            .get()
        : this.db
            .prepare(
              `SELECT min(created_at) AS t FROM domain_event_outbox WHERE status IN ('pending','dead') AND actor_id = ?`,
            )
            .get(actorId)
    ) as { t: number | null };
    out.oldestOpenAt = oldest.t ?? null;
    return out;
  }

  getById(id: string): DomainEventRecord | null {
    const row = this.db.prepare(`SELECT * FROM domain_event_outbox WHERE id = ?`).get(id) as
      | Row
      | undefined;
    return row ? rowToRecord(row) : null;
  }

  /** 死信重排（运维/测试用）：把指定 id 或全部 dead 重置为 pending 并立即到期。 */
  requeueDead(id?: string): number {
    const res =
      id === undefined
        ? this.db
            .prepare(
              `UPDATE domain_event_outbox
               SET status = 'pending', attempts = 0, next_at = ?, error = NULL
               WHERE status = 'dead'`,
            )
            .run(this.now())
        : this.db
            .prepare(
              `UPDATE domain_event_outbox
               SET status = 'pending', attempts = 0, next_at = ?, error = NULL
               WHERE status = 'dead' AND id = ?`,
            )
            .run(this.now(), id);
    return res.changes;
  }

  /** 最近事件（诊断/测试）。 */
  listRecent(limit = 20): DomainEventRecord[] {
    const rows = this.db
      .prepare(`SELECT * FROM domain_event_outbox ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(Math.max(1, Math.min(200, limit))) as Row[];
    return rows.map(rowToRecord);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* 已关闭忽略 */
    }
  }
}

let activeOutbox: DomainEventOutbox | null = null;

/** 启动装配登记当前 Outbox，供 /system/background 等读取运行态汇总。 */
export function setActiveDomainEventOutbox(outbox: DomainEventOutbox | null): void {
  activeOutbox = outbox;
}

export function getActiveDomainEventOutbox(): DomainEventOutbox | null {
  return activeOutbox;
}