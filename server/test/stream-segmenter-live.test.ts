/**
 * StreamSegmenter 放流行为测试（2026-09-28 配套）：
 * - holdFirstSentence=false：首个完整句随到随发（不按住等第二块）
 * - pauseMs/interimReplyGapMs=0：无人工 sleep，feed 链路无额外延迟
 * - flushFinal 残差补推不重复（句级去重兜底）
 */
import assert from "node:assert/strict";
import test from "node:test";

import { StreamSegmenter } from "../src/agent/stream-segmenter.js";
import { stripSentencesAlreadySaid } from "../src/utils/text.js";

function createRecorder(): {
  seg: InstanceType<typeof StreamSegmenter>;
  blocks: Array<{ text: string; phase: "interim" | "stream" }>;
} {
  const blocks: Array<{ text: string; phase: "interim" | "stream" }> = [];
  const seg = new StreamSegmenter((text, phase) => {
    blocks.push({ text, phase });
  }, {
    pauseMs: 0,
    interimReplyGapMs: 0,
    holdFirstSentence: false,
    blockCharTarget: 56,
    minSegmentChars: 6,
    segmentationEnabled: true,
    maxStreamSegments: 24,
  });
  return { seg, blocks };
}

test("首句直出：首个完整句不等第二块/目标长度，立即成块发出", async () => {
  const { seg, blocks } = createRecorder();
  seg.feed("好的。");
  await seg.chain;
  assert.equal(blocks.length, 1, "首个完整句应立即发出");
  assert.equal(blocks[0].text, "好的。");
  assert.equal(blocks[0].phase, "stream");
  // 后续同话题短句累积，不逐句切块
  seg.feed("今天天气不错，");
  seg.feed("适合出门走走。");
  await seg.chain;
  assert.equal(blocks.length, 1, "未达 blockCharTarget 的同话题内容不切块");
  await seg.flushFinal();
  assert.equal(blocks.length, 2, "flushFinal 推出剩余正文");
  assert.ok(blocks[1].text.includes("出门走走"));
});

test("短回复单句：流中直出，flushFinal 不再重复推", async () => {
  const { seg, blocks } = createRecorder();
  seg.feed("在呢，怎么了？");
  await seg.chain;
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].text, "在呢，怎么了？");
  await seg.flushFinal();
  assert.equal(blocks.length, 1, "flushFinal 对已发完的短回复不重复推送");
});

test("长回复多块：块间零停顿顺序推出，句级去重保证不重复", async () => {
  const { seg, blocks } = createRecorder();
  const t0 = Date.now();
  seg.feed("这是第一句话，直接回应你的问题。");
  seg.feed("其次，关于细节我想补充说明一下，这里有比较多可以展开的内容。");
  seg.feed("另外，还有一个相关的话题值得一提，就是信息块的话题切换规则。");
  await seg.chain;
  const elapsed = Date.now() - t0;
  // 首句直出 + 话题切换块在流中已推出；末句（未闭合块）留待 flushFinal
  assert.ok(blocks.length >= 2, `流中应至少推出 2 块（实际 ${blocks.length}）`);
  assert.ok(elapsed < 200, `零停顿下发不应引入 sleep（实际 ${elapsed}ms）`);
  const joined = blocks.map((b) => b.text).join("");
  assert.ok(!joined.includes("这是第一句话，直接回应你的问题。。"), "无重复标点堆积");
  await seg.flushFinal();
  assert.ok(blocks.length >= 3, `flushFinal 后应至少 3 块（实际 ${blocks.length}）`);
  const total = blocks.map((b) => b.text).join("");
  for (const sentence of [
    "直接回应你的问题",
    "补充说明",
    "话题切换规则",
  ]) {
    const first = total.indexOf(sentence);
    assert.ok(first >= 0, `正文应包含「${sentence}」`);
    assert.equal(total.indexOf(sentence, first + 1), -1, `「${sentence}」不应重复出现`);
  }
});

test("弃用（discard）后不再推送", async () => {
  const { seg, blocks } = createRecorder();
  seg.feed("第一句会被丢弃。");
  seg.discard();
  await seg.flushFinal();
  assert.equal(blocks.length, 0);
});

