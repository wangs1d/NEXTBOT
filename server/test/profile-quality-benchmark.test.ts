import assert from "node:assert/strict";
import test from "node:test";

import { runProfileQualityBenchmark } from "../src/memory/evaluation/profile-quality-benchmark.js";

const NOW = Date.parse("2026-12-25T12:00:00+08:00");

test("画像写入与生命周期质量基准：新规则严格优于旧规则", () => {
  const report = runProfileQualityBenchmark(NOW);
  // 输出量化摘要，供 CI/人工复核；不依赖随机与外部模型。
  console.log("[profile-quality-benchmark]", JSON.stringify(report));

  assert.equal(report.ok, true);
  // 稳定事实召回不下降
  assert.equal(report.write.current.stableRecall, 1);
  // 噪声写入被压到 0，且旧规则确实会写进去（否则说明样本没有区分度）
  assert.equal(report.write.current.pollutionAccepted, 0);
  assert.ok(report.write.legacy.pollutionAccepted > 0);
  assert.ok(report.write.current.pollutionRate < report.write.legacy.pollutionRate);
  // 动态生命周期整体准确率提升，且活跃习惯不再被统一 90 天误判为现状
  assert.equal(report.freshness.current.correct, report.freshness.total);
  assert.ok(report.freshness.current.correct > report.freshness.legacy.correct);
  assert.ok(report.freshness.legacy.activityStaleMissed >= 1);
  assert.equal(report.freshness.current.activityStaleMissed, 0);
  // 再次确认越多，衰减越慢（同一 8 天前健身：复现 4 次比 1 次更热）
  assert.ok(report.freshness.recurrenceLift > 1.5);
});