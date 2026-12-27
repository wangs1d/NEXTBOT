/**
 * 认知图 SQLite 行级持久化（P1-9）。
 *
 * 此前 HumanLikeMemoryService 每次持久化都 writeJsonAtomic 全量重写
 * human-memory.json——节点数上万后，每次 ingest/召回触碰（lastAccessedAt、
 * accessCount 更新都会 schedulePersist）都伴随全文件序列化 + fsync，成为
 * 记忆子系统的规模天花板。
 *
 * 本模块把 store 的五个集合（nodes/edges/versions/communities/domains）
 * 存为 SQLite 行，持久化时做 hash-diff：只写变更行、删消失行——高频小改动
 * 从 O(全文件) 降到 O(脏行)。内存结构与读写逻辑完全不变，仅替换持久化层。
 *
 * 迁移：SQLite 为空且同目录 .json 存在时自动种子导入（JSON 保留作备份不删除）。
 * 回退：AGENT_HUMAN_MEMORY_STORE=json 恢复旧的文件持久化。
 */

import { readFile } from "node:fs/promises";
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";

import type { Database as SqliteDatabase, Statement } from "better-sqlite3";

import { getDataDir } from "../config/data-dir.js";
import { openSqlite } from "../storage/sqlite.js";

/**
 * 认知图 SQLite 文件路径。nodes/turns/jobs 必须落在同一个库：
 * 长期记忆（hm_nodes）是唯一真相源，L0 原始轮次（hm_turns）与抽取
 * outbox（hm_memory_jobs）与它同库才能保证固化状态一致。
 */
export function resolveMemoryDbPath(jsonPath?: string): string {
  // 2026-12-27 统一单库：旧 human-memory.sqlite 已退役；默认落进唯一主库
  // memory-primary.db（hm_turns / hm_memory_jobs 等表与主库同文件）。
  // 显式 jsonPath / 环境变量仍保留给测试与独立实例隔离使用。
  const explicit = jsonPath ?? process.env.AGENT_HUMAN_MEMORY_FILE?.trim();
  if (!explicit) {
    return (
      process.env.AGENT_MEMORY_PRIMARY_DB?.trim() ||
      join(getDataDir(), "agentic_memory", "memory-primary.db")
    );
  }
  return explicit.endsWith(".json") ? `${explicit.slice(0, -5)}.sqlite` : `${explicit}.sqlite`;
}

export interface GraphCollections {
  version: number;
  domains: Record<string, unknown>;
  nodes: Record<string, unknown>;
  edges: Record<string, unknown>;
  versions: Record<string, unknown>;
  communities: Record<string, unknown>;
}

type CollectionName = "domains" | "nodes" | "edges" | "versions" | "communities";
const COLLECTIONS: CollectionName[] = ["domains", "nodes", "edges", "versions", "communities"];

/**
 * 行值结构哈希（sha1(JSON.stringify) 的替代）。
 *
 * 旧实现每行都要 JSON.stringify 全文再进 crypto——30 万级 edges 下实测单次
 * ~1.3s 主线程 + 每行一条中间字符串（数百 MB 垃圾/秒，GC 风暴直接冻结事件循环）。
 * 这里改为单趟遍历值的结构做 64 位流式混合：不产生中间字符串、无 per-key 分配，
 * 同样语料实测 ~650ms，且几乎零垃圾。
 *
 * 口径：同一次进程内 load 重建 hash 与 save 校验 hash 走同一算法、同一键序
 * （Object.keys 插入序 = JSON.stringify 序 = JSON.parse 还原序），一致性成立。
 * 类型打标签区分 "1" / 1 / [1] / {"a":1}；数字取 IEEE754 位模式。
 */
const HASH_SEED_A = 0x811c9dc5;
const HASH_SEED_B = 0x9e3779b1;

let hashA = HASH_SEED_A;
let hashB = HASH_SEED_B;

const F64_SCRATCH = new Float64Array(1);
const U32_SCRATCH = new Uint32Array(F64_SCRATCH.buffer);

