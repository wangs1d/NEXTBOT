import assert from "node:assert/strict";
import test from "node:test";
import { detectDeliveryForm, DeliveryFormTracker, composeDoneBubbles, stripBubbleSplitMarkers } from "../src/agent/delivery-form.js";
import { StreamSegmenter, type StreamSegmentEmitMeta } from "../src/agent/stream-segmenter.js";
import { createStreamMarkerGuard } from "../src/utils/stream-marker-guard.js";
import { getToolResultProcessor } from "../src/services/tool-result-processor.js";
import {
  extractLeadingRenderHint,
  hasRenderDeclaration,
  partialRenderDeclarationTail,
  stripRenderDeclarations,
  stripRenderDeclarationsInline,
} from "../src/utils/render-declaration.js";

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

test("终稿兜底分类：纯口语闲聊归 chat", () => {
  assert.equal(detectDeliveryForm("今天天气不错，我们出去走走吧。"), "chat");
  assert.equal(detectDeliveryForm("好的。"), "chat");
  assert.equal(detectDeliveryForm("带两样东西：1. 雨伞 2. 防晒霜。"), "chat");
});

test("形态裁决不认业务场景：行情表格与旅游攻略同样整泡", () => {
  assert.equal(
    detectDeliveryForm("## 今日行情\n\n| 代码 | 涨跌 |\n|---|---|\n| 600519 | +2.1% |"),
    "document",
  );
});

test("形态状态机：声明块级可切换；连续 document 声明不切新块", () => {
  const t = new DeliveryFormTracker();
  assert.equal(t.decided, null);
  t.lockUndocumented();
  assert.equal(t.form, "document");

  const t2 = new DeliveryFormTracker();
  t2.applyDeclaration("chat");
  assert.equal(t2.form, "chat");
  assert.equal(t2.isDocument, false);
  t2.applyDeclaration("document");
  assert.equal(t2.form, "document");
  const seq = t2.documentBlockSeq;
  t2.applyDeclaration("document");
  assert.equal(t2.documentBlockSeq, seq, "连续 structured/brief 合并同一文档块");
  // chat 声明结束文档块，之后 document 声明开新文档块
  t2.applyDeclaration("chat");
  assert.equal(t2.form, "chat");
  t2.applyDeclaration("document");
  assert.equal(t2.documentBlockSeq, seq + 1);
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

test("stripBubbleSplitMarkers：独占一行的分隔符（含跨模型变体）整行剥掉，行内 token 也不外泄", () => {
  assert.equal(
    stripBubbleSplitMarkers("哈哈这个问得好。\n<<<SPLIT>>>\n然后呢？"),
    "哈哈这个问得好。\n然后呢？",
  );
  assert.equal(
    stripBubbleSplitMarkers("第一句。\n  <<<split>>>  \n第二句。"),
    "第一句。\n第二句。",
  );
  // 2026-12-22 跨模型加固：不同模型写歪的分隔符变体同样不能出现在定稿/历史/语音里
  assert.equal(
    stripBubbleSplitMarkers("第一句。\n<<< SPLIT >>>\n第二句。"),
    "第一句。\n第二句。",
  );
  assert.equal(
    stripBubbleSplitMarkers("第一句。\n`<<<split>>>`\n第二句。"),
    "第一句。\n第二句。",
  );
  assert.equal(
    stripBubbleSplitMarkers("第一句。\n＜＜＜SPLIT＞＞＞\n第二句。"),
    "第一句。\n第二句。",
  );
  // 行内 token 也剥掉（不再原样透出到屏幕）
  assert.equal(
    stripBubbleSplitMarkers("行内出现的<<<SPLIT>>>不算分隔符"),
    "行内出现的不算分隔符",
  );
});

test("composeDoneBubbles：定稿原文含分隔符时先剥离再对账，不重复追加一泡", () => {
  const streamed = [
    { id: "m", text: "哈哈这个问得好。" },
    { id: "m-b2", text: "## 行程\n- 第一天\n- 第二天\n- 第三天" },
  ];
  const raw =
    "哈哈这个问得好。\n<<<SPLIT>>>\n## 行程\n- 第一天\n- 第二天\n- 第三天";
  const finalText = stripBubbleSplitMarkers(raw);
  const done = composeDoneBubbles({
    streamed,
    finalText,
    extraBubbleId: "m-b3",
  });
  assert.equal(done.length, 2, "剥掉分隔符后与流式两泡一致，不得追加第三泡");
  assert.ok(!done.map((b) => b.text).join("").includes("<<<SPLIT>>>"));
  // 对照：不剥分隔符会因定稿≠已流文本被误判成独立正文，重复追加一整条
  const leaked = composeDoneBubbles({
    streamed,
    finalText: raw,
    extraBubbleId: "m-b3",
  });
  assert.equal(leaked.length, 3, "未剥离时分隔符会破坏对账（这就是必须在出口剥离的原因）");
});

test("composeDoneBubbles：定稿被后处理删改时原地对齐，不追加重复泡（圣诞树事故）", () => {
  const streamed = [
    { id: "m", text: "画好了：\n\n```html\n<svg>\n  <!-- 飘雪 -->\n  <circle/>\n</svg>\n```" },
    { id: "m-b2", text: "复制存成 .html 打开就能看。想加点什么——下雪动画——说一声。" },
  ];
  const finalText = "画好了：\n\n```html\n<svg>\n  <!  <circle/>\n</svg>\n```\n\n复制存成 .html 打开就能看。";
  const done = composeDoneBubbles({ streamed, finalText, extraBubbleId: "m-b3" });
  assert.equal(done.length, 2, "删改版定稿不得追加第三泡");
  assert.ok(!done.some((b) => b.id === "m-b3"));
  assert.equal(done.map((b) => b.text).join("").replace(/\s+/gu, ""), finalText.replace(/\s+/gu, ""));
  // 独立正文（对不上原流式文本）仍追加一泡
  const appended = composeDoneBubbles({
    streamed,
    finalText: "## 全新的成稿\n- 完全不同",
    extraBubbleId: "m-b3",
  });
  assert.equal(appended.length, 3);
});

test("分段器：真实流式并发（多次同步 feed + 半截形态声明跨 tick）不丢前缀、不漏正文", async () => {
  const { seg, out } = makeSegmenter();
  // 真机 SSE 一个网络包里可能连发多个 delta：半截声明期间会排队多个 flush
  for (const d of ["[", "RE", "NDER", "_HINT"]) seg.feed(d);
  await new Promise((r) => setTimeout(r, 10));
  seg.feed(":structured]\n各位同事：");
  seg.feed("\n周会改到明天上午 10:00。");
  await seg.flushFinal();
  const joined = out.map((e) => e.text).join("");
  assert.ok(
    !/RENDER_HINT|_HINT|chat\]|structured\]/u.test(joined),
    `声明残留不得漏进气泡：${JSON.stringify(joined)}`,
  );
  assert.ok(joined.includes("各位同事："), "声明之后的正文不丢");
  assert.equal(out.filter((e) => e.bubble === "new").length, 1);
});

