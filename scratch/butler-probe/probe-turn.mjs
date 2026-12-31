/**
 * 管家 plan 真实对话探针（基于 probe-shopping-mobile.mjs 模式）：
 * wss + modelProvider 绑定，一轮对话，抓 tool.call / assistant_done / 卡片落盘。
 * 用法：node probe-turn.mjs <session> "<消息文本>" <outDir>
 */
import WebSocket from "ws";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "../..");
function readEnv(key) {
  for (const f of [path.join(ROOT, "server/.env.local"), path.join(ROOT, "server/.env")]) {
    try {
      const m = fs.readFileSync(f, "utf8").match(new RegExp(`^${key}=(.*)$`, "m"));
      if (m && m[1].trim()) return m[1].trim();
    } catch { /* ignore */ }
  }
  return "";
}
const dsKey = readEnv("OPENAI_API_KEY");

const SESSION = process.argv[2] ?? `probe-butler-${Date.now().toString(36)}`;
const TEXT = process.argv[3] ?? "帮我盯着下周去杭州的高铁票";
const OUT_DIR = process.argv[4] ?? import.meta.dirname;
fs.mkdirSync(OUT_DIR, { recursive: true });

const WS_URL = process.env.PROBE_WS_URL ?? "wss://127.0.0.1:3444/ws";
const t0 = Date.now();
const stamp = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;

const ws = new WebSocket(WS_URL, { rejectUnauthorized: false });
let donePayload = null;
let finished = false;
const events = [];
const toolCalls = [];

function finish(code) {
  if (finished) return;
  finished = true;
  try { ws.close(); } catch { /* ignore */ }
  setTimeout(() => {
    const out = { code, sessionId: SESSION, text: TEXT, elapsedMs: Date.now() - t0, done: donePayload, toolCalls, events };
    fs.writeFileSync(path.join(OUT_DIR, "out.json"), JSON.stringify(out, null, 2), "utf8");
    console.log(`\n[${stamp()}] finish=${code} session=${SESSION} 工具调用=${toolCalls.length}`);
    console.log("=== TOOL CALLS ===");
    for (const c of toolCalls) console.log(`  ${c.t} ${c.name} ${String(c.args).slice(0, 300)}`);
    console.log("=== FINAL TEXT ===");
    console.log(String(donePayload?.finalText ?? "").slice(0, 1500));
    process.exit(0);
  }, 400);
}

ws.on("open", () => {
  console.log(`[${stamp()}] WS open session=${SESSION}`);
  ws.send(JSON.stringify({
    type: "session.init",
    payload: {
      sessionId: SESSION,
      deviceId: "probe-butler-device",
      userAlias: "probe-butler",
      browserBridge: false,
      ...(dsKey ? { modelProvider: { baseUrl: "https://api.deepseek.com/v1", apiKey: dsKey, model: "deepseek-flash" } } : {}),
    },
  }));
  setTimeout(() => {
    ws.send(JSON.stringify({
      type: "chat.user_message",
      payload: { sessionId: SESSION, messageId: `probe-${Date.now().toString(36)}`, text: TEXT, timestamp: new Date().toISOString(), agentAccessMode: "full" },
    }));
    console.log(`[${stamp()}] → 发送：${TEXT}`);
  }, 1500);
  setTimeout(() => finish("timeout_240s"), 240_000);
});

ws.on("message", (raw) => {
  let evt;
  try { evt = JSON.parse(raw.toString()); } catch { return; }
  const type = evt.type ?? "";
  const p = evt.payload ?? {};
  events.push({ t: stamp(), type, payload: p });

  if (type === "tool.call") {
    const name = p.toolName ?? p.name ?? "";
    toolCalls.push({ t: stamp(), name, args: JSON.stringify(p.arguments ?? p.args ?? p.params ?? "") });
    console.log(`[${stamp()}] ← tool.call: ${name} ${JSON.stringify(p.arguments ?? p.args ?? "").slice(0, 260)}`);
    return;
  }
  if (type === "tool.result" || type === "tool.result_summary" || type === "chat.tool_result") {
    console.log(`[${stamp()}] ← ${type}: ${JSON.stringify(p).slice(0, 400)}`);
    return;
  }
  if (type === "agent.location_request") {
    const jobId = p.jobId ?? "";
    ws.send(JSON.stringify({ type: "client.location_report", payload: { ...(jobId ? { jobId } : {}), latitude: 30.2741, longitude: 120.1551, city: "杭州", source: "ondemand" } }));
    return;
  }
  if (type === "chat.assistant_done") {
    donePayload = p;
    console.log(`[${stamp()}] ← chat.assistant_done (${p.source ?? "chat"})`);
    finish("done");
    return;
  }
  if (type === "chat.error" || type === "error") {
    console.log(`[${stamp()}] ← ${type}: ${JSON.stringify(p).slice(0, 300)}`);
  }
});
ws.on("error", (e) => { console.log("WS ERROR", e.message); finish("ws_error"); });
