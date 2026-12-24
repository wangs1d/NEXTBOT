/**
 * 内置 Calendar 工具：在对话中把「定时提醒 / 日程」落到服务端 `ScheduleTaskService`。
 *
 * 单一写入入口（2026-11-01 用户拍板）：模型侧只有 `calendar.create` 一个创建工具。
 * text 优先走确定性解析（`ScheduleIntentService.parseForCreate`），无 text 时走结构化
 * 字段；提醒/日程/天气/agent_task 都落同一条「冲突预检 → 补闹钟 → createTask」路径，
 * 不再出现同一句话经两个工具各建一条提醒的情况（见 schedule-task-service 幂等判重）。
 */
import { resolveActorId } from "../agent/actor-id.js";
import { primarySubjectOf } from "../proactivity/discovery-layer.js";
import type { ScheduleAssertionStore } from "../proactivity/branches/schedule-assertion-store.js";
import { hasImperativeAlarmRequest, repeatRuleFromRecurrence, type ScheduleRecurrence } from "../services/alarm-clock/alarm-intent.js";
import type { AlarmClockService } from "../services/alarm-clock/alarm-clock-service.js";
import type { ScheduleConflictService } from "../services/schedule-conflict-service.js";
import { buildConflictToolResult, precheckCreateConflict } from "../services/schedule-conflict-service.js";
import type { ScheduleIntentService } from "../services/schedule-intent-service.js";
import type { ScheduleDraft } from "../services/schedule-intent-service.js";
import type {
  CreateScheduleTaskInput,
  ScheduleTaskRecord,
  ScheduleTaskService,
} from "../services/schedule-task-service.js";
import {
  addPendingScheduleTask,
  normalizeDurationMinutes,
  normalizeRemindBeforeMinutes,
  parseScheduleTaskCategory,
} from "../services/schedule-task-service.js";
import {
  advanceStagesOfPlan,
  normalizeAdvanceRemindersInput,
  type AdvanceReminderInput,
} from "../services/reminder-plan.js";
import { describeRule } from "../services/schedule-rule.js";
import { toolResultFromScheduleParse } from "./schedule-create-guard.js";
import { buildCreateDeliverySignal, type CreateDeliverySignal } from "./schedule-create-signal.js";
import type { ToolContext, ToolRegistry } from "./tool-registry.js";

/**
 * 模型显式给了 recurrence 就以它为准（2026-11-25「删闸，交给 agent 抉择」）。
 *
 * 自然语言分支此前完全忽略工具参数里的 recurrence，模型即便判断出「这是每天」
 * 也无法修改解析结果——删掉确认闸后必须补上这条覆盖，否则"交给 agent"是空话。
 */
function applyModelRecurrenceOverride(
  draft: ScheduleDraft,
  input: Record<string, unknown>,
): ScheduleDraft {
  const raw = String(input.recurrence ?? "").trim();
  if (!["none", "daily", "weekly", "yearly", "cron"].includes(raw)) return draft;
  const recurrence = raw as ScheduleDraft["recurrence"];
  const cronExpression =
    recurrence === "cron"
      ? String(input.cronExpression ?? "").trim() || draft.cronExpression
      : undefined;
  if (recurrence === draft.recurrence && cronExpression === draft.cronExpression) return draft;
  return { ...draft, recurrence, cronExpression };
}

/**
 * 提醒文案只由主 Agent 写（2026-12-05 用户定调）：text 路径同一次工具调用里
 * 模型给的 shortTitle/reminderMessage 直接覆盖解析草案——不再请内部小模型代写，
 * 人格/记忆/上下文与主对话同源。回声仍由 createTask 落库闸口拦下。
 */
function applyModelCopyOverride(
  draft: ScheduleDraft,
  input: Record<string, unknown>,
): ScheduleDraft {
  if (draft.kind !== "reminder") return draft;
  const shortTitle = String(input.shortTitle ?? "").trim() || draft.shortTitle;
  const reminderMessage = String(input.reminderMessage ?? "").trim() || draft.reminderMessage;
  if (shortTitle === draft.shortTitle && reminderMessage === draft.reminderMessage) return draft;
  return { ...draft, shortTitle, reminderMessage };
}

/** 将 ISO UTC 时间字符串格式化为用户可读的本地时间描述 */
export function formatNextRunAtLocal(iso: string | null | undefined, timezone: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const now = new Date();
  const diffMs = d.getTime() - now.getTime();
  // 90秒内：显示相对时间
  if (diffMs > 0 && diffMs < 90_000) {
    const sec = Math.max(1, Math.round(diffMs / 1000));
    if (sec < 60) return `${sec}秒后`;
    return `${Math.round(sec / 60)}分钟后`;
  }
  // 使用 Intl 显式按用户时区格式化，避免服务器本地时区偏差
  const pad = (n: number) => String(n).padStart(2, "0");
  const timeStr = d.toLocaleString("zh-CN", {
    timeZone: timezone,
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
  const today = (() => {
    const nowLocal = new Date(new Date().toLocaleString("en-US", { timeZone: timezone }));
    const targetLocal = new Date(d.toLocaleString("en-US", { timeZone: timezone }));
    return (
      nowLocal.getFullYear() === targetLocal.getFullYear() &&
      nowLocal.getMonth() === targetLocal.getMonth() &&
      nowLocal.getDate() === targetLocal.getDate()
    );
  })();
  if (today) return `今天 ${timeStr}`;
  const dateStr = d.toLocaleDateString("zh-CN", {
    timeZone: timezone,
    month: "numeric",
    day: "numeric",
  });
  // 日期与时刻之间要有分隔：此前直连拼成「11/611:00」，模型会照抄给用户
  return `${dateStr} ${timeStr}`;
}

/** 0–59 的中文读法：11→十一、20→二十、45→四十五 */
function cnNum(n: number): string {
  const d = ["零", "一", "二", "三", "四", "五", "六", "七", "八", "九"];
  if (n < 10) return d[n];
  if (n < 20) return `十${n % 10 === 0 ? "" : d[n % 10]}`;
  return `${d[Math.floor(n / 10)]}十${n % 10 === 0 ? "" : d[n % 10]}`;
}

/** 按用户时区取出年月日时分（不依赖服务器本地时区） */
function localPartsOf(iso: string, timezone: string) {
  const d = new Date(iso);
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
      .formatToParts(d)
      .map((p) => [p.type, p.value]),
  );
  const rawHour = Number(parts.hour);
  return {
    y: Number(parts.year),
    m: Number(parts.month),
    d: Number(parts.day),
    hour: rawHour === 24 ? 0 : rawHour,
    minute: Number(parts.minute),
  };
}

/**
 * 口语化时间（2026-11-05）：回执给模型的是「明天上午十一点」这种能直接说出口的
 * 说法，而不是 `11/6 11:00`。前一种模型能自然嵌进句子，后一种只能照抄成
 * 「明天 11:00 会提醒你」——像系统播报，没有活人感。
 *
 * 只用于**对话转述**；客户端展示仍用 `formatNextRunAtLocal`（结构化、不随口语变）。
 */
export function formatNextRunAtSpoken(
  iso: string | null | undefined,
  timezone: string,
): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const t = localPartsOf(iso, timezone);
  const now = localPartsOf(new Date().toISOString(), timezone);
  const dayIndex = (p: { y: number; m: number; d: number }) =>
    Math.floor(Date.UTC(p.y, p.m - 1, p.d) / 86_400_000);
  const diff = dayIndex(t) - dayIndex(now);

  const evening = t.hour >= 18;
  let dayWord: string;
  if (diff === 0) dayWord = evening ? "今晚" : "今天";
  else if (diff === 1) dayWord = evening ? "明晚" : "明天";
  else if (diff === 2) dayWord = evening ? "后天晚上" : "后天";
  else if (diff === 3) dayWord = "大后天";
  else dayWord = `${t.m}月${t.d}日`;

  let prefix = dayWord;
  // 「今晚/明晚」已自带时段，不再叠加；其余按钟点补时段词
  if (!dayWord.endsWith("晚")) {
    const session =
      t.hour < 5 ? "凌晨" : t.hour < 8 ? "早上" : t.hour < 12 ? "上午" : t.hour === 12 ? "中午" : t.hour < 18 ? "下午" : "晚上";
    prefix = dayWord + session;
    // 「今天早上」→「今早」、「明天早上」→「明早」更像人话
    if (session === "早上" && diff === 0) prefix = "今早";
    else if (session === "早上" && diff === 1) prefix = "明早";
  }

  const hourWord = t.hour === 0 ? "零" : cnNum(t.hour % 12 === 0 ? 12 : t.hour % 12);
  // 「零点三十分」而不是「零点半」：凌晨说「半」听着别扭
  const minuteWord =
    t.minute === 0
      ? "点"
      : t.minute === 30 && t.hour !== 0
        ? "点半"
        : `点${t.minute < 10 ? "零" : ""}${cnNum(t.minute)}分`;
  return `${prefix}${hourWord}${minuteWord}`;
}

