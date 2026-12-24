/**
 * 提醒计划（ReminderPlan）：任务的分级提醒唯一真源（2026-12-24 架构改造）。
 *
 * 设计定调：
 *  - 要不要提前提醒、提前几段、每段什么时候、说什么，由 Agent 决策并显式传入
 *    （calendar.create / update_task 的 advanceReminders）；服务端只校验、编译、
 *    调度，绝不在 createTask/updateTask 里由确定性规则偷偷追加提前段。
 *  - 纯时刻提醒（「0点提醒我睡觉」「喝水」「交作业」）的 plan 只有 main 一个 stage，
 *    结构上不可能双发。
 *  - 事件预约（牙医/航班/会议）的 plan 可以带 advance stages（出门/上线/睡前备忘）。
 *  - 每段有稳定 stageId：messageId / 送达台账 / 手机推送 stableKey 都按
 *    `reminder-<taskId>:<occurrenceAt>:<stageId>` 唯一，多段预告互不覆盖。
 *  - 文案由主 Agent 创建时一次写全（main 的 reminderMessage + 各 advance 的 message），
 *    服务端不再二次 LLM 润色；时间的数字写法不做统一规定。
 */

export type ReminderShape = "point" | "event";
export type ReminderStageRole = "main" | "advance";
export type ReminderPlanDecidedBy =
  | "agent"
  | "user_explicit"
  | "source_explicit"
  | "policy_legacy";

export type ReminderPlanStage = {
  stageId: string;
  role: ReminderStageRole;
  /** main 恒 0；advance > 0 */
  offsetMinutes: number;
  /** 展示段名：到点提醒 / 该出门了 / 睡前备忘 / 提前上线… */
  label: string;
  /** 该段推送文案（Agent 写；来源显式/迁移段可为既有文案） */
  message: string;
  /** 语义段类型：depart / night_before / online_ready / prep / custom / legacy 值 */
  stage?: string;
  /** 为什么有这段（排查/回执用） */
  reason?: string;
  evidence?: Record<string, unknown>;
};

export type ReminderPlan = {
  version: 2;
  shape: ReminderShape;
  decidedBy: ReminderPlanDecidedBy;
  decidedAt: string;
  stages: ReminderPlanStage[];
};

/** Agent / 调用方显式传入的提前段（参数名宽松，兼容 offsetMinutes / minutesBefore） */
export type AdvanceReminderInput = {
  offsetMinutes?: number;
  minutesBefore?: number;
  stage?: string;
  label?: string;
  message?: string;
  reason?: string;
};

const MAX_ADVANCE_STAGES = 5;
const MAX_OFFSET_MINUTES = 7 * 24 * 60;

const DEFAULT_LABELS: Record<string, string> = {
  depart: "该出门了",
  night_before: "睡前备忘",
  online_ready: "提前上线",
  prep: "提前准备",
  custom: "提前提醒",
  advance: "提前提醒",
};

function defaultLabelFor(stage: string | undefined): string {
  if (!stage) return "提前提醒";
  if (DEFAULT_LABELS[stage]) return DEFAULT_LABELS[stage];
  if (stage.startsWith("depart")) return "该出门了";
  if (stage.startsWith("night_before")) return "睡前备忘";
  if (stage.startsWith("online")) return "提前上线";
  return "提前提醒";
}

function offsetOf(raw: AdvanceReminderInput): number | null {
  const n = Math.round(Number(raw.offsetMinutes ?? raw.minutesBefore));
  if (!Number.isFinite(n) || n <= 0 || n > MAX_OFFSET_MINUTES) return null;
  return n;
}

function stageIdFor(stage: string | undefined, offsetMinutes: number, used: Set<string>): string {
  const base = stage?.trim() && /^[a-zA-Z0-9_-]+$/.test(stage.trim()) ? stage.trim() : "advance";
  let id = `${base}-${offsetMinutes}`;
  let n = 2;
  while (used.has(id)) {
    id = `${base}-${offsetMinutes}-${n}`;
    n += 1;
  }
  used.add(id);
  return id;
}

/** 规整调用方传入的提前段：过滤非法、去重（同偏移保留先出现的）、按偏移倒序、上限 5 段。 */
export function normalizeAdvanceRemindersInput(raw: unknown): AdvanceReminderInput[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const seenOffsets = new Set<number>();
  const out: AdvanceReminderInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const input = item as AdvanceReminderInput;
    const offset = offsetOf(input);
    if (offset == null || seenOffsets.has(offset)) continue;
    seenOffsets.add(offset);
    out.push({ ...input, offsetMinutes: offset });
    if (out.length >= MAX_ADVANCE_STAGES) break;
  }
  out.sort((a, b) => (b.offsetMinutes ?? 0) - (a.offsetMinutes ?? 0));
  return out;
}

