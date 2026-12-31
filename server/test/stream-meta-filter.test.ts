import test from "node:test";
import assert from "node:assert/strict";
import {
  createStreamMetaSentenceFilter,
  stripMetaSentences,
} from "../src/external-model/stream-chat-helpers.js";

test("createStreamMetaSentenceFilter drops sentences that contain multiple meta terms", () => {
  const feed = createStreamMetaSentenceFilter();
  // 流式模拟：分两批喂入，前一句含元术语、后一句正常
  const out1 = feed("上一轮转入规划任务，执行脑已接手处理中。");
  assert.equal(out1, "", "整段元描述句应被丢弃");
  const out2 = feed("好的，那你什么时候出发？");
  assert.equal(out2, "好的，那你什么时候出发？", "正常句子应原样输出");
});

test("createStreamMetaSentenceFilter keeps sentences that incidentally contain a single meta term", () => {
  const feed = createStreamMetaSentenceFilter();
  const out = feed("转交给我来办，机票价格查到了，1200元。");
  assert.equal(
    out,
    "转交给我来办，机票价格查到了，1200元。",
    "仅含 1 个元术语不算元描述整句，应保留",
  );
});

test("createStreamMetaSentenceFilter buffers when sentence has no terminator yet", () => {
  const feed = createStreamMetaSentenceFilter();
  const mid = feed("上一轮转入规划任务，执");
  assert.equal(mid, "", "无句末标点应继续累积，不输出");
  const tail = feed("行脑已接手处理中。");
  assert.equal(tail, "", "整句命中元描述，最终丢弃");
});

test("createStreamMetaSentenceFilter handles mixed normal + meta sentences", () => {
  const feed = createStreamMetaSentenceFilter();
  const out = feed(
    "巴厘岛是印尼比较经典的玩法。" + "上一轮转入规划任务，执行脑已接手处理中。" + "你想哪天出发？",
  );
  assert.equal(
    out,
    "巴厘岛是印尼比较经典的玩法。你想哪天出发？",
    "正常句保留、元描述整句丢弃",
  );
});

test("createStreamMetaSentenceFilter 保留句末标点后的换行（Markdown 标题/列表不得塌成一行）", () => {
  const sample =
    "我查到了，有一部正在播的。\n\n## 正在播\n- **《美顺与长生》**：12月28日开播。\n- 热度不小。\n\n## 今年早些时候\n- **《主角》**：5月播的。";
  for (const size of [1, 3, 7, 20, 1000]) {
    const feed = createStreamMetaSentenceFilter();
    let out = "";
    for (let i = 0; i < sample.length; i += size) out += feed(sample.slice(i, i + size));
    out += feed.flush();
    assert.equal(out, sample, `chunk=${size}：正常 Markdown 正文必须逐字节不变`);
  }
  assert.equal(stripMetaSentences(sample), sample, "整串路径同样不得吞换行");
});

// ────────────────────────────────────────────────────────────────────
// 元决策自述（2026-10-11「问时间」4 泡事故）：模型把「该不该调工具」的
// 权衡写进 content，随工具波前导话透出，被分泡器切成 4 条气泡。
// ────────────────────────────────────────────────────────────────────

/** 真机原文（4 泡）：自述 ×3 + 结论 + 加一句。 */
const REAL_CASE =
  "（用户问现在几点，根据规范必须调用 clock.getcurrenttime，禁止臆测。）\n\n" +
  '系统已注入当前时间提示"2026-10-11 周日 03:37 凌晨"，但强制规则要求必须调用工具以拿到本地精确时间和时区/城市。\n\n' +
  "直接调用。王哥，现在是 2026/10/11 周日 凌晨 3:36，贵州兴义这边的时间。\n\n" +
  "这么晚还没睡?";

function assertRealCaseCleaned(text: string, label: string): void {
  assert.equal(/规范|强制规则|系统已注入|必须调用|直接调用/.test(text), false, `${label}：自述段必须全部剥掉`);
  assert.ok(text.includes("王哥，现在是"), `${label}：结论句必须保留`);
  assert.ok(text.includes("这么晚还没睡"), `${label}：末尾正常句必须保留`);
  assert.equal(text.includes("）"), false, `${label}：不得残留孤立闭括号`);
}

