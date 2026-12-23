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
const { partialRenderDeclarationTail, RENDER_DECL_TOKEN_SOURCE } = await import(
  pathToFileURL(path.join(repoRoot, "server/src/utils/render-declaration.ts")).href
);

const { fullSystemPrompt } = assembleSystemPrompt("你是大哥的私人管家 AI 助理，用口语中文回复。", undefined, { includeRenderProtocol: true });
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
const deltas: string[] = [];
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
      if (typeof d === "string" && d) deltas.push(d);
    } catch {}
  }
}
console.log("deltas:", JSON.stringify(deltas.slice(0, 12)));

// 回放 delta，打印每次 feed 后 rawInput / events / 输出
const frames: string[] = [];
const seg = new StreamSegmenter(
  (text: string, _p: string, meta?: any) => frames.push(`${meta?.bubble}:${JSON.stringify(text)}`),
  { bubbleMode: true, pauseMs: 0, minSegmentChars: 6, interimReplyGapMs: 0, segmentationEnabled: true, blockCharTarget: 56, maxStreamSegments: 24, holdFirstSentence: false, bubbleGapMinMs: 0, bubbleGapMaxMs: 0, bubbleGapPerCharMs: 0 },
);
const rawInputProbe: string[] = [];
const orig = seg as any;
for (let k = 0; k < deltas.length; k++) {
  seg.feed(deltas[k]!);
  await seg.chain;
  console.log(`#${k} delta=${JSON.stringify(deltas[k])} tailAfterFeed=${JSON.stringify(orig.declTail)} frames=${JSON.stringify(frames.slice(-2))}`);
  if (frames.length > 0 && k < 12) {
    // show once
  }
}
await seg.flushFinal();
console.log("FINAL FRAMES:", frames);

// 也检查前缀判定函数对常见半截的行为
for (const t of ["[RENDER_HINT", "[RENDER_HINT:", "[RENDER_HINT:s", "[RENDER_HINT:structured"]) {
  console.log("partial(" + JSON.stringify(t) + ")=", JSON.stringify(partialRenderDeclarationTail(t)));
}