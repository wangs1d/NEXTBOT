/**
 * 提醒计划回执契约（2026-12-24 架构改造）：
 *  - 手动/纯时刻提醒默认只有主段（point），服务端不再自动加提前段；
 *  - 是否提前提醒由 Agent 决策并随 create 的 advanceReminders 显式提交；
 *  - 回执把 reminderPlan（分段/文案/触发时刻）回传给 Agent 供其确认，
 *    同时只暴露性质枚举 advanceReminderKinds（机器枚举，不是成句台词）；
 *  - 纯时刻提醒只触发一次，trivia 不自动生成提前段。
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

const ctx: ToolContext = { sessionId: "tool-session", userId: "tool-user" };

async function withService<T>(fn: (registry: ToolRegistry, tasks: ScheduleTaskService) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "reminder-plan-contract-"));
  const prev = process.env.SCHEDULE_TASKS_FILE;
  process.env.SCHEDULE_TASKS_FILE = join(dir, "schedule-tasks.json");
  try {
    const tasks = new ScheduleTaskService();
    const registry = new ToolRegistry();
    const intents = new ScheduleIntentService(null);
    registerCalendarTools(registry, tasks, intents);
    return await fn(registry, tasks);
  } finally {
    if (prev == null) delete process.env.SCHEDULE_TASKS_FILE;
    else process.env.SCHEDULE_TASKS_FILE = prev;
    await rm(dir, { recursive: true, force: true });
  }
}

test("纯时刻提醒（看牙/睡觉）不传 advanceReminders：只生成主段，到点只响一次", async () => {
  await withService(async (registry, tasks) => {
    const reply = await registry.execute(
      "calendar",
      {
        action: "create",
        text: "明天 10:00 提醒我看牙医",
        timezone: "Asia/Shanghai",
      },
      ctx,
    );
    assert.equal(reply.ok, true);
    const result = reply.result as Record<string, unknown>;
    assert.equal(result.matched, true);
    assert.equal(result.reminderShape, "point");
    assert.equal(result.hasAdvanceReminder, false, "纯时刻提醒不得自动带提前段");
    const plan = result.reminderPlan as { shape: string; decidedBy: string; stages: Array<Record<string, unknown>> };
    assert.equal(plan.shape, "point");
    assert.equal(plan.decidedBy, "agent");
    assert.deepEqual(
      plan.stages.map((s) => s.role),
      ["main"],
    );
    const task = tasks.getTask(String(result.taskId));
    assert.deepEqual(task?.reminderPlan?.stages.map((s) => s.role), ["main"]);
    assert.equal(task?.preReminders, undefined);
  });
});

test("Agent 显式传 advanceReminders：回执回传计划摘要供确认，枚举仅机器值", async () => {
  await withService(async (registry) => {
    const reply = await registry.execute(
      "calendar",
      {
        action: "create",
        text: "后天 10:00 提醒我看牙医",
        timezone: "Asia/Shanghai",
        reminderShape: "event",
        advanceReminders: [
          { offsetMinutes: 780, stage: "night_before", label: "睡前备忘", message: "明早十点看牙，记得带就诊卡。" },
          { offsetMinutes: 60, stage: "depart", label: "该出门了", message: "该出门去看牙了。" },
        ],
      },
      ctx,
    );
    assert.equal(reply.ok, true);
    const result = reply.result as Record<string, unknown>;
    assert.equal(result.reminderShape, "event");
    assert.equal(result.hasAdvanceReminder, true);
    const plan = result.reminderPlan as { shape: string; decidedBy: string; stages: Array<Record<string, unknown>> };
    assert.equal(plan.shape, "event");
    assert.equal(plan.decidedBy, "agent");
    assert.deepEqual(
      plan.stages.map((s) => s.stageId),
      ["main", "night_before-780", "depart-60"],
    );
    assert.equal(plan.stages[1]!.message, "明早十点看牙，记得带就诊卡。");
    assert.equal(result.advanceHint, undefined, "成句台词不得下发");
    assert.deepEqual(
      [...((result.advanceReminderKinds as string[]) ?? [])].sort(),
      ["departure", "evening_before"],
    );
    const kinds = result.advanceReminderKinds as string[];
    for (const k of kinds) {
      assert.match(k, /^[a-z_]+$/, "只能是机器枚举，不能是给人念的句子");
    }
  });
});

test("trivia 琐事提醒不做提前提醒：hasAdvanceReminder 不为 true", async () => {
  await withService(async (registry) => {
    const reply = await registry.execute(
      "calendar",
      {
        action: "create",
        text: "明天 14:00 提醒我喝水",
        category: "trivia",
        timezone: "Asia/Shanghai",
      },
      ctx,
    );
    assert.equal(reply.ok, true);
    const result = reply.result as Record<string, unknown>;
    assert.notEqual(result.hasAdvanceReminder, true);
    assert.equal(result.reminderShape, "point");
  });
});

test("回执的时间是口语说法，不是 11/6 11:00（2026-11-05 活人感）", async () => {
  await withService(async (registry) => {
    const reply = await registry.execute(
      "calendar",
      {
        action: "create",
        text: "明天 10:00 提醒我看牙医",
        timezone: "Asia/Shanghai",
      },
      ctx,
    );
    const result = reply.result as Record<string, unknown>;
    assert.equal(result.nextRunAtLocal, undefined, "nextRunAtLocal 不得再进模型可见回执");
    assert.equal(typeof result.whenSpoken, "string");
    assert.equal(result.whenSpoken, "明天上午十点");
    assert.ok(!String(result.whenSpoken).includes(":"));
    assert.ok(!String(result.whenSpoken).includes("/"));
  });
});

test("plan_reminder 顾问：只读给建议，不落库", async () => {
  await withService(async (registry, tasks) => {
    const reply = await registry.execute(
      "calendar",
      {
        action: "plan_reminder",
        runAt: "2099-02-01T02:00:00.000Z",
        description: "去协和医院看牙医",
        location: "协和医院",
        timezone: "Asia/Shanghai",
      },
      ctx,
    );
    assert.equal(reply.ok, true);
    const result = reply.result as Record<string, unknown>;
    assert.equal(result.shapeHint, "event");
    const stages = result.stages as Array<Record<string, unknown>>;
    assert.ok(stages.length > 0);
    assert.ok(stages.some((s) => s.stage === "depart"));
    assert.equal(
      tasks.listAllTasks().filter((t) => t.sessionId === "tool-session").length,
      0,
      "顾问不得落库建任务",
    );
  });
});