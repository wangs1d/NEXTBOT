/**
 * 真实账号端到端实测：用户今天的线上问题 × 新旧召回行为对照。
 *
 * 数据：服务器真实记忆库只读副本（scratch/actor-eval/data/agentic_memory/memory-primary.db）
 *       + 今天真实对话 WAL（作为短上下文）。
 * 管线：detectRecallCue → planMemoryRecall → unifiedRecallSync → profile-introspection
 *       → compileMemoryContext（全部生产代码）。
 * before 臂 = 改动前实测结果（隐式召回 0 条 / 注入 0 行，即记忆块为空，仅稳定层称呼）。
 * after  臂 = 新管线完整注入。
 * 作答：deepseek 真模型，两臂完全同构，只差注入的记忆块。
 */

import { readFileSync } from "node:fs";

import { loadServerEnv } from "../src/config/load-server-env.js";
loadServerEnv();

import { detectRecallCue } from "../src/agent/recall-cue.js";
import { planMemoryRecall } from "../src/agent/recall-planner.js";
import { unifiedRecallSync } from "../src/agent/unified-recall.js";
import { collectProfileIntrospectionCandidates } from "../src/agent/profile-introspection.js";
import { compileMemoryContext } from "../src/agent/memory-context-compiler.js";
import { createMemoryPrimaryService } from "../src/memory-primary/index.js";
import { buildProfileView } from "../src/memory-primary/profile-view.js";
import OpenAI from "openai";

const ACTOR = "2378709729@qq.com";
const DB = "E:/ws-project/NextBot/scratch/actor-eval/data/agentic_memory/memory-primary.db";
const WAL = "E:/ws-project/NextBot/scratch/actor-eval/data/turn-wal/actors/2378709729@qq.com/2026-12-31.jsonl";

const QUESTIONS = [
  "你可以看看你对我的了解，说说你觉得我是个什么样的人。",
  "你了解我吗？我喜欢什么？",
  "我的生日你记得吗？",
];

// ---------- 真实短上下文（今天 WAL 最后 8 轮） ----------
type Turn = { role: "user" | "assistant"; content: string };
const turnsRaw: Array<{ u: string; a: string }> = [];
const dedupe = new Set<string>();
for (const line of readFileSync(WAL, "utf-8").split("\n")) {
  if (!line.trim()) continue;
  try {
    const r = JSON.parse(line) as { userText?: string; assistantText?: string };
    const u = (r.userText ?? "").trim();
    const a = (r.assistantText ?? "").trim();
    if (!u || !a) continue;
    const key = u.slice(0, 40) + "|" + a.slice(0, 40);
    if (dedupe.has(key)) continue;
    dedupe.add(key);
    turnsRaw.push({ u, a });
  } catch { /* skip */ }
}
const recent: Turn[] = turnsRaw
  .slice(-8)
  .flatMap((v) => [
    { role: "user" as const, content: v.u },
    { role: "assistant" as const, content: v.a.slice(0, 200) },
  ]);
console.log(`[ctx] 真实短上下文轮数: ${turnsRaw.length}（取末 8 轮）`);

// ---------- 真实记忆管线 ----------
const primary = createMemoryPrimaryService(DB, { embed: async () => null });
const view = buildProfileView(primary, ACTOR);
console.log(`[data] 真实画像事实: ${view.facts.length} 条`);

function buildMemoryBlock(query: string): string {
  const now = Date.now();
  const cue = detectRecallCue(query);
  const plan = planMemoryRecall({ text: query, understanding: undefined });
  const recall = unifiedRecallSync({
    actorId: ACTOR,
    query,
    scene: "prompt",
    limit: 8,
    deps: {
      primary,
      skipSemantic: true,
      gateway: null,
      persistence: null,
      recallIndex: null,
      windowText: recent.map((t) => t.content).join("\n"),
    },
  });
  const introspection = collectProfileIntrospectionCandidates(primary, ACTOR, query);
  const { memory } = compileMemoryContext(
    {},
    now,
    undefined,
    { candidates: [...(recall.candidates ?? []), ...introspection] as never },
  );
  const cueLabel = cue?.kind ?? "null(隐式)";
  const nRecall = (recall.candidates ?? []).length;
  const nIntro = introspection.length;
  const block = [memory.memoryCurrentState, memory.memoryRecall].filter(Boolean).join("\n\n");
  return `__META__ cue=${cueLabel} recall=${nRecall} intro=${nIntro} chars=${block.length}\n${block}`;
}

// ---------- LLM ----------
const oai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY!, baseURL: "https://api.deepseek.com/v1", maxRetries: 3 });
const MODEL = "deepseek-flash";
async function chat(system: string, history: Turn[], user: string): Promise<string> {
  const r = await oai.chat.completions.create({
    model: MODEL,
    temperature: 0.4,
    max_tokens: 700,
    messages: [
      { role: "system", content: system },
      ...history.map((h) => ({ role: h.role, content: h.content })),
      { role: "user", content: user },
    ],
  } as never);
  return ((r.choices[0]?.message as { content?: string })?.content ?? "").trim();
}

const STABLE = "【稳定层·常驻】\n- 你的名字：king（用户有时喊你小弟）";

// 真实生产常驻画像快照（resident-profile 模块，与线上同一实现）
import { getResidentCoreProfileSnapshot } from "../src/agent/resident-profile.js";
const resident = getResidentCoreProfileSnapshot(primary, ACTOR, new Set());
console.log(`[data] 常驻画像快照: revision=${resident.revision} factIds=${resident.factIds.length}`);
console.log(resident.block ? resident.block.slice(0, 400) : "（空块）");

const SYSTEM_BASE = [
  "你是用户的 AI 管家 king。用户是你相处很久的「大哥」。说话简短、自然、有主见，敢直接说真话，不敷衍不吹捧。",
  "下面是你对这个用户的记忆。被问到「你对我的了解」「你了解我吗」这类问题时，如实地、具体地把你知道的说出来；不知道的面也如实说不知道。",
  "记忆里没有的不要编造。",
].join("\n");

const STABLE_FULL = STABLE + (resident.block ? "\n\n" + resident.block : "");

// ---------- 跑两臂 ----------
for (const q of QUESTIONS) {
  console.log("\n" + "=".repeat(64));
  console.log("Q:", q);
  console.log("-".repeat(64));

  // BEFORE 臂：改动前实测结果 = 隐式召回 0 条 / 动态注入 0 行（稳定层常驻画像除外）
  const before = await chat(SYSTEM_BASE + "\n" + STABLE_FULL, recent, q);
  console.log("\n[改前·实际返回]");
  console.log(before);

  // AFTER 臂：新管线
  const meta = buildMemoryBlock(q).split("\n");
  const block = meta.slice(1).join("\n");
  console.log("\n[注入] " + meta[0]);
  console.log(block.length > 600 ? block.slice(0, 600) + " …(截显)" : block);
  const after = await chat(SYSTEM_BASE + "\n" + STABLE_FULL + "\n\n" + block, recent, q);
  console.log("\n[改后·实际返回]");
  console.log(after);
}
