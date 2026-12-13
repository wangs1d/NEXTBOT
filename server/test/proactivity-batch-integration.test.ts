import assert from "node:assert/strict";
import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BriefingEvaluator } from "../src/proactivity/briefing-evaluator.js";
import { ProactivePipeline } from "../src/proactivity/proactive-pipeline.js";
import { ProactiveDeliveryService } from "../src/proactivity/delivery-service.js";
import { FrequencyGovernor } from "../src/proactivity/frequency-governor.js";
import { PresenceService } from "../src/proactivity/presence-service.js";
import { OutcomeStore } from "../src/proactivity/outcome-store.js";
import { SourceStore } from "../src/proactivity/source-store.js";
import { DiscoveryLayer } from "../src/proactivity/discovery-layer.js";
import { ProactiveReviewStore } from "../src/proactivity/review-store.js";
import { attachProactiveMemoryLifecycle } from "../src/proactivity/memory-lifecycle-bridge.js";
import { admitProactiveMemory, readProactiveMemories } from "../src/proactivity/memory-context.js";
import { getMemoryComponents, registerMemoryComponents } from "../src/agentic-memory/index.js";
import { StructuredFactStore } from "../src/agentic-memory/structured-fact-store.js";
import { makeEvidence, type ClaimMetadata } from "../src/agentic-memory/claim-metadata.js";
import { MemoryLifecycleService } from "../src/agentic-memory/memory-lifecycle-controller.js";
import { MemoryLifecycleOpStore } from "../src/agentic-memory/memory-lifecycle-ops.js";
import { IntelService } from "../src/proactivity/intel/intel-service.js";
import type { MemoryContextCandidate } from "../src/agent/memory-context-candidate.js";
import type { PushInput, MobilePushChannel } from "../src/proactivity/mobile-push-service.js";
import type { ProactiveProposal } from "../src/proactivity/pipeline-types.js";

const T0 = new Date(2026, 11, 4, 12).getTime();
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
function fact(over: Partial<ProactiveProposal> = {}): ProactiveProposal {
  return { proposalId: "p1", actorId: "u1", kind: "intel", tier: "social", importance: "high",
    dedupKey: "mail:1", sourceKey: "mail:1", source: "mail", sourceVersion: 1, title: "会议改期",
    summary: "会议改到明天下午三点", directText: "王哥，会议改到明天下午三点。", createdAt: T0,
    originAt: T0, evidence: ["mail:1"], ...over };
}
function harness(t: TestContext, opts: { ws?: boolean; online?: boolean; mobile?: boolean; push?: MobilePushChannel } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "batch-integration-"));
  const clock = { value: T0 };
  const frames: unknown[] = [], history: ProactiveProposal[] = [], prompts: string[] = [];
  const eligibility = { allowed: true };
  const presence = new PresenceService();
  if (opts.online !== false) presence.markConnected("u1", T0);
  const sources = new SourceStore({ dataPath: dir, nowFn: () => clock.value });
  const discovery = new DiscoveryLayer({ store: sources, nowFn: () => clock.value });
  let evaluator!: BriefingEvaluator;
  const pipeline = new ProactivePipeline({ dataPath: dir, nowFn: () => clock.value,
    governor: new FrequencyGovernor({ ignoreEnv: true }), presence, lastConversationAt: () => null,
    suppression: { isSuppressed: () => ({ suppressed: false, reason: "" }) },
    delivery: new ProactiveDeliveryService({ trySend: (_actor, json) => {
      if (opts.ws === false) return false;
      frames.push(JSON.parse(json));
      // The frozen message must already be durable before notification leaves.
      assert.equal(evaluator.store.messages().length, 1);
      return true;
    } }), outcomes: new OutcomeStore(join(dir, "outcomes.json")), discovery,
    isMobileOnline: () => opts.mobile !== false, mobilePush: opts.push,
    batchIntake: (p) => evaluator.intakeProposal(p), validateReviewed: (p) => evaluator.validateProposal(p),
    onReviewReceipt: (p, state) => evaluator.receipt(p, state),
    onSpoken: (p) => { history.push(p); }, historyLanding: { land: () => "landed" },
  });
  evaluator = new BriefingEvaluator({ path: join(dir, "briefings.json"), now: () => clock.value,
    windowMsOf: () => 0, revision: () => "memory-v1", eligible: () => eligibility.allowed,
    context: async () => ({ revision: "memory-v1", memories: [], current: {} }),
    submit: (p) => pipeline.submitProposal(p), review: async (prompt) => {
      prompts.push(prompt);
      const input = JSON.parse(prompt.split("\n").at(-1)!) as { findings: Array<{ id: string; source: string }> };
      const used = input.findings.filter((f) => f.source !== "noise").map((f) => f.id);
      return JSON.stringify({ message: used.length ? "王哥，会议改到明天下午三点，包裹也已到站。" : "",
        usedFindingIds: used, usedMemoryIds: [],
        dispositions: Object.fromEntries(input.findings.map((f) => [f.id, used.includes(f.id) ? "selected" : "silent"])) });
    } });
  t.after(async () => { await pipeline.stop(); await evaluator.stop(); rmSync(dir, { recursive: true, force: true }); });
  return { dir, clock, pipeline, evaluator, sources, history, frames, prompts, eligibility };
}

