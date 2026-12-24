/**
 * 提醒体系架构改造（2026-12-24）回归：
 *  - 纯时刻提醒只有 main 一段；多段预告每段有唯一 stageId，messageId/台账不互撞；
 *  - 存量 active 任务的旧提前段加载后迁移为 ReminderPlan 并标记 policy_legacy；
 *  - 旧的 unknown 固定 15 分钟兜底段仍在加载时剥掉；
 *  - 改期时各段按相对偏移自动平移、已发记录清零；改主文案同步 main.message。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ReminderDeliveryLedger } from "../src/services/reminder-delivery-ledger.js";
import { reminderStableMessageId } from "../src/services/reminder-redelivery-service.js";
import { buildReminderPlan } from "../src/services/reminder-plan.js";
import { ScheduleTaskService } from "../src/services/schedule-task-service.js";

async function withTempDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "reminder-plan-arch-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("多段预告每段 stageId 唯一：messageId 与触达台账不互撞", () => {
  const plan = buildReminderPlan({
    decidedBy: "agent",
    decidedAt: "2026-12-24T00:00:00.000Z",
    baseMessage: "该去看牙医啦",
    advanceReminders: [
      { offsetMinutes: 780, stage: "night_before", message: "明早十点看牙。" },
      { offsetMinutes: 60, stage: "depart", message: "该出门了。" },
    ],
  });
  const runAt = "2099-02-01T02:00:00.000Z";
  const ids = [
    reminderStableMessageId("t1", runAt, false),
    reminderStableMessageId("t1", runAt, true, "night_before-780"),
    reminderStableMessageId("t1", runAt, true, "depart-60"),
  ];
  assert.equal(new Set(ids).size, 3);
  assert.ok(!ids[1]!.endsWith(":pre"), "带 stageId 的提前段不再共用 :pre");

  const ledger = new ReminderDeliveryLedger({ now: () => 1_800_000_000_000 });
  for (const stage of plan.stages) {
    ledger.recordDelivered({
      actorId: "a",
      taskId: "t1",
      title: "看牙",
      runAt,
      preReminder: stage.role === "advance",
      ...(stage.role === "advance" ? { stageId: stage.stageId } : {}),
      channel: "mobile_push",
    });
  }
  const records = ledger.recentDelivered("a", { max: 10 });
  assert.equal(records.length, 3, "main + 两段预告各记一条台账");
  assert.deepEqual(
    records.map((r) => r.stageId ?? "main").sort(),
    ["depart-60", "main", "night_before-780"].sort(),
  );
});

test("存量 active 任务的旧提前段：加载后全部剥离，任务本身保留只按主提醒触发", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "schedule-tasks.json");
    const runAt = new Date(Date.now() + 50 * 60_000).toISOString();
    const legacyTask = {
      taskId: "legacy-1",
      sessionId: "s-legacy",
      title: "看牙",
      shortTitle: "看牙",
      description: "去协和医院看牙",
      kind: "reminder",
      status: "active",
      runAt,
      nextRunAt: runAt,
      timezone: "Asia/Shanghai",
      recurrence: "none",
      rule: "FREQ=DAILY;COUNT=1",
      reminderMessage: "该去看牙医啦",
      remindBeforeMinutes: [780, 60],
      preReminders: [
        { offsetMinutes: 780, stage: "night_before", label: "睡前备忘", message: "【睡前备忘】明早看牙" },
        { offsetMinutes: 60, stage: "depart", label: "该出门了", message: "【该出门了】一小时前" },
      ],
      reminderPolicy: "high/mid",
      source: "manual",
      createdAt: "2026-12-20T00:00:00.000Z",
      updatedAt: "2026-12-20T00:00:00.000Z",
    };
    // 此前已迁移成 policy_legacy 且带 advance 段的存量任务：同样剥掉提前段
    const migratedLegacy = {
      ...legacyTask,
      taskId: "legacy-migrated",
      sessionId: "s-migrated",
      preReminders: undefined,
      remindBeforeMinutes: [60],
      reminderPlan: {
        version: 2,
        shape: "event",
        decidedBy: "policy_legacy",
        decidedAt: "2026-12-20T00:00:00.000Z",
        stages: [
          { stageId: "main", role: "main", offsetMinutes: 0, label: "到点提醒", message: "该去看牙医啦" },
          { stageId: "depart-60", role: "advance", offsetMinutes: 60, label: "该出门了", message: "该出门了" },
        ],
      },
      reminderShape: "event",
      firedStageIds: ["depart-60"],
    };
    // 旧 unknown 固定 15 分钟兜底任务（12-22 双发根因）
    const fallbackRunAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const fallbackTask = {
      ...legacyTask,
      taskId: "legacy-fallback",
      sessionId: "s-fallback",
      runAt: fallbackRunAt,
      nextRunAt: fallbackRunAt,
      remindBeforeMinutes: [15],
      preReminders: [
        { offsetMinutes: 15, stage: "depart", label: "提前提醒", message: "【提前15分钟】大哥，12点了，该睡了。" },
      ],
      reminderPolicy: "normal/unknown",
    };
    await writeFile(
      file,
      JSON.stringify({ tasks: [legacyTask, migratedLegacy, fallbackTask], runs: [] }),
      "utf8",
    );

    const service = new ScheduleTaskService({ persistPath: file });
    await service.load();

    for (const [id, expectedRunAt] of [
      ["legacy-1", runAt],
      ["legacy-migrated", runAt],
      ["legacy-fallback", fallbackRunAt],
    ] as const) {
      const task = service.getTask(id);
      assert.ok(task, `${id} 任务本身必须保留`);
      assert.equal(task.status, "active");
      assert.equal(task.nextRunAt, expectedRunAt, "任务时间不处理");
      assert.equal(task.reminderMessage, "该去看牙医啦");
      assert.deepEqual(task.reminderPlan?.stages.map((s) => s.role), ["main"]);
      assert.equal(task.reminderPlan?.shape, "point");
      assert.equal(task.reminderShape, "point");
      assert.equal(task.preReminders, undefined, "旧提前段字段剥离");
      assert.equal(task.remindBeforeMinutes, undefined, "旧提前分钟数剥离");
      assert.equal(task.reminderPolicy, undefined, "旧策略标记剥离");
      assert.equal(task.firedStageIds, undefined);
    }

    // 剥离后只剩主提醒：到点前不会再触发任何预告
    const fired: Array<{ message: string; stageId?: string }> = [];
    service.setReminderHandler(async (_task, message, options) => {
      fired.push({ message, stageId: options?.stageId });
    });
    await service.runSchedulerTick();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(fired.length, 0);
  });
});

test("改期自动平移：偏移不变、已发记录清零；改主文案同步 main.message", async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, "schedule-tasks.json");
    const now = new Date("2026-12-24T00:00:00.000Z");
    const service = new ScheduleTaskService({ persistPath: file, now: () => now });
    await service.load();
    const task = await service.createTask({
      sessionId: "s-shift",
      description: "去协和医院看牙",
      reminderMessage: "该去看牙医啦",
      kind: "reminder",
      recurrence: "none",
      timezone: "Asia/Shanghai",
      runAt: "2099-02-01T02:00:00.000Z",
      reminderShape: "event",
      advanceReminders: [
        { offsetMinutes: 780, stage: "night_before", label: "睡前备忘", message: "明早看牙。" },
        { offsetMinutes: 60, stage: "depart", label: "该出门了", message: "该出门了。" },
      ],
    });
    await service.updateTask(task.taskId, {
      runAt: "2099-03-01T07:00:00.000Z",
      reminderMessage: "该去看牙医了，别忘带卡",
    });
    const moved = service.getTask(task.taskId);
    assert.equal(moved?.nextRunAt, "2099-03-01T07:00:00.000Z");
    assert.deepEqual(
      moved?.reminderPlan?.stages.map((s) => [s.stageId, s.offsetMinutes]),
      [
        ["main", 0],
        ["night_before-780", 780],
        ["depart-60", 60],
      ],
      "改期不重算提前段，保持相对偏移自动平移",
    );
    assert.equal(moved?.reminderPlan?.stages[0]!.message, "该去看牙医了，别忘带卡");
    assert.equal(moved?.firedStageIds, undefined, "改期后已发记录清零，新周期可再次推送");
  });
});