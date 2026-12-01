/**
 * 追加型 KV 槽位的 SQLite 承载（2026-12-01）
 *
 * 背景（实测）：`agent-memory-sync.json` 已 719KB，其中 `recall_anchors` 175KB、
 * `memory_strength` 131KB——两者都是「每轮追加、按 actor 滚动保留」的诊断数据，
 * 却和 agent.name / 画像摘要放在同一个 JSON 里。AgentMemorySyncService 每次
 * setEntry 都要重写整份文件（外加一次 copyFile 备份），90 个 actor 时单轮写放大
 * 约 1.4MB；崩溃/并发还会留下孤儿 `.tmp`（实测 491 个）。
 *
 * 这里把这几个槽位挪到 agentic-memory.db 的 `memory_kv_slots` 表：按 (actor, slot)
 * 单行 upsert，写放大从「整文件」降到「单行」。对外仍是原来的
 * getSnapshot / setEntry 形状，调用方零改动。
 *
 * 迁移策略：读时惰性兜底 + 启动时一次性搬运。
 *   - 读：SQLite 没有该槽位 → 回落到旧 KV 读一次并写入 SQLite（不删旧键）；
 *   - `migrateAppendSlotsFromKv`：把旧 KV 里的槽位搬进 SQLite 并删除旧键，
 *     只有这一步能让 JSON 真正变小；中途崩溃可重跑（upsert 幂等）。
 */
import type { Database as SqliteDatabase } from "better-sqlite3";

import { openAgenticSqlite } from "./sqlite-store.js";

/** 已迁出 JSON 的追加型槽位。新增槽位时同步加到这里。 */
export const APPEND_SLOT_KEYS = ["recall_anchors", "memory_strength", "session_epitome"] as const;
export type AppendSlotKey = (typeof APPEND_SLOT_KEYS)[number];

/** 旧 KV 适配器形状（与 AgentMemorySyncService 兼容的最小子集）。 */
export interface LegacySlotKv {
  getSnapshot(sessionId: string, keys?: string[]): { revision: number; entries: Record<string, unknown> } | null;
  setEntry?(actorId: string, key: string, value: unknown): void;
  listSessionIds?(): string[];
  applyPatch?(
    sessionId: string,
    basisRevision: number,
    patches: Array<{ key: string; op: "put" | "delete"; value?: unknown }>,
  ): Promise<{ ok: boolean }>;
}

export class AppendSlotStore {
  private readonly db: SqliteDatabase;
  private readonly ownsDb: boolean;

  constructor(db?: SqliteDatabase) {
    this.ownsDb = !db;
    this.db = db ?? openAgenticSqlite();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_kv_slots (
        actor_id TEXT NOT NULL,
        slot TEXT NOT NULL,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (actor_id, slot)
      );
      CREATE INDEX IF NOT EXISTS idx_memory_kv_slots_slot ON memory_kv_slots(slot);
    `);
  }

  get(actorId: string, slot: string): unknown {
    const row = this.db
      .prepare(`SELECT value_json FROM memory_kv_slots WHERE actor_id = ? AND slot = ?`)
      .get(actorId, slot) as { value_json: string } | undefined;
    if (!row) return undefined;
    try {
      return JSON.parse(row.value_json);
    } catch {
      return undefined;
    }
  }

  has(actorId: string, slot: string): boolean {
    return !!this.db
      .prepare(`SELECT 1 FROM memory_kv_slots WHERE actor_id = ? AND slot = ?`)
      .get(actorId, slot);
  }

  set(actorId: string, slot: string, value: unknown): void {
    if (value === undefined || value === null) {
      this.delete(actorId, slot);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO memory_kv_slots(actor_id, slot, value_json, updated_at) VALUES(?,?,?,?)
         ON CONFLICT(actor_id, slot) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at`,
      )
      .run(actorId, slot, JSON.stringify(value), new Date().toISOString());
  }

  delete(actorId: string, slot: string): void {
    this.db.prepare(`DELETE FROM memory_kv_slots WHERE actor_id = ? AND slot = ?`).run(actorId, slot);
  }

  deleteActor(actorId: string): number {
    return this.db.prepare(`DELETE FROM memory_kv_slots WHERE actor_id = ?`).run(actorId).changes;
  }

  stats(): Array<{ slot: string; actors: number; rows: number }> {
    return this.db
      .prepare(`SELECT slot, COUNT(*) AS rows, COUNT(DISTINCT actor_id) AS actors FROM memory_kv_slots GROUP BY slot`)
      .all() as Array<{ slot: string; actors: number; rows: number }>;
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }
}

