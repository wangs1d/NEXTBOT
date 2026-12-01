import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Semaphore } from "../../../runtime/semaphore.js";
import type { Level3McpSchema } from "../registry/models.js";

export type McpConnectionState = {
  resource_id: string;
  endpoint: string;
  transport: Level3McpSchema["transport"];
  healthy: boolean;
  last_heartbeat_at: string | null;
  consecutive_failures: number;
};

export type McpCallResult =
  | { ok: true; result: unknown; state: McpConnectionState }
  | { ok: false; error_code: string; error_message: string; state: McpConnectionState };

export type McpPoolOptions = {
  maxConcurrent?: number;
  maxQueued?: number;
  queueTimeoutMs?: number;
  circuitCooldownMs?: number;
  maxRetries?: number;
  fetch?: typeof fetch;
  maxEndpoints?: number;
  /** Resolve secret references outside catalog/schema storage. */
  resolveHeaders?: (schema: Level3McpSchema, signal: AbortSignal) => Promise<Record<string, string>>;
  /** A key alone is not proof the remote method implements idempotency. */
  supportsIdempotency?: (schema: Level3McpSchema, method: string) => boolean;
};
type EndpointSlot = { permits: Semaphore; failures: number; openUntil: number; probing: boolean };
const SAFE_RETRY_METHODS = new Set(["ping", "tools/list", "resources/list", "resources/read", "prompts/list", "prompts/get"]);

/** Bounded HTTP JSON-RPC transport. SSE/stdio need a protocol-specific adapter, never a fake success. */
export class McpConnectionPool {
  private readonly states = new Map<string, McpConnectionState>();
  private readonly endpoints = new Map<string, EndpointSlot>();
  private readonly global: Semaphore;
  private readonly fetcher: typeof fetch;
  private queueWaitMs = 0;
  private calls = 0;
  private retries = 0;
  private admitted = 0;

  constructor(private readonly options: McpPoolOptions = {}) {
    this.global = new Semaphore(options.maxConcurrent ?? 32, "mcp-global", options.maxQueued ?? 128);
    this.fetcher = options.fetch ?? fetch;
  }

  getOrCreate(schema: Level3McpSchema): McpConnectionState {
    const existing = this.states.get(schema.resource_id);
    if (existing && existing.endpoint === schema.endpoint && existing.transport === schema.transport) return existing;
    const state = { resource_id: schema.resource_id, endpoint: schema.endpoint, transport: schema.transport,
      healthy: true, last_heartbeat_at: null, consecutive_failures: 0 };
    this.states.set(schema.resource_id, state);
    while (this.states.size > 2048) this.states.delete(this.states.keys().next().value!);
    return state;
  }

  async heartbeat(schema: Level3McpSchema): Promise<McpConnectionState> {
    const result = await this.call(schema, "ping", {}, Math.min(schema.heartbeat_interval_ms, 5000));
    result.state.last_heartbeat_at = new Date().toISOString();
    return result.state;
  }

