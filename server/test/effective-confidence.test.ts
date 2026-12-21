import assert from "node:assert/strict";
import test from "node:test";

import {
  computeEffectiveConfidence,
  confidenceLabel,
  type EffectiveConfidenceEvidence,
} from "../src/agentic-memory/effective-confidence.js";
import {
  candidatesFromProfileOps,
  decideCandidate,
  DEFAULT_WRITE_POLICY,
  defaultSettingsForPolicy,
} from "../src/services/memory-write-service.js";
import { memoryWriteMetricsSnapshot, recordMemoryWriteSample, resetMemoryWriteMetrics } from "../src/services/memory-write-metrics.js";
import type { UnifiedProfileOp } from "../src/agentic-memory/unified-extractor.js";

const NOW = Date.parse("2026-12-20T12:00:00.000Z");
const fresh = (quote: string, extra: Partial<EffectiveConfidenceEvidence> = {}): EffectiveConfidenceEvidence => ({
  quote,
  observedAt: "2026-12-20T11:00:00.000Z",
  sourceType: "user_text",
  sourceId: "turn:1",
  ...extra,
});

test("可解释置信度：用户原话直陈 + 新鲜证据 = 0.95，仍自动通过", () => {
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

test("可解释置信度：含糊措辞（可能/好像）压到自动提交阈值之下", () => {
  const hedged = computeEffectiveConfidence({
    baseConfidence: 0.95,
    epistemicStatus: "self_reported",
    evidence: [fresh("我可能喜欢吃辣")],
    now: NOW,
  });
  assert.ok(hedged.score !== null && hedged.score < DEFAULT_WRITE_POLICY.autoCommitConfidenceThreshold, `score=${hedged.score}`);
  assert.ok(hedged.reasons.some((reason) => reason.includes("推测措辞")));

  const strong = computeEffectiveConfidence({
    baseConfidence: 0.95,
    epistemicStatus: "self_reported",
    evidence: [fresh("我记不清自己是不是不吃香菜")],
    now: NOW,
  });
  assert.ok(strong.score !== null && strong.score < hedged.score!);
  assert.equal(confidenceLabel(strong.score), "不太确定");

  const decision = decideCandidate(
    { candidateId: "c1", sensitivity: "normal", confidence: hedged.score, evidence: [{ sourceId: "turn:1", quote: "我可能喜欢吃辣", observedAt: "2026-12-20T11:00:00.000Z", sourceType: "user_text" }] },
    DEFAULT_WRITE_POLICY,
    defaultSettingsForPolicy(DEFAULT_WRITE_POLICY),
  );
  assert.equal(decision.decision, "pending_review");
  assert.equal(decision.reason, "low_confidence");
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
  assert.ok(contradicted.score! < 0.95 && contradicted.score! >= DEFAULT_WRITE_POLICY.autoCommitConfidenceThreshold);
  assert.ok(contradicted.reasons.some((reason) => reason.includes("冲突")));

  // 冲突 + 含糊叠加 → 进待确认
  const conflictedHedge = computeEffectiveConfidence({
    baseConfidence: 0.95,
    epistemicStatus: "self_reported",
    evidence: [fresh("我现在好像住在杭州")],
    hasContradiction: true,
    now: NOW,
  });
  assert.ok(conflictedHedge.score! < DEFAULT_WRITE_POLICY.autoCommitConfidenceThreshold);
});

test("写入侧接入：候选带 confidenceReasons；含糊候选进 pending_review，正常候选 auto_commit", () => {
  const op = (line: string, quote: string): UnifiedProfileOp => ({
    op: "ADD",
    section: "interest",
    line,
    evidenceQuote: quote,
    metadata: {
      epistemicStatus: "self_reported",
      verification: "grounded",
      evidence: [{ id: `ev-${quote}`, sourceRef: "turn:1", sourceEventId: "turn:1", quote, start: 0, end: quote.length }],
    },
  });
  const evidence = [{ sourceId: "turn:1", quote: "我可能喜欢喝咖啡，我不吃香菜", observedAt: "2026-12-20T11:00:00.000Z", sourceType: "user_text" as const }];
  const candidates = candidatesFromProfileOps("cc-user", [
    op("喜好：可能喜欢喝咖啡", "我可能喜欢喝咖啡"),
    op("忌口：不吃香菜", "我不吃香菜"),
  ], evidence, "test-rev");
  assert.equal(candidates.length, 2);
  assert.ok(candidates[0]!.confidenceReasons?.some((reason) => reason.includes("推测措辞")));
  const settings = defaultSettingsForPolicy(DEFAULT_WRITE_POLICY);
  assert.equal(decideCandidate(candidates[0]!, DEFAULT_WRITE_POLICY, settings).decision, "pending_review");
  assert.equal(decideCandidate(candidates[1]!, DEFAULT_WRITE_POLICY, settings).decision, "auto_commit");
  assert.equal(confidenceLabel(candidates[1]!.confidence), "很确定");
});

test("观测指标：快照包含有效置信度分布与低置信度转待确认计数", () => {
  resetMemoryWriteMetrics();
  try {
    recordMemoryWriteSample({ at: "2026-12-20T11:59:00.000Z", kind: "profile_fact", sensitivity: "normal", outcome: "committed", queueAgeMs: 5, processingMs: 3, extractorRevision: "rev", confidence: 0.95, reason: "auto_commit" });
    recordMemoryWriteSample({ at: "2026-12-20T11:59:01.000Z", kind: "profile_fact", sensitivity: "normal", outcome: "pending_review", queueAgeMs: 5, processingMs: 3, extractorRevision: "rev", confidence: 0.62, reason: "low_confidence" });
    const snapshot = memoryWriteMetricsSnapshot();
    assert.equal(snapshot.confidence.samples, 2);
    assert.equal(snapshot.confidence.lowConfidencePending, 1);
    assert.equal(snapshot.confidence.avg, 0.785);
    assert.equal(snapshot.confidence.min, 0.62);
  } finally {
    resetMemoryWriteMetrics();
  }
});

test("人话置信度标签", () => {
  assert.equal(confidenceLabel(0.95), "很确定");
  assert.equal(confidenceLabel(0.8), "比较确定");
  assert.equal(confidenceLabel(0.65), "还需确认");
  assert.equal(confidenceLabel(0.4), "不太确定");
  assert.equal(confidenceLabel(null), "");
});