test("真实管道：三个来源先入批次，一次成稿仅消费采用项，通知前已持久化正文", async (t) => {
  const h = harness(t);
  for (const [n, source, content] of [[1, "mail", "会议改到明天下午三点"], [2, "parcel", "包裹已到站"], [3, "noise", "促销广告"]] as const) {
    const finding = h.sources.noteFinding({ actorId: "u1", subject: `s${n}`, source, content })!;
    const result = h.pipeline.submitProposal(fact({ dedupKey: `${source}:${n}`, sourceKey: `${source}:${n}`, source,
      summary: content, subject: `s${n}`, findingFingerprints: [finding.fingerprint] }));
    assert.equal(result.verdict, "deferred");
  }
  assert.equal(h.frames.length, 0);
  await h.evaluator.flush();
  assert.equal(h.prompts.length, 1);
  assert.equal(h.history.length, 1);
  assert.equal(h.history[0]!.usedFindingIds?.length, 2);
  assert.equal(h.history[0]!.directText?.match(/王哥/g)?.length, 1);
  assert.equal(h.sources.allUnconsumedFindings("u1", 10).length, 1);
  await h.evaluator.flush(); h.pipeline.flushDue(h.clock.value);
  assert.equal(h.prompts.length, 1); assert.equal(h.history.length, 1);
});

test("提醒快路径：明确提醒不等待普通批次、不增加模型调用", async (t) => {
  const h = harness(t, { ws: false, online: false });
  const result = h.pipeline.submitProposal(fact({ kind: "schedule_reminder", source: "schedule", tier: "must" }));
  assert.ok(!result.reasonChain.includes("batch_review_pending"));
  assert.equal(h.evaluator.snapshot().length, 0); assert.equal(h.prompts.length, 0);
});

test("发送竞态与失败重试：消息先落历史，批次保持待发，重试同正文和 deliveryId", async (t) => {
  const pushes: PushInput[] = [];
  const push: MobilePushChannel = { hasChannel: () => true, push: async (input) => {
    pushes.push(input); return pushes.length === 1 ? { ok: false, reason: "503" } : { ok: true, provider: "test" };
  } };
  const h = harness(t, { ws: false, push });
  h.pipeline.submitProposal(fact()); await h.evaluator.flush(); await turn();
  assert.equal(pushes.length, 1);
  // 主流 IM「消息与通知分离」（2026-12-13）：消息在投递之前就已落库，通知失败
  // 只影响「有没有被提醒」，聊天记录里这条消息已经存在。
  assert.equal(h.history.length, 1, "消息先落历史，通知失败不丢消息");
  assert.equal(h.evaluator.store.messages()[0]?.state, "handed_off", "仲裁通过不等于投递成功");
  h.clock.value += 60_001;
  h.pipeline.flushDue(h.clock.value); await turn();
  assert.equal(pushes.length, 2); assert.equal(h.prompts.length, 1); assert.equal(h.history.length, 1, "重试成功不重复落历史");
  assert.equal(pushes[0]!.deliveryId, pushes[1]!.deliveryId);
  assert.equal(pushes[0]!.body, pushes[1]!.body);
  assert.equal(h.evaluator.store.messages().length, 0);
  assert.equal((h.evaluator.store.inspect().findings[0] as { state: string }).state, "reported");
});

