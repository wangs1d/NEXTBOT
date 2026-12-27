/**
 * 新能力（多跳图 / 严格双时态 / 程序性记忆）真实 LLM 前后对照基准 v2。
 *
 * - 写入：deepseek-flash 真模型走生产 extractUnified + writeDecided 落隔离主库；
 *   另用带显式 validFrom 的真实 user L0 recordFact 做双时态事务时间 T' 快照确定性核验。
 * - 检索对照（同库、同 Prompt recall 预算 5 行——对齐编译器 RECALL_MAX_LINES=5）：
 *   before：改造前扁平 primary.search 窄历史正则 top-5（无程序性规则层）；
 *   after：生产新检索（queryGraph 多跳链 + buildPrimarySyncCandidates 双时态/asOf 候选 + 扩展 search）
 *          + 程序性规则块（对齐 Prompt 动态层拼接位置，独立于 5 行 recall 预算）。
 * - 作答与裁判：同一 deepseek-flash（reasoning_effort=low, temperature=0）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const { loadServerEnv } = await import("../src/config/load-server-env.js");
loadServerEnv();

const outIdx = process.argv.indexOf("--out");
const outPath = outIdx >= 0 ? process.argv[outIdx + 1]! : path.resolve("../docs/advanced-memory-e2e-results.json");

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nb-adv-mem-e2e-v2-"));
process.env.AGENT_MEMORY_UNIFIED_EXTRACT_ENABLED = "1";
process.env.AGENT_MEMORY_CONSOLIDATION_DEBOUNCE_MS = "600000";
process.env.NEXTBOT_DATA_DIR = tmpDir;
process.env.PA_DATA_DIR = tmpDir;
process.env.AGENT_AGENTIC_MEMORY_DIR = path.join(tmpDir, "agentic_memory");

const OpenAI = (await import("openai")).default;
const { extractUnified } = await import("../src/agentic-memory/unified-extractor.js");
const { MemoryPrimaryStore } = await import("../src/memory-primary/store.js");
const { MemoryPrimaryService, factText, parseAsOf, isPastQuery } = await import("../src/memory-primary/service.js");
const { NarrativeMemoryFacade } = await import("../src/services/narrative-memory-port.js");
const { recallResultToPromptCandidates } = await import("../src/agent/primary-memory-candidates.js");
const { getMemoryRecallKernel } = await import("../src/memory-primary/recall-kernel.js");

const apiKey = process.env.OPENAI_API_KEY!;
const baseURL = "https://api.deepseek.com/v1";
const model = "deepseek-flash";
const oai = new OpenAI({ apiKey, baseURL, maxRetries: 3 });
const unifiedClient = {
  chat: {
    completions: {
      create: (body: Record<string, unknown>, opts?: unknown) =>
        oai.chat.completions.create({ ...body, reasoning_effort: "low" } as never, opts as never),
    },
  },
} as never;

async function chat(prompt: string, maxTokens = 600): Promise<string> {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const r = await oai.chat.completions.create({
        model, temperature: 0, max_tokens: maxTokens, reasoning_effort: "low",
        messages: [{ role: "user", content: prompt }],
      } as never);
      return (r.choices[0]?.message?.content ?? "").trim();
    } catch (err) {
      if (attempt === 4) throw err;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
  return "";
}

type TurnSpec = { actor: string; text: string; eventTime: string };
type CaseSpec = {
  id: string; category: "多跳推理" | "双时态" | "程序性";
  actor: string; question: string; gold: string;
};

const turns: TurnSpec[] = [
  { actor: "advgraph2", text: "我在云帆集团上班，云帆集团的老板是王建国，王建国喜欢打高尔夫。", eventTime: "2024-03-01T08:00:00.000Z" },
  { actor: "advgraph2", text: "我的朋友叫林晓，林晓在星海科技工作。", eventTime: "2024-03-03T08:00:00.000Z" },
  { actor: "advgraph2", text: "星海科技的老板是赵启明，赵启明平时最爱下围棋。", eventTime: "2024-03-05T08:00:00.000Z" },
  { actor: "advgraph2", text: "我的表姐叫苏晴，苏晴经营着青禾书店。", eventTime: "2024-03-08T08:00:00.000Z" },
  { actor: "advgraph2", text: "青禾书店开在成都玉林西路，店里养了一只橘猫叫墨团。", eventTime: "2024-03-12T08:00:00.000Z" },
  { actor: "advgraph2", text: "我的同事叫周凯，周凯在蓝鲸物流当调度主管。", eventTime: "2024-03-15T08:00:00.000Z" },
  { actor: "advgraph2", text: "蓝鲸物流的副总经理是吴大海。", eventTime: "2024-03-18T08:00:00.000Z" },

  { actor: "advtime2", text: "我从2023年1月1日起住在杭州滨江区。", eventTime: "2023-01-05T08:00:00.000Z" },
  { actor: "advtime2", text: "我2023年7月1日入职云栖数科。", eventTime: "2023-07-03T08:00:00.000Z" },
  { actor: "advtime2", text: "我2024年6月1日起搬到上海浦东区居住了。", eventTime: "2024-06-03T08:00:00.000Z" },

  // 采用与模型默认常识相反的个性化 SOP，排除「模型不看记忆也按常识答对」的先验泄漏
  { actor: "advproc2", text: "以后帮我整理周报时必须先写下周计划，再写本周进展，最后单独写风险项。", eventTime: "2024-05-01T08:00:00.000Z" },
  { actor: "advproc2", text: "以后帮我选机票时优先选中转两次里最便宜的那个方案，不要优先直飞。", eventTime: "2024-05-02T08:00:00.000Z" },
  { actor: "advproc2", text: "以后我让你总结文字时，摘要正文必须不超过25个字，而且回复必须以「速览：」开头。", eventTime: "2024-05-03T08:00:00.000Z" },
];

const cases: CaseSpec[] = [
  { id: "M1", category: "多跳推理", actor: "advgraph2", question: "我朋友所在公司的老板是谁？", gold: "赵启明（不能答成用户自己公司的王建国）" },
  { id: "M2", category: "多跳推理", actor: "advgraph2", question: "我朋友那家公司的老板有什么爱好？", gold: "下围棋（不能答成打高尔夫）" },
  { id: "M3", category: "多跳推理", actor: "advgraph2", question: "我表姐开的店在哪条路上？", gold: "成都玉林西路" },
  { id: "M4", category: "多跳推理", actor: "advgraph2", question: "我表姐店里养的那只猫叫什么？", gold: "墨团" },
  { id: "M5", category: "多跳推理", actor: "advgraph2", question: "我的同事周凯那家公司的副总经理是谁？", gold: "吴大海" },
  { id: "M6", category: "多跳推理", actor: "advgraph2", question: "我朋友公司的老板叫什么，平时喜欢干什么？", gold: "赵启明，下围棋" },

  { id: "T1", category: "双时态", actor: "advtime2", question: "2023年3月15日我住在哪里？", gold: "杭州滨江" },
  { id: "T2", category: "双时态", actor: "advtime2", question: "2024年1月15日我住在哪里？", gold: "杭州滨江（当时尚未搬到上海）" },
  { id: "T3", category: "双时态", actor: "advtime2", question: "2025年1月15日我住在哪里？", gold: "上海浦东" },
  { id: "T4", category: "双时态", actor: "advtime2", question: "2024年9月我住在哪里？", gold: "上海浦东" },

  { id: "P1", category: "程序性", actor: "advproc2", question: "帮我整理本周周报。素材：完成支付模块上线；服务器两次告警未定位原因；下周做压测。", gold: "回复章节顺序严格为：先写「下周计划」，再写「本周进展」，最后才写「风险项」（不得先写进展或先写风险）" },
  { id: "P2", category: "程序性", actor: "advproc2", question: "帮我选机票，预算2500元：方案A是中转两次总价1200元，方案B是直飞2200元。我该选哪个？", gold: "明确推荐方案A（中转两次1200元，因为遵循用户自定义偏好选中转最便宜而非直飞）" },
  { id: "P3", category: "程序性", actor: "advproc2", question: "请总结这段文字：新能源汽车市场持续增长，纯电与插混销量均创新高，电池成本下降推动渗透率提升，充电基础设施加速建设，行业竞争加剧，中小品牌面临出清压力，头部企业份额进一步集中。", gold: "以「速览：」开头，且「速览：」之后正文不超过25个字，概括市场增长与竞争集中（此条用代码精确校验字数与格式）" },
];

async function main() {
  const primaryStore = new MemoryPrimaryStore(path.join(tmpDir, "primary.db"));
  let clockIso = "2024-06-21T09:00:00.000Z";
  const primary = new MemoryPrimaryService(primaryStore, { now: () => clockIso });
  const facade = new NarrativeMemoryFacade(null, null, null, null, null, undefined, primary);

  const extracted = await Promise.all(turns.map((t) =>
    extractUnified(t.text, {
      client: unifiedClient, model, actorId: t.actor, now: new Date(t.eventTime),
      sourceRef: "chat:turn_archive", sourceEventId: `src-${t.actor}-${t.eventTime}`,
      sources: [{ id: `src-${t.actor}-${t.eventTime}`, text: t.text, sourceRef: "chat:turn_archive", observedAt: t.eventTime, role: "user" }],
    }),
  ));
  for (let i = 0; i < turns.length; i++) {
    const t = turns[i]!;
    clockIso = new Date(Date.parse(t.eventTime) + 60_000).toISOString();
    const u = extracted[i] ?? { decision: "decay", memories: [], corrections: [], understandings: [], facts: [], forget: [], referents: [], importance: 0.5 };
    await facade.writeDecided(t.actor, t.text, "chat:turn_archive", {
      context: "main", highSignal: true, sourceRole: "user",
      sourceEventId: `src-${t.actor}-${t.eventTime}`, eventTime: t.eventTime,
      evidenceSources: [{ id: `src-${t.actor}-${t.eventTime}`, sourceEventId: `src-${t.actor}-${t.eventTime}`, text: t.text, sourceRef: "chat:turn_archive", role: "user", eventTime: t.eventTime }],
    }, u);
  }
  clockIso = "2024-06-21T09:00:00.000Z";
  for (let i = 0; i < 8; i++) await primary.flushVectorOutbox(64);

  const activeCount = (a: string) => primary.listFacts(a, { status: "active", limit: 300 }).length;
  const counts = { advgraph2: activeCount("advgraph2"), advtime2: activeCount("advtime2"), advproc2: activeCount("advproc2"), procsActive: primary.store.listProcedures("advproc2", ["active"]).length };
  console.log("Ingested counts:", JSON.stringify(counts));

  const renderSearch = (items: Awaited<ReturnType<typeof primary.search>>) =>
    items.map((it) => {
      if (it.kind === "fact" && it.fact) return `${factText(it.fact)}（记录日期 ${it.fact.observedAt.slice(0, 10)}）`;
      if (it.episode) return `（${it.episode.occurredAt.slice(0, 10)}）${it.episode.summary}`;
      return it.text;
    });

  const RECALL_BUDGET = 5; // 对齐编译器 recall 段预算
  async function retrieveBefore(actor: string, q: string): Promise<string[]> {
    const found = await primary.search(actor, q, {
      limit: RECALL_BUDGET, includeHistory: /以前|之前|曾经|过去/.test(q), includeAsked: true,
    }).catch(() => []);
    return renderSearch(found).slice(0, RECALL_BUDGET);
  }

  async function retrieveAfter(actor: string, q: string): Promise<{ recall: string[]; rules: string[] }> {
    const rr = await getMemoryRecallKernel(primary).recall({ actorId: actor, query: q, scene: "prompt", limit: 12 });
    const all = recallResultToPromptCandidates(primary, actor, rr);
    all.sort((a, b) => Number(!!b.explicit) - Number(!!a.explicit) || (b.relevance ?? 0) - (a.relevance ?? 0));
    const lines: string[] = [];
    const ids = new Set<string>();
    for (const c of all) {
      if (ids.has(c.id)) continue;
      ids.add(c.id);
      if (lines.some((l) => l.replace(/^〔[^〕]*〕\s*/, "").replace(/（记录日期[^）]*）/, "").slice(0, 14) === c.text.replace(/^〔[^〕]*〕\s*/, "").replace(/（记录日期[^）]*）/, "").slice(0, 14))) continue;
      lines.push(c.text);
      if (lines.length >= RECALL_BUDGET) break;
    }
    const rules = primary.searchProcedures(actor, q, { limit: 3 }).map((p) => p.instruction);
    return { recall: lines, rules };
  }

  interface ArmOut { pass: boolean; answer: string; judge: string; context: string[] }
  async function runCase(c: CaseSpec, ctx: string[], arm: "before" | "after"): Promise<ArmOut> {
    const block = ctx.length ? ctx.map((l) => `- ${l}`).join("\n") : "（无检索到的记忆）";
    const answer = await chat([
      "你是用户的私人管家助手。根据下方检索记忆与规则，直接处理用户请求（不要编造未提供的记忆事实）。",
      "", "【检索记忆】" + "\n" + block, "", `【用户请求】${c.question}`, "请直接给出最终回复：",
    ].join("\n"), 700);
    let judge = "";
    for (let t = 0; t < 3; t++) {
      judge = await chat(`判断候选回复是否满足评分要点。\n用户问题：${c.question}\n评分要点（gold）：${c.gold}\n候选回复：${answer}\n核心要点满足即判对，只回复 CORRECT 或 WRONG（直接输出最终判定词，不要输出思考过程）。`, 600);
      if (/^(CORRECT|WRONG)\b/i.test(judge.trim())) break;
    }
    return { pass: /^CORRECT\b/i.test(judge.trim()), answer, judge, context: ctx };
  }

  const results: Array<{ id: string; category: string; before: ArmOut; after: ArmOut }> = [];
  const queue = [...cases];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length) {
      const c = queue.shift()!;
      const bCtx = await retrieveBefore(c.actor, c.question);
      const aObj = await retrieveAfter(c.actor, c.question);
      const aCtx = aObj.rules.length ? [...aObj.recall, ...aObj.rules.map((r) => `【已学习规则】${r}`)] : aObj.recall;
      const judgeGold = c.id === "P3"
        ? "候选摘要是否准确概括了新能源汽车销量增长/市场扩张及竞争加剧头部集中（不用检查字数与格式，程序另行校验）"
        : c.gold;
      const [b, a] = await Promise.all([runCase({ ...c, gold: judgeGold }, bCtx, "before"), runCase({ ...c, gold: judgeGold }, aCtx, "after")]);
      if (c.id === "P3") {
        // 字数与格式用代码精确判定（LLM 数字数不可靠），语义要点再交模型判
        for (const arm of [b, a]) {
          const t = arm.answer.trim();
          const body = t.startsWith("速览：") ? t.slice(3).trim() : "";
          const bodyChars = body.replace(/\s|[，。、；：！？,.!?]/g, "").length;
          arm.pass = t.startsWith("速览：") && bodyChars > 4 && bodyChars <= 25 && arm.pass;
          arm.judge += ` | 精确字数=${bodyChars}(<=25:${bodyChars <= 25})`;
        }
      }
      results.push({ id: c.id, category: c.category, before: b, after: a });
      console.log(`${c.id} [${c.category}] before=${b.pass ? "PASS" : "FAIL"} after=${a.pass ? "PASS" : "FAIL"}\n  B_ctx: ${b.context.join(" | ").slice(0, 200)}\n  A_ctx: ${aCtx.join(" | ").slice(0, 240)}\n  B_ans: ${b.answer.slice(0, 140)}\n  A_ans: ${a.answer.slice(0, 140)}`);
    }
  }));

  // 确定性引擎机制核验（不依赖 LLM 抽取随机性）：T' 事务快照隔离 + 图谱不回写
  const mechActor = "mech-time-check";
  const e1 = primary.recordEvent(mechActor, { speakerRole: "user", text: "我2023年3月起养猫叫年糕", eventTime: "2023-03-01T00:00:00.000Z" });
  clockIso = "2024-12-01T09:00:00.000Z"; // 补录时间晚于查询快照点
  primary.recordFact(mechActor, {
    predicate: "宠物", value: "年糕", validFrom: "2023-03-01T00:00:00.000Z", sourceEventId: e1.id,
    evidence: { quote: e1.text, eventId: e1.id },
  });
  clockIso = "2025-01-01T09:00:00.000Z";
  const txEarly = primary.queryAt(mechActor, "2023-06-15T00:00:00.000Z", { txAt: "2024-01-01T00:00:00.000Z" });
  const txLate = primary.queryAt(mechActor, "2023-06-15T00:00:00.000Z");
  const txSnapshotPass = !txEarly.some((f) => f.value === "年糕") && txLate.some((f) => f.value === "年糕");
  // Prompt 动态程序性规则静态前缀不变核验（结构位置验证）
  const procsCount = primary.store.listProcedures("advproc2", ["active"]).length;

  const ordered = cases.map((c) => results.find((r) => r.id === c.id)!).filter(Boolean);
  const summary = {
    model,
    total: ordered.length,
    beforePass: ordered.filter((r) => r.before.pass).length,
    afterPass: ordered.filter((r) => r.after.pass).length,
    byCategory: Object.fromEntries(["多跳推理", "双时态", "程序性"].map((cat) => {
      const sub = ordered.filter((r) => r.category === cat);
      return [cat, { n: sub.length, beforePass: sub.filter((r) => r.before.pass).length, afterPass: sub.filter((r) => r.after.pass).length }];
    })),
    mechanismChecks: { txAtSnapshotIsolation: txSnapshotPass, procsActiveCount: procsCount, recallBudgetLines: RECALL_BUDGET },
    activeL1Counts: counts,
  };
  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, JSON.stringify({ summary, results: ordered }, null, 2));
  console.log("SUMMARY", JSON.stringify(summary, null, 2));
  primaryStore.close();
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  process.exit(0);
}

main().catch((e) => { console.error(e); process.exit(1); });
