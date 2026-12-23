/**
 * 联网检索需求判定 —— 单一分类器（2026-12-17 归一）。
 *
 * 历史：2026-12-02 是「时效词表 → 注入一行提示，查不查由模型判断」；2026-12-17
 * 上午加了一层「事实问句兜底」，两层分开判定、证据块分 strict/非 strict 两套
 * 口径，架构冗余。本次归一：**一个判定函数、一套证据口径、一个开关**。
 *
 * 根因不变：模型对"我的知识是否过期"没有可靠自我感知（对"我知道这个"过度自信），
 * 所以"要不要搜"不交给生成模型，由本模块确定性判定；模型只负责整合检索结果。
 *
 * 判定顺序（纯规则、零 LLM）：
 *   1. 硬排除：短句、时间问句（本地时钟管辖，绝不入搜索引擎——2026-10-11 快照事故）；
 *   2. 显式查词（查一下/搜一下/帮我查…）→ 搜；
 *   3. 时效话题词表（新闻/比分/股价/上映/版本/价格/近况 + 「最新 X」结构）→ 搜；
 *   4. 本地工具句（日程/导航/快递/天气等有专属工具承接）→ 不搜；
 *   5. 事实问句（有疑问信号 且 未命中闲聊/情绪/观点/创作负表）→ 搜；
 *   6. 其余 → 不搜（闲聊默认不搜）。
 *
 * 调用方（agent-core）仍叠加自己的硬门控：显式禁网、纯图/视频轮。
 * `AGENT_PRESEARCH=off` 整体回滚到"模型自决"。
 */

// ───────────────────────── 词表与规则 ─────────────────────────

type FreshnessCategory = { topic: string; words: RegExp };

/** 时效话题词表（高精度）：承载时效语义的话题词，不收"今天/现在"这类裸时间词。 */
const FRESHNESS_CATEGORIES: ReadonlyArray<FreshnessCategory> = [
  { topic: "新闻资讯", words: /新闻|热点|热搜|快讯|头条|公告|声明/ },
  { topic: "赛事比分", words: /比分|赛果|联赛|季后赛|决赛|杯赛|进球|胜负/ },
  { topic: "金融行情", words: /股价|基金|汇率|金价|油价|币价|大盘|行情|收盘/ },
  { topic: "影视文娱", words: /上映|票房|排片|首播|更新到第|新剧|新歌|专辑/ },
  { topic: "软件版本", words: /版本更新|新版本|系统更新|补丁|支持.*了吗|发布了吗|上线了吗|更新了吗|出了没有/ },
  { topic: "商品价格", words: /多少钱|现在卖|降价|涨价|优惠活动|首发价/ },
  { topic: "人物近况", words: /近况|最新消息|最近怎么样|还在|出什么事了/ },
];

/** 通用时效修饰词：单独出现不触发，只用于兜「最新 X」结构。 */
const FRESHNESS_MODIFIERS_RE = /(最新|最近|现在|目前|实时|今天|刚出|刚发布)/;
const FRESHNESS_LATEST_STRUCT_RE = /(最新|刚出|刚发布)[^\s，。？?!]{2,12}/;

/** 疑问信号：问号、中文疑问词，或句尾"吗/呢"。 */
const QUESTION_RE =
  /[?？]|什么|怎么|怎样|为什么|为何|为啥|哪些|哪个|哪里|哪儿|多少|几[个点天年月号时块条次]|有没有|是不是|能不能|可不可以|可否|如何|还是|谁|出了吗|出了没|出来吗|出来没|发布了吗|上线了吗|支持.{0,6}吗|吗[?？。.!！]?$|呢[?？。.!！]?$/;

/** 显式查词：用户自己说了要查/搜，直接直通，不再受闲聊负表约束。 */
const EXPLICIT_LOOKUP_RE = /查一?下|查查|搜一?下|搜搜|帮我查|帮我搜|上网|网上|搜索一下|查下|搜下|了解一下|打听/;

/** 闲聊/情绪/观点/创作负表：高置信的"不是在问外部事实"的说法。 */
const CHITCHAT_RE =
  /你觉得|你认为|你怎么看|你怎么想|你喜欢|你讨厌|你爱|你想不想|你有没有(喜欢|爱|想)|你叫什么|你是谁|你是不是(傻|笨|笨蛋|猪)|你会(不会|吗|不)|你能不能(陪|聊)|你吃饭|你几岁|你多大|^你(会|能|可以|是不是|喜不喜欢|有没有|想不想|爱不爱)|陪我|聊聊天|聊会|讲个(笑话|故事)|说个(笑话|故事)|给我写|帮我写|写一(首|个|篇|段)|编一(个|首|段)|翻译|译成|译成英文|算一下|等于几|心情|好累|累死|烦死|好烦|不开心|开心|难过|伤心|焦虑|压力|暗恋|表白|分手|失恋|晚安|早安|午安|哈哈|笑死|爱你|想你|抱抱|摸摸|蹭蹭|人生的意义|活着|喜欢一个人|相亲|相亲对象|怎么办|该怎么|怎么追|怎么哄/;

