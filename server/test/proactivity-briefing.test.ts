import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { BriefingEvaluator, parseBriefingOutput, type BriefingEvaluatorDeps } from "../src/proactivity/briefing-evaluator.js";
import { ProactiveReviewStore, type ReviewBatch } from "../src/proactivity/review-store.js";
import type { ProactiveProposal } from "../src/proactivity/pipeline-types.js";

const T0 = new Date(2026, 11, 4, 12).getTime();
const MIN = 60_000;
export function proposal(over: Partial<ProactiveProposal> = {}): ProactiveProposal {
  return { proposalId: "p1", actorId: "u1", kind: "intel", title: "会议调整", summary: "会议改为明天15点",
    directText: "王哥，会议改为明天15点。", tier: "social", importance: "high", dedupKey: "mail:1",
    source: "mail", createdAt: T0, originAt: T0, evidence: ["mail:1"], topicId: "meeting:1", ...over };
}
type Input = { findings: Array<{ id: string; fact: string; source: string }>; memories: Array<{ id: string; text: string }> };
function output(prompt: string, select: (input: Input) => string[] = (input) => input.findings.map((f) => f.id)): string {
  const input = JSON.parse(prompt.split("\n").at(-1)!) as Input;
  const used = select(input);
  return JSON.stringify({ message: used.length ? "王哥，会议改为明天下午三点，包裹也已到站。" : "",
    usedFindingIds: used, usedMemoryIds: input.memories.map((m) => m.id),
    dispositions: Object.fromEntries(input.findings.map((f) => [f.id, used.includes(f.id) ? "selected" : "silent"])) });
}
function harness(t: TestContext, overrides: Partial<BriefingEvaluatorDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "briefing-review-"));
  const now = { value: T0 };
  const calls: string[] = [];
  const submitted: ProactiveProposal[] = [];
  const deps: BriefingEvaluatorDeps = {
    now: () => now.value, windowMsOf: () => 10 * MIN, path: join(dir, "briefings.json"),
    revision: () => "mem-v1",
    context: async () => ({ revision: "mem-v1", memories: [{ id: "address", text: "称呼：王哥" }], current: {} }),
    review: async (prompt) => { calls.push(prompt); return output(prompt); },
    submit: (p) => { submitted.push(p); return { proposal: p, verdict: "deferred", reasonChain: ["offline"] }; },
    ...overrides,
  };
  const ev = new BriefingEvaluator(deps);
  t.after(async () => { await ev.stop(); rmSync(dir, { recursive: true, force: true }); });
  return { ev, now, calls, submitted, deps, dir };
}

test("多源先入事实，统一记忆、一次调用选两项成稿，低价值项不被夹带", async (t) => {
  const h = harness(t, { review: async (prompt) => {
    h.calls.push(prompt);
    assert.ok(!prompt.includes("王哥，会议"), "源的旧成稿不进入评审");
    assert.match(prompt, /称呼：王哥/);
    return output(prompt, (i) => i.findings.filter((f) => f.source !== "ad").map((f) => f.id));
  } });
  h.ev.intakeProposal(proposal());
  h.ev.intakeProposal(proposal({ dedupKey: "parcel:2", source: "parcel", summary: "包裹已到站", topicId: "parcel:2" }));
  h.ev.intakeProposal(proposal({ dedupKey: "ad:3", source: "ad", summary: "某平台促销广告", importance: "low" }));
  await h.ev.flush();
  assert.equal(h.calls.length, 0);
  h.now.value += 10 * MIN;
  await h.ev.flush();
  assert.equal(h.calls.length, 1);
  assert.equal(h.submitted.length, 1);
  const p = h.submitted[0]!;
  assert.equal(p.directText!.match(/王哥/g)?.length, 1);
  assert.equal(p.usedFindingIds?.length, 2);
  assert.deepEqual(p.usedMemoryIds, ["address"]);
  assert.deepEqual(p.topicIds, ["meeting:1", "parcel:2"]);
  assert.equal(p.originAt, T0);
  assert.equal(p.expiresAt, T0 + 6 * 3600_000);
  const states = h.ev.store.inspect().findings as Array<{ state: string }>;
  assert.equal(states.filter((f) => f.state === "selected").length, 2);
  assert.equal(states.filter((f) => f.state === "silent").length, 1);
});

test("NOP 持久化为沉默，重复扫描和重启不会重新审阅", async (t) => {
  const h = harness(t, { review: async (prompt) => { h.calls.push(prompt); return output(prompt, () => []); } });
  h.ev.intakeProposal(proposal());
  h.now.value += 10 * MIN;
  await h.ev.flush();
  await h.ev.stop();
  const restarted = new BriefingEvaluator(h.deps);
  t.after(() => restarted.stop());
  restarted.intakeProposal(proposal({ createdAt: h.now.value }));
  await restarted.flush();
  assert.equal(h.calls.length, 1);
  assert.equal(h.submitted.length, 0);
  await restarted.stop();
});

