// 出口确认卡接入待确认收件箱（2026-12-25）：ask 生成挂起 → 收件箱可见 →
// 批准后一次性放行并续跑原工具；拒绝则作废。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ApprovalInboxService } from "../src/services/approval-inbox-service.js";
import { EgressPolicyService } from "../src/security/egress-policy.js";

test("出口 ask 进入确认收件箱：批准续跑一次、拒绝作废", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nextbot-egress-inbox-"));
  const egress = new EgressPolicyService({
    grantsPath: join(dir, "caps.json"),
    auditPath: join(dir, "audit.ndjson"),
    pendingPath: join(dir, "pending.json"),
  });
  try {
    let executions = 0;
  const executed: string[] = [];
  const inbox = new ApprovalInboxService({
    egressPlane: egress,
    egressExecutor: async (_actorId, pending) => {
      // 模拟真实续跑：工具执行边界再次经过出口策略，消费批准时签发的一次性 grant
      const decision = egress.authorize({
        actorId: "u1",
        sessionId: pending.sessionId,
        tool: pending.tool,
        action: pending.action,
        risk: pending.risk,
        requiresApproval: true,
        args: pending.args,
      });
      assert.equal(decision.action, "allow");
      executed.push(`${pending.label}:${JSON.stringify(pending.args ?? {})}`);
      executions += 1;
      return { ok: true, detail: `${pending.label} 已执行` };
    },
  });

  const ask = egress.authorize({
    actorId: "u1",
    sessionId: "s1",
    tool: "payment",
    action: "refund",
    risk: "money",
    args: { action: "refund", intentId: "i1" },
    userText: "退一下昨天那笔",
  });
  assert.equal(ask.action, "ask");
  assert.ok(ask.approvalId);

  const snapshot = await inbox.list("u1");
  const card = snapshot.items.find((i) => i.source === "egress");
  assert.ok(card, "出口 ask 应出现在待确认收件箱");
  assert.equal(card!.id, ask.approvalId);
  assert.equal(card!.spend, true);
  assert.equal(card!.title, "需要确认：payment.refund");
  assert.equal(JSON.stringify(card!.payload).includes("intentId"), false, "payload 不暴露动作参数");

  // 别人批准无效
  const intruder = await inbox.resolve("u2", "egress", card!.id, "approve");
  assert.equal(intruder.ok, false);
  assert.equal(executions, 0);

  const approved = await inbox.resolve("u1", "egress", card!.id, "approve");
  assert.equal(approved.ok, true);
  assert.match(approved.detail ?? "", /已批准并执行/);
  assert.equal(executions, 1);
  assert.deepEqual(executed, ['payment.refund:{"action":"refund","intentId":"i1"}']);

  // 批准只放行一次：下一次同动作仍回到确认
  const again = egress.authorize({
    actorId: "u1",
    sessionId: "s1",
    tool: "payment",
    action: "refund",
    risk: "money",
    args: { action: "refund", intentId: "i1" },
  });
  assert.equal(again.action, "ask");

  // 拒绝作废
  const declined = await inbox.resolve("u1", "egress", again.approvalId!, "decline");
  assert.equal(declined.ok, true);
  assert.equal(egress.listPending("u1").length, 0);
  assert.equal((await inbox.list("u1")).items.some((i) => i.source === "egress"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});