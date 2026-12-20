import { createDefaultFlyAiRunner } from "../server/src/services/booking/quote/flyai-quote-source.js";
import { writeFileSync } from "node:fs";
const runner = createDefaultFlyAiRunner();
const q = process.argv[2] ?? "帮我规划去哈尔滨玩一个星期，从上海出发，想看冰雪、玩雪、泡温泉。";
const res = await runner(["ai-search", "--query", q], 60000);
if (!res.ok) { console.log("ERR", res.stderr.slice(0, 300)); process.exit(1); }
const env = JSON.parse(res.stdout);
const d = env.data ?? env.result;
const md = typeof d === "string" ? d : (d?.markdown ?? d?.content ?? d?.text ?? "");
writeFileSync("scratch/raw-ai-harbin.md", md, "utf8");
console.log("len", md.length);
console.log("=== HEADINGS ===");
for (const line of md.split(/\r?\n/)) if (/^#{1,6}\s/.test(line.trim())) console.log(line.trim());
