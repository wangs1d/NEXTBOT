/**
 * 生成「交付形态 → 绿泡」可视化对比页（2026-12-14）。
 * 用**线上同款编译产物**跑真实算法，把结果嵌进静态 HTML。
 */
const path = require("node:path");
const fs = require("node:fs");
const { detectDeliveryForm } = require("../server/dist/agent/delivery-form.js");
const { StreamSegmenter } = require("../server/dist/agent/stream-segmenter.js");

const CASES = [
  {
    key: "chat",
    label: "① 纯自然语言闲聊",
    expect: "叙述型 → 多泡",
    text: "今天天气不错，我们出去走走吧。要不去公园？那边新开了家咖啡店，听说手冲还不错。",
  },
  {
    key: "travel",
    label: "② 旅游规划 Markdown（新路由 ai-search 原文）",
    expect: "文档型 → 整段 1 泡",
    text: [
      "## 成都三日游（贵州兴义出发）",
      "",
      "### 一、往返交通",
      "**去程**：兴义南 08:02 → 成都东 14:23（G5386，约 6 小时 21 分）。",
      "**返程**：成都东 06:39 → 兴义南 11:59（G8761，早班车）。",
      "",
      "### 二、行程安排",
      "1. 宽窄巷子：建议 2 小时，青砖老巷适合慢慢逛。",
      "2. 人民公园：喝茶体验成都慢生活。",
      "3. 成都博物馆：天府广场西侧，周一闭馆。",
      "",
      "| 项目 | 预算 |",
      "| --- | --- |",
      "| 高铁往返 | ¥640 |",
      "| 住宿两晚 | ¥600 |",
      "",
      "> 提示：兴义暂无直飞成都的航班，优先高铁直达更省心。",
    ].join("\n"),
  },
  {
    key: "market",
    label: "③ 行情表格（同一机制的其它场景）",
    expect: "文档型 → 整段 1 泡",
    text: [
      "刚查了下，收盘数据都在这张表里：",
      "| 板块 | 涨跌幅 | 备注 |",
      "| --- | --- | --- |",
      "| 半导体 | -8.2% | 恐慌蔓延 |",
      "| 银行 | -1.1% | 相对抗跌 |",
    ].join("\n"),
  },
  {
    key: "longchat",
    label: "④ 较长纯文本回复",
    expect: "叙述型 → 多泡",
    text:
      "先说结论，这事没那么复杂。你现在最该做的是把预算定下来。" +
      "预算定了，路线自然就收敛了，不用一上来就纠结住哪家酒店。" +
      "另外时间也要留出缓冲，别把行程排得太满。" +
      "最后提醒一句，热门场馆记得提前预约。",
  },
];

function runCase(text) {
  const frames = [];
  const seg = new StreamSegmenter(
    (t, _phase, meta) => frames.push({ text: t, bubble: (meta && meta.bubble) || "continue" }),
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
  const delivered = [];
  for (const f of frames) {
    if (f.bubble === "new" || delivered.length === 0) delivered.push(f.text);
    else delivered[delivered.length - 1] += f.text;
  }
  return { frames, delivered };
}

/** 旧行为演算（按句切泡，min 12 可见字）——仅作对比展示。 */
function simulateOld(text) {
  const out = [];
  let buf = "";
  for (const ch of text) {
    buf += ch;
    const isBreak = /[。！？!?；;\n]/.test(ch);
    const visible = (buf.match(/[A-Za-z0-9\u4e00-\u9fa5]/g) || []).length;
    if (isBreak && visible >= 12) {
      out.push(buf.trim());
      buf = "";
    }
  }
  if (buf.trim()) {
    if (out.length) out[out.length - 1] += buf.trim();
    else out.push(buf.trim());
  }
  return out;
}

async function main() {
  const results = [];
  for (const c of CASES) {
    // 用真实流式粒度喂入（5 字一片，模拟模型 delta）
    const frames = [];
    const seg = new StreamSegmenter(
      (t, _phase, meta) => frames.push({ text: t, bubble: (meta && meta.bubble) || "continue" }),
      {
        bubbleMode: true, pauseMs: 0, minSegmentChars: 0, interimReplyGapMs: 0,
        segmentationEnabled: true, blockCharTarget: 56, maxStreamSegments: 24,
        holdFirstSentence: false, bubbleGapMinMs: 0, bubbleGapMaxMs: 0, bubbleGapPerCharMs: 0,
      },
    );
    for (let i = 0; i < c.text.length; i += 5) {
      seg.feed(c.text.slice(i, i + 5));
      await seg.chain;
    }
    await seg.flushFinal();
    const delivered = [];
    for (const f of frames) {
      if (f.bubble === "new" || delivered.length === 0) delivered.push(f.text);
      else delivered[delivered.length - 1] += f.text;
    }
    results.push({
      ...c,
      form: detectDeliveryForm(c.text),
      frames,
      delivered,
      oldBubbles: simulateOld(c.text),
      chars: c.text.length,
    });
  }
  const data = JSON.stringify(results);
  const html = fs.readFileSync(path.join(__dirname, "bubble-preview.template.html"), "utf8");
  const outPath = path.join(__dirname, "bubble-preview.html");
  fs.writeFileSync(outPath, html.replace("__DATA__", data), "utf8");
  for (const r of results) {
    console.log(
      `${r.key}: form=${r.form} frames=${r.frames.length} bubbles=${r.delivered.length} chars=${r.chars}`,
    );
  }
  console.log("written:", outPath);
}
main();
