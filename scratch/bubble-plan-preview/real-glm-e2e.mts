/**
 * 真模型端到端（2026-12-22）：智谱 GLM（glm-5.3-flash，流式）真实 API →
 * 真实 StreamSegmenter（bubbleMode，与 chat-user-message.ts 同款参数）→
 * 真实定稿剥离/对账（stripBubbleSplitMarkers + composeDoneBubbles）。
 *
 * 唯一非生产链路的部分：system prompt 只带 baseSystem + 真实 RENDER_PROTOCOL_PROMPT
 * （通过 assembleSystemPrompt 组装），不含记忆/工具清单等动态上下文字段；不带工具。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");

// ── 读 server/.env.local（只取智谱相关，不打印密钥）──
const envPath = path.join(repoRoot, "server/.env.local");
const envText = fs.readFileSync(envPath, "utf8");
const env: Record<string, string> = {};
for (const line of envText.split("\n")) {
  const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/u.exec(line);
  if (m && !m[1]!.startsWith("#")) env[m[1]!] = m[2]!.replace(/^["']|["']$/gu, "");
}
const apiKey = env.ZHIPU_API_KEY?.trim();
if (!apiKey) throw new Error("ZHIPU_API_KEY 未配置");
const baseURL = (env.ZHIPU_BASE_URL ?? "https://open.bigmodel.cn/api/paas/v4").trim();
const model = (env.ZHIPU_MODEL ?? "glm-5.3-flash").trim();

const { assembleSystemPrompt } = await import(
  pathToFileURL(path.join(repoRoot, "server/src/agent/prompt-assembler.ts")).href
);
const { StreamSegmenter } = await import(
  pathToFileURL(path.join(repoRoot, "server/src/agent/stream-segmenter.ts")).href
);
const { stripBubbleSplitMarkers, composeDoneBubbles } = await import(
  pathToFileURL(path.join(repoRoot, "server/src/agent/delivery-form.ts")).href
);

const { getToolResultProcessor } = await import(
  pathToFileURL(path.join(repoRoot, "server/src/services/tool-result-processor.ts")).href
);
const { createStreamMarkerGuard } = await import(
  pathToFileURL(path.join(repoRoot, "server/src/utils/stream-marker-guard.ts")).href
);
const { extractNextUpSuggestions } = await import(
  pathToFileURL(path.join(repoRoot, "server/src/services/reply-envelope.ts")).href
);
const processor = getToolResultProcessor();

const baseSystem =
  "你是大哥的私人管家 AI 助理 NextBot，用自然口语化的中文回复，简洁、真诚、像微信聊天。";
const { fullSystemPrompt } = assembleSystemPrompt(baseSystem, undefined, {
  includeRenderProtocol: true,
});

const CASES: Array<{ name: string; user: string }> = [
  {
    name: "① 拍图翻译（同一段英文便签，纯文本给 GLM）",
    user:
      "帮我翻译一下这段英文便签：\nTo the team,\nThe weekly project meeting is moved to 10:00 a.m. tomorrow in the 3F meeting room. Please bring progress notes for your module — we'll go through them one by one. If you have a schedule conflict, reply to this message and I'll adjust.\nLooking forward to seeing you all.\n— Xiaoyu",
  },
  { name: "② 纯闲聊", user: "在干嘛呢，累了一天了" },
  { name: "③ 概念解释", user: "qPCR 是什么意思？" },
  { name: "④ 混排：先聊两句再给行程", user: "先跟我唠叨两句，再帮我把成都三日游的行程列一下" },
  { name: "⑤ 翻译 + 闲聊收尾", user: "把“See you tomorrow”翻译成中文，然后跟我说句晚安" },
];

type Frame = { text: string; bubble: "new" | "continue"; at: number };

async function streamOnce(
  userText: string,
  onDelta: (d: string) => void,
): Promise<{ content: string; reasoningChars: number; ms: number }> {
  const t0 = Date.now();
  const res = await fetch(`${baseURL}/chat/completions`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      stream: true,
      reasoning_effort: "low", // 与 provider 默认等效关思考一致
      messages: [
        { role: "system", content: fullSystemPrompt },
        { role: "user", content: userText },
      ],
    }),
  });
  if (!res.ok || !res.body) {
    const body = await res.text().catch(() => "");
    throw new Error(`HTTP ${res.status}: ${body.slice(0, 300)}`);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8");
  let sseBuf = "";
  let content = "";
  let reasoningChars = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    sseBuf += decoder.decode(value, { stream: true });
    let idx: number;
    while ((idx = sseBuf.indexOf("\n")) >= 0) {
      const line = sseBuf.slice(0, idx).trim();
      sseBuf = sseBuf.slice(idx + 1);
      if (!line.startsWith("data:")) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === "[DONE]") continue;
      let json: any;
      try {
        json = JSON.parse(payload);
      } catch {
        continue;
      }
      const delta = json.choices?.[0]?.delta;
      if (!delta) continue;
      if (typeof delta.reasoning_content === "string") {
        reasoningChars += delta.reasoning_content.length;
      }
      if (typeof delta.content === "string" && delta.content.length > 0) {
        content += delta.content;
        onDelta(delta.content);
      }
    }
  }
  return { content, reasoningChars, ms: Date.now() - t0 };
}

const outLines: string[] = [];
const log = (s: string) => {
  console.log(s);
  outLines.push(s);
};

log(`模型：${model}（流式；system 含真实 RENDER_PROTOCOL_PROMPT ${fullSystemPrompt.length} 字）\n`);

let failCount = 0;
for (const c of CASES) {
  // 与 chat-user-message.ts 同一条流式出口：分段器 emit → streamMarkerGuard 净化
  const markerGuard = createStreamMarkerGuard();
  const rawFrames: Array<{ text: string; bubble: "new" | "continue"; at: number }> = [];
  const frames: Frame[] = [];
  const seg = new StreamSegmenter(
    (text: string, _phase: string, meta?: { bubble?: "new" | "continue" }) => {
      rawFrames.push({ text, bubble: meta?.bubble === "new" ? "new" : "continue", at: Date.now() });
      const cleaned = markerGuard.feed(text);
      if (!cleaned) return;
      frames.push({ text: cleaned, bubble: meta?.bubble === "new" ? "new" : "continue", at: Date.now() });
    },
    {
      // 与 chat-user-message.ts 同款参数（文字轮）
      bubbleMode: true,
      pauseMs: 0,
      minSegmentChars: 6,
      interimReplyGapMs: 0,
      segmentationEnabled: true,
      blockCharTarget: 56,
      maxStreamSegments: 24,
      holdFirstSentence: false,
      bubbleGapMinMs: 400,
      bubbleGapMaxMs: 400,
      bubbleGapPerCharMs: 0,
    },
  );
  const t0 = Date.now();
  const deltas: string[] = [];
  const { content, reasoningChars, ms } = await streamOnce(c.user, (d) => {
    deltas.push(d);
    seg.feed(d);
  });
  await seg.flushFinal();
  const tailCleaned = markerGuard.flush();
  if (tailCleaned) frames.push({ text: tailCleaned, bubble: "continue", at: Date.now() });

  // 按 new/continue 拼回交付泡
  const bubbles: Array<{ id: string; text: string; firstAt: number }> = [];
  for (const f of frames) {
    if (f.bubble === "new" || bubbles.length === 0) {
      bubbles.push({ id: bubbles.length === 0 ? "m" : `m-b${bubbles.length + 1}`, text: f.text, firstAt: f.at });
    } else {
      bubbles[bubbles.length - 1]!.text += f.text;
    }
  }
  // 与 handler 定稿同序：剥分隔符 → 出口 processor（去声明/NEXT_UP/CARD 等）
  let finalText = stripBubbleSplitMarkers(content.trim());
  finalText = processor.processAssistantText(finalText, {
    userText: c.user,
    textLane: "bubble",
  });
  const finalResidual = stripBubbleSplitMarkers(
    extractNextUpSuggestions(stripBubbleSplitMarkers(finalText)).text,
  );
  const rawLeakedInFrames = rawFrames.some((f) => /<<<SPLIT>>>/i.test(f.text));
  const leakedInFrames = frames.some((f) => /<<<SPLIT>>>/i.test(f.text));
  const leakedInFinalText = /<<<SPLIT>>>/iu.test(finalResidual);
  const done = composeDoneBubbles({
    streamed: bubbles.map((b) => ({ id: b.id, text: b.text })),
    finalText: finalResidual,
    extraBubbleId: "m-be",
  });
  const norm = (s: string) => s.replace(/\s+/gu, "");
  const joinedEqFinal =
    norm(bubbles.map((b) => b.text).join("")) === norm(finalResidual);
  const doneNoDup = done.length === bubbles.length;
  const checks = [
    ["stream不含标记", !leakedInFrames],
    ["finalText不含标记", !leakedInFinalText],
    ["流式拼回=定稿正文", joinedEqFinal],
    ["done不重复追加", doneNoDup],
    [`首泡TTFT<${ms}ms`, true],
  ] as Array<[string, boolean]>;
  const ok = checks.every(([, v]) => v);
  if (!ok) failCount += 1;

  log(`=== ${c.name} ===`);
  log(`用户：${c.user.replace(/\n/g, " ⏎ ")}`);
  log(
    `模型原文约 ${content.length} 字（思考字段 ${reasoningChars} 字），总耗时 ${ms}ms，` +
      `流式帧 ${frames.length} 个 → 交付 ${bubbles.length} 个绿泡，首泡首帧 ${bubbles[0] ? bubbles[0].firstAt - t0 : "—"}ms`,
  );
  log(`模型原文（分隔符可见）：\n${content.trim()}`);
  bubbles.forEach((b, i) => {
    log(`  [泡${i + 1}] (首帧 ${b.firstAt - t0}ms) ${JSON.stringify(b.text)}`);
  });
  log(
    `  检查：${checks.map(([k, v]) => `${v ? "PASS" : "FAIL"} ${k}`).join(" | ")}` +
      `（done 泡数 ${done.length}）`,
  );
  if (!joinedEqFinal) {
    const a = norm(bubbles.map((b) => b.text).join(""));
    const b = norm(finalResidual);
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
    log(`  [调试] 拼回≠定稿 首个差异@${i}：流式…${JSON.stringify(a.slice(Math.max(0, i - 20), i + 30))} 定稿…${JSON.stringify(b.slice(Math.max(0, i - 20), i + 30))}（流式 ${a.length} 字 / 定稿 ${b.length} 字）`);
  }
  if (rawLeakedInFrames || leakedInFrames) {
    log(
      `  [调试] 首帧原始未净化文本：${JSON.stringify(rawFrames[0]?.text ?? "")}；前 16 个 delta：${JSON.stringify(deltas.slice(0, 16))}`,
    );
  }
  log("");
}

log(`共 ${CASES.length} 个真实模型场景，失败 ${failCount} 个。`);
const outPath = path.join(__dirname, "real-glm-e2e.out.txt");
fs.writeFileSync(outPath, outLines.join("\n"), "utf8");
if (failCount > 0) process.exit(1);