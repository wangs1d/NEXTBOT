import type { Database } from "better-sqlite3";

/**
 * 已复核的 actor 归属表：只有在这里的表才会被物理擦除。
 *
 * 2026-12-01 补齐（此前遗漏）：commitments / memory_events / memory_events_fts /
 * memory_write_receipts / memory_compile_ops / memory_compile_runs /
 * memory_compile_watermark。这些表都带 actor_id，且存的是个人内容（承诺正文、
 * 事件 user_text/answer_text、编译操作的目标值）。遗漏的后果不是"少删一点"，
 * 而是用户清空后承诺与事件原文仍留在库里，且 `inventorySqliteErasure` 会把这些
 * 行判成不可擦表直接拒绝整次擦除——实测生产库 user-a/user-u 各有 340/170 条
 * commitments，擦除无法开始。
 *
 * 不在此列：memory_lifecycle_receipts（无 actor_id，随 op_id 级联删除）、
 * lifecycle_kv（全局 kv，不归属单一 actor）。
 */
const ERASABLE = new Set(["ledger_records", "ledger_fts", "provenance_edges", "bridge_links", "structured_facts", "user_understanding",
  "mem_fts", "memory_projection_outbox", "memory_lifecycle_ops", "memory_index", "memory_inbox", "life_entities", "life_edges",
  "life_edge_history", "life_patterns", "life_beliefs", "life_episodes", "memory_suppressions", "memory_forgotten_keywords", "memory_forgotten_fields",
  "memory_forgotten_identities", "memory_reinforcement", "hm_turns", "hm_memory_jobs",
  "commitments", "memory_events", "memory_events_fts", "memory_write_receipts",
  "memory_compile_ops", "memory_compile_runs", "memory_compile_watermark",
  // 2026-12-01 新增的 actor 归属表：追加型诊断槽位与召回轨迹。
  // 漏登记会让整次擦除在 inventory 阶段被判「未知 actor 表」而拒绝执行
  // （实测 56 个评测 actor 因此擦不掉）。
  "memory_kv_slots", "memory_injection_traces"]);
const identifier = (name: string) => `"${name.replace(/"/g, '""')}"`;

/** Counts only, never return private memory text in a privacy report. */
export function inventorySqliteErasure(db: Database, actorId: string) {
  if (!actorId.trim()) throw new Error("Exact actorId required");
  const tables = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string; sql: string }>;
  const rows = [];
  for (const table of tables) {
    const columns = db.prepare(`PRAGMA table_info(${identifier(table.name)})`).all() as Array<{ name: string }>;
    if (!columns.some((column) => column.name === "actor_id")) {
      // Graph collections encode ownership inside JSON; don't silently report
      // this DB as clean. Version rows have no standalone actor attribution.
      if (["hm_nodes", "hm_edges", "hm_domains", "hm_communities"].includes(table.name) && columns.some((column) => column.name === "json")) {
        const count = (db.prepare(`SELECT count(*) AS n FROM ${identifier(table.name)} WHERE json_valid(json) AND json_extract(json,'$.actorId')=?`).get(actorId) as { n: number }).n;
        rows.push({ table: table.name, rows: count, erasable: false, barrier: false, fts: false });
      } else if (table.name === "hm_versions") {
        const count = (db.prepare(`SELECT count(*) AS n FROM ${identifier(table.name)}`).get() as { n: number }).n;
        rows.push({ table: table.name, rows: count, erasable: false, barrier: false, fts: false });
      }
      continue;
    }
    const count = (db.prepare(`SELECT count(*) AS n FROM ${identifier(table.name)} WHERE actor_id=?`).get(actorId) as { n: number }).n;
    rows.push({ table: table.name, rows: count, erasable: ERASABLE.has(table.name),
      barrier: table.name === "memory_actor_clear_barriers", fts: /CREATE VIRTUAL TABLE.*USING fts5/is.test(table.sql ?? "") });
  }
  return rows;
}

/**
 * 在线擦除（服务运行中可执行）：
 * 与 `eraseActorSqlite` 的删除集合、barrier、FTS 处理完全一致，但**不做**
 * journal_mode 切换与 VACUUM（那两步需要独占锁，会把正在服务的进程挡在门外）。
 * 适合清理测试/评测残留这类「不需要物理页回收」的场景；真正的隐私擦除仍应
 * 停机走 `eraseActorSqlite`，因为只有它能保证 secure_delete + VACUUM。
 *
 * 返回删除行数；遇到未登记的表仍抛错，保持"未知表不静默跳过"的契约。
 */
