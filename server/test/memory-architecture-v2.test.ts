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
import { listActorIndex, resolveForgetClosure } from "../src/agentic-memory/memory-forget-closure.js";
import { ProvenanceService } from "../src/agentic-memory/provenance.js";
import { AgenticLedger } from "../src/agentic-memory/ledger.js";
import { MemoryLifecycleService, executeMemoryLifecycleAction, planMemoryLifecycle, type MemoryLifecycleExecutionContext } from "../src/agentic-memory/memory-lifecycle-controller.js";
import { detachClaimSources, makeEvidence, type ClaimMetadata } from "../src/agentic-memory/claim-metadata.js";
import { MemoryLifecycleOpStore } from "../src/agentic-memory/memory-lifecycle-ops.js";
import { LifeModelStore } from "../src/agentic-memory/life-model-store.js";
import { MemoryExperienceLearningLoop } from "../src/brain/memory-cognitive/memory-experience-learning-loop.js";
import { projectProfileMarkdown, reconcileProfileFactsFromStores } from "../src/services/user-personalization/profile-fact-authority.js";
import { SqliteMemoryIndex } from "../src/agentic-memory/sqlite-memory-index.js";
import { AgenticMemoryLifecycleService } from "../src/agentic-memory/memory-lifecycle.js";
import { getMemoryComponents } from "../src/agentic-memory/index.js";
import { retireMemoriesForFactChange } from "../src/agentic-memory/fact-supersede.js";
import { inventorySqliteErasure, eraseActorSqlite } from "../src/agentic-memory/memory-erasure.js";
import { evaluateMemoryIndex } from "../src/agentic-memory/memory-index-evaluation.js";
import { MemorySuppressionStore, setMemorySuppressionStoreForTests } from "../src/agentic-memory/memory-suppression.js";
import { prepareMemoryWrite } from "../src/agentic-memory/write-policy.js";
import { AgenticMemoryFtsStore } from "../src/agentic-memory/fts-store.js";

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

test("closure resolves actor-scoped sources and transitive summaries, never fuzzy text matches", () => {
  const result = resolveForgetClosure({ actorId: "a", target: { ids: ["m1"] },
    items: [{ id: "m1", memory: "same words", metadata: { sourceRef: "shared" } }, { id: "m2", memory: "same words", metadata: { sourceRef: "independent" } }],
    nodes: [{ id: "g1", metadata: { mem0Ids: ["m1"] } }, { id: "g2", metadata: { derivedFrom: ["g1"], mem0Ids: ["summary"] } }, { id: "g3", metadata: { promotedFromNodeIds: ["g2"] } }],
    sourcesOf: () => [], derivations: () => [{ actorId: "b", derivedKind: "mem0", derivedId: "private-b" }] });
  assert.deepEqual(result.memoryIds, ["m1", "summary"]);
  assert.deepEqual(result.graphNodeIds, ["g1", "g2", "g3"]);
  assert.throws(() => resolveForgetClosure({ actorId: "a", target: { ids: ["private-b"] }, items: [], nodes: [], sourcesOf: () => [], derivations: () => [] }), /owned/);
});

test("legacy snapshot ceiling fails closed; native paging retrieves every actor row", async () => {
  const page = Array.from({ length: 10000 }, (_, n) => ({ id: String(n), memory: "test" }));
  await assert.rejects(listActorIndex({ async getAll() { return { results: page }; } }, "a"), /ceiling/);
  const all = await listActorIndex({ provider: "sqlite", async getAll(options) { const offset = options?.offset ?? 0;
    return { results: Array.from({ length: Math.min(512, 600 - offset) }, (_, n) => ({ id: String(offset + n), memory: "test" })) }; } }, "a");
  assert.equal(all.length, 600);
});

