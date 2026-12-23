/**
 * 第三轮 · 审批流接线探针（P0-2）
 * 实测：专家 confirm_required 工单 → /api/approvals 收件箱（source=delegation）→ 批准续跑 / 拒绝，
 * 以及越权、重复确认、过期三条安全路径。输出 JSON 供文档引用。
 */
import type { AgentManifest } from "../src/agents/protocol.js";
import { AgentRegistry, TRAVEL_MANIFEST } from "../src/agents/registry.js";
import { ApprovalService } from "../src/delegation/approvals.js";
import { createDelegationPlane } from "../src/delegation/bootstrap.js";
import { ApprovalInboxService } from "../src/services/approval-inbox-service.js";

const manifest: AgentManifest = {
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

async function main() {
  const registry = new AgentRegistry();
  registry.register(manifest);
  let executed = 0;
  const nowRef = { t: Date.now() };
  const approvals = new ApprovalService({ secret: "bench-secret", now: () => nowRef.t });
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
  const inbox = new ApprovalInboxService({ delegationPlane: plane });
  const base = { actorId: "actor-1", sessionId: "sess-1", userText: "帮我付这个订单", parentTurnId: "turn-1" };
  const args = { action: "pay", orderId: "o-1", amount: "12.5" };

  const t0 = performance.now();
  const first = await plane.invoke({ toolName: "paydemo", action: "pay", args, base });
  const tInvoke = performance.now() - t0;
  const statusAfterInvoke = plane.jobs().get(first.jobId)?.status ?? "missing";
  const beforeExecuted = executed;

  const t1 = performance.now();
  const list = await inbox.list("actor-1");
  const tList = performance.now() - t1;

  const intruder = await inbox.resolve("actor-2", "delegation", first.jobId, "approve");
  const afterIntruder = executed;

  const t2 = performance.now();
  const approved = await inbox.resolve("actor-1", "delegation", first.jobId, "approve");
  const tApprove = performance.now() - t2;
  const afterApprove = executed;

  const repeat = await inbox.resolve("actor-1", "delegation", first.jobId, "approve");
  const afterRepeat = executed;
  const listAfter = await inbox.list("actor-1");

  // 拒绝路径
  const second = await plane.invoke({ toolName: "paydemo", action: "pay", args: { ...args, orderId: "o-2" }, base });
  const declined = await inbox.resolve("actor-1", "delegation", second.jobId, "decline");
  const afterDecline = executed;
  const declineStatus = plane.jobs().get(second.jobId)?.status;

  // 过期路径
  const third = await plane.invoke({ toolName: "paydemo", action: "pay", args: { ...args, orderId: "o-3" }, base });
  nowRef.t += 31 * 60 * 1000;
  const listExpired = await inbox.list("actor-1");
  const expired = await inbox.resolve("actor-1", "delegation", third.jobId, "approve");
  const afterExpired = executed;

  const report = {
    at: new Date().toISOString(),
    confirmLink: {
      statusAfterInvoke,
      sideEffectsBeforeConfirm: beforeExecuted,
      sideEffectsAfterIntruder: afterIntruder,
      sideEffectsAfterApprove: afterApprove,
      sideEffectsAfterRepeat: afterRepeat,
      sideEffectsAfterDecline: afterDecline,
      sideEffectsAfterExpired: afterExpired,
    },
    inbox: {
      itemsVisible: list.items.length,
      itemSource: list.items[0]?.source,
      itemSpend: list.items[0]?.spend,
      itemsVisibleAfterApprove: listAfter.items.length,
      itemsVisibleAfterExpire: listExpired.items.length,
      leaksResumeToken: JSON.stringify(list.items).includes("resumeToken"),
    },
    decisions: {
      intruder: intruder.ok,
      approve: { ok: approved.ok, detail: approved.detail },
      repeat: { ok: repeat.ok, detail: repeat.detail },
      decline: { ok: declined.ok, detail: declined.detail, jobStatus: declineStatus },
      expired: { ok: expired.ok, detail: expired.detail },
    },
    latencyMs: {
      invokeToConfirmRequired: Number(tInvoke.toFixed(3)),
      inboxList: Number(tList.toFixed(3)),
      approveToExecuted: Number(tApprove.toFixed(3)),
    },
    manifestRestoredNeedsConfirm: {
      shopping: ["order_place", "order_cancel", "pay_submit"],
      payment: ["pay", "confirm", "refund", "merchant_create", "revoke_authorization"],
      finance: ["pay_bill"],
      local_service: ["restaurant_book", "restaurant_cancel", "home_service_book", "home_service_reschedule", "home_service_cancel"],
      ride: ["book", "cancel"],
    },
  };
  console.log(JSON.stringify(report, null, 2));
}

void main();