// ---------------------------------------------------------------------------
// 真·分绿泡（bubbleMode，2026-09-28）：信息块升级为独立气泡
// ---------------------------------------------------------------------------

type BubbleRecord = {
  text: string;
  phase: "interim" | "stream";
  bubble?: "new" | "continue";
  at: number;
};

function createBubbleRecorder(
  opts: Partial<ConstructorParameters<typeof StreamSegmenter>[1]> & {
    /** 测试用：首次 feed 前自动注入的形态声明（默认 chat，验证分泡路径）。 */
    declaration?: "chat" | "structured" | "none";
  } = {},
): {
  seg: InstanceType<typeof StreamSegmenter>;
  bubbles: BubbleRecord[];
} {
  const { declaration = "chat", ...segOpts } = opts;
  const bubbles: BubbleRecord[] = [];
  const seg = new StreamSegmenter((text, phase, meta) => {
    bubbles.push({ text, phase, bubble: meta?.bubble, at: Date.now() });
  }, {
    pauseMs: 0,
    interimReplyGapMs: 0,
    holdFirstSentence: false,
    segmentationEnabled: true,
    // 车道架构：分泡模式由构造参数开启（车道在 T0 定死），无运行时翻转路径。
    bubbleMode: true,
    bubbleGapMinMs: 0,
    bubbleGapMaxMs: 0,
    ...segOpts,
  });
  // 形态契约：分泡需要显式声明。测试默认注入 chat 声明（模拟模型合规输出），
  // 文档型用例显式传 declaration:"structured"。
  const rawFeed = seg.feed.bind(seg);
  let declared = declaration === "none";
  (seg as unknown as { feed: (delta: string) => void }).feed = (delta: string) => {
    if (!declared) {
      declared = true;
      rawFeed(`[RENDER_HINT:${declaration}]\n`);
    }
    rawFeed(delta);
  };
  return { seg, bubbles };
}

/**
 * 把 emit 帧按「交付泡」合并：bubble==="new" 起新泡，continue 追加进当前泡。
 * 2026-12-14 统一交付形态后，文档型正文用「首帧 new + 其余 continue」逐步下发
 * （客户端同一绿泡内追加）——断言粒度要看最终交付泡，而不是逐 delta 帧。
 */
function deliveredBubbles(frames: BubbleRecord[]): string[] {
  const out: string[] = [];
  for (const f of frames) {
    if (f.bubble === "new" || out.length === 0) out.push(f.text);
    else out[out.length - 1] += f.text;
  }
  return out;
}

test("分泡协议 v2（消息即气泡）：不写分隔符 = 整轮一条消息 = 一个整段气泡（换行/句号/空行都不拆）", async () => {
  const { seg, bubbles } = createBubbleRecorder({ declaration: "structured" });
  const reply =
    "翻译如下：\n今天的会议改到下午三点。\n请准时参加。\n\n谢谢大家。";
  seg.feed(reply);
  await seg.chain;
  await seg.flushFinal();
  const delivered = deliveredBubbles(bubbles);
  assert.equal(delivered.length, 1, `无分隔符必须恰好一个泡（实际 ${delivered.length} 泡）`);
  assert.equal(delivered[0], reply, "整段正文原样落在一个泡里，换行与空行都保留");
});

test("分泡协议 v2：写 <<<SPLIT>>> 才分条——每条消息独立成泡（new 开泡）", async () => {
  const { seg, bubbles } = createBubbleRecorder();
  seg.feed("哎在呢。\n<<<SPLIT>>>\n今天想安排点什么？");
  await seg.chain;
  await seg.flushFinal();
  const delivered = deliveredBubbles(bubbles);
  assert.deepEqual(delivered, ["哎在呢。", "今天想安排点什么？"]);
  const newCount = bubbles.filter((b) => b.bubble === "new").length;
  assert.equal(newCount, 2, "两条消息各开一泡，分隔符本身不流出");
  assert.ok(
    !bubbles.some((b) => b.text.includes("<<<") || b.text.includes("SPLIT")),
    "分隔符绝不出现在任何一泡正文里",
  );
});

