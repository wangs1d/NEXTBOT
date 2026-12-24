/**
 * 第四轮架构调优专项测试（2026-12-24）：
 *  1. 跨轮前缀缓存断链修复：tail 锚在 u_last 之前，上一轮请求（去尾块）逐字节
 *     成为下一轮前缀；同轮 wave0 是 wave1 的严格前缀。
 *  2. 折叠保留最近 2 链：第 3 波起不再打穿上一波缓存，更早折叠消息逐字节冻结。
 *  3. direct 单发委派抑制瞬态事件广播，保留工单审计与 completed 缓存。
 *  4. 真子专家终态回执触发无 schema 收尾波（工具 schema 不再随收尾请求重发）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ChatCompletionMessageParam } from "openai/resources/chat/completions";

import {
  applyPromptCacheMessages,
  applyToolWaveCacheMessages,
} from "../src/external-model/prefix-cache.js";
import {
  foldOldWaveToolChains,
  streamCompletionWithTools,
} from "../src/external-model/openai-compatible-tool-loop.js";

const SYSTEM = { role: "system", content: "S".repeat(2000) } as ChatCompletionMessageParam;
const ser = (arr: ChatCompletionMessageParam[]) => arr.map((m) => JSON.stringify(m));
const stripTail = (arr: ChatCompletionMessageParam[]) =>
  arr.filter((m) => !(m.role === "system" && String(m.content).startsWith("[system-context]")));

const asst = (id: string, name: string) =>
  ({
    role: "assistant",
    content: null,
    tool_calls: [{ id, type: "function", function: { name, arguments: "{}" } }],
  }) as ChatCompletionMessageParam;
const tool = (id: string, body: string) =>
  ({ role: "tool", tool_call_id: id, content: body }) as ChatCompletionMessageParam;

// ---------- 1. 跨轮前缀连续 ----------
test("跨轮缓存：上一轮请求（去尾块）是下一轮的严格前缀，历史区零插入", () => {
  const tailA = "【当前时间】10:00\n【记忆】用户在做 token 治理";
  const tailB = "【当前时间】10:05\n【记忆】用户在做 token 治理";

  // 第 1 轮：[sys, u1] + tail
  const r1 = applyPromptCacheMessages([SYSTEM, { role: "user", content: "第一问" }], [SYSTEM], tailA);
  // 第 2 轮：落库历史 = [sys, u1, a1, u2] + tail
  const r2 = applyPromptCacheMessages(
    [
      SYSTEM,
      { role: "user", content: "第一问" },
      { role: "assistant", content: "第一答" },
      { role: "user", content: "第二问" },
    ],
    [SYSTEM],
    tailB,
  );
  const prev = ser(stripTail(r1));
  const cur = ser(stripTail(r2));
  assert.ok(cur.length > prev.length);
  assert.deepEqual(cur.slice(0, prev.length), prev, "上一轮请求必须逐字节成为下一轮前缀");

  // u1 → a1 相邻：历史区不得插入 tail
  const u1Idx = r2.findIndex((m) => m.role === "user" && m.content === "第一问");
  assert.equal(r2[u1Idx + 1]?.role, "assistant");
  assert.equal(r2[u1Idx + 1]?.content, "第一答");
});

test("工具波次：wave0 历史段是 wave1 的前缀，跨轮 tail 落在未来区域不遮挡前缀", () => {
  const tail = "DYNAMIC".repeat(50);
  const u1 = { role: "user", content: "查闹钟" } as ChatCompletionMessageParam;
  const w0 = applyToolWaveCacheMessages([SYSTEM, u1], [SYSTEM], tail, undefined);
  const w1 = applyToolWaveCacheMessages(
    [SYSTEM, u1, asst("c1", "alarm"), tool("c1", '{"alarms":[]}')],
    [SYSTEM],
    tail,
    "[本轮进度] 已用 3 秒。",
  );
  // 尾部追加：wave0 去尾块后是 wave1 的严格前缀；tail 同轮恒定
  assert.deepEqual(ser(stripTail(w1)).slice(0, ser(stripTail(w0)).length), ser(stripTail(w0)));
  assert.match(String(w0[w0.length - 1]?.content), /\[system-context\]/);

  // 跨轮：第 1 轮 tail 位于 u1 之后，第 2 轮历史在 u1 处延伸（u1→a1），
  // 上一轮 tail 落在「未来区域」——第 2 轮请求的历史段（u1→a1→u2）逐字节连续
  const a1 = { role: "assistant", content: "查好了，没有闹钟。" } as ChatCompletionMessageParam;
  const u2 = { role: "user", content: "第二问" } as ChatCompletionMessageParam;
  const w0Turn2 = applyToolWaveCacheMessages([SYSTEM, u1, a1, u2], [SYSTEM], tail, undefined);
  const stripped = ser(stripTail(w0Turn2));
  assert.deepEqual(stripped.slice(0, 3), ser([SYSTEM, u1, a1]), "历史 u1→a1 相邻，跨轮前缀连续");
});

// ---------- 2. 折叠保留最近 2 链 ----------
test("折叠：最近 2 链原样保留，第 3 波起上一波缓存不被打穿，更早折叠冻结", () => {
  const chain1 = [asst("c1", "search_web"), tool("c1", "结果A ".repeat(50))];
  const chain2 = [asst("c2", "fetch_web"), tool("c2", "结果B ".repeat(50))];
  const chain3 = [asst("c3", "alarm"), tool("c3", "结果C")];
  const chain4 = [asst("c4", "calendar"), tool("c4", "结果D")];
  const u = { role: "user", content: "多步任务" } as ChatCompletionMessageParam;

  // wave1（2 链）：全部保留，不折叠
  const w1 = foldOldWaveToolChains([u, ...chain1, ...chain2]);
  assert.equal(w1.filter((m) => m.role === "tool").length, 2);

  // wave2（3 链）：chain1 折叠，chain2+chain3 保留
  const w2 = foldOldWaveToolChains([u, ...chain1, ...chain2, ...chain3]);
  assert.ok(w2.some((m) => String(m.content).includes("历史工具结果摘要")));
  assert.ok(w2.some((m) => m.role === "tool" && m.tool_call_id === "c2"), "上一波 chain2 原样保留");
  assert.ok(w2.some((m) => m.role === "tool" && m.tool_call_id === "c3"));

  // wave3（4 链）：chain1 折叠消息与 wave2 逐字节一致（冻结），chain2 折叠
  const w3 = foldOldWaveToolChains([u, ...chain1, ...chain2, ...chain3, ...chain4]);
  const fold1w2 = w2.find((m) => String(m.content).includes("历史工具结果摘要"));
  const fold1w3 = w3.find((m) => String(m.content).includes("历史工具结果摘要"));
  assert.equal(JSON.stringify(fold1w3), JSON.stringify(fold1w2), "更早折叠消息逐字节冻结");
  assert.ok(w3.some((m) => m.role === "tool" && m.tool_call_id === "c3"), "上一波 chain3 保留");
  assert.ok(w3.some((m) => m.role === "tool" && m.tool_call_id === "c4"));
});

// ---------- 3 & 4. 委派与真专家收尾（真实 DelegationPlane 行为级）----------
test("direct 单发：抑制 created/started/progress 瞬态广播，保留 completed 与工单审计", async () => {
  const { createDelegationPlane } = await import("../src/delegation/bootstrap.js");
  const { DelegationEventBus } = await import("../src/delegation/events.js");

  const events = new DelegationEventBus();
  const seen: Array<{ type: string }> = [];
  events.on((e) => seen.push(e));
  const plane = createDelegationPlane({
    mode: "on",
    events,
    invokeTool: async () => ({ ok: true, result: { ok: true, alarms: [], summary: "没有闹钟" } }),
  });

  const out = await plane.invoke({
    toolName: "alarm",
    action: "alarm_list",
    args: { action: "alarm_list" },
    base: { actorId: "a1", sessionId: "s1", userText: "查闹钟" },
  });
  assert.equal(out.kind, "completed");
  const types = seen.map((e) => e.type);
  assert.ok(!types.includes("job.created"), "direct 单发不广播 job.created");
  assert.ok(!types.includes("job.started"), "direct 单发不广播 job.started");
  assert.ok(!types.includes("job.progress"), "direct 单发不广播 job.progress");
  assert.ok(types.includes("job.completed"), "终态事件保留");
});

test("真子专家大脑（brainFor 配置）：created/started 广播保留（非 direct 单发）", async () => {
  const { createDelegationPlane } = await import("../src/delegation/bootstrap.js");
  const { DelegationEventBus } = await import("../src/delegation/events.js");
  const { createScriptedBrain } = await import("../src/agents/specialist.js");

  const events = new DelegationEventBus();
  const seen: Array<{ type: string }> = [];
  events.on((e) => seen.push(e));
  const brain = createScriptedBrain([
    { kind: "final", digest: "专家结论：没有闹钟", usage: { llmCalls: 1 } },
  ]);
  const plane = createDelegationPlane({
    mode: "on",
    events,
    brainFor: () => brain,
    invokeTool: async () => ({ ok: true, result: { ok: true } }),
  });

  const out = await plane.invoke({
    toolName: "alarm",
    action: "alarm_list",
    args: { action: "alarm_list" },
    base: { actorId: "a1", sessionId: "s1", userText: "查闹钟" },
  });
  assert.equal(out.kind, "completed");
  const types = seen.map((e) => e.type);
  assert.ok(types.includes("job.created"), "真专家保留 job.created");
  assert.ok(types.includes("job.started"), "真专家保留 job.started");
});

// ---------- 5. 收尾波 schema 治理：只认真专家终态，不认工具名 ----------
type FakeChunk = Record<string, unknown>;
const finalizeTool = [{
  type: "function",
  function: {
    name: "research",
    description: "研究工具",
    parameters: { type: "object", properties: { query: { type: "string" } } },
  },
}] as never;

function finalizeChunks(): FakeChunk[][] {
  return [
    [
      { choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "research", arguments: "{\"query\":\"x\"}" } }] }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
    ],
    [
      { choices: [{ delta: { content: "根据专家结论，答案如下。" }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: "stop" }] },
    ],
  ];
}

async function runFinalizeProbe(result: Record<string, unknown>) {
  const requests: Array<Record<string, unknown>> = [];
  let wave = 0;
  const script = finalizeChunks();
  const client = {
    chat: { completions: { create: async (req: Record<string, unknown>) => {
      requests.push(req);
      const chunks = script[Math.min(wave++, script.length - 1)]!;
      return (async function* () { for (const chunk of chunks) yield chunk; })();
    } } },
  } as never;
  const text = await streamCompletionWithTools(
    client,
    "glm-5.3-flash",
    [{ role: "system", content: "你是主 Agent" }, { role: "user", content: "研究一下" }] as never,
    () => {},
    { executeTool: async () => ({ ok: true, result }) } as never,
    { tools: finalizeTool, maxRounds: 3 },
  );
  return { requests, text };
}

test("真专家 completed 回执：下一波保留一次自然成稿，但不再重发工具 schema", async () => {
  const { requests, text } = await runFinalizeProbe({
    content: "专家已完成检索与交叉验证",
    delegation: { status: "completed", specialistLlmCalls: 2 },
  });
  assert.equal(requests.length, 2);
  assert.ok(Array.isArray(requests[0]!.tools), "首波必须带工具 schema");
  assert.equal(requests[1]!.tools, undefined, "真专家收尾波不得重发工具 schema");
  assert.equal(requests[1]!.tool_choice, undefined);
  assert.equal(requests[1]!.parallel_tool_calls, undefined);
  assert.match(text, /根据专家结论/);
});

test("普通 direct 成功回执：不冒充真专家，收尾波仍保留工具能力", async () => {
  const { requests } = await runFinalizeProbe({ content: "普通工具结果" });
  assert.equal(requests.length, 2);
  assert.ok(Array.isArray(requests[1]!.tools), "direct 不得触发无 schema 收尾");
});
