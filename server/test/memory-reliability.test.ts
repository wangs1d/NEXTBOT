import assert from "node:assert/strict";
import test from "node:test";
import Database from "better-sqlite3";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { MemoryBridgeService, type BridgeGraphLike } from "../src/agentic-memory/memory-bridge-service.js";
import { MemoryLifecycleOpStore } from "../src/agentic-memory/memory-lifecycle-ops.js";
import { MemoryLifecycleService } from "../src/agentic-memory/memory-lifecycle-controller.js";
import { AgenticMemoryIngestService } from "../src/agentic-memory/ingest.js";
import { createMemoryRecord } from "../src/agentic-memory/memory-record.js";
import { NarrativeMemoryFacade, type NarrativeMemoryPort } from "../src/services/narrative-memory-port.js";
import { MemoryConsolidationService, type MemoryCandidate } from "../src/services/memory-consolidation-service.js";
import { MemoryInbox } from "../src/agentic-memory/memory-inbox.js";
import { SqliteMemoryIndex } from "../src/agentic-memory/sqlite-memory-index.js";
import { prepareMemoryWrite } from "../src/agentic-memory/write-policy.js";
import { nextGraphRetentionStage } from "../src/memory/graph-retention.js";
import { MemorySuppressionStore, setMemorySuppressionStoreForTests } from "../src/agentic-memory/memory-suppression.js";
import type { UnifiedExtraction } from "../src/agentic-memory/unified-extractor.js";
import { HumanLikeMemoryService } from "../src/services/human-like-memory-service.js";
import { AgenticMemoryFtsStore } from "../src/agentic-memory/fts-store.js";

process.env.AGENT_MEMORY_LLM_REVIEW_ENABLED = "0";
process.env.AGENT_AGENTIC_MEMORY_LLM_API_KEY = "sk-placeholder-test";

const extraction = (overrides: Partial<UnifiedExtraction> = {}): UnifiedExtraction => ({
  decision: "remember", memories: ["用户喜欢周末爬山"], facts: [], understandings: [],
  corrections: [], forget: [], referents: [], ...overrides,
});

async function temporary(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "memory-reliability-"));
  try { await fn(dir); } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); }
}

function bridgeFixture() {
  const writes: string[] = [], deleted: string[] = [];
  let failDelete = false;
  const graph = {
    async ingest(_actor: string, text: string) { writes.push(text); return "node"; },
    async flushPersistence() {},
    getAllNodes() { return []; },
    attachNodeMetadata() { return true; },
  } as unknown as BridgeGraphLike;
  const db = new Database(":memory:");
  const bridge = new MemoryBridgeService({
    async delete(id) { if (failDelete) throw new Error("offline"); deleted.push(id); },
  }, graph, {
    async writeDecidedDetailed() { return [{ id: "index-1", memory: "用户喜欢周末爬山" }]; },
    async persistUnifiedExtraction(_a, _s, value) { return value.memories.map((memory) => ({ id: "index-1", memory })); },
  }, { async searchStructured() { return []; } }, db);
  return { bridge, graph, writes, deleted, failDelete: (value: boolean) => { failDelete = value; } };
}

test("reject plus side data executes commands without putting rejected raw text in graph", async () => {
  const fixture = bridgeFixture();
  try {
    const result = await fixture.bridge.writeUnified("actor", "event:1", "被拒绝的原文", { context: "main", highSignal: true },
      extraction({ decision: "reject", facts: [{ field: "职业", value: "开发者" }], forget: ["居住地"] }));
    assert.deepEqual(fixture.writes, []);
    assert.equal(result.status, "rejected");
  } finally { fixture.bridge.close(); }
});

