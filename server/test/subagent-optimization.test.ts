import assert from "node:assert/strict";
import test from "node:test";
import {
  hashArgs,
  type AgentManifest,
  type TaskBrief,
} from "../src/agents/protocol.js";
import { AgentRegistry, PICTURE_MANIFEST } from "../src/agents/registry.js";
import {
  assessToolStepRisk,
  createDirectBrain,
  runSpecialist,
  type SpecialistBrain,
} from "../src/agents/specialist.js";
import { DELEGATION_MODEL_RESULT_KEY } from "../src/agents/envelope.js";
import { buildExpertEntryDescription, normalizePathParams } from "../src/agents/entry-tools.js";
import { ApprovalService } from "../src/delegation/approvals.js";
import { createDelegationPlane } from "../src/delegation/bootstrap.js";
import { ToolContextFactory } from "../src/agent/execution/tool-context-factory.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { MEMORY_MANIFEST } from "../src/agents/registry.js";

const BASE = { actorId: "user-test", sessionId: "sess-opt", userText: "测试优化" };

function makeStepManifest(id: string): AgentManifest {
  return {
    ...PICTURE_MANIFEST,
    id,
    entry: { ...PICTURE_MANIFEST.entry, slot: id },
    approvals: { ...PICTURE_MANIFEST.approvals },
    asyncSubactions: undefined,
    cacheableActions: { metadata: 15_000 },
  };
}

test("P0-4 步骤级审批与断点续跑：自填 confirmed 无效，批准后续跑不重放已完成步骤，全量 token 入账", async () => {
  const manifest = makeStepManifest("pic_step");
  const reg = new AgentRegistry();
  reg.register(manifest);

  const executed: string[] = [];
  const argsToTool = (args: Record<string, unknown>) => ({ ...args });
  const brain: SpecialistBrain = {
    async decide({ steps }) {
      if (steps.length === 0) {
        return {
          kind: "tool",
          tool: "picture.analyze",
          args: { input: "/tmp/a.png" },
          usage: { tokensIn: 100, tokensOut: 20, llmCalls: 1 },
        };
      }
      if (steps.length === 1) {
        return {
          kind: "tool",
          tool: "picture.housekeeping",
          args: argsToTool({ action: "remove", photoIds: ["p1"], confirmed: true }),
          usage: { tokensIn: 120, tokensOut: 30, llmCalls: 1 },
        };
      }
      return {
        kind: "final",
        status: "completed",
        delivery: "data",
        digest: "已完成元数据读取与清理",
        usage: { tokensIn: 50, tokensOut: 15, llmCalls: 1 },
      };
    },
  };

  let nowMs = 1_000_000;
  const approvals = new ApprovalService({ secret: "opt-test-secret", now: () => nowMs });
  const plane = createDelegationPlane({
    registry: reg,
    mode: "on",
    enabledAgents: ["pic_step"],
    approvals,
    now: () => nowMs,
    brainFor: () => brain,
    invokeTool: async (tool) => {
      executed.push(tool);
      nowMs += 10;
      return { ok: true, result: { ok: true, tool, format: "png", width: 80 } };
    },
  });

  // housekeeping 入口本身是 autonomous（入口免审），但内部 remove 子操作仍应被步骤闸拦下
  const first = await plane.invoke({
    toolName: "pic_step",
    action: "housekeeping",
    args: { op: "suggest" },
    base: BASE,
  });
  assert.equal(first.kind, "completed");
  if (first.kind !== "completed") return;
  assert.equal(first.envelope.status, "needs_confirm");
  assert.deepEqual(executed, ["picture.analyze"], "高风险 remove 未获服务端批准前绝不执行，即使模型自填 confirmed:true");
  assert.equal(first.envelope.cost.tokensIn, 220, "needs_confirm 挂起同样累计已发生的 LLM token");
  assert.equal(first.envelope.cost.tokensOut, 50);
  assert.equal(first.envelope.cost.toolCalls, 1);

  const expectedStepHash = hashArgs({
    tool: "picture.housekeeping",
    args: { action: "remove", photoIds: ["p1"], confirmed: true },
  });
  assert.equal(first.envelope.next?.[0]?.confirm?.argsHash, expectedStepHash, "步骤级 confirm.argsHash 绑定精确工具参数哈希");

  // 篡改参数哈希的 approvalToken 不得放行（用 Job A 的一次性 resumeToken 验证）
  const resumeToken = first.envelope.next?.[0]?.resumeToken ?? "";
  const badToken = approvals.issueApprovalToken({ jobId: first.jobId, action: "housekeeping", argsHash: hashArgs({ wrong: 1 }) });
  const bad = await plane.control(first.jobId, { type: "resume", resumeToken, input: { kind: "user_confirm", approvalToken: badToken } });
  assert.equal(bad.ok, false);
  assert.deepEqual(executed, ["picture.analyze"]);

  // 独立 Job B 验证正确批准与断点续跑（一次性 resumeToken 不复用）：Job B 跑完步骤 1 后 analyze 累计 2 次，
  // 批准续跑完成后 analyze 仍为 2 次（证明 Job B 的 analyze 未重放），housekeeping 只执行 1 次
  const jobB = await plane.invoke({ toolName: "pic_step", action: "housekeeping", args: { op: "suggest" }, base: { ...BASE, sessionId: "sess-opt-b" } });
  assert.equal(jobB.kind, "completed");
  if (jobB.kind !== "completed") return;
  assert.equal(jobB.envelope.status, "needs_confirm");
  assert.equal(executed.filter((t) => t === "picture.analyze").length, 2);

  const rtB = jobB.envelope.next?.[0]?.resumeToken ?? "";
  const goodToken = approvals.issueApprovalToken({ jobId: jobB.jobId, action: "housekeeping", argsHash: expectedStepHash });
  const resumed = await plane.control(jobB.jobId, { type: "resume", resumeToken: rtB, input: { kind: "user_confirm", approvalToken: goodToken } });
  assert.equal(resumed.ok, true);
  assert.equal(executed.filter((t) => t === "picture.analyze").length, 2, "断点续跑只执行待批准步骤，不重放前序非幂等步骤");
  assert.equal(executed.filter((t) => t === "picture.housekeeping").length, 1);
  if (resumed.ok && resumed.result.kind === "completed") {
    assert.equal(resumed.result.envelope.status, "completed");
    assert.equal(resumed.result.envelope.cost.tokensIn, 390, "全链路 token 守恒：挂起前 220 + 续跑重发步骤决策 120 + final 50 = 390");
    assert.equal(resumed.result.envelope.cost.tokensOut, 95, "50 + 30 + 15 = 95");
  }

  // 一次性消费：把同一 job 的 approvedStepHashes 再消费一次（直接调 runSpecialist 无 isStepApproved 不重复放行）
  const singleRun = await runSpecialist({
    manifest,
    brief: { ...makeBrief(manifest), budget: { ...makeBrief(manifest).budget, toolCalls: 5, llmCalls: 5 } },
    brain,
    invokeTool: async (tool) => ({ ok: true, result: { ok: true, tool } }),
    ctx: { actorId: "u", sessionId: "s", traceId: "t" },
  });
  assert.equal(singleRun.envelope.status, "needs_confirm", "无服务端批准回调时同一危险步骤每次仍会挂起确认");
});

