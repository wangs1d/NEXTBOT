import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const env: Record<string, string> = {};
for (const line of fs.readFileSync(path.join(repoRoot, "server/.env.local"), "utf8").split("\n")) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/u.exec(line);
  if (m && !m[1]!.startsWith("#")) env[m[1]!] = m[2]!.trim();
}
const { assembleSystemPrompt } = await import(
  pathToFileURL(path.join(repoRoot, "server/src/agent/prompt-assembler.ts")).href
);
const { StreamSegmenter } = await import(
  pathToFileURL(path.join(repoRoot, "server/src/agent/stream-segmenter.ts")).href
);
const { parseDeliveryEvents } = await import(
  pathToFileURL(path.join(repoRoot, "server/src/agent/delivery-form.ts")).href
);

const { fullSystemPrompt } = assembleSystemPrompt(
  "你是大哥的私人管家 AI 助理 NextBot，用自然口语化的中文回复，简洁、真诚、像微信聊天。",
  undefined,
  { includeRenderProtocol: true },
);
const res = await fetch("https://open.bigmodel.cn/api/paas/v4/chat/completions", {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${env.ZHIPU_API_KEY}` },
  body: JSON.stringify({
    model: env.ZHIPU_MODEL ?? "glm-5.3-flash",
    stream: true,
    reasoning_effort: "low",
    messages: [
      { role: "system", content: fullSystemPrompt },
      { role: "user", content: "把“See you tomorrow”翻译成中文，然后跟我说句晚安" },
    ],
  }),
});
const reader = res.body!.getReader();
const dec = new TextDecoder();
let buf = "";
const chunks: string[] = []; // per network read, concatenated content deltas
for (;;) {
  const { done, value } = await reader.read();
  if (done) break;
  buf += dec.decode(value, { stream: true });
  let i: number;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line.startsWith("data:")) continue;
    const p = line.slice(5).trim();
    if (!p || p === "[DONE]") continue;
    try {
      const d = JSON.parse(p).choices?.[0]?.delta?.content;
      if (typeof d === "string" && d) chunks.push(d);
    } catch {}
  }
}
console.log("first 12 content deltas:", JSON.stringify(chunks.slice(0, 12)));

const frames: string[] = [];
const seg = new StreamSegmenter(
  (text: string, _p: string, meta?: any) => frames.push(`${meta?.bubble}:${JSON.stringify(text)}`),
  { bubbleMode: true, pauseMs: 0, minSegmentChars: 6, interimReplyGapMs: 0, segmentationEnabled: true, blockCharTarget: 56, maxStreamSegments: 24, holdFirstSentence: false, bubbleGapMinMs: 400, bubbleGapMaxMs: 400, bubbleGapPerCharMs: 0 },
);
for (let k = 0; k < chunks.length; k++) {
  seg.feed(chunks[k]!);
}
await seg.chain;
await seg.flushFinal();
console.log("FINAL:", frames);
// 模拟把全部内容一次 parse 的对照
console.log("parse全量:", JSON.stringify(parseDeliveryEvents(chunks.join(""))));