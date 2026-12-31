import assert from "node:assert/strict";
import test from "node:test";
import {
  computeDedupeKey,
  formatDelegationReceipt,
  hashArgs,
  validateManifest,
  validateResultEnvelope,
  validateTaskBrief,
  type AgentManifest,
  type ResultEnvelope,
  type TaskBrief,
} from "../src/agents/protocol.js";
import { AgentRegistry, TRAVEL_MANIFEST, createDefaultAgentRegistry } from "../src/agents/registry.js";
import {
  createDirectBrain,
  createScriptedBrain,
  runSpecialist,
  type SpecialistBrain,
} from "../src/agents/specialist.js";
import { synthesizeEnvelopeFromToolResult } from "../src/agents/envelope.js";
import { ApprovalService } from "../src/delegation/approvals.js";
import { createDelegationPlane } from "../src/delegation/bootstrap.js";
import { DelegationEventBus, type DelegationEvent } from "../src/delegation/events.js";
import { JobStore } from "../src/delegation/job-store.js";
import { resolveSubagentMode, type DelegationPlaneOptions } from "../src/delegation/plane.js";
import { ToolContextFactory } from "../src/agent/execution/tool-context-factory.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";

const BASE = { actorId: "actor-1", sessionId: "sess-1", userText: "帮我规划上海到重庆3天游", parentTurnId: "turn-1" };

function bigTravelPlanResult() {
  const longText = "## 重庆3日游\n" + "第一天：解放碑—洪崖洞—长江索道。".repeat(120);
  return {
    ok: true,
    action: "plan",
    skill: "travel.plan-itinerary",
    destination: "重庆",
    days: 3,
    planId: "plan-123",
    summary: "已生成重庆3日游行程（planId=plan-123），含景点、住宿与交通建议。",
    text: longText,
    cards: [{ type: "itinerary", id: "plan-123" }],
    displayNote: "行程卡已下发，正文一句话说明即可",
  };
}

function travelToolStub(delayMs = 0) {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const invokeTool: DelegationPlaneOptions["invokeTool"] = async (tool, args) => {
    calls.push({ tool, args });
    if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    if (tool === "travel.navigate") return { ok: true, result: { ok: true, action: "navigate", displayNote: "导航卡已下发", route: { distanceText: "420公里" } } };
    if (args.action === "route") {
      return { ok: true, result: { ok: true, action: "route", skill: "travel.compute-route", durationText: "5小时10分钟", distanceText: "420公里", to: String(args.to ?? "") } };
    }
    if (args.action === "plan" && !args.text && !args.UserText) {
      // 模拟 plan 缺 text 时由私有工具报错
      if (!args.text) return { ok: false, result: { ok: false, action: "plan", error: "缺必填参数 text（用户原话）" } };
    }
    return { ok: true, result: bigTravelPlanResult() };
  };
  return { calls, invokeTool };
}

function makePlane(overrides: Partial<DelegationPlaneOptions> = {}) {
  const stub = travelToolStub();
  const events = new DelegationEventBus();
  const seen: DelegationEvent[] = [];
  events.on((e) => seen.push(e));
  const completed: string[] = [];
  const plane = createDelegationPlane({
    mode: "on",
    invokeTool: stub.invokeTool,
    events,
    onCompleted: (job) => {
      completed.push(job.jobId);
    },
    ...overrides,
  });
  return { plane, stub, events, seen, completed };
}

// ───────────────────────────── 1. 协议契约 ─────────────────────────────

test("协议：AgentManifest 校验与隔离栅栏", () => {
  const base = { ...TRAVEL_MANIFEST } as AgentManifest;
  assert.equal(validateManifest(base).ok, true);
  // 嵌套委派入口禁止
  const nested = { ...base, id: "bad", tools: ["delegate:travel"] };
  assert.equal(validateManifest(nested).ok, false);
  // inlineMaxMs > wallMs 拒绝
  const badLatency = { ...base, id: "bad2", latency: { p50Ms: 1, p95Ms: 2, inlineMaxMs: 999_999 } };
  const lat = validateManifest(badLatency);
  assert.equal(lat.ok, false);
  if (!lat.ok) assert.match(lat.errors.join(), /inlineMaxMs/);
  // 审批语义冲突拒绝
  const conflict = { ...base, id: "bad3", approvals: { autonomous: ["book"], needsUserConfirm: ["book"], forbidden: [] } };
  assert.equal(validateManifest(conflict).ok, false);
});

