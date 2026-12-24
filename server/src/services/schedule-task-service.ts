import { getDataDir } from "../config/data-dir.js";
import { randomUUID } from "crypto";
import { lookup } from "dns/promises";
import { mkdir, readFile, writeFile } from "fs/promises";
import { isIP } from "net";
import { dirname, join } from "path";

import {
  ResourceNotFoundError,
  requireOwnedSessionKey,
  sessionKeyBelongsToActor,
} from "../security/session-ownership.js";
import { backgroundRuntime } from "./background-scheduler.js";
import { buildReminderPolicy, type ScheduleHabitHints, type ReminderPolicyPlan } from "./schedule-reminder-policy.js";
import {
  advanceOffsetsOf,
  advanceStagesOfPlan,
  buildReminderPlan,
  formatDurationZh,
  mainStageOf,
  normalizeAdvanceRemindersInput,
  type AdvanceReminderInput,
  type ReminderPlan,
  type ReminderPlanStage,
  type ReminderShape,
} from "./reminder-plan.js";
import {
  cleanDisplayText,
  extractReminderSubject,
  isEchoLikeReminderCopy,
  isPlaceholderCopy,
} from "./reminder-copy.js";
import type { RouteEstimate } from "./route-duration-service.js";
import { expandTaskOccurrenceTimes } from "./schedule-recurrence-expand.js";
import {
  buildRule,
  expandRuleOccurrences,
  nextRuleOccurrenceMs,
  type RuleOccurrence,
} from "./schedule-rule.js";

export type ScheduleRecurrence = "none" | "daily" | "weekly" | "yearly" | "cron";
export type ScheduleTaskKind = "reminder" | "action" | "weather_brief" | "agent_task";
export type ScheduleTaskStatus = "active" | "paused" | "completed" | "cancelled" | "failed";
export type ScheduleRunStatus = "success" | "failed" | "missed";

/**
 * 任务分类：itinerary=行程/正事（会议、约会、截止等，进「今日安排」展示）；
 * trivia=生活琐事提醒（喝水、睡觉、活动身体等，只做后台到点提醒，不进「今日安排」）。
 * 缺省（含旧数据）按 itinerary 处理，保证展示兜底。
 */
export type ScheduleTaskCategory = "itinerary" | "trivia";

/** 节律任务标记前缀（旧数据无 category 时的兜底识别） */
export const RHYTHM_MARK = "[节律提醒:";

/** 宽松解析外部输入（工具参数/HTTP body）中的分类字段，非法值回退 undefined（=按 itinerary 展示）。 */
export function parseScheduleTaskCategory(value: unknown): ScheduleTaskCategory | undefined {
  const v = String(value ?? "").trim();
  return v === "itinerary" || v === "trivia" ? v : undefined;
}

/** 是否为「仅后台提醒、不进今日安排」的任务：显式 trivia 分类，或旧数据带节律标记。 */
export function isTriviaTask(
  task: Pick<ScheduleTaskRecord, "category" | "description">,
): boolean {
  return task.category === "trivia" || task.description.startsWith(RHYTHM_MARK);
}

export type ScheduleActionConfig = {
  url: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers?: Record<string, string>;
  body?: unknown;
};

export type ScheduleAgentTaskConfig = {
  prompt: string;
  accessMode?: "sandbox" | "full";
};

export type ScheduleTaskRecord = {
  taskId: string;
  sessionId: string;
  title?: string;
  /** 简洁展示标题（用于「今日安排」等紧凑列表，创建时由 LLM 在同一个调用里生成，区别于完整 title / reminderMessage） */
  shortTitle?: string;
  description: string;
  kind: ScheduleTaskKind;
  category?: ScheduleTaskCategory;
  recurrence: ScheduleRecurrence;
  timezone: string;
  runAt: string;
  nextRunAt: string | null;
  cronExpression?: string;
  /**
   * 重复规则唯一真源（RRULE 子集，见 schedule-rule.ts）。
   * recurrence/cronExpression 保留为兼容字段与输入格式，时间计算一律以它为准；
   * 老数据在 load 时按 runAt + 枚举惰性补齐。
   */
  rule?: string;
  /** 被跳过的实例（ISO，按规则本应触发的时刻对齐）——「这周三不去」。 */
  excludedOccurrences?: string[];
  /** 单次改期：把某一次挪到别的时刻，规则其余实例不变。 */
  occurrenceOverrides?: Array<{ originalAt: string; at: string }>;
  webhookToken?: string;
  status: ScheduleTaskStatus;
  reminderMessage?: string;
  action?: ScheduleActionConfig;
  agentTask?: ScheduleAgentTaskConfig;
  /** 连续失败计数（成功清零）：重试退避与死信停摆的判定依据 */
  consecutiveFailures?: number;
  /** 最近一次失败摘要（退避展示与死信通知用） */
  lastError?: string;
  /** 事件时长（分钟）；0/缺省 = 时间点提醒（无区间）。用于冲突检测与「今日安排」区间展示。 */
  durationMinutes?: number;
  /** 提前量提醒（分钟数组）：输入兼容/回执投影；执行唯一真源是 reminderPlan。 */
  remindBeforeMinutes?: number[];
  /** 事件地点（如「协和医院」「首都机场T3」）：提醒策略层据此估算路程并安排出发预留。 */
  location?: string;
  /** 提醒形态（2026-12-24 架构改造）：point=纯时刻提醒只触发主提醒一次；event=事件预约可带提前段。 */
  reminderShape?: ReminderShape;
  /**
   * 分级提醒计划唯一真源（2026-12-24 架构改造）：
   *  - main stage 恒在；advance stages 仅由 Agent 显式传入（或来源显式提前量/存量迁移）产生；
   *  - 服务端不再在 create/update 时用确定性规则自动追加提前段；
   *  - 改期/事件时间变化时各段按相对偏移自动平移（默认行为，无需确认）。
   */
  reminderPlan?: ReminderPlan;
  /** 本周期已发出的提前段 stageId（主触发后重置）；提前段已发记录的唯一真源。 */
  firedStageIds?: string[];
  /** 来源标记：manual=用户/LLM 直建；booking=预订下单联动；ics=日历订阅导入；email=票务邮件提取；sms=票务/预约短信提取；important_date=重要日子库物化出的年度提醒。 */
  source?: "manual" | "booking" | "ics" | "email" | "ingest" | "sms" | "important_date";
  /**
   * 时间状态（2026-12-24）：tentative=还没定时间的待定事项（不入今天/近日要事/提醒调度，
   * 只在「待定时间」卡片展示，确认时间后置 confirmed 并补 runAt）。
   */
  timeState?: "tentative" | "confirmed";
  /** 关联外部/源记录 id：source=important_date 时为重要日子 id（删除级联/反向同步）；source=ics 时为「uid/occurrenceStartMs」事件键。 */
  sourceRefId?: string;
  /** 关联的本地预订订单号（source=booking 时写入，用于取消/改期反向同步）。 */
  sourceBookingOrderId?: string;
  /**
   * 关联的设备本地闹钟 id（calendar.create 带 alarmIntent=true 时双写出来的那条）。
   * 没有它 = 删日程只删一半：alarm 留在 alarms.json 里，手机 AlarmManager 到点照响。
   * 删除/改期/暂停都靠它级联，存量任务为空靠 label+nextRunAt 反查兜底。
   */
  linkedAlarmId?: string;
  createdAt: string;
  updatedAt: string;
  lastRunAt?: string;
};

export type ScheduleTaskRun = {
  runId: string;
  taskId: string;
  plannedAt: string;
  startedAt: string;
  endedAt: string;
  status: ScheduleRunStatus;
  output?: unknown;
  error?: string;
};

type PersistedScheduleState = {
  tasks?: ScheduleTaskRecord[];
  runs?: ScheduleTaskRun[];
};

export type CreateScheduleTaskInput = {
  sessionId: string;
  title?: string;
  shortTitle?: string;
  description: string;
  kind: ScheduleTaskKind;
  category?: ScheduleTaskCategory;
  runAt?: string;
  recurrence: ScheduleRecurrence;
  timezone?: string;
  cronExpression?: string;
  webhookToken?: string;
  reminderMessage?: string;
  action?: ScheduleActionConfig;
  agentTask?: ScheduleAgentTaskConfig;
  durationMinutes?: number;
  remindBeforeMinutes?: number[];
  /** 显式提前段（Agent 决策）：[{ offsetMinutes, stage?, label?, message, reason? }]；空数组=清空提前段 */
  advanceReminders?: AdvanceReminderInput[];
  reminderShape?: ReminderShape;
  location?: string;
  source?: "manual" | "booking" | "ics" | "email" | "ingest" | "sms" | "important_date";
  timeState?: "tentative" | "confirmed";
  sourceBookingOrderId?: string;
  sourceRefId?: string;
};

export type UpdateScheduleTaskInput = {
  title?: string;
  shortTitle?: string;
  description?: string;
  category?: ScheduleTaskCategory;
  recurrence?: ScheduleRecurrence;
  runAt?: string;
  timezone?: string;
  cronExpression?: string | null;
  webhookToken?: string | null;
  reminderMessage?: string;
  action?: ScheduleActionConfig;
  agentTask?: ScheduleAgentTaskConfig;
  durationMinutes?: number;
  remindBeforeMinutes?: number[];
  /** 显式提前段（Agent 决策）：传 [] 表示清空所有提前段（回到纯时刻提醒） */
  advanceReminders?: AdvanceReminderInput[];
  reminderShape?: ReminderShape;
  location?: string;
  status?: Extract<ScheduleTaskStatus, "active" | "paused" | "cancelled">;
  /** 待定 → 确认（补 runAt 后置 confirmed，重新进入调度与普通日程列表） */
  timeState?: "tentative" | "confirmed";
};

export type WeatherBriefHandler = (task: ScheduleTaskRecord) => Promise<Record<string, unknown>>;

/**
 * 提醒触达上下文：
 *   - preReminder：提前量分段提醒（睡前备忘/起床闹钟/该出门了…）。语义是「预告」，
 *     客户端走轻触达（灵动岛），不走到点弹窗；
 *   - 缺省（到点）：任务到点时的一次提醒，客户端走到点弹窗（桌面原生玻璃卡）。
 */
export type ScheduleReminderOptions = {
  preReminder?: boolean;
  /** 提前段稳定身份（ReminderPlan.stageId）——多段预告按段区分 messageId/台账 */
  stageId?: string;
  stageLabel?: string;
  /** 非落库的即时补推（重要日子晚发现）：走同一条 reminderHandler，但不挂依赖真实任务的按钮 */
  adHoc?: boolean;
};

export type ScheduleReminderHandler = (
  task: ScheduleTaskRecord,
  message: string,
  options?: ScheduleReminderOptions,
) => Promise<void>;

export type AgentTaskHandler = (task: ScheduleTaskRecord) => Promise<Record<string, unknown>>;
export type ScheduleTaskChangeAction = "created" | "updated" | "deleted";
export type ScheduleTaskChangeHandler = (
  action: ScheduleTaskChangeAction,
  task: ScheduleTaskRecord,
) => void | Promise<void>;

/** 宽松解析时长（分钟）：非法/越界回退 undefined；0 视为无区间。 */
export function normalizeDurationMinutes(value: unknown): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  return Math.min(Math.round(n), 24 * 60 * 7);
}

/** 宽松解析提前量数组（分钟）：过滤非法值、去重、倒序（大偏移在前），最多 5 个。 */
export function normalizeRemindBeforeMinutes(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<number>();
  for (const raw of value.slice(0, 5)) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0 && n <= 24 * 60 * 7) seen.add(Math.round(n));
  }
  if (seen.size === 0) return undefined;
  return [...seen].sort((a, b) => b - a);
}

/** 任务在给定起点时刻的结束时刻（UTC ms）；无 durationMinutes 时 = 起点（零长区间）。 */
export function taskEndMs(startMs: number, durationMinutes?: number): number {
  return startMs + (durationMinutes && durationMinutes > 0 ? durationMinutes : 0) * 60_000;
}

/**
 * 分级提醒策略的适用面：单次提醒类正事。
 * ics 日历事件原被排除（「外部日历自带提醒」），但事件本身并无提醒数据——
 * 岛的提前预示此前靠客户端关键词 Timer 撑着；该客户端调度器已按
 * 「提醒统一信服务端」定调（2026-10-05）删除，ics 纳入本策略补位。
 */

function isReminderPolicyEligible(
  task: Pick<
    ScheduleTaskRecord,
    "kind" | "recurrence" | "category" | "source" | "status"
  >,
): boolean {
  return (
    task.kind === "reminder" &&
    task.recurrence === "none" &&
    task.status === "active" &&
    task.category !== "trivia"
  );
}

/**
 * 同一次创建意图的 runAt 锚点容差：程序层确定性创建与模型工具调用解析的是同一句
 * 用户原话，锚点差异只会来自毫秒级解析抖动，超过该值即视为两次独立创建。
 */
const DUPLICATE_RUN_AT_TOLERANCE_MS = 60_000;
/** 失败重试退避：60s 起步指数退避，封顶 30min（agent_task 每次重试都是完整 LLM 回合） */
const RETRY_BACKOFF_BASE_MS = 60_000;
const RETRY_BACKOFF_MAX_MS = 30 * 60_000;
/** 连续失败达到该次数 → 死信停摆（status=failed 停止调度 + 一次性通知），env 可调 */
const DEAD_LETTER_AFTER_FAILURES = Math.max(
  1,
  Number.parseInt(process.env.SCHEDULE_TASK_MAX_CONSECUTIVE_FAILURES ?? "", 10) || 5,
);