test("离线推送在途防重复；停机等待通道结果结算再关闭存储", async (t) => {
  let done!: (result: { ok: true; provider: string }) => void;
  let pushes = 0;
  const h = harness(t, { ws: false, push: { hasChannel: () => true, push: () => {
    pushes++; return new Promise((resolve) => { done = resolve; });
  } } });
  h.pipeline.submitProposal(fact()); await h.evaluator.flush();
  h.clock.value += 60_001; h.pipeline.flushDue(h.clock.value);
  assert.equal(pushes, 1);
  let stopped = false;
  const stop = h.pipeline.stop().then(() => { stopped = true; });
  await turn(); assert.equal(stopped, false);
  done({ ok: true, provider: "test" }); await stop;
  assert.equal(h.history.length, 1); assert.equal(h.evaluator.store.messages().length, 0);
});

test("桌面送达、手机离线补推复用同批身份，不重复历史", async (t) => {
  const pushes: PushInput[] = [];
  const h = harness(t, { mobile: false, push: { hasChannel: () => true, push: async (input) => {
    pushes.push(input); return { ok: true, provider: "test" };
  } } });
  h.pipeline.submitProposal(fact()); await h.evaluator.flush(); await turn();
  assert.equal(pushes.length, 1); assert.equal(h.history.length, 1);
  assert.equal(pushes[0]!.title, "提醒", "无标题聊天正文仍满足厂商推送的非空标题要求");
  assert.equal(pushes[0]!.deliveryId, `d_${h.history[0]!.reviewedBatchId}`);
});

test("冻结之后来源被关闭，延迟投递之前再次核验而丢弃", async (t) => {
  const h = harness(t, { ws: false, online: false });
  h.pipeline.submitProposal(fact()); await h.evaluator.flush();
  assert.equal(h.evaluator.store.messages().length, 1);
  h.eligibility.allowed = false; h.clock.value += 60_001;
  h.pipeline.flushDue(h.clock.value);
  assert.equal(h.evaluator.store.messages().length, 0); assert.equal(h.history.length, 0);
});

test("真实记忆生命周期接线：入队即阻断，执行器尚未运行，重启/重扫仍不能复活", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "proactive-barrier-"));
  const db = new Database(":memory:");
  const operations = new MemoryLifecycleOpStore(db);
  let review = new ProactiveReviewStore(join(dir, "review.sqlite"));
  const remove = attachProactiveMemoryLifecycle(review, () => T0 + 1);
  t.after(() => { remove(); operations.close(); review.close(); rmSync(dir, { recursive: true, force: true }); });
  review.intake(fact(), T0);
  const service = new MemoryLifecycleService(operations, async () => { throw new Error("executor must not run during enqueue"); });
  service.enqueue({ opId: "forget-meeting", actorId: "u1", intent: "forget", target: { kind: "keyword", key: "会议" } });
  assert.equal(review.pending(T0 + 2).length, 0);
  assert.ok(operations.get("forget-meeting"));
  remove(); review.close(); review = new ProactiveReviewStore(join(dir, "review.sqlite"));
  assert.equal(review.intake(fact({ createdAt: T0 + 2 }), T0 + 2), undefined);
  assert.ok(review.intake(fact({ actorId: "u2" }), T0 + 2));
});

test("清空全部记忆同步废弃旧批次；其他用户和清空后的新事实仍可进入", async (t) => {
  const review = new ProactiveReviewStore();
  const operations = new MemoryLifecycleOpStore(new Database(":memory:"));
  const remove = attachProactiveMemoryLifecycle(review, () => T0 + 1);
  t.after(() => { remove(); review.close(); operations.close(); });
  review.intake(fact(), T0);
  const service = new MemoryLifecycleService(operations);
  await service.pauseActor("u1");
  assert.equal(review.pending(T0 + 2).length, 0);
  assert.equal(review.intake(fact(), T0 + 2), undefined);
  assert.ok(review.intake(fact({ originAt: T0 + 2, sourceVersion: 2 }), T0 + 2));
  assert.ok(review.intake(fact({ actorId: "u2" }), T0 + 2));
});

test("来源消费与预留持久化：同文同主题跨用户独立，重启不重新暴露已消费项", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "finding-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SourceStore({ dataPath: dir, nowFn: () => T0 });
  const a = store.noteFinding({ actorId: "a", subject: "会议", source: "email", content: "会议已改期" })!;
  const b = store.noteFinding({ actorId: "b", subject: "会议", source: "email", content: "会议已改期" })!;
  const c = store.noteFinding({ actorId: "c", subject: "会议", source: "email", content: "会议已改期" })!;
  assert.notEqual(a.fingerprint, b.fingerprint);
  store.commitFindings([a.fingerprint]); store.reserveFindings([b.fingerprint], T0 + 60_000);
  const restored = new SourceStore({ dataPath: dir, nowFn: () => T0 }); restored.loadRecent();
  assert.equal(restored.allUnconsumedFindings("a").length, 0);
  assert.equal(restored.allUnconsumedFindings("b").length, 0);
  assert.equal(restored.allUnconsumedFindings("c")[0]!.fingerprint, c.fingerprint);
});

