/**
 * 统一可检索索引（recall-index，2026-12-31 夜）。
 *
 * 背景（上一轮遗留问题）：统一召回虽然只有一个入口，但内部仍同时查询多个独立存储
 * （STM 情景台账、chat-threads 历史、主库 SQLite、程序性记忆/记忆文档），各来源分数
 * 尺度不同、每次全量扫描、比较不可靠。本模块把它们投影成**同一个 SQLite 检索索引**：
 *  - 文档表 recall_docs：actor 隔离，含 doc_kind（episodic/history/fact/episode）、
 *    session_id、角色、正文、渲染行、时间与 payload；
 *  - 词法投影 recall_fts：FTS5（unicode61），按 CJK bigram + ASCII 词元索引；
 *  - 向量投影 recall_vectors：按模型命名空间缓存 embedding（可选通道；缺失时纯 BM25）；
 *  - 同步账本 recall_sync：每个来源（episodic:{session} / history / primary）的内容
 *    修订号，未变则跳过对账，变了才增量 upsert/删除过期文档。
 *
 * 检索：一次 FTS5 BM25 查询 +（有 query vector 时）一次向量余弦，两路按名次做加权
 * RRF 融合，输出统一字段与 0..1 相关度；再做概念扩展命中加权。调用方（unified-recall）
 * 只拿这一个结果池，不再分别扫多个存储，分数同尺度可比、去重按记录 id。
 *
 * 边界：主库事实/情景在索引里是**只读检索投影**（只投影 active/current 记录，过期/
 * 退役/墓碑不写入），权威仍在 memory-primary；主库内核（typed 候选 + 图谱多跳）继续
 * 独立运行，索引命中与内核命中去重合并。索引是读侧加速与统一排序层，不是第二份真相。
 *
 * 回滚：AGENT_RECALL_INDEX=0 关闭（unified-recall 回退旧多源收集路径）。
 */

import { createHash } from "node:crypto";
import { join } from "node:path";

import type { Database as SqliteDatabase } from "better-sqlite3";

import { getDataDir } from "../config/data-dir.js";
import { openSqlite } from "../storage/sqlite.js";
import {
  expandRecallQuery,
  matchedExpansionTerms,
  queryTokenCoverage,
} from "../agent/recall-query-expansion.js";
import { contentRevision } from "../agentic-memory/claim-metadata.js";
import { resolveEmbeddingModel } from "./openai-embedding-client.js";
import { listActorHistoryDocs, type HistoryDoc } from "./cross-session-history.js";
import { factText } from "../memory-primary/service.js";
import type { MemoryEpisode, MemoryFact } from "../memory-primary/types.js";
import type { EpisodicTurn } from "./short-term-memory-gateway.js";

export type RecallIndexDocKind = "episodic" | "history" | "fact" | "episode";

const ALL_KINDS: readonly RecallIndexDocKind[] = ["episodic", "history", "fact", "episode"];

/**
 * 索引词元格式版本：词元口径变化（如补单字）时必须递增，迫使旧索引整表重建
 * （同步账本 source 前缀 + 文档 text_hash 都带上版本号，旧文档会被重写并重建 FTS 行）。
 */
const INDEX_TOKEN_VERSION = "fts-v2";

export const RECALL_INDEX_DDL = `
CREATE TABLE IF NOT EXISTS recall_docs (
  actor_id TEXT NOT NULL,
  doc_kind TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  session_id TEXT,
  role TEXT,
  text TEXT NOT NULL,
  snippet TEXT NOT NULL,
  ts INTEGER,
  time_label TEXT,
  session_kind TEXT,
  payload_json TEXT,
  text_hash TEXT NOT NULL,
  fts_rowid INTEGER,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (actor_id, doc_kind, doc_id)
);
CREATE INDEX IF NOT EXISTS idx_recall_docs_actor_kind ON recall_docs(actor_id, doc_kind, session_id);
CREATE VIRTUAL TABLE IF NOT EXISTS recall_fts USING fts5(
  actor_id UNINDEXED,
  doc_kind UNINDEXED,
  doc_id UNINDEXED,
  tokens,
  tokenize='unicode61'
);
CREATE TABLE IF NOT EXISTS recall_vectors (
  actor_id TEXT NOT NULL,
  doc_kind TEXT NOT NULL,
  doc_id TEXT NOT NULL,
  model TEXT NOT NULL,
  dims INTEGER NOT NULL,
  vector BLOB NOT NULL,
  text_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (actor_id, doc_kind, doc_id, model)
);
CREATE TABLE IF NOT EXISTS recall_sync (
  actor_id TEXT NOT NULL,
  source TEXT NOT NULL,
  revision TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (actor_id, source)
);
`;

