import assert from "node:assert/strict";
import test from "node:test";
import { detectDeliveryForm, DeliveryFormTracker, composeDoneBubbles } from "../src/agent/delivery-form.js";
import { StreamSegmenter, type StreamSegmentEmitMeta } from "../src/agent/stream-segmenter.js";

// ── 交付形态裁决（统一机制，不认业务场景）──

test("文档型：出现 ATX 标题即整泡", () => {
  assert.equal(detectDeliveryForm("## 成都三日游\n\n第一天去宽窄巷子。"), "document");
});

test("文档型：Markdown 表格 ≥2 行", () => {
  assert.equal(
    detectDeliveryForm("| 项目 | 价格 |\n|---|---|\n| 高铁 | 320 |"),
    "document",
  );
});

test("文档型：列表项 ≥3 条", () => {
  assert.equal(
    detectDeliveryForm("1. 宽窄巷子\n2. 人民公园\n3. 成都博物馆"),
    "document",
  );
});

test("文档型：代码围栏 / 引用块", () => {
  assert.equal(detectDeliveryForm("```js\nconst a = 1;\n```"), "document");
  assert.equal(detectDeliveryForm("> 出行提示：提前订票。"), "document");
});

test("文档型：模型自声明 structured/brief 即整泡（含写歪变体）", () => {
  assert.equal(detectDeliveryForm("[RENDER_HINT:structured]\n先说结论。\n- 一\n- 二"), "document");
  assert.equal(detectDeliveryForm("[RENDER_AS:brief]\n早上好呀。\n上午有例会。"), "document");
  assert.equal(detectDeliveryForm("[RENDER_HINT]:structured\n正文"), "document");
});

test("文档型：加粗独行标题 / emoji 短标题 + 列表项（截图事故形态）", () => {
  const digest =
    "**📰 最新一届**\n" +
    "• **2026 年 G20 迈阿密峰会**：多拉尔举行。\n" +
    "• **第二十一次领导人峰会**：美国主办。\n" +
    "• 就是这周的事。\n\n" +
    "**🔍 会场上的动态**\n" +
    "• 场边聊了约 90 秒。";
  assert.equal(detectDeliveryForm(digest), "document");
  // 即使节点少：emoji 节标题 + 列表项也属于结构化正文
  assert.equal(detectDeliveryForm("🔍 会场上的动态\n• 场边聊了约 90 秒。"), "document");
  // 中文编号列表同样计入结构
  assert.equal(detectDeliveryForm("一、交通\n二、住宿\n三、行程"), "document");
});

test("分段器：自声明结构化 + 多节资讯全程只开一个泡（不再按节拆泡）", async () => {
  const { seg, out } = makeSegmenter();
  const text =
    "[RENDER_HINT:structured]\n**📰 最新一届**\n" +
    "• **2026 年 G20 迈阿密峰会**：多拉尔举行。\n" +
    "• **第二十一次领导人峰会**：美国主办。\n" +
    "• 就是这周的事，峰会已经开了两天。\n\n" +
    "**🔍 会场上的动态**\n" +
    "• 场边聊了约 90 秒。";
  for (let i = 0; i < text.length; i += 5) {
    seg.feed(text.slice(i, i + 5));
    await seg.chain;
  }
  await seg.flushFinal();
  assert.equal(out.filter((e) => e.bubble === "new").length, 1);
});

test("叙述型：纯口语闲聊不分文档", () => {
  assert.equal(detectDeliveryForm("今天天气不错，我们出去走走吧。"), "narrative");
  assert.equal(detectDeliveryForm("好的。"), "narrative");
  assert.equal(detectDeliveryForm("嗯嗯，那就这样定了。"), "narrative");
});

test("叙述型：只有 1-2 条零散列举仍按闲聊", () => {
  assert.equal(detectDeliveryForm("带两样东西：1. 雨伞 2. 防晒霜。"), "narrative");
});

test("形态裁决不认业务场景：行情表格与旅游攻略同样整泡", () => {
  assert.equal(
    detectDeliveryForm("## 今日行情\n\n| 代码 | 涨跌 |\n|---|---|\n| 600519 | +2.1% |"),
    "document",
  );
});

test("增量裁决：结构出现即锁定 document，且不可逆", () => {
  const t = new DeliveryFormTracker();
  assert.equal(t.feed("好的，我帮你查一下"), "narrative");
  assert.equal(t.isDocument, false);
  t.feed("## 方案\n| a | b |");
  assert.equal(t.isDocument, true);
  // 后续 delta 不会再退回 narrative
  assert.equal(t.feed("普通一句话。"), "document");
});

// ── 分段器：同一套裁决驱动实际分泡 ──

type Emitted = { text: string; bubble?: "new" | "continue" };

function makeSegmenter(): { seg: StreamSegmenter; out: Emitted[] } {
  const out: Emitted[] = [];
  const seg = new StreamSegmenter(
    (text, _phase, meta?: StreamSegmentEmitMeta) => {
      out.push({ text, bubble: meta?.bubble });
    },
    {
      bubbleMode: true,
      pauseMs: 0,
      minSegmentChars: 0,
      interimReplyGapMs: 0,
      segmentationEnabled: true,
      blockCharTarget: 56,
      maxStreamSegments: 24,
      holdFirstSentence: false,
      bubbleGapMinMs: 0,
      bubbleGapMaxMs: 0,
      bubbleGapPerCharMs: 0,
    },
  );
  return { seg, out };
}