/**
 * 迟跑判定：实际执行晚于计划时间超过该阈值（默认 5 分钟，env 可调）视为
 * runtime 离线跨过了触发点（重启补跑）→ 不执行，记 status=missed 的 run 并
 * 一次性通知。日程提醒的价值锚在时刻本身，迟到的「到点了」比不提醒更误导；
 * 阈值内（tick 间隔/重启抖动）照常执行。
 */
const MISSED_LAG_MS =
  Math.max(
    1,
    Number.parseInt(process.env.SCHEDULE_TASK_MISSED_LAG_MINUTES ?? "", 10) || 5,
  ) * 60_000;

/** 内容归一化：去全部空白 + 小写，跨创建路径（程序层/工具/HTTP）对同一句话稳定可比。 */
function normalizeScheduleContent(value: string | undefined): string {
  return (value ?? "").trim().toLowerCase().replace(/\s+/g, "");
}

/**
 * 提醒事项签名：同一次创建在不同写入方落库的 description 形态不同——规则路径存
 * 带时间的原句（「今天18:00提醒我去游泳」），模型工具路径存干净事项（「去游泳」），
 * reminderMessage 也各由不同模型写一套。按字面比对会让同一次意图落成两条到点提醒
 * （2026-11-01 实证：同一句「6点提醒我去游泳」先后经两个创建工具，建出两条
 * 18:00 任务；当天已把这些工具收口为唯一 calendar.create）。这里统一剥成「事项」再比。
 */
function reminderSubjectKey(description: string, shortTitle?: string): string {
  const subject = extractReminderSubject(description);
  return normalizeScheduleContent(subject || shortTitle?.trim() || "");
}

/**
 * 出发段升档容忍带（分钟）：出发段本就设计在「剩余时间≈路程」的时刻触发，
 * 升档只针对「实时路程显著恶化或触发已迟到」——实时路程超过 剩余时间+容忍带
 * 才升档到点弹窗，准点触发（剩余≈路程）永远走轻触达。容忍带吸收 tick 间隔
 * 与路况小幅波动。
 */
const DEPART_ESCALATE_SLACK_MIN = 5;

/**
 * 日程服务装配选项。
 *
 * `now` 是**统一时间源**：调度链路里所有「当前时间」（未来时间闸、迟跑判定、
 * 退避基准、周期推进基准）都必须走它，禁止直接 `Date.now()`。
 * 教训：注入了冻结时钟的测试，一旦服务内部偷读真实时钟，真实时间越过 fixture
 * 日期后就会集体失效（时间炸弹）——表现为「不物化 / 预算 spent=0」这类
 * 看似功能缺失、实为时基不一致的失败。
 */
export type ScheduleTaskServiceOptions = {
  /** 时间源注入（测试/回放用）；缺省读真实时钟。 */
  now?: () => Date;
  /**
   * 持久化路径。**构造时快照**，服务生命周期内不再变化。
   *
   * 为什么不在每次 persist 时读 `SCHEDULE_TASKS_FILE`：测试会连续创建多个实例
   * 并各自换目录，残留实例的异步 persist 会跟着新的 env 写到**下一个测试**的
   * 文件上，两个实例并发写同一路径，Windows 上直接 `EPERM`（表现为随机红灯）。
   * 路径本就该是实例的属性，不是进程的全局状态。
   */
  persistPath?: string;
};

/**
 * 提醒展示文案契约（落库闸口，2026-10-21 根修「的11点03分提醒我吃饭」类回声）：
 * shortTitle/reminderMessage 是展示文案，不是原句回声。模型自己填的字段
 * （calendar.create 的结构化分支、HTTP 直写）
 * 不经解析服务，全在此统一过检——含时间词/「提醒我」类指令词/悬空助词开头/
 * 超长短标题即视为解析污染。2026-11-25 用户定调：文案只由模型写，回声污染
 * 一律置空（展示端落中性字段），不再用模板重新包装口吻。
 */
function normalizeReminderDisplayCopy(
  kind: ScheduleTaskKind,
  shortTitle: string | undefined,
  reminderMessage: string | undefined,
  source?: ScheduleTaskRecord["source"],
): { shortTitle?: string; reminderMessage?: string } {
  if (kind !== "reminder") {
    return { shortTitle: cleanDisplayText(shortTitle) };
  }
  // 非手动来源（承诺/ics/邮件/预订）有各自的确定性文案生成器，不是模型回声，不动。
  if (source && source !== "manual") {
    return {
      shortTitle: cleanDisplayText(shortTitle),
      reminderMessage: cleanDisplayText(reminderMessage),
    };
  }
  const short = cleanDisplayText(shortTitle) ?? "";
  const message = cleanDisplayText(reminderMessage) ?? "";
  const shortBad = !short || short.length > 16 || isEchoLikeReminderCopy(short);
  const msgBad = !message || isEchoLikeReminderCopy(message);
  return {
    // 不做文案兜底：短标题脏/缺失就置空，不再用抽取词补一个。
    shortTitle: shortBad ? undefined : short,
    // 只拦回声（原句/半截原句）：置空。
    reminderMessage: msgBad ? undefined : message,
  };
}

/** 待定草稿标题归一：全半角归一 + 去标点/空白，用于相似标题去重（2026-12-25） */
function normalizeTentativeTitle(raw: string | undefined): string {
  return (raw ?? "")
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s，。,.!?！？、；;：:"'“”‘’（）()【】\[\]\-—~～]/g, "");
}

export class ScheduleTaskService {
  private readonly byTaskId = new Map<string, ScheduleTaskRecord>();
  private readonly runsByTaskId = new Map<string, ScheduleTaskRun[]>();
  private readonly runningTaskIds = new Set<string>();
  /** 统一时间源（见 ScheduleTaskServiceOptions）。 */
  private readonly clock: () => Date;
  /** 持久化路径（构造时快照，见 ScheduleTaskServiceOptions.persistPath）。 */
  private readonly persistPathValue: string;
  private schedulerRunning = false;
  private weatherBriefHandler?: WeatherBriefHandler;
  private reminderHandler?: ScheduleReminderHandler;
  private agentTaskHandler?: AgentTaskHandler;
  private taskChangeHandler?: ScheduleTaskChangeHandler;
  /** 死信通知（进入 status=failed 时调用一次；bootstrap 接 proactivityHub 主动告知用户） */
  private taskDeadLetterHandler?: (task: ScheduleTaskRecord) => void;
  /** 迟跑未执行通知（到期任务迟到超阈被记 missed 时调用一次） */
  private taskMissedHandler?: (task: ScheduleTaskRecord, plannedAt: string) => void;
  /**
   * 用户作息画像提供方（agent 对用户习惯的了解，bootstrap 接睡眠样本链/节律画像）：
   * 分级提醒策略据此个性化睡前备忘与起床闹钟；返回 null/样本不足时策略层走默认值。
   */
  private reminderHabitProvider?: (sessionId: string) => ScheduleHabitHints | null | undefined;
  /**
   * 真实路程估算器（bootstrap 接 route-duration-service + 位置信源）：
   * 分级提醒策略的出发预留据此按「用户当前位置 × 目的地」的真实路程算，
   * 失败/无注入回退 venue 静态表。实现方自行兜时限，不阻塞创建主链路。
   */
  private routeEstimator?: (input: {
    sessionId: string;
    location: string;
  }) => Promise<RouteEstimate | null>;

  constructor(options: ScheduleTaskServiceOptions = {}) {
    this.clock = options.now ?? (() => new Date());
    // 路径在构造时就定死（见 ScheduleTaskServiceOptions.persistPath 的说明）
    this.persistPathValue =
      options.persistPath?.trim() ||
      process.env.SCHEDULE_TASKS_FILE?.trim() ||
      join(getDataDir(), "schedule-tasks.json");
  }

  /** 当前时间（统一时间源，禁止在本类里直接使用 Date.now()）。 */
  private now(): Date {
    return this.clock();
  }

  /**
   * 对外暴露的同一时间源（2026-11-21）：工具层解析「昨天/上周」等相对时间时
   * 复用本服务的注入时钟，保证与 listTasksBySession 的 now 完全同源、测试可控，
   * 不在工具里另开 Date.now()/new Date() 造成时间漂移或不可测。
   */
  currentTime(): Date {
    return this.clock();
  }

  setRouteEstimator(
    estimator:
      | ((input: { sessionId: string; location: string }) => Promise<RouteEstimate | null>)
      | undefined,
  ): void {
    this.routeEstimator = estimator;
  }

  setReminderHabitProvider(
    provider: ((sessionId: string) => ScheduleHabitHints | null | undefined) | undefined,
  ): void {
    this.reminderHabitProvider = provider;
  }

  private reminderRhythmProvider?: (sessionId: string) =>
    | import("./user-rhythm-store.js").UserRhythmHints
    | null
    | undefined;

  /** 用户节奏因子源（user-rhythm-store）：出门准备分钟按人给（bootstrap 接线）。 */
  setReminderRhythmProvider(
    provider:
      | ((sessionId: string) => import("./user-rhythm-store.js").UserRhythmHints | null | undefined)
      | undefined,
  ): void {
    this.reminderRhythmProvider = provider;
  }

  private rhythmHintsFor(sessionId: string): import("./user-rhythm-store.js").UserRhythmHints | null {
    try {
      return this.reminderRhythmProvider?.(sessionId) ?? null;
    } catch {
      return null; // 节奏读取失败不挡创建主链路
    }
  }

  private habitHintsFor(sessionId: string): ScheduleHabitHints | null {
    try {
      return this.reminderHabitProvider?.(sessionId) ?? null;
    } catch {
      return null; // 画像读取失败不挡创建主链路
    }
  }

  setTaskDeadLetterHandler(handler: (task: ScheduleTaskRecord) => void): void {
    this.taskDeadLetterHandler = handler;
  }

  setTaskMissedHandler(handler: ((task: ScheduleTaskRecord, plannedAt: string) => void) | undefined): void {
    this.taskMissedHandler = handler;
  }

  private get persistPath(): string {
    return this.persistPathValue;
  }

  setWeatherBriefHandler(handler: WeatherBriefHandler | undefined): void {
    this.weatherBriefHandler = handler;
  }

  setReminderHandler(handler: ScheduleReminderHandler | undefined): void {
    this.reminderHandler = handler;
  }

  setAgentTaskHandler(handler: AgentTaskHandler | undefined): void {
    this.agentTaskHandler = handler;
  }

  setTaskChangeHandler(handler: ScheduleTaskChangeHandler | undefined): void {
    this.taskChangeHandler = handler;
  }

