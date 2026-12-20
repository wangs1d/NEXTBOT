/**
 * 探针：看夹具录制输出在 parse → normalize → ground 之后，profileOps 剩下几条、
 * 每条 op 是否带 evidenceQuote（grounding 闸门按证据裁剪）。
 *
 * 用法（在 server/ 下）：npx tsx ../scratch/probe-ops-grounding.ts <夹具路径> [id...]
 */
import { readFileSync } from "node:fs";

import { normalize, parseJsonObject } from "../server/src/agentic-memory/unified-extractor.js";
import { groundUnifiedExtraction } from "../server/src/agentic-memory/claim-grounding.js";
import type { MemoryRegressionCase } from "../server/src/memory/evaluation/memory-regression.js";

const fixtures = process.argv[2];
const ids = process.argv.slice(3);
if (!fixtures) {
  console.error("用法: npx tsx ../scratch/probe-ops-grounding.ts <fixtures.jsonl> [id...]");
  process.exit(1);
}

const cases = readFileSync(fixtures, "utf8")
  .split("\n")
  .filter((line) => line.trim() && !line.startsWith("#"))
  .map((line) => JSON.parse(line) as MemoryRegressionCase);

for (const testCase of cases) {
  if (ids.length > 0 && !ids.includes(testCase.id)) continue;
  const raw = testCase.recorded?.modelOutput;
  if (!raw) {
    console.log(`${testCase.id}: 无录制输出`);
    continue;
  }
  const parsed = parseJsonObject(typeof raw === "string" ? raw : JSON.stringify(raw));
  if (!parsed) {
    console.log(`${testCase.id}: 解析失败`);
    continue;
  }
  const normalized = normalize(parsed);
  const grounded = groundUnifiedExtraction(normalized, testCase.text, {
    sourceEventId: `memory-eval:${testCase.id}`,
    sourceRef: `memory-eval:${testCase.id}`,
  });
  console.log(`\n=== ${testCase.id} ===`);
  console.log(`原始 ops ${normalized.profileOps?.length ?? 0} 条 → 落地 ${grounded.profileOps?.length ?? 0} 条`);
  for (const op of normalized.profileOps ?? []) {
    console.log(`  原始 [${op.op}/${op.section}] ${op.line ?? op.match} | quote=${op.evidenceQuote ? "有" : "无"}`);
  }
  for (const op of grounded.profileOps ?? []) {
    console.log(`  落地 [${op.op}/${op.section}] ${op.line ?? op.match}`);
  }
  if (testCase.expect.profileOps?.length) {
    console.log(`  期望: ${testCase.expect.profileOps.map((op) => `${op.op}${op.lineIncludes ? `「${op.lineIncludes}」` : ""}`).join("；")}`);
  }
}