test("分段器：显式分隔符才分条（<<<SPLIT>>>），声明行不进入正文", async () => {
  const { seg, out } = makeSegmenter();
  seg.feed(
    "[RENDER_HINT:chat]\n你好呀。\n<<<SPLIT>>>\n今天过得怎么样？\n<<<SPLIT>>>\n要不要一起出去走走。",
  );
  await seg.flushFinal();

  const news = out.filter((e) => e.bubble === "new");
  assert.equal(news.length, 3, `两个分隔符应分三泡，实际 ${news.length}`);
  assert.deepEqual(
    news.map((e) => e.text),
    ["你好呀。", "今天过得怎么样？", "要不要一起出去走走。"],
  );
  const joined = out.map((e) => e.text).join("");
  assert.ok(!joined.includes("RENDER_HINT"), "声明标记不得进入气泡正文");
  assert.ok(!joined.includes("<<<SPLIT>>>"), "分隔符不得进入气泡正文");
});

test("分段器：没有分隔符就整轮一条消息（换行/多句都留在一个泡里）", async () => {
  const { seg, out } = makeSegmenter();
  seg.feed("[RENDER_HINT:chat]\n这是一段译文。今天天气很好，我们去公园散了步。\n晚饭吃的火锅。");
  await seg.flushFinal();
  const news = out.filter((e) => e.bubble === "new");
  assert.equal(news.length, 1, `无分隔符应整轮一泡，实际 ${news.length}`);
  assert.equal(
    out.map((e) => e.text).join(""),
    "这是一段译文。今天天气很好，我们去公园散了步。\n晚饭吃的火锅。",
  );
});

