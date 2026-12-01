/**
 * 闹钟意图辅助：recurrence → RRULE 映射（纯代码确定性逻辑，无 LLM）。
 *
 * 历史（2026-10-13 P0 接线）：聊天里「明早7点叫我起床」此前只走日程提醒链
 * （schedule-task → schedule.reminder_fired 应用内通知，App 杀进程就不响），
 * 真正会响铃的本地闹钟引擎（Android AlarmManager + AlarmRingService）没有创建入口。
 *
 * 意图判定废除正则文本匹配，交给模型 —— calendar.create schema 的 alarmIntent 字段。
 * 2026-11-23 口径放宽（用户实测「明确要求用闹钟仍弹窗」后定调）：从「仅睡觉叫醒」
 * 扩到「用户明确说闹钟/叫醒/响铃」（含「定个 8 点闹钟」「用闹钟提醒我」）；只有没提
 * 闹钟字样的纯提醒不建。本模块只保留确定性保护：recurrence → RRULE 子集映射
 * （yearly 不支持 → 回退日程提醒，不给错语义的响铃）。
 */

export type ScheduleRecurrence = "none" | "daily" | "weekly" | "yearly" | "cron";

const DOW_CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;

/**
 * cron（固定时刻 + 星期限制）→ 闹钟 RRULE。
 *
 * 只接受「分/时都是单值、日/月为 *」的形态：一天多次（步长、逗号列表）或跨月规则
 * 用单个 fireAt 表达不了，宁可 ok=false 回退纯日程提醒，也不给错语义的响铃。
 * 「每天除周一」（`0 11 * * 2-7`）正是这个形态 → FREQ=WEEKLY;BYDAY=TU,WE,TH,FR,SA,SU。
 */
export function repeatRuleFromCron(cronExpression: string): { rule: string | null; ok: boolean } {
  const fields = cronExpression.trim().split(/\s+/);
  if (fields.length !== 5) return { rule: null, ok: false };
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
  if (!/^\d{1,2}$/.test(minute!) || !/^\d{1,2}$/.test(hour!)) return { rule: null, ok: false };
  if (dayOfMonth !== "*" || month !== "*") return { rule: null, ok: false };
  const days = parseCronDayOfWeek(dayOfWeek!);
  if (!days) return { rule: null, ok: false };
  if (days.size === 7) return { rule: "RRULE:FREQ=DAILY", ok: true };
  const byday = [...days]
    .sort((a, b) => a - b)
    .map((d) => DOW_CODES[d])
    .join(",");
  return { rule: `RRULE:FREQ=WEEKLY;BYDAY=${byday}`, ok: true };
}

/** cron 第 5 段 → 星期集合（0=周日…6=周六；7 归一为 0）。非法返回 null。 */
function parseCronDayOfWeek(expr: string): Set<number> | null {
  const out = new Set<number>();
  for (const rawPart of expr.split(",")) {
    const part = rawPart.trim();
    if (!part) return null;
    const m = part.match(/^(\d{1,2})(?:-(\d{1,2}))?$/);
    if (!m) return null;
    const start = Number(m[1]);
    const end = m[2] ? Number(m[2]) : start;
    if (start > 7 || end > 7 || start > end) return null;
    for (let v = start; v <= end; v += 1) out.add(v === 7 ? 0 : v);
  }
  return out.size > 0 ? out : null;
}

/**
 * 日程 recurrence → 闹钟 RRULE。
 * alarm-rrule 子集只支持 FREQ=DAILY|WEEKLY|MONTHLY；yearly / 无法映射的 cron
 * → ok=false，调用方跳过闹钟创建（宁可回退日程提醒，也不给错语义的响铃）。
 */
export function repeatRuleFromRecurrence(
  recurrence: ScheduleRecurrence,
  cronExpression?: string,
): { rule: string | null; ok: boolean } {
  switch (recurrence) {
    case "daily":
      return { rule: "RRULE:FREQ=DAILY", ok: true };
    case "weekly":
      return { rule: "RRULE:FREQ=WEEKLY", ok: true };
    case "none":
      return { rule: null, ok: true };
    case "cron": {
      const cron = cronExpression?.trim();
      return cron ? repeatRuleFromCron(cron) : { rule: null, ok: false };
    }
    case "yearly":
      // alarm-rrule 子集不支持 YEARLY；回退日程提醒链
      return { rule: null, ok: false };
  }
}

// ── 高精度祈使响铃请求判定（2026-12-02）───────────────────────────────────
//
// 背景：alarmIntent 判定权归模型（2026-11-23 定稿，废正则的原因是"宽正则会把
// 「别把闹钟关了」这类句子误建成真响铃的闹钟"）。漏传时靠回执 deliverySignal
// 自纠——代价是多数漏传场景要多付一轮工具调用。
//
// 2026-12-02 用户拍板"消除这一轮"：把**明确祈使**的响铃请求交服务端直建。
// 与当年被废的宽正则的本质区别在**误判代价的不对称性**已被回执链改变：
//   - 误报 = 多建一个本地闹钟（回执可见、delete_task 一句话级联删除，伤害低）；
//   - 漏报 = 到点不响（伤害高）。
// 因此这里只收**高精度祈使子集**（明确的"定/设/上/加闹钟"结构、叫我起床/叫醒我/
// 用闹钟提醒我），模糊提及（"闹钟怎么删""我想要个闹钟"）仍归模型 + 自纠兜底。

/** 明确祈使的响铃请求句式（命中即服务端直建本地闹钟）。 */
const IMPERATIVE_ALARM_PATTERNS: ReadonlyArray<RegExp> = [
  /定[^。？！]{0,4}闹钟/,            // 定个8点的闹钟 / 定闹钟
  /设[^。？！]{0,4}闹钟/,            // 设个闹钟 / 设置闹钟
  /上[^。？！]{0,4}闹钟/,            // 上个闹钟
  /加[^。？！]{0,4}闹钟/,            // 加个闹钟
  /叫我(?:起床|起来)/,               // 明早七点叫我起床
  /叫醒我/,                          // 六点半叫醒我
  /叫早/,                            // 明天叫早
  /用闹钟提醒我/,                    // 用闹钟提醒我开会
  /记得?叫我|到点叫我|准时叫我/,     // 到点叫我一声
];

/** 疑问/否定/管理语境：即使句式相近也不直建（这些轮用户在管理闹钟，不是要新建）。 */
const ALARM_MANAGEMENT_RE = /(怎么|如何|为啥|为什么|取消|关掉|关了|删除|删掉|卸载|别|不要|能不能|可以不|吗[？?？]|是不是|坏了)/;

/**
 * 用户原句是否为「明确祈使的响铃请求」。
 * 仅接受用户原话（ToolContext.userText / text 路径解析原文），不给模型转述留判。
 */
export function hasImperativeAlarmRequest(text: string | undefined): boolean {
  if (!text) return false;
  if (ALARM_MANAGEMENT_RE.test(text)) return false;
  return IMPERATIVE_ALARM_PATTERNS.some((pattern) => pattern.test(text));
}
