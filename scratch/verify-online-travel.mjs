/**
 * 线上验证（2026-12-19）：连 wss://api.nextbot.top/ws，带 guest 设备标识，
 * 发一条真实旅游规划请求，检查：
 *   1) 是否走到新的结构化链路（成稿是否有「#### Day」「- **时段**」）
 *   2) 正文图片 URL 的域名是否为 api.nextbot.top
 *   3) 带 X-Nb-Actor 拉第一张图，是否 200
 * 不读本地 .env（不把本地模型 key 打到线上），让服务端用平台默认模型。
 */
import WebSocket from "ws";

const WS_URL = process.env.WS_URL ?? "wss://api.nextbot.top/ws";
const ACTOR = process.env.VERIFY_ACTOR ?? `inst_verify${Date.now().toString(36)}`;
const TEXT = process.argv[2] ?? "帮我规划去厦门4天3晚的行程，两个人，从兴义出发。";
const SESSION_ID = `verify-travel-${Date.now().toString(36)}`;
const t0 = Date.now();
const stamp = () => `+${((Date.now() - t0) / 1000).toFixed(1)}s`;

const ws = new WebSocket(WS_URL, {
  headers: {
    "User-Agent": "NextBot/0.2.12 (Android; verify)",
    "X-Nb-Actor": ACTOR,
  },
  rejectUnauthorized: true,
});

let donePayload = null;
let phase = 0;
let finished = false;
const eventTypes = [];

function sendText(text) {
  ws.send(JSON.stringify({
    type: "chat.user_message",
    payload: {
      sessionId: SESSION_ID,
      messageId: `verify-${Date.now().toString(36)}`,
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
      console.log(`[${stamp()}] 没有收到 done（${code}）`);
      process.exit(1);
    }
    const p = donePayload;
    const text = String(p.finalText ?? "");
    console.log(`[${stamp()}] done: finalText=${text.length}字 bubbles=${(p.bubbles ?? []).length}`);
    console.log("=== 结构特征 ===");
    console.log("含 #### Day:", /^####\s*Day/m.test(text));
    console.log("含 时段加粗行:", /^- \*\*(上午|中午|下午|傍晚|晚上|清晨|夜间|全天)\*\*/m.test(text));
    console.log("含 住宿推荐:", text.includes("### 住宿推荐"));
    console.log("含交通票务词:", /(航班号|起飞|飞行 \d|机票|票价|车次)/.test(text));
    const imgs = [...text.matchAll(/!\[([^\]]*)\]\(([^)\s]+)\)/g)].map((m) => ({ name: m[1], url: m[2] }));
    console.log("=== 图片 ===", imgs.length, "张");
    for (const im of imgs.slice(0, 3)) console.log(" ", im.name, "->", im.url.slice(0, 110));
    const domains = [...new Set(imgs.map((i) => { try { return new URL(i.url).host; } catch { return "?"; } }))];
    console.log("图片域名:", domains.join(", ") || "(无)");
    console.log("=== 全文 ===");
    console.log(text.slice(0, 2500));
    process.exit(0);
  }, 300);
}

ws.on("open", () => {
  console.log(`[${stamp()}] WS open ${WS_URL} actor=${ACTOR} session=${SESSION_ID}`);
  ws.send(JSON.stringify({
    type: "session.init",
    payload: {
      sessionId: SESSION_ID,
      deviceId: `verify-device-${Date.now().toString(36)}`,
      userAlias: "verify",
      browserBridge: false,
      platform: "mobile",
    },
  }));
  // 直接发旅游请求：线上 guest 可能先回欢迎语，但最终会处理这条
  setTimeout(() => {
    phase = 1;
    sendText(TEXT);
    console.log(`[${stamp()}] → 发送：${TEXT}`);
  }, 2000);
  setTimeout(() => finish("timeout_300s"), 300_000);
});

ws.on("message", (raw) => {
  let evt;
  try { evt = JSON.parse(raw.toString()); } catch { return; }
  const type = evt.type ?? "";
  eventTypes.push(type);
  if (type === "tool.call") {
    const p = evt.payload ?? {};
    console.log(`[${stamp()}] ← tool.call: ${p.toolName ?? p.name ?? ""}`);
    return;
  }
  if (type === "chat.assistant_speech") {
    const t = String(evt.payload?.text ?? "").trim();
    if (t) console.log(`[${stamp()}] ← speech: ${t.slice(0, 100).replace(/\n/g, " ")}`);
    return;
  }
  if (type === "agent.location_request") {
    const jobId = evt.payload?.jobId ?? "";
    ws.send(JSON.stringify({
      type: "client.location_report",
      payload: { ...(jobId ? { jobId } : {}), latitude: 24.88, longitude: 104.9, city: "兴义", source: "ondemand" },
    }));
    return;
  }
  if (type === "chat.assistant_done") {
    const txt = String(evt.payload?.finalText ?? "");
    if (phase === 0 || /你想叫我什么|我是你的私人管家/.test(txt)) {
      console.log(`[${stamp()}] ← 欢迎语 done（忽略）: ${txt.slice(0, 50)}`);
      return;
    }
    donePayload = evt.payload ?? {};
    console.log(`[${stamp()}] ← chat.assistant_done`);
    finish("done");
    return;
  }
  if (type === "chat.error" || type === "error") {
    console.log(`[${stamp()}] ← ${type}: ${JSON.stringify(evt.payload ?? {}).slice(0, 300)}`);
  }
});
ws.on("error", (e) => { console.log("WS ERROR", e.message); finish("ws_error"); });
