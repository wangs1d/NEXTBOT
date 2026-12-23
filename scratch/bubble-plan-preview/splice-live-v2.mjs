import { readFileSync, writeFileSync } from "node:fs";

const target = "E:/ws-project/NextBot/server/test/stream-segmenter-live.test.ts";
const fragPath = "E:/ws-project/NextBot/scratch/bubble-plan-preview/live-v2-tests.txt";
const startMarker = 'test("分泡协议（一行 = 一条消息）：chat 段换行即出泡，最后一行由 flushFinal 收口"';
const endMarker = 'test("句级去重保留原文换行：列表项不再被压成「… - xxx」流水"';

const src = readFileSync(target, "utf8");
const a = src.indexOf(startMarker);
const b = src.indexOf(endMarker);
if (a < 0 || b < 0 || b <= a) {
  console.error("marker not found", { a, b });
  process.exit(1);
}
const frag = readFileSync(fragPath, "utf8").replace(/\s+$/u, "\n");
const out = src.slice(0, a) + frag + "\n" + src.slice(b);
writeFileSync(target, out, "utf8");
console.log("spliced; removed chars:", b - a, "inserted chars:", frag.length);