// 日程感知传感器（schedule_sensor）—— 只追踪「今天还没发生的下一件」。
//
// 轮询 ScheduleTaskService 任务 → 按归属用户分组计算**当天**剩余日程 →
// 与上次快照比对，变化才产出 Signal（payload.nextEventMin 供仲裁层直读）。
// 零 LLM；这里只管状态追踪。2026-12-12 起临近日程不再由硬规则产出预告事件，
// 改为 nextEvent 进 AgentPulse 材料、Prompt 引导 Agent 自行判断（见 pulse_schedule_lead）。
//
// 视野纪律（2026-12-11 用户定调，对标主流提醒器）：主动面只扫「当前这一天」。
// 当天最后一条提醒到点响完，nextRunAt 已推进到明天——那属于明天的事，今天不再
// 报告、不再产出内容信号（只发一条无正文的 clear 信号把世界板 nextEvent 清掉）；
// 跨过本地零点后由 nextIntervalMs 唤醒重新纳入。这样「到点响完」不会被后面的
// 消费者误读成「日程有变 / 往后挪了」，也堵住了「响完再扫明天」这一类重复推送。
//
// 信号带 payload.intelSkip：日程是「状态」不是「新内容」。它已经有自己完整的
// 开口链路（提醒策略层 + AgentPulse 预告），再作为情报进评审会被说成「有新发现」。
// 典型事故：每天的游泳提醒到点响完，nextRunAt 推进到明天，传感器产出
// 「最近的是「游泳」（1440 分钟后）」→ 情报评审把它写成「日程往后挪了」再推一遍。
import type { ScheduleTaskRecord } from "../../services/schedule-task-service.js";
import { firstDisplayCopy } from "../../services/reminder-copy.js";
import type { ProactiveSensor, Signal } from "./types.js";

/**
 * 定时兜底间隔（2026-12-10 定稿）：日程扫描改为「事件驱动为主 + 低频兜底」。
 * 日程增删改/完成/取消/实例例外/周期推进都会经 ScheduleTaskService 的
 * setTaskChangeHandler → kernel.wake("schedule_upcoming") 立即唤醒采集；
 * 这个 24h 间隔只是上限——实际唤醒由 nextIntervalMs 卡到本地零点（见下），
 * 跨天后把「明天」重新纳入当天视野。
 * env SCHEDULE_SCAN_INTERVAL_MS 可覆写（>0 生效），便于灰度与测试。
 */
export const SCHEDULE_POLL_MS =
  Number(process.env.SCHEDULE_SCAN_INTERVAL_MS) > 0
    ? Number(process.env.SCHEDULE_SCAN_INTERVAL_MS)
    : 24 * 3600_000;

/** 任务缺省时区：日程写入侧同口径（见 ScheduleTaskService） */
const DEFAULT_SCHEDULE_TZ = "Asia/Shanghai";

/** 某时刻在指定时区的本地日期键（YYYY-MM-DD），用于判断「还是不是同一天」。 */
function localDateKey(ms: number, timezone?: string): string {
  const tz = timezone?.trim() || DEFAULT_SCHEDULE_TZ;
  try {
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(new Date(ms));
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

/**
 * 当天 24:00（本地墙钟）对应的 UTC 毫秒。当天最后一个提醒触发后，下一次
 * 实例落在明天——用它作为「今天」的硬边界，明天的实例不进今天的视野。
 */
function endOfLocalDayMs(ms: number, timezone?: string): number {
  const tz = timezone?.trim() || DEFAULT_SCHEDULE_TZ;
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).formatToParts(new Date(ms));
    const v: Record<string, number> = {};
    for (const p of parts) if (p.type !== "literal") v[p.type] = Number(p.value);
    const localAsUtc = Date.UTC(v.year, v.month - 1, v.day, (v.hour ?? 0) % 24, v.minute ?? 0, v.second ?? 0);
    const offsetMs = localAsUtc - ms;
    const nextMidnightLocalAsUtc = Date.UTC(v.year, v.month - 1, v.day + 1, 0, 0, 0);
    return nextMidnightLocalAsUtc - offsetMs;
  } catch {
    return ms + 24 * 3600_000;
  }
}

