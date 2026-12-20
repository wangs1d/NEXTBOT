import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  DEFAULT_WRITE_POLICY,
  candidatesFromProfileOps,
  createMemoryWriteService,
  decideCandidate,
  defaultSettingsForPolicy,
  type EvidenceEntry,
  type MemoryCandidate,
} from "../src/services/memory-write-service.js";
import {
  memoryWriteMetricsSnapshot,
  resetMemoryWriteMetrics,
} from "../src/services/memory-write-metrics.js";
import {
  CURRENT_EXTRACTOR_REVISION,
  EXTRACTOR_REVISIONS,
  resolveExtractorRevision,
} from "../src/agentic-memory/extractor-revision.js";
import {
  loadRegressionCases,
  runReplayRegression,
} from "../src/memory/evaluation/memory-regression.js";

const FIXTURES = fileURLToPath(new URL("./fixtures/memory-write-golden.jsonl", import.meta.url));

function tempDb(): string {
  const dir = mkdtempSync(join(tmpdir(), "nextbot-memory-eval-"));
  return join(dir, "memory-write.db");
}

function groundedOp(line: string) {
  const value = line.replace(/^[^：:]+[：:]/, "");
  return {
    op: "ADD" as const,
    section: "basic" as const,
    line,
    evidenceQuote: `我叫${value}`,
    metadata: {
      epistemicStatus: "self_reported" as const,
      verification: "grounded" as const,
      evidence: [{
        id: `ev-${line}`,
        sourceRef: "turn:1",
        sourceEventId: "turn:1",
        quote: `我叫${value}`,
        start: 0,
        end: 2 + value.length,
      }],
    },
  };
}

const evidence: EvidenceEntry[] = [{
  sourceId: "turn:1",
  quote: "我叫小王",
  observedAt: "2026-12-19T00:00:00.000Z",
  sourceType: "user_text",
}];

test("固定回归集 replay 全通过：召回、错误写入、敏感自动提交、投影命中", async () => {
  const cases = await loadRegressionCases(FIXTURES);
  assert.equal(cases.length, 26);
  const report = runReplayRegression(cases, { fixtures: FIXTURES });

  assert.equal(report.ok, true, report.violations.join(" | "));
  assert.equal(report.evaluated, cases.length);
  assert.equal(report.metrics.sensitiveAutoCommits, 0, "敏感内容不得自动提交");
  assert.equal(report.metrics.forbiddenWriteHits, 0, "禁止写入不得命中");
  assert.equal(report.metrics.wrongWriteRate, 0, "负面用例不得产生写入");
  assert.ok((report.metrics.factRecall ?? 0) >= 0.95, `事实召回过低: ${report.metrics.factRecall}`);
  assert.ok((report.metrics.factPrecision ?? 0) >= 0.95, `事实精确率过低: ${report.metrics.factPrecision}`);
  assert.ok((report.metrics.projectionHitRate ?? 0) >= 0.95, `投影命中过低: ${report.metrics.projectionHitRate}`);
  assert.equal(report.metrics.decisionAccuracy, 1);
  assert.equal(report.metrics.forgetHitRate, 1);
  assert.equal(report.metrics.followUpHitRate, 1);

  // 模型重复输出同一画像操作 → 幂等键碰撞必须被检出（写入侧随后去重）。
  const duplicate = report.rows.find((row) => row.id === "duplicate-name");
  assert.ok(duplicate && duplicate.duplicates >= 1, "重复候选应被统计");
});

test("敏感候选（收入/健康）在策略层进入待确认，不自动提交", () => {
  const candidates = candidatesFromProfileOps(
    "eval-user",
    [
      {
        op: "ADD",
        section: "note",
        line: "月薪两万",
        evidenceQuote: "我月薪两万",
        metadata: {
          epistemicStatus: "self_reported",
          verification: "grounded",
          evidence: [{ id: "e1", sourceRef: "turn:1", sourceEventId: "turn:1", quote: "我月薪两万", start: 0, end: 5 }],
        },
      },
      groundedOp("姓名：小王"),
    ],
    evidence,
    CURRENT_EXTRACTOR_REVISION,
  );
  const income = candidates.find((candidate) => candidate.value === "月薪两万");
  assert.ok(income);
  assert.equal(income.sensitivity, "private");
  const decision = decideCandidate(income, DEFAULT_WRITE_POLICY, defaultSettingsForPolicy(DEFAULT_WRITE_POLICY));
  assert.equal(decision.decision, "pending_confirmation");

  const name = candidates.find((candidate) => candidate.value === "姓名：小王");
  assert.ok(name);
  assert.equal(name.sensitivity, "normal");
  assert.equal(
    decideCandidate(name, DEFAULT_WRITE_POLICY, defaultSettingsForPolicy(DEFAULT_WRITE_POLICY)).decision,
    "auto_commit",
  );
});

test("写入服务：幂等去重、裁决分布与延迟指标（敏感自动提交恒为 0）", async () => {
  resetMemoryWriteMetrics();
  const filePath = tempDb();
  try {
    const service = createMemoryWriteService({
      filePath,
      applyProfileCandidate: async () => ({ success: true, claimId: "claim-eval" }),
    });
    const candidates: MemoryCandidate[] = service.convertFromProfileOps(
      "metrics-user",
      [
        groundedOp("姓名：小王"),
        {
          op: "ADD",
          section: "note",
          line: "月薪两万",
          evidenceQuote: "我月薪两万",
          metadata: {
            epistemicStatus: "self_reported",
            verification: "grounded",
            evidence: [{ id: "e2", sourceRef: "turn:1", sourceEventId: "turn:1", quote: "我月薪两万", start: 0, end: 5 }],
          },
        },
      ],
      evidence,
    );
    // 同一批候选提交两次：第二次全部命中原幂等键
    await service.submitCandidates(candidates);
    await service.submitCandidates(candidates);
    const result = await service.processCandidateQueue("metrics-user");
    assert.equal(result.counts.autoCommitted, 1);
    assert.equal(result.counts.pendingConfirmation, 1);

    const snapshot = memoryWriteMetricsSnapshot();
    assert.equal(snapshot.counts.processed, 2);
    assert.equal(snapshot.counts.committed, 1);
    assert.equal(snapshot.counts.pendingConfirmation, 1);
    assert.ok(snapshot.counts.duplicatesSkipped >= 2, "第二次提交应计入重复");
    assert.equal(snapshot.counts.sensitiveAutoCommits, 0);
    assert.ok(snapshot.latency.processingMs.p50 >= 0);
    assert.ok(snapshot.latency.processingMs.p95 >= snapshot.latency.processingMs.p50);
    assert.equal(snapshot.byKind.profile_fact?.committed, 1);
  } finally {
    rmSync(filePath.replace(/\\[^\\]+$/, ""), { recursive: true, force: true });
  }
});

test("抽取器版本登记：当前版本在表内，env 可临时覆盖", () => {
  assert.ok(EXTRACTOR_REVISIONS.some((entry) => entry.revision === CURRENT_EXTRACTOR_REVISION));
  const previous = process.env.MEMORY_EXTRACTOR_REVISION;
  try {
    process.env.MEMORY_EXTRACTOR_REVISION = "unified-experiment-1";
    assert.equal(resolveExtractorRevision(), "unified-experiment-1");
  } finally {
    if (previous === undefined) delete process.env.MEMORY_EXTRACTOR_REVISION;
    else process.env.MEMORY_EXTRACTOR_REVISION = previous;
  }
  assert.equal(resolveExtractorRevision(), CURRENT_EXTRACTOR_REVISION);
});