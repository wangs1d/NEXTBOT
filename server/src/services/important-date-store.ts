/**
 * 重要日子独立存储（SQLite，表 important_dates + important_date_scan_state）。
 *
 * 2026-12-25 架构优化 P0：
 *  - 原来读写 AgentMemorySyncService KV 的 `important_dates` 是「整表读-改-写」，
 *    实时对话抽取 / 夜间扫描 / 手工接口并发时会互相覆盖（丢更新），且该 KV 本是
 *    同步快照用途，不适合当权威库；
 *  - 现在落在独立 SQLite 表：主键 id + 唯一约束 (actor_id, type, name) 兜底，
 *    写操作在 ImportantDateService 里按 actor 串行 + 单行 INSERT/UPDATE，不再整表覆盖；
 *  - `important_date_scan_state` 保存扫描器的增量水位线（账本 created_at + id）。
 *
 * 与 agentic-memory 共用同一个 SQLite 文件（openAgenticSqlite），各建各的表；
 * 测试可传 dbPath（临时文件）或已有 Database 实例隔离。
 */
import type { Database as SqliteDatabase } from "better-sqlite3";

import { openAgenticSqlite } from "../agentic-memory/sqlite-store.js";
import type { ImportantDayType } from "./important-days-shared.js";

export type ImportantDateSource = "conversation" | "scan" | "manual";
export type ImportantDateCalendar = "solar" | "lunar";