test("协议：TaskBrief 拒绝空泛 intent 与空 params；ResultEnvelope 拒绝脏数据", () => {
  const brief: TaskBrief = {
    jobId: "job-1",
    parentTurnId: "turn-1",
    sessionId: "sess-1",
    agent: "travel",
    intent: "帮我看看",
    action: "plan",
    params: { action: "plan" },
    context: { userUtterance: "帮我看看", facts: [] },
    delegation: { mode: "async", idempotencyKey: "k".repeat(12) },
    budget: { wallMs: 1000, llmCalls: 1, toolCalls: 1 },
    expected: { delivery: "final" },
  };
  assert.equal(validateTaskBrief(brief).ok, false);
  assert.equal(validateTaskBrief({ ...brief, intent: "规划重庆3日游", params: {} }).ok, false);
  assert.equal(validateTaskBrief({ ...brief, intent: "规划重庆3日游" }).ok, true);

  const dirty = { jobId: "j", status: "completed", digest: "" };
  assert.equal(validateResultEnvelope(dirty).ok, false);
  const good = synthesizeEnvelopeFromToolResult({
    manifest: TRAVEL_MANIFEST,
    brief: { ...brief, intent: "规划重庆3日游" },
    jobId: "job-1",
    traceId: "t-1",
    toolName: "travel",
    outcome: { ok: true, result: bigTravelPlanResult() },
    ms: 12,
  });
  assert.equal(validateResultEnvelope(good).ok, true);
  assert.ok(Array.from(good.digest).length <= TRAVEL_MANIFEST.limits.outputDigestChars);
  assert.equal(good.delivery, "final");
  assert.ok(good.artifacts.some((a) => a.type === "itinerary" && a.render === "legacy_tool_result"));
});

test("协议：dedupeKey 稳定且忽略易变字段；回执 ≤ digest+facts", () => {
  const a = computeDedupeKey("travel", "规划重庆3日游", { action: "plan", text: "重庆3天", jobId: "x1", force: true });
  const b = computeDedupeKey("travel", " 规划重庆3日游 ", { text: "重庆3天", action: "plan", jobId: "x2" });
  const c = computeDedupeKey("travel", "规划重庆3日游", { action: "plan", text: "重庆5天" });
  assert.equal(a, b);
  assert.notEqual(a, c);

  const envelope: ResultEnvelope = {
    jobId: "job-9",
    agent: "travel",
    manifestVersion: "1.0",
    status: "completed",
    delivery: "final",
    digest: "已生成重庆3日游行程",
    facts: [{ key: "planId", value: "plan-123", source: "tool:travel" }],
    artifacts: [{ type: "itinerary", ref: "job:job-9:main", render: "legacy_tool_result" }],
    cost: { ms: 1, llmCalls: 0, tokensIn: 0, tokensOut: 0, toolCalls: 1 },
    traceId: "t",
  };
  const receipt = formatDelegationReceipt(envelope);
  assert.match(receipt, /查询结果：已完成/);
  assert.match(receipt, /planId=plan-123/);
  assert.match(receipt, /改写正文/);
  // 2026-12-29 文案去内部化：不得再有方括号回执壳 / 英文工单壳（模型会照抄成「[1] …专家…」）
  assert.ok(!/\[子任务回执\]|jobId=|agent=|status=/.test(receipt));
  assert.ok(!receipt.includes("第一天：解放碑"));
});

// ───────────────────────────── 2. 清单注册表 ─────────────────────────────

test("AgentRegistry：只认常驻槽位与声明的别名，未声明 action 不劫持", () => {
  const registry = createDefaultAgentRegistry();
  assert.equal(registry.resolveCall({ toolName: "travel", action: "PLAN" })?.manifest.id, "travel");
  assert.equal(registry.resolveCall({ toolName: "travel", action: "plan" })?.action, "plan");
  assert.equal(registry.resolveCall({ toolName: "travel", action: "warp" }), null);
  assert.equal(registry.resolveCall({ toolName: "travel.navigate" })?.action, "navigate");
  assert.equal(registry.resolveCall({ toolName: "nonexistent", action: "x" }), null);
  assert.throws(() => registry.register({ ...TRAVEL_MANIFEST }), /重复注册/);
});

test("resolveSubagentMode：全量收编后默认 on；off/observe 显式回滚", () => {
  // 2026-12-23 全量收编：延迟目录工具全部迁入专家子 Agent，默认放量 on。
  assert.equal(resolveSubagentMode({}), "on");
  assert.equal(resolveSubagentMode({ AGENT_SUBAGENT: "on" }), "on");
  assert.equal(resolveSubagentMode({ AGENT_SUBAGENT: "1" }), "on");
  assert.equal(resolveSubagentMode({ AGENT_SUBAGENT: "observe" }), "observe");
  assert.equal(resolveSubagentMode({ AGENT_SUBAGENT: "off" }), "off");
  assert.equal(resolveSubagentMode({ AGENT_SUBAGENT: "0" }), "off");
  assert.equal(resolveSubagentMode({ AGENT_SUBAGENT: "false" }), "off");
});

// ───────────────────────────── 3. 专家运行时（隔离栅栏/预算/熔断） ─────────────────────────────

function briefFor(overrides: Partial<TaskBrief> = {}): TaskBrief {
  return {
    jobId: "job-run-1",
    parentTurnId: "turn-1",
    sessionId: "sess-1",
    agent: "travel",
    intent: "出行专家·route：当前位置→重庆",
    action: "route",
    params: { action: "route", to: "重庆" },
    context: { userUtterance: "到重庆多远", facts: [] },
    delegation: { mode: "inline", idempotencyKey: "k".repeat(12) },
    budget: { wallMs: 5000, llmCalls: 4, toolCalls: 4 },
    expected: { delivery: "data" },
    ...overrides,
  };
}

