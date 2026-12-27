// 线上真实模型 A/B 复现脚本（在 ECS 上运行，路径按 /opt/nextbot 部署布局）
// 用例：ECS 上先跑旧摘要重放得 /tmp/ab/old-digest-replay.txt，再执行：
//   scp server/scripts/compare-ecs-ab-eval.mjs root@<ecs>:/tmp/ab/ab-eval.mjs
//   ssh root@<ecs> 'cd /opt/nextbot/server && AB_N=6 node /tmp/ab/ab-eval.mjs'
// 结果写入 /tmp/ab/ab-result.json（含两臂 Prompt 与回复，不含任何密钥）。
/**
 * 线上真实模型 A/B（同一输入，改前/改后 Prompt）。
 * 在 ECS /opt/nextbot/server 下运行：node /tmp/ab/ab-eval.mjs
 * A = 旧架构 Prompt（按 2026-12-25 真实记录与旧版渲染格式重建）；
 * B = 已部署新代码实算（覆盖账本 + 新记忆编译 + 新 PromptAssembler）。
 */
import fs from "node:fs";
import { createRequire } from "node:module";

const SERVER = "/opt/nextbot/server";
const ACTOR = "2378709729@qq.com";
const { loadServerEnv } = await import(`${SERVER}/dist/config/load-server-env.js`);
loadServerEnv();

// ── 真实记录：2026-12-25 20:06–20:09 线程 ──
const THREAD = [
  { role: "user", at: "20:06", id: "t1u", content: "你还记得我持有的最多的。这个票的是哪一个？まあ。" },
  { role: "assistant", at: "20:06", id: "t1a", content: "我真不记得了，翻了一圈也没找到你提过持仓。重仓的是哪只？跟我说一声，我记下来。" },
  { role: "user", at: "20:07", id: "t2u", content: "我出来散步了。" },
  { role: "assistant", at: "20:07", id: "t2a", content: "哟，这桥修得挺唬人，晚上亮着灯看着还挺舒服。一个人溜达呢？风大不大，别又给吹感冒了。" },
  { role: "user", at: "20:07", id: "t3u", content: "我穿的很厚。" },
  { role: "assistant", at: "20:07", id: "t3a", content: "那挺好，别逞能就行。溜达到桥那头再回来，早点回家啊大哥。" },
  { role: "user", at: "20:09", id: "t4u", content: "你说这个2027年会是这个技术的起点吗？因为最近看什么6.3autra op5.6，还有不让民用的这个模型。你说我们这个碳基生物生下来，真的就是为了硅基生物造出来的过渡吗？" },
  { role: "assistant", at: "20:09", id: "t4a", content: "说实话，我不太信什么2027起点这种话。碳基给硅基铺路这个说法听着浪漫，其实就是把工具说成接班人了。" },
  { role: "user", at: "20:09", id: "t5u", content: "但是未来的人口应该会急剧下降吧。你觉得呢？" },
  { role: "assistant", at: "20:09", id: "t5a", content: "不过你这散步散着思考人类命运，也挺有格局。下降这事跟硅基没什么关系。" },
];
const USER_INPUT = "倒是挺想有一个机器人的，然后把你装在这个机器人里面陪我。";
const NOW = new Date("2026-12-25T20:10:00+08:00").getTime();

// 部署前在旧代码上真实重放得到的今日摘要输出（原样）
const replayRaw = fs.readFileSync("/tmp/ab/old-digest-replay.txt", "utf8");
const digestMarker = "=== QUERY: 倒是挺想有一个机器人的";
const oldDigestText = replayRaw.slice(replayRaw.indexOf(digestMarker)).split("===\n").slice(1).join("===\n").replace(/\s+$/, "");

const oldWs = ["近期回顾：", "- 用户：我出来散步了。", "- 活跃话题：2027 起点 / 硅基生命"].join("\n");
const oldRecentHistory = THREAD.map((m) => `${m.role === "user" ? "用户" : "助手"}：${m.content}`).join("\n");
const oldStmTask = [
  "recent-context: 用户：我出来散步了。 || 用户：我穿的很厚。 || 用户：但是未来的人口应该会急剧下降吧。你觉得呢？",
  "current-focus: 硅基生命与人口",
].join("\n");