test("提交失败/重启复用已经冻结的正文与消息身份，不再调用 LLM", async (t) => {
  let accepted = false;
  const h = harness(t, { submit: (p) => {
    h.submitted.push(p);
    if (!accepted) throw new Error("queue unavailable");
    return { proposal: p, verdict: "delivered", reasonChain: [] };
  } });
  h.ev.intakeProposal(proposal());
  h.now.value += 10 * MIN;
  await h.ev.flush();
  assert.equal(h.ev.store.messages()[0]?.state, "ready");
  await h.ev.stop();
  accepted = true;
  const restarted = new BriefingEvaluator(h.deps);
  t.after(() => restarted.stop());
  await restarted.flush();
  assert.equal(h.calls.length, 1);
  assert.equal(h.submitted.length, 2);
  assert.deepEqual(h.submitted[0], h.submitted[1]);
  assert.equal(restarted.store.messages().length, 0);
  await restarted.stop();
});

test("模型异常按退避重试，材料不会在调用前蒸发，三次失败有界终结", async (t) => {
  const h = harness(t, { review: async (prompt) => { h.calls.push(prompt); throw new Error("provider failed"); } });
  h.ev.intakeProposal(proposal());
  h.now.value += 10 * MIN;
  await h.ev.flush();
  assert.equal(h.ev.snapshot().length, 0, "退避期间不可认领");
  for (let i = 0; i < 4; i++) { h.now.value += MIN; await h.ev.flush(); }
  assert.equal(h.calls.length, 3);
  assert.equal((h.ev.store.inspect().findings[0] as { state: string }).state, "drop");
});

test("并发 flush 对同一用户只启动一次评审", async (t) => {
  let release!: (raw: string) => void;
  const h = harness(t, { review: (prompt) => { h.calls.push(prompt); return new Promise((resolve) => { release = resolve; }); } });
  h.ev.intakeProposal(proposal());
  h.now.value += 10 * MIN;
  const first = h.ev.flush();
  await new Promise<void>((resolve) => setImmediate(resolve));
  const second = h.ev.flush();
  release(output(h.calls[0]!));
  await Promise.all([first, second]);
  assert.equal(h.calls.length, 1);
  assert.equal(h.submitted.length, 1);
});

test("遗忘在模型调用途中建立屏障，返回的旧正文不能提交", async (t) => {
  let release!: (raw: string) => void;
  const h = harness(t, { review: (prompt) => { h.calls.push(prompt); return new Promise((resolve) => { release = resolve; }); } });
  h.ev.intakeProposal(proposal({ summary: "旧病情：感冒尚未恢复" }));
  h.now.value += 10 * MIN;
  const flight = h.ev.flush();
  await new Promise<void>((resolve) => setImmediate(resolve));
  h.ev.store.invalidate("u1", "forget-cold", ["感冒"], h.now.value);
  release(output(h.calls[0]!));
  await flight;
  assert.equal(h.submitted.length, 0);
  h.ev.intakeProposal(proposal({ createdAt: h.now.value, summary: "旧病情：感冒尚未恢复" }));
  h.now.value += MIN;
  await h.ev.flush();
  assert.equal(h.calls.length, 1);
});

test("记忆版本在审阅期间改变，阻止跨版本提交", async (t) => {
  let version = "v1";
  const h = harness(t, { revision: () => version,
    context: async () => ({ revision: version, memories: [], current: {} }),
    review: async (prompt) => { version = "v2"; return output(prompt); } });
  h.ev.intakeProposal(proposal());
  h.now.value += 10 * MIN;
  await h.ev.flush();
  assert.equal(h.submitted.length, 0);
});

test("证据在模型返回前过期，丢弃输出；旧来源时间不会被新扫描时间刷新", async (t) => {
  const h = harness(t, { review: async (prompt) => { h.calls.push(prompt); h.now.value += 2 * MIN; return output(prompt); } });
  h.ev.intakeProposal(proposal({ expiresAt: T0 + MIN }));
  await h.ev.flush();
  assert.equal(h.submitted.length, 0);
  h.ev.intakeProposal(proposal({ dedupKey: "old", originAt: T0 - 7 * 3600_000, createdAt: h.now.value }));
  await h.ev.flush();
  assert.equal(h.calls.length, 1, "过期的重扫材料不应再次调用模型");
  assert.ok((h.ev.store.inspect().findings as Array<{ state: string }>).some((f) => f.state === "expired"));
});