test("分泡协议 v2：多条极短消息（嗯/？/🙂）照分不并泡", async () => {
  const { seg, bubbles } = createBubbleRecorder();
  seg.feed("嗯\n<<<SPLIT>>>\n？\n<<<SPLIT>>>\n🙂\n<<<SPLIT>>>\n那你要不要先睡？");
  await seg.chain;
  await seg.flushFinal();
  assert.deepEqual(
    deliveredBubbles(bubbles),
    ["嗯", "？", "🙂", "那你要不要先睡？"],
    "模型显式分条后每条只几个字也照发，不再并泡",
  );
});

test("分泡协议 v2：逐字流式不把分隔符碎片当正文流出，每条消息 new→continue 逐步显现", async () => {
  const { seg, bubbles } = createBubbleRecorder();
  for (const ch of "第一句说完再说一点。\n<<<SPLIT>>>\n第二句在这里。") {
    seg.feed(ch);
    await seg.chain;
  }
  await seg.flushFinal();
  assert.deepEqual(deliveredBubbles(bubbles), [
    "第一句说完再说一点。",
    "第二句在这里。",
  ]);
  assert.ok(
    !bubbles.some((b) => b.text.includes("<") || b.text.includes("SPLIT")),
    `分隔符碎片不得漏进正文：${JSON.stringify(bubbles.map((b) => b.text))}`,
  );
  // 同一泡内：首帧 new，后续帧只能是 continue
  const newIdx = bubbles.findIndex((b) => b.bubble === "new");
  const secondNewIdx = bubbles.findIndex((b, i) => i > newIdx && b.bubble === "new");
  assert.ok(newIdx >= 0 && secondNewIdx > newIdx, "两条消息各有一个 new 首帧");
  for (let i = newIdx + 1; i < secondNewIdx; i++) {
    assert.equal(bubbles[i].bubble, "continue", "泡内续写帧必须是 continue");
  }
});

test("分泡协议 v2：消息内部多行/空行原样保留，不构成分条", async () => {
  const { seg, bubbles } = createBubbleRecorder();
  seg.feed("好的呀\n\n\n那我等你");
  await seg.chain;
  await seg.flushFinal();
  assert.deepEqual(deliveredBubbles(bubbles), ["好的呀\n\n\n那我等你"]);
});

test("分泡协议 v2：未成形的前缀 <<<SP 被按住，补齐后按分隔边界处理", async () => {
  const { seg, bubbles } = createBubbleRecorder();
  seg.feed("第一句。\n<<<SP");
  await seg.chain;
  assert.ok(
    !bubbles.some((b) => b.text.includes("<")),
    `分隔符前缀不得流出：${JSON.stringify(bubbles.map((b) => b.text))}`,
  );
  seg.feed("LIT>>>\n第二句。");
  await seg.chain;
  await seg.flushFinal();
  assert.deepEqual(deliveredBubbles(bubbles), ["第一句。", "第二句。"]);
});

test("分泡协议 v2：分隔行大小写与两侧空白容错", async () => {
  const { seg, bubbles } = createBubbleRecorder();
  seg.feed("第一句。\n  <<<split>>>  \n第二句。");
  await seg.chain;
  await seg.flushFinal();
  assert.deepEqual(deliveredBubbles(bubbles), ["第一句。", "第二句。"]);
});

test("分泡协议 v2：空消息不成泡（连续分隔符/纯空行被忽略）", async () => {
  const { seg, bubbles } = createBubbleRecorder();
  seg.feed("第一句。\n<<<SPLIT>>>\n\n<<<SPLIT>>>\n   \n<<<SPLIT>>>\n第二句。");
  await seg.chain;
  await seg.flushFinal();
  assert.deepEqual(deliveredBubbles(bubbles), ["第一句。", "第二句。"]);
});

test("分泡协议 v2：流尾分隔符不产生空泡", async () => {
  const { seg, bubbles } = createBubbleRecorder();
  seg.feed("就一句。\n<<<SPLIT>>>\n");
  await seg.chain;
  await seg.flushFinal();
  assert.deepEqual(deliveredBubbles(bubbles), ["就一句。"]);
});

test("分泡协议 v2：短回复（无分隔符）随流先出字，整轮仍只有一个 new 泡", async () => {
  const { seg, bubbles } = createBubbleRecorder();
  seg.feed("嗯。");
  await seg.chain;
  await seg.flushFinal();
  assert.equal(bubbles.length, 1);
  assert.equal(bubbles[0].bubble, "new");
  assert.equal(bubbles[0].text, "嗯。");
});

