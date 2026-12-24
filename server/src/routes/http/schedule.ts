import { createHash } from "node:crypto";
import type { FastifyInstance } from "fastify";
import {
  isTriviaTask,
  type ScheduleTaskRecord,
} from "../../services/schedule-task-service.js";
import { scheduleHabitLogService } from "../../services/schedule-habit-log-service.js";
import {
  getScheduleHabitStore,
  isPlausibleSleepStartHour,
  isPlausibleWakeHour,
  parseSleepRoutine,
} from "../../services/schedule-habit-store.js";
import { getPresenceFootprintStore } from "../../rhythm/presence-footprint-store.js";
import {
  scheduleTaskCreateBodySchema,
  scheduleTaskListQuerySchema,
  scheduleTaskRunsQuerySchema,
  scheduleTaskUpdateBodySchema,
} from "../../schemas/api.js";
import type { HttpRouteDeps } from "./types.js";
import { requireActor } from "../../http/request-actor.js";
import { requireOwnedSessionKey } from "../../security/session-ownership.js";
import { replyOwnershipError } from "../../http/ownership-reply.js";
import {
  ImportantDateService,
  ImportantDateValidationError,
} from "../../services/important-date-service.js";
import {
  buildScheduleBoard,
  BOARD_IMPORTANT_WINDOW_DAYS,
} from "../../services/schedule-board-service.js";

type TodayScheduleItem = {
  id: string;
  title: string;
  startAt: string;
  notes?: string;
  completed: boolean;
};

function dayRangeFromQuery(fromRaw?: string, toRaw?: string): { from: string; to: string } {
  if (fromRaw && toRaw) {
    return { from: fromRaw, to: toRaw };
  }
  const now = new Date();
  const start = new Date(now);
  start.setHours(0, 0, 0, 0);
  const end = new Date(start);
  end.setDate(end.getDate() + 1);
  end.setMilliseconds(end.getMilliseconds() - 1);
  return { from: start.toISOString(), to: end.toISOString() };
}

function getTaskDisplayTime(task: ScheduleTaskRecord): string {
  if (task.status === "completed") {
    return task.lastRunAt ?? task.runAt;
  }
  return task.nextRunAt ?? task.runAt;
}

function toTodayScheduleItem(task: ScheduleTaskRecord): TodayScheduleItem {
  const title =
    task.shortTitle?.trim() || task.reminderMessage?.trim() || task.title?.trim() || task.description;
  return {
    id: task.taskId,
    title,
    startAt: getTaskDisplayTime(task),
    notes: task.description,
    completed: task.status === "completed",
  };
}

/**
 * 日程 / 习惯 / 作息路由（账号隔离 2026-12-17 收口，2026-12-18 归属校验下沉到 service）。
 *
 * 路由只做两件事：用 `requireActor` 拿周界裁决身份；把 actorId 与载荷里的会话键
 * 交给 service。归属判定（会话键是否属于本人 → 403；taskId / habitId 是否属于本人
 * → 404）在 `ScheduleTaskService` / `ScheduleHabitLogService` 内部完成，路由不再
 * 直接查存储或比对归属。
 */