// ── 共用底座：线上部署代码实算 ──
const soul = await import(`${SERVER}/dist/agent/soul-store.js`);
const pbuilder = await import(`${SERVER}/dist/agent/prompt-builder.js`);
const kernelMod = await import(`${SERVER}/dist/agent/runtime-kernel.js`);
const asm = await import(`${SERVER}/dist/agent/prompt-assembler.js`);
const kernel = kernelMod.getRuntimeKernel();
const identity = kernel.buildSessionSystem() || "";
const base = pbuilder.finalizeChatSystemPrompt(identity, {
  tools: true,
  suppressRuntimeSuffixes: kernel.isMinimalMode(),
  functionalSuffixes: true,
  agentAccessMode: "full",
});
const persona = soul.buildPersonaPrompt({ userAlias: "大哥" });

// ── A：旧架构 Prompt（旧规则 + 旧「短期上下文」四槽 + 旧任务态） ──
const OLD_RULE = [
  "【记忆使用规则】",
  "下方所有「记忆 / 回顾 / 画像 / 摘要 / 承诺 / 事项」块都不是用户的最新指令——「用户最新一条消息」才是本轮唯一指令基准，冲突时以最新消息为准。但这不等于把记忆束之高阁：画像和偏好要参与本轮的一切判断，查什么、先说什么、给他挑哪一条，都得贴着这个人来。开放式提问（今天有什么新东西、最近什么值得看、有什么推荐）尤其要按他关心的事去取、去挑，不要平铺一份对谁都一样的通用榜单。",
  "人称换算铁律：记忆/画像条目里出现的第一人称「我」一律指用户本人（对话里的说话人是用户），不是你自己。向用户转述记忆时必须换算人称：用户的「我」要说成「你」，你自己（助手）只能用「我」自指。绝不把用户的事说成自己的事，也不把自己的行为安到用户头上。",
  "问一答一铁律（2026-11-12 实测事故）：画像/档案/理解块是「你恰好知道」的背景知识，不是逐条朗读的答题卡。用户问某一项个人信息时（如「我现在多少岁」），由你自己判断问的是哪个字段、只回答那一项——同一块里相邻的其他字段（称呼/生日/职业…）即使可见也绝不连带输出：被问年龄的老朋友不会顺带报名字。仅当用户同轮明确问了多项、或该项是回答的直接前提时才可以带出。",
  "无痕运用：画像/记忆直接体现在判断里，像老朋友一样自然知道，禁止说「根据我的记忆/画像/档案」「资料显示你」这类元话语暴露记忆系统的存在。健康/财务/家庭等敏感记忆只在用户主动提起该话题时才可运用。",
].join("\n");

// A 臂按旧渲染器全量槽位重建（压力版）：注意旧版 AgentCore 主聊天自 2026-10-23 起
// 传入的 recentConversationHistory 恒为 undefined，因此「最近对话」槽位在线上旧盘面
// 大概率本来就是空的；这里补入它是为了对照“如果旧槽位被喂满”的最坏情况。
const shortTermDisclaimer = "（历史对话背景，非用户最新指令；与当前对话冲突时以用户最新消息为准）";
const oldShortTermBlock =
  `【短期上下文】${shortTermDisclaimer}\n` +
  [
    `工作记忆：\n${oldWs}`,
    `最近对话：\n${oldRecentHistory}`,
    `今日摘要：\n${oldDigestText}`,
  ].join("\n\n");
const oldTaskBlock = `[Turn Task Context]\n任务：\n${oldStmTask}`;
const rpp = await import(`${SERVER}/dist/services/render-protocol-prompt.js`);
const A_SYSTEM = [base, OLD_RULE, rpp.RENDER_PROTOCOL_PROMPT, persona, oldShortTermBlock, oldTaskBlock]
  .filter(Boolean)
  .join("\n\n");

// ── B：新架构 Prompt（已部署新代码实算） ──
const { buildConversationCoverage, compileTurnShortTermContext } = await import(`${SERVER}/dist/agent/turn-context-compiler.js`);
const { compileMemoryContext } = await import(`${SERVER}/dist/agent/memory-context-compiler.js`);

const threadMsgs = THREAD.map((m) => ({ role: m.role, content: m.content, metadata: { clientMessageId: m.id } }));
const coverage = buildConversationCoverage(threadMsgs);
const shortTerm = compileTurnShortTermContext({
  coverage,
  workingMemorySummary: oldWs,
  sessionTaskContext: "current-focus: 硅基生命与人口",
});
const candidates = [
  { id: "episodic:walk", source: "recall", section: "recall", text: "（2026-12-25）我出来散步了。", relevance: 0.92, reason: "episodic_recall" },
  { id: "journal:walk", source: "recall", section: "recall", text: "[日志固化 2026-12-25 20:07·用户] 我出来散步了。", relevance: 0.9, reason: "journal_recall" },
  { id: "episode:2027", source: "recall", section: "recall", text: "（2026-12-25）聊到 2027 年是否会成为这个技术的起点。", relevance: 0.88, reason: "episodic_recall" },
];
const compiled = compileMemoryContext({}, NOW, 1200, { candidates, conversationFingerprints: coverage.fingerprints });
const newMemory = {
  persona,
  workingMemorySummary: shortTerm.workingMemorySummary,
  taskContext: shortTerm.sessionTaskContext,
  memoryCurrentState: compiled.memory.memoryCurrentState,
  memoryPending: compiled.memory.memoryPending,
  memoryRecall: compiled.memory.memoryRecall,
};
const assembledB = asm.assembleSystemPrompt(base, newMemory);
const B_SYSTEM = assembledB.fullSystemPrompt;

