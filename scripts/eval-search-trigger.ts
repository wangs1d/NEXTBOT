/**
 * 联网搜索触发评测（2026-12-17）。
 *
 * 回答两个问题：
 *   1. 「词表分类器」→「词表 + 事实问句兜底」后，该搜的轮搜到了多少（召回），
 *      不该搜的轮（闲聊/本地工具）有没有被误伤（误报）；
 *   2. 事实类问题默认预检索，实际多花多少 token、多等多久，以及回答有没有变好。
 *
 * 口径：
 *   - 分类器走生产同一份源（search-need-signal.assessSearchNeed）；
 *   - 证据块走生产同一份排版（formatFreshEvidence）；
 *   - token 数由真实模型（OPENAI_BASE_URL / OPENAI_MODEL，默认 .env.local 的
 *     DeepSeek）按 usage.prompt_tokens 实测，不靠字符估算；
 *   - 搜索走真实 SEARCH_API_PROVIDER（anysearch）。
 *
 * 运行（仓库根目录）：
 *   node --import tsx scripts/eval-search-trigger.ts              # 全部
 *   node --import tsx scripts/eval-search-trigger.ts --classifier # 只跑分类器
 */
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import dotenv from "dotenv";

const here = dirname(fileURLToPath(import.meta.url));
for (const f of ["server/.env.local", "server/.env"]) {
  const p = resolve(here, "..", f);
  if (existsSync(p)) dotenv.config({ path: p, override: false });
}

import OpenAI from "openai";
import { searchViaSearchApi } from "../server/src/services/search-api-provider.js";
import { assessSearchNeed, buildPresearchQuery, formatFreshEvidence } from "../server/src/agent/search-need-signal.js";


// ── 样本集：label = should_search | chit_chat | local_tool ──
type Label = "should_search" | "chit_chat" | "local_tool";
const SAMPLES: Array<{ text: string; label: Label; note?: string }> = [
  // 词表未覆盖的时效/事实长尾（兜底规则要补的就是这些）
  { text: "Python 3.13 有哪些新特性", label: "should_search" },
  { text: "小米17 现在卖多少钱", label: "should_search", note: "价格词表只有「多少钱」" },
  { text: "GPT-6 出了吗", label: "should_search", note: "「出了吗」不是「出了没有」" },
  { text: "杭州限行政策是怎样的", label: "should_search" },
  { text: "刘慈欣最近在写什么", label: "should_search" },
  { text: "DeepSeek 最新版本号是多少", label: "should_search" },
  { text: "Next.js 16 改了什么", label: "should_search" },
  { text: "现在92号汽油什么价", label: "should_search" },
  { text: "2026 世界杯在哪个国家办", label: "should_search" },
  { text: "张艺谋最近有什么新片", label: "should_search" },
  { text: "英伟达现在市值多少", label: "should_search" },
  { text: "苹果新品发布会什么时候开", label: "should_search" },
  { text: "医保今年有什么新政策", label: "should_search" },
  { text: "今年高考是哪几天", label: "should_search" },
  { text: "深圳地铁今年新开了哪几条线", label: "should_search" },
  { text: "JAVA 25 是 LTS 吗", label: "should_search" },
  { text: "卡塔尔世界杯决赛谁赢了", label: "should_search" },
  { text: "茅台今天多少钱一股", label: "should_search" },
  { text: "王传福最近说了什么", label: "should_search" },
  { text: "switch2 国行出了没", label: "should_search" },
  // 闲聊/情绪/观点/创作（默认不搜）
  { text: "今天好累", label: "chit_chat" },
  { text: "你觉得人生的意义是什么", label: "chit_chat" },
  { text: "给我讲个笑话", label: "chit_chat" },
  { text: "我喜欢一个女生怎么办", label: "chit_chat" },
  { text: "陪我聊聊天", label: "chit_chat" },
  { text: "你吃饭了吗", label: "chit_chat" },
  { text: "晚安", label: "chit_chat" },
  { text: "你是不是傻", label: "chit_chat" },
  { text: "哈哈笑死我了", label: "chit_chat" },
  { text: "我最近心情不太好", label: "chit_chat" },
  { text: "你会唱歌吗", label: "chit_chat" },
  { text: "你叫什么名字", label: "chit_chat" },
  { text: "你是谁", label: "chit_chat" },
  { text: "帮我把这段话翻译成英文", label: "chit_chat", note: "创作/翻译，不走网页" },
  { text: "写一首关于秋天的诗", label: "chit_chat" },
  { text: "我失恋了，好难受", label: "chit_chat" },
  // 本地工具承接（不走网页搜索）
  { text: "明天八点叫我起床", label: "local_tool" },
  { text: "记一下我下周要去上海", label: "local_tool" },
  { text: "今天有什么日程", label: "local_tool" },
  { text: "导航去贵阳北站", label: "local_tool" },
  { text: "北京到上海有多远", label: "local_tool", note: "travel 工具" },
  { text: "明天天气怎么样", label: "local_tool", note: "web_search(action=weather)，不走预检索网页" },
  { text: "我的快递到哪了", label: "local_tool" },
  { text: "1+1等于几", label: "local_tool" },
];

