/**
 * browser_task 工具层测试：参数校验、「两阶段确认」与回执压缩。
 *
 * 重点测「用户确认」这条路径——它是高风险动作唯一被放行的入口：
 *   第一次调用（无确认）→ blocked_human + handoff.instruction
 *   用户同意后重发（confirmHighRisk=true，可带 confirmScope）→ 真正执行
 */
import assert from "node:assert/strict";
import test from "node:test";

import { BrowserWorker } from "../src/services/browser-worker/browser-worker.js";
import type { BrowserBackend } from "../src/services/browser-worker/backend.js";
import type { BrowserWorkerBrain, WorkerDecision, WorkerObservation } from "../src/services/browser-worker/types.js";
import { createBrowserTaskHandler } from "../src/tools/capability-modules/browser/handlers.js";
import type { ToolContext } from "../src/tools/tool-registry.js";

const ctx: ToolContext = { sessionId: "chat-1", actorId: "u1" };

function page(url: string, text: string, elements: WorkerObservation["elements"] = []): WorkerObservation {
  return { url, title: "页", text, elements, truncated: false, changed: true };
}

class FakeBackend implements BrowserBackend {
  readonly id = "headless" as const;
  readonly label = "fake";
  readonly capabilities = { visible: true, screencast: false, trustedInput: false, exportState: false };
  clicked = 0;
  private current: WorkerObservation;
  constructor(private readonly pages: WorkerObservation[]) {
    this.current = pages[0];
  }
  canUse() {
    return true;
  }
  async open(_c: ToolContext, o: { url: string }) {
    const hit = this.pages.find((p) => p.url === o.url);
    if (hit) this.current = hit;
    return { ok: true, sessionId: "s1", url: o.url };
  }
  async exec(_c: ToolContext, _s: string, d: WorkerDecision) {
    if (d.action === "click") {
      this.clicked += 1;
      const next = this.pages[this.pages.indexOf(this.current) + 1];
      if (next) this.current = next;
    }
    if (d.action === "screenshot") return { ok: true, raw: {} };
    return { ok: true, url: this.current.url };
  }
  async observe() {
    return this.current;
  }
  async close() {}
}

function brain(steps: WorkerDecision[]): BrowserWorkerBrain {
  let i = 0;
  return {
    async decide() {
      const decision = steps[Math.min(i, steps.length - 1)];
      i += 1;
      return { decision, usage: { calls: 1, inputTokens: 50, outputTokens: 10 } };
    },
  };
}

function makeHandler(pages: WorkerObservation[], steps: WorkerDecision[]) {
  const backend = new FakeBackend(pages);
  const worker = new BrowserWorker({ backends: [backend], brain: brain(steps) });
  return { handler: createBrowserTaskHandler({ getWorker: () => worker }), backend };
}

test("缺 goal 直接报错，不启动浏览器", async () => {
  const { handler, backend } = makeHandler([page("https://example.com/", "")], [{ action: "finish", reason: "", answer: "x" }]);
  const res = await handler({}, ctx);
  assert.equal(res.ok, false);
  assert.match(String(res.error), /goal/);
  assert.equal(backend.clicked, 0);
});

test("Worker 未装配时如实报错", async () => {
  const handler = createBrowserTaskHandler({ getWorker: () => null });
  const res = await handler({ goal: "查价格" }, ctx);
  assert.equal(res.ok, false);
  assert.match(String(res.error), /未装配/);
});

test("第一次调用高风险动作 → blocked_human，不改任何状态", async () => {
  const { handler, backend } = makeHandler(
    [page("https://item.jd.com/1.html", "确认页", [{ ref: "e1", role: "button", name: "提交订单" }])],
    [{ action: "click", reason: "提交", ref: "e1" }],
  );
  const res = await handler({ goal: "帮我下单", startUrl: "https://item.jd.com/1.html" }, ctx);

  assert.equal(res.ok, false);
  assert.equal(res.status, "blocked_human");
  assert.equal(backend.clicked, 0);
  const handoff = res.handoff as { instruction?: string; reason?: string };
  assert.match(handoff.instruction ?? "", /确认/);
  assert.match(String(res.reason), /高风险/);
});

test("用户确认后（confirmHighRisk + confirmScope）→ 真正执行并返回结论", async () => {
  const { handler, backend } = makeHandler(
    [
      page("https://item.jd.com/1.html", "确认页", [{ ref: "e1", role: "button", name: "提交订单" }]),
      page("https://item.jd.com/1.html", "下单成功 订单号 9988"),
    ],
    [
      { action: "click", reason: "提交", ref: "e1", expect: "订单号" },
      { action: "finish", reason: "完成", answer: "已下单，订单号 9988", facts: { orderId: "9988" } },
    ],
  );
  const res = await handler(
    {
      goal: "帮我下单",
      startUrl: "https://item.jd.com/1.html",
      confirmHighRisk: true,
      confirmScope: "提交订单",
    },
    ctx,
  );

  assert.equal(res.ok, true);
  assert.equal(res.status, "done");
  assert.equal(backend.clicked, 1);
  assert.equal(res.answer, "已下单，订单号 9988");
  assert.deepEqual(res.facts, { orderId: "9988" });
});

test("confirmScope 对不上 → 仍然拒绝（确认必须精确到那一步）", async () => {
  const { handler, backend } = makeHandler(
    [page("https://item.jd.com/1.html", "确认页", [{ ref: "e1", role: "button", name: "提交订单" }])],
    [{ action: "click", reason: "提交", ref: "e1" }],
  );
  const res = await handler(
    { goal: "帮我下单", startUrl: "https://item.jd.com/1.html", confirmHighRisk: true, confirmScope: "删除地址" },
    ctx,
  );
  assert.equal(backend.clicked, 0);
  assert.equal(res.status, "blocked_human");
});

test("回执是压缩后的结论，不带完整 trace（主模型不吃页面快照）", async () => {
  const { handler } = makeHandler(
    [
      page("https://example.com/a", "A", [{ ref: "e1", role: "button", name: "下一步" }]),
      page("https://example.com/b", "B"),
    ],
    [
      { action: "click", reason: "翻页", ref: "e1" },
      { action: "finish", reason: "完成", answer: "拿到了", facts: { page: 2 } },
    ],
  );
  const res = await handler({ goal: "翻到第二页", startUrl: "https://example.com/a" }, ctx);

  assert.equal(res.ok, true);
  assert.equal(res.steps, 1);
  assert.ok(Array.isArray(res.recentSteps));
  assert.equal(res.trace, undefined, "完整 trace 不往主模型塞");
  assert.ok(res.usage && typeof (res.usage as Record<string, unknown>).workerCalls === "number");
  assert.ok(JSON.stringify(res).length < 2_000, "回执体积要在可控范围");
});

test("非法 backend 值回落到 auto，不报错", async () => {
  const { handler } = makeHandler([page("https://example.com/a", "A")], [{ action: "finish", reason: "", answer: "ok" }]);
  const res = await handler({ goal: "看看", backend: "weird", startUrl: "https://example.com/a" }, ctx);
  assert.equal(res.ok, true);
});
