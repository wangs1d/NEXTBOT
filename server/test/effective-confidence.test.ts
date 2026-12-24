import assert from "node:assert/strict";
import test from "node:test";

import {
  computeEffectiveConfidence,
  confidenceLabel,
  type EffectiveConfidenceEvidence,
} from "../src/agentic-memory/effective-confidence.js";
import { memoryWriteMetricsSnapshot, recordUserMemoryAction, resetMemoryWriteMetrics } from "../src/services/memory-write-metrics.js";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const fresh = (quote: string, extra: Partial<EffectiveConfidenceEvidence> = {}): EffectiveConfidenceEvidence => ({
  quote,
  observedAt: "2026-12-20T11:00:00.000Z",
  sourceType: "user_text",
  sourceId: "turn:1",
  ...extra,
});

test("可解释置信度：用户原话直陈 + 新鲜证据 = 0.95", () => {
  const result = computeEffectiveConfidence({
    baseConfidence: 0.95,
    epistemicStatus: "self_reported",
    evidence: [fresh("我不吃香菜")],
    now: NOW,
  });
  assert.equal(result.score, 0.95);
  assert.equal(result.factors.linguisticCertainty, 1);
  assert.equal(result.factors.temporalFreshness, 1);
  assert.ok(result.reasons.some((reason) => reason.includes("用户原话直接陈述")));
  assert.equal(confidenceLabel(result.score), "很确定");
});

test("可解释置信度：含糊措辞（可能/好像）评分会被压低", () => {
  const hedged = computeEffectiveConfidence({
    baseConfidence: 0.95,
    epistemicStatus: "self_reported",
    evidence: [fresh("我可能喜欢吃辣")],
    now: NOW,
  });
  assert.ok(hedged.score !== null && hedged.score < 0.72, `score=${hedged.score}`);
  assert.ok(hedged.reasons.some((reason) => reason.includes("推测措辞")));

  const strong = computeEffectiveConfidence({
    baseConfidence: 0.95,
    epistemicStatus: "self_reported",
    evidence: [fresh("我记不清自己是不是不吃香菜")],
    now: NOW,
  });
  assert.ok(strong.score !== null && strong.score < hedged.score!);
  assert.equal(confidenceLabel(strong.score), "不太确定");
});

test("可解释置信度：旧证据时效衰减有下限；多来源印证加分；冲突/纠正扣分", () => {
  const stale = computeEffectiveConfidence({
    baseConfidence: 0.95,
    epistemicStatus: "self_reported",
    evidence: [fresh("我喜欢游泳", { observedAt: "2026-06-01T00:00:00.000Z" })],
    now: NOW,
  });
  assert.ok(stale.factors.temporalFreshness < 1 && stale.factors.temporalFreshness >= 0.88);
  assert.ok(stale.reasons.some((reason) => reason.includes("时效略降")));

  const confirmed = computeEffectiveConfidence({
    baseConfidence: 0.95,
    epistemicStatus: "self_reported",
    evidence: [
      fresh("我喜欢游泳", { sourceId: "turn:1" }),
      fresh("我还是喜欢游泳", { sourceId: "turn:2" }),
      fresh("游泳是我最爱", { sourceId: "turn:3" }),
    ],
    now: NOW,
  });
  assert.equal(confirmed.factors.confirmationLift, 0.08);
  assert.ok(confirmed.score! > 0.95, "多来源印证应提升有效置信度");
  assert.ok(confirmed.reasons.some((reason) => reason.includes("独立证据")));

  const contradicted = computeEffectiveConfidence({
    baseConfidence: 0.95,
    epistemicStatus: "self_reported",
    evidence: [fresh("我现在住在杭州")],
    hasContradiction: true,
    now: NOW,
  });
  assert.equal(contradicted.factors.contradictionPenalty, 0.12);
  assert.ok(contradicted.score! < 0.95);
  assert.ok(contradicted.reasons.some((reason) => reason.includes("冲突")));
});

test("人话置信度标签", () => {
  assert.equal(confidenceLabel(0.95), "很确定");
  assert.equal(confidenceLabel(0.8), "比较确定");
  assert.equal(confidenceLabel(0.65), "还需确认");
  assert.equal(confidenceLabel(0.4), "不太确定");
  assert.equal(confidenceLabel(null), "");
});

test("写入指标只保留用户纠错动作计数", () => {
  resetMemoryWriteMetrics();
  try {
    recordUserMemoryAction("correct");
    recordUserMemoryAction("pin");
    const snapshot = memoryWriteMetricsSnapshot();
    assert.equal(snapshot.counts.userCorrections, 1);
    assert.equal(snapshot.counts.userPins, 1);
    assert.equal(snapshot.counts.userForgets, 0);
  } finally {
    resetMemoryWriteMetrics();
  }
});