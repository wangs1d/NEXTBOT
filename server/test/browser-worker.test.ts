/**
 * Browser Worker 循环测试（不启动真实浏览器、不调真实模型）。
 *
 * 锁六件事，它们就是「执行与推理解耦」这个改造能不能用的判据：
 *   1. 主 Agent 只给目标：brain 只收到 goal/observation/history，不收到主对话；
 *   2. 有界：步数与时长超限都返回 partial 并带 trace，不无限跑；
 *   3. 有闸门：high 风险动作在没有确认通道时**不执行**（headless 断口）；
 *   4. 有禁令：forbid 命中直接拒绝且不打扰用户；
 *   5. 有自纠错：动作失败/无变化/expect 未命中 → 下一步拿到纠正提示；
 *   6. 有沉淀：成功点击写入站点经验，下一轮作为提示下发。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { BrowserWorker } from "../src/services/browser-worker/browser-worker.js";
import type { BrowserBackend } from "../src/services/browser-worker/backend.js";
import type {
  BrowserWorkerBrain,
  BrowserWorkerDecisionResult,
  WorkerDecision,
  WorkerObservation,
  WorkerStep,
} from "../src/services/browser-worker/types.js";
import type { ToolContext } from "../src/tools/tool-registry.js";

const ctx: ToolContext = { sessionId: "chat-1", actorId: "u1" };

function obs(url: string, text: string, elements: Array<{ ref: string; role: string; name: string }> = []): WorkerObservation {
  return { url, title: "页面", text, elements, truncated: false, changed: true };
}

/** 假后端：按队列切换"页面"，记录每一次真正执行的动作。 */
class FakeBackend implements BrowserBackend {
  readonly id = "headless" as const;
  readonly label = "fake";
  readonly capabilities = { visible: true, screencast: false, trustedInput: false, exportState: false };
  executed: WorkerDecision[] = [];
  closed = false;
  private current: WorkerObservation;

  constructor(private readonly pages: WorkerObservation[]) {
    this.current = pages[0] ?? obs("about:blank", "");
  }

  canUse(): boolean {
    return true;
  }

  async open(_ctx: ToolContext, opts: { url: string }) {
    const match = this.pages.find((p) => p.url === opts.url);
    if (match) this.current = match;
    return { ok: true, sessionId: "s1", url: opts.url };
  }

  async exec(_ctx: ToolContext, _sessionId: string, decision: WorkerDecision) {
    this.executed.push(decision);
    if (decision.action === "screenshot") {
      return { ok: true, raw: { imageBase64: "AAA" } };
    }
    const next = this.pages[this.pages.indexOf(this.current) + 1];
    if (next && (decision.action === "click" || decision.action === "type")) {
      this.current = next;
    }
    return { ok: true, url: this.current.url };
  }

