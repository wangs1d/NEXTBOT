/**
 * 真实对话实测（2026-12-18）：走本地真实服务 + 真模型 + 真 flyai ai-search，
 * 打印 done 的 finalText / bubbles / 流式事件计数，验证单泡与新布局。
 */
import WebSocket from "ws";
import fs from "node:fs";

function readEnv(key) {
  for (const f of ["server/.env.local", "server/.env"]) {
    try {
      const m = fs.readFileSync(f, "utf8").match(new RegExp(`^${key}=(.*)$`, "m"));
      if (m && m[1].trim()) return m[1].trim();
    } catch { /* ignore */ }
  }
  return "";
}
const dsKey = readEnv("OPENAI_API_KEY");

const WS_URL = process.env.WS_URL ?? "ws://127.0.0.1:3000/ws";
const TEXT = process.argv[2] ?? "帮我规划去哈尔滨玩个星期。";
const SESSION_ID = `probe-travel-layout-${Date.now().toString(36)}`;
const t0 = Date.now();
const stamp = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;

const ws = new WebSocket(WS_URL, process.env.WS_TLS_NOCHECK === "1" ? { rejectUnauthorized: false } : undefined);
let donePayload = null;
let chunks = 0;
let phase = 0; // 0=等init 1=已发取名 2=已发正式消息
let streamResets = 0;
let speeches = [];
const eventTypes = [];
let finished = false;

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
    if (!donePayload) {
      console.log(`[${stamp()}] 没有收到 done（结束原因：${code}）`);
      process.exit(1);
    }
    const p = donePayload;
    console.log(`[${stamp()}] done: finalText=${(p.finalText ?? "").length}字 bubbles=${(p.bubbles ?? []).length} 流式块=${chunks} stream_reset=${streamResets}`);
    if (Array.isArray(p.bubbles)) {
      p.bubbles.forEach((b, i) => console.log(`--- bubble[${i}] id=${b.id} len=${(b.text ?? "").length}`));
    }
    console.log(`=== SPEECHES BEFORE DONE (${speeches.length}) ===`);
    console.log(speeches.join(" || ").slice(0, 600));
    console.log("=== FINAL TEXT ===");
    console.log(p.finalText ?? "");
    console.log("=== EVENT TYPES ===");
    console.log([...new Set(eventTypes)].join(", "));
    process.exit(0);
  }, 300);
}

ws.on("open", () => {
  console.log(`[${stamp()}] WS open session=${SESSION_ID}`);
  ws.send(JSON.stringify({
    type: "session.init",
    payload: {
      sessionId: SESSION_ID,
      deviceId: "probe-travel-layout-device",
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
  eventTypes.push(type);
  if (type === "chat.assistant_chunk") {
    chunks += 1;
    return;
  }
  if (type === "chat.assistant_speech") {
    const t = String(evt.payload?.text ?? evt.payload?.speech ?? "").trim();
    if (t && phase === 2) {
      speeches.push(t);
      console.log(`[${stamp()}] ← speech: ${t.slice(0, 140).replace(/\n/g, " ")}`);
    }
    return;
  }
  if (type === "tool.call") {
    const p = evt.payload ?? {};
    console.log(`[${stamp()}] ← tool.call: ${p.toolName ?? p.name ?? JSON.stringify(p).slice(0, 80)}`);
    return;
  }
  if (type === "chat.stream_reset") {
    streamResets += 1;
    console.log(`[${stamp()}] ← chat.stream_reset`);
    return;
  }
  if (type === "agent.location_request") {
    const jobId = evt.payload?.jobId ?? "";
    console.log(`[${stamp()}] ← agent.location_request → 回坐标（上海）`);
    ws.send(JSON.stringify({
      type: "client.location_report",
      payload: {
        ...(jobId ? { jobId } : {}),
        latitude: 31.2304,
        longitude: 121.4737,
        city: "上海",
        source: "ondemand",
      },
    }));
    return;
  }
  if (type === "chat.assistant_done") {
    if (phase === 0) {
      console.log(`[${stamp()}] ← chat.assistant_done（连接欢迎语，忽略）`);
      return;
    }
    if (phase === 1) {
      const txt = String(evt.payload?.finalText ?? "");
      if (!txt || txt.includes("你想叫我什么") || txt.includes("我是你的私人管家")) {
        // 欢迎/取名提示，等下一轮
      }
      console.log(`[${stamp()}] ← 取名轮 done：${txt.slice(0, 60)}`);
      phase = 2;
      setTimeout(() => {
        sendText(TEXT);
        console.log(`[${stamp()}] → 发送：${TEXT}`);
      }, 600);
      return;
    }
    donePayload = evt.payload ?? {};
    console.log(`[${stamp()}] ← chat.assistant_done`);
    finish("done");
    return;
  }
  if (type === "chat.error" || type === "error") {
    console.log(`[${stamp()}] ← ${type}: ${JSON.stringify(evt.payload ?? {}).slice(0, 300)}`);
  } else if (!/^chat\.(assistant_chunk|assistant_done|turn_started|intent_detected)$/.test(type)) {
    console.log(`[${stamp()}] ← ${type}`);
  }
});
ws.on("error", (e) => { console.log("WS ERROR", e.message); finish("ws_error"); });
