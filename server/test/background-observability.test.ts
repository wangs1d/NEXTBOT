import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  backgroundRuntime,
  msUntilNextDailyAt,
} from "../src/services/background-scheduler.js";
import {
  DomainEventOutbox,
  getActiveDomainEventOutbox,
  setActiveDomainEventOutbox,
} from "../src/services/domain-event-outbox.js";
import { ContentSourceRegistry } from "../src/proactivity/intel/content-source-registry.js";
import { GoalNightlyJob } from "../src/proactivity/goal-nightly.js";
import { NightlyRhythmAnalyzer } from "../src/rhythm/nightly-rhythm-analyzer.js";
import type { IntelIngestInput } from "../src/proactivity/intel/intel-types.js";

test("降噪：GoalNightly 与夜间节律分析改用 dailyAt 定点触发", () => {
  const goal = new GoalNightlyJob({
    introspector: {} as never,
    listActors: () => [],
    emit: () => {},
    hourOfDay: 22,
    env: {},
    log: () => {},
  });
  goal.start();
  const goalSnap = backgroundRuntime.snapshot().find((t) => t.name === "proactivity-goal-nightly");
  assert.ok(goalSnap);
  assert.equal(goalSnap.trigger, "daily@22:00");
  assert.equal(goalSnap.intervalMs, 1000);
  goal.stop();

  const rhythm = new NightlyRhythmAnalyzer({
    engine: { getProfile: () => null, runAnalysis: async () => {} } as never,
    listActorIds: () => [],
  });
  rhythm.start();
  const rhythmSnap = backgroundRuntime.snapshot().find((t) => t.name === "nightly-rhythm-analyzer");
  assert.ok(rhythmSnap);
  assert.equal(rhythmSnap.trigger, "daily@03:05");
  assert.ok(rhythmSnap.nextRunAt !== null);
  rhythm.stop();
});

test("真实收数：内容源 hook/poll 统计能算出成功率、入板条数、跳过与最近错误", async () => {
  const ingested: IntelIngestInput[] = [];
  let now = 1_700_000_000_000;
  let fail = true;
  let polls = 0;
  const reg = new ContentSourceRegistry({
    nowFn: () => now,
    actors: () => ["u1"],
    ingest: (input) => {
      ingested.push(input);
    },
  });

  reg.registerSource({
    id: "rss",
    label: "测试 RSS",
    transport: "poll",
    fallbackReason: "上游无 webhook",
    cadenceMs: 60_000,
    async poll() {
      polls += 1;
      if (fail) throw new Error("source 503");
      return [{ title: "文章", text: "新内容", date: new Date(now).toISOString() }];
    },
  });
  reg.registerSource({
    id: "webhook",
    label: "测试 Webhook",
    transport: "hook",
  });
  reg.registerSource({
    id: "probe_only",
    label: "条件预检源",
    transport: "poll",
    fallbackReason: "远端支持条件请求",
    cadenceMs: 60_000,
    probe: () => false,
    poll: () => {
      throw new Error("probe=false 时不应 poll");
    },
  });

  // 第一次：rss 失败；probe_only 预检没变化→跳过
  await reg.tick();
  assert.equal(polls, 1);
  let m = reg.metrics();
  assert.equal(m.pollAttempts, 1);
  assert.equal(m.pollFailures, 1);
  assert.equal(m.pollSuccess, 0);
  assert.equal(m.successRate, 0);
  assert.equal(m.probeChecks, 1);
  assert.equal(m.probeSkipped, 1);
  assert.equal(m.lastError, "source 503");

  // 超过错误空轮后的退避（120s）恢复，poll 成功并真正入板 1 条
  fail = false;
  now += 121_000;
  await reg.tick();
  assert.equal(polls, 2);
  assert.equal(ingested.length, 1);
  assert.equal(ingested[0]!.source, "custom:rss");
  m = reg.metrics();
  assert.equal(m.pollAttempts, 2);
  assert.equal(m.pollSuccess, 1);
  assert.equal(m.pollFailures, 1);
  assert.equal(m.successRate, 0.5);
  assert.equal(m.ingested, 1);

  // hook 推送：1 条成功 + 1 条缺 actorId 被拒，成功入板才计数
  const accepted = reg.notify("webhook", [
    { actorId: "u1", title: "日历", text: "明天开会" },
    { actorId: "", title: "坏数据", text: "缺归属" },
  ]);
  assert.equal(accepted, 1);
  assert.equal(ingested.length, 2);
  const hookStatus = reg.list().find((s) => s.id === "webhook")!;
  assert.equal(hookStatus.pushAccepted, 1);
  assert.equal(hookStatus.pushRejected, 1);
  assert.equal(hookStatus.ingested, 1);
  assert.match(hookStatus.lastError ?? "", /缺少 actorId/);
  m = reg.metrics();
  assert.equal(m.hookSources, 1);
  assert.equal(m.pollSources, 2);
  assert.equal(m.pushAccepted, 1);
  assert.equal(m.pushRejected, 1);
  assert.equal(m.ingested, 2);
});

