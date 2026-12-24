/**
 * 生成前后端共享的日程看板契约夹具（2026-12-25）：
 *   server 契约测试 与 Flutter widget 测试 都读这同一份
 *   shared/fixtures/schedule-board.fixture.json，字段漂移时服务端测试先红，
 *   不再各自手写一份 mock 导致「服务端改字段、客户端测试照样绿」。
 *
 * 生成：cd server && node --import tsx scripts/build-schedule-board-fixture.ts
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { buildScheduleBoard, type BoardTaskView } from "../src/services/schedule-board-service.js";

const TZ = "Asia/Shanghai";

function task(partial: {
  taskId: string;
  title: string;
  at: string; // ISO UTC
  status?: "active" | "completed" | "cancelled" | "paused" | "failed";
  location?: string;
  description?: string;
  fired?: boolean;
}): BoardTaskView {
  const base = {
    taskId: partial.taskId,
    sessionId: "test-actor",
    title: partial.title,
    shortTitle: partial.title,
    description: partial.description ?? "",
    kind: "reminder" as const,
    category: "itinerary" as const,
    recurrence: "none" as const,
    timezone: TZ,
    runAt: partial.at,
    nextRunAt: partial.at,
    status: partial.status ?? ("active" as const),
    ...(partial.location ? { location: partial.location } : {}),
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
  };
  return {
    ...base,
    ...(partial.status === "completed" ? { lastRunAt: partial.at } : {}),
    occurrences: [partial.at],
    firedOccurrences: partial.fired ? [partial.at] : [],
  } as BoardTaskView;
}

const now = new Date("2026-12-19T08:42:00.000Z"); // 北京时间 2026-12-19 16:42

const input = {
  now: now.toISOString(),
  timezone: TZ,
  tasks: [
    task({ taskId: "t1", title: "晨会同步", at: "2026-12-19T01:30:00.000Z", status: "completed", fired: true }),
    task({
      taskId: "t2",
      title: "客户电话会",
      at: "2026-12-19T06:00:00.000Z",
      status: "completed",
      description: "会议纪要和待办都整理好了",
      fired: true,
    }),
    task({
      taskId: "t3",
      title: "和小林吃晚饭",
      at: "2026-12-19T10:30:00.000Z",
      location: "一坐一忘 · 云岩区",
      description: "管家已订好 2 人位，18:05 出发刚好",
    }),
    task({ taskId: "t4", title: "英语打卡 30 分钟", at: "2026-12-19T12:30:00.000Z" }),
    task({
      taskId: "t9",
      title: "平安夜 · 家庭聚餐",
      at: "2026-12-24T10:00:00.000Z",
      description: "订餐厅还没定",
    }),
    task({ taskId: "t6", title: "车险到期续保", at: "2026-12-21T02:00:00.000Z", description: "去年 4,200 元" }),
  ],
  tentativeTasks: [
    {
      taskId: "t5",
      sessionId: "test-actor",
      title: "周末请爸妈吃饭",
      shortTitle: "周末请爸妈吃饭",
      description: "来自 12/16 的对话 · 还没定时间",
      kind: "reminder",
      category: "itinerary",
      recurrence: "none",
      status: "active",
      timezone: TZ,
      runAt: "2026-12-16T02:00:00.000Z",
      nextRunAt: null,
      timeState: "tentative",
      createdAt: "2026-12-16T02:00:00.000Z",
      updatedAt: "2026-12-16T02:00:00.000Z",
    },
    {
      taskId: "t7",
      sessionId: "test-actor",
      title: "和小林约看展",
      shortTitle: "和小林约看展",
      description: "来自 12/18 的对话 · 还没定日子",
      kind: "reminder",
      category: "itinerary",
      recurrence: "none",
      status: "active",
      timezone: TZ,
      runAt: "2026-12-18T02:00:00.000Z",
      nextRunAt: null,
      timeState: "tentative",
      createdAt: "2026-12-18T02:00:00.000Z",
      updatedAt: "2026-12-18T02:00:00.000Z",
    },
  ],
  importantDays: [
    {
      id: "d1",
      name: "妈妈",
      type: "birthday" as const,
      date: "12-24",
      daysUntil: 5,
      relationship: "母亲",
      notes: "礼物还没准备，要不要一起想想？\n上次送她的围巾她很喜欢，这次可以换样别的。",
    },
  ],
};

const board = buildScheduleBoard({
  tasks: input.tasks as unknown as BoardTaskView[],
  tentativeTasks: input.tentativeTasks as never,
  importantDays: input.importantDays,
  now,
  timezone: TZ,
});

const here = dirname(fileURLToPath(import.meta.url));
const outPath = join(here, "..", "..", "shared", "fixtures", "schedule-board.fixture.json");
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify({ description: "日程看板字段契约（服务端生成，前后端测试共用）", input, board }, null, 2) + "\n", "utf8");
console.log(`fixture written: ${outPath}`);