export interface ImportantDateRecord {
  id: string;
  /** 人物或事件名称，如「妈妈」「结婚纪念日」 */
  name: string;
  type: ImportantDayType;
  /** MM-DD（公历或农历月日，由 calendar 决定） */
  date: string;
  calendar: ImportantDateCalendar;
  /** 纪念日起始年份（如 2020 年结婚 → 2020），用于「第 N 周年」 */
  sinceYear?: number;
  relationship?: string;
  notes?: string;
  source: ImportantDateSource;
  sourceRef?: string;
  confidence?: number;
  /** 该条目的年度提醒时区（默认沿用服务时区 Asia/Shanghai） */
  timezone?: string;
  /** 是否开启年度提醒（记录侧是唯一主控开关；年度任务由本库物化与维护） */
  remindEnabled: boolean;
  /** 提前提醒分钟段（默认 [10080, 1440] = 一周 / 一天；空数组 = 仅当天） */
  advanceMinutes?: number[];
  /** 已即时补推过的发生日期（YYYY-MM-DD），用于晚发现即时提醒去重 */
  notifiedOccurrence?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ImportantDateScanWatermark {
  /** ledger_records.created_at（ISO）已扫到的位置 */
  ledgerCreatedAt: string | null;
  /** 同一 created_at 下已扫到的最后一条 ledger_records.id（tie-break 游标） */
  ledgerId: string | null;
}

export interface ImportantDateStoreOptions {
  /** 指定 SQLite 文件路径（测试隔离）；不传走 openAgenticSqlite 默认库 */
  dbPath?: string;
  /** 复用已有 Database 实例 */
  db?: SqliteDatabase;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS important_dates (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  name TEXT NOT NULL,
  type TEXT NOT NULL,
  date TEXT NOT NULL,
  relationship TEXT,
  notes TEXT,
  source TEXT NOT NULL,
  source_ref TEXT,
  confidence REAL,
  calendar TEXT NOT NULL DEFAULT 'solar',
  since_year INTEGER,
  timezone TEXT,
  remind_enabled INTEGER NOT NULL DEFAULT 1,
  advance_minutes TEXT,
  notified_occurrence TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(actor_id, type, name)
);
CREATE INDEX IF NOT EXISTS idx_important_dates_actor ON important_dates(actor_id);
CREATE TABLE IF NOT EXISTS important_date_scan_state (
  actor_id TEXT PRIMARY KEY,
  ledger_created_at TEXT,
  ledger_id TEXT,
  updated_at TEXT NOT NULL
);
`;

type Row = Record<string, unknown>;

function strOrUndef(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function parseAdvance(raw: unknown): number[] | undefined {
  if (typeof raw !== "string" || !raw.trim()) return undefined;
  try {
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return undefined;
    const out = arr.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n >= 0);
    return out.length ? Array.from(new Set(out)).sort((a, b) => b - a) : [];
  } catch {
    return undefined;
  }
}

function rowToRecord(row: Row): ImportantDateRecord {
  const type: ImportantDayType =
    row.type === "birthday" || row.type === "anniversary" || row.type === "custom" ? row.type : "custom";
  const source: ImportantDateSource =
    row.source === "conversation" || row.source === "scan" || row.source === "manual" ? row.source : "manual";
  const calendar: ImportantDateCalendar = row.calendar === "lunar" ? "lunar" : "solar";
  const advance = parseAdvance(row.advance_minutes);
  const sinceYear = Number(row.since_year);
  return {
    id: String(row.id),
    name: String(row.name),
    type,
    date: String(row.date),
    calendar,
    ...(Number.isInteger(sinceYear) && sinceYear >= 1900 && sinceYear <= 2100 ? { sinceYear } : {}),
    ...(strOrUndef(row.relationship) ? { relationship: strOrUndef(row.relationship) } : {}),
    ...(strOrUndef(row.notes) ? { notes: strOrUndef(row.notes) } : {}),
    source,
    ...(strOrUndef(row.source_ref) ? { sourceRef: strOrUndef(row.source_ref) } : {}),
    ...(typeof row.confidence === "number" && Number.isFinite(row.confidence) ? { confidence: row.confidence } : {}),
    ...(strOrUndef(row.timezone) ? { timezone: strOrUndef(row.timezone) } : {}),
    remindEnabled: Number(row.remind_enabled ?? 1) !== 0,
    ...(advance !== undefined ? { advanceMinutes: advance } : {}),
    ...(strOrUndef(row.notified_occurrence) ? { notifiedOccurrence: strOrUndef(row.notified_occurrence) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

const PATCH_COLUMNS: Record<string, string> = {
  name: "name",
  type: "type",
  date: "date",
  calendar: "calendar",
  sinceYear: "since_year",
  relationship: "relationship",
  notes: "notes",
  source: "source",
  sourceRef: "source_ref",
  confidence: "confidence",
  timezone: "timezone",
  remindEnabled: "remind_enabled",
  advanceMinutes: "advance_minutes",
  notifiedOccurrence: "notified_occurrence",
  updatedAt: "updated_at",
};

function toColumnValue(key: string, value: unknown): string | number | null {
  if (key === "remindEnabled") return value ? 1 : 0;
  if (key === "advanceMinutes") return Array.isArray(value) ? JSON.stringify(value) : null;
  if (value === undefined || value === null) return null;
  if (typeof value === "string" || typeof value === "number") return value;
  return String(value);
}

export class ImportantDateStore {
  private readonly db: SqliteDatabase;
  private readonly ownsDb: boolean;

  constructor(options: ImportantDateStoreOptions = {}) {
    this.ownsDb = !options.db;
    this.db = options.db ?? openAgenticSqlite(options.dbPath);
    this.db.exec(SCHEMA_SQL);
  }

  listByActor(actorId: string): ImportantDateRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM important_dates WHERE actor_id = ? ORDER BY created_at ASC, id ASC")
      .all(actorId) as Row[];
    return rows.map(rowToRecord);
  }

  get(actorId: string, id: string): ImportantDateRecord | null {
    const row = this.db
      .prepare("SELECT * FROM important_dates WHERE actor_id = ? AND id = ?")
      .get(actorId, id) as Row | undefined;
    return row ? rowToRecord(row) : null;
  }

  findByTypeName(actorId: string, type: ImportantDayType, name: string): ImportantDateRecord | null {
    const row = this.db
      .prepare("SELECT * FROM important_dates WHERE actor_id = ? AND type = ? AND name = ?")
      .get(actorId, type, name) as Row | undefined;
    return row ? rowToRecord(row) : null;
  }

  insert(
    actorId: string,
    record: Omit<ImportantDateRecord, "id" | "createdAt" | "updatedAt" | "remindEnabled" | "calendar"> & {
      id: string;
      createdAt?: string;
      updatedAt?: string;
      remindEnabled?: boolean;
      calendar?: ImportantDateCalendar;
    },
  ): ImportantDateRecord {
    const nowIso = new Date().toISOString();
    const createdAt = record.createdAt ?? nowIso;
    const updatedAt = record.updatedAt ?? createdAt;
    const full: ImportantDateRecord = {
      ...record,
      calendar: record.calendar === "lunar" ? "lunar" : "solar",
      remindEnabled: record.remindEnabled !== false,
      createdAt,
      updatedAt,
    };
    this.db
      .prepare(
        `INSERT INTO important_dates
          (id, actor_id, name, type, date, relationship, notes, source, source_ref, confidence, calendar,
           since_year, timezone, remind_enabled, advance_minutes, notified_occurrence, created_at, updated_at)
         VALUES (@id, @actor_id, @name, @type, @date, @relationship, @notes, @source, @source_ref, @confidence, @calendar,
           @since_year, @timezone, @remind_enabled, @advance_minutes, @notified_occurrence, @created_at, @updated_at)`,
      )
      .run({
        id: full.id,
        actor_id: actorId,
        name: full.name,
        type: full.type,
        date: full.date,
        relationship: full.relationship ?? null,
        notes: full.notes ?? null,
        source: full.source,
        source_ref: full.sourceRef ?? null,
        confidence: full.confidence ?? null,
        calendar: full.calendar,
        since_year: full.sinceYear ?? null,
        timezone: full.timezone ?? null,
        remind_enabled: full.remindEnabled ? 1 : 0,
        advance_minutes: full.advanceMinutes !== undefined ? JSON.stringify(full.advanceMinutes) : null,
        notified_occurrence: full.notifiedOccurrence ?? null,
        created_at: createdAt,
        updated_at: updatedAt,
      });
    return full;
  }

  update(actorId: string, id: string, patch: Partial<ImportantDateRecord>): ImportantDateRecord | null {
    const sets: string[] = [];
    const params: Record<string, string | number | null> = { actor_id: actorId, id };
    for (const [key, value] of Object.entries(patch)) {
      const col = PATCH_COLUMNS[key];
      if (!col) continue;
      sets.push(`${col} = @${key}`);
      params[key] = toColumnValue(key, value);
    }
    if (!sets.length) return this.get(actorId, id);
    this.db
      .prepare(`UPDATE important_dates SET ${sets.join(", ")} WHERE actor_id = @actor_id AND id = @id`)
      .run(params);
    return this.get(actorId, id);
  }

  delete(actorId: string, id: string): boolean {
    const res = this.db.prepare("DELETE FROM important_dates WHERE actor_id = ? AND id = ?").run(actorId, id);
    return res.changes > 0;
  }

  countForActor(actorId: string): number {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM important_dates WHERE actor_id = ?").get(actorId) as
      | { n?: number }
      | undefined;
    return Number(row?.n ?? 0);
  }

  getScanWatermark(actorId: string): ImportantDateScanWatermark | null {
    const row = this.db
      .prepare("SELECT ledger_created_at, ledger_id FROM important_date_scan_state WHERE actor_id = ?")
      .get(actorId) as Row | undefined;
    if (!row) return null;
    return {
      ledgerCreatedAt: strOrUndef(row.ledger_created_at) ?? null,
      ledgerId: strOrUndef(row.ledger_id) ?? null,
    };
  }

  setScanWatermark(actorId: string, wm: ImportantDateScanWatermark): void {
    this.db
      .prepare(
        `INSERT INTO important_date_scan_state (actor_id, ledger_created_at, ledger_id, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(actor_id) DO UPDATE SET
           ledger_created_at = excluded.ledger_created_at,
           ledger_id = excluded.ledger_id,
           updated_at = excluded.updated_at`,
      )
      .run(actorId, wm.ledgerCreatedAt, wm.ledgerId, new Date().toISOString());
  }

  close(): void {
    if (this.ownsDb) {
      try {
        this.db.close();
      } catch {
        /* already closed */
      }
    }
  }
}