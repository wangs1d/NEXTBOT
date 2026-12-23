/**
 * 分泡协议 v2 实测回放（2026-12-22）：直接跑修改后的真实 StreamSegmenter 源码（bubbleMode），
 * 按 4 字一片模拟流式，打印每个场景最终交付的气泡序列。
 * 协议 v2：模型只在相邻两条消息间单独一行写 <<<SPLIT>>>；不写 = 整轮一个整段泡。
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const { StreamSegmenter } = await import(
  pathToFileURL(path.join(repoRoot, "server/src/agent/stream-segmenter.ts")).href
);

async function run(raw: string, chunkSize = 4): Promise<string[]> {
  const frames: Array<{ text: string; bubble: string }> = [];
  const seg = new StreamSegmenter(
    (text: string, _p: string, meta?: { bubble?: string }) =>
      frames.push({ text, bubble: meta?.bubble ?? "continue" }),
    {
      bubbleMode: true,
      segmentationEnabled: true,
      holdFirstSentence: false,
      bubbleGapMinMs: 0,
      bubbleGapMaxMs: 0,
      bubbleGapPerCharMs: 0,
      pauseMs: 0,
      interimReplyGapMs: 0,
    },
  );
  for (let i = 0; i < raw.length; i += chunkSize) {
    seg.feed(raw.slice(i, i + chunkSize));
    await seg.chain;
  }
  await seg.flushFinal();
  const bubbles: string[] = [];
  for (const f of frames) {
    if (f.bubble === "new" || bubbles.length === 0) bubbles.push(f.text);
    else bubbles[bubbles.length - 1] += f.text;
  }
  return bubbles.map((t) => t.trim()).filter(Boolean);
}

const TRANSLATION =
  "这是一张英文会议便签，译文如下：\n" +
  "给团队：\n" +
  "项目周会改到明天上午 10:00，在三楼会议室召开。请带上各自负责模块的进度说明，我们会逐项过一遍。\n" +
  "如果时间上有冲突，请回复这条消息，我来调整。\n" +
  "期待见到大家。\n" +
  "—— 小雨";

const CHAT_MESSAGES = [
  "刚把厨房收拾完，累瘫了。",
  "你呢，今天下班这么早？晚上打算吃点啥？我准备煮个面凑合一下。要不要给你也带一份？",
];

const EXPLAIN =
  "PCR 就是普通扩增，跑完要跑胶才能看到结果，适合确认有没有。\n" +
  "qPCR 是实时荧光定量，边扩增边测荧光，能直接读出初始模板量，回答的是有多少。\n" +
  "简单说：只想看有没有，用 PCR；想知道有多少，用 qPCR。";

const CASES: Array<{ name: string; raw: string; expect: number }> = [
  {
    name: "① 拍图翻译（无分隔符 → 整段 1 泡）",
    raw: `[RENDER_HINT:structured]\n${TRANSLATION}`,
    expect: 1,
  },
  {
    name: "①' 拍图翻译（模型仍声明 chat，但不写分隔符 → 仍 1 泡）",
    raw: `[RENDER_HINT:chat]\n${TRANSLATION}`,
    expect: 1,
  },
  {
    name: "② 纯闲聊连发两条（写一个 <<<SPLIT>>> → 2 泡）",
    raw: `[RENDER_HINT:chat]\n${CHAT_MESSAGES.join("\n<<<SPLIT>>>\n")}`,
    expect: 2,
  },
  {
    name: "③ 概念解释（无分隔符 → 整段 1 泡）",
    raw: `[RENDER_HINT:structured]\n${EXPLAIN}`,
    expect: 1,
  },
  {
    name: "④ 闲聊一条里说好几句（无分隔符 → 1 泡）",
    raw: "[RENDER_HINT:chat]\n哈哈哈笑死我了。你也太逗了吧！快别说了，再说我真要笑岔气了。",
    expect: 1,
  },
  {
    name: "⑤ 极短条连发（三个分隔符 → 4 泡）",
    raw: "[RENDER_HINT:chat]\n嗯\n<<<SPLIT>>>\n？\n<<<SPLIT>>>\n🙂\n<<<SPLIT>>>\n那你要不要先睡？",
    expect: 4,
  },
  {
    name: "⑥ 引子+正文（无分隔符 → 同 1 泡）",
    raw: "[RENDER_HINT:chat]\n翻译如下：\n今天的会议改到下午三点。请准时参加。",
    expect: 1,
  },
  {
    name: "⑦ 混排：闲聊 + 整段行程 + 收尾闲聊（两个分隔符 → 3 泡）",
    raw:
      "[RENDER_HINT:chat]\n哈哈这个问得好。\n<<<SPLIT>>>\n" +
      "[RENDER_HINT:structured]\n## 行程\n- 第一天宽窄巷子\n- 第二天人民公园\n- 第三天博物馆\n<<<SPLIT>>>\n" +
      "[RENDER_HINT:chat]\n要帮你按这个订吗？",
    expect: 3,
  },
  {
    name: "⑧ 分隔符逐字流式（4 字/片也不漏 <<<SPLIT>>> 碎片，2 泡）",
    raw: "[RENDER_HINT:chat]\n哎在呢。\n<<<SPLIT>>>\n今天想安排点什么？",
    expect: 2,
  },
];

let failed = 0;
for (const c of CASES) {
  const bubbles = await run(c.raw);
  const ok = bubbles.length === c.expect;
  if (!ok) failed += 1;
  console.log(`\n=== ${c.name} ===`);
  console.log(`${ok ? "OK" : "FAIL"} 期望 ${c.expect} 泡 → 实际 ${bubbles.length} 泡`);
  bubbles.forEach((b, i) => console.log(`  泡${i + 1}: ${JSON.stringify(b)}`));
}
console.log(`\n共 ${CASES.length} 个场景，失败 ${failed} 个。`);
if (failed > 0) process.exit(1);