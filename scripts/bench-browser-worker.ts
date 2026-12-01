/**
 * 浏览器任务成本基准：优化前（主模型逐步驱动 agent_browser）vs 优化后（browser_task → Worker）。
 *
 * 这不是"跑得快不快"的基准，而是**架构账单**：同一个 12 步浏览器任务，
 * 主模型要发多少次请求、上下文涨到多大、页面快照被重复读几遍。
 *
 * 口径（都取自真实预算常量，不是拍脑袋）：
 *   - 页面快照：ACTION_SNAPSHOT_BUDGET=120 行可交互元素 + 1200 字正文（service / prompt 预算）
 *   - 优化前：每一步都是一次主模型往返，历史里累积所有旧快照（这就是平方级膨胀的来源）
 *   - 优化后：主模型 1 次委派 + 1 次验收；Worker 每步只带「当前观察 + 最近 3 步」，上下文平坦
 *
 * 用法：node --import tsx scripts/bench-browser-worker.ts [--json] [--steps=12]
 */
import { BROWSER_WORKER_SYSTEM_PROMPT, buildWorkerStepPrompt, estimateTokens, parseInteractiveLines } from "../server/src/services/browser-worker/prompt.js";
import type { WorkerObservation, WorkerStep } from "../server/src/services/browser-worker/types.js";

const args = process.argv.slice(2);
const asJson = args.includes("--json");
const stepsArg = args.find((a) => a.startsWith("--steps="));
const STEPS = Math.max(3, Number(stepsArg?.split("=")[1] ?? 12) || 12);

/** 主 Agent 的固定底板（system + 人格 + 记忆 + 工具面），按线上实测常驻面约 3.4k 估。 */
const MAIN_BASE_TOKENS = 3_400;
/** 主 Agent 每次决策/总结的输出（tool_call 或一段话）。 */
const MAIN_OUTPUT_TOKENS = 120;
/** Worker 的结果回执（answer+facts+最近三步，handler 已压到 1600 字符）。 */
const WORKER_RESULT_TOKENS = 900;
/** Worker 专用 system（比主提示短得多）。 */
const WORKER_SYSTEM_TOKENS = estimateTokens(BROWSER_WORKER_SYSTEM_PROMPT);

/** 造一个"像真的"商品列表页：120 个可交互元素 + 1200 字正文。 */
function makePage(step: number): WorkerObservation {
  const rows: string[] = [];
  for (let i = 1; i <= 120; i += 1) {
    const role = i % 7 === 0 ? "textbox" : i % 5 === 0 ? "link" : "button";
    rows.push(`e${i} ${role} "商品${i} ${i % 3 === 0 ? "加入购物车" : "查看详情"}"`);
  }
  const elements = parseInteractiveLines(rows.join("\n"));
  const text = `第 ${step} 步页面正文：`.padEnd(24, "页") + "价格 199 元 库存 有货 发货 次日达 ".repeat(40).slice(0, 1200);
  return {
    url: `https://shop.example.com/search?page=${step}`,
    title: `搜索结果 第 ${step} 页`,
    text,
    elements,
    truncated: true,
    changed: true,
  };
}

const page = makePage(1);

/** 优化前：主模型逐步执行，工具回执 = url + title + 元素表 + hint。 */
function snapshotTokens(obs: WorkerObservation): number {
  const interactive = obs.elements.map((e) => `${e.ref} ${e.role} ${JSON.stringify(e.name)}`).join("\n");
  const payload = {
    ok: true,
    url: obs.url,
    pageState: { url: obs.url, title: obs.title, interactive, text: obs.text },
    hint: "回执已附当前页面可交互元素表（pageState.interactive）：直接从中选 ref 继续下一步，不要单独再调 extract_text。",
  };
  return estimateTokens(JSON.stringify(payload));
}

const SNAPSHOT = snapshotTokens(page);

interface RunModel {
  name: string;
  mainCalls: number;
  mainInputTokens: number;
  mainOutputTokens: number;
  workerCalls: number;
  workerInputTokens: number;
  workerOutputTokens: number;
  peakContextTokens: number;
  /** 主模型上下文里累计重复读入的页面快照 token（平方级膨胀的量化）。 */
  repeatedSnapshotTokens: number;
}

function runBefore(): RunModel {
  let input = 0;
  let peak = 0;
  let repeated = 0;
  let carried = 0; // 历史里累积的快照 + 动作
  for (let step = 0; step < STEPS; step += 1) {
    const thisCall = MAIN_BASE_TOKENS + carried + 40; // 40 = 本轮用户/工具消息头
    input += thisCall;
    peak = Math.max(peak, thisCall);
    repeated += carried;
    carried += SNAPSHOT + MAIN_OUTPUT_TOKENS;
  }
  // 最后一步产出结论（不再带新快照）
  const closing = MAIN_BASE_TOKENS + carried + 40;
  input += closing;
  peak = Math.max(peak, closing);
  return {
    name: "before: 主模型逐步驱动 agent_browser",
    mainCalls: STEPS + 1,
    mainInputTokens: input,
    mainOutputTokens: (STEPS + 1) * MAIN_OUTPUT_TOKENS,
    workerCalls: 0,
    workerInputTokens: 0,
    workerOutputTokens: 0,
    peakContextTokens: peak,
    repeatedSnapshotTokens: repeated,
  };
}

