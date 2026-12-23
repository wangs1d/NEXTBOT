/**
 * 专家路由评测脚本（2026-12-23 P1）。
 * 运行：node --import tsx scripts/eval-expert-routing.ts
 * 输出：docs/expert-routing-eval-2026-12-23.json（含逐条命中与 miss 诊断）
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { evaluateExpertRouting } from "../src/agents/routing-eval.js";

const report = evaluateExpertRouting();
const outPath = resolve(process.cwd(), "../docs/expert-routing-eval-2026-12-23.json");
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(report, null, 2), "utf8");
console.log(
  JSON.stringify(
    {
      corpusSize: report.corpusSize,
      total: report.total,
      top1: `${report.top1Hits}/${report.total} (${(report.top1Rate * 100).toFixed(1)}%)`,
      top3: `${report.top3Hits}/${report.total} (${(report.top3Rate * 100).toFixed(1)}%)`,
      actionValid: `${report.actionValid}/${report.total} (${(report.actionValidRate * 100).toFixed(1)}%)`,
      missCount: report.misses.length,
      misses: report.misses,
      nonTop1: report.cases.filter((c) => !c.top1Hit).map((c) => ({ q: c.query, exp: c.expectedSlot, top: c.top })),
    },
    null,
    2,
  ),
);