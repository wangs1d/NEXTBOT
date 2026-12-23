/**
 * 主/子 Agent 委派架构优化的确定性微基准（不依赖外部 LLM，100% 可复现）：
 * 直接调用真实 ToolContextFactory / DelegationPlane / compactToolOutputForLlm /
 * wantsMultiStepBrain / slimToolsForModel，量化 P0-1/P0-2/P1-5/P1-6 的硬收益。
 */
import { ToolContextFactory } from "../src/agent/execution/tool-context-factory.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { createDelegationPlane } from "../src/delegation/bootstrap.js";
import { builtinAgentManifests, createDefaultAgentRegistry, PICTURE_MANIFEST } from "../src/agents/registry.js";
import { DELEGATION_MODEL_RESULT_KEY } from "../src/agents/envelope.js";
import { buildIntent } from "../src/delegation/plane.js";
import { computeDedupeKey } from "../src/agents/protocol.js";
import { wantsMultiStepBrain } from "../src/agents/multi-step-brain.js";
import { compactToolOutputForLlm } from "../src/tokenjuice/compactor.js";
import { resolveChatToolPlanForStream } from "../src/external-model/resolve-chat-tools.js";
import { slimToolsForModel } from "../src/tools/tool-search/schema-slimmer.js";

function oldWantsMultiStepBrain(m: any, action: string): boolean {
  if (m.limits.maxToolCalls <= 1) return false;
  if (m.asyncActions?.includes(action)) return true;
  if (m.id === "memory") return false;
  if (m.id === "picture" && action === "metadata") return false;
  if (m.actionTools && Object.keys(m.actionTools).length > 0) return true;
  return false;
}

function briefOf(m: any, action: string): any {
  return {
    jobId: "j",
    agent: m.id,
    manifestVersion: m.version,
    action,
    intent: "测试",
    params: {},
    context: { userUtterance: "测试" },
    constraints: { forbid: [] },
    budget: { wallMs: 10000, toolCalls: m.limits.maxToolCalls, maxToolCalls: m.limits.maxToolCalls, llmCalls: 10 },
    delivery: "data",
    traceId: "t",
  };
}

