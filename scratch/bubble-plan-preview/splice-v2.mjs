import { readFileSync, writeFileSync } from "node:fs";

const target = "E:/ws-project/NextBot/server/src/agent/stream-segmenter.ts";
const fragPath = "E:/ws-project/NextBot/scratch/bubble-plan-preview/seg-v2-frag.txt";
const startMarker = "  /** 气泡拆分模式：chat 段按切泡粒度逐泡分发（串行、泡间停顿）。";
const endMarker = "  /** 按信息块逐块分发：每个完整语义块单独作为一段，串行、带块间停顿。";

const src = readFileSync(target, "utf8");
const a = src.indexOf(startMarker);
const b = src.indexOf(endMarker);
if (a < 0 || b < 0 || b <= a) {
  console.error("marker not found", { a, b });
  process.exit(1);
}
let frag = readFileSync(fragPath, "utf8").replace(/\s+$/u, "\n");
if (!frag.startsWith("  ")) frag = frag.replace(/^(\/\*\*)/u, "  $1");
const out = src.slice(0, a) + frag + "\n" + src.slice(b);
writeFileSync(target, out, "utf8");
console.log("spliced; removed chars:", b - a, "inserted chars:", frag.length);