test("子 Agent 运行时：越界工具被隔离栅栏拒绝", async () => {
  const brain = createScriptedBrain([{ kind: "tool", tool: "pay.transfer", args: { amount: 100 } }]);
  const out = await runSpecialist({
    manifest: TRAVEL_MANIFEST,
    brief: briefFor(),
    brain,
    invokeTool: async () => {
      throw new Error("不应被调用");
    },
    ctx: { actorId: "a", sessionId: "s" },
    traceId: "t",
  });
  assert.equal(out.envelope.status, "failed");
  assert.equal(out.envelope.error?.code, "TOOL_NOT_ALLOWED");
});

test("子 Agent 运行时：连续无进展 3 步熔断为 partial", async () => {
  const brain = createScriptedBrain([{ kind: "tool", tool: "travel", args: { action: "route", to: "重庆" } }]);
  let n = 0;
  const out = await runSpecialist({
    manifest: TRAVEL_MANIFEST,
    brief: briefFor({ budget: { wallMs: 5000, llmCalls: 10, toolCalls: 10 } }),
    brain,
    invokeTool: async () => {
      n += 1;
      return { ok: true, result: { ok: true, same: "unchanged" } };
    },
    ctx: { actorId: "a", sessionId: "s" },
    traceId: "t",
  });
  assert.equal(out.envelope.status, "partial");
  // 第 1 步为基线（有进展），之后连续 3 步回执完全一致 → 共执行 4 步后熔断
  assert.equal(n, 4);
  assert.match(out.envelope.digest, /无新进展/);
});

test("子 Agent 运行时：工具调用预算用尽返回 partial；abort 返回 cancelled", async () => {
  const brain = createScriptedBrain([{ kind: "tool", tool: "travel", args: { action: "route", to: "重庆" } }]);
  let seq = 0;
  const budgetOut = await runSpecialist({
    manifest: TRAVEL_MANIFEST,
    brief: briefFor({ budget: { wallMs: 5000, llmCalls: 6, toolCalls: 2 } }),
    brain,
    invokeTool: async () => {
      seq += 1;
      return { ok: true, result: { ok: true, seq } };
    },
    ctx: { actorId: "a", sessionId: "s" },
    traceId: "t",
  });
  assert.equal(budgetOut.envelope.status, "partial");
  assert.equal(seq, 2);

  const controller = new AbortController();
  controller.abort();
  const cancelled = await runSpecialist({
    manifest: TRAVEL_MANIFEST,
    brief: briefFor(),
    brain,
    invokeTool: async () => ({ ok: true, result: { ok: true } }),
    ctx: { actorId: "a", sessionId: "s" },
    traceId: "t",
    signal: controller.signal,
  });
  assert.equal(cancelled.envelope.status, "cancelled");
});

// ───────────────────────────── 4. 委派编排面：inline / async / 去重 / 缓存 ─────────────────────────────

test("编排面 inline：轻 action 直接完成，原回执保留 + 信封受信，主上下文回执不含正文", async () => {
  const { plane, stub, seen, completed } = makePlane();
  const res = await plane.invoke({ toolName: "travel", action: "route", args: { action: "route", to: "重庆" }, base: BASE });
  assert.equal(res.kind, "completed");
  if (res.kind !== "completed") return;
  assert.equal(res.envelope.status, "completed");
  assert.equal(res.envelope.delivery, "data");
  assert.match(res.envelope.digest, /5小时10分钟/);
  assert.ok(res.rawOutcome?.result?.durationText === "5小时10分钟");
  assert.equal(stub.calls.length, 1);
  assert.equal(stub.calls[0]?.tool, "travel");
  assert.equal(completed.length, 1);
  const types = seen.map((e) => e.type);
  // direct 单发（2026-12-24 第四轮）：created/started/progress 瞬态广播被抑制
  // （毫秒级直通调用，无消费者），仅保留终态 completed；工单审计与缓存不受影响。
  assert.deepEqual(types, ["job.completed"]);
  const stats = plane.stats();
  assert.equal(stats.created, 1);
  assert.equal(stats.inlineCompleted, 1);
  assert.equal(stats.completed, 1);
});

