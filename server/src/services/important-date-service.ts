/**
 * 重要日子服务（2026-12-24 重建写入链路；2026-12-25 架构优化）。
 *
 * 数据真源（单一权威）：独立 SQLite 存储 ImportantDateStore（表 important_dates），
 * 不再整表读写 AgentMemorySyncService KV。读侧（日程看板 / 明日速览）只经本服务
 * 的 upcoming() 或 getSnapshot()（ImportantDaysStoreLike），零第二份数据。
 *
 * 三条写入方（全部收敛到本服务，不再有孤儿 KV）：
 *  1) 对话实时：统一抽取输出 importantDates → ingestLLM()（source=conversation；优先级最高）
 *  2) 后台增量扫描：ImportantDateScanService → scanText()（source=scan；不覆盖更高优先级来源）
 *  3) 显式工具：calendar action=remember_important_date / 手动接口（source=manual）
 *
 * 提醒链路（单一所有权）：每条重要日子由本库物化一条 ScheduleTask（source=important_date，
 * sourceRefId=重要日子 id）。ScheduleTaskService 对外锁死这类任务的 update/delete，
 * 只有本服务带 { internal: true } 能改/删 —— 记录是主，任务是它物化出来的提醒。
 * 到点/提前段走现有 ScheduleTaskService tick → reminderHandler 唯一推送链；
 * 晚发现（离日子 ≤7 天且提前段已错过 / 当天 9 点后才发现）由本服务：
 *  - 当天：把物化任务 runAt 提到 now+1min，让同一条 tick → reminderHandler 当天就推；
 *  - 1..7 天：调用 ScheduleTaskService.deliverAdHocReminder（同一条 reminderHandler 管道，
 *    不落库、不另起定时器/推送通道），按 notifiedOccurrence 去重只补推一次。
 */
import { randomUUID } from "crypto";

import lunarPkg from "lunar-javascript";

import {
  importantDayTypeLabel,
  type ImportantDay,
  type ImportantDayType,
  type ImportantDaysStoreLike,
} from "./important-days-shared.js";
import {
  extractImportantDatesFromText,
  inferImportantDateType,
  normalizeImportantDate,
  normalizeImportantDateName,
  type ImportantDateCalendar,
} from "./important-date-extractor.js";
import {
  ImportantDateStore,
  type ImportantDateRecord,
  type ImportantDateScanWatermark,
  type ImportantDateSource,
} from "./important-date-store.js";
import type {
  CreateScheduleTaskInput,
  ScheduleTaskRecord,
  ScheduleTaskService,
  UpdateScheduleTaskInput,
} from "./schedule-task-service.js";

/** 兼容导出：旧 KV 键名（读侧/旧测试引用）；数据真源已迁到 ImportantDateStore */
export const IMPORTANT_DATES_KV_KEY = "important_dates";
export type { ImportantDateRecord, ImportantDateSource, ImportantDateScanWatermark } from "./important-date-store.js";
export type { ImportantDateCalendar } from "./important-date-extractor.js";

const { Lunar } = lunarPkg as unknown as {
  Lunar: {
    fromYmd(year: number, month: number, day: number): {
      getSolar(): { getYear(): number; getMonth(): number; getDay(): number };
    };
  };
};

export const DEFAULT_ADVANCE_MINUTES = [7 * 24 * 60, 24 * 60];
const MAX_ADVANCE_MINUTES = 365 * 24 * 60;

export interface ImportantDateUpsertInput {
  name: string;
  type?: ImportantDayType;
  date: string;
  calendar?: ImportantDateCalendar;
  sinceYear?: number;
  relationship?: string;
  notes?: string;
  source?: ImportantDateSource;
  sourceRef?: string;
  confidence?: number;
  timezone?: string;
  remindEnabled?: boolean;
  advanceMinutes?: number[];
}

/** 统一抽取（LLM）产出的重要日子条目 */
export interface UnifiedImportantDateInput {
  name: string;
  nameType?: ImportantDayType;
  /** 统一抽取器的字段名（birthday/anniversary/custom） */
  type?: ImportantDayType;
  date: string;
  calendar?: ImportantDateCalendar;
  sinceYear?: number;
  relationship?: string;
  notes?: string;
  evidenceQuote?: string;
  confidence?: number;
}