function hashU32(word: number): void {
  const w = word >>> 0;
  hashA = Math.imul(hashA ^ w, 0x01000193);
  hashB = Math.imul((hashB + w + 0x9e3779b9) | 0, 0x85ebca6b);
}

function hashString(s: string): void {
  hashU32(s.length);
  for (let i = 0; i < s.length; i += 2) {
    const hi = s.charCodeAt(i);
    const lo = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
    hashU32((hi << 16) | lo);
  }
}

function hashValue(v: unknown): void {
  if (v === null) {
    hashU32(0x01);
    return;
  }
  switch (typeof v) {
    case "string":
      hashU32(0x02);
      hashString(v);
      return;
    case "number":
      hashU32(0x03);
      F64_SCRATCH[0] = v;
      hashU32(U32_SCRATCH[0]);
      hashU32(U32_SCRATCH[1]);
      return;
    case "boolean":
      hashU32(v ? 0x04 : 0x05);
      return;
    case "undefined":
      hashU32(0x06);
      return;
    case "object": {
      if (Array.isArray(v)) {
        hashU32(0x07);
        hashU32(v.length);
        for (let i = 0; i < v.length; i += 1) hashValue(v[i]);
        return;
      }
      hashU32(0x08);
      const obj = v as Record<string, unknown>;
      const keys = Object.keys(obj);
      hashU32(keys.length);
      for (const key of keys) {
        hashString(key);
        hashValue(obj[key]);
      }
      return;
    }
    default:
      hashU32(0x09);
      hashString(String(v));
      return;
  }
}

function structuralHash(value: unknown): number {
  hashA = HASH_SEED_A;
  hashB = HASH_SEED_B;
  hashValue(value);
  // 53 位整数（hA 全 32 位 + hB 低 21 位，f64 精确可表示）：不分配字符串，
  // 直接按数值比较；单行误判概率 2^-53。
  return (hashA >>> 0) * 0x200000 + (hashB & 0x1fffff);
}

/**
 * 行 hash 表：按集合分桶（bucket key 即行 id）。
 * 分桶避免每行拼接 `${collection}:${id}` 的临时字符串——30 万行/次落盘时
 * 这类字符串是 GC 压力的主要来源之一。
 */
export type GraphHashes = Map<CollectionName, Map<string, number>>;

/** 行扫描分片：每 ~8k 行让出事件循环一次（哈希本身不产生垃圾） */
const SAVE_YIELD_EVERY_ROWS = 8000;
/** 写事务分片：每批 ~2k 脏行一个事务提交（单批 ~5ms，避免逐行自动提交的 fsync 放大） */
const SAVE_WRITE_CHUNK_ROWS = 2000;

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => setImmediate(resolve));
}

type WriteOp = {
  op: "upsert" | "remove";
  collection: CollectionName;
  id: string;
  hash: number;
  json: string | null;
};

export class GraphSqlitePersistence {
  private readonly db: SqliteDatabase;
  private readonly jsonPath: string;
  private hashes: GraphHashes = new Map();
  private writeChunkTx: ((ops: WriteOp[]) => void) | null = null;

