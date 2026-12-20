import assert from "node:assert/strict";
import test from "node:test";

import {
  consumeNormalizedStream,
  detectToolProtocolResidue,
  extractAllTextualToolCalls,
  extractBracketToolCalls,
  pickVisibleText,
  sanitizeAssistantVisibleText,
  stripBracketToolCallMarkup,
  stripDsmlToolCallMarkup,
  type NormalChatChunk,
} from "../src/external-model/stream-chat-helpers.js";

// 2026-12-18 真机原文（DeepSeek flash 把 voice.send_message 写成正文伪调用）。
const leak =
  "[voice_send_message]\n" +
  "text: 你住的巷子里 我租了一间公寓 离你教室不远 却没敢敲门 等你下课 等你下课 弹着琴唱你爱听的歌 你头发乱了 我还在原地等你下课 好了，就这一小段，唱完了，睡吧大哥，晚安。";

test("extractBracketToolCalls parses [voice_send_message] key-value leak", () => {
  const calls = extractBracketToolCalls(leak);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.name, "voice_send_message");
  assert.deepEqual(JSON.parse(calls[0]?.argumentsChunk ?? "{}"), {
    text: "你住的巷子里 我租了一间公寓 离你教室不远 却没敢敲门 等你下课 等你下课 弹着琴唱你爱听的歌 你头发乱了 我还在原地等你下课 好了，就这一小段，唱完了，睡吧大哥，晚安。",
  });
});

test("extractAllTextualToolCalls routes bracket pseudo calls into real tool calls", () => {
  const calls = extractAllTextualToolCalls(leak);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.name, "voice_send_message");
});

test("bracket parser supports multi-key, multiline text and JSON payload", () => {
  const multi = "[voice_send_message]\ntext: 第一行\n第二行\ntargetId: u1";
  const multiCalls = extractBracketToolCalls(multi);
  assert.equal(multiCalls.length, 1);
  assert.deepEqual(JSON.parse(multiCalls[0]?.argumentsChunk ?? "{}"), {
    text: "第一行\n第二行",
    targetId: "u1",
  });

  const jsonCalls = extractBracketToolCalls('[voice_send_message]\n{"text": "晚安"}');
  assert.equal(jsonCalls.length, 1);
  assert.deepEqual(JSON.parse(jsonCalls[0]?.argumentsChunk ?? "{}"), { text: "晚安" });
});

test("stripBracketToolCallMarkup removes leak blocks and keeps surrounding prose", () => {
  const mixed = "好的，我唱给你听。\n" + leak + "\n\n唱完了，晚安。";
  const cleaned = stripBracketToolCallMarkup(mixed);
  assert.equal(cleaned.includes("voice_send_message"), false);
  assert.equal(cleaned.includes("你住的巷子里"), false);
  assert.equal(cleaned.includes("好的，我唱给你听。"), true);
  assert.equal(cleaned.includes("唱完了，晚安。"), true);
  assert.equal(stripDsmlToolCallMarkup(mixed), cleaned.trim());
});

test("consumeNormalizedStream converts chunked bracket leak into a tool call without streaming its text", async () => {
  async function* source(): AsyncIterable<NormalChatChunk> {
    for (const piece of leak.match(/[\s\S]{1,3}/g) ?? []) {
      yield { content: piece, finishReason: null };
    }
    yield { content: "", finishReason: "stop" };
  }

  const deltas: string[] = [];
  const result = await consumeNormalizedStream(source(), {
    onContentDelta: (delta) => deltas.push(delta),
  });

  const streamed = deltas.join("");
  assert.equal(streamed.includes("voice_send_message"), false, `delta 泄漏工具名: ${streamed}`);
  assert.equal(streamed.includes("你住的巷子里"), false, `delta 泄漏参数文本: ${streamed}`);
  assert.equal(streamed, "");
  assert.equal(result.content, "");
  assert.equal(result.finishReason, "tool_calls");
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0]?.name, "voice_send_message");
  assert.ok(
    (JSON.parse(result.toolCalls[0]?.argumentsChunk ?? "{}") as { text?: string }).text?.includes(
      "等你下课",
    ),
  );
});

