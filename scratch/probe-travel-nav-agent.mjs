// 真机链路探针：用户原话问「我这里到重庆有多远」，验证线上常驻面是否让 Agent
// 直接调用 travel / travel.navigate 并下发 travel_nav 卡（2026-12-15）。
import { createRequire } from "node:module";
const require = createRequire(new URL("../node_modules/main.js", import.meta.url));
const WebSocket = require("ws");

const WS_URL = process.env.WS_URL || "wss://api.nextbot.top/ws";
const TEXT = process.env.PROBE_TEXT || "我这里到重庆有多远啊？";
const SESSION_ID = "inst_probe_nav_card";
const t0 = Date.now();
const stamp = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;

const ws = new WebSocket(WS_URL);
let chunks = 0;
let finished = false;
let sentCount = 0;
let askedQuestion = false;
let onboardingReplies = 3;

function finish(reason, payload) {
  if (finished) return;
  finished = true;
  console.log(`\n[${stamp()}] done reason=${reason}`);
  if (payload) {
    const text = payload.finalText ?? "";
    console.log("finalText:", text.slice(0, 1600));
    console.log("payload keys:", Object.keys(payload).join(","));
    const cards = payload.cards ?? [];
    console.log("cards:", JSON.stringify(cards).slice(0, 1200));
    const rc = /\[AGENT_RESULT_CARD_START\]([\s\S]*?)\[AGENT_RESULT_CARD_END\]/.exec(text);
    if (rc) console.log("card marker:", rc[1].slice(0, 1500));
    const env = payload.renderEnvelope;
    if (env) console.log("renderEnvelope:", JSON.stringify(env).slice(0, 1200));
  }
  try { ws.close(); } catch {}
  setTimeout(() => process.exit(0), 200);
}

const timer = setTimeout(() => finish("timeout_300s"), 300_000);

ws.on("open", () => {
  console.log(`[${stamp()}] WS open session=${SESSION_ID} url=${WS_URL}`);
  ws.send(JSON.stringify({
    type: "session.init",
    payload: {
      sessionId: SESSION_ID,
      userId: "inst_probe_nav_card",
      deviceId: "inst_probe_nav_card",
      userAlias: "probe",
      browserBridge: false,
      platform: "mobile",
    },
  }));
  setTimeout(() => sendText("小博"), 800);
  function sendText(t) {
    sentCount += 1;
    ws.send(JSON.stringify({
      type: "chat.user_message",
      payload: {
        sessionId: SESSION_ID,
        messageId: `probe-${sentCount}-${Date.now().toString(36)}`,
        text: t,
        timestamp: new Date().toISOString(),
        agentAccessMode: "full",
      },
    }));
    console.log(`[${stamp()}] sent #${sentCount}: ${t}`);
  }
  ws.__sendText = sendText;
});

ws.on("message", (raw) => {
  let evt;
  try { evt = JSON.parse(raw.toString()); } catch { return; }
  const type = evt.type ?? "";
  if (type === "chat.assistant_chunk") { chunks += 1; return; }
  if (!type.startsWith("chat.") && type !== "agent.location_request") {
    console.log(`[${stamp()}] ← ${type} ${JSON.stringify(evt.payload ?? {}).slice(0, 200)}`);
  }
  if (type === "chat.turn_started" || type === "chat.intent_detected" || type === "chat.tool_call" ||
      type === "chat.tool_result" || type === "chat.assistant_done" || type === "chat.error") {
    console.log(`[${stamp()}] ← ${type} ${JSON.stringify(evt.payload ?? {}).slice(0, 500)}`);
  }
  if (type === "agent.location_request") {
    const jobId = evt.payload?.jobId ?? "";
    console.log(`[${stamp()}] ← location_request → 回兴义坐标`);
    ws.send(JSON.stringify({
      type: "client.location_report",
      payload: {
        ...(jobId ? { jobId } : {}),
        latitude: 25.0882,
        longitude: 104.9064,
        city: "黔西南布依族苗族自治州",
        source: "ondemand",
      },
    }));
  } else if (type === "chat.assistant_done") {
    const payload = evt.payload ?? {};
    console.log(`[${stamp()}] assistant_done chunks=${chunks} text=${String(payload.finalText ?? "").slice(0, 80)}`);
    if (payload.proactive && payload.proactive.kind && !askedQuestion) {
      const kind = payload.proactive.kind;
      console.log(`[${stamp()}] onboarding kind=${kind} → 继续应答`);
      if (kind === "onboarding_name_done" || kind === "onboarding_done") {
        // 完成引导后下一轮发真实问题
      }
      onboardingReplies -= 1;
      if (onboardingReplies > 0) {
        setTimeout(() => ws.__sendText && ws.__sendText(kind === "first_meeting_intro" && sentCount === 1 ? "小博" : "小博"), 700);
        return;
      }
      askedQuestion = true;
      setTimeout(() => ws.__sendText && ws.__sendText(TEXT), 700);
      return;
    }
    if (!askedQuestion) {
      askedQuestion = true;
      setTimeout(() => ws.__sendText && ws.__sendText(TEXT), 700);
      return;
    }
    clearTimeout(timer);
    finish("assistant_done", payload);
  } else if (type === "chat.error") {
    clearTimeout(timer);
    finish("chat_error", evt.payload ?? {});
  }
});

ws.on("error", (e) => {
  console.log("WS ERROR", e?.message || e);
  clearTimeout(timer);
  finish("ws_error");
});
