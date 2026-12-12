/**
 * 目标页步骤操作的契约测试（2026-12-12，对齐 Muse Goals 的可操作目标页）。
 *
 * 这些操作是**页面直接改目标状态**的入口，与对话里的 goal.plan.* 共用同一份
 * GoalPlanner 实现。契约：
 *   1. 只改本步、不顺手推进下一步（否则「点跳过」会立刻开始跑下一步）
 *   2. 正在后台执行的一步不能被手工改状态（会和任务结果回来时打架）
 *   3. 改了步骤描述 → 敏感分级与轻步骤标记必须重判（否则外部动作绕过确认闸）
 *   4. 人工重排记 lastEdit，后台自动重排据此避让
 *   5. 详情只暴露步骤与汇报，不外泄整个 payload
 *   6. actorId 不符 → 一律查不到（越权改不了别人的目标）
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { GoalBoard } = await import("../src/proactivity/goal-board.js");
const { GoalPlanner } = await import("../src/proactivity/goal-planner.js");

const OWNER = "owner@example.com";

function makeBoard(launch?: (input: { goal: string }) => string | null) {
  const dir = mkdtempSync(join(tmpdir(), "goal-page-"));
  const board = new GoalBoard({ dataPath: dir, emitGoal: () => {} });
  const dispatched: string[] = [];
  const planner = new GoalPlanner({
    goalBoard: board,
    launchTask: (input) => {
      dispatched.push(input.goal);
      return launch ? launch(input) : `task-${dispatched.length}`;
    },
  });
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { board, planner, dispatched, cleanup };
}

function newPlan(planner: InstanceType<typeof GoalPlanner>, steps: string[]): string {
  const r = planner.createPlan({ actorId: OWNER, title: "准备转岗答辩", steps });
  assert.equal(r.ok, true);
  if (!r.ok) throw new Error("plan create failed");
  return r.goal.goalId;
}

test("done/skip 只改本步，不顺手派发下一步", () => {
  const { planner, dispatched, cleanup } = makeBoard();
  try {
    const goalId = newPlan(planner, ["整理案例", "写讲稿", "彩排"]);
    const steps = planner.stepsOf(planner.getPlan(goalId)!);

    const r = planner.setStepStatus(goalId, OWNER, steps[0]!.id, "done", "案例整理好了");
    assert.equal(r.ok, true);
    const after = planner.stepsOf(planner.getPlan(goalId)!);
    assert.equal(after[0]!.status, "done");
    assert.equal(after[0]!.note, "案例整理好了");
    assert.equal(after[1]!.status, "todo", "第二步不该被自动推进");
    assert.equal(dispatched.length, 0, "页面操作不应派发后台任务");
  } finally {
    cleanup();
  }
});

test("正在执行的一步不能手工改状态（防与任务结果打架）", () => {
  const { planner, cleanup } = makeBoard();
  try {
    const goalId = newPlan(planner, ["查资料", "写讲稿"]);
    // 通过公开推进把第一步派出去 → doing
    const adv = planner.advance(goalId, OWNER);
    assert.equal(adv.ok && adv.action, "dispatched");
    const doing = planner.stepsOf(planner.getPlan(goalId)!)[0]!;
    assert.equal(doing.status, "doing");

    const r = planner.setStepStatus(goalId, OWNER, doing.id, "done");
    assert.equal(r.ok, false);
    assert.match(String((r as { error: string }).error), /正在后台执行/);
  } finally {
    cleanup();
  }
});

test("改步骤描述会重判敏感分级：改出外部动作后不再自动派发", () => {
  const { planner, cleanup } = makeBoard();
  try {
    const goalId = newPlan(planner, ["写讲稿要点", "练两遍"]);
    const step = planner.stepsOf(planner.getPlan(goalId)!)[0]!;
    // 既不是只读词开头、也不含外部动作词 → 内部动作（可自动派发）
    assert.equal(step.sensitivity, "act_internal", "「写讲稿要点」是内部动作");

    // 「发消息给王总」命中 EXTERNAL_TEXT_RE 的「发消息」——改描述后必须重判
    const r = planner.editStepTitle(goalId, OWNER, step.id, "发消息给王总确认时间");
    assert.equal(r.ok, true);
    const edited = planner.stepsOf(planner.getPlan(goalId)!)[0]!;
    assert.equal(edited.title, "发消息给王总确认时间");
    assert.equal(edited.sensitivity, "act_external", "改出外部动作必须重新标记为外部");

    // 推进到这一步时要被确认闸拦下，而不是直接派出去
    const adv = planner.advance(goalId, OWNER);
    assert.equal(adv.ok && adv.action, "awaiting_confirm");
  } finally {
    cleanup();
  }
});

test("人工重排：保留已办完的步骤、记录 lastEdit、返回新步骤", () => {
  const { planner, cleanup } = makeBoard();
  try {
    const goalId = newPlan(planner, ["整理案例", "写讲稿", "彩排"]);
    const steps = planner.stepsOf(planner.getPlan(goalId)!);
    planner.setStepStatus(goalId, OWNER, steps[0]!.id, "done");

    const r = planner.replanByUser(goalId, OWNER, ["先做模拟问答", "再彩排"]);
    assert.equal(r.ok, true);
    const after = planner.stepsOf(planner.getPlan(goalId)!);
    // 1 条存档（done）+ 2 条新步骤
    assert.equal(after.length, 3);
    assert.equal(after[0]!.status, "done", "已完成的步骤必须保留存档");
    assert.deepEqual(after.slice(1).map((s) => s.title), ["先做模拟问答", "再彩排"]);

    const goal = planner.getPlan(goalId)!;
    assert.ok(planner.lastUserEditAt(goal) > 0, "人工改过必须留下时间戳（后台据此避让）");
  } finally {
    cleanup();
  }
});

test("模型 replan 不记人工改动（不被误当成用户刚改过）", () => {
  const { planner, cleanup } = makeBoard();
  try {
    const goalId = newPlan(planner, ["整理案例", "写讲稿"]);
    planner.replan(goalId, OWNER, ["换个走法"]);
    assert.equal(planner.lastUserEditAt(planner.getPlan(goalId)!), 0);
  } finally {
    cleanup();
  }
});

test("详情：给步骤骨架与进度，不外泄 payload 内部字段", () => {
  const { planner, cleanup } = makeBoard();
  try {
    const goalId = newPlan(planner, ["确认日期", "比价酒店", "定行程"]);
    const steps = planner.stepsOf(planner.getPlan(goalId)!);
    planner.setStepStatus(goalId, OWNER, steps[0]!.id, "done", "下周五出发");

    const detail = planner.detailOf(goalId, OWNER);
    assert.ok(detail);
    assert.equal(detail!.steps.length, 3);
    assert.equal(detail!.steps[0]!.index, 1);
    assert.equal(detail!.steps[0]!.status, "done");
    assert.equal(detail!.steps[0]!.note, "下周五出发");
    assert.match(detail!.progress, /\d+\/\d+ 步/);
    // payload 里的内部字段不进详情
    assert.ok(!("payload" in detail!), "详情不该把整个 payload 外泄");
    assert.ok(!("sessionId" in detail!));
  } finally {
    cleanup();
  }
});

test("越权：别人的 actorId 查不到、也改不了", () => {
  const { planner, cleanup } = makeBoard();
  try {
    const goalId = newPlan(planner, ["整理案例", "写讲稿"]);
    const step = planner.stepsOf(planner.getPlan(goalId)!)[0]!;

    assert.equal(planner.detailOf(goalId, "stranger@example.com"), null);
    const r = planner.setStepStatus(goalId, "stranger@example.com", step.id, "done");
    assert.equal(r.ok, false);
    const plan = planner.stepsOf(planner.getPlan(goalId)!)[0]!;
    assert.equal(plan.status, "todo", "别人的目标不该被改动");
  } finally {
    cleanup();
  }
});
