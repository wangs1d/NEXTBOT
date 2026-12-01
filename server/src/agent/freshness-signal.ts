/**
 * 时效话题的确定性感知信号（2026-12-02）。
 *
 * 根因定位（为什么"时效话题必须先检索"的 prompt 约束没用）：
 *   模型对"我这条知识是否过期"没有可靠的自我感知——它对"我知道这个"过度自信，
 *   靠措辞约束改变不了能力边界。而「分类这句话是不是时效话题」恰恰是**可以确定性
 *   做对的事**（词表命中即事实），把它从模型肩上拿走，模型保留的只剩决策权。
 *
 * 设计口径（与 calendar 交付信号同源）：
 *   - 服务端只做**检测**并注入一行事实（"原句命中时效词：新闻、比分"），
 *     不做 tool_choice 强制、不做出口对账（那是 2026-10-22 / 2026-11-08 明确
 *     删除的机制，不回潮）；查不查由 Agent 判断。
 *   - 走【当前时间】同一动态块：本来就每轮变，不额外伤前缀缓存。
 *   - 词表只收**承载时效语义的话题词**（新闻/比分/股价/上映/版本…），
 *     不收"今天/现在"这类裸时间词——闲聊（「今天好累」）不该每轮都冒信号，
 *     信号常驻等于没有信号。
 */

type FreshnessCategory = { topic: string; words: RegExp };

const FRESHNESS_CATEGORIES: ReadonlyArray<FreshnessCategory> = [
  { topic: "新闻资讯", words: /新闻|热点|热搜|快讯|头条|公告|声明/ },
  { topic: "赛事比分", words: /比分|赛果|联赛|季后赛|决赛|杯赛|进球|胜负/ },
  { topic: "金融行情", words: /股价|基金|汇率|金价|油价|币价|大盘|行情|收盘/ },
  { topic: "影视文娱", words: /上映|票房|排片|首播|更新到第|新剧|新歌|专辑/ },
  { topic: "软件版本", words: /版本更新|新版本|系统更新|补丁|支持.*了吗|发布了吗|上线了吗|更新了吗|出了没有/ },
  { topic: "商品价格", words: /多少钱|现在卖|降价|涨价|优惠活动|首发价/ },
  { topic: "人物近况", words: /近况|最新消息|最近怎么样|还在|出什么事了/ },
];

/** 通用时效修饰词：单独出现不触发，与话题词同句才强化。 */
const FRESHNESS_MODIFIERS_RE = /(最新|最近|现在|目前|实时|今天|刚出|刚发布)/;

export function detectFreshnessTopics(text: string | undefined): string[] {
  if (!text) return [];
  const hasModifier = FRESHNESS_MODIFIERS_RE.test(text);
  const topics = FRESHNESS_CATEGORIES.filter((category) => category.words.test(text)).map(
    (category) => category.topic,
  );
  // 裸修饰词不单独成信号（闲聊里太常见）；但「最新的 X」结构（修饰词紧跟在
  // 别的名词后）本身就是典型时效问句——「最新消息」「最新版本」已由话题词覆盖，
  // 这里兜「最新 iPhone」「最新赛况」这类话题词没枚举到的组合。
  if (topics.length === 0 && hasModifier && /(最新|刚出|刚发布)[^\s，。？?!]{2,12}/.test(text)) {
    topics.push("时效性话题");
  }
  return topics;
}

/**
 * 时效事实行（并入【当前时间】动态块）。无命中返回 undefined。
 * 只陈述事实与决策空间，不下指令——查不查由 Agent 判断。
 */
export function buildFreshnessFact(text: string | undefined): string | undefined {
  const topics = detectFreshnessTopics(text);
  if (topics.length === 0) return undefined;
  return `用户原句命中时效话题：${topics.join("、")}。这类话题的事实可能晚于你的训练数据；是否检索核验由你判断。`;
}

/**
 * 前置检索查询词的确定性瘦身（ChatGPT 流水线"阶段二：查询改写"的轻量版）。
 *
 * 用户原句是对话体（「帮我看看现在茅台股价多少啊」），直接当搜索词会带进客套与
 * 口语尾巴。这里只做无损收敛——不重写语义（重写需要 LLM，属于后续"查询改写"
 * 的深化项）：去掉对话引导前缀、压空白、按搜索友好长度截断。
 * 语义改写（同义词扩展、拆多查询）留给搜索引擎自己的相关性排序与"最新"变体双查。
 */
export function buildPresearchQuery(text: string | undefined): string | undefined {
  if (!text) return undefined;
  // 对话引导前缀可能叠层（「帮我」「我想」「知道」连用），反复剥离到稳定为止。
  const LEADING_FILLER_RE =
    /^(?:你好[呀啊吧]?[，,]?|麻烦你?|帮忙|帮我|请(?:你|帮我)?|我想|请问|帮我看看|帮我看|帮我查|我想知道|我想看看|我想查|知道|告诉我|说一下|看看|查一下|查询一下|查查)+[，,]?/;
  let query = text.replace(/\s+/g, " ").trim();
  for (let i = 0; i < 3; i += 1) {
    const stripped = query.replace(LEADING_FILLER_RE, "").trim();
    if (stripped === query) break;
    query = stripped;
  }
  query = query
    .replace(/(?:呗|啊|呀|哈|啦|谢谢|thanks)[!！。.？?]*\s*$/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!query) return undefined;
  // 搜索引擎对超长 query 的相关性会退化；60 字足够容纳"主体+特征+限定词"。
  return query.length <= 60 ? query : query.slice(0, 60).trim();
}

/**
 * 前置检索触发判定（2026-12-02 复活 2026-09-13 扣子式管道，触发器换血）。
 *
 * 触发条件全部是确定性事实：分类器命中时效话题、本轮未禁网、不是时间问句
 * （时间是本地时钟的管辖范围，绝不入搜索引擎——2026-10-11 快照事故的教训）。
 * `AGENT_PRESEARCH=off` 可整体回滚到"模型自决"。
 */
export function shouldPreSearch(
  text: string | undefined,
  opts: { webSearchForbidden?: boolean; directClockQuestion?: boolean } = {},
): boolean {
  if (process.env.AGENT_PRESEARCH?.trim().toLowerCase() === "off") return false;
  if (opts.webSearchForbidden || opts.directClockQuestion) return false;
  return detectFreshnessTopics(text).length > 0;
}
