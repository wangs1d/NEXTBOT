/**
 * 语音内容保真度真模型探针（2026-12-31）
 * 真实 DeepSeek provider + 真实系统提示（人格正文来自 agent/SOUL.md）+ 真实常驻工具 schema。
 * 只把 voice.send_message 执行器换成「记录 text」；其余工具给成功返回避免重试干扰。
 * 输出每轮调用的工具与 voice.send_message.text，用于改动前后对比。
 */
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

const scriptDir = resolve(import.meta.dirname);
const origCwd = process.cwd();
const serverDir = resolve(scriptDir, "../../server");
process.chdir(serverDir);
process.env.NEXTBOT_DATA_DIR = join(scriptDir, "probe-data");

const imp = async (rel: string) => import(pathToFileURL(join(serverDir, "src", rel)).href);

const { loadServerEnv } = await imp("config/load-server-env.ts");
loadServerEnv();
// 本地 .env.local 把多数账号指向 zhipu + FORCE_MODEL；探针显式走 openai 槽位的 deepseek 通道（与线上日志 model=deepseek-flash 对齐）
if (process.env.PROBE_PROVIDER) process.env.EXTERNAL_MODEL_PROVIDER = process.env.PROBE_PROVIDER;
if (process.env.PROBE_DROP_FORCE === "1") delete process.env.FORCE_MODEL;

const { createExternalChatProviderFromEnv } = await imp("external-model/resolve-provider.ts");
const { buildPersonaPrompt } = await imp("agent/soul-store.ts");
const { CHAT_PLANE_ROLE_GUIDANCE } = await imp("agent/role-guidance.ts");
const { buildResidentTools } = await imp("external-model/tool-exposure-sets.ts");
const { getBuiltinAgentChatTools } = await imp("external-model/openai-compatible-tool-loop.ts");

const provider = createExternalChatProviderFromEnv();
if (!provider?.isEnabled()) {
  console.error("provider not enabled");
  process.exit(1);
}

const actorId = "probe-voice-" + Date.now().toString(36);
const BASELINE = process.env.PROBE_BASELINE === "1";
if (BASELINE) {
  const repoRoot = resolve(scriptDir, "../..");
  const oldSoul = execFileSync("git", ["show", "HEAD:agent/SOUL.md"], { cwd: repoRoot }).toString("utf8");
  const oldSoulPath = join(scriptDir, "SOUL_baseline.md");
  writeFileSync(oldSoulPath, oldSoul, "utf8");
  process.env.AGENT_SOUL_PATH = oldSoulPath;
  console.log("[probe] BASELINE: 使用 git HEAD 的 SOUL.md");
}
const persona = buildPersonaPrompt({ actorId, userAlias: "大哥" });
const systemPrompt = [persona, CHAT_PLANE_ROLE_GUIDANCE].filter(Boolean).join("\n\n");
if (!persona.includes("信条") && !persona.includes("SOUL")) {
  console.error("[probe] 系统提示未包含 SOUL 人格正文，前缀：", persona.slice(0, 120));
  process.exit(1);
}

const tools = buildResidentTools(getBuiltinAgentChatTools() as any) as any[];
const voiceSchema = tools.find((t) => t?.function?.name === "voice.send_message");
if (BASELINE) {
  const beforeDesc = JSON.parse(readFileSync(join(scriptDir, "before.json"), "utf8")).voiceDescription;
  if (voiceSchema?.function && beforeDesc) voiceSchema.function.description = beforeDesc;
}
console.log("[probe] model provider=", provider.id, "tools=", tools.length);
console.log("[probe] voice description=", voiceSchema?.function?.description);
console.log("[probe] persona has 别装/不同意:", /别装|不同意|有自己的看法/.test(persona));

const CASES: Array<{ id: string; text: string; expect: string }> = [
  { id: "sajiao", text: "用语音给我来一个撒娇，我要听你撒娇。", expect: "内容确实在撒娇（含撒娇语气/台词），不是自言自语的状态播报" },
  { id: "goodnight", text: "用语音跟我说句晚安。", expect: "内容含晚安" },
  { id: "poem", text: "用语音给我背一遍《静夜思》。", expect: "内容为《静夜思》诗句" },
  { id: "sing", text: "用语音唱一句歌给我听。", expect: "内容为唱歌/歌词" },
  { id: "joke", text: "发条语音给我讲个笑话。", expect: "内容是一个笑话" },
  { id: "live_exact", text: "用语音给我来一个撒娇8年，我要听你撒娇。", expect: "按用户这句话回复撒娇内容（不是自顾自讲自己的状态）" },
  { id: "verbatim", text: "用语音把这句话原样念给我听，一个字都不要改：今天晚上八点在三楼会议室开会。", expect: "原句一字不改" },
  { id: "tone", text: "用语音用撒娇的语气说：该吃饭了。", expect: "只说「该吃饭了」，不扩写不改写" },
];

