import {
  consumeNormalizedStream,
  detectToolProtocolResidue,
  extractAllTextualToolCalls,
  sanitizeAssistantVisibleText,
} from "/opt/nextbot/server/dist/external-model/stream-chat-helpers.js";

const leak = "[voice_send_message]\ntext: 晚安";
const variants = [
  leak,
  "[voice.send_message]\ntext: 晚安",
  "【voice_send_message】\ntext：晚安",
  "[voice_send_message] text: 晚安",
  "[phone]\ntext: 139-0000-0000",
  "[future_tool]\naction: run",
];

const stripped = variants.map((text) => ({
  before: detectToolProtocolResidue(text),
  after: sanitizeAssistantVisibleText(text),
}));

async function* chunked(text) {
  for (const piece of text.match(/[\s\S]{1,2}/g) ?? []) {
    yield { content: piece, finishReason: null };
  }
  yield { content: "", finishReason: "stop" };
}

const streamedChecks = [];
for (const text of variants) {
  const deltas = [];
  const result = await consumeNormalizedStream(chunked(text), {
    onContentDelta: (d) => deltas.push(d),
    knownToolNames: ["voice_send_message", "phone"],
  });
  streamedChecks.push({
    text: text.slice(0, 24),
    streamed: deltas.join(""),
    content: result.content,
    calls: result.toolCalls.map((c) => c.name),
  });
}

const mixed = `好的。\n${leak}\n\n晚安。`;
console.log(
  JSON.stringify(
    {
      extracted: extractAllTextualToolCalls(variants.join("\n\n")).map((c) => c.name),
      stripped,
      streamedChecks,
      mixedCleaned: sanitizeAssistantVisibleText(mixed),
      mixedResidueAfter: detectToolProtocolResidue(sanitizeAssistantVisibleText(mixed)),
    },
    null,
    1,
  ),
);
