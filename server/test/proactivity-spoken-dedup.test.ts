// 主动消息「说完就收手」的两道闸（2026-12-03 用户定调）：
//  1. 最小间隔：上一条自发消息之后要隔一个合并窗口才允许再说（短信扫描 / 备案
//     回执 / 离线关怀各走各的 kind，分 kind 冷却一条也拦不住）；
//  2. 内容去重 + 已发送标记：同一件事换个说法再来一次，直接不再说——标记落盘，
//     重启/重连都不会把「已经说过的话」当新消息再推一遍。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ProactiveDeliveryService } from "../src/proactivity/delivery-service.js";
import { FrequencyGovernor } from "../src/proactivity/frequency-governor.js";
import { OutcomeStore } from "../src/proactivity/outcome-store.js";
import type { ProactiveProposal } from "../src/proactivity/pipeline-types.js";
import { PresenceService } from "../src/proactivity/presence-service.js";
import { ProactivePipeline } from "../src/proactivity/proactive-pipeline.js";
import { SpokenLedger } from "../src/proactivity/spoken-ledger.js";
import { isSameTopicText, mergeDistinctLines } from "../src/proactivity/text-duplicate.js";

const NOON = new Date(2026, 11, 3, 22, 18, 0).getTime();
const MIN = 60_000;

function proposal(overrides: Partial<ProactiveProposal> = {}): ProactiveProposal {
  return {
    proposalId: "p_1",
    actorId: "user-a",
    kind: "agent_pulse",
    tier: "social",
    importance: "low",
    dedupKey: "pulse:1",
    title: "",
    summary: "阿里云备案已经交到管局审核了，接下来等着就行。",
    directText: "阿里云备案已经交到管局审核了，接下来等着就行。",
    evidence: ["test"],
    createdAt: NOON,
    source: "initiative",
    ...overrides,
  };
}

function makeHarness(opts: { now: () => number }) {
  const dir = mkdtempSync(join(tmpdir(), "proactive-dup-"));
  const presence = new PresenceService();
  const delivered: Array<{ actorId: string; json: string }> = [];
  const governor = new FrequencyGovernor({ ignoreEnv: true, dailyBudget: 50 });
  const pipeline = new ProactivePipeline({
    dataPath: dir,
    governor,
    suppression: { isSuppressed: () => ({ suppressed: false, reason: "" }) },
    presence,
    lastConversationAt: () => null,
    delivery: new ProactiveDeliveryService({
      trySend: (_actorId, json) => {
        delivered.push({ actorId: _actorId, json });
        return true;
      },
    }),
    outcomes: new OutcomeStore(join(dir, "outcomes.json")),
    nowFn: opts.now,
    historyLanding: { land: () => "landed" },
  });
  return { pipeline, presence, governor, delivered, dir };
}

function said(delivered: Array<{ json: string }>): string[] {
  return delivered.map((d) => JSON.parse(d.json).payload?.finalText ?? "");
}

test("间隔闸：上一条刚说完，第二条非必达消息先压住，窗口过后才发", () => {
  const now = { value: NOON };
  const h = makeHarness({ now: () => now.value });
  try {
    h.presence.markConnected("user-a", NOON - MIN);
    const first = h.pipeline.submitProposal(proposal());
    assert.equal(first.verdict, "delivered");
    assert.equal(h.delivered.length, 1);

    now.value = NOON + 9 * MIN; // 用户实拍：9 分钟后又来一条
    const second = h.pipeline.submitProposal(
      proposal({
        proposalId: "p_2",
        dedupKey: "pulse:2",
        // 另一条来源（离线关怀）：kind 不同，才说明「分 kind 冷却拦不住」这件事
        kind: "followup",
        summary: "手机挂了快十一个钟头，是没电了还是忘带了？",
        directText: "手机挂了快十一个钟头，是没电了还是忘带了？",
      }),
    );
    assert.equal(second.verdict, "deferred", "窗口内不再开口");
    assert.ok(second.reasonChain.some((r) => r.startsWith("agent_gap:")), "原因链写明间隔闸");
    assert.equal(h.delivered.length, 1, "第二条没有当场弹出去");

    // 标准档 30 分钟窗口：到点才补发（设备心跳按 30 分钟续上，别让人被判成离线）
    now.value = NOON + 30 * MIN + 1000;
    h.presence.markConnected("user-a", now.value - MIN);
    h.pipeline.flushDue(now.value);
    assert.equal(h.delivered.length, 2);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("内容去重：同一件事换个说法 → 不再说第二遍", () => {
  const now = { value: NOON };
  const h = makeHarness({ now: () => now.value });
  try {
    h.presence.markConnected("user-a", NOON - MIN);
    h.pipeline.submitProposal(proposal());
    assert.equal(h.delivered.length, 1);

    now.value = NOON + 40 * MIN; // 间隔闸已过，只剩内容判断
    const dup = h.pipeline.submitProposal(
      proposal({
        proposalId: "p_dup",
        dedupKey: "pulse:dup",
        summary: "另外阿里云备案已经交到管局了，等结果就行。",
        directText: "另外阿里云备案已经交到管局了，等结果就行。",
      }),
    );
    assert.equal(dup.verdict, "merged");
    assert.ok(dup.reasonChain.some((r) => r.includes("already_spoken")));
    assert.equal(h.delivered.length, 1, "同一件事没有说两遍");

    // 换了话题的消息该发（去重不能把正常内容也吞掉）
    now.value = NOON + 41 * MIN;
    const other = h.pipeline.submitProposal(
      proposal({
        proposalId: "p_other",
        dedupKey: "pulse:other",
        // followup 是「按事记冷却」的 kind：换一件事不被上一条的 agent_pulse 冷却挡住
        kind: "followup",
        summary: "你昨天问的移动短信我翻到几条了，要念念不？",
        directText: "你昨天问的移动短信我翻到几条了，要念念不？",
      }),
    );
    assert.equal(other.verdict, "delivered");
    assert.equal(h.delivered.length, 2);
  } finally {
    rmSync(h.dir, { recursive: true, force: true });
  }
});

test("已发送标记落盘：重启后同一件事仍被认成说过", () => {
  const dir = mkdtempSync(join(tmpdir(), "spoken-ledger-"));
  try {
    const ledger = new SpokenLedger(join(dir, "spoken.json"));
    ledger.record({ actorId: "u1", key: "k1", text: "阿里云备案已经交到管局审核了", at: NOON });
    ledger.flush();

    const reopened = new SpokenLedger(join(dir, "spoken.json"));
    assert.equal(
      reopened.hasSpoken("u1", "k2", "另外阿里云备案已经交到管局了，等结果就行", NOON + 5 * MIN).spoken,
      true,
    );
    assert.equal(
      reopened.hasSpoken("u1", "k3", "你昨天问的移动短信我翻到几条了", NOON + 5 * MIN).spoken,
      false,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("文本相似判定：措辞不同但同一件事算重复，不同话题不算", () => {
  assert.equal(
    isSameTopicText(
      "阿里云备案已经交到管局审核了，接下来等着就行。",
      "另外阿里云备案已经交到管局了，等结果就行。",
    ),
    true,
  );
  assert.equal(
    isSameTopicText("明天上午十点评审，记得提前十分钟进会。", "你要的咖啡我下单了，下午送到。"),
    false,
  );
  // 合并时同一件事只留一句
  assert.equal(
    mergeDistinctLines([
      "阿里云备案已经交到管局审核了，接下来等着就行。",
      "另外阿里云备案已经交到管局了，等结果就行。",
      "明天的评审改到下午三点了。",
    ]).split("\n").length,
    2,
  );
});
