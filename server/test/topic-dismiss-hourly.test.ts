// outcome 按小时接受率画像 单测（2026-10-01 学习闭环补强）。
// 历史注：TopicDismissTracker 部分已随 mute_suggest 种类删除（2026-12-01）。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { OutcomeStore } from "../src/proactivity/outcome-store.js";
import { topicKeyOfProposal } from "../src/proactivity/topic-dismiss-tracker.js";

const T0 = new Date(2026, 9, 1, 10, 0, 0).getTime();

// ─── OutcomeStore.hourlyReceptivity ───

test("hourlyReceptivity: 已决策 outcome 按小时分桶 + Laplace 平滑，delivered/viewed 不进分母", () => {
  const dir = mkdtempSync(join(tmpdir(), "outcome-hourly-"));
  try {
    const store = new OutcomeStore(join(dir, "outcomes.json"));
    // 10 点：2 正 1 负 → (2+1)/(3+2) = 0.6；11 点：只 delivered → 无已决策样本
    const rows = [
      { deliveryId: "d1", actorId: "u1", kind: "k", channel: "in_app", outcome: "accepted" as const, at: T0 },
      { deliveryId: "d2", actorId: "u1", kind: "k", channel: "in_app", outcome: "replied" as const, at: T0 + 60_000 },
      { deliveryId: "d3", actorId: "u1", kind: "k", channel: "in_app", outcome: "dismissed" as const, at: T0 + 120_000 },
      { deliveryId: "d4", actorId: "u1", kind: "k", channel: "in_app", outcome: "delivered" as const, at: T0 + 3 * 3600_000 },
    ];
    for (const r of rows) store.record(r);
    const byHour = store.hourlyReceptivity("u1", T0 + 3600_000);
    assert.equal(byHour.get(10)?.samples, 3);
    assert.ok(Math.abs((byHour.get(10)?.rate ?? 0) - 0.6) < 1e-9, `rate=0.6, got ${byHour.get(10)?.rate}`);
    assert.equal(byHour.get(13), undefined, "只有 delivered 的时段无已决策样本");
    assert.equal(byHour.get(11), undefined);
    // 其他 actor 隔离
    assert.equal(store.hourlyReceptivity("someone-else", T0 + 3600_000).size, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── topicKeyOfProposal ───

test("topicKeyOfProposal: 发件人优先，普通提案取摘要前缀", () => {
  // 话题键：message_watch 提案取发件人；普通提案取摘要前缀
  assert.equal(
    topicKeyOfProposal({ title: "发现日程变动", summary: "李雷：会议推迟", detail: { 发件人: "李雷", 原文: "会议推迟到周四" } }),
    "发件人:李雷",
  );
  assert.equal(topicKeyOfProposal({ title: "t", summary: "你关注的「刘浩存」有新动态" }), "你关注的「刘浩存」有新动态");
});
