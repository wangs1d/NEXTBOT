import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DomainEventOutbox } from "../src/services/domain-event-outbox.js";
import { DomainEventWorker } from "../src/services/domain-event-worker.js";
import {
  IMPORTANT_DATE_EVENT_KINDS,
  ImportantDateEventConsumer,
} from "../src/services/important-date-event-consumer.js";
import { ImportantDateService } from "../src/services/important-date-service.js";
import { ImportantDateStore } from "../src/services/important-date-store.js";
import { ScheduleTaskService } from "../src/services/schedule-task-service.js";
import {
  backgroundRuntime,
  msUntilNextDailyAt,
} from "../src/services/background-scheduler.js";

const TZ = "Asia/Shanghai";
const tmpDb = (prefix: string) => join(tmpdir(), `${prefix}-${randomUUID()}.db`);
const tmpSchedule = () => join(tmpdir(), `nb-bg-schedule-${randomUUID()}.json`);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await sleep(10);
  }
  throw new Error("waitFor timeout");
}

test("后台统一 P0：消息入口 Hook → 持久化 Outbox → Worker 毫秒级消费进重要日子主链路", async () => {
  const store = new ImportantDateStore({ dbPath: tmpDb("nb-imp") });
  const tasks = new ScheduleTaskService({ persistPath: tmpSchedule() });
  const svc = new ImportantDateService({
    store,
    scheduleTaskService: tasks,
    now: () => new Date("2027-12-20T02:00:00Z"),
    timezone: TZ,
  });
  const outbox = new DomainEventOutbox({ dbPath: tmpDb("nb-outbox") });
  const pendingPlans: string[] = [];
  const consumer = new ImportantDateEventConsumer({
    importantDateService: svc,
    addPendingPlan: async (input) => {
      pendingPlans.push(input.title);
    },
  });
  const worker = new DomainEventWorker({
    outbox,
    handler: async (event) => {
      await consumer.handle(event);
    },
    log: () => {},
  });
  worker.start();

  // 1) 用户消息入口 Hook：只入箱（同步），worker 立即唤醒消费
  const actorA = "scan-owner@example.com";
  const enq = outbox.enqueue({
    actorId: actorA,
    kind: IMPORTANT_DATE_EVENT_KINDS.userMessage,
    sourceRef: "message:turn-1",
    payload: { claim: "我妈生日是每年5月20号，记得提醒我" },
  });
  assert.equal(enq.duplicate, false);
  await waitFor(() => svc.list(actorA).length === 1 && outbox.getById(enq.id)?.status === "done");
  const rec = svc.list(actorA)[0]!;
  assert.equal(rec.name, "妈妈");
  assert.equal(rec.source, "scan");
  assert.equal(rec.sourceRef, "message:turn-1");
  assert.equal(outbox.getById(enq.id)!.status, "done");
  assert.equal(outbox.pendingCount(actorA), 0);
  // 消费幂等：同一事件重复入箱 duplicate=true，不重复写入
  const dup = outbox.enqueue({
    actorId: actorA,
    kind: IMPORTANT_DATE_EVENT_KINDS.userMessage,
    sourceRef: "message:turn-1",
    payload: { claim: "我妈生日是每年5月20号，记得提醒我" },
  });
  assert.equal(dup.duplicate, true);
  assert.equal(dup.id, enq.id);

  // 2) 统一抽取候选（LLM 语义）→ source=conversation 最高优先级，不被后续 scan 覆盖
  const actorB = "scan-owner-b@example.com";
  outbox.enqueue({
    actorId: actorB,
    kind: IMPORTANT_DATE_EVENT_KINDS.llmCandidates,
    sourceRef: "conv-llm-1",
    dedupeKey: "unified-extraction",
    payload: {
      candidates: [
        { name: "妈妈", type: "birthday", date: "5月20日", relationship: "母亲", confidence: 0.92 },
      ],
    },
  });
  await waitFor(() => svc.list(actorB).length === 1);
  assert.equal(svc.list(actorB)[0]!.source, "conversation");
  outbox.enqueue({
    actorId: actorB,
    kind: IMPORTANT_DATE_EVENT_KINDS.ledgerClaim,
    sourceRef: "ledger:l-test",
    payload: { ledgerId: "l-test", claim: "我妈生日是5月20号" },
  });
  await waitFor(() => outbox.pendingCount(actorB) === 0);
  assert.equal(svc.list(actorB).length, 1);
  assert.equal(svc.list(actorB)[0]!.source, "conversation", "scan 低优先级不覆盖对话记录");

  // 3) 待定计划走同一个 Outbox 消费 → 唯一草稿入口
  outbox.enqueue({
    actorId: actorA,
    kind: IMPORTANT_DATE_EVENT_KINDS.pendingPlans,
    sourceRef: "conv-pending-1",
    payload: { plans: [{ title: "周末去看电影", note: "待定场次" }] },
  });
  await waitFor(() => pendingPlans.length === 1);
  assert.deepEqual(pendingPlans, ["周末去看电影"]);

  worker.stop();
  backgroundRuntime.cancel("noop-not-exist");
  outbox.close?.();
  store.close?.();
});

