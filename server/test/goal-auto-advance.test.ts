/**
 * 建档即开跑（2026-12-31）：对话路径立目标当轮派发第一步。
 *
 * 契约：
 *   - GoalPlanner.createPlan(autoAdvance:true) → 第一步立即派发（dispatched，doing）
 *   - 首步外部敏感 → awaiting_confirm，绝不派发（敏感闸门在 advance 内）
 *   - 后台通道缺失 → blocked，步骤如实停在 todo（不假装推进）
 *   - 非对话路径（不传 autoAdvance）→ 只建档不派发（目标页口径不变）
 *   - goal.plan.create / plan_write(scope=goal) 回执带 autoAdvance 摘要 + 对应 hint
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { GoalBoard } = await import("../src/proactivity/goal-board.js");
const { GoalPlanner } = await import("../src/proactivity/goal-planner.js");
const { createPlanCreateHandler } = await import("../src/tools/capability-modules/goal-planning/handlers.js");
const { createTaskPlanWriteHandler } = await import("../src/tools/capability-modules/task-plan/handlers.js");

function makeBoard(): InstanceType<typeof GoalBoard> {
  const dir = mkdtempSync(join(tmpdir(), "goal-auto-advance-"));
  return new GoalBoard({ dataPath: dir, emitGoal: () => {} });
}

type Launch = { actorId: string; goal: string }[];

function makePlanner(board: InstanceType<typeof GoalBoard>, launches: Launch, taskId = true) {
  return new GoalPlanner({
    goalBoard: board,
    ...(taskId
      ? {
          launchTask: (input) => {
            launches.push(input);
            return `task-${launches.length}`;
          },
        }
      : {}),
  });
}

test("建档即开跑：第 1 步当轮派发（doing + taskId）", () => {
  const board = makeBoard();
  const launches: Launch = [];
  const planner = makePlanner(board, launches);
  const r = planner.createPlan({
    actorId: "u1",
    title: "找房子",
    steps: ["查周边两居室房源并整理候选", "联系中介约看房"],
    autoAdvance: true,
  });
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.ok(r.autoAdvance, "回执带推进结果");
  assert.equal(r.autoAdvance!.action, "dispatched");
  const steps = planner.stepsOf(r.goal);
  assert.equal(steps[0]!.status, "doing");
  assert.ok(steps[0]!.taskId);
  assert.equal(steps[1]!.status, "todo");
  assert.equal(launches.length, 1);
  assert.ok(launches[0]!.goal.includes("【计划推进】找房子"));
});

test("建档即开跑：首步外部敏感 → awaiting_confirm，零派发", () => {
  const board = makeBoard();
  const launches: Launch = [];
  const planner = makePlanner(board, launches);
  const r = planner.createPlan({
    actorId: "u1",
    title: "搬家",
    steps: ["签约付定金", "联系中介约看房"],
    autoAdvance: true,
  });
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.autoAdvance!.action, "awaiting_confirm");
  assert.ok(planner.stepsOf(r.goal)[0]!.status.startsWith("awaiting_confirm"), "首步停等确认");
  assert.equal(launches.length, 0, "外部步骤未确认绝不派发");
});

test("建档即开跑：后台通道缺失 → blocked，步骤如实停在 todo", () => {
  const board = makeBoard();
  const planner = makePlanner(board, [], false);
  const r = planner.createPlan({ actorId: "u1", title: "T", steps: ["查房源"], autoAdvance: true });
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.autoAdvance!.action, "blocked");
  assert.ok((r.autoAdvance as { reason?: string }).reason?.includes("未就绪"));
  assert.equal(planner.stepsOf(r.goal)[0]!.status, "todo");
});

test("非对话路径：不传 autoAdvance 只建档不派发（目标页口径不变）", () => {
  const board = makeBoard();
  const launches: Launch = [];
  const planner = makePlanner(board, launches);
  const r = planner.createPlan({ actorId: "u1", title: "T", steps: ["查房源"] });
  assert.ok(r.ok);
  if (!r.ok) return;
  assert.equal(r.autoAdvance, undefined);
  assert.equal(planner.stepsOf(r.goal)[0]!.status, "todo");
  assert.equal(launches.length, 0);
});

function ctx(userId: string): Record<string, unknown> {
  return { userId, sessionId: `${userId}-session` } as never;
}

test("goal.plan.create 回执：autoAdvance 摘要 + 派发口径 hint", async () => {
  const board = makeBoard();
  const launches: Launch = [];
  const planner = makePlanner(board, launches);
  const handler = createPlanCreateHandler({ goalPlanner: planner });
  const out = (await handler(
    { title: "准备周末出行", steps: ["查天气和路线", "订酒店"] },
    ctx("u9") as never,
  )) as Record<string, unknown>;
  assert.equal(out.ok, true);
  const auto = out.autoAdvance as Record<string, unknown>;
  assert.equal(auto.action, "dispatched");
  assert.equal(auto.step, "查天气和路线");
  assert.equal(auto.remaining, 1);
  const hint = String(out.hint);
  assert.ok(hint.includes("已在后台开跑"), hint);
});

test("goal.plan.create 回执：外部首步 hint 引导先征求意见", async () => {
  const board = makeBoard();
  const launches: Launch = [];
  const planner = makePlanner(board, launches);
  const handler = createPlanCreateHandler({ goalPlanner: planner });
  const out = (await handler(
    { title: "换季采购", steps: ["下单买羽绒服"] },
    ctx("u9") as never,
  )) as Record<string, unknown>;
  assert.equal(out.ok, true);
  const auto = out.autoAdvance as Record<string, unknown>;
  assert.equal(auto.action, "awaiting_confirm");
  assert.ok(String(out.hint).includes("先征求用户同意"));
});

test("plan_write(scope=goal) 回执：建档即开跑 + 对应 hint", async () => {
  const board = makeBoard();
  const launches: Launch = [];
  const planner = makePlanner(board, launches);
  const handler = createTaskPlanWriteHandler({ goalPlanner: planner });
  const out = (await handler(
    { goal: "备考雅思", steps: ["整理高频词表", "每天刷一套听力题"], scope: "goal" },
    ctx("u7") as never,
  )) as Record<string, unknown>;
  assert.equal(out.ok, true);
  assert.equal(out.scope, "goal");
  const auto = out.autoAdvance as Record<string, unknown>;
  assert.equal(auto.action, "dispatched");
  assert.ok(String(out.hint).includes("已在后台开跑"));
  assert.equal(launches.length, 1);
});

test("跨时间承诺提升：模型误传 scope=session 仍建长期目标（盯开售）", async () => {
  const board = makeBoard();
  const launches: Launch = [];
  const planner = makePlanner(board, launches);
  const handler = createTaskPlanWriteHandler({ goalPlanner: planner });
  const out = (await handler(
    { goal: "盯着下周去杭州的高铁票", steps: ["确认日期", "查开售时间", "开售提醒"], scope: "session" },
    ctx("u8") as never,
  )) as Record<string, unknown>;
  assert.equal(out.ok, true);
  assert.equal(out.scope, "goal", "命中跨时间信号 → 提升为长期目标");
  assert.ok(out.goalId, "进了 GoalBoard（有心跳推进）");
  assert.equal((out.autoAdvance as Record<string, unknown>).action, "dispatched");
});

test("普通多步任务不提升：无跨时间信号 → 仍是会话计划", async () => {
  const board = makeBoard();
  const launches: Launch = [];
  const planner = makePlanner(board, launches);
  const handler = createTaskPlanWriteHandler({ goalPlanner: planner });
  const { initTaskPlanStore } = await import("../src/agent/task-plan-store.js");
  initTaskPlanStore({ dataPath: mkdtempSync(join(tmpdir(), "goal-auto-advance-store-")), log: () => {} });
  const out = (await handler(
    { goal: "元旦三天杭州周边出行计划", steps: ["查天气", "挑景点", "整理清单"] },
    ctx("u8") as never,
  )) as Record<string, unknown>;
  assert.equal(out.ok, true);
  assert.equal(out.scope, "session", "裸日期词（元旦）不算跨时间承诺");
  assert.equal(out.goalId, undefined);
  assert.equal(launches.length, 0);
});