async function main() {
  const out: Record<string, unknown> = {};

  // 1) P0-2：多步大脑触发面（优化前公式 vs 优化后真实 wantsMultiStepBrain）
  let oldMulti = 0;
  let newMulti = 0;
  let totalActions = 0;
  const perManifest: Record<string, { total: number; oldMulti: number; newMulti: number }> = {};
  for (const m of builtinAgentManifests()) {
    let om = 0, nm = 0;
    for (const action of m.entry.actions) {
      totalActions += 1;
      const b = briefOf(m, action);
      if (oldWantsMultiStepBrain(m, action)) { oldMulti += 1; om += 1; }
      if (wantsMultiStepBrain(m, b)) { newMulti += 1; nm += 1; }
    }
    perManifest[m.id] = { total: m.entry.actions.length, oldMulti: om, newMulti: nm };
  }
  out.multiStepFace = { totalActions, oldMulti, newMulti, perManifest };

  // 2) P0-1 + P1-6：大回执模型信封精简 + 换问法缓存命中（用不同体量的真实委派结果）
  for (const scale of ["small", "medium", "large"] as const) {
    const reg = new ToolRegistry();
    const innerArgs: string[] = [];
    const extraPayload =
      scale === "small"
        ? { histogramBins: Array.from({ length: 8 }, (_, i) => i) }
        : scale === "medium"
          ? { histogramBins: Array.from({ length: 1024 }, (_, i) => (i * 37) % 255), dominantPalette: Array.from({ length: 32 }, (_, i) => ({ hex: `#a1b2${i % 10}${i % 10}`, ratio: i / 32 })) }
          : {
              histogramBins: Array.from({ length: 8192 }, (_, i) => (i * 131) % 4096),
              channels: Array.from({ length: 128 }, (_, i) => ({ name: `ch_${i}`, stats: Array.from({ length: 64 }, (_, j) => j * i) })),
            };
    reg.register("picture", async () => ({ ok: true, result: { ok: true } }));
    const factory = new ToolContextFactory({ toolRegistry: reg, getBrainCenter: () => null });
    const plane = createDelegationPlane({
      registry: createDefaultAgentRegistry(),
      mode: "on",
      enabledAgents: ["picture"],
      invokeTool: async (_t, args) => {
        innerArgs.push(String(args.input ?? ""));
        await new Promise((r) => setTimeout(r, 25)); // 模拟一次真实本地文件读取/解码 25ms
        return { ok: true, result: { ok: true, fileName: "sample.png", format: "png", width: 1920, height: 1080, fileSize: 345678, colorSpace: "sRGB", ...extraPayload } };
      },
    });
    factory.setDelegation(plane);

    // 模拟 tool-loop 实际发给 LLM 的 tool 消息字符（模型信封经压缩器 vs 旧路径原始结果经压缩器）
    const compactor = compactToolOutputForLlm;
    const callsTextLengths: number[] = [];
    const oldCallsTextLengths: number[] = [];
    const wallTimes: number[] = [];
    const userTexts = ["帮我看下这张图的元数据", "这张图尺寸多大顺便看下大小", "再帮我确认下这个图片的格式信息", "这张图的基本参数再报一下", "帮忙查一下这张图片文件有多大"];
    for (let i = 0; i < 5; i += 1) {
      const t0 = performance.now();
      const r = await factory.execute(
        "picture",
        { action: "metadata", input: "C:\\photos\\sample.png" },
        { actorId: "bench-u", sessionId: "sess-micro-" + scale, source: "chat", userText: userTexts[i]! },
      );
      wallTimes.push(Math.round((performance.now() - t0) * 100) / 100);
      const modelObj = (r.result[DELEGATION_MODEL_RESULT_KEY] as Record<string, unknown>) ?? r.result;
      const cNewJson = (await compactor({ toolName: "picture", ok: true, result: modelObj, preferredMaxChars: 8000, stripKeys: [] })).content.length;
      callsTextLengths.push(cNewJson);
      // 优化前模型收到的是完整原始工具结果（不含模型信封键与摘要）
      const oldRawObj = { ...(r.result as any) };
      delete oldRawObj[DELEGATION_MODEL_RESULT_KEY];
      delete oldRawObj.digest;
      delete oldRawObj.facts;
      const cOldActual = await compactor({ toolName: "picture", ok: true, result: oldRawObj, preferredMaxChars: 8000, stripKeys: [] });
      oldCallsTextLengths.push(cOldActual.content.length);
    }

    // 旧 dedupeKey（含 userText 的 intent）下这 5 种问法各自独立的 key 数量
    const oldKeys = new Set(userTexts.map((ut) => computeDedupeKey(PICTURE_MANIFEST.id, buildIntent(PICTURE_MANIFEST, "metadata", { input: "C:\\photos\\sample.png" }, ut), { input: "C:\\photos\\sample.png" })));
    const stats = plane.stats();
    out["envelopeAndCache_" + scale] = {
      rawToolJsonChars: JSON.stringify({ ok: true, fileName: "sample.png", format: "png", width: 1920, height: 1080, fileSize: 345678, colorSpace: "sRGB", ...extraPayload }).length,
      modelVisibleToolMsgCharsPerCall: callsTextLengths,
      oldModelVisibleToolMsgCharsPerCall: oldCallsTextLengths,
      innerToolExecutions: innerArgs.length,
      expectedInnerIfNoCache: 5,
      cacheHits: stats.cacheHits,
      wallTimesMs: wallTimes,
      oldDedupeDistinctKeysFor5Phrasings: oldKeys.size,
    };
  }

  // 3) P1-5 缺参短路：缺 input 调用不建工单、不执行工具、直接给 paramSpec
  {
    const reg = new ToolRegistry();
    let mainToolRan = 0;
    reg.register("picture", async () => { mainToolRan += 1; return { ok: false, error: "缺 input" }; });
    const factory = new ToolContextFactory({ toolRegistry: reg, getBrainCenter: () => null });
    let innerRan = 0;
    const plane = createDelegationPlane({
      registry: createDefaultAgentRegistry(),
      mode: "on",
      enabledAgents: ["picture"],
      invokeTool: async () => { innerRan += 1; return { ok: false, result: { ok: false, error: "缺 input" } }; },
    });
    factory.setDelegation(plane);
    const t0 = performance.now();
    const miss = await factory.execute("picture", { action: "metadata" }, { actorId: "u", sessionId: "s-miss", source: "chat", userText: "看下图片元数据" });
    const elapsed = Math.round((performance.now() - t0) * 100) / 100;
    out.missingParamShortCircuit = {
      elapsedMs: elapsed,
      outerOk: miss.ok,
      needsParams: miss.result.needsParams,
      paramSpec: miss.result.paramSpec,
      mainToolExecutions: mainToolRan,
      innerToolExecutions: innerRan,
      jobsCreated: plane.jobs().all().length,
    };
  }

  // 4) P1-5 主 Agent 常驻 schema 出站字符数
  const plan = resolveChatToolPlanForStream("帮我查一下");
  const slimmed = slimToolsForModel(plan.visibleTools);
  const rawChars = plan.visibleTools.reduce((s, t) => s + JSON.stringify(t).length, 0);
  const slimChars = slimmed.reduce((s, t) => s + JSON.stringify(t).length, 0);
  out.schemaFace = { visibleCount: plan.visibleTools.length, rawChars, slimChars, baselineDocRawChars: 32971, baselineDocSlimChars: 23696 };

  console.log("MICRO_BENCH_JSON_START");
  console.log(JSON.stringify(out, null, 2));
  console.log("MICRO_BENCH_JSON_END");
}

main().catch((e) => { console.error(e); process.exit(1); });