test("graph policy decline commits without receipt-loop; graph throw still never issues a successful receipt", async () => {
  const fixture = bridgeFixture();
  try {
    // 图无异常返回 null = 策略性拒绝（遗忘/停用等），不是失败——判失败会进
    // 生命周期重试账本无限重放（「哥帅吗？」毒丸事故，2026-12-13）。
    fixture.graph.ingest = async () => null;
    const declined = await fixture.bridge.writeUnified("actor", "event:1", "用户喜欢周末爬山", { context: "main", highSignal: true });
    assert.equal(declined.ok, true);
    assert.equal(declined.status, "committed");
    assert.equal(fixture.bridge.hasRecentWrite("actor", "用户喜欢周末爬山"), true);
    // 真失败（抛异常）仍然不能收到成功回执，且不落去重账本（用新文本绕开去重短路）
    fixture.graph.ingest = async () => "node";
    fixture.graph.flushPersistence = async () => { throw new Error("disk unavailable"); };
    const other = "用户喜欢周末潜水";
    await assert.rejects(fixture.bridge.writeUnified("actor", "event:2", other, { context: "main", highSignal: true }), /disk/);
    assert.equal(fixture.bridge.hasRecentWrite("actor", other), false);
  } finally { fixture.bridge.close(); }
});

test("facade failure does not emit onWrite or silently resolve ingest", async () => {
  let notifications = 0;
  const facade = new NarrativeMemoryFacade(null, null, null, null, {
    async writeUnified() { return { ok: false, graphNodeId: null, mem0Items: [] }; },
  } as never, () => { notifications++; });
  await assert.rejects(facade.ingest("actor", "用户喜欢周末爬山", "event:1"), /incomplete/);
  assert.equal((await facade.writeDecided("actor", "用户喜欢周末爬山", "event:1", { context: "main", highSignal: true })).persisted, false);
  assert.equal(notifications, 0);
});

test("missing/hard-deleted graph node still deletes its vector; failure remains retryable beyond three attempts", async () => {
  const fixture = bridgeFixture();
  try {
    await fixture.bridge.writeUnified("actor", "event:1", "用户喜欢周末爬山", { context: "main", highSignal: true });
    fixture.failDelete(true);
    for (let i = 0; i < 4; i++) {
      assert.equal((await fixture.bridge.syncForgetting("actor")).forgottenLinks, 0);
      assert.equal(fixture.bridge.listLinks({ activeOnly: true }).length, 1);
    }
    fixture.failDelete(false);
    assert.equal((await fixture.bridge.syncForgetting("actor")).deletedMem0, 1);
    assert.deepEqual(fixture.deleted, ["index-1"]);
  } finally { fixture.bridge.close(); }
});

test("empty or failed index writes propagate failure instead of returning successful empty results", async () => {
  const ingest = new AgenticMemoryIngestService({ async add() { return { results: [] }; } } as never);
  await assert.rejects(ingest.persistUnifiedExtraction("actor", "event:1", extraction(), "main", true), /incomplete/);
  await assert.rejects(ingest.writeDecidedDetailed("actor", "event:1", "用户喜欢周末爬山", "main", true), /receipt/);
});

test("graph read failure never turns healthy linkage into a deletion request", async () => {
  const fixture = bridgeFixture();
  try {
    await fixture.bridge.writeUnified("actor", "event:1", "用户喜欢周末爬山", { context: "main", highSignal: true });
    fixture.graph.getAllNodes = () => { throw new Error("graph unavailable"); };
    await assert.rejects(fixture.bridge.syncForgetting("actor"), /graph unavailable/);
    assert.deepEqual(fixture.deleted, []);
    assert.equal(fixture.bridge.listLinks({ activeOnly: true }).length, 1);
  } finally { fixture.bridge.close(); }
});

test("critical asynchronous hooks must commit before success, optional hooks are isolated", async () => {
  const ingest = new AgenticMemoryIngestService({ async add() { return { results: [{ id: "i", memory: "用户喜欢周末爬山" }] }; } } as never);
  let committed = false;
  ingest.addWriteHook(async () => { await Promise.resolve(); committed = true; }, { critical: true });
  ingest.addWriteHook(async () => { throw new Error("optional notification failure"); });
  await ingest.persistUnifiedExtraction("actor", "event:1", extraction(), "main", true);
  assert.equal(committed, true);
  ingest.addWriteHook(async () => { throw new Error("authoritative store unavailable"); }, { critical: true });
  await assert.rejects(ingest.persistUnifiedExtraction("actor", "event:2", extraction(), "main", true), /Critical memory/);
});