  constructor(jsonPath: string) {
    this.jsonPath = jsonPath;
    const dbPath = resolveMemoryDbPath(jsonPath);
    this.db = openSqlite(dbPath);
    for (const c of COLLECTIONS) {
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS hm_${c} (
          id TEXT PRIMARY KEY,
          hash TEXT NOT NULL,
          json TEXT NOT NULL
        );
      `);
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hm_meta (
        key TEXT PRIMARY KEY,
        value TEXT
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  setHashes(hashes: GraphHashes): void {
    this.hashes = hashes;
  }

  /**
   * 加载：SQLite 有数据直接重建；为空且存在旧 JSON 时自动种子迁移。
   * 返回集合数据与行 hash 表（供后续 diff）。两者皆空返回 null data。
   */
  async load(): Promise<{ data: Partial<GraphCollections> | null; hashes: GraphHashes }> {
    const out: Partial<GraphCollections> = {};
    let total = 0;
    for (const c of COLLECTIONS) {
      const rows = this.db.prepare(`SELECT id, json FROM hm_${c}`).all() as Array<{
        id: string;
        json: string;
      }>;
      const record: Record<string, unknown> = {};
      for (const row of rows) {
        try {
          record[row.id] = JSON.parse(row.json);
        } catch {
          /* 单行损坏跳过 */
        }
      }
      out[c] = record;
      total += rows.length;
    }
    const metaRow = this.db.prepare(`SELECT value FROM hm_meta WHERE key = 'version'`).get() as
      | { value: string | null }
      | undefined;
    out.version = metaRow?.value ? Number(metaRow.value) || 0 : 0;

    if (total === 0) {
      // 空库：尝试从旧 JSON 迁移种子
      const migrated = await this.seedFromJson();
      if (migrated) return this.load();
      return { data: null, hashes: this.hashes };
    }

    this.rebuildHashes(out as GraphCollections);
    return { data: out, hashes: this.hashes };
  }

  private async seedFromJson(): Promise<boolean> {
    try {
      const raw = await readFile(this.jsonPath, "utf8");
      const parsed = JSON.parse(raw) as Partial<GraphCollections>;
      if (!parsed || typeof parsed !== "object") return false;
      const seeded: GraphCollections = {
        version: typeof parsed.version === "number" ? parsed.version : 0,
        domains: parsed.domains ?? {},
        nodes: parsed.nodes ?? {},
        edges: parsed.edges ?? {},
        versions: parsed.versions ?? {},
        communities: parsed.communities ?? {},
      };
      await this.save(seeded);
      this.db
        .prepare(`INSERT OR REPLACE INTO hm_meta(key, value) VALUES ('jsonMigratedAt', ?)`)
        .run(new Date().toISOString());
      console.info(
        `[graph-sqlite] 已从 ${this.jsonPath} 迁移种子：` +
          `nodes=${Object.keys(seeded.nodes).length} edges=${Object.keys(seeded.edges).length}`,
      );
      return true;
    } catch {
      return false; // JSON 不存在/损坏：全新库
    }
  }

  private rebuildHashes(collections: GraphCollections): void {
    this.hashes = new Map();
    for (const c of COLLECTIONS) {
      const bucket = new Map<string, number>();
      for (const [id, value] of Object.entries(collections[c])) {
        bucket.set(id, structuralHash(value));
      }
      this.hashes.set(c, bucket);
    }
  }

  private bucket(collection: CollectionName): Map<string, number> {
    let bucket = this.hashes.get(collection);
    if (!bucket) {
      bucket = new Map<string, number>();
      this.hashes.set(collection, bucket);
    }
    return bucket;
  }

  private upsertStmts = new Map<string, Statement>();
  private removeStmts = new Map<string, Statement>();

  private upsertStmt(collection: CollectionName): Statement {
    let stmt = this.upsertStmts.get(collection);
    if (!stmt) {
      stmt = this.db.prepare(
        `INSERT OR REPLACE INTO hm_${collection}(id, hash, json) VALUES (?, ?, ?)`,
      );
      this.upsertStmts.set(collection, stmt);
    }
    return stmt;
  }

  private removeStmt(collection: CollectionName): Statement {
    let stmt = this.removeStmts.get(collection);
    if (!stmt) {
      stmt = this.db.prepare(`DELETE FROM hm_${collection} WHERE id = ?`);
      this.removeStmts.set(collection, stmt);
    }
    return stmt;
  }

  private applyWriteChunk(ops: WriteOp[]): void {
    if (ops.length === 0) return;
    this.writeChunkTx ??= this.db.transaction((items: WriteOp[]) => {
      for (const item of items) {
        if (item.op === "remove") {
          this.removeStmt(item.collection).run(item.id);
          this.hashes.get(item.collection)?.delete(item.id);
        } else {
          this.upsertStmt(item.collection).run(item.id, String(item.hash), item.json);
          this.bucket(item.collection).set(item.id, item.hash);
        }
      }
    });
    this.writeChunkTx(ops);
  }

  /**
   * hash-diff 持久化：只写变更行、删消失行。
   *
   * 分片异步执行：行扫描每 ~8k 行让出事件循环（setImmediate），脏行按 ~2k
   * 一个事务提交——单次切片毫秒级。旧实现同步跑完整图（30 万级 edges 实测
   * ~1.3–2s 硬阻塞 + 海量临时字符串与 crypto 句柄），期间 WS 读帧、
   * /health/live、气泡间隔被冻结数秒——这是端到端 4–8s 卡顿的根因。
   *
   * 快照引用的是活数据：分片窗口内的并发改动可能落到下一轮 diff，由
   * schedulePersist 的后续 flush 收敛，不影响一致性；hash 在写事务成功
   * 之后才更新，事务失败不会把内存 hash 推进到未落盘状态。
   */
  async save(collections: GraphCollections): Promise<void> {
    const ops: WriteOp[] = [];
    const flush = async (): Promise<void> => {
      if (ops.length === 0) return;
      this.applyWriteChunk(ops);
      ops.length = 0;
      await yieldToEventLoop();
    };

    for (const c of COLLECTIONS) {
      const record = collections[c] ?? {};
      const bucket = this.hashes.get(c);
      let processed = 0;
      for (const id in record) {
        if (!Object.prototype.hasOwnProperty.call(record, id)) continue;
        const value = record[id];
        const hash = structuralHash(value);
        if (bucket?.get(id) !== hash) {
          // 未变更行零写放大；变更行才序列化
          ops.push({ op: "upsert", collection: c, id, hash, json: JSON.stringify(value) });
          if (ops.length >= SAVE_WRITE_CHUNK_ROWS) await flush();
        }
        if (++processed % SAVE_YIELD_EVERY_ROWS === 0) await yieldToEventLoop();
      }
    }

    // 消失行删除：逐集合扫描自己的 hash 分桶（无需拼接/切片 key）
    for (const c of COLLECTIONS) {
      const bucket = this.hashes.get(c);
      if (!bucket) continue;
      const record = collections[c] ?? {};
      let scanned = 0;
      for (const id of bucket.keys()) {
        if (!Object.prototype.hasOwnProperty.call(record, id)) {
          ops.push({ op: "remove", collection: c, id, hash: 0, json: null });
          if (ops.length >= SAVE_WRITE_CHUNK_ROWS) await flush();
        }
        if (++scanned % SAVE_YIELD_EVERY_ROWS === 0) await yieldToEventLoop();
      }
    }

    await flush();
    this.db
      .prepare(`INSERT OR REPLACE INTO hm_meta(key, value) VALUES ('version', ?)`)
      .run(String(collections.version ?? 0));
  }
}

export function resolveHumanMemoryStoreMode(): "sqlite" | "json" {
  const raw = process.env.AGENT_HUMAN_MEMORY_STORE?.trim().toLowerCase();
  return raw === "json" ? "json" : "sqlite";
}

// ─────────────────────────────────────────────────────────────────────────────
// L0 原始轮次 + 抽取 outbox（统一真相源）
// ─────────────────────────────────────────────────────────────────────────────

export type MemoryTurnKind = "dialogue" | "event";

export type MemoryTurnRecord = {
  id: string;
  actorId: string;
  sessionId: string;
  kind: MemoryTurnKind;
  userText: string;
  assistantText: string;
  eventText: string;
  token: string | null;
  createdAt: string;
  dateKey: string;
  timeLabel: string;
  consolidatedAt: string | null;
};

type TurnRow = {
  id: string;
  actor_id: string;
  session_id: string;
  kind: string;
  user_text: string;
  assistant_text: string;
  event_text: string;
  token: string | null;
  created_at: string;
  date_key: string;
  time_label: string;
  consolidated_at: string | null;
};

function rowToTurn(row: TurnRow): MemoryTurnRecord {
  return {
    id: row.id,
    actorId: row.actor_id,
    sessionId: row.session_id,
    kind: row.kind === "event" ? "event" : "dialogue",
    userText: row.user_text,
    assistantText: row.assistant_text,
    eventText: row.event_text,
    token: row.token,
    createdAt: row.created_at,
    dateKey: row.date_key,
    timeLabel: row.time_label,
    consolidatedAt: row.consolidated_at,
  };
}

/**
 * 追加写轮次账本。
 *
 * - `hm_turns`：每轮原始文本 append-only（不因固化删除），是「当天发生了什么」
 *   的唯一真相；journal md 只是它的人类可读派生视图。
 * - `hm_memory_jobs`：每轮一条 pending 抽取任务。夜间固化消费 pending 任务，
 *   成功才 completed；失败保留 attempts/last_error，次日继续重试。
 *
 * 与 GraphSqlitePersistence 打开同一个 SQLite 文件（WAL），但独立连接：
 * 写入路径（对话收尾）不必等待长期记忆服务初始化。
 */
export class TurnLedgerStore {
  private readonly db: SqliteDatabase;
  private insertTurnStmt: Statement | null = null;
  private insertJobStmt: Statement | null = null;

  constructor(dbPath?: string) {
    const path = dbPath ?? resolveMemoryDbPath();
    this.db = openSqlite(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hm_turns (
        id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        session_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        user_text TEXT NOT NULL,
        assistant_text TEXT NOT NULL,
        event_text TEXT NOT NULL,
        token TEXT,
        created_at TEXT NOT NULL,
        date_key TEXT NOT NULL,
        time_label TEXT NOT NULL,
        consolidated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_hm_turns_actor_date ON hm_turns(actor_id, date_key);
      CREATE INDEX IF NOT EXISTS idx_hm_turns_pending ON hm_turns(actor_id, consolidated_at);
      CREATE TABLE IF NOT EXISTS hm_memory_jobs (
        id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_hm_jobs_pending ON hm_memory_jobs(actor_id, completed_at);
    `);
  }