test("后台记忆准入：only_when_asked、过去/计划、未核实、敏感和玩笑均不能作主动背景", () => {
  const current: MemoryContextCandidate = { id: "m1", source: "fact", section: "state", field: "称呼", text: "称呼：王哥",
    temporal: "current", relevance: 1, reason: "background", metadata: { epistemicStatus: "self_reported", verification: "grounded",
      evidence: [makeEvidence({ id: "user-address", text: "叫我王哥", role: "user" }, "叫我王哥")!] } };
  assert.equal(admitProactiveMemory(current), true);
  assert.equal(admitProactiveMemory({ ...current, metadata: { ...current.metadata!, evidence: [] } }), false);
  assert.equal(admitProactiveMemory({ ...current, explicit: true, metadata: { ...current.metadata!, usagePolicy: "only_when_asked" } }), false);
  for (const temporal of ["past", "upcoming"] as const) assert.equal(admitProactiveMemory({ ...current, temporal }), false);
  assert.equal(admitProactiveMemory({ ...current, metadata: { ...current.metadata!, epistemicStatus: "unverified" } }), false);
  assert.equal(admitProactiveMemory({ ...current, field: "近况", text: "用户的疾病诊断是..." }), false);
  assert.equal(admitProactiveMemory({ ...current, kind: "joke" }), false);
});

test("权威事实库召回：只读取本人有效背景，保持记忆 ID 和时间，旧病情不进入", () => {
  const db = new Database(":memory:");
  const facts = new StructuredFactStore(db);
  const previous = { ...getMemoryComponents() };
  registerMemoryComponents({ factStore: facts, understandingStore: null });
  try {
    const metadata = (text: string): ClaimMetadata => ({ epistemicStatus: "self_reported", verification: "grounded",
      evidence: [makeEvidence({ id: text, text, role: "user" }, text)!] });
    const add = (field: string, value: string, over: Partial<Parameters<typeof facts.applyFact>[0]> = {}) =>
      facts.applyFact({ actorId: "memory-user", field, value, confidence: 0.9, metadata: metadata(`${field}${value}`), ...over })?.fact;
    const address = add("称呼", "王哥");
    const city = add("居住地", "成都");
    add("职业", "教师", { temporal: "past" });
    add("健康状态", "感冒刚好", { category: "health" });
    add("技术栈", "私密偏好", { category: "preference", metadata: { ...metadata("私密偏好"), usagePolicy: "only_when_asked" } });
    add("当前计划", "未核实信息", { category: "preference", metadata: { ...metadata("未核实信息"), verification: "needs_review" } });
    add("称呼", "其他用户", { actorId: "another-user" });
    const result = readProactiveMemories("memory-user", "居住地附近有新活动，职业和健康状态待复核");
    assert.deepEqual(new Set(result.map((m) => m.id)), new Set([address!.id, city!.id]));
    assert.ok(result.every((m) => !!m.updatedAt));
    assert.ok(!JSON.stringify(result).includes("感冒"));
  } finally { registerMemoryComponents(previous); db.close(); }
});

test("遗忘执行器尚未运行时，新批次也不能重新读取被遗忘的记忆背景", async (t) => {
  const store = new ProactiveReviewStore();
  store.invalidate("u1", "forget-health", ["感冒"], T0);
  const prompts: string[] = [];
  const evaluator = new BriefingEvaluator({ store, now: () => T0 + 2, windowMsOf: () => 0,
    revision: () => "unchanged-authoritative-memory",
    context: async () => ({ revision: "unchanged-authoritative-memory", memories: [
      { id: "old-health", text: "感冒刚好", updatedAt: new Date(T0 - 60_000).toISOString() },
      { id: "address", text: "称呼：王哥" },
    ], current: {} }), submit: () => {}, review: async (prompt) => {
      prompts.push(prompt);
      const input = JSON.parse(prompt.split("\n").at(-1)!) as { findings: Array<{ id: string }> };
      return JSON.stringify({ message: "", usedFindingIds: [], usedMemoryIds: [],
        dispositions: Object.fromEntries(input.findings.map((f) => [f.id, "silent"])) });
    } });
  t.after(() => evaluator.stop());
  evaluator.intakeProposal(fact({ originAt: T0 + 1, summary: "包裹已到站" }));
  await evaluator.flush();
  assert.equal(prompts.length, 1);
  assert.ok(!prompts[0]!.includes("感冒")); assert.ok(prompts[0]!.includes("称呼：王哥"));
});

