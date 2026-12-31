import test from "node:test";
import assert from "node:assert/strict";

import { ChatThreadStore } from "../src/external-model/chat-thread-store.js";

test("超窗直接硬截断：不生成 recap/待归纳区/关键钉，旧消息直接丢弃", () => {
  const store = new ChatThreadStore(null);
  const sid = "truncate-mode-test";
  for (let i = 1; i <= 60; i++) {
    store.appendTurn(
      sid,
      "system",
      { text: `user turn ${i}`, clientMessageId: `u-${i}` },
      `assistant turn ${i}`,
      undefined,
      undefined,
      `u-${i}`,
    );
  }
  const thread = store.thread(sid, "system");
  const serialized = JSON.stringify(thread);
  assert.equal(serialized.includes("[session-recap]"), false, "不得生成或保留 recap");
  assert.equal(serialized.includes("[unsummarized]"), false, "不得保留待归纳区");
  assert.equal(serialized.includes("关键钉"), false, "不得保留关键钉区");
  assert.equal(serialized.includes("user turn 1\""), false, "滑出窗口的旧消息应直接丢弃");
  assert.ok(serialized.includes("user turn 60"), "最近消息应保留");
  assert.ok(thread.length <= 1 + 24, `system + 最近窗口 ≤ 25 条，实际 ${thread.length}`);
});

test("遗留的 [session-recap] 摘要消息会被净化", () => {
  const store = new ChatThreadStore(null);
  const sid = "truncate-legacy-recap-test";
  const thread = store.thread(sid, "system") as Array<Record<string, unknown>>;
  thread.push({ role: "system", content: "[session-recap]\nEarlier conversation recap:\n- [12-30 10:00] 旧摘要" });
  thread.push({ role: "user", content: "hello" });
  thread.push({ role: "assistant", content: "hi" });
  store.appendTurn(
    sid,
    "system",
    { text: "再来一句", clientMessageId: "u-next" },
    "好",
    undefined,
    undefined,
    "u-next",
  );
  const after = JSON.stringify(store.thread(sid, "system"));
  assert.equal(after.includes("[session-recap]"), false, "遗留 recap 必须被剔除");
  assert.ok(after.includes("再来一句"));
});
