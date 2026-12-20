/**
 * 联网检索需求判定契约（2026-12-17 归一为单一分类器 search-need-signal）。
 *
 * 锁四件事：
 *   1. 时效词表 / 显式查词 / 事实问句 → 搜；闲聊/情绪/创作/本地工具/时间问句 → 不搜；
 *   2. 回归：词表原先漏掉的长尾（GPT-6 出了吗 / 今年高考是哪几天）也被兜住；
 *   3. 硬排除（禁网 / 时间问句 / AGENT_PRESEARCH=off）优先；
 *   4. 证据块一套口径：以条目为准 + 允许常识补充但须声明未核实 + URL 去重。
 */
import assert from "node:assert/strict";
import test from "node:test";

const {
  assessSearchNeed,
  buildPresearchQuery,
  detectFreshnessTopics,
  formatFreshEvidence,
  shouldPreSearch,
} = await import("../src/agent/search-need-signal.js");

test("时效话题词表命中 → reason=freshness", () => {
  assert.deepEqual(detectFreshnessTopics("今天有什么大新闻"), ["新闻资讯"]);
  assert.deepEqual(detectFreshnessTopics("湖人比分多少"), ["赛事比分"]);
  assert.deepEqual(detectFreshnessTopics("茅台股价现在多少"), ["金融行情"]);
  assert.ok(detectFreshnessTopics("最新款的折叠屏手机有哪些").length > 0);
  assert.equal(assessSearchNeed("今天有什么大新闻").reason, "freshness");
  assert.equal(assessSearchNeed("沙丘 3 什么时候上映").search, true);
});

test("裸时间词不触发（闲聊不该每轮都搜）", () => {
  assert.deepEqual(detectFreshnessTopics("今天好累啊"), []);
  assert.deepEqual(detectFreshnessTopics("现在几点了"), []);
  assert.deepEqual(detectFreshnessTopics("我昨天看了一本书"), []);
  assert.equal(assessSearchNeed("今天好累啊").search, false);
});

test("事实问句长尾：词表没覆盖的也搜", () => {
  for (const text of [
    "Python 3.13 有哪些新特性",
    "GPT-6 出了吗",
    "杭州限行政策是怎样的",
    "switch2 国行出了没",
    "今年高考是哪几天",
    "JAVA 25 是 LTS 吗",
    "王传福最近说了什么",
    "小米17 现在卖多少钱",
  ]) {
    assert.equal(assessSearchNeed(text).search, true, text);
  }
  // 显式查词直通（以"你"开头不被自我问句负表误杀）
  assert.equal(assessSearchNeed("你帮我查查他现在在哪").reason, "explicit");
});

test("闲聊/情绪/创作/本地工具/时间问句不误伤", () => {
  for (const text of [
    "你觉得人生的意义是什么",
    "我喜欢一个女生怎么办",
    "你会唱歌吗",
    "你是谁",
    "给我讲个笑话",
    "帮我把这段话翻译成英文",
    "写一首关于秋天的诗",
    "明天八点叫我起床",
    "今天有什么日程",
    "导航去贵阳北站",
    "北京到上海有多远",
    "我的快递到哪了",
    "1+1等于几",
    "现在几点了",
    "今天几号",
  ]) {
    assert.equal(assessSearchNeed(text).search, false, text);
  }
});

test("硬门控优先：禁网 / 时间问句 / AGENT_PRESEARCH=off", () => {
  const original = process.env.AGENT_PRESEARCH;
  try {
    delete process.env.AGENT_PRESEARCH;
    assert.equal(shouldPreSearch("茅台股价现在多少"), true);
    assert.equal(shouldPreSearch("帮我写一首诗"), false);
    // 显式禁网 > 一切（2026-09-23 用户指令优先）
    assert.equal(shouldPreSearch("今天有什么大新闻", { webSearchForbidden: true }), false);
    // 时间问句走本地时钟，绝不入搜索引擎（2026-10-11 快照事故）
    assert.equal(shouldPreSearch("现在几点了"), false);
    assert.equal(shouldPreSearch("现在几点了", { directClockQuestion: true }), false);
    // 整体回滚开关
    process.env.AGENT_PRESEARCH = "off";
    assert.equal(shouldPreSearch("今天有什么大新闻"), false);
    assert.equal(shouldPreSearch("GPT-6 出了吗"), false);
  } finally {
    if (original === undefined) delete process.env.AGENT_PRESEARCH;
    else process.env.AGENT_PRESEARCH = original;
  }
});

test("查询词瘦身：去对话前缀、压空白、截搜索友好长度", () => {
  assert.equal(buildPresearchQuery("帮我看看现在茅台股价多少啊"), "现在茅台股价多少");
  assert.equal(buildPresearchQuery("我想知道今天有什么大新闻"), "今天有什么大新闻");
  assert.equal(buildPresearchQuery("湖人今天的比分"), "湖人今天的比分");
  const long = buildPresearchQuery("帮我查一下" + "很长的搜索词".repeat(20));
  assert.ok((long?.length ?? 0) <= 60);
  assert.equal(buildPresearchQuery("   "), undefined);
});

test("证据块：一套口径覆盖全部情形，URL 去重，0 条如实说", () => {
  const items = [{ title: "T", url: "https://a.b/1", snippet: "S", source: "SRC", publishedAt: "2026-12-01" }];
  const block = formatFreshEvidence("q", items, { limit: 8 });
  assert.ok(block.includes("【实时检索结果】"));
  assert.ok(block.includes("只能来自以上条目"));
  assert.ok(block.includes("不是实时核实"), "常识补充须声明未核实");
  assert.ok(!block.includes("｜未标注发布时间"), "有日期条目不标未标注");
  // URL 去重
  assert.equal(formatFreshEvidence("q", [...items, ...items], { limit: 8 }).split("- T｜").length - 1, 1);
  // 无日期条目显式标注
  const undated = formatFreshEvidence("q", [{ title: "U", url: "https://a.b/2", snippet: "S" }], { limit: 8 });
  assert.ok(undated.includes("未标注发布时间"));
  // 0 条结果：如实说 0 条，不编造条目
  const zero = formatFreshEvidence("q", [], { limit: 8 });
  assert.ok(zero.includes("返回 0 条"));
  assert.ok(zero.includes("没能实时核实"));
});