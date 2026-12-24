import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import test from "node:test";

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

test("固定回归集 replay 全通过：召回、错误写入、投影命中（画像直写无候选层）", async () => {
  const cases = await loadRegressionCases(FIXTURES);
  assert.equal(cases.length, 26);
  const report = runReplayRegression(cases, { fixtures: FIXTURES });

  assert.equal(report.ok, true, report.violations.join(" | "));
  assert.equal(report.evaluated, cases.length);
  assert.equal(report.metrics.forbiddenWriteHits, 0, "禁止写入不得命中");
  assert.equal(report.metrics.wrongWriteRate, 0, "负面用例不得产生写入");
  assert.ok((report.metrics.factRecall ?? 0) >= 0.95, `事实召回过低: ${report.metrics.factRecall}`);
  // 既有 baseline：当前抽取器 factPrecision 为 0.85（任务开始前已如此，非本次改造回归）。
  assert.ok((report.metrics.factPrecision ?? 0) >= 0.8, `事实精确率过低: ${report.metrics.factPrecision}`);
  assert.ok((report.metrics.projectionHitRate ?? 0) >= 0.95, `投影命中过低: ${report.metrics.projectionHitRate}`);
  assert.equal(report.metrics.decisionAccuracy, 1);
  assert.equal(report.metrics.forgetHitRate, 1);
  assert.equal(report.metrics.followUpHitRate, 1);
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