/** 兼容旧类型名：KV 形态仅用于旧测试/旧数据迁移说明，不再是数据真源 */
export interface ImportantDateKvLike extends ImportantDaysStoreLike {
  setEntryAndWait(actorId: string, key: string, value: unknown): Promise<boolean>;
}

/** 日程提醒联动最小依赖（ScheduleTaskService 满足；测试可传轻量桩） */
export type ImportantReminderTaskServiceLike = Pick<
  ScheduleTaskService,
  "listAllTasks" | "createTask" | "updateTask" | "deleteTask"
> & {
  deliverAdHocReminder?: ScheduleTaskService["deliverAdHocReminder"];
};

export class ImportantDateValidationError extends Error {}

export interface ImportantDateServiceOptions {
  store?: ImportantDateStore;
  /** 未传 store 时用这个 SQLite 路径新建（测试隔离）；不传走 agentic-memory 默认库 */
  storePath?: string;
  scheduleTaskService?: ImportantReminderTaskServiceLike;
  /** 统一时间源（测试注入） */
  now?: () => Date;
  /** 年度提醒的默认时区（沿用日程默认：Asia/Shanghai） */
  timezone?: string;
  /** 年度提醒的触发时刻（本地小时，默认 09:00） */
  reminderHour?: number;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function clampConfidence(value: unknown): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(0, Math.min(1, n));
}

function normalizeCalendar(value: unknown): ImportantDateCalendar {
  return value === "lunar" ? "lunar" : "solar";
}

function normalizeSinceYear(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1900 && n <= 2100 ? n : undefined;
}

function normalizeAdvanceMinutes(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value
    .map((v) => Math.round(Number(v)))
    .filter((n) => Number.isFinite(n) && n > 0 && n <= MAX_ADVANCE_MINUTES);
  return Array.from(new Set(out)).sort((a, b) => b - a);
}

/** 某时区下「现在」的本地日历分量 */
function localPartsInTz(
  now: Date,
  timezone: string,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  try {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    const parts = fmt.formatToParts(now);
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? "0");
    return {
      year: get("year"),
      month: get("month"),
      day: get("day"),
      hour: get("hour"),
      minute: get("minute"),
      second: get("second"),
    };
  } catch {
    return {
      year: now.getFullYear(),
      month: now.getMonth() + 1,
      day: now.getDate(),
      hour: now.getHours(),
      minute: now.getMinutes(),
      second: now.getSeconds(),
    };
  }
}

function formatLocalDateTime(ms: number, timezone: string): string {
  const p = localPartsInTz(new Date(ms), timezone);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}:${pad2(p.second)}`;
}

function todayYmdInTz(now: Date, timezone: string): string {
  const p = localPartsInTz(now, timezone);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}`;
}