  async load(): Promise<void> {
    let backfilledRules = false;
    let sanitizedCopy = false;
    try {
      const raw = await readFile(this.persistPath, "utf8");
      const data = JSON.parse(raw) as PersistedScheduleState;
      this.byTaskId.clear();
      this.runsByTaskId.clear();
      for (const task of data.tasks ?? []) {
        if (task?.taskId && task?.sessionId) {
          // 存量数据清洗：历史版本可能把占位词当标题写进库（显示成 undefined），
          // 在加载闸口按缺失处理，下一次 persist 顺带写回干净数据。
          for (const field of ["title", "shortTitle", "reminderMessage"] as const) {
            if (isPlaceholderCopy(task[field])) {
              task[field] = undefined;
              sanitizedCopy = true;
            }
          }
          // description 是必填字符串，存量占位词置空而不是 undefined
          if (isPlaceholderCopy(task.description)) {
            task.description = "";
            sanitizedCopy = true;
          }
          // 存量旧提醒规则数据清理（2026-12-24 用户拍板：旧规则直接删除，不做兼容剥离）：
          // 从磁盘读到旧字段（preReminders / reminderPolicy / firedPreReminderOffsets）
          // 一律删除并落盘；旧规则挂的提前段不再保留，任务本身（主提醒文案/时间/状态）
          // 原样保留，ReminderPlan 收敛为仅 main 的 point 段。
          if (task.kind === "reminder") {
            const legacyFields = [
              "preReminders",
              "reminderPolicy",
              "firedPreReminderOffsets",
            ] as const;
            for (const field of legacyFields) {
              if ((task as unknown as Record<string, unknown>)[field] !== undefined) {
                delete (task as unknown as Record<string, unknown>)[field];
                sanitizedCopy = true;
              }
            }
          }
          const legacyAdvance =
            task.kind === "reminder" &&
            (!task.reminderPlan ||
              (task.reminderPlan.decidedBy === "policy_legacy" &&
                task.reminderPlan.stages.some((s) => s.role === "advance" && s.offsetMinutes > 0)));
          if (legacyAdvance) {
            task.remindBeforeMinutes = undefined;
            task.firedStageIds = undefined;
            task.reminderPlan = buildReminderPlan({
              shape: "point",
              decidedBy: "policy_legacy",
              decidedAt: task.updatedAt || task.createdAt || new Date().toISOString(),
              baseMessage: task.reminderMessage || task.shortTitle || "",
              advanceReminders: [],
            });
            task.reminderShape = "point";
            sanitizedCopy = true;
          } else if (task.kind === "reminder" && !task.reminderShape && task.reminderPlan) {
            task.reminderShape = task.reminderPlan.shape;
            sanitizedCopy = true;
          }
          // 老数据没有 rule：按 runAt + 枚举补一条 RRULE（确定性换算，不算"猜"）。
          // 补完统一落盘一次，之后的读写只有 rule 一个真源。
          if (!task.rule && (task.recurrence !== "none" || task.cronExpression)) {
            const rule = this.ruleForSchedule(
              task.recurrence,
              task.cronExpression,
              task.runAt,
              task.timezone || "Asia/Shanghai",
            );
            if (rule) {
              task.rule = rule;
              backfilledRules = true;
            }
          }
          this.byTaskId.set(task.taskId, task);
        }
      }
      for (const run of data.runs ?? []) {
        if (!run?.taskId || !run?.runId) continue;
        const list = this.runsByTaskId.get(run.taskId) ?? [];
        list.push(run);
        this.runsByTaskId.set(run.taskId, list);
      }
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code === "ENOENT") return;
      throw e;
    }
    if (backfilledRules || sanitizedCopy) {
      // 迁移落盘失败不挡启动：内存里的 rule 已经可用，下次 persist 会再写一次。
      try {
        await this.persist();
      } catch {
        /* ignore */
      }
    }
  }

  startScheduler(): void {
    if (this.schedulerRunning) return;
    this.schedulerRunning = true;
    // 统一交给 BackgroundRuntime：critical（提醒必须准点，忙时不跳过、不抖动）
    backgroundRuntime.schedule({
      name: "schedule-task-reminder-tick",
      owner: "schedule",
      criticality: "critical",
      intervalMs: 1000,
      jitterRatio: 0,
      skipWhenBusy: false,
      timeoutMs: 30_000,
      run: async () => {
        await this.tick();
      },
    });
  }

  /** 手动驱动一次调度扫描（与 interval tick 同一条路径；管理操作/测试用）。 */
  async runSchedulerTick(): Promise<void> {
    await this.tick();
  }

  stopScheduler(): void {
    if (!this.schedulerRunning) return;
    backgroundRuntime.cancel("schedule-task-reminder-tick");
    this.schedulerRunning = false;
  }

  async persist(): Promise<void> {
    const dir = dirname(this.persistPath);
    await mkdir(dir, { recursive: true });
    const tasks = Array.from(this.byTaskId.values());
    const runs = Array.from(this.runsByTaskId.values()).flat();
    const payload = JSON.stringify({ tasks, runs }, null, 2);
    // Windows 上目标文件可能被短暂占用（杀毒扫描、索引、另一个实例正在读）→
    // EPERM/EBUSY。这类占用是毫秒级的，直接抛会让调用方以为"日程没存上"，
    // 所以有限重试；仍失败才如实抛出（不能让调用方以为写成功了）。
    for (let attempt = 0; ; attempt += 1) {
      try {
        await writeFile(this.persistPath, payload, "utf8");
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        const retriable =
          code === "EPERM" || code === "EBUSY" || code === "EACCES" || code === "EAGAIN";
        if (!retriable || attempt >= 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 20 * (attempt + 1)));
      }
    }
  }

  /** 全量任务列表（跨会话；UpcomingScheduleWatcher 临近日程扫描用） */
  listAllTasks(): ScheduleTaskRecord[] {
    return Array.from(this.byTaskId.values());
  }

  listTasksBySession(
    sessionId: string,
    range?: { from?: string; to?: string },
  ): ScheduleTaskRecord[] {
    const now = this.now().getTime();
    const from = range?.from ? new Date(range.from).getTime() : now;
    const hasExplicitTo = !!range?.to;
    // 非周期任务沿用原行为：未给 to → +∞（列出所有未来单次任务）
    const toForSingle = hasExplicitTo ? new Date(range!.to!).getTime() : Number.POSITIVE_INFINITY;
    // 周期任务展开需要有限上界，避免 expandTaskOccurrenceTimes 无限循环；未指定时默认查 7 天
    const toForRecurring = hasExplicitTo
      ? new Date(range!.to!).getTime()
      : now + 7 * 24 * 60 * 60 * 1000;
    return Array.from(this.byTaskId.values())
      .filter((task) => task.sessionId === sessionId)
      .filter((task) => {
        if (task.status === "cancelled") return false;
        // 待定事项（还没定时间）只走「待定时间」通道，不进今天/近日要事/提醒调度
        if (task.timeState === "tentative") return false;
        // 周期任务（daily/weekly/yearly/cron）：用展开器检查区间内是否有任何实例
        if (task.recurrence !== "none") {
          return this.occurrenceTimesInRange(task, from, toForRecurring).length > 0;
        }
        const relevantAt =
          task.status === "completed"
            ? task.lastRunAt ?? task.runAt
            : (task.nextRunAt ?? task.runAt);
        const relevantTime = new Date(relevantAt).getTime();
        return Number.isFinite(relevantTime) && relevantTime >= from && relevantTime <= toForSingle;
      })
      .sort((a, b) =>
        (a.status === "completed" ? (a.lastRunAt ?? a.runAt) : (a.nextRunAt ?? a.runAt)).localeCompare(
          b.status === "completed" ? (b.lastRunAt ?? b.runAt) : (b.nextRunAt ?? b.runAt),
        ),
      );
  }

  /** 待定事项（还没定时间的约定）：active 的 tentative 草稿，按创建时间倒序 */
  listTentativeTasksBySession(sessionId: string): ScheduleTaskRecord[] {
    return Array.from(this.byTaskId.values())
      .filter(
        (task) =>
          task.sessionId === sessionId && task.status === "active" && task.timeState === "tentative",
      )
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  /**
   * 待定草稿生命周期（2026-12-25）：超龄（默认 14 天）或超量（默认保留最新 20 条）的
   * 待定事项自动取消，防止「待定时间」卡片越堆越多。返回本轮被取消的任务。
   */
  async pruneTentativeTasks(
    sessionId: string,
    opts: { maxAgeDays?: number; maxCount?: number } = {},
  ): Promise<ScheduleTaskRecord[]> {
    const maxAgeDays = opts.maxAgeDays ?? 14;
    const maxCount = opts.maxCount ?? 20;
    const cutoff = this.now().getTime() - maxAgeDays * 24 * 60 * 60_000;
    const list = this.listTentativeTasksBySession(sessionId);
    const removed: ScheduleTaskRecord[] = [];
    list.forEach((task, idx) => {
      const tooOld = Date.parse(task.createdAt) < cutoff;
      const overCount = idx >= maxCount;
      if (!tooOld && !overCount) return;
      const next: ScheduleTaskRecord = {
        ...task,
        status: "cancelled",
        nextRunAt: null,
        updatedAt: this.now().toISOString(),
      };
      this.byTaskId.set(task.taskId, next);
      removed.push(next);
    });
    if (removed.length) {
      await this.persist();
      for (const task of removed) await this.emitTaskChange("updated", task);
    }
    return removed;
  }

  /**
   * 任务在 [fromMs, toMs] 内的全部触发时刻（UTC ms）。
   *
   * 与「只算下一跳」（nextRunAt）不同，这里给的是完整实例序列：客户端日程表要在
   * 用户设置提醒的那一刻就把未来每一天都渲染出来，而不是等到前一天才冒出下一条
   * （2026-11-24 修）。cron（如「每天除周一」）按字段枚举，daily/weekly/yearly 走展开器。
   */
  occurrenceTimesInRange(
    task: ScheduleTaskRecord,
    fromMs: number,
    toMs: number,
  ): number[] {
    return this.occurrencesInRange(task, fromMs, toMs).map((o) => o.at);
  }

  /**
   * 任务的实例序列（含 originalAt）：跳过 / 改期都以它为唯一算法。
   * 单次任务给一条；周期任务走 RRULE 引擎；只有 RRULE 表达不了的复杂 cron
   * （步长、一天多次等历史遗留）才退回旧展开器。
   */
  private occurrencesInRange(
    task: ScheduleTaskRecord,
    fromMs: number,
    toMs: number,
  ): RuleOccurrence[] {
    if (task.status === "cancelled") return [];
    if (task.recurrence === "none" && !task.cronExpression) {
      const at = new Date(task.nextRunAt ?? task.runAt).getTime();
      return Number.isFinite(at) && at >= fromMs && at <= toMs ? [{ at, originalAt: at }] : [];
    }
    const rule = this.ruleOf(task);
    if (rule) {
      return expandRuleOccurrences({
        rule,
        anchorIso: this.ruleAnchorIso(task, toMs),
        timezone: task.timezone,
        fromMs,
        toMs,
        exdates: task.excludedOccurrences,
        overrides: task.occurrenceOverrides,
      });
    }
    const cron = task.cronExpression?.trim();
    const legacy = cron
      ? this.expandCronOccurrenceTimes(cron, task.timezone, fromMs, toMs)
      : expandTaskOccurrenceTimes(task, fromMs, toMs);
    return legacy.map((at) => ({ at, originalAt: at }));
  }

  /**
   * 规则锚点：正常用 runAt（规则起点）；runAt 晚于参考时刻（异常/未来锚点）时
   * 退回 nextRunAt 的槽位——同一条规则里时分与日期约束一致，等价可用，
   * 避免「锚点在未来 → 窗口内一个实例都算不出来」。
   */
  private ruleAnchorIso(task: ScheduleTaskRecord, referenceMs: number): string {
    const runMs = new Date(task.runAt).getTime();
    // 一年内（含未来）都用 runAt：任务"明天才开始"是常态，不能因为锚点在未来就
    // 改用它处的 nextRunAt——那会把刚恢复的实例又跳过去。只有远未来（异常数据/
    // 测试构造）才退回 nextRunAt 的槽位。
    if (Number.isFinite(runMs) && runMs - referenceMs <= 400 * 24 * 60 * 60 * 1000) {
      return task.runAt;
    }
    const nextMs = new Date(task.nextRunAt ?? task.runAt).getTime();
    return Number.isFinite(nextMs) ? new Date(nextMs).toISOString() : task.runAt;
  }

  /** 显式规则优先；没有则按枚举 + cron 归一（老数据惰性迁移的唯一入口）。 */
  private ruleOf(task: ScheduleTaskRecord): string | null {
    if (task.rule) return task.rule;
    if (task.recurrence === "none" && !task.cronExpression) return null;
    return this.ruleForSchedule(task.recurrence, task.cronExpression, task.runAt, task.timezone);
  }

  private ruleForSchedule(
    recurrence: ScheduleRecurrence,
    cronExpression: string | undefined,
    runAt: string,
    timezone: string,
  ): string | null {
    return buildRule({ recurrence, cronExpression, runAt, timezone });
  }

  /**
   * 行程视图（手机端/桌面端日程渲染用）：任务本体 + 窗口内每一次触发时刻（ISO）。
   *
   * 窗口内的实例**全部**返回，包括已经过去/已经响过的那些（2026-12-11 定调：
   * 到点后卡片不该被删除，只划掉）。重复提醒与一次性提醒同口径——日程是「今天
   * 发生过什么」的记录，不是待办队列，时间过了不能从当天页消失。
   *
   * `firedOccurrences` 给出其中已经触发过的子集：服务端没有逐次完成状态，以
   * `lastRunAt`（最近一次真实触发时刻）为界，不晚于它的实例都算已响。
   *
   * 返回浅拷贝，绝不把 occurrences 写回 byTaskId 里的记录——否则 persist() 会把
   * 派生字段落盘，污染存储与幂等签名。单次任务固定给一条（已完成看 lastRunAt）。
   */
  listTaskViewsBySession(
    sessionId: string,
    range?: { from?: string; to?: string },
  ): Array<ScheduleTaskRecord & { occurrences: string[]; firedOccurrences: string[] }> {
    const now = this.now().getTime();
    const from = range?.from ? new Date(range.from).getTime() : now;
    const to = range?.to ? new Date(range.to).getTime() : now + 7 * 24 * 60 * 60 * 1000;
    return this.listTasksBySession(sessionId, range).map((task) => {
      const recurring = task.recurrence !== "none" || !!task.cronExpression?.trim();
      const occurrences = recurring
        ? this.occurrenceTimesInRange(task, from, to).map((ms) => new Date(ms).toISOString())
        : [
            task.status === "completed"
              ? (task.lastRunAt ?? task.runAt)
              : (task.nextRunAt ?? task.runAt),
          ];
      const lastRunMs = Date.parse(task.lastRunAt ?? "");
      const firedOccurrences = Number.isFinite(lastRunMs)
        ? occurrences.filter((iso) => {
            const at = Date.parse(iso);
            return Number.isFinite(at) && at <= lastRunMs;
          })
        : [];
      return { ...task, occurrences, firedOccurrences };
    });
  }

  listRuns(taskId: string, limit = 20): ScheduleTaskRun[] {
    const list = this.runsByTaskId.get(taskId) ?? [];
    return [...list].sort((a, b) => b.startedAt.localeCompare(a.startedAt)).slice(0, limit);
  }

  getTask(taskId: string): ScheduleTaskRecord | undefined {
    return this.byTaskId.get(taskId);
  }

  // ── 账号归属 API（2026-12-18：归属校验下沉到数据访问层）──────────────────
  // 对外（HTTP 路由、工具等用户态入口）的读写一律走 `*ForActor`，actorId 必须是
  // 服务端裁决身份；归属判定在本服务内完成：
  //   · 任务不存在 / 不属于本人 → ResourceNotFoundError（路由映射 404，不泄露存在性）
  //   · 会话键不属于本人       → SessionOwnershipError（路由映射 403）
  // 下方无 actor 参数的 getTask / updateTask / deleteTask … 只允许平台侧调用
  // （调度 tick、webhook token、内部流水线、存量单测），不得接用户请求参数。

  /** 取任务并校验归属；不存在或不属于该 actor 一律抛 ResourceNotFoundError。 */
  private ownedTaskOrThrow(actorId: string, taskId: string): ScheduleTaskRecord {
    const task = this.byTaskId.get(taskId);
    if (!task || !sessionKeyBelongsToActor(task.sessionId, actorId)) {
      throw new ResourceNotFoundError("task");
    }
    return task;
  }

  /** 仅返回属于该 actor 的任务；不存在 / 不属于返回 undefined。 */
  getTaskForActor(actorId: string, taskId: string): ScheduleTaskRecord | undefined {
    const task = this.byTaskId.get(taskId);
    return task && sessionKeyBelongsToActor(task.sessionId, actorId) ? task : undefined;
  }

  listTasksForActor(
    actorId: string,
    sessionKey: string | null | undefined,
    range?: { from?: string; to?: string },
  ): ScheduleTaskRecord[] {
    const sessionId = requireOwnedSessionKey(actorId, sessionKey);
    return this.listTasksBySession(sessionId, range);
  }

  listTaskViewsForActor(
    actorId: string,
    sessionKey: string | null | undefined,
    range?: { from?: string; to?: string },
  ): Array<ScheduleTaskRecord & { occurrences: string[]; firedOccurrences: string[] }> {
    const sessionId = requireOwnedSessionKey(actorId, sessionKey);
    return this.listTaskViewsBySession(sessionId, range);
  }

  /** 待定事项（账号归属校验同其它 *ForActor 入口） */
  listTentativeTasksForActor(
    actorId: string,
    sessionKey: string | null | undefined,
  ): ScheduleTaskRecord[] {
    const sessionId = requireOwnedSessionKey(actorId, sessionKey);
    return this.listTentativeTasksBySession(sessionId);
  }

  async createTaskForActor(
    actorId: string,
    input: Omit<CreateScheduleTaskInput, "sessionId"> & { sessionId?: string | null },
  ): Promise<ScheduleTaskRecord> {
    const sessionId = requireOwnedSessionKey(actorId, input.sessionId ?? undefined);
    return this.createTask({ ...input, sessionId });
  }

  async updateTaskForActor(
    actorId: string,
    taskId: string,
    input: UpdateScheduleTaskInput,
  ): Promise<ScheduleTaskRecord> {
    this.ownedTaskOrThrow(actorId, taskId);
    return this.updateTask(taskId, input);
  }

  async deleteTaskForActor(actorId: string, taskId: string): Promise<ScheduleTaskRecord> {
    this.ownedTaskOrThrow(actorId, taskId);
    return this.deleteTask(taskId);
  }

  async skipOccurrenceForActor(
    actorId: string,
    taskId: string,
    occurrenceAt: string,
  ): Promise<ScheduleTaskRecord> {
    this.ownedTaskOrThrow(actorId, taskId);
    return this.skipOccurrence(taskId, occurrenceAt);
  }

  async rescheduleOccurrenceForActor(
    actorId: string,
    taskId: string,
    originalAt: string,
    at: string,
  ): Promise<ScheduleTaskRecord> {
    this.ownedTaskOrThrow(actorId, taskId);
    return this.rescheduleOccurrence(taskId, originalAt, at);
  }

  async clearOccurrenceExceptionsForActor(
    actorId: string,
    taskId: string,
  ): Promise<ScheduleTaskRecord> {
    this.ownedTaskOrThrow(actorId, taskId);
    return this.clearOccurrenceExceptions(taskId);
  }

  async triggerNowForActor(actorId: string, taskId: string): Promise<void> {
    this.ownedTaskOrThrow(actorId, taskId);
    return this.triggerNow(taskId);
  }

  async completeTaskForActor(
    actorId: string,
    taskId: string,
  ): Promise<{ task: ScheduleTaskRecord; changed: boolean }> {
    this.ownedTaskOrThrow(actorId, taskId);
    return this.completeTask(taskId);
  }

  async snoozeTaskForActor(
    actorId: string,
    taskId: string,
    minutes: number,
  ): Promise<ScheduleTaskRecord> {
    this.ownedTaskOrThrow(actorId, taskId);
    return this.snoozeTask(taskId, minutes);
  }

  listRunsForActor(actorId: string, taskId: string, limit = 20): ScheduleTaskRun[] {
    this.ownedTaskOrThrow(actorId, taskId);
    return this.listRuns(taskId, limit);
  }

  /**
   * 跳过「某一次」实例（RECURRENCE-ID 的最小版）：只加一条 exdate，
   * 规则与其余实例不动。被跳过的正好是下一跳时，nextRunAt 立即推进到再下一次，
   * 不会出现"列表里跳过了、到点还是响"。
   */
  async skipOccurrence(taskId: string, occurrenceAt: string): Promise<ScheduleTaskRecord> {
    const task = this.byTaskId.get(taskId);
    if (!task) throw new Error("task not found");
    if (task.status === "cancelled") throw new Error("task already cancelled");
    const key = this.requireOccurrenceKey(task, occurrenceAt);
    const excluded = new Set(task.excludedOccurrences ?? []);
    excluded.add(key);
    const next: ScheduleTaskRecord = {
      ...task,
      excludedOccurrences: [...excluded].sort(),
      updatedAt: this.now().toISOString(),
    };
    this.syncNextRunAtAfterException(next, key);
    this.byTaskId.set(taskId, next);
    await this.persist();
    await this.emitTaskChange("updated", next);
    return next;
  }

  /**
   * 把「某一次」挪到别的时刻：规则里其它实例不变。
   * originalAt 被移动后不再按原时刻触发，改在新时刻触发（仍占该实例的位）。
   */
  async rescheduleOccurrence(
    taskId: string,
    originalAt: string,
    at: string,
  ): Promise<ScheduleTaskRecord> {
    const task = this.byTaskId.get(taskId);
    if (!task) throw new Error("task not found");
    if (task.status === "cancelled") throw new Error("task already cancelled");
    const key = this.requireOccurrenceKey(task, originalAt);
    const movedMs = new Date(at).getTime();
    if (!Number.isFinite(movedMs)) throw new Error("invalid target time");
    if (movedMs <= this.now().getTime()) throw new Error("target time must be in the future");
    const overrides = (task.occurrenceOverrides ?? []).filter(
      (o) => this.occurrenceKey(o.originalAt) !== key,
    );
    overrides.push({ originalAt: key, at: new Date(movedMs).toISOString() });
    const next: ScheduleTaskRecord = {
      ...task,
      occurrenceOverrides: overrides.sort((a, b) => a.originalAt.localeCompare(b.originalAt)),
      updatedAt: this.now().toISOString(),
    };
    this.syncNextRunAtAfterException(next, key);
    this.byTaskId.set(taskId, next);
    await this.persist();
    await this.emitTaskChange("updated", next);
    return next;
  }

  /** 清空某条提醒的实例例外（跳过 + 改期一起撤销）。 */
  async clearOccurrenceExceptions(taskId: string): Promise<ScheduleTaskRecord> {
    const task = this.byTaskId.get(taskId);
    if (!task) throw new Error("task not found");
    const next: ScheduleTaskRecord = {
      ...task,
      excludedOccurrences: undefined,
      occurrenceOverrides: undefined,
      updatedAt: this.now().toISOString(),
    };
    next.nextRunAt = this.nextRunAfter(next, this.now().getTime());
    this.byTaskId.set(taskId, next);
    await this.persist();
    await this.emitTaskChange("updated", next);
    return next;
  }

  /** 校验该时刻确实是这条提醒的一个实例（周期任务才有实例概念）。 */
  private requireOccurrenceKey(task: ScheduleTaskRecord, occurrenceAt: string): string {
    const rule = this.ruleOf(task);
    if (!rule) {
      throw new Error("single-shot task has no occurrence to edit; cancel it instead");
    }
    const atMs = new Date(occurrenceAt).getTime();
    if (!Number.isFinite(atMs)) throw new Error("invalid occurrence time");
    const hit = expandRuleOccurrences({
      rule,
      anchorIso: this.ruleAnchorIso(task, atMs),
      timezone: task.timezone,
      fromMs: atMs - 60_000,
      toMs: atMs + 60_000,
      exdates: task.excludedOccurrences,
      overrides: task.occurrenceOverrides,
    });
    if (hit.length === 0) throw new Error("time is not an occurrence of this task");
    return this.occurrenceKey(occurrenceAt);
  }

  private occurrenceKey(iso: string): string {
    const ms = new Date(iso).getTime();
    return new Date(Math.round(ms / 60_000) * 60_000).toISOString();
  }

  /** 例外变更后修正 nextRunAt：被动过的那一跳正好是下一跳时，重算到未来。 */
  private syncNextRunAtAfterException(task: ScheduleTaskRecord, touchedKey: string): void {
    const nextMs = new Date(task.nextRunAt ?? "").getTime();
    const touchedMs = new Date(touchedKey).getTime();
    const isNext =
      Number.isFinite(nextMs) && Math.abs(nextMs - touchedMs) < 60_000;
    if (!isNext) return;
    task.nextRunAt = this.nextRunAfter(task, Math.max(touchedMs, this.now().getTime()));
    if (task.nextRunAt === null && task.recurrence !== "none") {
      // 规则已无后续实例（COUNT/UNTIL 用尽）：收口，别留一条永远不响的 active。
      task.status = "completed";
    }
  }

  /** 给定起点之后的下一跳（rule 优先，复杂 cron 兜底）。 */
  private nextRunAfter(task: ScheduleTaskRecord, afterMs: number): string | null {
    const rule = this.ruleOf(task);
    if (rule) {
      const ms = nextRuleOccurrenceMs({
        rule,
        anchorIso: this.ruleAnchorIso(task, afterMs),
        timezone: task.timezone,
        afterMs,
        exdates: task.excludedOccurrences,
        overrides: task.occurrenceOverrides,
      });
      return ms === null ? null : new Date(ms).toISOString();
    }
    if (task.cronExpression) {
      return this.computeNextCronRun(
        task.cronExpression,
        task.timezone,
        new Date(afterMs).toISOString(),
      );
    }
    return null;
  }

  /** 按关联预订订单号查找未结束的日程（预订取消/改期反向同步用）。 */
  findTaskByBookingOrderId(orderId: string): ScheduleTaskRecord | undefined {
    const id = orderId.trim();
    if (!id) return undefined;
    for (const task of this.byTaskId.values()) {
      if (task.sourceBookingOrderId === id && task.status !== "cancelled") return task;
    }
    return undefined;
  }

  /** 按外部引用 id 查找未取消的日程（承诺物化/ICS 订阅反向同步用）。 */
  findTaskBySourceRefId(refId: string): ScheduleTaskRecord | undefined {
    const id = refId.trim();
    if (!id) return undefined;
    for (const task of this.byTaskId.values()) {
      if (task.sourceRefId === id && task.status !== "cancelled") return task;
    }
    return undefined;
  }

  async deleteTask(taskId: string, opts?: { internal?: boolean }): Promise<ScheduleTaskRecord> {
    const task = this.byTaskId.get(taskId);
    if (!task) {
      throw new Error("task not found");
    }
    // 单一主（2026-12-25）：重要日子物化出的年度提醒归重要日子库所有，
    // 外部（工具/HTTP/普通调用方）不能直接删；只能通过 remove()/setRemindEnabled(false)
    // 由 ImportantDateService 带 { internal: true } 撤销。
    if (!opts?.internal && task.source === "important_date") {
      throw new Error("该提醒由重要日子库统一管理，请到重要日子中修改或删除");
    }
    this.byTaskId.delete(taskId);
    this.runsByTaskId.delete(taskId);
    await this.persist();
    await this.emitTaskChange("deleted", task);
    // 返回被删记录：调用方要拿 linkedAlarmId / 文案 / 下一跳去级联取消设备闹钟
    return task;
  }

  /**
   * 用现有 reminderHandler 即时投递一条「非落库」提醒（重要日子晚发现补推）：
   * 不新增定时器、不另起推送通道、不写任务表，只是把同一条 reminderHandler
   * （WAL 留底 → WS reminder_fired → 离线/系统推送 → 手机气泡）当作发送管道。
   */
  async deliverAdHocReminder(input: {
    sessionId: string;
    taskId: string;
    title: string;
    shortTitle?: string;
    description?: string;
    reminderMessage: string;
    timezone?: string;
    now?: Date;
  }): Promise<boolean> {
    const handler = this.reminderHandler;
    if (!handler) return false;
    const firedIso = (input.now ?? this.now()).toISOString();
    const task: ScheduleTaskRecord = {
      taskId: input.taskId,
      sessionId: input.sessionId,
      title: input.title,
      shortTitle: input.shortTitle ?? input.title.slice(0, 16),
      description: input.description ?? input.reminderMessage,
      kind: "reminder",
      category: "itinerary",
      recurrence: "none",
      timezone: input.timezone ?? "Asia/Shanghai",
      runAt: firedIso,
      nextRunAt: firedIso,
      status: "active",
      reminderMessage: input.reminderMessage,
      source: "important_date",
      sourceRefId: input.taskId,
      createdAt: firedIso,
      updatedAt: firedIso,
    };
    await handler(task, input.reminderMessage, { preReminder: false, adHoc: true });
    return true;
  }

  
  /**
   * 回填/清除关联闹钟 id。创建闹钟在 createTask 之后，只能建完再补写；
   * 改期重建、删除级联后同样走这里清掉旧 id。
   */
  async setLinkedAlarmId(taskId: string, alarmId: string | null): Promise<void> {
    const task = this.byTaskId.get(taskId);
    if (!task) return;
    if (alarmId) task.linkedAlarmId = alarmId;
    else delete task.linkedAlarmId;
    task.updatedAt = this.now().toISOString();
    await this.persist();
  }

  /**
   * 活动任务重复检测（幂等创建的判定核心）：同会话 + 同类型 + 同归一化内容 +
   * 同时间签名（时区/重复规则/cron/runAt 锚点）的 active/paused 任务已存在时，
   * 判定为同一次创建意图的多路径重放——程序层确定性创建、模型工具调用
   * （calendar.create）、客户端断线重发、HTTP 直写都从这里落库，
   * 只有第一次真实创建，后续一律返回已有任务。已结束（completed/cancelled）的
   * 任务不参与判定：用户稍后重设同名同刻的提醒必须能成功。
   *
   * 提醒的「内容」按事项签名比较（reminderSubjectKey），不按 description /
   * reminderMessage 字面——不同写入方会把同一件事写成不同句子（见该函数注释）。
   */
  private findActiveDuplicate(
    input: CreateScheduleTaskInput,
    incomingCopy: { shortTitle?: string; reminderMessage?: string },
    schedule: { recurrence: ScheduleRecurrence; runAt: string; cronExpression?: string },
    timezone: string,
  ): ScheduleTaskRecord | undefined {
    const description = normalizeScheduleContent(input.description);
    const reminderMessage = normalizeScheduleContent(
      incomingCopy.reminderMessage ?? input.description,
    );
    const incomingSubjectKey =
      input.kind === "reminder"
        ? reminderSubjectKey(input.description, incomingCopy.shortTitle)
        : description;
    const runAtMs = Date.parse(schedule.runAt);
    for (const task of this.byTaskId.values()) {
      if (task.sessionId !== input.sessionId || task.kind !== input.kind) continue;
      if (task.status !== "active" && task.status !== "paused") continue;
      if (task.timeState === "tentative") continue; // 待定草稿不参与重复判定
      if (input.kind === "reminder") {
        // 提醒：只比事项（跨写入方的原句/文案差异不算两件事）。
        if (reminderSubjectKey(task.description, task.shortTitle) !== incomingSubjectKey) {
          continue;
        }
      } else {
        if (normalizeScheduleContent(task.description) !== description) continue;
        // 存量任务按同一文案契约规整后参与比较：签名必须与落库值同源，
        // 否则闸口改写（回声文案重推导）会让同内容重放在签名上错位。
        const taskCopy = normalizeReminderDisplayCopy(
          task.kind,
          task.shortTitle,
          task.reminderMessage,
          task.source,
        );
        if (
          normalizeScheduleContent(taskCopy.reminderMessage ?? task.description) !==
          reminderMessage
        ) {
          continue;
        }
      }
      if (task.timezone !== timezone || task.recurrence !== schedule.recurrence) continue;
      if (schedule.recurrence === "cron") {
        // cron 任务的签名就是表达式本身（runAt 是随创建时刻浮动的下次触发点）。
        if ((task.cronExpression ?? "") !== (schedule.cronExpression ?? "")) continue;
        return task;
      }
      const taskRunAtMs = Date.parse(task.runAt);
      if (
        Number.isFinite(runAtMs) &&
        Number.isFinite(taskRunAtMs) &&
        Math.abs(taskRunAtMs - runAtMs) <= DUPLICATE_RUN_AT_TOLERANCE_MS
      ) {
        return task;
      }
    }
    return undefined;
  }

  async createTask(input: CreateScheduleTaskInput): Promise<ScheduleTaskRecord> {
    const tz = input.timezone?.trim() || "Asia/Shanghai";
    const tentative = input.timeState === "tentative";
    const schedule = tentative
      ? {
          recurrence: "none" as ScheduleRecurrence,
          // 待定事项还没有确定时间：runAt 仅作占位（用于展示排序），nextRunAt=null 不参与调度
          runAt: (() => {
            const raw = input.runAt?.trim();
            const parsed = raw ? Date.parse(raw) : Number.NaN;
            return Number.isFinite(parsed) ? new Date(parsed).toISOString() : this.now().toISOString();
          })(),
          nextRunAt: null as string | null,
          cronExpression: undefined as string | undefined,
        }
      : this.resolveSchedule(input.runAt, input.recurrence, tz, input.cronExpression);
    const now = this.now().toISOString();
    this.validateKindPayload(input.kind, input.reminderMessage, input.action, input.agentTask);
    // 文案契约先归一再判重：幂等签名与落库值同源（见 findActiveDuplicate 注释）。
    const copy = normalizeReminderDisplayCopy(
      input.kind,
      input.shortTitle,
      input.reminderMessage,
      input.source,
    );
    // 幂等创建：命中重复时直接返回已有任务，不插入、不持久化、不广播 tasks_changed
    //（客户端本地镜像按 taskId 幂等，旧广播已存在，无需再发）。
    const duplicate = this.findActiveDuplicate(input, copy, schedule, tz);
    if (duplicate) return duplicate;
    // 待定草稿去重（2026-12-25）：同会话里「周末请爸妈吃饭」与「周末请爸妈吃饭！」视为
    // 同一条草稿（去标点/空格归一后比较），返回已有草稿，不重复堆卡片。
    if (tentative) {
      const incomingKey = normalizeTentativeTitle(copy.shortTitle ?? input.title);
      if (incomingKey) {
        for (const existing of this.byTaskId.values()) {
          if (
            existing.sessionId !== input.sessionId ||
            existing.timeState !== "tentative" ||
            existing.status !== "active"
          ) {
            continue;
          }
          if (normalizeTentativeTitle(existing.shortTitle ?? existing.title) === incomingKey) {
            return existing;
          }
        }
      }
    }
    const task: ScheduleTaskRecord = {
      taskId: randomUUID(),
      sessionId: input.sessionId,
      title: cleanDisplayText(input.title),
      shortTitle: copy.shortTitle,
      // description 同样在展示回退链里，占位词不能落库（否则传感器/规则板读到「undefined」）
      description: cleanDisplayText(input.description) ?? "",
      kind: input.kind,
      category: input.category,
      recurrence: schedule.recurrence,
      timezone: tz,
      runAt: schedule.runAt,
      nextRunAt: schedule.nextRunAt,
      cronExpression: schedule.cronExpression,
      rule: this.ruleForSchedule(schedule.recurrence, schedule.cronExpression, schedule.runAt, tz) ?? undefined,
      webhookToken: this.normalizeWebhookToken(input.webhookToken),
      status: "active",
      reminderMessage: copy.reminderMessage,
      action: input.action,
      agentTask: input.agentTask,
      durationMinutes: normalizeDurationMinutes(input.durationMinutes),
      remindBeforeMinutes: normalizeRemindBeforeMinutes(input.remindBeforeMinutes),
      location: input.location?.trim() || undefined,
      source: input.source,
      ...(tentative ? { timeState: "tentative" as const } : {}),
      sourceBookingOrderId: input.sourceBookingOrderId?.trim() || undefined,
      sourceRefId: input.sourceRefId?.trim() || undefined,
      createdAt: now,
      updatedAt: now,
    };
    await this.applyReminderPlanOnCreate(task, input, copy);
    this.byTaskId.set(task.taskId, task);
    await this.persist();
    await this.emitTaskChange("created", task);
    if (tentative) {
      // 写入即收口：每次新增待定草稿顺手清掉超龄/超量草稿
      await this.pruneTentativeTasks(input.sessionId);
    }
    return task;
  }

  /**
   * 真实路程因子解析：任务带地点线索且注入了估算器时，取「用户当前位置 ×
   * 目的地」的驾车估时；失败/无注入返回 null，策略层回退 venue 静态表。
   * 估算器实现方自带时限，这里再兜一层异常——路程估时永远不挡创建主链路。
   */
  private async routeFactorFor(sessionId: string, location: string | undefined): Promise<RouteEstimate | null> {
    const dest = location?.trim();
    if (!dest || !this.routeEstimator) return null;
    try {
      const estimate = await this.routeEstimator({ sessionId, location: dest });
      if (estimate && estimate.durationMin > 0) return estimate;
    } catch {
      // 路程估时失败不挡创建
    }
    return null;
  }

  /** 因子顾问（schedule-reminder-policy.ts）出建议计划：只读，不落库。 */
  private async computePolicyPlan(
    task: Pick<
      ScheduleTaskRecord,
      "sessionId" | "runAt" | "timezone" | "description" | "reminderMessage" | "location" | "source"
    >,
  ): Promise<ReminderPolicyPlan | null> {
    if (!isReminderPolicyEligible({
      kind: "reminder",
      recurrence: "none",
      category: undefined,
      source: task.source,
      status: "active",
    })) return null;
    const route = await this.routeFactorFor(task.sessionId, task.location);
    return buildReminderPolicy({
      runAt: task.runAt,
      timezone: task.timezone,
      description: task.description,
      reminderMessage: task.reminderMessage,
      location: task.location,
      source: task.source,
      habits: this.habitHintsFor(task.sessionId),
      rhythm: this.rhythmHintsFor(task.sessionId),
      // 提前量段要按统一时间源判「是否还来得及」：漏传时策略层回退 new Date()，
      // 冻结时钟的调用方（含测试）会被真实墙上时钟判定成「全部已过期」而整段丢弃
      now: this.now(),
      ...(route
        ? { travelMinutesOverride: route.durationMin, routeSource: route.source }
        : {}),
    });
  }

  /**
   * 创建时编译 ReminderPlan（2026-12-24 架构改造）：
   *  - advanceReminders 显式传入 → 原样编译（Agent 决策，decidedBy=agent）；空数组=纯时刻提醒；
   *  - remindBeforeMinutes 显式提前量 → 用户/来源显式意愿，直接生效；
   *  - 外部接入来源（email/sms/ics/booking，非 manual）且无显式提前量 → 因子顾问生成来源侧计划；
   *  - 其余（对话/手动创建的定时提醒）→ 纯时刻 point，只有 main 一个 stage，绝不自动加段。
   */
  private async applyReminderPlanOnCreate(
    task: ScheduleTaskRecord,
    input: CreateScheduleTaskInput,
    copy: { shortTitle?: string; reminderMessage?: string },
  ): Promise<void> {
    if (task.kind !== "reminder") return;
    const nowIso = this.now().toISOString();
    const baseMessage = copy.reminderMessage || copy.shortTitle || "";
    if (input.advanceReminders !== undefined) {
      const advance = normalizeAdvanceRemindersInput(input.advanceReminders) ?? [];
      task.reminderPlan = buildReminderPlan({
        shape: input.reminderShape ?? (advance.length > 0 ? "event" : "point"),
        decidedBy: "agent",
        decidedAt: nowIso,
        baseMessage,
        advanceReminders: advance,
      });
      task.reminderShape = task.reminderPlan.shape;
      task.remindBeforeMinutes = advanceOffsetsOf(task.reminderPlan);
      return;
    }
    if (input.remindBeforeMinutes != null) {
      task.reminderPlan = buildReminderPlan({
        shape: "event",
        decidedBy: task.source && task.source !== "manual" ? "source_explicit" : "user_explicit",
        decidedAt: nowIso,
        baseMessage,
        remindBeforeMinutes: input.remindBeforeMinutes,
      });
      task.reminderShape = task.reminderPlan.shape;
      return;
    }
    // 外部接入事件（票务邮件/短信/ICS 订阅等）：以新的 ReminderPlan 作为唯一真源，
    // 因子顾问只产出 plan stages（ReminderPolicyPlan.stages），不再有旧字段
    if (isReminderPolicyEligible(task) && task.source && task.source !== "manual") {
      const policyPlan = await this.computePolicyPlan(task);
      if (policyPlan) {
        task.reminderPlan = buildReminderPlan({
          shape: "event",
          decidedBy: "source_explicit",
          decidedAt: nowIso,
          baseMessage,
          advanceReminders: policyPlan.stages.map((p) => ({
            offsetMinutes: p.offsetMinutes,
            stage: p.stage,
            label: p.label,
            message: p.message,
            reason: `因子 ${policyPlan.policyName}`,
          })),
        });
        task.reminderShape = task.reminderPlan.shape;
        task.remindBeforeMinutes = advanceOffsetsOf(task.reminderPlan);
        return;
      }
    }
    task.reminderPlan = buildReminderPlan({
      shape: input.reminderShape ?? "point",
      decidedBy: "agent",
      decidedAt: nowIso,
      baseMessage,
      advanceReminders: [],
    });
    task.reminderShape = task.reminderPlan.shape;
    task.remindBeforeMinutes = undefined;
  }

  /**
   * 旧任务兜底 → ReminderPlan：没有 ReminderPlan 的历史任务按 point/仅 main 处理，
   * 旧规则字段已在 load 时删除，任务本身与主提醒保持不动。
   */
  private planFromLegacyTask(
    task: Pick<
      ScheduleTaskRecord,
      "reminderMessage" | "shortTitle" | "updatedAt" | "createdAt"
    >,
  ): ReminderPlan {
    const baseMessage = task.reminderMessage || task.shortTitle || "";
    return buildReminderPlan({
      shape: "point",
      decidedBy: "policy_legacy",
      decidedAt: task.updatedAt || task.createdAt || new Date().toISOString(),
      baseMessage,
      advanceReminders: [],
    });
  }

  /**
   * 只读顾问（calendar action=plan_reminder）：给 Agent 返回分级提醒的事实建议，
   * 不写库。要不要采用、采用哪几段、每段文案，全部由 Agent 决定后经
   * calendar.create/update_task 的 advanceReminders 传入。
   */
  async suggestReminderPlan(input: {
    sessionId: string;
    runAt: string;
    timezone?: string;
    description: string;
    reminderMessage?: string;
    location?: string;
    source?: ScheduleTaskRecord["source"];
    now?: Date;
  }): Promise<{
    shapeHint: ReminderShape;
    suggestions: Array<{
      stage: string;
      label: string;
      offsetMinutes: number;
      offsetText: string;
      fireAtLocal: string;
      reason: string;
      messageDraft: string;
    }>;
    summary?: string;
    noAdvanceReason?: string;
  }> {
    const tz = input.timezone?.trim() || "Asia/Shanghai";
    const route = await this.routeFactorFor(input.sessionId, input.location);
    const plan = buildReminderPolicy({
      runAt: input.runAt,
      timezone: tz,
      description: input.description,
      reminderMessage: input.reminderMessage,
      location: input.location,
      source: input.source,
      habits: this.habitHintsFor(input.sessionId),
      rhythm: this.rhythmHintsFor(input.sessionId),
      now: input.now ?? this.now(),
      ...(route ? { travelMinutesOverride: route.durationMin, routeSource: route.source } : {}),
    });
    if (!plan) {
      return {
        shapeHint: "point",
        suggestions: [],
        noAdvanceReason: "没有出行/候场证据：按纯时刻提醒处理，到点只触发主提醒一次",
      };
    }
    const runMs = Date.parse(input.runAt);
    const factors = plan.factors;
    return {
      shapeHint: "event",
      suggestions: plan.stages.map((p) => ({
        stage: p.stage,
        label: p.label,
        offsetMinutes: p.offsetMinutes,
        fireAtLocal: formatLocalDateTime(runMs - p.offsetMinutes * 60_000, tz),
        reason: `因子 ${plan.policyName}：路面/候场预估 ${formatDurationZh(factors.travelMinutes)}、出门准备 ${formatDurationZh(factors.prepMinutes)}`,
        offsetText: formatDurationZh(p.offsetMinutes),
        messageDraft: p.message,
      })),
      summary: plan.summary,
    };
  }

  async updateTask(
    taskId: string,
    input: UpdateScheduleTaskInput,
    opts?: { internal?: boolean },
  ): Promise<ScheduleTaskRecord> {
    const task = this.byTaskId.get(taskId);
    if (!task) {
      throw new Error("task not found");
    }
    // 单一主（2026-12-25）：重要日子物化的年度提醒不允许外部改期/改文案/暂停，
    // 避免记录与任务脱钩（改完提醒还在、日子却改了）；内部同步走 { internal: true }。
    if (!opts?.internal && task.source === "important_date") {
      throw new Error("该提醒由重要日子库统一管理，请到重要日子中修改或删除");
    }
    if (task.status === "completed" || task.status === "cancelled") {
      throw new Error("task already ended");
    }
    const next: ScheduleTaskRecord = {
      ...task,
      // 落库闸口同 create/load：占位词不能借 update 绕回展示面
      title: cleanDisplayText(input.title) ?? task.title,
      shortTitle: cleanDisplayText(input.shortTitle) ?? task.shortTitle,
      description: cleanDisplayText(input.description) ?? task.description,
      category: input.category ?? task.category,
      recurrence: input.recurrence ?? task.recurrence,
      timezone: input.timezone?.trim() || task.timezone,
      cronExpression:
        input.cronExpression === undefined
          ? task.cronExpression
          : (input.cronExpression?.trim() || undefined),
      webhookToken:
        input.webhookToken === undefined
          ? task.webhookToken
          : this.normalizeWebhookToken(input.webhookToken ?? undefined),
      reminderMessage: cleanDisplayText(input.reminderMessage) ?? task.reminderMessage,
      action: input.action ?? task.action,
      agentTask: input.agentTask ?? task.agentTask,
      durationMinutes:
        input.durationMinutes !== undefined
          ? normalizeDurationMinutes(input.durationMinutes)
          : task.durationMinutes,
      remindBeforeMinutes:
        input.remindBeforeMinutes !== undefined
          ? normalizeRemindBeforeMinutes(input.remindBeforeMinutes)
          : task.remindBeforeMinutes,
      location:
        input.location !== undefined ? input.location?.trim() || undefined : task.location,
      ...(input.timeState !== undefined ? { timeState: input.timeState } : {}),
      updatedAt: this.now().toISOString(),
    };
    // 更新同样过文案契约闸（改期/改写不得把回声文案带进展示链）。
    const copy = normalizeReminderDisplayCopy(
      next.kind,
      next.shortTitle,
      next.reminderMessage,
    );
    next.shortTitle = copy.shortTitle;
    next.reminderMessage = copy.reminderMessage;
    if (
      input.runAt !== undefined ||
      input.recurrence !== undefined ||
      input.timezone !== undefined ||
      input.cronExpression !== undefined
    ) {
      const schedule = this.resolveSchedule(
        input.runAt ?? task.runAt,
        next.recurrence,
        next.timezone,
        next.cronExpression,
      );
      next.recurrence = schedule.recurrence;
      next.runAt = schedule.runAt;
      next.nextRunAt = schedule.nextRunAt;
      next.cronExpression = schedule.cronExpression;
      next.rule =
        this.ruleForSchedule(schedule.recurrence, schedule.cronExpression, schedule.runAt, next.timezone) ??
        undefined;
    }
    if (input.status) {
      next.status = input.status;
      if (input.status === "cancelled") {
        next.nextRunAt = null;
      }
    }
    await this.reconcileReminderPlanOnUpdate(task, next, input);
    this.validateKindPayload(next.kind, next.reminderMessage, next.action, next.agentTask);
    this.byTaskId.set(taskId, next);
    await this.persist();
    await this.emitTaskChange("updated", next);
    return next;
  }

  /**
   * 用户确认「这件事办完了」（2026-11-23 通知闭环 M1）：通知栏「完成」按钮与
   * App 内勾选共用这一个入口。
   *   - 单次任务：置 completed（到点后已自动完成的再点一次 → 幂等返回 changed=false）；
   *   - 重复任务：不改调度（"这一次"已过，下一次照常），返回 changed=false。
   * 状态变更走 emitTaskChange("updated")：commitments 收口由装配层既有监听完成，
   * 这里不直接碰 commitment-store。
   */
  async completeTask(taskId: string): Promise<{ task: ScheduleTaskRecord; changed: boolean }> {
    const task = this.byTaskId.get(taskId);
    if (!task) throw new Error("task not found");
    if (task.status === "completed" || task.status === "cancelled") {
      return { task, changed: false };
    }
    if (task.recurrence !== "none" || task.cronExpression) {
      return { task, changed: false };
    }
    const next: ScheduleTaskRecord = {
      ...task,
      status: "completed",
      nextRunAt: null,
      updatedAt: this.now().toISOString(),
    };
    this.byTaskId.set(taskId, next);
    await this.persist();
    await this.emitTaskChange("updated", next);
    return { task: next, changed: true };
  }

  /**
   * 推迟提醒（2026-11-23 通知闭环 M1）：通知栏「N 分钟后」按钮。
   * 单次任务（含刚到点、已被自动置 completed 的）重新激活到 now + minutes 再提醒一次；
   * 提前量分段一律标记为已发，避免推迟后立刻补发一串「还有 N 分钟」。
   * 重复任务不改主调度（推迟会把之后每一次都挪走），直接报错由调用方给出人话回执。
   */
  async snoozeTask(taskId: string, minutes: number): Promise<ScheduleTaskRecord> {
    const task = this.byTaskId.get(taskId);
    if (!task) throw new Error("task not found");
    if (task.status === "cancelled") throw new Error("task already cancelled");
    if (task.recurrence !== "none" || task.cronExpression) {
      throw new Error("recurring task snooze not supported");
    }
    const mins = Math.min(Math.max(Math.round(Number(minutes) || 0), 1), 24 * 60);
    const nowMs = this.now().getTime();
    const runAt = new Date(nowMs + mins * 60_000).toISOString();
    const stageViews = this.advanceStageViewsFor(task);
    const allStageIds = stageViews.map((s) => s.stageId);
    const next: ScheduleTaskRecord = {
      ...task,
      status: "active",
      runAt,
      nextRunAt: runAt,
      firedStageIds: allStageIds.length ? [...new Set(allStageIds)] : undefined,
      updatedAt: new Date(nowMs).toISOString(),
    };
    this.byTaskId.set(taskId, next);
    await this.persist();
    await this.emitTaskChange("updated", next);
    return next;
  }

  async triggerNow(taskId: string): Promise<void> {
    const task = this.byTaskId.get(taskId);
    if (!task) throw new Error("task not found");
    if (task.status !== "active") throw new Error("current task is not active");
    await this.executeTask(task, this.now().toISOString());
  }

  async triggerByWebhookToken(webhookToken: string): Promise<ScheduleTaskRecord> {
    const token = webhookToken.trim();
    if (!token) throw new Error("webhook token is required");
    const task = Array.from(this.byTaskId.values()).find((entry) => entry.webhookToken === token);
    if (!task) throw new Error("webhook task not found");
    if (task.status !== "active") throw new Error("current task is not active");
    await this.executeTask(task, this.now().toISOString());
    return this.byTaskId.get(task.taskId) ?? task;
  }

  private async tick(): Promise<void> {
    const now = this.now().getTime();
    await this.firePreReminders(now);
    const dueTasks = Array.from(this.byTaskId.values()).filter((task) => {
      if (task.status !== "active" || !task.nextRunAt) return false;
      return new Date(task.nextRunAt).getTime() <= now;
    });
    for (const task of dueTasks) {
      if (this.runningTaskIds.has(task.taskId)) continue;
      this.runningTaskIds.add(task.taskId);
      const plannedAt = task.nextRunAt ?? this.now().toISOString();
      void this.executeTask(task, plannedAt).finally(() => {
        this.runningTaskIds.delete(task.taskId);
      });
    }
  }

  /**
   * 更新侧的计划对账（2026-12-24 架构改造：服务端不再自动重算/追加提前段）：
   *  - 显式传入 advanceReminders → 按 Agent 决策整体替换（[] = 清空提前段）；
   *  - 显式传入 remindBeforeMinutes → 用户/来源显式提前量接管；
   *  - 其余更新（改期/改内容/改地点）→ 保留现有计划；各段是相对 runAt 的偏移，
   *    事件时间变化时自动平移（默认行为，无需确认），并清零本周期已发记录；
   *    需要调整提前段时由 Agent 显式传 advanceReminders 替换。
   */
  private reconcileReminderPlanOnUpdate(
    previous: ScheduleTaskRecord,
    next: ScheduleTaskRecord,
    input: UpdateScheduleTaskInput,
  ): void {
    if (next.kind !== "reminder") return;
    const nowIso = this.now().toISOString();
    const baseMessage = next.reminderMessage || next.shortTitle || "";
    const resetFired = () => {
      next.firedStageIds = undefined;
    };
    if (input.advanceReminders !== undefined) {
      const advance = normalizeAdvanceRemindersInput(input.advanceReminders) ?? [];
      next.reminderPlan = buildReminderPlan({
        shape: input.reminderShape ?? (advance.length > 0 ? "event" : "point"),
        decidedBy: "agent",
        decidedAt: nowIso,
        baseMessage,
        advanceReminders: advance,
      });
      next.reminderShape = next.reminderPlan.shape;
      next.remindBeforeMinutes = advanceOffsetsOf(next.reminderPlan);
      resetFired();
      return;
    }
    if (input.remindBeforeMinutes !== undefined) {
      next.reminderPlan = buildReminderPlan({
        shape: "event",
        decidedBy: next.source && next.source !== "manual" ? "source_explicit" : "user_explicit",
        decidedAt: nowIso,
        baseMessage,
        remindBeforeMinutes: input.remindBeforeMinutes,
      });
      next.reminderShape = next.reminderPlan.shape;
      next.remindBeforeMinutes = advanceOffsetsOf(next.reminderPlan);
      resetFired();
      return;
    }
    const planned = next.reminderPlan ?? this.planFromLegacyTask(next);
    // 主段文案跟随任务 reminderMessage（Agent 改写文案后 main.message 同步）
    const stages =
      input.reminderMessage !== undefined
        ? planned.stages.map((s) =>
            s.role === "main" ? { ...s, message: baseMessage } : s,
          )
        : planned.stages;
    next.reminderPlan = { ...planned, stages };
    next.remindBeforeMinutes = advanceOffsetsOf(next.reminderPlan);
    if (!next.reminderShape) next.reminderShape = planned.shape;
    const scheduleChanged =
      (input.runAt !== undefined && input.runAt !== previous.runAt) ||
      (input.timezone !== undefined && input.timezone !== previous.timezone) ||
      (input.recurrence !== undefined && input.recurrence !== previous.recurrence) ||
      (input.cronExpression !== undefined && input.cronExpression !== previous.cronExpression);
    if (scheduleChanged) resetFired();
  }

  /** 汇总任务当前生效的提前段：唯一来源 reminderPlan.stages。 */
  private advanceStageViewsFor(task: ScheduleTaskRecord): Array<{
    stageId: string;
    offsetMinutes: number;
    stage?: string;
    label: string;
    message?: string;
  }> {
    const views: Array<{
      stageId: string;
      offsetMinutes: number;
      stage?: string;
      label: string;
      message?: string;
    }> = [];
    const seenIds = new Set<string>();
    for (const s of advanceStagesOfPlan(task.reminderPlan)) {
      const id = s.stageId?.trim() || `${s.stage ?? "advance"}-${s.offsetMinutes}`;
      if (seenIds.has(id)) continue;
      seenIds.add(id);
      views.push({
        stageId: id,
        offsetMinutes: s.offsetMinutes,
        stage: s.stage,
        label: s.label,
        message: s.message,
      });
    }
    return views.sort((a, b) => b.offsetMinutes - a.offsetMinutes);
  }

  /** 提前量提醒：按计划的 advance stage 各推送一次（不产生 run、不推进 nextRunAt），每段只发一次。 */
  private async firePreReminders(now: number): Promise<void> {
    if (!this.reminderHandler) return;
    for (const task of Array.from(this.byTaskId.values())) {
      if (task.status !== "active" || !task.nextRunAt) continue;
      if (task.kind !== "reminder") continue;
      const stages = this.advanceStageViewsFor(task);
      if (!stages.length) continue;
      const runMs = new Date(task.nextRunAt).getTime();
      // 已发记录唯一真源：firedStageIds（按 stageId 段隔离）
      const firedStageIds = new Set(task.firedStageIds ?? []);
      const dueStages = stages.filter(
        (s) =>
          !firedStageIds.has(s.stageId) &&
          now >= runMs - s.offsetMinutes * 60_000 &&
          now < runMs,
      );
      if (dueStages.length === 0) continue;
      const updated: ScheduleTaskRecord = {
        ...task,
        firedStageIds: [...(task.firedStageIds ?? []), ...dueStages.map((s) => s.stageId)],
      };
      this.byTaskId.set(task.taskId, updated);
      await this.persist();
      // 文案单一来源：Agent 写好的 stage.message 优先；没有专属文案时回落到主文案，不再拼【提前N分钟】机器前缀
      const base = task.reminderMessage || task.shortTitle || "";
      for (const stageView of dueStages) {
        let message = stageView.message?.trim() || base;
        // 出发段实时富化（2026-10-05）：触发瞬间重算一次「当前位置 × 目的地」
        // 的实时路程，文案带真实车程；实时路程+到场缓冲已超过剩余时间 → 升档
        // 走到点弹窗决策出口（轻触达拦不住迟到的出发）。
        if (stageView.stage === "depart" && task.location?.trim()) {
          const estimate = await this.routeFactorFor(task.sessionId, task.location);
          const remainingMin = (runMs - now) / 60_000;
          if (estimate) {
            const routeNote = `${task.location} 当前车程约 ${formatDurationZh(estimate.durationMin)}${
              estimate.source === "amap" ? "（含实时路况）" : ""
            }`;
            if (
              remainingMin > 0 &&
              estimate.durationMin > remainingMin + DEPART_ESCALATE_SLACK_MIN
            ) {
              message =
                `现在就出发：${routeNote}，距开始只剩 ${formatDurationZh(Math.max(1, Math.round(remainingMin)))}，` +
                `再不走就要迟到了。`;
              try {
                await this.reminderHandler(updated, message, {
                  stageId: stageView.stageId,
                  stageLabel: stageView.label,
                });
                continue;
              } catch {
                // 升档推送失败 → 退回轻触达，不吞掉提醒
              }
            } else {
              message = `${message.replace(/。$/, "")}，${routeNote}。`;
            }
          }
        }
        try {
          await this.reminderHandler(updated, message, {
            preReminder: true,
            stageId: stageView.stageId,
            stageLabel: stageView.label,
          });
        } catch {
          // 提前提醒推送失败不影响主触发链路
        }
      }
    }
  }

  private async executeTask(task: ScheduleTaskRecord, plannedAt: string): Promise<void> {
    // 迟跑判定：超过阈值不执行、记 missed、通知一次；阈值内照常执行
    const lagMs = this.now().getTime() - new Date(plannedAt).getTime();
    if (Number.isFinite(lagMs) && lagMs > MISSED_LAG_MS) {
      await this.recordMissedRun(task, plannedAt);
      return;
    }
    const startedAt = this.now().toISOString();
    const runId = randomUUID();
    const run: ScheduleTaskRun = {
      runId,
      taskId: task.taskId,
      plannedAt,
      startedAt,
      endedAt: startedAt,
      status: "success",
    };
    try {
      if (task.kind === "reminder") {
        // 文案契约（2026-12-05 用户定调）：到点推送只落模型手笔（reminderMessage）
        // 或模型产出的中性事项词（shortTitle），title/description 是用户原句或
        // 事项原文（回声），一律不再进投递链；缺失留空，由装配层的到点组稿补写。
        const message = task.reminderMessage || task.shortTitle || "";
        run.output = {
          type: "reminder",
          title: task.title,
          message,
        };
      } else if (task.kind === "weather_brief") {
        if (!this.weatherBriefHandler) {
          throw new Error("weather brief handler is not configured");
        }
        run.output = await this.weatherBriefHandler(task);
      } else if (task.kind === "agent_task") {
        if (!this.agentTaskHandler) {
          throw new Error("agent task handler is not configured");
        }
        run.output = await this.agentTaskHandler(task);
      } else {
        run.output = await this.executeAction(task);
      }
    } catch (e) {
      run.status = "failed";
      run.error = e instanceof Error ? e.message : String(e);
    } finally {
      run.endedAt = this.now().toISOString();
      const nextTaskState = this.computeNextTaskState(task, run.status === "success", run.error);
      this.byTaskId.set(task.taskId, nextTaskState);
      const list = this.runsByTaskId.get(task.taskId) ?? [];
      list.push(run);
      this.runsByTaskId.set(task.taskId, list);
      await this.persist();
      await this.emitTaskChange("updated", nextTaskState);
      if (run.status === "failed" && nextTaskState.status === "failed" && task.status !== "failed") {
        // 刚进入死信（本次之前还在重试队列里）→ 通知一次，之后不再重复打扰
        try {
          this.taskDeadLetterHandler?.(nextTaskState);
        } catch {
          /* 通知失败不影响任务记账 */
        }
      }
      if (task.kind === "reminder" && run.status === "success" && this.reminderHandler) {
        // 文案契约（2026-12-05 用户定调）：reminderMessage/shortTitle 之外一律不兜
        // ——description 是用户原句（回声），此前「只配垫底」实际上就是照搬进弹窗。
        // 缺失留空，装配层会先经一次 LLM 到点组稿再投递（见 bootstrap handler）。
        const message = task.reminderMessage || task.shortTitle || "";
        // 触发时刻快照（2026-12-06）：nextTaskState 里 nextRunAt 已经推进到**下一次**
        // （每天重复的提醒会变成明天同一时刻）。投递链用 nextRunAt 生成 firedAt /
        // 稳定 messageId，直接传 nextTaskState 会让气泡时间变成未来时刻、台账也记错
        // 周期。这里只把「本次刚刚触发的这一跳」交给 handler：取触发前任务的
        // nextRunAt（手动 triggerNow 时 plannedAt 是当前时刻，不能用它）。
        const firedOccurrenceAt = task.nextRunAt ?? task.runAt;
        await this.reminderHandler({ ...nextTaskState, nextRunAt: firedOccurrenceAt }, message);
      }
    }
  }

  /**
   * 到期但迟到超阈：不执行任何 handler，记 status=missed 的 run，
   * 任务状态按"已处理"收口（单次 → completed；周期 → 推进到下一个未来槽位，
   * 循环推进避免停机多天后每个陈旧槽位连环触发 missed）。
   */
  private async recordMissedRun(task: ScheduleTaskRecord, plannedAt: string): Promise<void> {
    const nowIso = this.now().toISOString();
    const run: ScheduleTaskRun = {
      runId: randomUUID(),
      taskId: task.taskId,
      plannedAt,
      startedAt: nowIso,
      endedAt: nowIso,
      status: "missed",
      error: `原定 ${plannedAt}，迟到超过阈值未执行，不再补跑`,
    };
    let next = this.computeNextTaskState(task, true);
    let guard = 0;
    while (
      next.nextRunAt &&
      new Date(next.nextRunAt).getTime() <= this.now().getTime() &&
      guard < 400
    ) {
      next = this.computeNextTaskState(next, true);
      guard += 1;
    }
    this.byTaskId.set(task.taskId, next);
    const list = this.runsByTaskId.get(task.taskId) ?? [];
    list.push(run);
    this.runsByTaskId.set(task.taskId, list);
    await this.persist();
    await this.emitTaskChange("updated", next);
    try {
      this.taskMissedHandler?.(next, plannedAt);
    } catch {
      /* 通知失败不影响任务记账 */
    }
  }

  private computeNextTaskState(
    task: ScheduleTaskRecord,
    wasSuccessful: boolean,
    errorMessage?: string,
  ): ScheduleTaskRecord {
    const updated: ScheduleTaskRecord = {
      ...task,
      lastRunAt: this.now().toISOString(),
      updatedAt: this.now().toISOString(),
      // 主触发后重置提前段已发记录，下一周期可再次推送
      firedStageIds: undefined,
    };
    if (!wasSuccessful) {
      // 失败重试治理：指数退避（60s 起步，封顶 30min），连续失败达阈值进入死信
      // （status=failed，停止调度）——此前是 60s 固定间隔无限重试，
      // agent_task 每次重试都是完整 LLM 回合，持续失败等于无人值守空烧 token。
      const fails = (task.consecutiveFailures ?? 0) + 1;
      updated.consecutiveFailures = fails;
      if (errorMessage) updated.lastError = errorMessage.slice(0, 300);
      if (fails >= DEAD_LETTER_AFTER_FAILURES) {
        updated.status = "failed";
        updated.nextRunAt = null;
        return updated;
      }
      const backoffMs = Math.min(RETRY_BACKOFF_BASE_MS * 2 ** (fails - 1), RETRY_BACKOFF_MAX_MS);
      updated.nextRunAt = new Date(this.now().getTime() + backoffMs).toISOString();
      return updated;
    }
    // 成功清零失败计数
    if (task.consecutiveFailures !== undefined) updated.consecutiveFailures = 0;
    if (task.lastError !== undefined) updated.lastError = undefined;
    if (updated.recurrence === "none" && !updated.cronExpression) {
      updated.status = "completed";
      updated.nextRunAt = null;
      return updated;
    }
    // 推进也走同一个规则引擎：跳过/改期的实例在这里同样生效，
    // 不会出现「列表里跳过了、到点还是响」。
    const rule = this.ruleOf(updated);
    if (rule) {
      const afterMs = new Date(
        updated.lastRunAt ?? updated.nextRunAt ?? updated.runAt,
      ).getTime();
      const nextMs = nextRuleOccurrenceMs({
        rule,
        anchorIso: this.ruleAnchorIso(updated, afterMs),
        timezone: updated.timezone,
        afterMs,
        exdates: updated.excludedOccurrences,
        overrides: updated.occurrenceOverrides,
      });
      updated.nextRunAt = nextMs === null ? null : new Date(nextMs).toISOString();
      if (nextMs === null) updated.status = "completed";
      return updated;
    }
    // 单条 RRULE 表达不了的复杂 cron（步长/一天多次）仍走旧计算（兼容分支）。
    if (updated.cronExpression) {
      updated.recurrence = "cron";
      updated.nextRunAt = this.computeNextCronRun(
        updated.cronExpression,
        updated.timezone,
        updated.lastRunAt ?? updated.runAt,
      );
      return updated;
    }

    const anchorUtc = new Date(updated.nextRunAt ?? updated.runAt);
    const local = this.toLocalInTimezone(anchorUtc, updated.timezone);
    if (updated.recurrence === "daily") {
      local.setDate(local.getDate() + 1);
    } else if (updated.recurrence === "weekly") {
      local.setDate(local.getDate() + 7);
    } else {
      local.setFullYear(local.getFullYear() + 1);
    }
    updated.nextRunAt = this.toUtcFromLocalTime(local, updated.timezone).toISOString();
    return updated;
  }

  private async executeAction(task: ScheduleTaskRecord): Promise<unknown> {
    if (!task.action?.url) {
      throw new Error("action task requires url");
    }
    await assertSafeActionUrl(task.action.url);
    const method = task.action.method ?? "POST";
    const res = await fetch(task.action.url, {
      method,
      headers: {
        "content-type": "application/json",
        ...(task.action.headers ?? {}),
      },
      body:
        method === "GET" || method === "DELETE" ? undefined : JSON.stringify(task.action.body ?? {}),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(`task api call failed: ${res.status} ${res.statusText} ${text}`);
    }
    try {
      return JSON.parse(text);
    } catch {
      return { text };
    }
  }

  private resolveSchedule(
    runAtRaw: string | undefined,
    recurrence: ScheduleRecurrence,
    timezone: string,
    cronExpression?: string,
  ): {
    recurrence: ScheduleRecurrence;
    runAt: string;
    nextRunAt: string | null;
    cronExpression?: string;
  } {
    const normalizedCron = cronExpression?.trim() || undefined;
    if (normalizedCron) {
      const nextRunAt = this.computeNextCronRun(normalizedCron, timezone);
      return {
        recurrence: "cron",
        runAt: nextRunAt,
        nextRunAt,
        cronExpression: normalizedCron,
      };
    }
    if (!runAtRaw?.trim()) {
      throw new Error("runAt or cronExpression is required");
    }
    const runAt = this.parseRunAt(runAtRaw, timezone).toISOString();
    return {
      recurrence,
      runAt,
      nextRunAt: runAt,
    };
  }

  private parseRunAt(raw: string, timezone: string): Date {
    const normalizedRaw = raw.trim();
    const hasExplicitTimezone = /(?:[zZ]|[+\-]\d{2}:\d{2})$/.test(normalizedRaw);
    const utc =
      hasExplicitTimezone
        ? this.parseAbsoluteRunAt(normalizedRaw)
        : this.parseLocalRunAt(normalizedRaw, timezone);
    if (utc.getTime() < this.now().getTime() - 5000) {
      throw new Error("runAt must be in the future");
    }
    return utc;
  }

  private parseAbsoluteRunAt(raw: string): Date {
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) {
      throw new Error("invalid runAt");
    }
    return date;
  }

  private parseLocalRunAt(raw: string, timezone: string): Date {
    const match = raw.match(
      /^(\d{4})-(\d{2})-(\d{2})(?:[T\s](\d{2})(?::(\d{2}))?(?::(\d{2}))?)?$/,
    );
    if (match) {
      const [, year, month, day, hour = "00", minute = "00", second = "00"] = match;
      const local = new Date(
        Number(year),
        Number(month) - 1,
        Number(day),
        Number(hour),
        Number(minute),
        Number(second),
        0,
      );
      return this.toUtcFromLocalTime(local, timezone);
    }
    const date = new Date(raw);
    if (Number.isNaN(date.getTime())) {
      throw new Error("invalid runAt");
    }
    return this.toUtcFromLocalTime(date, timezone);
  }

  private normalizeWebhookToken(token: string | undefined): string | undefined {
    const normalized = token?.trim();
    return normalized ? normalized : undefined;
  }

  /**
   * cron 表达式在 [fromMs, toMs] 内的全部触发时刻（UTC ms）。
   *
   * 逐「本地日」遍历：先判月/日/周是否命中，再对命中的 hours × minutes 组合换算
   * 回 UTC——比逐分钟扫描快两个数量级，也不受窗口长度拖累（computeNextCronRun
   * 那种逐分钟找下一跳只适合单点）。字段语义与 computeNextCronRun 保持一致
   * （日/周同时限定时取 AND），保证「列表里能看到的」与「真正会响的」同源。
   */
  private expandCronOccurrenceTimes(
    cronExpression: string,
    timezone: string,
    fromMs: number,
    toMs: number,
  ): number[] {
    const fields = cronExpression.trim().split(/\s+/);
    if (fields.length !== 5) return [];
    let minutes: Set<number>;
    let hours: Set<number>;
    let daysOfMonth: Set<number>;
    let months: Set<number>;
    let daysOfWeek: Set<number>;
    try {
      minutes = this.parseCronField(fields[0]!, 0, 59);
      hours = this.parseCronField(fields[1]!, 0, 23);
      daysOfMonth = this.parseCronField(fields[2]!, 1, 31);
      months = this.parseCronField(fields[3]!, 1, 12);
      daysOfWeek = this.parseCronField(fields[4]!, 0, 7, true);
    } catch {
      // 非法 cron 不抛：列表接口宁可少渲染，也不能整页 500。
      return [];
    }
    if (fromMs > toMs) return [];
    const sortedHours = [...hours].sort((a, b) => a - b);
    const sortedMinutes = [...minutes].sort((a, b) => a - b);

    const cursor = this.toLocalInTimezone(new Date(fromMs), timezone);
    cursor.setHours(0, 0, 0, 0);
    const endLocal = this.toLocalInTimezone(new Date(toMs), timezone);
    endLocal.setHours(23, 59, 59, 999);
    // 窗口上限兜底：正常查询 ≤ 30/31 天，异常入参也不至于把事件循环拖住。
    const maxDays = Math.min(
      400,
      Math.max(1, Math.ceil((endLocal.getTime() - cursor.getTime()) / 86_400_000) + 2),
    );

    const out: number[] = [];
    for (let i = 0; i < maxDays; i += 1) {
      const y = cursor.getFullYear();
      const mo = cursor.getMonth();
      const d = cursor.getDate();
      const dayStart = new Date(y, mo, d, 0, 0, 0, 0);
      if (dayStart.getTime() > endLocal.getTime()) break;
      if (
        months.has(mo + 1) &&
        daysOfMonth.has(d) &&
        daysOfWeek.has(dayStart.getDay())
      ) {
        for (const h of sortedHours) {
          for (const m of sortedMinutes) {
            const t = this.toUtcFromLocalTime(new Date(y, mo, d, h, m, 0, 0), timezone).getTime();
            if (t >= fromMs && t <= toMs) out.push(t);
          }
        }
      }
      cursor.setDate(d + 1);
      cursor.setHours(0, 0, 0, 0);
    }
    return out.sort((a, b) => a - b);
  }

  private computeNextCronRun(
    cronExpression: string,
    timezone: string,
    fromIso?: string,
  ): string {
    const fields = cronExpression.trim().split(/\s+/);
    if (fields.length !== 5) {
      throw new Error("cronExpression must have 5 fields");
    }
    const minutes = this.parseCronField(fields[0]!, 0, 59);
    const hours = this.parseCronField(fields[1]!, 0, 23);
    const daysOfMonth = this.parseCronField(fields[2]!, 1, 31);
    const months = this.parseCronField(fields[3]!, 1, 12);
    const daysOfWeek = this.parseCronField(fields[4]!, 0, 7, true);
    const base = fromIso ? new Date(fromIso) : this.now();
    const candidate = this.toLocalInTimezone(new Date(base.getTime() + 60_000), timezone);
    candidate.setSeconds(0, 0);
    for (let i = 0; i < 366 * 24 * 60; i += 1) {
      const month = candidate.getMonth() + 1;
      const day = candidate.getDate();
      const hour = candidate.getHours();
      const minute = candidate.getMinutes();
      const dayOfWeek = candidate.getDay();
      if (
        months.has(month) &&
        daysOfMonth.has(day) &&
        hours.has(hour) &&
        minutes.has(minute) &&
        daysOfWeek.has(dayOfWeek)
      ) {
        return this.toUtcFromLocalTime(candidate, timezone).toISOString();
      }
      candidate.setMinutes(candidate.getMinutes() + 1);
    }
    throw new Error("unable to compute next cron run within one year");
  }

  private parseCronField(
    expr: string,
    min: number,
    max: number,
    normalizeSunday = false,
  ): Set<number> {
    const values = new Set<number>();
    for (const rawPart of expr.split(",")) {
      const part = rawPart.trim();
      if (!part) continue;
      const [rangeExpr, stepExpr] = part.split("/");
      const step = stepExpr ? Number(stepExpr) : 1;
      if (!Number.isInteger(step) || step <= 0) {
        throw new Error(`invalid cron step: ${part}`);
      }
      let rangeStart = min;
      let rangeEnd = max;
      if (rangeExpr !== "*") {
        const rangeParts = rangeExpr.split("-");
        if (rangeParts.length === 1) {
          rangeStart = Number(rangeParts[0]);
          rangeEnd = rangeStart;
        } else if (rangeParts.length === 2) {
          rangeStart = Number(rangeParts[0]);
          rangeEnd = Number(rangeParts[1]);
        } else {
          throw new Error(`invalid cron field: ${part}`);
        }
      }
      if (
        !Number.isInteger(rangeStart) ||
        !Number.isInteger(rangeEnd) ||
        rangeStart < min ||
        rangeEnd > max ||
        rangeStart > rangeEnd
      ) {
        throw new Error(`cron field out of range: ${part}`);
      }
      for (let value = rangeStart; value <= rangeEnd; value += step) {
        values.add(normalizeSunday && value === 7 ? 0 : value);
      }
    }
    if (values.size === 0) {
      throw new Error(`empty cron field: ${expr}`);
    }
    return values;
  }

  private async emitTaskChange(
    action: ScheduleTaskChangeAction,
    task: ScheduleTaskRecord,
  ): Promise<void> {
    if (!this.taskChangeHandler) return;
    await this.taskChangeHandler(action, task);
  }

  private toUtcFromLocalTime(localTime: Date, timezone: string): Date {
    const y = localTime.getFullYear();
    const mo = localTime.getMonth();
    const d = localTime.getDate();
    const h = localTime.getHours();
    const mi = localTime.getMinutes();
    const s = localTime.getSeconds();

    let tentative = new Date(Date.UTC(y, mo, d, h, mi, s));

    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const parts = fmt.formatToParts(tentative);
    const tzVals: Record<string, number> = {};
    for (const p of parts) {
      if (p.type !== "literal") tzVals[p.type] = Number(p.value);
    }

    let deltaMs =
      ((h - (tzVals.hour ?? 0)) * 60 + (mi - (tzVals.minute ?? 0))) * 60000 +
      (s - (tzVals.second ?? 0)) * 1000;

    if (deltaMs > 43200000) deltaMs -= 86400000;
    if (deltaMs < -43200000) deltaMs += 86400000;

    return new Date(tentative.getTime() + deltaMs);
  }

  private toLocalInTimezone(utcDate: Date, timezone: string): Date {
    const fmt = new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    });
    const parts = fmt.formatToParts(utcDate);
    const v: Record<string, number> = {};
    for (const p of parts) {
      if (p.type !== "literal") v[p.type] = Number(p.value);
    }
    return new Date(v.year, v.month - 1, v.day, v.hour ?? 0, v.minute ?? 0, v.second ?? 0);
  }

  private validateKindPayload(
    kind: ScheduleTaskKind,
    reminderMessage?: string,
    action?: ScheduleActionConfig,
    agentTask?: ScheduleAgentTaskConfig,
  ): void {
    // reminder 的 reminderMessage 允许为空（2026-11-25 定调：文案只由模型写，
    // 模型缺位时留空，到点展示端落 description/shortTitle 中性字段）。
    if (kind === "action" && !action?.url?.trim()) {
      throw new Error("action task requires action.url");
    }
    if (kind === "agent_task" && !(agentTask?.prompt?.trim() || "").length) {
      throw new Error("agent task requires agentTask.prompt");
    }
  }
}