test("admission is idempotent and cannot resurrect suppressed text through raw fallback", async () => {
  const store = new MemorySuppressionStore(new Database(":memory:"));
  setMemorySuppressionStoreForTests(store);
  try {
    store.rememberForgotten("actor", "爬山");
    const first = prepareMemoryWrite("actor", "event:1", "用户喜欢周末爬山", extraction());
    const second = prepareMemoryWrite("actor", "event:1", "任何原文兜底都不应出现", first.extraction);
    assert.equal(first.text, ""); assert.equal(second.text, "");
    store.rememberForgottenField("actor", "居住地");
    const field = prepareMemoryWrite("actor", "event:1", "我住杭州", extraction({ memories: ["用户住杭州"], facts: [{ field: "居住地", value: "杭州" }] }));
    assert.deepEqual(field.extraction?.facts, []); assert.equal(field.text, "");
    store.markActorCleared("actor", "2026-01-01T00:00:00Z");
    assert.equal(store.isBeforeActorClear("actor", "2025-01-01T00:00:00Z"), true);
    assert.equal(store.isBeforeActorClear("actor", "2026-02-01T00:00:00Z"), false);
    store.purgeActor("actor");
    assert.equal(store.isBeforeActorClear("actor", "2025-01-01T00:00:00Z"), true);
  } finally { setMemorySuppressionStoreForTests(null); store.close(); }
});

test("FTS respects clear/forget barriers even when stale index rows still exist", () => {
  const suppression = new MemorySuppressionStore(new Database(":memory:"));
  const fts = new AgenticMemoryFtsStore(new Database(":memory:"));
  setMemorySuppressionStoreForTests(suppression);
  try {
    fts.indexMemories("actor", [{ id: "old", memory: "用户喜欢咖啡", createdAt: "2025-01-01T00:00:00Z" }]);
    assert.equal(fts.search("actor", "咖啡").length, 1);
    suppression.markActorCleared("actor", "2026-01-01T00:00:00Z");
    assert.equal(fts.search("actor", "咖啡").length, 0);
    fts.indexMemories("actor", [{ id: "new", memory: "用户喜欢咖啡", metadata: {
      memoryRecord: { createdAt: "2026-02-01T00:00:00Z" },
    } }]);
    assert.equal(fts.search("actor", "咖啡")[0]?.memoryId, "new");
    suppression.rememberForgotten("actor", "咖啡");
    assert.equal(fts.search("actor", "咖啡").length, 0);
  } finally { setMemorySuppressionStoreForTests(null); fts.close(); suppression.close(); }
});

test("inbox imports legacy once, recovers running work, and preserves cached extraction", async () => temporary(async (dir) => {
  const legacy = join(dir, "candidates.json"), path = join(dir, "inbox.db");
  const candidate: MemoryCandidate = { actorId: "actor", text: "用户喜欢周末爬山", source: "event:1", context: "main", highSignal: true, createdAt: new Date().toISOString() };
  await writeFile(legacy, JSON.stringify({ candidates: [candidate] }));
  const inbox = new MemoryInbox(path, legacy);
  const restored = inbox.pending()[0]!;
  restored.prepared = { decision: { decision: "remember", confidence: 1, importance: .8, reasons: [], semanticClass: "stable_preference" }, text: candidate.text, unified: extraction() };
  inbox.stage(restored);
  const rebooted = new MemoryInbox(path, legacy);
  assert.equal(rebooted.pending().length, 1);
  assert.deepEqual(rebooted.pending()[0]?.prepared, restored.prepared);
  rebooted.acknowledge([restored.id!]);
  assert.equal(new MemoryInbox(path, legacy).pending().length, 0);
}));

test("persisted:false is retried and eventually retained in dead letter, not lost", async () => temporary(async (dir) => {
  const old = process.env.AGENT_MEMORY_UNIFIED_EXTRACT_ENABLED;
  process.env.AGENT_MEMORY_UNIFIED_EXTRACT_ENABLED = "0";
  try {
    const service = new MemoryConsolidationService({ narrative: { async writeDecided() { return { persisted: false }; } } as NarrativeMemoryPort,
      kvSync: null, memory: null, filePath: join(dir, "queue.json") });
    service.submitCandidate({ actorId: "actor", text: "我对花生过敏，必须避免花生", sourceRole: "user", source: "event:1", context: "main", highSignal: true, createdAt: new Date().toISOString() });
    await service.flushAll(); await service.flushAll(); await service.flushAll();
    assert.equal(service.pendingCount(), 0);
    assert.equal(service.getQueueTelemetry().dead_letter, 1);
    assert.equal(service.retryDeadLetters("actor"), 1);
    assert.equal(service.pendingCount("actor"), 1);
    assert.equal(service.getQueueTelemetry().dead_letter ?? 0, 0);
    await service.pauseAndDiscardActor("actor");
  } finally {
    if (old === undefined) delete process.env.AGENT_MEMORY_UNIFIED_EXTRACT_ENABLED;
    else process.env.AGENT_MEMORY_UNIFIED_EXTRACT_ENABLED = old;
  }
}));