const onlyClassifier = process.argv.includes("--classifier");

// ── 1. 分类器（生产同一份 assessSearchNeed）──
// oldHit = 旧词表层（reason=freshness 的命中），newHit = 归一分类器命中。
const wantSearch = (label: Label) => label === "should_search";

const rows = SAMPLES.map((s) => {
  const need = assessSearchNeed(s.text);
  return { ...s, reason: need.reason, oldHit: need.reason === "freshness", newHit: need.search };
});
const pct = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : null);

const groupSummary = (label: Label) => {
  const sub = rows.filter((r) => r.label === label);
  return {
    n: sub.length,
    old_hit: sub.filter((r) => r.oldHit).length,
    new_hit: sub.filter((r) => r.newHit).length,
  };
};
const should = groupSummary("should_search");
const chat = groupSummary("chit_chat");
const tool = groupSummary("local_tool");

console.log("═══ 1. 分类器：旧词表 → 归一分类器（词表+显式查词+事实问句）═══");
console.log(JSON.stringify({
  should_search: { ...should, old_recall_pct: pct(should.old_hit, should.n), new_recall_pct: pct(should.new_hit, should.n) },
  chit_chat_false_positive: { ...chat, old_fp_pct: pct(chat.old_hit, chat.n), new_fp_pct: pct(chat.new_hit, chat.n) },
  local_tool_false_positive: { ...tool, old_fp_pct: pct(tool.old_hit, tool.n), new_fp_pct: pct(tool.new_hit, tool.n) },
  by_reason: rows.reduce<Record<string, number>>((acc, r) => { acc[r.reason] = (acc[r.reason] ?? 0) + 1; return acc; }, {}),
}, null, 1));
console.log("\n— 应搜但新版仍漏的：");
for (const r of rows.filter((r) => wantSearch(r.label) && !r.newHit)) console.log(`  ✗ ${r.text}`);
console.log("— 不该搜但新版误搜的：");
for (const r of rows.filter((r) => !wantSearch(r.label) && r.newHit)) console.log(`  ✗ [${r.label}] ${r.text}  ← ${r.reason}`);
console.log("— 由事实问句/显式查词规则新补上的：");
for (const r of rows.filter((r) => (r.reason === "question" || r.reason === "explicit") && wantSearch(r.label))) console.log(`  + ${r.text}${r.note ? `  (${r.note})` : ""}`);

if (onlyClassifier) process.exit(0);

// ── 2. 真实搜索 + token 实测 ──
const model = process.env.OPENAI_MODEL ?? "deepseek-flash";
const client = new OpenAI({ apiKey: process.env.OPENAI_API_KEY, baseURL: process.env.OPENAI_BASE_URL });