/**
 * 待定草稿唯一写入入口（2026-12-25）：统一抽取写入钩子与 calendar.add_pending 工具
 * 都走这里，避免两处各自拼 createTask 参数/各自去重；内部依赖 createTask 的归一化
 * 相似标题去重，并在写入后顺手清理超龄/超量草稿。
 */
export async function addPendingScheduleTask(
  service: ScheduleTaskService,
  input: { sessionId: string; title: string; description?: string; timezone?: string },
): Promise<{ task: ScheduleTaskRecord; duplicate: boolean }> {
  const title = String(input.title ?? "").replace(/\s+/g, " ").trim();
  if (!title) throw new Error("待定事项缺少标题");
  const description = String(input.description ?? "").trim() || title;
  const before = new Set(service.listTentativeTasksBySession(input.sessionId).map((t) => t.taskId));
  const task = await service.createTask({
    sessionId: input.sessionId,
    title,
    shortTitle: title,
    description,
    kind: "reminder",
    category: "itinerary",
    recurrence: "none",
    timezone: input.timezone?.trim() || "Asia/Shanghai",
    reminderMessage: description,
    timeState: "tentative",
  });
  await service.pruneTentativeTasks(input.sessionId).catch(() => []);
  return { task, duplicate: before.has(task.taskId) };
}

