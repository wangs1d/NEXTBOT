/**
 * 提醒/闹钟生命线验收（2026-11-30）：
 *
 *   1. Agent 用工具删/改已有日程时，设备本地闹钟必须跟着走——创建是双写
 *      （日程任务 + alarm-clock 的 alarm），删除/改期只删一半就是「删了日程，
 *      到点还响」的根因；
 *   2. list_tasks 回执只含本 actor 的任务，卡片时刻按设备时区折算（落库是 UTC
 *      ISO，直接切字符串会早 8 小时，用户只会认为拿到的是假数据）。
 */
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AlarmClockService } from "../src/services/alarm-clock/alarm-clock-service.js";
import { ScheduleConflictService } from "../src/services/schedule-conflict-service.js";
import { ScheduleTaskService } from "../src/services/schedule-task-service.js";
import { buildToolCard } from "../src/services/tool-card-registry.js";
import { decideToolCards } from "../src/render/scenes/tool-cards.scene.js";
import type { TurnEffect } from "../src/render/types.js";
import { registerCalendarTools } from "../src/tools/calendar-tools.js";
import { ToolRegistry, type ToolContext } from "../src/tools/tool-registry.js";

const ACTOR = "lifecycle-user";
const ctx: ToolContext = { sessionId: "lifecycle-session", userId: ACTOR };
/** 固定"现在"：2026-11-30 10:50 +08:00 = 02:50Z */
const NOW_MS = new Date("2026-11-30T02:50:00.000Z").getTime();

function fakeWs() {
  const sent: Array<{ actorId: string; data: string }> = [];
  const registry = {
    trySend(actorId: string, data: string) {
      sent.push({ actorId, data });
      return true;
    },
    trySendToActiveDevice() {
      return false;
    },
  } as never;
  const alarmFrames = () =>
    sent
      .map((m) => {
        try {
          return JSON.parse(m.data) as { type?: string; payload?: { op?: string } };
        } catch {
          return {};
        }
      })
      .filter((f) => f.type === "alarm.sync");
  return { sent, registry, alarmFrames };
}

type Harness = {
  registry: ToolRegistry;
  tasks: ScheduleTaskService;
  alarms: AlarmClockService;
  ws: ReturnType<typeof fakeWs>;
};

