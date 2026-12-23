/**
 * 定时提醒 / 提前提醒的动态策略契约（2026-12-23 用户定调：所有提前节奏都必须是
 * 动态因子推导，禁止任何固定默认提前量）。
 *
 * 背景：2026-12-22 用户发现「12点叫我睡觉」在 23:45 提前 15 分钟响——旧策略层
 * 为了「历史观感」给 unknown venue 塞了一段固定 15 分钟的「提前提醒」。
 * 本文件是防回归闸：任何一次改动只要重新引入「无证据的固定提前段」，这里就会红灯。
 *
 * 铁律：
 *   1. 定时提醒（无地点/无路程/非线上）只在 runAt 到点响，preReminders 必须为空；
 *   2. 提前段只能来自因子：线上会议候场、识别出需要出行的地点、或真实路程估时；
 *   3. 用户显式说「提前X分钟」才按显式值走，不替用户默认填；
 *   4. 不按来源开固定口子（ics / booking / chat 统一按因子走）；
 *   5. 存量任务里的旧固定兜底段，加载时清洗掉。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  assessScheduleEventFactors,
  buildReminderPolicy,
} from "../src/services/schedule-reminder-policy.js";
import { ScheduleTaskService } from "../src/services/schedule-task-service.js";

/** 未来事件锚点：2099-01-10 10:00 北京时间 */
const RUN_AT = "2099-01-10T02:00:00.000Z";
const NOW = new Date("2099-01-08T02:00:00.000Z");

const POINT_REMINDERS = [
  "12点叫我睡觉",
  "提醒我交作业",
  "提醒我喝水",
  "提醒我吃药",
  "提醒我收衣服",
  "在家收拾房间",
  "在公司整理周报",
  "提醒我吃饭",
];

test("契约1：纯时刻提醒（睡觉/交作业/喝水/在家/公司）任何来源都不生成提前段", () => {
  for (const description of POINT_REMINDERS) {
    for (const source of [undefined, "ics"] as const) {
      const plan = buildReminderPolicy({
        runAt: RUN_AT,
        timezone: "Asia/Shanghai",
        description,
        source,
        now: NOW,
      });
      assert.equal(
        plan,
        null,
        `「${description}」(source=${source ?? "chat"}) 无出行证据，不得生成提前段`,
      );
    }
  }
});

test("契约2：提前段只来自因子，且不同因子得到不同偏移（不是固定值）", () => {
  const factorsNormalUnknown = assessScheduleEventFactors({ description: "提醒我交作业" });
  assert.equal(factorsNormalUnknown.venue, "unknown");
  assert.equal(factorsNormalUnknown.travelMinutes, 0, "unknown 不再估路程（旧版固定 15 的根因）");

  const factorsNear = assessScheduleEventFactors({ description: "在家收拾房间" });
  assert.equal(factorsNear.venue, "near");
  assert.equal(factorsNear.travelMinutes, 0, "near 不估路程");

  const online = buildReminderPolicy({
    runAt: RUN_AT,
    timezone: "Asia/Shanghai",
    description: "线上腾讯会议",
    now: NOW,
  });
  assert.ok(online);
  assert.deepEqual(online.preReminders.map((p) => [p.label, p.offsetMinutes]), [["提前上线", 10]]);

  const bank = buildReminderPolicy({
    runAt: RUN_AT,
    timezone: "Asia/Shanghai",
    description: "上午十点去银行办事",
    now: NOW,
  });
  assert.ok(bank);
  assert.deepEqual(bank.preReminders.map((p) => [p.label, p.offsetMinutes]), [["该出门了", 45]]);

  const dentist = buildReminderPolicy({
    runAt: RUN_AT,
    timezone: "Asia/Shanghai",
    description: "周六上午十点去看牙医",
    now: NOW,
  });
  assert.ok(dentist);
  assert.deepEqual(
    dentist.preReminders.map((p) => [p.label, p.offsetMinutes]),
    [["睡前备忘", 780], ["该出门了", 60]],
  );

  const flight = buildReminderPolicy({
    runAt: RUN_AT,
    timezone: "Asia/Shanghai",
    description: "上午十点去首都机场乘机",
    now: NOW,
  });
  assert.ok(flight);
  assert.equal(flight.preReminders.find((p) => p.stage === "depart")?.offsetMinutes, 150);
});

test("契约3：走真实路程估时也保持动态（不用固定表）", () => {
  const plan = buildReminderPolicy({
    runAt: RUN_AT,
    timezone: "Asia/Shanghai",
    description: "上午十点去创业大厦开会",
    location: "创业大厦",
    travelMinutesOverride: 27,
    routeSource: "amap",
    now: NOW,
  });
  assert.ok(plan, "真实路程估时=出行证据，应生成出发段");
  assert.deepEqual(plan.preReminders.map((p) => p.offsetMinutes), [27]);
  assert.equal(plan.factors.venue, "unknown");
});

test("契约4：createTask 不替用户默认填提前量；显式提前量优先", async () => {
  const dir = await mkdtemp(join(tmpdir(), "reminder-contract-"));
  const prev = process.env.SCHEDULE_TASKS_FILE;
  process.env.SCHEDULE_TASKS_FILE = join(dir, "schedule-tasks.json");
  try {
    const service = new ScheduleTaskService();
    const plain = await service.createTask({
      sessionId: "contract-session",
      description: "睡觉",
      reminderMessage: "该睡觉了",
      kind: "reminder",
      recurrence: "none",
      runAt: RUN_AT,
      timezone: "Asia/Shanghai",
    });
    assert.equal(plain.preReminders, undefined);
    assert.equal(plain.remindBeforeMinutes, undefined);
    assert.equal(plain.reminderPolicy, undefined);

    const explicit = await service.createTask({
      sessionId: "contract-session",
      description: "睡觉",
      reminderMessage: "该睡觉了",
      kind: "reminder",
      recurrence: "none",
      runAt: "2099-01-11T02:00:00.000Z",
      timezone: "Asia/Shanghai",
      remindBeforeMinutes: [25],
    });
    assert.deepEqual(explicit.remindBeforeMinutes, [25]);
    assert.equal(explicit.preReminders, undefined, "显式提前量不生成策略脚本");
  } finally {
    if (prev == null) delete process.env.SCHEDULE_TASKS_FILE;
    else process.env.SCHEDULE_TASKS_FILE = prev;
    await rm(dir, { recursive: true, force: true });
  }
});