test("编排面 async：plan 立即回 accepted 回执，后台完成并触发 onCompleted；规划类非白名单动作不命中 completed 缓存", async () => {
  const { plane, stub, completed } = makePlane();
  const args = { action: "plan", text: "上海到重庆3天游" };
  const first = await plane.invoke({ toolName: "travel", action: "plan", args, base: BASE });
  assert.equal(first.kind, "accepted");
  if (first.kind !== "accepted") return;
  assert.equal(first.mode, "async");
  assert.match(first.receipt.digest, /开始处理/);
  assert.ok(!/机酒|专家|已接手/.test(first.receipt.digest), "回执摘要不得泄露内部角色/流程词");
  assert.equal(first.receipt.delivery, "final");

  // 等后台终态
  for (let i = 0; i < 50 && completed.length === 0; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(completed.length, 1);
  const job = plane.jobs().get(first.jobId);
  assert.equal(job?.status, "completed");
  assert.ok((job?.envelope?.digest.length ?? 9999) <= TRAVEL_MANIFEST.limits.outputDigestChars);
  assert.equal(stub.calls.length, 1);

  // 新缓存纪律：规划/写操作不在 cacheableActions 白名单，同参再问也重新执行，不吃旧缓存
  const second = await plane.invoke({ toolName: "travel", action: "plan", args: { ...args, jobId: "ignored" }, base: BASE });
  assert.equal(second.kind, "accepted");
  assert.notEqual(second.jobId, first.jobId);
  assert.equal(plane.stats().cacheHits, 0);
  for (let i = 0; i < 50 && completed.length < 2; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(plane.stats().created, 2);
});

test("编排面缓存治理：cacheableActions 白名单只读动作命中缓存且回执同构，写动作不被缓存吞掉", async () => {
  const baseManifest = createDefaultAgentRegistry().get("picture")!;
  const manifest: AgentManifest = {
    ...baseManifest,
    id: "pic_test",
    entry: { ...baseManifest.entry, slot: "pic_test", actions: ["metadata", "store"] },
    tools: [...baseManifest.tools, "test.write"],
    actionTools: { metadata: { tool: "picture.analyze" }, store: { tool: "test.write" } },
    asyncSubactions: undefined,
    deliveryByAction: { metadata: "data" },
    resumable: { actions: ["metadata"] },
    requiredParams: { metadata: ["input"] },
    cacheableActions: { metadata: 60_000 },
    approvals: { ...baseManifest.approvals, needsUserConfirm: [], needsConfirmTools: [], forbidden: [] },
  };
  const reg = new AgentRegistry();
  reg.register(manifest);
  let calls = 0;
  const plane = createDelegationPlane({
    registry: reg,
    mode: "on",
    enabledAgents: ["pic_test"],
    invokeTool: async (_tool, args) => {
      calls += 1;
      return { ok: true, result: { ok: true, n: calls, action: args.action ?? "metadata" } };
    },
  });
  const b = { actorId: BASE.actorId, sessionId: "cache-test", userText: "读一下这张图信息" };
  const first = await plane.invoke({ toolName: "pic_test", action: "metadata", args: { input: "/tmp/a.png" }, base: b });
  assert.equal(first.kind, "completed");
  if (first.kind !== "completed") return;
  assert.equal(first.cached, false);
  const second = await plane.invoke({ toolName: "pic_test", action: "metadata", args: { input: "/tmp/a.png" }, base: b });
  assert.equal(second.kind, "completed");
  if (second.kind !== "completed") return;
  assert.equal(second.cached, true);
  assert.equal(second.envelope.jobId, first.jobId);
  assert.equal(second.rawOutcome?.result.n, first.rawOutcome?.result.n, "缓存命中同样携带原始回执供 UI/直跑消费");
  assert.equal(calls, 1);
  const forced = await plane.invoke({ toolName: "pic_test", action: "metadata", args: { input: "/tmp/a.png" }, base: b, force: true });
  assert.equal(forced.kind, "completed");
  assert.equal(calls, 2, "force=true 绕过缓存");

  // 写动作两次同参必须真实执行两次，不被 completed 缓存吞掉
  const w1 = await plane.invoke({ toolName: "pic_test", action: "store", args: { input: "/tmp/a.png" }, base: b });
  const w2 = await plane.invoke({ toolName: "pic_test", action: "store", args: { input: "/tmp/a.png" }, base: b });
  assert.equal(w1.kind, "completed");
  assert.equal(w2.kind, "completed");
  assert.equal(calls, 4, "写动作重复调用必须真实执行");
});

test("编排面：inline 超过 deadline 自动转 async（不重派、进度不丢）", async () => {
  const stub = travelToolStub(60);
  const completed: string[] = [];
  let releases: Array<() => void> = [];
  const slowInvoke: DelegationPlaneOptions["invokeTool"] = async (tool, args, ctx) => {
    await new Promise<void>((resolve) => releases.push(resolve));
    return stub.invokeTool(tool, args, ctx);
  };
  const plane = createDelegationPlane({
    mode: "on",
    defaultInlineDeadlineMs: 60,
    invokeTool: slowInvoke,
    onCompleted: (job) => {
      completed.push(job.jobId);
    },
  });
  const res = await plane.invoke({ toolName: "travel", action: "route", args: { action: "route", to: "重庆" }, base: BASE });
  assert.equal(res.kind, "accepted");
  if (res.kind !== "accepted") return;
  assert.equal(res.mode, "inline-timeout");
  assert.equal(plane.stats().inlineTimedOut, 1);
  // 放行慢工具，确认工单继续跑完而不是被丢弃
  releases.forEach((r) => r());
  for (let i = 0; i < 50 && completed.length === 0; i += 1) await new Promise((r) => setTimeout(r, 10));
  const job = plane.jobs().get(res.jobId);
  assert.equal(job?.status, "completed");
  assert.equal(stub.calls.length, 1, "超时转 async 不得重派");
  releases = [];
});

test("编排面：相同 dedupeKey 并发挂接同一工单，不重复创建", async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const calls: string[] = [];
  const plane = createDelegationPlane({
    mode: "on",
    invokeTool: async (tool) => {
      calls.push(tool);
      await gate;
      return { ok: true, result: bigTravelPlanResult() };
    },
  });
  const args = { action: "plan", text: "上海到重庆3天游" };
  const [a, b] = await Promise.all([
    plane.invoke({ toolName: "travel", action: "plan", args, base: BASE }),
    plane.invoke({ toolName: "travel", action: "plan", args, base: BASE }),
  ]);
  assert.equal(a.kind, "accepted");
  assert.equal(b.kind, "accepted");
  if (a.kind !== "accepted" || b.kind !== "accepted") return;
  assert.equal(a.jobId, b.jobId);
  assert.equal(b.deduped, true);
  release();
  for (let i = 0; i < 50 && plane.jobs().get(a.jobId)?.status !== "completed"; i += 1) await new Promise((r) => setTimeout(r, 5));
  assert.equal(calls.length, 1);
  assert.equal(plane.stats().created, 1);
  assert.equal(plane.stats().dedupeAttaches, 1);
});

// ───────────────────────────── 5. 审批 / 续跑 / 取消 ─────────────────────────────

test("审批：needsUserConfirm 动作先停在 confirm_required，只认绑定 jobId+action+argsHash 的一次性 token", async () => {
  const registry = new AgentRegistry();
  const payManifest: AgentManifest = {
    ...TRAVEL_MANIFEST,
    id: "paydemo",
    displayName: "支付演示",
    entry: { slot: "paydemo", actions: ["pay"] },
    tools: ["paydemo"],
    toolAliases: undefined,
    deliveryByAction: { pay: "action" },
    approvals: { autonomous: [], needsUserConfirm: ["pay"], forbidden: [] },
    asyncActions: [],
  };
  registry.register(payManifest);
  let executed = 0;
  const nowRef = { t: 1_000_000 };
  const approvals = new ApprovalService({ secret: "test-secret", now: () => nowRef.t });
  const plane = createDelegationPlane({
    registry,
    mode: "on",
    enabledAgents: ["paydemo"],
    approvals,
    now: () => nowRef.t,
    invokeTool: async () => {
      executed += 1;
      return { ok: true, result: { ok: true, orderId: "pay-1", summary: "支付成功" } };
    },
  });
  const args = { action: "pay", orderId: "o-1", amount: "12.5" };
  const first = await plane.invoke({ toolName: "paydemo", action: "pay", args, base: BASE });
  assert.equal(first.kind, "completed");
  if (first.kind !== "completed") return;
  assert.equal(first.envelope.status, "needs_confirm");
  const resumeToken = first.envelope.next?.[0]?.resumeToken ?? "";
  const confirm = first.envelope.next?.[0]?.confirm;
  assert.ok(resumeToken);
  assert.equal(confirm?.argsHash, hashArgs({ action: "pay", orderId: "o-1", amount: "12.5" }));
  assert.equal(executed, 0, "确认前不得执行副作用动作");
  assert.equal(plane.jobs().get(first.jobId)?.status, "confirm_required");

  // 1) 参数被改（argsHash 不符）→ 拒绝
  const tampered = approvals.issueApprovalToken({ jobId: first.jobId, action: "pay", argsHash: hashArgs({ ...args, amount: "999" }) });
  const bad = await plane.control(first.jobId, { type: "resume", resumeToken, input: { kind: "user_confirm", approvalToken: tampered } });
  // 注意：第一次失败会消耗 resumeToken（一次性）；改用新工单验证 approval 失效路径
  assert.equal(bad.ok, false);
  assert.equal(executed, 0);

  // 2) 新工单：正确 approvalToken → 执行；重复使用同一 resumeToken → RESUME_TOKEN_USED
  const again = await plane.invoke({ toolName: "paydemo", action: "pay", args: { ...args, orderId: "o-2" }, base: BASE });
  assert.equal(again.kind, "completed");
  if (again.kind !== "completed") return;
  const rt2 = again.envelope.next?.[0]?.resumeToken ?? "";
  const good = approvals.issueApprovalToken({ jobId: again.jobId, action: "pay", argsHash: hashArgs({ action: "pay", orderId: "o-2", amount: "12.5" }) });
  const resumed = await plane.control(again.jobId, { type: "resume", resumeToken: rt2, input: { kind: "user_confirm", approvalToken: good } });
  assert.equal(resumed.ok, true);
  if (resumed.ok) {
    assert.equal(resumed.result.kind, "completed");
    if (resumed.result.kind === "completed") assert.equal(resumed.result.envelope.status, "completed");
  }
  assert.equal(executed, 1);
  const reused = await plane.control(again.jobId, { type: "resume", resumeToken: rt2, input: { kind: "user_confirm", approvalToken: good } });
  assert.equal(reused.ok, false);
  if (!reused.ok) assert.ok(["RESUME_TOKEN_USED", "NOT_RESUMABLE"].includes(reused.code));

  // 3) token 过期
  const late = approvals.issueApprovalToken({ jobId: "j", action: "pay", argsHash: "h", ttlMs: 10 });
  nowRef.t += 20;
  const expired = approvals.verify(late, { kind: "approval", jobId: "j", action: "pay", argsHash: "h" });
  assert.equal(expired.ok, false);
  if (!expired.ok) assert.equal(expired.reason, "expired");
  // 4) 篡改签名
  const forged = `${late.slice(0, -2)}00`;
  const badSig = approvals.verify(forged, { kind: "approval", jobId: "j" });
  assert.equal(badSig.ok, false);
});

test("续跑：needs_input → 用户补充 → 同 jobId 重入完成；cancel 立即转 cancelled", async () => {
  let round = 0;
  const brain: SpecialistBrain = {
    async decide({ brief }) {
      round += 1;
      const answer = brief.context.facts.find((f) => f.key === "user_answer");
      if (!answer) return { kind: "needs_input", question: "请问从哪个城市出发？", options: ["上海", "北京"] };
      return { kind: "final", status: "completed", delivery: "data", digest: `已按用户补充「${answer.value}」生成路线` };
    },
  };
  const plane = createDelegationPlane({
    mode: "on",
    brainFor: () => brain,
    invokeTool: async () => ({ ok: true, result: {} }),
  });
  const first = await plane.invoke({ toolName: "travel", action: "route", args: { action: "route", to: "重庆" }, base: BASE });
  assert.equal(first.kind, "completed");
  if (first.kind !== "completed") return;
  assert.equal(first.envelope.status, "needs_input");
  assert.equal(first.envelope.next?.[0]?.question, "请问从哪个城市出发？");
  const rt = first.envelope.next?.[0]?.resumeToken ?? "";
  const resumed = await plane.control(first.jobId, { type: "resume", resumeToken: rt, input: { kind: "user_answer", value: "上海" } });
  assert.equal(resumed.ok, true);
  const job = plane.jobs().get(first.jobId);
  assert.equal(job?.status, "completed");
  assert.equal(job?.attempt, 2);
  assert.match(job?.envelope?.digest ?? "", /上海/);
  assert.equal(round, 2);
  assert.equal(plane.stats().needsInput, 1);
  assert.equal(plane.stats().resumed, 1);

  // cancel
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const plane2 = createDelegationPlane({
    mode: "on",
    invokeTool: async () => {
      await gate;
      return { ok: true, result: {} };
    },
  });
  const running = await plane2.invoke({ toolName: "travel", action: "plan", args: { action: "plan", text: "重庆3天" }, base: BASE });
  assert.equal(running.kind, "accepted");
  if (running.kind !== "accepted") return;
  const cancelled = await plane2.control(running.jobId, { type: "cancel", reason: "用户不要了" });
  assert.equal(cancelled.ok, true);
  assert.equal(plane2.jobs().get(running.jobId)?.status, "cancelled");
  assert.equal(plane2.stats().cancelled, 1);
  release();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(plane2.jobs().get(running.jobId)?.status, "cancelled");
  assert.equal(plane2.stats().cancelled, 1, "取消后内部 abort 竞争不得重复计数");
});

// ───────────────────────────── 6. 持久化与 observe ─────────────────────────────

test("JobStore：终态落盘可读回；过期清理", async () => {
  const { mkdtempSync, readFileSync, existsSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "nextbot-jobs-"));
  const file = join(dir, "jobs.jsonl");
  try {
    const { plane } = makePlane({ store: new JobStore({ filePath: file }) });
    await plane.invoke({ toolName: "travel", action: "route", args: { action: "route", to: "重庆" }, base: BASE });
    assert.equal(existsSync(file), true);
    const lines = readFileSync(file, "utf8").trim().split("\n");
    assert.equal(lines.length, 1);
    const loaded = new JobStore({ filePath: file });
    const job = JSON.parse(lines[0]!) as { jobId: string };
    assert.equal(loaded.get(job.jobId)?.status, "completed");
    // 过期清理：24h 后终态记录被清理
    const store = new JobStore();
    const jobRecord = plane.jobs().all()[0]!;
    store.save({ ...jobRecord });
    assert.equal(store.sweep(Date.now()), 0);
    assert.equal(store.sweep(jobRecord.expiresAt + 1), 1);
    assert.equal(store.get(jobRecord.jobId), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("observe 模式：执行路径不变，仅估算主上下文可省 token", async () => {
  const stub = travelToolStub();
  const plane = createDelegationPlane({ mode: "observe", invokeTool: stub.invokeTool });
  const plan = plane.planCall({ toolName: "travel", action: "plan", args: { action: "plan", text: "重庆3天" }, base: BASE });
  assert.ok(plan);
  const out = { ok: true, result: bigTravelPlanResult() };
  plane.observe(plan!, out);
  const stats = plane.stats();
  assert.equal(stats.observeCalls, 1);
  assert.ok(stats.observeSavedTokens > 300, `应显著节省主上下文 token，实际 ${stats.observeSavedTokens}`);
  assert.equal(stats.created, 0);
});

// ───────────────────────────── 7. ToolContextFactory 集成 ─────────────────────────────

function setupFactory(mode: "on" | "observe" | "off") {
  const registry = new ToolRegistry();
  const execLog: string[] = [];
  registry.register("travel", async (input) => {
    execLog.push(`travel:${String((input as Record<string, unknown>).action ?? "")}`);
    const action = String((input as Record<string, unknown>).action ?? "");
    if (action === "plan" && !(input as Record<string, unknown>).text) return { ok: false, error: "缺必填参数 text（用户原话）" };
    if (action === "plan") return bigTravelPlanResult();
    if (action === "route") return { ok: true, action: "route", durationText: "5小时10分钟", to: String((input as Record<string, unknown>).to ?? "") };
    return { ok: false, error: `未知 action ${action}` };
  });
  registry.register("travel.navigate", async () => ({ ok: true, action: "navigate", displayNote: "导航卡已下发" }));
  const handoffs: Array<{ toolName: string; args: Record<string, unknown> }> = [];
  const factory = new ToolContextFactory({
    toolRegistry: registry,
    getBrainCenter: () => null,
    dispatchBackgroundTool: (input) => {
      handoffs.push({ toolName: input.toolName, args: input.args });
      return { taskId: "task-bg-1" };
    },
  });
  let plane: ReturnType<typeof createDelegationPlane> | undefined;
  if (mode !== "off") {
    plane = createDelegationPlane({
      mode,
      invokeTool: (tool, args, ctx) =>
        factory.execute(tool, args, { actorId: ctx.actorId, sessionId: ctx.sessionId, source: "subagent", ...(ctx.userText ? { userText: ctx.userText } : {}) }, ctx.signal),
    });
    factory.setDelegation(plane);
  }
  return { factory, plane, execLog, handoffs, registry };
}

test("ToolContextFactory × 委派：off 保持旧路径；on 的 plan 移交后台任务面；route 内联单发并附委派标签", async () => {
  // off：无委派
  const off = setupFactory("off");
  const offRes = await off.factory.execute("travel", { action: "plan", text: "重庆3天" }, { actorId: "a", sessionId: "s", source: "chat", userText: "重庆3天" });
  assert.equal(offRes.ok, true);
  assert.equal(offRes.result.delegation, undefined);
  assert.equal(off.execLog.length, 1);

  // on：plan → 后台面 handoff
  const on = setupFactory("on");
  const planRes = await on.factory.execute("travel", { action: "plan", text: "重庆3天" }, { actorId: "a", sessionId: "s", source: "chat", userText: "重庆3天", chatUserMessageId: "msg-1" });
  assert.equal(planRes.ok, true);
  assert.equal(planRes.result.accepted, true);
  assert.equal(planRes.result.async, true);
  assert.equal(planRes.result.taskId, "task-bg-1");
  assert.equal(on.handoffs.length, 1);
  assert.equal(on.handoffs[0]?.toolName, "travel");
  assert.equal(on.execLog.length, 0, "移交后台面后主线程不得再内联执行");
  assert.equal(on.plane?.stats().handoffs, 1);
  assert.match(String((planRes.result.delegation as { receipt?: string }).receipt), /开始处理|结果/);
  assert.ok(
    !/机酒|专家|已接手|子任务回执/.test(String((planRes.result.delegation as { receipt?: string }).receipt)),
    "移交后台面的回执不得泄露内部角色/流程词",
  );

  // on：route → 内联单发，原字段保留 + delegation 标签
  const routeRes = await on.factory.execute("travel", { action: "route", to: "重庆" }, { actorId: "a", sessionId: "s", source: "chat", userText: "到重庆多远" });
  assert.equal(routeRes.ok, true);
  assert.equal(routeRes.result.durationText, "5小时10分钟");
  assert.equal((routeRes.result.delegation as { agent?: string }).agent, "travel");
  assert.equal((routeRes.result.delegation as { mode?: string }).mode, "inline");
  assert.equal(on.execLog.length, 1, "内联单发只执行一次私有工具");

  // 子 Agent 私有工厂调用（source=subagent）不得再次进入委派
  const inner = await on.factory.execute("travel", { action: "route", to: "成都" }, { actorId: "a", sessionId: "s", source: "subagent" });
  assert.equal(inner.result.delegation, undefined);
  assert.equal(on.execLog.length, 2);

  // 缺必填槽位（plan 无 text）：预检不建工单，交回原处理器即时给补参错误
  const jobsBefore = on.plane!.jobs().all().length;
  const missing = await on.factory.execute("travel", { action: "plan" }, { actorId: "a", sessionId: "s", source: "chat", userText: "规划一下" });
  assert.equal(missing.ok, false);
  assert.equal(missing.result.delegation, undefined);
  assert.equal(on.plane!.jobs().all().length, jobsBefore, "缺参不得建工单（更不能走 async 让用户空等）");

  // 未归属槽位（未知 action）不劫持
  const unknown = await on.factory.execute("travel", { action: "warp" }, { actorId: "a", sessionId: "s", source: "chat" });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.result.delegation, undefined);
});

test("ToolContextFactory × 委派：observe 不改变回执，只累计可省 token", async () => {
  const obs = setupFactory("observe");
  const res = await obs.factory.execute("travel", { action: "plan", text: "重庆3天" }, { actorId: "a", sessionId: "s", source: "chat", userText: "重庆3天" });
  assert.equal(res.ok, true);
  assert.equal(res.result.delegation, undefined);
  assert.match(String(res.result.text), /重庆3日游/);
  assert.equal(obs.plane?.stats().observeCalls, 1);
  assert.ok((obs.plane?.stats().observeSavedTokens ?? 0) > 300);
});

// ───────────────────────────── 8. 原始回执未回归 ─────────────────────────────

test("单发专家：rawOutcome 原样保留，渲染链路字段不丢", async () => {
  const stub = travelToolStub();
  const plane = createDelegationPlane({ mode: "on", invokeTool: stub.invokeTool });
  const res = await plane.invoke({ toolName: "travel.navigate", args: { to: "洪崖洞" }, base: BASE });
  assert.equal(res.kind, "completed");
  if (res.kind !== "completed") return;
  assert.equal(res.rawTool, "travel.navigate");
  assert.equal(res.rawOutcome?.result?.displayNote, "导航卡已下发");
  assert.equal(res.envelope.delivery, "card");
  assert.equal(res.envelope.artifacts[0]?.type, "route");
  assert.equal(stub.calls[0]?.tool, "travel.navigate");
});
// ───────────────────────────── 7. 全量收编：actionTools 路由（2026-12-23） ─────────────────────────────

test("全量收编：默认注册表含 14 个内置专家，24 常驻槽全部有归属或直管", () => {
  const registry = createDefaultAgentRegistry();
  assert.equal(registry.list().length, 14);
  assert.equal(registry.resolveCall({ toolName: "picture", action: "gallery" })?.manifest.id, "picture");
  assert.equal(registry.resolveCall({ toolName: "memory", action: "skill_view" })?.manifest.id, "memory");
  assert.equal(registry.resolveCall({ toolName: "code", action: "browser_open" })?.manifest.id, "code");
  assert.equal(registry.resolveCall({ toolName: "plan", action: "goal_advance" })?.manifest.id, "plan");
  assert.equal(registry.resolveCall({ toolName: "local_service", action: "restaurant_search" })?.manifest.id, "local_service");
  assert.equal(registry.resolveCall({ toolName: "picture", action: "not_an_action" }), null);
});

test("全量收编：actionTools 路由把入口 action 剥掉并转发 forwardAction", async () => {
  const stub = travelToolStub();
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const plane = createDelegationPlane({
    mode: "on",
    invokeTool: async (tool, args, ctx) => {
      calls.push({ tool, args });
      return stub.invokeTool(tool, args, ctx);
    },
  });
  const base = { ...BASE, userText: "看看图库最近的照片" };
  const r1 = await plane.invoke({ toolName: "picture", action: "gallery", args: { action: "gallery", op: "query", page: 1 }, base });
  assert.equal(r1.kind, "completed");
  assert.equal(calls[0]?.tool, "picture.gallery");
  assert.deepEqual(calls[0]?.args, { page: 1, action: "query" });

  const r2 = await plane.invoke({ toolName: "memory", action: "skill_view", args: { action: "skill_view", name: "demo" }, base });
  assert.equal(r2.kind, "completed");
  assert.equal(calls[1]?.tool, "skill.view");
  assert.deepEqual(calls[1]?.args, { name: "demo" });

  const r3 = await plane.invoke({ toolName: "memory", action: "skill_manage", args: { action: "skill_manage", op: "create", name: "demo", doc: "# x" }, base });
  assert.equal(r3.kind, "completed");
  assert.equal(calls[2]?.tool, "skill.manage");
  assert.equal(calls[2]?.args.action, "create");
  assert.equal(calls[2]?.args.name, "demo");

  // 同族复合动作：缺 op / 非法 op 不建工单，直接交回精确错误
  const badOp = await plane.invoke({ toolName: "code", action: "browser_control", args: { action: "browser_control", op: "fly" }, base });
  assert.equal(badOp.kind, "rejected");
  assert.ok(String((badOp as { errors?: string[] }).errors?.join(" ")).includes("可用：back/forward/reload/stop/home"));

  // travel 专家面只保留 2 个可调用工具，25 个底层 skill 隐藏但归属 travel
  const travelManifest = createDefaultAgentRegistry().get("travel");
  assert.equal(travelManifest?.tools.length, 2);
  assert.ok((travelManifest?.hiddenTools?.length ?? 0) >= 20);
});
