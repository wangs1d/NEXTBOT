/**
 * 委派面 telemetry 观测快照测试（2026-12-23 P1）。
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { AgentManifest } from "../src/agents/protocol.js";
import { AgentRegistry, TRAVEL_MANIFEST } from "../src/agents/registry.js";
import { ApprovalService } from "../src/delegation/approvals.js";
import { createDelegationPlane } from "../src/delegation/bootstrap.js";

const BASE = { actorId: "actor-1", sessionId: "sess-1", userText: "帮我处理一下", parentTurnId: "turn-1" };

test("telemetry：空面快照全零；完成后统计状态/耗时/token/待确认数", async () => {
  const registry = new AgentRegistry();
  const travel: AgentManifest = {
    ...TRAVEL_MANIFEST,
    id: "traveldemo",
    entry: { slot: "traveldemo", actions: ["plan", "pay"] },
    tools: ["traveldemo"],
    toolAliases: undefined,
    deliveryByAction: { plan: "data", pay: "action" },
    approvals: { autonomous: ["plan"], needsUserConfirm: ["pay"], forbidden: [] },
    asyncActions: [],
  };
  registry.register(travel);
  let t = Date.now();
  const plane = createDelegationPlane({
    registry,
    mode: "on",
    enabledAgents: ["traveldemo"],
    approvals: new ApprovalService({ secret: "s", now: () => t }),
    now: () => t,
    invokeTool: async () => {
      t += 15;
      return { ok: true, result: { ok: true, summary: "行程已生成" } };
    },
  });

  const empty = plane.telemetry();
  assert.equal(empty.jobs.total, 0);
  assert.equal(empty.jobs.pendingApprovals, 0);
  assert.equal(empty.latencyMs.samples, 0);
  assert.equal(empty.tokens.total, 0);
  assert.equal(empty.mode, "on");
  assert.equal(empty.enabledAgents, 1);
  assert.ok(empty.brainMode === "multi" || empty.brainMode === "direct");

  // 1) 完成一条（直接单发）
  const done = await plane.invoke({ toolName: "traveldemo", action: "plan", args: { action: "plan", text: "上海到重庆3天" }, base: BASE });
  assert.equal(done.kind, "completed");
  // 2) 挂起一条待确认
  const pending = await plane.invoke({ toolName: "traveldemo", action: "pay", args: { action: "pay", orderId: "o-1" }, base: BASE });
  assert.equal(pending.kind, "completed");

  const snap = plane.telemetry();
  assert.equal(snap.jobs.total, 2);
  assert.equal(snap.jobs.byStatus.completed, 1);
  assert.equal(snap.jobs.byStatus.confirm_required, 1);
  assert.equal(snap.jobs.pendingApprovals, 1);
  assert.equal(snap.events.confirmRequired, 1);
  assert.ok(snap.latencyMs.samples >= 1);
  assert.ok(snap.latencyMs.max >= 15, `耗时应反映工具执行推进（实际 ${snap.latencyMs.max}）`);
  assert.ok(snap.latencyMs.p50 >= 0 && snap.latencyMs.p95 >= snap.latencyMs.p50);
  // 快照不泄露凭据
  assert.equal(JSON.stringify(snap).includes("resumeToken"), false);
  assert.equal(JSON.stringify(snap).includes("approvalToken"), false);

  // 3) 批准后待确认数归零、状态转 completed
  const resolved = await plane.resolvePendingApproval("actor-1", pending.kind === "completed" ? pending.jobId : "", "approve");
  assert.equal(resolved.ok, true);
  const after = plane.telemetry();
  assert.equal(after.jobs.pendingApprovals, 0);
  assert.equal(after.jobs.byStatus.completed, 2);
  assert.equal(after.jobs.byStatus.confirm_required, undefined);
});