/**
 * 诊断：出行口语问句在常驻面 + BM25 意图下的落点。
 * 关注「我这里到重庆有多远」「导航去解放碑」这类话是否指向 travel / travel.navigate。
 */
import {
  setCapabilityModuleDeps,
  getBuiltinAgentChatTools,
} from "../server/src/external-model/openai-compatible-tool-loop.js";
import { buildResidentTools } from "../server/src/external-model/tool-exposure-sets.js";
import { bm25HitsForQuery, topToolMatchesForQuery } from "../server/src/tools/tool-search/index.js";

const QUERIES = [
  "我这里到重庆有多远啊？",
  "导航去解放碑",
  "从兴义开车去重庆要多久",
  "帮我规划一下去成都玩五天",
  "大理有什么好玩的景点",
  "明天早上八点的飞机几点出门",
  "帮我看看高铁票",
];

async function main() {
  const stub = {} as never;
  setCapabilityModuleDeps({
    financeDeepService: stub,
    subscriptionAuditService: stub,
    billManagementService: stub,
    codeSandboxService: stub,
    shoppingOrderService: stub,
    shoppingCompareService: stub,
    agentBrowserService: stub,
    sharedBrowserCoordinator: stub,
    bookingService: stub,
    pictureKits: stub,
    mcpClientService: stub,
  } as never);
  const builtin = getBuiltinAgentChatTools();
  const resident = buildResidentTools(builtin);
  const residentNames = new Set(
    resident.map((t) => (t.type === "function" ? t.function?.name ?? "" : "")),
  );
  console.log("resident:", [...residentNames].join(","), "\n");

  for (const q of QUERIES) {
    const hits = bm25HitsForQuery(q, builtin, 6).slice(0, 5).map((h) => `${h.name}:${h.score.toFixed(1)}`);
    const top = topToolMatchesForQuery(q, builtin, 5).map((m) => `${m.name}:${m.score.toFixed(1)}`);
    const residentHit = topToolMatchesForQuery(q, builtin, 8).filter((m) => residentNames.has(m.name)).map((m) => m.name);
    console.log(`Q: ${q}`);
    console.log(`   bm25 top5: ${hits.join(", ") || "(none)"}`);
    console.log(`   top5: ${top.join(", ")}`);
    console.log(`   其中已在常驻面: ${residentHit.join(", ") || "(none)"}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
