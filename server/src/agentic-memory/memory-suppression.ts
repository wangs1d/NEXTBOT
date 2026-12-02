/**
 * 记忆软抑制（"别再提这个"，2026-10-19 P2）。
 *
 * 与"忘记"的区别（ChatGPT 的 Delete vs Don't mention this again 同款）：
 *   - 忘记（forget / delete）：把事实从档案下线、把记忆删掉，以后**查也查不到**；
 *   - 软抑制（本模块）：**不删任何源数据**，只在注入与召回时打上「勿主动提」，
 *     用户主动问起时仍然可以引用，只是模型不会自己挑起来。
 *
 * 存在业务场景里这一档很必要：用户嫌某件事啰嗦，不代表他要销毁那条记录
 * （例如"别再提我体检报告的事了"——他不想被主动关心，但问起来还要能答）。
 *
 * 存储：与结构化事实同库（agentic SQLite），单表 + 主键幂等。
 */

import type { Database as SqliteDatabase } from "better-sqlite3";

import { openAgenticSqlite } from "./sqlite-store.js";
import { canonicalFactField } from "./structured-fact-store.js";
import { contentRevision } from "./claim-metadata.js";

export type SuppressionKind = "field" | "text";

export interface MemorySuppression {
  actorId: string;
  kind: SuppressionKind;
  /** field=标准字段名；text=要抑制的文案片段 */
  key: string;
  reason: string | null;
  createdAt: string;
}

interface SuppressionRow {
  actor_id: string;
  kind: string;
  key: string;
  reason: string | null;
  created_at: string;
}

function toSuppression(row: SuppressionRow): MemorySuppression {
  return {
    actorId: row.actor_id,
    kind: row.kind === "field" ? "field" : "text",
    key: row.key,
    reason: row.reason,
    createdAt: row.created_at,
  };
}

export class MemorySuppressionStore {
  private readonly db: SqliteDatabase;

