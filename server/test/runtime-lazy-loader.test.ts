import assert from "node:assert/strict";
import test from "node:test";
import { ResourceLazyLoader, type LazyLoaderOptions } from "../src/tools/tool-search/lazy-loader/lazy-loader.js";
import type { ResourceRecord, Level3Schema } from "../src/tools/tool-search/registry/models.js";

function record(id: string, tenant = "tenant-a"): ResourceRecord {
  return {
    tenant_id: tenant, level3_pointer: id, created_at: "2026-01-01", updated_at: "2026-01-01", environment: "dev", auth_level: "default", versions: [],
    level1: { resource_id: id, resource_type: "tool", name: id, description: "test", domain: ["test"], capability: ["test"], tags: [], version: "1", status: "online", base_score: 0.5, embeddings: [], latency_ms: 1 },
    level2: { resource_id: id, input_type: "object", output_type: "object", use_cases: [], limitations: [], preconditions: [], dependencies: [] },
  };
}
function fixture(options?: LazyLoaderOptions) {
  const records = new Map(["a", "b", "c"].map((id) => [id, record(id)]));
  let reads = 0;
  let gate: Promise<void> | undefined;
  const store = {
    async getRecord(id: string) { const value = records.get(id); return value ? structuredClone(value) : null; },
    async getLevel3(id: string): Promise<Level3Schema> { reads++; await gate; return { resource_id: id, parameters: [], required_fields: [], validation_rules: {}, timeout_ms: 100 }; },
  };
  const graph = { async getAlternatives() { return [...records.values()].filter((r) => r.level1.resource_id === "c"); } };
  const loader = new ResourceLazyLoader(store as never, graph as never, options);
  return { loader, records, reads: () => reads, setGate: (value: Promise<void>) => { gate = value; } };
}

test("100 concurrent schema loads are single-flight and caller mutations do not poison cache", async () => {
  const f = fixture();
  const results = await Promise.all(Array.from({ length: 100 }, () => f.loader.load("a", { tenantId: "tenant-a" })));
  assert.ok(results.every((result) => result.ok));
  assert.equal(f.reads(), 1);
  assert.equal(f.loader.cacheStats().coalesced, 99);
  results[0].schema!.resource_id = "mutated";
  assert.equal(results[1].schema!.resource_id, "a");
  assert.equal((await f.loader.load("a", { tenantId: "tenant-a" })).schema?.resource_id, "a");
});

test("warm cache never bypasses tenant, authorization, online status or active version", async () => {
  const f = fixture();
  assert.equal((await f.loader.load("a", { tenantId: "tenant-a" })).ok, true);
  assert.equal((await f.loader.load("a", { tenantId: "tenant-b" })).error_code, "RESOURCE_DENIED");
  assert.equal((await f.loader.load("a", { accessScope: "denied", canAccess: () => false })).error_code, "RESOURCE_DENIED");
  assert.equal((await f.loader.load("a", { canAccess: () => true })).error_code, "ACCESS_SCOPE_REQUIRED");
  f.records.get("a")!.level1.status = "offline";
  assert.equal((await f.loader.load("a")).error_code, "RESOURCE_NOT_ONLINE");
  f.records.get("a")!.level1.status = "online";
  f.records.get("a")!.level1.version = "2";
  assert.equal((await f.loader.load("a", { schemaVersion: "1" })).error_code, "SCHEMA_VERSION_MISMATCH");
  assert.equal((await f.loader.load("a", { schemaVersion: "2" })).cache_hit, false);
});

test("equal accessScope never shares another caller's authorization decision", async () => {
  const f = fixture();
  let release!: () => void;
  f.setGate(new Promise<void>((resolve) => { release = resolve; }));
  const owner = f.loader.load("a", { tenantId: "tenant-a", accessScope: "shared" });
  const denied = f.loader.load("a", { tenantId: "tenant-a", accessScope: "shared", canAccess: () => false });
  const allowed = f.loader.load("a", { tenantId: "tenant-a", accessScope: "shared", canAccess: () => true });
  release();
  assert.equal((await owner).ok, true);
  assert.equal((await denied).error_code, "RESOURCE_DENIED");
  assert.equal((await allowed).ok, true);
  assert.equal(f.loader.cacheStats().coalesced, 0);
});

test("invalidation during an awaited authorization recheck cannot publish a stale schema", async () => {
  const f = fixture();
  let checks = 0;
  const result = await f.loader.load("a", { accessScope: "authorized", canAccess: async () => {
    if (++checks === 2) await f.loader.invalidate("a");
    return true;
  } });
  assert.equal(result.error_code, "RESOURCE_CHANGED");
  assert.equal(f.loader.cacheStats().memory_entries, 0);
});

test("invalidating one resource preserves unrelated warm caches and defeats stale inflight publication", async () => {
  const f = fixture();
  await f.loader.load("a");
  await f.loader.load("b");
  await f.loader.invalidate("a");
  assert.equal((await f.loader.load("b")).cache_hit, true);
  let release!: () => void;
  f.setGate(new Promise<void>((resolve) => { release = resolve; }));
  const pending = f.loader.load("a");
  await new Promise<void>((resolve) => setImmediate(resolve));
  await f.loader.invalidate("a");
  release();
  assert.equal((await pending).error_code, "RESOURCE_CHANGED");
  assert.equal((await f.loader.load("a")).cache_hit, false);
});

test("invalidation while awaiting a cache write prevents stale success receipts", async () => {
  const f = fixture({ redisUrl: "redis://fixture.invalid" });
  let writes = 0;
  const redis = {
    isOpen: true,
    async get() { return null; },
    async del() { return 1; },
    async set() { if (++writes === 1) await f.loader.invalidate("a"); return "OK"; },
  };
  // Inject a local transport fixture: no external Redis connection is opened.
  (f.loader as unknown as { redis: typeof redis }).redis = redis;
  assert.equal((await f.loader.load("a")).error_code, "RESOURCE_CHANGED");
  assert.equal(f.loader.cacheStats().memory_entries, 0);
  const fresh = await f.loader.load("a");
  assert.equal(fresh.ok, true);
  assert.equal(fresh.cache_hit, false);
  assert.equal(f.reads(), 2);
});

test("missing dependencies fail closed; substitutions must be online, authorized and type compatible", async () => {
  const f = fixture();
  f.records.get("a")!.level2.dependencies = ["missing"];
  assert.equal((await f.loader.load("a")).error_code, "DEPENDENCY_UNAVAILABLE");
  f.records.get("a")!.level2.dependencies = ["b"];
  f.records.get("b")!.level1.status = "offline";
  f.records.get("c")!.tenant_id = "other";
  assert.equal((await f.loader.load("a", { tenantId: "tenant-a" })).error_code, "DEPENDENCY_UNAVAILABLE");
  f.records.get("c")!.tenant_id = "tenant-a";
  f.records.get("c")!.level2.output_type = "incompatible";
  assert.equal((await f.loader.load("a", { tenantId: "tenant-a" })).error_code, "DEPENDENCY_UNAVAILABLE");
  f.records.get("c")!.level2.output_type = "object";
  assert.deepEqual((await f.loader.load("a", { tenantId: "tenant-a" })).dependency_substitutions, [{ dependency_resource_id: "b", alternative_resource_id: "c" }]);
});
