// 聊天通道单一权限权威（2026-12-25）：Brain 静态门只保留 deny，敏感动作交出口策略；
// 出口策略的挂起确认支持用户聊天回复「同意」后一次性放行（此前 Brain 先拦死，
// 用户说了同意也永远到不了出口确认流程）。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ToolContextFactory } from "../src/agent/execution/tool-context-factory.js";
import { ToolRegistry } from "../src/tools/tool-registry.js";
import { EgressPolicyService } from "../src/security/egress-policy.js";

function fakeBrain(severity: "denied" | "high_risk") {
  return {
    checkSafety: () => ({
      allowed: false,
      severity,
      reason: severity === "denied" ? "命中绝对禁止规则" : "资金支付或对外发送类动作需要用户确认后才能执行。",
      checkedAt: new Date().toISOString(),
    }),
    getBodyGateway: () => null,
  } as never;
}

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

test("聊天来源：Brain require_approval 放行到出口策略；后台/子 Agent 来源仍被 Brain 拦", async () => {
  const registry = new ToolRegistry();
  let runs = 0;
  registry.register("calendar", async () => {
    runs += 1;
    return { ok: true };
  });
  const factory = new ToolContextFactory({ toolRegistry: registry, getBrainCenter: () => fakeBrain("high_risk") });

  const chat = await factory.execute("calendar", { action: "delete_task", id: "t1" }, {
    actorId: "a",
    sessionId: "s",
    source: "runStandardLlmPath",
    userText: "取消明天那个日程",
  });
  assert.equal(chat.ok, true);
  assert.equal(runs, 1, "聊天本地可逆动作应直接执行，不再被 Brain 静态门 + 出口策略双重拦");

  const bg = await factory.execute("calendar", { action: "delete_task", id: "t2" }, {
    actorId: "a",
    sessionId: "s",
    source: "auto_background_tool",
  });
  assert.equal(bg.ok, false);
  assert.equal(bg.result.blockedBy, "brain_center");
  assert.equal(runs, 1);

  const sub = await factory.execute("calendar", { action: "delete_task", id: "t3" }, {
    actorId: "a",
    sessionId: "s",
    source: "subagent",
  });
  assert.equal(sub.ok, false);
  assert.equal(sub.result.blockedBy, "brain_center");
  assert.equal(runs, 1);

  // 绝对拒绝在聊天通道仍然生效
  const deniedFactory = new ToolContextFactory({
    toolRegistry: registry,
    getBrainCenter: () => fakeBrain("denied"),
  });
  const denied = await deniedFactory.execute("calendar", { action: "delete_task", id: "t4" }, {
    actorId: "a",
    sessionId: "s",
    source: "runStandardLlmPath",
  });
  assert.equal(denied.ok, false);
  assert.equal(denied.result.severity, "denied");
  assert.equal(runs, 1);
});

test("出口策略挂起确认：聊天回复「同意」后同一敏感动作重试放行一次", async () => {
  await withEnv({ EGRESS_POLICY_MODE: "enforce", EGRESS_POLICY_ENFORCE_WRITES: undefined }, async () => {
    const dir = mkdtempSync(join(tmpdir(), "nextbot-chat-auth-"));
    try {
      const egress = new EgressPolicyService(
        {
          grantsPath: join(dir, "caps.json"),
          auditPath: join(dir, "audit.ndjson"),
          pendingPath: join(dir, "pending.json"),
        },
        () => Date.now(),
      );
      const registry = new ToolRegistry({ egress });
      let executions = 0;
      registry.register("payment", async () => {
        executions += 1;
        return { ok: true, refunded: true };
      });
      const factory = new ToolContextFactory({ toolRegistry: registry, getBrainCenter: () => fakeBrain("high_risk") });
      const args = { action: "refund", intentId: "i1" };

      const first = await factory.execute("payment", args, {
        actorId: "a",
        userId: "a",
        sessionId: "s",
        source: "runStandardLlmPath",
        userText: "把昨天那笔订单退款",
      });
      assert.equal(first.ok, false);
      assert.equal(first.result.approvalRequired, true);
      assert.ok(first.result.approvalId);
      assert.equal(executions, 0);
      assert.equal(egress.listPending("a").length, 1);

      // 用户在聊天里明确回复「同意」→ 模型重试同一调用即放行一次
      const second = await factory.execute("payment", args, {
        actorId: "a",
        userId: "a",
        sessionId: "s",
        source: "runStandardLlmPath",
        userText: "同意",
      });
      assert.equal(second.ok, true);
      assert.equal(executions, 1);
      assert.equal(egress.listPending("a").length, 0);

      // 用掉后再次调用回到确认（不会自动长期放行）
      const third = await factory.execute("payment", args, {
        actorId: "a",
        userId: "a",
        sessionId: "s",
        source: "runStandardLlmPath",
        userText: "同意",
      });
      assert.equal(third.ok, false);
      assert.equal(third.result.approvalRequired, true);
      assert.equal(executions, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});