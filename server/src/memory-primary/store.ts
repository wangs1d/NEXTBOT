/**
 * 独立记忆主库存储层（SQLite / better-sqlite3）。
 *
 * 只做 SQL 与行↔对象映射，不写业务判断（业务在 service.ts）。
 * 所有方法都要求传入 actorId，且 SQL 必须带 `actor_id = ?`——用户隔离在存储层
 * 就不可旁路。索引（FTS/向量）只是按 owner_id 关联的投影，查询永远 JOIN 主表。
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import type { Database as SqliteDatabase } from "better-sqlite3";

import { openSqlite } from "../storage/sqlite.js";
import { tokenize } from "../services/memory-record-utils.js";
import { MEMORY_PRIMARY_DDL, MEMORY_PRIMARY_SCHEMA_VERSION } from "./schema.js";
import type {
  FactEvidence,
  FactStatus,
  MemoryEpisode,
  MemoryFact,
  MemoryPrimaryStats,
  MemoryRelation,
  MemoryProcedure,
  MemorySourceEvent,
  SpeakerRole,
  EpisodeStatus,
} from "./types.js";

function nowIso(): string {
  return new Date().toISOString();
}

function parseJson<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function encodeVector(vec: number[] | Float32Array): Buffer {
  const f32 = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

export function decodeVector(blob: Buffer | Uint8Array): Float32Array {
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  const out = new Float32Array(Math.floor(buf.byteLength / 4));
  for (let i = 0; i < out.length; i++) out[i] = buf.readFloatLE(i * 4);
  return out;
}

function asStringArray(raw: unknown): string[] {
  const arr = parseJson<unknown>(raw, []);
  return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string") : [];
}

/** 分词（与 FTS 写入/查询共用）：中文 bigram + 英文词，去重并转小写。 */
export function ftsTokens(text: string): string[] {
  return [...new Set(tokenize(text).map((t) => t.toLowerCase()).filter((t) => t.length > 0))];
}

export function ftsMatchExpression(tokens: string[], op: "AND" | "OR" = "OR"): string {
  return tokens
    .map((t) => `"${t.replace(/"/g, "")}"`)
    .filter((t) => t.length >= 2)
    .join(` ${op} `);
}

export class MemoryPrimaryStore {
  readonly db: SqliteDatabase;
  readonly path: string;