// ── 依赖视图（结构化类型，避免与网关/持久层/主库互相 import 成环） ─────────

export interface RecallIndexGatewayView {
  getEpisodicTurns?: (sessionId: string) => EpisodicTurn[];
}

export interface RecallIndexPersistenceView {
  getActorThreads?: (actorId: string) => Array<{
    sessionId: string;
    updatedAt?: number;
    messages: Array<{ role: string; content?: unknown }>;
  }>;
}

export interface RecallIndexPrimaryView {
  listFacts?: (actorId: string, opts?: { status?: string; limit?: number }) => MemoryFact[];
  listEpisodes?: (actorId: string, opts?: { includeExpired?: boolean }) => MemoryEpisode[];
}

export interface RecallIndexSyncInput {
  actorId: string;
  sessionId?: string;
  gateway?: RecallIndexGatewayView | null;
  persistence?: RecallIndexPersistenceView | null;
  primary?: RecallIndexPrimaryView | null;
  now?: number;
}

export interface RecallIndexSyncStats {
  skipped: boolean;
  episodic: number;
  history: number;
  fact: number;
  episode: number;
  durationMs: number;
}

export interface RecallIndexSearchQuery {
  actorId: string;
  /** 检索词（已去线索/填充词；用于覆盖率与原词权重） */
  query: string;
  /** 原查询 + 概念扩展词（仅影响 FTS 词元召回） */
  expandedQuery?: string;
  limit?: number;
  kinds?: readonly RecallIndexDocKind[];
  /** episodic 只取该会话 */
  includeSessionId?: string;
  /** history 排除该会话（当前会话） */
  excludeSessionId?: string;
  queryVector?: number[] | null;
  embeddingModel?: string;
  minVectorCos?: number;
  now?: number;
}

export interface RecallIndexHit {
  docKind: RecallIndexDocKind;
  docId: string;
  sessionId?: string;
  role?: "用户" | "助手";
  text: string;
  snippet: string;
  /** RRF 融合分（排序用） */
  score: number;
  /** 0..1 相关度（与统一召回门控同尺度） */
  relevance: number;
  bm25Rank: number;
  bm25Score: number;
  vectorCos?: number;
  matchedTerms: string[];
  coverage: number;
  ts?: number;
  timeLabel?: string;
  sessionKind?: string;
  payload?: Record<string, unknown>;
}

// ── 配置 / 单例 ────────────────────────────────────────────────────────────

function isTestProcess(): boolean {
  if (/^test/.test(process.env.npm_lifecycle_event ?? "")) return true;
  if (process.env.NODE_TEST_CONTEXT) return true;
  return process.execArgv.some((arg) => arg === "--test" || arg.startsWith("--test="));
}

/** 索引开关：显式 env 优先；测试进程默认关（避免共享 sqlite 文件互相干扰），生产默认开。 */
export function isRecallIndexEnabled(): boolean {
  const raw = process.env.AGENT_RECALL_INDEX?.trim().toLowerCase();
  if (raw === "0" || raw === "off" || raw === "false") return false;
  if (raw === "1" || raw === "on" || raw === "true") return true;
  return !isTestProcess();
}

export function recallIndexFilePath(): string {
  const raw = process.env.AGENT_RECALL_INDEX_FILE?.trim();
  return raw || join(getDataDir(), "recall-index.sqlite");
}

/** 索引实现的最小接口（测试可注入内存实现/替身）。 */
export interface RecallIndexLike {
  ensureSynced(input: RecallIndexSyncInput): RecallIndexSyncStats;
  search(query: RecallIndexSearchQuery): RecallIndexHit[];
  cacheVectors(
    actorId: string,
    entries: Array<{ docKind: RecallIndexDocKind; docId: string; vector: number[] }>,
    model: string,
  ): void;
}

let singleton: RecallIndex | null = null;

export function getRecallIndex(): RecallIndex {
  if (!singleton) singleton = new RecallIndex(recallIndexFilePath());
  return singleton;
}

