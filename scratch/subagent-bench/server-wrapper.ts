/**
 * 隔离服务启动包装器（供 bench-subagent-live.mjs 子进程调用）：
 * 1. 先加载 .env / .env.local（其 override:true 会覆盖外部同名 env）；
 * 2. 再强制写入隔离专用端口、隔离数据根、子 Agent 开关与模型密钥 secret；
 * 3. 最后动态 import 服务入口，避免任何模块顶层缓存读取到错误数据根。
 */
import "../../server/src/config/load-server-env.js";

const dataDir = process.env.ISOLATED_DATA_DIR;
const port = Number(process.env.ISOLATED_PORT ?? 3121);
if (!dataDir || !dataDir.includes("nextbot-subagent-bench")) {
  throw new Error(`拒绝启动：隔离数据根校验未通过 (${dataDir})`);
}

process.env.NEXTBOT_DATA_DIR = dataDir;
process.env.PA_DATA_DIR = dataDir;
process.env.PORT = String(port);
process.env.GATEWAY_PORT = String(port);
process.env.RUNTIME_HTTP_PORT = String(port + 100);
process.env.RUNTIME_LINK_PORT = String(port + 101);
process.env.AGENT_SUBAGENT = process.env.ISOLATED_SUBAGENT_MODE ?? "on";
process.env.MODEL_KEY_SECRET = process.env.MODEL_KEY_SECRET || "bench-isolated-model-key-secret-32chars!!";
// 不绑定远端生产 Redis/外部回调端口冲突项
process.env.HOST = "127.0.0.1";

console.log(`[bench-wrapper] boot port=${process.env.PORT} dataDir=${process.env.NEXTBOT_DATA_DIR} mode=${process.env.AGENT_SUBAGENT}`);

// 纯观测：拦截外部 HTTP fetch 计时（不记录 headers/body/密钥），供定位单轮非 LLM 阻塞耗时
import { appendFileSync } from "node:fs";
import { join } from "node:path";
const __fetchLog = join(dataDir, "fetch-timeline.ndjson");
const __origFetch = globalThis.fetch.bind(globalThis);
globalThis.fetch = (async (input: any, init?: any) => {
  const t0 = Date.now();
  let host = "";
  try { const u = new URL(typeof input === "string" ? input : input?.url ?? ""); host = `${u.host}${u.pathname}`; } catch {}
  try {
    const resp = await __origFetch(input, init);
    const h1 = Date.now();
    // 非流式响应包一层 body 读取完成时间；流式响应只记响应头到达时间（TTFB）
    const isStream = String(resp.headers?.get("content-type") ?? "").includes("text/event-stream");
    if (!isStream && typeof resp.clone === "function" && init?.method !== "GET") {
      const ct = String(resp.headers?.get("content-type") ?? "");
      if (ct.includes("json")) {
        resp.clone().text().then(() => {
          try { appendFileSync(__fetchLog, JSON.stringify({ host, t0, ttfbMs: h1 - t0, endMs: Date.now(), durMs: Date.now() - t0, mode: "json" }) + "\n"); } catch {}
        }).catch(() => {});
      } else {
        try { appendFileSync(__fetchLog, JSON.stringify({ host, t0, ttfbMs: h1 - t0, durMs: h1 - t0, mode: "other" }) + "\n"); } catch {}
      }
    } else {
      try { appendFileSync(__fetchLog, JSON.stringify({ host, t0, ttfbMs: h1 - t0, durMs: h1 - t0, mode: isStream ? "sse" : "stream" }) + "\n"); } catch {}
    }
    return resp;
  } catch (e: any) {
    try { appendFileSync(__fetchLog, JSON.stringify({ host, t0, durMs: Date.now() - t0, err: String(e?.message ?? e).slice(0, 80) }) + "\n"); } catch {}
    throw e;
  }
}) as typeof fetch;

// 传输层纯观测：通过 Node diagnostics_channel 记录所有 undici HTTP 请求起止（覆盖 OpenAI SDK / 自定义 fetch / axios）
import diagnosticsChannel from "node:diagnostics_channel";
import { appendFileSync as __append } from "node:fs";
const __httpLog = join(dataDir, "undici-timeline.ndjson");
const __pending = new Map<any, { url: string; t0: number }>();
diagnosticsChannel.subscribe("undici:request:create", (msg: any) => {
  try {
    const req = msg?.request;
    if (!req) return;
    const origin = String(req.origin ?? "");
    const path = String(req.path ?? "").split("?")[0];
    if (origin.includes("127.0.0.1")) return;
    __pending.set(req, { url: `${origin}${path}`, t0: Date.now() });
  } catch {}
});
diagnosticsChannel.subscribe("undici:request:headers", (msg: any) => {
  try {
    const req = msg?.request;
    const p = req && __pending.get(req);
    if (!p) return;
    __append(__httpLog, JSON.stringify({ url: p.url, t0: p.t0, ttfbMs: Date.now() - p.t0, ev: "headers" }) + "\n");
  } catch {}
});
diagnosticsChannel.subscribe("undici:request:trailers", (msg: any) => {
  try {
    const req = msg?.request;
    const p = req && __pending.get(req);
    if (!p) return;
    __pending.delete(req);
    __append(__httpLog, JSON.stringify({ url: p.url, t0: p.t0, totalMs: Date.now() - p.t0, ev: "done" }) + "\n");
  } catch {}
});
diagnosticsChannel.subscribe("undici:request:error", (msg: any) => {
  try {
    const req = msg?.request;
    const p = req && __pending.get(req);
    if (!p) return;
    __pending.delete(req);
    __append(__httpLog, JSON.stringify({ url: p.url, t0: p.t0, totalMs: Date.now() - p.t0, ev: "error", err: String(msg?.error?.message ?? "").slice(0, 80) }) + "\n");
  } catch {}
});

await import("../../server/src/index.js");
