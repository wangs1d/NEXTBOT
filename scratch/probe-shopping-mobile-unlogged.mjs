/**
 * 手机端购物能力实测（只读）：平台 platform=mobile，真实服务 + 真模型。
 * 触发一次购物搜索/比价，打印工具调用、耗时、最终正文与卡片 JSON，并落盘 out.json。
 *
 * 用法：node scratch/probe-shopping-mobile.mjs "帮我搜一下…"
 */
import WebSocket from "ws";
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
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

const WS_URL = process.env.WS_URL ?? "wss://127.0.0.1:3443/ws";
const TEXT = process.argv[2] ?? "帮我搜一下 小米移动电源 20000mAh 现在各平台多少钱，列几个候选给我挑。";
const OUT_DIR = process.argv[3] ?? path.join(ROOT, "scratch/probe-shopping-mobile");
fs.mkdirSync(OUT_DIR, { recursive: true });
const SESSION_ID = `probe-mobile-shopping-${Date.now().toString(36)}`;
const t0 = Date.now();
const stamp = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;

const ws = new WebSocket(WS_URL, { rejectUnauthorized: false });
let donePayload = null;
let phase = 0;
let finished = false;
const events = [];
const toolCalls = [];
const cards = [];

function sendText(text) {
  ws.send(JSON.stringify({
    type: "chat.user_message",
    payload: {
      sessionId: SESSION_ID,
      messageId: `probe-${Date.now().toString(36)}`,
      text,
      timestamp: new Date().toISOString(),
      agentAccessMode: "full",
    },
  }));
}

function finish(code) {
  if (finished) return;
  finished = true;
  try { ws.close(); } catch { /* ignore */ }
  setTimeout(() => {
    const out = { code, sessionId: SESSION_ID, text: TEXT, elapsedMs: Date.now() - t0, done: donePayload, toolCalls, cards, events };
    fs.writeFileSync(path.join(OUT_DIR, "out.json"), JSON.stringify(out, null, 2), "utf8");
    console.log(`\n[${stamp()}] finish=${code} session=${SESSION_ID} 事件数=${events.length} 工具调用=${toolCalls.length} 卡片=${cards.length}`);
    console.log("=== TOOL CALLS ===");
    for (const c of toolCalls) console.log(`  ${c.t} ${c.name} ${c.args ?? ""}`);
    console.log("=== CARDS ===");
    cards.forEach((c, i) => {
      console.log(`--- card[${i}] cardType=${c.cardType ?? ""} title=${c.title ?? ""}`);
      console.log(JSON.stringify(c, null, 2).slice(0, 6000));
    });
    console.log("=== FINAL TEXT ===");
    console.log(String(donePayload?.finalText ?? ""));
    console.log("=== EVENT TYPES ===");
    console.log([...new Set(events.map((e) => e.type))].join(", "));
    process.exit(0);
  }, 400);
}

function extractCards(obj, sink) {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) { for (const x of obj) extractCards(x, sink); return; }
  if (typeof obj.cardType === "string" || typeof obj.card_type === "string") sink.push(obj);
  for (const v of Object.values(obj)) if (v && typeof v === "object") extractCards(v, sink);
}

ws.on("open", () => {
  console.log(`[${stamp()}] WS open session=${SESSION_ID}`);
  ws.send(JSON.stringify({
    type: "session.init",
    payload: {
      sessionId: SESSION_ID,
      deviceId: `probe-mobile-unlogged-${Date.now().toString(36)}`,
      userAlias: "probe",
      browserBridge: false,
      platform: "mobile",
      ...(dsKey ? { modelProvider: { baseUrl: "https://api.deepseek.com/v1", apiKey: dsKey, model: "deepseek-flash" } } : {}),
    },
  }));
  setTimeout(() => {
    phase = 1;
    sendText("以后叫你小北。");
    console.log(`[${stamp()}] → 取名：以后叫你小北。`);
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
    toolCalls.push({ t: stamp(), name, args: JSON.stringify(p.arguments ?? p.args ?? p.params ?? "").slice(0, 400) });
    console.log(`[${stamp()}] ← tool.call: ${name} ${JSON.stringify(p.arguments ?? p.args ?? "").slice(0, 300)}`);
    return;
  }
  if (type === "tool.result" || type === "tool.result_summary" || type === "chat.tool_result") {
    console.log(`[${stamp()}] ← ${type}: ${JSON.stringify(p).slice(0, 500)}`);
    return;
  }
  if (type === "agent.location_request") {
    const jobId = p.jobId ?? "";
    ws.send(JSON.stringify({
      type: "client.location_report",
      payload: { ...(jobId ? { jobId } : {}), latitude: 25.0879, longitude: 104.9046, city: "黔西南", source: "ondemand" },
    }));
    return;
  }
  if (type === "chat.assistant_done") {
    if (phase === 0) { console.log(`[${stamp()}] ← 欢迎语 done（忽略）`); return; }
    if (phase === 1) {
      phase = 2;
      console.log(`[${stamp()}] ← 取名轮 done：${String(p.finalText ?? "").slice(0, 60)}`);
      setTimeout(() => { sendText(TEXT); console.log(`[${stamp()}] → 发送：${TEXT}`); }, 600);
      return;
    }
    donePayload = p;
    console.log(`[${stamp()}] ← chat.assistant_done`);
    const sink = [];
    extractCards(p, sink);
    const seen = new Set();
    for (const c of sink) {
      const k = JSON.stringify(c);
      if (seen.has(k)) continue;
      seen.add(k);
      cards.push(c);
    }
    finish("done");
    return;
  }
  if (type === "chat.error" || type === "error") {
    console.log(`[${stamp()}] ← ${type}: ${JSON.stringify(p).slice(0, 300)}`);
    return;
  }
  if (!/^chat\.(assistant_chunk|turn_started|intent_detected|assistant_speech)$/.test(type)) {
    console.log(`[${stamp()}] ← ${type} ${JSON.stringify(p).slice(0, 160)}`);
  }
});
ws.on("error", (e) => { console.log("WS ERROR", e.message); finish("ws_error"); });
