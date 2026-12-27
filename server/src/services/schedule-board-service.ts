/**
 * 日程页看板聚合（2026-12-24，服务端权威）：一次算出「今日日程」hero 之下的四张卡，
 * 客户端只渲染，不再在端上做语义判断（关键词正则筛「重要日子 / 待定时间」等已移除）。
 *
 * 卡片：
 *  - next7      近日要事：明天起 7 个自然日内，去重后的不同事件且相邻至少间隔 24 小时（按行动线索优先、时间升序）
 *  - prep       出门准备：今日下一件有地点/备注的日程 + 出发时刻与预留分钟数
 *  - importantDays 重要的日子：读 ImportantDateService（30 天窗口，按剩余天数升序）
 *  - pending    待定时间：timeState=tentative 的草稿事项（最多展示 2 条）
 *
 * 口径与旧客户端实现保持一致（窗口、优先级、文案派生），只是搬到服务端统一计算。
 */
import type { ScheduleTaskRecord } from "./schedule-task-service.js";
import type { ImportantDay } from "./important-days-shared.js";

/** 看板使用的任务视图（含窗口内展开的实例） */
export type BoardTaskView = ScheduleTaskRecord & {
  occurrences: string[];
  firedOccurrences: string[];
};

export interface BoardHeroEntry {
  taskId: string;
  title: string;
  /** ISO（UTC） */
  at: string;
  location?: string;
  note?: string;
  completed: boolean;
  departLeadMinutes?: number;
}

export interface BoardNext7Item {
  taskId: string;
  title: string;
  at: string;
  location?: string;
  note?: string;
  /** 行动线索按钮文案（让它订 / 帮我准备 / 提醒我 / 让它办），无则省略 */
  pillLabel?: string;
}

export interface BoardPrepCard {
  taskId: string;
  title: string;
  at: string;
  location?: string;
  note?: string;
  /** 出发时刻（ISO） */
  departAt: string;
  departMinutes: number;
  urgent: boolean;
}

export interface BoardImportantDayItem {
  id: string;
  name: string;
  type: ImportantDay["type"];
  date: string;
  daysUntil: number;
  relationship?: string;
  notes?: string;
  /** 展示名（如「妈妈生日」「结婚纪念日」） */
  label: string;
  /** 农历日子会带上 calendar=lunar（date 为农历月日，daysUntil 已按换算后公历日期算） */
  calendar?: "lunar";
  /** 纪念日起始年（「第 N 周年」展示用） */
  sinceYear?: number;
}

export interface BoardPendingItem {
  taskId: string;
  title: string;
  note?: string;
  createdAt: string;
}

export interface ScheduleBoard {
  generatedAt: string;
  timezone: string;
  today: BoardHeroEntry[];
  next7: { total: number; items: BoardNext7Item[] };
  prep: BoardPrepCard | null;
  importantDays: BoardImportantDayItem[];
  pending: { total: number; items: BoardPendingItem[] };
  /** 轮播顺序：prep 置顶（临近出发）/ next7 / prep / mem / todo */
  slotOrder: string[];
}

export interface BuildScheduleBoardInput {
  tasks: BoardTaskView[];
  /** 待定草稿（timeState=tentative） */
  tentativeTasks?: ScheduleTaskRecord[];
  /** 重要日子（由 ImportantDateService.upcoming 计算，建议 30 天窗口） */
  importantDays?: ImportantDay[];
  now?: Date;
  timezone?: string;
}

export const BOARD_IMPORTANT_WINDOW_DAYS = 30;

const CUE_RE = /还没|没定|待定|记得|帮我|订|预约|续|准备|安排/;

function tzParts(ms: number, timezone: string): { year: number; month: number; day: number; hour: number; minute: number } {
  try {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
    const parts = fmt.formatToParts(new Date(ms));
    const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? "0");
    return { year: get("year"), month: get("month"), day: get("day"), hour: get("hour"), minute: get("minute") };
  } catch {
    const d = new Date(ms);
    return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes() };
  }
}

function tzOffsetMs(ms: number, timezone: string): number {
  const p = tzParts(ms, timezone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0);
  const floored = Math.floor(ms / 60_000) * 60_000;
  return asUtc - floored;
}

