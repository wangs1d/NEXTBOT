import { createHash } from "node:crypto";
import type { Database } from "better-sqlite3";

export interface ProjectionJob<T = unknown> { id: string; actorId: string; payload: T; attempts: number }

/** Single-owner dispatcher. Enqueue uses the authority's connection/transaction;
 * never hold that transaction across an async projection or network call. */
export class MemoryProjectionOutbox<T = unknown> {
  private running = false;
  private readonly paused = new Set<string>();
  private readonly active = new Map<string, Promise<void>>();
  constructor(private readonly db: Database) {
    db.exec(`CREATE TABLE IF NOT EXISTS memory_projection_outbox (
      id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, payload TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0,
      error TEXT, created_at INTEGER NOT NULL
    ); CREATE INDEX IF NOT EXISTS memory_projection_due ON memory_projection_outbox(next_at, created_at);`);
  }

  enqueue(actorId: string, payload: T): string {
    const json = JSON.stringify(payload);
    const id = createHash("sha256").update(JSON.stringify([actorId, json])).digest("hex");
    this.db.prepare(`INSERT INTO memory_projection_outbox(id,actor_id,payload,created_at)
      VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING`).run(id, actorId, json, Date.now());
    return id;
  }

  pending(actorId?: string): number {
    const row = (actorId === undefined
      ? this.db.prepare("SELECT count(*) AS n FROM memory_projection_outbox").get()
      : this.db.prepare("SELECT count(*) AS n FROM memory_projection_outbox WHERE actor_id=?").get(actorId)) as { n: number };
    return row.n;
  }

  async pauseActor(actorId: string): Promise<void> {
    this.paused.add(actorId);
    // Handler failures are already journaled by drain. A failed in-flight task
    // must not strand a clear operation before its finally/resume path.
    await this.active.get(actorId)?.catch(() => undefined);
  }
  resumeActor(actorId: string): void { this.paused.delete(actorId); }

  purgeActor(actorId: string): number {
    return this.db.prepare("DELETE FROM memory_projection_outbox WHERE actor_id=?").run(actorId).changes;
  }

  async drain(handler: (job: ProjectionJob<T>) => Promise<void>, limit = 100, now = Date.now()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let completed = 0;
    try {
      const rows = this.db.prepare(`SELECT * FROM memory_projection_outbox WHERE next_at<=?
        ORDER BY created_at, rowid LIMIT ?`).all(now, limit) as Array<{
          id: string; actor_id: string; payload: string; attempts: number;
        }>;
      for (const row of rows) {
        if (this.paused.has(row.actor_id)) continue;
        // A clear/forget may have removed a job while the previous one awaited IO.
        if (!this.db.prepare("SELECT 1 FROM memory_projection_outbox WHERE id=?").get(row.id)) continue;
        try {
          const task = Promise.resolve().then(() => handler({ id: row.id, actorId: row.actor_id, payload: JSON.parse(row.payload) as T, attempts: row.attempts }));
          this.active.set(row.actor_id, task);
          await task;
          this.db.prepare("DELETE FROM memory_projection_outbox WHERE id=?").run(row.id);
          completed++;
        } catch (error) {
          this.db.prepare(`UPDATE memory_projection_outbox SET attempts=attempts+1,next_at=?,error=? WHERE id=?`)
            .run(now + Math.min(300_000, 1000 * 2 ** Math.min(row.attempts, 8)),
              error instanceof Error ? error.message : String(error), row.id);
        } finally { this.active.delete(row.actor_id); }
      }
      return completed;
    } finally { this.running = false; }
  }
}
