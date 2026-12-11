import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 出发地确认卡（2026-12-11 兴义↔新沂事故）：冲突不覆盖，点选才定值；
 * 陈旧答复不能在下一次冲突时被当成「已确认」。
 */

process.env.NEXTBOT_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "travel-origin-confirm-test-"),
);

const { applyOriginConfirmAnswer } = await import(
  "../src/skills/travel-planning/travel-plan-session.js"
);
type PlanSession = import("../src/skills/travel-planning/travel-plan-session.js").PlanSession;

function makeSession(): PlanSession {
  return {
    id: "s1",
    actorId: "tester@example.com",
    createdAt: 0,
    updatedAt: 0,
    originalMessage: "帮我规划长沙",
    answers: [],
    history: [],
    ready: false,
    questionTurns: 0,
    draft: null,
    budgetApproved: false,
  };
}

test("点选「提议值」→ 定值并清 pending 与陈旧答复", () => {
  const s = makeSession();
  s.origin = "兴义";
  s.pendingOriginConfirm = { existing: "兴义", proposed: "新沂" };
  s.answers.push({ id: "origin_confirm", question: "出发地", answer: "新沂" });
  applyOriginConfirmAnswer(s);
  assert.equal(s.origin, "新沂");
  assert.equal(s.pendingOriginConfirm, undefined);
  assert.equal(s.answers.some((a) => a.id === "origin_confirm"), false);
});

test("点选「已确认值」→ 保持原城市，定位来源如实保留", () => {
  const s = makeSession();
  s.locatedOrigin = { city: "兴义", region: "贵州", locatedAt: Date.now() };
  s.origin = "兴义";
  s.originSource = "located";
  s.pendingOriginConfirm = { existing: "兴义", proposed: "新沂" };
  s.answers.push({ id: "origin_confirm", question: "出发地", answer: "兴义" });
  applyOriginConfirmAnswer(s);
  assert.equal(s.origin, "兴义");
  assert.equal(s.originSource, "located");
  assert.equal(s.pendingOriginConfirm, undefined);
});

test("答非所问（既不是提议值也不是已确认值）→ 保留待确认，不猜", () => {
  const s = makeSession();
  s.origin = "兴义";
  s.pendingOriginConfirm = { existing: "兴义", proposed: "新沂" };
  s.answers.push({ id: "origin_confirm", question: "出发地", answer: "随便" });
  applyOriginConfirmAnswer(s);
  assert.equal(s.origin, "兴义");
  assert.deepEqual(s.pendingOriginConfirm, { existing: "兴义", proposed: "新沂" });
});

test("陈旧答复不会在未重新点选时被自动消费", () => {
  const s = makeSession();
  s.origin = "兴义";
  // 上一张卡是「兴义 vs 新沂」，用户当时选了兴义（答复随后被消费清除）。
  s.pendingOriginConfirm = { existing: "兴义", proposed: "新沂" };
  s.answers.push({ id: "origin_confirm", question: "出发地", answer: "兴义" });
  applyOriginConfirmAnswer(s);
  assert.equal(s.answers.length, 0);

  // 之后又出现新的冲突：若旧答复还在，这里会被静默定成兴义。
  s.pendingOriginConfirm = { existing: "长沙", proposed: "兴义" };
  applyOriginConfirmAnswer(s);
  assert.equal(s.origin, "兴义");
  assert.ok(s.pendingOriginConfirm, "没有新答复时必须保留待确认卡");
});
