/**
 * 懒加载热路径的存储 IO 契约（2026-12-01）。
 *
 * 改动前：每次 load 至少 2 次 `getRecord`（首次校验 + isCurrent 复核），
 * 而 `getRecord` 在 SQLite 实现里是 2 次同步查询（resource_record + capability join）。
 * 改动后：复核走轻量 `getRecordStamp`（单表单行），并在 `invalidate` 时只清
 * 该资源的负缓存（此前 clear() 全表）。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { ResourceLazyLoader } from "../src/tools/tool-search/lazy-loader/lazy-loader.js";
import type { ResourceRecord } from "../src/tools/tool-search/registry/models.js";

function record(id: string, tenant = "tenant-a"): ResourceRecord {
  return {
    tenant_id: tenant,
    level3_pointer: id,
    created_at: "2026-01-01",
    updated_at: "2026-01-01",
    environment: "dev",
    auth_level: "default",
    versions: [],
    level1: {
      resource_id: id,
      resource_type: "tool",
      name: id,
      description: "test",
      domain: ["test"],
      capability: ["test"],
      tags: [],
      version: "1",
      status: "online",
      base_score: 0.5,
      embeddings: [],
      latency_ms: 1,
    },
    level2: {
      resource_id: id,
      input_type: "object",
      output_type: "object",
      use_cases: [],
      limitations: [],
      preconditions: [],
      dependencies: [],
    },
  };
}

function fixture() {
  const records = new Map(["a", "b"].map((id) => [id, record(id)]));
  const counters = { getRecord: 0, getRecordStamp: 0 };
  const store = {
    async getRecord(id: string) {
      counters.getRecord += 1;
      const value = records.get(id);
      return value ? structuredClone(value) : null;
    },
    async getRecordStamp(id: string) {
      counters.getRecordStamp += 1;
      const value = records.get(id);
      if (!value) return null;
      return {
        resource_id: value.level1.resource_id,
        tenant_id: value.tenant_id,
        updated_at: value.updated_at,
        level3_pointer: value.level3_pointer,
        version: String(value.level1.version ?? ""),
        status: String(value.level1.status ?? ""),
      };
    },
    async getLevel3(id: string) {
      return { resource_id: id, parameters: [], required_fields: [], validation_rules: {}, timeout_ms: 100 };
    },
  };
  const graph = { async getAlternatives() { return []; } };
  const loader = new ResourceLazyLoader(store as never, graph as never);
  return { loader, records, counters };
}

test("冷加载只读一次记录，复核走轻量戳", async () => {
  const f = fixture();
  const result = await f.loader.load("a");
  assert.equal(result.ok, true);
  assert.equal(f.counters.getRecord, 1, "loadValidated 只应读一次完整记录");
  assert.ok(f.counters.getRecordStamp >= 1, "复核应走 getRecordStamp");
  assert.equal(f.loader.cacheStats().store_reads, 2, "一次冷加载 = 1 次记录 + 1 次戳");
});

test("热命中仍然复核记录与戳，不会被缓存绕过", async () => {
  const f = fixture();
  await f.loader.load("a");
  const before = { ...f.counters };
  const warm = await f.loader.load("a");
  assert.equal(warm.cache_hit, true);
  assert.equal(f.counters.getRecord - before.getRecord, 1, "热命中也要读一次记录（校验授权/状态）");
  f.records.get("a")!.level1.status = "offline";
  assert.equal((await f.loader.load("a")).error_code, "RESOURCE_NOT_ONLINE");
});

test("存储缺少 getRecordStamp 时回落 getRecord，语义不变", async () => {
  const records = new Map([["a", record("a")]]);
  let reads = 0;
  const store = {
    async getRecord(id: string) {
      reads += 1;
      const value = records.get(id);
      return value ? structuredClone(value) : null;
    },
    async getLevel3(id: string) {
      return { resource_id: id, parameters: [], required_fields: [], validation_rules: {}, timeout_ms: 100 };
    },
  };
  const loader = new ResourceLazyLoader(store as never, { async getAlternatives() { return []; } } as never);
  assert.equal((await loader.load("a")).ok, true);
  assert.equal(reads, 2, "回落路径：1 次完整记录 + 1 次复核");
});

test("invalidate 只清该资源的负缓存，不影响其他资源", async () => {
  const f = fixture();
  assert.equal((await f.loader.load("missing")).error_code, "RESOURCE_NOT_FOUND");
  const afterNegative = f.counters.getRecord;
  assert.equal((await f.loader.load("missing")).error_code, "RESOURCE_NOT_FOUND");
  assert.equal(f.counters.getRecord, afterNegative, "第二次应直接命中负缓存");

  await f.loader.invalidate("a"); // 另一个资源失效
  assert.equal((await f.loader.load("missing")).error_code, "RESOURCE_NOT_FOUND");
  assert.equal(f.counters.getRecord, afterNegative, "invalidate(a) 不应清掉 missing 的负缓存");
});
