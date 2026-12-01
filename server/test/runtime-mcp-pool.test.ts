import assert from "node:assert/strict";
import test from "node:test";
import { McpConnectionPool } from "../src/tools/tool-search/lazy-loader/mcp-connection-pool.js";
import type { Level3McpSchema } from "../src/tools/tool-search/registry/models.js";

const schema = (changes: Partial<Level3McpSchema> = {}): Level3McpSchema => ({ resource_id: "test-mcp", transport: "http", endpoint: "https://mcp.example.test/rpc", rpc_methods: ["tools/list", "tools/call"], auth_config: {}, pool_size: 2, heartbeat_interval_ms: 1000, ...changes });
const reply = (init?: RequestInit) => new Response(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(String(init?.body)).id, result: { ok: true } }), { headers: { "content-type": "application/json" } });

test("MCP endpoint concurrency is bounded and request IDs are unique", async () => {
  let active = 0, peak = 0;
  const ids = new Set<string>();
  const pool = new McpConnectionPool({ maxConcurrent: 3, maxQueued: 50, fetch: (async (_url, init) => {
    active++; peak = Math.max(peak, active);
    const id = JSON.parse(String(init?.body)).id;
    assert.equal(ids.has(id), false); ids.add(id);
    await new Promise((resolve) => setTimeout(resolve, 3));
    active--;
    return reply(init);
  }) as typeof fetch });
  const results = await Promise.all(Array.from({ length: 24 }, () => pool.call(schema(), "tools/list", {}, 2000)));
  assert.ok(results.every((r) => r.ok));
  assert.equal(peak, 2);
  assert.equal(ids.size, 24);
  assert.equal(pool.metrics().active, 0);
  assert.equal(pool.metrics().queued, 0);
});

test("MCP writes are not retried without a verified remote idempotency contract", async () => {
  let calls = 0;
  const pool = new McpConnectionPool({ fetch: (async () => { calls++; return new Response("offline", { status: 503 }); }) as typeof fetch });
  assert.equal((await pool.call(schema(), "tools/call", {}, 1000, { idempotencyKey: "key" })).ok, false);
  assert.equal(calls, 1);
  assert.equal((await pool.call(schema(), "tools/list", {}, 1000)).ok, false);
  assert.equal(calls, 3);
});

test("MCP circuit opens after failures and recovers with a half-open probe", async () => {
  let healthy = false, calls = 0;
  const pool = new McpConnectionPool({ maxRetries: 0, circuitCooldownMs: 15, fetch: (async (_url, init) => {
    calls++;
    return healthy ? reply(init) : new Response("offline", { status: 503 });
  }) as typeof fetch });
  for (let i = 0; i < 3; i++) assert.equal((await pool.call(schema(), "tools/list", {}, 1000)).ok, false);
  const blocked = await pool.call(schema(), "tools/list", {}, 1000);
  assert.equal(!blocked.ok && blocked.error_code, "MCP_CIRCUIT_OPEN");
  assert.equal(calls, 3);
  healthy = true;
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal((await pool.call(schema(), "tools/list", {}, 1000)).ok, true);
  assert.equal(calls, 4);
});

test("MCP queue timeout and caller cancellation release all permits", async () => {
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const pool = new McpConnectionPool({ maxConcurrent: 1, maxQueued: 2, queueTimeoutMs: 10, maxRetries: 0,
    fetch: (async (_url, init) => {
      started();
      return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
    }) as typeof fetch });
  const controller = new AbortController();
  const first = pool.call(schema({ pool_size: 1 }), "tools/list", {}, 1000, { signal: controller.signal });
  await entered;
  const queued = await pool.call(schema({ pool_size: 1 }), "tools/list", {}, 1000);
  assert.equal(!queued.ok && queued.error_code, "MCP_QUEUE_TIMEOUT");
  controller.abort();
  assert.equal((await first).ok, false);
  assert.equal(pool.metrics().active, 0);
  assert.equal(pool.metrics().queued, 0);
});

