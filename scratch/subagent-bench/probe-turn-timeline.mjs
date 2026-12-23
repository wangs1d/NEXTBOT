import { readFileSync, writeFileSync, copyFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import WebSocket from "ws";

const repo = "E:/ws-project/NextBot";
const serverRoot = join(repo, "server");
const port = Number(process.env.PROBE_PORT || 3128);
const outPrefix = process.env.PROBE_OUT_PREFIX || "turn-timeline-after";
const dataDir = `C:/Users/Administrator/AppData/Local/Temp/nextbot-subagent-bench-timeline-${Date.now()}`;
const envLines = readFileSync(join(serverRoot, ".env.local"), "utf8").split(/\r?\n/);
const envMap = {};
for (const line of envLines) { const m = /^\s*([A-Z0-9_]+)=(.*)$/.exec(line); if (m && !line.trimStart().startsWith("#")) envMap[m[1]] = m[2].trim().replace(/^["']|["']$/g, ""); }
const model = "deepseek-flash";
const child = spawn(process.execPath, ["--import", "tsx", join(repo, "scratch/subagent-bench/server-wrapper.ts")], {
  cwd: serverRoot,
  env: { ...process.env, ISOLATED_DATA_DIR: dataDir, ISOLATED_PORT: String(port), ISOLATED_SUBAGENT_MODE: "on", PORT: String(port), GATEWAY_PORT: String(port), RUNTIME_HTTP_PORT: String(port + 100), RUNTIME_LINK_PORT: String(port + 101), NEXTBOT_DATA_DIR: dataDir, PA_DATA_DIR: dataDir, AGENT_SUBAGENT: "on" },
  stdio: ["ignore", "pipe", "pipe"],
});
let slog = "";
child.stdout.on("data", d => slog += d.toString());
child.stderr.on("data", d => slog += d.toString());
const sleep = ms => new Promise(r => setTimeout(r, ms));
try {
  for (let i = 0; i < 150; i++) { try { const r = await fetch(`http://127.0.0.1:${port}/health`); if (r.ok) break; } catch {} await sleep(1000); }
  await sleep(1000);
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, { headers: { "x-forwarded-proto": "https" } });
  await new Promise(r => ws.on("open", r));
  ws.send(JSON.stringify({ type: "session.init", payload: { userId: "bench-timeline", modelProvider: { baseUrl: envMap.OPENAI_BASE_URL, apiKey: envMap.OPENAI_API_KEY, model } } }));
  await sleep(3500);
  const turns = [
    "我现在对花生过敏，帮我记到长期记忆里。",
    "我对什么过敏？",
    "我现在设置了哪些闹钟？",
    "把下周去厦门玩三天拆成多步任务计划并写下来。",
  ];
  const out = [];
  for (let ti = 0; ti < turns.length; ti++) {
    const sid = `tl-s-${ti}`;
    const mid = `tl-m-${ti}`;
    const events = [];
    const t0 = Date.now();
    let done = false;
    await new Promise(resolve => {
      const to = setTimeout(() => { done = true; resolve(); }, 60000);
      const onMsg = raw => {
        let ev; try { ev = JSON.parse(raw.toString()); } catch { return; }
        const p = ev.payload || {};
        if (p.traceId && p.traceId !== mid && p.messageId !== mid) return;
        const rel = Date.now() - t0;
        if (ev.type === "chat.assistant_done") {
          events.push({ ms: rel, type: ev.type, len: (p.finalText || p.text || "").length, finalText: String(p.finalText || p.text || "").slice(0, 800) });
          clearTimeout(to); done = true; ws.off("message", onMsg); resolve(); return;
        }
        const brief = p.text ? String(p.text).slice(0, 30) : (p.message ? String(p.message).slice(0, 30) : (p.toolName || p.name || p.stage || p.action || ""));
        if (ev.type !== "agent.embodiment.patch") events.push({ ms: rel, type: ev.type, info: brief });
      };
      ws.on("message", onMsg);
      ws.send(JSON.stringify({ type: "chat.user_message", payload: { text: turns[ti], messageId: mid, sessionId: sid, userId: "bench-timeline", timestamp: new Date().toISOString() } }));
    });
    out.push({ turn: turns[ti], t0, events });
    console.log(`=== Turn ${ti + 1}: ${turns[ti]} ===`);
    for (const e of events) console.log(`${String(e.ms).padStart(6)}ms  ${e.type}  ${e.info || e.len || ""}`);
    await sleep(4000);
  }
  writeFileSync(join(repo, `scratch/subagent-bench/${outPrefix}.json`), JSON.stringify(out, null, 2));
  try { ws.close(); } catch {}
} finally {
  writeFileSync(join(repo, `scratch/subagent-bench/${outPrefix}.server.log`), slog);
  child.kill("SIGTERM");
  await sleep(1800);
  try { child.kill("SIGKILL"); } catch {}
  for (const [src, dst] of [["llm-token-audit.ndjson", `${outPrefix}.audit.ndjson`], ["undici-timeline.ndjson", `${outPrefix}.undici.ndjson`]]) {
    try {
      const p = join(dataDir, src);
      if (existsSync(p)) copyFileSync(p, join(repo, `scratch/subagent-bench/${dst}`));
    } catch {}
  }
  process.exit(0);
}

