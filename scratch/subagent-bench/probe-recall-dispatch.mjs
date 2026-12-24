import { readFileSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import WebSocket from "ws";

const repo = "E:/ws-project/NextBot";
const serverRoot = join(repo, "server");
const port = Number(process.env.PROBE_PORT || 3129);
const outPrefix = process.env.PROBE_OUT_PREFIX || "probe-recall-dispatch";
const dataDir = `C:/Users/Administrator/AppData/Local/Temp/nextbot-subagent-bench-rd-${Date.now()}`;
const envLines = readFileSync(join(serverRoot, ".env.local"), "utf8").split(/\r?\n/);
const envMap = {};
for (const line of envLines) { const m = /^\s*([A-Z0-9_]+)=(.*)$/.exec(line); if (m && !line.trimStart().startsWith("#")) envMap[m[1]] = m[2].trim().replace(/^["']|["']$/g, ""); }
const provider = (process.env.PROBE_PROVIDER || "zhipu").trim().toLowerCase();
const model = process.env.PROBE_MODEL || (provider === "zhipu" ? (envMap.ZHIPU_MODEL || "glm-5.3-flash") : "deepseek-flash");
const modelProvider = provider === "zhipu"
  ? { baseUrl: envMap.ZHIPU_BASE_URL || "https://open.bigmodel.cn/api/paas/v4", apiKey: envMap.ZHIPU_API_KEY, model }
  : { baseUrl: envMap.OPENAI_BASE_URL, apiKey: envMap.OPENAI_API_KEY, model };
const child = spawn(process.execPath, ["--import", "tsx", join(repo, "scratch/subagent-bench/server-wrapper.ts")], {
  cwd: serverRoot,
  env: { ...process.env, ISOLATED_DATA_DIR: dataDir, ISOLATED_PORT: String(port), ISOLATED_SUBAGENT_MODE: "on", PORT: String(port), GATEWAY_PORT: String(port), RUNTIME_HTTP_PORT: String(port + 100), RUNTIME_LINK_PORT: String(port + 101), NEXTBOT_DATA_DIR: dataDir, PA_DATA_DIR: dataDir, AGENT_SUBAGENT: "on", PREFIX_DEBUG: "1" },
  stdio: ["ignore", "pipe", "pipe"],
});
let slog = "";
child.stdout.on("data", d => slog += d.toString());
child.stderr.on("data", d => slog += d.toString());
const sleep = ms => new Promise(r => setTimeout(r, ms));

const plan = [
  // 1. 会话 A：显式记忆写入（指定不同 sessionId）
  { label: "A-write-explicit", sid: "sess-alpha", text: "帮我记到长期记忆：我对芒果过敏，而且挺严重的。", waitAfter: 9000 },
  // 2. 会话 A：继续陈述一条非过敏的被动事实（测异步抽取与跨会话召回）
  { label: "A-state-passive", sid: "sess-alpha", text: "最近工作压力好大，晚上总睡不好，刚买了瓶褪黑素。", waitAfter: 12000 },
  // 3. 全新会话 B：跨会话问过敏（测能否自动召回 or 需要模型自己调记忆工具）
  { label: "B-cross-allergy", sid: "sess-beta", text: "我对什么过敏？", waitAfter: 3000 },
  // 4. 全新会话 C：跨会话指代/叙事召回（问褪黑素）
  { label: "C-cross-passive", sid: "sess-gamma", text: "我上次说晚上睡不好，买的助眠东西叫什么来着？", waitAfter: 3000 },
  // 5. 多工具无依赖组合：测同波并行 or 分多波
  { label: "D-parallel-tools", sid: "sess-delta", text: "帮我查一下现在设置了哪些闹钟，顺便记一条备忘：周五前交报销单。", waitAfter: 3000 },
  // 6. 代码重域（派遣或直达）：写脚本并运行
  { label: "E-code-task", sid: "sess-epsilon", text: "写一个 Python 脚本计算斐波那契数列第 25 项，实际运行一下并把准确数字告诉我。", waitAfter: 4000 },
  // 7. 需要联网调研的长任务：测主模型是否用 task.dispatch 派后台，以及后台派发后用户体验
  { label: "F-dispatch-web", sid: "sess-zeta", text: "帮我查一下 DeepSeek 最新发布的模型版本有哪些核心特性，列 3 点给我。", waitAfter: 3000 },
];

try {
  for (let i = 0; i < 150; i++) { try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) break; } catch {} await sleep(1000); }
  await sleep(1000);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { "x-forwarded-proto": "https" } });
  await new Promise(r => ws.on("open", r));
  ws.send(JSON.stringify({ type: "session.init", payload: { userId: "bench-rd", modelProvider } }));
  await sleep(3500);
  const out = [];
  for (let i = 0; i < plan.length; i++) {
    const item = plan[i];
    const mid = `rd-m-${i}`;
    const events = [];
    const t0 = Date.now();
    let finalText = "";
    await new Promise(resolve => {
      const to = setTimeout(resolve, 90000);
      const onMsg = raw => {
        let ev; try { ev = JSON.parse(raw.toString()); } catch { return; }
        const p = ev.payload || {};
        if (p.traceId && p.traceId !== mid && p.messageId !== mid) return;
        const rel = Date.now() - t0;
        if (ev.type === "chat.assistant_done") {
          finalText = String(p.finalText || p.text || "");
          events.push({ ms: rel, type: ev.type, len: finalText.length });
          clearTimeout(to); ws.off("message", onMsg); resolve(); return;
        }
        if (ev.type === "chat.assistant_speech") return; // 只记首字和 done，减少噪音
        const brief = p.text ? String(p.text).slice(0, 40) : (p.message ? String(p.message).slice(0, 40) : (p.toolName || p.name || p.stage || p.action || ""));
        if (ev.type !== "agent.embodiment.patch") events.push({ ms: rel, type: ev.type, info: brief, action: p.action, toolName: p.toolName });
      };
      ws.on("message", onMsg);
      // 第一帧 speech 单独捕获
      const onSpeech = raw => {
        try { const ev = JSON.parse(raw.toString()); const p = ev.payload || {};
          if (ev.type === "chat.assistant_speech" && (!p.traceId || p.traceId === mid)) {
            events.push({ ms: Date.now() - t0, type: "first_speech" }); ws.off("message", onSpeech);
          }
        } catch {}
      };
      ws.on("message", onSpeech);
      ws.send(JSON.stringify({ type: "chat.user_message", payload: { text: item.text, messageId: mid, sessionId: item.sid, userId: "bench-rd", timestamp: new Date().toISOString() } }));
    });
    out.push({ label: item.label, sid: item.sid, text: item.text, t0, finalText, events });
    console.log(`\n=== ${item.label} (${item.text}) ===`);
    console.log("events:", events.map(e => `${e.ms}ms:${e.type}${e.info ? "(" + (e.info || e.action || e.toolName) + ")" : ""}`).join(" | "));
    console.log(`finalText(${finalText.length}): ${finalText.slice(0, 350)}`);
    await sleep(item.waitAfter);
  }
  writeFileSync(join(repo, `scratch/subagent-bench/${outPrefix}.json`), JSON.stringify(out, null, 2));
  try { ws.close(); } catch {}
} finally {
  writeFileSync(join(repo, `scratch/subagent-bench/${outPrefix}.server.log`), slog);
  child.kill("SIGTERM");
  await sleep(1800);
  try { child.kill("SIGKILL"); } catch {}
  for (const [src, dst] of [["llm-token-audit.ndjson", `${outPrefix}.audit.ndjson`], ["undici-timeline.ndjson", `${outPrefix}.undici.ndjson`], ["prefix-dbg.log", `${outPrefix}.prefix-dbg.log`]]) {
    try {
      const p = src === "prefix-dbg.log" ? join(serverRoot, src) : join(dataDir, src);
      if (existsSync(p)) copyFileSync(p, join(repo, `scratch/subagent-bench/${dst}`));
    } catch {}
  }
  process.exit(0);
}