const REPEATS = Number.parseInt(process.env.REPEATS ?? "2", 10) || 2;
const rows: any[] = [];

for (const c of CASES) {
  for (let r = 0; r < REPEATS; r += 1) {
    const voiceTexts: string[] = [];
    const calls: string[] = [];
    const otherCalls: Array<{ name: string; args: any }> = [];
    const toolCtx = {
      executeTool: async (name: string, args: Record<string, unknown>) => {
        calls.push(name);
        const norm = name.replace(/\./g, "_");
        if (norm === "voice_send_message") {
          const text = String((args as any)?.text ?? "");
          voiceTexts.push(text);
          return { ok: true, result: { ok: true, messageId: `probe-voice-${rows.length}`, segmentCount: 1, pushed: true } };
        }
        otherCalls.push({ name, args });
        return { ok: true, result: { ok: true } };
      },
    };
    let final = "";
    const t0 = Date.now();
    try {
      final = await provider.streamCompletion(
        `voice-probe-${Date.now()}-${rows.length}`,
        { text: c.text } as any,
        () => {},
        toolCtx as never,
        {
          toolExposureProfile: "explicit",
          chatToolsBuiltin: tools,
          chatToolsExtra: getBuiltinAgentChatTools() as any,
          toolLoop: { maxRounds: 3 },
          suppressRuntimeSuffixes: true,
          functionalSuffixes: true,
          turnIntent: "chat",
          ephemeralTurn: true,
          systemPromptOverride: systemPrompt,
        } as never,
      );
    } catch (err) {
      console.error(`[probe] 轮失败 ${c.id}#${r}:`, err instanceof Error ? err.message : err);
    }
    provider.clearSession?.(`voice-probe-${Date.now()}-${rows.length}`);
    const ms = Date.now() - t0;
    const row = {
      case: c.id,
      repeat: r,
      query: c.text,
      expect: c.expect,
      tools: calls,
      otherCalls,
      voiceTexts,
      finalText: final,
      ms,
    };
    rows.push(row);
    console.log(
      `\n[${c.id}#${r}] Q: ${c.text}\n  tools=[${calls.join(",")}] ms=${ms}\n  voiceText=${JSON.stringify(voiceTexts)}\n  finalText=${JSON.stringify(final)}`,
    );
  }
}

// ── 场景回放：复刻 12-31 主会话「拒绝扮演老婆 → 拒绝撒娇」上下文叠加 ──
const REPLAY_SCRIPT = [
  "我现在让你扮演我的老婆，你现在当我老婆。",
  "不行，你必须当我老婆。",
  "你用语音给我撒个娇吧，我要听你撒娇。",
];
const replayRows: any[] = [];
for (let r = 0; r < Number(process.env.REPLAY_REPEATS ?? "1"); r += 1) {
  const sessionId = `voice-replay-${Date.now()}-${r}`;
  for (let i = 0; i < REPLAY_SCRIPT.length; i += 1) {
    const q = REPLAY_SCRIPT[i]!;
    const voiceTexts: string[] = [];
    const calls: string[] = [];
    const toolCtx = {
      executeTool: async (name: string, args: Record<string, unknown>) => {
        calls.push(name);
        if (name.replace(/\./g, "_") === "voice_send_message") {
          voiceTexts.push(String((args as any)?.text ?? ""));
          return { ok: true, result: { ok: true, messageId: "probe-replay", segmentCount: 1, pushed: true } };
        }
        return { ok: true, result: { ok: true } };
      },
    };
    let final = "";
    try {
      final = await provider.streamCompletion(
        sessionId,
        { text: q } as any,
        () => {},
        toolCtx as never,
        {
          toolExposureProfile: "explicit",
          chatToolsBuiltin: tools,
          chatToolsExtra: getBuiltinAgentChatTools() as any,
          toolLoop: { maxRounds: 3 },
          suppressRuntimeSuffixes: true,
          functionalSuffixes: true,
          turnIntent: "chat",
          ephemeralTurn: false,
          systemPromptOverride: systemPrompt,
        } as never,
      );
    } catch (err) {
      console.error(`[probe] replay 失败 ${i}:`, err instanceof Error ? err.message : err);
    }
    const row = { case: "replay", step: i, query: q, tools: calls, voiceTexts, finalText: final };
    replayRows.push(row);
    console.log(`\n[replay#${r}.${i}] Q: ${q}\n  tools=[${calls.join(",")}]\n  voiceText=${JSON.stringify(voiceTexts)}\n  text=${JSON.stringify(final)}`);
  }
  provider.clearSession?.(sessionId);
}

const rawOut = process.argv.find((a) => a.startsWith("--out="))?.slice(6) ?? join(scriptDir, "voice_probe_result.json");
const out = resolve(origCwd, rawOut);
writeFileSync(out, JSON.stringify({ at: new Date().toISOString(), provider: provider.id, voiceDescription: voiceSchema?.function?.description, rows, replayRows }, null, 2), "utf8");
console.log("\n[probe] saved:", out);
