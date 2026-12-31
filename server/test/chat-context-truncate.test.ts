import test from "node:test";
import assert from "node:assert/strict";

import { ChatThreadStore } from "../src/external-model/chat-thread-store.js";

function withTruncateMode<T>(fn: () => Promise<T> | T): Promise<T> | T {
  const prev = process.env.CHAT_CONTEXT_MODE;
  process.env.CHAT_CONTEXT_MODE = "truncate";
  const restore = () => {
    if (prev === undefined) delete process.env.CHAT_CONTEXT_MODE;
    else process.env.CHAT_CONTEXT_MODE = prev;
  };
  try {
    const out = fn();
    if (out && typeof (out as Promise<T>).then === "function") {
      return (out as Promise<T>).finally(restore);
    }
    restore();
    return out;
  } catch (err) {
    restore();
    throw err;
  }
}

test("truncate mode: 超窗直接硬截断，不生成 recap，不调用摘要器", () =>
  withTruncateMode(() => {
    const store = new ChatThreadStore(null);
    let summarizerCalls = 0;
    store.setRecapSummarizer(async () => {
      summarizerCalls += 1;
      return { lines: ["SHOULD_NOT_EXIST"], pins: [] };
    });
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
    assert.equal(serialized.includes("SHOULD_NOT_EXIST"), false);
    assert.equal(summarizerCalls, 0, "截断模式不应调用 LLM 摘要器");
    assert.equal(serialized.includes("user turn 1\""), false, "滑出窗口的旧消息应直接丢弃");
    assert.ok(serialized.includes("user turn 60"), "最近消息应保留");
    assert.ok(thread.length <= 1 + 24, `system + 最近窗口 ≤ 25 条，实际 ${thread.length}`);
  }));

test("truncate mode: 旧线程遗留的 [session-recap] 会被清掉", () =>
  withTruncateMode(() => {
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
  }));
