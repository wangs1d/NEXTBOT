/**
 * 专家路由评测集回归（2026-12-23 P1）。
 * 基线见 docs/expert-routing-eval-2026-12-23.json；允许提升，不允许跌破下限。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  EXPERT_ROUTING_CASES,
  buildRoutingEvalCorpus,
  evaluateExpertRouting,
} from "../src/agents/routing-eval.js";

test("路由评测集覆盖 14 专家槽与基础设施槽，语料为常驻 24 槽规模", () => {
  const slots = new Set(EXPERT_ROUTING_CASES.map((c) => c.slot));
  assert.ok(slots.size >= 20, `应覆盖至少 20 个常驻槽（实际 ${slots.size}）`);
  for (const required of [
    "web_search", "web_fetch", "calendar", "agent", "brain.recall",
    "travel", "travel.navigate", "ride_hailing", "shopping", "flyai",
    "bluetooth", "home", "alarm", "finance", "payment", "code", "picture", "memory", "plan", "local_service",
  ]) {
    assert.ok(slots.has(required), `评测集缺少常驻槽 ${required}`);
  }
  const corpus = buildRoutingEvalCorpus();
  const names = new Set(corpus.map((t) => (t.type === "function" ? t.function.name : "")));
  assert.ok(corpus.length >= 24 && corpus.length <= 26, `评测语料应贴近 24 常驻槽（实际 ${corpus.length}）`);
  assert.ok(names.has("tool_discover") === false, "评测语料不应含延迟目录桥工具");
});

test("路由评测基线：top-3 ≥ 88%、top-1 ≥ 70%、动作合法性 100%", () => {
  const report = evaluateExpertRouting();
  assert.equal(report.total, EXPERT_ROUTING_CASES.length);
  assert.ok(
    report.top3Rate >= 0.88,
    `top-3 命中率 ${(report.top3Rate * 100).toFixed(1)}% 低于基线 88%；miss: ${JSON.stringify(report.misses)}`,
  );
  assert.ok(
    report.top1Rate >= 0.7,
    `top-1 命中率 ${(report.top1Rate * 100).toFixed(1)}% 低于基线 70%`,
  );
  assert.equal(report.actionValidRate, 1, `动作合法性应为 100%，失败：${report.cases.filter((c) => !c.actionValid).map((c) => `${c.expectedSlot}.${c.expectedAction}`).join(",")}`);
});