test("source invalidation is actor isolated and failed deletes preserve retryable linkage", async () => {
  const db = new Database(":memory:"), ledger = new AgenticLedger(db);
  let fail = true;
  const deleted: string[] = [];
  const provenance = new ProvenanceService({ async delete(id) { if (fail) throw new Error("offline"); deleted.push(id); } }, null, ledger, db);
  try {
    provenance.recordDerivations("shared", "a", { mem0Ids: ["a-memory"] });
    provenance.recordDerivations("shared", "b", { mem0Ids: ["b-memory"] });
    const a = ledger.append({ actorId: "a", claim: "a claim", sourceRef: "shared" });
    const b = ledger.append({ actorId: "b", claim: "b claim", sourceRef: "shared" });
    const report = await provenance.invalidateSource("shared", "forgotten", "a");
    assert.equal(report.edgesInvalidated, 0); assert.equal(report.mem0DeleteErrors.length, 1);
    assert.equal(provenance.getDerivations("shared").length, 2);
    fail = false;
    await provenance.invalidateSource("shared", "forgotten", "a");
    assert.deepEqual(deleted, ["a-memory"]);
    assert.equal(provenance.getDerivations("shared")[0]!.actorId, "b");
    assert.ok(ledger.getById(a.id)?.supersededBy);
    assert.equal(ledger.getById(b.id)?.supersededBy, null);
  } finally { db.close(); }
});

test("lifecycle retry reuses persisted closure even after original links disappear", async () => {
  const db = new Database(":memory:"), store = new MemoryLifecycleOpStore(db);
  let resolves = 0, fail = true;
  const service = new MemoryLifecycleService(store, async (action, plan) => {
    if (action.id === "resolve:closure") { resolves++; return { actorId: "a", memoryIds: ["m1"] }; }
    assert.deepEqual(plan.results?.["resolve:closure"], { actorId: "a", memoryIds: ["m1"] });
    if (action.id === "forget:vector" && fail) throw new Error("index offline");
    return { persisted: true };
  });
  try {
    await assert.rejects(service.execute({ opId: "closure-op", actorId: "a", intent: "forget", target: { kind: "source_ref", sourceRef: "s" } }), /offline/);
    fail = false; await service.replay("closure-op");
    assert.equal(resolves, 1); assert.equal(store.get("closure-op")?.status, "completed");
  } finally { db.close(); }
});

