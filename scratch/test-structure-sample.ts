/**
 * 离线验证结构化提示词：读一份 ai-search 原始 Markdown，跑真实模型结构化 + 渲染。
 * 用法：cd server && npx tsx ../scratch/test-structure-sample.ts <md> [actorId]
 */
import fs from "node:fs";
import OpenAI from "openai";
import {
  collectPlanImageNames,
  collectSourceSpots,
  renderStructuredTravelPlan,
  structureAiTravelPlan,
} from "../server/src/skills/travel-planning/travel-ai-plan-structurer.js";

const file = process.argv[2];
const actorId = process.argv[3] || process.env.ACTOR_ID || "offline";
if (!file) throw new Error("usage: test-structure-sample.ts <md> [actorId]");
const envText = fs.readFileSync(new URL("../server/.env.local", import.meta.url), "utf8");
const key = /^OPENAI_API_KEY=(.*)$/m.exec(envText)?.[1]?.trim();
if (!key) throw new Error("server/.env.local 缺 OPENAI_API_KEY");
const llm = {
  client: new OpenAI({ apiKey: key, baseURL: "https://api.deepseek.com/v1" }),
  config: {
    apiKey: key,
    baseURL: "https://api.deepseek.com/v1",
    model: "deepseek-flash",
    source: "byok" as const,
    visionSupported: false,
  },
};
const md = fs.readFileSync(file, "utf8");
console.log("=== SOURCE SPOTS ===");
console.log(collectSourceSpots(md).map((s) => s.name).join(" | "));
console.log("=== IMAGE TARGETS ===");
console.log(collectPlanImageNames(md).join(" | "));
const plan = await structureAiTravelPlan(md, actorId, llm);
if (!plan) {
  console.log("=== STRUCTURE FAILED (fallback) ===");
  process.exit(2);
}
console.log("=== STRUCTURED JSON ===");
console.log(JSON.stringify(plan, null, 2).slice(0, 6000));
const images: Record<string, string> = {};
for (const name of collectPlanImageNames(md)) images[name] = `https://img.example/${encodeURIComponent(name)}.jpg`;
console.log("=== RENDER ===");
console.log(renderStructuredTravelPlan(plan, images));