function runAfter(): RunModel {
  // 主模型：1 次委派（给 goal）+ 1 次验收（读结论）
  const dispatch = MAIN_BASE_TOKENS + 60;
  const accept = MAIN_BASE_TOKENS + WORKER_RESULT_TOKENS + 60;
  // Worker：STEPS-1 次决策（最后一次是 finish），每次上下文平坦
  const history: WorkerStep[] = [];
  let workerInput = 0;
  let peak = 0;
  const workerCalls = Math.max(1, STEPS - 1);
  for (let step = 1; step <= workerCalls; step += 1) {
    const prompt = buildWorkerStepPrompt({
      goal: "在商品列表找到 199 元的商品并返回链接与价格",
      step,
      maxSteps: STEPS,
      observation: makePage(step),
      history,
      forbid: [],
      correction: step > 2 ? "页面没有变化：换一个 ref 或先滚动" : undefined,
    });
    const thisCall = WORKER_SYSTEM_TOKENS + estimateTokens(prompt);
    workerInput += thisCall;
    peak = Math.max(peak, thisCall);
    history.push({
      index: step,
      observation: null,
      decision: { action: "click", reason: "找价格", ref: `e${step}` },
      ok: true,
      progressed: true,
      ms: 800,
      inputTokens: 0,
      outputTokens: 0,
    });
  }
  return {
    name: "after: browser_task → Browser Worker",
    mainCalls: 2,
    mainInputTokens: dispatch + accept,
    mainOutputTokens: 2 * MAIN_OUTPUT_TOKENS,
    workerCalls,
    workerInputTokens: workerInput,
    workerOutputTokens: workerCalls * 60,
    peakContextTokens: peak,
    repeatedSnapshotTokens: 0,
  };
}

const before = runBefore();
const after = runAfter();

/** 相对成本：Worker 档（MINI）与主模型档的价差，默认按 0.2 计（可用 --ratio 覆盖）。 */
const ratioArg = args.find((a) => a.startsWith("--ratio="));
const RATIO = Number(ratioArg?.split("=")[1] ?? 0.2) || 0.2;

function weighted(m: RunModel): number {
  return m.mainInputTokens + m.mainOutputTokens + (m.workerInputTokens + m.workerOutputTokens) * RATIO;
}

const pct = (from: number, to: number): string => {
  if (from === 0) return "—";
  const delta = ((to - from) / from) * 100;
  const sign = delta > 0 ? "+" : "";
  return `${sign}${delta.toFixed(1)}%`;
};
const fmt = (n: number): string => Math.round(n).toLocaleString("en-US");

const rows: Array<[string, string, string, string]> = [
  ["主模型请求次数", fmt(before.mainCalls), fmt(after.mainCalls), pct(before.mainCalls, after.mainCalls)],
  ["主模型输入 token", fmt(before.mainInputTokens), fmt(after.mainInputTokens), pct(before.mainInputTokens, after.mainInputTokens)],
  ["主模型峰值上下文 token", fmt(before.peakContextTokens), fmt(after.peakContextTokens), pct(before.peakContextTokens, after.peakContextTokens)],
  ["主上下文里重复读入的页面快照", fmt(before.repeatedSnapshotTokens), "0", "−100%"],
  ["Worker 请求次数（便宜档）", "0", fmt(after.workerCalls), "新增"],
  ["加权总成本（Worker=主模型×" + RATIO + "）", fmt(weighted(before)), fmt(weighted(after)), pct(weighted(before), weighted(after))],
];

if (asJson) {
  console.log(JSON.stringify({ steps: STEPS, snapshotTokens: SNAPSHOT, workerSystemTokens: WORKER_SYSTEM_TOKENS, before, after, ratio: RATIO, weightedBefore: weighted(before), weightedAfter: weighted(after) }, null, 2));
} else {
  console.log(`浏览器任务成本基准 · ${STEPS} 步 · 每步页面快照 ≈ ${fmt(SNAPSHOT)} token · Worker system ≈ ${fmt(WORKER_SYSTEM_TOKENS)} token\n`);
  const width = [26, 12, 12, 10];
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(width[i])).join(" ");
  console.log(line(["指标", "优化前", "优化后", "变化"]));
  console.log(line(["-".repeat(24), "-".repeat(10), "-".repeat(10), "-".repeat(8)]));
  for (const r of rows) console.log(line(r));
  console.log("\n注：优化前每步把旧快照重新读一遍（平方级），优化后 Worker 每次只带当前观察 + 最近 3 步。");
}
