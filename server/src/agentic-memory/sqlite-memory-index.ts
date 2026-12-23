import { createHash } from "node:crypto";
import type { Database } from "better-sqlite3";
import { openAgenticSqlite } from "./sqlite-store.js";
import type { MemoryIndex, MemoryIndexItem, MemoryIndexQuery } from "./memory-index.js";

type IndexRow = { id: string; text: string; metadata: string; created_at: string; updated_at: string; vector?: string | null };
type Embed = (text: string) => Promise<number[]>;

export function memoryIndexNamespace(endpoint: { baseUrl: string; model: string } | null, revision = "1"): string {
  return endpoint ? `${endpoint.model}:${createHash("sha256")
    .update(JSON.stringify([endpoint.baseUrl, endpoint.model, revision])).digest("hex").slice(0, 16)}` : "lexical-only";
}

/** Opt-in local index. No LLM, independent facts, or automatic destructive TTL. */
export class SqliteMemoryIndex implements MemoryIndex {
  readonly provider = "sqlite";

  constructor(private readonly path: string, private readonly model: string, private readonly embed?: Embed) {
    this.use((db) => db.exec(`CREATE TABLE IF NOT EXISTS memory_index (
      id TEXT NOT NULL, actor_id TEXT NOT NULL, model TEXT NOT NULL,
      text TEXT NOT NULL, metadata TEXT NOT NULL, vector TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY(id, model)
    ); CREATE INDEX IF NOT EXISTS memory_index_actor_model ON memory_index(actor_id, model);`));
  }

  private use<T>(fn: (db: Database) => T): T {
    const db = openAgenticSqlite(this.path);
    try { return fn(db); } finally { db.close(); }
  }

  /**
   * 远端 embedding 调用降级：超时/网络/限流不抛错，退回 null（该条走词面 bigram 检索），
   * 避免一次 embedding 抖动把 index 写入/检索整体打失败（主库向量走 outbox 异步补算）。
   */
  private async safeEmbed(text: string): Promise<number[] | undefined> {
    if (!this.embed) return undefined;
    try { return await this.embed(text); } catch { return undefined; }
  }

  async add(messages: Array<{ role: string; content: string }>, options: {
    userId: string; metadata?: Record<string, unknown>; infer?: boolean;
  }): Promise<{ results: MemoryIndexItem[] }> {
    if (options.infer !== false) throw new Error("Index cannot extract memories; infer:false is required");
    if (!options.userId?.trim()) throw new Error("Index requires an actor");
    if (options.metadata?.actorId && options.metadata.actorId !== options.userId) throw new Error("Index actor mismatch");
    const results: MemoryIndexItem[] = [];
    for (const message of messages) {
      const text = message.content.trim();
      if (!text) continue;
      const contentId = createHash("sha256").update(JSON.stringify([
        options.userId, this.model, options.metadata?.context ?? "main",
        options.metadata?.sourceRole ?? message.role, text,
      ])).digest("hex");
      // Imported/edited records keep their ID so bridge, FTS and provenance do
      // not become dangling references when the provider changes.
      const existing = this.use((db) => db.prepare(`SELECT * FROM memory_index WHERE model=? AND
        (id=? OR (actor_id=? AND text=? AND COALESCE(json_extract(metadata,'$.context'),'main')=?
          AND COALESCE(json_extract(metadata,'$.sourceRole'),'user')=?)) ORDER BY id LIMIT 1`)
        .get(this.model, contentId, options.userId, text, String(options.metadata?.context ?? "main"),
          String(options.metadata?.sourceRole ?? message.role)) as IndexRow | undefined);
      if (existing && existing.text !== text) throw new Error("Original index content was edited; refusing stale add");
      const id = existing?.id ?? contentId;
      const vector = existing?.vector ? JSON.parse(existing.vector) as number[] : await this.safeEmbed(text);
      if (vector && (!vector.length || vector.some((n) => !Number.isFinite(n)))) throw new Error("Invalid index vector");
      const at = new Date().toISOString();
      const prior = existing ? JSON.parse(existing.metadata) as Record<string, unknown> : {};
      const sourceRefs = [...new Set([
        ...(Array.isArray(prior.sourceRefs) ? prior.sourceRefs : []), prior.sourceRef, options.metadata?.sourceRef,
      ].filter((ref): ref is string => typeof ref === "string" && !!ref))];
      const metadata = { ...prior, ...options.metadata, actorId: options.userId, sourceRefs };
      this.use((db) => db.prepare(`INSERT INTO memory_index VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id,model) DO UPDATE SET metadata=excluded.metadata, vector=excluded.vector, updated_at=excluded.updated_at`)
        .run(id, options.userId, this.model, text, JSON.stringify(metadata), vector ? JSON.stringify(vector) : null,
          existing?.created_at ?? at, at));
      results.push({ id, memory: text, metadata, createdAt: existing?.created_at ?? at, updatedAt: at });
    }
    return { results };
  }

