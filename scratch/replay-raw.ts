import { readFileSync } from "node:fs";
import { parseAiTravelPlan, renderAiTravelPlanOwn } from "../server/src/skills/travel-planning/travel-live-pricing.js";
const md = readFileSync("scratch/raw-ai-harbin.md", "utf8")
  .replace(/\*\*\[([^\]]+)\]\(([^)]+)\)\*\*/g, "[$1]($2)");
const plan = parseAiTravelPlan(md);
console.log("title=", plan.title);
console.log("sections=", (plan.sections ?? []).map((s) => `${s.kind}:${s.title}(items=${s.items.length},raw=${s.raw?.length ?? 0})`).join(" | "));
console.log("dayPlan=", plan.dayPlan?.length ?? 0, "summary=", Boolean(plan.summary));
const out = renderAiTravelPlanOwn(plan, {});
console.log("=== RENDERED ===");
console.log(out);