async function withHarness(fn: (h: Harness) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "reminder-lifecycle-"));
  let alarms: AlarmClockService | null = null;
  try {
    const tasks = new ScheduleTaskService({
      persistPath: join(dir, "schedule-tasks.json"),
      now: () => new Date(NOW_MS),
    });
    const ws = fakeWs();
    alarms = new AlarmClockService({
      wsRegistry: ws.registry,
      dataDir: dir,
      now: () => NOW_MS,
      log: { info: () => {}, warn: () => {} },
    });
    const registry = new ToolRegistry();
    registerCalendarTools(registry, tasks, null as never, new ScheduleConflictService(tasks), () =>
      alarms,
    );
    await fn({ registry, tasks, alarms, ws });
  } finally {
    alarms?.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

/** 带真闹钟的提醒：alarmIntent=true → 日程 + alarm 双写 */
async function createAlarmReminder(h: Harness, runAt: string, text = "该闹钟喊我啦") {
  const out = await h.registry.execute(
    "calendar",
    { action: "create", description: text, runAt, timezone: "Asia/Shanghai", alarmIntent: true },
    ctx,
  );
  return out.result as Record<string, unknown>;
}

test("创建带闹钟的提醒：双写并把闹钟 id 回填到任务", async () => {
  await withHarness(async (h) => {
    const receipt = await createAlarmReminder(h, "2099-12-01T02:30:00Z");
    assert.equal(receipt.ok, true);
    const taskId = String(receipt.taskId);
    const alarmId = String(receipt.alarmId);
    assert.ok(alarmId, "回执应带 alarmId");

    const task = h.tasks.getTask(taskId);
    assert.equal(task?.linkedAlarmId, alarmId, "闹钟 id 必须落到任务上，删除才有句柄");
    assert.equal(h.alarms.listAlarms(ACTOR, "active").length, 1);
    assert.ok(
      h.ws.alarmFrames().some((f) => f.payload?.op === "upsert"),
      "建钟要下发 alarm.sync(upsert)",
    );
  });
});

test("delete_task：日程与设备闹钟一起删（不再删一半）", async () => {
  await withHarness(async (h) => {
    const receipt = await createAlarmReminder(h, "2099-12-01T02:30:00Z");
    const taskId = String(receipt.taskId);

    const out = await h.registry.execute("calendar", { action: "delete_task", taskId }, ctx);
    const result = out.result as Record<string, unknown>;
    assert.equal(result.ok, true);
    assert.equal(result.canceledAlarms, 1, "必须真的取消一条设备闹钟");

    assert.equal(h.tasks.getTask(taskId), undefined, "日程应已删除");
    assert.equal(h.alarms.listAlarms(ACTOR, "active").length, 0, "闹钟不能留在 active 里继续响");
    const frames = h.ws.alarmFrames();
    assert.ok(frames.some((f) => f.payload?.op === "delete"), "要下发 alarm.sync(delete) 让手机撤掉本地调度");
  });
});

test("delete_task：存量任务没有 linkedAlarmId 时按「文案+时刻」兜底取消", async () => {
  await withHarness(async (h) => {
    // 早期数据：日程建了、闹钟也响了，但任务上没有 linkedAlarmId
    const out = await h.registry.execute(
      "calendar",
      { action: "create", description: "该去游泳啦", runAt: "2099-12-01T03:00:00Z", timezone: "Asia/Shanghai" },
      ctx,
    );
    const taskId = String((out.result as Record<string, unknown>).taskId);
    const task = h.tasks.getTask(taskId)!;
    assert.equal(task.linkedAlarmId, undefined);

    h.alarms.createAlarm({ actorId: ACTOR, label: "该去游泳啦", kind: "alarm", fireAt: task.runAt });
    assert.equal(h.alarms.listAlarms(ACTOR, "active").length, 1);

    const del = await h.registry.execute("calendar", { action: "delete_task", taskId }, ctx);
    const result = del.result as Record<string, unknown>;
    assert.equal(result.ok, true);
    assert.equal(result.canceledAlarms, 1, "没有句柄也要能反查到并撤掉");
    assert.equal(h.alarms.listAlarms(ACTOR, "active").length, 0);
  });
});

test("delete_task：拿错/他人的 taskId 明确失败，不静默返回成功", async () => {
  await withHarness(async (h) => {
    const out = await h.registry.execute(
      "calendar",
      { action: "create", description: "别人的会", runAt: "2099-12-02T01:00:00Z", timezone: "Asia/Shanghai" },
      { sessionId: "someone-else", userId: "someone-else" },
    );
    const taskId = String((out.result as Record<string, unknown>).taskId);

    const del = await h.registry.execute("calendar", { action: "delete_task", taskId }, ctx);
    const result = del.result as Record<string, unknown>;
    assert.equal(result.ok, false);
    assert.match(String(result.error), /不存在|不属于/);
    assert.ok(h.tasks.getTask(taskId), "他人任务不能被删");
  });
});

test("update_task：改期把设备闹钟搬到新时刻（旧的不留、新的响）", async () => {
  await withHarness(async (h) => {
    const receipt = await createAlarmReminder(h, "2099-12-01T02:30:00Z");
    const taskId = String(receipt.taskId);
    const oldAlarmId = String(receipt.alarmId);

    const out = await h.registry.execute(
      "calendar",
      { action: "update_task", taskId, runAt: "2099-12-01T12:00:00Z" },
      ctx,
    );
    const result = out.result as Record<string, unknown>;
    assert.equal(result.ok, true);

    const task = h.tasks.getTask(taskId)!;
    const active = h.alarms.listAlarms(ACTOR, "active");
    assert.equal(active.length, 1, "只能有一条生效的闹钟");
    assert.notEqual(active[0].id, oldAlarmId, "旧闹钟要撤掉，按新时刻重建");
    assert.equal(task.linkedAlarmId, active[0].id, "新闹钟 id 要回填");
    assert.equal(new Date(active[0].fireAt).getTime(), new Date("2099-12-01T12:00:00Z").getTime());
  });
});

test("日程卡时刻按设备时区折算：UTC 02:30 显示 10:30，不再是 02:30", () => {
  const payload = buildToolCard("calendar", {
    action: "list_tasks",
    count: 1,
    tasks: [
      {
        taskId: "t1",
        title: "该闹钟喊我啦",
        nextRunAt: "2026-12-01T02:30:00.000Z",
        runAt: "2026-12-01T02:30:00.000Z",
        timezone: "Asia/Shanghai",
      },
    ],
  });
  assert.ok(payload);
  assert.equal(payload.items[0].text, "12-01 10:30 该闹钟喊我啦");
  assert.equal(payload.cardType, "schedule");
});

test("删除/改期轮不回显「日程安排」列表卡；纯查询轮仍出卡", () => {
  const listEffect: TurnEffect = {
    tool: "calendar",
    status: "ok",
    result: {
      action: "list_tasks",
      count: 1,
      tasks: [{ taskId: "t1", title: "x", nextRunAt: "2026-12-01T02:30:00.000Z", timezone: "Asia/Shanghai" }],
    },
  };
  const deleteEffect: TurnEffect = {
    tool: "calendar",
    status: "ok",
    result: { action: "delete_task", ok: true, taskId: "t1" },
  };

  const deleteTurn = decideToolCards([listEffect, deleteEffect], 0);
  assert.equal(
    deleteTurn.filter((c) => c.kind === "card" && (c.payload as { cardType?: string }).cardType === "schedule")
      .length,
    0,
    "删除轮里那张列表卡是查找副产物，不能回流给用户",
  );

  const queryTurn = decideToolCards([listEffect], 0);
  assert.equal(
    queryTurn.filter((c) => c.kind === "card" && (c.payload as { cardType?: string }).cardType === "schedule")
      .length,
    1,
    "用户明确要看日程时仍要出卡",
  );
});

test("list_tasks 只返回本 actor 的日程（不会拿到别人的'假数据'）", async () => {
  await withHarness(async (h) => {
    await h.registry.execute(
      "calendar",
      { action: "create", description: "我的会", runAt: "2026-12-03T02:00:00Z", timezone: "Asia/Shanghai" },
      ctx,
    );
    await h.registry.execute(
      "calendar",
      { action: "create", description: "别人的会", runAt: "2026-12-03T03:00:00Z", timezone: "Asia/Shanghai" },
      { sessionId: "someone-else", userId: "someone-else" },
    );

    const out = await h.registry.execute("calendar", { action: "list_tasks" }, ctx);
    const result = out.result as Record<string, unknown>;
    const tasks = result.tasks as Array<{ title?: string; reminderMessage?: string }>;
    assert.equal(result.count, 1);
    assert.equal(tasks[0].title ?? tasks[0].reminderMessage, "我的会");
  });
});
