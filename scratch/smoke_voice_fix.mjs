import {
  consumeNormalizedStream,
  extractAllTextualToolCalls,
} from "/opt/nextbot/server/dist/external-model/stream-chat-helpers.js";
import {
  COMPOSITE_ACTION_SPECS,
  DIRECTLY_EXPOSED_COMPOSITE_TOOLS,
} from "/opt/nextbot/server/dist/external-model/composite-chat-tools.js";
import { getBuiltinAgentChatTools } from "/opt/nextbot/server/dist/external-model/openai-compatible-tool-loop.js";

const leak =
  "[voice_send_message]\ntext: 你住的巷子里 我租了一间公寓 离你教室不远 却没敢敲门";
const calls = extractAllTextualToolCalls(leak);
const names = getBuiltinAgentChatTools()
  .filter((t) => t.type === "function")
  .map((t) => t.function.name);

async function* source() {
  for (const piece of leak.match(/[\s\S]{1,3}/g) ?? []) {
    yield { content: piece, finishReason: null };
  }
  yield { content: "", finishReason: "stop" };
}
const deltas = [];
const result = await consumeNormalizedStream(source(), {
  onContentDelta: (d) => deltas.push(d),
});

console.log(
  JSON.stringify({
    extracted: calls.map((c) => ({ name: c.name, args: c.argumentsChunk })),
    streamedLeak: deltas.join(""),
    resultCalls: result.toolCalls.map((c) => c.name),
    resultFinish: result.finishReason,
    resultContent: result.content,
    voiceCompositeExists: COMPOSITE_ACTION_SPECS.some((s) => s.name === "voice"),
    whitelist: [...DIRECTLY_EXPOSED_COMPOSITE_TOOLS],
    visibleVoiceTools: names.filter((n) => n.includes("voice")),
  }),
);