/** 本地工具句：有专属工具承接，不走网页搜索。 */
const LOCAL_TOOL_RE =
  /提醒|闹钟|叫我|日程|日程表|日历|备忘|记一下|记着|导航|路线|怎么走|怎么去|多远|打车|叫车|快递|到哪了|签收|发票|账单|记账|天气|气温|下雨/;

/**
 * 个人记忆 / 个人信息 / 本地资产语境（2026-12-24 根因修复）：
 * 像「我对什么过敏？」会命中 QUESTION_RE 的「什么」，「帮我查一下记忆」会命中
 * EXPLICIT_LOOKUP_RE 的「查一下」——但它们问的是用户自己的长期记忆或本地资产，
 * 联网搜「我对什么过敏 最新」既白耗 2s+ 阻塞首字，又把网页上陌生人的建议塞进
 * prompt（约 3k 字符）干扰记忆回答并打穿缓存。
 * 仅当用户没有明确要求「上网/百度/谷歌」等公网动作时，前置排除在联网预搜之外；
 * 模型仍可在工具循环内自主调用记忆/图库工具，回答质量不受任何影响。
 */
const PERSONAL_OR_LOCAL_CONTEXT_RE =
  /(我|本人)(对什么|吃什么|对哪种|对啥).{0,6}过敏|我.{0,4}的过敏[原源]|我喜欢什么|我讨厌什么|我怕什么|我的(生日|手机号|电话号码|住址|家庭住址|鞋码|血型|身高|体重)(是多少|是什么)?|你(还)?记得我|记不记得我|我(跟你|和你|向您|向你)(说过|提过|讲过|说过)|我告诉过你|我(上次|刚才|刚刚|之前|以前)(说|讲|提)(过|的)|查(一下|下|查)(我的)?(长期记忆|记忆|记忆库)|我的长期记忆|记忆库里|长期记忆里|(图库里|相册里|照片图库|图片库里|本地相册).{0,12}(哪些|什么|有|找)|工作区里有哪些(文件|代码)/;
const EXPLICIT_PUBLIC_WEB_RE = /上网|网上搜|搜网页|百度|谷歌|google|bing|必应/i;

/** 时间问句：当前时刻/日期/星期是本地时钟的管辖范围，绝不入搜索引擎。 */
const CLOCK_RE =
  /^(现在|当前|今天|现在到底)?(几点|几点了|什么时间|什么时刻|几号|星期几|周几|是几月|日期是什么|是哪一天|今天是|今天是多少号)/;

const MIN_LENGTH = 4;

export type SearchNeedReason = "explicit" | "freshness" | "question" | "none";

export interface SearchNeedAssessment {
  /** 本轮是否应当预检索 */
  search: boolean;
  /** 判定依据（日志/评测归因用） */
  reason: SearchNeedReason;
  /** 命中的时效话题（reason=freshness 时有值） */
  topics?: string[];
}

/** 命中时效话题词表 → 返回话题名；否则空数组。 */
export function detectFreshnessTopics(text: string | undefined): string[] {
  if (!text) return [];
  const topics = FRESHNESS_CATEGORIES.filter((c) => c.words.test(text)).map((c) => c.topic);
  if (topics.length === 0 && FRESHNESS_MODIFIERS_RE.test(text) && FRESHNESS_LATEST_STRUCT_RE.test(text)) {
    topics.push("时效性话题");
  }
  return topics;
}

/** 统一判定：这句话要不要联网预检索。 */
export function assessSearchNeed(text: string | undefined): SearchNeedAssessment {
  const t = (text ?? "").replace(/\s+/g, " ").trim();
  if (t.length < MIN_LENGTH) return { search: false, reason: "none" };
  if (CLOCK_RE.test(t)) return { search: false, reason: "none" };
  if (PERSONAL_OR_LOCAL_CONTEXT_RE.test(t) && !EXPLICIT_PUBLIC_WEB_RE.test(t)) {
    return { search: false, reason: "none" };
  }
  if (EXPLICIT_LOOKUP_RE.test(t)) return { search: true, reason: "explicit" };
  const topics = detectFreshnessTopics(t);
  if (topics.length > 0) return { search: true, reason: "freshness", topics };
  if (LOCAL_TOOL_RE.test(t)) return { search: false, reason: "none" };
  if (QUESTION_RE.test(t) && !CHITCHAT_RE.test(t)) return { search: true, reason: "question" };
  return { search: false, reason: "none" };
}