test("分泡协议 v2：流尾残差以 continue 续写同一泡，不另开新泡", async () => {
  const { seg, bubbles } = createBubbleRecorder();
  seg.feed("在呢。\n这是还没写完的尾巴");
  await seg.chain;
  await seg.flushFinal();
  assert.deepEqual(deliveredBubbles(bubbles), ["在呢。\n这是还没写完的尾巴"]);
  assert.equal(
    bubbles.filter((b) => b.bubble === "new").length,
    1,
    "没有分隔符就只有一个泡",
  );
});

test("分泡协议 v2：表情独立成条——显式分隔后不夹带换行/正文", async () => {
  const { seg, bubbles } = createBubbleRecorder();
  seg.feed("🙂\n<<<SPLIT>>>\n有正事就说，没正事我劝你早点睡——煤球这会儿估计都摊成一张饼了。");
  await seg.chain;
  await seg.flushFinal();
  assert.deepEqual(deliveredBubbles(bubbles), [
    "🙂",
    "有正事就说，没正事我劝你早点睡——煤球这会儿估计都摊成一张饼了。",
  ]);
});

test("分泡协议 v2：maxBubbles 封顶——超限消息以单换行并入末泡（continue）", async () => {
  const { seg, bubbles } = createBubbleRecorder({ maxBubbles: 2 });
  seg.feed(
    "第一条消息。\n<<<SPLIT>>>\n第二条消息。\n<<<SPLIT>>>\n第三条消息。\n<<<SPLIT>>>\n第四条消息。",
  );
  await seg.chain;
  await seg.flushFinal();
  assert.deepEqual(deliveredBubbles(bubbles), [
    "第一条消息。",
    "第二条消息。\n第三条消息。\n第四条消息。",
  ]);
  assert.equal(
    bubbles.filter((b) => b.bubble === "new").length,
    2,
    "封顶 2 泡后不得再开新泡",
  );
});

test("分泡协议 v2：默认不封顶——多条消息全部独立成泡", async () => {
  const { seg, bubbles } = createBubbleRecorder();
  const lines = [1, 2, 3, 4, 5, 6].map((i) => `第${i}条消息内容足够长可以单独成泡。`);
  seg.feed(lines.join("\n<<<SPLIT>>>\n"));
  await seg.chain;
  await seg.flushFinal();
  assert.equal(bubbles.filter((b) => b.bubble === "new").length, 6);
  assert.deepEqual(deliveredBubbles(bubbles), lines);
});

test("分泡协议 v2：泡间停顿只在泡与泡之间（首泡零停顿）", async () => {
  const { seg, bubbles } = createBubbleRecorder({
    bubbleGapMinMs: 40,
    bubbleGapMaxMs: 60,
  });
  const t0 = Date.now();
  seg.feed("先应一句。\n<<<SPLIT>>>\n再说细节，补一点。");
  await seg.chain;
  assert.equal(bubbles.length, 2, `分隔符两侧各一泡（实际 ${bubbles.length}）`);
  assert.ok(bubbles[0].at - t0 < 35, "首泡零停顿直出");
  const gap = bubbles[1].at - bubbles[0].at;
  assert.ok(gap >= 35, `第二泡前应有泡间停顿（实际 ${gap}ms）`);
  assert.ok(gap < 500, `停顿不应失控（实际 ${gap}ms）`);
});

test("分泡协议 v2：消息文本原样透传（不做句级去重改写）", async () => {
  const { seg, bubbles } = createBubbleRecorder();
  seg.feed("在呢。怎么了？\n<<<SPLIT>>>\n在呢。又说了一遍。");
  await seg.chain;
  await seg.flushFinal();
  assert.deepEqual(deliveredBubbles(bubbles), ["在呢。怎么了？", "在呢。又说了一遍。"]);
});

test("分泡协议 v2：分隔符是唯一消息边界（车道在 T0 定死，无运行时翻转）", async () => {
  const { seg, bubbles } = createBubbleRecorder();
  seg.feed("第一句切条正常。\n<<<SPLIT>>>\n第二句也足够长足够过线了。");
  await seg.chain;
  const newCount = bubbles.filter((b) => b.bubble === "new").length;
  assert.equal(newCount, 2, `分隔符处应已切出新泡（实际 ${newCount}）`);
  await seg.flushFinal();
});

