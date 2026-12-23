// 两条主动通道 × 统一五档（2026-12-22）：
//   通道 A：后台扫描发现 → BriefingEvaluator 批审成稿 → 统一管道 → 发送
//   通道 B：AgentChatService 统一上下文闲聊 → 统一管道（不再进批审、不再自带时机硬闸）→ 发送
// 锁住：两条通道都能真实触发投递；发送时机/额度确实受用户五档（安静/克制/标准/主动/黏人）统一控制。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { AgentChatService, type AgentChatContext } from "../src/proactivity/agent-chat.js";
import { BriefingEvaluator } from "../src/proactivity/briefing-evaluator.js";
import { ProactiveDeliveryService } from "../src/proactivity/delivery-service.js";
import { FrequencyGovernor } from "../src/proactivity/frequency-governor.js";
import { chatGuideOf, policyOf } from "../src/proactivity/frequency-policy.js";
import { OutcomeStore } from "../src/proactivity/outcome-store.js";
import type { ProactiveProposal } from "../src/proactivity/pipeline-types.js";
import { PresenceService } from "../src/proactivity/presence-service.js";
import { ProactivePipeline } from "../src/proactivity/proactive-pipeline.js";
import { TouchpointPlanner, type FrequencyTier } from "../src/proactivity/touchpoint-planner.js";

const T0 = new Date(2026, 11, 22, 15, 0, 0).getTime(); // 本地周二 15:00

function chatCtx(tier: FrequencyTier): AgentChatContext {
  return {
    lines: ["【现在】2026-12-22 周二 15:00（下午）", "【他此刻状态】在线：active", "【距上次对话】2 小时前"],
    persona: "你是 king，一个嘴碎但靠谱的私人助理。",
    memories: [],
    spokenToday: [],
    contextVersion: "v1",
    evidence: [],
    frequencyTier: tier,
    frequencyLabel: policyOf(tier).label,
    frequencyGuide: chatGuideOf(tier),
  };
}

