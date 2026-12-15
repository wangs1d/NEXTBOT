/**
 * 临时诊断 2：真实技能语料下，「我这里到重庆有多远」的可召回性与可见集。
 */
import "dotenv/config";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.NEXTBOT_DATA_DIR = process.env.NEXTBOT_DATA_DIR || join(tmpdir(), "pa-diag-route-2");
process.env.AGENT_TOOL_SEARCH_EMBEDDING = "off";

async function main(): Promise<void> {
  const { getBuiltinAgentChatTools } = await import(
    "../server/src/external-model/openai-compatible-tool-loop.js"
  );
  const { buildDomainPreloadTools, buildResidentTools, dedupeToolsByName } = await import(
    "../server/src/external-model/tool-exposure-sets.js"
  );
  const { topToolMatchesForQuery, domainVotesForQuery, bm25HitsForQuery, prepareToolsWithToolSearch } =
    await import("../server/src/tools/tool-search/index.js");
  const { skillManifestToChatTool } = await import("../server/src/skills/skill-openai-bridge.js");
  const { createTravelPlanningBuiltinSkills } = await import(
    "../server/src/skills/travel-planning/travel-planning-skills.js"
  );
  const { createTravelCommuteBuiltinSkills } = await import(
    "../server/src/skills/travel-planning/travel-commute-skills.js"
  );

  const nameOf = (t: any): string => (t?.type === "function" ? t.function?.name ?? "" : "");

  const travelSkills = createTravelPlanningBuiltinSkills({ travelPlanningService: {} } as any);
  const commuteSkills = createTravelCommuteBuiltinSkills({
    travelPlanningService: {} as any,
    weatherService: {} as any,
  });

  const merged = dedupeToolsByName([
    ...getBuiltinAgentChatTools(),
    ...travelSkills.map((s: any) => skillManifestToChatTool(s.metadata)),
    ...commuteSkills.map((s: any) => skillManifestToChatTool(s.metadata)),
  ]);
  console.log("corpus size:", merged.length);
  console.log("has travel.compute-route:", merged.some((t: any) => nameOf(t) === "travel.compute-route"));

  const resident = buildResidentTools(merged);
  const residentNames = new Set(resident.map(nameOf).filter(Boolean));
  console.log("resident:", [...residentNames].join(", "));

  const prepared = prepareToolsWithToolSearch(
    merged.filter((t: any) => residentNames.has(nameOf(t))),
    merged,
  );
  console.log("deferred catalog size:", prepared.deferredToolCount);

  const QUERIES = [
    "我这里到重庆有多远啊？",
    "我这里到重庆有多远",
    "从兴义到重庆多远",
    "我这到重庆要多久",
    "重庆离我多远",
  ];

  for (const q of QUERIES) {
    console.log("\n=== " + q + " ===");
    const preload = buildDomainPreloadTools(q, merged, residentNames);
    const preloadNames = preload.map(nameOf);
    console.log("preload:", preloadNames.join(", ") || "(空)");
    console.log("  compute-route preloaded?", preloadNames.includes("travel.compute-route"));
    const top = bm25HitsForQuery(q, merged, 6).map((h: any) => `${h.name}:${h.score.toFixed(2)}`);
    console.log("bm25:", top.join(" | ") || "(无命中)");
    const votes = domainVotesForQuery(q, merged).slice(0, 5).map((v: any) => `${v.domain}:${v.votes}`);
    console.log("votes:", votes.join(" | ") || "(无)");
    const pt = topToolMatchesForQuery(q, merged, 4, residentNames as Set<string>).map((m: any) => m.name);
    console.log("point top4:", pt.join(", ") || "(无)");
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
