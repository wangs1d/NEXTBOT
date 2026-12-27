import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { StructuredFactStore } from "../src/agentic-memory/structured-fact-store.js";
import { UserUnderstandingStore } from "../src/agentic-memory/user-understanding-store.js";
import { MemoryProjectionOutbox } from "../src/agentic-memory/memory-projection-outbox.js";
import {
  MemoryLifecycleService,
  executeMemoryLifecycleAction,
  planMemoryLifecycle,
  type MemoryLifecycleExecutionContext,
  type PrimaryForgetClosure,
} from "../src/agentic-memory/memory-lifecycle-controller.js";
import { detachClaimSources, makeEvidence, type ClaimMetadata } from "../src/agentic-memory/claim-metadata.js";
import { MemoryLifecycleOpStore } from "../src/agentic-memory/memory-lifecycle-ops.js";
import { LifeModelStore } from "../src/agentic-memory/life-model-store.js";
import { projectProfileMarkdown, reconcileProfileFactsFromStores } from "../src/services/user-personalization/profile-fact-authority.js";
import { getMemoryComponents } from "../src/agentic-memory/index.js";
import { inventorySqliteErasure, eraseActorSqlite } from "../src/agentic-memory/memory-erasure.js";
import { MemorySuppressionStore, setMemorySuppressionStoreForTests } from "../src/agentic-memory/memory-suppression.js";
import { MemoryPrimaryStore } from "../src/memory-primary/store.js";
import { MemoryPrimaryService } from "../src/memory-primary/service.js";

test("authority and outbox roll back together if durable task insertion fails", () => {
  const db = new Database(":memory:"), store = new StructuredFactStore(db);
  try {
    db.exec("CREATE TRIGGER fail_projection BEFORE INSERT ON memory_projection_outbox BEGIN SELECT RAISE(ABORT,'disk full'); END");
    assert.throws(() => store.applyFact({ actorId: "a", field: "居住地", value: "杭州" }), /disk full/);
    assert.equal(store.getFact("a", "居住地"), null);
    assert.equal(store.projections.pending(), 0);
    db.exec("DROP TRIGGER fail_projection");
    const fact = store.applyFact({ actorId: "a", field: "居住地", value: "杭州" })!.fact;
    assert.equal(store.projections.pending("a"), 1);
    assert.equal(store.isProjectionCurrent(fact), true);
    store.clearFact("a", "居住地");
    assert.equal(store.isProjectionCurrent(fact), false);
  } finally { db.close(); }
});