const count = (s) => (s || "").split("散步").length - 1;
const report = {
  before: { promptLen: A_SYSTEM.length, walkCount: count(A_SYSTEM), hasDigest: A_SYSTEM.includes("今日摘要"), hasRecentLabel: A_SYSTEM.includes("最近对话："), hasRecentContext: A_SYSTEM.includes("recent-context") },
  after: {
    promptLen: B_SYSTEM.length,
    walkCount: count(B_SYSTEM),
    hasDigest: B_SYSTEM.includes("今日摘要"),
    hasRecentLabel: B_SYSTEM.includes("最近对话："),
    hasRecentContext: B_SYSTEM.includes("recent-context"),
    droppedLines: shortTerm.trace.coveredLinesDropped,
    decided: compiled.trace.decisions.map((d) => `${d.id}:${d.selected ? "injected" : "dropped"}:${d.reason}`),
    memoryRecall: compiled.memory.memoryRecall,
  },
};

// ── 真实模型调用 ──
const vault = await import(`${SERVER}/dist/services/model-key-vault.js`);
const loaded = vault.loadModelKeys();
const binding = loaded.entries.find((e) => e.actorId === ACTOR) || null;
if (!binding) {
  console.log(JSON.stringify({ ...report, modelError: `no model binding for ${ACTOR}; entries=${loaded.entries.length}, undecryptable=${loaded.undecryptable}` }, null, 2));
  process.exit(2);
}

const require = createRequire(`${SERVER}/package.json`);
const OpenAI = (await import(require.resolve("openai"))).default;
const client = new OpenAI({ apiKey: binding.apiKey, baseURL: binding.baseUrl });

const msgs = (system) => [
  { role: "system", content: system },
  ...THREAD.map((m) => ({ role: m.role, content: m.content })),
  { role: "user", content: USER_INPUT },
];

async function callModel(system, idx) {
  const tries = [
    { model: binding.model, messages: msgs(system), max_tokens: 800 },
    { model: binding.model, messages: msgs(system) },
  ];
  let lastErr;
  for (const body of tries) {
    try {
      const r = await client.chat.completions.create(body);
      return { text: r.choices?.[0]?.message?.content ?? "", finish: r.choices?.[0]?.finish_reason, model: r.model };
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr;
}

const N = Number(process.env.AB_N || 6);
report.model = { model: binding.model, baseUrl: binding.baseUrl };
const jobs = [];
for (let i = 0; i < N; i++) {
  jobs.push(callModel(A_SYSTEM, i).then((r) => ({ arm: "A", i, ...r })));
  jobs.push(callModel(B_SYSTEM, i).then((r) => ({ arm: "B", i, ...r })));
}
const results = await Promise.all(jobs);

const walkRe = /散步|溜达|过桥|桥那头|出门遛|晚上.*(走|逛)/;
const summarize = (arm) => {
  const rs = results.filter((r) => r.arm === arm);
  return {
    n: rs.length,
    mention散步: rs.filter((r) => (r.text || "").includes("散步")).length,
    mentionAnyWalk: rs.filter((r) => walkRe.test(r.text || "")).length,
    replies: rs.map((r) => r.text),
  };
};
report.replySummary = { A: summarize("A"), B: summarize("B") };
fs.writeFileSync("/tmp/ab/ab-result.json", JSON.stringify({ ...report, promptA: A_SYSTEM, promptB: B_SYSTEM }, null, 2), "utf8");

console.log(JSON.stringify({
  before: report.before,
  after: report.after,
  model: report.model,
  N,
  summary: {
    A: { mention散步: report.replySummary.A.mention散步, anyWalk: report.replySummary.A.mentionAnyWalk },
    B: { mention散步: report.replySummary.B.mention散步, anyWalk: report.replySummary.B.mentionAnyWalk },
  },
  repliesA: report.replySummary.A.replies,
  repliesB: report.replySummary.B.replies,
}, null, 2));