test("来源新版本替代正在审阅的旧版本，旧草稿不能发", async (t) => {
  let release!: (raw: string) => void;
  const h = harness(t, { review: (prompt) => { h.calls.push(prompt); return new Promise((resolve) => { release = resolve; }); } });
  h.ev.intakeProposal(proposal({ sourceKey: "mail:event", sourceVersion: 1 }));
  h.now.value += 10 * MIN;
  const flight = h.ev.flush();
  await new Promise<void>((resolve) => setImmediate(resolve));
  h.ev.intakeProposal(proposal({ sourceKey: "mail:event", sourceVersion: 2, summary: "会议已取消", originAt: h.now.value }));
  release(output(h.calls[0]!));
  await flight;
  assert.equal(h.submitted.length, 0);
  assert.ok((h.ev.store.inspect().findings as Array<{ state: string }>).some((f) => f.state === "superseded"));
});

test("冻结之后/投递之前的遗忘仍能阻止重试；不同用户互不影响", async (t) => {
  const h = harness(t);
  h.ev.intakeProposal(proposal());
  h.ev.intakeProposal(proposal({ actorId: "u2" }));
  h.now.value += 10 * MIN;
  await h.ev.flush();
  assert.equal(h.submitted.length, 2);
  const first = h.submitted.find((p) => p.actorId === "u1")!;
  const second = h.submitted.find((p) => p.actorId === "u2")!;
  h.ev.store.invalidate("u1", "forget", ["会议"], h.now.value);
  assert.equal(h.ev.validateProposal(first), false);
  assert.equal(h.ev.validateProposal(second), true);
  assert.notDeepEqual(first.usedFindingIds, second.usedFindingIds);
});

test("关闭的业务事项在调用前剔除，不连带丢掉同批其他有效事实", async (t) => {
  const h = harness(t, { eligible: (p) => p.dedupKey !== "closed" });
  h.ev.intakeProposal(proposal());
  h.ev.intakeProposal(proposal({ dedupKey: "closed", summary: "已关闭的旧关注" }));
  h.now.value += 10 * MIN;
  await h.ev.flush();
  assert.equal(h.calls.length, 1);
  assert.ok(!h.calls[0]!.includes("已关闭的旧关注"));
});

test("选中原始动作时保留来源、权限、按钮和审批原文，未选中的事由不结算", async (t) => {
  const owner = proposal({ kind: "action.schedule_change", source: "message_watch", confirmAction: { label: "起草方案" },
    detail: { 原文: "李雷：改到15点" }, notifyOptions: [{ action: "approve", label: "起草方案" }] });
  const h = harness(t, { review: async (prompt) => {
    const input = JSON.parse(prompt.split("\n").at(-1)!) as Input;
    const selected = input.findings.find((f) => f.source === "message_watch")!;
    return JSON.stringify({ ...JSON.parse(output(prompt, () => [selected.id])), actionFindingId: selected.id });
  } });
  h.ev.intakeProposal(owner);
  h.ev.intakeProposal(proposal({ dedupKey: "other", summary: "另一条消息", topicId: "other" }));
  h.now.value += 10 * MIN;
  await h.ev.flush();
  const p = h.submitted[0]!;
  assert.equal(p.kind, owner.kind);
  assert.equal(p.source, owner.source);
  assert.deepEqual(p.confirmAction, owner.confirmAction);
  assert.deepEqual(p.notifyOptions, owner.notifyOptions);
  assert.deepEqual(p.topicIds, [owner.topicId]);
  assert.equal(p.actionProposal?.summary, owner.summary);
});

test("非法 finding/memory ID、未选中动作、缺项和成稿无证据均拒绝", () => {
  const f = { id: "f1", actorId: "u1", sourceKey: "mail:1", at: T0, expiresAt: T0 + MIN, proposal: proposal() };
  const batch: ReviewBatch = { id: "b", actorId: "u1", revision: "r", findings: [f] };
  const ctx = { revision: "r", memories: [], current: {} };
  const base = { message: "有新变化", usedFindingIds: ["f1"], usedMemoryIds: [], dispositions: { f1: "selected" } };
  for (const bad of [
    { ...base, usedFindingIds: ["other"] }, { ...base, usedMemoryIds: ["private"] },
    { ...base, actionFindingId: "other" }, { ...base, dispositions: {} },
    { ...base, usedFindingIds: [] }, { ...base, message: "" },
  ]) assert.throws(() => parseBriefingOutput(JSON.stringify(bad), batch, ctx));
});

test("进程中断的 claim 租约到期可恢复，多实例不能同时认领同一用户", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "review-lease-"));
  const a = new ProactiveReviewStore(join(dir, "review.sqlite"));
  const b = new ProactiveReviewStore(join(dir, "review.sqlite"));
  t.after(() => { a.close(); b.close(); rmSync(dir, { recursive: true, force: true }); });
  const id = a.intake(proposal(), T0)!;
  assert.ok(a.claim("u1", [id], "r", T0));
  assert.equal(b.claim("u1", [id], "r", T0), undefined);
  assert.equal(b.pending(T0 + 90_000).length, 0, "租约恢复后还有退避");
  assert.equal(b.pending(T0 + 150_000).length, 1);
  assert.ok(b.claim("u1", [id], "r", T0 + 150_000));
});