test("outbox survives connection restart, retries failures, purges acknowledged private payload", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memory-outbox-test-"));
  try {
    const path = join(dir, "test.db");
    let db = new Database(path);
    new StructuredFactStore(db).applyFact({ actorId: "a", field: "职业", value: "工程师" });
    db.close(); db = new Database(path);
    const outbox = new MemoryProjectionOutbox(db);
    try {
      assert.equal(outbox.pending(), 1);
      assert.equal(await outbox.drain(async () => { throw new Error("offline"); }, 100, 1000), 0);
      assert.equal(outbox.pending(), 1);
      let attempts = -1;
      assert.equal(await outbox.drain(async (job) => { attempts = job.attempts; }, 100, 2001), 1);
      assert.equal(attempts, 1); assert.equal(outbox.pending(), 0);
    } finally { db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("outbox pause drains live actor work and prevents later projections during clear", async () => {
  const db = new Database(":memory:"), outbox = new MemoryProjectionOutbox(db);
  try {
    outbox.enqueue("a", { fact: 1 }); outbox.enqueue("a", { fact: 2 });
    let release!: () => void, started!: () => void;
    const signal = new Promise<void>((resolve) => { started = resolve; });
    const drain = outbox.drain(async () => { started(); await new Promise<void>((resolve) => { release = resolve; }); });
    await signal;
    const paused = outbox.pauseActor("a");
    release(); await paused; await drain;
    assert.equal(outbox.pending("a"), 1);
    outbox.purgeActor("a"); outbox.resumeActor("a");
    assert.equal(outbox.pending(), 0);
  } finally { db.close(); }
});

test("failed in-flight projection cannot strand actor pause or prevent retry after resume", async () => {
  const db = new Database(":memory:"), outbox = new MemoryProjectionOutbox(db);
  try {
    outbox.enqueue("a", { private: "retry" });
    let release!: () => void, started!: () => void;
    const signal = new Promise<void>((resolve) => { started = resolve; });
    const drain = outbox.drain(async () => { started(); await new Promise<void>((resolve) => { release = resolve; }); throw new Error("offline"); }, 100, 1000);
    await signal;
    const paused = outbox.pauseActor("a");
    release(); await paused; await drain;
    assert.equal(outbox.pending("a"), 1);
    assert.equal(await outbox.drain(async () => {}, 100, 3000), 0);
    outbox.resumeActor("a");
    assert.equal(await outbox.drain(async () => {}, 100, 3000), 1);
  } finally { db.close(); }
});

function grounded(sourceRef: string, quote: string): ClaimMetadata {
  return { epistemicStatus: "self_reported", verification: "grounded",
    evidence: [makeEvidence({ id: `event:${sourceRef}`, sourceRef, text: quote }, quote)!] };
}

test("source erasure detaches secondary evidence and redacts current and previous job snapshots", () => {
  const db = new Database(":memory:"), facts = new StructuredFactStore(db);
  try {
    const first = { actorId: "a", field: "职业", value: "教师", sourceRef: "primary",
      observedAt: "2026-01-01T00:00:00.000Z", metadata: grounded("primary", "我是一名教师，主要教数学") };
    facts.applyFact(first);
    const merged = facts.applyFact({ ...first, sourceRef: "secondary", metadata: grounded("secondary", "独立确认私密引文：我的职业仍是教师") })!.fact;
    assert.equal(merged.metadata?.evidence.length, 2);
    assert.equal(facts.factsForSources("a", ["secondary"]).length, 1);
    facts.applyFact({ actorId: "a", field: "职业", value: "工程师", sourceRef: "current", confidence: 1 });
    assert.equal(facts.forgetSources("a", ["secondary"]), 0);
    const previous = facts.factsForSources("a", ["primary"])[0]!;
    assert.equal(previous.metadata?.evidence.length, 1);
    assert.equal(facts.getFact("a", "职业")?.value, "工程师");
    const payloads = (db.prepare("SELECT payload FROM memory_projection_outbox").all() as Array<{ payload: string }>).map((row) => row.payload).join("\n");
    assert.ok(!payloads.includes("独立确认私密引文")); assert.ok(!payloads.includes('"sourceRef":"secondary"'));
  } finally { db.close(); }
});

test("forgetting primary evidence preserves independent facts and understanding without stale quotations", () => {
  const db = new Database(":memory:"), facts = new StructuredFactStore(db), notes = new UserUnderstandingStore(db);
  try {
    const input = { actorId: "a", field: "职业", value: "教师", sourceRef: "s1", metadata: grounded("s1", "私密原话一：我在学校当教师"), observedAt: "2026-01-01T00:00:00.000Z" };
    facts.applyFact(input);
    const merged = facts.applyFact({ ...input, sourceRef: "s2", metadata: grounded("s2", "独立原话二：我是一名教师") })!.fact;
    notes.applyUnderstanding({ actorId: "a", topic: "职业", note: "用户职业为教师（原话：私密原话一）", kind: "literal", sourceRef: "s1", metadata: input.metadata });
    notes.applyUnderstanding({ actorId: "a", topic: "职业", note: "用户职业为教师（原话：独立原话二）", kind: "literal", sourceRef: "s2", metadata: grounded("s2", "独立原话二：我是一名教师") });
    assert.equal(facts.forgetSources("a", ["s1"]), 0); assert.equal(notes.forgetSources("a", ["s1"]), 0);
    const survivor = facts.getFact("a", "职业")!;
    assert.equal(survivor.sourceRef, "s2"); assert.equal(survivor.confirmCount, 1);
    assert.equal(facts.isProjectionCurrent(merged), false, "evidence-only revision invalidates old snapshots even with identical timestamps");
    assert.equal(notes.getActiveUnderstandings("a")[0]?.note, "用户职业为教师");
    assert.equal(notes.getActiveUnderstandings("a")[0]?.sourceRef, "s2");
    assert.ok(!JSON.stringify(db.prepare("SELECT * FROM memory_projection_outbox").all()).includes("私密原话一"));
    assert.equal(facts.forgetSources("a", ["s2"]), 1); assert.equal(notes.forgetSources("a", ["s2"]), 1);
    assert.equal(facts.projections.pending(), 0);
  } finally { db.close(); }
});

test("detaching evidence never silently broadens a source-only quoted scope", () => {
  const one = grounded("s1", "工作的时候我喜欢安静"), two = grounded("s2", "聊天的时候我喜欢安静");
  const claim = { sourceRef: "s1", metadata: { ...one, scope: "原话限定：工作的时候我喜欢安静", evidence: [...one.evidence, ...two.evidence] } };
  assert.equal(detachClaimSources(claim, new Set(["s1"])).remove, true);
  assert.equal(detachClaimSources(claim, new Set(["s2"])).remove, false);
});

test("direct authority writers reject forgotten source and evidence identities, actor scoped", () => {
  const db = new Database(":memory:"), facts = new StructuredFactStore(db), notes = new UserUnderstandingStore(db), suppression = new MemorySuppressionStore(db);
  setMemorySuppressionStoreForTests(suppression);
  try {
    const before = suppression.getRevision("a");
    suppression.rememberIdentity("a", "source", "forgotten");
    assert.notEqual(suppression.getRevision("a"), before);
    assert.equal(facts.applyFact({ actorId: "a", field: "职业", value: "教师", sourceRef: "forgotten" }), null);
    assert.equal(facts.applyFact({ actorId: "a", field: "职业", value: "教师", sourceRef: "fresh", metadata: grounded("forgotten", "我是一名教师") }), null);
    assert.equal(notes.applyUnderstanding({ actorId: "a", topic: "工作", note: "用户职业为教师", sourceRef: "forgotten" }), null);
    assert.equal(notes.applyUnderstanding({ actorId: "a", topic: "工作", note: "用户职业为教师", sourceRef: "fresh", metadata: grounded("forgotten", "我是一名教师") }), null);
    assert.ok(facts.applyFact({ actorId: "b", field: "职业", value: "教师", sourceRef: "forgotten" }));
    assert.equal(facts.projections.pending("a"), 0);
  } finally { setMemorySuppressionStoreForTests(null); db.close(); }
});

test("lifecycle rejects empty actor and empty source instead of planning broad erasure", () => {
  assert.throws(() => planMemoryLifecycle({ actorId: " ", intent: "forget", target: { kind: "source_ref", sourceRef: "s" } }), /actor/);
  assert.throws(() => planMemoryLifecycle({ actorId: "a", intent: "forget", target: { kind: "source_ref", sourceRef: " " } }), /sourceRef/);
});

test("source erasure removes history and private job copies, preserving independent new authority", () => {
  const db = new Database(":memory:"), facts = new StructuredFactStore(db), understandings = new UserUnderstandingStore(db);
  try {
    facts.applyFact({ actorId: "a", field: "职业", value: "教师", sourceRef: "old" });
    facts.applyFact({ actorId: "a", field: "职业", value: "工程师", sourceRef: "new" });
    facts.applyFact({ actorId: "b", field: "职业", value: "教师", sourceRef: "old" });
    understandings.applyUnderstanding({ actorId: "a", topic: "读书", note: "用户喜欢读书", kind: "literal", sourceRef: "old" });
    assert.equal(facts.forgetSources("a", ["old"]), 1);
    assert.equal(understandings.forgetSources("a", ["old"]), 1);
    assert.equal(facts.getFact("a", "职业")?.value, "工程师");
    assert.equal(facts.getFact("b", "职业")?.value, "教师");
    const rows = db.prepare("SELECT payload FROM memory_projection_outbox WHERE actor_id='a'").all() as Array<{ payload: string }>;
    assert.equal(rows.length, 1); assert.ok(!rows[0]!.payload.includes("教师"));
  } finally { db.close(); }
});

test("lifecycle retry reuses persisted closure even after original links disappear", async () => {
  const db = new Database(":memory:"), store = new MemoryLifecycleOpStore(db);
  let resolves = 0, fail = true;
  const service = new MemoryLifecycleService(store, async (action, plan) => {
    if (action.id === "resolve:closure") { resolves++; return { actorId: "a", memoryIds: ["m1"], sourceRefs: [], factIds: [], factFields: [], episodeIds: [], limitations: [] }; }
    assert.deepEqual(plan.results?.["resolve:closure"], {
      actorId: "a", memoryIds: ["m1"], sourceRefs: [], factIds: [], factFields: [], episodeIds: [], limitations: [],
    });
    if (action.id === "forget:primary" && fail) throw new Error("primary offline");
    return { persisted: true };
  });
  try {
    await assert.rejects(service.execute({ opId: "closure-op", actorId: "a", intent: "forget", target: { kind: "source_ref", sourceRef: "s" } }), /offline/);
    fail = false; await service.replay("closure-op");
    assert.equal(resolves, 1); assert.equal(store.get("closure-op")?.status, "completed");
  } finally { db.close(); }
});

test("LifeModel source erasure keeps independently supported entities and evicts learning cache", () => {
  const db = new Database(":memory:"), life = new LifeModelStore(db);
  try {
    life.upsertEntity({ actorId: "a", kind: "person", canonicalName: "小王", sourceRef: "s1" });
    life.upsertEntity({ actorId: "a", kind: "person", canonicalName: "小王", sourceRef: "s2" });
    life.upsertEntity({ actorId: "b", kind: "person", canonicalName: "小李", sourceRef: "s1" });
    let invalidated = ""; life.onActorInvalidated((actorId) => { invalidated = actorId; });
    life.forgetSources("a", ["s1"], []);
    assert.equal(life.stats("a").entities, 1); assert.equal(life.stats("b").entities, 1);
    life.forgetSources("a", ["s2"], []);
    assert.equal(life.stats("a").entities, 0); assert.equal(invalidated, "a");
  } finally { db.close(); }
});

test("last forgotten fact removes only its explicit profile projection, not unrelated content", () => {
  const md = "# 用户档案\n\n## 基本信息\n- 职业：教师\n- 姓名：小王\n\n## 兴趣\n- 喜欢读书";
  const next = projectProfileMarkdown(md, [], ["职业"]);
  assert.ok(!next.includes("教师")); assert.ok(next.includes("小王")); assert.ok(next.includes("喜欢读书"));
  assert.equal(projectProfileMarkdown(md, []), md);
  const legacy = "## 基本信息\n- 居住地：杭州\n\n## 居住与位置\n- 居住地：杭州\n\n## 兴趣\n- 喜欢读书";
  const cleared = projectProfileMarkdown(legacy, [], ["居住地"]);
  assert.ok(!cleared.includes("杭州")); assert.ok(cleared.includes("喜欢读书"));
});

test("identity forget barrier prevents source replay into structured stores", () => {
  const db = new Database(":memory:"), suppression = new MemorySuppressionStore(db), facts = new StructuredFactStore(db);
  setMemorySuppressionStoreForTests(suppression);
  try {
    suppression.rememberIdentity("a", "source", "event:1");
    suppression.rememberIdentity("a", "memory", "m1");
    assert.equal(suppression.isIdentityForgotten("a", "source", "event:1"), true);
    // 同来源回放被闸门拦住，不再产生事实/投影
    assert.equal(facts.applyFact({ actorId: "a", field: "活动偏好", value: "用户喜欢周末户外爬山", sourceRef: "event:1" }), null);
    assert.equal(facts.projections.pending("a"), 0);
  } finally { setMemorySuppressionStoreForTests(null); db.close(); }
});

test("offline SQLite erasure previews counts, removes only exact actor and preserves clear barrier", () => {
  const db = new Database(":memory:"), facts = new StructuredFactStore(db);
  try {
    facts.applyFact({ actorId: "a", field: "职业", value: "教师" });
    facts.applyFact({ actorId: "b", field: "职业", value: "工程师" });
    assert.equal(inventorySqliteErasure(db, "a").find((row) => row.table === "structured_facts")?.rows, 1);
    assert.equal(facts.getFact("a", "职业")?.value, "教师");
    const result = eraseActorSqlite(db, "a");
    assert.equal(result.remaining.length, 0); assert.equal(facts.getFact("a", "职业"), null);
    assert.equal(facts.getFact("b", "职业")?.value, "工程师");
    assert.ok(db.prepare("SELECT 1 FROM memory_actor_clear_barriers WHERE actor_id='a'").get());
  } finally { db.close(); }
});

test("offline erasure covers commitments and event transcripts (actor-scoped)", () => {
  const db = new Database(":memory:");
  try {
    db.exec(`CREATE TABLE commitments(id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, text TEXT);
             CREATE TABLE memory_events(id TEXT PRIMARY KEY, actor_id TEXT NOT NULL, user_text TEXT);
             CREATE TABLE memory_events_fts(id TEXT, actor_id TEXT, tokens TEXT);
             INSERT INTO commitments VALUES('c1','a','周五前交付合同'),('c2','b','别人的承诺');
             INSERT INTO memory_events VALUES('e1','a','我的隐私原文'),('e2','b','别人的事件');
             INSERT INTO memory_events_fts VALUES('e1','a','tokens'),('e2','b','tokens');`);
    const inventory = inventorySqliteErasure(db, "a");
    assert.equal(inventory.find((row) => row.table === "commitments")?.erasable, true, "承诺表须可擦");
    assert.equal(inventory.find((row) => row.table === "memory_events")?.erasable, true, "事件原文须可擦");
    const result = eraseActorSqlite(db, "a");
    assert.equal(result.remaining.length, 0);
    const count = (sql: string) => (db.prepare(sql).get() as { c: number }).c;
    assert.equal(count("SELECT COUNT(*) c FROM commitments WHERE actor_id='a'"), 0);
    assert.equal(count("SELECT COUNT(*) c FROM memory_events WHERE actor_id='a'"), 0);
    assert.equal(count("SELECT COUNT(*) c FROM memory_events_fts WHERE actor_id='a'"), 0);
    assert.equal(count("SELECT COUNT(*) c FROM commitments WHERE actor_id='b'"), 1, "他人数据不受影响");
    assert.equal(count("SELECT COUNT(*) c FROM memory_events WHERE actor_id='b'"), 1);
  } finally { db.close(); }
});

test("offline erasure refuses unreviewed actor tables before deleting authority", () => {
  const db = new Database(":memory:"), facts = new StructuredFactStore(db);
  try {
    facts.applyFact({ actorId: "a", field: "职业", value: "教师" });
    db.exec("CREATE TABLE future_memory(actor_id TEXT); INSERT INTO future_memory VALUES('a')");
    assert.throws(() => eraseActorSqlite(db, "a"), /Unrecognized/);
    assert.equal(facts.getFact("a", "职业")?.value, "教师");
  } finally { db.close(); }
});

test("real deletion executors recover partial primary failure without 404 loops or cross-actor deletion", async () => {
  const db = new Database(":memory:");
  const facts = new StructuredFactStore(db), suppression = new MemorySuppressionStore(db);
  const understandings = new UserUnderstandingStore(db), life = new LifeModelStore(db);
  const primaryStore = new MemoryPrimaryStore(":memory:");
  const primary = new MemoryPrimaryService(primaryStore, { embed: async () => null });
  setMemorySuppressionStoreForTests(suppression);
  try {
    primary.recordFact("a", { predicate: "居住地", value: "杭州", sourceRef: "shared", manual: true });
    primary.recordFact("a", { predicate: "爱好", value: "户外徒步", sourceRef: "shared", manual: true });
    primary.recordFact("b", { predicate: "居住地", value: "北京", sourceRef: "shared", manual: true });
    primary.addEpisode("a", { summary: "用户聊到周末去徒步", sourceEventIds: ["shared"], metadata: { sourceRef: "shared" } });
    facts.applyFact({ actorId: "a", field: "居住地", value: "杭州", sourceRef: "shared" });
    facts.applyFact({ actorId: "b", field: "居住地", value: "北京", sourceRef: "shared" });
    understandings.applyUnderstanding({ actorId: "a", topic: "户外", note: "用户喜欢户外徒步", kind: "literal", sourceRef: "shared" });
    life.upsertEntity({ actorId: "a", kind: "place", canonicalName: "杭州", sourceRef: "shared" });
    let profile = "# 档案\n\n## 基本信息\n- 居住地：杭州\n";
    const context: MemoryLifecycleExecutionContext = {
      components: { ...getMemoryComponents(), factStore: facts, understandingStore: understandings, lifeModel: life, primary },
      suppression,
    };
    const store = new MemoryLifecycleOpStore(db);
    const service = new MemoryLifecycleService(store, async (action, plan) => {
      if (action.store === "profile") {
        const factsResult = plan.results?.["forget:facts"] as { fields?: string[] } | undefined;
        return reconcileProfileFactsFromStores("a", { factStore: facts, forgottenFields: factsResult?.fields ?? [],
          profileStore: { async read() { return profile; }, async write(_actor, value) { profile = value; } } });
      }
      return executeMemoryLifecycleAction(action, plan, context);
    });
    const originalForget = primary.forgetBySourceRef.bind(primary), calls: string[] = [];
    let fail = true;
    primary.forgetBySourceRef = (actorId, sourceRef, opts) => {
      calls.push(`${actorId}:${sourceRef}`);
      if (fail) throw new Error("primary offline");
      return originalForget(actorId, sourceRef, opts);
    };
    await assert.rejects(service.execute({ opId: "real-closure", actorId: "a", intent: "forget", target: { kind: "source_ref", sourceRef: "shared" } }), /primary offline/);
    assert.equal(facts.getFact("a", "居住地"), null); assert.ok(!profile.includes("杭州"));
    fail = false; await service.replay("real-closure");
    assert.equal(calls.filter((c) => c === "a:shared").length, 2, "主库动作失败后重放只补未完成动作");
    assert.equal(primary.findFactsBySourceRef("a", "shared").length, 0);
    assert.equal(primary.findFactsBySourceRef("b", "shared").length, 1, "跨 actor 不受影响");
    assert.equal(primary.listEpisodes("a").filter((e) => e.status === "active").length, 0);
    assert.equal(facts.getFact("b", "居住地")?.value, "北京");
    assert.equal(life.stats("a").entities, 0);
    assert.equal(understandings.getActiveUnderstandings("a").length, 0);
    assert.ok(suppression.isIdentityForgotten("a", "source", "shared"));
  } finally {
    setMemorySuppressionStoreForTests(null);
    primaryStore.close();
    db.close();
  }
});

test("source forget drains a live profile projection without stale profile resurrection", { timeout: 5000 }, async () => {
  const db = new Database(":memory:");
  const facts = new StructuredFactStore(db), suppression = new MemorySuppressionStore(db);
  setMemorySuppressionStoreForTests(suppression);
  try {
    facts.applyFact({ actorId: "a", field: "职业", value: "教师", sourceRef: "s" });
    const context: MemoryLifecycleExecutionContext = { components: { ...getMemoryComponents(), factStore: facts }, suppression };
    let profile = "", signalPause!: () => void, release!: () => void;
    const atPause = new Promise<void>((resolve) => { signalPause = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const service = new MemoryLifecycleService(new MemoryLifecycleOpStore(db), async (action, plan) => {
      if (action.id === "forget:facts") { signalPause(); await blocked; }
      if (action.store === "profile") { profile = facts.getFact("a", "职业")?.value ?? ""; return { reconciled: true }; }
      return executeMemoryLifecycleAction(action, plan, context);
    });
    let handoff: Promise<unknown> | undefined;
    const drain = facts.projections.drain(async ({ id, payload }) => {
      if (!facts.isProjectionCurrent(payload.fact)) return;
      await blocked;
      profile = payload.fact.value;
      if (!facts.isProjectionCurrent(payload.fact)) return;
      const plan = service.enqueue({ opId: `fact-projection:${id}`, actorId: "a", intent: "supersede",
        target: { kind: "fact_field", field: "职业", newValue: "教师", previousValues: [] } });
      handoff = service.replay(plan.opId);
    });
    const forgetting = service.execute({ actorId: "a", intent: "forget", target: { kind: "source_ref", sourceRef: "s" } });
    await atPause; release();
    await Promise.all([drain, forgetting]); await handoff;
    assert.equal(profile, ""); assert.equal(facts.getFact("a", "职业"), null);
    assert.equal(facts.projections.pending("a"), 0);
    assert.ok(suppression.isIdentityForgotten("a", "source", "s"));
  } finally { setMemorySuppressionStoreForTests(null); db.close(); }
});

test("source forget of a mixed-source tail fact keeps the surviving source and excludes third-party fields", async () => {
  const db = new Database(":memory:");
  const facts = new StructuredFactStore(db), suppression = new MemorySuppressionStore(db);
  setMemorySuppressionStoreForTests(suppression);
  try {
    const input = { actorId: "a", field: "活动偏好", value: "用户周末喜欢去户外徒步", category: "tail:preference", sourceRef: "s1", metadata: grounded("s1", "我周末喜欢去户外徒步") };
    facts.applyFact(input);
    facts.applyFact({ ...input, sourceRef: "s2", metadata: grounded("s2", "我也确认周末喜欢去户外徒步") });
    facts.applyFact({ actorId: "a", entity: "妹妹", field: "职业", value: "教师", sourceRef: "s1" });
    const context: MemoryLifecycleExecutionContext = { components: { ...getMemoryComponents(), factStore: facts }, suppression };
    const service = new MemoryLifecycleService(new MemoryLifecycleOpStore(db), async (action, plan) => {
      if (action.store === "profile") return { reconciled: true };
      return executeMemoryLifecycleAction(action, plan, context);
    });
    // 先消费掉写入期投影，确认“仍被第二来源支撑”的事实会在遗忘后重新排队
    await facts.projections.drain(async () => {});
    const result = await service.execute({ actorId: "a", intent: "forget", target: { kind: "source_ref", sourceRef: "s1" } });
    const closure = result.actions["resolve:closure"] as PrimaryForgetClosure;
    assert.ok(!closure.factFields.includes("职业"), "第三方（妹妹）字段不进用户档案投影");
    assert.equal(facts.getTailFacts("a")[0]?.sourceRef, "s2");
    assert.equal(facts.projections.pending("a"), 1, "存活来源应重新排队投影");
  } finally { setMemorySuppressionStoreForTests(null); db.close(); }
});

test("erasure CLI defaults to read-only and requires explicit offline actor confirmation before applying", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memory-erasure-cli-"));
  const path = join(dir, "synthetic.db"), script = new URL("../scripts/erase-memory-sqlite.ts", import.meta.url);
  const run = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(script), `--db=${path}`, "--actor=a", ...args], { encoding: "utf8", windowsHide: true });
  try {
    let db = new Database(path);
    const facts = new StructuredFactStore(db);
    facts.applyFact({ actorId: "a", field: "职业", value: "教师" });
    facts.applyFact({ actorId: "b", field: "职业", value: "工程师" });
    db.close();
    const preview = run();
    assert.equal(preview.status, 0, preview.stderr);
    assert.equal(JSON.parse(preview.stdout).mode, "read-only-dry-run");
    assert.ok(!preview.stdout.includes("教师"));
    const refused = run("--apply", "--confirm-actor=a");
    assert.notEqual(refused.status, 0); assert.match(refused.stderr, /offline-maintenance/);
    db = new Database(path);
    assert.equal((db.prepare("SELECT count(*) AS n FROM structured_facts WHERE actor_id='a'").get() as { n: number }).n, 1);
    db.close();
    const erased = run("--apply", "--offline-maintenance", "--confirm-actor=a");
    assert.equal(erased.status, 0, erased.stderr);
    assert.deepEqual(JSON.parse(erased.stdout).result.remaining, []);
    db = new Database(path);
    try {
      assert.equal((db.prepare("SELECT count(*) AS n FROM structured_facts WHERE actor_id='a'").get() as { n: number }).n, 0);
      assert.equal((db.prepare("SELECT count(*) AS n FROM structured_facts WHERE actor_id='b'").get() as { n: number }).n, 1);
      assert.ok(db.prepare("SELECT 1 FROM memory_actor_clear_barriers WHERE actor_id='a'").get());
    } finally { db.close(); }
  } finally { await rm(dir, { recursive: true, force: true }); }
});