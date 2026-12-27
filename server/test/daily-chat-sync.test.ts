import assert from "node:assert/strict";
import test from "node:test";

import { chatSyncRecordsToTurns, type ChatSyncRecord } from "../src/services/daily-chat-sync-service.js";

function message(
  role: "user" | "assistant" | "system",
  text: string,
  messageId: string,
  timestamp: string,
): ChatSyncRecord["messages"][number] {
  return { role, text, messageId, timestamp };
}

test("跨端同步先合成完整轮次，再进入 canonical WAL/journal", () => {
  const turns = chatSyncRecordsToTurns("actor-sync", [
    message("user", "我出来散步了", "u1", "2026-12-25T12:07:00.000Z"),
    message("assistant", "好，留意安全。", "a1", "2026-12-25T12:07:05.000Z"),
    message("user", "聊聊机器人", "u2", "2026-12-25T12:09:00.000Z"),
    message("assistant", "可以。", "a2", "2026-12-25T12:09:05.000Z"),
  ]);

  assert.equal(turns.length, 2);
  assert.deepEqual(turns.map((turn) => turn.messageId), ["u1", "u2"]);
  assert.equal(turns[0]?.userText, "我出来散步了");
  assert.equal(turns[0]?.assistantText, "好，留意安全。");
});

test("单条用户消息与主动助手消息也各自保持一条 canonical 记录", () => {
  const userOnly = chatSyncRecordsToTurns("actor-sync", [
    message("system", "忽略系统排版", "s0", "2026-12-25T12:00:00.000Z"),
    message("user", "只说一句", "u1", "2026-12-25T12:01:00.000Z"),
  ]);
  const assistantOnly = chatSyncRecordsToTurns("actor-sync", [
    message("assistant", "主动提醒", "a2", "2026-12-25T12:02:00.000Z"),
  ]);
  assert.equal(userOnly.length, 1);
  assert.equal(userOnly[0]?.assistantText, "");
  assert.equal(assistantOnly.length, 1);
  assert.equal(assistantOnly[0]?.userText, "");
  assert.equal(assistantOnly[0]?.assistantText, "主动提醒");
});