  constructor(pathOrDb: string | SqliteDatabase) {
    if (typeof pathOrDb === "string") {
      mkdirSync(dirname(pathOrDb), { recursive: true });
      this.path = pathOrDb;
      this.db = openSqlite(pathOrDb, { foreignKeys: false });
    } else {
      this.path = ":memory:";
      this.db = pathOrDb;
    }
    this.db.exec(MEMORY_PRIMARY_DDL);
    this.db
      .prepare(`INSERT INTO memory_meta(key, value) VALUES('schema_version', ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(String(MEMORY_PRIMARY_SCHEMA_VERSION));
  }

  getMeta(key: string): string | null {
    try {
      const row = this.db.prepare(`SELECT value FROM memory_meta WHERE key = ?`).get(key) as { value?: unknown } | undefined;
      return row?.value != null ? String(row.value) : null;
    } catch {
      return null;
    }
  }

  setMeta(key: string, value: string): void {
    this.db
      .prepare(`INSERT INTO memory_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
      .run(key, value);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* already closed */
    }
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  // ───────────────────────── L0 来源事件 ─────────────────────────

  insertEvent(row: MemorySourceEvent): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO memory_source_events
          (id, actor_id, session_id, channel, speaker_role, message_kind, text, event_time, observed_at, content_hash, expires_at, created_at)
         VALUES (@id, @actorId, @sessionId, @channel, @speakerRole, @messageKind, @text, @eventTime, @observedAt, @contentHash, @expiresAt, @createdAt)`,
      )
      .run(row as any);
  }

  getEvent(actorId: string, eventId: string): MemorySourceEvent | null {
    const r = this.db
      .prepare(`SELECT * FROM memory_source_events WHERE actor_id = ? AND id = ?`)
      .get(actorId, eventId) as Record<string, unknown> | undefined;
    return r ? this.mapEvent(r) : null;
  }

  listEvents(actorId: string, limit = 100): MemorySourceEvent[] {
    const rows = this.db
      .prepare(`SELECT * FROM memory_source_events WHERE actor_id = ? ORDER BY event_time DESC LIMIT ?`)
      .all(actorId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEvent(r));
  }

  deleteExpiredEvents(now: string, actorId: string): number {
    // 被 L1 证据或 active 事实溯源引用的 L0 不因 TTL 物理删除，避免悬空证据；按 actor 隔离清理。
    const info = this.db
      .prepare(`
        DELETE FROM memory_source_events
        WHERE actor_id = ? AND expires_at IS NOT NULL AND expires_at <= ?
          AND NOT EXISTS (SELECT 1 FROM memory_fact_evidence ev WHERE ev.event_id = memory_source_events.id AND ev.actor_id = memory_source_events.actor_id)
          AND NOT EXISTS (SELECT 1 FROM memory_facts mf WHERE mf.source_event_id = memory_source_events.id AND mf.actor_id = memory_source_events.actor_id AND mf.status = 'active')
      `)
      .run(actorId, now);
    return info.changes;
  }

  private mapEvent(r: Record<string, unknown>): MemorySourceEvent {
    return {
      id: String(r.id),
      actorId: String(r.actor_id),
      sessionId: (r.session_id as string | null) ?? null,
      channel: String(r.channel),
      speakerRole: String(r.speaker_role) as SpeakerRole,
      messageKind: String(r.message_kind) as MemorySourceEvent["messageKind"],
      text: String(r.text),
      eventTime: String(r.event_time),
      observedAt: String(r.observed_at),
      contentHash: String(r.content_hash),
      expiresAt: (r.expires_at as string | null) ?? null,
      createdAt: String(r.created_at),
    };
  }

  // ───────────────────────── L1 事实 ─────────────────────────

  insertFact(row: Record<string, unknown>): void {
    this.db
      .prepare(
        `INSERT INTO memory_facts
          (id, actor_id, entity, predicate, value, value_key, polarity, category, value_arity, temporal, status,
           valid_from, valid_to, observed_at, confidence, epistemic, usage_policy, pinned,
           supersedes_id, superseded_by, superseded_at, source_event_id, source_ref, metadata_json, created_at, updated_at)
         VALUES
          (@id, @actorId, @entity, @predicate, @value, @valueKey, @polarity, @category, @valueArity, @temporal, @status,
           @validFrom, @validTo, @observedAt, @confidence, @epistemic, @usagePolicy, @pinned,
           @supersedesId, @supersededBy, @supersededAt, @sourceEventId, @sourceRef, @metadataJson, @createdAt, @updatedAt)`,
      )
      .run(row as any);
  }

  getFact(actorId: string, id: string): MemoryFact | null {
    const r = this.db
      .prepare(`SELECT * FROM memory_facts WHERE actor_id = ? AND id = ?`)
      .get(actorId, id) as Record<string, unknown> | undefined;
    return r ? this.mapFact(r) : null;
  }

  findFacts(
    actorId: string,
    filter: {
      entity?: string;
      predicate?: string;
      status?: FactStatus | FactStatus[];
      temporal?: string;
      valueKey?: string;
      polarity?: string;
      valueArity?: string;
      limit?: number;
    },
  ): MemoryFact[] {
    const where: string[] = ["actor_id = ?"];
    const args: unknown[] = [actorId];
    if (filter.entity) {
      where.push("entity = ?");
      args.push(filter.entity);
    }
    if (filter.predicate) {
      where.push("predicate = ?");
      args.push(filter.predicate);
    }
    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      where.push(`status IN (${statuses.map(() => "?").join(",")})`);
      args.push(...statuses);
    }
    if (filter.temporal) {
      where.push("temporal = ?");
      args.push(filter.temporal);
    }
    if (filter.valueKey) {
      where.push("value_key = ?");
      args.push(filter.valueKey);
    }
    if (filter.polarity) {
      where.push("polarity = ?");
      args.push(filter.polarity);
    }
    if (filter.valueArity) {
      where.push("value_arity = ?");
      args.push(filter.valueArity);
    }
    const limit = Math.max(1, Math.min(1000, filter.limit ?? 200));
    const rows = this.db
      .prepare(`SELECT * FROM memory_facts WHERE ${where.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`)
      .all(...(args as any[]), limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapFact(r));
  }

  /**
   * 读侧召回池：只返回 active 事实（默认），可选 asOf 历史回溯。
   * asOf：valid_from <= asOf 且 (valid_to IS NULL OR valid_to > asOf)，并包含该时间点
   * 后来被 supersede 的历史行（其 valid_to 即失效时刻）。
   */
  listRecallFacts(
    actorId: string,
    opts: { asOf?: string; txAt?: string; includeHistory?: boolean; limit?: number } = {},
  ): MemoryFact[] {
    const limit = Math.max(1, Math.min(5000, opts.limit ?? 1000));
    if (opts.asOf) {
      // 双时态：现实有效时间 T 用 valid_from/valid_to；系统事务时间 T'（created_at/superseded_at）
      // 仅在显式传 txAt（查「当时系统知道什么」）时约束，避免普通历史查询丢掉后来被 supersede 的版本。
      if (opts.txAt) {
        const rows = this.db
          .prepare(
            `SELECT * FROM memory_facts
             WHERE actor_id = ?
               AND status IN ('active','superseded')
               AND (valid_from IS NULL OR valid_from <= ?)
               AND (valid_to IS NULL OR valid_to > ?)
               AND created_at <= ?
               AND (superseded_at IS NULL OR superseded_at > ?)
             ORDER BY updated_at DESC LIMIT ?`,
          )
          .all(actorId, opts.asOf, opts.asOf, opts.txAt, opts.txAt, limit) as Array<Record<string, unknown>>;
        return rows.map((r) => this.mapFact(r));
      }
      const rows = this.db
        .prepare(
          `SELECT * FROM memory_facts
           WHERE actor_id = ?
             AND status IN ('active','superseded')
             AND (valid_from IS NULL OR valid_from <= ?)
             AND (valid_to IS NULL OR valid_to > ?)
               AND NOT (temporal = 'past' AND valid_from IS NULL AND valid_to IS NULL)
           ORDER BY updated_at DESC LIMIT ?`,
        )
        .all(actorId, opts.asOf, opts.asOf, limit) as Array<Record<string, unknown>>;
      return rows.map((r) => this.mapFact(r));
    }
    const statuses = opts.includeHistory ? "('active','superseded')" : "('active')";
    const rows = this.db
      .prepare(`SELECT * FROM memory_facts WHERE actor_id = ? AND status IN ${statuses} ORDER BY updated_at DESC LIMIT ?`)
      .all(actorId, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapFact(r));
  }

  updateFact(actorId: string, id: string, patch: Record<string, unknown>): void {
    const cols = Object.keys(patch);
    if (cols.length === 0) return;
    const sets = cols.map((c) => `${c} = ?`).join(", ");
    const args = cols.map((c) => patch[c]);
    this.db
      .prepare(`UPDATE memory_facts SET ${sets} WHERE actor_id = ? AND id = ?`)
      .run(...(args as any[]), actorId, id);
  }

  forgetFactsByPredicate(actorId: string, predicate: string): MemoryFact[] {
    const rows = this.findFacts(actorId, { predicate, status: "active" });
    for (const f of rows) {
      this.updateFact(actorId, f.id, { status: "forgotten", superseded_at: nowIso(), valid_to: nowIso(), updated_at: nowIso() });
    }
    return rows;
  }

  /** 按来源引用定位事实（来源失效/遗忘闭合用）：跨状态返回，避免残留旧值。 */
  listFactsBySourceRef(actorId: string, sourceRef: string): MemoryFact[] {
    const rows = this.db
      .prepare(`SELECT * FROM memory_facts WHERE actor_id = ? AND source_ref = ? ORDER BY updated_at DESC`)
      .all(actorId, sourceRef) as Record<string, unknown>[];
    return rows.map((r) => this.mapFact(r));
  }

  forgetAllFacts(actorId: string): number {
    const info = this.db
      .prepare(`UPDATE memory_facts SET status = 'forgotten', updated_at = ? WHERE actor_id = ? AND status != 'forgotten'`)
      .run(nowIso(), actorId);
    return info.changes;
  }

  countFactsByStatus(actorId?: string): Record<string, number> {
    const rows = actorId
      ? (this.db
          .prepare(`SELECT status, COUNT(*) AS n FROM memory_facts WHERE actor_id = ? GROUP BY status`)
          .all(actorId) as Array<{ status: string; n: number }>)
      : (this.db.prepare(`SELECT status, COUNT(*) AS n FROM memory_facts GROUP BY status`).all() as Array<{
          status: string;
          n: number;
        }>);
    const out: Record<string, number> = {};
    for (const r of rows) out[r.status] = r.n;
    return out;
  }

  private mapFact(r: Record<string, unknown>): MemoryFact {
    return {
      id: String(r.id),
      actorId: String(r.actor_id),
      entity: String(r.entity),
      predicate: String(r.predicate),
      value: String(r.value),
      valueKey: String(r.value_key),
      polarity: String(r.polarity) as MemoryFact["polarity"],
      category: (r.category as string | null) ?? null,
      valueArity: String(r.value_arity) as MemoryFact["valueArity"],
      temporal: String(r.temporal) as MemoryFact["temporal"],
      status: String(r.status) as FactStatus,
      validFrom: (r.valid_from as string | null) ?? null,
      validTo: (r.valid_to as string | null) ?? null,
      observedAt: String(r.observed_at),
      confidence: Number(r.confidence ?? 0.9),
      epistemic: String(r.epistemic) as MemoryFact["epistemic"],
      usagePolicy: String(r.usage_policy) as MemoryFact["usagePolicy"],
      pinned: Boolean(Number(r.pinned ?? 0)),
      supersedesId: (r.supersedes_id as string | null) ?? null,
      supersededBy: (r.superseded_by as string | null) ?? null,
      supersededAt: (r.superseded_at as string | null) ?? null,
      sourceEventId: (r.source_event_id as string | null) ?? null,
      sourceRef: (r.source_ref as string | null) ?? null,
      metadata: parseJson<Record<string, unknown> | null>(r.metadata_json, null),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  // ───────────────────────── 证据 ─────────────────────────

  insertEvidence(e: FactEvidence): void {
    this.db
      .prepare(
        `INSERT INTO memory_fact_evidence
          (id, actor_id, fact_id, event_id, quote, quote_start, quote_end, source_role, observed_at, created_at)
         VALUES (@id, @actorId, @factId, @eventId, @quote, @quoteStart, @quoteEnd, @sourceRole, @observedAt, @createdAt)`,
      )
      .run({
        id: e.id,
        actorId: e.actorId,
        factId: e.factId,
        eventId: e.eventId ?? null,
        quote: e.quote,
        quoteStart: e.quoteStart ?? null,
        quoteEnd: e.quoteEnd ?? null,
        sourceRole: e.sourceRole,
        observedAt: e.observedAt,
        createdAt: e.createdAt ?? nowIso(),
      } as any);
  }

  listEvidence(actorId: string, factId: string): FactEvidence[] {
    const rows = this.db
      .prepare(`SELECT * FROM memory_fact_evidence WHERE actor_id = ? AND fact_id = ? ORDER BY created_at ASC`)
      .all(actorId, factId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      actorId: String(r.actor_id),
      factId: String(r.fact_id),
      eventId: (r.event_id as string | null) ?? null,
      quote: String(r.quote),
      quoteStart: r.quote_start === null || r.quote_start === undefined ? null : Number(r.quote_start),
      quoteEnd: r.quote_end === null || r.quote_end === undefined ? null : Number(r.quote_end),
      sourceRole: String(r.source_role),
      observedAt: String(r.observed_at),
      createdAt: String(r.created_at),
    }));
  }

  deleteEvidence(actorId: string, factId: string): void {
    this.db.prepare(`DELETE FROM memory_fact_evidence WHERE actor_id = ? AND fact_id = ?`).run(actorId, factId);
  }

  // ───────────────────────── L2 情景 ─────────────────────────

  insertEpisode(row: Record<string, unknown>): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO memory_episodes
          (id, actor_id, occurred_at, summary, participants_json, topics_json, salience, permanent, expires_at,
           status, consolidated_into, source_event_ids_json, metadata_json, created_at, updated_at)
         VALUES
          (@id, @actorId, @occurredAt, @summary, @participantsJson, @topicsJson, @salience, @permanent, @expiresAt,
           @status, @consolidatedInto, @sourceEventIdsJson, @metadataJson, @createdAt, @updatedAt)`,
      )
      .run(row as any);
  }

