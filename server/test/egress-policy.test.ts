// 出口策略（2026-12-11，Sentinel 式）：读放行、花钱/不可逆必须有授权。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { EgressPolicyService } from "../src/security/egress-policy.js";

const T0 = new Date(2026, 11, 11, 11, 0, 0).getTime();

function withEnv<T>(patch: Record<string, string | undefined>, fn: () => T): T {
  const before: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(patch)) {
    before[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("读操作直接放行；花钱动作没有授权时询问", () => {
  withEnv({ EGRESS_POLICY_MODE: "enforce", EGRESS_POLICY_ENFORCE_WRITES: undefined }, () => {
    const dir = mkdtempSync(join(tmpdir(), "nextbot-egress-"));
    try {
      const policy = new EgressPolicyService(
        { grantsPath: join(dir, "caps.json"), auditPath: join(dir, "audit.ndjson") },
        () => T0,
      );
      const read = policy.authorize({ actorId: "u1", tool: "calendar", action: "list_tasks", risk: "read_only" });
      assert.equal(read.action, "allow");

      const pay = policy.authorize({ actorId: "u1", tool: "alipay.pay", risk: "money" });
      assert.equal(pay.action, "ask");

      // 用户授权一次 → 放行一次，用掉后回到询问
      policy.grant({ actorId: "u1", tool: "alipay.pay", scope: "once" });
      assert.equal(policy.authorize({ actorId: "u1", tool: "alipay.pay", risk: "money" }).action, "allow");
      assert.equal(policy.authorize({ actorId: "u1", tool: "alipay.pay", risk: "money" }).action, "ask");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("自带用户确认流程的支付/下单动作放行到工具自己的确认卡，不硬拦", () => {
  withEnv({ EGRESS_POLICY_MODE: "enforce", EGRESS_POLICY_ENFORCE_WRITES: undefined }, () => {
    const dir = mkdtempSync(join(tmpdir(), "nextbot-egress-"));
    try {
      const policy = new EgressPolicyService(
        { grantsPath: join(dir, "caps.json"), auditPath: join(dir, "audit.ndjson") },
        () => T0,
      );
      // 两阶段/工具内确认（payment.pay / shopping.order_place / ride_hailing.book / alipay.*）
      const pay = policy.authorize({
        actorId: "u1",
        tool: "payment",
        action: "pay",
        risk: "money",
        inToolApproval: true,
      });
      assert.equal(pay.action, "allow");
      assert.equal(pay.reason, "in_tool_approval");
      // 无自带确认的敏感动作仍按无授权询问
      const bare = policy.authorize({ actorId: "u1", tool: "payment", action: "refund", risk: "money" });
      assert.equal(bare.action, "ask");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("授权按 actor/工具/动作隔离；session 授权只对同一会话生效", () => {
  withEnv({ EGRESS_POLICY_MODE: "enforce", EGRESS_POLICY_ENFORCE_WRITES: undefined }, () => {
    const dir = mkdtempSync(join(tmpdir(), "nextbot-egress-"));
    try {
      const policy = new EgressPolicyService({ grantsPath: join(dir, "caps.json") }, () => T0);
      policy.grant({ actorId: "u1", tool: "phone.*", scope: "session", sessionId: "s1" });
      assert.equal(
        policy.authorize({ actorId: "u1", tool: "phone.dial", risk: "write", sessionId: "s1" }).action,
        "allow",
      );
      assert.equal(
        policy.authorize({ actorId: "u1", tool: "phone.dial", risk: "write", sessionId: "s2" }).action,
        "allow",
        "write 默认放行（未收紧），不应被 session 授权影响",
      );
      // money 动作仍必须授权
      assert.equal(policy.authorize({ actorId: "u1", tool: "phone.dial", risk: "money", sessionId: "s2" }).action, "ask");
      assert.equal(policy.authorize({ actorId: "u2", tool: "phone.dial", risk: "money", sessionId: "s1" }).action, "ask");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("audit 模式只记录不拦截；deny 名单始终拒绝", () => {
  withEnv({ EGRESS_POLICY_MODE: "audit", EGRESS_DENY_TOOLS: undefined }, () => {
    const dir = mkdtempSync(join(tmpdir(), "nextbot-egress-"));
    try {
      const policy = new EgressPolicyService(
        { grantsPath: join(dir, "caps.json"), auditPath: join(dir, "audit.ndjson") },
        () => T0,
      );
      assert.equal(policy.authorize({ actorId: "u1", tool: "alipay.pay", risk: "money" }).action, "allow");
      const audit = policy.recentAudit(10);
      assert.ok(audit.some((r) => r.tool === "alipay.pay" && r.decision === "allow"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  withEnv({ EGRESS_POLICY_MODE: "enforce", EGRESS_DENY_TOOLS: "run_shell" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "nextbot-egress-"));
    try {
      const policy = new EgressPolicyService({ grantsPath: join(dir, "caps.json") }, () => T0);
      assert.equal(policy.authorize({ actorId: "u1", tool: "run_shell", risk: "irreversible" }).action, "deny");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("本地可逆写直接放行，不进入确认（取消日程等）", () => {
  withEnv({ EGRESS_POLICY_MODE: "enforce", EGRESS_POLICY_ENFORCE_WRITES: undefined }, () => {
    const dir = mkdtempSync(join(tmpdir(), "nextbot-egress-"));
    try {
      const policy = new EgressPolicyService(
        { grantsPath: join(dir, "caps.json"), auditPath: join(dir, "audit.ndjson") },
        () => T0,
      );
      const del = policy.authorize({
        actorId: "u1",
        tool: "calendar",
        action: "delete_task",
        risk: "write",
        sessionId: "s1",
      });
      assert.equal(del.action, "allow");
      assert.equal(del.reason, "risk:write");
      assert.equal(policy.listPending("u1").length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("敏感动作 ask 生成挂起确认；用户回复「同意」后同一动作放行一次，其他动作仍需确认", () => {
  withEnv({ EGRESS_POLICY_MODE: "enforce", EGRESS_POLICY_ENFORCE_WRITES: undefined }, () => {
    const dir = mkdtempSync(join(tmpdir(), "nextbot-egress-"));
    try {
      const pendingPath = join(dir, "pending.json");
      const policy = new EgressPolicyService(
        { grantsPath: join(dir, "caps.json"), auditPath: join(dir, "audit.ndjson"), pendingPath },
        () => T0,
      );
      const ask = policy.authorize({
        actorId: "u1",
        tool: "payment",
        action: "refund",
        risk: "money",
        sessionId: "s1",
        userText: "把昨天那笔订单退款",
      });
      assert.equal(ask.action, "ask");
      assert.ok(ask.approvalId);
      assert.equal(policy.listPending("u1").length, 1);

      // 普通消息（不是肯定回复）不触发放行
      assert.equal(
        policy.authorize({
          actorId: "u1",
          tool: "payment",
          action: "refund",
          risk: "money",
          sessionId: "s1",
          userText: "可以帮我看看进度吗",
        }).action,
        "ask",
      );

      // 用户回复「同意」：消费挂起确认，同一动作放行一次
      const confirmed = policy.authorize({
        actorId: "u1",
        tool: "payment",
        action: "refund",
        risk: "money",
        sessionId: "s1",
        userText: "同意，执行吧",
      });
      assert.equal(confirmed.action, "allow");
      assert.equal(confirmed.reason, "user_confirmed");
      assert.equal(policy.listPending("u1").length, 0);

      // 用掉后再次调用回到确认
      assert.equal(
        policy.authorize({
          actorId: "u1",
          tool: "payment",
          action: "refund",
          risk: "money",
          sessionId: "s1",
          userText: "同意",
        }).action,
        "ask",
      );
      // 别的敏感动作不能借这条确认放行
      assert.equal(
        policy.authorize({
          actorId: "u1",
          tool: "payment",
          action: "pay",
          risk: "money",
          sessionId: "s1",
          userText: "同意",
        }).action,
        "ask",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("确认卡批准签发一次性授权、拒绝作废；能力元数据 approval=required 的写动作也要确认", () => {
  withEnv({ EGRESS_POLICY_MODE: "enforce", EGRESS_POLICY_ENFORCE_WRITES: undefined }, () => {
    const dir = mkdtempSync(join(tmpdir(), "nextbot-egress-"));
    try {
      const pendingPath = join(dir, "pending.json");
      const policy = new EgressPolicyService(
        { grantsPath: join(dir, "caps.json"), auditPath: join(dir, "audit.ndjson"), pendingPath },
        () => T0,
      );
      const ask = policy.authorize({
        actorId: "u1",
        tool: "payment",
        action: "revoke_authorization",
        risk: "write",
        requiresApproval: true,
        args: { action: "revoke_authorization", id: "a1" },
        sessionId: "s1",
      });
      assert.equal(ask.action, "ask");
      assert.ok(ask.approvalId);
      const pending = policy.listPending("u1");
      assert.equal(pending.length, 1);
      assert.deepEqual(pending[0].args, { action: "revoke_authorization", id: "a1" });

      // 别人不能批准
      assert.equal(policy.approvePending(ask.approvalId!, "u2").ok, false);
      const approved = policy.approvePending(ask.approvalId!, "u1");
      assert.equal(approved.ok, true);

      // 一次性授权：首次放行（审计指向批准），用掉后再次确认
      const first = policy.authorize({
        actorId: "u1",
        tool: "payment",
        action: "revoke_authorization",
        risk: "write",
        requiresApproval: true,
        sessionId: "s1",
      });
      assert.equal(first.action, "allow");
      assert.match(first.reason, /^grant:/);
      const again = policy.authorize({
        actorId: "u1",
        tool: "payment",
        action: "revoke_authorization",
        risk: "write",
        requiresApproval: true,
        sessionId: "s1",
      });
      assert.equal(again.action, "ask");
      assert.equal(policy.denyPending(again.approvalId!, "u1").ok, true);

      // 拒绝后挂起作废，不产生 grant
      const ask2 = policy.authorize({
        actorId: "u1",
        tool: "payment",
        action: "refund",
        risk: "money",
        sessionId: "s1",
      });
      assert.equal(policy.denyPending(ask2.approvalId!, "u1").ok, true);
      assert.equal(policy.listPending("u1").length, 0);
      assert.equal(
        policy.authorize({ actorId: "u1", tool: "payment", action: "refund", risk: "money", sessionId: "s1" }).action,
        "ask",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

test("授权持久化：重启后仍可用", () => {
  withEnv({ EGRESS_POLICY_MODE: "enforce" }, () => {
    const dir = mkdtempSync(join(tmpdir(), "nextbot-egress-"));
    try {
      const path = join(dir, "caps.json");
      const first = new EgressPolicyService({ grantsPath: path }, () => T0);
      first.grant({ actorId: "u1", tool: "payment.*", scope: "permanent" });
      const restored = new EgressPolicyService({ grantsPath: path }, () => T0 + 60_000);
      assert.equal(
        restored.authorize({ actorId: "u1", tool: "payment.submit", risk: "money" }).action,
        "allow",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
