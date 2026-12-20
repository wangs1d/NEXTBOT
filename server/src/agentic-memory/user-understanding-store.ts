/**
 * 用户理解档案（User Understanding Store）——agent 对用户理解的结构化沉淀。
 *
 * 设计立场（2026-09-05 修正）：记忆的最小有价值单元不是「原子事实」而是
 * 「agent 对对话的理解」。用户说"我的老婆是刘浩存"——刘浩存是明星，这是
 * 粉丝式/玩笑式表达；把它归一成 `配偶=刘浩存` 的字段事实并以最高权威注入，
 * 等于把一个语境性表达错编码成字面假命题。正确的存储单元是：
 *
 *   { topic: "老婆",
 *     note: "用户半开玩笑地自称'老婆'是明星刘浩存——粉丝式称呼，并非真实关系",
 *     kind: "fandom" }
 *
 * 运行语义：
 *   - 同一 topic 的新理解生效时，旧理解进入「演变历史」（superseded 链），
 *     不删除——旧对话是真实发生的事，可追溯、可引用（"你上次还说是景甜"）；
 *     任意时刻 getActiveUnderstandings 只返回每个 topic 的当前理解；
 *   - 回答侧（注入块）以当前理解为准，并按 kind 决定回应方式：
 *     joke/fandom/figurative 不当作真实事实转述；
 *   - 理解是「修订」而非「证伪」：不做跨存储抹除级联，矛盾由注入层的
 *     权威块 + 演变历史消解。
 *
 * 隐私闭环：purgeActor 供 memory-clear-service 级联调用。
 */

import type { Database as SqliteDatabase } from "better-sqlite3";

import { isUserUnderstandingEnabled } from "./env.js";
import { openAgenticSqlite } from "./sqlite-store.js";
import { contentRevision, detachClaimSources, mergeClaimMetadata, readClaimMetadata, type ClaimMetadata } from "./claim-metadata.js";
import { peekMemorySuppressionStore } from "./memory-suppression.js";

/** 理解的性质标注（决定回答时的转述方式） */
export type UnderstandingKind =
  | "literal" // 字面陈述（我叫X/我住在X）
  | "joke" // 玩笑/调侃
  | "fandom" // 粉丝式称呼（对公众人物用亲属称谓等）
  | "figurative" // 比喻/夸张
  | "preference" // 偏好表达
  | "correction" // 对既往理解的更正/改口
  | "other";

export const UNDERSTANDING_KINDS: readonly UnderstandingKind[] = [
  "literal",
  "joke",
  "fandom",
  "figurative",
  "preference",
  "correction",
  "other",
];

export function normalizeUnderstandingKind(raw: unknown): UnderstandingKind {
  return typeof raw === "string" && (UNDERSTANDING_KINDS as readonly string[]).includes(raw)
    ? (raw as UnderstandingKind)
    : "other";
}

export interface UnderstandingNote {
  metadata?: ClaimMetadata;
  id: string;
  actorId: string;
  /** 话题词（用户原话中的核心称谓/主题，如「老婆」「工作」「居住地」） */
  topic: string;
  /** 理解句：第三人称、自包含、带语境与性质判断 */
  note: string;
  kind: UnderstandingKind;
  sourceRef: string | null;
  confidence: number | null;
  createdAt: string;
  lastConfirmedAt: string;
}

interface UnderstandingRow {
  metadata_json?: string | null;
  id: string;
  actor_id: string;
  topic: string;
  note: string;
  kind: string;
  source_ref: string | null;
  confidence: number | null;
  status: string;
  created_at: string;
  last_confirmed_at: string;
  superseded_at: string | null;
  superseded_by: string | null;
}

export interface ApplyUnderstandingInput {
  metadata?: ClaimMetadata;
  actorId: string;
  topic: string;
  note: string;
  kind?: UnderstandingKind;
  sourceRef?: string | null;
  confidence?: number | null;
}

