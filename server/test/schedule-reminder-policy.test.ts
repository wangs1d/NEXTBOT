import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  assessScheduleEventFactors,
  buildReminderPolicy,
  describeRemindPlan,
  habitHintsFromSleepSamples,
} from "../src/services/schedule-reminder-policy.js";
import {
  parseScheduleTimeFromPrompt,
  ScheduleIntentService,
} from "../src/services/schedule-intent-service.js";
import { ScheduleTaskService, type ScheduleTaskRecord } from "../src/services/schedule-task-service.js";

/** 2099-01-10 10:00 北京时间（无 DST，墙钟换算稳定） */
const DENTIST_RUN_AT = "2099-01-10T02:00:00.000Z";
const CREATED_DAYS_AHEAD = "2099-01-07T18:00:00.000Z"; // 01-08 02:00 北京时间

async function withTempScheduleFile<T>(fn: (service: ScheduleTaskService) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "schedule-reminder-policy-"));
  const prev = process.env.SCHEDULE_TASKS_FILE;
  process.env.SCHEDULE_TASKS_FILE = join(dir, "schedule-tasks.json");
  try {
    const service = new ScheduleTaskService();
    return await fn(service);
  } finally {
    if (prev == null) {
      delete process.env.SCHEDULE_TASKS_FILE;
    } else {
      process.env.SCHEDULE_TASKS_FILE = prev;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

function stageLabels(plan: ReturnType<typeof buildReminderPolicy>): string[] {
  return plan?.stages.map((p) => p.label) ?? [];
}

test("牙医（high/mid）提前3天创建 → 前晚备忘+出发预留 两段", () => {
  const plan = buildReminderPolicy({
    runAt: DENTIST_RUN_AT,
    timezone: "Asia/Shanghai",
    description: "周六上午十点去看牙医，带就诊卡",
    reminderMessage: "该去看牙医啦，记得带就诊卡",
    now: new Date(CREATED_DAYS_AHEAD),
  });
  assert.ok(plan);
  assert.equal(plan.policyName, "high/mid");
  // 前晚 21:00 = 13h；出发 = 路程60 = 1h（起床闹钟段 2026-11-05 停用）
  assert.deepEqual(plan.remindBeforeMinutes, [780, 60]);
  assert.deepEqual(stageLabels(plan), ["睡前备忘", "该出门了"]);
  assert.match(plan.stages[0]!.message, /【睡前备忘】明天10:00有「该去看牙医啦/);
  // 2026-10-25 口吻改版：出发段=回指原话的出发指令，估算路程不再写进文案
  assert.match(plan.stages[1]!.message, /你说的今天10:00有「.*牙医.*」，现在可以出发了/);
  assert.match(plan.summary, /睡前备忘 → .*该出门了/);
});

test("截图场景：当天凌晨创建当天上午牙医 → 前晚备忘已过点裁掉，只剩出发", () => {
  const plan = buildReminderPolicy({
    runAt: DENTIST_RUN_AT,
    timezone: "Asia/Shanghai",
    description: "上午十点去看牙医",
    now: new Date("2099-01-09T17:37:00.000Z"), // 01-10 01:37 北京时间
  });  assert.ok(plan);
  assert.deepEqual(stageLabels(plan), ["该出门了"]);
  assert.deepEqual(plan.remindBeforeMinutes, [60]);
});

test("纯时刻提醒（无地点/无路程信号）→ 不生成提前段，只在到点响", () => {
  const plan = buildReminderPolicy({
    runAt: DENTIST_RUN_AT,
    timezone: "Asia/Shanghai",
    description: "提醒我交作业",
    now: new Date(CREATED_DAYS_AHEAD),
  });
  assert.equal(plan, null, "没有出行证据就不该凭空加固定 15 分钟的提前提醒");
});

test("12点叫我睡觉 → 不生成提前 15 分钟（定时提醒=到点响）", async () => {
  const now = new Date("2026-12-22T15:40:00.000Z"); // 23:40 北京时间
  const start = Date.parse("2026-12-22T16:00:00.000Z"); // 00:00 北京时间
  const plan = buildReminderPolicy({
    runAt: new Date(start).toISOString(),
    timezone: "Asia/Shanghai",
    description: "12点叫我睡觉",
    now,
  });
  assert.equal(plan, null);
  // 结构化分支模型漏传 category（undefined）也不许再被当成普通日程塞提前段
  await withTempScheduleFile(async (service) => {
    const task = await service.createTask({
      sessionId: "sleep-session",
      description: "睡觉",
      reminderMessage: "该睡觉了",
      kind: "reminder",
      recurrence: "none",
      runAt: DENTIST_RUN_AT,
      timezone: "Asia/Shanghai",
    });
    assert.equal(task.preReminders?.length ?? 0, 0);
    assert.deepEqual(task.remindBeforeMinutes ?? [], []);
  });
});

test("家/公司附近（near）普通提醒 → 不生成提前段", () => {
  const plan = buildReminderPolicy({
    runAt: DENTIST_RUN_AT,
    timezone: "Asia/Shanghai",
    description: "提醒我在家收拾房间",
    now: new Date(CREATED_DAYS_AHEAD),
  });
  assert.equal(plan, null);
});

test("存量任务加载清洗：旧版 normal/unknown 固定 15 分钟提前段被剥掉，只保留到点", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-legacy-clean-"));
  const file = join(dir, "schedule-tasks.json");
  const runAt = "2099-01-10T02:00:00.000Z";
  await writeFile(
    file,
    JSON.stringify({
      tasks: [
        {
          taskId: "legacy-sleep",
          sessionId: "legacy-session",
          description: "12点叫我睡觉",
          reminderMessage: "该睡觉了",
          kind: "reminder",
          category: "itinerary",
          recurrence: "none",
          timezone: "Asia/Shanghai",
          runAt,
          nextRunAt: runAt,
          status: "active",
          remindBeforeMinutes: [15],
          preReminders: [
            {
              offsetMinutes: 15,
              stage: "depart",
              label: "提前提醒",
              message: "【提前15分钟】12点叫我睡觉",
            },
          ],
          reminderPolicy: "normal/unknown",
          createdAt: runAt,
          updatedAt: runAt,
        },
      ],
      runs: [],
    }),
    "utf8",
  );
  try {
    const service = new ScheduleTaskService({ persistPath: file });
    await service.load();
    const task = service.listAllTasks().find((t) => t.taskId === "legacy-sleep");
    assert.ok(task);
    assert.equal(task.preReminders, undefined);
    assert.equal(task.remindBeforeMinutes, undefined);
    assert.equal(task.reminderPolicy, undefined);
    const persisted = JSON.parse(await readFile(file, "utf8")) as {
      tasks: Array<Record<string, unknown>>;
    };
    assert.equal(persisted.tasks[0]!.preReminders, undefined, "清洗结果应落盘");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("普通市内正事（去银行办事）→ 仍按路程生成该出门了", () => {
  const plan = buildReminderPolicy({
    runAt: DENTIST_RUN_AT,
    timezone: "Asia/Shanghai",
    description: "上午十点去银行办事",
    now: new Date(CREATED_DAYS_AHEAD),
  });
  assert.ok(plan);
  assert.equal(plan.policyName, "normal/mid");
  assert.deepEqual(stageLabels(plan), ["该出门了"]);
  assert.deepEqual(plan.remindBeforeMinutes, [45]);
});

test("线上会议 → 提前10分钟候场，不叫起床（普通重要度）", () => {
  const plan = buildReminderPolicy({
    runAt: DENTIST_RUN_AT,
    timezone: "Asia/Shanghai",
    description: "上午十点和产品经理开线上会议",
    now: new Date(CREATED_DAYS_AHEAD),
  });
  assert.ok(plan);
  assert.equal(plan.policyName, "normal/online");
  assert.deepEqual(stageLabels(plan), ["提前上线"]);
  assert.match(plan.stages[0]!.message, /【提前上线】.*10分钟.*候场/);
});

test("下午的牙医 → 有前晚备忘和出发，无起床闹钟", () => {
  const plan = buildReminderPolicy({
    runAt: "2099-01-10T07:00:00.000Z", // 01-10 15:00 北京时间
    timezone: "Asia/Shanghai",
    description: "下午三点去口腔医院复诊",
    now: new Date(CREATED_DAYS_AHEAD),
  });
  assert.ok(plan);
  assert.deepEqual(stageLabels(plan), ["睡前备忘", "该出门了"]);
  // 前晚 21:00 → 次日 15:00 = 18h
  assert.deepEqual(plan.remindBeforeMinutes, [1080, 60]);
});

test("清晨 6 点的航班：行程预算优先于起床下限（不得只提前30分钟叫人赶飞机）", () => {
  const plan = buildReminderPolicy({
    runAt: "2099-03-05T22:00:00.000Z", // 03-06 06:00 北京时间
    timezone: "Asia/Shanghai",
    description: "早上六点的航班去机场",
    now: new Date("2099-03-01T00:00:00.000Z"),
  });
  assert.ok(plan);
  assert.equal(plan.factors.venue, "far");
  // 2026-11-05 起床闹钟段停用：早班机不再产叫醒段，但出发预留仍按路程估时
  assert.equal(
    plan.stages.find((p) => p.stage === "wake_alarm"),
    undefined,
    "起床闹钟段已停用",
  );
  assert.ok(plan.stages.some((p) => p.stage === "depart"), "出发预留不受影响");
  assert.equal(plan.factors.travelMinutes, 150);
});

test("临开始 10 分钟才建牙医日程 → 所有段已过点，不生成计划（主触发兜底）", () => {
  const plan = buildReminderPolicy({
    runAt: DENTIST_RUN_AT,
    timezone: "Asia/Shanghai",
    description: "去看牙医",
    now: new Date("2099-01-10T01:50:00.000Z"), // 09:50 北京时间
  });
  assert.equal(plan, null);
});

test("十几天后的手术：两段齐全（偏移是相对事件锚点的量，事件再远偏移也不超上限）", () => {
  const plan = buildReminderPolicy({
    runAt: "2099-01-20T01:00:00.000Z", // 01-20 09:00 北京时间
    timezone: "Asia/Shanghai",
    description: "去医院做术前检查",
    now: new Date(CREATED_DAYS_AHEAD),
  });
  assert.ok(plan);
  assert.deepEqual(stageLabels(plan), ["睡前备忘", "该出门了"]);
});

test("因子评估：预订/票务来源按 high，地点词优先级 线上>长途>市内>近处", () => {
  assert.equal(assessScheduleEventFactors({ description: "普通安排", source: "booking" }).importance, "high");
  assert.equal(assessScheduleEventFactors({ description: "普通安排", source: "email" }).importance, "high");
  assert.equal(assessScheduleEventFactors({ description: "普通安排" }).importance, "normal");
  assert.equal(assessScheduleEventFactors({ description: "视频会议" }).venue, "online");
  assert.equal(assessScheduleEventFactors({ description: "到首都机场乘机" }).venue, "far");
  assert.equal(assessScheduleEventFactors({ description: "去银行办事" }).venue, "mid");
  assert.equal(assessScheduleEventFactors({ description: "在公司开会" }).venue, "near");
  assert.equal(assessScheduleEventFactors({ description: "和同学吃饭" }).venue, "unknown");
  // 地点字段与正文任一命中即可
  assert.equal(assessScheduleEventFactors({ description: "办手续", location: "协和医院" }).venue, "mid");
});

test("createTask：手动来源不再自动加提前段（由 Agent 显式决定）；外部来源仍按因子生成", async () => {
  await withTempScheduleFile(async (service) => {
    const base = {
      sessionId: "policy-session",
      kind: "reminder" as const,
      recurrence: "none" as const,
      timezone: "Asia/Shanghai",
    };
    // 2026-12-24 架构改造：纯时刻/手动提醒默认只有主段，服务端不再偷偷加提前段
    const task = await service.createTask({
      ...base,
      description: "周六上午十点去看牙医",
      reminderMessage: "该去看牙医啦",
      runAt: DENTIST_RUN_AT,
    });
    assert.equal(task.reminderShape, "point");
    assert.equal(task.reminderPlan?.decidedBy, "agent");
    assert.deepEqual(
      task.reminderPlan?.stages.map((s) => s.role),
      ["main"],
    );
    assert.equal(task.preReminders, undefined);
    assert.equal(task.remindBeforeMinutes, undefined);
    assert.equal(task.reminderPolicy, undefined);

    // Agent 显式决定提前段（一次写全每段文案）→ 原样落地，不再有二次策略覆盖
    const planned = await service.createTask({
      ...base,
      sessionId: "policy-agent-session",
      description: "周六上午十点去看牙医",
      reminderMessage: "该去看牙医啦",
      runAt: DENTIST_RUN_AT,
      reminderShape: "event",
      advanceReminders: [
        { offsetMinutes: 780, stage: "night_before", label: "睡前备忘", message: "明早十点看牙，记得带就诊卡。" },
        { offsetMinutes: 60, stage: "depart", label: "该出门了", message: "该出门去看牙了。" },
      ],
    });
    assert.equal(planned.reminderShape, "event");
    assert.equal(planned.reminderPlan?.decidedBy, "agent");
    assert.deepEqual(
      planned.reminderPlan?.stages.map((s) => s.stageId),
      ["main", "night_before-780", "depart-60"],
    );
    assert.equal(planned.preReminders, undefined);
    assert.equal(planned.reminderPolicy, undefined);

    // 用户显式提前量优先，同样不生成旧脚本计划
    const explicit = await service.createTask({
      ...base,
      sessionId: "policy-explicit-session",
      description: "周六上午十点去看牙医，记得提前半小时叫我",
      reminderMessage: "该去看牙医啦",
      runAt: "2099-02-01T02:00:00.000Z",
      remindBeforeMinutes: [30],
    });
    assert.deepEqual(explicit.remindBeforeMinutes, [30]);
    assert.equal(explicit.preReminders, undefined);
    assert.equal(explicit.reminderPolicy, undefined);
    assert.deepEqual(
      explicit.reminderPlan?.stages.map((s) => s.stageId),
      ["main", "advance-30"],
    );

    // trivia（喝水/睡觉类琐事）不做分级
    const trivia = await service.createTask({
      ...base,
      sessionId: "policy-trivia-session",
      category: "trivia",
      description: "提醒我睡觉",
      reminderMessage: "该睡觉啦",
      runAt: "2099-02-01T14:00:00.000Z",
    });
    assert.equal(trivia.remindBeforeMinutes, undefined);
    assert.equal(trivia.preReminders, undefined);

    // 周期任务不做分级
    const daily = await service.createTask({
      ...base,
      sessionId: "policy-daily-session",
      recurrence: "daily" as const,
      description: "提醒我吃药",
      reminderMessage: "该吃药啦",
      runAt: DENTIST_RUN_AT,
    });
    assert.equal(daily.preReminders, undefined);

    // ics 日历事件：外部来源明确带因子证据 → 仍由因子顾问生成提前段（线上会议→提前上线候场）
    const ics = await service.createTask({
      ...base,
      sessionId: "policy-ics-session",
      category: "itinerary" as const,
      description: "腾讯会议周会（日历订阅导入）",
      reminderMessage: "腾讯会议周会",
      runAt: DENTIST_RUN_AT,
      source: "ics" as const,
      sourceRefId: "ics-evt-1",
    });
    assert.ok((ics.reminderPlan?.stages.length ?? 0) > 1);
    assert.ok(ics.remindBeforeMinutes?.length);
    assert.equal(ics.preReminders, undefined);
    assert.equal(ics.reminderPolicy, undefined);

    // ics 无地点/线上信号 → 不再补固定 15 分钟（所有来源统一按因子走）
    const icsPlain = await service.createTask({
      ...base,
      sessionId: "policy-ics-plain-session",
      category: "itinerary" as const,
      description: "日历订阅「工作」自动导入",
      reminderMessage: "团队周会",
      runAt: "2099-02-02T02:00:00.000Z",
      source: "ics" as const,
      sourceRefId: "ics-evt-2",
    });
    assert.equal(icsPlain.preReminders, undefined);
    assert.equal(icsPlain.reminderPolicy, undefined);
    assert.equal(icsPlain.reminderPlan?.stages.length, 1);
  });
});

test("firePreReminders：按 Agent 决定的各段文案推送，每段只发一次", async () => {
  await withTempScheduleFile(async (service) => {
    const delivered: Array<{ message: string; stageId?: string; stageLabel?: string }> = [];
    service.setReminderHandler(async (_task, message, options) => {
      delivered.push({ message, stageId: options?.stageId, stageLabel: options?.stageLabel });
    });
    const task = await service.createTask({
      sessionId: "fire-session",
      kind: "reminder",
      recurrence: "none",
      timezone: "Asia/Shanghai",
      description: "周六上午十点去看牙医",
      reminderMessage: "该去看牙医啦",
      runAt: DENTIST_RUN_AT,
      reminderShape: "event",
      advanceReminders: [
        { offsetMinutes: 780, stage: "night_before", label: "睡前备忘", message: "明早十点看牙，记得带就诊卡。" },
        { offsetMinutes: 60, stage: "depart", label: "该出门了", message: "该出门去看牙了。" },
      ],
    });
    // 把 nextRunAt 回拨到只剩 50 分钟：两段（780/60）触发窗全部命中 now
    const store = (service as unknown as { byTaskId: Map<string, ScheduleTaskRecord> }).byTaskId;
    const stored = store.get(task.taskId);
    assert.ok(stored);
    stored.nextRunAt = new Date(Date.now() + 50 * 60_000).toISOString();

    await service.runSchedulerTick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(delivered.length, 2);
    assert.match(delivered[0]!.message, /明早十点看牙/);
    assert.match(delivered[1]!.message, /该出门去看牙了/);
    assert.deepEqual(
      delivered.map((d) => d.stageId),
      ["night_before-780", "depart-60"],
    );
    // 触发记录落库，不重复推送
    const after = store.get(task.taskId);
    assert.deepEqual(after?.firedStageIds, ["night_before-780", "depart-60"]);
    await service.runSchedulerTick();
    assert.equal(delivered.length, 2);
  });
});

test("updateTask：改期自动平移各段相对偏移不重算；显式提前量接管并清掉旧段", async () => {
  await withTempScheduleFile(async (service) => {
    const task = await service.createTask({
      sessionId: "update-session",
      kind: "reminder",
      recurrence: "none",
      timezone: "Asia/Shanghai",
      description: "周六上午十点去看牙医",
      reminderMessage: "该去看牙医啦",
      runAt: DENTIST_RUN_AT,
      reminderShape: "event",
      advanceReminders: [
        { offsetMinutes: 780, stage: "night_before", label: "睡前备忘", message: "明早十点看牙。" },
        { offsetMinutes: 60, stage: "depart", label: "该出门了", message: "该出门了。" },
      ],
    });
    assert.equal(task.reminderPlan?.stages.filter((s) => s.role === "advance").length, 2);

    // 改期到下午：计划保留，偏移不变（相对 runAt 自动平移），已发记录清零
    const stored = (service as unknown as { byTaskId: Map<string, ScheduleTaskRecord> }).byTaskId.get(task.taskId);
    assert.ok(stored);
    stored.firedStageIds = ["depart-60"];
    const moved = await service.updateTask(task.taskId, {
      runAt: "2099-01-10T07:00:00.000Z", // 15:00 北京时间
    });
    assert.deepEqual(moved.reminderPlan?.stages.filter((s) => s.role === "advance").map((s) => s.stageId), [
      "night_before-780",
      "depart-60",
    ]);
    assert.equal(moved.firedStageIds, undefined);
    assert.equal(moved.reminderPlan?.decidedBy, "agent");

    // 用户显式接管提前量 → 替换计划
    const takenOver = await service.updateTask(task.taskId, { remindBeforeMinutes: [5] });
    assert.deepEqual(takenOver.remindBeforeMinutes, [5]);
    assert.equal(takenOver.preReminders, undefined);
    assert.equal(takenOver.reminderPolicy, undefined);
    assert.deepEqual(
      takenOver.reminderPlan?.stages.map((s) => s.stageId),
      ["main", "advance-5"],
    );

    // Agent 显式清空提前段 → 只剩主段
    const cleared = await service.updateTask(task.taskId, { advanceReminders: [] });
    assert.deepEqual(cleared.reminderPlan?.stages.map((s) => s.role), ["main"]);
    assert.equal(cleared.reminderShape, "point");
  });
});

function stageLabelsOf(task: ScheduleTaskRecord): string[] {
  return task.reminderPlan?.stages.filter((s) => s.role === "advance").map((s) => s.label) ?? [];
}

test("解析器回归：显式提前量 30/90 分钟可解析；「提前X分钟」不再被误读成「X分钟后」", async () => {  const svc = new ScheduleIntentService(null);
  const r = await svc.parseForCreate("p", "明天上午十点提前30分钟提醒我去看牙医");
  assert.ok(r.matched, "应命中创建草案");
  assert.equal(r.draft.remindBeforeMinutes?.[0], 30);
  // 事件锚点必须是明天 10:00（本地），而不是「30分钟后」
  const now = new Date();
  const expected = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 10, 0, 0);
  assert.equal(r.draft.runAt, expected.toISOString());

  const r90 = await svc.parseForCreate("p", "明天上午十点提前90分钟提醒我去看牙医");
  assert.ok(r90.matched);
  assert.equal(r90.draft.remindBeforeMinutes?.[0], 90);

  // 只说提前量、没有事件锚点 → 不再编造「半小时后」的事件时间
  assert.equal(parseScheduleTimeFromPrompt("提前30分钟提醒我开会"), null);
});

test("作息画像-夜猫子（1:30睡/9:30起）：睡前备忘贴入睡点前1小时", () => {
  const plan = buildReminderPolicy({
    runAt: DENTIST_RUN_AT, // 10:00
    timezone: "Asia/Shanghai",
    description: "上午十点去看牙医",
    habits: { sleepStartHour: 1.5, wakeHour: 9.5, sampleCount: 6 },
    now: new Date(CREATED_DAYS_AHEAD),
  });
  assert.ok(plan);
  // 睡前备忘 = 事件当天 00:30（入睡 1:30 前 1 小时）→ 距 10:00 = 9.5h = 570min
  const night = plan.stages.find((p) => p.stage === "night_before");
  assert.ok(night);
  assert.equal(night.offsetMinutes, 570);
  // 2026-11-05 闹钟段停用：收尾不再引用闹钟时刻，也不再用睡眠预算劝早睡
  assert.match(night.message, /今晚先记着，到点会再提醒你。/);
  assert.equal(
    plan.stages.find((p) => p.stage === "wake_alarm"),
    undefined,
    "起床闹钟段已停用，不应再产出",
  );
});

test("作息画像-早场（07:00）：闹钟段不再产出，出发预留仍在", () => {
  const plan = buildReminderPolicy({
    runAt: "2099-01-09T23:00:00.000Z", // 01-10 07:00
    timezone: "Asia/Shanghai",
    description: "早上七点去口腔医院复查",
    habits: { sleepStartHour: 1.5, wakeHour: 9.5, sampleCount: 5 },
    now: new Date(CREATED_DAYS_AHEAD),
  });
  assert.ok(plan);
  const night = plan.stages.find((p) => p.stage === "night_before");
  assert.ok(night);
  // 2026-11-05 停用闹钟：不再有「到闹钟只睡得约X」的劝睡话术
  assert.match(night.message, /今晚先记着，到点会再提醒你。/);
  assert.equal(plan.stages.find((p) => p.stage === "wake_alarm"), undefined);
  assert.ok(plan.stages.some((p) => p.stage === "depart"), "出发预留不受影响");
});

test("作息画像-早鸟（22:30睡/6:30起）：睡前备忘 21:30", () => {
  const plan = buildReminderPolicy({
    runAt: DENTIST_RUN_AT,
    timezone: "Asia/Shanghai",
    description: "上午十点去看牙医",
    habits: { sleepStartHour: 22.5, wakeHour: 6.5, sampleCount: 4 },
    now: new Date(CREATED_DAYS_AHEAD),
  });
  assert.ok(plan);
  const night = plan.stages.find((p) => p.stage === "night_before");
  assert.ok(night);
  // 睡前备忘 = 前晚 21:30（入睡 22:30 前 1 小时）→ 距次日 10:00 = 12.5h = 750min
  assert.equal(night.offsetMinutes, 750);
  // 闹钟段停用后收尾统一：「到点会再提醒你」
  assert.match(night.message, /今晚先记着，到点会再提醒你。/);
});

test("作息样本不足（<3条）→ 与无画像完全一致（宁缺勿错）", () => {
  const base = {
    runAt: DENTIST_RUN_AT,
    timezone: "Asia/Shanghai",
    description: "上午十点去看牙医",
    now: new Date(CREATED_DAYS_AHEAD),
  };
  const withSparse = buildReminderPolicy({ ...base, habits: { sleepStartHour: 1.5, wakeHour: 9.5, sampleCount: 2 } });
  const without = buildReminderPolicy(base);
  assert.deepEqual(withSparse?.remindBeforeMinutes, without?.remindBeforeMinutes);
  assert.deepEqual(withSparse?.stages, without?.stages);
  assert.equal(withSparse?.policyName, without?.policyName);
});

test("habitHintsFromSleepSamples：跨午夜样本取中位，样本不足返回 null", () => {
  const hints = habitHintsFromSleepSamples([
    { startHour: 1.2, endHour: 9.4 },
    { startHour: 1.8, endHour: 9.8 },
    { startHour: 1.5, endHour: 9.5 },
    { startHour: 2.0, endHour: 10.0 },
  ]);
  assert.ok(hints);
  assert.equal(hints.sampleCount, 4);
  assert.equal(hints.sleepStartHour, 1.65);
  assert.equal(hints.wakeHour, 9.65);
  assert.equal(habitHintsFromSleepSamples([{ startHour: 1, endHour: 9 }, { startHour: 2, endHour: 9 }]), null);
});

// ── 真实路程因子（travelMinutesOverride，2026-10-05）──

test("travelMinutesOverride 有效值替代 venue 静态表，policyName 带 route 来源", () => {
  const plan = buildReminderPolicy({
    runAt: DENTIST_RUN_AT,
    timezone: "Asia/Shanghai",
    description: "周六上午十点去看牙医，带就诊卡",
    location: "协和医院",
    travelMinutesOverride: 90,
    routeSource: "amap",
    now: new Date(CREATED_DAYS_AHEAD),
  });
  assert.ok(plan);
  assert.equal(plan.policyName, "high/mid/route:amap");
  // 出发 = 真实路程 90（静态表 mid/high=60 被替代）；闹钟段停用后不再有 150
  assert.deepEqual(plan.remindBeforeMinutes, [780, 90]);
  const depart = plan.stages.find((p) => p.stage === "depart");
  assert.ok(depart);
  // 路程改由偏移量表达（上面 remindBeforeMinutes 已断言 90），文案只留出发指令
  assert.match(depart.message, /现在可以出发了/);
});

test("travelMinutesOverride 无效（0/负数/超 8h 上限）→ 回退 venue 静态表", () => {
  const base = {
    runAt: DENTIST_RUN_AT,
    timezone: "Asia/Shanghai",
    description: "周六上午十点去看牙医，带就诊卡",
    now: new Date(CREATED_DAYS_AHEAD),
  };
  const without = buildReminderPolicy(base);
  for (const override of [0, -5, 601, Number.NaN]) {
    const plan = buildReminderPolicy({ ...base, travelMinutesOverride: override });
    assert.deepEqual(plan?.remindBeforeMinutes, without?.remindBeforeMinutes);
    assert.equal(plan?.policyName, without?.policyName);
  }
});

test("createTask 注入路程估算器 → 外部来源按真实路程生成出发段", async () => {
  await withTempScheduleFile(async (service) => {
    service.setRouteEstimator(async () => ({ durationMin: 70, distanceKm: 42.5, source: "amap" }));
    const task = await service.createTask({
      sessionId: "route-session",
      kind: "reminder",
      recurrence: "none",
      timezone: "Asia/Shanghai",
      description: "周六上午十点去看牙医",
      reminderMessage: "该去看牙医啦",
      location: "协和医院",
      runAt: DENTIST_RUN_AT,
      source: "booking",
      sourceRefId: "booking-dentist-1",
    });
    // 出发 = 70（静态表 mid/high=60 被真实路程替代）；闹钟段停用后不再有 130
    assert.deepEqual(task.remindBeforeMinutes, [780, 70]);
    const stages = task.reminderPlan?.stages ?? [];
    assert.equal(stages.length, 3);
    const advanceStages = stages.filter((s) => s.role === "advance");
    assert.equal(advanceStages.length, 2);
    assert.ok(advanceStages.every((s) => s.reason?.includes("因子 high/mid/route:amap")));
    assert.equal(task.reminderPolicy, undefined);
    assert.equal(task.preReminders, undefined);
  });
});

test("出发段触达实时富化：文案带当前车程（准点触发不升档）", async () => {
  await withTempScheduleFile(async (service) => {
    const delivered: Array<{ message: string; pre: boolean }> = [];
    service.setReminderHandler(async (_task, message, options) => {
      delivered.push({ message, pre: options?.preReminder === true });
    });
    service.setRouteEstimator(async () => ({ durationMin: 70, distanceKm: 42.5, source: "amap" }));
    const task = await service.createTask({
      sessionId: "depart-enrich",
      kind: "reminder",
      recurrence: "none",
      timezone: "Asia/Shanghai",
      description: "周六上午十点去看牙医",
      reminderMessage: "该去看牙医啦",
      location: "协和医院",
      runAt: DENTIST_RUN_AT,
      reminderShape: "event",
      advanceReminders: [
        { offsetMinutes: 70, stage: "depart", label: "该出门了", message: "现在可以出发了。" },
      ],
    });
    const store = (service as unknown as { byTaskId: Map<string, ScheduleTaskRecord> }).byTaskId;
    const stored = store.get(task.taskId);
    assert.ok(stored);
    // 回拨到只剩 69 分钟：出发段（70）到期且实时路程 70 ≤ 69+5 容忍带 → 正常富化
    stored.nextRunAt = new Date(Date.now() + 69 * 60_000).toISOString();
    await service.runSchedulerTick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const depart = delivered.find((d) => /现在可以出发了/.test(d.message));
    assert.ok(depart);
    assert.equal(depart.pre, true);
    assert.match(depart.message, /当前车程约 1小时10分钟（含实时路况）/);
  });
});

test("出发段实时恶化：实时路程超过剩余+容忍带 → 升档到点出口（无 preReminder）", async () => {
  await withTempScheduleFile(async (service) => {
    const delivered: Array<{ message: string; pre: boolean }> = [];
    service.setReminderHandler(async (_task, message, options) => {
      delivered.push({ message, pre: options?.preReminder === true });
    });
    // 触发时实时路况恶化到 120 分钟
    service.setRouteEstimator(async () => ({ durationMin: 120, distanceKm: 60, source: "amap" }));
    const task = await service.createTask({
      sessionId: "depart-escalate",
      kind: "reminder",
      recurrence: "none",
      timezone: "Asia/Shanghai",
      description: "周六上午十点去看牙医",
      reminderMessage: "该去看牙医啦",
      location: "协和医院",
      runAt: DENTIST_RUN_AT,
      reminderShape: "event",
      advanceReminders: [
        { offsetMinutes: 70, stage: "depart", label: "该出门了", message: "现在可以出发了。" },
      ],
    });
    const store = (service as unknown as { byTaskId: Map<string, ScheduleTaskRecord> }).byTaskId;
    const stored = store.get(task.taskId);
    assert.ok(stored);
    stored.nextRunAt = new Date(Date.now() + 69 * 60_000).toISOString();
    await service.runSchedulerTick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    const escalate = delivered.find((d) => /现在就出发/.test(d.message));
    assert.ok(escalate);
    assert.equal(escalate.pre, false);
    assert.match(escalate.message, /车程约 2小时/);
    assert.match(escalate.message, /只剩 1小时9分钟/);
  });
});

test("旧字段彻底失效：存量记录残留 preReminders/旧文案也不再被读取，只认 ReminderPlan", async () => {
  await withTempScheduleFile(async (service) => {
    const delivered: string[] = [];
    service.setReminderHandler(async (_task, message) => {
      delivered.push(message);
    });
    const task = await service.createTask({
      sessionId: "legacy-session",
      kind: "reminder",
      recurrence: "none",
      timezone: "Asia/Shanghai",
      description: "周六上午十点去看牙医",
      reminderMessage: "该去看牙医啦",
      runAt: DENTIST_RUN_AT,
      reminderShape: "event",
      advanceReminders: [
        { offsetMinutes: 60, stage: "depart", label: "该出门了", message: "【该出门了】新计划文案" },
      ],
    });
    // 模拟旧版本落库残留：旧 preReminders / remindBeforeMinutes / 旧策略字段都还在
    const store = (service as unknown as { byTaskId: Map<string, ScheduleTaskRecord> }).byTaskId;
    const stored = store.get(task.taskId);
    assert.ok(stored);
    stored.nextRunAt = new Date(Date.now() + 50 * 60_000).toISOString();
    stored.remindBeforeMinutes = [120, 60];
    stored.preReminders = [
      { offsetMinutes: 120, stage: "wake_alarm", label: "起床闹钟", message: "【起床闹钟】旧脚本" },
      { offsetMinutes: 60, stage: "depart", label: "该出门了", message: "【该出门了】旧脚本" },
    ] as never;
    stored.firedPreReminderOffsets = [];

    await service.runSchedulerTick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(delivered.length, 1, "只该投递 ReminderPlan 里的出发段");
    assert.match(delivered[0]!, /【该出门了】新计划文案/);
    assert.doesNotMatch(delivered[0]!, /旧脚本/);
  });
});