test("重放旧版本与乱序版本均不能作废已接收的新事实", () => {
  const store = new ProactiveReviewStore();
  try {
    const old = store.intake(fact(), T0);
    const fresh = store.intake(fact({ sourceVersion: 3, summary: "会议改到周六" }), T0 + 1);
    assert.equal(store.intake(fact(), T0 + 2), old);
    store.intake(fact({ sourceVersion: 2, summary: "会议改到周五" }), T0 + 3);
    assert.deepEqual(store.pending(T0 + 3).map((f) => f.id), [fresh]);
  } finally { store.close(); }
});

test("Intel 原始来源按用户隔离：同事件只合并本人，无独立 judge/compose 或虚假已送达", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "intel-raw-"));
  const batches: string[] = [];
  const service = new IntelService({ dataPath: dir, nowFn: () => T0, presence: { getPresence: () => "active" },
    inConversation: () => false, actors: () => [], autoTicker: false, batchDelayMs: 60_000,
    judge: async () => { throw new Error("unexpected per-source review"); },
    compose: async () => { throw new Error("unexpected per-source compose"); },
    deliver: async () => { throw new Error("unexpected direct delivery"); },
    enqueueFinding: (entry) => { batches.push(entry.actorId); return true; } });
  t.after(() => { service.stop(); rmSync(dir, { recursive: true, force: true }); });
  const raw = { source: "email", externalId: "same-event", title: "会议变更", text: "会议改为明天三点" };
  const a = service.ingest({ actorId: "a", ...raw })!;
  const b = service.ingest({ actorId: "b", ...raw })!;
  assert.notEqual(a.id, b.id);
  await service.evaluate("a"); await service.evaluate("b");
  assert.deepEqual(batches, ["a", "b"]);
  assert.equal(service.store.stats().batched, 2); assert.equal(service.store.stats().dropped, 0);
  assert.equal(service.store.historyFor().length, 0);
  service.ingest({ actorId: "a", ...raw }); await service.evaluate("a");
  // The source must not turn an identical re-scan into a new version.
  assert.equal(service.store.get(a.id)?.version, 1);
  assert.deepEqual(batches, ["a", "b"]);
});

test("评审投递成功写回 intel 墓碑：同一事件重来不再入板不再推送", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "intel-review-dedup-"));
  const clock = { value: T0 };
  const enqueued: string[] = [];
  let evaluator!: BriefingEvaluator;
  const intel = new IntelService({
    dataPath: dir, nowFn: () => clock.value, autoTicker: false, batchDelayMs: 60_000,
    presence: { getPresence: () => "active" }, inConversation: () => false, actors: () => [],
    judge: async () => { throw new Error("unexpected judge"); },
    compose: async () => { throw new Error("unexpected compose"); },
    deliver: async () => { throw new Error("unexpected deliver"); },
    enqueueFinding: (entry) => {
      enqueued.push(entry.id);
      evaluator.intakeProposal({
        proposalId: `intel:${entry.id}:${entry.version}`, actorId: entry.actorId, kind: "intel",
        tier: "social", importance: "medium", dedupKey: `intel:${entry.id}`,
        sourceKey: `intel:${entry.id}`, sourceVersion: entry.version,
        title: entry.raw.title, summary: entry.detail || entry.brief, evidence: entry.refs,
        createdAt: entry.receivedAt, originAt: entry.receivedAt, source: "intel_service",
      });
      return true;
    },
  });
  evaluator = new BriefingEvaluator({
    now: () => clock.value, windowMsOf: () => 0,
    revision: () => "v1",
    context: async () => ({ revision: "v1", memories: [], current: {} }),
    submit: (p) => {
      // 模拟统一管道投递成功 → onReviewReceipt → receipt
      evaluator.receipt(p, "delivered");
      return { proposal: p, verdict: "delivered", reasonChain: [] };
    },
    review: async (prompt) => {
      const input = JSON.parse(prompt.split("\n").at(-1)!) as { findings: Array<{ id: string }> };
      const used = input.findings.map((f) => f.id);
      return JSON.stringify({
        message: used.length ? "王哥，会议改到明天下午三点。" : "",
        usedFindingIds: used, usedMemoryIds: [],
        dispositions: Object.fromEntries(input.findings.map((f) => [f.id, "selected"])),
      });
    },
    onDelivered: (ids, message) => { intel.markReviewedDelivered(ids, message); },
  });
  t.after(async () => { intel.stop(); await evaluator.stop(); rmSync(dir, { recursive: true, force: true }); });

  const raw = { actorId: "u1", source: "email", externalId: "evt-1", title: "会议变更", text: "会议改到明天三点" };
  const first = intel.ingest(raw)!;
  assert.ok(first);
  await intel.evaluate("u1");
  assert.deepEqual(enqueued, [first.id]);
  assert.equal(intel.store.get(first.id)?.state, "batched");

  await evaluator.flush(clock.value);
  // 投递成功回执后：intel 条目移出面板、写历史与墓碑（Muse 范式）
  assert.equal(intel.store.get(first.id), undefined);
  assert.equal(intel.store.historyFor().length, 1);
  assert.ok(intel.store.wasSaid(first.eventKey));

  // 同一事件重来：入口墓碑直接挡住，不再入板、不再评审推送
  assert.equal(intel.ingest(raw), null);
  await intel.evaluate("u1");
  assert.deepEqual(enqueued, [first.id]);
});