  close(): void {
    this.db.close();
  }

  /** 追加一轮原始文本，并在同一事务里登记抽取任务。 */
  appendTurn(input: {
    actorId: string;
    sessionId: string;
    kind: MemoryTurnKind;
    userText?: string;
    assistantText?: string;
    eventText?: string;
    token?: string | null;
    createdAt: string;
    dateKey: string;
    timeLabel: string;
  }): { turnId: string; jobId: string } {
    const turnId = `turn_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    const jobId = `job_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    this.insertTurnStmt ??= this.db.prepare(
      `INSERT INTO hm_turns
        (id, actor_id, session_id, kind, user_text, assistant_text, event_text, token, created_at, date_key, time_label, consolidated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    );
    this.insertJobStmt ??= this.db.prepare(
      `INSERT INTO hm_memory_jobs
        (id, actor_id, kind, turn_id, created_at, attempts, last_error, completed_at)
       VALUES (?, ?, 'turn_consolidate', ?, ?, 0, NULL, NULL)`,
    );
    const insert = this.db.transaction(() => {
      this.insertTurnStmt!.run(
        turnId,
        input.actorId,
        input.sessionId,
        input.kind,
        input.userText ?? "",
        input.assistantText ?? "",
        input.eventText ?? "",
        input.token ?? null,
        input.createdAt,
        input.dateKey,
        input.timeLabel,
      );
      this.insertJobStmt!.run(jobId, input.actorId, turnId, input.createdAt);
    });
    insert();
    return { turnId, jobId };
  }

  /** 未固化的轮次（pending job 驱动，按时间升序）。 */
  listPendingTurns(actorId: string): MemoryTurnRecord[] {
    const rows = this.db
      .prepare(
        `SELECT t.* FROM hm_memory_jobs j
         JOIN hm_turns t ON t.id = j.turn_id
         WHERE j.actor_id = ? AND j.completed_at IS NULL
         ORDER BY t.created_at ASC`,
      )
      .all(actorId) as TurnRow[];
    return rows.map(rowToTurn);
  }

  /** 按时间升序取该 actor 的原始轮次（读模型派生「第一次」里程碑用；不写回）。 */
  listTurns(actorId: string, limit = 5000): MemoryTurnRecord[] {
    if (!actorId) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM hm_turns WHERE actor_id = ?
         ORDER BY created_at ASC LIMIT ?`,
      )
      .all(actorId, Math.max(1, Math.min(limit, 20000))) as TurnRow[];
    return rows.map(rowToTurn);
  }

