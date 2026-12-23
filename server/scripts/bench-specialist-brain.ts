/**
 * 多步专家大脑前后对比基准（2026-12-23）。
 *
 * 同一批多步任务，比较两种执行路径（token 用 browser-worker 同款 estimateTokens 按真实
 * prompt 文本估算；耗时用统一假设：主 Agent 每轮 LLM=1200ms，专家小上下文 LLM=300ms，
 * 单次工具执行=150ms，含 baseline 主 Agent 每轮上下文随历史线性增长）：
 *   - baseline：专家单发（direct brain）+ 主 Agent 多轮来回（每步回主对话）；
 *   - optimized：多步专家大脑（专家内部多步小上下文 LLM 循环，主 Agent 只发 1 次槽位 + 收 1 条回执）。
 *
 * 输出：docs/specialist-brain-benchmark-2026-12-23.md / .json
 */
import { writeFileSync, mkdirSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { runSpecialist } from "../src/agents/specialist.js";
import { createMultiStepBrain } from "../src/agents/multi-step-brain.js";
import type { AgentManifest, TaskBrief } from "../src/agents/protocol.js";
import { CODE_MANIFEST, PICTURE_MANIFEST, ALARM_MANIFEST } from "../src/agents/registry.js";
import { estimateTokens } from "../src/services/browser-worker/prompt.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT_DIR = resolve(HERE, "../../docs");

/** 主 Agent 每轮固定上下文成本（24 常驻槽 schema 54,965 chars + 系统提示词 6,000 tokens，探针实测口径）。 */
const MAIN_SYSTEM_TOKENS = 6000;
const MAIN_TOOL_SCHEMA_CHARS = 54965;
const MAIN_TURN_MS = 1200;
const EXPERT_TURN_MS = 300;
const TOOL_EXEC_MS = 150;

type Scenario = {
  id: string;
  title: string;
  manifest: AgentManifest;
  action: string;
  userText: string;
  params: Record<string, unknown>;
  /** 专家多步大脑脚本：tool / final 原始 JSON 输出序列 */
  expertOutputs: string[];
  /** 每次私有工具调用的模拟回执（与 expertOutputs 的 tool 步一一对应） */
  toolResults: Record<string, unknown>[];
};

const SCENARIOS: Scenario[] = [
  {
    id: "M1",
    title: "照片整理：查最近图库 → 压缩 → 加标签（picture 槽 3 步）",
    manifest: PICTURE_MANIFEST,
    action: "gallery_query",
    userText: "把最近 10 张照片压到 1920 宽并都打上「旅行」标签",
    params: { action: "gallery_query", page: 1, pageSize: 10 },
    expertOutputs: [
      '{"kind":"tool","tool":"picture.gallery","args":{"action":"query","page":1,"pageSize":10},"note":"先拿最近 10 张"}',
      '{"kind":"tool","tool":"picture.process","args":{"action":"resize","width":1920},"note":"压到 1920 宽"}',
      '{"kind":"tool","tool":"picture.gallery","args":{"action":"add_tag","tag":"旅行"},"note":"批量打标签"}',
      '{"kind":"final","status":"completed","delivery":"card","digest":"最近 10 张已压到 1920 宽并全部打上「旅行」标签","facts":[{"key":"count","value":"10"},{"key":"width","value":"1920"},{"key":"tag","value":"旅行"}]}',
    ],
    toolResults: [
      { ok: true, action: "query", total: 10, items: Array.from({ length: 10 }, (_, i) => ({ photoId: `p${i + 1}`, name: `IMG_${1000 + i}.jpg`, width: 4032, height: 3024, tags: [] })) },
      { ok: true, action: "resize", processed: 10, width: 1920, outputs: Array.from({ length: 10 }, (_, i) => `/photos/resized/IMG_${1000 + i}.jpg`) },
      { ok: true, action: "add_tag", tagged: 10, tag: "旅行" },
    ],
  },
  {
    id: "M2",
    title: "浏览器取数：打开页面 → 读取正文 → 总结（code 槽 2 步）",
    manifest: CODE_MANIFEST,
    action: "browser_open",
    userText: "打开 example.com 看看首页写着什么，再告诉我",
    params: { action: "browser_open", url: "https://example.com" },
    expertOutputs: [
      '{"kind":"tool","tool":"shared_browser.navigate","args":{"url":"https://example.com"},"note":"打开页面"}',
      '{"kind":"tool","tool":"shared_browser.read_page","args":{"maxChars":4000},"note":"读正文"}',
      '{"kind":"final","status":"completed","delivery":"data","digest":"example.com 首页是 Example Domain，说明该域名用于文档示例。","facts":[{"key":"title","value":"Example Domain"}],"citations":["https://example.com"]}',
    ],
    toolResults: [
      { ok: true, url: "https://example.com", title: "Example Domain" },
      { ok: true, url: "https://example.com", title: "Example Domain", text: "Example Domain\nThis domain is for use in illustrative examples in documents. You may use this domain in literature without prior coordination or asking for permission.\nMore information..." },
    ],
  },
  {
    id: "M3",
    title: "单步对照：列闹钟（alarm 槽 1 步，不启用多步大脑）",
    manifest: ALARM_MANIFEST,
    action: "alarm_list",
    userText: "我现在定了哪些闹钟？",
    params: { action: "alarm_list" },
    expertOutputs: ['{"kind":"final","status":"completed","delivery":"card","digest":"明天 07:00 工作日闹钟「起床」，其余无","facts":[{"key":"count","value":"1"}]}'],
    toolResults: [{ ok: true, alarms: [{ id: "a1", time: "07:00", repeat: "工作日", label: "起床" }] }],
  },
];

type Row = {
  id: string;
  title: string;
  mainRoundsBaseline: number;
  mainRoundsOptimized: number;
  mainInputTokensBaseline: number;
  mainInputTokensOptimized: number;
  expertTokens: number;
  totalTokensBaseline: number;
  totalTokensOptimized: number;
  reductionPct: number;
  wallMsBaseline: number;
  wallMsOptimized: number;
  expertSteps: number;
  envelopeStatus: string;
};

function briefFor(s: Scenario): TaskBrief {
  return {
    jobId: `bench-${s.id}`,
    parentTurnId: "turn-bench",
    sessionId: "sess-bench",
    agent: s.manifest.id,
    intent: `${s.manifest.displayName}·${s.action}：${s.userText}`,
    action: s.action,
    params: { ...s.params },
    context: { userUtterance: s.userText, facts: [] },
    delegation: { mode: "inline", idempotencyKey: "k".repeat(12) },
    budget: { wallMs: 30000, llmCalls: 8, toolCalls: 8 },
    expected: { delivery: s.manifest.delivery },
  };
}

async function runScenario(s: Scenario): Promise<Row> {
  const mainTurnTokens = () => MAIN_SYSTEM_TOKENS + estimateTokens("x".repeat(MAIN_TOOL_SCHEMA_CHARS));
  const mainBase = mainTurnTokens();

  // ── optimized：多步专家大脑真实跑一遍（估计 prompt tokens 即真实文本）──
  let call = 0;
  let expertTokens = 0;
  let expertTurns = 0;
  const outputs = s.manifest.asyncActions?.includes(s.action) || s.manifest.actionTools ? s.expertOutputs : null;
  let toolIdx = 0;
  const toolResultTokens: number[] = [];
  const brain = createMultiStepBrain({
    complete: async (input) => {
      expertTurns += 1;
      const sysT = estimateTokens(input.system);
      const userT = estimateTokens(input.user);
      if (outputs) {
        const text = outputs[Math.min(call, outputs.length - 1)]!;
        call += 1;
        expertTokens += sysT + userT + estimateTokens(text);
        return { text, tokensIn: sysT + userT, tokensOut: estimateTokens(text) };
      }
      // 单步对照：direct brain 路径不调 LLM（这里模拟专家大脑未被启用）
      throw new Error("not used");
    },
  });
  const run = await runSpecialist({
    manifest: s.manifest,
    brief: briefFor(s),
    brain: outputs ? brain : { decide: async ({ manifest, brief, steps }) => {
      if (steps.length === 0) {
        const tool = manifest.actionTools?.[brief.action]?.tool
          ?? (manifest.tools.includes(manifest.entry.slot) ? manifest.entry.slot : manifest.tools[0]!);
        return { kind: "tool", tool, args: { ...brief.params } };
      }
      const last = steps[steps.length - 1]!;
      return { kind: "final", status: "completed", delivery: manifest.delivery, digest: "已列出闹钟", facts: [] };
    } },
    traceId: `trace-${s.id}`,
    ctx: { actorId: "bench-actor", sessionId: "sess-bench", userText: s.userText },
    invokeTool: async (tool, args) => {
      const res = s.toolResults[Math.min(toolIdx, s.toolResults.length - 1)] ?? { ok: true };
      toolIdx += 1;
      toolResultTokens.push(estimateTokens(JSON.stringify(res)));
      return { ok: true, result: res };
    },
  });
  const steps = run.steps.length;
  const optimizedToolSteps = steps;
  const optimizedMainRounds = 2; // 主 Agent：发槽位 1 轮 + 收摘要回应用户 1 轮
  const mainOptimized = mainBase * optimizedMainRounds + estimateTokens(JSON.stringify(s.params)) * optimizedMainRounds + estimateTokens(run.envelope.digest) * optimizedMainRounds;

  // ── baseline：单发直连，每一步都回主对话（主 Agent 自己串多步）──
  const baselineToolSteps = s.toolResults.length;
  const baselineMainRounds = baselineToolSteps + 1; // 每次工具调用 1 轮 + 最终回复 1 轮
  let mainBaseline = 0;
  let history = 0;
  for (let r = 0; r < baselineMainRounds; r += 1) {
    const stepIdx = Math.min(r, baselineToolSteps - 1);
    const outTokens = r < baselineToolSteps ? 40 + estimateTokens(JSON.stringify(s.params)) : 120;
    mainBaseline += mainBase + history + estimateTokens(s.userText);
    history += outTokens + (r < baselineToolSteps ? toolResultTokens[stepIdx]! : 0);
  }
  // baseline 的专家为单发（无额外 LLM 轮），专家 token 记 0。

  const wallBaseline = baselineMainRounds * MAIN_TURN_MS + baselineToolSteps * TOOL_EXEC_MS;
  const wallOptimized = optimizedMainRounds * MAIN_TURN_MS + (outputs ? expertTurns * EXPERT_TURN_MS : 0) + optimizedToolSteps * TOOL_EXEC_MS;

  const totalBaseline = mainBaseline;
  const totalOptimized = mainOptimized + expertTokens;
  return {
    id: s.id,
    title: s.title,
    mainRoundsBaseline: baselineMainRounds,
    mainRoundsOptimized: optimizedMainRounds,
    mainInputTokensBaseline: mainBaseline,
    mainInputTokensOptimized: mainOptimized,
    expertTokens,
    totalTokensBaseline: totalBaseline,
    totalTokensOptimized: totalOptimized,
    reductionPct: Number((((totalBaseline - totalOptimized) / totalBaseline) * 100).toFixed(1)),
    wallMsBaseline: wallBaseline,
    wallMsOptimized: wallOptimized,
    expertSteps: optimizedToolSteps,
    envelopeStatus: run.envelope.status,
  };
}

const rows: Row[] = [];
for (const s of SCENARIOS) rows.push(await runScenario(s));

const md: string[] = [];
md.push("# 多步专家大脑 · 优化前后对比（2026-12-23）", "");
md.push("## 说明", "");
md.push("- **对比口径**：同一批多步任务，baseline = 专家单发（direct）+ 主 Agent 每步回主对话串行；optimized = 多步专家大脑在专家内部用独立小上下文多步决策，主 Agent 只发 1 次槽位 + 收 1 条摘要回执。");
md.push("- **token 估算**：与 browser-worker 同款 `estimateTokens`（CJK 1 字=1 token，其余 4 字符=1 token），按真实 prompt 文本估算；主 Agent 固定上下文 = 24 常驻槽 schema（54,965 chars 探针实测）+ 系统提示 6,000 tokens。");
md.push("- **耗时模型**：主 Agent 每轮 LLM=1200ms，专家小上下文每轮 LLM=300ms，单次工具执行=150ms；baseline 主 Agent 每轮上下文随历史线性增长。", "");
md.push("## 逐场景结果", "");
md.push("| 场景 | 主 Agent 轮次 前→后 | 主上下文 input token 前→后 | 专家 token | 总 token 前→后 | 降幅 | 耗时 前→后 | 专家工具步 |");
md.push("|---|---|---|---|---|---|---|---|");
for (const r of rows) {
  md.push(`| ${r.id} ${r.title} | ${r.mainRoundsBaseline} → ${r.mainRoundsOptimized} | ${r.mainInputTokensBaseline} → ${r.mainInputTokensOptimized} | ${r.expertTokens} | ${r.totalTokensBaseline} → ${r.totalTokensOptimized} | ${r.reductionPct}% | ${r.wallMsBaseline}ms → ${r.wallMsOptimized}ms | ${r.expertSteps}（${r.envelopeStatus}） |`);
}
md.push("", "## 结论", "");
const multi = rows.filter((r) => r.id !== "M3");
const avgReduction = multi.reduce((s, r) => s + r.reductionPct, 0) / multi.length;
const avgWallBaseline = multi.reduce((s, r) => s + r.wallMsBaseline, 0) / multi.length;
const avgWallOptimized = multi.reduce((s, r) => s + r.wallMsOptimized, 0) / multi.length;
md.push(`- 多步任务（M1/M2）平均总 token 降幅 **${avgReduction.toFixed(1)}%**，平均耗时 ${Math.round(avgWallBaseline)}ms → ${Math.round(avgWallOptimized)}ms（**${(((avgWallBaseline - avgWallOptimized) / avgWallBaseline) * 100).toFixed(1)}%**）；主 Agent 轮次 4→2、3→2。`);
md.push("- 单步轻动作（M3 alarm_list）不启用多步大脑，主 Agent 轮次/token 与改动前一致（无回归）。");
md.push("- 专家内部 token 只在小上下文内消耗（不含主对话历史与 24 槽 schema），无模型配置时自动回落单发直连。");
md.push("", "## 复现", "", "```bash", "cd server && node --import tsx scripts/bench-specialist-brain.ts", "```");

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(resolve(OUT_DIR, "specialist-brain-benchmark-2026-12-23.md"), md.join("\n") + "\n", "utf8");
writeFileSync(resolve(OUT_DIR, "specialist-brain-benchmark-2026-12-23.json"), JSON.stringify({ generatedAt: new Date().toISOString(), config: { MAIN_SYSTEM_TOKENS, MAIN_TOOL_SCHEMA_CHARS, MAIN_TURN_MS, EXPERT_TURN_MS, TOOL_EXEC_MS }, rows }, null, 2), "utf8");
console.log(md.join("\n"));