  async call(
    schema: Level3McpSchema, method: string, params: Record<string, unknown>, timeoutMs: number,
    context: { signal?: AbortSignal; idempotencyKey?: string } = {},
  ): Promise<McpCallResult> {
    const state = this.getOrCreate(schema);
    const fail = (code: string, message: string): McpCallResult => ({ ok: false, error_code: code, error_message: message, state: { ...state } });
    if (schema.transport === "stdio") return fail("MCP_STDIO_NOT_ATTACHED", "stdio transport requires a managed process adapter");
    if (schema.transport === "sse") return fail("MCP_SSE_NOT_ATTACHED", "legacy SSE requires an SSE session adapter");
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return fail("MCP_INVALID_TIMEOUT", "timeout must be positive");
    if (method !== "ping" && !schema.rpc_methods.includes(method)) return fail("MCP_METHOD_DENIED", "method not declared in resource manifest");
    if (Object.keys(schema.auth_config).length && !this.options.resolveHeaders) return fail("MCP_AUTH_NOT_ATTACHED", "auth references require a credential resolver; refusing unauthenticated fallback");
    let url: URL;
    try { url = new URL(schema.endpoint); } catch { return fail("MCP_INVALID_ENDPOINT", "invalid endpoint URL"); }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return fail("MCP_INVALID_ENDPOINT", "unsupported endpoint or embedded credentials");
    const endpointKey = `${schema.transport}:${url.href}`;
    let slot = this.endpoints.get(endpointKey);
    const poolSize = Number.isFinite(schema.pool_size) ? Math.max(1, Math.min(64, Math.floor(schema.pool_size))) : 1;
    if (!slot) {
      if (this.endpoints.size >= (this.options.maxEndpoints ?? 2048)) {
        const idle = [...this.endpoints].find(([, item]) => !item.permits.activeCount && !item.permits.queuedCount && !item.probing && item.openUntil <= Date.now());
        if (!idle) return fail("MCP_POOL_CAPACITY", "endpoint pool capacity exhausted");
        this.endpoints.delete(idle[0]);
      }
      slot = { permits: new Semaphore(poolSize, "mcp-endpoint", this.options.maxQueued ?? 128), failures: 0, openUntil: 0, probing: false };
      this.endpoints.set(endpointKey, slot);
    } else if (poolSize < slot.permits.max) slot.permits.updateMax(poolSize);
    const circuitOpen = () => slot!.openUntil > Date.now() || slot!.probing;
    if (circuitOpen()) return fail("MCP_CIRCUIT_OPEN", "endpoint circuit is open");
    if (this.admitted >= this.global.max + (this.options.maxQueued ?? 128)) return fail("MCP_QUEUE_FULL", "global MCP admission capacity exhausted");
    this.admitted++;
    const deadline = Date.now() + timeoutMs;
    let releaseEndpoint: (() => void) | undefined;
    let releaseGlobal: (() => void) | undefined;
    let ownsProbe = false;
    try {
      const queuedAt = Date.now();
      const queueBudget = () => Math.max(1, Math.min(this.options.queueTimeoutMs ?? 5000, deadline - Date.now()));
      releaseEndpoint = await slot.permits.acquire(queueBudget(), context.signal);
      releaseGlobal = await this.global.acquire(queueBudget(), context.signal);
      this.queueWaitMs += Date.now() - queuedAt;
      if (circuitOpen()) return fail("MCP_CIRCUIT_OPEN", "endpoint circuit opened while queued");
      if (slot.openUntil) { slot.probing = true; ownsProbe = true; }
      if (Date.now() >= deadline) return fail("MCP_TIMEOUT", "deadline exhausted while queued");
      this.calls++;
      const retryable = SAFE_RETRY_METHODS.has(method) || Boolean(context.idempotencyKey && this.options.supportsIdempotency?.(schema, method));
      const maxRetries = retryable ? Math.max(0, Math.min(3, this.options.maxRetries ?? 1)) : 0;
      const requestId = randomUUID();
      let lastError: unknown;
      for (let attempt = 0; attempt <= maxRetries; attempt++) {
        try {
          context.signal?.throwIfAborted();
          const remaining = deadline - Date.now();
          if (remaining <= 0) throw Object.assign(new Error("MCP deadline exceeded"), { code: "MCP_TIMEOUT" });
          const result = await this.request(schema, requestId, method, params, remaining, context);
          slot.failures = 0;
          slot.openUntil = 0;
          state.healthy = true;
          state.consecutive_failures = 0;
          return { ok: true, result, state: { ...state } };
        } catch (error) {
          lastError = error;
          const transient = !(error as { permanent?: boolean }).permanent;
          if (!transient || context.signal?.aborted || attempt === maxRetries) break;
          const backoff = Math.min(100 * 2 ** attempt + Math.floor(Math.random() * 50), deadline - Date.now());
          if (backoff <= 0) break;
          this.retries++;
          await delay(backoff, undefined, { signal: context.signal });
        }
      }
      const message = lastError instanceof Error ? lastError.message : String(lastError);
      // Caller cancellation and valid remote rejections are not endpoint outages.
      if (context.signal?.aborted) return fail("MCP_ABORTED", message);
      if ((lastError as { endpointResponsive?: boolean })?.endpointResponsive) {
        slot.failures = 0;
        slot.openUntil = 0;
        state.healthy = true;
        state.consecutive_failures = 0;
        return fail("MCP_REMOTE_ERROR", message);
      }
      slot.failures++;
      if (slot.failures >= 3 || ownsProbe) slot.openUntil = Date.now() + (this.options.circuitCooldownMs ?? 30_000);
      state.healthy = false;
      state.consecutive_failures = slot.failures;
      return fail("MCP_CALL_FAILED", message);
    } catch (error) {
      const code = (error as { code?: string }).code;
      return fail(context.signal?.aborted ? "MCP_ABORTED" : code === "QUEUE_FULL" ? "MCP_QUEUE_FULL" : code === "QUEUE_TIMEOUT" ? "MCP_QUEUE_TIMEOUT" : "MCP_CALL_EXCEPTION", error instanceof Error ? error.message : String(error));
    } finally {
      this.admitted--;
      if (ownsProbe) slot.probing = false;
      releaseGlobal?.();
      releaseEndpoint?.();
    }
  }

  listStates(): McpConnectionState[] { return [...this.states.values()].map((s) => ({ ...s })); }
  metrics(): { calls: number; retries: number; queue_wait_ms: number; active: number; queued: number } {
    return { calls: this.calls, retries: this.retries, queue_wait_ms: this.queueWaitMs, active: this.global.activeCount,
      queued: this.global.queuedCount + [...this.endpoints.values()].reduce((n, slot) => n + slot.permits.queuedCount, 0) };
  }

  private async request(schema: Level3McpSchema, id: string, method: string, params: Record<string, unknown>, timeoutMs: number, context: { signal?: AbortSignal; idempotencyKey?: string }): Promise<unknown> {
    const signal = AbortSignal.any([AbortSignal.timeout(Math.max(1, Math.ceil(timeoutMs))), ...(context.signal ? [context.signal] : [])]);
    const authHeaders = this.options.resolveHeaders ? await abortable(this.options.resolveHeaders(schema, signal), signal) : {};
    signal.throwIfAborted();
    const response = await abortable(this.fetcher(schema.endpoint, {
      method: "POST", signal,
      headers: { ...authHeaders, "content-type": "application/json", accept: "application/json", ...(context.idempotencyKey ? { "idempotency-key": context.idempotencyKey } : {}) },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }), signal);
    if (!response.ok) throw Object.assign(new Error(`MCP endpoint returned HTTP ${response.status}`), {
      permanent: response.status < 500 && response.status !== 429,
      endpointResponsive: response.status < 500 && response.status !== 429,
    });
    const body = await abortable(response.json(), signal) as { jsonrpc?: string; id?: string; error?: { message?: string }; result?: unknown };
    if (!body || body.jsonrpc !== "2.0" || body.id !== id) throw Object.assign(new Error("Invalid MCP JSON-RPC response identity"), { permanent: true });
    if (body.error) throw Object.assign(new Error(body.error.message ?? "MCP JSON-RPC error"), { permanent: true, endpointResponsive: true });
    if (!("result" in body)) throw Object.assign(new Error("Missing MCP JSON-RPC result"), { permanent: true });
    return body;
  }
}

function abortable<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
