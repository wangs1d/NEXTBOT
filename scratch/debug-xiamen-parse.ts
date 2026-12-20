import fs from "fs";
import {
  parseAiTravelPlan,
  renderAiTravelPlanOwn,
  dayPlanImageTargets,
} from "../server/src/skills/travel-planning/travel-live-pricing.ts";

const raw = fs.readFileSync(
  "E:/ws-project/NextBot/scratch/ai-search-xiamen-raw-2026-12-19.md",
  "utf8",
);
const md = raw
  .replace(/\*\*\[([^\]]+)\]\(([^)]+)\)\*\*/g, "[$1]($2)")
  .replace(/\*\*\*\*/g, "");
const p = parseAiTravelPlan(md);
console.log("title=", p.title);
console.log("dayPlan lines=", p.dayPlan?.length);
console.log(
  "sections=",
  JSON.stringify(
    (p.sections ?? []).map((s) => ({
      title: s.title,
      kind: s.kind,
      items: s.items.map((i) => i.name),
      notes: s.items.map((i) => i.notes?.length ?? 0),
      preamble: s.preamble?.length,
    })),
    null,
    1,
  ),
);
console.log("dayTargets=", JSON.stringify(dayPlanImageTargets(p)));
const images: Record<string, string> = {};
for (const t of dayPlanImageTargets(p)) images[t.name] = `https://example.invalid/${encodeURIComponent(t.name)}.jpg`;
const out = renderAiTravelPlanOwn(p, images);
console.log("--- render len", out.length, "---");
console.log(out);