test("底层保证：无任何声明 → 永不拆泡（失败安全整泡）", async () => {
  const { seg, out } = makeSegmenter();
  const text = "今天天气不错呀。要不要出去走走？我下午刚好有空，可以陪你逛一圈。";
  for (let i = 0; i < text.length; i += 3) {
    seg.feed(text.slice(i, i + 3));
    await seg.chain;
  }
  await seg.flushFinal();
  const delivered: string[] = [];
  for (const e of out) {
    if (e.bubble === "new" || delivered.length === 0) delivered.push(e.text);
    else delivered[delivered.length - 1] += e.text;
  }
  assert.equal(delivered.length, 1, "无声明一律整泡，绝不分泡");
});

test("底层保证：声明 structured 后与正文排版无关，永不拆泡（裁决不依赖正则）", async () => {
  const { seg, out } = makeSegmenter();
  const text = "[RENDER_HINT:structured]\n第一段纯口语，没有任何 Markdown 符号。\n\n第二段也是普通句子。\n第三段继续纯文字。";
  for (let i = 0; i < text.length; i += 4) {
    seg.feed(text.slice(i, i + 4));
    await seg.chain;
  }
  await seg.flushFinal();
  const news = out.filter((e) => e.bubble === "new");
  assert.equal(news.length, 1, "structured 声明必须整泡，哪怕正文完全不像 Markdown");
  const joined = out.map((e) => e.text).join("");
  assert.ok(joined.includes("第三段继续纯文字"));
});

test("混排回复：分隔符切条 + 形态声明只管渲染形态（两套信号互不干扰）", async () => {
  const { seg, out } = makeSegmenter();
  const text =
    "[RENDER_HINT:chat]\n" +
    "哈哈这个问得好。\n" +
    "<<<SPLIT>>>\n" +
    "我给你整理一下。\n" +
    "<<<SPLIT>>>\n" +
    "[RENDER_HINT:structured]\n" +
    "## 行程\n- 第一天宽窄巷子\n- 第二天人民公园\n- 第三天博物馆\n" +
    "<<<SPLIT>>>\n" +
    "[RENDER_HINT:chat]\n" +
    "要帮你按这个订吗？\n";
  for (let i = 0; i < text.length; i += 4) {
    seg.feed(text.slice(i, i + 4));
    await seg.chain;
  }
  await seg.flushFinal();
  const delivered: string[] = [];
  for (const e of out) {
    if (e.bubble === "new" || delivered.length === 0) delivered.push(e.text);
    else delivered[delivered.length - 1] += e.text;
  }
  // 闲聊各条独立成泡，文档段完整一泡，文档后的闲聊独立成泡
  assert.equal(delivered.length, 4, `分隔符切出 4 条消息，实际 ${delivered.length}`);
  const docBubbles = delivered.filter((t) => t.includes("## 行程"));
  assert.equal(docBubbles.length, 1, "文档必须完整在一个泡里");
  assert.ok(docBubbles[0]!.includes("第三天博物馆"));
  assert.ok(!delivered.join("").includes("RENDER_HINT"), "声明标记不外泄");
  assert.ok(!delivered.join("").includes("<<<SPLIT>>>"), "分隔符不外泄");
});

test("多波工具轮：确认语与正文各自成泡（分隔符切条），声明标记不外泄", async () => {
  const { seg, out } = makeSegmenter();
  const text =
    "[RENDER_HINT:chat]\n我查一下最新消息。\n<<<SPLIT>>>\n" +
    "[RENDER_HINT:structured]\n## 最新动态\n- 第一条\n- 第二条\n- 第三条\n";
  for (let i = 0; i < text.length; i += 4) {
    seg.feed(text.slice(i, i + 4));
    await seg.chain;
  }
  await seg.flushFinal();

  const news = out.filter((e) => e.bubble === "new").length;
  assert.equal(news, 2, `确认语 1 泡 + 文档 1 泡，实际 ${news}`);
  const delivered: string[] = [];
  for (const e of out) {
    if (e.bubble === "new" || delivered.length === 0) delivered.push(e.text);
    else delivered[delivered.length - 1] += e.text;
  }
  assert.equal(delivered.length, 2);
  assert.ok(delivered[0].includes("我查一下最新消息"));
  assert.ok(delivered[1].includes("## 最新动态"));
  assert.ok(delivered[1].includes("第三条"), "整个文档在一个泡内");
  assert.ok(!delivered[0].includes("## 最新动态"), "结构不会漏进确认语泡");
  assert.ok(!delivered.join("").includes("RENDER_HINT"), "声明标记不外泄");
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
    extraBubbleId: "a-b2",
  });
  assert.deepEqual(out, streamed);
});

