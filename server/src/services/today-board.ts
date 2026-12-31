// 今日看板 v2（2026-12-30 用户定调）
//
// 历史：
//  - 2026-11-23 首版：下一件事 → 待取件 → 今天到期 → 安心话，供常驻通知与桌面小组件共读；
//  - 2026-12-12 收成一句固定安心话（日程/快递/账单三档整条删除）；
//  - 2026-12-30 恢复并升级为 v2：桌面小组件（2×2 / 4×2，数字人定格帧 + 当前/下一件 + 轮播）
//    需要结构化数据，常驻通知仍读旧的两行字段（title/text/lines），一并保留。
//
// 原则不变：**排序、文案、脱敏都在服务端算完**，客户端（Android RemoteViews / Dart）
// 只贴字，不再各拼一套业务逻辑。金额一律不上看板（§5.3 隐私默认）。
//
// 数据源（缺哪个就少哪一档，绝不报错）：
//   日程  ScheduleTaskService.listTaskViewsForActor   → 现在进行中 / 下一件 / 今日进度
//   账单  BillParcelLedger（bill）                    → 轮播「到期」提醒（不带金额）
//   包裹  BillParcelLedger（parcel）                  → 轮播「待取件 / 取件码」
//   重要日子 ImportantDateService.upcoming            → 轮播「生日 / 纪念日」
import { isTriviaTask, type ScheduleTaskRecord } from "./schedule-task-service.js";
import type { BillParcelEntry, BillParcelListQuery } from "./bill-parcel-ledger.js";
import type { ImportantDay } from "./important-days-shared.js";

/** 看板使用的任务视图（含窗口内展开的实例，同 ScheduleTaskService.listTaskViewsForActor） */
export type BoardTaskView = ScheduleTaskRecord & {
  occurrences: string[];
  firedOccurrences: string[];
};

export type TodayBoardLineKind = "next_event" | "parcel_pending" | "bill_due" | "anniversary" | "idle";

export type TodayBoardLine = {
  kind: TodayBoardLineKind;
  /** 一行正文，客户端直接贴 */
  text: string;
  /** 可定位的业务实体（日程 taskId / 台账条目 id） */
  ref?: string;
};

/** 小组件「现在 / 下一件」槽位 */
export type WidgetSlot = {
  kind: "event" | "reminder";
  title: string;
  /** 地点（可为空） */
  place?: string;
  /** 开始时刻（epoch ms） */
  startMs: number;
  /** 结束时刻（epoch ms）；仅带时长的日程才有 = 进行中判定依据 */
  endMs?: number;
  taskId?: string;
};

export type WidgetTickerKind = "parcel" | "bill" | "anniversary";

/** 小组件轮播条的一条提醒（服务端排好序，客户端只贴字 + 按 kind 选图标） */
export type WidgetTickerItem = {
  kind: WidgetTickerKind;
  text: string;
  /** 点击深链落点（与 Android EXTRA_ROUTE / Dart WidgetNav 同一口径） */
  route: "parcel" | "bill" | "schedule";
  ref?: string;
};

export type TodayBoard = {
  ok: true;
  /** 帧版本：2 = 结构化看板（小组件 v2）；旧客户端只读 title/text/lines 仍兼容 */
  v: 2;
  updatedAt: number;
  /** 问候语（按服务器本地钟点：早上好 / 下午好 / 晚上好 / 夜深了） */
  greeting: string;
  /** 管家一句话（空态 / 2×2 空态 / 4×2 空态用） */
  say: string;
  now: WidgetSlot | null;
  next: WidgetSlot | null;
  ticker: WidgetTickerItem[];
  /** 今日进度（非 trivia 的今日事项数 + 已发生数）；今天没有事项时为 null */
  progress: { done: number; total: number } | null;
  /** 常驻通知标题（一行） */
  title: string;
  /** 常驻通知正文（一行） */
  text: string;
  /** 全部展示行（常驻通知旧字段，按优先级排序） */
  lines: TodayBoardLine[];
  /** 常驻通知「下一件事」兼容字段；没有下一件事时整个字段缺席 */
  nextEvent?: { taskId: string; title: string; startMs: number; startLabel: string };
};