/** 给定时区内「某天 00:00」对应的 UTC ms */
function startOfDayMs(ms: number, timezone: string, addDays = 0): number {
  const p = tzParts(ms, timezone);
  const wallMidnightUtc = Date.UTC(p.year, p.month - 1, p.day + addDays, 0, 0, 0);
  // 用目标日的偏移把「墙上 0 点」换回 UTC
  const guess = wallMidnightUtc - tzOffsetMs(ms, timezone);
  return guess - (tzOffsetMs(guess, timezone) - tzOffsetMs(ms, timezone));
}

function sameLocalDay(aMs: number, bMs: number, timezone: string): boolean {
  const a = tzParts(aMs, timezone);
  const b = tzParts(bMs, timezone);
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

/** 备注里的行动线索 → 按钮文案（与旧端上口径一致） */
export function actionPillLabel(note: string | undefined): string | undefined {
  const text = note ?? "";
  if (!CUE_RE.test(text)) return undefined;
  if (text.includes("订")) return "让它订";
  if (text.includes("准备")) return "帮我准备";
  if (text.includes("记得")) return "提醒我";
  return "让它办";
}

/** 无服务端计划、备注也没写字面提前量时的兜底预留（按事件场景） */
export function heuristicPrepMinutes(text: string): number {
  if (/机场|航班|乘机|值机|登机|候机|飞机/.test(text)) return 90;
  if (/高铁|火车站|动车|客运站|汽车站|码头|港口|候车/.test(text)) return 45;
  if (/医院|看牙|牙医|体检|复诊|门诊|看病|挂号|面试|考试|笔试|办证|签证|政务|银行/.test(text)) return 40;
  if (/聚餐|吃饭|晚饭|午饭|早饭|约会|咖啡|电影|演出|看展|展览|剧场|剧院|生日|婚礼|聚会|拜访/.test(text)) return 25;
  if (/健身|运动|跑步|游泳|瑜伽|球|上课|课程|培训/.test(text)) return 15;
  return 20;
}

/** 从任务里取「出发」提前量：reminderPlan 的 depart 段 > remindBeforeMinutes 最大值 */
export function departLeadFromTask(task: ScheduleTaskRecord): number | undefined {
  const stages = task.reminderPlan?.stages ?? [];
  for (const stage of stages) {
    const isDepart = stage.stage === "depart" || (stage.stage ?? "").startsWith("depart");
    if (!isDepart) continue;
    const m = Math.round(stage.offsetMinutes);
    if (m > 0 && m <= 180) return m;
  }
  let best: number | undefined;
  for (const raw of task.remindBeforeMinutes ?? []) {
    const m = Math.round(Number(raw));
    if (m > 0 && m <= 180 && (best === undefined || m > best)) best = m;
  }
  return best;
}

interface DerivedEntry {
  taskId: string;
  atMs: number;
  title: string;
  location: string;
  note: string;
  completed: boolean;
  departLeadMinutes?: number;
}

function taskTitle(task: ScheduleTaskRecord): string {
  return (task.shortTitle ?? task.reminderMessage ?? task.title ?? task.description ?? "").toString().trim();
}

function entriesOf(tasks: BoardTaskView[], rangeFromMs: number, timezone: string): DerivedEntry[] {
  const out: DerivedEntry[] = [];
  for (const task of tasks) {
    if (task.status === "cancelled") continue;
    // 重要日子物化出的年度提醒不进普通日程流（由「重要的日子」卡呈现）
    if (task.source === "important_date") continue;
    if (task.timeState === "tentative") continue;
    const title = taskTitle(task);
    if (!title) continue;
    const taskCompleted = task.status === "completed";
    const fired = new Set<number>();
    for (const raw of task.firedOccurrences ?? []) {
      const ms = Date.parse(raw);
      if (Number.isFinite(ms)) fired.add(ms);
    }
    const isos: string[] = [];
    for (const raw of task.occurrences ?? []) if (raw) isos.push(raw);
    if (isos.length === 0) {
      const iso = taskCompleted ? (task.lastRunAt ?? task.runAt) : (task.nextRunAt ?? task.runAt);
      if (iso) isos.push(iso);
    }
    const seen = new Set<number>();
    for (const iso of isos) {
      const atMs = Date.parse(iso);
      if (!Number.isFinite(atMs)) continue;
      if (atMs < rangeFromMs) continue;
      if (seen.has(atMs)) continue;
      seen.add(atMs);
      out.push({
        taskId: task.taskId,
        atMs,
        title,
        location: (task.location ?? "").trim(),
        note: (task.description ?? "").trim(),
        completed: fired.has(atMs) || (taskCompleted && fired.size === 0),
        departLeadMinutes: departLeadFromTask(task),
      });
    }
  }
  out.sort((a, b) => a.atMs - b.atMs);
  return out;
}

function isPast(e: DerivedEntry, nowMs: number): boolean {
  return e.completed || e.atMs <= nowMs;
}

/** 外出准备卡的出发时刻与预留分钟数 */
export function computePrep(
  entry: DerivedEntry,
  nowMs: number,
  timezone: string,
): { departAtMs: number; departMinutes: number; urgent: boolean } {
  const atParts = tzParts(entry.atMs, timezone);
  let departMinutes: number | undefined;
  let departAtMs: number | undefined;
  const hm = entry.note.match(/(\d{1,2})[:：](\d{2})\s*出发/);
  if (hm) {
    const hh = Number(hm[1]);
    const mm = Number(hm[2]);
    if (hh >= 0 && hh < 24 && mm >= 0 && mm < 60) {
      const offset = tzOffsetMs(entry.atMs, timezone);
      let candidate = Date.UTC(atParts.year, atParts.month - 1, atParts.day, hh, mm, 0) - offset;
      if (candidate > entry.atMs) candidate -= 24 * 60 * 60_000;
      const diff = Math.round((entry.atMs - candidate) / 60_000);
      if (diff > 0 && diff <= 180) {
        departMinutes = diff;
        departAtMs = candidate;
      }
    }
  }
  if (departAtMs === undefined) {
    const m = entry.note.match(/(\d+)\s*分钟/);
    if (m) {
      const v = Number(m[1]);
      if (Number.isFinite(v) && v > 0 && v <= 180) departMinutes = v;
    }
    if (departMinutes === undefined && entry.departLeadMinutes !== undefined) {
      departMinutes = entry.departLeadMinutes;
    }
    if (departMinutes === undefined) {
      departMinutes = heuristicPrepMinutes(`${entry.title} ${entry.location} ${entry.note}`);
    }
    departAtMs = entry.atMs - departMinutes * 60_000;
  }
  const minutes = departMinutes ?? heuristicPrepMinutes(`${entry.title} ${entry.location} ${entry.note}`);
  const departAt = departAtMs ?? entry.atMs - minutes * 60_000;
  const urgent = entry.atMs > nowMs && departAt <= nowMs + 60 * 60_000;
  return { departAtMs: departAt, departMinutes: minutes, urgent };
}

const IMPORTANT_LABEL_TYPE_SUFFIX: Record<string, string> = {
  birthday: "生日",
  anniversary: "纪念日",
  custom: "",
};

function importantLabel(day: ImportantDay): string {
  const suffix = IMPORTANT_LABEL_TYPE_SUFFIX[day.type] ?? "";
  if (!suffix || day.name.endsWith(suffix) || day.name.endsWith("纪念日")) return day.name;
  return `${day.name}${suffix}`;
}

export function buildScheduleBoard(input: BuildScheduleBoardInput): ScheduleBoard {
  const now = input.now ?? new Date();
  const nowMs = now.getTime();
  const timezone = input.timezone?.trim() || "Asia/Shanghai";
  const todayStartMs = startOfDayMs(nowMs, timezone);
  const tomorrowStartMs = startOfDayMs(nowMs, timezone, 1);
  const next7CutoffMs = startOfDayMs(nowMs, timezone, 8);
  const lookaheadMs = startOfDayMs(nowMs, timezone, 31);

  const entries = entriesOf(input.tasks ?? [], todayStartMs, timezone).filter((e) => e.atMs < lookaheadMs);

  const todayEntries = entries.filter((e) => e.atMs >= todayStartMs && e.atMs < tomorrowStartMs);
  const current = todayEntries.find((e) => !e.completed && e.atMs > nowMs) ?? null;

  // 出门准备：针对今日下一件有地点或备注的日程
  let prep: BoardPrepCard | null = null;
  if (current && (current.location.length > 0 || current.note.length > 0)) {
    const c = computePrep(current, nowMs, timezone);
    prep = {
      taskId: current.taskId,
      title: current.title,
      at: new Date(current.atMs).toISOString(),
      ...(current.location ? { location: current.location } : {}),
      ...(current.note ? { note: current.note } : {}),
      departAt: new Date(c.departAtMs).toISOString(),
      departMinutes: c.departMinutes,
      urgent: c.urgent,
    };
  }

  // 近日要事：明天起 7 个自然日内，只选「不同事件」且彼此至少间隔 24 小时。
  //  - 同一任务（含周期任务）只取最近一次未过期实例；
  //  - 不同任务若标题归一后相同，视为同一事件，只取最近一次；
  //  - 已入选事件前后 24 小时内不再塞第二件，避免同天扎堆/连续重复；
  //  - 事件之间按行动线索优先、再按时间升序排序。
  const MIN_NEXT7_GAP_MS = 24 * 60 * 60 * 1000;
  const normalizeEventKey = (title: string): string =>
    title.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
  const uniqueByEvent: DerivedEntry[] = [];
  const seenTask = new Set<string>();
  const seenEvent = new Set<string>();
  for (const e of entries) {
    if (e.atMs < tomorrowStartMs || e.atMs >= next7CutoffMs) continue;
    if (isPast(e, nowMs)) continue;
    if (e.taskId) {
      if (seenTask.has(e.taskId)) continue;
      seenTask.add(e.taskId);
    }
    const eventKey = normalizeEventKey(e.title);
    if (eventKey) {
      if (seenEvent.has(eventKey)) continue;
      seenEvent.add(eventKey);
    }
    uniqueByEvent.push(e);
  }
  uniqueByEvent.sort((a, b) => {
    const sa = CUE_RE.test(a.note) ? 0 : 1;
    const sb = CUE_RE.test(b.note) ? 0 : 1;
    if (sa !== sb) return sa - sb;
    return a.atMs - b.atMs;
  });
  const next7All: DerivedEntry[] = [];
  for (const e of uniqueByEvent) {
    if (next7All.some((kept) => Math.abs(kept.atMs - e.atMs) < MIN_NEXT7_GAP_MS)) continue;
    next7All.push(e);
  }
  const next7Items: BoardNext7Item[] = next7All.map((e) => {
    const pillLabel = actionPillLabel(e.note);
    return {
      taskId: e.taskId,
      title: e.title,
      at: new Date(e.atMs).toISOString(),
      ...(e.location ? { location: e.location } : {}),
      ...(e.note ? { note: e.note } : {}),
      ...(pillLabel ? { pillLabel } : {}),
    };
  });

  // 重要的日子：重要日子库（30 天窗口内，按剩余天数升序，最多 10 条）
  const importantDays: BoardImportantDayItem[] = (input.importantDays ?? [])
    .filter((d) => d.daysUntil >= 0 && d.daysUntil <= BOARD_IMPORTANT_WINDOW_DAYS)
    .sort((a, b) => a.daysUntil - b.daysUntil)
    .slice(0, 10)
    .map((d) => ({
      id: d.id,
      name: d.name,
      type: d.type,
      date: d.date,
      daysUntil: d.daysUntil,
      ...(d.relationship ? { relationship: d.relationship } : {}),
      ...(d.notes ? { notes: d.notes } : {}),
      label: importantLabel(d),
      ...(d.calendar === "lunar" ? { calendar: "lunar" as const } : {}),
      ...(d.sinceYear ? { sinceYear: d.sinceYear } : {}),
    }));

  // 待定时间：tentative 草稿（最多展示 2 条，total 记全量）
  const pendingAll = (input.tentativeTasks ?? []).filter((t) => t.status === "active");
  const pendingItems: BoardPendingItem[] = pendingAll.slice(0, 2).map((t) => ({
    taskId: t.taskId,
    title: taskTitle(t),
    ...(t.description ? { note: t.description } : {}),
    createdAt: t.createdAt,
  }));

  const slotOrder: string[] = [];
  if (prep && prep.urgent) slotOrder.push("prep");
  slotOrder.push("next7");
  if (prep && !prep.urgent) slotOrder.push("prep");
  if (importantDays.length > 0) slotOrder.push("mem");
  if (pendingAll.length > 0) slotOrder.push("todo");

  return {
    generatedAt: now.toISOString(),
    timezone,
    today: todayEntries.map((e) => ({
      taskId: e.taskId,
      title: e.title,
      at: new Date(e.atMs).toISOString(),
      ...(e.location ? { location: e.location } : {}),
      ...(e.note ? { note: e.note } : {}),
      completed: e.completed,
      ...(e.departLeadMinutes !== undefined ? { departLeadMinutes: e.departLeadMinutes } : {}),
    })),
    next7: { total: next7All.length, items: next7Items },
    prep,
    importantDays,
    pending: { total: pendingAll.length, items: pendingItems },
    slotOrder,
  };
}