/** 测试注入/清理（传 null 恢复懒加载单例）。 */
export function setRecallIndexForTest(index: RecallIndex | null): void {
  if (singleton && singleton !== index) {
    try {
      singleton.close();
    } catch {
      /* ignore */
    }
  }
  singleton = index;
}

export function resetRecallIndexForTest(): void {
  if (singleton) {
    try {
      singleton.close();
    } catch {
      /* ignore */
    }
  }
  singleton = null;
}

// ── 小工具 ──────────────────────────────────────────────────────────────────

function sha1(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

function normText(text: string): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function clip(text: string, max: number): string {
  const s = normText(text);
  return s.length <= max ? s : `${s.slice(0, max)}…`;
}

function formatWhen(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function encodeVector(vec: ArrayLike<number>): Buffer {
  const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

function decodeVector(blob: Buffer | Uint8Array): Float32Array {
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  const out = new Float32Array(Math.floor(buf.byteLength / 4));
  for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
  return out;
}

function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (!a?.length || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  if (na <= 0 || nb <= 0) return 0;
  return dot / Math.sqrt(na * nb);
}

function buildEpisodicSnippet(turn: EpisodicTurn): string {
  const user = clip(turn.user, 180);
  const assistant = clip(turn.assistant, 120);
  const header = `[epi#${turn.idx} · ${formatWhen(turn.ts)} · 会话片段]`;
  if (user && assistant) return `${header} 用户：${user} ｜ 助手：${assistant}`;
  return user ? `${header} 用户：${user}` : `${header} 助手：${assistant}`;
}

/**
 * 索引词元：CJK 单字 + 相邻 bigram（按汉字连续段切，遇标点/空白断开，与旧 Bm25LiteIndex 口径一致）
 * + 连续 ASCII 词元。单字用于保住「刚才那只猫」这类词面不连续的口语查询的候选召回；
 * 文档侧保留重复词元以提供 BM25 词频（tf），查询侧去重并限长。
 */
function indexTokens(text: string): string[] {
  const s = (text ?? "").toLowerCase();
  const out: string[] = [];
  for (const m of s.matchAll(/[a-z0-9_#@.]{2,}/g)) out.push(m[0]);
  for (const run of s.matchAll(/[\u4e00-\u9fff]+/g)) {
    const cjk = run[0]!;
    for (let i = 0; i < cjk.length; i++) {
      out.push(cjk[i]!);
      if (i + 1 < cjk.length) out.push(cjk.slice(i, i + 2));
    }
  }
  return out;
}

/** 文档侧词元（保留 tf；极端长文本截断防爆）。 */
function ftsDocTokens(text: string): string[] {
  const tokens = indexTokens(text);
  return tokens.length > 4000 ? tokens.slice(0, 4000) : tokens;
}

/** 查询侧词元（去重、限 48 个 OR 子句）。 */
function ftsQueryTokens(text: string): string[] {
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const raw of indexTokens(text)) {
    const t = raw.trim();
    if (!t || seen.has(t)) continue;
    seen.add(t);
    tokens.push(t);
    if (tokens.length >= 48) break;
  }
  return tokens;
}

function ftsMatchExpression(text: string): string {
  const tokens = ftsQueryTokens(text);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t.replace(/"/g, "")}"`).join(" OR ");
}

type DocDraft = {
  docKind: RecallIndexDocKind;
  docId: string;
  sessionId?: string;
  role?: string;
  text: string;
  snippet: string;
  ts?: number;
  timeLabel?: string;
  sessionKind?: string;
  payloadJson?: string;
};

// ── 索引实现 ────────────────────────────────────────────────────────────────

export class RecallIndex implements RecallIndexLike {
  readonly db: SqliteDatabase;
  readonly path: string;

  constructor(pathOrDb: string | SqliteDatabase) {
    if (typeof pathOrDb === "string") {
      this.path = pathOrDb;
      this.db = openSqlite(pathOrDb, { foreignKeys: false });
    } else {
      this.path = ":memory:";
      this.db = pathOrDb;
    }
    this.db.exec(RECALL_INDEX_DDL);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* ignore */
    }
  }

  // ── 同步 ──────────────────────────────────────────────────────────────────

  private getSyncRevision(actorId: string, source: string): string | null {
    try {
      const row = this.db
        .prepare(`SELECT revision FROM recall_sync WHERE actor_id = ? AND source = ?`)
        .get(actorId, source) as { revision?: string } | undefined;
      return row?.revision ?? null;
    } catch {
      return null;
    }
  }

  private setSyncRevision(actorId: string, source: string, revision: string, now: number): void {
    this.db
      .prepare(
        `INSERT INTO recall_sync(actor_id, source, revision, updated_at) VALUES(?,?,?,?)
         ON CONFLICT(actor_id, source) DO UPDATE SET revision = excluded.revision, updated_at = excluded.updated_at`,
      )
      .run(actorId, source, revision, now);
  }

  private upsertDoc(actorId: string, doc: DocDraft, now: number): boolean {
    const hash = sha1(`${INDEX_TOKEN_VERSION}\u0000${doc.text}\u0000${doc.snippet}`);
    const existing = this.db
      .prepare(
        `SELECT text_hash, fts_rowid FROM recall_docs WHERE actor_id = ? AND doc_kind = ? AND doc_id = ?`,
      )
      .get(actorId, doc.docKind, doc.docId) as { text_hash?: string; fts_rowid?: number | null } | undefined;
    if (existing && existing.text_hash === hash) return false;
    if (existing?.fts_rowid != null) {
      try {
        this.db.prepare(`DELETE FROM recall_fts WHERE rowid = ?`).run(existing.fts_rowid);
      } catch {
        /* ignore */
      }
    }
    let ftsRowid: number | null = null;
    const tokens = ftsDocTokens(doc.text);
    if (tokens.length > 0) {
      const info = this.db
        .prepare(`INSERT INTO recall_fts(actor_id, doc_kind, doc_id, tokens) VALUES(?,?,?,?)`)
        .run(actorId, doc.docKind, doc.docId, tokens.join(" "));
      ftsRowid = Number(info.lastInsertRowid);
    }
    this.db
      .prepare(
        `INSERT INTO recall_docs(actor_id, doc_kind, doc_id, session_id, role, text, snippet, ts, time_label, session_kind, payload_json, text_hash, fts_rowid, updated_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(actor_id, doc_kind, doc_id) DO UPDATE SET
           session_id = excluded.session_id, role = excluded.role, text = excluded.text, snippet = excluded.snippet,
           ts = excluded.ts, time_label = excluded.time_label, session_kind = excluded.session_kind,
           payload_json = excluded.payload_json, text_hash = excluded.text_hash, fts_rowid = excluded.fts_rowid,
           updated_at = excluded.updated_at`,
      )
      .run(
        actorId,
        doc.docKind,
        doc.docId,
        doc.sessionId ?? null,
        doc.role ?? null,
        doc.text,
        doc.snippet,
        doc.ts ?? null,
        doc.timeLabel ?? null,
        doc.sessionKind ?? null,
        doc.payloadJson ?? null,
        hash,
        ftsRowid,
        now,
      );
    // 文本变了，旧向量作废（下次检索按需重算）
    this.db
      .prepare(`DELETE FROM recall_vectors WHERE actor_id = ? AND doc_kind = ? AND doc_id = ?`)
      .run(actorId, doc.docKind, doc.docId);
    return true;
  }

  private deleteDocs(actorId: string, docKind: RecallIndexDocKind, keepIds?: ReadonlySet<string>, sessionId?: string): number {
    const rows = sessionId
      ? (this.db
          .prepare(
            `SELECT doc_id, fts_rowid FROM recall_docs WHERE actor_id = ? AND doc_kind = ? AND session_id = ?`,
          )
          .all(actorId, docKind, sessionId) as Array<{ doc_id: string; fts_rowid: number | null }>)
      : (this.db
          .prepare(`SELECT doc_id, fts_rowid FROM recall_docs WHERE actor_id = ? AND doc_kind = ?`)
          .all(actorId, docKind) as Array<{ doc_id: string; fts_rowid: number | null }>);
    let removed = 0;
    for (const row of rows) {
      if (keepIds && keepIds.has(row.doc_id)) continue;
      if (row.fts_rowid != null) {
        try {
          this.db.prepare(`DELETE FROM recall_fts WHERE rowid = ?`).run(row.fts_rowid);
        } catch {
          /* ignore */
        }
      }
      this.db
        .prepare(`DELETE FROM recall_docs WHERE actor_id = ? AND doc_kind = ? AND doc_id = ?`)
        .run(actorId, docKind, row.doc_id);
      this.db
        .prepare(`DELETE FROM recall_vectors WHERE actor_id = ? AND doc_kind = ? AND doc_id = ?`)
        .run(actorId, docKind, row.doc_id);
      removed += 1;
    }
    return removed;
  }

  /**
   * 增量对账：各来源内容修订号未变则跳过；变了才在事务里 upsert 新文档、删除过期文档。
   * 任何异常都被吞掉并返回 skipped（召回主链路 fail-open，回退旧收集路径）。
   */
  ensureSynced(input: RecallIndexSyncInput): RecallIndexSyncStats {
    const startedAt = Date.now();
    const stats: RecallIndexSyncStats = { skipped: true, episodic: 0, history: 0, fact: 0, episode: 0, durationMs: 0 };
    const actorId = input.actorId?.trim();
    if (!actorId) return stats;
    const now = input.now ?? Date.now();
    try {
      // 1) episodic（当前会话的保真轮次）
      if (input.gateway?.getEpisodicTurns && input.sessionId) {
        const turns = input.gateway.getEpisodicTurns(input.sessionId) ?? [];
        const source = `${INDEX_TOKEN_VERSION}:episodic:${input.sessionId}`;
        const revision = sha1(
          turns.map((t) => `${t.idx}:${t.ts}:${t.user.length}:${t.assistant.length}:${contentRevision(`${t.user}\n${t.assistant}`)}`).join("|"),
        );
        if (this.getSyncRevision(actorId, source) !== revision) {
          stats.skipped = false;
          const keep = new Set<string>();
          const tx = this.db.transaction(() => {
            for (const turn of turns) {
              const docId = `epi:${input.sessionId}:${turn.idx}`;
              keep.add(docId);
              const changed = this.upsertDoc(
                actorId,
                {
                  docKind: "episodic",
                  docId,
                  sessionId: input.sessionId,
                  role: "用户",
                  text: `${turn.user} ${turn.assistant}`.trim(),
                  snippet: buildEpisodicSnippet(turn),
                  ts: turn.ts,
                  timeLabel: formatWhen(turn.ts),
                  payloadJson: JSON.stringify({ turn }),
                },
                now,
              );
              if (changed) stats.episodic += 1;
            }
            this.deleteDocs(actorId, "episodic", keep, input.sessionId);
            this.setSyncRevision(actorId, source, revision, now);
          });
          tx();
        }
      }

      // 2) history（跨会话历史原话）
      if (input.persistence?.getActorThreads) {
        let threads: Array<{ sessionId: string; updatedAt?: number; messages: unknown[] }> = [];
        try {
          threads = (input.persistence.getActorThreads(actorId) ?? []) as typeof threads;
        } catch {
          threads = [];
        }
        const revision = sha1(
          threads
            .map((t) => `${t.sessionId}:${t.messages?.length ?? 0}:${t.updatedAt ?? 0}`)
            .sort()
            .join("|"),
        );
        if (this.getSyncRevision(actorId, `${INDEX_TOKEN_VERSION}:history`) !== revision) {
          stats.skipped = false;
          const docs: HistoryDoc[] = listActorHistoryDocs(input.persistence as never, actorId);
          const keep = new Set<string>();
          const tx = this.db.transaction(() => {
            for (const doc of docs) {
              const docId = `hist:${doc.sessionId}:${doc.messageIndex}`;
              keep.add(docId);
              const sessionTag = `[跨会话 · ${doc.time} · ${doc.sessionKind}]`;
              const changed = this.upsertDoc(
                actorId,
                {
                  docKind: "history",
                  docId,
                  sessionId: doc.sessionId,
                  role: doc.role,
                  text: doc.text,
                  snippet: `${sessionTag} ${doc.role}：${clip(doc.text, 160)}`,
                  ts: doc.ts,
                  timeLabel: doc.time,
                  sessionKind: doc.sessionKind,
                  payloadJson: JSON.stringify({
                    sessionId: doc.sessionId,
                    sessionKind: doc.sessionKind,
                    time: doc.time,
                    timeSource: doc.timeSource,
                    role: doc.role,
                  }),
                },
                now,
              );
              if (changed) stats.history += 1;
            }
            this.deleteDocs(actorId, "history", keep);
            this.setSyncRevision(actorId, `${INDEX_TOKEN_VERSION}:history`, revision, now);
          });
          tx();
        }
      }

      // 3) primary 只读投影（active facts + 未过期 episodes；权威仍在主库）
      if (input.primary?.listFacts || input.primary?.listEpisodes) {
        let facts: MemoryFact[] = [];
        let episodes: MemoryEpisode[] = [];
        try {
          facts = input.primary.listFacts?.(actorId, { status: "active", limit: 1000 }) ?? [];
        } catch {
          facts = [];
        }
        try {
          episodes = input.primary.listEpisodes?.(actorId, { includeExpired: false }) ?? [];
        } catch {
          episodes = [];
        }
        const revision = sha1(
          `${facts.map((f) => `${f.id}:${f.updatedAt}:${f.predicate}:${f.value}`).join("|")}#${episodes
            .map((e) => `${e.id}:${e.updatedAt}:${e.summary}`)
            .join("|")}`,
        );
        if (this.getSyncRevision(actorId, `${INDEX_TOKEN_VERSION}:primary`) !== revision) {
          stats.skipped = false;
          const keepFacts = new Set<string>();
          const keepEpisodes = new Set<string>();
          const tx = this.db.transaction(() => {
            for (const f of facts) {
              if (f.status !== "active") continue;
              const docId = `fact:${f.id}`;
              keepFacts.add(docId);
              const body = factText(f);
              const ts = Date.parse(f.updatedAt || f.observedAt || "") || undefined;
              const changed = this.upsertDoc(
                actorId,
                {
                  docKind: "fact",
                  docId,
                  text: body,
                  snippet: body,
                  ts,
                  timeLabel: ts ? formatWhen(ts) : undefined,
                  payloadJson: JSON.stringify({ factId: f.id }),
                },
                now,
              );
              if (changed) stats.fact += 1;
            }
            for (const e of episodes) {
              if (e.status !== "active") continue;
              const docId = `episode:${e.id}`;
              keepEpisodes.add(docId);
              const ts = Date.parse(e.occurredAt || e.updatedAt || "") || undefined;
              const changed = this.upsertDoc(
                actorId,
                {
                  docKind: "episode",
                  docId,
                  text: e.summary,
                  snippet: `（${e.occurredAt.slice(0, 10)}）${e.summary}`,
                  ts,
                  timeLabel: ts ? formatWhen(ts) : undefined,
                  payloadJson: JSON.stringify({ episodeId: e.id }),
                },
                now,
              );
              if (changed) stats.episode += 1;
            }
            this.deleteDocs(actorId, "fact", keepFacts);
            this.deleteDocs(actorId, "episode", keepEpisodes);
            this.setSyncRevision(actorId, `${INDEX_TOKEN_VERSION}:primary`, revision, now);
          });
          tx();
        }
      }
    } catch {
      // fail-open：索引同步失败不阻塞召回（调用方回退旧收集路径）
      stats.skipped = true;
    }
    stats.durationMs = Date.now() - startedAt;
    return stats;
  }

  // ── 向量缓存 ──────────────────────────────────────────────────────────────

  cacheVectors(
    actorId: string,
    entries: Array<{ docKind: RecallIndexDocKind; docId: string; vector: number[] }>,
    model: string,
  ): void {
    if (!actorId || entries.length === 0) return;
    try {
      const now = Date.now();
      const getHash = this.db.prepare(
        `SELECT text_hash FROM recall_docs WHERE actor_id = ? AND doc_kind = ? AND doc_id = ?`,
      );
      const upsert = this.db.prepare(
        `INSERT INTO recall_vectors(actor_id, doc_kind, doc_id, model, dims, vector, text_hash, updated_at)
         VALUES(?,?,?,?,?,?,?,?)
         ON CONFLICT(actor_id, doc_kind, doc_id, model) DO UPDATE SET
           dims = excluded.dims, vector = excluded.vector, text_hash = excluded.text_hash, updated_at = excluded.updated_at`,
      );
      const tx = this.db.transaction(() => {
        for (const e of entries) {
          if (!e.vector?.length) continue;
          const row = getHash.get(actorId, e.docKind, e.docId) as { text_hash?: string } | undefined;
          if (!row) continue;
          // cacheVectors 只在 actor 已知的上下文中由调用方传入；这里用 doc 行自身 actor
          upsert.run(actorId, e.docKind, e.docId, model, e.vector.length, encodeVector(e.vector), row.text_hash ?? "", now);
        }
      });
      tx();
    } catch {
      /* 向量缓存失败不影响检索 */
    }
  }

  // ── 检索 ──────────────────────────────────────────────────────────────────

  search(q: RecallIndexSearchQuery): RecallIndexHit[] {
    const actorId = q.actorId?.trim();
    const query = normText(q.query);
    if (!actorId || !query) return [];
    const kinds = (q.kinds && q.kinds.length > 0 ? q.kinds : ALL_KINDS).filter((k) => ALL_KINDS.includes(k));
    const limit = Math.max(1, Math.min(60, q.limit ?? 20));
    const expansion = expandRecallQuery(query);
    const matchExpr = ftsMatchExpression(q.expandedQuery ?? expansion.expanded ?? query);
    const byKey = new Map<string, { hit: RecallIndexHit; rrf: number }>();

    // ── 通道一：FTS5 BM25 ──
    if (matchExpr) {
      const conds: string[] = [];
      const params: string[] = [];
      for (const kind of kinds) {
        if (kind === "episodic") {
          if (q.includeSessionId) {
            conds.push(`(recall_fts.doc_kind = 'episodic' AND d.session_id = ?)`);
            params.push(q.includeSessionId);
          } else {
            conds.push(`recall_fts.doc_kind = 'episodic'`);
          }
        } else if (kind === "history") {
          if (q.excludeSessionId) {
            conds.push(`(recall_fts.doc_kind = 'history' AND d.session_id IS NOT NULL AND d.session_id != ?)`);
            params.push(q.excludeSessionId);
          } else {
            conds.push(`recall_fts.doc_kind = 'history'`);
          }
        } else {
          conds.push(`recall_fts.doc_kind = '${kind}'`);
        }
      }
      if (conds.length === 0) return [];
      const sql = `
        SELECT d.doc_kind, d.doc_id, d.session_id, d.role, d.text, d.snippet, d.ts, d.time_label, d.session_kind, d.payload_json,
               bm25(recall_fts) AS bm_score
        FROM recall_fts
        JOIN recall_docs d
          ON d.actor_id = recall_fts.actor_id AND d.doc_kind = recall_fts.doc_kind AND d.doc_id = recall_fts.doc_id
        WHERE recall_fts MATCH ? AND recall_fts.actor_id = ? AND (${conds.join(" OR ")})
        ORDER BY bm_score ASC
        LIMIT ?`;
      let rows: Array<Record<string, unknown>> = [];
      try {
        rows = this.db.prepare(sql).all(matchExpr, actorId, ...params, Math.max(limit * 4, 40)) as Array<Record<string, unknown>>;
      } catch {
        rows = [];
      }
      let rank = 0;
      for (const row of rows) {
        rank += 1;
        const docKind = String(row.doc_kind) as RecallIndexDocKind;
        const docId = String(row.doc_id);
        const text = String(row.text ?? "");
        const snippet = String(row.snippet ?? text);
        const bmScore = Number(row.bm_score ?? 0);
        const bmNorm = -bmScore > 0 ? -bmScore / (-bmScore + 8) : 0;
        const coverage = queryTokenCoverage(query, `${text}\n${snippet}`);
        const matched = matchedExpansionTerms(expansion.addedTerms, `${text}\n${snippet}`);
        const conceptRelevance =
          matched.length > 0 ? Math.min(0.86, 0.56 + 0.07 * matched.length + 0.04 * coverage) : 0;
        const lexicalRelevance = Math.max(bmNorm, coverage * 0.85, conceptRelevance);
        const hit: RecallIndexHit = {
          docKind,
          docId,
          ...(row.session_id != null ? { sessionId: String(row.session_id) } : {}),
          ...(row.role === "用户" || row.role === "助手" ? { role: row.role } : {}),
          text,
          snippet,
          score: 0,
          relevance: Math.min(0.95, lexicalRelevance),
          bm25Rank: rank,
          bm25Score: bmScore,
          matchedTerms: matched,
          coverage,
          ...(row.ts != null ? { ts: Number(row.ts) } : {}),
          ...(row.time_label != null ? { timeLabel: String(row.time_label) } : {}),
          ...(row.session_kind != null ? { sessionKind: String(row.session_kind) } : {}),
          ...(typeof row.payload_json === "string" && row.payload_json
            ? { payload: safeJson(row.payload_json) }
            : {}),
        };
        const rrf = 1 / (60 + rank);
        byKey.set(`${docKind}:${docId}`, { hit, rrf });
      }
    }

    // ── 通道二：向量（可选；只用已缓存的文档向量，缺失不阻塞） ──
    const queryVector = q.queryVector ?? null;
    if (queryVector?.length) {
      const model = q.embeddingModel ?? resolveEmbeddingModel();
      let vecRows: Array<{ doc_kind: string; doc_id: string; vector: Buffer | Uint8Array }> = [];
      try {
        vecRows = this.db
          .prepare(`SELECT doc_kind, doc_id, vector FROM recall_vectors WHERE actor_id = ? AND model = ?`)
          .all(actorId, model) as typeof vecRows;
      } catch {
        vecRows = [];
      }
      const scored: Array<{ docKind: RecallIndexDocKind; docId: string; cos: number }> = [];
      for (const v of vecRows) {
        const docKind = String(v.doc_kind) as RecallIndexDocKind;
        if (!kinds.includes(docKind)) continue;
        const cos = cosine(queryVector, decodeVector(v.vector));
        if (!Number.isFinite(cos) || cos < (q.minVectorCos ?? 0.45)) continue;
        scored.push({ docKind, docId: String(v.doc_id), cos });
      }
      scored.sort((a, b) => b.cos - a.cos);
      const top = scored.slice(0, Math.max(limit * 2, 30));
      const getDoc = this.db.prepare(
        `SELECT doc_kind, doc_id, session_id, role, text, snippet, ts, time_label, session_kind, payload_json
         FROM recall_docs WHERE actor_id = ? AND doc_kind = ? AND doc_id = ?`,
      );
      for (let i = 0; i < top.length; i++) {
        const item = top[i]!;
        const key = `${item.docKind}:${item.docId}`;
        const existing = byKey.get(key);
        if (!existing) {
          const row = getDoc.get(actorId, item.docKind, item.docId) as Record<string, unknown> | undefined;
          if (!row) continue;
          if (item.docKind === "episodic" && q.includeSessionId && row.session_id !== q.includeSessionId) continue;
          if (item.docKind === "history" && q.excludeSessionId && row.session_id === q.excludeSessionId) continue;
          const text = String(row.text ?? "");
          const snippet = String(row.snippet ?? text);
          const coverage = queryTokenCoverage(query, `${text}\n${snippet}`);
          const matched = matchedExpansionTerms(expansion.addedTerms, `${text}\n${snippet}`);
          const hit: RecallIndexHit = {
            docKind: item.docKind,
            docId: item.docId,
            ...(row.session_id != null ? { sessionId: String(row.session_id) } : {}),
            ...(row.role === "用户" || row.role === "助手" ? { role: row.role } : {}),
            text,
            snippet,
            score: 0,
            relevance: 0,
            bm25Rank: 0,
            bm25Score: 0,
            vectorCos: item.cos,
            matchedTerms: matched,
            coverage,
            ...(row.ts != null ? { ts: Number(row.ts) } : {}),
            ...(row.time_label != null ? { timeLabel: String(row.time_label) } : {}),
            ...(row.session_kind != null ? { sessionKind: String(row.session_kind) } : {}),
            ...(typeof row.payload_json === "string" && row.payload_json
              ? { payload: safeJson(row.payload_json) }
              : {}),
          };
          const rrf = 1.2 / (60 + i + 1);
          const vecRelevance = Math.min(0.93, Math.max(0.3, 0.3 + 0.65 * item.cos));
          hit.relevance = Math.min(0.95, Math.max(hit.relevance, vecRelevance));
          byKey.set(key, { hit, rrf });
        } else {
          existing.rrf += 1.2 / (60 + i + 1);
          existing.hit.vectorCos = item.cos;
          const vecRelevance = Math.min(0.93, Math.max(0.3, 0.3 + 0.65 * item.cos));
          existing.hit.relevance = Math.min(0.95, Math.max(existing.hit.relevance, vecRelevance));
        }
      }
    }

    return [...byKey.values()]
      .map((x) => ({ ...x.hit, score: Number(x.rrf.toFixed(6)) }))
      .sort((a, b) => b.score - a.score || b.relevance - a.relevance || (b.ts ?? 0) - (a.ts ?? 0))
      .slice(0, limit);
  }
}

function safeJson(raw: string): Record<string, unknown> | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}