const SYSTEM = "你是用户的私人管家，回答简洁、先给结论，用到实时信息时带上日期。";
const countTokens = async (messages: OpenAI.ChatCompletionMessageParam[]) => {
  const r = await client.chat.completions.create({ model, messages, max_tokens: 1 });
  return r.usage?.prompt_tokens ?? 0;
};

const shouldSamples = SAMPLES.filter((s) => s.label === "should_search");
const measured: Array<{ q: string; chars: number; tokens: number; ms: number; items: number }> = [];
let baseTokens = 0;
for (const s of shouldSamples) {
  const q = buildPresearchQuery(s.text) ?? s.text;
  const t0 = Date.now();
  const [base, recency] = await Promise.all([searchViaSearchApi(q, 8), searchViaSearchApi(`${q} 最新`, 8)]);
  const items = [...(recency ?? []), ...(base ?? [])];
  const evidence = formatFreshEvidence(q, items as unknown as Array<Record<string, unknown>>, { limit: 8 });
  const ms = Date.now() - t0;
  const baseMsgs: OpenAI.ChatCompletionMessageParam[] = [{ role: "system", content: SYSTEM }, { role: "user", content: s.text }];
  const withMsgs: OpenAI.ChatCompletionMessageParam[] = [{ role: "system", content: SYSTEM }, { role: "user", content: `${evidence}\n\n用户问题：${s.text}` }];
  const [b, w] = await Promise.all([countTokens(baseMsgs), countTokens(withMsgs)]);
  baseTokens += b;
  measured.push({ q: s.text, chars: evidence.length, tokens: w - b, ms, items: items.length });
  console.log(`  搜「${s.text}」 ${ms}ms · ${items.length}条 · 证据 ${evidence.length}字 ≈ ${w - b} tokens`);
}
const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : 0);
console.log("\n═══ 2. 预检索证据块的真实开销 ═══");
console.log(JSON.stringify({
  model,
  samples: measured.length,
  evidence_chars_avg: avg(measured.map((m) => m.chars)),
  evidence_tokens_avg: avg(measured.map((m) => m.tokens)),
  evidence_tokens_max: Math.max(...measured.map((m) => m.tokens)),
  base_prompt_tokens_avg: Math.round(baseTokens / measured.length),
  search_latency_ms_avg: avg(measured.map((m) => m.ms)),
  search_latency_ms_max: Math.max(...measured.map((m) => m.ms)),
  search_calls_per_turn: 2,
}, null, 1));

// ── 3. 回答质量：无证据 vs 有证据 ──
const QUALITY_QS = ["GPT-6 出了吗", "DeepSeek 最新版本号是多少", "小米17 现在卖多少钱", "今年高考是哪几天", "Switch2 国行出了没", "茅台今天多少钱一股"];
console.log("\n═══ 3. 回答对比（无证据 vs 预检索证据） ═══");
for (const q of QUALITY_QS) {
  const pq = buildPresearchQuery(q) ?? q;
  const [base, recency] = await Promise.all([searchViaSearchApi(pq, 8), searchViaSearchApi(`${pq} 最新`, 8)]);
  const evidence = formatFreshEvidence(pq, [...(recency ?? []), ...(base ?? [])] as unknown as Array<Record<string, unknown>>, { limit: 8 });
  const [a, b] = await Promise.all([
    client.chat.completions.create({ model, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: q }], max_tokens: 300 }),
    client.chat.completions.create({ model, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: `${evidence}\n\n用户问题：${q}` }], max_tokens: 300 }),
  ]);
  console.log(`\n■ ${q}`);
  console.log(`  无证据 (${a.usage?.prompt_tokens}+${a.usage?.completion_tokens} tok): ${(a.choices[0]?.message?.content ?? "").replace(/\s+/g, " ").slice(0, 220)}`);
  console.log(`  有证据 (${b.usage?.prompt_tokens}+${b.usage?.completion_tokens} tok): ${(b.choices[0]?.message?.content ?? "").replace(/\s+/g, " ").slice(0, 220)}`);
}