test("后台统一 P0：Outbox 崩溃恢复（入箱后未消费，重启新实例继续消费）+ 失败重试 + 死信", async () => {
  // 1) 崩溃恢复：入箱后不 drain，直接新建 Outbox 实例（模拟进程重启）仍能消费
  {
    const path = tmpDb("nb-outbox-crash");
    const first = new DomainEventOutbox({ dbPath: path });
    const id = first.enqueue({
      actorId: "crash-actor@example.com",
      kind: IMPORTANT_DATE_EVENT_KINDS.userMessage,
      sourceRef: "message:crash-1",
      payload: { claim: "我爸生日是3月8号" },
    }).id;
    assert.equal(first.pendingCount(), 1);
    first.close?.();

    const restarted = new DomainEventOutbox({ dbPath: path });
    let handled = 0;
    const res = await restarted.drain(async (evt) => {
      assert.equal(evt.id, id);
      handled += 1;
    });
    assert.equal(handled, 1);
    assert.equal(res.processed, 1);
    assert.equal(res.succeeded, 1);
    assert.equal(restarted.pendingCount(), 0);
    assert.equal(restarted.getById(id)!.status, "done");
  }

  // 2) 失败退避重试 → 达上限进死信 → requeueDead 可重排
  {
    const path = tmpDb("nb-outbox-dead");
    let current = 1_000;
    const outbox = new DomainEventOutbox({
      dbPath: path,
      now: () => current,
      maxAttempts: 3,
      baseBackoffMs: 100,
      maxBackoffMs: 1000,
    });
    const id = outbox.enqueue({
      actorId: "retry-actor@example.com",
      kind: "test.retry",
      sourceRef: "src-1",
      payload: { n: 1 },
    }).id;
    let calls = 0;
    const alwaysFail = async () => {
      calls += 1;
      throw new Error("boom");
    };
    // 第 1 次失败：attempts=1，next_at = now + 100
    let r = await outbox.drain(alwaysFail);
    assert.equal(r.failed, 1);
    assert.equal(r.dead, 0);
    assert.equal(outbox.getById(id)!.attempts, 1);
    assert.equal(outbox.getById(id)!.status, "pending");
    // 未到退避时间：不会立即重试
    r = await outbox.drain(alwaysFail);
    assert.equal(r.processed, 0);
    // 推进时钟 +100 到第 2 次失败
    current += 100;
    r = await outbox.drain(alwaysFail);
    assert.equal(r.processed, 1);
    assert.equal(outbox.getById(id)!.attempts, 2);
    // 推进时钟 +200 到第 3 次失败 → dead
    current += 200;
    r = await outbox.drain(alwaysFail);
    assert.equal(r.dead, 1);
    assert.equal(outbox.getById(id)!.status, "dead");
    assert.equal(outbox.deadCount(), 1);
    assert.equal(calls, 3);

    // 死信重排后成功消费
    assert.equal(outbox.requeueDead(id), 1);
    r = await outbox.drain(async () => {});
    assert.equal(r.succeeded, 1);
    assert.equal(outbox.getById(id)!.status, "done");
  }
});

test("后台统一 P0：BackgroundRuntime 统一注册/立即触发/超时/快照字段/dailyAt 计算", async () => {
  const name = `test-runtime-${randomUUID().slice(0, 8)}`;
  let runs = 0;
  backgroundRuntime.schedule({
    name,
    owner: "test-suite",
    criticality: "high",
    intervalMs: 60_000,
    firstDelayMs: 60_000,
    skipWhenBusy: false,
    run: () => {
      runs += 1;
    },
  });
  const snap1 = backgroundRuntime.snapshot().find((s) => s.name === name)!;
  assert.equal(snap1.owner, "test-suite");
  assert.equal(snap1.criticality, "high");
  assert.equal(snap1.trigger, "interval:60000ms");
  assert.ok(typeof snap1.nextRunAt === "number");
  // 不必等周期：统一入口 trigger 立即跑一次
  const triggered = await backgroundRuntime.trigger(name);
  assert.equal(triggered, true);
  assert.equal(runs, 1);
  assert.equal(backgroundRuntime.snapshot().find((s) => s.name === name)!.runs, 1);
  backgroundRuntime.cancel(name);
  assert.equal(backgroundRuntime.has(name), false);

  // 超时保护：超时记失败并写 lastError，不卡死后续任务
  const slowName = `test-timeout-${randomUUID().slice(0, 8)}`;
  backgroundRuntime.schedule({
    name: slowName,
    owner: "test-suite",
    criticality: "normal",
    intervalMs: 60_000,
    firstDelayMs: 60_000,
    timeoutMs: 25,
    run: async () => {
      await sleep(200);
    },
  });
  await backgroundRuntime.trigger(slowName);
  const slow = backgroundRuntime.snapshot().find((s) => s.name === slowName)!;
  assert.equal(slow.failures, 1);
  assert.match(slow.lastError ?? "", /timeout/i);
  assert.equal(slow.running, false);
  backgroundRuntime.cancel(slowName);

  // dailyAt：下一次本地 HH:MM 的延迟计算（跨天/当天两种）
  const base = new Date(2026, 11, 25, 8, 30, 0, 0).getTime();
  const sameDay = msUntilNextDailyAt("09:00", base);
  assert.equal(sameDay, 30 * 60_000);
  const nextDay = msUntilNextDailyAt("08:00", base);
  const expectedNextDay = new Date(2026, 11, 26, 8, 0, 0, 0).getTime() - base;
  assert.equal(nextDay, expectedNextDay);
});