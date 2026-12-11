import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 行程上下文单一事实源（2026-12-11 兴义↔新沂事故根修）。
 * 出发地只允许存在一份已确认状态；与定位/已确认值冲突时出确认卡，不静默覆盖。
 */

process.env.NEXTBOT_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "travel-context-test-"),
);

const {
  decideOrigin,
  loadTravelContext,
  mergeTravelContext,
  normalizeCityName,
  sameCity,
  saveTravelContext,
} = await import("../src/skills/travel-planning/travel-context.js");
const { buildTravelStatePrompt } = await import(
  "../src/services/travel-prompt-snapshot.js"
);

const ACTOR = "ctx-tester@example.com";
const LANE = `side:${ACTOR}:abc123`;

test("城市名归一与同城判定", () => {
  assert.equal(normalizeCityName(" 兴义市 "), "兴义");
  assert.equal(normalizeCityName("新沂县"), "新沂");
  assert.ok(sameCity("大理", "大理市"));
  assert.ok(!sameCity("兴义", "新沂"));
  assert.ok(!sameCity("", "兴义"));
});

test("已确认出发地与语音转写错城市冲突 → 出确认卡，不覆盖", () => {
  saveTravelContext(ACTOR, LANE, {
    origin: "兴义",
    originSource: "user",
    updatedAt: Date.now(),
  });
  const decision = decideOrigin({
    state: loadTravelContext(ACTOR, LANE),
    stated: "新沂",
    located: "兴义",
  });
  assert.equal(decision.kind, "confirm");
  if (decision.kind === "confirm") {
    assert.equal(decision.existing, "兴义");
    assert.equal(decision.proposed, "新沂");
  }
});

test("pendingOrigin 命中本轮输入 → 视为用户确认，接受并清 pending", () => {
  saveTravelContext(ACTOR, LANE, {
    origin: "兴义",
    originSource: "user",
    pendingOrigin: { proposed: "新沂", existing: "兴义", at: Date.now() },
    updatedAt: Date.now(),
  });
  const decision = decideOrigin({
    state: loadTravelContext(ACTOR, LANE),
    stated: "新沂市",
    located: "兴义",
  });
  assert.equal(decision.kind, "resolved");
  if (decision.kind === "resolved") {
    assert.equal(decision.origin, "新沂");
    assert.equal(decision.source, "user");
    assert.equal(decision.state.pendingOrigin, undefined);
  }
});

test("本轮输入与已确认一致 → 沿用状态值", () => {
  saveTravelContext(ACTOR, LANE, {
    origin: "兴义",
    originSource: "located",
    updatedAt: Date.now(),
  });
  const decision = decideOrigin({
    state: loadTravelContext(ACTOR, LANE),
    stated: "兴义市",
  });
  assert.equal(decision.kind, "resolved");
  if (decision.kind === "resolved") {
    assert.equal(decision.origin, "兴义");
    assert.equal(decision.source, "located");
  }
});

test("无状态且无原话 → 定位兜底并标记 located；再之后原话冲突则确认", () => {
  const first = decideOrigin({ state: null, located: "兴义" });
  assert.equal(first.kind, "resolved");
  if (first.kind !== "resolved") return;
  assert.equal(first.origin, "兴义");
  assert.equal(first.source, "located");
  saveTravelContext(ACTOR, LANE, first.state);

  const second = decideOrigin({
    state: loadTravelContext(ACTOR, LANE),
    stated: "新沂",
  });
  assert.equal(second.kind, "confirm");
});

test("mergeTravelContext 写回并清 pending；车道隔离互不串", () => {
  saveTravelContext(ACTOR, LANE, {
    origin: "兴义",
    originSource: "user",
    pendingOrigin: { proposed: "新沂", existing: "兴义", at: Date.now() },
    updatedAt: Date.now(),
  });
  mergeTravelContext(ACTOR, LANE, {
    origin: "兴义",
    originSource: "user",
    destination: "长沙",
    days: 3,
    clearPendingOrigin: true,
  });
  const state = loadTravelContext(ACTOR, LANE);
  assert.equal(state?.origin, "兴义");
  assert.equal(state?.destination, "长沙");
  assert.equal(state?.pendingOrigin, undefined);
  // 主车道未写过，读不到（不跨车道继承）
  assert.equal(loadTravelContext(ACTOR), null);

  const prompt = buildTravelStatePrompt(ACTOR, LANE);
  assert.ok(prompt?.includes("当前行程状态：目的地 长沙｜出发地 兴义"));
  assert.equal(buildTravelStatePrompt("nobody@example.com", LANE), undefined);
});