test("done：叙述段 + ai-search Markdown（不同源）→ 追加一个整泡承载文档，过程话保留", () => {
  const out = composeDoneBubbles({
    streamed: [{ id: "a", text: "我帮你查一下成都的安排。" }],
    finalText: "## 成都三日游\n\n### 交通\n兴义南高铁到成都东。\n\n| 项目 | 预算 |\n| --- | --- |\n| 高铁 | 640 |",
    extraBubbleId: "a-b2",
  });
  assert.equal(out.length, 2, "不得撤掉过程话泡，也不得把文档并进过程话");
  assert.equal(out[0].text, "我帮你查一下成都的安排。");
  assert.ok(out[1].text.startsWith("## 成都三日游"));
  assert.ok(out[1].text.includes("| 高铁 | 640 |"), "文档整段在追加泡内");
});

test("done：定稿是已流文本的延续（单泡）→ 就地扩写，不新增泡", () => {
  const out = composeDoneBubbles({
    streamed: [{ id: "a", text: "## 行程\n1. 宽窄巷子" }],
    finalText: "## 行程\n1. 宽窄巷子\n2. 人民公园\n3. 博物馆",
    extraBubbleId: "a-b2",
  });
  assert.equal(out.length, 1);
  assert.ok(out[0].text.includes("3. 博物馆"));
});

// ── 协议标记 / 卡片 JSON 防泄漏与正确解析 ──

test("防泄漏：混排声明 + 卡片 JSON 经流式出口 guard 后正文干净", async () => {
  const { seg, out } = makeSegmenter();
  const cardJson =
    '{"cardType":"steps","title":"日程安排","items":[{"type":"num","text":"开会"}]}';
  const raw = [
    "[RENDER_HINT:chat]",
    "好的，我帮你安排。",
    "[RENDER_HINT:structured]",
    "## 今日日程",
    "- 09:00 开会",
    "- 10:00 评审",
    "[AGENT_RESULT_CARD_START]",
    cardJson,
    "[AGENT_RESULT_CARD_END]",
    "[RENDER_HINT:chat]",
    "都记好啦。",
  ].join("\n");
  for (let i = 0; i < raw.length; i += 4) {
    seg.feed(raw.slice(i, i + 4));
    await seg.chain;
  }
  await seg.flushFinal();

  const guard = createStreamMarkerGuard();
  let visible = "";
  for (const e of out) visible += guard.feed(e.text);
  visible += guard.flush();
  assert.ok(
    !/RENDER_HINT|RENDER_AS|AGENT_RESULT_CARD|cardType|"items"|NEXT_UP/i.test(visible),
    `协议标记/JSON 泄漏：${visible}`,
  );
  assert.ok(visible.includes("好的，我帮你安排"));
  assert.ok(visible.includes("09:00 开会"));
  assert.ok(visible.includes("都记好啦"));
  assert.equal(guard.sawStructuredBlock, true, "卡片块应被识别为结构化产出");
});

test("防泄漏：流尾残缺声明前缀不进入气泡正文", async () => {
  const { seg, out } = makeSegmenter();
  seg.feed("[RENDER_HINT:structured]\n## 标题\n正文内容。\n[RENDER_HINT:cha");
  await seg.flushFinal();
  const joined = out.map((e) => e.text).join("");
  assert.ok(joined.includes("正文内容"));
  assert.ok(!joined.includes("RENDER_HINT"), `残缺声明泄漏：${joined}`);
});

test("统一声明模块：规范形/写歪变体/行内/半截 全口径一致", () => {
  const mixed =
    "[RENDER_HINT:chat]\n哈哈。\n[RENDER_HINT:structured]\n## 标题\n[RENDER_HINT]:brief\n正文[RENDER_AS:structured]收尾";
  // HINT only：保留权威 RENDER_AS
  assert.equal(
    stripRenderDeclarations(mixed, ["HINT"]),
    "哈哈。\n## 标题\n正文[RENDER_AS:structured]收尾",
  );
  // 双剥：HINT + AS（含写歪变体与行内）
  assert.equal(stripRenderDeclarations(mixed), "哈哈。\n## 标题\n正文收尾");
  // inline 只剥 token，不整理行
  assert.equal(
    stripRenderDeclarationsInline("正文[RENDER_HINT]:brief 继续"),
    "正文 继续",
  );
  assert.equal(hasRenderDeclaration("[RENDER_HINT]:chat 文本"), true);
  assert.equal(hasRenderDeclaration("普通文本"), false);
  // 半截前缀扣留；完整 token 不算残段
  assert.equal(partialRenderDeclarationTail("[RENDER_HINT:cha"), "[RENDER_HINT:cha");
  assert.equal(partialRenderDeclarationTail("[RENDER_HINT]"), "[RENDER_HINT]");
  assert.equal(partialRenderDeclarationTail("[RENDER_HINT:chat]"), "");
  // 首行消费兼容写歪变体
  assert.deepEqual(extractLeadingRenderHint("[RENDER_HINT]:brief\n正文"), {
    rawHint: "brief",
    cleanText: "正文",
  });
});

