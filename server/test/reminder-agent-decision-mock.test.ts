/**
 * Mock 测试：提醒的「定点 vs 分级预告」分类完全由 Agent 决定。
 *
 * 模拟两条真实 Agent 工具调用路径：
 *  A. 用户：「提醒我 2 点钟吃个药」
 *     Agent 判定为纯时刻提醒 → 不调用 plan_reminder、不传 advanceReminders
 *     → 服务端只生成 reminderPlan.main，到点只触发一次。
 *  B. 用户：「明天 8:45 去协和医院看牙」
 *     Agent 先调用 plan_reminder 拿顾问建议，再由 Agent 决定保留 night_before / depart
 *     两段并一次写全文案 → reminderPlan 带 main + 两段 advance，按三个时刻各触发一次。
 *  C. 反证：内容像事件（协和医院看牙），但 Agent 不传 advanceReminders
 *     → 服务端不会根据描述/地点自动补提前段，仍然是 point/main。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ScheduleIntentService } from "../src/services/schedule-intent-service.js";
import { ScheduleTaskService } from "../src/services/schedule-task-service.js";
import { registerCalendarTools } from "../src/tools/calendar-tools.js";
import { ToolRegistry, type ToolContext } from "../src/tools/tool-registry.js";

type Fired = {
  taskId: string;
  message: string;
  stageId: string;
  preReminder: boolean;
  at: string;
};

async function withHarness(fn: (h: {
  registry: ToolRegistry;
  tasks: ScheduleTaskService;
  delivered: Fired[];
  setNow: (iso: string) => void;
  tickAt: (iso: string) => Promise<void>;
}) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "reminder-agent-decision-mock-"));
  const persistPath = join(dir, "schedule-tasks.json");
  let now = new Date("2099-02-01T05:00:00.000Z"); // 北京时间 13:00
  const tasks = new ScheduleTaskService({ persistPath, now: () => now });
  const registry = new ToolRegistry();
  const intents = new ScheduleIntentService(null);
  registerCalendarTools(registry, tasks, intents);
  const delivered: Fired[] = [];
  tasks.setReminderHandler(async (task, message, options) => {
    delivered.push({
      taskId: task.taskId,
      message,
      stageId: options?.stageId ?? "main",
      preReminder: options?.preReminder === true,
      at: now.toISOString(),
    });
  });
  const tickAt = async (iso: string) => {
    now = new Date(iso);
    await tasks.runSchedulerTick();
    await new Promise((resolve) => setTimeout(resolve, 80));
  };
  try {
    await fn({
      registry,
      tasks,
      delivered,
      setNow: (iso) => {
        now = new Date(iso);
      },
      tickAt,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const ctxA: ToolContext = {
  sessionId: "mock-medicine",
  userId: "mock-user",
  userText: "提醒我2点钟吃个药",
};

const ctxB: ToolContext = {
  sessionId: "mock-dentist",
  userId: "mock-user",
  userText: "明天8:45去协和医院看牙",
};

test("Mock Agent：2点吃药 = point，只到点提醒一次", async () => {
  await withHarness(async ({ registry, tasks, delivered, tickAt }) => {
    // 就算 Agent 多问一句只读顾问，吃药也没有任何出行/候场证据 → 建议为空，按 point 处理
    const adviceReply = await registry.execute(
      "calendar",
      {
        action: "plan_reminder",
        runAt: "2099-02-01T06:00:00.000Z",
        description: "吃药",
        timezone: "Asia/Shanghai",
      },
      ctxA,
    );
    assert.equal(adviceReply.ok, true);
    const advice = adviceReply.result as { shapeHint: string; stages: unknown[] };
    assert.equal(advice.shapeHint, "point");
    assert.deepEqual(advice.stages, []);

    const reply = await registry.execute(
      "calendar",
      {
        action: "create",
        kind: "reminder",
        category: "trivia",
        description: "吃药",
        runAt: "2099-02-01T06:00:00.000Z", // 北京时间 14:00
        timezone: "Asia/Shanghai",
        reminderMessage: "大哥，两点了，该吃药了。",
        // 纯时刻提醒：不传 reminderShape / advanceReminders / remindBeforeMinutes
      },
      ctxA,
    );
    assert.equal(reply.ok, true);
    const result = reply.result as Record<string, unknown>;
    const plan = result.reminderPlan as {
      shape: string;
      decidedBy: string;
      stages: Array<{ stageId: string; role: string; offsetMinutes: number; message: string }>;
    };
    assert.equal(result.reminderShape, "point");
    assert.equal(result.hasAdvanceReminder, false);
    assert.equal(plan.shape, "point");
    assert.equal(plan.decidedBy, "agent");
    assert.deepEqual(plan.stages.map((s) => [s.stageId, s.role, s.offsetMinutes]), [["main", "main", 0]]);
    assert.equal(plan.stages[0]!.message, "大哥，两点了，该吃药了。");

    const taskId = String(result.taskId);
    // 13:59 还没到点：不应有任何提前预告
    await tickAt("2099-02-01T05:59:00.000Z");
    assert.equal(delivered.length, 0);
    // 14:00 到点：只触发 main 一次
    await tickAt("2099-02-01T06:00:00.000Z");
    const mine = delivered.filter((d) => d.taskId === taskId);
    assert.equal(mine.length, 1);
    assert.equal(mine[0]!.stageId, "main");
    assert.equal(mine[0]!.preReminder, false);
    assert.equal(mine[0]!.message, "大哥，两点了，该吃药了。");
    assert.equal(tasks.getTask(taskId)?.reminderPlan?.shape, "point");
  });
});

test("Mock Agent：8:45 看牙 = plan_reminder 建议 + Agent 决定两段预告，三段各触发一次", async () => {
  await withHarness(async ({ registry, delivered, tickAt, setNow }) => {
    setNow("2099-02-01T04:00:00.000Z"); // 北京时间 12:00
    const adviceReply = await registry.execute(
      "calendar",
      {
        action: "plan_reminder",
        runAt: "2099-02-02T00:45:00.000Z", // 北京时间 2099-02-02 08:45
        description: "去协和医院看牙",
        location: "协和医院",
        timezone: "Asia/Shanghai",
      },
      ctxB,
    );
    assert.equal(adviceReply.ok, true);
    const advice = adviceReply.result as {
      shapeHint: string;
      stages: Array<{
        stage: string;
        label: string;
        offsetMinutes: number;
        offsetText: string;
        fireAtLocal: string;
      }>;
    };
    assert.equal(advice.shapeHint, "event");
    const night = advice.stages.find((s) => s.stage === "night_before");
    const depart = advice.stages.find((s) => s.stage === "depart");
    assert.ok(night && depart, `应给出睡前备忘/出发两条建议：${JSON.stringify(advice.stages)}`);
    assert.equal(night!.offsetMinutes, 705);
    assert.equal(night!.offsetText, "11小时45分钟");
    assert.equal(depart!.offsetMinutes, 60);
    assert.equal(depart!.offsetText, "1小时");

    // Mock Agent 采纳两段建议，并基于建议里的 offsetText 自己写全文案
    const createReply = await registry.execute(
      "calendar",
      {
        action: "create",
        kind: "reminder",
        category: "itinerary",
        description: "去协和医院看牙",
        location: "协和医院",
        runAt: "2099-02-02T00:45:00.000Z",
        timezone: "Asia/Shanghai",
        reminderShape: "event",
        reminderMessage: "大哥，八点四十五了，该去协和医院看牙了，别忘带就诊卡。",
        advanceReminders: [
          {
            offsetMinutes: night!.offsetMinutes,
            stage: "night_before",
            label: night!.label,
            message: `明早八点四十五去协和医院看牙，还有${night!.offsetText}，先把就诊卡和医保卡收好，早点睡。`,
          },
          {
            offsetMinutes: depart!.offsetMinutes,
            stage: "depart",
            label: depart!.label,
            message: `还有${depart!.offsetText}就该去协和医院看牙了，路上留足时间，现在准备出门吧。`,
          },
        ],
      },
      ctxB,
    );
    assert.equal(createReply.ok, true);
    const result = createReply.result as Record<string, unknown>;
    const plan = result.reminderPlan as {
      shape: string;
      decidedBy: string;
      stages: Array<{ stageId: string; role: string; offsetMinutes: number }>;
    };
    assert.equal(result.reminderShape, "event");
    assert.equal(result.hasAdvanceReminder, true);
    assert.equal(plan.shape, "event");
    assert.equal(plan.decidedBy, "agent");
    assert.deepEqual(
      plan.stages.map((s) => [s.stageId, s.role, s.offsetMinutes]),
      [
        ["main", "main", 0],
        ["night_before-705", "advance", 705],
        ["depart-60", "advance", 60],
      ],
    );
    const taskId = String(result.taskId);

    // 21:00 前不触发
    await tickAt("2099-02-01T12:59:00.000Z"); // 北京 20:59
    assert.equal(delivered.filter((d) => d.taskId === taskId).length, 0);
    // 21:00 睡前备忘
    await tickAt("2099-02-01T13:00:00.000Z"); // 北京 21:00
    let mine = delivered.filter((d) => d.taskId === taskId);
    assert.equal(mine.length, 1);
    assert.equal(mine[0]!.stageId, "night_before-705");
    assert.equal(mine[0]!.preReminder, true);
    assert.match(mine[0]!.message, /11小时45分钟/);
    // 07:45 该出门了
    await tickAt("2099-02-01T23:45:00.000Z"); // 次日北京 07:45
    mine = delivered.filter((d) => d.taskId === taskId);
    assert.equal(mine.length, 2);
    assert.equal(mine[1]!.stageId, "depart-60");
    assert.equal(mine[1]!.preReminder, true);
    assert.match(mine[1]!.message, /还有1小时/);
    // 08:45 到点主提醒
    await tickAt("2099-02-02T00:45:00.000Z"); // 北京 08:45
    mine = delivered.filter((d) => d.taskId === taskId);
    assert.equal(mine.length, 3);
    assert.equal(mine[2]!.stageId, "main");
    assert.equal(mine[2]!.preReminder, false);
    // 再 tick 不重复
    await tickAt("2099-02-02T01:00:00.000Z");
    assert.equal(delivered.filter((d) => d.taskId === taskId).length, 3);
  });
});

test("反证：像事件的内容只要 Agent 没传 advanceReminders，服务端不自动加预告", async () => {
  await withHarness(async ({ registry }) => {
    const reply = await registry.execute(
      "calendar",
      {
        action: "create",
        kind: "reminder",
        category: "itinerary",
        description: "去协和医院看牙",
        location: "协和医院",
        runAt: "2099-02-02T00:45:00.000Z",
        timezone: "Asia/Shanghai",
        reminderMessage: "大哥，八点四十五了，该去协和医院看牙了。",
        // 模拟 Agent 没有决定任何预告段
      },
      ctxB,
    );
    assert.equal(reply.ok, true);
    const result = reply.result as Record<string, unknown>;
    assert.equal(result.reminderShape, "point");
    assert.equal(result.hasAdvanceReminder, false);
    const plan = result.reminderPlan as { stages: Array<{ role: string }> };
    assert.deepEqual(plan.stages.map((s) => s.role), ["main"]);
  });
});