test("分段器：文档型 Markdown 只开一个泡（其后全部 continue 追加）", async () => {
  const { seg, out } = makeSegmenter();
  const doc =
    "## 成都三日游\n\n### 一、交通\n兴义南坐高铁到成都东。\n\n### 二、行程\n" +
    "1. 宽窄巷子\n2. 人民公园\n3. 成都博物馆\n\n| 项目 | 预算 |\n|---|---|\n| 高铁 | 320 |\n";
  // 模拟流式：按小片段喂入
  for (let i = 0; i < doc.length; i += 7) seg.feed(doc.slice(i, i + 7));
  await seg.flushFinal();

  const news = out.filter((e) => e.bubble === "new");
  assert.equal(news.length, 1, `文档型应只开 1 个泡，实际 ${news.length}`);
  // 拼回来的文本与原文语义一致（去重/trim 允许差异，但关键结构必须完整）
  const joined = out.map((e) => e.text).join("");
  assert.ok(joined.includes("## 成都三日游"));
  assert.ok(joined.includes("| 项目 | 预算 |"));
  assert.ok(joined.includes("3. 成都博物馆"));
});

test("分段器：叙述型闲聊仍按句分泡（多个 new）", async () => {
  const { seg, out } = makeSegmenter();
  seg.feed("你好呀。今天过得怎么样？要不要一起出去走走。");
  await seg.flushFinal();

  const news = out.filter((e) => e.bubble === "new");
  assert.ok(news.length >= 2, `闲聊应分多泡，实际 ${news.length}`);
});

// ── 修正：中途出现结构时不得「先分泡再合并」──

test("叙述段之后出现结构：当场开新泡，叙述泡保留（2 泡，不回头合并）", async () => {
  const { seg, out } = makeSegmenter();
  const text = "先说结论：这次安排整体还行。\n\n## 行程\n1. 宽窄巷子\n2. 人民公园\n3. 博物馆\n";
  for (let i = 0; i < text.length; i += 4) {
    seg.feed(text.slice(i, i + 4));
    await seg.chain; // 模拟真实流式：每片到达即推进分发
  }
  await seg.flushFinal();

  const news = out.filter((e) => e.bubble === "new").length;
  assert.equal(news, 2, `叙述 1 泡 + 文档 1 泡，实际 ${news}`);
  // 文档内容必须全部落在第二个泡（continue 追加），不回并第一泡
  const delivered: string[] = [];
  for (const e of out) {
    if (e.bubble === "new" || delivered.length === 0) delivered.push(e.text);
    else delivered[delivered.length - 1] += e.text;
  }
  assert.equal(delivered.length, 2);
  assert.ok(delivered[0].includes("先说结论"));
  assert.ok(delivered[1].includes("## 行程"));
  assert.ok(delivered[1].includes("3. 博物馆"), "整个文档在一个泡内");
  assert.ok(!delivered[0].includes("## 行程"), "结构不会漏进叙述泡");
});

test("文档型从第一帧就锁定：全程只 1 泡", async () => {
  const { seg, out } = makeSegmenter();
  const doc = "## 成都三日游\n\n| 项目 | 预算 |\n| --- | --- |\n| 高铁 | 640 |\n";
  for (let i = 0; i < doc.length; i += 3) seg.feed(doc.slice(i, i + 3));
  await seg.flushFinal();
  assert.equal(out.filter((e) => e.bubble === "new").length, 1);
});

// ── done 定稿重组：只补写/追加，绝不撤回 ──

test("done：定稿与流式一致 → 原样沿用", () => {
  const streamed = [{ id: "a-b1", text: "今天天气不错，出去走走吧。" }];
  const out = composeDoneBubbles({
    streamed,
    finalText: "今天天气不错，出去走走吧。",
    extraBubbleId: "a-bf",
  });
  assert.deepEqual(out, streamed);
});

test("done：叙述段 + ai-search Markdown（不同源）→ 追加一个整泡承载文档，过程话保留", () => {
  const out = composeDoneBubbles({
    streamed: [{ id: "a-b1", text: "我帮你查一下成都的安排。" }],
    finalText: "## 成都三日游\n\n### 交通\n兴义南高铁到成都东。\n\n| 项目 | 预算 |\n| --- | --- |\n| 高铁 | 640 |",
    extraBubbleId: "a-bf",
  });
  assert.equal(out.length, 2, "不得撤掉过程话泡，也不得把文档并进过程话");
  assert.equal(out[0].text, "我帮你查一下成都的安排。");
  assert.ok(out[1].text.startsWith("## 成都三日游"));
  assert.ok(out[1].text.includes("| 高铁 | 640 |"), "文档整段在追加泡内");
});

test("done：定稿是已流文本的延续（单泡）→ 就地扩写，不新增泡", () => {
  const out = composeDoneBubbles({
    streamed: [{ id: "a-b1", text: "## 行程\n1. 宽窄巷子" }],
    finalText: "## 行程\n1. 宽窄巷子\n2. 人民公园\n3. 博物馆",
    extraBubbleId: "a-bf",
  });
  assert.equal(out.length, 1);
  assert.ok(out[0].text.includes("3. 博物馆"));
});