test("分泡：discard 后不再推送任何泡", async () => {
  const { seg, bubbles } = createBubbleRecorder();
  seg.feed("第一泡。");
  seg.discard();
  await seg.chain;
  await seg.flushFinal();
  assert.equal(bubbles.length, 0);
});
test("句级去重保留原文换行：列表项不再被压成「… - xxx」流水", () => {
  const incoming =
    "大哥，算是开放了。\n\n- **11月21日**，开始推送 V15\n- 只支持 **HW4** 车型\n- 大规模推送要等到12月";
  const out = stripSentencesAlreadySaid("大哥，算是开放了。", incoming);
  assert.ok(!out.includes("大哥"), "重复句被剔除");
  assert.ok(out.includes("\n- **11月21日**"), `列表项保留换行（实际 ${JSON.stringify(out)}）`);
  assert.ok(out.includes("\n- 只支持"), "第二项也保留换行");
  assert.ok(!/美国 - /.test(out), "不得把换行折叠成空格后再拼上破折号");
});

test("分泡：截图同形态长回复——列表块保留换行，不被句级去重压平", async () => {
  const { seg, bubbles } = createBubbleRecorder({ declaration: "structured" });
  const reply =
    "先不用急着下这个结论，我查一下。大哥，算是开放了，但这次还只是小范围开闸，不是全面放开。" +
    "\n\n- 11月21日，特斯拉开始推送 FSD V15 监督版，首批只给早期体验计划成员，在美国" +
    "\n- 马斯克说大规模推送要等到12月，跟假日更新一起" +
    "\n- 只支持 HW4 车型，HW3 的老车升不了" +
    "\n\n所以，你要是问的是能不能用，那得看你开的是哪款车。";
  seg.feed(reply);
  await seg.chain;
  await seg.flushFinal();
  const delivered = deliveredBubbles(bubbles);
  assert.equal(delivered.length, 1, `无分隔符整段一个泡（实际 ${delivered.length} 泡）`);
  const listBubble = delivered.find((t) => t.includes("11月21日"));
  assert.ok(listBubble, "列表内容必须成泡");
  assert.ok(
    listBubble.includes("\n- 马斯克说") || listBubble.startsWith("- "),
    `列表项必须按行保留（实际 ${JSON.stringify(listBubble)}）`,
  );
  assert.ok(
    !/成员，在美国 - /.test(listBubble),
    "不得出现「…在美国 - 」这种换行被压成空格的形态",
  );
});

// ---------------------------------------------------------------------------
// 表格原子性（2026-11-06）：markdown 表格永不逐行撕泡，整表独立成泡
// ---------------------------------------------------------------------------

const MARKET_TABLE = [
  "| 指数 | 收盘点位 | 涨跌 |",
  "|---|---|---|",
  "| 道琼斯 | 51,523.06 | -3.44% |",
  "| 纳斯达克 | 24,315.00 | -5.52% |",
  "| 标普500 | 7,353.73 | -4.36% |",
].join("\n");

test("分泡：表格原子性——整表成单泡，不逐行撕碎", async () => {
  const { seg, bubbles } = createBubbleRecorder({ declaration: "structured" });
  seg.feed(`昨晚美股收盘情况如下：\n${MARKET_TABLE}\n整体跌得比较重。`);
  await seg.chain;
  await seg.flushFinal();
  // 没有任何一泡只含表格的一部分：含表头的泡必须含末行
  const delivered = deliveredBubbles(bubbles);
  const tableBubbles = delivered.filter((t) => t.includes("|---|"));
  assert.equal(tableBubbles.length, 1, "表格恰好出现在一个泡里");
  assert.ok(
    tableBubbles[0].includes("标普500"),
    "该泡包含表格末行（整表完整）",
  );
  // 表格行不会单独成泡（孤行渲染不出表）
  for (const b of delivered) {
    const rowLines = b.split("\n").filter((l) => l.trimStart().startsWith("|"));
    assert.ok(
      rowLines.length === 0 || rowLines.length >= 3,
      `泡内表格行要么为 0 要么整表（≥3 行），实际 ${rowLines.length}：${b.slice(0, 60)}`,
    );
  }
});

