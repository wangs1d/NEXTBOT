// 事实 / 表达分离（2026-12-11）：
//  - summary 是内部材料，永远不能成为用户可见正文；
//  - 无 directText 时正文回退到 title，而不是 summary；
//  - 统一出口拒绝「把 summary 当正文」的投递。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { buildBoardRules } from "../src/proactivity/mapping-rules.js";
import { MessageOutbox } from "../src/proactivity/message-outbox.js";
import { OutboundBroker } from "../src/proactivity/outbound-broker.js";
import type { ProactiveProposal } from "../src/proactivity/pipeline-types.js";
import { SpokenLedger } from "../src/proactivity/spoken-ledger.js";
import { TopicStore } from "../src/proactivity/topic-store.js";
import { isMaterialAsBody, resolveUserFacingText } from "../src/proactivity/user-facing-text.js";

const T0 = new Date(2026, 11, 11, 10, 0, 0).getTime();

test("用户可见正文只认 directText/title，绝不回退 summary", () => {
  assert.equal(
    resolveUserFacingText({ directText: "已生成的正文", summary: "内部材料", title: "标题" }),
    "已生成的正文",
  );
  assert.equal(
    resolveUserFacingText({ directText: undefined, summary: "内部材料", title: "「周会」15 分钟后开始" }),
    "「周会」15 分钟后开始",
  );
  assert.equal(
    resolveUserFacingText({ directText: "", summary: "内部材料", title: "" }),
    "",
  );
});

test("把 summary 当正文会被识别为 material leak", () => {
  const p = { directText: undefined, summary: "相关记忆：用户下周去上海", title: "提醒" };
  assert.equal(isMaterialAsBody(p, "相关记忆：用户下周去上海"), true);
  assert.equal(isMaterialAsBody(p, "提醒"), false);
  assert.equal(isMaterialAsBody({ ...p, directText: "正常正文" }, "相关记忆：用户下周去上海"), false);
});

test("meeting_soon 硬规则已删除：日程预告不再产出模板事件", async () => {
  // 2026-12-12：规则表里不再有 meeting_soon。预告事实走 AgentPulse 材料，
  // 措辞由 Prompt 引导 Agent 自己组织，杜绝「X 分钟后开始」模板句。
  const rules = buildBoardRules();
  assert.equal(rules.find((r) => r.id === "meeting_soon"), undefined);
});

function proposal(overrides: Partial<ProactiveProposal> = {}): ProactiveProposal {
  return {
    proposalId: "p_text",
    actorId: "u1",
    kind: "agent_pulse",
    tier: "social",
    importance: "medium",
    dedupKey: "dedup:text",
    title: "标题",
    summary: "内部材料",
    evidence: [],
    createdAt: T0,
    source: "test",
    ...overrides,
  };
}

test("统一出口拒绝 material-as-body；正常正文先落消息行再投递", () => {
  const dir = mkdtempSync(join(tmpdir(), "nextbot-text-"));
  try {
    const outbox = new MessageOutbox(join(dir, "outbox.json"), { nowFn: () => T0 });
    let deliveredText: string | null = null;
    let outboxRecordedBeforeDelivery = false;
    const broker = new OutboundBroker({
      governor: {} as never,
      topics: new TopicStore(),
      spoken: new SpokenLedger(),
      outbox,
      now: () => T0,
      deliverWs: (_p, text) => {
        deliveredText = text;
        outboxRecordedBeforeDelivery = outbox.snapshot(10).some((r) => r.text === text);
        return { ok: true, deliveryId: "d1" };
      },
      hasPushChannel: () => false,
      onCommitted: () => {},
      isEssential: () => false,
    });

    // 1) summary 当正文：拒绝，不投递
    const leak = broker.commit(proposal({ directText: undefined }), "内部材料");
    assert.equal(leak.ok, false);
    assert.equal(leak.reason, "material_not_rendered");
    assert.equal(deliveredText, null, "内部材料不能进入投递通道");

    // 2) 正常正文：先落消息行，再投递
    const ok = broker.commit(proposal({ directText: "周会 15 分钟后开始。" }), "周会 15 分钟后开始。");
    assert.equal(ok.ok, true);
    assert.equal(deliveredText, "周会 15 分钟后开始。");
    assert.equal(outboxRecordedBeforeDelivery, true, "通知前消息行必须已持久化");
    assert.equal(outbox.get(ok.messageId!)?.state, "delivered");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
