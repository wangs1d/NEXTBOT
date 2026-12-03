// 事由账本 + 统一出口（2026-12-03 对齐 Muse）：
//  - 同一件事换个说法 → 归到同一个 topic；
//  - 不同事件用同一句模板话术 → 仍是两个 topic，各自能说；
//  - 冷静期内再来一次 → 不发消息、落「想法」；
//  - 同 topic + 同正文重复 → messageId 幂等，直接被出口吞掉。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ProactiveDeliveryService } from "../src/proactivity/delivery-service.js";
import { FrequencyGovernor } from "../src/proactivity/frequency-governor.js";
import { OutboundBroker } from "../src/proactivity/outbound-broker.js";
import { OutcomeStore } from "../src/proactivity/outcome-store.js";
import type { ProactiveProposal } from "../src/proactivity/pipeline-types.js";
import { PresenceService } from "../src/proactivity/presence-service.js";
import { ProactivePipeline } from "../src/proactivity/proactive-pipeline.js";
import { SpokenLedger } from "../src/proactivity/spoken-ledger.js";
import { TopicStore } from "../src/proactivity/topic-store.js";

const T0 = new Date(2026, 11, 3, 22, 0, 0).getTime();
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test("事由归并：换个说法说同一件事 → 同一个 topic", () => {
  const store = new TopicStore();
  const a = store.resolve({
    actorId: "u1",
    text: "阿里云备案已经交到管局审核了，接下来等着就行。",
    at: T0,
  });
  const b = store.resolve({
    actorId: "u1",
    text: "另外阿里云备案已经交到管局了，等结果就行。",
    at: T0 + 9 * 60_000,
  });
  assert.equal(a.topicId, b.topicId);
});

test("事由归并：不同事件用同一句模板话术 → 仍是两件事", () => {
  const store = new TopicStore();
  const a = store.resolve({
    actorId: "u1",
    text: "今天面试辛苦了",
    explicitTopicId: "commitment:fu_a",
    at: T0,
  });
  const b = store.resolve({
    actorId: "u1",
    text: "今天面试辛苦了",
    explicitTopicId: "commitment:fu_b",
    at: T0 + 2 * HOUR,
  });
  assert.notEqual(a.topicId, b.topicId, "显式事由优先于文本相似");
});

test("事由冷静期：说过之后 7 天内冷却，到期恢复", () => {
  const store = new TopicStore(undefined, { cooldownMs: 7 * DAY });
  const t = store.resolve({ actorId: "u1", text: "去梦乐城这趟车还走不走", at: T0 });
  store.recordSpoken({ topicId: t.topicId, messageId: "pm_1", text: "去梦乐城这趟车还走不走", at: T0 });
  assert.ok(store.coolingRemaining(t.topicId, T0 + HOUR) > 6 * DAY);
  assert.equal(store.coolingRemaining(t.topicId, T0 + 8 * DAY), 0);
});

test("事由回灌：连续两次忽略 → 冷静期翻倍", () => {
  const store = new TopicStore(undefined, { cooldownMs: 7 * DAY });
  const t = store.resolve({ actorId: "u1", text: "梦乐城那趟车", at: T0 });
  store.recordSpoken({ topicId: t.topicId, messageId: "pm_1", text: "梦乐城那趟车", at: T0 });
  store.noteOutcome(t.topicId, false, T0 + DAY);
  store.noteOutcome(t.topicId, false, T0 + 2 * DAY);
  assert.ok(store.coolingRemaining(t.topicId, T0 + 10 * DAY) > 0, "两次忽略后 7 天不够，还在冷却");
});

function proposal(overrides: Partial<ProactiveProposal> = {}): ProactiveProposal {
  return {
    proposalId: "p_topic",
    actorId: "u1",
    kind: "agent_pulse",
    tier: "social",
    importance: "low",
    dedupKey: "k1",
    title: "",
    summary: "阿里云备案已经交到管局审核了，接下来等着就行。",
    directText: "阿里云备案已经交到管局审核了，接下来等着就行。",
    evidence: ["test"],
    createdAt: T0,
    source: "initiative",
    ...overrides,
  };
}

test("出口：同 topic 冷静期内的新进展不发消息，转成想法", () => {
  const dir = mkdtempSync(join(tmpdir(), "topic-broker-"));
  const now = { value: T0 };
  try {
    const presence = new PresenceService();
    const delivered: string[] = [];
    const ideas: string[] = [];
    const governor = new FrequencyGovernor({ ignoreEnv: true, dailyBudget: 50, mergeWindowMs: 0 });
    const pipeline = new ProactivePipeline({
      dataPath: dir,
      governor,
      suppression: { isSuppressed: () => ({ suppressed: false, reason: "" }) },
      presence,
      lastConversationAt: () => null,
      delivery: new ProactiveDeliveryService({
        trySend: (_a, json) => {
          delivered.push(json);
          return true;
        },
      }),
      outcomes: new OutcomeStore(join(dir, "outcomes.json")),
      nowFn: () => now.value,
      onIdea: (_p, text) => {
        ideas.push(text);
      },
    });
    presence.markConnected("u1", T0 - 60_000);

    const first = pipeline.submitProposal(proposal());
    assert.equal(first.verdict, "delivered");
    assert.equal(delivered.length, 1);

    // 9 分钟后再来一条：同一件事，换了个说法
    now.value = T0 + 9 * 60_000;
    const second = pipeline.submitProposal(
      proposal({
        proposalId: "p_topic2",
        dedupKey: "k2",
        // 同一件事的新进展（不是重复句）：冷静期内该转想法，而不是再说一遍
        summary: "阿里云备案今天退回补材料了，得重新交一次。",
        directText: "阿里云备案今天退回补材料了，得重新交一次。",
      }),
    );
    assert.equal(second.verdict, "merged");
    assert.ok(second.reasonChain.join("|").includes("topic_cooling"), second.reasonChain.join("|"));
    assert.equal(delivered.length, 1, "冷静期内不再弹第二条");
    assert.equal(ideas.length, 1, "但也没丢：变成一条想法");
    const d = pipeline.diagnostics();
    assert.equal(d.pending.length, 0, "已发送/已转想法的都不再滞留待发区");
    assert.ok(d.topics.some((t) => t.lastMessageId), "事由账本记下了已发送的消息 id");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("出口：同 topic + 同正文重复提交 → messageId 幂等，不必依赖相似度", () => {
  const dir = mkdtempSync(join(tmpdir(), "broker-idem-"));
  try {
    const topics = new TopicStore(join(dir, "topics.json"));
    const spoken = new SpokenLedger(join(dir, "spoken.json"));
    let sent = 0;
    const broker = new OutboundBroker({
      governor: new FrequencyGovernor({ ignoreEnv: true, mergeWindowMs: 0 }),
      topics,
      spoken,
      now: () => T0,
      deliverWs: () => {
        sent += 1;
        return { ok: true, deliveryId: "d1" };
      },
      hasPushChannel: () => false,
      onCommitted: () => {},
      isEssential: () => false,
    });
    const p = proposal({ topicId: "topic:icp" });
    assert.equal(broker.commit(p, p.directText!).ok, true);
    const again = broker.commit(p, p.directText!);
    assert.equal(again.ok, false);
    assert.equal(again.landed, true, "重复内容被出口消化，不重投");
    assert.equal(sent, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