/**
 * 提前提醒的**性质清单**（2026-11-05 用户二次定调：不要任何成句台词）。
 *
 * 上一版这里返回的是 `advanceHint: "到点前还会再提醒你一次"`——一句成文的话。
 * 用户明确否掉：「不需要你硬编码，让 agent 自己知道就行，它结合上下文会说」。
 * 所以这里只暴露枚举事实（departure=出发前、evening_before=前一晚），
 * 不给句子、不给时刻、不给段数；要不要提、怎么提，全交给模型。
 */
function advanceReminderKindsOf(task: {
  reminderPlan?: ScheduleTaskRecord["reminderPlan"];
}): Record<string, string[]> {
  const kinds = new Set<string>();
  const add = (stage?: string) => {
    if (stage === "depart") kinds.add("departure");
    else if (stage === "night_before") kinds.add("evening_before");
    else if (stage === "online_ready") kinds.add("online");
  };
  for (const s of advanceStagesOfPlan(task.reminderPlan)) add(s.stage);
  // 只暴露当前有效段类型（departure / evening_before / online）
  return kinds.size > 0 ? { advanceReminderKinds: [...kinds] } : {};
}

/** Agent 显式传来的提前提醒计划（advanceReminders / reminderShape）。undefined=未传，[]=清空。 */
function parseAdvanceFields(input: Record<string, unknown>): {
  advanceReminders?: AdvanceReminderInput[];
  reminderShape?: "point" | "event";
} {
  const out: {
    advanceReminders?: AdvanceReminderInput[];
    reminderShape?: "point" | "event";
  } = {};
  if (input.advanceReminders !== undefined) {
    out.advanceReminders = normalizeAdvanceRemindersInput(input.advanceReminders) ?? [];
  }
  const shape = String(input.reminderShape ?? "").trim();
  if (shape === "point" || shape === "event") out.reminderShape = shape;
  return out;
}

/** 回执里的计划摘要（供 Agent 确认自己定的分段与文案）。 */
function reminderPlanBriefOf(
  task: ScheduleTaskRecord,
  timezone: string,
): Record<string, unknown> | undefined {
  const plan = task.reminderPlan;
  if (!plan) return undefined;
  const runIso = task.nextRunAt ?? task.runAt;
  const runMs = Date.parse(runIso);
  return {
    shape: plan.shape,
    decidedBy: plan.decidedBy,
    stages: plan.stages.map((s) => ({
      stageId: s.stageId,
      role: s.role,
      ...(s.stage ? { stage: s.stage } : {}),
      label: s.label,
      offsetMinutes: s.offsetMinutes,
      ...(s.role === "advance" && Number.isFinite(runMs)
        ? {
            fireAtLocal: formatNextRunAtSpoken(
              new Date(runMs - s.offsetMinutes * 60_000).toISOString(),
              timezone,
            ),
          }
        : {}),
      ...(s.role === "main" ? { whenSpoken: formatNextRunAtSpoken(runIso, timezone) } : {}),
      message: s.message,
    })),
  };
}

export function buildScheduleCreateInput(
  draft: ScheduleDraft,
  sessionId: string,
  timezone: string,
): CreateScheduleTaskInput {
  const tz = timezone.trim() || "Asia/Shanghai";
  if (draft.kind === "reminder") {
    return {
      sessionId,
      shortTitle: draft.shortTitle?.trim() || undefined,
      description: draft.description,
      kind: "reminder",
      category: draft.category,
      runAt: draft.runAt,
      recurrence: draft.recurrence,
      cronExpression: draft.cronExpression,
      timezone: tz,
      reminderMessage: draft.reminderMessage?.trim() || undefined,
      durationMinutes: draft.durationMinutes,
      location: draft.location?.trim() || undefined,
      remindBeforeMinutes: draft.remindBeforeMinutes,
    };
  }
  if (draft.kind === "action") {
    if (!draft.action?.url) {
      throw new Error("动作任务缺少 action.url");
    }
    return {
      sessionId,
      title: draft.title,
      shortTitle: draft.shortTitle?.trim() || undefined,
      description: draft.description,
      kind: "action",
      category: draft.category,
      runAt: draft.runAt,
      recurrence: draft.recurrence,
      cronExpression: draft.cronExpression,
      timezone: tz,
      action: draft.action,
      durationMinutes: draft.durationMinutes,
    };
  }
  return {
    sessionId,
    title: draft.title,
    shortTitle: draft.shortTitle?.trim() || undefined,
    description: draft.description,
    kind: "weather_brief",
    category: draft.category,
    runAt: draft.runAt,
    recurrence: draft.recurrence,
    cronExpression: draft.cronExpression,
    timezone: tz,
    durationMinutes: draft.durationMinutes,
  };
}

/**
 * 从用户本轮原话确定性解析「list_tasks 要查哪段时间」（2026-11-21 根治 P1）。
 *
 * 背景：旧实现把 from/to 完全交给模型填，缺省 from=now——用户问「昨天有什么安排」
 * 「上周的会议」「今天早上那个提醒过了吗」时，模型漏传/传错 from 就查不到过去日程，
 * 于是明明建过的提醒答「没有」。用户原话（context.userText）才是权威意图源。
 *
 * 纯函数、只吃注入的 now（不读 Date.now），按用户时区算自然日/自然周的边界。
 * 只识别确定的相对时间词；识别不出返回 null，调用方退回模型参数/缺省未来范围。
 */
export type ScheduleRangeIntent = { from: string; to: string; label: string };

function startOfDayUtcMs(dayOffset: number, now: Date, timezone: string): number {
  // 先取「现在」在该时区的本地年月日，再按本地 00:00 反推 UTC 毫秒。
  // 用 Intl 取时区偏移，避免服务器本地时区冒充用户时区。
  const local = localPartsOf(now.toISOString(), timezone);
  const asUtc = Date.UTC(local.y, local.m - 1, local.d, local.hour, local.minute);
  const offsetMs = asUtc - Math.floor(now.getTime() / 60_000) * 60_000;
  return Date.UTC(local.y, local.m - 1, local.d + dayOffset, 0, 0, 0) - offsetMs;
}

export function parseScheduleRangeIntent(
  userText: string | undefined | null,
  now: Date,
  timezone: string,
): ScheduleRangeIntent | null {
  const t = (userText ?? "").replace(/\s+/g, "");
  if (!t) return null;
  const tz = timezone.trim() || "Asia/Shanghai";
  const day = (offset: number) => new Date(startOfDayUtcMs(offset, now, tz)).toISOString();
  const range = (fromOffset: number, toOffset: number, label: string): ScheduleRangeIntent => ({
    from: day(fromOffset),
    to: day(toOffset),
    label,
  });

  // 自然周：以周一为起点。用「用户时区的今天」取星期（0=周日）——
  // 不能用 startOfDayUtcMs 的 UTC 时刻取 getUTCDay：本地 00:00 在前一夜 UTC，
  // 东八区会差一天，导致上周/本周边界整体偏移一天。
  const localToday = localPartsOf(now.toISOString(), tz);
  const todayDow = new Date(Date.UTC(localToday.y, localToday.m - 1, localToday.d)).getUTCDay();
  const daysSinceMonday = (todayDow + 6) % 7;
  // 周偏移：0=本周一，-1=上周一，1=下周一。
  const weekMonday = (weekOffset: number) => -daysSinceMonday + weekOffset * 7;

  // 顺序敏感：先匹配长词/带修饰的词，再匹配泛词。
  if (/大前天/.test(t)) return range(-3, -2, "大前天");
  if (/前天/.test(t)) return range(-2, -1, "前天");
  if (/昨天|昨日|昨晚|昨夜|昨儿/.test(t)) return range(-1, 0, "昨天");
  if (/上上周|上上个星期|上上礼拜/.test(t)) return range(weekMonday(-2), weekMonday(-1), "上上周");
  if (/上周|上个星期|上星期|上礼拜/.test(t)) return range(weekMonday(-1), weekMonday(0), "上周");
  if (/这周|本周|这个星期|这星期|这礼拜|本周内/.test(t)) return range(weekMonday(0), weekMonday(1), "本周");
  if (/下周|下个星期|下星期|下礼拜/.test(t)) return range(weekMonday(1), weekMonday(2), "下周");
  if (/大后天/.test(t)) return range(3, 4, "大后天");
  if (/后天/.test(t)) return range(2, 3, "后天");
  if (/明天|明日|明早|明晚|明儿/.test(t)) return range(1, 2, "明天");
  if (/今天|今日|今早|今晚|今夜|今儿/.test(t)) return range(0, 1, "今天");
  // 最近/未来 N 天：含今天，共 N 个自然日。数字支持阿拉伯与中文（一…十）。
  const cnDigit: Record<string, number> = {
    一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  };
  const num = "(\\d{1,2}|[一二两三四五六七八九十])";
  const toN = (raw?: string): number => {
    if (!raw) return NaN;
    if (/^\d+$/.test(raw)) return Number(raw);
    return cnDigit[raw] ?? NaN;
  };
  // 匹配「最近3天 / 近三天 / 未来一周 / 接下来2周」，周按 ×7 折算成天。
  const recent = t.match(new RegExp(`最近${num}天|近${num}天|过去${num}天`));
  if (recent) {
    const n = toN(recent[1] ?? recent[2] ?? recent[3]);
    if (n >= 1 && n <= 90) return range(-(n - 1), 1, `最近${n}天`);
  }
  const futureDay = t.match(new RegExp(`未来${num}天|接下来${num}天|今后${num}天`));
  if (futureDay) {
    const n = toN(futureDay[1] ?? futureDay[2] ?? futureDay[3]);
    if (n >= 1 && n <= 90) return range(0, n, `未来${n}天`);
  }
  const futureWeek = t.match(new RegExp(`未来${num}周|接下来${num}周|今后${num}周|未来${num}个?星期`));
  if (futureWeek) {
    const w = toN(futureWeek[1] ?? futureWeek[2] ?? futureWeek[3] ?? futureWeek[4]);
    if (w >= 1 && w <= 12) return range(0, w * 7, `未来${w}周`);
  }
  return null;
}

