/**
 * 目标页 HTTP 面契约测试（2026-12-12，对齐 Muse Goals / Ideas）。
 *
 * 这些是**写操作**（改步骤、重排、一键派发），契约比只读视图严：
 *   1. 身份只认**请求凭据的裁决结果**（周界 hook），不认 query/body 自报值
 *   2. 一键派发收到自由文本 → 交给委托端口，且瘦身为用户可见摘要
 *   3. 委托端口缺失 / 拒绝时如实报错，不假装已派发
 *   4. 想法列表、目标详情按 actor 归属隔离
 *
 * 直接挂真实路由（registerProactivityPipelineRoutes），用 fastify.inject 打请求，
 * 不启真端口、不依赖数据库。身份用 `installTestIdentity` 显式声明——等价于
 * 「周界 hook 已经裁决过」，不再靠 `?userId=` 冒充。
 */
import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";

const { registerProactivityPipelineRoutes } = await import(
  "../src/routes/http/proactivity.js"
);
const { installTestIdentity } = await import("./support/test-identity.js");

type DelegateCall = { actorId: string; text: string; source?: string };

function makeApp(opts: {
  /** 注入的裁决身份；传 null = 完全没身份（模拟未登录） */
  actorId?: string | null;
  delegate?: (actorId: string, text: string, o?: { source?: string }) => {
    ok: boolean;
    error?: string;
    taskId?: string;
    message?: string;
  };
  detail?: (actorId: string, goalId: string) => unknown | null;
  ideas?: (actorId: string, limit?: number) => unknown;
  stepAction?: (actorId: string, goalId: string, action: unknown) => {
    ok: boolean;
    error?: string;
    [k: string]: unknown;
  };
}) {
  const app = Fastify();
  registerProactivityPipelineRoutes(app, {
    pipeline: null,
    fabric: {
      // 只装配本测试要用的端口；其余由路由层按 null 处理（不需要）
      ...(opts.delegate ? { goalDelegate: opts.delegate } : {}),
      ...(opts.detail ? { goalDetail: opts.detail } : {}),
      ...(opts.ideas ? { goalIdeas: opts.ideas } : {}),
      ...(opts.stepAction ? { goalStepAction: opts.stepAction } : {}),
    } as never,
  });
  const actorId = opts.actorId === undefined ? "alice@example.com" : opts.actorId;
  if (actorId) installTestIdentity(app, actorId, "token");
  return app;
}

test("一键派发：收到自由文本并交给委托端口，actorId 取裁决身份", async () => {
  const calls: DelegateCall[] = [];
  const app = makeApp({
    delegate: (actorId, text, o) => {
      calls.push({ actorId, text, ...(o?.source ? { source: o.source } : {}) });
      return { ok: true, taskId: "task-9", message: "已经接下，办好会告诉你" };
    },
  });
  try {
    const res = await app.inject({
      method: "POST",
      url: "/api/proactivity/goals/delegate",
      payload: { text: "东站附近新盘周四开看房，帮我约一下", source: "idea_delegate" },
    });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.ok, true);
    assert.equal(body.taskId, "task-9");
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.actorId, "alice@example.com");
    assert.match(calls[0]!.text, /周四开看房/);
  } finally {
    await app.close();
  }
});

test("一键派发：客户端自报 actorId 不被采纳（身份只认裁决结果）", async () => {
  const calls: DelegateCall[] = [];
  const app = makeApp({
    actorId: "alice@example.com",
    delegate: (actorId, text) => {
      calls.push({ actorId, text });
      return { ok: true, taskId: "t" };
    },
  });
  try {
    await app.inject({
      method: "POST",
      url: "/api/proactivity/goals/delegate?userId=alice@example.com&actorId=bob@example.com",
      payload: { text: "帮我整理资料", actorId: "bob@example.com", userId: "bob@example.com" },
    });
    assert.equal(calls[0]!.actorId, "alice@example.com", "自报 actorId 不能越权");
  } finally {
    await app.close();
  }
});

test("一键派发：委托端口拒绝 → 如实报错（不假装成功）", async () => {
  const app = makeApp({
    delegate: () => ({ ok: false, error: "任务没派出去：额度已用完或后台通道不可用，稍后再试" }),
  });
  try {
    const res = await app.inject({
      method: "POST",
      url: "/api/proactivity/goals/delegate",
      payload: { text: "帮我订个蛋糕" },
    });
    // 预算/额度类拒绝是非用户错误 → 429，客户端可提示「稍后再点」
    assert.equal(res.statusCode, 429);
    assert.equal(res.json().ok, false);
    assert.match(res.json().error, /额度/);
  } finally {
    await app.close();
  }
});