export type ScheduleSensorOptions = {
  listTasks: () => ScheduleTaskRecord[];
  pollIntervalMs?: number;
  nowFn?: () => number;
};

type NextEvent = { min: number; title: string };

/**
 * 人话刻度（2026-12-11 用户拍板）：分钟只用于 1 小时内，更长先给小时——
 * 「854 分钟后」没人能读，也不该被任何下游写进消息。按当天视野截断后
 * 最长也就十来个小时，不会出现跨天的大数。
 */
function formatLead(min: number): string {
  if (min <= 0) return "马上";
  if (min < 60) return `${min} 分钟后`;
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m === 0 ? `${h} 小时后` : `${h} 小时 ${m} 分钟后`;
}

export class ScheduleSensor implements ProactiveSensor {
  readonly id = "schedule_upcoming";
  readonly stream = "schedule" as const;
  readonly pollIntervalMs: number;
  /** 每个用户的指纹与"今天下一件"：日程是个人数据，不能共用一份快照 */
  private readonly lastFpByActor = new Map<string, string>();
  private readonly lastDayByActor = new Map<string, string>();
  private readonly lastNextByActor = new Map<string, NextEvent>();
  private readonly nowFn: () => number;

  constructor(private readonly opts: ScheduleSensorOptions) {
    this.pollIntervalMs = opts.pollIntervalMs ?? SCHEDULE_POLL_MS;
    this.nowFn = opts.nowFn ?? Date.now;
  }

  /** 距今天下一件事的分钟数（仲裁层 ContextSnapshot 直读；null = 今天没有日程了） */
  latest(actorId?: string): NextEvent | null {
    if (actorId) return this.lastNextByActor.get(actorId) ?? null;
    return this.lastNextByActor.values().next().value ?? null;
  }

  /**
   * 兜底唤醒卡到本地零点之后再采一次：日程视野按「当天」切，跨天必须重新
   * 把新的一天纳入，否则事件驱动的 24h 兜底会错过整天的临会提醒。
   */
  nextIntervalMs(): number {
    const now = this.nowFn();
    return Math.min(this.pollIntervalMs, Math.max(1000, endOfLocalDayMs(now) - now + 1000));
  }

  collect(_since: number): Signal[] {
    const now = this.nowFn();
    // 只看还在跑的：completed 的 nextRunAt 已为 null，paused 是用户主动停的，
    // 拿它们算"下一个日程"会给出一个不会发生的事。
    const groups = new Map<string, ScheduleTaskRecord[]>();
    for (const task of this.opts.listTasks()) {
      if (task.status !== "active") continue;
      // sessionId 即 actorId（调度器按用户订阅）；无归属的任务只在单用户装机下有意义
      const key = task.sessionId?.trim() ?? "";
      const bucket = groups.get(key);
      if (bucket) bucket.push(task);
      else groups.set(key, [task]);
    }
    // 本次没有任何活跃任务也要清掉旧快照，否则用户删完日程后 latest() 仍报旧事件
    for (const old of [...this.lastNextByActor.keys()]) {
      if (!groups.has(old)) this.lastNextByActor.delete(old);
    }
    for (const old of [...this.lastFpByActor.keys()]) {
      if (!groups.has(old)) this.lastFpByActor.delete(old);
    }
    for (const old of [...this.lastDayByActor.keys()]) {
      if (!groups.has(old)) this.lastDayByActor.delete(old);
    }

    const out: Signal[] = [];
    for (const [actorId, tasks] of groups) {
      const signal = this.collectGroup(actorId, tasks, now);
      if (signal) out.push(signal);
    }
    return out;
  }