  private rows(options?: MemoryIndexQuery, vectors = false): IndexRow[] {
    const actor = options?.filters?.user_id;
    if (typeof actor !== "string" || !actor.trim()) throw new Error("Index reads require filters.user_id");
    return this.use((db) => db.prepare(`SELECT id, text, metadata, created_at, updated_at${vectors ? ", vector" : ""}
      FROM memory_index WHERE actor_id=? AND model=? ORDER BY id`).all(actor, this.model) as IndexRow[])
      .filter((row) => {
        const metadata = JSON.parse(row.metadata) as Record<string, unknown>;
        return Object.entries(options?.filters ?? {}).every(([key, value]) => key === "user_id" || metadata[key] === value);
      });
  }

  private item(row: IndexRow): MemoryIndexItem {
    return { id: row.id, memory: row.text, metadata: JSON.parse(row.metadata), createdAt: row.created_at, updatedAt: row.updated_at };
  }

  async getAll(options?: MemoryIndexQuery): Promise<{ results: MemoryIndexItem[] }> {
    const offset = Math.max(0, options?.offset ?? 0);
    const actor = options?.filters?.user_id;
    if (typeof actor !== "string" || !actor.trim()) throw new Error("Index reads require filters.user_id");
    if (Object.keys(options?.filters ?? {}).every((key) => key === "user_id")) {
      const rows = this.use((db) => db.prepare(`SELECT id,text,metadata,created_at,updated_at FROM memory_index
        WHERE actor_id=? AND model=? ORDER BY id LIMIT ? OFFSET ?`)
        .all(actor, this.model, Math.max(1, options?.topK ?? 100), offset) as IndexRow[]);
      return { results: rows.map((row) => this.item(row)) };
    }
    return { results: this.rows(options).slice(offset, offset + Math.max(1, options?.topK ?? 100)).map((row) => this.item(row)) };
  }

