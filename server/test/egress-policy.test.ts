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
