import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type { Database } from "better-sqlite3";
import { openAgenticSqlite } from "./sqlite-store.js";
import type { MemoryCandidate } from "../services/memory-consolidation-service.js";

/** Durable transport, not another semantic memory store. One service owns each file. */
export class MemoryInbox {
  constructor(private readonly path: string, legacyFile: string) {
    this.use((db) => {
      db.exec(`CREATE TABLE IF NOT EXISTS memory_inbox (
        id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, payload TEXT NOT NULL,
        state TEXT NOT NULL, error TEXT, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_inbox_actor ON memory_inbox(actor_id, state);
      CREATE TABLE IF NOT EXISTS memory_inbox_meta (key TEXT PRIMARY KEY);`);
      if (!db.prepare("SELECT 1 FROM memory_inbox_meta WHERE key = 'legacy_imported'").get()) {
        let candidates: MemoryCandidate[] = [];
        try {
          candidates = JSON.parse(readFileSync(legacyFile, "utf8")).candidates ?? [];
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
        db.transaction(() => {
          for (const c of candidates) {
            if (!c || typeof c.actorId !== "string" || typeof c.text !== "string") continue;
            this.put(db, { ...c, id: c.id ?? randomUUID() }, "pending");
          }
          db.prepare("INSERT INTO memory_inbox_meta VALUES ('legacy_imported')").run();
        })();
      }
      // Bootstrap recovery: running jobs were not acknowledged before shutdown.
      db.prepare("UPDATE memory_inbox SET state = 'pending' WHERE state = 'running'").run();
    });
  }

  private use<T>(fn: (db: Database) => T): T {
    const db = openAgenticSqlite(this.path);
    // Inbox acceptance must survive a process crash before any LLM work starts.
    db.pragma("synchronous = FULL");
    try { return fn(db); } finally { db.close(); }
  }

  private put(db: Database, candidate: MemoryCandidate, state: string, error?: string): void {
    if (!candidate.id) throw new Error("Memory inbox requires a stable candidate id");
    db.prepare(`INSERT INTO memory_inbox VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET payload=excluded.payload, state=excluded.state,
        error=excluded.error, updated_at=excluded.updated_at`)
      .run(candidate.id, candidate.actorId, JSON.stringify(candidate), state, error ?? null, new Date().toISOString());
  }

  save(candidates: MemoryCandidate[], state: "pending" | "running" | "dead_letter", error?: string): void {
    this.use((db) => db.transaction(() => {
      for (const c of candidates) this.put(db, c, state, error);
    })());
  }

  pending(): MemoryCandidate[] {
    return this.use((db) => (db.prepare("SELECT payload FROM memory_inbox WHERE state='pending' ORDER BY rowid").all() as Array<{ payload: string }>)
      .map((row) => JSON.parse(row.payload) as MemoryCandidate));
  }

  recoverActor(actorId: string): MemoryCandidate[] {
    return this.use((db) => db.transaction(() => {
      const rows = db.prepare("SELECT payload FROM memory_inbox WHERE actor_id=? AND state='running' ORDER BY rowid")
        .all(actorId) as Array<{ payload: string }>;
      db.prepare("UPDATE memory_inbox SET state='pending' WHERE actor_id=? AND state='running'").run(actorId);
      return rows.map((row) => JSON.parse(row.payload) as MemoryCandidate);
    })());
  }

  acknowledge(ids: string[]): void {
    this.use((db) => db.transaction(() => {
      for (const id of ids) db.prepare("DELETE FROM memory_inbox WHERE id = ?").run(id);
    })());
  }

  stage(candidate: MemoryCandidate): void {
    this.use((db) => db.transaction(() => {
      this.put(db, candidate, "running");
      for (const id of candidate.memberIds ?? []) {
        if (id !== candidate.id) db.prepare("DELETE FROM memory_inbox WHERE id=?").run(id);
      }
    })());
  }

  clearActor(actorId: string): void {
    this.use((db) => db.prepare("DELETE FROM memory_inbox WHERE actor_id = ?").run(actorId));
  }

  retryDeadLetters(actorId: string): MemoryCandidate[] {
    return this.use((db) => db.transaction(() => {
      const rows = db.prepare("SELECT payload FROM memory_inbox WHERE actor_id=? AND state='dead_letter' ORDER BY rowid")
        .all(actorId) as Array<{ payload: string }>;
      const candidates = rows.map((row) => ({ ...JSON.parse(row.payload) as MemoryCandidate, attempts: 0 }));
      for (const candidate of candidates) this.put(db, candidate, "pending");
      return candidates;
    })());
  }

  counts(): Record<string, number> {
    return this.use((db) => Object.fromEntries((db.prepare("SELECT state, COUNT(*) AS count FROM memory_inbox GROUP BY state").all() as Array<{ state: string; count: number }>)
      .map((row) => [row.state, row.count])));
  }
}