test("lifecycle refuses false receipts, recovers interrupted running operations, and replays", async () => {
  const store = new MemoryLifecycleOpStore(new Database(":memory:"));
  try {
    let healthy = false;
    const service = new MemoryLifecycleService(store, async () => ({ persisted: healthy }));
    const record = createMemoryRecord({ actorId: "actor", sourceRef: "event:1", text: "用户喜欢周末爬山" });
    await assert.rejects(service.execute({ opId: "op", actorId: "actor", intent: "upsert", target: { kind: "record", record, text: "用户喜欢周末爬山", source: "event:1" } }), /did not commit/);
    assert.equal(store.get("op")?.status, "failed");
    assert.equal(store.completedActionIds("op").size, 0);
    store.markRunning("op"); store.recoverInterrupted();
    assert.equal(store.retryable()[0]?.opId, "op");
    healthy = true; await service.replay("op");
    assert.equal(store.get("op")?.status, "completed");
  } finally { store.close(); }
});

test("retention uses wall clock, persisted residence time and confirmation protection", () => {
  const now = Date.parse("2026-12-01T00:00:00Z");
  const policy = { coldStorageAfterDays: 45, softDeleteAfterDays: 120, hardDeleteAfterDays: 365 };
  const node = { deletionStage: "active", lastAccessedAt: "2025-01-01T00:00:00Z", metadata: {} as Record<string, unknown> };
  assert.equal(nextGraphRetentionStage(node, policy, now), "downranked");
  node.deletionStage = "downranked";
  node.metadata.retentionStageChangedAt = new Date(now).toISOString();
  for (let i = 0; i < 100; i++) assert.equal(nextGraphRetentionStage(node, policy, now), null);
  assert.equal(nextGraphRetentionStage(node, policy, now + 86_400_000), "cold");
  assert.equal(nextGraphRetentionStage({ ...node, correctness: "confirmed" }, policy, now + 86_400_000), null);
});

test("explicit forgetting closes transitive derived summaries without deleting another actor", () => {
  const graph = new HumanLikeMemoryService("unused-memory-test.json", "unused-policy-test.json");
  // Pure in-memory fixture: no embeddings, timers, or production files involved.
  const fixture = graph as unknown as { schedulePersist(): void; store: { nodes: Record<string, {
    id: string; actorId: string; summary: string; deletionStage: string; metadata: Record<string, unknown>;
  }> } };
  fixture.schedulePersist = () => {};
  fixture.store.nodes = Object.fromEntries([
    { id: "root", actorId: "actor", summary: "原始秘密", deletionStage: "active", metadata: {} },
    { id: "derived", actorId: "actor", summary: "不同措辞的推论", deletionStage: "active", metadata: { derivedFrom: ["root"] } },
    { id: "promoted", actorId: "actor", summary: "再次概括", deletionStage: "active", metadata: { promotedFromNodeIds: ["derived"] } },
    { id: "other", actorId: "other", summary: "原始秘密", deletionStage: "active", metadata: {} },
  ].map((node) => [node.id, node]));
  assert.equal(graph.forgetMatching("actor", "秘密"), 3);
  assert.equal(graph.getAllNodes("actor").length, 0);
  assert.equal(graph.getAllNodes("other").length, 1);
});