export function eraseActorRowsOnline(db: Database, actorId: string): { removed: number } {
  const inventory = inventorySqliteErasure(db, actorId);
  const unknown = inventory.filter((row) => row.rows > 0 && !row.erasable && !row.barrier);
  if (unknown.length > 0) {
    throw new Error(`Unrecognized actor table: extend reviewed erasure scope first (${unknown.map((r) => r.table).join(",")})`);
  }
  db.pragma("secure_delete=ON");
  const removed = db.transaction(() => {
    db.exec("CREATE TABLE IF NOT EXISTS memory_actor_clear_barriers(actor_id TEXT PRIMARY KEY,cleared_at TEXT NOT NULL)");
    db.prepare(`INSERT INTO memory_actor_clear_barriers VALUES (?,?) ON CONFLICT(actor_id) DO UPDATE SET cleared_at=excluded.cleared_at`)
      .run(actorId, new Date().toISOString());
    const receiptTable = db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_lifecycle_receipts'").get();
    if (receiptTable) db.prepare("DELETE FROM memory_lifecycle_receipts WHERE op_id IN (SELECT op_id FROM memory_lifecycle_ops WHERE actor_id=?)").run(actorId);
    let n = 0;
    for (const row of inventory.filter((r) => r.erasable)) {
      if (row.fts) db.prepare(`INSERT INTO ${identifier(row.table)}(${identifier(row.table)},rank) VALUES('secure-delete',1)`).run();
      n += db.prepare(`DELETE FROM ${identifier(row.table)} WHERE actor_id=?`).run(actorId).changes;
      if (row.fts) db.prepare(`INSERT INTO ${identifier(row.table)}(${identifier(row.table)}) VALUES('optimize')`).run();
    }
    return n;
  })();
  return { removed };
}

/** Explicit offline maintenance on ONE supplied SQLite database. Not a global
 * right-to-erasure claim: external indexes, JSON, transcripts/backups are separate. */
export function eraseActorSqlite(db: Database, actorId: string) {
  const inventory = inventorySqliteErasure(db, actorId);
  if (inventory.some((row) => row.rows && !row.erasable && !row.barrier)) throw new Error("Unrecognized actor table: extend reviewed erasure scope first");
  // Must run after the server is stopped. Exclusive locking is kept through VACUUM.
  db.pragma("busy_timeout=0");
  db.pragma("locking_mode=EXCLUSIVE");
  db.pragma("wal_checkpoint(TRUNCATE)");
  const mode = db.pragma("journal_mode=DELETE", { simple: true });
  if (String(mode).toLowerCase() !== "delete" && String(mode).toLowerCase() !== "memory") throw new Error("Cannot obtain offline journal mode");
  db.pragma("secure_delete=ON");
  const removed = db.transaction(() => {
    db.exec("CREATE TABLE IF NOT EXISTS memory_actor_clear_barriers(actor_id TEXT PRIMARY KEY,cleared_at TEXT NOT NULL)");
    db.prepare(`INSERT INTO memory_actor_clear_barriers VALUES (?,?) ON CONFLICT(actor_id) DO UPDATE SET cleared_at=excluded.cleared_at`)
      .run(actorId, new Date().toISOString());
    const receiptTable = db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_lifecycle_receipts'").get();
    if (receiptTable) db.prepare("DELETE FROM memory_lifecycle_receipts WHERE op_id IN (SELECT op_id FROM memory_lifecycle_ops WHERE actor_id=?)").run(actorId);
    let n = 0;
    for (const row of inventory.filter((row) => row.erasable)) {
      if (row.fts) db.prepare(`INSERT INTO ${identifier(row.table)}(${identifier(row.table)},rank) VALUES('secure-delete',1)`).run();
      n += db.prepare(`DELETE FROM ${identifier(row.table)} WHERE actor_id=?`).run(actorId).changes;
      if (row.fts) db.prepare(`INSERT INTO ${identifier(row.table)}(${identifier(row.table)}) VALUES('optimize')`).run();
    }
    return n;
  }).exclusive();
  // Rewrites free pages / old FTS segments in this DB. No filesystem deletion.
  db.exec("VACUUM");
  const remaining = inventorySqliteErasure(db, actorId).filter((row) => row.erasable && row.rows);
  if (remaining.length) throw new Error("Erasure verification failed");
  return { removed, remaining, barrierPreserved: true, limitations: ["OS snapshots, storage-device remanence, raw logs, JSON, inbox legacy files, other DBs and external providers are outside this file's scope"] };
}