test("bracket guard releases prose that merely starts with a bracketed word", async () => {
  const prose = "[warning] 下面的内容是歌词，不是工具调用。";
  async function* source(): AsyncIterable<NormalChatChunk> {
    for (const piece of prose.match(/[\s\S]{1,2}/g) ?? []) {
      yield { content: piece, finishReason: null };
    }
    yield { content: "", finishReason: "stop" };
  }

  const deltas: string[] = [];
  const result = await consumeNormalizedStream(source(), {
    onContentDelta: (delta) => deltas.push(delta),
  });

  assert.equal(deltas.join(""), prose);
  assert.equal(result.content, prose);
  assert.equal(result.toolCalls.length, 0);
  assert.equal(extractAllTextualToolCalls(prose).length, 0);
});

test("bracket parser covers dot/fullwidth/same-line/equal/quoted-key variants", () => {
  const known = { knownToolNames: ["voice_send_message"] };
  const dot = extractBracketToolCalls("[voice.send_message]\ntext: 晚安", known);
  assert.equal(dot.length, 1);
  assert.equal(dot[0]?.name, "voice_send_message");

  const fullwidth = extractBracketToolCalls("【voice_send_message】\n“text”无关\n", known);
  assert.equal(fullwidth.length, 0);
  const fullwidthOk = extractBracketToolCalls("【voice_send_message】\ntext：晚安", known);
  assert.equal(fullwidthOk.length, 1);
  assert.deepEqual(JSON.parse(fullwidthOk[0]?.argumentsChunk ?? "{}"), { text: "晚安" });

  const sameLine = extractBracketToolCalls("[voice_send_message] text: 晚安", known);
  assert.equal(sameLine.length, 1);
  assert.deepEqual(JSON.parse(sameLine[0]?.argumentsChunk ?? "{}"), { text: "晚安" });

  const equals = extractBracketToolCalls("[voice_send_message]\ntext = 晚安", known);
  assert.equal(equals.length, 1);
  assert.deepEqual(JSON.parse(equals[0]?.argumentsChunk ?? "{}"), { text: "晚安" });

  const quotedKey = extractBracketToolCalls('[voice_send_message]\n{"text": "晚安"}', known);
  assert.equal(quotedKey.length, 1);
  assert.deepEqual(JSON.parse(quotedKey[0]?.argumentsChunk ?? "{}"), { text: "晚安" });

  const uppercase = extractBracketToolCalls("[Voice_Send_Message]\ntext: 晚安", known);
  assert.equal(uppercase.length, 1);
  assert.equal(uppercase[0]?.name, "voice_send_message");

  const singleWord = extractBracketToolCalls("[phone]\ntext: 13900000000", {
    knownToolNames: ["phone"],
  });
  assert.equal(singleWord.length, 1);
  assert.equal(singleWord[0]?.name, "phone");
  // 即使没有 knownToolNames，只要块体是明确 key:value 载荷也按工具调用识别
  assert.equal(extractBracketToolCalls("[phone]\ntext: 13900000000").length, 1);
});

test("bracket parser keeps bracketed lyric section labels inside multiline text", () => {
  const lyric = "[voice_send_message]\ntext: 第一句\n[Chorus]\n第二句";
  const calls = extractBracketToolCalls(lyric);
  assert.equal(calls.length, 1);
  assert.deepEqual(JSON.parse(calls[0]?.argumentsChunk ?? "{}"), {
    text: "第一句\n[Chorus]\n第二句",
  });
});

test("multiple bracket blocks and future unknown tool names are all recovered", async () => {
  const content =
    "[voice_send_message]\ntext: 第一段\n\n" +
    "[voice_send_message]\ntext: 第二段\n\n" +
    "[future_tool]\naction: run";
  const calls = extractAllTextualToolCalls(content);
  assert.deepEqual(
    calls.map((c) => c.name),
    ["voice_send_message", "voice_send_message", "future_tool"],
  );
  const cleaned = sanitizeAssistantVisibleText(content);
  assert.equal(cleaned.includes("[voice_send_message]"), false);
  assert.equal(cleaned.includes("future_tool"), false);

  async function* source(): AsyncIterable<NormalChatChunk> {
    for (const piece of content.match(/[\s\S]{1,3}/g) ?? []) {
      yield { content: piece, finishReason: null };
    }
    yield { content: "", finishReason: "stop" };
  }
  const deltas: string[] = [];
  const result = await consumeNormalizedStream(source(), {
    onContentDelta: (d) => deltas.push(d),
  });
  assert.equal(deltas.join(""), "");
  assert.equal(result.toolCalls.length, 3);
});

