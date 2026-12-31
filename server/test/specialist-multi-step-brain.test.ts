/**
 * 多步专家大脑测试（2026-12-23）：解析 / 协议重试 / 隔离栅栏 / 韧性回落 / 启用判定。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  createMultiStepBrain,
  createResilientBrain,
  extractJsonObject,
  parseSpecialistDecision,
  wantsMultiStepBrain,
  type SpecialistCompletionInput,
} from "../src/agents/multi-step-brain.js";
import {
  createDirectBrain,
  createScriptedBrain,
  runSpecialist,
  type SpecialistStep,
} from "../src/agents/specialist.js";
import type { AgentManifest, TaskBrief } from "../src/agents/protocol.js";
import { ALARM_MANIFEST, CODE_MANIFEST, PICTURE_MANIFEST, TRAVEL_MANIFEST } from "../src/agents/registry.js";

function briefFor(manifest: AgentManifest, overrides: Partial<TaskBrief> = {}): TaskBrief {
  const action = overrides.action ?? manifest.entry.actions[0]!;
  return {
    jobId: "job-multi-1",
    parentTurnId: "turn-1",
    sessionId: "sess-1",
    agent: manifest.id,
    intent: `${manifest.displayName}·${action}：用户要看最近照片`,
    action,
    params: { action },
    context: { userUtterance: "帮我把最近的照片整理一下", facts: [] },
    delegation: { mode: "inline", idempotencyKey: "k".repeat(12) },
    budget: { wallMs: 5000, llmCalls: 6, toolCalls: 6 },
    expected: { delivery: manifest.delivery },
    ...overrides,
  };
}

test("extractJsonObject：容忍代码围栏与前后噪声，取第一个平衡对象", () => {
  assert.equal(extractJsonObject('```json\n{"kind":"final","digest":"ok"}\n```'), '{"kind":"final","digest":"ok"}');
  assert.equal(extractJsonObject('先说明\n{"kind":"tool","args":{"s":"含 } 的字符串"}} 尾巴'), '{"kind":"tool","args":{"s":"含 } 的字符串"}}');
  assert.equal(extractJsonObject("没有 JSON"), null);
});

test("parseSpecialistDecision：tool 白名单校验 / final 字段裁剪 / needs_input", () => {
  const okTool = parseSpecialistDecision('{"kind":"tool","tool":"picture.gallery","args":{"action":"query"},"note":"查图库"}', PICTURE_MANIFEST, 800);
  assert.equal(okTool.ok, true);
  if (okTool.ok) {
    assert.equal(okTool.decision.kind, "tool");
    if (okTool.decision.kind === "tool") {
      assert.equal(okTool.decision.tool, "picture.gallery");
      assert.deepEqual(okTool.decision.args, { action: "query" });
    }
  }

  const badTool = parseSpecialistDecision('{"kind":"tool","tool":"web_search","args":{}}', PICTURE_MANIFEST, 800);
  assert.equal(badTool.ok, false);
  if (!badTool.ok) assert.match(badTool.reason, /白名单/);

  const finalRes = parseSpecialistDecision(
    JSON.stringify({
      kind: "final",
      status: "completed",
      delivery: "card",
      digest: "图库共 12 张",
      facts: [{ key: "count", value: "12" }, { key: "", value: "x" }],
      artifacts: [{ type: "bogus", ref: "p1", render: "card" }, { type: "image", ref: "", render: "" }],
      memoryProposals: [{ scope: "profile", content: "喜欢风景照", confidence: 2 }],
    }),
    PICTURE_MANIFEST,
    800,
  );
  assert.equal(finalRes.ok, true);
  if (finalRes.ok && finalRes.decision.kind === "final") {
    assert.equal(finalRes.decision.status, "completed");
    assert.equal(finalRes.decision.artifacts?.[0]?.type, "file");
    assert.equal(finalRes.decision.facts?.length, 1);
    assert.equal(finalRes.decision.memoryProposals?.[0]?.confidence, 1);
  }

  const ask = parseSpecialistDecision('{"kind":"needs_input","question":"要处理哪张照片？","options":["p1","p2"]}', PICTURE_MANIFEST, 800);
  assert.equal(ask.ok, true);
  if (ask.ok) assert.equal(ask.decision.kind, "needs_input");

  const unknown = parseSpecialistDecision('{"kind":"dance"}', PICTURE_MANIFEST, 800);
  assert.equal(unknown.ok, false);
});

test("多步大脑：两步决策（私有工具 → final）经 runSpecialist 完成并累计 token", async () => {
  const calls: SpecialistCompletionInput[] = [];
  const outputs = [
    '{"kind":"tool","tool":"picture.gallery","args":{"action":"query","page":1},"note":"先查最近照片"}',
    '{"kind":"final","status":"completed","delivery":"card","digest":"图库最近 12 张，已按时间排序","facts":[{"key":"count","value":"12"}]}',
  ];
  const brain = createMultiStepBrain({
    complete: async (input) => {
      calls.push(input);
      const text = outputs[Math.min(calls.length - 1, outputs.length - 1)]!;
      return { text, tokensIn: 120, tokensOut: 30 };
    },
  });
  const brief = briefFor(PICTURE_MANIFEST, { action: "gallery" });
  const invoked: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const result = await runSpecialist({
    manifest: PICTURE_MANIFEST,
    brief,
    brain,
    traceId: "trace-1",
    ctx: { actorId: "actor-1", sessionId: "sess-1", userText: "帮我把最近的照片整理一下" },
    invokeTool: async (tool, args) => {
      invoked.push({ tool, args });
      return { ok: true, result: { ok: true, items: [{ id: "p1" }, { id: "p2" }], total: 12 } };
    },
  });

  assert.equal(result.envelope.status, "completed");
  assert.equal(result.envelope.delivery, "card");
  assert.equal(invoked.length, 1);
  assert.equal(invoked[0]?.tool, "picture.gallery");
  assert.equal(result.steps.length, 1);
  assert.equal(calls.length, 2);
  assert.match(calls[0]!.system, /图片/);
  assert.ok(!/专家/.test(calls[0]!.system), "子 Agent 系统提示不应使用「专家」称谓");
  assert.match(calls[0]!.system, /运行协议/);
  assert.match(calls[0]!.user, /picture\.gallery/);
  assert.match(calls[1]!.user, /已执行步骤/);
  assert.match(calls[1]!.user, /items/);
  assert.equal(result.envelope.cost.tokensIn, 240);
  assert.equal(result.envelope.cost.tokensOut, 60);
  assert.equal(result.envelope.cost.llmCalls, 2);
  assert.equal(calls[0]?.actorId, "actor-1");
});

test("多步大脑：首轮输出非法 → 带校验原因重试一次后成功", async () => {
  const seen: string[] = [];
  const outputs = [
    "我觉得应该先查图库（忘记输出 JSON）",
    '{"kind":"final","status":"completed","delivery":"data","digest":"已整理完毕"}',
  ];
  const brain = createMultiStepBrain({
    complete: async (input) => {
      seen.push(input.user);
      return { text: outputs[Math.min(seen.length - 1, outputs.length - 1)]! };
    },
  });
  const decision = await brain.decide({ manifest: PICTURE_MANIFEST, brief: briefFor(PICTURE_MANIFEST), steps: [] });
  assert.equal(decision.kind, "final");
  assert.equal(seen.length, 2);
  assert.match(seen[1]!, /校验失败/);
});

test("多步大脑：连续越界工具 → BRAIN_FORMAT failed（隔离栅栏不放行）", async () => {
  const brain = createMultiStepBrain({
    complete: async () => ({ text: '{"kind":"tool","tool":"web_search","args":{"query":"x"}}' }),
  });
  const result = await runSpecialist({
    manifest: PICTURE_MANIFEST,
    brief: briefFor(PICTURE_MANIFEST),
    brain,
    traceId: "trace-2",
    ctx: { actorId: "actor-1", sessionId: "sess-1" },
    invokeTool: async () => {
      throw new Error("不应被调用");
    },
  });
  assert.equal(result.envelope.status, "failed");
  assert.equal(result.envelope.error?.code, "BRAIN_FORMAT");
  assert.equal(result.steps.length, 0);
});

test("韧性回落：多步大脑首步抛错（无模型配置）→ 回落单发 direct 完成", async () => {
  const throwing = createMultiStepBrain({
    complete: async () => {
      throw new Error("该账号没有可用模型配置");
    },
  });
  const direct = createDirectBrain({ toolFor: () => "picture.gallery" });
  const resilient = createResilientBrain(throwing, direct);
  const result = await runSpecialist({
    manifest: PICTURE_MANIFEST,
    brief: briefFor(PICTURE_MANIFEST, { action: "gallery" }),
    brain: resilient,
    traceId: "trace-3",
    ctx: { actorId: "actor-1", sessionId: "sess-1" },
    invokeTool: async () => ({ ok: true, result: { ok: true, action: "query", items: [], total: 0 } }),
  });
  assert.equal(result.envelope.status, "completed");
  assert.equal(result.steps.length, 1);
  assert.equal(result.steps[0]?.tool, "picture.gallery");
});

test("韧性回落：已执行步骤后 primary 抛错不重放（交 runSpecialist 记 failed）", async () => {
  const steps: SpecialistStep[] = [
    { n: 1, tool: "picture.gallery", args: { action: "query" }, ok: true, ms: 5, result: { ok: true } },
  ];
  const brain = createResilientBrain(
    createScriptedBrain([], 0),
    createDirectBrain({ toolFor: () => "picture.gallery" }),
  );
  assert.equal(steps.length, 1);
  await assert.rejects(() => brain.decide({ manifest: PICTURE_MANIFEST, brief: briefFor(PICTURE_MANIFEST), steps }));
});

test("wantsMultiStepBrain：仅多步有价值的动作启用（策略来自 manifest 声明，无专家硬编码）", () => {
  const travelRoute = briefFor(TRAVEL_MANIFEST, { action: "route" });
  const travelPlan = briefFor(TRAVEL_MANIFEST, { action: "plan" });
  const alarmList = briefFor(ALARM_MANIFEST, { action: "alarm_list" });
  const pictureQuery = briefFor(PICTURE_MANIFEST, { action: "gallery" });
  const pictureMeta = briefFor(PICTURE_MANIFEST, { action: "metadata" });
  const codeTrusted = briefFor(CODE_MANIFEST, { action: "browser_trusted" });
  assert.equal(wantsMultiStepBrain(TRAVEL_MANIFEST, travelRoute), false);
  assert.equal(wantsMultiStepBrain(TRAVEL_MANIFEST, travelPlan), true);
  assert.equal(wantsMultiStepBrain(ALARM_MANIFEST, alarmList), false);
  assert.equal(wantsMultiStepBrain(PICTURE_MANIFEST, pictureQuery), false, "图库查询单工具即达，应 direct 直达");
  assert.equal(wantsMultiStepBrain(PICTURE_MANIFEST, pictureMeta), false, "元数据单工具读取应 direct 直达");
  assert.equal(wantsMultiStepBrain(CODE_MANIFEST, codeTrusted), true, "显式 execution=multi 的动作走多步大脑");
});