  getEpisode(actorId: string, id: string): MemoryEpisode | null {
    const r = this.db
      .prepare(`SELECT * FROM memory_episodes WHERE actor_id = ? AND id = ?`)
      .get(actorId, id) as Record<string, unknown> | undefined;
    return r ? this.mapEpisode(r) : null;
  }

  listEpisodes(
    actorId: string,
    opts: { now?: string; includeExpired?: boolean; includeForgotten?: boolean; limit?: number } = {},
  ): MemoryEpisode[] {
    const where = ["actor_id = ?"];
    const args: unknown[] = [actorId];
    if (!opts.includeForgotten) where.push("status = 'active'");
    if (!opts.includeExpired) {
      where.push("(expires_at IS NULL OR expires_at > ?)");
      args.push(opts.now ?? nowIso());
    }
    const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
    const rows = this.db
      .prepare(`SELECT * FROM memory_episodes WHERE ${where.join(" AND ")} ORDER BY occurred_at DESC LIMIT ?`)
      .all(...(args as any[]), limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapEpisode(r));
  }

  updateEpisode(actorId: string, id: string, patch: Record<string, unknown>): void {
    const cols = Object.keys(patch);
    if (cols.length === 0) return;
    const sets = cols.map((c) => `${c} = ?`).join(", ");
    const args = cols.map((c) => patch[c]);
    this.db.prepare(`UPDATE memory_episodes SET ${sets} WHERE actor_id = ? AND id = ?`).run(...(args as any[]), actorId, id);
  }