function parseYmd(ymd: string): { y: number; m: number; d: number } | null {
  const m = ymd.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

function diffDaysYmd(fromYmd: string, toYmd: string): number {
  const a = parseYmd(fromYmd);
  const b = parseYmd(toYmd);
  if (!a || !b) return -1;
  return Math.round((Date.UTC(b.y, b.m - 1, b.d) - Date.UTC(a.y, a.m - 1, a.d)) / 86_400_000);
}

/** 公历日期 + 时区本地时刻 → UTC epoch ms（用于判断提前段是否已过） */
function zonedDateTimeToMs(ymd: string, hour: number, timezone: string): number | null {
  const p = parseYmd(ymd);
  if (!p) return null;
  let guess = Date.UTC(p.y, p.m - 1, p.d, hour, 0, 0);
  for (let i = 0; i < 2; i++) {
    const lp = localPartsInTz(new Date(guess), timezone);
    const observed = Date.UTC(lp.year, lp.month - 1, lp.day, lp.hour, lp.minute, lp.second);
    const wanted = Date.UTC(p.y, p.m - 1, p.d, hour, 0, 0);
    const delta = wanted - observed;
    if (delta === 0) break;
    guess += delta;
  }
  return guess;
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/** 某年该重要日子的公历日期（YYYY-MM-DD）；公历按 MM-DD 夹到当月天数，农历用 lunar-javascript 换算 */
export function resolveImportantDateOccurrenceInYear(
  year: number,
  mmdd: string,
  calendar: ImportantDateCalendar = "solar",
): string | null {
  const m = mmdd.match(/^(\d{1,2})-(\d{1,2})$/);
  if (!m) return null;
  const month = Number(m[1]);
  const day = Number(m[2]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  if (calendar === "lunar") {
    try {
      const solar = Lunar.fromYmd(year, month, day).getSolar();
      return `${solar.getYear()}-${pad2(solar.getMonth())}-${pad2(solar.getDay())}`;
    } catch (err) {
      console.warn(`[important-date] 农历 ${year}-${pad2(month)}-${pad2(day)} 转公历失败:`, err);
      return null;
    }
  }
  return `${year}-${pad2(month)}-${pad2(Math.min(day, daysInMonth(year, month)))}`;
}

/** 从今天起下一次发生的公历日期（YYYY-MM-DD，含当天）；农历按真实换算结果，绝不用农历月日直接算天数 */
export function nextImportantDateOccurrenceYmd(
  record: Pick<ImportantDateRecord, "date" | "calendar">,
  now: Date,
  timezone: string,
): string | null {
  const today = todayYmdInTz(now, timezone);
  const localYear = localPartsInTz(now, timezone).year;
  for (let offset = 0; offset <= 2; offset++) {
    const cand = resolveImportantDateOccurrenceInYear(localYear + offset, record.date, record.calendar);
    if (cand && cand >= today) return cand;
  }
  return null;
}

/**
 * 计算重要日子在给定时区下的下一次提醒触发时刻（本地无时区 ISO 串，交给
 * ScheduleTaskService 按 timezone 解析）。公历/农历均按真实下次公历日期算；
 * 今天该时刻已过则顺延到明年（当天已过的晚发现由 syncAnnualReminder 另行立即补推）。
 */
export function nextAnnualOccurrenceLocal(
  mmdd: string,
  now: Date,
  timezone: string,
  hour = 9,
  calendar: ImportantDateCalendar = "solar",
): string {
  const localNow = formatLocalDateTime(now.getTime(), timezone);
  const localYear = localPartsInTz(now, timezone).year;
  const today = todayYmdInTz(now, timezone);
  const build = (year: number, strictFuture: boolean): string | null => {
    const ymd = resolveImportantDateOccurrenceInYear(year, mmdd, calendar);
    if (!ymd) return null;
    if (strictFuture && ymd < today) return null;
    const candidate = `${ymd}T${pad2(hour)}:00:00`;
    if (strictFuture && candidate <= localNow) return null;
    return candidate;
  };
  for (let offset = 0; offset <= 4; offset++) {
    const candidate = build(localYear + offset, true);
    if (candidate) return candidate;
  }
  throw new ImportantDateValidationError("日期格式非法或农历换算失败");
}

function importantDateLabel(record: Pick<ImportantDateRecord, "name" | "type">): string {
  const typeLabel = importantDayTypeLabel(record.type);
  if (record.name.endsWith(typeLabel) || record.name.endsWith("纪念日")) return record.name;
  return `${record.name}${typeLabel}`;
}

function buildMainReminderMessage(
  record: Pick<ImportantDateRecord, "name" | "type" | "sinceYear">,
  label: string,
  occurrenceYmd: string,
): string {
  if (record.type === "birthday") {
    return record.name === "我"
      ? "今天是你的生日，祝你生日快乐"
      : `今天是${record.name}的生日，记得送上祝福`;
  }
  if (record.type === "anniversary" && record.sinceYear) {
    const years = Number(occurrenceYmd.slice(0, 4)) - record.sinceYear;
    if (Number.isFinite(years) && years > 0) return `今天是${label}（${years}周年）`;
  }
  return `今天是${label}`;
}

function buildAdvanceReminders(
  record: Pick<ImportantDateRecord, "advanceMinutes">,
  label: string,
): NonNullable<CreateScheduleTaskInput["advanceReminders"]> {
  const minutes = record.advanceMinutes ?? DEFAULT_ADVANCE_MINUTES;
  const out: Array<{ offsetMinutes: number; stage: string; label: string; message: string }> = [];
  for (const offset of minutes) {
    if (!Number.isFinite(offset) || offset <= 0) continue;
    const wholeDays = offset % (24 * 60) === 0;
    const days = offset / (24 * 60);
    const stage = offset === 7 * 24 * 60 ? "week_before" : offset === 24 * 60 ? "day_before" : `advance_${offset}`;
    const stageLabel = wholeDays ? (days === 7 ? "提前一周" : days === 1 ? "前一天" : `提前${days}天`) : `提前${Math.round(offset / 60)}小时`;
    const message =
      days === 7 && wholeDays
        ? `再过一周就是${label}，可以提前准备一下`
        : days === 1 && wholeDays
          ? `明天就是${label}，别忘了提前准备`
          : wholeDays
            ? `再过${days}天就是${label}，可以提前准备一下`
            : `再过${Math.round(offset / 60)}小时就是${label}，可以提前准备一下`;
    out.push({ offsetMinutes: offset, stage, label: stageLabel, message });
  }
  return out;
}

function hashRevision(parts: string[]): number {
  let h = 0;
  for (const part of parts) {
    for (let i = 0; i < part.length; i++) h = (h * 31 + part.charCodeAt(i)) | 0;
  }
  return Math.abs(h);
}

const SOURCE_RANK: Record<ImportantDateSource, number> = {
  scan: 0,
  manual: 1,
  conversation: 2,
};

export class ImportantDateService {
  private readonly store: ImportantDateStore;
  private readonly scheduleTaskService?: ImportantReminderTaskServiceLike;
  private readonly clock: () => Date;
  private readonly timezone: string;
  private readonly reminderHour: number;
  /** 按 actor 串行队列：同进程并发写入不丢更新；跨进程由 SQLite 唯一约束兜底 */
  private readonly actorLocks = new Map<string, Promise<void>>();

  constructor(options: ImportantDateServiceOptions = {}) {
    this.store = options.store ?? new ImportantDateStore({ dbPath: options.storePath });
    this.scheduleTaskService = options.scheduleTaskService;
    this.clock = options.now ?? (() => new Date());
    this.timezone = options.timezone?.trim() || "Asia/Shanghai";
    this.reminderHour = options.reminderHour ?? 9;
  }

  /**
   * 满足 ImportantDaysStoreLike：明日速览 / important-days-shared 读侧直读。
   * 注入读侧前把每条记录补上 nextSolarDate（农历也能按真实公历日期算 daysUntil）。
   */
  getSnapshot(sessionId: string, keys?: string[]): { revision: number; entries: Record<string, unknown> } {
    if (keys && !keys.includes("important_dates")) {
      return { revision: 0, entries: {} };
    }
    const now = this.clock();
    const records = this.store.listByActor(sessionId);
    const raw = records.map((record) => {
      const tz = record.timezone?.trim() || this.timezone;
      const nextSolarDate = nextImportantDateOccurrenceYmd(record, now, tz);
      return { ...record, ...(nextSolarDate ? { nextSolarDate } : {}) };
    });
    return {
      revision: hashRevision(records.map((r) => `${r.id}:${r.updatedAt}:${r.date}:${r.calendar}`)),
      entries: { important_dates: raw },
    };
  }

  list(actorId: string): ImportantDateRecord[] {
    return this.store.listByActor(actorId);
  }

  get(actorId: string, id: string): ImportantDateRecord | undefined {
    return this.store.get(actorId, id) ?? undefined;
  }

  /** 近期重要日子（默认 7 天窗口与明日速览同口径；日程页传 30 天） */
  upcoming(actorId: string, opts: { now?: Date; windowDays?: number; max?: number } = {}): ImportantDay[] {
    const now = opts.now ?? this.clock();
    const windowDays = opts.windowDays ?? 7;
    const max = opts.max ?? 5;
    const out: ImportantDay[] = [];
    for (const record of this.store.listByActor(actorId)) {
      const tz = record.timezone?.trim() || this.timezone;
      const nextSolarDate = nextImportantDateOccurrenceYmd(record, now, tz);
      if (!nextSolarDate) continue;
      const today = todayYmdInTz(now, tz);
      const daysUntil = diffDaysYmd(today, nextSolarDate);
      if (daysUntil < 0 || daysUntil > windowDays) continue;
      out.push({
        id: record.id,
        name: record.name,
        date: record.date,
        type: record.type,
        ...(record.relationship ? { relationship: record.relationship } : {}),
        ...(record.notes ? { notes: record.notes } : {}),
        daysUntil,
        calendar: record.calendar,
        ...(record.sinceYear ? { sinceYear: record.sinceYear } : {}),
        nextSolarDate,
      });
    }
    return out.sort((a, b) => a.daysUntil - b.daysUntil).slice(0, max);
  }

  private async withActorLock<T>(actorId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.actorLocks.get(actorId) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.actorLocks.set(actorId, prev.then(() => next));
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.actorLocks.get(actorId) === next) this.actorLocks.delete(actorId);
    }
  }

  /**
   * 写入/更新一条重要日子（幂等、按 actor 串行、单行落库）：
   *  - 同 type + 同 name：视为同一人/事件 → 更新日期（纠正）或补全关系/备注；
   *  - 来源优先级 conversation > manual > scan：低优先级不覆盖高优先级记录；
   *  - 其余 → 新建；唯一约束 (actor_id, type, name) 兜底。
   * 写入成功后同步年度提醒（失败不影响写入主结果）。
   */
  async upsert(
    actorId: string,
    input: ImportantDateUpsertInput,
  ): Promise<{ record: ImportantDateRecord; created: boolean; duplicate: boolean }> {
    return this.withActorLock(actorId, async () => {
      const name = normalizeImportantDateName(input.name);
      if (!name) throw new ImportantDateValidationError("重要日子缺少名称");
      const date = normalizeImportantDate(input.date);
      if (!date) throw new ImportantDateValidationError("日期格式非法，应为 MM-DD（如 05-20）");
      const type = inferImportantDateType(name, input.type);
      const nowIso = this.clock().toISOString();
      const relationship = input.relationship?.trim() || undefined;
      const notes = input.notes?.trim() || undefined;
      const confidence = clampConfidence(input.confidence);
      const sourceRef = input.sourceRef?.trim() || undefined;
      const calendar = normalizeCalendar(input.calendar);
      const sinceYear = normalizeSinceYear(input.sinceYear);
      const timezone = input.timezone?.trim() || undefined;
      const advanceMinutes =
        input.advanceMinutes !== undefined ? normalizeAdvanceMinutes(input.advanceMinutes) ?? [] : undefined;
      const existing = this.store.findByTypeName(actorId, type, name);

      if (existing) {
        const incomingSource = input.source ?? "manual";
        // 低优先级来源（如后台规则扫描）不得覆盖对话/手工记录。
        if (SOURCE_RANK[incomingSource] < SOURCE_RANK[existing.source]) {
          if (existing.remindEnabled && !this.hasActiveLinkedReminder(existing)) {
            await this.syncAnnualReminder(actorId, existing);
          }
          return { record: existing, created: false, duplicate: true };
        }
        const next: ImportantDateRecord = {
          ...existing,
          date,
          calendar,
          ...(relationship ? { relationship } : {}),
          ...(notes ? { notes } : {}),
          ...(sinceYear !== undefined ? { sinceYear } : {}),
          ...(timezone !== undefined ? { timezone } : {}),
          source: incomingSource,
          ...(sourceRef !== undefined ? { sourceRef } : {}),
          ...(confidence !== undefined ? { confidence } : {}),
          ...(input.remindEnabled !== undefined ? { remindEnabled: input.remindEnabled } : {}),
          ...(advanceMinutes !== undefined ? { advanceMinutes } : {}),
        };
        const changed =
          next.date !== existing.date ||
          next.calendar !== existing.calendar ||
          next.relationship !== existing.relationship ||
          next.notes !== existing.notes ||
          next.sinceYear !== existing.sinceYear ||
          next.timezone !== existing.timezone ||
          next.source !== existing.source ||
          next.sourceRef !== existing.sourceRef ||
          next.remindEnabled !== existing.remindEnabled ||
          JSON.stringify(next.advanceMinutes ?? null) !== JSON.stringify(existing.advanceMinutes ?? null);
        if (!changed) {
          if (existing.remindEnabled && !this.hasActiveLinkedReminder(existing)) {
            await this.syncAnnualReminder(actorId, existing);
          }
          return { record: existing, created: false, duplicate: true };
        }
        const updated = this.store.update(actorId, existing.id, {
          date: next.date,
          calendar: next.calendar,
          relationship: next.relationship,
          notes: next.notes,
          sinceYear: next.sinceYear,
          timezone: next.timezone,
          source: next.source,
          sourceRef: next.sourceRef,
          confidence: next.confidence,
          remindEnabled: next.remindEnabled,
          advanceMinutes: next.advanceMinutes,
          updatedAt: nowIso,
        });
        if (!updated) throw new Error("important_dates 更新失败");
        await this.syncAnnualReminder(actorId, updated);
        return { record: updated, created: false, duplicate: false };
      }

      const createdRecord = this.store.insert(actorId, {
        id: randomUUID(),
        name,
        type,
        date,
        calendar,
        ...(sinceYear !== undefined ? { sinceYear } : {}),
        ...(relationship ? { relationship } : {}),
        ...(notes ? { notes } : {}),
        source: input.source ?? "manual",
        ...(sourceRef !== undefined ? { sourceRef } : {}),
        ...(confidence !== undefined ? { confidence } : {}),
        ...(timezone !== undefined ? { timezone } : {}),
        ...(input.remindEnabled !== undefined ? { remindEnabled: input.remindEnabled } : {}),
        ...(advanceMinutes !== undefined ? { advanceMinutes } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await this.syncAnnualReminder(actorId, createdRecord);
      return { record: createdRecord, created: true, duplicate: false };
    });
  }

  /** 删除一条重要日子，并级联取消它物化出的年度提醒任务 */
  async remove(actorId: string, id: string): Promise<boolean> {
    return this.withActorLock(actorId, async () => {
      const removed = this.store.delete(actorId, id);
      if (!removed) return false;
      await this.cancelLinkedReminder(actorId, id);
      return true;
    });
  }

  /** 记录侧提醒开关（单一主控）：关=撤销物化任务，开=重建/校准物化任务 */
  async setRemindEnabled(actorId: string, id: string, enabled: boolean): Promise<ImportantDateRecord | null> {
    return this.withActorLock(actorId, async () => {
      const existing = this.store.get(actorId, id);
      if (!existing) return null;
      const updated = this.store.update(actorId, id, {
        remindEnabled: enabled,
        updatedAt: this.clock().toISOString(),
      });
      if (updated) await this.syncAnnualReminder(actorId, updated);
      return updated;
    });
  }

  /**
   * 对话实时写入（统一抽取 LLM 产物）：
   * 过滤低置信（<0.5）与非法条目，幂等 upsert，source=conversation。
   */
  async ingestLLM(
    actorId: string,
    items: UnifiedImportantDateInput[],
    sourceRef?: string,
  ): Promise<ImportantDateRecord[]> {
    const out: ImportantDateRecord[] = [];
    for (const raw of (items ?? []).slice(0, 5)) {
      const confidence = clampConfidence(raw.confidence);
      if (confidence !== undefined && confidence < 0.5) continue;
      try {
        const { record } = await this.upsert(actorId, {
          name: raw.name,
          type: raw.type ?? raw.nameType,
          date: raw.date,
          calendar: raw.calendar,
          sinceYear: raw.sinceYear,
          relationship: raw.relationship,
          notes: raw.notes,
          source: "conversation",
          sourceRef,
          confidence,
        });
        out.push(record);
      } catch {
        /* 单条非法不阻断其余条目 */
      }
    }
    return out;
  }

  /**
   * 后台扫描写入（规则抽取，幂等）：从事实值/记忆文本里补抽显式的重要日子。
   * 命中来源记为 scan，不覆盖对话/手工写入的 relationship/notes；sourceRef 保留真实溯源 id。
   */
  async scanText(
    actorId: string,
    text: string,
    opts: { sourceRef?: string } = {},
  ): Promise<ImportantDateRecord[]> {
    const extracted = extractImportantDatesFromText(text);
    const out: ImportantDateRecord[] = [];
    for (const item of extracted) {
      try {
        const res = await this.upsert(actorId, {
          name: item.name,
          type: item.type,
          date: item.date,
          calendar: item.calendar,
          sinceYear: item.sinceYear,
          relationship: item.relationship,
          notes: item.evidenceQuote,
          source: "scan",
          sourceRef: opts.sourceRef,
          confidence: item.confidence,
        });
        // 只回报真正新增/更新的条数（幂等命中不重复计数，夜间日志才有意义）
        if (!res.duplicate) out.push(res.record);
      } catch {
        /* 忽略单条非法 */
      }
    }
    return out;
  }

  /**
   * 校准所有已开启提醒的重要日子（扫描定时器/夜间任务调用）：
   *  - 物化任务丢了（被误删/农历一次性任务已触发完成）→ 自愈补建下一年度提醒；
   *  - 其余不动（upsert 时已同步）。
   */
  async refreshReminders(actorIds: string[]): Promise<number> {
    let healed = 0;
    for (const actorId of actorIds) {
      for (const record of this.store.listByActor(actorId)) {
        if (!record.remindEnabled) continue;
        if (this.hasActiveLinkedReminder(record)) continue;
        await this.syncAnnualReminder(actorId, record);
        healed++;
      }
    }
    return healed;
  }

  /** 该重要日子是否已有活着的年度提醒任务（缺失/被删时由 upsert/refresh 自愈补建） */
  private hasActiveLinkedReminder(record: ImportantDateRecord): boolean {
    const svc = this.scheduleTaskService;
    if (!svc) return true;
    return svc
      .listAllTasks()
      .some(
        (t) =>
          t.source === "important_date" &&
          t.sourceRefId === record.id &&
          t.status !== "cancelled" &&
          t.status !== "completed",
      );
  }

  /** 扫描水位线（增量扫描器持久化用；数据与重要日子同库） */
  getScanWatermark(actorId: string): ImportantDateScanWatermark | null {
    return this.store.getScanWatermark(actorId);
  }

  setScanWatermark(actorId: string, wm: ImportantDateScanWatermark): void {
    this.store.setScanWatermark(actorId, wm);
  }

  /** 校验日期输入（工具层/路由层复用） */
  static normalizeDate(raw: unknown): string | null {
    return normalizeImportantDate(raw);
  }

  /**
   * 年复一年的提醒任务：存在则更新（名字/日期/文案），不存在则创建。
   * 单一主：任务只是记录的物化；重要日子记录上的 remindEnabled/名称/日期/历法/提前段
   * 是唯一事实源，任务所有字段都由这里推导。
   */
  private async syncAnnualReminder(actorId: string, record: ImportantDateRecord): Promise<void> {
    const svc = this.scheduleTaskService;
    if (!svc) return;
    if (!record.remindEnabled) {
      await this.cancelLinkedReminder(actorId, record.id);
      return;
    }
    const now = this.clock();
    const tz = record.timezone?.trim() || this.timezone;
    const hour = this.reminderHour;
    try {
      const today = todayYmdInTz(now, tz);
      const occurrenceDate = nextImportantDateOccurrenceYmd(record, now, tz);
      if (!occurrenceDate) {
        console.warn(`[important-date] 无法解析发生日期，跳过提醒同步 id=${record.id} date=${record.date} calendar=${record.calendar}`);
        return;
      }
      const daysUntil = diffDaysYmd(today, occurrenceDate);
      const localNow = formatLocalDateTime(now.getTime(), tz);
      const todaySlotPassed = occurrenceDate === today && localNow >= `${today}T${pad2(hour)}:00:00`;
      const nextRunAt = nextAnnualOccurrenceLocal(record.date, now, tz, hour, record.calendar);
      const label = importantDateLabel(record);
      const reminderMessage = buildMainReminderMessage(record, label, occurrenceDate);
      const description = `重要的日子：${label}${record.relationship ? `（${record.relationship}）` : ""}`;
      const advanceReminders = buildAdvanceReminders(record, label);
      // 公历用 yearly 周期；农历用一次性任务（农历每年对应的公历日期会变，
      // 由 refreshReminders 在本次触发后再物化下一年度），避免按公历周年错日触发。
      const recurrence = record.calendar === "lunar" ? "none" : "yearly";

      let runAtLocal = nextRunAt;
      let notifiedOccurrence = record.notifiedOccurrence;
      if (todaySlotPassed) {
        // 晚发现·当天 9 点后：把本次触发提到 1 分钟后，让现有 tick → reminderHandler 当天就推
        runAtLocal = formatLocalDateTime(now.getTime() + 60_000, tz);
        notifiedOccurrence = occurrenceDate;
      }

      const linked = svc
        .listAllTasks()
        .find(
          (t) =>
            t.source === "important_date" &&
            t.sourceRefId === record.id &&
            t.status !== "cancelled" &&
            t.status !== "completed",
        );
      if (linked) {
        const input: UpdateScheduleTaskInput = {
          title: label,
          shortTitle: label.slice(0, 16),
          description,
          reminderMessage,
          runAt: runAtLocal,
          recurrence,
          timezone: tz,
          advanceReminders,
        };
        await svc.updateTask(linked.taskId, input, { internal: true });
      } else {
        const input: CreateScheduleTaskInput = {
          sessionId: actorId,
          title: label,
          shortTitle: label.slice(0, 16),
          description,
          kind: "reminder",
          category: "itinerary",
          runAt: runAtLocal,
          recurrence,
          timezone: tz,
          reminderMessage,
          advanceReminders,
          source: "important_date",
          sourceRefId: record.id,
        };
        await svc.createTask(input);
      }

      // 晚发现·未来 1..7 天且提前段已全部错过：立即补推一条（同一条 reminderHandler 管道），
      // 按 occurrenceDate 去重只推一次。
      let lateNotified = false;
      if (!todaySlotPassed && daysUntil >= 1 && daysUntil <= 7 && notifiedOccurrence !== occurrenceDate) {
        const configured = record.advanceMinutes ?? DEFAULT_ADVANCE_MINUTES;
        const positive = configured.filter((n) => n > 0);
        const occurrenceSlotMs = zonedDateTimeToMs(occurrenceDate, hour, tz);
        const earliestAdvanceMs = positive.length
          ? occurrenceSlotMs !== null
            ? Math.min(...positive.map((m) => occurrenceSlotMs - m * 60_000))
            : null
          : occurrenceSlotMs; // 无提前段：只当天提醒
        const allAdvancesMissed = earliestAdvanceMs !== null && now.getTime() >= earliestAdvanceMs;
        const canAdHoc = typeof svc.deliverAdHocReminder === "function";
        if (allAdvancesMissed && canAdHoc) {
          const lateMessage = `还有${daysUntil}天就是${label}，别忘了提前准备`;
          const sent = await svc.deliverAdHocReminder!({
            sessionId: actorId,
            taskId: `important-date-late:${record.id}:${occurrenceDate}`,
            title: label,
            shortTitle: label.slice(0, 16),
            description,
            reminderMessage: lateMessage,
            timezone: tz,
            now,
          });
          if (sent) {
            notifiedOccurrence = occurrenceDate;
            lateNotified = true;
          }
        }
      }

      if (lateNotified || notifiedOccurrence !== record.notifiedOccurrence) {
        this.store.update(actorId, record.id, {
          ...(notifiedOccurrence !== undefined ? { notifiedOccurrence } : {}),
          updatedAt: now.toISOString(),
        });
      }
    } catch (err) {
      // 提醒物化是锦上添花：失败不阻断重要日子写入（下一次 upsert/refresh 会补建）
      console.warn("[important-date] 年度提醒同步失败（忽略）:", err);
    }
  }

  /** 删除重要日子时，撤销它物化出的年度提醒任务（内部特权路径） */
  private async cancelLinkedReminder(actorId: string, importantDateId: string): Promise<void> {
    const svc = this.scheduleTaskService;
    if (!svc) return;
    try {
      const linked = svc
        .listAllTasks()
        .filter(
          (t) =>
            t.sessionId === actorId &&
            t.source === "important_date" &&
            t.sourceRefId === importantDateId &&
            t.status !== "cancelled" &&
            t.status !== "completed",
        );
      for (const task of linked) await svc.deleteTask(task.taskId, { internal: true });
    } catch (err) {
      console.warn("[important-date] 撤销年度提醒失败（忽略）:", err);
    }
  }
}

/** 兼容：判断一条任务是否为重要日子物化出的年度提醒（看板聚合时从普通日程中排除） */
export function isImportantDateReminderTask(task: Pick<ScheduleTaskRecord, "source">): boolean {
  return task.source === "important_date";
}