import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ScheduleTaskService, type ScheduleTaskChangeAction } from "../src/services/schedule-task-service.js";

async function withTempScheduleFile<T>(fn: (service: ScheduleTaskService, filePath: string) => Promise<T>) {
  const dir = await mkdtemp(join(tmpdir(), "schedule-task-service-"));
  const prev = process.env.SCHEDULE_TASKS_FILE;
  const filePath = join(dir, "schedule-tasks.json");
  process.env.SCHEDULE_TASKS_FILE = filePath;
  try {
    const service = new ScheduleTaskService();
    return await fn(service, filePath);
  } finally {
    if (prev == null) {
      delete process.env.SCHEDULE_TASKS_FILE;
    } else {
      process.env.SCHEDULE_TASKS_FILE = prev;
    }
    await rm(dir, { recursive: true, force: true });
  }
}

test("preserves absolute runAt values that already include timezone info", async () => {
  await withTempScheduleFile(async (service) => {
    const runAt = new Date(Date.now() + 10 * 60_000).toISOString();
    const task = await service.createTask({
      sessionId: "session-1",
      title: "absolute time reminder",
      description: "absolute time reminder",
      kind: "reminder",
      runAt,
      recurrence: "none",
      timezone: "Asia/Shanghai",
      reminderMessage: "absolute time reminder",
    });

    assert.equal(task.runAt, runAt);
    assert.equal(task.nextRunAt, runAt);
  });
});

test("parses local naive runAt in the provided timezone without shifting earlier", async () => {
  await withTempScheduleFile(async (service) => {
    const task = await service.createTask({
      sessionId: "session-local",
      title: "local reminder",
      description: "local reminder",
      kind: "reminder",
      runAt: "2099-01-01T08:30:00",
      recurrence: "none",
      timezone: "Asia/Shanghai",
      reminderMessage: "local reminder",
    });

    assert.equal(task.runAt, "2099-01-01T00:30:00.000Z");
  });
});

test("creates cron task and computes next run", async () => {
  await withTempScheduleFile(async (service) => {
    const task = await service.createTask({
      sessionId: "session-cron",
      title: "cron reminder",
      description: "cron reminder",
      kind: "reminder",
      recurrence: "cron",
      cronExpression: "*/5 * * * *",
      timezone: "Asia/Shanghai",
      reminderMessage: "cron reminder",
    });

    assert.equal(task.recurrence, "cron");
    assert.equal(task.cronExpression, "*/5 * * * *");
    assert.ok(task.nextRunAt);
  });
});

test("triggers webhook task by token", async () => {  await withTempScheduleFile(async (service) => {
    let fired = 0;
    service.setReminderHandler(async () => {
      fired += 1;
    });
    const task = await service.createTask({
      sessionId: "session-webhook",
      title: "webhook reminder",
      description: "webhook reminder",
      kind: "reminder",
      runAt: "2099-01-01T08:30:00",
      recurrence: "none",
      timezone: "Asia/Shanghai",
      webhookToken: "hook-1",
      reminderMessage: "webhook reminder",
    });

    const triggered = await service.triggerByWebhookToken("hook-1");
    assert.equal(triggered.taskId, task.taskId);
    assert.equal(fired, 1);
  });
});