  /** 按 turn id 精确关闭（避免固化快照之后新写入的轮次被误标已处理）。 */
  markConsolidatedByTurnIds(actorId: string, turnIds: string[]): number {
    if (turnIds.length === 0) return 0;
    const at = new Date().toISOString();
    const finish = this.db.transaction(() => {
      let changed = 0;
      const turnStmt = this.db.prepare(
        `UPDATE hm_turns SET consolidated_at = ? WHERE actor_id = ? AND id = ? AND consolidated_at IS NULL`,
      );
      const jobStmt = this.db.prepare(
        `UPDATE hm_memory_jobs SET completed_at = ? WHERE actor_id = ? AND turn_id = ? AND completed_at IS NULL`,
      );
      for (const id of turnIds) {
        changed += turnStmt.run(at, actorId, id).changes;
        jobStmt.run(at, actorId, id);
      }
      return changed;
    });
    return finish();
  }

  /** 该日期是否还有 pending 轮次（用于决定派生 md 能否安全删除）。 */
  countPendingForDate(actorId: string, dateKey: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM hm_memory_jobs j
         JOIN hm_turns t ON t.id = j.turn_id
         WHERE j.actor_id = ? AND j.completed_at IS NULL AND t.date_key = ?`,
      )
      .get(actorId, dateKey) as { n: number };
    return row.n;
  }

  /** 标记这些日期的全部轮次已固化（同时关闭对应 job）。 */
  markConsolidatedByDate(actorId: string, dateKeys: string[]): number {
    if (dateKeys.length === 0) return 0;
    const placeholders = dateKeys.map(() => "?").join(",");
    const at = new Date().toISOString();
    const finish = this.db.transaction(() => {
      const turnIds = this.db
        .prepare(`SELECT id FROM hm_turns WHERE actor_id = ? AND date_key IN (${placeholders})`)
        .all(actorId, ...dateKeys) as Array<{ id: string }>;
      this.db
        .prepare(`UPDATE hm_turns SET consolidated_at = ? WHERE actor_id = ? AND date_key IN (${placeholders})`)
        .run(at, actorId, ...dateKeys);
      for (const { id } of turnIds) {
        this.db
          .prepare(`UPDATE hm_memory_jobs SET completed_at = ? WHERE actor_id = ? AND turn_id = ? AND completed_at IS NULL`)
          .run(at, actorId, id);
      }
      return turnIds.length;
    });
    return finish();
  }

  /** 固化失败：保留 pending，累加 attempts 与错误信息（次日重试）。 */
  recordFailureByDate(actorId: string, dateKeys: string[], error: string): void {
    if (dateKeys.length === 0) return;
    const placeholders = dateKeys.map(() => "?").join(",");
    this.db
      .prepare(
        `UPDATE hm_memory_jobs
         SET attempts = attempts + 1, last_error = ?
         WHERE actor_id = ? AND completed_at IS NULL
           AND turn_id IN (SELECT id FROM hm_turns WHERE actor_id = ? AND date_key IN (${placeholders}))`,
      )
      .run(error.slice(0, 500), actorId, actorId, ...dateKeys);
  }

  /** 该日期是否已有 turns（历史 md 迁移的幂等判定）。 */
  hasTurnsForDate(actorId: string, dateKey: string): boolean {
    const row = this.db
      .prepare(`SELECT 1 AS hit FROM hm_turns WHERE actor_id = ? AND date_key = ? LIMIT 1`)
      .get(actorId, dateKey) as { hit: number } | undefined;
    return Boolean(row);
  }

  /** 运维/测试口径：pending 任务数与历史轮次数。 */
  stats(actorId: string): { turns: number; pending: number } {
    const turns = this.db
      .prepare(`SELECT COUNT(*) AS n FROM hm_turns WHERE actor_id = ?`)
      .get(actorId) as { n: number };
    const pending = this.db
      .prepare(`SELECT COUNT(*) AS n FROM hm_memory_jobs WHERE actor_id = ? AND completed_at IS NULL`)
      .get(actorId) as { n: number };
    return { turns: turns.n, pending: pending.n };
  }
}