async function assertSafeActionUrl(rawUrl: string): Promise<void> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error("invalid action.url");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("action.url only supports http/https");
  }
  if (process.env.SCHEDULE_ACTION_ALLOW_PRIVATE === "1") {
    return;
  }
  const hostname = url.hostname.toLowerCase();
  if (hostname === "localhost" || hostname.endsWith(".localhost")) {
    throw new Error("action.url cannot access localhost by default");
  }
  const addresses =
    isIP(hostname)
      ? [{ address: hostname }]
      : await lookup(hostname, { all: true, verbatim: false });
  if (addresses.some((entry) => isPrivateOrLocalAddress(entry.address))) {
    throw new Error("action.url cannot access local or private network by default");
  }
}

function isPrivateOrLocalAddress(address: string): boolean {
  if (address === "::1" || address === "0:0:0:0:0:0:0:1") return true;
  const lower = address.toLowerCase();
  if (lower.startsWith("fe80:") || lower.startsWith("fc") || lower.startsWith("fd")) return true;
  if (lower.startsWith("::ffff:")) {
    return isPrivateOrLocalAddress(address.slice("::ffff:".length));
  }
  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return false;
  }
  const [a, b] = parts;
  return (
    a === 10 ||
    a === 127 ||
    a === 0 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168)
  );
}

/** 顾问建议里的触发时刻本地描述：「M月D日 HH:mm」（与策略摘要口径一致）。 */
function formatLocalDateTime(utcMs: number, timezone: string): string {
  if (!Number.isFinite(utcMs)) return "?";
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone: timezone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    })
      .formatToParts(new Date(utcMs))
      .filter((p) => p.type !== "literal")
      .map((p) => [p.type, p.value]),
  ) as Record<string, string>;
  const hour = String(Number(parts.hour) % 24).padStart(2, "0");
  return `${Number(parts.month)}月${Number(parts.day)}日 ${hour}:${parts.minute}`;
}
