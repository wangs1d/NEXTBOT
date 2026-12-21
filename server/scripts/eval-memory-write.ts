/**
 * 记忆写入回归评估 CLI（第五阶段）。
 *
 * 用法（在 server/ 下）：
 *   npm run eval:memory-write                       # replay，跑固定夹具并写报告
 *   npm run eval:memory-write -- --gate             # 有硬失败则退出码 1（CI 用）
 *   npm run eval:memory-write -- --live             # 调真实统一抽取器（消耗 API）
 *   npm run eval:memory-write -- --live --only=id1,id2  # 只跑指定用例（调参定位用）
 *   npm run eval:memory-write -- --live --dump-raw --raw-out=data/raw.json  # 落模型原始输出
 *   npm run eval:memory-write -- --live --record    # 把真实输出写回夹具
 *   npm run eval:memory-write -- --save-baseline=test/fixtures/memory-write-baseline.json
 *   npm run eval:memory-write -- --baseline=test/fixtures/memory-write-baseline.json --gate
 *
 * 报告默认写 data/eval-memory-write-latest.json；控制台给指标摘要与失败用例。
 * replay 模式不读生产库、不调模型，可以随时跑。
 *
 * 基线（baseline）指提交进仓库的「上一版指标快照」，用 `--save-baseline` 生成，
 * 只留指标不留逐例明细，便于 diff。`npm run eval:memory-write:gate` 就是
 * 「跑固定夹具 + 与仓库基线对比 + 有回退/硬失败即退出码 1」，供 CI 使用。
 */
import { readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { relative, resolve } from "node:path";

import { loadServerEnv } from "../src/config/load-server-env.js";
import { writeTextAtomic } from "../src/storage/atomic-text.js";
import { extractUnified, type UnifiedLlmClient } from "../src/agentic-memory/unified-extractor.js";
import { describeExtractorRevision, resolveExtractorRevision } from "../src/agentic-memory/extractor-revision.js";
import {
  evaluateExtractionCase,
  loadRegressionCases,
  parseRegressionCases,
  runReplayRegression,
  summarizeMemoryRegression,
  type MemoryRegressionCase,
  type MemoryRegressionCaseResult,
  type MemoryRegressionMetrics,
  type MemoryRegressionReport,
} from "../src/memory/evaluation/memory-regression.js";

loadServerEnv();

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((item) => item.startsWith(prefix));
  if (hit) return hit.slice(prefix.length);
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) {
    const next = process.argv[index + 1];
    return next && !next.startsWith("--") ? next : "";
  }
  return undefined;
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`);
}

const fixturesPath = resolve(arg("fixtures") ?? "test/fixtures/memory-write-golden.jsonl");
const outPath = resolve(arg("out") ?? "data/eval-memory-write-latest.json");
const baselinePath = arg("baseline") ? resolve(arg("baseline")!) : null;
const saveBaselinePath = arg("save-baseline") ? resolve(arg("save-baseline")!) : null;
const live = flag("live");
const record = flag("record");
const gate = flag("gate");
const noSave = flag("no-save");
const jsonOnly = flag("json");
/** live 调参诊断：把每条用例的模型原始输出落一份 JSON（id → 原文），便于定位「模型没抽到」还是「闸门拦了」 */
const dumpRaw = flag("dump-raw");
const limit = Number(arg("limit") ?? "0");
const only = new Set((arg("only") ?? "").split(",").map((id) => id.trim()).filter(Boolean));
const actorId = arg("actor") ?? "test-memory-eval";

function selectCases(cases: MemoryRegressionCase[]): MemoryRegressionCase[] {
  let selected = cases;
  if (only.size > 0) selected = selected.filter((item) => only.has(item.id));
  if (Number.isFinite(limit) && limit > 0) selected = selected.slice(0, limit);
  return selected;
}

function pct(value: number | null): string {
  return value == null ? "n/a" : `${(value * 100).toFixed(1)}%`;
}

/** 报告里存工作目录相对的 POSIX 路径，换机器/CI 不产生无意义 diff。 */
function displayPath(path: string): string {
  const rel = relative(process.cwd(), path);
  return (rel.startsWith("..") ? path : rel).replace(/\\/g, "/");
}

function metricLine(metrics: MemoryRegressionMetrics): string {
  return [
    `事实召回 ${pct(metrics.factRecall)}`,
    `事实精确率 ${pct(metrics.factPrecision)}`,
    `错误写入率 ${pct(metrics.wrongWriteRate)}`,
    `重复候选率 ${pct(metrics.duplicateRate)}`,
    `敏感自动提交 ${metrics.sensitiveAutoCommits}`,
    `裁决准确率 ${pct(metrics.decisionAccuracy)}`,
    `画像操作命中 ${pct(metrics.profileOpHitRate)}`,
    `投影命中 ${pct(metrics.projectionHitRate)}`,
    `理解命中 ${pct(metrics.understandingHitRate)}`,
    `跟进命中 ${pct(metrics.followUpHitRate)}`,
    `遗忘命中 ${pct(metrics.forgetHitRate)}`,
  ].join(" | ");
}

/**
 * 与基线报告对比；返回人可读的回退项（空数组 = 没有回退）。
 *
 * `partial` 为 true 表示本次只跑了子集（--only/--limit），此时跳过用例数校验，
 * 其余指标仍按同口径比较。
 */
function compareBaseline(
  report: MemoryRegressionReport,
  baseline: MemoryRegressionReport,
  options: { partial?: boolean } = {},
): string[] {
  const regressions: string[] = [];
  const pairs: Array<{ key: keyof MemoryRegressionMetrics; direction: "higher" | "lower"; tolerance: number; label: string }> = [
    { key: "factRecall", direction: "higher", tolerance: 0.02, label: "事实召回" },
    { key: "factPrecision", direction: "higher", tolerance: 0.02, label: "事实精确率" },
    { key: "decisionAccuracy", direction: "higher", tolerance: 0.02, label: "裁决准确率" },
    { key: "profileOpHitRate", direction: "higher", tolerance: 0.02, label: "画像操作命中" },
    { key: "projectionHitRate", direction: "higher", tolerance: 0.02, label: "投影命中" },
    { key: "understandingHitRate", direction: "higher", tolerance: 0.02, label: "理解命中" },
    { key: "followUpHitRate", direction: "higher", tolerance: 0.02, label: "跟进命中" },
    { key: "forgetHitRate", direction: "higher", tolerance: 0.02, label: "遗忘命中" },
    { key: "wrongWriteRate", direction: "lower", tolerance: 0.01, label: "错误写入率" },
    { key: "duplicateRate", direction: "lower", tolerance: 0.05, label: "重复候选率" },
  ];
  for (const pair of pairs) {
    const before = baseline.metrics[pair.key];
    const after = report.metrics[pair.key];
    if (before == null || after == null) continue;
    const delta = after - before;
    if (pair.direction === "higher" && delta < -pair.tolerance) {
      regressions.push(`${pair.label}从 ${pct(before)} 降到 ${pct(after)}（阈值 -${(pair.tolerance * 100).toFixed(0)}pp）`);
    }
    if (pair.direction === "lower" && delta > pair.tolerance) {
      regressions.push(`${pair.label}从 ${pct(before)} 升到 ${pct(after)}（阈值 +${(pair.tolerance * 100).toFixed(0)}pp）`);
    }
  }
  if (report.metrics.sensitiveAutoCommits > baseline.metrics.sensitiveAutoCommits) {
    regressions.push(`敏感自动提交从 ${baseline.metrics.sensitiveAutoCommits} 升到 ${report.metrics.sensitiveAutoCommits}`);
  }
  if (report.metrics.forbiddenWriteHits > baseline.metrics.forbiddenWriteHits) {
    regressions.push(`禁止写入命中从 ${baseline.metrics.forbiddenWriteHits} 升到 ${report.metrics.forbiddenWriteHits}`);
  }
  // 夹具变少 = 覆盖变窄，即使百分比全绿也可能掩盖回归，必须当回退处理。
  if (!options.partial && baseline.evaluated > 0 && report.evaluated < baseline.evaluated) {
    regressions.push(`评估用例从 ${baseline.evaluated} 降到 ${report.evaluated}（夹具减少会让闸门变松）`);
  }
  return regressions;
}

async function readBaseline(path: string): Promise<MemoryRegressionReport | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as MemoryRegressionReport;
  } catch (err) {
    console.warn(`[eval] 基线报告读取失败：${path}（${err instanceof Error ? err.message : String(err)}）`);
    return null;
  }
}

/** live + record：把真实模型输出写回夹具（保留原文件顺序与 expect）。 */
async function recordOutputs(cases: MemoryRegressionCase[], rawById: Map<string, string>): Promise<void> {
  const text = await readFile(fixturesPath, "utf8");
  const lines = text.split("\n");
  const output: string[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) {
      output.push(line);
      continue;
    }
    let parsed: MemoryRegressionCase;
    try {
      parsed = JSON.parse(trimmed) as MemoryRegressionCase;
    } catch {
      output.push(line);
      continue;
    }
    const raw = rawById.get(parsed.id);
    if (!raw) {
      output.push(JSON.stringify(parsed));
      continue;
    }
    output.push(JSON.stringify({
      ...parsed,
      recorded: { revision: resolveExtractorRevision(), modelOutput: raw, at: new Date().toISOString() },
    }));
  }
  await writeTextAtomic(fixturesPath, output.join("\n"));
  console.log(`[eval] 已把 ${rawById.size} 条真实输出写回夹具：${fixturesPath}`);
}

/**
 * `--live` 用的模型客户端。
 *
 * 不能走 `unifiedLlmClient()`：那条路径依赖 bootstrap 注册的 platform getter，
 * 独立 CLI 里永远是 null（2026-12-19 实测，等于 --live 结构性不可用）。
 * 这里直接按 env 解析平台配置并注入 `extractUnified` 的 client/model，
 * 与生产同一套 `resolvePrimaryLlmClientConfig`（模型/网关一致，只是不注册全局）。
 * 结果：`--live` 只在真的调不通时失败，且失败原因会明确报出来。
 */
async function resolveLiveClient(): Promise<{ client: UnifiedLlmClient; model: string; baseURL: string }> {
  const { resolvePrimaryLlmClientConfig } = await import("../src/external-model/resolve-provider.js");
  const cfg = resolvePrimaryLlmClientConfig();
  if (!cfg?.apiKey) {
    throw new Error(
      "--live 需要可用的平台模型配置（EXTERNAL_MODEL_* 或 OPENAI_* 密钥），当前解析为空；"
      + "请检查 server/.env.local",
    );
  }
  const { default: OpenAI } = await import("openai");
  return {
    client: new OpenAI({ apiKey: cfg.apiKey, baseURL: cfg.baseURL, maxRetries: 1 }) as unknown as UnifiedLlmClient,
    model: cfg.model,
    baseURL: cfg.baseURL,
  };
}

async function runLive(
  cases: MemoryRegressionCase[],
  llm: { client: UnifiedLlmClient; model: string },
): Promise<MemoryRegressionReport> {
  const dumped: Record<string, string> = {};
  const rows: MemoryRegressionCaseResult[] = [];
  const rawById = new Map<string, string>();
  for (const testCase of cases) {
    const startedAt = Date.now();
    let raw = "";
    let extraction = null;
    try {
      extraction = await extractUnified(testCase.text, {
        client: llm.client,
        model: llm.model,
        actorId,
        sourceRef: `memory-eval:${testCase.id}`,
        sourceEventId: `memory-eval:${testCase.id}`,
        // 与生产对齐（ingest.resolveProfileContext）：用户陈述**一律**传画像上下文，
        // 新用户传空串。此前只有带 currentProfile 的用例才传，等于不要求模型产出
        // profileOps，却用金标断言 ops——live 一跑就全挂（2026-12-19 修正）。
        profileContext: { currentProfile: testCase.currentProfile ?? "" },
        onRawOutput: (output) => { raw = output; },
      });
    } catch (err) {
      console.warn(`[eval] ${testCase.id} 抽取失败：${err instanceof Error ? err.message : String(err)}`);
    }
    const latencyMs = Date.now() - startedAt;
    if (raw) { rawById.set(testCase.id, raw); dumped[testCase.id] = raw; }
    const row = evaluateExtractionCase(testCase, extraction, { mode: "live" });
    row.latencyMs = latencyMs;
    rows.push(row);
    const status = row.violations.length === 0 ? "PASS" : "FAIL";
    console.log(`[eval] ${status} ${testCase.id}${row.violations.length ? ` — ${row.violations[0]}` : ""}`);
  }
  if (dumpRaw && Object.keys(dumped).length > 0) {
    const rawPath = resolve(arg("raw-out") ?? "data/eval-memory-write-live-raw.json");
    await writeTextAtomic(rawPath, `${JSON.stringify(dumped, null, 2)}\n`);
    console.log(`[eval] 模型原始输出已写入：${displayPath(rawPath)}`);
  }
  if (record && rawById.size > 0) await recordOutputs(cases, rawById);
  return summarizeMemoryRegression(rows, { mode: "live", fixtures: displayPath(fixturesPath), revision: resolveExtractorRevision() });
}

/**
 * 基线快照：只保留结论与指标，丢掉逐例明细。
 * 目的是让提交进仓库的文件短、diff 可读，且不含本机绝对路径与时间噪声。
 */
function baselineSnapshot(report: MemoryRegressionReport): Record<string, unknown> {
  return {
    ok: report.ok,
    mode: report.mode,
    extractorRevision: report.extractorRevision,
    fixtures: report.fixtures,
    cases: report.cases,
    evaluated: report.evaluated,
    skipped: report.skipped,
    metrics: report.metrics,
    violations: report.violations,
  };
}

async function main(): Promise<void> {
  if (!existsSync(fixturesPath)) throw new Error(`夹具不存在：${fixturesPath}`);
  const allCases = await loadRegressionCases(fixturesPath);
  const cases = selectCases(allCases);
  if (cases.length === 0) throw new Error(`没有可评估用例（fixtures=${fixturesPath}）`);

  console.log(`[eval] 模式 ${live ? "live" : "replay"} · 用例 ${cases.length}/${allCases.length} · ${describeExtractorRevision(resolveExtractorRevision())}`);

  let liveMeta: { model: string; baseURL: string } | null = null;
  const report = live
    ? await (async () => {
        const llm = await resolveLiveClient();
        liveMeta = { model: llm.model, baseURL: llm.baseURL };
        console.log(`[eval] live 模型 ${llm.model} @ ${llm.baseURL}`);
        return runLive(cases, llm);
      })()
    : runReplayRegression(cases, { fixtures: displayPath(fixturesPath), revision: resolveExtractorRevision() });

  const partial = only.size > 0 || (Number.isFinite(limit) && limit > 0);
  let baselineRegressions: string[] = [];
  if (baselinePath) {
    const baseline = await readBaseline(baselinePath);
    if (baseline) baselineRegressions = compareBaseline(report, baseline, { partial });
  }

  const combined = {
    ...report,
    ...(baselinePath ? { baseline: displayPath(baselinePath), baselineRegressions } : {}),
    ...(liveMeta ? { liveModel: liveMeta } : {}),
  };

  if (!noSave) await writeTextAtomic(outPath, `${JSON.stringify(combined, null, 2)}\n`);
  if (jsonOnly) {
    console.log(JSON.stringify(combined, null, 2));
  } else {
    console.log(`[eval] ${metricLine(report.metrics)}`);
    if (baselineRegressions.length > 0) {
      console.log("[eval] 与基线相比的回退：");
      for (const item of baselineRegressions) console.log(`  - ${item}`);
    }
    const failed = report.rows.filter((row) => row.violations.length > 0);
    if (failed.length > 0) {
      console.log(`[eval] 失败用例 ${failed.length}/${report.rows.length}：`);
      for (const row of failed.slice(0, 30)) {
        console.log(`  - ${row.id}: ${row.violations.slice(0, 3).join("；")}`);
      }
    } else {
      console.log("[eval] 全部用例通过");
    }
    console.log(`[eval] 报告：${noSave ? "(未写盘，--no-save)" : outPath}`);
  }

  if (saveBaselinePath) {
    // 只在全量跑通时允许刷新基线：子集跑出来的指标不能当基线，否则闸门会被永久放宽。
    if (partial) throw new Error("--save-baseline 不允许与 --only/--limit 同时使用");
    if (report.violations.length > 0) {
      console.warn(`[eval] 当前存在硬失败，拒绝写入基线（先修好再刷新）：${report.violations.join("；")}`);
    } else {
      await writeTextAtomic(saveBaselinePath, `${JSON.stringify(baselineSnapshot(report), null, 2)}\n`);
      console.log(`[eval] 基线已刷新：${displayPath(saveBaselinePath)}（用例 ${report.evaluated}，${report.extractorRevision}）`);
    }
  }

  const hardFailures = report.violations.length > 0 || baselineRegressions.length > 0;
  if (gate && hardFailures) {
    console.error(`[eval] gate 未通过：${[...report.violations, ...baselineRegressions].join("；")}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(`[eval] 运行失败：${err instanceof Error ? err.stack ?? err.message : String(err)}`);
  process.exitCode = 1;
});