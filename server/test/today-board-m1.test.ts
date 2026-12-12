// 今日看板单测（2026-12-12 重写）：
// 看板已按用户定调收敛为一句话——日程/快递/账单三档整条删除，
// 这里盯住「无论输入什么都不泄三档内容、永远是那一句安心话」。
import assert from "node:assert/strict";
import { test } from "node:test";

import { buildTodayBoard } from "../src/services/today-board.js";

// 固定本地时钟：09:20
const NOW = new Date(2026, 10, 23, 9, 20, 0).getTime();

test("看板: 只有一句安心话，标题/正文/lines 同源", () => {
  const board = buildTodayBoard(NOW);
  assert.equal(board.ok, true);
  assert.equal(board.updatedAt, NOW);
  assert.equal(board.lines.length, 1);
  assert.equal(board.lines[0].kind, "idle");
  assert.equal(board.lines[0].text, "有事随时叫我");
  assert.equal(board.title, "有事随时叫我");
  assert.equal(board.text, "管家在");
});

test("看板: 不再携带日程/快递/账单相关字段", () => {
  const board = buildTodayBoard(NOW);
  const raw = JSON.stringify(board);
  assert.ok(!("nextEvent" in board), "下一件事档已删除");
  assert.ok(!("completeAction" in board), "「完成」按钮凭据已随下一件事档删除");
  for (const banned of ["next_event", "parcel_pending", "bill_due", "ref"]) {
    assert.ok(!raw.includes(banned), `旧看板字段 ${banned} 不应再出现`);
  }
});