  constructor(db?: SqliteDatabase) {
    this.db = db ?? openAgenticSqlite();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS memory_suppressions (
        actor_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        key TEXT NOT NULL,
        reason TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (actor_id, kind, key)
      );
      CREATE TABLE IF NOT EXISTS memory_forgotten_keywords (
        actor_id TEXT NOT NULL,
        keyword TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (actor_id, keyword)
      );
      CREATE TABLE IF NOT EXISTS memory_forgotten_fields (
        actor_id TEXT NOT NULL, field TEXT NOT NULL, created_at TEXT NOT NULL,
        PRIMARY KEY(actor_id, field)
      );
      CREATE TABLE IF NOT EXISTS memory_actor_clear_barriers (
        actor_id TEXT PRIMARY KEY, cleared_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_forgotten_identities (
        actor_id TEXT NOT NULL, kind TEXT NOT NULL, identity TEXT NOT NULL,
        PRIMARY KEY(actor_id,kind,identity)
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  /** 新增/刷新一条软抑制（幂等：同 actor+kind+key 覆盖 reason） */
  add(
    actorId: string,
    kind: SuppressionKind,
    key: string,
    reason?: string | null,
    at?: string,
  ): MemorySuppression | null {
    const actor = actorId?.trim();
    const rawKey = key?.trim();
    if (!actor || !rawKey) return null;
    const normalized = kind === "field" ? canonicalFactField(rawKey) : rawKey.slice(0, 60);
    if (!normalized) return null;
    const now = at ?? new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO memory_suppressions (actor_id, kind, key, reason, created_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(actor_id, kind, key) DO UPDATE SET reason = excluded.reason`,
      )
      .run(actor, kind, normalized, reason?.trim() || null, now);
    return { actorId: actor, kind, key: normalized, reason: reason?.trim() || null, createdAt: now };
  }

  list(actorId: string): MemorySuppression[] {
    const actor = actorId?.trim();
    if (!actor) return [];
    const rows = this.db
      .prepare(`SELECT * FROM memory_suppressions WHERE actor_id = ? ORDER BY created_at DESC`)
      .all(actor) as SuppressionRow[];
    return rows.map(toSuppression);
  }

  getRevision(actorId: string): string {
    return contentRevision([
      this.list(actorId),
      this.db.prepare("SELECT keyword FROM memory_forgotten_keywords WHERE actor_id=? ORDER BY keyword").all(actorId),
      this.db.prepare("SELECT field FROM memory_forgotten_fields WHERE actor_id=? ORDER BY field").all(actorId),
      this.db.prepare("SELECT cleared_at FROM memory_actor_clear_barriers WHERE actor_id=?").get(actorId),
      this.db.prepare("SELECT kind,identity FROM memory_forgotten_identities WHERE actor_id=? ORDER BY kind,identity").all(actorId),
    ]);
  }

  remove(actorId: string, kind: SuppressionKind, key: string): boolean {
    const actor = actorId?.trim();
    const rawKey = key?.trim();
    if (!actor || !rawKey) return false;
    const normalized = kind === "field" ? canonicalFactField(rawKey) : rawKey;
    const res = this.db
      .prepare(`DELETE FROM memory_suppressions WHERE actor_id = ? AND kind = ? AND key = ?`)
      .run(actor, kind, normalized);
    return res.changes > 0;
  }

  /** 字段是否被软抑制（渲染档案时用来打「勿主动提」标记） */
  suppressedFields(actorId: string): Set<string> {
    const actor = actorId?.trim();
    if (!actor) return new Set();
    const rows = this.db
      .prepare(`SELECT key FROM memory_suppressions WHERE actor_id = ? AND kind = 'field'`)
      .all(actor) as Array<{ key: string }>;
    return new Set(rows.map((r) => r.key));
  }

  /** 记录显式遗忘关键词，防止后续对话再把同一内容抽取入库。 */
  rememberForgotten(actorId: string, keyword: string): void {
    const actor = actorId?.trim();
    const value = keyword?.trim().toLowerCase();
    if (!actor || !value) return;
    this.db.prepare(
      `INSERT INTO memory_forgotten_keywords (actor_id, keyword, created_at) VALUES (?, ?, ?)
       ON CONFLICT(actor_id, keyword) DO NOTHING`,
    ).run(actor, value, new Date().toISOString());
  }

  /** 显式遗忘的关键词不允许再次从对话抽取中落库。 */
  isForgotten(actorId: string, text: string): boolean {
    const actor = actorId?.trim();
    const value = text?.toLowerCase() ?? "";
    if (!actor || !value) return false;
    const rows = this.db.prepare(
      `SELECT keyword FROM memory_forgotten_keywords WHERE actor_id = ?`,
    ).all(actor) as Array<{ keyword: string }>;
    return rows.some((row) => value.includes(row.keyword));
  }

  rememberForgottenField(actorId: string, field: string): void {
    this.db.prepare(`INSERT INTO memory_forgotten_fields VALUES (?, ?, ?)
      ON CONFLICT(actor_id, field) DO NOTHING`)
      .run(actorId, canonicalFactField(field), new Date().toISOString());
  }

  rememberIdentity(actorId: string, kind: "source" | "memory", identity: string): void {
    if (!identity.trim()) return;
    this.db.prepare("INSERT OR IGNORE INTO memory_forgotten_identities VALUES (?,?,?)").run(actorId, kind, identity);
  }

  isIdentityForgotten(actorId: string, kind: "source" | "memory", identity: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM memory_forgotten_identities WHERE actor_id=? AND kind=? AND identity=?").get(actorId, kind, identity);
  }

  markActorCleared(actorId: string, at = new Date().toISOString()): void {
    this.db.prepare(`INSERT INTO memory_actor_clear_barriers VALUES (?, ?)
      ON CONFLICT(actor_id) DO UPDATE SET cleared_at=excluded.cleared_at`).run(actorId, at);
  }

  isBeforeActorClear(actorId: string, createdAt?: string): boolean {
    const row = this.db.prepare("SELECT cleared_at FROM memory_actor_clear_barriers WHERE actor_id=?")
      .get(actorId) as { cleared_at: string } | undefined;
    if (!row) return false;
    const created = Date.parse(createdAt ?? "");
    return !Number.isFinite(created) || created <= Date.parse(row.cleared_at);
  }

  isFieldForgotten(actorId: string, field: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM memory_forgotten_fields WHERE actor_id=? AND field=?")
      .get(actorId, canonicalFactField(field));
  }

  /** 文本片段是否命中软抑制（召回时给条目打标记，不删条目） */
  textKeys(actorId: string): string[] {
    const actor = actorId?.trim();
    if (!actor) return [];
    const rows = this.db
      .prepare(`SELECT key FROM memory_suppressions WHERE actor_id = ? AND kind = 'text'`)
      .all(actor) as Array<{ key: string }>;
    return rows.map((r) => r.key).filter((k) => k.length >= 2);
  }

  purgeActor(actorId: string): number {
    const actor = actorId?.trim();
    if (!actor) return 0;
    const forgotten = this.db.prepare(`DELETE FROM memory_forgotten_keywords WHERE actor_id = ?`).run(actor).changes;
    const fields = this.db.prepare("DELETE FROM memory_forgotten_fields WHERE actor_id=?").run(actor).changes;
    const suppressed = this.db.prepare(`DELETE FROM memory_suppressions WHERE actor_id = ?`).run(actor).changes;
    return forgotten + suppressed + fields;
  }
}

let singleton: MemorySuppressionStore | null = null;

/**
 * 进程级单例（路由与渲染侧共用；测试可自行 new）。
 * 首次调用会建库——只应在启动装配期调用，热路径请用 peek。
 */
export function getMemorySuppressionStore(): MemorySuppressionStore | null {
  if (singleton) return singleton;
  try {
    singleton = new MemorySuppressionStore();
    return singleton;
  } catch {
    return null;
  }
}

/**
 * 热路径只读访问器（不建库）：prompt 装配 / 召回每轮都会调，
 * 没有显式初始化时返回 null，避免在测试或未装配环境里顺手写出一个库文件。
 */
export function peekMemorySuppressionStore(): MemorySuppressionStore | null {
  return singleton;
}

/** 装配期注册（bootstrap 调用一次） */
export function initMemorySuppressionStore(): MemorySuppressionStore | null {
  return getMemorySuppressionStore();
}

/** 仅测试用：注入内存态实例（不落盘），并可在结束时还原 */
export function setMemorySuppressionStoreForTests(store: MemorySuppressionStore | null): void {
  singleton = store;
}