  forgetAllEpisodes(actorId: string): number {
    const info = this.db
      .prepare(`UPDATE memory_episodes SET status = 'forgotten', updated_at = ? WHERE actor_id = ? AND status != 'forgotten'`)
      .run(nowIso(), actorId);
    return info.changes;
  }

  private mapEpisode(r: Record<string, unknown>): MemoryEpisode {
    return {
      id: String(r.id),
      actorId: String(r.actor_id),
      occurredAt: String(r.occurred_at),
      summary: String(r.summary),
      participants: asStringArray(r.participants_json),
      topics: asStringArray(r.topics_json),
      salience: Number(r.salience ?? 0.5),
      permanent: Boolean(Number(r.permanent ?? 0)),
      expiresAt: (r.expires_at as string | null) ?? null,
      status: String(r.status) as EpisodeStatus,
      consolidatedInto: (r.consolidated_into as string | null) ?? null,
      sourceEventIds: asStringArray(r.source_event_ids_json),
      metadata: parseJson<Record<string, unknown> | null>(r.metadata_json, null),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  // ───────────────────────── L3 实体与关系 ─────────────────────────

  upsertEntity(actorId: string, entityKey: string, name: string, kind = "other"): void {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO memory_entities(id, actor_id, entity_key, kind, name, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(actor_id, entity_key) DO UPDATE SET name = excluded.name, kind = excluded.kind, updated_at = excluded.updated_at`,
      )
      .run(`ent:${actorId}:${entityKey}`, actorId, entityKey, kind, name, now, now);
  }

  upsertRelation(
    actorId: string,
    fromEntity: string,
    predicate: string,
    toEntity: string,
    factId: string | null,
    validFrom: string | null,
  ): void {
    const now = nowIso();
    const id = `rel:${actorId}:${fromEntity}:${predicate}:${toEntity}`;
    const byId = this.db
      .prepare(`SELECT id, status FROM memory_relations WHERE actor_id = ? AND id = ?`)
      .get(actorId, id) as { id: string; status: string } | undefined;
    if (byId) {
      if (byId.status === "active") return;
      this.db
        .prepare(`UPDATE memory_relations SET status = 'active', fact_id = ?, valid_from = ?, valid_to = NULL, updated_at = ? WHERE actor_id = ? AND id = ?`)
        .run(factId, validFrom, now, actorId, id);
      return;
    }
    this.db
      .prepare(
        `INSERT INTO memory_relations(id, actor_id, from_entity, predicate, to_entity, fact_id, status, valid_from, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .run(id, actorId, fromEntity, predicate, toEntity, factId, validFrom, now, now);
  }

  supersedeRelationsByFact(actorId: string, factId: string, validTo: string): void {
    this.db
      .prepare(
        `UPDATE memory_relations SET status = 'superseded', valid_to = ?, updated_at = ?
         WHERE actor_id = ? AND fact_id = ? AND status = 'active'`,
      )
      .run(validTo, nowIso(), actorId, factId);
  }

  forgetAllRelations(actorId: string): number {
    const info = this.db
      .prepare(`UPDATE memory_relations SET status = 'forgotten', valid_to = ?, updated_at = ? WHERE actor_id = ? AND status = 'active'`)
      .run(nowIso(), nowIso(), actorId);
    return info.changes;
  }

  upsertEntityAlias(actorId: string, entityKey: string, alias: string): void {
    const clean = (alias ?? "").trim();
    if (!entityKey || !clean) return;
    this.db
      .prepare(
        `INSERT OR IGNORE INTO memory_entity_aliases (actor_id, entity_id, alias, created_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(actorId, `ent:${actorId}:${entityKey}`, clean, nowIso());
  }

  listEntities(actorId: string): Array<{ entityKey: string; name: string; kind: string }> {
    const rows = this.db
      .prepare(`SELECT entity_key, name, kind FROM memory_entities WHERE actor_id = ? LIMIT 2000`)
      .all(actorId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({ entityKey: String(r.entity_key), name: String(r.name), kind: String(r.kind) }));
  }

  listEntityAliases(actorId: string): Array<{ entityKey: string; alias: string }> {
    const prefix = `ent:${actorId}:`;
    const rows = this.db
      .prepare(`SELECT entity_id, alias FROM memory_entity_aliases WHERE actor_id = ? LIMIT 5000`)
      .all(actorId) as Array<Record<string, unknown>>;
    return rows
      .filter((r) => String(r.entity_id).startsWith(prefix))
      .map((r) => ({ entityKey: String(r.entity_id).slice(prefix.length), alias: String(r.alias) }));
  }

  upsertProcedureRow(row: {
    id: string;
    actorId: string;
    triggerText: string;
    triggerKey: string;
    instruction: string;
    status: string;
    supportCount: number;
    confidence: number;
    sourceEventId: string | null;
    evidenceQuote: string;
    sourceRole: string;
    metadataJson: string | null;
  }): MemoryProcedure {
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO memory_procedures
           (id, actor_id, trigger_text, trigger_key, instruction, status, support_count, confidence,
            source_event_id, evidence_quote, source_role, created_at, updated_at, metadata_json)
         VALUES (@id, @actorId, @triggerText, @triggerKey, @instruction, @status, @supportCount, @confidence,
            @sourceEventId, @evidenceQuote, @sourceRole, @createdAt, @updatedAt, @metadataJson)
         ON CONFLICT(actor_id, trigger_key, instruction) DO UPDATE SET
            support_count = MAX(memory_procedures.support_count, excluded.support_count),
            status = excluded.status,
            confidence = MAX(memory_procedures.confidence, excluded.confidence),
            updated_at = excluded.updated_at`,
      )
      .run({ ...row, createdAt: ts, updatedAt: ts });
    return this.getProcedureByTrigger(row.actorId, row.triggerKey, row.instruction)!;
  }

  getProcedureByTrigger(actorId: string, triggerKey: string, instruction: string): MemoryProcedure | null {
    const r = this.db
      .prepare(`SELECT * FROM memory_procedures WHERE actor_id = ? AND trigger_key = ? AND instruction = ?`)
      .get(actorId, triggerKey, instruction) as Record<string, unknown> | undefined;
    return r ? this.mapProcedure(r) : null;
  }

  getProcedure(actorId: string, id: string): MemoryProcedure | null {
    const r = this.db
      .prepare(`SELECT * FROM memory_procedures WHERE actor_id = ? AND id = ?`)
      .get(actorId, id) as Record<string, unknown> | undefined;
    return r ? this.mapProcedure(r) : null;
  }

  listProcedures(actorId: string, status?: string | string[], limit = 500): MemoryProcedure[] {
    const statuses = status ? (Array.isArray(status) ? status : [status]) : null;
    const sql = statuses
      ? `SELECT * FROM memory_procedures WHERE actor_id = ? AND status IN (${statuses.map(() => "?").join(",")}) ORDER BY updated_at DESC LIMIT ?`
      : `SELECT * FROM memory_procedures WHERE actor_id = ? ORDER BY updated_at DESC LIMIT ?`;
    const rows = this.db
      .prepare(sql)
      .all(actorId, ...(statuses ?? []), Math.max(1, Math.min(limit, 2000))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapProcedure(r));
  }

  updateProcedure(actorId: string, id: string, patch: Record<string, unknown>): void {
    const allowed = new Set(["status", "support_count", "confidence", "last_matched_at", "updated_at"]);
    const cols = Object.entries(patch).filter(([k]) => allowed.has(k));
    if (cols.length === 0) return;
    const sql = `UPDATE memory_procedures SET ${cols.map(([k]) => `${k} = ?`).join(", ")} WHERE actor_id = ? AND id = ?`;
    this.db.prepare(sql).run(...cols.map(([, v]) => v as string | number | null), actorId, id);
  }

  private mapProcedure(r: Record<string, unknown>): MemoryProcedure {
    return {
      id: String(r.id),
      actorId: String(r.actor_id),
      triggerText: String(r.trigger_text),
      triggerKey: String(r.trigger_key),
      instruction: String(r.instruction),
      status: String(r.status) as MemoryProcedure["status"],
      supportCount: Number(r.support_count ?? 1),
      confidence: Number(r.confidence ?? 0.85),
      sourceEventId: (r.source_event_id as string | null) ?? null,
      evidenceQuote: String(r.evidence_quote ?? ""),
      sourceRole: String(r.source_role ?? "user"),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      lastMatchedAt: (r.last_matched_at as string | null) ?? null,
      metadata: parseJson<Record<string, unknown> | null>(r.metadata_json, null),
    };
  }

  listActiveRelations(actorId: string): MemoryRelation[] {
    const rows = this.db
      .prepare(`SELECT * FROM memory_relations WHERE actor_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 500`)
      .all(actorId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      actorId: String(r.actor_id),
      fromEntity: String(r.from_entity),
      predicate: String(r.predicate),
      toEntity: String(r.to_entity),
      factId: (r.fact_id as string | null) ?? null,
      status: String(r.status) as MemoryRelation["status"],
      validFrom: (r.valid_from as string | null) ?? null,
      validTo: (r.valid_to as string | null) ?? null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  // ───────────────────────── 墓碑 ─────────────────────────

  addTombstone(actorId: string, targetKind: string, targetKey: string, reason?: string): void {
    this.db
      .prepare(
        `INSERT INTO memory_tombstones(actor_id, target_kind, target_key, reason, created_at)
         VALUES(?, ?, ?, ?, ?)
         ON CONFLICT(actor_id, target_kind, target_key) DO UPDATE SET reason = excluded.reason, created_at = excluded.created_at`,
      )
      .run(actorId, targetKind, targetKey, reason ?? null, nowIso());
  }

  listTombstones(actorId: string): Array<{ targetKind: string; targetKey: string; reason: string | null; createdAt: string }> {
    const rows = this.db
      .prepare(`SELECT target_kind, target_key, reason, created_at FROM memory_tombstones WHERE actor_id = ?`)
      .all(actorId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      targetKind: String(r.target_kind),
      targetKey: String(r.target_key),
      reason: (r.reason as string | null) ?? null,
      createdAt: String(r.created_at),
    }));
  }

  removeTombstone(actorId: string, targetKind: string, targetKey: string): void {
    this.db
      .prepare(`DELETE FROM memory_tombstones WHERE actor_id = ? AND target_kind = ? AND target_key = ?`)
      .run(actorId, targetKind, targetKey);
  }

  // ───────────────────────── FTS 投影 ─────────────────────────

  /** 词元文档频率缓存（按 actor）：FTS 写入置脏，见 tokenDocumentFrequency。 */
  private dfCache = new Map<string, { map: Map<string, number>; dirty: boolean }>();

  private dfCacheFor(actorId: string): { map: Map<string, number>; dirty: boolean } {
    let entry = this.dfCache.get(actorId);
    if (!entry) {
      entry = { map: new Map(), dirty: true };
      this.dfCache.set(actorId, entry);
    }
    return entry;
  }

  /**
   * 词元文档频率（2026-12-31）：actor 全部 FTS 文档里每个词元出现在多少条文档。
   * 供上层做 IDF 加权覆盖率——「我的/记得」这类口语填充词在语料里到处都是，
   * 权重自然趋零；「生日」这类字段词只在一两条事实里出现，权重自然最高。
   * 语料自适应，无任何人工词表（替代本日曾用过的虚词表硬过滤方案）。
   * 缓存到 FTS 写入时失效；文档量超上限时返回空表（上层回落无权重模式）。
   */
  tokenDocumentFrequency(actorId: string): Map<string, number> {
    const entry = this.dfCacheFor(actorId);
    if (!entry.dirty) return entry.map;
    const rows = this.db
      .prepare(`SELECT tokens FROM memory_fts WHERE actor_id = ? LIMIT 20000`)
      .all(actorId) as Array<{ tokens: string }>;
    if (rows.length >= 20000) return entry.map;
    // 事件记忆有独立 FTS 表（memory_events_fts，agentic-memory/event-store 写入），
    // 词汇表必须合并——否则「我叫」这类只出现在事件原话里的词会被误判成语料外
    // （2026-12-31 实测导致「我叫什么名字」→ 姓名 事实被 IDF 覆盖率误杀）。
    let eventRows: Array<{ tokens: string }> = [];
    try {
      eventRows = this.db
        .prepare(`SELECT tokens FROM memory_events_fts WHERE actor_id = ? LIMIT 20000`)
        .all(actorId) as Array<{ tokens: string }>;
    } catch {
      // 旧库无事件 FTS 表时忽略
    }
    const map = new Map<string, number>();
    for (const r of [...rows, ...eventRows]) {
      for (const t of new Set(r.tokens.split(" "))) {
        if (t) map.set(t, (map.get(t) ?? 0) + 1);
      }
    }
    entry.map = map;
    entry.dirty = false;
    return map;
  }

  upsertFts(ownerKind: "fact" | "episode", ownerId: string, actorId: string, text: string): void {
    this.db.prepare(`DELETE FROM memory_fts WHERE owner_kind = ? AND owner_id = ? AND actor_id = ?`).run(ownerKind, ownerId, actorId);
    this.db
      .prepare(`INSERT INTO memory_fts(owner_kind, owner_id, actor_id, tokens, text) VALUES(?, ?, ?, ?, ?)`)
      .run(ownerKind, ownerId, actorId, ftsTokens(text).join(" "), text);
    const entry = this.dfCacheFor(actorId);
    entry.dirty = true;
  }

  deleteFts(ownerKind: "fact" | "episode", ownerId: string, actorId: string): void {
    this.db.prepare(`DELETE FROM memory_fts WHERE owner_kind = ? AND owner_id = ? AND actor_id = ?`).run(ownerKind, ownerId, actorId);
    const entry = this.dfCacheFor(actorId);
    entry.dirty = true;
  }

  /** FTS5 BM25 原始分：SQLite bm25() 越小越相关（通常为负数），这里统一返回「越大越相关」的 -bm25。 */
  searchFts(actorId: string, query: string, ownerKind: "fact" | "episode", limit = 30): Array<{ ownerId: string; rank: number; score: number }> {
    const rows = this.searchFtsGlobal(actorId, query, limit, ownerKind);
    return rows.map((r, i) => ({ ownerId: r.ownerId, rank: r.score, score: r.score }));
  }

  /**
   * 全局 BM25 检索（fact + episode 同一排序池）：用查询的全部 token（中文 bigram/英文词）做 OR 匹配，
   * 由 SQLite FTS5 的 bm25() 负责 IDF/词频/长度归一，天然不依赖任何谓词词表。
   */
  searchFtsGlobal(
    actorId: string,
    query: string,
    limit = 60,
    ownerKind?: "fact" | "episode",
  ): Array<{ ownerId: string; ownerKind: "fact" | "episode"; score: number }> {
    const tokens = ftsTokens(query);
    const expr = ftsMatchExpression(tokens, "OR");
    if (!expr) return [];
    const sql = ownerKind
      ? `SELECT owner_id, owner_kind, bm25(memory_fts) AS bm FROM memory_fts
         WHERE memory_fts MATCH ? AND actor_id = ? AND owner_kind = ?
         ORDER BY bm ASC LIMIT ?`
      : `SELECT owner_id, owner_kind, bm25(memory_fts) AS bm FROM memory_fts
         WHERE memory_fts MATCH ? AND actor_id = ?
         ORDER BY bm ASC LIMIT ?`;
    const params = ownerKind ? [expr, actorId, ownerKind, limit] : [expr, actorId, limit];
    const rows = this.db.prepare(sql).all(...(params as any[])) as Array<{ owner_id: string; owner_kind: string; bm: number }>;
    return rows.map((r) => ({
      ownerId: String(r.owner_id),
      ownerKind: r.owner_kind === "episode" ? "episode" : "fact",
      score: -Number(r.bm),
    }));
  }

  // ───────────────────────── 向量投影 ─────────────────────────

  upsertVector(
    actorId: string,
    ownerKind: "fact" | "fact_predicate" | "fact_evidence" | "episode",
    ownerId: string,
    model: string,
    vector: number[] | Float32Array,
    textRevision: string,
  ): void {
    const now = nowIso();
    const blob = encodeVector(vector);
    const dims = vector.length;
    this.db
      .prepare(
        `INSERT INTO memory_vectors(actor_id, owner_kind, owner_id, model, dims, vector, text_revision, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(owner_kind, owner_id, model) DO UPDATE SET
           actor_id = excluded.actor_id, dims = excluded.dims, vector = excluded.vector,
           text_revision = excluded.text_revision, updated_at = excluded.updated_at`,
      )
      .run(actorId, ownerKind, ownerId, model, dims, blob, textRevision, now, now);
  }

  deleteVector(
    ownerKind: "fact" | "fact_predicate" | "fact_evidence" | "episode",
    ownerId: string,
    model?: string,
  ): void {
    if (model) {
      this.db.prepare(`DELETE FROM memory_vectors WHERE owner_kind = ? AND owner_id = ? AND model = ?`).run(ownerKind, ownerId, model);
    } else {
      this.db.prepare(`DELETE FROM memory_vectors WHERE owner_kind = ? AND owner_id = ?`).run(ownerKind, ownerId);
    }
  }

  listVectors(
    actorId: string,
    model: string,
    ownerKind?: "fact" | "fact_predicate" | "fact_evidence" | "episode",
  ): Array<{ ownerId: string; ownerKind: string; vector: Float32Array }> {
    const rows = ownerKind
      ? (this.db
          .prepare(`SELECT owner_id, owner_kind, vector FROM memory_vectors WHERE actor_id = ? AND model = ? AND owner_kind = ?`)
          .all(actorId, model, ownerKind) as Array<Record<string, unknown>>)
      : (this.db
          .prepare(`SELECT owner_id, owner_kind, vector FROM memory_vectors WHERE actor_id = ? AND model = ?`)
          .all(actorId, model) as Array<Record<string, unknown>>);
    return rows.map((r) => ({
      ownerId: String(r.owner_id),
      ownerKind: String(r.owner_kind),
      vector: decodeVector(r.vector as Buffer),
    }));
  }

  // ───────────────────────── 向量补算队列 ─────────────────────────

  enqueueVector(
    actorId: string,
    ownerKind: "fact" | "fact_predicate" | "fact_evidence" | "episode",
    ownerId: string,
    text: string,
    textRevision: string,
  ): void {
    const now = nowIso();
    this.db
      .prepare(
        `INSERT INTO memory_vector_outbox(actor_id, owner_kind, owner_id, text, text_revision, status, attempts, created_at, updated_at)
         VALUES(?, ?, ?, ?, ?, 'pending', 0, ?, ?)
         ON CONFLICT(owner_kind, owner_id) DO UPDATE SET
           actor_id = excluded.actor_id, text = excluded.text, text_revision = excluded.text_revision,
           status = 'pending', attempts = 0, last_error = NULL, updated_at = excluded.updated_at`,
      )
      .run(actorId, ownerKind, ownerId, text, textRevision, now, now);
  }

  listPendingOutbox(limit = 100): Array<{ actorId: string; ownerKind: "fact" | "fact_predicate" | "fact_evidence" | "episode"; ownerId: string; text: string; textRevision: string }> {
    const rows = this.db
      .prepare(`SELECT * FROM memory_vector_outbox WHERE status = 'pending' ORDER BY updated_at ASC LIMIT ?`)
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      actorId: String(r.actor_id),
      ownerKind: String(r.owner_kind) as "fact" | "fact_predicate" | "fact_evidence" | "episode",
      ownerId: String(r.owner_id),
      text: String(r.text),
      textRevision: String(r.text_revision),
    }));
  }

  markOutbox(ownerKind: string, ownerId: string, status: "done" | "failed", error?: string): void {
    this.db
      .prepare(`UPDATE memory_vector_outbox SET status = ?, attempts = attempts + 1, last_error = ?, updated_at = ? WHERE owner_kind = ? AND owner_id = ?`)
      .run(status, error ?? null, nowIso(), ownerKind, ownerId);
  }

  /** 补齐失败：保留 pending 下轮重试；累计 3 次仍失败才标记 failed（避免坏文本无限重试）。 */
  markOutboxFailure(ownerKind: string, ownerId: string, error?: string): void {
    this.db
      .prepare(
        `UPDATE memory_vector_outbox
            SET attempts = attempts + 1,
                last_error = ?,
                status = CASE WHEN attempts + 1 >= 3 THEN 'failed' ELSE 'pending' END,
                updated_at = ?
          WHERE owner_kind = ? AND owner_id = ?`,
      )
      .run(error ?? null, nowIso(), ownerKind, ownerId);
  }

  // ───────────────────────── 维护与统计 ─────────────────────────

  stats(actorId?: string): MemoryPrimaryStats {
    const one = (sql: string, ...args: unknown[]) => Number((this.db.prepare(sql).get(...(args as any[])) as { n: number }).n);
    const a = actorId;
    const facts = this.countFactsByStatus(actorId);
    const now = nowIso();
    return {
      actors: a
        ? one(`SELECT COUNT(DISTINCT actor_id) AS n FROM memory_facts WHERE actor_id = ?`, a)
        : one(`SELECT COUNT(DISTINCT actor_id) AS n FROM memory_facts`),
      events: a ? one(`SELECT COUNT(*) AS n FROM memory_source_events WHERE actor_id = ?`, a) : one(`SELECT COUNT(*) AS n FROM memory_source_events`),
      factsActive: facts.active ?? 0,
      factsSuperseded: facts.superseded ?? 0,
      factsArchived: facts.archived ?? 0,
      factsForgotten: facts.forgotten ?? 0,
      episodesActive: a
        ? one(`SELECT COUNT(*) AS n FROM memory_episodes WHERE actor_id = ? AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)`, a, now)
        : one(`SELECT COUNT(*) AS n FROM memory_episodes WHERE status = 'active' AND (expires_at IS NULL OR expires_at > ?)`, now),
      episodesExpired: a
        ? one(`SELECT COUNT(*) AS n FROM memory_episodes WHERE actor_id = ? AND status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?`, a, now)
        : one(`SELECT COUNT(*) AS n FROM memory_episodes WHERE status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?`, now),
      vectors: a ? one(`SELECT COUNT(*) AS n FROM memory_vectors WHERE actor_id = ?`, a) : one(`SELECT COUNT(*) AS n FROM memory_vectors`),
      vectorOutboxPending: a
        ? one(`SELECT COUNT(*) AS n FROM memory_vector_outbox WHERE actor_id = ? AND status = 'pending'`, a)
        : one(`SELECT COUNT(*) AS n FROM memory_vector_outbox WHERE status = 'pending'`),
    };
  }

  /** 所有出现过的 actor（仅用于生命周期维护遍历；每个操作内部仍强制带 actor_id 过滤） */
  listActorIds(): string[] {
    const rows = this.db
      .prepare(
        `SELECT DISTINCT actor_id FROM memory_facts
         UNION SELECT DISTINCT actor_id FROM memory_episodes
         UNION SELECT DISTINCT actor_id FROM memory_source_events`,
      )
      .all() as Array<{ actor_id: string }>;
    return rows.map((r) => r.actor_id).filter(Boolean);
  }

  /** 用户明确删除/遗忘后的物理清理（保留墓碑，不保留内容）。 */
  purgeForgotten(now: string, retentionDays: number): number {
    const cutoff = new Date(Date.parse(now) - retentionDays * 24 * 60 * 60 * 1000).toISOString();
    const forgotten = this.db
      .prepare(`SELECT actor_id, id FROM memory_facts WHERE status = 'forgotten' AND updated_at <= ?`)
      .all(cutoff) as Array<{ actor_id: string; id: string }>;
    for (const f of forgotten) {
      this.deleteFts("fact", f.id, f.actor_id);
      this.db.prepare(`DELETE FROM memory_vectors WHERE owner_kind IN ('fact','fact_predicate','fact_evidence') AND owner_id = ? AND actor_id = ?`).run(f.id, f.actor_id);
      this.deleteEvidence(f.actor_id, f.id);
      this.db.prepare(`DELETE FROM memory_facts WHERE actor_id = ? AND id = ?`).run(f.actor_id, f.id);
      this.db.prepare(`DELETE FROM memory_vector_outbox WHERE owner_kind IN ('fact','fact_predicate','fact_evidence') AND owner_id = ? AND actor_id = ?`).run(f.id, f.actor_id);
    }
    const episodes = this.db
      .prepare(`SELECT actor_id, id FROM memory_episodes WHERE status = 'forgotten' AND updated_at <= ?`)
      .all(cutoff) as Array<{ actor_id: string; id: string }>;
    for (const e of episodes) {
      this.deleteFts("episode", e.id, e.actor_id);
      this.db.prepare(`DELETE FROM memory_vectors WHERE owner_kind = 'episode' AND owner_id = ? AND actor_id = ?`).run(e.id, e.actor_id);
      this.db.prepare(`DELETE FROM memory_vector_outbox WHERE owner_kind = 'episode' AND owner_id = ? AND actor_id = ?`).run(e.id, e.actor_id);
      this.db.prepare(`DELETE FROM memory_episodes WHERE actor_id = ? AND id = ?`).run(e.actor_id, e.id);
    }
    return forgotten.length + episodes.length;
  }

  /** 清空一个账号的全部记忆（账号注销/重置；全表都带 actor_id 条件）。 */
  purgeActor(actorId: string): void {
    this.transaction(() => {
      this.db.prepare(`DELETE FROM memory_source_events WHERE actor_id = ?`).run(actorId);
      this.db.prepare(`DELETE FROM memory_fact_evidence WHERE actor_id = ?`).run(actorId);
      this.db.prepare(`DELETE FROM memory_facts WHERE actor_id = ?`).run(actorId);
      this.db.prepare(`DELETE FROM memory_episodes WHERE actor_id = ?`).run(actorId);
      this.db.prepare(`DELETE FROM memory_entity_aliases WHERE actor_id = ?`).run(actorId);
      this.db.prepare(`DELETE FROM memory_entities WHERE actor_id = ?`).run(actorId);
      this.db.prepare(`DELETE FROM memory_relations WHERE actor_id = ?`).run(actorId);
      this.db.prepare(`DELETE FROM memory_tombstones WHERE actor_id = ?`).run(actorId);
      this.db.prepare(`DELETE FROM memory_fts WHERE actor_id = ?`).run(actorId);
      this.db.prepare(`DELETE FROM memory_vectors WHERE actor_id = ?`).run(actorId);
      this.db.prepare(`DELETE FROM memory_vector_outbox WHERE actor_id = ?`).run(actorId);
      this.db.prepare(`DELETE FROM memory_procedures WHERE actor_id = ?`).run(actorId);
    });
  }
}