/**
 * 工具面优化前后对比基准（2026-12-01）。
 *
 * 口径：同一台机器、同一份进程内数据，逐项对比「旧算法 / 新算法」的确定成本。
 * 不涉及真实 LLM、不涉及线上流量；数字用于判断改动方向与量级，不是 SLA。
 *
 * 运行：
 *   node --import tsx --expose-gc scripts/bench-tool-surface.ts
 *   AGENT_GRAPH_CACHE_MAX=10000 node --import tsx --expose-gc scripts/bench-tool-surface.ts  # 模拟旧的无界图缓存
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ChatCompletionTool } from "openai/resources/chat/completions";

import { computeToolsSignature } from "../server/src/tools/tool-search/catalog-version.js";
import { getToolIntentMetadata } from "../server/src/tools/tool-search/intent-metadata.js";

// ───────────────────────── 旧实现（对照基线） ─────────────────────────

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  return `{${Object.entries(value as Record<string, unknown>).filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

function legacySignature(tools: ChatCompletionTool[], contextVersion = ""): string {
  const descriptors = tools.map((tool) => ({ tool, intent: tool.type === "function" ? getToolIntentMetadata(tool.function.name) : null }));
  const normalized = descriptors.map(canonicalJson).sort();
  return createHash("sha256").update(canonicalJson([contextVersion, normalized])).digest("hex");
}

// ───────────────────────── 合成工具面 ─────────────────────────

const DESC = "在用户要求查看/处理某类信息时使用。参数说明：query 为自然语言检索词；limit 控制返回条数。返回结构化结果并附带来源摘要，便于后续核验与二次调用。".repeat(2);

function makeTools(count: number): ChatCompletionTool[] {
  return Array.from({ length: count }, (_, i) => ({
    type: "function" as const,
    function: {
      name: `domain_${i % 17}_tool_${i}`,
      description: `${DESC}（工具 ${i}）`,
      parameters: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["open", "close", "status"] },
          query: { type: "string", description: "检索词" },
          limit: { type: "integer", minimum: 1, maximum: 50 },
          options: {
            type: "object",
            properties: { deep: { type: "boolean" }, lang: { type: "string", enum: ["zh", "en"] } },
          },
        },
        required: ["action"],
      },
    },
  }));
}

function timeIt(fn: () => void, iterations: number): { ms: number; perCallUs: number } {
  // 预热一次，避免首次 JIT 影响
  fn();
  const start = performance.now();
  for (let i = 0; i < iterations; i += 1) fn();
  const ms = performance.now() - start;
  return { ms: Math.round(ms * 100) / 100, perCallUs: Math.round((ms * 1000) / iterations) };
}

function benchSignature(): Record<string, unknown> {
  const rows: Array<Record<string, number>> = [];
  for (const count of [176, 500, 1000]) {
    const tools = makeTools(count);
    const iterations = count >= 1000 ? 10 : 20;
    const oldRun = timeIt(() => legacySignature(tools), iterations);
    // 新实现有数组身份 memo，这里传浅拷贝（新身份、同内容）以度量冷哈希成本，
    // 否则测到的是 memo 命中（0ms），对不上旧实现的工作量。
    const newRun = timeIt(() => computeToolsSignature([...tools]), iterations);
    rows.push({
      tools: count,
      old_ms: oldRun.ms,
      new_ms: newRun.ms,
      old_per_call_ms: Math.round((oldRun.perCallUs / 1000) * 100) / 100,
      new_per_call_ms: Math.round((newRun.perCallUs / 1000) * 100) / 100,
      speedup: Math.round((oldRun.ms / Math.max(newRun.ms, 0.01)) * 10) / 10,
    });
  }
  return { rows };
}

function benchRepeatedSignature(): Record<string, unknown> {
  const tools = makeTools(500);
  // 模拟「同一份内置工具数组被每轮重复签名」：新实现有身份 memo。
  const oldRun = timeIt(() => legacySignature(tools), 50);
  const newRun = timeIt(() => computeToolsSignature(tools), 50);
  return {
    calls: 50,
    old_ms: oldRun.ms,
    new_ms: newRun.ms,
    speedup: Math.round((oldRun.ms / Math.max(newRun.ms, 0.001)) * 10) / 10,
  };
}

async function benchLazyLoaderStore(): Promise<Record<string, unknown>> {
  const { ToolRegistryStore } = await import("../server/src/tools/tool-search/registry/store.js");
  const dir = mkdtempSync(join(tmpdir(), "nextbot-bench-"));
  const store = new ToolRegistryStore({ sqlitePath: join(dir, "bench.db") });
  try {
    await store.initialize();
    const records = Array.from({ length: 50 }, (_, i) => ({
      tenant_id: "bench",
      level3_pointer: `res_${i}`,
      created_at: "2026-01-01T00:00:00.000Z",
      updated_at: "2026-01-01T00:00:00.000Z",
      environment: "dev" as const,
      auth_level: "default" as const,
      versions: [],
      level1: {
        resource_id: `res_${i}`,
        resource_type: "tool" as const,
        name: `res_${i}`,
        description: "bench resource",
        domain: ["bench"],
        capability: ["bench"],
        tags: [],
        version: "1",
        status: "online" as const,
        base_score: 0.5,
        embeddings: [],
        latency_ms: 1,
      },
      level2: {
        resource_id: `res_${i}`,
        input_type: "object",
        output_type: "object",
        use_cases: [],
        limitations: [],
        preconditions: [],
        dependencies: [],
      },
    }));
    for (const record of records) {
      await store.upsertRecord(record as never);
      // 真实路径里 level-2 单独落表；不写会让 getRecord 走「缺少能力」告警分支，
      // 那会把 console 输出算进旧实现的成本，对比较不公平。
      await store.upsertLevel2(record.level2 as never);
    }

    const ids = records.map((r) => r.level1.resource_id);
    const iterations = 1000;
    const oldRun = timeIt(() => {
      for (const id of ids) void (store as unknown as { getRecord(id: string): Promise<unknown> }).getRecord(id);
    }, iterations);
    const newRun = timeIt(() => {
      for (const id of ids) void (store as unknown as { getRecordStamp(id: string): Promise<unknown> }).getRecordStamp(id);
    }, iterations);

    const perLoadOld = Math.round((oldRun.perCallUs / ids.length) * 100) / 100;
    const perLoadNew = Math.round((newRun.perCallUs / ids.length) * 100) / 100;
    return {
      records: ids.length,
      calls: iterations * ids.length,
      // 一次 load 的复核成本：旧 = getRecord（2 条 SQL），新 = getRecordStamp（1 条 SQL）
      old_us_per_lookup: perLoadOld,
      new_us_per_lookup: perLoadNew,
      speedup: Math.round((perLoadOld / Math.max(perLoadNew, 0.01)) * 10) / 10,
    };
  } finally {
    await store.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

async function benchGraphCache(): Promise<Record<string, unknown>> {
  const { buildDeferredCatalog } = await import("../server/src/tools/tool-search/catalog.js");
  const { adaptiveSearchDeferredTools, adaptiveGraphCacheStats } = await import("../server/src/tools/tool-search/adaptive-catalog.js");

  const distinct = 40;
  const toolsPerCatalog = 30;
  const start = performance.now();
  for (let i = 0; i < distinct; i += 1) {
    const tools = Array.from({ length: toolsPerCatalog }, (_, j) => ({
      type: "function" as const,
      function: {
        name: `g${i}_tool_${j}`,
        description: `第 ${i} 组工具 ${j}：打开/读取网页或会话内容。`,
        parameters: { type: "object", properties: { q: { type: "string" } } },
      },
    }));
    await adaptiveSearchDeferredTools(buildDeferredCatalog(tools), "嗯", 3);
  }
  const elapsed = performance.now() - start;
  (globalThis as { gc?: () => void }).gc?.();
  const heapMb = Math.round((process.memoryUsage().heapUsed / 1024 / 1024) * 10) / 10;
  const cache = adaptiveGraphCacheStats();
  return {
    distinct_catalogs: distinct,
    tools_per_catalog: toolsPerCatalog,
    elapsed_ms: Math.round(elapsed),
    cache,
    // 缓存里实际驻留的记录数 vs 旧的无界行为会驻留的数量
    retained_records: cache.entries * toolsPerCatalog,
    unbounded_records: cache.built * toolsPerCatalog,
    heap_mb: heapMb,
  };
}

function benchFaceTokens(): Record<string, unknown> {
  const tools = makeTools(48);
  const tokenOf = (slice: ChatCompletionTool[]) =>
    Math.round(JSON.stringify(slice.map((t) => t.function)).length / 3.2);
  return {
    face_20_tokens: tokenOf(tools.slice(0, 20)),
    face_48_tokens: tokenOf(tools.slice(0, 48)),
    delta_pct: Math.round(((tokenOf(tools) - tokenOf(tools.slice(0, 20))) / tokenOf(tools.slice(0, 20))) * 1000) / 10,
  };
}

const result: Record<string, unknown> = {
  env: { node: process.version, graph_cache_max: process.env.AGENT_GRAPH_CACHE_MAX ?? "(default 8)" },
  signature: benchSignature(),
  signature_repeat: benchRepeatedSignature(),
  face_tokens: benchFaceTokens(),
};
result.lazy_loader_store = await benchLazyLoaderStore();
result.graph_cache = await benchGraphCache();

console.log(JSON.stringify(result, null, 2));
