import assert from "node:assert/strict";
import test from "node:test";
import type { AgentManifest } from "../src/agents/protocol.js";
import { AgentRegistry, TRAVEL_MANIFEST } from "../src/agents/registry.js";
import { ApprovalService } from "../src/delegation/approvals.js";
import { createDelegationPlane } from "../src/delegation/bootstrap.js";
import { ApprovalInboxService } from "../src/services/approval-inbox-service.js";

const BASE = { actorId: "actor-1", sessionId: "sess-1", userText: "帮我付一下这个订单", parentTurnId: "turn-1" };

const PAY_MANIFEST: AgentManifest = {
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

function makeSetup() {
  const registry = new AgentRegistry();
  registry.register(PAY_MANIFEST);
  let executed = 0;
  const nowRef = { t: Date.now() };
  const approvals = new ApprovalService({ secret: "test-secret", now: () => nowRef.t });
  const plane = createDelegationPlane({
    registry,
    mode: "on",
    enabledAgents: ["paydemo"],
    approvals,
    now: () => nowRef.t,
    invokeTool: async () => {
      executed += 1;
      return { ok: true, result: { ok: true, orderId: "pay-1", summary: "支付成功 ¥12.5" } };
    },
  });
  const args = { action: "pay", orderId: "o-1", amount: "12.5" };
  return { plane, approvals, nowRef, executed: () => executed, args };
}

// ───────────────────────────── 1. 面内审批收件箱方法 ─────────────────────────────

test("审批收件箱：confirm_required 工单可列出且不暴露 resumeToken；仅归属人可见、过期后消失", async () => {
  const { plane, nowRef, args } = makeSetup();
  const first = await plane.invoke({ toolName: "paydemo", action: "pay", args, base: BASE });
  assert.equal(first.kind, "completed");
  assert.equal(plane.jobs().get(first.jobId)?.status, "confirm_required");

  const mine = plane.listPendingApprovals("actor-1");
  assert.equal(mine.length, 1);
  assert.equal(mine[0]!.jobId, first.jobId);
  assert.equal(mine[0]!.agentId, "paydemo");
  assert.equal(mine[0]!.agent, "支付演示");
  assert.equal(mine[0]!.action, "pay");
  assert.equal(mine[0]!.title, "支付演示·pay");
  assert.ok(mine[0]!.summary.length > 0);
  assert.equal("resumeToken" in (mine[0] as Record<string, unknown>), false, "列表条目不得带续跑凭据");
  assert.equal(JSON.stringify(mine).includes("resumeToken"), false);

  // 他人不可见
  assert.equal(plane.listPendingApprovals("actor-2").length, 0);

  // 过期后列表自动消失
  nowRef.t += 31 * 60 * 1000;
  assert.equal(plane.listPendingApprovals("actor-1").length, 0);
});

test("审批收件箱：approve → 面内签发 token 并只执行一次；重复确认与越权均失败", async () => {
  const { plane, executed, args } = makeSetup();
  const first = await plane.invoke({ toolName: "paydemo", action: "pay", args, base: BASE });
  assert.equal(executed(), 0, "确认前不得执行副作用动作");

  // 越权 actor
  const intruder = await plane.resolvePendingApproval("actor-2", first.jobId, "approve");
  assert.equal(intruder.ok, false);
  assert.equal(executed(), 0, "越权批准不得触发执行");

  // 归属人批准 → 执行一次
  const ok = await plane.resolvePendingApproval("actor-1", first.jobId, "approve");
  assert.equal(ok.ok, true);
  assert.match(ok.detail ?? "", /支付成功|¥12\.5/);
  assert.equal(executed(), 1);
  assert.equal(plane.jobs().get(first.jobId)?.status, "completed");

  // 重复确认（token 一次性 / 状态已变）→ 失败且不重复执行
  const again = await plane.resolvePendingApproval("actor-1", first.jobId, "approve");
  assert.equal(again.ok, false);
  assert.equal(executed(), 1);
  assert.equal(plane.listPendingApprovals("actor-1").length, 0);
});

test("审批收件箱：decline → 不执行副作用且工单转 cancelled；不存在/过期工单解析失败", async () => {
  const { plane, executed, nowRef, args } = makeSetup();
  const first = await plane.invoke({ toolName: "paydemo", action: "pay", args, base: BASE });
  const declined = await plane.resolvePendingApproval("actor-1", first.jobId, "decline");
  assert.equal(declined.ok, true);
  assert.equal(executed(), 0, "拒绝后不得执行");
  const job = plane.jobs().get(first.jobId);
  assert.equal(job?.status, "cancelled");
  assert.equal(job?.envelope?.status, "cancelled");
  assert.equal(plane.listPendingApprovals("actor-1").length, 0);

  // 不存在
  const missing = await plane.resolvePendingApproval("actor-1", "no-such-job", "approve");
  assert.equal(missing.ok, false);

  // 过期
  const second = await plane.invoke({ toolName: "paydemo", action: "pay", args: { ...args, orderId: "o-9" }, base: BASE });
  nowRef.t += 31 * 60 * 1000;
  const expired = await plane.resolvePendingApproval("actor-1", second.jobId, "approve");
  assert.equal(expired.ok, false);
  assert.match(expired.detail ?? "", /过期/);
  assert.equal(executed(), 0);
});

// ───────────────────────────── 2. 统一收件箱 service 接线 ─────────────────────────────

test("ApprovalInboxService：delegation 来源进收件箱（spend=true）且 resolve 可批准/拒绝", async () => {
  const { plane, executed, args } = makeSetup();
  const inbox = new ApprovalInboxService({ delegationPlane: plane });

  const first = await plane.invoke({ toolName: "paydemo", action: "pay", args, base: BASE });
  const snapshot = await inbox.list("actor-1");
  assert.equal(snapshot.items.length, 1);
  const item = snapshot.items[0]!;
  assert.equal(item.id, first.jobId);
  assert.equal(item.source, "delegation");
  assert.equal(item.kind, "delegation_confirm");
  assert.equal(item.spend, true);
  assert.match(item.title, /^需要确认：/);
  assert.equal(item.payload.jobId, first.jobId);
  assert.equal(item.payload.agentId, "paydemo");
  assert.equal(item.payload.action, "pay");
  // 他人收件箱看不到
  assert.equal((await inbox.list("actor-2")).items.length, 0);

  // 越权 resolve 不生效
  const bad = await inbox.resolve("actor-2", "delegation", first.jobId, "approve");
  assert.equal(bad.ok, false);
  assert.equal(executed(), 0);

  // 归属人批准 → 走既有 control 续跑并执行
  const approved = await inbox.resolve("actor-1", "delegation", first.jobId, "approve");
  assert.equal(approved.ok, true);
  assert.equal(executed(), 1);
  assert.equal((await inbox.list("actor-1")).items.length, 0, "解析后不再挂在收件箱");

  // 第二条：拒绝
  const second = await plane.invoke({ toolName: "paydemo", action: "pay", args: { ...args, orderId: "o-2" }, base: BASE });
  assert.equal((await inbox.list("actor-1")).items.length, 1);
  const declined = await inbox.resolve("actor-1", "delegation", second.jobId, "decline");
  assert.equal(declined.ok, true);
  assert.equal(executed(), 1, "拒绝不执行");
  assert.equal(plane.jobs().get(second.jobId)?.status, "cancelled");

  // 未装配 plane 时 source=delegation 明确报错
  const bare = new ApprovalInboxService({});
  assert.equal((await bare.resolve("actor-1", "delegation", second.jobId, "approve")).ok, false);
});

test("生产 manifest：关键资金/外部写动作已恢复 needsUserConfirm 且不与 autonomous 冲突", async () => {
  const { createDefaultAgentRegistry } = await import("../src/agents/registry.js");
  const reg = createDefaultAgentRegistry();
  const expectConfirm: Record<string, string[]> = {
    shopping: ["order_place", "order_cancel", "pay_submit"],
    payment: ["pay", "confirm", "refund", "merchant_create", "revoke_authorization"],
    finance: ["pay_bill"],
    local_service: ["restaurant_book", "restaurant_cancel", "home_service_book", "home_service_reschedule", "home_service_cancel"],
    ride: ["book", "cancel"],
  };
  for (const [agentId, actions] of Object.entries(expectConfirm)) {
    const m = reg.get(agentId);
    assert.ok(m, `缺少专家 ${agentId}`);
    for (const a of actions) {
      assert.ok(m!.approvals.needsUserConfirm.includes(a), `${agentId}.${a} 应在 needsUserConfirm`);
      assert.equal(m!.approvals.autonomous.includes(a), false, `${agentId}.${a} 不得同时在 autonomous`);
    }
  }
});