export function registerScheduleRoutes(app: FastifyInstance, deps: HttpRouteDeps): void {
  const { scheduleTaskService } = deps;

  // 重要日子服务（SQLite 权威库 + 年度提醒联动）：生产由装配层注入唯一实例
  // （与夜间扫描/工具/晚览同一实例，同进程串行队列共享）；测试未注入时才按需兜底构造。
  let importantDateServiceRef: ImportantDateService | null = deps.importantDateService ?? null;
  const importantDateService = (): ImportantDateService => {
    if (!importantDateServiceRef) {
      importantDateServiceRef = new ImportantDateService({
        scheduleTaskService,
      });
    }
    return importantDateServiceRef;
  };

  app.get("/schedule", async () => ({
    domain: "schedule",
    tasksPath: "/schedule/tasks",
    runsPath: "/schedule/runs",
    boardPath: "/schedule/board",
    importantDatesPath: "/schedule/important-dates",
  }));

  // 日程页看板（2026-12-24）：服务端统一聚合四张卡片，客户端只渲染。
  // 返回体同时带窗口内任务视图（tasks，已排除重要日子物化的年度提醒），兼容旧端渲染 hero。
  app.get("/schedule/board", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const parsed = scheduleTaskListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: parsed.error.flatten() });
    }
    const { sessionId, from, to } = parsed.data;
    const tzRaw = (request.query as Record<string, unknown> | undefined)?.timezone;
    const timezone = typeof tzRaw === "string" && tzRaw.trim() ? tzRaw.trim() : undefined;
    try {
      const tasks = scheduleTaskService
        .listTaskViewsForActor(actorId, sessionId, { from, to })
        .filter((t) => t.source !== "important_date");
      const tentative = scheduleTaskService.listTentativeTasksForActor(actorId, sessionId);
      const importantDays = importantDateService().upcoming(actorId, {
        now: new Date(),
        windowDays: BOARD_IMPORTANT_WINDOW_DAYS,
        max: 10,
      });
      const board = buildScheduleBoard({
        tasks,
        tentativeTasks: tentative,
        importantDays,
        timezone,
      });
      // ETag 只覆盖数据本身：generatedAt 是每次请求的生成时刻，不参与哈希，
      // 否则同一份数据每次 ETag 都变、304 永远不命中（304 时客户端保留旧 generatedAt 无碍）。
      const etag = `"${createHash("sha1")
        .update(JSON.stringify({ ok: true, tasks, board: { ...board, generatedAt: "" } }))
        .digest("hex")}"`;
      reply.header("ETag", etag);
      const inm = String(request.headers["if-none-match"] ?? "").trim();
      if (inm && inm.split(",").some((v) => v.trim() === etag || v.trim() === "*")) {
        return reply.code(304).send();
      }
      const payload = JSON.stringify({ ok: true, tasks, board });
      return reply.type("application/json; charset=utf-8").send(payload);
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      throw e;
    }
  });

  // 重要日子读写接口（显式工具同源；管理页/测试直连用）
  app.get("/schedule/important-dates", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const svc = importantDateService();
    const daysRaw = Number((request.query as Record<string, unknown> | undefined)?.windowDays);
    const windowDays = Number.isFinite(daysRaw) && daysRaw > 0 ? Math.min(Math.round(daysRaw), 365) : BOARD_IMPORTANT_WINDOW_DAYS;
    const nowRaw = String((request.query as Record<string, unknown> | undefined)?.now ?? "").trim();
    const now = nowRaw && Number.isFinite(Date.parse(nowRaw)) ? new Date(nowRaw) : undefined;
    return {
      ok: true,
      items: svc.list(actorId),
      upcoming: svc.upcoming(actorId, { ...(now ? { now } : {}), windowDays, max: 10 }),
    };
  });

  app.post("/schedule/important-dates", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    try {
      const result = await importantDateService().upsert(actorId, {
        name: String(body.name ?? ""),
        ...(body.type === "birthday" || body.type === "anniversary" || body.type === "custom"
          ? { type: body.type }
          : {}),
        date: String(body.date ?? ""),
        ...(body.calendar === "lunar" || body.calendar === "solar" ? { calendar: body.calendar } : {}),
        ...(Number.isInteger(Number(body.sinceYear)) && Number(body.sinceYear) >= 1900
          ? { sinceYear: Number(body.sinceYear) }
          : {}),
        ...(typeof body.timezone === "string" && body.timezone.trim() ? { timezone: body.timezone.trim() } : {}),
        ...(typeof body.relationship === "string" ? { relationship: body.relationship } : {}),
        ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
        ...(typeof body.remindEnabled === "boolean" ? { remindEnabled: body.remindEnabled } : {}),
        ...(Array.isArray(body.advanceMinutes) ? { advanceMinutes: body.advanceMinutes as number[] } : {}),
        source: "manual",
      });
      return { ok: true, ...result };
    } catch (e) {
      if (e instanceof ImportantDateValidationError) {
        return reply.code(400).send({ ok: false, error: e.message });
      }
      throw e;
    }
  });

  // 记录侧提醒开关（单一主控）：关=撤销物化的年度提醒，开=重建
  app.patch<{ Params: { id: string } }>("/schedule/important-dates/:id", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const body = (request.body ?? {}) as Record<string, unknown>;
    if (typeof body.remindEnabled !== "boolean") {
      return reply.code(400).send({ ok: false, error: "remindEnabled(boolean) required" });
    }
    const updated = await importantDateService().setRemindEnabled(actorId, request.params.id, body.remindEnabled);
    if (!updated) return reply.code(404).send({ ok: false, error: "important date not found" });
    return { ok: true, record: updated };
  });

  app.delete<{ Params: { id: string } }>("/schedule/important-dates/:id", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const removed = await importantDateService().remove(actorId, request.params.id);
    if (!removed) return reply.code(404).send({ ok: false, error: "important date not found" });
    return { ok: true };
  });

  app.get("/schedule/tasks", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const parsed = scheduleTaskListQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: parsed.error.flatten() });
    }
    const { sessionId, from, to } = parsed.data;
    try {
      // occurrences：窗口内每一次触发时刻（2026-11-24）。客户端据此在设置提醒的当下
      // 就把重复提醒的每一天都渲染出来，而不是只画 nextRunAt 那一条。
      const tasks = scheduleTaskService.listTaskViewsForActor(actorId, sessionId, { from, to });
      return { ok: true, tasks };
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      throw e;
    }
  });

  app.post("/schedule/tasks", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const parsed = scheduleTaskCreateBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: parsed.error.flatten() });
    }
    try {
      const task = await scheduleTaskService.createTaskForActor(actorId, parsed.data);
      return { ok: true, task };
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      const message = e instanceof Error ? e.message : String(e);
      return reply.code(400).send({ ok: false, message });
    }
  });

  app.patch<{ Params: { taskId: string } }>("/schedule/tasks/:taskId", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const parsed = scheduleTaskUpdateBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: parsed.error.flatten() });
    }
    try {
      const task = await scheduleTaskService.updateTaskForActor(actorId, request.params.taskId, parsed.data);
      return { ok: true, task };
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      const message = e instanceof Error ? e.message : String(e);
      return reply.code(400).send({ ok: false, message });
    }
  });

  app.delete<{ Params: { taskId: string } }>("/schedule/tasks/:taskId", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    try {
      await scheduleTaskService.deleteTaskForActor(actorId, request.params.taskId);
      return { ok: true };
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      const message = e instanceof Error ? e.message : String(e);
      return reply.code(400).send({ ok: false, message });
    }
  });

  // ── 实例层：跳过某一次 / 单次改期（2026-11-25）──────────────────────
  // 「这周三不去」不该删整条提醒；这里只动一个实例，规则与其余天数不变。
  app.post<{ Params: { taskId: string } }>(
    "/schedule/tasks/:taskId/occurrences/skip",
    async (request, reply) => {
      const actorId = requireActor(request, reply);
      if (!actorId) return;
      const at = String((request.body as { at?: unknown } | undefined)?.at ?? "").trim();
      if (!at) return reply.code(400).send({ ok: false, error: "at required" });
      try {
        const task = await scheduleTaskService.skipOccurrenceForActor(actorId, request.params.taskId, at);
        return { ok: true, task };
      } catch (e) {
        if (replyOwnershipError(reply, e)) return;
        return reply.code(400).send({ ok: false, message: e instanceof Error ? e.message : String(e) });
      }
    },
  );

  app.post<{ Params: { taskId: string } }>(
    "/schedule/tasks/:taskId/occurrences/reschedule",
    async (request, reply) => {
      const actorId = requireActor(request, reply);
      if (!actorId) return;
      const body = (request.body ?? {}) as { originalAt?: unknown; at?: unknown };
      const originalAt = String(body.originalAt ?? "").trim();
      const at = String(body.at ?? "").trim();
      if (!originalAt || !at) {
        return reply.code(400).send({ ok: false, error: "originalAt and at required" });
      }
      try {
        const task = await scheduleTaskService.rescheduleOccurrenceForActor(
          actorId,
          request.params.taskId,
          originalAt,
          at,
        );
        return { ok: true, task };
      } catch (e) {
        if (replyOwnershipError(reply, e)) return;
        return reply.code(400).send({ ok: false, message: e instanceof Error ? e.message : String(e) });
      }
    },
  );

  app.delete<{ Params: { taskId: string } }>(
    "/schedule/tasks/:taskId/occurrences",
    async (request, reply) => {
      const actorId = requireActor(request, reply);
      if (!actorId) return;
      try {
        const task = await scheduleTaskService.clearOccurrenceExceptionsForActor(actorId, request.params.taskId);
        return { ok: true, task };
      } catch (e) {
        if (replyOwnershipError(reply, e)) return;
        return reply.code(400).send({ ok: false, message: e instanceof Error ? e.message : String(e) });
      }
    },
  );

  app.post<{ Params: { taskId: string } }>(
    "/schedule/tasks/:taskId/trigger",
    async (request, reply) => {
      const actorId = requireActor(request, reply);
      if (!actorId) return;
      try {
        await scheduleTaskService.triggerNowForActor(actorId, request.params.taskId);
        return { ok: true };
      } catch (e) {
        if (replyOwnershipError(reply, e)) return;
        const message = e instanceof Error ? e.message : String(e);
        return reply.code(400).send({ ok: false, message });
      }
    },
  );

  app.post<{ Params: { token: string } }>(
    "/schedule/webhook/:token",
    async (request, reply) => {
      // 外部系统按不可猜的 webhookToken 触发：能力即凭证（token 绑定在任务上），
      // 不携带也不信任设备身份。这是平台侧能力入口，不走 actor 归属 API。
      try {
        const task = await scheduleTaskService.triggerByWebhookToken(request.params.token);
        return { ok: true, task };
      } catch (e) {
        const message = e instanceof Error ? e.message : String(e);
        return reply.code(400).send({ ok: false, message });
      }
    },
  );

  app.get("/schedule/runs", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const parsed = scheduleTaskRunsQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ ok: false, error: parsed.error.flatten() });
    }
    try {
      const runs = scheduleTaskService.listRunsForActor(actorId, parsed.data.taskId, parsed.data.limit ?? 20);
      return { ok: true, runs };
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      throw e;
    }
  });

  app.get("/api/schedule/today", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const query = request.query as { sessionId?: unknown; from?: unknown; to?: unknown };
    const { from, to } = dayRangeFromQuery(
      typeof query.from === "string" ? query.from : undefined,
      typeof query.to === "string" ? query.to : undefined,
    );
    try {
      // 琐事类提醒（喝水/睡觉等 trivia 分类、旧数据节律标记）只做后台到点推送，不进「今日安排」
      return scheduleTaskService
        .listTasksForActor(actorId, typeof query.sessionId === "string" ? query.sessionId : undefined, { from, to })
        .filter((task) => !isTriviaTask(task))
        .map(toTodayScheduleItem);
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      throw e;
    }
  });

  app.post("/api/schedule/habit", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const body = (request.body ?? {}) as {
      sessionId?: unknown;
      title?: unknown;
      frequency?: unknown;
      target?: unknown;
    };
    const title = String(body.title ?? "").trim();
    if (!title) {
      return reply.code(400).send({ ok: false, error: "title required" });
    }
    const frequency = String(body.frequency ?? "daily").trim();
    if (frequency !== "daily" && frequency !== "weekly") {
      return reply.code(400).send({ ok: false, error: "frequency must be 'daily' or 'weekly'" });
    }
    const targetRaw = body.target;
    const target =
      typeof targetRaw === "number" && Number.isFinite(targetRaw) && targetRaw > 0
        ? targetRaw
        : undefined;
    try {
      const habit = scheduleHabitLogService.createForActor(
        actorId,
        typeof body.sessionId === "string" ? body.sessionId : undefined,
        { title, frequency, target },
      );
      return reply.code(201).send({ ok: true, habit });
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      throw e;
    }
  });

  app.get("/api/schedule/habits", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    try {
      const habits = scheduleHabitLogService.listForActor(
        actorId,
        (request.query as { sessionId?: string }).sessionId,
      );
      return { ok: true, habits, count: habits.length };
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      throw e;
    }
  });

  app.post<{ Params: { id: string } }>("/api/schedule/habit/:id/checkin", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    try {
      const { habit, streak } = scheduleHabitLogService.checkinForActor(actorId, request.params.id);
      return { ok: true, habit, streak };
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      throw e;
    }
  });

  app.get<{ Params: { id: string } }>("/api/schedule/habit/:id/streak", async (request, reply) => {
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    try {
      const { streak, totalCheckins } = scheduleHabitLogService.streakForActor(actorId, request.params.id);
      return { ok: true, streak, totalCheckins };
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      throw e;
    }
  });

  // ── 作息偏好（分级提醒的冷启动习惯源）────────────────────────────────
  // 用户在设置里填一次「平时几点睡、几点起」，策略层即按此个性化睡前备忘与
  // 起床闹钟（无需等连续多晚的被动睡眠样本）。也接受原文 text 走确定性解析。
  app.get("/api/schedule/sleep-routine", async (request, reply) => {
    const store = getScheduleHabitStore();
    if (!store) return reply.code(503).send({ ok: false, error: "habit store unavailable" });
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    let sessionId: string;
    try {
      sessionId = requireOwnedSessionKey(actorId, (request.query as { sessionId?: string }).sessionId);
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      throw e;
    }

    // 被动观察：agent 记录「你什么时候在线」推出来的作息（零文本抽取）。
    // 设置页据此如实告知用户：作息是观察来的、观察了几晚、还差什么。
    const footprint = getPresenceFootprintStore();
    const derived = footprint?.deriveSleepWindow(sessionId, { lookbackDays: 14 }) ?? null;
    const observed = footprint
      ? {
          sleepStartHour: derived?.sleepStartHour ?? null,
          wakeHour: derived?.wakeHour ?? null,
          nightCount: derived?.nightCount ?? 0,
          dayCount: footprint.listDays(sessionId).length,
          // 入睡点推得出来才算「观察到了」；差几晚也如实告诉前端，好提示用户
          enoughNights: (derived?.nightCount ?? 0) >= 3,
        }
      : null;

    return { ok: true, routine: store.get(sessionId), observed };
  });

  app.put("/api/schedule/sleep-routine", async (request, reply) => {
    const store = getScheduleHabitStore();
    if (!store) return reply.code(503).send({ ok: false, error: "habit store unavailable" });
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    const body = (request.body ?? {}) as {
      sessionId?: unknown;
      sleepStartHour?: unknown;
      wakeHour?: unknown;
      text?: unknown;
    };
    let sessionId: string;
    try {
      sessionId = requireOwnedSessionKey(actorId, typeof body.sessionId === "string" ? body.sessionId : undefined);
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      throw e;
    }

    let parsed: { sleepStartHour: number; wakeHour: number } | null = null;
    if (typeof body.text === "string" && body.text.trim()) {
      parsed = parseSleepRoutine(body.text);
      if (!parsed) return reply.code(400).send({ ok: false, error: "text_unparsed" });
    } else {
      const sleepStartHour = Number(body.sleepStartHour);
      const wakeHour = Number(body.wakeHour);
      if (!isPlausibleSleepStartHour(sleepStartHour)) {
        return reply.code(400).send({ ok: false, error: "invalid_sleep_start_hour" });
      }
      if (!isPlausibleWakeHour(wakeHour)) {
        return reply.code(400).send({ ok: false, error: "invalid_wake_hour" });
      }
      parsed = { sleepStartHour, wakeHour };
    }
    const routine = store.set(sessionId, parsed, "explicit");
    return { ok: true, routine };
  });

  app.delete("/api/schedule/sleep-routine", async (request, reply) => {
    const store = getScheduleHabitStore();
    if (!store) return reply.code(503).send({ ok: false, error: "habit store unavailable" });
    const actorId = requireActor(request, reply);
    if (!actorId) return;
    let sessionId: string;
    try {
      sessionId = requireOwnedSessionKey(actorId, (request.query as { sessionId?: string }).sessionId);
    } catch (e) {
      if (replyOwnershipError(reply, e)) return;
      throw e;
    }
    return { ok: true, cleared: store.clear(sessionId) };
  });
}