  async observe(): Promise<WorkerObservation> {
    return this.current;
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

/** 脚本化决策脑：按顺序给决策，并把每次输入留档供断言。 */
class ScriptedBrain implements BrowserWorkerBrain {
  seen: Array<Parameters<BrowserWorkerBrain["decide"]>[0]> = [];
  constructor(private readonly decisions: WorkerDecision[]) {}

  async decide(input: Parameters<BrowserWorkerBrain["decide"]>[0]): Promise<BrowserWorkerDecisionResult> {
    this.seen.push(input);
    const idx = Math.min(this.seen.length - 1, this.decisions.length - 1);
    return { decision: this.decisions[idx], usage: { calls: 1, inputTokens: 100, outputTokens: 20 } };
  }
}

const lastStep = (trace: WorkerStep[]) => trace[trace.length - 1];

test("给目标即可完成：结论/事实/用量都回来，页面上没被污染", async () => {
  const backend = new FakeBackend([
    obs("https://example.com/a", "商品页"),
    obs("https://example.com/a", "商品页 价格 199 元"),
  ]);
  const brain = new ScriptedBrain([
    { action: "click", reason: "点开价格", ref: "e1", expect: "199" },
    { action: "finish", reason: "拿到价格", answer: "199 元", facts: { price: 199 } },
  ]);
  const worker = new BrowserWorker({ backends: [backend], brain });

  const result = await worker.run(ctx, { actorId: "u1", sessionId: "chat-1", goal: "拿到价格", startUrl: "https://example.com/a" });

  assert.equal(result.ok, true);
  assert.equal(result.status, "done");
  assert.equal(result.answer, "199 元");
  assert.deepEqual(result.facts, { price: 199 });
  assert.equal(result.usage.brainCalls, 2);
  assert.equal(result.trace.length, 1);
  assert.equal(result.trace[0].progressed, true);
  assert.ok(result.artifacts?.some((a) => a.kind === "url"));
});

test("高风险动作没有确认通道时**不执行**，回报 blocked_human（headless 断口）", async () => {
  const backend = new FakeBackend([
    obs("https://item.jd.com/1.html", "订单确认页", [{ ref: "e9", role: "button", name: "提交订单" }]),
  ]);
  const brain = new ScriptedBrain([{ action: "click", reason: "下单", ref: "e9" }]);
  const worker = new BrowserWorker({ backends: [backend], brain });

  const result = await worker.run(ctx, { actorId: "u1", sessionId: "chat-1", goal: "下单", startUrl: "https://item.jd.com/1.html" });

  assert.equal(result.ok, false);
  assert.equal(result.status, "blocked_human");
  assert.equal(backend.executed.filter((d) => d.action === "click").length, 0, "高风险点击不得真正执行");
  assert.equal(result.riskEvents.length, 1);
  assert.equal(result.riskEvents[0].decision, "blocked_no_channel");
  assert.match(result.handoff?.instruction ?? "", /提交订单/);
});

test("用户确认后放行：approved 才真正执行", async () => {
  const backend = new FakeBackend([
    obs("https://item.jd.com/1.html", "订单确认页", [{ ref: "e9", role: "button", name: "提交订单" }]),
    obs("https://item.jd.com/1.html", "下单成功 单号 123"),
  ]);
  const brain = new ScriptedBrain([
    { action: "click", reason: "下单", ref: "e9", expect: "单号" },
    { action: "finish", reason: "完成", answer: "已下单 123", facts: { orderId: "123" } },
  ]);
  let asked = 0;
  const worker = new BrowserWorker({ backends: [backend], brain });

  const result = await worker.run(
    ctx,
    { actorId: "u1", sessionId: "chat-1", goal: "下单", startUrl: "https://item.jd.com/1.html" },
    {
      requestApproval: async () => {
        asked += 1;
        return "approved";
      },
    },
  );

  assert.equal(asked, 1, "高风险动作必须问一次");
  assert.equal(result.status, "done");
  assert.equal(backend.executed.filter((d) => d.action === "click").length, 1);
  assert.equal(result.riskEvents[0].decision, "confirmed");
  assert.equal(result.trace[0].approval, "approved");
});

test("用户拒绝 → 不执行，直接 blocked_human", async () => {
  const backend = new FakeBackend([
    obs("https://example.com/pay", "支付页", [{ ref: "e2", role: "button", name: "确认支付" }]),
  ]);
  const brain = new ScriptedBrain([{ action: "click", reason: "支付", ref: "e2" }]);
  const worker = new BrowserWorker({ backends: [backend], brain });

  const result = await worker.run(
    ctx,
    { actorId: "u1", sessionId: "chat-1", goal: "支付", startUrl: "https://example.com/pay" },
    { requestApproval: async () => "denied" },
  );

  assert.equal(result.status, "blocked_human");
  assert.equal(backend.executed.filter((d) => d.action === "click").length, 0);
  assert.equal(result.riskEvents[0].decision, "denied");
});

test("forbid 命中：直接拒绝、不问用户、不执行", async () => {
  const backend = new FakeBackend([
    obs("https://example.com/order", "订单", [{ ref: "e3", role: "button", name: "立即支付" }]),
  ]);
  const brain = new ScriptedBrain([{ action: "click", reason: "支付", ref: "e3" }]);
  let asked = 0;
  const worker = new BrowserWorker({ backends: [backend], brain });

  const result = await worker.run(
    ctx,
    {
      actorId: "u1",
      sessionId: "chat-1",
      goal: "看订单",
      startUrl: "https://example.com/order",
      forbid: ["支付"],
    },
    {
      requestApproval: async () => {
        asked += 1;
        return "approved";
      },
    },
  );

  assert.equal(asked, 0, "禁令不该去打扰用户");
  assert.equal(backend.executed.filter((d) => d.action === "click").length, 0);
  assert.ok(result.riskEvents.some((e) => e.decision === "blocked_forbidden"));
});

test("连续无进展三次即停，返回 partial 并带 trace", async () => {
  const backend = new FakeBackend([obs("https://example.com/list", "列表页")]);
  const brain = new ScriptedBrain([{ action: "click", reason: "试试", ref: "e1" }]);
  const worker = new BrowserWorker({ backends: [backend], brain });

  const result = await worker.run(ctx, {
    actorId: "u1",
    sessionId: "chat-1",
    goal: "翻页",
    startUrl: "https://example.com/list",
    maxSteps: 10,
  });

  assert.equal(result.ok, false);
  assert.equal(result.status, "partial");
  assert.match(result.reason ?? "", /没有进展/);
  assert.equal(result.trace.length, 3);
});

test("expect 未命中 → 下一步拿到纠正提示（自纠错回路）", async () => {
  const backend = new FakeBackend([obs("https://example.com/a", "页面没有目标文字")]);
  const brain = new ScriptedBrain([
    { action: "click", reason: "点", ref: "e1", expect: "订单详情" },
    { action: "fail", reason: "放弃" },
  ]);
  const worker = new BrowserWorker({ backends: [backend], brain });

  await worker.run(ctx, { actorId: "u1", sessionId: "chat-1", goal: "看订单", startUrl: "https://example.com/a" });

  assert.equal(brain.seen.length, 2);
  assert.match(brain.seen[1].correction ?? "", /订单详情/);
});

test("handoff 决策：调用推卡通道并带 instructions 返回", async () => {
  const backend = new FakeBackend([obs("https://example.com/login", "登录页")]);
  const brain = new ScriptedBrain([
    { action: "handoff", reason: "要登录", handoff: { reason: "login", instruction: "请扫码登录后回复我" } },
  ]);
  let pushed = 0;
  const worker = new BrowserWorker({
    backends: [backend],
    brain,
    onHandoff: async () => {
      pushed += 1;
      return true;
    },
  });

  const result = await worker.run(ctx, { actorId: "u1", sessionId: "chat-1", goal: "查订单", startUrl: "https://example.com/login" });

  assert.equal(result.status, "blocked_human");
  assert.equal(pushed, 1);
  assert.equal(result.handoff?.pushed, true);
  assert.match(result.handoff?.instruction ?? "", /扫码登录/);
});

test("步数上限与时长上限都返回 partial（有界）", async () => {
  const backend = new FakeBackend([obs("https://example.com/a", "A")]);
  const brain = new ScriptedBrain([{ action: "read", reason: "继续读" }]);
  const worker = new BrowserWorker({ backends: [backend], brain });

  const bySteps = await worker.run(ctx, {
    actorId: "u1",
    sessionId: "chat-1",
    goal: "读",
    startUrl: "https://example.com/a",
    maxSteps: 2,
  });
  assert.equal(bySteps.status, "partial");
  assert.match(bySteps.reason ?? "", /步数上限/);

  let t = 0;
  const slowWorker = new BrowserWorker({
    backends: [backend],
    brain: new ScriptedBrain([{ action: "read", reason: "慢慢读" }]),
    now: () => (t += 5_000),
  });
  const byTime = await slowWorker.run(ctx, {
    actorId: "u1",
    sessionId: "chat-1",
    goal: "读",
    startUrl: "https://example.com/a",
    deadlineMs: 10_000,
  });
  assert.equal(byTime.status, "partial");
  assert.match(byTime.reason ?? "", /时长上限/);
});

test("站点经验：成功点击被记下，下一轮作为提示下发", async () => {
  const backend = new FakeBackend([
    obs("https://example.com/a", "列表", [{ ref: "e1", role: "button", name: "我的订单" }]),
    obs("https://example.com/b", "订单页"),
  ]);
  const brain = new ScriptedBrain([
    { action: "click", reason: "点订单", ref: "e1" },
    { action: "finish", reason: "完成", answer: "ok" },
  ]);
  const recorded: string[] = [];
  const siteMemory = {
    hintFor: async () => "",
    recordClick: async (_url: string, role: string, name: string) => {
      recorded.push(`${role}:${name}`);
    },
    recordResult: async () => {},
  };
  const worker = new BrowserWorker({
    backends: [backend],
    brain,
    siteMemory: siteMemory as never,
  });

  const result = await worker.run(ctx, { actorId: "u1", sessionId: "chat-1", goal: "看订单", startUrl: "https://example.com/a" });

  assert.equal(result.status, "done");
  assert.deepEqual(recorded, ["button:我的订单"]);

  const second = new ScriptedBrain([{ action: "finish", reason: "完成", answer: "ok" }]);
  const worker2 = new BrowserWorker({
    backends: [backend],
    brain: second,
    siteMemory: { hintFor: async () => "example.com 上曾成功点击过：button:我的订单", recordClick: async () => {}, recordResult: async () => {} } as never,
  });
  await worker2.run(ctx, { actorId: "u1", sessionId: "chat-1", goal: "看订单", startUrl: "https://example.com/a" });
  assert.match(second.seen[0].siteHint ?? "", /我的订单/);
});

test("没有可用通道时如实失败，不假装成功", async () => {
  const backend = new FakeBackend([obs("https://example.com/a", "A")]);
  const worker = new BrowserWorker({
    backends: [backend],
    brain: new ScriptedBrain([{ action: "finish", reason: "x", answer: "ok" }]),
  });
  const result = await worker.run(ctx, {
    actorId: "u1",
    sessionId: "chat-1",
    goal: "x",
    backend: "shared",
  });
  assert.equal(result.ok, false);
  assert.match(result.reason ?? "", /内置浏览器未连接/);
});

test("trace 每步都带 observation/decision/耗时，可作为证据链", async () => {
  const backend = new FakeBackend([
    obs("https://example.com/a", "A", [{ ref: "e1", role: "button", name: "下一步" }]),
    obs("https://example.com/b", "B"),
  ]);
  const brain = new ScriptedBrain([
    { action: "click", reason: "翻页", ref: "e1" },
    { action: "finish", reason: "完成", answer: "ok" },
  ]);
  const worker = new BrowserWorker({ backends: [backend], brain });
  const result = await worker.run(ctx, { actorId: "u1", sessionId: "chat-1", goal: "翻页", startUrl: "https://example.com/a" });

  const step = lastStep(result.trace);
  assert.equal(step.index, 1);
  assert.ok(step.observation);
  assert.equal(step.decision.action, "click");
  assert.equal(step.url, "https://example.com/b");
  assert.ok(step.ms >= 0);
  assert.equal(step.inputTokens, 0, "有 brain usage 时不再重复估算");
});