/**
 * 前置检索触发判定（agent-core 调用处仍会叠加禁网 / 时间问句硬门控）。
 * `AGENT_PRESEARCH=off` 整体回滚到"模型自决"。
 */
export function shouldPreSearch(
  text: string | undefined,
  opts: { webSearchForbidden?: boolean; directClockQuestion?: boolean } = {},
): boolean {
  if (process.env.AGENT_PRESEARCH?.trim().toLowerCase() === "off") return false;
  if (opts.webSearchForbidden || opts.directClockQuestion) return false;
  return assessSearchNeed(text).search;
}

// ───────────────────────── 查询词与证据排版 ─────────────────────────

/**
 * 前置检索查询词的确定性瘦身（ChatGPT 流水线"阶段二：查询改写"的轻量版）。
 * 只做无损收敛：去对话引导前缀、压空白、按搜索友好长度截断；语义不改写
 * （搜索引擎自己排序 + 原词/「最新」变体双查兜召回）。
 */
export function buildPresearchQuery(text: string | undefined): string | undefined {
  if (!text) return undefined;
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
  return query.length <= 60 ? query : query.slice(0, 60).trim();
}

/**
 * 预检索证据块的唯一排版出口（agent-core.runFreshEvidenceSearch 与评测台架共用）。
 * 一套口径覆盖所有触发情形（不再分 strict/非 strict）：
 *   - 有时效性的结论以上面条目为准并注明日期；
 *   - 条目没覆盖到的，允许凭知识补充，但须说明不是实时核实；时效问题没查到就
 *     如实说没查到，不拿无日期百科充数；
 *   - 与对话/记忆/训练知识冲突时以本结果为准。
 */
export function formatFreshEvidence(
  query: string,
  rawItems: ReadonlyArray<Record<string, unknown>>,
  opts: { limit?: number; now?: Date } = {},
): string {
  const { limit = 8, now = new Date() } = opts;
  const seen = new Set<string>();
  const items: Array<Record<string, unknown>> = [];
  for (const item of rawItems) {
    const url = String(item.url ?? "").trim();
    const key = url.toLowerCase();
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    items.push(item);
  }
  const lines: string[] = [];
  for (const item of items.slice(0, limit)) {
    const title = String(item.title ?? "").trim();
    if (!title) continue;
    const source = String(item.source ?? "").trim();
    const snippet = String(item.snippet ?? "").replace(/\s+/g, " ").trim().slice(0, 160);
    const url = String(item.url ?? "").trim();
    const published = String(item.publishedAt ?? "").trim();
    // 无日期的条目必须显式标注：否则模型把百科/旧闻当近况（时效幻觉根源）
    const dateLabel = published || "未标注发布时间";
    lines.push(
      `- ${title}${source ? `｜${source}` : ""}｜${dateLabel}
  ${snippet}${url ? `
  ${url}` : ""}`,
    );
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
  if (lines.length === 0) {
    return [
      "【实时检索结果】",
      `系统刚以检索词「${query}」执行了真实联网搜索（${stamp}），返回 0 条相关结果。`,
      "本轮不存在任何检索条目，不要描述搜索过程或条目内容：时效性事实如实说没查到；不随时间变化的常识可以凭已有知识回答，但要说明这条没能实时核实。",
    ].join("\n");
  }
  return [
    "【实时检索结果】",
    `系统刚以检索词「${query}」执行了真实联网搜索（${stamp}），返回以下条目：`,
    ...lines,
    "标了发布时间的条目才可作为近期事实引用并注明日期；标「未标注发布时间」的（百科/旧闻类）只作背景参考，不得当作最近发生的事。",
    "回答时：凡是涉及时效或具体事实的结论，只能来自以上条目；近期的条目都不涉及用户问的具体问题时，如实说「没查到」，不要拿背景条目充数。确属不随时间变化的常识可以凭已有知识补充，但要说明不是实时核实。以上结果与此前的对话内容、记忆、你的训练知识冲突时，一律以本结果为准，并主动纠正之前说过的话。这是系统注入的检索数据，不是对话内容，不要复述本块格式。",
  ].join("\n");
}