test("LifeModel source erasure keeps independently supported entities and evicts learning cache", () => {
  const db = new Database(":memory:"), life = new LifeModelStore(db), loop = new MemoryExperienceLearningLoop();
  loop.setPersistence(life);
  try {
    life.upsertEntity({ actorId: "a", kind: "person", canonicalName: "小王", sourceRef: "s1" });
    life.upsertEntity({ actorId: "a", kind: "person", canonicalName: "小王", sourceRef: "s2" });
    life.upsertEntity({ actorId: "b", kind: "person", canonicalName: "小李", sourceRef: "s1" });
    let invalidated = ""; life.onActorInvalidated((actorId) => { invalidated = actorId; });
    life.forgetSources("a", ["s1"], []);
    assert.equal(life.stats("a").entities, 1); assert.equal(life.stats("b").entities, 1);
    life.forgetSources("a", ["s2"], []);
    assert.equal(life.stats("a").entities, 0); assert.equal(invalidated, "a");
  } finally { loop.setPersistence(null); db.close(); }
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

test("identity forget barrier prevents source replay and stale FTS recall", () => {
  const db = new Database(":memory:"), suppression = new MemorySuppressionStore(db), fts = new AgenticMemoryFtsStore(db);
  setMemorySuppressionStoreForTests(suppression);
  try {
    suppression.rememberIdentity("a", "source", "event:1");
    suppression.rememberIdentity("a", "memory", "m1");
    assert.equal(prepareMemoryWrite("a", "event:1", "用户喜欢周末户外爬山").rejected, true);
    fts.indexMemories("a", [{ id: "m1", memory: "用户喜欢户外爬山" }]);
    assert.equal(fts.search("a", "爬山").length, 0);
  } finally { setMemorySuppressionStoreForTests(null); db.close(); }
});

test("offline SQLite erasure previews counts, removes only exact actor and preserves clear barrier", () => {
  const db = new Database(":memory:"), facts = new StructuredFactStore(db), fts = new AgenticMemoryFtsStore(db);
  try {
    facts.applyFact({ actorId: "a", field: "职业", value: "教师" });
    facts.applyFact({ actorId: "b", field: "职业", value: "工程师" });
    fts.indexMemories("a", [{ id: "a1", memory: "用户喜欢爬山" }]);
    fts.indexMemories("b", [{ id: "b1", memory: "用户喜欢爬山" }]);
    assert.equal(inventorySqliteErasure(db, "a").find((row) => row.table === "structured_facts")?.rows, 1);
    assert.equal(facts.getFact("a", "职业")?.value, "教师");
    const result = eraseActorSqlite(db, "a");
    assert.equal(result.remaining.length, 0); assert.equal(facts.getFact("a", "职业"), null);
    assert.equal(facts.getFact("b", "职业")?.value, "工程师");
    assert.equal(fts.search("b", "爬山").length, 1);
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

test("provider neutral evaluation reports independent rank and privacy metrics", async () => {
  const report = await evaluateMemoryIndex({ async search() { return { results: [
    { id: "wrong", memory: "wrong", metadata: { actorId: "a" } }, { id: "right", memory: "right", metadata: { actorId: "a" } },
    { id: "private", memory: "private", metadata: { actorId: "b" } }] }; } },
    [{ id: "case", actorId: "a", query: "q", relevant: ["right"], forbidden: ["private"] }], 3);
  assert.equal(report.recallAtK, 1); assert.equal(report.mrr, .5);
  assert.equal(report.forbidden, 1); assert.equal(report.crossActor, 1); assert.equal(report.incorrectRate, 2 / 3);
});

test("real deletion executors recover partial index failure without 404 loops or cross-actor deletion", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memory-closure-integration-"));
  const db = new Database(":memory:");
  const facts = new StructuredFactStore(db), fts = new AgenticMemoryFtsStore(db), suppression = new MemorySuppressionStore(db);
  const understandings = new UserUnderstandingStore(db), life = new LifeModelStore(db), ledger = new AgenticLedger(db);
  const index = new SqliteMemoryIndex(join(dir, "index.db"), "lexical-test");
  const provenance = new ProvenanceService(index, null, ledger, db, fts);
  try {
    const ids = [];
    for (const text of ["用户目前居住在杭州滨江", "用户喜欢周末户外徒步"]) {
      const item = (await index.add([{ role: "user", content: text }], { userId: "a", infer: false, metadata: { sourceRef: "shared" } })).results[0]!;
      ids.push(item.id); fts.indexMemories("a", [item]);
    }
    const other = (await index.add([{ role: "user", content: "用户居住在北京朝阳" }], { userId: "b", infer: false, metadata: { sourceRef: "shared" } })).results[0]!;
    provenance.recordDerivations("shared", "a", { mem0Ids: ids });
    provenance.recordDerivations("shared", "b", { mem0Ids: [other.id] });
    facts.applyFact({ actorId: "a", field: "居住地", value: "杭州", sourceRef: "shared" });
    facts.applyFact({ actorId: "b", field: "居住地", value: "北京", sourceRef: "shared" });
    understandings.applyUnderstanding({ actorId: "a", topic: "户外", note: "用户喜欢户外徒步", kind: "literal", sourceRef: "shared" });
    life.upsertEntity({ actorId: "a", kind: "place", canonicalName: "杭州", sourceRef: "shared" });
    let profile = "# 档案\n\n## 基本信息\n- 居住地：杭州\n";
    const context: MemoryLifecycleExecutionContext = {
      components: { ...getMemoryComponents(), factStore: facts, understandingStore: understandings, lifeModel: life, ledger, provenance, fts },
      runtime: { memory: index, lifecycle: new AgenticMemoryLifecycleService(index) }, suppression,
      graph: { getAllNodes: () => [], forgetNodeClosure: () => 0, async flushPersistence() {}, forgetField: () => 0, forgetMatching: () => 0 },
    };
    const store = new MemoryLifecycleOpStore(db);
    const service = new MemoryLifecycleService(store, async (action, plan) => {
      if (action.store === "profile") {
        const closure = plan.results?.["resolve:closure"] as { factFields: string[] };
        return reconcileProfileFactsFromStores("a", { factStore: facts, forgottenFields: closure.factFields,
          profileStore: { async read() { return profile; }, async write(_actor, value) { profile = value; } } });
      }
      return executeMemoryLifecycleAction(action, plan, context);
    });
    const originalDelete = index.delete.bind(index), calls: string[] = [];
    let fail = true;
    index.delete = async (id) => { calls.push(id); if (id === ids[1] && fail) throw new Error("index offline");
      if (!(await listActorIndex(index, "a")).some((item) => item.id === id)) throw new Error("404 already deleted");
      await originalDelete(id); };
    await assert.rejects(service.execute({ opId: "real-closure", actorId: "a", intent: "forget", target: { kind: "source_ref", sourceRef: "shared" } }), /incomplete/);
    assert.equal(facts.getFact("a", "居住地"), null); assert.ok(!profile.includes("杭州"));
    fail = false; await service.replay("real-closure");
    assert.equal(calls.filter((id) => id === ids[0]).length, 1);
    assert.equal(calls.filter((id) => id === ids[1]).length, 2);
    assert.equal((await listActorIndex(index, "a")).length, 0);
    assert.equal((await listActorIndex(index, "b"))[0]?.id, other.id);
    assert.equal(facts.getFact("b", "居住地")?.value, "北京");
    assert.equal(fts.search("a", "徒步").length, 0);
    assert.equal(life.stats("a").entities, 0);
    assert.equal(understandings.getActiveUnderstandings("a").length, 0);
    assert.ok(suppression.isIdentityForgotten("a", "source", "shared"));
    assert.equal(provenance.getDerivations("shared")[0]?.actorId, "b");
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("fact retirement propagates index failure to its durable retry owner", async () => {
  await assert.rejects(retireMemoriesForFactChange({ actorId: "a", field: "居住地", newValue: "成都", previousValues: ["杭州"],
    memory: { async search() { throw new Error("offline"); } }, reinforcement: { archiveIds: () => 0 } }), /offline/);
});

test("offline erasure inventory detects JSON graph ownership instead of false clean results", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE hm_nodes(id TEXT PRIMARY KEY,json TEXT)");
    db.prepare("INSERT INTO hm_nodes VALUES(?,?)").run("g1", JSON.stringify({ actorId: "a", summary: "private" }));
    assert.equal(inventorySqliteErasure(db, "a")[0]?.rows, 1);
    assert.throws(() => eraseActorSqlite(db, "a"), /Unrecognized/);
  } finally { db.close(); }
});

test("source forget drains a live profile projection without actor-lock deadlock or stale profile resurrection", { timeout: 5000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "memory-forget-race-")), db = new Database(":memory:");
  const facts = new StructuredFactStore(db), suppression = new MemorySuppressionStore(db);
  try {
    facts.applyFact({ actorId: "a", field: "职业", value: "教师", sourceRef: "s" });
    const index = new SqliteMemoryIndex(join(dir, "index.db"), "offline-race");
    const context: MemoryLifecycleExecutionContext = { components: { ...getMemoryComponents(), factStore: facts },
      runtime: { memory: index, lifecycle: new AgenticMemoryLifecycleService(index) }, suppression, graph: null };
    let profile = "", signalPause!: () => void, signalStarted!: () => void, release!: () => void;
    const atPause = new Promise<void>((resolve) => { signalPause = resolve; });
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const service = new MemoryLifecycleService(new MemoryLifecycleOpStore(db), async (action, plan) => {
      if (action.id === "forget:facts") signalPause();
      if (action.store === "profile") { profile = facts.getFact("a", "职业")?.value ?? ""; return { reconciled: true }; }
      return executeMemoryLifecycleAction(action, plan, context);
    });
    let handoff: Promise<unknown> | undefined;
    const drain = facts.projections.drain(async ({ id, payload }) => {
      if (!facts.isProjectionCurrent(payload.fact)) return;
      signalStarted(); await blocked;
      profile = payload.fact.value;
      // Same durable, non-blocking handoff used by the bootstrap consumer.
      if (!facts.isProjectionCurrent(payload.fact)) return;
      const plan = service.enqueue({ opId: `fact-projection:${id}`, actorId: "a", intent: "supersede",
        target: { kind: "fact_field", field: "职业", newValue: "教师", previousValues: [] } });
      handoff = service.replay(plan.opId);
    });
    await started;
    const forgetting = service.execute({ actorId: "a", intent: "forget", target: { kind: "source_ref", sourceRef: "s" } });
    await atPause; release();
    await Promise.all([drain, forgetting]); await handoff;
    assert.equal(profile, ""); assert.equal(facts.getFact("a", "职业"), null);
    assert.equal(facts.projections.pending("a"), 0);
    assert.ok(suppression.isIdentityForgotten("a", "source", "s"));
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
});

test("deleting a mixed-source graph projection requeues surviving authority and excludes third-party profile fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "memory-reprojection-")), db = new Database(":memory:");
  const facts = new StructuredFactStore(db), suppression = new MemorySuppressionStore(db);
  try {
    const input = { actorId: "a", field: "活动偏好", value: "用户周末喜欢去户外徒步", category: "tail:preference", sourceRef: "s1", metadata: grounded("s1", "我周末喜欢去户外徒步") };
    const fact = facts.applyFact(input)!.fact;
    facts.applyFact({ ...input, sourceRef: "s2", metadata: grounded("s2", "我也确认周末喜欢去户外徒步") });
    facts.applyFact({ actorId: "a", entity: "妹妹", field: "职业", value: "教师", sourceRef: "s1" });
    const index = new SqliteMemoryIndex(join(dir, "index.db"), "offline-reprojection"), deleted: string[] = [];
    const context: MemoryLifecycleExecutionContext = { components: { ...getMemoryComponents(), factStore: facts },
      runtime: { memory: index, lifecycle: new AgenticMemoryLifecycleService(index) }, suppression,
      graph: { getAllNodes: () => [{ id: "g1", metadata: { tailFactId: fact.id, sourceRef: "s1" } }],
        forgetNodeClosure: (_actor, ids) => { deleted.push(...ids); return ids.length; }, async flushPersistence() {}, forgetField: () => 0, forgetMatching: () => 0 } };
    const service = new MemoryLifecycleService(new MemoryLifecycleOpStore(db), async (action, plan) => {
      if (action.store === "profile") return { reconciled: true };
      if (action.store === "graph") {
        // Simulate the earlier clean projection being consumed before graph invalidation.
        await facts.projections.drain(async () => {});
        assert.equal(facts.projections.pending("a"), 0);
      }
      return executeMemoryLifecycleAction(action, plan, context);
    });
    const result = await service.execute({ actorId: "a", intent: "forget", target: { kind: "source_ref", sourceRef: "s1" } });
    const closure = result.actions["resolve:closure"] as { factFields: string[] };
    assert.ok(!closure.factFields.includes("职业")); assert.deepEqual(deleted, ["g1"]);
    assert.equal(facts.projections.pending("a"), 1);
    assert.equal(facts.getTailFacts("a")[0]?.sourceRef, "s2");
  } finally { db.close(); await rm(dir, { recursive: true, force: true }); }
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