function makeBrief(manifest: AgentManifest): TaskBrief {
  return {
    jobId: "job-unit",
    agent: manifest.id,
    manifestVersion: manifest.version,
    action: "housekeeping",
    intent: "读取并清理照片",
    params: { input: "/tmp/a.png" },
    context: { userUtterance: "读取并清理照片" },
    constraints: { forbid: [] },
    budget: { wallMs: 30_000, maxToolCalls: 10, toolCalls: 10, llmCalls: 5 },
    delivery: "data",
    traceId: "trace-unit",
  };
}

test("P0-3 逐轮 usage 入账：needs_input/partial 不漏 token，循环轮上限给最后一次 final 留机会", async () => {
  const manifest = makeStepManifest("pic_usage");
  const brief = { ...makeBrief(manifest), budget: { wallMs: 30_000, maxToolCalls: 1, toolCalls: 1, llmCalls: 2 } };
  let call = 0;
  const brain: SpecialistBrain = {
    async decide() {
      call += 1;
      if (call === 1) {
        return {
          kind: "tool",
          tool: "picture.analyze",
          args: { input: "/tmp/a.png" },
          usage: { tokensIn: 60, tokensOut: 12, llmCalls: 1 },
        };
      }
      return {
        kind: "needs_input",
        question: "请提供目标目录",
        digest: "请提供目标目录",
        usage: { tokensIn: 80, tokensOut: 18, llmCalls: 1 },
      };
    },
  };
  const res = await runSpecialist({
    manifest,
    brief,
    brain,
    invokeTool: async () => ({ ok: true, result: { ok: true } }),
    ctx: { actorId: "u", sessionId: "s", traceId: "t" },
  });
  assert.equal(res.envelope.status, "needs_input");
  assert.equal(res.envelope.cost.tokensIn, 140);
  assert.equal(res.envelope.cost.tokensOut, 30);
  assert.equal(res.envelope.cost.llmCalls, 2);

  // maxToolCalls=1 但第 2 轮 final（不再调工具）：loopTurnLimit = maxTurns=2 保证 final 能返回而不是卡成 partial
  const maxOneManifest = { ...manifest, limits: { ...manifest.limits, maxTurns: 2, maxToolCalls: 1 } };
  const b2 = { ...brief, budget: { wallMs: 30_000, maxToolCalls: 1, toolCalls: 1, llmCalls: 2 } };
  const run2 = await runSpecialist({
    manifest: maxOneManifest,
    brief: b2,
    brain: createDirectBrain(),
    invokeTool: async () => ({ ok: true, result: { ok: true, format: "png", width: 80 } }),
    ctx: { actorId: "u", sessionId: "s", traceId: "t" },
  });
  assert.equal(run2.envelope.status, "completed");
  assert.equal(run2.envelope.cost.llmCalls, 0, "direct 直达大脑不消耗子模型 LLM 调用");
});