test("解析：混排声明 + 卡片块的定稿能解析出完整 JSON 且无协议标记残留", () => {
  const cardJson =
    '{"cardType":"steps","title":"日程安排","items":[{"type":"num","text":"开会"}]}';
  const raw = [
    "[RENDER_HINT:chat]",
    "好的，我帮你安排。",
    "[RENDER_HINT:structured]",
    "## 今日日程",
    "- 09:00 开会",
    "[AGENT_RESULT_CARD_START]",
    cardJson,
    "[AGENT_RESULT_CARD_END]",
    "[RENDER_HINT:chat]",
    "都记好啦。",
  ].join("\n");
  const processed = getToolResultProcessor().processAssistantText(raw, { userText: "帮我安排日程" });
  assert.ok(!processed.includes("[RENDER_HINT:"), `声明标记泄漏：${processed}`);
  const biome = processed.match(
    /\[AGENT_RESULT_CARD_START\]([\s\S]*?)\[AGENT_RESULT_CARD_END\]/,
  );
  assert.ok(biome, `卡片块未保留：${processed}`);
  const parsed = JSON.parse(biome![1]!.trim());
  assert.equal(parsed.cardType, "steps");
  assert.equal(parsed.items[0].text, "开会");
});

test("分段器：气泡末尾换行不残留（分隔符前后的空行/换行被丢弃，泡内空行保留）", async () => {
  const { seg, out } = makeSegmenter();
  const raw =
    "[RENDER_HINT:chat]\n第一句。\n\n<<<SPLIT>>>\n\n第二句。\n\n<<<SPLIT>>>\n第三句。\n\n";
  for (let i = 0; i < raw.length; i += 1) seg.feed(raw[i]!);
  await seg.flushFinal();
  const bubbles: string[] = [];
  for (const e of out) {
    if (e.bubble === "new" || bubbles.length === 0) bubbles.push(e.text);
    else bubbles[bubbles.length - 1] += e.text;
  }
  assert.deepEqual(bubbles, ["第一句。", "第二句。", "第三句。"]);
});

test("分段器：文档气泡末尾不留换行、内部空行不丢", async () => {
  const { seg, out } = makeSegmenter();
  const raw = "[RENDER_HINT:structured]\n## 标题\n\n正文第一段。\n\n- 项一\n- 项二\n\n";
  for (let i = 0; i < raw.length; i += 1) seg.feed(raw[i]!);
  await seg.flushFinal();
  const text = out.map((e) => e.text).join("");
  assert.equal(text, "## 标题\n\n正文第一段。\n\n- 项一\n- 项二");
  assert.equal(out.filter((e) => e.bubble === "new").length, 1);
});

test("分段器：文末 NEXT_UP 块被出口吞掉后，气泡末尾不残留空行（真实链路 segmenter→guard）", async () => {
  const out: Emitted[] = [];
  const guard = createStreamMarkerGuard();
  const raw =
    "[RENDER_HINT:structured]\n## 标题\n\n正文。\n\n[NEXT_UP_START]\n追问一\n追问二\n[NEXT_UP_END]\n";
  // 真实链路：段器 emit → streamMarkerGuard 净化
  const frames: string[] = [];
  const seg2 = new StreamSegmenter(
    (text, _phase, meta?: StreamSegmentEmitMeta) => {
      const cleaned = guard.feed(text);
      frames.push(cleaned);
      out.push({ text: cleaned, bubble: meta?.bubble });
    },
    {
      bubbleMode: true,
      pauseMs: 0,
      minSegmentChars: 0,
      interimReplyGapMs: 0,
      segmentationEnabled: true,
      holdFirstSentence: false,
      bubbleGapMinMs: 0,
      bubbleGapMaxMs: 0,
      bubbleGapPerCharMs: 0,
    },
  );
  for (let i = 0; i < raw.length; i += 2) seg2.feed(raw.slice(i, i + 2));
  await seg2.flushFinal();
  const tail = guard.flush();
  if (tail) frames.push(tail);
  const text = frames.join("");
  assert.equal(text, "## 标题\n\n正文。");
  assert.ok(!/NEXT_UP|追问/u.test(text), `协议块不得外泄：${text}`);
});
