// 消息 outbox（2026-12-11）：先落消息、正文冻结、重试/补推不换说法。
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { MessageOutbox } from "../src/proactivity/message-outbox.js";

const T0 = new Date(2026, 11, 11, 9, 0, 0).getTime();

test("outbox：同一 messageId 正文冻结，重复 record 不覆盖", () => {
  const dir = mkdtempSync(join(tmpdir(), "nextbot-outbox-"));
  try {
    let now = T0;
    const outbox = new MessageOutbox(join(dir, "outbox.json"), { nowFn: () => now });
    const first = outbox.record({
      messageId: "pm_1",
      actorId: "u1",
      topicId: "topic:1",
      kind: "agent_pulse",
      title: "标题",
      text: "第一次的正文",
      importance: "medium",
      channel: "in_app",
    });
    assert.equal(first.text, "第一次的正文");
    assert.equal(first.state, "pending");

    now += 1000;
    const second = outbox.record({
      messageId: "pm_1",
      actorId: "u1",
      topicId: "topic:1",
      kind: "agent_pulse",
      title: "标题",
      text: "重试时换了一套说法",
      importance: "medium",
      channel: "mobile_push",
    });
    assert.equal(second.text, "第一次的正文", "重试必须沿用冻结正文");
    assert.equal(outbox.get("pm_1")?.attempts, 0, "record 不是尝试");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("outbox：尝试/送达/失败状态与持久化恢复", () => {
  const dir = mkdtempSync(join(tmpdir(), "nextbot-outbox-"));
  try {
    let now = T0;
    const path = join(dir, "outbox.json");
    const outbox = new MessageOutbox(path, { nowFn: () => now });
    outbox.record({
      messageId: "pm_2",
      actorId: "u1",
      topicId: "topic:2",
      kind: "schedule_upcoming",
      title: "周会",
      text: "周会 15 分钟后开始。",
      importance: "high",
      channel: "mobile_push",
    });
    outbox.markAttempt("pm_2", "mobile_push", "dp_1", "timeout");
    assert.equal(outbox.get("pm_2")?.attempts, 1);
    assert.equal(outbox.get("pm_2")?.lastError, "timeout");

    now += 1000;
    outbox.markDelivered("pm_2", { channel: "mobile_push", deliveryId: "dp_1" });
    assert.equal(outbox.get("pm_2")?.state, "delivered");
    assert.equal(outbox.stats().delivered, 1);

    // 重启恢复：正文与状态都还在
    const restored = new MessageOutbox(path, { nowFn: () => now });
    assert.equal(restored.get("pm_2")?.text, "周会 15 分钟后开始。");
    assert.equal(restored.get("pm_2")?.state, "delivered");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("outbox：过期未交付在重启加载时被裁掉", () => {
  // pending() 读点已随清理移除；过期项由 trim() 按 TTL 裁掉。
  const dir = mkdtempSync(join(tmpdir(), "nextbot-outbox-"));
  try {
    let now = T0;
    const path = join(dir, "outbox.json");
    const outbox = new MessageOutbox(path, { nowFn: () => now });
    outbox.record({
      messageId: "pm_3",
      actorId: "u1",
      topicId: "topic:3",
      kind: "agent_pulse",
      title: "标题",
      text: "正文",
      importance: "low",
      channel: "in_app",
      expiresAt: T0 + 1000,
    });
    now += 50 * 3600_000;
    // 新实例加载时按 48h pending TTL 裁掉未交付项
    const restored = new MessageOutbox(path, { nowFn: () => now });
    assert.equal(restored.get("pm_3"), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

