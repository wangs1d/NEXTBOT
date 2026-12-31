/**
 * commitments 写入方（§3.5 承诺跟进事件）。
 *
 * 2026-12-31：提醒承诺（schedule）与 prompt 待办块已整体下线：
 *   - 不再把日程/提醒任务镜像到 commitments 表；
 *   - 不再向每轮 prompt 注入待办/承诺/未完成事项。
 * 本表现在只承载 kind='follow_up' 的事后跟进事件（followup-store / 记忆中心）。
 *
 * 设计：
 *   - 表结构与存量 schema 逐列一致（CREATE TABLE IF NOT EXISTS，老库零迁移）；
 *   - 全部 best-effort：写入失败不阻塞主链路，warn 留痕。
 */

import { openAgenticSqlite } from "../agentic-memory/sqlite-store.js";

export type FollowUpCommitmentInput = {
  id: string;
  actorId: string;
  event: string;
  eventAt: number;
  followAt: number;
  sensitivity: "normal" | "private";
  sourceRef: string;
  category: string;
  confidence: number;
};

/**
 * 建表（与生产库 2026-10 存量 schema 逐列一致；老库命中 IF NOT EXISTS 零变化）。
 *
 * `kind`（2026-11-25 §3.5 承诺跟进）：区分这一行是**提醒承诺**（'schedule'，历史行
 * 为 NULL）还是**跟进事件**（'follow_up'，见 services/followup-store.ts）。老库没有
 * 这一列，PRAGMA 查到缺就补——只加可空列，存量行与既有读路径零影响。
 * 导出给跟进侧复用：一张表的 schema 只有一处定义，不各写一份 CREATE。
 */
export function ensureCommitmentTable(db: ReturnType<typeof openAgenticSqlite>): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS commitments (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      text TEXT NOT NULL,
      committed_by TEXT NOT NULL,
      status TEXT NOT NULL,
      deadline TEXT,
      dependencies TEXT NOT NULL DEFAULT '[]',
      escalation_policy TEXT NOT NULL,
      evidence_ledger_ids TEXT NOT NULL DEFAULT '[]',
      source TEXT NOT NULL,
      confidence REAL,
      reminder_sent_at TEXT,
      escalation_count INTEGER NOT NULL DEFAULT 0,
      last_escalated_at TEXT,
      dependency_blocked INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      fulfilled_at TEXT,
      cancelled_at TEXT,
      broken_at TEXT,
      notes TEXT
    , reminder_tiers_sent TEXT NOT NULL DEFAULT '[]', superseded_at TEXT, category TEXT, confirm_reminder_sent_at TEXT, contact TEXT, kind TEXT)
  `);
  const cols = db.prepare(`PRAGMA table_info(commitments)`).all() as Array<{ name?: string }>;
  if (!cols.some((c) => c?.name === "kind")) {
    db.exec(`ALTER TABLE commitments ADD COLUMN kind TEXT`);
  }
}

export function insertFollowUpCommitment(
  dbPath: string | undefined,
  rec: FollowUpCommitmentInput,
): boolean {
  const db = openAgenticSqlite(dbPath);
  try {
    ensureCommitmentTable(db);
    const now = new Date().toISOString();
    const notes = JSON.stringify({
      event: rec.event,
      eventAt: rec.eventAt,
      followAt: rec.followAt,
      sensitivity: rec.sensitivity,
      sourceRef: rec.sourceRef,
      category: rec.category,
    });
    const info = db
      .prepare(
        `INSERT INTO commitments (
           id, actor_id, text, committed_by, status, deadline, dependencies,
           escalation_policy, evidence_ledger_ids, source, confidence,
           created_at, updated_at, category, kind, notes
         ) VALUES (?, ?, ?, 'user', 'active', ?, '[]', '{}', '[]', 'follow_up', ?, ?, ?, ?, 'follow_up', ?)
         ON CONFLICT(id) DO UPDATE SET
           text = excluded.text,
           confidence = excluded.confidence,
           updated_at = excluded.updated_at`,
      )
      .run(
        rec.id,
        rec.actorId,
        `跟进：${rec.event}`.slice(0, 200),
        new Date(rec.followAt).toISOString(),
        rec.confidence,
        now,
        now,
        rec.category,
        notes,
      );
    return info.changes > 0;
  } finally {
    db.close();
  }
}

export function markFollowUpCommitmentSubmitted(
  dbPath: string | undefined,
  id: string,
  at: number,
): void {
  const db = openAgenticSqlite(dbPath);
  try {
    ensureCommitmentTable(db);
    const iso = new Date(at).toISOString();
    db
      .prepare(
        `UPDATE commitments SET reminder_sent_at = ?, updated_at = ?
         WHERE id = ? AND kind = 'follow_up'`,
      )
      .run(iso, iso, id);
  } finally {
    db.close();
  }
}

export function settleFollowUpCommitment(
  dbPath: string | undefined,
  id: string,
  outcome: "fulfilled" | "cancelled",
  at: number,
): boolean {
  const db = openAgenticSqlite(dbPath);
  try {
    ensureCommitmentTable(db);
    const iso = new Date(at).toISOString();
    const info = db
      .prepare(
        `UPDATE commitments
         SET status = ?, updated_at = ?, fulfilled_at = ?, cancelled_at = ?
         WHERE id = ? AND kind = 'follow_up' AND status = 'active'`,
      )
      .run(
        outcome,
        iso,
        outcome === "fulfilled" ? iso : null,
        outcome === "cancelled" ? iso : null,
        id,
      );
    return info.changes > 0;
  } finally {
    db.close();
  }
}

/**
 * 第六阶段（2026-12-20）：用户一键清空某类记忆 → 删除该 actor 的全部跟进事件（follow_up）。
 * 只删 actorId 自己的行，不触碰提醒承诺（kind != 'follow_up'）；返回删除行数。
 */
export function deleteFollowUpCommitmentsForActor(dbPath: string | undefined, actorId: string): number {
  const db = openAgenticSqlite(dbPath);
  try {
    ensureCommitmentTable(db);
    const info = db
      .prepare(`DELETE FROM commitments WHERE actor_id = ? AND kind = 'follow_up'`)
      .run(actorId);
    return Number(info.changes ?? 0);
  } finally {
    db.close();
  }
}