  async search(query: string, options?: MemoryIndexQuery): Promise<{ results: MemoryIndexItem[] }> {
    const rows = this.rows(options, true);
    if (!query.trim() || !rows.length) return { results: [] };
    const vector = await this.safeEmbed(query);
    if (vector && (!vector.length || vector.some((n) => !Number.isFinite(n)))) throw new Error("Invalid query vector");
    const results: MemoryIndexItem[] = [];
    const grams = (text: string) => {
      const chars = Array.from(text.toLowerCase().replace(/\s/g, ""));
      return new Set(chars.map((c, i) => c + (chars[i + 1] ?? "")));
    };
    const queryGrams = grams(query);
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      let score = 0;
      if (vector && row.vector) {
        const candidate = JSON.parse(row.vector) as number[];
        if (candidate.length !== vector.length) throw new Error("Embedding dimension changed; rebuild this model namespace");
        let dot = 0, normA = 0, normB = 0;
        for (let j = 0; j < vector.length; j++) {
          dot += vector[j]! * candidate[j]!; normA += vector[j]! ** 2; normB += candidate[j]! ** 2;
        }
        score = normA && normB ? dot / Math.sqrt(normA * normB) : 0;
      } else {
        const words = grams(row.text);
        const overlap = [...queryGrams].filter((word) => words.has(word)).length;
        score = overlap / Math.max(1, queryGrams.size + words.size - overlap);
      }
      if (score > 0) results.push({ ...this.item(row), score });
      if (i > 0 && i % 256 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    results.sort((a, b) => b.score! - a.score! || a.id.localeCompare(b.id));
    return { results: results.slice(0, Math.max(1, options?.topK ?? 20)) };
  }

  async delete(id: string, actorId?: string): Promise<void> {
    const res = actorId
      ? this.use((db) => db.prepare("DELETE FROM memory_index WHERE id=? AND model=? AND actor_id=?")
          .run(id, this.model, actorId).changes)
      : this.use((db) => db.prepare("DELETE FROM memory_index WHERE id=? AND model=?").run(id, this.model).changes);
    // 指定 actor 时未命中视为归属不符/不存在：抛错让调用方不把它记成「已删除」
    if (actorId && !res) throw new Error("Memory index item not found for actor");
  }

  async getById(id: string, actorId?: string): Promise<MemoryIndexItem | null> {
    const row = actorId
      ? this.use((db) => db.prepare(
          "SELECT id,text,metadata,created_at,updated_at FROM memory_index WHERE id=? AND model=? AND actor_id=?",
        ).get(id, this.model, actorId) as IndexRow | undefined)
      : this.use((db) => db.prepare(
          "SELECT id,text,metadata,created_at,updated_at FROM memory_index WHERE id=? AND model=?",
        ).get(id, this.model) as IndexRow | undefined);
    return row ? this.item(row) : null;
  }

  async update(id: string, text: string, actorId?: string): Promise<void> {
    if (!text.trim()) throw new Error("Index update requires non-empty text");
    const vector = await this.safeEmbed(text.trim());
    if (vector && (!vector.length || vector.some((n) => !Number.isFinite(n)))) throw new Error("Invalid index vector");
    const updated = actorId
      ? this.use((db) => db.prepare(`UPDATE memory_index SET text=?, vector=?, updated_at=? WHERE id=? AND model=? AND actor_id=?`)
          .run(text.trim(), vector ? JSON.stringify(vector) : null, new Date().toISOString(), id, this.model, actorId).changes)
      : this.use((db) => db.prepare(`UPDATE memory_index SET text=?, vector=?, updated_at=? WHERE id=? AND model=?`)
          .run(text.trim(), vector ? JSON.stringify(vector) : null, new Date().toISOString(), id, this.model).changes);
    if (!updated) throw new Error("Memory index item not found");
  }

  /** Explicit migration only: preserve external IDs, never overwrite conflicting data. */
  async importItems(actorId: string, items: MemoryIndexItem[]): Promise<number> {
    if (!actorId.trim()) throw new Error("Import requires actorId");
    // Validate the full batch before any embedding or mutation.
    const seen = new Set<string>();
    for (const item of items) {
      if (!item.id || !item.memory?.trim()) throw new Error("Invalid imported memory");
      if (seen.has(item.id)) throw new Error("Duplicate imported ID");
      seen.add(item.id);
      if (item.metadata?.actorId && item.metadata.actorId !== actorId) throw new Error("Import actor mismatch");
      const conflict = this.use((db) => db.prepare("SELECT actor_id, text FROM memory_index WHERE id=? AND model=?")
        .get(item.id, this.model) as { actor_id: string; text: string } | undefined);
      if (conflict && (conflict.actor_id !== actorId || conflict.text !== item.memory)) throw new Error("Import ID conflict");
    }
    let imported = 0;
    for (const item of items) {
      const exists = this.use((db) => db.prepare("SELECT 1 FROM memory_index WHERE id=? AND model=?").get(item.id, this.model));
      if (exists) continue;
      const vector = await this.safeEmbed(item.memory);
      if (vector && (!vector.length || vector.some((n) => !Number.isFinite(n)))) throw new Error("Invalid imported vector");
      const at = new Date().toISOString();
      imported += this.use((db) => db.prepare("INSERT INTO memory_index VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(item.id, actorId, this.model, item.memory, JSON.stringify({ ...item.metadata, actorId }),
          vector ? JSON.stringify(vector) : null, item.createdAt ?? "1970-01-01T00:00:00.000Z",
          item.updatedAt ?? item.createdAt ?? at).changes);
    }
    return imported;
  }
}