test("Outbox 运行态统计：done/dead 成功率、积压与按事件类型拆分", async () => {
  const outbox = new DomainEventOutbox({
    dbPath: join(tmpdir(), `nb-outbox-stats-${randomUUID()}.db`),
    maxAttempts: 1,
  });
  setActiveDomainEventOutbox(outbox);
  try {
    const ok = outbox.enqueue({
      actorId: "u-stats@example.com",
      kind: "important_date.user_message",
      sourceRef: "message:ok",
      payload: { claim: "我妈生日是每年5月20号" },
    });
    // 先消费成功事件
    await outbox.drain(async () => {});
    // 再入箱第二个事件并让消费失败进死信（maxAttempts=1）
    const bad = outbox.enqueue({
      actorId: "u-stats@example.com",
      kind: "pending_plan.candidates",
      sourceRef: "message:bad",
      payload: { plans: [{ title: "坏计划" }] },
    });
    await outbox.drain(async (event) => {
      if (event.id === bad.id) throw new Error("consumer down");
    });
    const stats = getActiveDomainEventOutbox()!.stats("u-stats@example.com");
    assert.equal(stats.total, 2);
    assert.equal(stats.done, 1);
    assert.equal(stats.dead, 1);
    assert.equal(stats.pending, 0);
    assert.equal(stats.successRate, 0.5);
    assert.ok(stats.oldestOpenAt !== null);
    assert.equal(stats.byKind["important_date.user_message"]!.done, 1);
    assert.equal(stats.byKind["pending_plan.candidates"]!.dead, 1);
    assert.equal(outbox.getById(ok.id)!.status, "done");
    assert.equal(outbox.getById(bad.id)!.status, "dead");
  } finally {
    setActiveDomainEventOutbox(null);
    outbox.close();
  }
});

test("BackgroundRuntime 成功率和 dailyAt 下一次触发时间可观测", async () => {
  const name = `obs-rate-${randomUUID().slice(0, 8)}`;
  let attempt = 0;
  backgroundRuntime.schedule({
    name,
    owner: "test",
    criticality: "normal",
    intervalMs: 60_000,
    firstDelayMs: 60_000,
    run: () => {
      attempt += 1;
      if (attempt === 1) throw new Error("first failed");
    },
  });
  try {
    assert.equal(await backgroundRuntime.trigger(name), true);
    assert.equal(await backgroundRuntime.trigger(name), true);
    const snap = backgroundRuntime.snapshot().find((t) => t.name === name)!;
    assert.equal(snap.successes, 1);
    assert.equal(snap.attempts, 2);
    assert.equal(snap.failures, 1);
    assert.equal(snap.successRate, 0.5);
    assert.ok(snap.lastSuccessAt !== null);
  } finally {
    backgroundRuntime.cancel(name);
  }

  // dailyAt 的 nextRunAt 应该指向下一个本地 HH:MM，而不是 60s 后
  const from = new Date(2026, 11, 25, 10, 30, 0, 0).getTime();
  const delay = msUntilNextDailyAt("22:00", from);
  assert.equal(delay, 11.5 * 3600_000);
});