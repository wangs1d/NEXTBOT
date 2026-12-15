/**
 * 临时诊断：「我这里到重庆有多远」这类问句，本轮可见集里到底有没有
 * travel.compute-route（路线距离工具），还是只剩 web_search。
 */
import "dotenv/config";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PA_DATA_DIR = process.env.PA_DATA_DIR || join(tmpdir(), "pa-diag-route-recall");
process.env.AGENT_TOOL_SEARCH_ENABLED = "on";
process.env.AGENT_TOOL_SEARCH_EMBEDDING = "off";

async function main(): Promise<void> {
  const { getBuiltinAgentChatTools } = await import(
    "../server/src/external-model/openai-compatible-tool-loop.js"
  );
  const { buildResidentTools, buildDomainPreloadTools, RESIDENT_TOOL_NAMES } = await import(
    "../server/src/external-model/tool-exposure-sets.js"
  );
  const { topToolMatchesForQuery, domainVotesForQuery, bm25HitsForQuery } = await import(
    "../server/src/tools/tool-search/index.js"
  );

  const all = getBuiltinAgentChatTools();
  console.log("registry tool count:", all.length);

  const QUERIES = [
    "我这里到重庆有多远",
    "从兴义到重庆多远",
    "我这到重庆要多久",
    "到重庆开车多久",
    "重庆离我多远",
  ];

  for (const q of QUERIES) {
    console.log("\n=== " + q + " ===");
    const resident = buildResidentTools(all);
    const residentNames = new Set(
      resident.map((t: any) => (t.type === "function" ? t.function?.name : "")),
    );
    const preload = buildDomainPreloadTools(q, all, residentNames as Set<string>);
    const preloadNames = preload.map((t: any) => t.function?.name);

    const visible = [...residentNames, ...preloadNames];
    console.log("resident:", [...residentNames].join(", "));
    console.log("preload :", preloadNames.join(", "));
    console.log(">>> travel.compute-route visible? ", visible.includes("travel.compute-route"));
    console.log(">>> web_search visible?        ", visible.includes("web_search"));

    const top = bm25HitsForQuery(q, all, 8).map((h: any) => `${h.name}:${h.score.toFixed(2)}`);
    console.log("bm25 top8:", top.join(" | "));
    const votes = domainVotesForQuery(q, all).slice(0, 5).map((v: any) => `${v.domain}:${v.votes}`);
    console.log("domain votes:", votes.join(" | "));
    const pt = topToolMatchesForQuery(q, all, 4, residentNames as Set<string>).map((m: any) => m.name);
    console.log("point signal top4:", pt.join(", "));
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
