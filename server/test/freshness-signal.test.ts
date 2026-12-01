/**
 * 时效感知信号契约（2026-12-02）。
 *
 * 「时效话题必须先检索」的行为约束被撤出后，根源修复 = 把"这句话是不是时效话题"
 * 的**分类**从模型肩上拿走（确定性词表），检索决策留给模型。
 * 这里锁三件事：
 *   1. 话题词命中 → 事实行；裸时间词（今天/现在）不单独触发（闲聊不冒信号）；
 *   2. 事实行只陈述事实与决策空间，不含指令措辞；
 *   3. 无命中 → undefined（【当前时间】块保持原样，不制造信号疲劳）。
 */
import assert from "node:assert/strict";
import test from "node:test";

const { detectFreshnessTopics, buildFreshnessFact } = await import(
  "../src/agent/freshness-signal.js"
);

test("话题词命中 → 分类出具体时效话题", () => {
  assert.deepEqual(detectFreshnessTopics("今天有什么大新闻"), ["新闻资讯"]);
  assert.deepEqual(detectFreshnessTopics("湖人比分多少"), ["赛事比分"]);
  assert.deepEqual(detectFreshnessTopics("茅台股价现在多少"), ["金融行情"]);
  assert.deepEqual(detectFreshnessTopics("沙丘 3 什么时候上映"), ["影视文娱"]);
  assert.ok(detectFreshnessTopics("iPhone 18 发布了吗").includes("软件版本"));
  assert.ok(detectFreshnessTopics("他最近怎么样，有什么最新消息").includes("人物近况"));
});

test("裸时间词不触发（闲聊不该每轮冒信号）", () => {
  assert.deepEqual(detectFreshnessTopics("今天好累啊"), []);
  assert.deepEqual(detectFreshnessTopics("现在几点了"), []);
  assert.deepEqual(detectFreshnessTopics("我昨天看了一本书"), []);
});

test("「最新 + 名词」兜住词表没枚举到的话题组合", () => {
  assert.ok(detectFreshnessTopics("最新款的折叠屏手机有哪些").length > 0);
});

test("事实行：只陈述事实与决策空间，不含指令措辞", () => {
  const fact = buildFreshnessFact("湖人今天比分多少");
  assert.ok(fact?.includes("时效话题"), "要说明命中了什么");
  assert.ok(fact?.includes("由你判断"), "决策权归 Agent");
  assert.ok(!/必须|禁止|不要|先调用|强制/.test(fact ?? ""), "不得出现指令措辞");
});

test("无命中 → undefined（【当前时间】块保持原样）", () => {
  assert.equal(buildFreshnessFact("帮我写一首诗"), undefined);
  assert.equal(buildFreshnessFact(undefined), undefined);
});

const { buildPresearchQuery, shouldPreSearch } = await import("../src/agent/freshness-signal.js");

test("前置检索查询词瘦身：去对话前缀、压空白、截搜索友好长度", () => {
  assert.equal(buildPresearchQuery("帮我看看现在茅台股价多少啊"), "现在茅台股价多少");
  assert.equal(buildPresearchQuery("我想知道今天有什么大新闻"), "今天有什么大新闻");
  // 语义不重写：主体信息保持原样
  assert.equal(buildPresearchQuery("湖人今天的比分"), "湖人今天的比分");
  // 超长截断到 60 字
  const long = buildPresearchQuery("帮我查一下" + "很长的搜索词".repeat(20));
  assert.ok((long?.length ?? 0) <= 60);
  assert.equal(buildPresearchQuery("   "), undefined);
});

test("前置检索触发：时效命中才触发，禁网/时间问句/env 关闭一律不触发", () => {
  const original = process.env.AGENT_PRESEARCH;
  try {
    delete process.env.AGENT_PRESEARCH;
    // 命中：时效话题轮触发（ChatGPT 阶段一路线）
    assert.equal(shouldPreSearch("今天有什么大新闻"), true);
    assert.equal(shouldPreSearch("茅台股价现在多少"), true);
    // 不命中：闲聊/纯创作不预检索（主流实测触发率 15-30%，有界）
    assert.equal(shouldPreSearch("帮我写一首诗"), false);
    // 硬排除：显式禁网轮 > 一切（2026-09-23 用户指令优先）
    assert.equal(shouldPreSearch("今天有什么大新闻", { webSearchForbidden: true }), false);
    // 硬排除：时间问句走本地时钟，绝不入搜索引擎（2026-10-11 快照事故）
    assert.equal(shouldPreSearch("现在几点了"), false);
    // 回滚开关
    process.env.AGENT_PRESEARCH = "off";
    assert.equal(shouldPreSearch("今天有什么大新闻"), false);
  } finally {
    if (original === undefined) delete process.env.AGENT_PRESEARCH;
    else process.env.AGENT_PRESEARCH = original;
  }
});