export type TodayBoardDeps = {
  scheduleTasks: {
    listTaskViewsForActor(
      actorId: string,
      sessionKey: string | null | undefined,
      range?: { from?: string; to?: string },
    ): BoardTaskView[];
  };
  /** 账单/快递台账（未装配时只报日程，不报错） */
  ledger?: { list(query: BillParcelListQuery): BillParcelEntry[] } | null;
  /** 重要日子（未装配时不报纪念日，不报错） */
  importantDates?: {
    upcoming(actorId: string, opts?: { now?: Date; windowDays?: number; max?: number }): ImportantDay[];
  } | null;
};

const DAY_MS = 24 * 60 * 60_000;

function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 24 小时内时刻 → "15:00" */
function hhmm(ms: number): string {
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 倒计时口语化：马上 / 40 分钟 / 1 小时 20 分 / 3 小时 */
export function countdownLabel(msUntilStart: number): string {
  if (msUntilStart <= 60_000) return "马上";
  const totalMin = Math.round(msUntilStart / 60_000);
  if (totalMin < 60) return `还有 ${totalMin} 分钟`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m === 0 ? `还有 ${h} 小时` : `还有 ${h} 小时 ${m} 分`;
}

/** 问候语（按本地钟点） */
export function greetingFor(ms: number): string {
  const h = new Date(ms).getHours();
  if (h < 5) return "夜深了";
  if (h < 9) return "早上好";
  if (h < 12) return "上午好";
  if (h < 14) return "中午好";
  if (h < 18) return "下午好";
  if (h < 23) return "晚上好";
  return "夜深了";
}

type Occurrence = WidgetSlot & {
  /** 该实例已触发 / 任务已完成 */
  done: boolean;
  /** trivia（喝水、节律这类系统自造轻提醒）：不进 now/next/进度 */
  trivial: boolean;
};

function taskTitle(task: ScheduleTaskRecord): string {
  return (task.shortTitle?.trim() || task.title?.trim() || task.description || "事项").trim();
}

/** 把一个任务视图在 [fromMs, toMs) 内的每一次实例摊平成 Occurrence */
function expandOccurrences(views: BoardTaskView[], fromMs: number, toMs: number): Occurrence[] {
  const out: Occurrence[] = [];
  for (const v of views) {
    if (v.status !== "active" && v.status !== "completed") continue;
    if (v.timeState === "tentative") continue;
    // 重要日子物化的年度提醒不混进日程槽位：它由 anniversary 轮播单独报
    if (v.source === "important_date") continue;
    const fired = new Set(v.firedOccurrences ?? []);
    const durationMin = Math.max(0, Number(v.durationMinutes ?? 0));
    const trivial = isTriviaTask(v);
    const lastRunMs = Date.parse(v.lastRunAt ?? "");
    for (const iso of v.occurrences ?? []) {
      const startMs = Date.parse(iso);
      if (!Number.isFinite(startMs) || startMs < fromMs || startMs >= toMs) continue;
      out.push({
        kind: v.kind === "reminder" ? "reminder" : "event",
        title: taskTitle(v),
        ...(v.location?.trim() ? { place: v.location.trim() } : {}),
        startMs,
        ...(durationMin > 0 ? { endMs: startMs + durationMin * 60_000 } : {}),
        taskId: v.taskId,
        done: v.status === "completed" || fired.has(iso) || (Number.isFinite(lastRunMs) && startMs <= lastRunMs),
        trivial,
      });
    }
  }
  out.sort((a, b) => a.startMs - b.startMs);
  return out;
}

function toSlot(o: Occurrence): WidgetSlot {
  return {
    kind: o.kind,
    title: o.title,
    ...(o.place ? { place: o.place } : {}),
    startMs: o.startMs,
    ...(o.endMs ? { endMs: o.endMs } : {}),
    ...(o.taskId ? { taskId: o.taskId } : {}),
  };
}

/** 待取件（未 resolve 的 parcel 条目）：一件时直接给取件码，多件报数并带最近一条的取件码 */
function parcelTicker(deps: TodayBoardDeps, actorId: string): WidgetTickerItem | null {
  let list: BillParcelEntry[] = [];
  try {
    list =
      deps.ledger
        ?.list({ actorId, category: "parcel", limit: 200 })
        .filter((e) => !e.resolvedAt)
        .sort((a, b) => b.occurredAt - a.occurredAt) ?? [];
  } catch {
    list = [];
  }
  if (list.length === 0) return null;
  if (list.length === 1) {
    const only = list[0];
    const code = only.pickupCode?.trim();
    const place = only.carrier?.trim();
    const where = place ? `${place} ` : "";
    return {
      kind: "parcel",
      text: code ? `${where}1 件待取 · 取件码 ${code}` : `${where}1 件快递待取`,
      route: "parcel",
      ref: only.id,
    };
  }
  const latest = list[0];
  const code = latest.pickupCode?.trim();
  return {
    kind: "parcel",
    text: code ? `${list.length} 件待取 · 最近取件码 ${code}` : `${list.length} 件快递待取`,
    route: "parcel",
    ref: latest.id,
  };
}

/** 3 天内到期的账单（只报什么到期，金额不上看板） */
function billTicker(deps: TodayBoardDeps, actorId: string, now: number): WidgetTickerItem | null {
  const dayStart = startOfDay(now);
  const until = dayStart + 3 * DAY_MS;
  let list: BillParcelEntry[] = [];
  try {
    list =
      deps.ledger
        ?.list({ actorId, category: "bill", limit: 200 })
        .filter((e) => !e.resolvedAt && e.occurredAt >= dayStart && e.occurredAt < until)
        .sort((a, b) => a.occurredAt - b.occurredAt) ?? [];
  } catch {
    list = [];
  }
  if (list.length === 0) return null;
  const only = list[0];
  const type = (only.billType || only.title || "账单").replace(/\s*\d[\d,.]*\s*元?$/, "").trim() || "账单";
  const diff = Math.round((startOfDay(only.occurredAt) - dayStart) / DAY_MS);
  const when = diff <= 0 ? "今天到期" : diff === 1 ? "明天到期" : `${diff} 天后到期`;
  return { kind: "bill", text: `${type} ${when}`, route: "bill", ref: only.id };
}

/** 3 天内的生日 / 纪念日 */
function anniversaryTicker(deps: TodayBoardDeps, actorId: string, now: number): WidgetTickerItem | null {
  let days: ImportantDay[] = [];
  try {
    days = deps.importantDates?.upcoming(actorId, { now: new Date(now), windowDays: 3, max: 1 }) ?? [];
  } catch {
    days = [];
  }
  const d = days[0];
  if (!d) return null;
  const suffix = d.type === "birthday" ? "生日" : d.type === "anniversary" ? "纪念日" : "";
  const label = suffix && !d.name.includes(suffix) ? `${d.name}${suffix}` : d.name;
  const when = d.daysUntil <= 0 ? "今天是" : d.daysUntil === 1 ? "明天是" : `${d.daysUntil} 天后是`;
  return { kind: "anniversary", text: `${when}${label}`, route: "schedule", ref: d.id };
}

/** 管家一句话（空态 / 2×2 空态 / 4×2 空态）：确定性模板，不额外调 LLM */
function composeSay(now: number, current: WidgetSlot | null, next: WidgetSlot | null): string {
  const h = new Date(now).getHours();
  if (h >= 23 || h < 5) return "夜深了，早点休息，明天的事我来盯。";
  if (current && next) {
    return `「${current.title}」还在进行，${hhmm(next.startMs)} 还有「${next.title}」，别忘时间。`;
  }
  if (current) {
    return `「${current.title}」正在进行${current.place ? ` · ${current.place}` : ""}，安心忙完。`;
  }
  if (next) {
    return `下一件是 ${hhmm(next.startMs)} 的「${next.title}」${next.place ? ` · ${next.place}` : ""}，我都记着呢。`;
  }
  return "今天没什么事了，有事随时喊我。";
}

/**
 * 组装看板 v2。`title`/`text` 是常驻通知那两行字；结构化字段给桌面小组件（2×2 / 4×2）。
 */
export function buildTodayBoard(deps: TodayBoardDeps, actorId: string, now = Date.now()): TodayBoard {
  const dayStart = startOfDay(now);
  const dayEnd = dayStart + DAY_MS;

  // ── ① 今天的日程实例 ────────────────────────────────────────────────
  let todayViews: BoardTaskView[] = [];
  try {
    todayViews = deps.scheduleTasks.listTaskViewsForActor(actorId, undefined, {
      from: new Date(dayStart).toISOString(),
      to: new Date(dayEnd).toISOString(),
    });
  } catch {
    todayViews = [];
  }
  const todayOcc = expandOccurrences(todayViews, dayStart, dayEnd);
  const main = todayOcc.filter((o) => !o.trivial);

  const currentOcc = main.filter((o) => o.endMs && o.startMs <= now && now < o.endMs).at(-1) ?? null;
  let nextOcc: Occurrence | null = main.find((o) => o.startMs > now) ?? null;

  // 今天没有下一件：看未来 24 小时内最近的一件（例如明天一早的航班）
  if (!nextOcc) {
    try {
      const laterViews = deps.scheduleTasks.listTaskViewsForActor(actorId, undefined, {
        from: new Date(now + 1).toISOString(),
        to: new Date(now + DAY_MS).toISOString(),
      });
      const later = expandOccurrences(laterViews, now + 1, now + DAY_MS).filter((o) => !o.trivial);
      nextOcc = later.find((o) => o.startMs > now) ?? null;
    } catch {
      nextOcc = null;
    }
  }

  const nowSlot = currentOcc ? toSlot(currentOcc) : null;
  const nextSlot = nextOcc ? toSlot(nextOcc) : null;

  // ── ② 今日进度 ──────────────────────────────────────────────────────
  const progress = main.length > 0
    ? { done: main.filter((o) => o.done).length, total: main.length }
    : null;

  // ── ③ 轮播池：快递 → 账单 → 重要日子 ─────────────────────────────────
  const ticker: WidgetTickerItem[] = [];
  const parcel = parcelTicker(deps, actorId);
  if (parcel) ticker.push(parcel);
  const bill = billTicker(deps, actorId, now);
  if (bill) ticker.push(bill);
  const anniversary = anniversaryTicker(deps, actorId, now);
  if (anniversary) ticker.push(anniversary);

  const say = composeSay(now, nowSlot, nextSlot);

  // ── ④ 常驻通知旧字段（title / text / lines）───────────────────────────
  const lines: TodayBoardLine[] = [];
  const anchor = nextOcc ?? currentOcc;
  if (anchor) {
    const label = hhmm(anchor.startMs);
    const cIdx = nextOcc
      ? `${label} ${anchor.title} · ${countdownLabel(anchor.startMs - now)}`
      : `${label} ${anchor.title} · 进行中`;
    lines.push({ kind: "next_event", text: cIdx, ref: anchor.taskId });
  }
  if (parcel) lines.push({ kind: "parcel_pending", text: parcel.text, ref: parcel.ref });
  if (bill) lines.push({ kind: "bill_due", text: bill.text, ref: bill.ref });
  if (anniversary) lines.push({ kind: "anniversary", text: anniversary.text, ref: anniversary.ref });
  if (lines.length === 0) lines.push({ kind: "idle", text: "有事随时叫我" });

  let title: string;
  let text: string;
  if (anchor) {
    title = `${hhmm(anchor.startMs)} ${anchor.title}`;
    text = lines.slice(1).map((l) => l.text).join(" · ") || "今天没有别的事了";
  } else {
    title = lines[0]?.text ?? "有事随时叫我";
    text = lines.length > 1 ? `另有 ${lines.length - 1} 项待办` : "管家在";
  }

  const nextEvent = nextOcc
    ? {
        taskId: nextOcc.taskId ?? "",
        title: nextOcc.title,
        startMs: nextOcc.startMs,
        startLabel: hhmm(nextOcc.startMs),
      }
    : undefined;

  return {
    ok: true,
    v: 2,
    updatedAt: now,
    greeting: greetingFor(now),
    say,
    now: nowSlot,
    next: nextSlot,
    ticker,
    progress,
    title,
    text,
    lines,
    ...(nextEvent ? { nextEvent } : {}),
  };
}