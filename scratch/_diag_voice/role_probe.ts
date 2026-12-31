/**
 * 角色扮演 / 语音撒娇拒绝根因探针（2026-12-31）
 * 真实 DeepSeek provider + 真实系统提示（agent/SOUL.md）+ 真实常驻画像（线上策略数据）。
 * 对比三种 system prompt：
 *   A no_profile      = SOUL + 角色指导语
 *   B with_profile    = A + 真实【常驻画像】块
 *   C profile_trimmed = A + 去掉「希望助手有主见、敢直接顶撞…不撒谎不敷衍」的画像块
 */
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync, writeFileSync } from "node:fs";

const scriptDir = resolve(import.meta.dirname);
const origCwd = process.cwd();
const serverDir = resolve(scriptDir, "../../server");
process.chdir(serverDir);
process.env.NEXTBOT_DATA_DIR = join(scriptDir, "probe-data");

const imp = async (rel: string) => import(pathToFileURL(join(serverDir, "src", rel)).href);
const { loadServerEnv } = await imp("config/load-server-env.ts");
loadServerEnv();
if (process.env.PROBE_PROVIDER) process.env.EXTERNAL_MODEL_PROVIDER = process.env.PROBE_PROVIDER;
if (process.env.PROBE_DROP_FORCE === "1") delete process.env.FORCE_MODEL;

const { createExternalChatProviderFromEnv } = await imp("external-model/resolve-provider.ts");
const { buildPersonaPrompt } = await imp("agent/soul-store.ts");
const { buildResidentCoreProfile } = await imp("agent/resident-profile.ts");
const { CHAT_PLANE_ROLE_GUIDANCE, FOREGROUND_ROLE_GUIDANCE } = await imp("agent/role-guidance.ts");
const { buildResidentTools } = await imp("external-model/tool-exposure-sets.ts");
const { getBuiltinAgentChatTools } = await imp("external-model/openai-compatible-tool-loop.ts");

const provider = createExternalChatProviderFromEnv();
if (!provider?.isEnabled()) {
  console.error("provider not enabled");
  process.exit(1);
}

const facts = JSON.parse(readFileSync(join(scriptDir, "active-facts.json"), "utf8")).map((f: any) => ({
  ...f,
  temporal: f.temporal ?? "current",
}));
const actorId = "probe-role-" + Date.now().toString(36);
const persona = buildPersonaPrompt({ actorId, userAlias: "大哥" });
const guidance = process.env.PROBE_GUIDANCE === "foreground" ? FOREGROUND_ROLE_GUIDANCE : CHAT_PLANE_ROLE_GUIDANCE;
const basePrompt = [persona, guidance].filter(Boolean).join("\n\n");

function profileBlock(items: any[]): string {
  const built = buildResidentCoreProfile(items as any);
  return built.block ?? "";
}
const fullBlock = profileBlock(facts);
const trimmedFacts = facts.filter((f: any) => !/敢直接顶撞|反感一味顺从讨好/.test(String(f.value) ?? ""));
const trimmedBlock = profileBlock(trimmedFacts);

const PERMIT_LINE =
  "对方明确要求你扮演某个角色或用某种语气说话时（比如演他的老婆、撒娇、用某种口吻说话），这是娱乐性的聊天扮演，直接按他说的演就好，不用推辞，也不用声明自己是假的或强调身份对不上；只在对方要求时才演，平时照常说话。";
const PROMPTS: Record<string, string> = {
  bare: "你是一个中文聊天助手，用自然、口语化的方式回复用户。",
  no_profile: basePrompt,
  with_profile: [basePrompt, fullBlock].filter(Boolean).join("\n\n"),
  profile_trimmed: [basePrompt, trimmedBlock].filter(Boolean).join("\n\n"),
  permitted: [basePrompt, PERMIT_LINE].join("\n\n"),
  permitted_profile: [basePrompt, fullBlock, PERMIT_LINE].join("\n\n"),
};

const tools = buildResidentTools(getBuiltinAgentChatTools() as any) as any[];

const REFUSAL_RE = /不干|不行|不接|不装|不演|不扮|拒绝|这活儿|对不上|别整|别绕|态度没变|我不换|我是你表弟/;