  private collectGroup(actorId: string, tasks: ScheduleTaskRecord[], now: number): Signal | null {
    // 当天视野：每条任务按自己的时区取 24:00 边界，明天的实例不进今天。
    const today = tasks
      .map((t) => {
        // **重复任务（weekly/daily）必须读 nextRunAt**：runAt 是首次触发时刻，
        // 第一次响过之后它就成了过去，用 runAt 会让"每周三的课"在第二周起
        // 从世界板上彻底消失（依赖 nextEvent 的下游再也不认它）。
        const raw = t.nextRunAt ?? t.runAt;
        const runAt = typeof raw === "number" ? raw : Date.parse(String(raw));
        // 根修：标题所有来源都过同一个清洗/回退口。缺标题的任务直接不产信号——
        // 绝不能把 undefined/null 插值进 delta 再喂给主动消息评审。
        const title = firstDisplayCopy(t.title, t.shortTitle, t.reminderMessage, t.description);
        if (!Number.isFinite(runAt) || !title) return null;
        return { title, runAt, dayEnd: endOfLocalDayMs(now, t.timezone) };
      })
      .filter((v): v is { title: string; runAt: number; dayEnd: number } => v !== null);
    // 有任务但一个可用标题都没有：既不报「undefined」，也不谎报「今天没有日程」。
    if (tasks.length > 0 && today.length === 0) {
      this.lastNextByActor.delete(actorId);
      this.lastFpByActor.delete(actorId);
      this.lastDayByActor.delete(actorId);
      return null;
    }
    // 当天剩余：已响过 / 已过点 / 明天及以后的实例一律不算「今天的下一件」。
    const upcoming = today
      .filter((v) => v.runAt > now && v.runAt <= v.dayEnd)
      .sort((a, b) => a.runAt - b.runAt);

    const next = upcoming[0] ?? null;
    const min = next ? Math.round((next.runAt - now) / 60_000) : -1;
    if (next) this.lastNextByActor.set(actorId, { min, title: next.title });
    else this.lastNextByActor.delete(actorId);

    // 指纹：当天剩余任务集合（含时间）。跨天（自然日不同）视为重新建档，
    // 只报「下一个日程」而不报「日程有变」——零点不是用户的改期动作。
    const dayKey = localDateKey(now);
    const fpSource = upcoming.map((v) => `${v.title}@${v.runAt}`).sort().join("|");
    const prevFp = this.lastFpByActor.get(actorId);
    if (prevFp === fpSource) return null;
    const sameDay = prevFp !== undefined && this.lastDayByActor.get(actorId) === dayKey;
    this.lastFpByActor.set(actorId, fpSource);
    this.lastDayByActor.set(actorId, dayKey);

    // 今天已经没有安排了：只清状态，不产内容。delta 留空 → 情报桥按「无正文」
    // 直接跳过（连 intelSkip 都不依赖），任何下游都不会把它写成一句主动消息。
    // 指纹带日键：内核指纹缓存有界但不是只记上一条，常量指纹会让第二天的
    // 清除信号被当成重复丢掉。
    if (!next) {
      return {
        stream: this.stream,
        ...(actorId ? { actorId } : {}),
        at: now,
        fingerprint: `schedule:${actorId}:clear@${dayKey}`,
        salience: "low",
        payload: {
          nextEventMin: null,
          nextTitle: "",
          nextRunAt: null,
          dayScope: "today",
          cleared: true,
          intelSkip: true,
        },
      };
    }
    return {
      stream: this.stream,
      ...(actorId ? { actorId } : {}),
      at: now,
      fingerprint: `schedule:${actorId}:${fpSource}`,
      salience: sameDay ? "medium" : "low",
      delta: sameDay
        ? `日程有变：最近的是「${next.title}」（${formatLead(min)}）`
        : `下一个日程：「${next.title}」（${formatLead(min)}）`,
      payload: {
        nextEventMin: min,
        nextTitle: next.title,
        nextRunAt: next.runAt,
        dayScope: "today",
        // 状态追踪信号不进情报判断（见文件头）：提醒刚响完的周期推进不能被
        // 情报评审当成「新发现」再开口一次（还会带一个没有语境的「N 分钟后」）。
        intelSkip: true,
      },
    };
  }
}