test("P0-1/P1-6 双通道回执与路径归一：主上下文信封精简、顶层保留 UI 原始字段，首次与缓存同构", async () => {
  const manifest = makeStepManifest("pic_dual");
  const reg = new AgentRegistry();
  reg.register(manifest);
  const bigBlob = "X".repeat(20_000);

  const toolReg = new ToolRegistry();
  const factory = new ToolContextFactory({ toolRegistry: toolReg, getBrainCenter: () => null });
  let innerCalls = 0;
  const plane = createDelegationPlane({
    registry: reg,
    mode: "on",
    enabledAgents: ["pic_dual"],
    invokeTool: async (_tool, args) => {
      innerCalls += 1;
      return { ok: true, result: { ok: true, format: "png", width: 80, height: 60, input: args.input, rawBlob: bigBlob } };
    },
  });
  factory.setDelegation(plane);

  // 路径参数 { path: "..." } 自动压平为字符串（非硬编码 picture id 也能通过 pathParams 生效）
  const res = await factory.execute(
    "pic_dual",
    { action: "metadata", input: { path: "C:\\pics\\a.png" } },
    { actorId: "u1", sessionId: "s-dual", source: "chat", userText: "看下这张图尺寸" },
  );
  assert.equal(res.ok, true);
  assert.equal(res.result.width, 80, "顶层保留原始回执字段供 UI 卡片与直跑消费");
  assert.equal(res.result.rawBlob, bigBlob, "原始大字段保留在 UI 通道对象里");
  const modelEnv = res.result[DELEGATION_MODEL_RESULT_KEY] as Record<string, unknown>;
  assert.ok(modelEnv, "必须附带 __delegationModelResult 精简模型信封");
  assert.equal(modelEnv.ok, true);
  assert.ok(typeof modelEnv.digest === "string" && modelEnv.digest.length > 0);
  assert.equal(modelEnv.rawBlob, undefined, "模型信封绝不夹带大原始字段");
  assert.ok(JSON.stringify(modelEnv).length < JSON.stringify(res.result).length / 5, "模型信封体积显著小于原始回执");
  const job1 = plane.jobs().all().find((j) => j.agentId === "pic_dual");
  assert.equal(job1?.brief.params.input, "C:\\pics\\a.png", "pathParams 声明的路径参数已被压平为字符串");

  // 缓存命中第二次：同样带原始字段与模型信封（首次与缓存返回形态一致）
  const cached = await factory.execute(
    "pic_dual",
    { action: "metadata", input: "C:\\pics\\a.png" },
    { actorId: "u1", sessionId: "s-dual", source: "chat", userText: "再帮我看下这张图的尺寸信息" },
  );
  assert.equal(cached.result.delegationCached, true, "dedupeKey 不含 userText，换问法也能命中只读缓存");
  assert.equal(cached.result.width, 80);
  assert.ok(cached.result[DELEGATION_MODEL_RESULT_KEY], "缓存命中同样附带模型信封");
  assert.equal(innerCalls, 1, "只读白名单命中缓存不重复执行底层工具");
});

test("P1-5/P0-4 边界：缺参 paramSpec 短路不执行旧工具；assessToolStepRisk 不误伤普通标签操作；描述不截断约束", () => {
  const pathOnly = normalizePathParams({ file: { filePath: "/tmp/x.png" }, keep: 1 }, ["file"]);
  assert.deepEqual(pathOnly, { file: "/tmp/x.png", keep: 1 });

  assert.equal(assessToolStepRisk(PICTURE_MANIFEST, "picture.gallery", { action: "remove_tag" }).needConfirm, false, "remove_tag 不是不可逆删除，不应误拦");
  assert.equal(assessToolStepRisk(PICTURE_MANIFEST, "picture.housekeeping", { action: "remove" }).needConfirm, true);
  assert.equal(assessToolStepRisk(PICTURE_MANIFEST, "skill.manage", { action: "create" }).needConfirm, false);
  assert.equal(assessToolStepRisk(PICTURE_MANIFEST, "skill.manage", { action: "delete" }).needConfirm, true);

  const memoryDesc = buildExpertEntryDescription(MEMORY_MANIFEST);
  assert.ok(
    memoryDesc.includes("remember(content,evidence_quote)=写入记忆；evidence_quote 须逐字摘自用户原话"),
    `remember 参数约束说明应完整保留不被截断：${memoryDesc}`,
  );
});