test("stripMetaSentences 剥掉真机 4 泡自述，只留结论与正常句", () => {
  assertRealCaseCleaned(stripMetaSentences(REAL_CASE), "整串");
});

test("createStreamMetaSentenceFilter 逐 chunk 喂入同样剥掉自述（流式路径）", () => {
  const feed = createStreamMetaSentenceFilter();
  let out = "";
  for (let i = 0; i < REAL_CASE.length; i += 4) {
    out += feed(REAL_CASE.slice(i, i + 4));
  }
  assertRealCaseCleaned(out, "流式");
});

test("元决策自述：单句单命中即删（不必凑 2 个元术语）", () => {
  assert.equal(stripMetaSentences("根据规范必须调用工具。"), "");
  assert.equal(stripMetaSentences("系统已注入当前时间提示，无需反问。"), "");
  assert.equal(stripMetaSentences("直接调用。"), "");
});

test("误删防护：技术语境的「调用」正文必须保留", () => {
  // 软判据只吃「光秃秃的动作宣告」，带内容的技术句放行
  assert.equal(
    stripMetaSentences("直接调用这个接口就行。"),
    "直接调用这个接口就行。",
  );
  // 硬判据命中「必须调用」但句内有代码语境词（函数）→ 豁免放行
  assert.equal(
    stripMetaSentences("这个函数必须调用两次才能生效。"),
    "这个函数必须调用两次才能生效。",
  );
  assert.equal(
    stripMetaSentences("详见 https://example.com/docs，必须调用 init 初始化。"),
    "详见 https://example.com/docs，必须调用 init 初始化。",
  );
});

test("stripMetaSentences 对无元句的正常回复逐字不变（零接触）", () => {
  const clean = "巴厘岛是印尼比较经典的玩法。你想哪天出发？";
  assert.equal(stripMetaSentences(clean), clean);
  assert.equal(stripMetaSentences("在呢，几点啦？"), "在呢，几点啦？");
});

test("后台旁白：把内部编排念给用户的整句必须丢弃（2026-11-05）", () => {
  // 真机原句：用户只问「明天早上11点预约了牙医」，回复却汇报后台配了几个提醒
  assert.equal(
    stripMetaSentences(
      "系统自己配了三级提醒：今晚 21:00 睡前备忘、明早 9:00 起床闹钟、10:00 提醒你该出门了。",
    ),
    "",
    "「系统 + 配了 + 提醒」属于机制旁白，整句删",
  );
  assert.equal(
    stripMetaSentences(
      "牙医那事排好了。系统自己配了三级提醒：今晚 21:00 睡前备忘、明早 9:00 起床闹钟、10:00 提醒你该出门了。诊所地址你还没跟我说。",
    ),
    "牙医那事排好了。诊所地址你还没跟我说。",
    "只删旁白句，前后正常正文逐字保留",
  );
  assert.equal(stripMetaSentences("后台已经安排了两级提醒。"), "");
});

test("后台旁白：agent 正常口吻的确认句不受影响", () => {
  for (const s of [
    "我已经帮你把提醒设好了。明天 11 点叫你。",
    "行，排上了，明早十一点我喊你。",
    "诊所地址你还没跟我说，离得远的话我早点叫你。",
  ]) {
    assert.equal(stripMetaSentences(s), s);
  }
});

// ── 流末 flush（2026-11-26 正文单一出口）──
// 净化器带缓冲：没有句末标点的最后一句会一直卡在缓冲里。流结束时必须 flush，
// 缓冲经同一出口放出，否则末句丢失。
test("flush 放出无句末标点的末句（元句仍丢弃）", () => {
  const feed = createStreamMetaSentenceFilter();
  assert.equal(feed("今天兴义小雨，记得带伞"), "", "未终结：继续缓冲");
  assert.equal(feed.flush(), "今天兴义小雨，记得带伞", "流末放出缓冲");
  assert.equal(feed.flush(), "", "缓冲只放一次");
});

test("flush 对卡在缓冲里的元句仍然丢弃", () => {
  const feed = createStreamMetaSentenceFilter();
  feed("上一轮转入规划任务，执行脑已接手处理中");
  assert.equal(feed.flush(), "", "元描述句不因 flush 而漏出");
});
