/** 抓一份 ai-search 原文，列出全部链接名（含被判为 POI / 非 POI），用于排查守恒校验缺链接。 */
import { createDefaultFlyAiRunner } from "../server/src/services/booking/quote/flyai-quote-source.js";
import { writeFileSync } from "node:fs";
import { collectSourceSpots, collectPlanImageNames } from "../server/src/skills/travel-planning/travel-ai-plan-structurer.js";

const runner = createDefaultFlyAiRunner();
const q = process.argv[2] ?? "帮我规划去厦门4天3晚的行程，两个人，从兴义出发。";
const out = process.argv[3] ?? "scratch/ai-search-xiamen-raw2.md";
const res = await runner(["ai-search", "--query", q], 90000);
if (!res.ok) {
  console.log("ERR", res.stderr.slice(0, 400));
  process.exit(1);
}
const env = JSON.parse(res.stdout);
const d = env.data ?? env.result;
const md = typeof d === "string" ? d : (d?.markdown ?? d?.content ?? d?.text ?? "");
writeFileSync(out, md, "utf8");
console.log("len", md.length, "→", out);

const all: Array<{ name: string; url: string }> = [];
for (const line of md.split(/\r?\n/)) {
  const re = /\[([^\]\r\n]+)\]\((https?:[^)\r\n]+)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) all.push({ name: m[1]!.trim(), url: m[2]!.trim() });
}
const poi = new Set(collectSourceSpots(md).map((s) => s.url));
const img = new Set(collectPlanImageNames(md));
console.log(`=== 链接总数 ${all.length}，POI ${poi.size}，配图目标 ${img.size} ===`);
for (const l of all) {
  console.log(`${poi.has(l.url) ? "POI " : "----"} ${img.has(l.name) ? "IMG " : "    "} ${l.name}`);
}