test("分泡：表格单元格里的句末标点不切泡", async () => {
  const { seg, bubbles } = createBubbleRecorder({ declaration: "structured" });
  const table = [
    "| 板块 | 备注 |",
    "|---|---|",
    "| 半导体 | 跌超8%。恐慌蔓延。 |",
    "| 银行 | 相对抗跌。 |",
  ].join("\n");
  seg.feed(`今日板块：\n${table}`);
  await seg.chain;
  await seg.flushFinal();
  const tableBubble = deliveredBubbles(bubbles).find((t) => t.includes("|---|"));
  assert.ok(tableBubble, "表格成泡");
  assert.ok(
    tableBubble!.includes("银行"),
    "单元格内的「。」未把表格拦腰切断（末行仍在同泡）",
  );
});

test("文档型整泡：引子与表格同属一个绿泡（结构不散）", async () => {
  const { seg, bubbles } = createBubbleRecorder({ declaration: "structured" });
  seg.feed(`刚查了下，收盘数据都在这张表里：\n${MARKET_TABLE}`);
  await seg.chain;
  await seg.flushFinal();
  const delivered = deliveredBubbles(bubbles);
  assert.equal(delivered.length, 1, `结构化正文应整段一个泡，实际 ${delivered.length} 泡`);
  assert.ok(delivered[0].includes("收盘数据都在这张表里"), "引子在泡内");
  assert.ok(delivered[0].includes("|---|"), "表格与引子同泡，不被拆出");
});

// ---------------------------------------------------------------------------
// 结构闭合切点（2026-11-20）：切点只落在所有结构都已闭合的位置
// ---------------------------------------------------------------------------

const SCREENSHOT_TEXT = [
  "先说结论：**这件事的关键不在价格，而在时间窗口。**",
  "",
  "## 🧭 先看事实",
  "",
  "1. 价格已经回落。",
  "2. 时间窗口只剩两周。",
  "3. 团队还在原地打转。",
  "",
  "所以别在价格上纠结。",
].join("\n");

