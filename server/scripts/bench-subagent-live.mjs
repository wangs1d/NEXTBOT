/**
 * 主/子 Agent 架构真实链路基准（隔离数据根 + 独立端口 + 真实模型 + 审计日志精确 token 统计）。
 *
 * 用法：
 *   node server/scripts/bench-subagent-live.mjs --label on-baseline --mode on --port 3121 --data-dir C:/.../nextbot-subagent-bench-a1 --out scratch/subagent-bench/a1.json
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import zlib from "node:zlib";
import WebSocket from "ws";

const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, cur, i, arr) => {
    if (cur.startsWith("--")) acc.push([cur.slice(2), arr[i + 1]]);
    return acc;
  }, []),
);
const label = args.label ?? "run";
const mode = args.mode ?? "on";
const port = Number(args.port ?? 3121);
const dataDir = resolve(args["data-dir"] ?? `C:/Users/Administrator/AppData/Local/Temp/nextbot-subagent-bench-${label}-${Date.now()}`);
const outPath = resolve(args.out ?? `E:/ws-project/NextBot/scratch/subagent-bench/${label}.json`);
const serverRoot = resolve(import.meta.dirname, "..");
const repoRoot = resolve(serverRoot, "..");

// 读本地 OPENAI 兼容配置（不打印 key）
const envLines = readFileSync(join(serverRoot, ".env.local"), "utf8").split(/\r?\n/);
const envMap = {};
for (const line of envLines) {
  const m = /^\s*([A-Z0-9_]+)=(.*)$/.exec(line);
  if (m && !line.trimStart().startsWith("#")) envMap[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
}
const baseUrl = (envMap.OPENAI_BASE_URL ?? "https://api.deepseek.com/v1").trim();
const apiKey = envMap.OPENAI_API_KEY;
const model = "deepseek-flash";
if (!apiKey) throw new Error("缺少 OPENAI_API_KEY");

mkdirSync(dataDir, { recursive: true });
mkdirSync(join(repoRoot, "scratch/subagent-bench"), { recursive: true });

// 生成一张真实合法 PNG（80x60 RGB 渐变），用于本地图片元数据测试
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const typeBuf = Buffer.from(type);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])));
  return Buffer.concat([len, typeBuf, data, crc]);
}
const W = 80, H = 60;
const rawRows = [];
for (let y = 0; y < H; y++) {
  const row = Buffer.alloc(1 + W * 3);
  for (let x = 0; x < W; x++) {
    row[1 + x * 3] = (x * 3) & 255;
    row[2 + x * 3] = (y * 4) & 255;
    row[3 + x * 3] = 128;
  }
  rawRows.push(row);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(W, 0); ihdr.writeUInt32BE(H, 4);
ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
const pngPath = join(dataDir, "bench-sample.png");
writeFileSync(pngPath, Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  chunk("IHDR", ihdr),
  chunk("IDAT", zlib.deflateSync(Buffer.concat(rawRows))),
  chunk("IEND", Buffer.alloc(0)),
]));

// 启动隔离服务子进程
const child = spawn(
  process.execPath,
  ["--import", "tsx", join(repoRoot, "scratch/subagent-bench/server-wrapper.ts")],
  {
    cwd: serverRoot,
    env: {
      ...process.env,
      ISOLATED_DATA_DIR: dataDir,
      ISOLATED_PORT: String(port),
      ISOLATED_SUBAGENT_MODE: mode,
      PORT: String(port),
      GATEWAY_PORT: String(port),
      RUNTIME_HTTP_PORT: String(port + 100),
      RUNTIME_LINK_PORT: String(port + 101),
      NEXTBOT_DATA_DIR: dataDir,
      PA_DATA_DIR: dataDir,
      AGENT_SUBAGENT: mode,
    },
    stdio: ["ignore", "pipe", "pipe"],
  },
);
let serverLog = "";
child.stdout.on("data", (d) => { serverLog += d.toString(); });
child.stderr.on("data", (d) => { serverLog += d.toString(); });
writeFileSync(outPath.replace(/\.json$/, ".server.log"), "");
const logFlush = setInterval(() => {
  try { writeFileSync(outPath.replace(/\.json$/, ".server.log"), serverLog); } catch {}
}, 2000);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function waitHealth(timeoutMs = 150_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (child.exitCode !== null) throw new Error(`隔离服务提前退出 code=${child.exitCode}\n${serverLog.slice(-3000)}`);
    try {
      const r = await fetch(`http://127.0.0.1:${port}/health`);
      if (r.ok) return;
    } catch {}
    await sleep(1000);
  }
  throw new Error(`等待隔离服务健康检查超时\n${serverLog.slice(-3000)}`);
}

const wsUrl = `ws://127.0.0.1:${port}/ws`;
const userId = `bench-guest-${label}-${Date.now()}`;

function connectAndInit() {
  return new Promise((resolveWs, reject) => {
    const ws = new WebSocket(wsUrl, { headers: { "x-forwarded-proto": "https" } });
    const errors = [];
    const to = setTimeout(() => reject(new Error(`session.init 超时 errors=${JSON.stringify(errors)}`)), 30_000);
    ws.on("open", () => {
      ws.send(JSON.stringify({
        type: "session.init",
        payload: {
          userId,
          modelProvider: { baseUrl, apiKey, model },
        },
      }));
    });
    ws.on("error", (e) => { clearTimeout(to); reject(e); });
    ws.on("message", (raw) => {
      let ev; try { ev = JSON.parse(raw.toString()); } catch { return; }
      if (ev.type === "error" || ev.type === "error_event" || String(ev.type).includes("error")) {
        errors.push(ev.payload);
        const code = String(ev.payload?.code ?? "");
        if (code.startsWith("MODEL_PROVIDER")) {
          clearTimeout(to);
          reject(new Error(`模型绑定被拒：${JSON.stringify(ev.payload)}`));
        }
      }
    });
    setTimeout(() => { clearTimeout(to); resolveWs({ ws, errors }); }, 3500);
  });
}

function runTurn(ws, text, msgId, sessionId, timeoutMs = 150_000) {
  return new Promise((resolveTurn) => {
    const t0 = Date.now();
    const m = { t0, ackMs: null, ttftMs: null, doneMs: null, finalText: "", eventCounts: {}, toolHints: [] };
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ws.off("message", onMessage);
      resolveTurn(m);
    };
    const timer = setTimeout(finish, timeoutMs);
    const onMessage = (raw) => {
      let ev; try { ev = JSON.parse(raw.toString()); } catch { return; }
      const p = ev.payload ?? {};
      const now = Date.now();
      if (ev.type === "chat.message_received" && p.messageId === msgId) { m.ackMs = now - t0; return; }
      if (ev.type === "chat.assistant_chunk" && p.traceId === msgId) {
        if (m.ttftMs == null) m.ttftMs = now - t0;
        return;
      }
      if (ev.type === "chat.assistant_done" && p.traceId === msgId) {
        m.doneMs = now - t0;
        m.finalText = p.finalText ?? p.text ?? "";
        m.donePayloadKeys = Object.keys(p);
        m.cardsCount = Array.isArray(p.cards) ? p.cards.length : (p.card ? 1 : 0);
        finish();
        return;
      }
      m.eventCounts[ev.type] = (m.eventCounts[ev.type] ?? 0) + 1;
      if (/tool/i.test(ev.type) && m.toolHints.length < 20) {
        m.toolHints.push({ type: ev.type, name: p.toolName ?? p.name ?? p.tool, action: p.action ?? p.args?.action ?? p.input?.action });
      }
    };
    ws.on("message", onMessage);
    ws.send(JSON.stringify({
      type: "chat.user_message",
      payload: { text, messageId: msgId, sessionId, userId, timestamp: new Date().toISOString() },
    }));
  });
}

function readAuditRecords() {
  const p = join(dataDir, "llm-token-audit.ndjson");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").split(/\r?\n/).filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

const mainStages = new Set(["main_chat", "main_chat_tools"]);
function summarizeRange(records, startIso, endIso) {
  const inRange = records.filter((r) => {
    if (!r.t || r.t < startIso || r.t > endIso) return false;
    return mainStages.has(r.stage) || r.stage === "subagent_specialist";
  });
  const sumStage = (stages) => {
    const rows = inRange.filter((r) => stages.includes(r.stage));
    return {
      calls: rows.length,
      apiPromptTokens: rows.reduce((s, r) => s + (r.apiPromptTokens ?? 0), 0),
      apiCompletionTokens: rows.reduce((s, r) => s + (r.apiCompletionTokens ?? 0), 0),
      apiTotalTokens: rows.reduce((s, r) => s + (r.apiPromptTokens ?? 0) + (r.apiCompletionTokens ?? 0), 0),
      estInputTokens: rows.reduce((s, r) => s + (r.inputTokens ?? 0), 0),
      estOutputTokens: rows.reduce((s, r) => s + (r.outputTokens ?? 0), 0),
      toolsChars: rows.reduce((s, r) => s + (r.breakdown?.toolsChars ?? 0), 0),
      inputChars: rows.reduce((s, r) => s + (r.inputChars ?? 0), 0),
    };
  };
  const main = sumStage(["main_chat", "main_chat_tools"]);
  const specialist = sumStage(["subagent_specialist"]);
  return { main, specialist, totalApiTokens: main.apiTotalTokens + specialist.apiTotalTokens };
}

try {
  console.log(`[bench ${label}] 启动隔离服务 mode=${mode} port=${port} dataDir=${dataDir}`);
  await waitHealth();
  console.log(`[bench ${label}] 服务就绪，开始建连绑定模型 ${model}`);
  const { ws } = await connectAndInit();

  const scenarios = [
    { group: "meta", turns: [{ text: `帮我读取这张本地图片的元数据信息（格式、尺寸、文件大小）：${pngPath}` }] },
    {
      group: "memory_flow",
      turns: [
        { text: "帮我记住一件事：我对海鲜过敏。请记入长期记忆。" },
        { text: "我刚才说我吃什么会过敏？帮我查一下记忆。" },
        { text: "看看最近你帮我做过什么事，给我看一下时间线。" },
      ],
    },
    { group: "gallery", turns: [{ text: "看看我的照片图库里现在有多少张照片、有哪些照片。" }] },
    { group: "plan", turns: [{ text: "帮我把‘下周去厦门玩三天’拆成多步任务计划并写下来。" }] },
    { group: "code_list", turns: [{ text: "用代码工作区工具看看当前沙箱工作区里有哪些文件。" }] },
    { group: "alarm", turns: [{ text: "我现在设置了哪些闹钟？" }] },
    { group: "meta_repeat", turns: [{ text: `再帮我看一次这张图片的元数据：${pngPath}` }] },
  ];

  const results = [];
  let idx = 0;
  for (const sc of scenarios) {
    const sessionId = `bench-${label}-${sc.group}-${Date.now()}`;
    for (const t of sc.turns) {
      idx += 1;
      const msgId = `msg-${label}-${idx}-${Date.now()}`;
      await sleep(800);
      const beforeIso = new Date(Date.now() - 1500).toISOString();
      const turn = await runTurn(ws, t.text, msgId, sessionId);
      const endIso = new Date(Date.now() + 2500).toISOString();
      await sleep(3500); // 等异步审计与终态落盘
      const records = readAuditRecords();
      const usage = summarizeRange(records, beforeIso, endIso);
      results.push({
        group: sc.group,
        idx,
        prompt: t.text,
        sessionId,
        ackMs: turn.ackMs,
        ttftMs: turn.ttftMs,
        doneMs: turn.doneMs,
        finalText: turn.finalText,
        eventCounts: turn.eventCounts,
        toolHints: turn.toolHints,
        usage,
      });
      console.log(`[${idx}] ${sc.group} done=${turn.doneMs}ms mainLLM=${usage.main.calls} mainApiTok=${usage.main.apiTotalTokens} subLLM=${usage.specialist.calls} subApiTok=${usage.specialist.apiTotalTokens} text=${turn.finalText.slice(0, 90).replace(/\s+/g, " ")}`);
    }
  }
  try { ws.close(); } catch {}
  const summary = {
    label,
    mode,
    model,
    dataDir,
    finishedAt: new Date().toISOString(),
    overall: summarizeRange(readAuditRecords(), "2000-01-01T00:00:00Z", "2100-01-01T00:00:00Z"),
    totalWallMs: results.reduce((s, r) => s + (r.doneMs ?? 0), 0),
    results,
  };
  writeFileSync(outPath, JSON.stringify(summary, null, 2));
  console.log(`[bench ${label}] 完成，写入 ${outPath}`);
  console.log(`总耗时(轮内合计)=${summary.totalWallMs}ms 主模型API token=${summary.overall.main.apiTotalTokens}(${summary.overall.main.calls}次) 子专家API token=${summary.overall.specialist.apiTotalTokens}(${summary.overall.specialist.calls}次) 合计=${summary.overall.totalApiTokens}`);
} finally {
  clearInterval(logFlush);
  try { writeFileSync(outPath.replace(/\.json$/, ".server.log"), serverLog); } catch {}
  child.kill("SIGTERM");
  setTimeout(() => { try { child.kill("SIGKILL"); } catch {} process.exit(0); }, 2000);
}