test("MCP RPC errors, mismatched IDs, missing auth adapter and unsupported transports fail closed", async () => {
  for (const body of [{ jsonrpc: "2.0", id: "wrong", result: {} }, { jsonrpc: "2.0", error: { message: "declined" } }]) {
    const pool = new McpConnectionPool({ maxRetries: 0, fetch: (async (_url, init) => new Response(JSON.stringify({ id: JSON.parse(String(init?.body)).id, ...body }))) as typeof fetch });
    assert.equal((await pool.call(schema(), "tools/call", {}, 1000)).ok, false);
  }
  let network = 0;
  const pool = new McpConnectionPool({ fetch: (async () => { network++; return new Response(); }) as typeof fetch });
  for (const changes of [{ transport: "sse" as const }, { transport: "stdio" as const }, { auth_config: { credentialRef: "test" } }, { endpoint: "not-a-url" }]) {
    assert.equal((await pool.call(schema(changes), "tools/list", {}, 1000)).ok, false);
  }
  assert.equal((await pool.call(schema(), "unknown", {}, 1000)).ok, false);
  assert.equal(network, 0);
});

test("MCP credential adapter resolves headers without changing RPC identity", async () => {
  const pool = new McpConnectionPool({ resolveHeaders: async () => ({ "x-test-credential": "mock-value" }), fetch: (async (_url, init) => {
    assert.equal((init?.headers as Record<string, string>)["x-test-credential"], "mock-value");
    return reply(init);
  }) as typeof fetch });
  assert.equal((await pool.call(schema({ auth_config: { credentialRef: "mock" } }), "tools/list", {}, 1000)).ok, true);
});

test("MCP caller cancellations and valid RPC rejections do not trip the shared endpoint circuit", async () => {
  let healthy = false;
  const pool = new McpConnectionPool({ maxRetries: 0, fetch: (async (_url, init) => {
    if (healthy) return reply(init);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(String(init?.body)).id, error: { code: -32602, message: "invalid parameters" } }));
  }) as typeof fetch });
  for (let i = 0; i < 4; i++) {
    const result = await pool.call(schema(), "tools/call", {}, 1000);
    assert.equal(!result.ok && result.error_code, "MCP_REMOTE_ERROR");
    assert.equal(result.state.healthy, true);
  }
  healthy = true;
  assert.equal((await pool.call(schema(), "tools/list", {}, 1000)).ok, true);

  let started: (() => void) | undefined;
  const cancellable = new McpConnectionPool({ maxRetries: 0, fetch: (async (_url, init) => {
    started?.();
    return new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
  }) as typeof fetch });
  for (let i = 0; i < 4; i++) {
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const controller = new AbortController();
    const pending = cancellable.call(schema(), "tools/list", {}, 1000, { signal: controller.signal });
    await entered;
    controller.abort();
    const result = await pending;
    assert.equal(!result.ok && result.error_code, "MCP_ABORTED");
  }
  assert.equal(cancellable.listStates()[0].consecutive_failures, 0);
  assert.equal(cancellable.metrics().active, 0);
});

test("MCP deadline covers a stalled fetch, response body or credential adapter", async () => {
  for (const stage of ["fetch", "body", "credentials"]) {
    const pool = new McpConnectionPool({ maxRetries: 0,
      ...(stage === "credentials" ? { resolveHeaders: async () => new Promise<Record<string, string>>(() => {}) } : {}),
      fetch: (async () => stage === "fetch" ? new Promise(() => {}) : { ok: true, json: () => new Promise(() => {}) }) as unknown as typeof fetch,
    });
    // AbortSignal.timeout uses an unref'd timer; this keeps the test's event loop alive.
    const keepAlive = setInterval(() => {}, 1000);
    try {
      assert.equal((await pool.call(schema(), "tools/list", {}, 25)).ok, false);
      assert.equal(pool.metrics().active, 0);
    } finally { clearInterval(keepAlive); }
  }
});