export function buildMainStage(message: string): ReminderPlanStage {
  return {
    stageId: "main",
    role: "main",
    offsetMinutes: 0,
    label: "到点提醒",
    message: message.trim(),
  };
}

export type BuildReminderPlanInput = {
  shape?: ReminderShape;
  decidedBy: ReminderPlanDecidedBy;
  decidedAt: string;
  baseMessage: string;
  advanceReminders?: AdvanceReminderInput[];
  /** 显式提前量（用户/来源给的分钟数）；仅在未提供 advanceReminders 时生效 */
  remindBeforeMinutes?: number[];
};

/**
 * 由 base + 提前段构建 ReminderPlan。
 * 提前段优先级：advanceReminders（Agent 显式）> remindBeforeMinutes（显式分钟数）。
 * 无任何提前段 → shape 默认 point，stages 只有 main。
 */
export function buildReminderPlan(input: BuildReminderPlanInput): ReminderPlan {
  const baseMessage = (input.baseMessage ?? "").trim();
  const stages: ReminderPlanStage[] = [buildMainStage(baseMessage)];
  const used = new Set<string>(["main"]);
  const advanceStages: ReminderPlanStage[] = [];

  if (input.advanceReminders?.length) {
    const normalized = normalizeAdvanceRemindersInput(input.advanceReminders) ?? [];
    for (const raw of normalized) {
      const offset = raw.offsetMinutes ?? 0;
      if (offset <= 0) continue;
      const stage = raw.stage?.trim() || "advance";
      advanceStages.push({
        stageId: stageIdFor(stage, offset, used),
        role: "advance",
        offsetMinutes: offset,
        label: raw.label?.trim() || defaultLabelFor(stage),
        message: (raw.message ?? "").trim() || baseMessage,
        stage,
        ...(raw.reason?.trim() ? { reason: raw.reason.trim() } : {}),
      });
    }
  } else if (input.remindBeforeMinutes?.length) {
    const seen = new Set<number>();
    for (const raw of input.remindBeforeMinutes) {
      const offset = Math.round(Number(raw));
      if (!Number.isFinite(offset) || offset <= 0 || offset > MAX_OFFSET_MINUTES || seen.has(offset)) {
        continue;
      }
      seen.add(offset);
      advanceStages.push({
        stageId: stageIdFor("advance", offset, used),
        role: "advance",
        offsetMinutes: offset,
        label: "提前提醒",
        message: baseMessage,
        stage: "advance",
      });
      if (advanceStages.length >= MAX_ADVANCE_STAGES) break;
    }
    advanceStages.sort((a, b) => b.offsetMinutes - a.offsetMinutes);
  }

  stages.push(...advanceStages);
  const shape: ReminderShape =
    input.shape ?? (advanceStages.length > 0 ? "event" : "point");
  return {
    version: 2,
    shape,
    decidedBy: input.decidedBy,
    decidedAt: input.decidedAt,
    stages,
  };
}

export function mainStageOf(plan: ReminderPlan | undefined): ReminderPlanStage | undefined {
  return plan?.stages.find((s) => s.role === "main");
}

export function advanceStagesOfPlan(plan: ReminderPlan | undefined): ReminderPlanStage[] {
  return (plan?.stages ?? [])
    .filter((s) => s.role === "advance" && s.offsetMinutes > 0)
    .sort((a, b) => b.offsetMinutes - a.offsetMinutes);
}

export function advanceOffsetsOf(plan: ReminderPlan | undefined): number[] | undefined {
  const offsets = advanceStagesOfPlan(plan).map((s) => s.offsetMinutes);
  const unique = [...new Set(offsets)].sort((a, b) => b - a);
  return unique.length ? unique : undefined;
}

/** Agent 显式传入的提前段里是否包含合法段 */
export function hasAdvanceInput(raw: unknown): boolean {
  return (normalizeAdvanceRemindersInput(raw)?.length ?? 0) > 0;
}

/**
 * 时长口语化（2026-12-24 用户定调）：先大单位后小单位，如
 * 705 → 「11小时45分钟」、60 → 「1小时」、1440 → 「1天」、90 → 「1小时30分钟」。
 * 所有对用户说出/写进文案的时长都用这个口径，禁止把 705 分钟原样说成「705分钟」。
 */
export function formatDurationZh(totalMinutes: number): string {
  const rounded = Math.round(Number(totalMinutes));
  if (!Number.isFinite(rounded) || rounded <= 0) return "0分钟";
  let rest = rounded;
  const days = Math.floor(rest / 1440);
  rest -= days * 1440;
  const hours = Math.floor(rest / 60);
  rest -= hours * 60;
  const parts: string[] = [];
  if (days > 0) parts.push(`${days}天`);
  if (hours > 0) parts.push(`${hours}小时`);
  if (rest > 0 || parts.length === 0) parts.push(`${rest}分钟`);
  return parts.join("");
}