/**
 * 旧 KV 形状的适配器：优先 SQLite，缺失时才回落到旧 KV（并回填）。
 * 读取失败一律降级为空，不阻塞召回主链路。
 */
export class AppendSlotKv {
  constructor(
    private readonly store: AppendSlotStore,
    private readonly legacy: LegacySlotKv | null = null,
  ) {}

  getSnapshot(
    actorId: string,
    keys?: string[],
  ): { revision: number; entries: Record<string, unknown> } | null {
    const wanted = (keys?.length ? keys : [...APPEND_SLOT_KEYS]).filter((key) =>
      (APPEND_SLOT_KEYS as readonly string[]).includes(key),
    );
    const entries: Record<string, unknown> = {};
    let legacySnapshot: { revision: number; entries: Record<string, unknown> } | null = null;
    for (const key of wanted) {
      const value = this.store.get(actorId, key);
      if (value !== undefined) {
        entries[key] = value;
        continue;
      }
      if (!this.legacy) continue;
      try {
        legacySnapshot ??= this.legacy.getSnapshot(actorId, wanted);
        const fallback = legacySnapshot?.entries?.[key];
        if (fallback !== undefined) {
          entries[key] = fallback;
          // 惰性回填：只写 SQLite，旧键留给启动迁移统一删除。
          this.store.set(actorId, key, fallback);
        }
      } catch {
        /* 旧 KV 读取失败 → 视为无值 */
      }
    }
    return { revision: legacySnapshot?.revision ?? 0, entries };
  }

  setEntry(actorId: string, key: string, value: unknown): void {
    // 非追加型槽位不接管：写进 SQLite 而其它读方仍读 KV 会造成双写分叉。
    if (!(APPEND_SLOT_KEYS as readonly string[]).includes(key)) {
      this.legacy?.setEntry?.(actorId, key, value);
      return;
    }
    try {
      this.store.set(actorId, key, value);
    } catch (err) {
      // SQLite 写失败时退回旧 KV，保证诊断数据不丢（不阻塞主链路）。
      try {
        this.legacy?.setEntry?.(actorId, key, value);
      } catch {
        console.warn(`[append-slot-kv] 持久化失败 ${key}:`, err instanceof Error ? err.message : err);
      }
    }
  }
}

/**
 * 把旧 KV 中的追加型槽位搬进 SQLite 并删除旧键（幂等，可重跑）。
 * 返回搬运的槽位数与被清理的旧键数。
 */
export async function migrateAppendSlotsFromKv(
  legacy: LegacySlotKv,
  store: AppendSlotStore,
): Promise<{ moved: number; cleared: number; actors: number }> {
  const actorIds = legacy.listSessionIds?.() ?? [];
  let moved = 0;
  let cleared = 0;
  for (const actorId of actorIds) {
    let snapshot: { revision: number; entries: Record<string, unknown> } | null = null;
    try {
      snapshot = legacy.getSnapshot(actorId, [...APPEND_SLOT_KEYS]);
    } catch {
      continue;
    }
    const present = [...APPEND_SLOT_KEYS].filter((key) => snapshot?.entries?.[key] !== undefined);
    if (present.length === 0) continue;
    for (const key of present) {
      store.set(actorId, key, snapshot!.entries[key]);
      moved += 1;
    }
    if (!legacy.applyPatch || snapshot == null) continue;
    try {
      const result = await legacy.applyPatch(
        actorId,
        snapshot.revision,
        present.map((key) => ({ key, op: "delete" as const })),
      );
      if (result.ok) cleared += present.length;
      else console.warn(`[append-slot-kv] 旧键清理被拒绝（revision 冲突）actor=${actorId}，下次启动重试`);
    } catch (err) {
      console.warn(`[append-slot-kv] 旧键清理失败 actor=${actorId}:`, err instanceof Error ? err.message : err);
    }
  }
  console.log(
    `[append-slot-kv] 迁移完成：${moved} 个槽位 → SQLite，清理旧键 ${cleared} 个（${actorIds.length} actors）`,
  );
  return { moved, cleared, actors: actorIds.length };
}
