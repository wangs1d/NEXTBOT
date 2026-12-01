/**
 * 画像批抽取积压指标（backlog 趋势）测试。
 *
 * 覆盖：纯函数聚合（每 actor 取最新、按批次聚合趋势、只列有积压的 actor）
 * 与落盘 round-trip（夜间任务写、路由读）。
 */

import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
  readProfileConsolidationMetrics,
  recordProfileConsolidationRuns,
  summarizeProfileBacklog,
  type ProfileConsolidationRun,
} from "../src/services/profile-consolidation-metrics.js";

function run(partial: Partial<ProfileConsolidationRun> & { actorId: string; batchAt: string }): ProfileConsolidationRun {
  return {
    processed: 0,
    segments: 1,
    backlogTurns: 0,
    backlogChars: 0,
    backlogDays: 0,
    extractionFailed: false,
    ...partial,
  };
}

test("summarizeProfileBacklog: 空记录 → 明确表示从未运行", () => {
  const snap = summarizeProfileBacklog([]);
  assert.equal(snap.updatedAt, null);
  assert.equal(snap.lastBatchAt, null);
  assert.equal(snap.actorsWithBacklog, 0);
  assert.equal(snap.totalBacklogTurns, 0);
  assert.deepEqual(snap.trend, []);
});

test("summarizeProfileBacklog: 每个 actor 取最新一批，只列有积压的，按天数降序", () => {
  const runs = [
    // 同一 actor 两批：旧的积压 30，新的积压归零 → 当前应以归零为准
    run({ actorId: "a", batchAt: "2026-11-30T03:00:00.000Z", backlogTurns: 30, backlogChars: 3000, backlogDays: 5 }),
    run({ actorId: "a", batchAt: "2026-12-01T03:00:00.000Z", backlogTurns: 0, processed: 20 }),
    // 另一个 actor 仍有积压，且更久
    run({ actorId: "b", batchAt: "2026-12-01T03:00:00.000Z", backlogTurns: 12, backlogChars: 900, backlogDays: 9 }),
  ];
  const snap = summarizeProfileBacklog(runs, "2026-12-01T03:05:00.000Z");

  assert.equal(snap.actorsWithBacklog, 1, "a 已追平，不应计入");
  assert.equal(snap.actors[0]!.actorId, "b");
  assert.equal(snap.totalBacklogTurns, 12);
  assert.equal(snap.maxBacklogDays, 9);
  assert.equal(snap.lastBatchAt, "2026-12-01T03:00:00.000Z");
});

test("summarizeProfileBacklog: 趋势按批次聚合，同批多 actor 相加", () => {
  const runs = [
    run({ actorId: "a", batchAt: "2026-11-30T03:00:00.000Z", backlogTurns: 10 }),
    run({ actorId: "b", batchAt: "2026-11-30T03:00:00.000Z", backlogTurns: 5 }),
    run({ actorId: "a", batchAt: "2026-12-01T03:00:00.000Z", backlogTurns: 2 }),
    run({ actorId: "b", batchAt: "2026-12-01T03:00:00.000Z", backlogTurns: 0 }),
  ];
  const snap = summarizeProfileBacklog(runs);

  assert.equal(snap.trend.length, 2, "两天 → 两个批次点");
  assert.deepEqual(snap.trend[0], {
    batchAt: "2026-11-30T03:00:00.000Z",
    backlogTurns: 15,
    backlogChars: 0,
    actors: 2,
  });
  assert.equal(snap.trend[1]!.backlogTurns, 2, "趋势要能看出积压在缩小");
});

test("落盘 round-trip：夜间写、路由读，重启后趋势仍在", async () => {
  const dir = await mkdtemp(join(tmpdir(), "profile-metrics-"));
  const file = join(dir, "metrics.json");
  try {
    await recordProfileConsolidationRuns(
      [
        run({ actorId: "a", batchAt: "2026-12-01T03:00:00.000Z", backlogTurns: 7, backlogDays: 3 }),
        run({ actorId: "b", batchAt: "2026-12-01T03:00:00.000Z", processed: 12 }),
      ],
      file,
    );
    const stored = await readProfileConsolidationMetrics(file);
    assert.equal(stored.runs.length, 2);
    assert.ok(stored.updatedAt);

    // 第二批追加而不是覆盖
    await recordProfileConsolidationRuns(
      [run({ actorId: "a", batchAt: "2026-12-02T03:00:00.000Z", backlogTurns: 0 })],
      file,
    );
    const snap = summarizeProfileBacklog((await readProfileConsolidationMetrics(file)).runs);
    assert.equal(snap.trend.length, 2, "两晚两个批次点");
    assert.equal(snap.actorsWithBacklog, 0, "a 已追平");
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});

test("坏文件不抛错：读侧退回空表", async () => {
  const dir = await mkdtemp(join(tmpdir(), "profile-metrics-bad-"));
  const file = join(dir, "broken.json");
  try {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(file, "{ not json", "utf8");
    const stored = await readProfileConsolidationMetrics(file);
    assert.deepEqual(stored.runs, []);
    // 写入仍应成功（覆盖坏文件），不能因为旧文件坏就永久写不进去
    await recordProfileConsolidationRuns([run({ actorId: "a", batchAt: "2026-12-01T03:00:00.000Z" })], file);
    assert.equal((await readProfileConsolidationMetrics(file)).runs.length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});
