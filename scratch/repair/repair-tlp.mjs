// 一次性修复脚本：travel-live-pricing.ts 被误删/串位的区块还原。
// 用 HEAD 的 241..531 行（景点门票注释 + lookupAttractionPrice + 目的地热门景点榜
// + HOTEL_TIER_STARS/searchHotels/lookupHotelPrice）替换当前 251..350 行。
import { readFileSync, writeFileSync } from "node:fs";

const target = "server/src/skills/travel-planning/travel-live-pricing.ts";
const headSrc = readFileSync("scratch/repair/tlp-head.ts", "utf8").split("\n");
const cur = readFileSync(target, "utf8").split("\n");

// 1-based -> 0-based slices
const headBlock = headSrc.slice(241 - 1, 531); // HEAD 241..531
const curStart = 251 - 1;
const curEnd = 349; // exclusive -> removes 251..349

// 校验锚点
const assert = (cond, msg) => {
  if (!cond) throw new Error(msg);
};
assert(
  cur[curStart] === "// ──────────────────────────── 景点门票 ────────────────────────────",
  `当前第 251 行不是景点门票注释: ${cur[curStart]}`,
);
assert(
  cur[curStart + 7] === "export async function lookupAttractionPrice(",
  `当前第 258 行不是 lookupAttractionPrice: ${cur[curStart + 7]}`,
);
assert(
  cur[curEnd] === "// ──────────────────────────── 餐饮人均 ────────────────────────────",
  `当前第 351 行不是餐饮人均注释: ${cur[curEnd]}`,
);
assert(
  headBlock[0] === "// ──────────────────────────── 景点门票 ────────────────────────────",
  `HEAD 241 行不符: ${headBlock[0]}`,
);
assert(
  headBlock[headBlock.length - 1] === "}",
  `HEAD 531 行不是收尾大括号: ${headBlock[headBlock.length - 1]}`,
);
// 确认要补回的关键符号都在块里
for (const sym of [
  "export async function lookupAttractionPrice(",
  "export interface FlyaiHotAttraction {",
  "export async function lookupFlyaiHotAttractions(",
  "async function searchHotels(",
  "export async function lookupHotelPrice(",
  "const HOTEL_TIER_STARS",
]) {
  assert(headBlock.some((l) => l.includes(sym)), `HEAD 块缺少 ${sym}`);
}

const out = [...cur.slice(0, curStart), ...headBlock, "", ...cur.slice(curEnd)];
writeFileSync(target, out.join("\n"), "utf8");
console.log(`已修复：替换 ${curEnd - curStart} 行为 ${headBlock.length + 1} 行`);