test("重复提醒触发时，handler 拿到的是本次触发时刻而不是推进后的下一次", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-fired-at-"));
  try {
    let now = new Date("2026-12-06T10:00:00.000Z");
    const service = new ScheduleTaskService({
      persistPath: join(dir, "schedule-tasks.json"),
      now: () => now,
    });
    const firedAt: Array<string | null> = [];
    service.setReminderHandler(async (task) => {
      firedAt.push(task.nextRunAt);
    });
    const runAt = "2026-12-06T10:01:00.000Z";
    const task = await service.createTask({
      sessionId: "session-recurring",
      description: "每天喝水",
      shortTitle: "喝水",
      kind: "reminder",
      runAt,
      recurrence: "daily",
      timezone: "Asia/Shanghai",
    });

    now = new Date("2026-12-06T10:02:00.000Z");
    await service.runSchedulerTick();
    // tick 内部是 void executeTask（不阻塞扫描循环），等 handler 落地
    for (let i = 0; i < 50 && firedAt.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    assert.equal(firedAt.length, 1);
    // 投递链的 firedAt / 稳定 messageId 必须锚在 10-06 这一跳，而不是 10-07
    assert.equal(firedAt[0], runAt);
    const advanced = service.getTask(task.taskId);
    assert.notEqual(advanced?.nextRunAt, runAt, "任务库仍要推进到下一次");
    assert.equal(advanced?.nextRunAt, "2026-12-07T10:01:00.000Z");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("emits task change events for create update and delete", async () => {
  await withTempScheduleFile(async (service) => {
    const actions: ScheduleTaskChangeAction[] = [];
    service.setTaskChangeHandler(async (action) => {
      actions.push(action);
    });

    const task = await service.createTask({
      sessionId: "session-2",
      title: "change handler reminder",
      description: "change handler reminder",
      kind: "reminder",
      runAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      recurrence: "none",
      timezone: "Asia/Shanghai",
      reminderMessage: "change handler reminder",
    });

    await service.updateTask(task.taskId, { title: "updated title" });
    await service.deleteTask(task.taskId);

    assert.deepEqual(actions, ["created", "updated", "deleted"]);
  });
});

/** 2026-10-21 文案契约闸：模型直填的回声文案（原句/半截原句）落库前置空。
 * 2026-11-25 定调：文案只由模型写，闸口不再用模板重新包装（「该吃饭啦」类）。 */
test("normalizes echoed reminder copy at the write gate", async () => {
  await withTempScheduleFile(async (service) => {
    const task = await service.createTask({
      sessionId: "session-echo",
      description: "一分钟后的11点03分提醒我吃饭",
      kind: "reminder",
      runAt: "2099-01-01T11:03:00",
      recurrence: "none",
      timezone: "Asia/Shanghai",
      shortTitle: "的11点03分提醒我吃饭",
      reminderMessage: "的11点03分提醒我吃饭",
    });
    // 2026-12-05 用户定调：文案不做任何兜底——回声字段直接置空，
    // 不再从 description 里抽一个事项词补 shortTitle。
    assert.equal(task.shortTitle, undefined);
    // 回声置空：等模型写文案/到点组稿，程序不造口吻
    assert.equal(task.reminderMessage, undefined);

    // 干净的裸事项词不是回声：原样放行（闸口只拦回声，不做风格改写）
    const bare = await service.createTask({
      sessionId: "session-bare",
      description: "明天早上9点提醒我开会",
      kind: "reminder",
      runAt: "2099-01-01T09:00:00",
      recurrence: "none",
      timezone: "Asia/Shanghai",
      reminderMessage: "开会",
    });
    assert.equal(bare.reminderMessage, "开会");
  });
});

test("placeholder copy (undefined/null/NaN) is treated as missing at the write gate", async () => {
  await withTempScheduleFile(async (service) => {
    const task = await service.createTask({
      sessionId: "session-placeholder",
      description: "明天早上九点提醒我开会",
      kind: "reminder",
      title: "undefined",
      runAt: "2099-01-01T09:00:00",
      recurrence: "none",
      timezone: "Asia/Shanghai",
      shortTitle: "null",
      reminderMessage: "NaN",
    });
    // 占位词是真值，会绕过展示端所有 || 回退链（"undefined" 原样显示给用户），
    // 必须在落库闸口按缺失处理。
    assert.equal(task.title, undefined);
    assert.equal(task.shortTitle, undefined);
    assert.equal(task.reminderMessage, undefined);
  });
});

test("placeholder description is dropped at the write gate", async () => {
  await withTempScheduleFile(async (service) => {
    const task = await service.createTask({
      sessionId: "session-placeholder-description",
      description: "undefined",
      kind: "reminder",
      runAt: "2099-01-02T09:00:00",
      recurrence: "none",
      timezone: "Asia/Shanghai",
    });
    assert.equal(task.description, "");
  });
});

test("legacy placeholder copy in persisted tasks is sanitized on load and written back", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-task-legacy-"));
  const prev = process.env.SCHEDULE_TASKS_FILE;
  const filePath = join(dir, "schedule-tasks.json");
  process.env.SCHEDULE_TASKS_FILE = filePath;
  try {
    await writeFile(
      filePath,
      JSON.stringify({
        tasks: [
          {
            taskId: "legacy-placeholder",
            sessionId: "session-legacy",
            title: "undefined",
            shortTitle: "null",
            description: "NaN",
            reminderMessage: "undefined",
            kind: "reminder",
            recurrence: "none",
            timezone: "Asia/Shanghai",
            runAt: "2099-01-01T09:00:00.000Z",
            nextRunAt: "2099-01-01T09:00:00.000Z",
          },
        ],
        runs: [],
      }),
      "utf8",
    );
    const service = new ScheduleTaskService();
    await service.load();
    const task = service.getTask("legacy-placeholder");
    assert.ok(task);
    assert.equal(task.title, undefined);
    assert.equal(task.shortTitle, undefined);
    assert.equal(task.description, "");
    assert.equal(task.reminderMessage, undefined);

    const persisted = JSON.parse(await readFile(filePath, "utf8"));
    assert.equal("title" in persisted.tasks[0], false);
    assert.equal(persisted.tasks[0].description, "");
  } finally {
    if (prev == null) delete process.env.SCHEDULE_TASKS_FILE;
    else process.env.SCHEDULE_TASKS_FILE = prev;
    await rm(dir, { recursive: true, force: true });
  }
});

test("keeps clean friendly copy and non-manual source copy untouched", async () => {
  await withTempScheduleFile(async (service) => {
    const task = await service.createTask({
      sessionId: "session-clean",
      description: "记得提醒我3点吃药",
      kind: "reminder",
      runAt: "2099-01-01T15:00:00",
      recurrence: "none",
      timezone: "Asia/Shanghai",
      shortTitle: "吃药",
      reminderMessage: "该吃药啦",
    });
    assert.equal(task.shortTitle, "吃药");
    assert.equal(task.reminderMessage, "该吃药啦");

    // 承诺/ics 等非手动来源有各自的确定性文案生成器，闸口不得改写
    const commitmentMessage = "承诺到期：Agent 承诺于2026年10月23日下午3点提醒用户交周报";
    const commitment = await service.createTask({
      sessionId: "session-commitment",
      description: "交周报",
      kind: "reminder",
      runAt: "2099-01-01T15:00:00",
      recurrence: "none",
      timezone: "Asia/Shanghai",
      reminderMessage: commitmentMessage,
      source: "commitment",
    });
    assert.equal(commitment.reminderMessage, commitmentMessage);
  });
});

/**
 * 2026-11-16 根修配套：过期提醒不进上下文，但必须可查。
 * listTasksBySession 的 from 传过去时间时，已完成的单次提醒要能被查出来
 * （calendar action=list_tasks 的历史视图依赖它）。
 */
test("history query: completed reminders are returned when from is in the past", async () => {
  await withTempScheduleFile(async (service, filePath) => {
    const firedAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    await writeFile(
      filePath,
      JSON.stringify({
        tasks: [
          {
            taskId: "task-history-1",
            sessionId: "session-1",
            title: "逛早市",
            description: "明早八点逛早市",
            kind: "reminder",
            category: "itinerary",
            recurrence: "none",
            timezone: "Asia/Shanghai",
            runAt: firedAt,
            nextRunAt: null,
            status: "completed",
            reminderMessage: "该逛早市啦",
            createdAt: firedAt,
            updatedAt: firedAt,
            lastRunAt: firedAt,
          },
        ],
        runs: [],
      }),
      "utf-8",
    );
    const reloaded = new ScheduleTaskService();
    await reloaded.load();

    // 默认 from=now：已过期项不出现（上下文注入侧同样拿不到它）
    assert.equal(reloaded.listTasksBySession("session-1").length, 0);
    // from 回拨到过去：历史视图能查到，且 lastRunAt 标明已执行
    const history = reloaded.listTasksBySession("session-1", {
      from: new Date(Date.now() - 24 * 60 * 60_000).toISOString(),
    });
    assert.equal(history.length, 1);
    assert.equal(history[0].status, "completed");
    assert.equal(history[0].lastRunAt, firedAt);
  });
});

/**
 * 2026-11-24 修：手机端日程表要「设置提醒的那一刻就把未来每一次都渲染出来」。
 * 旧实现每个任务只给 nextRunAt 一条——每天重复的「去游泳」得等到前一天才冒出来。
 */
test("listTaskViewsBySession expands every occurrence in window (cron except Monday + daily)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-views-"));
  // 冻结时钟：本地（Asia/Shanghai）2026-05-20 04:00
  const frozen = new Date("2026-05-19T20:00:00.000Z");
  const service = new ScheduleTaskService({
    now: () => frozen,
    persistPath: join(dir, "schedule-tasks.json"),
  });
  try {
    await service.createTask({
      sessionId: "s-views",
      description: "去游泳",
      shortTitle: "去游泳",
      kind: "reminder",
      reminderMessage: "该去游泳啦",
      recurrence: "cron",
      cronExpression: "0 7 * * 2-7",
      timezone: "Asia/Shanghai",
      source: "manual",
    });
    await service.createTask({
      sessionId: "s-views",
      description: "起床闹钟",
      shortTitle: "起床闹钟",
      kind: "reminder",
      reminderMessage: "该起床啦",
      recurrence: "daily",
      runAt: "2026-05-20T07:00:00",
      timezone: "Asia/Shanghai",
      source: "manual",
    });

    const from = new Date("2026-05-19T16:00:00.000Z"); // 本地 5/20 00:00
    const to = new Date(from.getTime() + 30 * 86_400_000);
    const views = service.listTaskViewsBySession("s-views", {
      from: from.toISOString(),
      to: to.toISOString(),
    });
    assert.equal(views.length, 2);

    const swim = views.find((v) => v.description === "去游泳");
    assert.ok(swim);
    // 30 天去掉 4 个周一（5/25、6/1、6/8、6/15）
    assert.equal(swim.occurrences.length, 26);
    assert.equal(swim.occurrences[0], "2026-05-19T23:00:00.000Z");
    const weekdayFmt = new Intl.DateTimeFormat("en-US", {
      timeZone: "Asia/Shanghai",
      weekday: "short",
    });
    assert.equal(
      swim.occurrences.some((iso) => weekdayFmt.format(new Date(iso)) === "Mon"),
      false,
    );
    // 派生字段绝不写回任务本体（否则 persist 会把 occurrences 落盘）
    assert.equal("occurrences" in (service.getTask(swim.taskId) as object), false);

    const daily = views.find((v) => v.description === "起床闹钟");
    assert.ok(daily);
    assert.equal(daily.occurrences.length, 30);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * 2026-12-11 定调：重复提醒与一次性提醒同口径——窗口内的实例全部返回（含已经过去
 * 的那一跳），已经响过的用 firedOccurrences 标出，客户端据此划线而不是把卡片删掉。
 */
test("listTaskViewsBySession 保留已经过去的实例，并用 firedOccurrences 标出已响", async () => {
  const dir = await mkdtemp(join(tmpdir(), "schedule-views-fired-"));
  // 可推进的时钟：本地 2026-05-20 06:00 建钟、07:01 触发
  let nowMs = new Date("2026-05-19T22:00:00.000Z").getTime();
  const service = new ScheduleTaskService({
    now: () => new Date(nowMs),
    persistPath: join(dir, "schedule-tasks.json"),
  });
  try {
    const task = await service.createTask({
      sessionId: "s-fired",
      description: "去游泳",
      shortTitle: "去游泳",
      kind: "reminder",
      reminderMessage: "该去游泳啦",
      runAt: "2026-05-20T07:00:00",
      recurrence: "daily",
      timezone: "Asia/Shanghai",
      source: "manual",
    });
    assert.equal(task.nextRunAt, "2026-05-19T23:00:00.000Z");

    nowMs = new Date("2026-05-19T23:01:00.000Z").getTime();
    await service.triggerNow(task.taskId);

    const from = new Date("2026-05-19T16:00:00.000Z"); // 本地 5/20 00:00
    const to = new Date(from.getTime() + 3 * 86_400_000);
    const view = service.listTaskViewsBySession("s-fired", {
      from: from.toISOString(),
      to: to.toISOString(),
    })[0]!;
    // 今天已经响过的那一跳仍在窗口里（不因时间过去被删）
    assert.equal(view.occurrences.includes("2026-05-19T23:00:00.000Z"), true);
    assert.deepEqual(view.firedOccurrences, ["2026-05-19T23:00:00.000Z"]);
    // 之后那一跳还没响，不能标成已完成
    assert.equal(view.firedOccurrences.includes("2026-05-20T23:00:00.000Z"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("updateTask 写入占位词不覆盖原展示文案", async () => {
  await withTempScheduleFile(async (service) => {
    const task = await service.createTask({
      sessionId: "session-placeholder",
      title: "牙医复诊",
      description: "牙医复诊",
      kind: "reminder",
      runAt: "2099-01-01T08:30:00",
      recurrence: "none",
      timezone: "Asia/Shanghai",
      reminderMessage: "牙医复诊",
    });
    const updated = await service.updateTask(task.taskId, {
      title: "undefined",
      shortTitle: "null",
      description: "undefined",
      reminderMessage: "NaN",
    });
    assert.equal(updated.title, "牙医复诊");
    assert.equal(updated.shortTitle, undefined);
    assert.equal(updated.description, "牙医复诊");
    assert.equal(updated.reminderMessage, "牙医复诊");
  });
});