test("lifecycle persists commands before actor serialization, including nested side commands", async () => {
  const store = new MemoryLifecycleOpStore(new Database(":memory:"));
  let release!: () => void;
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const service = new MemoryLifecycleService(store, async () => { await hold; return { ok: true }; });
  const first = service.execute({ opId: "first", actorId: "actor", intent: "forget", target: { kind: "keyword", key: "A" } });
  const second = service.execute({ opId: "second", actorId: "actor", intent: "forget", target: { kind: "field", key: "居住地" } });
  try {
    assert.equal(store.get("second")?.status, "pending");
    assert.equal(service.getRequest("second")?.actorId, "actor");
  } finally { release(); await Promise.all([first, second]); store.close(); }
});

test("native index is persistent, idempotent, actor/context isolated and model namespaced", async () => temporary(async (dir) => {
  let embeds = 0;
  const embed = async (text: string) => { embeds++; return text.includes("咖啡") ? [1, 0] : [0, 1]; };
  const path = join(dir, "native.db");
  const index = new SqliteMemoryIndex(path, "model-a", embed);
  const options = { userId: "actor", infer: false, metadata: { context: "main", sourceRef: "event:1" } };
  const first = await index.add([{ role: "user", content: "用户喜欢咖啡" }], options);
  const repeat = await index.add([{ role: "user", content: "用户喜欢咖啡" }], options);
  assert.equal(first.results[0]?.id, repeat.results[0]?.id); assert.equal(embeds, 1);
  await index.add([{ role: "user", content: "用户喜欢咖啡" }], { ...options, userId: "other" });
  const rebooted = new SqliteMemoryIndex(path, "model-a", embed);
  assert.equal((await rebooted.search("咖啡", { filters: { user_id: "actor", context: "main" } })).results.length, 1);
  assert.equal((await rebooted.getAll({ filters: { user_id: "actor", context: "notes" } })).results.length, 0);
  assert.equal((await new SqliteMemoryIndex(path, "model-b", embed).getAll({ filters: { user_id: "actor" } })).results.length, 0);
  await assert.rejects(index.getAll(), /filters.user_id/);
  await assert.rejects(index.add([{ role: "user", content: "不能二次抽取" }], { userId: "actor", infer: true }), /infer:false/);
  await index.delete(first.results[0]!.id);
  assert.equal((await index.getAll({ filters: { user_id: "actor" } })).results.length, 0);
  assert.equal((await index.getAll({ filters: { user_id: "other" } })).results.length, 1);
}));

test("native migration preserves IDs/timestamps and edited records remain deduplicated", async () => temporary(async (dir) => {
  const index = new SqliteMemoryIndex(join(dir, "native.db"), "lexical-only");
  const imported = { id: "original-mem0-id", memory: "用户喜欢咖啡", createdAt: "2026-01-01T00:00:00Z",
    metadata: { actorId: "actor", context: "main", sourceRole: "user" } };
  assert.equal(await index.importItems("actor", [imported]), 1);
  assert.equal(await index.importItems("actor", [imported]), 0);
  const repeat = await index.add([{ role: "user", content: imported.memory }], { userId: "actor", infer: false });
  assert.equal(repeat.results[0]?.id, imported.id);
  assert.equal(repeat.results[0]?.createdAt, imported.createdAt);
  await index.update(imported.id, "用户喜欢拿铁");
  assert.equal((await index.add([{ role: "user", content: "用户喜欢拿铁" }], { userId: "actor", infer: false })).results[0]?.id, imported.id);
  assert.equal((await index.getAll({ filters: { user_id: "actor" } })).results.length, 1);
  await assert.rejects(index.importItems("other", [imported]), /actor mismatch/);
  await assert.rejects(index.importItems("actor", [{ ...imported, memory: "覆盖编辑后的内容" }]), /ID conflict/);
}));

test("migration CLI defaults to dry-run without creating its target database", async () => temporary(async (dir) => {
  const input = join(dir, "snapshot.json"), target = join(dir, "must-not-exist.db");
  await writeFile(input, JSON.stringify({ actorId: "actor", results: [{ id: "old-id", memory: "历史记忆" }] }));
  const script = fileURLToPath(new URL("../scripts/import-memory-index.ts", import.meta.url));
  const stdout = execFileSync(process.execPath, ["--import", "tsx", script, `--input=${input}`, `--target=${target}`], { encoding: "utf8" });
  assert.equal(JSON.parse(stdout.trim()).mode, "dry-run");
  assert.equal(existsSync(target), false);
}));
