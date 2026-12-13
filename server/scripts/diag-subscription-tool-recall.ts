/**
 * 诊断（临时）：订阅登记的几种说法，在真实语料上会被域预载召回哪些工具。
 * 用法：node --import tsx scripts/diag-subscription-tool-recall.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

await import("../src/config/load-server-env.js");
const sandbox = mkdtempSync(join(tmpdir(), "nb-sub-recall-"));
process.env.NEXTBOT_DATA_DIR = join(sandbox, "data");
process.env.EMAIL_OTP_REQUIRED = "0";

const { createAppServices } = await import("../src/bootstrap/create-app-services.js");
const { getBuiltinAgentChatTools } = await import("../src/external-model/openai-compatible-tool-loop.js");
const { buildLaneCoreTools, dedupeToolsByName, buildDomainPreloadTools } = await import("../src/external-model/lane-tool-sets.js");
const { bm25HitsForQuery, domainVotesForQuery } = await import("../src/tools/tool-search/index.js");

const services = await createAppServices();
const corpus = dedupeToolsByName([...getBuiltinAgentChatTools()]);
const core = buildLaneCoreTools("chat", corpus);
const coreNames = new Set(core.map((t) => (t.type === "function" ? t.function?.name ?? "" : "")));
const nameOf = (t: { type: string; function?: { name?: string } }) => (t.type === "function" ? t.function?.name ?? "" : "");
console.log(`[diag] 语料 ${corpus.length} 个工具，chat 常驻 ${core.length}：${[...coreNames].join(",")}`);
console.log(`[diag] 语料里有 finance.confirm_subscription = ${corpus.some((t) => nameOf(t) === "finance.confirm_subscription")}`);
const registryNames = services.toolRegistry.list();
console.log(`[diag] 注册表 ${registryNames.length} 个：finance.* = ${registryNames.filter((n) => n.startsWith("finance.")).join(",")}`);
if (process.env.DIAG_SHOW_FINANCE_SCHEMA === "1") {
  const { slimToolForModel } = await import("../src/tools/tool-search/schema-slimmer.js");
  const finTool = corpus.find((t) => nameOf(t) === "finance");
  if (finTool) console.log(`[diag-schema] ${JSON.stringify(slimToolForModel(finTool).function, null, 1)}`);
}
for (const t of corpus) {
  if (t.type !== "function" || !/^finance$|wallet|subscri/.test(t.function?.name ?? "")) continue;
  console.log(`[diag] TOOL ${t.function?.name}\n  desc: ${(t.function?.description ?? "").slice(0, 600)}\n  params: ${JSON.stringify(t.function?.parameters).slice(0, 900)}`);
}

const queries = [
  "我有个百度网盘会员，30 块钱一个月，每月 16 号扣款，帮我记到我的订阅里",
  "帮我登记一个订阅：爱奇艺会员，25 一个月，每月 3 号扣",
  "我订了腾讯视频 VIP，每个月 25 块自动续费",
  "记一下我的订阅，网易云音乐黑胶 VIP，15 元一个月",
  "我有哪些订阅",
  "帮我把爱奇艺会员退订了",
];
for (const q of queries) {
  const hits = bm25HitsForQuery(q, corpus, 12);
  const votes = domainVotesForQuery(q, corpus);
  const preload = buildDomainPreloadTools(q, corpus, coreNames).map(nameOf);
  console.log(`\n[diag] ${q}`);
  console.log(`  BM25 top12: ${hits.map((h) => `${h.name}(${h.score.toFixed(3)})`).join(", ")}`);
  console.log(`  域票: ${votes.map((v) => `${v.domain}:${v.votes}`).join(", ")}`);
  console.log(`  预载: ${preload.join(", ") || "(无)"}`);
}
await services.app.close().catch(() => {});
process.exit(0);