test("评审推送键锚定事实源：跨实例/新批次重新评审同一事件仍得同一 dedupKey", async (t) => {
  // 缺口回归：batch.id 是 randomUUID，若推送键用它，进程重启卡在投递与回执之间、
  // 或墓碑回写失败后同事件重评审，会生成新键 → 系统推送账本挡不住 → 重复弹窗。
  // 现在键锚在 used finding id 上（同一 sourceKey+version 跨实例恒定）。
  const dir = mkdtempSync(join(tmpdir(), "review-key-stable-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const submitted: string[] = [];

  // 两次独立实例模拟「重启后新批次」：同一 sourceKey+version → finding id 相同
  for (let round = 0; round < 2; round++) {
    const clock = { value: T0 };
    const evaluator = new BriefingEvaluator({
      path: join(dir, `briefings-${round}.json`), now: () => clock.value, windowMsOf: () => 0,
      revision: () => "v1", context: async () => ({ revision: "v1", memories: [], current: {} }),
      submit: (p) => { submitted.push(p.dedupKey); return { proposal: p, verdict: "delivered", reasonChain: [] }; },
      review: async (prompt) => {
        const input = JSON.parse(prompt.split("\n").at(-1)!) as { findings: Array<{ id: string }> };
        return JSON.stringify({
          message: "王哥，会议改到明天下午三点。",
          usedFindingIds: input.findings.map((f) => f.id), usedMemoryIds: [],
          dispositions: Object.fromEntries(input.findings.map((f) => [f.id, "selected"])),
        });
      },
    });
    evaluator.intakeProposal(fact({ dedupKey: "mail:stable-1", sourceKey: "mail:stable-1", sourceVersion: 1 }));
    await evaluator.flush(clock.value);
    await evaluator.stop();
  }

  assert.equal(submitted.length, 2);
  assert.equal(submitted[0], submitted[1], "同事实源跨实例评审须得同一推送键，账本才能挡住重复弹窗");
  assert.match(submitted[0]!, /^review:u1:/);

  // 事实合法更新（新 version）→ finding id 变 → 键变，必须允许再推（不能误挡新进展）
  const clock3 = { value: T0 };
  const ev3 = new BriefingEvaluator({
    path: join(dir, "briefings-3.json"), now: () => clock3.value, windowMsOf: () => 0,
    revision: () => "v1", context: async () => ({ revision: "v1", memories: [], current: {} }),
    submit: (p) => { submitted.push(p.dedupKey); return { proposal: p, verdict: "delivered", reasonChain: [] }; },
    review: async (prompt) => {
      const input = JSON.parse(prompt.split("\n").at(-1)!) as { findings: Array<{ id: string }> };
      return JSON.stringify({ message: "会议改到周六",
        usedFindingIds: input.findings.map((f) => f.id), usedMemoryIds: [],
        dispositions: Object.fromEntries(input.findings.map((f) => [f.id, "selected"])) });
    },
  });
  ev3.intakeProposal(fact({ dedupKey: "mail:stable-1", sourceKey: "mail:stable-1", sourceVersion: 2, summary: "会议改到周六" }));
  await ev3.flush(clock3.value); await ev3.stop();
  assert.equal(submitted.length, 3);
  assert.notEqual(submitted[2], submitted[0], "事实更新须得新键，允许再推");
});