test("一键派发：空文本 / 超长文本在路由层就拒，不打扰执行链", async () => {
  let called = 0;
  const app = makeApp({
    delegate: () => {
      called += 1;
      return { ok: true, taskId: "t" };
    },
  });
  try {
    const empty = await app.inject({
      method: "POST",
      url: "/api/proactivity/goals/delegate",
      payload: { text: "   " },
    });
    assert.equal(empty.statusCode, 400);
    const long = await app.inject({
      method: "POST",
      url: "/api/proactivity/goals/delegate",
      payload: { text: "x".repeat(4001) },
    });
    assert.equal(long.statusCode, 400);
    assert.equal(called, 0, "无效输入不该进执行链");
  } finally {
    await app.close();
  }
});

test("缺少身份 → 401（写操作不接受匿名，也不再退回自报参数）", async () => {
  const app = makeApp({
    actorId: null, // 完全不装身份 hook
    delegate: () => ({ ok: true, taskId: "t" }),
  });
  try {
    const res = await app.inject({
      method: "POST",
      url: "/api/proactivity/goals/delegate",
      payload: { text: "办个事" },
    });
    assert.equal(res.statusCode, 401);
    assert.equal(res.json().code, "IDENTITY_REQUIRED");

    // 自报邮箱同样不算身份
    const forged = await app.inject({
      method: "POST",
      url: "/api/proactivity/goals/delegate?userId=bob@example.com",
      payload: { text: "办个事", actorId: "bob@example.com" },
    });
    assert.equal(forged.statusCode, 401);
  } finally {
    await app.close();
  }
});

test("想法列表：按 actor 隔离，limit 有上下限", async () => {
  const seen: Array<{ actorId: string; limit?: number }> = [];
  const app = makeApp({
    ideas: (actorId, limit) => {
      seen.push({ actorId, ...(limit !== undefined ? { limit } : {}) });
      return { ideas: [], unread: 0 };
    },
  });
  try {
    const res = await app.inject({
      method: "GET",
      url: "/api/proactivity/goals/ideas?limit=999",
    });
    assert.equal(res.statusCode, 200);
    assert.equal(seen[0]!.actorId, "alice@example.com");
    assert.equal(seen[0]!.limit, 50, "limit 上限 50（防止一次拉爆）");
  } finally {
    await app.close();
  }
});

test("路由顺序：/goals/ideas 不被 /goals/:goalId 吃成 goalId", async () => {
  const detailCalls: string[] = [];
  const app = makeApp({
    detail: (_actorId, goalId) => {
      detailCalls.push(goalId);
      return null;
    },
    ideas: () => ({ ideas: [], unread: 0 }),
  });
  try {
    const res = await app.inject({
      method: "GET",
      url: "/api/proactivity/goals/ideas",
    });
    assert.equal(res.statusCode, 200);
    assert.deepEqual(detailCalls, [], "静态段必须优先，不能落到 :goalId");
  } finally {
    await app.close();
  }
});

test("目标详情：不属于该 actor 的目标返回 404", async () => {
  const app = makeApp({
    detail: (_actorId, goalId) => (goalId === "mine" ? { goalId: "mine" } : null),
  });
  try {
    const ok = await app.inject({
      method: "GET",
      url: "/api/proactivity/goals/mine",
    });
    assert.equal(ok.statusCode, 200);
    const nope = await app.inject({
      method: "GET",
      url: "/api/proactivity/goals/others",
    });
    assert.equal(nope.statusCode, 404);
  } finally {
    await app.close();
  }
});

test("步骤操作：不支持的 op 直接拒；计划不存在回 404", async () => {
  const app = makeApp({
    stepAction: (_a, goalId) =>
      goalId === "missing"
        ? { ok: false, error: "计划不存在" }
        : { ok: true, detail: {} },
  });
  try {
    const bad = await app.inject({
      method: "POST",
      url: "/api/proactivity/goals/g1/steps",
      payload: { op: "delete_everything", stepId: "s1" },
    });
    assert.equal(bad.statusCode, 400);

    const missing = await app.inject({
      method: "POST",
      url: "/api/proactivity/goals/missing/steps",
      payload: { op: "done", stepId: "s1" },
    });
    assert.equal(missing.statusCode, 404);
  } finally {
    await app.close();
  }
});