export interface ApplyUnderstandingResult {
  /** true = 理解发生修订（旧理解进入历史）；false = 同义理解确认/touch */
  changed: boolean;
  note: UnderstandingNote;
  /** 被修订的旧理解（changed=true 时非空，最新在前） */
  previous: UnderstandingNote[];
}

function toNote(row: UnderstandingRow): UnderstandingNote {
  return {
    metadata: readClaimMetadata(row.metadata_json),
    id: row.id,
    actorId: row.actor_id,
    topic: row.topic,
    note: row.note,
    kind: normalizeUnderstandingKind(row.kind),
    sourceRef: row.source_ref,
    confidence: row.confidence,
    createdAt: row.created_at,
    lastConfirmedAt: row.last_confirmed_at,
  };
}

function clampConfidence(raw: number | null | undefined): number | null {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  return Math.max(0, Math.min(1, raw));
}

function normalizeTopic(topic: string): string {
  return topic.trim().replace(/[「」"'（）()。．.！!？?~～\s]+/g, "");
}

function normalizeNote(note: string): string {
  return note.trim().replace(/\s+/g, " ");
}

/**
 * 比较用归一：剥离结尾的溯源附注「（原话："…"）」。
 *
 * 2026-12-01：note 现在保留归一理解句、原话只作附注（见 claim-grounding）。
 * 若仍按 note 全等比，同一件事换个说法就会因为引文不同被当成「理解修订」，
 * 演变链被同义复述灌满。比较必须只看语义部分。
 */
function normalizeNoteForCompare(note: string): string {
  return normalizeNote(note).replace(/（原话[:：][\s\S]*?）\s*$/, "").trim();
}

let uidSeq = 0;
function nextNoteId(): string {
  uidSeq = (uidSeq + 1) % 100000;
  return `und_${Date.now().toString(36)}_${uidSeq.toString(36)}`;
}

export class UserUnderstandingStore {
  private readonly db: SqliteDatabase;

  constructor(db?: SqliteDatabase) {
    this.db = db ?? openAgenticSqlite();
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS user_understanding (
        id TEXT PRIMARY KEY,
        actor_id TEXT NOT NULL,
        topic TEXT NOT NULL,
        note TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'other',
        source_ref TEXT,
        confidence REAL,
        status TEXT NOT NULL DEFAULT 'active',
        created_at TEXT NOT NULL,
        last_confirmed_at TEXT NOT NULL,
        superseded_at TEXT,
        superseded_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_user_understanding_actor_active
        ON user_understanding(actor_id, topic, status);
    `);
    const columns = this.db.prepare(`PRAGMA table_info(user_understanding)`).all() as Array<{ name: string }>;
    if (!columns.some((c) => c.name === "metadata_json")) this.db.exec(`ALTER TABLE user_understanding ADD COLUMN metadata_json TEXT`);
  }

  close(): void {
    this.db.close();
  }

  /**
   * 主题级事务 upsert（当前理解权威）：
   *   - 同 topic 当前理解与新理解相同 → touch（更新确认时间），changed=false；
   *   - 否则旧理解入历史 + 新理解生效（同一事务）。
   * topic/note 规范化后为空或超长返回 null（不入档，走普通记忆路径）。
   */
  applyUnderstanding(input: ApplyUnderstandingInput): ApplyUnderstandingResult | null {
    const actorId = input.actorId?.trim();
    const topic = normalizeTopic(input.topic ?? "");
    const note = normalizeNote(input.note ?? "");
    if (!actorId || !topic || topic.length > 24 || !note || note.length > 200) return null;
    const suppression = peekMemorySuppressionStore();
    if ([input.sourceRef, ...(input.metadata?.evidence.map((item) => item.sourceRef) ?? [])]
      .some((ref) => ref && suppression?.isIdentityForgotten(actorId, "source", ref))) return null;
    const kind = normalizeUnderstandingKind(input.kind);

    const now = new Date().toISOString();
    const status = input.metadata?.verification === "needs_review" ? "pending" : "active";
    const run = this.db.transaction((): ApplyUnderstandingResult => {
      const actives = this.db
        .prepare(
          `SELECT * FROM user_understanding
           WHERE actor_id = ? AND topic = ? AND status = ?
           ORDER BY created_at ASC`,
        )
        .all(actorId, topic, status) as UnderstandingRow[];
      const scoped = actives.filter((row) => (readClaimMetadata(row.metadata_json).scope ?? "") === (input.metadata?.scope ?? ""));

      const same = scoped.find((r) =>
        normalizeNoteForCompare(r.note) === normalizeNoteForCompare(note) && r.kind === kind,
      );
      if (same) {
        this.db
          .prepare(
            `UPDATE user_understanding SET last_confirmed_at = ?,
               confidence = COALESCE(?, confidence), metadata_json = ?
             WHERE id = ?`,
          )
          .run(now, clampConfidence(input.confidence), JSON.stringify(mergeClaimMetadata(readClaimMetadata(same.metadata_json), input.metadata)), same.id);
        return {
          changed: false,
          note: toNote(this.db.prepare(`SELECT * FROM user_understanding WHERE id = ?`).get(same.id) as UnderstandingRow),
          previous: [],
        };
      }

      const id = nextNoteId();
      this.db
        .prepare(
          `INSERT INTO user_understanding
             (id, actor_id, topic, note, kind, source_ref, confidence,
              status, created_at, last_confirmed_at, metadata_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          actorId,
          topic,
          note,
          kind,
          input.sourceRef ?? null,
          clampConfidence(input.confidence),
          status,
          now,
          now,
          JSON.stringify(input.metadata ?? readClaimMetadata(null)),
        );
      for (const old of scoped) {
        this.db
          .prepare(
            `UPDATE user_understanding SET status = 'superseded', superseded_at = ?, superseded_by = ?
             WHERE id = ? AND status = ?`,
          )
          .run(now, id, old.id, status);
      }
      const inserted = this.db
        .prepare(`SELECT * FROM user_understanding WHERE id = ?`)
        .get(id) as UnderstandingRow;
      return { changed: true, note: toNote(inserted), previous: scoped.map(toNote).reverse() };
    });
    return run();
  }

  /**
   * 当前理解（每 topic 一条）。
   *
   * limit（2026-12-01）：加默认上限 200。原实现全量读——长期用户的 topic 数
   * 会持续增长，而渲染层只取前 12 条，等于每次注入都为用不上的行付 DB/内存成本。
   */
  getActiveUnderstandings(actorId: string, limit = 200): UnderstandingNote[] {
    if (!actorId) return [];
    const rows = this.db
      .prepare(
        `SELECT * FROM user_understanding
         WHERE actor_id = ? AND status = 'active'
         ORDER BY last_confirmed_at DESC
         LIMIT ?`,
      )
      .all(actorId, Math.max(1, Math.floor(limit))) as UnderstandingRow[];
    return rows.map(toNote);
  }

  /**
   * 问句直接寻址：userText 含某理解的话题词（"我老婆是谁"→topic「老婆」）时
   * 返回对应当前理解，供注入块标记"本轮提问相关，基于此回答"。
   */
  getPendingUnderstandings(actorId: string): UnderstandingNote[] {
    return (this.db.prepare(`SELECT * FROM user_understanding WHERE actor_id = ? AND status = 'pending'
      ORDER BY last_confirmed_at DESC LIMIT 100`).all(actorId) as UnderstandingRow[]).map(toNote);
  }

  getRevision(actorId: string): string {
    return contentRevision(this.db.prepare(`SELECT id, status, note, kind, metadata_json FROM user_understanding
      WHERE actor_id = ? ORDER BY id`).all(actorId));
  }

  /** The authenticated user confirms/rejects an exact reviewed statement, not an LLM guess. */
  reviewPending(actorId: string, id: string, action: "confirm" | "reject", metadata: ClaimMetadata): boolean {
    return this.db.transaction(() => {
      const row = this.db.prepare(`SELECT * FROM user_understanding WHERE actor_id = ? AND id = ? AND status = 'pending'`).get(actorId, id) as UnderstandingRow | undefined;
      if (!row) return false;
      if (action === "confirm") this.applyUnderstanding({ actorId, topic: row.topic, note: row.note, kind: normalizeUnderstandingKind(row.kind), confidence: 1,
        metadata: { ...metadata, scope: readClaimMetadata(row.metadata_json).scope }, sourceRef: "profile-manage:review" });
      this.db.prepare(`UPDATE user_understanding SET status = 'reviewed', superseded_at = ?, superseded_by = ? WHERE id = ?`).run(new Date().toISOString(), action, id);
      return true;
    })();
  }

  matchTopicsInText(actorId: string, text: string): UnderstandingNote[] {
    const t = text?.trim();
    if (!t) return [];
    return this.getActiveUnderstandings(actorId).filter((n) => {
      const topic = normalizeTopic(n.topic);
      return topic.length >= 1 && t.includes(topic);
    });
  }

  /** 某当前理解的演变历史（沿 superseded_by 链回溯，最新在前，limit 条） */
  getHistoryFor(actorId: string, noteId: string, limit = 2): UnderstandingNote[] {    const out: UnderstandingNote[] = [];
    let cursor: string | null = noteId;
    for (let i = 0; i < limit; i++) {
      const row = this.db
        .prepare(
          `SELECT * FROM user_understanding
           WHERE actor_id = ? AND status = 'superseded' AND superseded_by = ?
           ORDER BY superseded_at DESC LIMIT 1`,
        )
        .get(actorId, cursor) as UnderstandingRow | undefined;
      if (!row) break;
      out.push(toNote(row));
      cursor = row.id;
    }
    return out;
  }

  /**
   * 「每个新理解 → 它取代的最新一条旧理解」映射（一次性查询）。
   * 与 `getHistoryFor(actorId, id, 1)` 等价，但把渲染期的 N 次查询压成 1 次。
   * superseded_at 降序，故首见即最新。
   */
  private latestSupersededBy(actorId: string): Map<string, UnderstandingNote> {
    const rows = this.db
      .prepare(
        `SELECT * FROM user_understanding
         WHERE actor_id = ? AND status = 'superseded' AND superseded_by IS NOT NULL
         ORDER BY superseded_at DESC`,
      )
      .all(actorId) as UnderstandingRow[];
    const map = new Map<string, UnderstandingNote>();
    for (const row of rows) {
      const successor = row.superseded_by!;
      if (!map.has(successor)) map.set(successor, toNote(row));
    }
    return map;
  }

  /**
   * 理解档案块渲染（注入侧直接使用；空返回 null 零注入）。
   * 按性质标注回应的指令写在块头；本轮提问命中的主题带寻址标记；
   * 有修订史的理解附「理解演变」（仅供追溯）。
   *
   * onlyMatched（2026-11-18 按需召回）：只渲染 groundedTopics 命中的条目。
   * 默认 false 保持旧的全量渲染（面板/测试）；主对话注入传 true——
   * 理解档案和结构化事实同口径：用户问什么才给什么，不全量摊在上下文里。
   */
  renderForPrompt(
    actorId: string,
    groundedTopics?: Set<string>,
    opts?: { onlyMatched?: boolean },
  ): string | null {
    let notes = this.getActiveUnderstandings(actorId);
    if (opts?.onlyMatched) {
      const wanted = new Set([...(groundedTopics ?? [])].map(normalizeTopic));
      notes = notes.filter((n) => wanted.has(normalizeTopic(n.topic)));
    }
    if (notes.length === 0) return null;
    // 一次拉齐本 actor 的「被取代」行，替代逐条 getHistoryFor 的 N+1 查询
    // （渲染最多 12 条，原实现就是 12 次独立 SQL）。
    const previousBySuccessor = this.latestSupersededBy(actorId);
    const lines = notes.slice(0, 12).map((n) => {
      const confirmedAt = n.lastConfirmedAt.slice(5, 10).replace("-", "/");
      const grounded = groundedTopics?.has(normalizeTopic(n.topic))
        ? " ← 本轮提问相关，基于此理解回答"
        : "";
      const history = previousBySuccessor.get(n.id);
      const historyLine =
        history
          ? `\n  理解演变：此前理解「${history.note}」（${history.lastConfirmedAt.slice(5, 10).replace("-", "/")}）`
          : "";
      return `- 关于「${n.topic}」：${n.note}（${confirmedAt} 确认）${grounded}${historyLine}`;
    });
    return [
      // 块头禁用「我」开头（人称视角根因修复 2026-10-11）：同 prompt 里
      // 用户档案块可能含第一人称用户原话，块头「我」=agent 会造成两套
      // 代词坐标系并存，模型转述时主语翻转（「你光知道我在兴义」实盘案例）
      "【Agent 对用户的理解】",
      "（以下是你在过往对话中对用户形成的理解记录，含语境与语气判断。被问及用户的",
      "偏好、关系等话题时，以本块为当前理解的依据，并按性质回应：玩笑/",
      "粉丝式称呼/比喻不要当作真实事实转述。「理解演变」仅供追溯，不代表现状。",
      "本块是背景理解，不是要朗读的清单：本轮只回答用户问到的那一项，",
      "其余理解记录哪怕相关也不要连带罗列。",
      "仅当用户最新消息明确表达新理解时以最新消息为准——此时系统会自动登记修订）",
      ...lines,
    ].join("\n");
  }

  /**
   * Memory Center 精确遗忘：按稳定 id 下线单条理解（含 pending），
   * 历史行保留可追溯（status=superseded, superseded_by='forget'）。
   */
  forgetById(actorId: string, id: string): boolean {
    const targetId = id?.trim();
    if (!actorId || !targetId) return false;
    const result = this.db
      .prepare(
        `UPDATE user_understanding
         SET status = 'superseded', superseded_at = ?, superseded_by = 'forget'
         WHERE actor_id = ? AND id = ? AND status IN ('active','pending')`,
      )
      .run(new Date().toISOString(), actorId, targetId);
    return result.changes > 0;
  }

  /** 关键词遗忘当前理解；历史保留，但不再参与注入。 */
  clearMatching(actorId: string, keyword: string): number {
    const actor = actorId?.trim();
    const kw = keyword?.trim().toLowerCase();
    if (!actor || !kw) return 0;
    const rows = this.db.prepare(
      `SELECT id, topic, note FROM user_understanding WHERE actor_id = ? AND status IN ('active','pending')`,
    ).all(actor) as Array<{ id: string; topic: string; note: string }>;
    const ids = rows.filter((r) => `${r.topic} ${r.note}`.toLowerCase().includes(kw)).map((r) => r.id);
    if (ids.length === 0) return 0;
    const now = new Date().toISOString();
    const update = this.db.prepare(
      `UPDATE user_understanding SET status = 'superseded', superseded_at = ?, superseded_by = 'forget' WHERE id = ?`,
    );
    this.db.transaction(() => {
      for (const id of ids) update.run(now, id);
    })();
    return ids.length;
  }

  /** actor 级清理（memory-clear-service 级联调用，隐私闭环） */
  forgetSources(actorId: string, sourceRefs: string[]): number {
    const refs = new Set(sourceRefs.filter((ref) => ref.trim()));
    if (!actorId.trim() || refs.size === 0) return 0;
    return this.db.transaction(() => {
      let deleted = 0;
      for (const row of this.db.prepare("SELECT * FROM user_understanding WHERE actor_id=?").all(actorId) as UnderstandingRow[]) {
        const detached = detachClaimSources(toNote(row), refs);
        if (!detached.affected) continue;
        if (detached.remove) {
          deleted += this.db.prepare("DELETE FROM user_understanding WHERE id=? AND actor_id=?").run(row.id, actorId).changes;
        } else {
          // The normalized note may carry an appended quotation of the original
          // source. Keep its independently supported meaning, not that quotation.
          this.db.prepare("UPDATE user_understanding SET source_ref=?,metadata_json=?,note=? WHERE id=? AND actor_id=?")
            .run(detached.sourceRef, JSON.stringify(detached.metadata), normalizeNoteForCompare(row.note), row.id, actorId);
        }
      }
      return deleted;
    })();
  }

  purgeActor(actorId: string): number {
    if (!actorId) return 0;
    return this.db
      .prepare(`DELETE FROM user_understanding WHERE actor_id = ?`)
      .run(actorId).changes;
  }

  /**
   * 理解变更溯源（用户可见的「你怎么知道我这个 / 什么时候改过」）。
   *
   * 返回被取代的旧理解，附上取代它的新理解正文与时间。这是理解档案
   * 「可解释」的唯一数据面：只有演变记录能回答「为什么现在是这样」。
   * limit 默认 20（面板展示用），上限 200 防全量拉取。
   */
  getChangeLog(
    actorId: string,
    opts?: { limit?: number; topic?: string },
  ): Array<{
    id: string;
    topic: string;
    note: string;
    kind: UnderstandingKind;
    supersededAt: string | null;
    supersededBy: string | null;
    /** 取代它的新理解正文；新理解已被再次取代或已删除时为 null */
    successorNote: string | null;
    sourceRef: string | null;
  }> {
    if (!actorId) return [];
    const limit = Math.max(1, Math.min(Math.floor(opts?.limit ?? 20), 200));
    const rows = this.db
      .prepare(
        `SELECT u.*, s.note AS successor_note
         FROM user_understanding u
         LEFT JOIN user_understanding s
           ON s.id = u.superseded_by AND s.actor_id = u.actor_id
         WHERE u.actor_id = ? AND u.status = 'superseded'
           AND (? = '' OR u.topic = ?)
         ORDER BY u.superseded_at DESC
         LIMIT ?`,
      )
      .all(actorId, opts?.topic ?? "", opts?.topic ?? "", limit) as Array<
      UnderstandingRow & { successor_note: string | null }
    >;
    return rows.map((row) => ({
      id: row.id,
      topic: row.topic,
      note: row.note,
      kind: normalizeUnderstandingKind(row.kind),
      supersededAt: row.superseded_at,
      supersededBy: row.superseded_by,
      successorNote: row.successor_note ?? null,
      sourceRef: row.source_ref,
    }));
  }

  /**
   * 状态计数（监控口径）。
   *
   * 2026-12-01 修正：原实现把 `superseded` 算成 `total - active`，于是 `pending`
   * （待用户确认）与 `reviewed`（已人工审阅）都被计成「已被新理解取代」——两个完全
   * 相反的语义。用它判断「理解是不是在反复改写」会得到虚高的结论。改为按状态分别
   * 计数，并额外给出 pending，供「待确认积压」观测。
   */
  stats(): {
    total: number;
    active: number;
    pending: number;
    reviewed: number;
    superseded: number;
  } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
                SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending,
                SUM(CASE WHEN status = 'reviewed' THEN 1 ELSE 0 END) AS reviewed,
                SUM(CASE WHEN status = 'superseded' THEN 1 ELSE 0 END) AS superseded
         FROM user_understanding`,
      )
      .get() as {
      total: number;
      active: number | null;
      pending: number | null;
      reviewed: number | null;
      superseded: number | null;
    };
    return {
      total: row.total,
      active: row.active ?? 0,
      pending: row.pending ?? 0,
      reviewed: row.reviewed ?? 0,
      superseded: row.superseded ?? 0,
    };
  }
}

export function createUserUnderstandingStoreIfEnabled(db?: SqliteDatabase): UserUnderstandingStore | null {
  if (!isUserUnderstandingEnabled()) return null;
  return new UserUnderstandingStore(db);
}
