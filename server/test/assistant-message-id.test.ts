import test from "node:test";
import assert from "node:assert/strict";
import {
  assistantBaseIdFromAny,
  canonicalAssistantBubbleId,
  canonicalizeAssistantBubbles,
} from "../src/services/assistant-message-id.js";

test("单消息 ID 规范：首泡=基础 id，后续从 -b2 开始，绝不生成 -b1", () => {
  assert.equal(canonicalAssistantBubbleId("assistant-msg-1", 0), "assistant-msg-1");
  assert.equal(canonicalAssistantBubbleId("assistant-msg-1", 1), "assistant-msg-1-b2");
  assert.equal(canonicalAssistantBubbleId("assistant-msg-1", 2), "assistant-msg-1-b3");
  assert.equal(canonicalAssistantBubbleId("msg-1", 0), "assistant-msg-1");
  assert.equal(canonicalAssistantBubbleId("msg-1", 1), "assistant-msg-1-b2");
  assert.doesNotMatch(canonicalAssistantBubbleId("msg-1", 0), /-b1$/);
});

test("任意旧助手 id 归一到所属轮基础 id（-b1/-bN/-bf/-hist-N）", () => {
  assert.equal(assistantBaseIdFromAny("assistant-msg-1"), "assistant-msg-1");
  assert.equal(assistantBaseIdFromAny("assistant-msg-1-b1"), "assistant-msg-1");
  assert.equal(assistantBaseIdFromAny("assistant-msg-1-b2"), "assistant-msg-1");
  assert.equal(assistantBaseIdFromAny("assistant-msg-1-bf"), "assistant-msg-1");
  assert.equal(assistantBaseIdFromAny("assistant-msg-1-hist-0"), "assistant-msg-1");
  assert.equal(assistantBaseIdFromAny("v1"), "");
});

test("存量泡数组折叠为规范 id（旧 -b1/-bf/-bN 一律重排）", () => {
  const out = canonicalizeAssistantBubbles("assistant-msg-1", [
    { id: "assistant-msg-1-b1", text: "第一泡" },
    { id: "assistant-msg-1-bf", text: "第二泡" },
    { id: "something-legacy", text: "第三泡" },
  ]);
  assert.deepEqual(
    out.map((b) => b.id),
    ["assistant-msg-1", "assistant-msg-1-b2", "assistant-msg-1-b3"],
  );
  assert.deepEqual(
    out.map((b) => b.text),
    ["第一泡", "第二泡", "第三泡"],
  );
});