test("bracket guard swallows same-line payload and truncated malformed blocks without streaming", async () => {
  const cases = [
    "[voice_send_message] text: 晚安吧朋友",
    "【voice_send_message】 text: 晚安",
    "[voice_send_message]\n{\"text\": \"未闭合",
    "[voice_send_message]\ntext: 只有半截",
    "[voice.send_message]",
  ];
  for (const leakText of cases) {
    async function* source(): AsyncIterable<NormalChatChunk> {
      for (const piece of leakText.match(/[\s\S]{1,2}/g) ?? []) {
        yield { content: piece, finishReason: null };
      }
      yield { content: "", finishReason: "stop" };
    }
    const deltas: string[] = [];
    const result = await consumeNormalizedStream(source(), {
      onContentDelta: (d) => deltas.push(d),
      knownToolNames: ["voice_send_message"],
    });
    assert.equal(deltas.join(""), "", `流式泄漏: ${leakText}`);
    assert.equal(result.content, "", `正文残留: ${leakText}`);
    assert.equal(
      sanitizeAssistantVisibleText(result.content).includes("voice"),
      false,
    );
  }
});

test("final gate strips pseudo tool markup before persistence and detects residue", async () => {
  const mixed = "好的，我唱给你听。\n" + leak + "\n\n唱完了，晚安。";
  assert.equal(detectToolProtocolResidue(mixed), true);
  const cleaned = sanitizeAssistantVisibleText(mixed);
  assert.equal(cleaned.includes("voice_send_message"), false);
  assert.equal(cleaned.includes("你住的巷子里"), false);
  assert.equal(cleaned.includes("好的，我唱给你听。"), true);
  assert.equal(cleaned.includes("唱完了，晚安。"), true);
  assert.equal(detectToolProtocolResidue(cleaned), false);
  assert.equal(detectToolProtocolResidue("[warning] 普通正文"), false);
  assert.equal(detectToolProtocolResidue("[Chorus] 副歌歌词"), false);
});

test("reasoning fallback path also strips bracket pseudo tool calls", () => {
  assert.equal(pickVisibleText("", leak), "");
  function* chunks(): Generator<NormalChatChunk> {
    yield {
      content: "",
      reasoning: leak,
      finishReason: "stop",
    };
  }
  return (async () => {
    // 同一断言覆盖 consume 层：content 空时 reasoning 兜底不应把伪调用原样吐出
    const result = await consumeNormalizedStream(
      (async function* () {
        yield* chunks();
      })(),
    );
    assert.equal(result.content, "");
    assert.equal(pickVisibleText(result.content, result.reasoning), "");
  })();
});

test("single-word tool names with payload are recovered and swallowed at stream time", async () => {
  const content = "我帮你打电话。\n[phone]\nnumber: 139-0000-0000\n\ntext: 后续正文保留";
  async function* source(): AsyncIterable<NormalChatChunk> {
    for (const piece of content.match(/[\s\S]{1,2}/g) ?? []) {
      yield { content: piece, finishReason: null };
    }
    yield { content: "", finishReason: "stop" };
  }
  const deltas: string[] = [];
  const result = await consumeNormalizedStream(source(), {
    onContentDelta: (d) => deltas.push(d),
  });
  const streamed = deltas.join("");
  assert.equal(streamed.includes("phone"), false);
  assert.equal(streamed.includes("139-0000-0000"), false);
  assert.equal(streamed.includes("后续正文保留"), true);
  assert.equal(result.toolCalls.length, 1);
  assert.equal(result.toolCalls[0]?.name, "phone");
  assert.deepEqual(JSON.parse(result.toolCalls[0]?.argumentsChunk ?? "{}"), {
    number: "139-0000-0000",
  });
});

test("bracketed section labels in ordinary prose are never swallowed by the guard", async () => {
  const prose = "副歌部分：\n[Chorus]\n我还在原地等你\n\n[warning] 这只是歌词翻译";
  async function* source(): AsyncIterable<NormalChatChunk> {
    for (const piece of prose.match(/[\s\S]{1,2}/g) ?? []) {
      yield { content: piece, finishReason: null };
    }
    yield { content: "", finishReason: "stop" };
  }
  const deltas: string[] = [];
  const result = await consumeNormalizedStream(source(), {
    onContentDelta: (d) => deltas.push(d),
  });
  assert.equal(deltas.join(""), prose);
  assert.equal(result.content, prose);
  assert.equal(result.toolCalls.length, 0);
});