test("结构闭合：截图回归——加粗不再被句号拦腰切断，不再出现只含 ** 的泡", async () => {
  const { seg, bubbles } = createBubbleRecorder({ declaration: "structured" });
  // 逐字喂，模拟真实流式
  for (const ch of SCREENSHOT_TEXT) {
    seg.feed(ch);
  }
  await seg.chain;
  await seg.flushFinal();
  const texts = deliveredBubbles(bubbles);
  assert.ok(!texts.some((t) => t.trim() === "**"), `不应有只含 ** 的泡：${JSON.stringify(texts)}`);
  const bold = texts.find((t) => t.includes("这件事的关键不在价格"));
  assert.ok(bold, "加粗句必须成泡");
  assert.ok(
    bold!.includes("**这件事的关键不在价格，而在时间窗口。**"),
    "加粗标记成对留在同一泡（句号在加粗内也不切断）",
  );
  for (const t of texts) {
    const marks = t.split("**").length - 1;
    assert.equal(marks % 2, 0, `泡内 ** 必须成对：${JSON.stringify(t)}`);
    assert.ok(!/^#{1,6}\s+\S+$/.test(t.trim()), `标题不能单独成泡：${JSON.stringify(t)}`);
  }
  const listBubble = texts.find((t) => t.includes("价格已经回落"));
  assert.ok(listBubble, "列表留在标题泡里");
  assert.ok(listBubble!.includes("团队还在原地打转"), "有序列表不因流式分块被切开");
});

test("结构闭合：逐字喂入且每字等分发（真实流式粒度）结构与节奏不变", async () => {
  const { seg, bubbles } = createBubbleRecorder({ declaration: "structured" });
  for (const ch of SCREENSHOT_TEXT) {
    seg.feed(ch);
    await seg.chain;
  }
  await seg.flushFinal();
  const texts = deliveredBubbles(bubbles);
  assert.ok(!texts.some((t) => t.trim() === "**"), `不应有纯 ** 泡：${JSON.stringify(texts)}`);
  assert.ok(
    !texts.some((t) => /^#{1,6}\s+\S+$/.test(t.trim())),
    `标题不能单独成泡：${JSON.stringify(texts)}`,
  );
  const listBubble = texts.find((t) => t.includes("价格已经回落"));
  assert.ok(listBubble && listBubble.includes("团队还在原地打转"), "列表整块留在一个泡里");
});

test("结构闭合：逐字喂入时表格不被流式分块撕开", async () => {
  const { seg, bubbles } = createBubbleRecorder({ declaration: "structured" });
  for (const ch of `收盘数据：\n${MARKET_TABLE}\n整体跌得比较重。`) {
    seg.feed(ch);
  }
  await seg.chain;
  await seg.flushFinal();
  const tableBubbles = deliveredBubbles(bubbles).filter((t) => t.includes("|---|"));
  assert.equal(tableBubbles.length, 1, `表格只出现在一个泡：${JSON.stringify(deliveredBubbles(bubbles))}`);
  assert.ok(tableBubbles[0].includes("标普500"), "逐字喂入时表格末行仍在同泡");
});

test("结构闭合：标题与正文段同泡，换行不把标题单独切出去", async () => {
  const { seg, bubbles } = createBubbleRecorder({ declaration: "structured" });
  seg.feed("## 结论\n先给结论：整体还行，但有两个点要留意。");
  await seg.chain;
  await seg.flushFinal();
  const delivered = deliveredBubbles(bubbles);
  assert.equal(delivered.length, 1, `无分隔符整段一个泡（实际 ${delivered.length} 泡）`);
  assert.ok(delivered[0].startsWith("## 结论"), "标题留在同泡开头");
  assert.ok(delivered[0].includes("有两个点要留意"), "标题与正文同泡");
});

test("结构闭合：代码块原子——整块成泡，块内空行与句号不切", async () => {
  const { seg, bubbles } = createBubbleRecorder({ declaration: "structured" });
  const code = [
    "这里是改法：",
    "",
    "```ts",
    "const a = 1;",
    "",
    'console.log("好了。");',
    "```",
    "",
    "照这个改就行。",
  ].join("\n");
  for (const ch of code) seg.feed(ch);
  await seg.chain;
  await seg.flushFinal();
  const codeBubble = deliveredBubbles(bubbles).find((t) => t.includes("```ts"));
  assert.ok(codeBubble, "代码块成泡");
  assert.ok(codeBubble!.includes('console.log("好了。");'), "块内句号不切");
  assert.ok(codeBubble!.includes("const a = 1;") && codeBubble!.includes("\n\n"), "块内空行保留");
  const fenceMarks = codeBubble!.split("```").length - 1;
  assert.equal(fenceMarks, 2, "围栏成对留在同一泡");
  for (const b of deliveredBubbles(bubbles)) {
    assert.notEqual(b.trim(), "```ts", "围栏行不单独成泡");
  }
});

test("结构闭合：列表块原子——连续列表项不逐行成泡", async () => {
  const { seg, bubbles } = createBubbleRecorder({ declaration: "structured" });
  seg.feed("- 价格已经回落。\n- 时间窗口只剩两周。\n- 团队还在原地打转。\n\n结论如上。");
  await seg.chain;
  await seg.flushFinal();
  const delivered = deliveredBubbles(bubbles);
  const listBubble = delivered.find((t) => t.includes("价格已经回落"));
  assert.ok(listBubble, "列表成泡");
  assert.ok(listBubble!.includes("团队还在原地打转"), "三个列表项在同一泡");
  for (const b of delivered) {
    const items = b.split("\n").filter((l) => /^- /.test(l.trim()));
    assert.ok(items.length === 0 || items.length >= 3, `列表不残缺：${JSON.stringify(b)}`);
  }
});

test("结构闭合：未闭合的 ** 在 EOF 前不切，整段兜底成一个完整泡", async () => {
  const { seg, bubbles } = createBubbleRecorder();
  seg.feed("这句**没有收尾。还有下文。");
  await seg.chain;
  await seg.flushFinal();
  assert.equal(bubbles.length, 1, "未闭合跨度内没有合法切点");
  assert.ok(bubbles[0].text.includes("没有收尾") && bubbles[0].text.includes("还有下文"));
});

