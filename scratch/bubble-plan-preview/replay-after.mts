/**
 * 改后实测回放（2026-12-22）：直接跑修改后的真实 StreamSegmenter 源码（bubbleMode），
 * 按 4 字一片模拟流式，打印每个场景最终交付的气泡序列。
 * 场景 1/2/3 的「改前」泡数来自同一份源码改动前的真实运行结果（见 full-test-after.log 同目录预览）。
 */
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const useBefore = process.argv.includes("--before");
const extra: any = useBefore ? {} : {};
const { StreamSegmenter } = await import(
  pathToFileURL(
    useBefore
      ? path.join(__dirname, "old-seg/stream-segmenter.ts")
      : path.join(repoRoot, "server/src/agent/stream-segmenter.ts"),
  ).href
);

async function run(raw: string): Promise<string[]> {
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
  for (let i = 0; i < raw.length; i += 4) {
    seg.feed(raw.slice(i, i + 4));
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

const CHAT_LINES =
  "刚把厨房收拾完，累瘫了。\n" +
  "你呢，今天下班这么早？晚上打算吃点啥？我准备煮个面凑合一下。要不要给你也带一份？";

const EXPLAIN =
  "PCR 就是普通扩增，跑完要跑胶才能看到结果，适合确认有没有。\n" +
  "qPCR 是实时荧光定量，边扩增边测荧光，能直接读出初始模板量，回答的是有多少。\n" +
  "简单说：只想看有没有，用 PCR；想知道有多少，用 qPCR。";

const CASES: Array<{ name: string; before?: number; raw: string }> = [
  { name: "① 拍图翻译 · 新协议（模型声明 structured）", before: 6, raw: `[RENDER_HINT:structured]\n${TRANSLATION}` },
  { name: "①' 拍图翻译 · 模型仍误声明 chat（旧写法不变，最坏情况）", raw: `[RENDER_HINT:chat]\n${TRANSLATION}` },
  { name: "② 纯闲聊 · 新协议（chat 两行 = 两条连发）", before: 3, raw: `[RENDER_HINT:chat]\n${CHAT_LINES}` },
  { name: "③ 概念解释 · 新协议（声明 structured）", before: 4, raw: `[RENDER_HINT:structured]\n${EXPLAIN}` },
  { name: "④ 闲聊单行多句（同一想法写在一行）", before: 4, raw: "[RENDER_HINT:chat]\n哈哈哈笑死我了。你也太逗了吧！快别说了，再说我真要笑岔气了。" },
  { name: "⑤ 极短条连发（嗯/？/🙂/一句）", before: 4, raw: "[RENDER_HINT:chat]\n嗯\n？\n🙂\n那你要不要先睡？" },
  { name: "⑥ 冒号引子 + 正文（chat 误声明下的保险）", before: 4, raw: "[RENDER_HINT:chat]\n翻译如下：\n今天的会议改到下午三点。请准时参加。" },
  { name: "⑦ 混排：闲聊两行 + 整段交付 + 闲聊一行", before: 3, raw: "[RENDER_HINT:chat]\n哈哈这个问得好。\n我帮你整理了一下。\n[RENDER_HINT:structured]\n## 行程\n- 第一天宽窄巷子\n- 第二天人民公园\n- 第三天博物馆\n[RENDER_HINT:chat]\n要帮你按这个订吗？" },
];

for (const c of CASES) {
  const bubbles = await run(c.raw);
  console.log(`\n=== ${c.name} ===`);
  console.log(`改前: ${c.before ?? "—"} 泡 → 改后: ${bubbles.length} 泡`);
  bubbles.forEach((b, i) => console.log(`  泡${i + 1}: ${JSON.stringify(b)}`));
}