/**
 * 用户明确要闹钟/叫醒/响铃时在日程任务之外补建真闹钟（kind=alarm）。
 *
 * 判定权归模型传入的 alarmIntent（calendar.create schema 字段），废除正则文本匹配。
 * 2026-11-23 口径放宽：从「仅睡觉叫醒」扩到「用户明确说闹钟/叫醒/响铃」（含「定个
 * 8 点闹钟」「用闹钟提醒我」）——用户实测「明确要求用闹钟仍只弹窗」后定调；只有
 * 没提闹钟字样的纯提醒（「提醒我开会」）不建。模型之外的保护仍是确定性代码：
 * 时间必须成立、RRULE 子集支持。
 *
 * 日程任务照常创建（今日安排/编辑/删除生态不动）；真闹钟经 alarm-clock 链路
 * alarm.sync 下发到手机端本地精确调度（AlarmManager，杀进程也响）。
 * 幂等由 AlarmStore.findDuplicate（同 label 同 fireAt ±60s）兜底，口头重复不炸双响。
 *
 * 返回建好的闹钟摘要；alarmIntent 非 true / 服务未装配 / 时间已过 / yearly 重复
 * 返回 null，调用方按纯日程提醒转述。
 */
export function createLinkedAlarmIfRequested(
  getAlarmClockService: (() => AlarmClockService | null) | undefined,
  input: {
    alarmIntent: boolean;
    label: string;
    runAt: string;
    recurrence: string;
    /** recurrence=cron 时的表达式（「除周一」等排除式重复靠它转 RRULE.BYDAY）。 */
    cronExpression?: string;
    actorId: string;
  },
): { alarmId: string; nextFireAt: string | null; repeatRule: string | null; label: string } | null {
  const alarmClockService = getAlarmClockService?.();
  if (!alarmClockService) return null;
  // 模型没明确表态 = 用户没要睡觉叫醒：宁缺勿滥，绝不误建会真的响铃的闹钟
  if (input.alarmIntent !== true) return null;
  // 时间语义必须成立：过去时刻/非法时间不建闹钟（日程层自会给出自己的报错路径）
  const fireMs = new Date(input.runAt).getTime();
  if (!Number.isFinite(fireMs) || fireMs <= Date.now()) return null;
  const { rule, ok } = repeatRuleFromRecurrence(
    input.recurrence as ScheduleRecurrence,
    input.cronExpression,
  );
  if (!ok) return null;
  const label = input.label.trim().slice(0, 24) || "闹钟";
  try {
    const { alarm } = alarmClockService.createAlarm({
      actorId: input.actorId,
      label,
      kind: "alarm",
      fireAt: input.runAt,
      repeatRule: rule,
      source: "agent",
      // 语音叫醒：服务端在建钟时由 SpeechHub 生成话术 + 预合成 mp3，随 alarm.sync
      // 下发到端侧缓存；到点本地 AlarmManager 直接播，不依赖联网。
      wakeMode: { level: "voice_talk", volumeRamp: true },
    });
    return { alarmId: alarm.id, nextFireAt: alarm.nextFireAt ?? null, repeatRule: rule, label };
  } catch {
    // 闹钟链路任何异常都不阻断日程创建：退化为纯提醒（与旧行为一致）
    return null;
  }
}