function harness(t: TestContext, tier: FrequencyTier) {
  const dir = mkdtempSync(join(tmpdir(), `tier-channels-${tier}-`));
  const clock = { value: T0 };
  const delivered: Array<{ actorId: string; json: string }> = [];
  const prompts: string[] = [];
  const presence = new PresenceService();
  presence.markConnected("u1", T0 - 60_000);

  const governor = new FrequencyGovernor({
    ignoreEnv: true,
    dailyBudget: 1000,
    tierOf: () => tier,
    nowFn: () => new Date(clock.value),
  });
  const planner = new TouchpointPlanner({
    timing: { postWakeMinutes: () => 7 * 60 + 20, bedtimeHour: () => null },
    previewMinutesOf: () => 21 * 60,
    commuteMinutesOf: () => ({ leaveHome: 8 * 60 + 20, leaveWork: 18 * 60 + 10 }),
    middayMinutesOf: () => 12 * 60 + 30,
    rhythmConfidence: () => 0.8,
    frequencyTierOf: () => tier,
    nowFn: () => clock.value,
  });

  let evaluator!: BriefingEvaluator;
  const pipeline = new ProactivePipeline({
    dataPath: dir,
    nowFn: () => clock.value,
    governor,
    planner,
    // 与 bootstrap 同一口径：主动/黏人档 Agent 自己的开口豁免排槽；安静/克制/标准照常排槽
    pulseImmediate: () => tier === "chatty" || tier === "clingy",
    suppression: { isSuppressed: () => ({ suppressed: false, reason: "" }) },
    presence,
    lastConversationAt: () => clock.value - 6 * 3600_000,
    delivery: new ProactiveDeliveryService({
      trySend: (actorId, json) => {
        delivered.push({ actorId, json });
        return true;
      },
    }),
    outcomes: new OutcomeStore(join(dir, "outcomes.json")),
    // 生产装配带批审：通道 A 的扫描提案会进入评审批次；通道 B 的 agent_chat 不应进入
    batchIntake: (p) => evaluator.intakeProposal(p),
    validateReviewed: (p) => evaluator.validateProposal(p),
    onReviewReceipt: (p, state) => evaluator.receipt(p, state),
    historyLanding: { land: () => "landed" },
  });

  const reviewMessages: string[] = [];
  evaluator = new BriefingEvaluator({
    path: join(dir, "briefings.json"),
    now: () => clock.value,
    windowMsOf: () => 0,
    revision: () => "memory-v1",
    context: async () => ({ revision: "memory-v1", memories: [], current: {} }),
    submit: (p) => pipeline.submitProposal(p),
    review: async (prompt) => {
      prompts.push(prompt);
      const input = JSON.parse(prompt.split("\n").at(-1)!) as { findings: Array<{ id: string }> };
      const used = input.findings.map((f) => f.id);
      const message = reviewMessages.shift() ?? "";
      return JSON.stringify({
        message,
        usedFindingIds: used,
        usedMemoryIds: [],
        dispositions: Object.fromEntries(input.findings.map((f) => [f.id, used.length ? "selected" : "silent"])),
      });
    },
  });

  t.after(async () => {
    await pipeline.stop();
    await evaluator.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  /** 通道 B：真实 AgentChatService（模型替身说「想聊」） */
  function chatService(llmText = '{"thought":"想问问面试","speak":true,"messages":["面试准备得怎么样"]}') {
    return new AgentChatService({
      actors: () => ["u1"],
      context: () => chatCtx(tier),
      llmComplete: async () => llmText,
      submitProposal: (p) => pipeline.submitProposal(p),
      // 与 bootstrap 同口径：评估节流 = 统一五档合并窗口
      evalGapMsOf: () => governor.mergeWindowMsOf("u1"),
      nowFn: () => clock.value,
      enabled: () => true,
    });
  }

  /** 通道 A：一条后台扫描发现（邮件类） */
  function scan(subject: string, summary: string) {
    return pipeline.submitProposal({
      proposalId: `p_${subject}`,
      actorId: "u1",
      kind: "intel",
      tier: "social",
      importance: "medium",
      dedupKey: `mail:${subject}`,
      sourceKey: `mail:${subject}`,
      source: "mail",
      sourceVersion: 1,
      title: subject,
      summary,
      evidence: [`mail:${subject}`],
      createdAt: clock.value,
      originAt: clock.value,
    } as ProactiveProposal);
  }
  async function flushScanReview(message: string) {
    reviewMessages.push(message);
    await evaluator.flush(clock.value);
  }

  return { clock, pipeline, evaluator, presence, delivered, prompts, governor, planner, chatService, scan, flushScanReview };
}

const said = (delivered: Array<{ json: string }>) =>
  delivered.map((d) => {
    const p = JSON.parse(d.json).payload ?? {};
    const bubbles = Array.isArray(p.bubbles) ? p.bubbles : [];
    return bubbles.length ? bubbles.map((b: { text?: string }) => String(b.text ?? "")).join("\n") : String(p.finalText ?? "");
  });

// ─── 通道 B：真实触发 + 时机由五档统一控制 ───

test("通道 B：标准档 15:00 闲聊 → 不进批审，按触点排槽到下班槽 18:10 才发", async (t) => {
  const h = harness(t, "normal");
  const svc = h.chatService();
  const res = await svc.check();
  assert.equal(res.reason, "sent");
  assert.equal(res.verdict, "deferred", "排到未来触点槽 → 先挂起");
  assert.equal(h.prompts.length, 0, "agent_chat 不得进入简报批审");
  assert.equal(h.delivered.length, 0, "15:00 不当场弹");
  assert.ok(res.prompt?.includes("【用户的主动频率偏好】「标准」"), "档位口径要进提示词");

  // 未到 18:10 不发；到点才发
  h.clock.value = new Date(2026, 11, 22, 18, 9, 0).getTime();
  h.pipeline.flushDue(h.clock.value);
  assert.equal(h.delivered.length, 0);
  h.clock.value = new Date(2026, 11, 22, 18, 10, 0).getTime() + 1;
  h.pipeline.flushDue(h.clock.value);
  assert.equal(h.delivered.length, 1, "到触点槽点才发");
  assert.match(said(h.delivered)[0]!, /面试准备得怎么样/);
});

test("通道 B：主动/黏人档豁免排槽即时说，合并窗口随档位（主动 15min / 黏人 10min）", async (t) => {
  for (const [tier, waitMin] of [["chatty", 15], ["clingy", 10]] as const) {
    const h = harness(t, tier);
    const res = await h.chatService().check();
    assert.equal(res.reason, "sent");
    assert.equal(res.verdict, "deferred", "压合并窗口，不当场弹");
    assert.equal(h.delivered.length, 0);
    h.clock.value = T0 + waitMin * 60_000 - 1;
    h.pipeline.flushDue(h.clock.value);
    assert.equal(h.delivered.length, 0, `${tier} 档窗口内不发`);
    h.clock.value = T0 + waitMin * 60_000 + 1;
    h.pipeline.flushDue(h.clock.value);
    assert.equal(h.delivered.length, 1, `${tier} 档到窗口即发`);
  }
});

test("通道 B：安静档没有午间/通勤/下班槽，15:00 的闲聊排到 21:00 睡前预览槽（同一套触点计划）", async (t) => {
  const h = harness(t, "quiet");
  const res = await h.chatService().check();
  assert.equal(res.reason, "sent");
  assert.equal(res.verdict, "deferred");
  assert.equal(h.delivered.length, 0);
  assert.ok(res.prompt?.includes("【用户的主动频率偏好】「安静」"));
  h.clock.value = new Date(2026, 11, 22, 20, 59, 0).getTime();
  h.pipeline.flushDue(h.clock.value);
  assert.equal(h.delivered.length, 0, "安静档白天不发");
  h.clock.value = new Date(2026, 11, 22, 21, 0, 0).getTime() + 1;
  h.pipeline.flushDue(h.clock.value);
  assert.equal(h.delivered.length, 1, "到睡前预览槽才发");
});

// ─── 通道 A：扫描 → Agent 评审 → 发送，且受五档预算约束 ───

test("通道 A：扫描发现 → 批审成稿 → 统一管道发送（标准档 3 条都真实送达）", async (t) => {
  const h = harness(t, "normal");
  const msgs = ["王哥，会议改到明天下午三点。", "王哥，包裹到驿站了。", "王哥，账单明天到期。"];
  for (let i = 0; i < msgs.length; i++) {
    // 三条间隔 3 小时（同一天 15:00 / 18:00 / 21:00）：越过同 kind 的 2h 兜底冷却，单看当日档位额度
    if (i > 0) h.clock.value += 3 * 3600_000;
    const r = h.scan(`s${i}`, msgs[i]!);
    assert.equal(r.verdict, "deferred");
    assert.ok(r.reasonChain.includes("batch_review_pending"), "通道 A 仍走批审");
    await h.flushScanReview(msgs[i]!);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(h.delivered.length, 3, "标准档 3 条扫描消息全部送达");
  assert.deepEqual(h.prompts.length, 3, "通道 A 每批都经过评审模型");
});

test("通道 A：安静档（每日 2 条）第 3 条被统一频控拦下；黏人档不封顶", async (t) => {
  const msgs = ["王哥，会议改到明天下午三点。", "王哥，包裹到驿站了。", "王哥，账单明天到期。"];

  const quiet = harness(t, "quiet");
  for (let i = 0; i < msgs.length; i++) {
    if (i > 0) quiet.clock.value += 3 * 3600_000;
    quiet.scan(`s${i}`, msgs[i]!);
    await quiet.flushScanReview(msgs[i]!);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(quiet.delivered.length, 2, "安静档每日总量 2 条：第 3 条必须被拦");
  assert.equal(policyOf("quiet").dailyTotal, 2);

  const clingy = harness(t, "clingy");
  for (let i = 0; i < msgs.length; i++) {
    if (i > 0) clingy.clock.value += 3 * 3600_000;
    clingy.scan(`s${i}`, msgs[i]!);
    await clingy.flushScanReview(msgs[i]!);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  assert.equal(clingy.delivered.length, 3, "黏人档不封顶：3 条都送达");
});

// ─── 统一五档：预算 / 合并窗口 / 即时豁免 都是同一份 policyOf(tier) ───

test("统一五档参数：安静 < 克制 < 标准 < 主动 < 黏人（日额度递增、合并窗口递减）", () => {
  const tiers: FrequencyTier[] = ["quiet", "reserved", "normal", "chatty", "clingy"];
  const totals = tiers.map((tier) => policyOf(tier).dailyTotal);
  const socials = tiers.map((tier) => policyOf(tier).socialDaily);
  const windows = tiers.map((tier) => policyOf(tier).mergeWindowMs);
  for (let i = 1; i < tiers.length; i++) {
    assert.ok(totals[i]! >= totals[i - 1]!, "日额度随档位递增");
    assert.ok(socials[i]! >= socials[i - 1]!, "社交额度随档位递增");
    assert.ok(windows[i]! <= windows[i - 1]!, "合并窗口随档位递减");
  }
  assert.deepEqual(windows, [120, 60, 30, 15, 10].map((m) => m * 60_000));

  for (const tier of tiers) {
    const gov = new FrequencyGovernor({
      ignoreEnv: true,
      dailyBudget: 1000,
      tierOf: () => tier,
      nowFn: () => new Date(T0),
    });
    const cap = policyOf(tier).socialDaily;
    const loops = Number.isFinite(cap) ? cap : 12; // 黏人档无上限：抽样验证不拦截即可
    for (let i = 0; i < loops; i++) {
      const kind = `agent_chat_${i}`; // 每次换 kind：单看档位额度，不被同 kind 兜底冷却掩盖
      const v = gov.canTrigger("u1", kind, "low", new Date(T0), { tier: "social" });
      assert.equal(v.allowed, true, `${tier} 档第 ${i + 1} 条社交应放行`);
      gov.record("u1", kind, new Date(T0), "social");
    }
    if (Number.isFinite(cap)) {
      const blocked = gov.canTrigger("u1", "agent_chat_overflow", "low", new Date(T0), { tier: "social" });
      assert.equal(blocked.allowed, false, `${tier} 档超出 ${cap} 条应拦截`);
    }
  }
});