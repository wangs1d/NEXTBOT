import { lookupAiTravelAdvice } from "../server/src/skills/travel-planning/travel-live-pricing.js";

const q = process.argv[2] ?? "去哈尔滨玩一个星期，从上海出发，想看冰雪、玩雪、泡温泉，行程7天";
const t0 = Date.now();
const plan = await lookupAiTravelAdvice(q);
console.log(`elapsed=${Date.now() - t0}ms ownRender=${plan?.ownRender} len=${plan?.markdown?.length}`);
if (plan) {
  console.log("sections=", (plan.sections ?? []).map((s) => `${s.kind}:${s.title}(${s.items.length})`).join(" | "));
  console.log("dayPlanLines=", plan.dayPlan?.length ?? 0, "summary=", Boolean(plan.summary));
  console.log("blurbs=", [...plan.attractions, ...plan.hotels].map((p) => `${p.name}=${p.blurb ?? ""}`).join(" / "));
  console.log("=== MARKDOWN ===");
  console.log(plan.markdown);
}