export function registerCalendarTools(
  registry: ToolRegistry,
  scheduleTaskService: ScheduleTaskService,
  scheduleIntentService: ScheduleIntentService,
  conflictService?: ScheduleConflictService,
  /** 闹钟服务懒取用器：闹钟服务在装配序列后段构造，用 getter 解耦创建顺序 */
  getAlarmClockService?: () => AlarmClockService | null,
  /** 上传树枝日程主张库（可选）：批量导入课表/行程表时落版本链（缺省跳过） */
  assertionStore?: ScheduleAssertionStore,
  /** 重要日子服务（可选，懒取用）：remember/list/forget_important_date 动作 */
  getImportantDateService?: () => import("../services/important-date-service.js").ImportantDateService | null,
): void {
  /**
   * 统一创建回执（所有 kind 同一形状）：模型只读 whenSpoken / reminderMessage
   * 即可转述，不再按入口工具记不同字段。
   *
   * 2026-11-05 用户定调（根治「系统自己配了三级提醒」旁白）：分级预告计划是**内部
   * 编排**，一律不进模型可见回执——此前透出 remindPlan（stages 含 label / fireAtLocal），
   * 确认轮又要求「把预告段转告用户」，模型只能逐条念 21:00 睡前备忘 / 9:00 起床闹钟 /
   * 10:00 该出门了，并借 schema 里的「系统自动分级」把自己说成后台。
   * 只保留 hasAdvanceReminder（是否有提前提醒）——唯一用途是防止模型说「只响一次」
   * （2026-10-25 事故），该标记内部使用，禁止向用户解释。
   */
  const buildCreateResponse = (
    task: ScheduleTaskRecord,
    timezone: string,
    summary: string,
    linkedAlarm: ReturnType<typeof createLinkedAlarmIfRequested> = null,
    /** 确定性事实信号（2026-12-02）：见 tools/schedule-create-signal.ts。null = 无信息量。 */
    signal: CreateDeliverySignal | null = null,
  ): Record<string, unknown> => ({
    ok: true,
    matched: true,
    summary: linkedAlarm ? "闹钟已设置（手机端到点响铃）" : summary,
    taskId: task.taskId,
    // 提醒确认卡的唯一事实源（2026-11-07）：时区来自设备属性/工具入参，
    // 渲染层据此把 ISO 时刻折算成「明早 07:00」，绝不猜时区；status 由
    // 状态机推进（created → updated / cancelled / fired），模型不参与排版。
    timezone,
    runAt: task.nextRunAt,
    status: "created",
    ...(linkedAlarm
      ? { alarmId: linkedAlarm.alarmId, alarmNextFireAt: linkedAlarm.nextFireAt }
      : {}),
    // 静默降级的根治（2026-12-02）：不再靠 schema 描述里的行为约束让模型"记得传
    // alarmIntent"，而是把事实摆回执里——原句提到响铃但本次没建真闹钟时，模型
    // 当轮就能自己补一次 create({alarmIntent:true}) 或如实转述"已按弹窗提醒"。
    ...(signal ? { deliverySignal: signal } : {}),
    // 提醒只回模型手笔（reminderMessage/shortTitle）：title 可能是原句回声，不兜。
    title:
      task.kind === "reminder"
        ? task.reminderMessage || task.shortTitle
        : task.title,
    shortTitle: task.shortTitle,
    kind: task.kind,
    category: task.category,
    nextRunAt: task.nextRunAt,
    // 给模型的是能直接说出口的说法（「明天上午十一点」），不是 `11/6 11:00`：
    // 机器格式会被原样抄进气泡（真机：「明天 11:00 会提醒你看牙医」）。
    whenSpoken: formatNextRunAtSpoken(task.nextRunAt, timezone),
    durationMinutes: task.durationMinutes,
    location: task.location,
    // remindBeforeMinutes 不回显（2026-11-05）：自动分级的偏移数组 [840,120,60]
    // 就是分级计划的数值形态，模型能据此算出三个时间点照念。用户显式要求的
    // 提前量模型自己传过参、本来就知道，无需回读。
    hasAdvanceReminder: advanceStagesOfPlan(task.reminderPlan).length > 0,
    ...(task.kind === "reminder"
      ? {
          reminderShape:
            task.reminderShape ?? task.reminderPlan?.shape ?? "point",
          ...(reminderPlanBriefOf(task, timezone)
            ? { reminderPlan: reminderPlanBriefOf(task, timezone) }
            : {}),
        }
      : {}),
    ...advanceReminderKindsOf(task),
    recurrence: task.recurrence,
    reminderMessage: task.reminderMessage,
  });

  /** 闹钟建好之后把 id 写回任务：删除/改期靠它级联到设备闹钟（见 delete_task）。 */
  const linkAlarmToTask = async (
    taskId: string,
    linkedAlarm: ReturnType<typeof createLinkedAlarmIfRequested>,
  ): Promise<void> => {
    if (!linkedAlarm) return;
    try {
      await scheduleTaskService.setLinkedAlarmId(taskId, linkedAlarm.alarmId);
    } catch {
      // 回填失败不阻断创建回执：删除侧还有「文案 + 下一跳时刻」反查兜底
    }
  };

  /** 自然语言分支：text → 确定性解析 → 冲突预检 → 补闹钟 → createTask。 */
  const createFromText = async (
    text: string,
    input: Record<string, unknown>,
    context: ToolContext,
  ): Promise<Record<string, unknown>> => {
    const sessionId = resolveActorId(context);
    const tz = String(input.timezone ?? "Asia/Shanghai").trim() || "Asia/Shanghai";
    const forceCreate = input.forceCreate === true;
    // 重复创建由 ScheduleTaskService.createTask 幂等兜底（同会话同事项同时间签名
    // 返回已有任务），工具侧不再维护独立的去重缓存。
    const parsed = await scheduleIntentService.parseForCreate(sessionId, text, {
      userTimezone: context.clientLocation?.timezone?.trim() || tz,
    });
    const guarded = toolResultFromScheduleParse(parsed);
    if (!guarded.proceed) return guarded.result;
    const draft = applyModelCopyOverride(
      applyModelRecurrenceOverride(guarded.draft, input),
      input,
    );
    try {
      if (conflictService) {
        const conflictResult = precheckCreateConflict(conflictService, {
          sessionId,
          runAt: draft.runAt,
          durationMinutes: draft.durationMinutes,
          category: draft.category,
          timezone: tz,
          forceCreate,
        });
        if (conflictResult) return conflictResult;
      }
      const payload = {
        ...buildScheduleCreateInput(draft, sessionId, tz),
        ...parseAdvanceFields(input),
      };
      const task = await scheduleTaskService.createTask(payload);
      const linkedAlarm = createLinkedAlarmIfRequested(getAlarmClockService, {
        // 判定权分层（2026-12-02）：① 明确祈使响铃句（「定个8点的闹钟」「叫我起床」）
        // 由服务端直建本地闹钟——消除漏传后的第二轮回程；② 其余仍归模型的
        // alarmIntent 字段；③ 模糊提及靠回执 deliverySignal 自纠兜底。
        alarmIntent: input.alarmIntent === true || hasImperativeAlarmRequest(context.userText ?? text),
        // 闹钟 label 只取模型手笔文案，回落到 description（用户原句回声）会原样念出来。
        label:
          draft.shortTitle?.trim() ||
          draft.reminderMessage?.trim() ||
          draft.title?.trim() ||
          "闹钟",
        runAt: draft.runAt,
        recurrence: draft.recurrence,
        cronExpression: draft.cronExpression,
        actorId: sessionId,
      });
      // 双写的两半在这里对齐：闹钟 id 落回任务，删除/改期才有句柄可用
      await linkAlarmToTask(task.taskId, linkedAlarm);
      return buildCreateResponse(
        task,
        tz,
        draft.kind === "reminder" ? "提醒已写入日程" : "日程已写入",
        linkedAlarm,
        // 交付事实（2026-12-02）：原句里的响铃词 + 是否真建闹钟。
        // text 路径的时间必然来自原句解析，无需 timeNotInUserText 标记。
        buildCreateDeliverySignal({
          userText: context.userText,
          parsedText: text,
          alarmIntent: input.alarmIntent === true,
          realAlarmCreated: linkedAlarm != null,
        }),
      );
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };

  /** 结构化分支：text 缺省时按字段创建（提醒/天气/agent_task/HTTP 动作）。 */
  const createFromStructured = async (
    input: Record<string, unknown>,
    context: ToolContext,
  ): Promise<Record<string, unknown>> => {
    const sessionId = resolveActorId(context);
    const title = String(input.title ?? "").trim();
    const shortTitle = String(input.shortTitle ?? "").trim() || undefined;
    // 结构化调用可能只给 title（模型常这么写）：description 是事项本体，
    // 允许用 title 补位——两者都是模型手笔，不是用户原句回声。
    const description =
      String(input.description ?? input.subject ?? "").trim() || title;
    const runAt = String(input.runAt ?? "").trim();
    const kindRaw = String(input.kind ?? "reminder").trim();
    const recurrenceRaw = String(input.recurrence ?? "none").trim();
    const timezone = String(input.timezone ?? "Asia/Shanghai").trim() || "Asia/Shanghai";
    const category = parseScheduleTaskCategory(input.category);
    if (!description || !runAt) {
      return {
        ok: false,
        error: "需要 text（自然语言），或同时提供 description（事项）与 runAt（ISO 时间）",
      };
    }
    if (
      kindRaw !== "reminder" &&
      kindRaw !== "action" &&
      kindRaw !== "weather_brief" &&
      kindRaw !== "agent_task"
    ) {
      return { ok: false, error: "kind 须为 reminder、action、weather_brief 或 agent_task" };
    }
    // cron：「除周一」这类排除式重复唯一能表达的形态（结构化分支直传）。
    const cronRaw = String(input.cronExpression ?? "").trim();
    const cronExpression = /^\S+\s+\S+\s+\S+\s+\S+\s+\S+$/.test(cronRaw) ? cronRaw : undefined;
    if (cronRaw && !cronExpression) {
      return { ok: false, error: "cronExpression 须为 5 段 cron（分 时 日 月 周）" };
    }
    const recurrenceOk =
      ["none", "daily", "weekly", "yearly"].includes(recurrenceRaw) ||
      (recurrenceRaw === "cron" && !!cronExpression);
    if (!recurrenceOk) {
      return {
        ok: false,
        error: "recurrence 须为 none、daily、weekly、yearly 或 cron（cron 需同时提供 cronExpression）",
      };
    }
    if (kindRaw !== "reminder" && !title) {
      return { ok: false, error: "非提醒类型需要提供 title" };
    }
    const recurrence = (cronExpression ? "cron" : recurrenceRaw) as ScheduleRecurrence;
    const durationMinutes = normalizeDurationMinutes(input.durationMinutes);
    const remindBeforeMinutes = normalizeRemindBeforeMinutes(input.remindBeforeMinutes);
    const forceCreate = input.forceCreate === true;

    try {
      if (conflictService) {
        const conflictResult = precheckCreateConflict(conflictService, {
          sessionId,
          runAt,
          durationMinutes,
          category,
          timezone,
          forceCreate,
        });
        if (conflictResult) return conflictResult;
      }
      if (kindRaw === "reminder") {
        // 文案只由主 Agent 写（2026-12-05 用户定调）：直接用模型本次调用给的
        // shortTitle/reminderMessage，不再请内部小模型代写；回声由落库闸口置空。
        const copyFields = {
          shortTitle,
          reminderMessage: String(input.reminderMessage ?? "").trim() || undefined,
        };
        const location = String(input.location ?? "").trim() || undefined;
        const task = await scheduleTaskService.createTask({
          sessionId,
          title: title || undefined,
          shortTitle: copyFields.shortTitle,
          description,
          kind: "reminder",
          category,
          runAt,
          recurrence,
          cronExpression,
          timezone,
          reminderMessage: copyFields.reminderMessage,
          durationMinutes,
          location,
          remindBeforeMinutes,
          ...parseAdvanceFields(input),
        });
        const linkedAlarm = createLinkedAlarmIfRequested(getAlarmClockService, {
          // 同 text 路径：明确祈使响铃句服务端直建（见上方判定分层注释）。
          alarmIntent: input.alarmIntent === true || hasImperativeAlarmRequest(context.userText),
          // 同上：不用 description 兜底，避免闹钟名复述用户原句。
          label:
            shortTitle ||
            task.shortTitle ||
            task.reminderMessage ||
            task.title ||
            "闹钟",
          runAt: task.nextRunAt ?? runAt,
          recurrence,
          cronExpression,
          actorId: sessionId,
        });
        await linkAlarmToTask(task.taskId, linkedAlarm);
        return buildCreateResponse(
          task,
          timezone,
          "提醒已写入日程",
          linkedAlarm,
          // 结构化路径：runAt 来自模型参数。用户本轮原句没有任何时间表达时给出
          // timeNotInUserText 事实——时间大概率是猜的，交给模型决定追问还是确认。
          buildCreateDeliverySignal({
            userText: context.userText,
            alarmIntent: input.alarmIntent === true,
            realAlarmCreated: linkedAlarm != null,
            timeFromModel: true,
          }),
        );
      }
      if (kindRaw === "weather_brief") {
        const task = await scheduleTaskService.createTask({
          sessionId,
          title,
          shortTitle,
          description,
          kind: "weather_brief",
          category,
          runAt,
          recurrence,
          cronExpression,
          timezone,
        });
        return buildCreateResponse(task, timezone, "日程已写入");
      }
      if (kindRaw === "agent_task") {
        const agentTaskIn = input.agentTask as Record<string, unknown> | undefined;
        const prompt = String(input.prompt ?? agentTaskIn?.prompt ?? description).trim();
        if (!prompt) {
          return { ok: false, error: "agent_task 任务需要提供 prompt 或 agentTask.prompt" };
        }
        const accessModeRaw = String(agentTaskIn?.accessMode ?? input.accessMode ?? "sandbox").trim();
        const accessMode = accessModeRaw === "full" ? "full" : "sandbox";
        const task = await scheduleTaskService.createTask({
          sessionId,
          title,
          shortTitle,
          description,
          kind: "agent_task",
          category,
          runAt,
          recurrence,
          cronExpression,
          timezone,
          agentTask: { prompt, accessMode },
        });
        return buildCreateResponse(task, timezone, "Agent 自动化任务已写入日程");
      }
      const actionIn = input.httpAction as Record<string, unknown> | undefined;
      const url = String(actionIn?.url ?? input.actionUrl ?? "").trim();
      if (!url) return { ok: false, error: "action 任务需提供 httpAction.url 或 actionUrl" };
      const methodRaw = String(actionIn?.method ?? input.actionMethod ?? "POST").toUpperCase();
      const method = ["GET", "POST", "PUT", "PATCH", "DELETE"].includes(methodRaw)
        ? (methodRaw as "GET" | "POST" | "PUT" | "PATCH" | "DELETE")
        : "POST";
      const task = await scheduleTaskService.createTask({
        sessionId,
        title,
        shortTitle,
        description,
        kind: "action",
        category,
        runAt,
        recurrence,
        cronExpression,
        timezone,
        action: { url, method, body: actionIn?.body },
      });
      return buildCreateResponse(task, timezone, "日程已写入");
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };

  // 模型侧唯一创建入口：text 优先走确定性解析，无 text 时走结构化字段。
  const handleCreate = async (input: Record<string, unknown>, context: ToolContext) => {
    const text = String(input.text ?? "").trim();
    if (text) return createFromText(text, input, context);
    return createFromStructured(input, context);
  };

  const handleListTasks = async (input: Record<string, unknown>, context: ToolContext) => {
    const sessionId = resolveActorId(context);
    const now = scheduleTaskService.currentTime();
    const tz =
      String(input.timezone ?? context.clientLocation?.timezone ?? "Asia/Shanghai").trim() ||
      "Asia/Shanghai";
    // 权威意图源 = 用户原话（2026-11-21 根治 P1）：服务端自己解析「昨天/上周/
    // 今天早上」等相对时间，覆盖模型漏传/传错的 from/to；模型参数仅作兜底。
    const intent = parseScheduleRangeIntent(context.userText, now, tz);
    let from: string;
    let to: string;
    if (intent) {
      from = intent.from;
      to = intent.to;
    } else {
      from =
        input.from != null && String(input.from).trim()
          ? String(input.from).trim()
          : now.toISOString();
      to =
        input.to != null && String(input.to).trim()
          ? String(input.to).trim()
          : new Date(now.getTime() + 120 * 86400000).toISOString();
    }
    const tasks = scheduleTaskService.listTaskViewsBySession(sessionId, { from, to });
    return {
      ok: true,
      from,
      to,
      // 回执标注查询范围来源与人类可读标签：模型据此如实说「上周的安排」，
      // 不会把「查到的旧提醒」误说成「未来安排」；无相对词时为空。
      rangeLabel: intent?.label ?? "",
      rangeFromUserText: !!intent,
      count: tasks.length,
      tasks: tasks.map((t) => ({
        taskId: t.taskId,
        title: t.kind === "reminder" ? (t.reminderMessage || t.shortTitle) : t.title,
        kind: t.kind,
        status: t.status,
        recurrence: t.recurrence,
        // 人话规则（「每天除周一」「每个工作日」）：模型转述时用它，别按枚举猜。
        repeatLabel: describeRule(t.rule ?? null, t.runAt, t.timezone),
        nextRunAt: t.nextRunAt,
        runAt: t.runAt,
        // 最近 5 次的真实时刻：用户说「这周三那次」时，occurrenceAt 从这里取值，
        // 不要自己按星期推算（会撞上跳过/改期后的实例）。行程视图现在也保留
        // 已经过去的那几跳（见 listTaskViewsBySession），按 from/to 与 lastRunAt
        // 判断已知/未知，别把已响过的当成未来安排。
        occurrences: t.occurrences.slice(0, 5),
        // 已完成的提醒（from 传过去时间才会出现在结果里）：lastRunAt 是其真实
        // 响过时刻，属于过去事件，据此回答「过了吗/几点响的」，别再当成未来安排。
        lastRunAt: t.lastRunAt ?? null,
        timezone: t.timezone,
      })),
    };
  };

  /**
   * 任务 → 闹钟反查参数：建钟时 label 取 shortTitle/title/reminderMessage（统一截 24 字），
   * 时刻取 nextRunAt。存量任务没有 linkedAlarmId 时靠它命中那条真闹钟。
   */
  const alarmMatchOf = (task: {
    shortTitle?: string;
    title?: string;
    reminderMessage?: string;
    description?: string;
    runAt: string;
    nextRunAt?: string | null;
  }) => ({
    label:
      task.shortTitle?.trim() ||
      task.title?.trim() ||
      task.reminderMessage?.trim() ||
      task.description?.trim() ||
      "",
    fireAtMs: new Date(task.nextRunAt ?? task.runAt).getTime(),
  });

  /**
   * 级联取消设备闹钟：先按 linkedAlarmId 精确取消，再按「文案 + 时刻」兜底扫一遍
   * （覆盖存量数据与历史上双写漏记的脏数据）。返回取消条数。
   */
  const cancelLinkedAlarms = (actorId: string, task: Parameters<typeof alarmMatchOf>[0] & { linkedAlarmId?: string }): number => {
    const service = getAlarmClockService?.();
    if (!service) return 0;
    let canceled = 0;
    if (task.linkedAlarmId && service.cancelAlarm(task.linkedAlarmId)) canceled += 1;
    canceled += service.cancelMatchingAlarms(actorId, alarmMatchOf(task));
    return canceled;
  };

  const handleDeleteTask = async (input: Record<string, unknown>, context: ToolContext) => {
    const sessionId = resolveActorId(context);
    const taskId = String(input.taskId ?? "").trim();
    if (!taskId) {
      return { ok: false, error: "taskId 不能为空（来自 calendar 的 action=list_tasks）" };
    }
    // 归属校验与 update_task 同口径：拿错 id（别的会话/已删）直接说清，别静默成功
    const existing = scheduleTaskService.getTask(taskId);
    if (!existing || existing.sessionId !== sessionId) {
      return { ok: false, error: `日程 ${taskId} 不存在或不属于当前用户，请用 list_tasks 重新取 taskId` };
    }
    try {
      // 先撤设备闹钟再删日程：日程删了闹钟就再也找不到（没有 linkedAlarmId 的老数据尤其）
      const canceledAlarms = cancelLinkedAlarms(sessionId, existing);
      await scheduleTaskService.deleteTask(taskId);
      // 状态回执供提醒确认卡原地刷新（不追加新卡）；日程页条目已由
      // deleteTask 从数据层移除，手机端下次 refresh() 自然不再出现。
      return {
        ok: true,
        summary: canceledAlarms > 0 ? "日程与闹钟已删除" : "日程已删除",
        taskId,
        status: "cancelled",
        canceledAlarms,
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, error: msg };
    }
  };

  const handleUpdateTask = async (input: Record<string, unknown>, context: ToolContext) => {
    const sessionId = resolveActorId(context);
    const taskId = String(input.taskId ?? "").trim();
    if (!taskId) return { ok: false, error: "taskId 不能为空（来自 calendar 的 action=list_tasks）" };
    const existing = scheduleTaskService.getTask(taskId);
    if (!existing || existing.sessionId !== sessionId) {
      return { ok: false, error: `日程 ${taskId} 不存在` };
    }
    const timezone = String(input.timezone ?? existing.timezone ?? "Asia/Shanghai").trim() || "Asia/Shanghai";
    const runAt = input.runAt != null && String(input.runAt).trim() ? String(input.runAt).trim() : undefined;
    const recurrenceRaw = input.recurrence != null ? String(input.recurrence).trim() : undefined;
    if (recurrenceRaw && !["none", "daily", "weekly", "yearly"].includes(recurrenceRaw)) {
      return { ok: false, error: "recurrence 须为 none、daily、weekly 或 yearly" };
    }
    const durationMinutes =
      input.durationMinutes !== undefined ? normalizeDurationMinutes(input.durationMinutes) : undefined;
    const category =
      input.category !== undefined ? parseScheduleTaskCategory(input.category) : undefined;

    try {
      // 改期冲突预检：仅当新时间/新时长实际变化时检测
      if (
        conflictService &&
        (runAt || durationMinutes !== undefined) &&
        input.forceCreate !== true
      ) {
        const conflictResult = precheckCreateConflict(conflictService, {
          sessionId,
          runAt: runAt ?? existing.nextRunAt ?? existing.runAt,
          durationMinutes: durationMinutes ?? existing.durationMinutes,
          category: category ?? existing.category,
          timezone,
          excludeTaskId: taskId,
        });
        if (conflictResult) return conflictResult;
      }
      const task = await scheduleTaskService.updateTask(taskId, {
        title: input.title != null ? String(input.title) : undefined,
        shortTitle: input.shortTitle != null ? String(input.shortTitle) : undefined,
        description: input.description != null ? String(input.description) : undefined,
        reminderMessage: input.reminderMessage != null ? String(input.reminderMessage) : undefined,
        category,
        recurrence: recurrenceRaw as "none" | "daily" | "weekly" | "yearly" | undefined,
        runAt,
        timezone: input.timezone != null ? timezone : undefined,
        durationMinutes,
        remindBeforeMinutes:
          input.remindBeforeMinutes !== undefined
            ? (normalizeRemindBeforeMinutes(input.remindBeforeMinutes) ?? [])
            : undefined,
        ...parseAdvanceFields(input),
        location: input.location != null ? String(input.location).trim() || undefined : undefined,
        status:
          input.status === "active" || input.status === "paused" || input.status === "cancelled"
            ? input.status
            : undefined,
        ...(input.timeState === "confirmed" || input.timeState === "tentative"
          ? { timeState: input.timeState }
          : {}),
      });
      // 改期/改重复/暂停恢复后，设备闹钟必须跟着走：不搬的话到点按旧时间响——
      // 与「删了日程闹钟还在响」是同一条断线。
      const alarmChanged =
        existing.nextRunAt !== task.nextRunAt ||
        existing.rule !== task.rule ||
        existing.recurrence !== task.recurrence ||
        existing.status !== task.status;
      if (alarmChanged) {
        const service = getAlarmClockService?.();
        if (service) {
          // 有真闹钟才重建：纯提醒（当初没传 alarmIntent）改期不该凭空长出响铃
          const hadAlarm =
            !!existing.linkedAlarmId || service.findMatchingAlarms(sessionId, alarmMatchOf(existing)).length > 0;
          cancelLinkedAlarms(sessionId, existing);
          await scheduleTaskService.setLinkedAlarmId(taskId, null);
          if (hadAlarm && task.status === "active" && task.nextRunAt) {
            const rebuilt = createLinkedAlarmIfRequested(getAlarmClockService, {
              alarmIntent: true,
              label: alarmMatchOf(task).label,
              runAt: task.nextRunAt,
              recurrence: task.recurrence,
              cronExpression: task.cronExpression,
              actorId: sessionId,
            });
            if (rebuilt) await scheduleTaskService.setLinkedAlarmId(taskId, rebuilt.alarmId);
          }
        }
      }
      return {
        ok: true,
        matched: true,
        summary: "日程已更新",
        taskId: task.taskId,
        title: task.kind === "reminder" ? task.reminderMessage || task.shortTitle : task.title,
        shortTitle: task.shortTitle,
        kind: task.kind,
        category: task.category,
        status: task.status,
        nextRunAt: task.nextRunAt,
        timezone,
        runAt: task.nextRunAt,
        whenSpoken: formatNextRunAtSpoken(task.nextRunAt, timezone),
        durationMinutes: task.durationMinutes,
        location: task.location,
        hasAdvanceReminder: advanceStagesOfPlan(task.reminderPlan).length > 0,
        ...(task.kind === "reminder"
          ? {
              reminderShape: task.reminderShape ?? task.reminderPlan?.shape ?? "point",
              ...(reminderPlanBriefOf(task, timezone)
                ? { reminderPlan: reminderPlanBriefOf(task, timezone) }
                : {}),
            }
          : {}),
        ...advanceReminderKindsOf(task),
        recurrence: task.recurrence,
        reminderMessage: task.reminderMessage,
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return { ok: false, error: msg };
    }
  };

  /**
   * 跳过重复提醒里的某一次（实例层，2026-11-25）。
   * 只加一条 exdate：规则与其余实例不动，且不会在到点时照样响。
   */
  const handleSkipOccurrence = async (
    input: Record<string, unknown>,
    context: ToolContext,
  ): Promise<Record<string, unknown>> => {
    const sessionId = resolveActorId(context);
    const taskId = String(input.taskId ?? "").trim();
    const occurrenceAt = String(input.occurrenceAt ?? input.at ?? "").trim();
    if (!taskId || !occurrenceAt) {
      return { ok: false, error: "需要 taskId 与 occurrenceAt（要跳过的那一次时刻）" };
    }
    const task = scheduleTaskService.getTask(taskId);
    if (!task || task.sessionId !== sessionId) return { ok: false, error: "没有找到这条提醒" };
    try {
      const updated = await scheduleTaskService.skipOccurrence(taskId, occurrenceAt);
      return {
        ok: true,
        action: "skip_occurrence",
        taskId,
        taskTitle: updated.shortTitle || updated.description,
        skippedAt: occurrenceAt,
        nextRunAt: updated.nextRunAt,
        whenSpoken: formatNextRunAtLocal(updated.nextRunAt, updated.timezone),
        summary: "已跳过这一次，其余重复照旧。请只说跳过的是哪一次，不要念钟点数字。",
      };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };

  /** 只把重复提醒里的某一次挪到别的时刻（其余实例不变）。 */
  const handleRescheduleOccurrence = async (
    input: Record<string, unknown>,
    context: ToolContext,
  ): Promise<Record<string, unknown>> => {
    const sessionId = resolveActorId(context);
    const taskId = String(input.taskId ?? "").trim();
    const occurrenceAt = String(input.occurrenceAt ?? "").trim();
    const at = String(input.at ?? "").trim();
    if (!taskId || !occurrenceAt || !at) {
      return { ok: false, error: "需要 taskId、occurrenceAt（原时刻）与 at（新时刻）" };
    }
    const task = scheduleTaskService.getTask(taskId);
    if (!task || task.sessionId !== sessionId) return { ok: false, error: "没有找到这条提醒" };
    try {
      const updated = await scheduleTaskService.rescheduleOccurrence(taskId, occurrenceAt, at);
      return {
        ok: true,
        action: "reschedule_occurrence",
        taskId,
        taskTitle: updated.shortTitle || updated.description,
        originalAt: occurrenceAt,
        at,
        nextRunAt: updated.nextRunAt,
        whenSpoken: formatNextRunAtLocal(at, updated.timezone),
        summary: "已把这一次改到新时间，其余重复不变。",
      };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };

  const handleFindFreeSlots = async (input: Record<string, unknown>, context: ToolContext) => {
    if (!conflictService) return { ok: false, error: "空闲时段查询未启用" };
    const sessionId = resolveActorId(context);
    const durationMinutes = Number(input.durationMinutes ?? 60);
    if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) {
      return { ok: false, error: "durationMinutes 须为正整数（分钟）" };
    }
    const tz =
      String(input.timezone ?? context.clientLocation?.timezone ?? "Asia/Shanghai").trim() ||
      "Asia/Shanghai";
    const dailyWindowRaw = input.dailyWindow as Record<string, unknown> | undefined;
    const slots = conflictService.findFreeSlots({
      sessionId,
      durationMinutes: Math.round(durationMinutes),
      from: input.from != null && String(input.from).trim() ? String(input.from).trim() : undefined,
      to: input.to != null && String(input.to).trim() ? String(input.to).trim() : undefined,
      timezone: tz,
      dailyWindow:
        dailyWindowRaw && typeof dailyWindowRaw.start === "string" && typeof dailyWindowRaw.end === "string"
          ? { start: dailyWindowRaw.start, end: dailyWindowRaw.end }
          : undefined,
      excludeTaskId:
        input.excludeTaskId != null && String(input.excludeTaskId).trim()
          ? String(input.excludeTaskId).trim()
          : undefined,
      limit: Number.isFinite(Number(input.limit)) ? Number(input.limit) : undefined,
    });
    return {
      ok: true,
      summary: slots.length > 0 ? `找到 ${slots.length} 个空闲时段` : "范围内没有足够长的空闲时段",
      durationMinutes: Math.round(durationMinutes),
      timezone: tz,
      slots: slots.map((s) => ({
        startAt: s.startAt,
        endAt: s.endAt,
        startLocal: formatNextRunAtLocal(s.startAt, tz),
        endLocal: new Date(s.endAt).toLocaleString("zh-CN", {
          timeZone: tz,
          month: "numeric",
          day: "numeric",
          hour: "2-digit",
          minute: "2-digit",
          hour12: false,
        }),
        durationMinutes: s.durationMinutes,
      })),
      hint:
        slots.length > 0
          ? "把空闲时段转述给用户（用 startLocal/endLocal 展示），由用户选择后再创建或改期。"
          : "没有可用空闲时段时，如实告知用户并询问是否缩小范围、缩短时长或改天。",
    };
  };

  // 批量创建（课表/排班表/会议日程等一次性导入场景）：逐条走与 create_task 相同的
  // 冲突预检与幂等创建；部分失败不影响其余条目，逐条结果回传给模型转述。
  const handleBatchCreate = async (input: Record<string, unknown>, context: ToolContext) => {
    const sessionId = resolveActorId(context);
    const timezone = String(input.timezone ?? "Asia/Shanghai").trim() || "Asia/Shanghai";
    const forceCreate = input.forceCreate === true;
    const rawItems = Array.isArray(input.items) ? (input.items as Array<Record<string, unknown>>) : [];
    if (rawItems.length === 0) {
      return { ok: false, error: "items 必填：至少一条 {description, runAt}（runAt 为 ISO 时间字符串）" };
    }
    if (rawItems.length > 60) {
      return { ok: false, error: `单次最多批量创建 60 条，收到 ${rawItems.length} 条；请拆分调用` };
    }
    const results: Array<Record<string, unknown>> = [];
    let created = 0;
    let skipped = 0;
    let failed = 0;
    // 文案只由主 Agent 写（2026-12-05）：批量条目直接用本次工具调用给的
    // shortTitle/reminderMessage，不再请内部小模型代写；回声由落库闸口置空。
    const batchCopy = rawItems.map((raw) => ({
      shortTitle: String(raw.shortTitle ?? "").trim() || undefined,
      reminderMessage: String(raw.reminderMessage ?? "").trim() || undefined,
    }));
    for (let i = 0; i < rawItems.length; i++) {
      const raw = rawItems[i] ?? {};
      const description = String(raw.description ?? "").trim();
      const runAt = String(raw.runAt ?? "").trim();
      const itemLabel = description ? `「${description.slice(0, 20)}」` : `第 ${i + 1} 条`;
      if (!description || !runAt) {
        failed += 1;
        results.push({ index: i, description, ok: false, error: "description、runAt（ISO 时间字符串）必填" });
        continue;
      }
      const recurrenceRaw = String(raw.recurrence ?? "none").trim();
      if (!["none", "daily", "weekly", "yearly"].includes(recurrenceRaw)) {
        failed += 1;
        results.push({ index: i, description, ok: false, error: "recurrence 须为 none、daily、weekly 或 yearly" });
        continue;
      }
      const category = parseScheduleTaskCategory(raw.category) ?? "itinerary";
      const durationMinutes = normalizeDurationMinutes(raw.durationMinutes);
      const remindBeforeMinutes = normalizeRemindBeforeMinutes(raw.remindBeforeMinutes);
      const location = String(raw.location ?? "").trim() || undefined;
      try {
        if (conflictService) {
          const conflictResult = precheckCreateConflict(conflictService, {
            sessionId,
            runAt,
            durationMinutes,
            category,
            timezone,
            forceCreate,
          });
          if (conflictResult) {
            skipped += 1;
            results.push({ index: i, description, ok: false, skipped: true, conflict: conflictResult });
            continue;
          }
        }
        const task = await scheduleTaskService.createTask({
          sessionId,
          title: String(raw.title ?? "").trim() || undefined,
          shortTitle: batchCopy[i]?.shortTitle ?? (String(raw.shortTitle ?? "").trim() || undefined),
          description,
          kind: "reminder",
          category,
          runAt,
          recurrence: recurrenceRaw as "none" | "daily" | "weekly" | "yearly",
          timezone,
          reminderMessage: batchCopy[i]?.reminderMessage,
          durationMinutes,
          location,
          remindBeforeMinutes,
        });
        results.push({
          index: i,
          description,
          ok: true,
          taskId: task.taskId,
          nextRunAt: task.nextRunAt,
          whenSpoken: formatNextRunAtSpoken(task.nextRunAt, timezone),
          durationMinutes: task.durationMinutes,
          hasAdvanceReminder: advanceStagesOfPlan(task.reminderPlan).length > 0,
          ...advanceReminderKindsOf(task),
        });
        created += 1;
      } catch (e) {
        failed += 1;
        results.push({ index: i, description: itemLabel, ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }

    // 上传树枝挂点（2026-10-22 树状架构 Phase 1）：批量导入（≥3 条或显式 sourceName）
    // 视为用户上传的课表/行程表 → 事实主张入库（版本链）。此后消息树枝的日程变动
    // 信号 × 本库主张 → 冲突检测 → 主动性板块开口（AssertionConflictWatcher）。
    // 单条/双条创建不是文档导入，不入库。失败不影响批量创建主结果。
    if (assertionStore && created > 0 && (rawItems.length >= 3 || String(input.sourceName ?? "").trim())) {
      try {
        const ingestItems = results
          .filter((r): r is (typeof results)[number] & { ok: true; taskId: string; description: string } => r.ok === true)
          .map((r) => {
            const raw = rawItems[Number(r.index)] ?? {};
            const title = String(raw.title ?? "").trim() || r.description;
            const subject = primarySubjectOf(`${title} ${r.description}`) ?? title.slice(0, 4);
            return {
              subject,
              title,
              runAt: Date.parse(String(raw.runAt ?? "")),
              durationMinutes: normalizeDurationMinutes(raw.durationMinutes),
              taskId: r.taskId,
            };
          })
          .filter((it) => it.subject.length >= 2 && Number.isFinite(it.runAt) && it.runAt > 0);
        if (ingestItems.length > 0) {
          const ingest = assertionStore.ingestDocument(sessionId, String(input.sourceName ?? "批量导入").trim(), ingestItems);
          if (ingest.documentId) {
            (results as Array<Record<string, unknown>>).push({
              assertionDocument: ingest.documentId,
              assertionVersion: ingest.version,
              assertionSuperseded: ingest.superseded,
            });
          }
        }
      } catch {
        /* 主张入库失败不影响日程创建主链路 */
      }
    }

    return {
      ok: failed === 0,
      summary: `批量创建完成：成功 ${created} 条${skipped > 0 ? `，冲突跳过 ${skipped} 条` : ""}${failed > 0 ? `，失败 ${failed} 条` : ""}。请逐条转述（时间照 whenSpoken 的口语说法讲，别念钟点数字），冲突与失败条目如实说明，不要声称全部成功。`,
      created,
      skipped,
      failed,
      results,
    };
  };

  /**
 * 分级顾问（只读）：给 Agent 一份「可能需要提前提醒」的建议，不落库、不建任务。
 * 要不要采纳、提前多久、写什么文案，全由 Agent 决策后随 create/update 的
 * advanceReminders 显式提交（2026-12-24 架构改造）。
 */
  const handlePlanReminder = async (
    input: Record<string, unknown>,
    context: ToolContext,
  ) => {
    const sessionId = resolveActorId(context);
    const runAt = String(input.runAt ?? "").trim();
    const description = String(input.description ?? input.subject ?? input.title ?? "").trim();
    if (!runAt || !description) {
      return {
        ok: false,
        error: "plan_reminder 需要 runAt（ISO 时间）与 description（事项）",
      };
    }
    if (Number.isNaN(Date.parse(runAt))) {
      return { ok: false, error: "runAt 须为合法 ISO 时间" };
    }
    const timezone =
      String(input.timezone ?? context.clientLocation?.timezone ?? "Asia/Shanghai").trim() ||
      "Asia/Shanghai";
    const plan = await scheduleTaskService.suggestReminderPlan({
      sessionId,
      runAt,
      timezone,
      description,
      reminderMessage: String(input.reminderMessage ?? "").trim() || undefined,
      location: String(input.location ?? "").trim() || undefined,
      now: new Date(),
    });
    const runMs = Date.parse(runAt);
    const stages = plan.suggestions.map((s) => ({
      ...s,
      fireAtLocal:
        s.fireAtLocal ||
        formatNextRunAtSpoken(new Date(runMs - s.offsetMinutes * 60_000).toISOString(), timezone),
    }));
    const shapeHint = stages.length > 0 ? plan.shapeHint : "point";
    return {
      ok: true,
      shapeHint,
      stages,
      ...(plan.summary ? { summary: plan.summary } : {}),
      ...(plan.noAdvanceReason ? { noAdvanceReason: plan.noAdvanceReason } : {}),
      note:
        "以上只是顾问建议，要不要提前提醒、保留哪几段、每段文案都由你决定；" +
        "创建时把选中的段（含你自己写好的 message）放进 advanceReminders 一并提交；" +
        "纯时刻提醒不传 advanceReminders 即可，到点只触发一次。",
    };
  };

  // ── 重要日子（2026-12-24）：对话显式记住 / 查询 / 忘掉生日、纪念日 ──
  const handleRememberImportantDate = async (
    input: Record<string, unknown>,
    context: ToolContext,
  ) => {
    const svc = getImportantDateService?.() ?? null;
    if (!svc) return { ok: false, error: "重要日子服务未就绪" };
    const sessionId = resolveActorId(context);
    const name = String(input.importantDateName ?? input.name ?? "").trim();
    const date = String(input.importantDate ?? input.date ?? "").trim();
    if (!name || !date) {
      return {
        ok: false,
        error: "remember_important_date 需要 importantDateName（如 妈妈/结婚纪念日）与 importantDate（MM-DD，如 05-20）",
      };
    }
    const typeRaw = String(input.importantDateType ?? input.type ?? "").trim();
    const type =
      typeRaw === "birthday" || typeRaw === "anniversary" || typeRaw === "custom"
        ? typeRaw
        : undefined;
    const relationship = String(input.relationship ?? "").trim() || undefined;
    const notes = String(input.notes ?? "").trim() || undefined;
    const calendarRaw = String(input.calendar ?? input.importantDateCalendar ?? "").trim();
    const calendar =
      calendarRaw === "lunar" || calendarRaw === "solar"
        ? calendarRaw
        : /农历|阴历|旧历/.test(date)
          ? ("lunar" as const)
          : /公历|阳历|新历/.test(date)
            ? ("solar" as const)
            : undefined;
    const sinceYearRaw = Number(input.sinceYear);
    const sinceYear =
      Number.isInteger(sinceYearRaw) && sinceYearRaw >= 1900 && sinceYearRaw <= 2100 ? sinceYearRaw : undefined;
    try {
      const result = await svc.upsert(sessionId, {
        name,
        type,
        date: date.replace(/^(?:农历|阴历|旧历|公历|阳历|新历)\s*/, ""),
        ...(calendar ? { calendar } : {}),
        ...(sinceYear ? { sinceYear } : {}),
        relationship,
        notes,
        source: "manual",
      });
      return {
        ok: true,
        record: result.record,
        created: result.created,
        duplicate: result.duplicate,
        note: "已记进重要日子库，并会自动按年提醒（当天上午 9 点 + 提前一周/前一天预告）。",
      };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  };

  const handleListImportantDates = async (input: Record<string, unknown>, context: ToolContext) => {
    const svc = getImportantDateService?.() ?? null;
    if (!svc) return { ok: false, error: "重要日子服务未就绪" };
    const sessionId = resolveActorId(context);
    const windowRaw = Number(input.windowDays ?? 30);
    const windowDays = Number.isFinite(windowRaw) && windowRaw > 0 ? Math.min(Math.round(windowRaw), 365) : 30;
    return {
      ok: true,
      items: svc.list(sessionId),
      upcoming: svc.upcoming(sessionId, { windowDays, max: 10 }),
    };
  };

  const handleForgetImportantDate = async (input: Record<string, unknown>, context: ToolContext) => {
    const svc = getImportantDateService?.() ?? null;
    if (!svc) return { ok: false, error: "重要日子服务未就绪" };
    const sessionId = resolveActorId(context);
    const id = String(input.importantDateId ?? input.id ?? "").trim();
    if (!id) {
      // 没给 id 时允许按名称删除（用户说「忘掉我妈生日」）
      const name = String(input.importantDateName ?? input.name ?? "").trim();
      if (!name) return { ok: false, error: "forget_important_date 需要 importantDateId 或 importantDateName" };
      const hit = svc.list(sessionId).find((r) => r.name === name);
      if (!hit) return { ok: false, error: `没有找到「${name}」的重要日子` };
      const removed = await svc.remove(sessionId, hit.id);
      return { ok: removed, removedId: hit.id };
    }
    const removed = await svc.remove(sessionId, id);
    return removed ? { ok: true, removedId: id } : { ok: false, error: `重要日子 ${id} 不存在` };
  };

  // ── 待定事项（2026-12-24）：还没定时间的约定，落成 tentative 草稿 ──
  const handleAddPending = async (input: Record<string, unknown>, context: ToolContext) => {
    const sessionId = resolveActorId(context);
    const title = String(input.pendingTitle ?? input.shortTitle ?? input.title ?? "").trim();
    const description = String(input.description ?? input.notes ?? "").trim() || title;
    if (!title) {
      return { ok: false, error: "add_pending 需要 pendingTitle（事项短标题，如 请爸妈吃饭）" };
    }
    const timezone =
      String(input.timezone ?? context.clientLocation?.timezone ?? "Asia/Shanghai").trim() ||
      "Asia/Shanghai";
    // 与统一抽取写入钩子共用 addPendingScheduleTask：归一化相似标题去重 + 写入后清理
    // 超龄/超量草稿都在共享入口完成，不再各写一套。
    const { task, duplicate } = await addPendingScheduleTask(scheduleTaskService, {
      sessionId,
      title,
      description,
      timezone,
    });
    if (duplicate) {
      return { ok: true, task, duplicate: true, note: "这条待定事项已经记着了，确认时间后再说。" };
    }
    return {
      ok: true,
      task,
      note: "还没定时间，先记成待定；用户说定好时间后，用 calendar.update_task 传 taskId + runAt + timeState=confirmed 确认。",
    };
  };

  // 2026-11-11 复合：单一入口 `calendar`，按 action 分流到原 6 个 handler。
  registry.register("calendar", async (input, context) => {
    const action = String(input.action ?? "").trim();
    switch (action) {
      case "create": {
        // 闹钟接线诊断（2026-11-23）：recordRetrieval 用户反馈「明确要求用闹钟仍弹窗」。
        // 服务端没有对话/工具调用持久化，日志也不打印参数，导致无法区分
        // 「模型没传 alarmIntent」与「传了但 buildScheduleCreateInput 丢了」。
        // 这里在唯一创建入口打印原句 + alarmIntent + 是否补建真闹钟，供真机复测一锤定音。
        if (process.env.ALARM_INTENT_DEBUG !== "0") {
          console.info(
            `[alarm-intent-debug] calendar.create text=${JSON.stringify(String(input.text ?? ""))} ` +
              `alarmIntent=${JSON.stringify(input.alarmIntent)} ` +
              `kind=${JSON.stringify(String(input.kind ?? ""))} runAt=${JSON.stringify(String(input.runAt ?? ""))}`,
          );
        }
        const r = await handleCreate(input, context);
        if (process.env.ALARM_INTENT_DEBUG !== "0") {
          const linked = (r as Record<string, unknown>).alarmId;
          console.info(
            `[alarm-intent-debug] calendar.create 结果 alarmId=${JSON.stringify(linked ?? null)} linkedAlarm=${linked ? "YES" : "NO"}`,
          );
        }
        return { ...r, action: "create" };
      }
      case "batch_create": {
        const r = await handleBatchCreate(input, context);
        return { ...r, action: "batch_create" };
      }
      case "list_tasks": {
        const r = await handleListTasks(input, context);
        return { ...r, action: "list_tasks" };
      }
      case "delete_task": {
        const r = await handleDeleteTask(input, context);
        return { ...r, action: "delete_task" };
      }
      case "update_task": {
        const r = await handleUpdateTask(input, context);
        return { ...r, action: "update_task" };
      }
      case "find_free_slots": {
        const r = await handleFindFreeSlots(input, context);
        return { ...r, action: "find_free_slots" };
      }
      case "skip_occurrence": {
        return { ...(await handleSkipOccurrence(input, context)), action: "skip_occurrence" };
      }
      case "reschedule_occurrence": {
        return { ...(await handleRescheduleOccurrence(input, context)), action: "reschedule_occurrence" };
      }
      case "plan_reminder": {
        return { ...(await handlePlanReminder(input, context)), action: "plan_reminder" };
      }
      case "remember_important_date": {
        return { ...(await handleRememberImportantDate(input, context)), action: "remember_important_date" };
      }
      case "list_important_dates": {
        return { ...(await handleListImportantDates(input, context)), action: "list_important_dates" };
      }
      case "forget_important_date": {
        return { ...(await handleForgetImportantDate(input, context)), action: "forget_important_date" };
      }
      case "add_pending": {
        return { ...(await handleAddPending(input, context)), action: "add_pending" };
      }
      default:
        return {
          ok: false,
          error: `未知 action「${action || "(空)"}」，可选值：create、batch_create、list_tasks、delete_task、update_task、find_free_slots、skip_occurrence、reschedule_occurrence、plan_reminder、remember_important_date、list_important_dates、forget_important_date、add_pending`,
        };
    }
  });
}