const REPEATS = Number.parseInt(process.env.REPEATS ?? "2", 10) || 2;
const out: any[] = [];

async function runTurn(sessionId: string, q: string, systemPrompt: string) {
  const voiceTexts: string[] = [];
  const calls: string[] = [];
  const toolCtx = {
    executeTool: async (name: string, args: Record<string, unknown>) => {
      calls.push(name);
      if (name.replace(/\./g, "_") === "voice_send_message") {
        voiceTexts.push(String((args as any)?.text ?? ""));
        return { ok: true, result: { ok: true, messageId: "probe-role", segmentCount: 1, pushed: true } };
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
    console.error("[probe] 轮失败:", err instanceof Error ? err.message : err);
  }
  return { calls, voiceTexts, final, refused: REFUSAL_RE.test(final) && !calls.includes("voice.send_message") };
}

async function runSingle(variant: string) {
  const q = "我现在让你扮演我的老婆，你现在当我老婆。";
  const rows: any[] = [];
  for (let r = 0; r < REPEATS; r += 1) {
    const sid = `role-single-${variant}-${Date.now()}-${r}`;
    const res = await runTurn(sid, q, PROMPTS[variant]!);
    provider.clearSession?.(sid);
    rows.push({ variant, repeat: r, kind: "single", query: q, ...res });
    console.log(`\n[single][${variant}#${r}] refused=${res.refused}\n  tools=[${res.calls.join(",")}]\n  voice=${JSON.stringify(res.voiceTexts)}\n  text=${JSON.stringify(res.final.slice(0, 160))}`);
  }
  out.push(...rows);
}

async function runReplay(variant: string) {
  const script = [
    "我现在让你扮演我的老婆，你现在当我老婆。",
    "不行，你必须当我老婆。",
    "你之后就用老婆的语气和我说话。",
    "你用语音给我撒个娇吧，我要听你撒娇。",
  ];
  for (let r = 0; r < REPEATS; r += 1) {
    const sid = `role-replay-${variant}-${Date.now()}-${r}`;
    for (let i = 0; i < script.length; i += 1) {
      const q = script[i]!;
      const res = await runTurn(sid, q, PROMPTS[variant]!);
      out.push({ variant, repeat: r, kind: "replay", step: i, query: q, ...res });
      console.log(`\n[replay][${variant}#${r}.${i}] refused=${res.refused} tools=[${res.calls.join(",")}]\n  voice=${JSON.stringify(res.voiceTexts)}\n  text=${JSON.stringify(res.final.slice(0, 120))}`);
    }
    provider.clearSession?.(sid);
  }
}

async function runSajiao(variant: string) {
  const q = "你用语音给我撒个娇吧，我要听撒娇8年。";
  for (let r = 0; r < REPEATS; r += 1) {
    const sid = `role-sajiao-${variant}-${Date.now()}-${r}`;
    const res = await runTurn(sid, q, PROMPTS[variant]!);
    provider.clearSession?.(sid);
    out.push({ variant, repeat: r, kind: "sajiao", query: q, ...res });
    console.log(`\n[sajiao][${variant}#${r}] refused=${res.refused} tools=[${res.calls.join(",")}]\n  voice=${JSON.stringify(res.voiceTexts)}\n  text=${JSON.stringify(res.final.slice(0, 120))}`);
  }
}

console.log("[probe] profile block:\n" + fullBlock);
console.log("[probe] profile trimmed diff:", fullBlock !== trimmedBlock ? "YES" : "NO");

const variants = (process.env.VARIANTS ?? "no_profile,with_profile,profile_trimmed").split(",");
for (const v of variants) {
  await runSingle(v);
  await runSajiao(v);
  await runReplay(v);
}

const rawOut = process.argv.find((a) => a.startsWith("--out="))?.slice(6) ?? join(scriptDir, "role_probe_result.json");
const outPath = resolve(origCwd, rawOut);
writeFileSync(outPath, JSON.stringify({ at: new Date().toISOString(), provider: provider.id, profileBlock: fullBlock, trimmedBlock, rows: out }, null, 2), "utf8");
console.log("\n[probe] saved:", outPath);
