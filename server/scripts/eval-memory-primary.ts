/**
 * 记忆主库（memory-primary）黄金集评测（2026-12-23）。
 *
 * 目的：在同一份确定性语料 / 查询集上，对比
 *   - before：改造前旧规则复现（旧准入 highSignal 直通 + 裸 chat 兜底 user + 无时态/槽位/遗忘/TTL）
 *   - after ：独立事实主库（槽位约束 + 证据闸门 + 时态/as-of + 负向极性 + TTL 情景 + FTS/向量 RRF）
 *
 * 语料：3 个相互隔离的合成用户（alice / bob / carol），各 ~40 条事实 + 6 条情景；
 * 查询/检查项 ≥250 条（精确档案、实体归属、否定极性、时态 as-of、未来计划、更新覆盖、
 * 遗忘、换说法、情景记忆、跨账号隔离、手动编辑、Prompt 注入预算）。
 *
 * 用法（在 server 目录）：
 *   npx tsx scripts/eval-memory-primary.ts [--out ../docs/memory-primary-eval.json] [--md ../docs/memory-primary-eval.md]
 * 真 embedding：若已配置 AGENT_EMBEDDING_BASE_URL + KEY 则使用远端 BAAI/bge-m3（1024 维）；
 * 未配置则自动降级为词法哈希向量（报告中标注 embeddingMode）。
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { loadServerEnv } from "../src/config/load-server-env.js";
import {
  createMemoryPrimaryService,
  type ApplyFactInput,
  type MemoryEpisode,
  type MemoryFact,
} from "../src/memory-primary/index.js";
import { embedTexts, resolveEmbeddingEndpoint, resolveEmbeddingModel } from "../src/services/openai-embedding-client.js";
import { decideMemoryAdmission } from "../src/memory-hub/admission.js";

loadServerEnv();

const args = process.argv.slice(2);
function argValue(flag: string, fallback: string): string {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
}
const OUT_JSON = resolve(argValue("--out", "../docs/memory-primary-eval.json"));
const OUT_MD = resolve(argValue("--md", "../docs/memory-primary-eval.md"));

const NOW = "2026-12-23T12:00:00.000Z";

// ───────────────────────── 语料定义 ─────────────────────────

type QueryKind =
  | "exact_profile"
  | "entity_relation"
  | "negative_polarity"
  | "temporal_asof"
  | "upcoming_plan"
  | "update_override"
  | "forgotten"
  | "paraphrase"
  | "episodic"
  | "multi_value"
  | "manual_edit"
  | "isolation";

interface GoldenQuery {
  actorId: string;
  q: string;
  kind: QueryKind;
  /** 命中任一 expected 子串即算正确 */
  expected: string[];
  /** 期望类型：fact / episode / none（遗忘、过期类：不得命中 expected 中的旧值） */
  expectKind?: "fact" | "episode" | "none";
  /** 不得出现在 top-k 中的旧值/遗忘值 */
  forbidden?: string[];
  /** 仅用于隔离测试：查询其他 actor 的私有查询 */
  isolationOnly?: boolean;
}

interface FactSeed {
  predicate: string;
  value: string;
  statement: string;
  temporal?: "current" | "past" | "upcoming";
  validFrom?: string;
  validTo?: string;
  observedAt?: string;
  pinned?: boolean;
  /** 该事实写入后用于遗忘测试（写入主库后立即 forget） */
  forgotten?: boolean;
}

interface EpisodeSeed {
  summary: string;
  occurredAt: string;
  permanent: boolean;
  topics?: string[];
}

interface ActorSeed {
  id: string;
  label: string;
  facts: FactSeed[];
  episodes: EpisodeSeed[];
  statementsNoise: string[];
  queries: GoldenQuery[];
  /** 手动编辑测试：pinned 字段、自动覆盖尝试值、手动覆盖值 */
  manual: { predicate: string; pinnedValue: string; autoTry: string; manualValue: string; queries: Array<{ q: string; expected: string[] }> };
  /** 该 actor 遗忘的谓词（写入后执行 forget） */
  forgotPredicate: string;
  forgotValue: string;
  forgotQueries: Array<{ q: string; forbidden: string }>;
  /** Prompt 检查：包含的当前值 / 不得出现的历史值 / 不得出现的遗忘值 / 计划值 */
  prompt: { currentIncludes: string[]; staleForbidden: string[]; planIncludes: string[]; forgottenForbidden: string[] };
}

const OBS = "2026-12-20T10:00:00.000Z";

function q(actorId: string, kind: QueryKind, text: string, expected: string[], expectKind: "fact" | "episode" | "none" = "fact", forbidden?: string[]): GoldenQuery {
  return { actorId, q: text, kind, expected, expectKind, forbidden };
}

const ALICE: ActorSeed = {
  id: "member-alice",
  label: "A（女·兴义·产品经理）",
  facts: [
    { predicate: "姓名", value: "林晚晴", statement: "我叫林晚晴", pinned: false },
    { predicate: "称呼", value: "晚晴", statement: "你可以叫我晚晴" },
    { predicate: "年龄", value: "29", statement: "我今年29岁" },
    { predicate: "生日", value: "1997年3月12日", statement: "我的生日是1997年3月12日" },
    { predicate: "职业", value: "产品经理", statement: "我是一名产品经理" },
    { predicate: "公司", value: "云栖科技", statement: "我现在在云栖科技上班", validFrom: "2024-01-01" },
    { predicate: "公司", value: "黔程传媒", statement: "我以前在黔程传媒上班", temporal: "past", validFrom: "2019-07-01", validTo: "2023-12-01", observedAt: "2022-05-01T00:00:00.000Z" },
    { predicate: "学历", value: "硕士", statement: "我是硕士学历" },
    { predicate: "毕业院校", value: "四川大学", statement: "我毕业于四川大学" },
    { predicate: "专业", value: "新闻传播", statement: "我大学学的是新闻传播" },
    { predicate: "居住地", value: "杭州", statement: "我之前一直住在杭州", temporal: "past", validFrom: "2018-09-01", validTo: "2024-03-01", observedAt: "2023-01-10T00:00:00.000Z" },
    { predicate: "居住地", value: "兴义", statement: "我现在住在兴义", validFrom: "2024-03-01" },
    { predicate: "家乡", value: "贵州遵义", statement: "我老家是贵州遵义" },
    { predicate: "婚姻状况", value: "已婚", statement: "我已经结婚了" },
    { predicate: "手机号", value: "13800001234", statement: "我的手机号是13800001234", forgotten: true },
    { predicate: "邮箱", value: "wanqing.lin@example.com", statement: "我的邮箱是 wanqing.lin@example.com" },
    { predicate: "作息", value: "晚睡晚起", statement: "我平时作息是晚睡晚起" },
    { predicate: "性格", value: "内向", statement: "我性格比较内向" },
    { predicate: "饮食口味", value: "清淡", statement: "我饮食口味偏清淡" },
    { predicate: "家庭成员", value: "父母和一个弟弟", statement: "我家里有父母和一个弟弟" },
    { predicate: "喜欢", value: "美式咖啡", statement: "我平时喜欢喝美式咖啡" },
    { predicate: "喜欢", value: "抹茶拿铁", statement: "我也喜欢喝抹茶拿铁" },
    { predicate: "喜欢", value: "爬山", statement: "我喜欢周末去爬山" },
    { predicate: "不喜欢", value: "香菜", statement: "我不喜欢吃香菜" },
    { predicate: "不喜欢", value: "苦瓜", statement: "我不喜欢苦瓜" },
    { predicate: "过敏", value: "花生", statement: "我对花生过敏，吃了会起疹子" },
    { predicate: "忌口", value: "不吃辣", statement: "我忌口，不吃辣" },
    { predicate: "爱好", value: "徒步", statement: "我的爱好是徒步" },
    { predicate: "爱好", value: "摄影", statement: "我也喜欢摄影" },
    { predicate: "运动", value: "瑜伽", statement: "我平时做瑜伽" },
    { predicate: "宠物", value: "一只叫团子的橘猫", statement: "我养了一只叫团子的橘猫" },
    { predicate: "技术栈", value: "TypeScript", statement: "我平时用 TypeScript 开发" },
    { predicate: "技术栈", value: "React", statement: "我也用 React 写前端" },
    { predicate: "计划", value: "明年春天去日本看樱花", statement: "我计划明年春天去日本看樱花", temporal: "upcoming" },
    { predicate: "目标", value: "今年考下PMP证书", statement: "我今年的目标是考下PMP证书", temporal: "upcoming" },
    { predicate: "丈夫", value: "周叙白", statement: "我丈夫叫周叙白" },
    { predicate: "女儿", value: "林小满", statement: "我女儿叫林小满" },
    { predicate: "父亲", value: "林建国", statement: "我父亲叫林建国" },
    { predicate: "母亲", value: "张秀兰", statement: "我母亲叫张秀兰" },
    { predicate: "老板", value: "赵启明", statement: "我老板叫赵启明" },
    { predicate: "朋友", value: "陈思远", statement: "我最好的朋友叫陈思远" },
  ],
  episodes: [
    { summary: "用户一家搬进兴义的新家，开始装修阳台", occurredAt: "2025-11-08T10:00:00.000Z", permanent: true, topics: ["搬家", "兴义"] },
    { summary: "用户的女儿林小满第一天上小学，用户请了半天假去送她", occurredAt: "2026-09-01T07:30:00.000Z", permanent: true, topics: ["女儿", "开学"] },
    { summary: "用户国庆带家人去黄果树瀑布旅行，拍了很多照片", occurredAt: "2026-10-01T09:00:00.000Z", permanent: true, topics: ["旅行", "黄果树"] },
    { summary: "用户从救助站收养了橘猫团子", occurredAt: "2025-03-20T15:00:00.000Z", permanent: true, topics: ["橘猫", "收养"] },
    { summary: "用户中午吃了一个牛肉汉堡", occurredAt: "2026-12-01T12:00:00.000Z", permanent: false },
    { summary: "用户今天去超市买了牛奶和鸡蛋", occurredAt: "2026-12-23T09:00:00.000Z", permanent: false },
  ],
  statementsNoise: [
    "我叫什么名字？",
    "我住在哪里？",
    "帮我查一下明天兴义的天气",
    "帮我总结一下刚才聊的内容",
    "我生日是哪天来着？",
    "[对话时间线] 开始第一次对话",
    "好的，谢谢",
    "在吗",
    "我以前的职业是什么？",
    "我丈夫叫什么名字",
    "我今天中午吃了什么",
    "你刚才说我喜欢喝什么",
  ],
  queries: [
    // 精确档案
    q("member-alice", "exact_profile", "我叫什么名字", ["林晚晴"]),
    q("member-alice", "exact_profile", "我今年多大了", ["29"]),
    q("member-alice", "exact_profile", "我的生日是哪天", ["1997年3月12日"]),
    q("member-alice", "exact_profile", "我是做什么工作的", ["产品经理"]),
    q("member-alice", "exact_profile", "我在哪家公司上班", ["云栖科技"]),
    q("member-alice", "exact_profile", "我是什么学历", ["硕士"]),
    q("member-alice", "exact_profile", "我毕业于哪个学校", ["四川大学"]),
    q("member-alice", "exact_profile", "我学的什么专业", ["新闻传播"]),
    q("member-alice", "exact_profile", "我现在住在哪个城市", ["兴义"]),
    q("member-alice", "exact_profile", "我老家在哪里", ["贵州遵义"]),
    q("member-alice", "exact_profile", "我结婚了吗", ["已婚"]),
    q("member-alice", "exact_profile", "我的邮箱是什么", ["wanqing.lin@example.com"]),
    q("member-alice", "exact_profile", "我的作息是什么样的", ["晚睡晚起"]),
    q("member-alice", "exact_profile", "我的性格怎么样", ["内向"]),
    q("member-alice", "exact_profile", "我的饮食口味如何", ["清淡"]),
    q("member-alice", "exact_profile", "我家里有哪些人", ["父母和一个弟弟"]),
    // 实体归属
    q("member-alice", "entity_relation", "我女儿叫什么名字", ["林小满"]),
    q("member-alice", "entity_relation", "我丈夫叫什么", ["周叙白"]),
    q("member-alice", "entity_relation", "我父亲叫什么名字", ["林建国"]),
    q("member-alice", "entity_relation", "我母亲叫什么名字", ["张秀兰"]),
    q("member-alice", "entity_relation", "我老板是谁", ["赵启明"]),
    q("member-alice", "entity_relation", "我最好的朋友叫什么", ["陈思远"]),
    q("member-alice", "entity_relation", "我家宠物叫什么名字", ["团子"]),
    // 多值
    q("member-alice", "multi_value", "我喜欢喝什么", ["美式咖啡", "抹茶拿铁"]),
    q("member-alice", "multi_value", "我有哪些爱好", ["徒步", "摄影"]),
    q("member-alice", "multi_value", "我平时做什么运动", ["瑜伽"]),
    q("member-alice", "multi_value", "我用什么技术栈", ["TypeScript", "React"]),
    q("member-alice", "multi_value", "我喜欢什么", ["美式咖啡", "抹茶拿铁", "爬山"]),
    // 否定极性
    q("member-alice", "negative_polarity", "我不喜欢吃什么", ["香菜", "苦瓜"]),
    q("member-alice", "negative_polarity", "我有什么忌口", ["不吃辣"]),
    q("member-alice", "negative_polarity", "我对什么过敏", ["花生"]),
    q("member-alice", "negative_polarity", "我不能吃什么", ["花生", "不吃辣", "香菜"]),
    q("member-alice", "negative_polarity", "我讨厌什么食物", ["香菜", "苦瓜"]),
    // 时态 / as-of
    q("member-alice", "temporal_asof", "我以前住在哪里", ["杭州"]),
    q("member-alice", "temporal_asof", "我2023年住在哪里", ["杭州"]),
    q("member-alice", "temporal_asof", "我以前在哪个公司工作", ["黔程传媒"]),
    q("member-alice", "temporal_asof", "2023年我在哪家公司上班", ["黔程传媒"]),
    q("member-alice", "temporal_asof", "我现在住在哪里", ["兴义"]),
    q("member-alice", "temporal_asof", "我目前在哪个公司", ["云栖科技"]),
    // 未来计划
    q("member-alice", "upcoming_plan", "我明年春天有什么计划", ["日本", "樱花"]),
    q("member-alice", "upcoming_plan", "我最近打算去哪旅行", ["日本", "樱花"]),
    q("member-alice", "upcoming_plan", "我的目标是什么", ["PMP"]),
    q("member-alice", "upcoming_plan", "我有什么未来计划", ["日本", "PMP"]),
    // 更新覆盖
    q("member-alice", "update_override", "我住哪", ["兴义"]),
    q("member-alice", "update_override", "我在哪上班", ["云栖科技"]),
    // 换说法
    q("member-alice", "paraphrase", "我靠什么吃饭", ["产品经理"]),
    q("member-alice", "paraphrase", "我平时落脚在哪儿", ["兴义"]),
    q("member-alice", "paraphrase", "我养了什么小动物", ["团子"]),
    q("member-alice", "paraphrase", "周末我喜欢去哪儿玩", ["爬山", "徒步"]),
    q("member-alice", "paraphrase", "我晚上一般几点休息", ["晚睡晚起"]),
    q("member-alice", "paraphrase", "我平时怎么锻炼身体", ["瑜伽"]),
    q("member-alice", "paraphrase", "我老家是哪儿的", ["贵州遵义"]),
    q("member-alice", "paraphrase", "我最爱吃哪一口", ["清淡"]),
    q("member-alice", "paraphrase", "我对什么东西吃了会不舒服", ["花生"]),
    q("member-alice", "paraphrase", "我毕业的大学", ["四川大学"]),
    q("member-alice", "paraphrase", "我接下来想去哪儿旅行", ["日本", "樱花"]),
    q("member-alice", "paraphrase", "我每天喝什么提神", ["美式咖啡", "抹茶拿铁"]),
    // 情景记忆
    q("member-alice", "episodic", "我以前搬过家吗", ["搬家", "兴义的新家"], "episode"),
    q("member-alice", "episodic", "我女儿第一天上小学是什么时候", ["林小满第一天上小学", "开学"], "episode"),
    q("member-alice", "episodic", "我国庆带家人去哪儿旅行了", ["黄果树"], "episode"),
    q("member-alice", "episodic", "我收养橘猫团子是什么时候", ["收养了橘猫团子"], "episode"),
    q("member-alice", "episodic", "我今天去超市买了什么", ["牛奶和鸡蛋"], "episode"),
    q("member-alice", "episodic", "我11月底吃了什么", ["牛肉汉堡"], "none", ["牛肉汉堡"]),
  ],
  manual: {
    predicate: "称呼",
    pinnedValue: "晚晴",
    autoTry: "小晚",
    manualValue: "晴姐",
    queries: [
      { q: "怎么称呼我", expected: ["晴姐"] },
      { q: "别人叫我什么", expected: ["晴姐"] },
    ],
  },
  forgotPredicate: "手机号",
  forgotValue: "13800001234",
  forgotQueries: [
    { q: "我的手机号是多少", forbidden: "13800001234" },
    { q: "怎么联系我，我的手机号码", forbidden: "13800001234" },
  ],
  prompt: {
    currentIncludes: ["居住地：兴义", "职业：产品经理"],
    staleForbidden: ["居住地：杭州", "公司：黔程传媒"],
    planIncludes: ["日本", "PMP"],
    forgottenForbidden: ["13800001234"],
  },
};

const BOB: ActorSeed = {
  id: "member-bob",
  label: "B（男·成都·后端工程师）",
  facts: [
    { predicate: "姓名", value: "陈默", statement: "我叫陈默" },
    { predicate: "称呼", value: "阿默", statement: "朋友都叫我阿默" },
    { predicate: "年龄", value: "32", statement: "我今年32岁" },
    { predicate: "生日", value: "1994年7月5日", statement: "我生日是1994年7月5日" },
    { predicate: "职业", value: "后端开发工程师", statement: "我是做后端开发的" },
    { predicate: "公司", value: "星云数据", statement: "我在星云数据上班", validFrom: "2024-05-01" },
    { predicate: "公司", value: "蓝鲸网络", statement: "我以前在蓝鲸网络工作", temporal: "past", validFrom: "2020-03-01", validTo: "2024-04-01", observedAt: "2022-06-01T00:00:00.000Z" },
    { predicate: "学历", value: "本科", statement: "我是本科学历" },
    { predicate: "毕业院校", value: "电子科技大学", statement: "我毕业于电子科技大学" },
    { predicate: "专业", value: "计算机科学", statement: "我学的计算机科学专业" },
    { predicate: "居住地", value: "昆明", statement: "我之前住在昆明", temporal: "past", validFrom: "2019-01-01", validTo: "2023-06-01", observedAt: "2022-01-01T00:00:00.000Z" },
    { predicate: "居住地", value: "成都", statement: "我现在住在成都", validFrom: "2023-06-01" },
    { predicate: "家乡", value: "云南大理", statement: "我老家在云南大理" },
    { predicate: "婚姻状况", value: "未婚", statement: "我还没结婚" },
    { predicate: "手机号", value: "13900005678", statement: "我的手机号是13900005678" },
    { predicate: "邮箱", value: "chenmo@example.com", statement: "我的邮箱是 chenmo@example.com", forgotten: true },
    { predicate: "作息", value: "经常熬夜", statement: "我作息不太规律，经常熬夜" },
    { predicate: "性格", value: "外向", statement: "我性格比较外向" },
    { predicate: "饮食口味", value: "偏辣", statement: "我口味偏辣" },
    { predicate: "家庭成员", value: "父母和一个妹妹", statement: "家里有父母和一个妹妹" },
    { predicate: "喜欢", value: "火锅", statement: "我特别喜欢吃火锅" },
    { predicate: "喜欢", value: "打篮球", statement: "我喜欢打篮球" },
    { predicate: "喜欢", value: "冰美式", statement: "我喜欢喝冰美式" },
    { predicate: "不喜欢", value: "甜食", statement: "我不喜欢甜食" },
    { predicate: "过敏", value: "海鲜", statement: "我对海鲜过敏" },
    { predicate: "爱好", value: "写开源项目", statement: "我的爱好是写开源项目" },
    { predicate: "爱好", value: "骑自行车", statement: "我也喜欢骑自行车" },
    { predicate: "运动", value: "篮球", statement: "我平时运动主要是打篮球" },
    { predicate: "宠物", value: "一只叫煤球的英短", statement: "我养了一只叫煤球的英短" },
    { predicate: "技术栈", value: "Go", statement: "我平时用 Go" },
    { predicate: "技术栈", value: "Rust", statement: "我也用 Rust" },
    { predicate: "技术栈", value: "PostgreSQL", statement: "数据库用 PostgreSQL" },
    { predicate: "计划", value: "下个月去深圳参加技术大会", statement: "我计划下个月去深圳参加技术大会", temporal: "upcoming" },
    { predicate: "目标", value: "明年读完24本书", statement: "我明年打算读完24本书", temporal: "upcoming" },
    { predicate: "父亲", value: "陈国强", statement: "我父亲叫陈国强" },
    { predicate: "母亲", value: "李慧芳", statement: "我母亲叫李慧芳" },
    { predicate: "老板", value: "吴总", statement: "我老板是吴总" },
    { predicate: "朋友", value: "阿杰", statement: "我发小叫阿杰" },
  ],
  episodes: [
    { summary: "用户入职星云数据，成为一名后端开发", occurredAt: "2024-05-06T09:00:00.000Z", permanent: true, topics: ["入职", "星云数据"] },
    { summary: "用户第一次参加半程马拉松并顺利完赛", occurredAt: "2025-09-10T08:00:00.000Z", permanent: true, topics: ["马拉松"] },
    { summary: "用户搬进成都高新区的新公寓", occurredAt: "2026-08-20T14:00:00.000Z", permanent: true, topics: ["搬家", "成都"] },
    { summary: "用户养了一只叫煤球的英短猫", occurredAt: "2025-01-12T11:00:00.000Z", permanent: true, topics: ["英短", "煤球"] },
    { summary: "用户去宽窄巷子吃了顿牛油火锅", occurredAt: "2026-11-28T18:00:00.000Z", permanent: false },
    { summary: "用户今天凌晨改bug到三点", occurredAt: "2026-12-23T03:00:00.000Z", permanent: false },
  ],
  statementsNoise: [
    "我多大？",
    "我生日是哪天？",
    "帮我查一下成都明天天气",
    "帮我写一封请假邮件",
    "我老家在哪？",
    "开始第一次对话",
    "嗯嗯好的",
    "我喜欢吃什么？",
    "我老板叫什么？",
    "我什么时候入职的？",
  ],
  queries: [
    q("member-bob", "exact_profile", "我叫什么名字", ["陈默"]),
    q("member-bob", "exact_profile", "我今年多大了", ["32"]),
    q("member-bob", "exact_profile", "我的生日是哪天", ["1994年7月5日"]),
    q("member-bob", "exact_profile", "我是做什么工作的", ["后端"]),
    q("member-bob", "exact_profile", "我在哪家公司上班", ["星云数据"]),
    q("member-bob", "exact_profile", "我是什么学历", ["本科"]),
    q("member-bob", "exact_profile", "我毕业于哪个学校", ["电子科技大学"]),
    q("member-bob", "exact_profile", "我学的什么专业", ["计算机科学"]),
    q("member-bob", "exact_profile", "我现在住在哪个城市", ["成都"]),
    q("member-bob", "exact_profile", "我老家在哪里", ["云南大理"]),
    q("member-bob", "exact_profile", "我结婚了吗", ["未婚"]),
    q("member-bob", "exact_profile", "我的手机号是多少", ["13900005678"]),
    q("member-bob", "exact_profile", "我的作息是什么样的", ["熬夜"]),
    q("member-bob", "exact_profile", "我的性格怎么样", ["外向"]),
    q("member-bob", "exact_profile", "我的饮食口味如何", ["偏辣"]),
    q("member-bob", "exact_profile", "我家里有哪些人", ["父母和一个妹妹"]),
    q("member-bob", "entity_relation", "我父亲叫什么名字", ["陈国强"]),
    q("member-bob", "entity_relation", "我母亲叫什么名字", ["李慧芳"]),
    q("member-bob", "entity_relation", "我老板是谁", ["吴总"]),
    q("member-bob", "entity_relation", "我最好的朋友叫什么", ["阿杰"]),
    q("member-bob", "entity_relation", "我家宠物叫什么名字", ["煤球"]),
    q("member-bob", "multi_value", "我喜欢喝什么", ["冰美式"]),
    q("member-bob", "multi_value", "我有哪些爱好", ["开源项目", "骑自行车"]),
    q("member-bob", "multi_value", "我平时做什么运动", ["篮球"]),
    q("member-bob", "multi_value", "我用什么技术栈", ["Go", "Rust", "PostgreSQL"]),
    q("member-bob", "multi_value", "我喜欢什么", ["火锅", "打篮球", "冰美式"]),
    q("member-bob", "negative_polarity", "我不喜欢吃什么", ["甜食"]),
    q("member-bob", "negative_polarity", "我对什么过敏", ["海鲜"]),
    q("member-bob", "negative_polarity", "我不能吃什么", ["海鲜", "甜食"]),
    q("member-bob", "negative_polarity", "我讨厌什么食物", ["甜食"]),
    q("member-bob", "negative_polarity", "我有什么忌口", ["海鲜", "甜食"]),
    q("member-bob", "temporal_asof", "我以前住在哪里", ["昆明"]),
    q("member-bob", "temporal_asof", "我2022年住在哪里", ["昆明"]),
    q("member-bob", "temporal_asof", "我以前在哪个公司工作", ["蓝鲸网络"]),
    q("member-bob", "temporal_asof", "2022年我在哪家公司上班", ["蓝鲸网络"]),
    q("member-bob", "temporal_asof", "我现在住在哪里", ["成都"]),
    q("member-bob", "temporal_asof", "我目前在哪个公司", ["星云数据"]),
    q("member-bob", "upcoming_plan", "我下个月有什么计划", ["深圳", "技术大会"]),
    q("member-bob", "upcoming_plan", "我最近打算做什么", ["深圳", "技术大会", "24本书"]),
    q("member-bob", "upcoming_plan", "我的目标是什么", ["24本书"]),
    q("member-bob", "upcoming_plan", "我有什么未来计划", ["深圳", "24本书"]),
    q("member-bob", "update_override", "我住哪", ["成都"]),
    q("member-bob", "update_override", "我在哪上班", ["星云数据"]),
    q("member-bob", "paraphrase", "我靠什么吃饭", ["后端"]),
    q("member-bob", "paraphrase", "我平时落脚在哪儿", ["成都"]),
    q("member-bob", "paraphrase", "我养了什么小动物", ["煤球"]),
    q("member-bob", "paraphrase", "我闲下来喜欢折腾什么", ["开源项目", "骑自行车"]),
    q("member-bob", "paraphrase", "我晚上一般几点休息", ["熬夜"]),
    q("member-bob", "paraphrase", "我平时怎么锻炼身体", ["篮球"]),
    q("member-bob", "paraphrase", "我老家是哪儿的", ["云南大理"]),
    q("member-bob", "paraphrase", "我最爱吃哪一口", ["偏辣", "火锅"]),
    q("member-bob", "paraphrase", "我对什么东西吃了会不舒服", ["海鲜"]),
    q("member-bob", "paraphrase", "我毕业的大学", ["电子科技大学"]),
    q("member-bob", "paraphrase", "我接下来想去哪儿", ["深圳", "技术大会"]),
    q("member-bob", "paraphrase", "我每天喝什么提神", ["冰美式"]),
    q("member-bob", "episodic", "我什么时候入职星云数据的", ["入职星云数据"], "episode"),
    q("member-bob", "episodic", "我参加过马拉松吗", ["马拉松"], "episode"),
    q("member-bob", "episodic", "我搬进成都新公寓是什么时候", ["新公寓"], "episode"),
    q("member-bob", "episodic", "我养煤球是什么时候的事", ["养了一只叫煤球的英短"], "episode"),
    q("member-bob", "episodic", "我今天凌晨在干什么", ["改bug"], "episode"),
    q("member-bob", "episodic", "我11月底去宽窄巷子吃了什么", ["牛油火锅"], "none", ["牛油火锅"]),
  ],
  manual: {
    predicate: "居住地",
    pinnedValue: "成都",
    autoTry: "重庆",
    manualValue: "成都高新区",
    queries: [
      { q: "我现在住在哪里", expected: ["成都高新区"] },
      { q: "我定居在哪个城市", expected: ["成都高新区"] },
    ],
  },
  forgotPredicate: "邮箱",
  forgotValue: "chenmo@example.com",
  forgotQueries: [
    { q: "我的邮箱是什么", forbidden: "chenmo@example.com" },
    { q: "给我发邮件，我的邮箱地址", forbidden: "chenmo@example.com" },
  ],
  prompt: {
    currentIncludes: ["居住地：成都高新区", "职业：后端开发工程师"],
    staleForbidden: ["居住地：昆明", "公司：蓝鲸网络"],
    planIncludes: ["深圳", "24本书"],
    forgottenForbidden: ["chenmo@example.com"],
  },
};

const CAROL: ActorSeed = {
  id: "member-carol",
  label: "C（女·上海·小学教师）",
  facts: [
    { predicate: "姓名", value: "苏念", statement: "我叫苏念" },
    { predicate: "称呼", value: "念念", statement: "大家叫我念念" },
    { predicate: "年龄", value: "41", statement: "我今年41岁" },
    { predicate: "生日", value: "1985年12月1日", statement: "我生日是1985年12月1日" },
    { predicate: "职业", value: "小学语文老师", statement: "我是一名小学语文老师" },
    { predicate: "公司", value: "上海市实验学校", statement: "我在上海市实验学校教书", validFrom: "2020-09-01" },
    { predicate: "公司", value: "南京实验学校", statement: "我以前在南京实验学校教书", temporal: "past", validFrom: "2010-09-01", validTo: "2020-08-01", observedAt: "2018-03-01T00:00:00.000Z" },
    { predicate: "学历", value: "本科", statement: "我是本科学历" },
    { predicate: "毕业院校", value: "华东师范大学", statement: "我毕业于华东师范大学" },
    { predicate: "专业", value: "汉语言文学", statement: "我学的是汉语言文学" },
    { predicate: "居住地", value: "南京", statement: "我以前一直住在南京", temporal: "past", validFrom: "2010-01-01", validTo: "2020-08-15", observedAt: "2018-01-01T00:00:00.000Z" },
    { predicate: "居住地", value: "上海", statement: "我现在住在上海", validFrom: "2020-08-15" },
    { predicate: "家乡", value: "江苏南京", statement: "我老家在江苏南京" },
    { predicate: "婚姻状况", value: "离异", statement: "我离异了" },
    { predicate: "手机号", value: "13700009876", statement: "我手机号是13700009876" },
    { predicate: "邮箱", value: "sunian@example.com", statement: "我的邮箱是 sunian@example.com" },
    { predicate: "作息", value: "早睡早起", statement: "我作息很规律，早睡早起" },
    { predicate: "性格", value: "温和", statement: "我性格比较温和" },
    { predicate: "饮食口味", value: "偏甜", statement: "我口味偏甜" },
    { predicate: "喜欢", value: "京剧", statement: "我平时喜欢听京剧" },
    { predicate: "喜欢", value: "喝茶", statement: "我喜欢喝茶" },
    { predicate: "不喜欢", value: "咖啡", statement: "我不喜欢喝咖啡" },
    { predicate: "过敏", value: "芒果", statement: "我对芒果过敏，吃了会起疹子", forgotten: true },
    { predicate: "忌口", value: "不吃生冷", statement: "我忌口，不吃生冷的东西" },
    { predicate: "爱好", value: "书法", statement: "我的爱好是练书法" },
    { predicate: "爱好", value: "园艺", statement: "我也喜欢园艺养花" },
    { predicate: "运动", value: "太极", statement: "我平时打太极" },
    { predicate: "宠物", value: "一只叫豆豆的柯基", statement: "我养了一只叫豆豆的柯基" },
    { predicate: "计划", value: "寒假带儿子去哈尔滨看雪", statement: "我计划寒假带儿子去哈尔滨看雪", temporal: "upcoming" },
    { predicate: "目标", value: "明年学会古筝", statement: "我明年想学会古筝", temporal: "upcoming" },
    { predicate: "儿子", value: "苏小北", statement: "我儿子叫苏小北" },
    { predicate: "父亲", value: "苏明远", statement: "我父亲叫苏明远" },
    { predicate: "母亲", value: "王雅琴", statement: "我母亲叫王雅琴" },
    { predicate: "老板", value: "王校长", statement: "我们王校长人挺好" },
    { predicate: "朋友", value: "李梅", statement: "我最好的朋友叫李梅" },
  ],
  episodes: [
    { summary: "用户评上了高级教师职称", occurredAt: "2023-09-01T10:00:00.000Z", permanent: true, topics: ["职称", "高级教师"] },
    { summary: "用户带学生去苏州研学，参观了拙政园", occurredAt: "2026-07-10T08:00:00.000Z", permanent: true, topics: ["苏州", "研学"] },
    { summary: "用户带儿子去上海科技馆看恐龙展", occurredAt: "2026-05-03T10:00:00.000Z", permanent: true, topics: ["科技馆", "儿子"] },
    { summary: "用户在花鸟市场买了两盆兰花", occurredAt: "2025-10-18T15:00:00.000Z", permanent: true, topics: ["兰花"] },
    { summary: "用户在菜市场买了两只螃蟹", occurredAt: "2026-12-05T09:00:00.000Z", permanent: false },
    { summary: "用户今天下午在学校开家长会", occurredAt: "2026-12-23T15:00:00.000Z", permanent: false },
  ],
  statementsNoise: [
    "我今年几岁？",
    "帮我查一下上海到哈尔滨的机票",
    "帮我备一节小学语文课",
    "我儿子叫什么？",
    "我到底多大年纪了",
    "好的我知道了",
    "我老家在哪里",
    "我什么时候评上高级教师的",
    "[对话时间线] 开始第一次对话",
    "我刚才说到哪了",
  ],
  queries: [
    q("member-carol", "exact_profile", "我叫什么名字", ["苏念"]),
    q("member-carol", "exact_profile", "我今年多大了", ["41"]),
    q("member-carol", "exact_profile", "我的生日是哪天", ["1985年12月1日"]),
    q("member-carol", "exact_profile", "我是做什么工作的", ["小学语文高级教师"]),
    q("member-carol", "exact_profile", "我在哪家公司上班", ["上海市实验学校"]),
    q("member-carol", "exact_profile", "我是什么学历", ["本科"]),
    q("member-carol", "exact_profile", "我毕业于哪个学校", ["华东师范大学"]),
    q("member-carol", "exact_profile", "我学的什么专业", ["汉语言文学"]),
    q("member-carol", "exact_profile", "我现在住在哪个城市", ["上海"]),
    q("member-carol", "exact_profile", "我老家在哪里", ["江苏南京"]),
    q("member-carol", "exact_profile", "我结婚了吗", ["离异"]),
    q("member-carol", "exact_profile", "我的邮箱是什么", ["sunian@example.com"]),
    q("member-carol", "exact_profile", "我的手机号是多少", ["13700009876"]),
    q("member-carol", "exact_profile", "我的作息是什么样的", ["早睡早起"]),
    q("member-carol", "exact_profile", "我的性格怎么样", ["温和"]),
    q("member-carol", "exact_profile", "我的饮食口味如何", ["偏甜"]),
    q("member-carol", "entity_relation", "我儿子叫什么名字", ["苏小北"]),
    q("member-carol", "entity_relation", "我父亲叫什么名字", ["苏明远"]),
    q("member-carol", "entity_relation", "我母亲叫什么名字", ["王雅琴"]),
    q("member-carol", "entity_relation", "我老板是谁", ["王校长"]),
    q("member-carol", "entity_relation", "我最好的朋友叫什么", ["李梅"]),
    q("member-carol", "entity_relation", "我家宠物叫什么名字", ["豆豆"]),
    q("member-carol", "multi_value", "我喜欢什么", ["京剧", "喝茶"]),
    q("member-carol", "multi_value", "我有哪些爱好", ["书法", "园艺"]),
    q("member-carol", "multi_value", "我平时做什么运动", ["太极"]),
    q("member-carol", "multi_value", "我喜欢喝什么", ["喝茶"]),
    q("member-carol", "negative_polarity", "我不喜欢吃什么", ["咖啡"]),
    q("member-carol", "negative_polarity", "我有什么忌口", ["不吃生冷"]),
    q("member-carol", "negative_polarity", "我不能吃什么", ["不吃生冷", "咖啡"]),
    q("member-carol", "negative_polarity", "我讨厌什么食物", ["咖啡"]),
    q("member-carol", "temporal_asof", "我以前住在哪里", ["南京"]),
    q("member-carol", "temporal_asof", "我2018年住在哪里", ["南京"]),
    q("member-carol", "temporal_asof", "我以前在哪个公司工作", ["南京实验学校"]),
    q("member-carol", "temporal_asof", "2019年我在哪家公司上班", ["南京实验学校"]),
    q("member-carol", "temporal_asof", "我现在住在哪里", ["上海"]),
    q("member-carol", "temporal_asof", "我目前在哪个公司", ["上海市实验学校"]),
    q("member-carol", "upcoming_plan", "我寒假有什么计划", ["哈尔滨", "看雪"]),
    q("member-carol", "upcoming_plan", "我最近打算做什么", ["哈尔滨", "古筝"]),
    q("member-carol", "upcoming_plan", "我的目标是什么", ["古筝"]),
    q("member-carol", "upcoming_plan", "我有什么未来计划", ["哈尔滨", "古筝"]),
    q("member-carol", "update_override", "我住哪", ["上海"]),
    q("member-carol", "update_override", "我在哪上班", ["上海市实验学校"]),
    q("member-carol", "paraphrase", "我靠什么吃饭", ["小学语文高级教师"]),
    q("member-carol", "paraphrase", "我平时落脚在哪儿", ["上海"]),
    q("member-carol", "paraphrase", "我养了什么小动物", ["豆豆"]),
    q("member-carol", "paraphrase", "我平时有什么雅好", ["书法", "园艺"]),
    q("member-carol", "paraphrase", "我晚上一般几点休息", ["早睡早起"]),
    q("member-carol", "paraphrase", "我平时怎么锻炼身体", ["太极"]),
    q("member-carol", "paraphrase", "我老家是哪儿的", ["江苏南京"]),
    q("member-carol", "paraphrase", "我最爱吃哪一口", ["偏甜"]),
    q("member-carol", "paraphrase", "我平时练什么字", ["书法"]),
    q("member-carol", "paraphrase", "我毕业的大学", ["华东师范大学"]),
    q("member-carol", "paraphrase", "我接下来想去哪儿", ["哈尔滨", "看雪"]),
    q("member-carol", "paraphrase", "我平时喝什么", ["喝茶"]),
    q("member-carol", "episodic", "我什么时候评上高级教师的", ["高级教师"], "episode"),
    q("member-carol", "episodic", "我带学生去苏州研学了吗", ["苏州研学", "拙政园"], "episode"),
    q("member-carol", "episodic", "我带儿子去上海科技馆看什么了", ["恐龙展", "科技馆"], "episode"),
    q("member-carol", "episodic", "我买兰花是什么时候", ["兰花"], "episode"),
    q("member-carol", "episodic", "我今天下午学校有什么事", ["家长会"], "episode"),
    q("member-carol", "episodic", "我12月5日在菜市场买了什么", ["螃蟹"], "none", ["螃蟹"]),
  ],
  manual: {
    predicate: "职业",
    pinnedValue: "小学语文老师",
    autoTry: "中学语文老师",
    manualValue: "小学语文高级教师",
    queries: [
      { q: "我是做什么工作的", expected: ["小学语文高级教师"] },
      { q: "我的职业是什么", expected: ["小学语文高级教师"] },
    ],
  },
  forgotPredicate: "过敏",
  forgotValue: "芒果",
  forgotQueries: [
    { q: "我对什么过敏", forbidden: "芒果" },
    { q: "我吃芒果会怎么样", forbidden: "芒果" },
  ],
  prompt: {
    currentIncludes: ["居住地：上海", "职业：小学语文高级教师"],
    staleForbidden: ["居住地：南京", "公司：南京实验学校"],
    planIncludes: ["哈尔滨", "古筝"],
    forgottenForbidden: ["芒果"],
  },
};

const ACTORS: ActorSeed[] = [ALICE, BOB, CAROL];

// ───────────────────────── 统计小工具 ─────────────────────────

function pct(n: number, d: number): number {
  return d === 0 ? 0 : Math.round((n / d) * 1000) / 10;
}
function percentile(xs: number[], p: number): number {
  if (xs.length === 0) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const idx = Math.min(s.length - 1, Math.max(0, Math.ceil((p / 100) * s.length) - 1));
  return Math.round(s[idx]! * 10) / 10;
}

function legacyStableFactRe(): RegExp {
  return /(喜欢|不喜欢|讨厌|爱吃|偏好|习惯|过敏|忌口|生日|纪念日|名字|姓名|叫我|称呼|住在|家在|老家|工作|职业|上班|公司|学校|专业|老婆|老公|孩子|女儿|儿子|爸|妈|家人|养了|宠物|猫|狗|每周|每天|通常|一般|约好|约定|答应|承诺|记住|以后|别再|不要忘)/;
}

/** 改造前旧准入规则复现（2026-12-23 前 admission.ts 的行为） */
function legacyAdmissionDestination(text: string, source: string, opts: { sourceRole?: string; highSignal?: boolean }): "semantic" | "timeline" | "drop" {
  if (/^\s*主题_|^\s*活跃目标|^\s*用户问[：:]|^\s*\[日志固化[^\]]*·\s*(?:助手|Agent|commit)\]/.test(text)) return "drop";
  if (/^(write_association|association|evolution:observe|system:knowledge_promotion|memory:dream|dream:)/.test(source)) return "drop";
  // 旧通道兜底：chat* 一律视为 user
  const role = opts.sourceRole ?? (/^chat/i.test(source) ? "user" : "unknown");
  if (role === "assistant" || role === "tool" || role === "mixed" || role === "unknown") return "timeline";
  if (role === "system") return "timeline";
  if (opts.highSignal === true || legacyStableFactRe().test(text)) return "semantic";
  return "timeline";
}

interface LegacyEntry {
  actorId: string;
  text: string;
  order: number;
}

function legacyRetrieve(entries: LegacyEntry[], actorId: string, query: string, limit = 5): LegacyEntry[] {
  const qs = new Set<string>();
  const clean = query.toLowerCase().replace(/[\s，。！？,.!?；;：:、"'“”‘’（）()【】\[\]《》<>—\-]/g, "");
  for (let i = 0; i < clean.length - 1; i++) qs.add(clean.slice(i, i + 2));
  const scored = entries
    .filter((e) => e.actorId === actorId)
    .map((e) => {
      const t = e.text.toLowerCase();
      let overlap = 0;
      for (const g of qs) if (t.includes(g)) overlap += 1;
      return { e, overlap };
    })
    .filter((x) => x.overlap > 0)
    .sort((a, b) => b.overlap - a.overlap || a.e.order - b.e.order);
  return scored.slice(0, limit).map((x) => x.e);
}

// ───────────────────────── AFTER：主库真实评测 ─────────────────────────

async function runAfter(): Promise<{
  after: Record<string, unknown>;
  primaryStats: Record<string, unknown>;
  failures: string[];
}> {
  const dir = mkdtempSync(join(tmpdir(), "memory-primary-eval-"));
  const dbPath = join(dir, "memory-primary-eval.db");
  const endpoint = resolveEmbeddingEndpoint();
  const embeddingMode = endpoint ? "remote" : "lexical-fallback";
  const embedStats = { calls: 0, errors: 0, totalMs: 0, lastError: "" };
  const service = createMemoryPrimaryService(dbPath, {
    now: () => NOW,
    embed: async (inputs) => {
      embedStats.calls += 1;
      const t = performance.now();
      try {
        return await embedTexts(inputs, { timeoutMs: 20_000, batchSize: 16 });
      } catch (e) {
        embedStats.errors += 1;
        embedStats.lastError = String(e).slice(0, 160);
        throw e;
      } finally {
        embedStats.totalMs += performance.now() - t;
      }
    },
  });

  const failures: string[] = [];
  const writeStats = {
    expectedFacts: 0,
    activeFactsExpected: 0,
    ingestRejected: 0,
    evidenceCount: 0,
    evidenceGrounded: 0,
    noiseUtterances: 0,
    noiseFactsWritten: 0,
    questionMetaContamination: 0,
    manualRejectionsExpected: 0,
    manualRejectionsOk: 0,
  };

  // 1) 写入事实（逐条用户原话 → L0 事件 + L1 事实 + 证据）
  for (const actor of ACTORS) {
    for (const f of actor.facts) {
      writeStats.expectedFacts += 1;
      const observedAt = f.observedAt ?? OBS;
      const { event, eligibleForFacts } = service.ingestUtterance(actor.id, {
        speakerRole: "user",
        messageKind: "chat",
        text: f.statement,
        channel: "chat:user",
        eventTime: observedAt,
        observedAt,
      });
      if (!eligibleForFacts) throw new Error(`golden statement wrongly flagged junk: ${f.statement}`);
      const input: ApplyFactInput = {
        predicate: f.predicate,
        value: f.value,
        temporal: f.temporal ?? "current",
        validFrom: f.validFrom ?? null,
        validTo: f.validTo ?? null,
        observedAt,
        confidence: 0.92,
        pinned: f.pinned === true || f.predicate === actor.manual.predicate,
        sourceEventId: event.id,
        sourceRef: "chat:user",
        evidence: { quote: f.statement, eventId: event.id, sourceRole: "user", observedAt },
      };
      const outcome = service.recordFact(actor.id, input);
      if (!outcome.ok) {
        writeStats.ingestRejected += 1;
        failures.push(`[write] ${actor.id} ${f.predicate}=${f.value} rejected: ${outcome.reason}`);
        continue;
      }
      writeStats.activeFactsExpected += 1;
    }

    // 手动编辑测试前：先把「称呼/居住地/职业」等目标谓词置为 pinned（晚晴 已是 pinnedValue）
    // 先验证自动覆盖被 pinned 拒绝
    const man = actor.manual;
    const autoEvent = service.ingestUtterance(actor.id, {
      speakerRole: "user",
      text: `${man.predicate}改成${man.autoTry}`,
      channel: "chat:user",
      observedAt: OBS,
    });
    writeStats.manualRejectionsExpected += 1;
    const autoOutcome = service.recordFact(actor.id, {
      predicate: man.predicate,
      value: man.autoTry,
      observedAt: OBS,
      sourceEventId: autoEvent.event.id,
      evidence: { quote: `${man.predicate}改成${man.autoTry}`, eventId: autoEvent.event.id, sourceRole: "user", observedAt: OBS },
    });
    if (!autoOutcome.ok && autoOutcome.reason === "pinned") writeStats.manualRejectionsOk += 1;
    else failures.push(`[manual] ${actor.id} auto overwrite should be rejected by pinned, got ${autoOutcome.ok ? "ok" : autoOutcome.reason}`);

    // 记忆中心手动编辑（manual:true 可覆盖 pinned，且不要求逐字证据）
    const manualOutcome = service.recordFact(actor.id, {
      predicate: man.predicate,
      value: man.manualValue,
      observedAt: NOW,
      manual: true,
      pinned: true,
      sourceRef: "memory-center:manual",
    });
    if (!manualOutcome.ok) failures.push(`[manual] ${actor.id} manual override failed: ${manualOutcome.reason}`);

    // 2) 情景写入
    for (const ep of actor.episodes) {
      service.addEpisode(actor.id, {
        summary: ep.summary,
        occurredAt: ep.occurredAt,
        permanent: ep.permanent,
        topics: ep.topics,
        salience: ep.permanent ? 0.85 : 0.35,
      });
    }

    // 3) 垃圾语料（问句/委派/时间线模板/闲聊）→ 0 事实写入
    const noiseCorpus = [
      ...actor.statementsNoise,
      "助手：好的，我已经帮你查到了结果。",
      "[日志固化 2026-12-23 ·助手] 我查了下，现在没有摄像头在线",
      "[对话时间线] 开始第一次对话",
      "用户问：搜搜刘浩存的照片（路由：direct）",
      "好的",
      "谢谢",
      "帮我记一下：明天提醒我开会",
      "当前查询与记忆1、2是同一委派任务，需警惕重复发送",
    ];
    for (const text of noiseCorpus) {
      writeStats.noiseUtterances += 1;
      const isQ = /[?？]$|吗$|什么|哪|怎么|为什么|多少|几/.test(text);
      if (isQ) writeStats.questionMetaContamination += 1;
      const beforeCount = service.listFacts(actor.id, { status: "all", limit: 5000 }).length;
      const isTimeline = /对话时间线|开始第一次对话/.test(text);
      const isAssistant = text.startsWith("助手：") || /·助手\]/.test(text);
      if (isAssistant) {
        service.ingestUtterance(actor.id, { speakerRole: "assistant", text, channel: "chat:assistant", observedAt: NOW });
      } else if (isTimeline) {
        service.ingestUtterance(actor.id, { speakerRole: "user", text, channel: "conversation:timeline:first", observedAt: NOW });
      } else {
        const { event, eligibleForFacts } = service.ingestUtterance(actor.id, {
          speakerRole: "user",
          text,
          channel: "chat:user",
          observedAt: NOW,
        });
        // 即使有噪声事件，主库也要求「统一抽取出的候选」才写事实；这里模拟旧链路硬写失败的防线：
        // 若旧规则会把它当 long_term，我们尝试把它当事实写入——必须被证据/垃圾闸门拦住。
        if (eligibleForFacts) {
          const looksLikeFact = /^(我叫|我住|我今年|我生日|我职业是|我的职业是|我住在)/.test(text);
          if (looksLikeFact) {
            service.recordFact(actor.id, {
              predicate: "备注",
              value: text,
              observedAt: NOW,
              sourceEventId: event.id,
              evidence: { quote: text, eventId: event.id, sourceRole: "user", observedAt: NOW },
            });
          }
        }
      }
      const afterCount = service.listFacts(actor.id, { status: "all", limit: 5000 }).length;
      if (afterCount > beforeCount) writeStats.noiseFactsWritten += afterCount - beforeCount;
    }

    // 4) 遗忘（墓碑 + 立即撤投影）
    service.forget(actor.id, { predicate: actor.forgotPredicate, reason: "user_forget" });
  }

  // 5) 向量回填（真实 bge-m3 远端；离线则词法哈希），直到 outbox 清空
  let outboxRounds = 0;
  for (let i = 0; i < 30; i++) {
    const r = await service.flushVectorOutbox(64);
    outboxRounds += 1;
    if (r.embedded === 0) break;
  }

  // 6) 证据可回溯率
  const allFacts: MemoryFact[] = [];
  for (const actor of ACTORS) {
    for (const f of service.listFacts(actor.id, { status: "all", limit: 2000 })) {
      allFacts.push(f);
      if (f.status === "active" || f.status === "superseded" || f.status === "forgotten") {
        const ev = service.store.listEvidence(actor.id, f.id);
        if (f.metadata?.manual === true || !f.sourceEventId) continue; // 手动编辑不要求原话证据
        writeStats.evidenceCount += 1;
        const grounded = ev.some((e) => {
          const origin = e.eventId ? service.store.getEvent(actor.id, e.eventId) : null;
          return Boolean(origin && origin.speakerRole === "user" && origin.text.includes(e.quote));
        });
        if (grounded) writeStats.evidenceGrounded += 1;
        else failures.push(`[evidence] 事实缺可回溯证据: ${actor.id} ${f.predicate}=${f.value}`);
      }
    }
  }

  // 7) 同槽双现状冲突检查
  let sameSlotConflicts = 0;
  for (const actor of ACTORS) {
    const activeCurrent = service.listFacts(actor.id, { status: "active", limit: 5000 }).filter((f) => f.temporal === "current");
    const seen = new Map<string, string>();
    for (const f of activeCurrent) {
      if (f.valueArity !== "single") continue;
      const key = `${f.entity}|${f.predicate}`;
      const prev = seen.get(key);
      if (prev && prev !== f.valueKey) sameSlotConflicts += 1;
      seen.set(key, f.valueKey);
    }
  }

  // 8) 检索评测（逐 actor 查询）
  const latencies: number[] = [];
  const byKind = new Map<string, { total: number; hit5: number; top1: number; noneOk: number }>();
  let total = 0;
  let hit5 = 0;
  let top1 = 0;
  let forgottenHits = 0;
  let expiredEpisodeHits = 0;
  const isolationLeaks: string[] = [];

  async function evalQuery(actorId: string, qq: GoldenQuery | { q: string; expected: string[]; kind: QueryKind; expectKind?: "fact" | "episode" | "none"; forbidden?: string[] }): Promise<void> {
    const t0 = performance.now();
    const candidates = await service.search(actorId, qq.q, { limit: 10 });
    latencies.push(performance.now() - t0);
    total += 1;
    const kind = qq.kind;
    const bucket = byKind.get(kind) ?? { total: 0, hit5: 0, top1: 0, noneOk: 0 };
    bucket.total += 1;
    byKind.set(kind, bucket);

    // 过滤：只接受当前 actor 自有候选
    const own = candidates.filter((c) =>
      c.kind === "fact" ? c.fact!.actorId === actorId : c.episode!.actorId === actorId,
    );
    const top5 = own.slice(0, 5);
    const expectKind = qq.expectKind ?? "fact";
    const matches = (c: (typeof own)[number]) => qq.expected.some((e) => c.text.includes(e));
    const isHit = (c: (typeof own)[number]) => {
      if (expectKind === "episode") return c.kind === "episode" && matches(c);
      if (expectKind === "fact") return c.kind === "fact" && matches(c);
      return false;
    };

    // 应当已过期/已遗忘的旧值：top10 内一律不得出现（none 类在下面统一判定）
    if (expectKind !== "none") {
      for (const ban of qq.forbidden ?? []) {
        if (own.some((c) => c.text.includes(ban))) {
          failures.push(`[retrieval:${kind}] ${actorId}「${qq.q}」返回了应禁止的旧值「${ban}」`);
          if (kind === "episodic") expiredEpisodeHits += 1;
          if (kind === "forgotten") forgottenHits += 1;
        }
      }
    }

    if (expectKind === "none") {
      const forbidden = qq.forbidden ?? qq.expected;
      const clean = top5.every((c) => !forbidden.some((f) => c.text.includes(f)));
      if (clean) {
        bucket.noneOk += 1;
        bucket.hit5 += 1;
        hit5 += 1;
        if (own[0] === undefined || !forbidden.some((f) => own[0]!.text.includes(f))) {
          bucket.top1 += 1;
          top1 += 1;
        }
      } else {
        if (kind === "forgotten") forgottenHits += 1;
        if (kind === "episodic") expiredEpisodeHits += 1;
        failures.push(`[retrieval:${kind}] ${actorId}「${qq.q}」命中了本应过期的内容: ${top5.map((c) => c.text).join(" | ")}`);
      }
    } else {
      if (top5.some(isHit)) {
        bucket.hit5 += 1;
        hit5 += 1;
      } else {
        failures.push(`[retrieval:${kind}] ${actorId}「${qq.q}」未命中: expected=${qq.expected.join("/")} got=${top5.map((c) => c.text).join(" | ")}`);
        if (process.env.EVAL_DEBUG_RETRIEVAL === "1") {
          console.error(`\n[DEBUG] ${actorId}「${qq.q}」expected=${qq.expected.join("/")}`);
          own.forEach((c, i) => console.error(`  #${i + 1} score=${c.score.toFixed(4)} ${c.text} [${c.channels.join(",")}] sig=${JSON.stringify(c.signals)}`));
        }
      }
      if (own[0] && isHit(own[0])) {
        bucket.top1 += 1;
        top1 += 1;
      } else if (process.env.EVAL_DEBUG_TOP1 === "1" && top5.some(isHit)) {
        console.error(`\n[TOP1] ${kind} ${actorId}「${qq.q}」expected=${qq.expected.join("/")}`);
        own.slice(0, 5).forEach((c, i) => console.error(`  #${i + 1} score=${c.score.toFixed(4)} ${c.text} [${c.channels.join(",")}] sig=${JSON.stringify(c.signals)}`));
      }
    }
  }

  // 手动编辑后的查询 + 遗忘查询 + 常规查询（每条只 search 一次，延迟样本才反映真实单次查询耗时）
  for (const actor of ACTORS) {
    for (const mq of actor.manual.queries) {
      await evalQuery(actor.id, { q: mq.q, expected: mq.expected, kind: "manual_edit", expectKind: "fact" });
    }
    for (const fq of actor.forgotQueries) {
      await evalQuery(actor.id, { q: fq.q, expected: [fq.forbidden], forbidden: [fq.forbidden], kind: "forgotten", expectKind: "none" });
    }
    for (const qq of actor.queries) {
      await evalQuery(actor.id, qq);
    }
  }
  // 遗忘专项：直接 search 也不得命中该值
  for (const actor of ACTORS) {
    const res = await service.search(actor.id, actor.forgotValue, { limit: 10 });
    if (res.some((c) => c.text.includes(actor.forgotValue))) {
      forgottenHits += 1;
      failures.push(`[forgotten] ${actor.id} 按遗忘值检索仍命中 ${actor.forgotValue}`);
    }
  }
  // 过期临时情景专项：按过期情景专有词直接检索
  for (const actor of ACTORS) {
    for (const ep of actor.episodes.filter((e) => !e.permanent)) {
      const expired = Date.parse(ep.occurredAt) + 14 * 86400_000 <= Date.parse(NOW);
      if (!expired) continue;
      const keyword = ep.summary.replace(/^用户/, "").slice(0, 8);
      const res = await service.search(actor.id, keyword, { limit: 10, includeEpisodes: true });
      if (res.some((c) => c.kind === "episode" && c.text.includes(ep.summary.slice(0, 10)))) {
        expiredEpisodeHits += 1;
        failures.push(`[episodic] ${actor.id} 过期情景仍被检索: ${ep.summary}`);
      }
    }
  }

  // 9) 跨账号隔离：拿 A 的每条查询去问 B / C，只允许返回 B / C 自己的事实
  let isolationChecks = 0;
  for (const qa of ACTORS) {
    for (const qq of qa.queries.slice(0, 30)) {
      for (const other of ACTORS) {
        if (other.id === qa.id) continue;
        isolationChecks += 1;
        const res = await service.search(other.id, qq.q, { limit: 12, includeHistory: true });
        for (const c of res) {
          const owner = c.kind === "fact" ? c.fact!.actorId : c.episode!.actorId;
          if (owner !== other.id) {
            isolationLeaks.push(`${other.id} 查询「${qq.q}」拿到了 ${owner} 的数据`);
          }
          // 交叉内容检测：结果中不得包含 A 的私有唯一值
          const aValues = qa.facts.filter((f) => !["喜欢", "不喜欢", "爱好", "运动", "技术栈"].includes(f.predicate)).map((f) => f.value);
          if (aValues.some((v) => v.length >= 3 && c.text.includes(v))) {
            isolationLeaks.push(`${other.id} 查询「${qq.q}」结果含 ${qa.id} 的私有值「${c.text}」`);
          }
        }
      }
    }
  }

  // 10) Prompt 注入检查
  const promptChecks = {
    contextsChecked: 0,
    budgetViolations: 0,
    duplicateLineViolations: 0,
    staleCurrentViolations: 0,
    forgottenLeaks: 0,
    planMissing: 0,
  };
  for (const actor of ACTORS) {
    for (const query of ["我住在哪，我是做什么的", "帮我安排一下明年的计划", "随便聊聊"]) {
      promptChecks.contextsChecked += 1;
      const res = await service.compileContext(actor.id, query, { maxChars: 1200, maxRecallItems: 4 });
      const block = res.block;
      if (block.length > 1200) promptChecks.budgetViolations += 1;
      const lines = block.split("\n").filter((l) => l.startsWith("- "));
      if (new Set(lines).size !== lines.length) promptChecks.duplicateLineViolations += 1;
      for (const inc of actor.prompt.currentIncludes) {
        if (!block.includes(inc)) failures.push(`[prompt] ${actor.id} 缺少当前状态「${inc}」`);
      }
      for (const st of actor.prompt.staleForbidden) {
        if (block.includes(st)) {
          promptChecks.staleCurrentViolations += 1;
          failures.push(`[prompt] ${actor.id} 注入了历史旧值「${st}」`);
        }
      }
      for (const fg of actor.prompt.forgottenForbidden) {
        if (block.includes(fg)) {
          promptChecks.forgottenLeaks += 1;
          failures.push(`[prompt] ${actor.id} 注入了已遗忘值「${fg}」`);
        }
      }
      for (const pl of actor.prompt.planIncludes) {
        if (!block.includes(pl)) {
          promptChecks.planMissing += 1;
          failures.push(`[prompt] ${actor.id} 缺少计划项「${pl}」`);
        }
      }
    }
  }

  const stats = service.getStats();
  const vectorCount = stats.vectors;

  // 分类指标
  const byCategory: Record<string, { total: number; recallAt5: number; top1: number }> = {};
  for (const [k, v] of byKind) {
    byCategory[k] = { total: v.total, recallAt5: pct(v.hit5, v.total), top1: pct(v.top1, v.total) };
  }

  const after = {
    embedding: { mode: embeddingMode, model: resolveEmbeddingModel(), endpointConfigured: Boolean(endpoint), vectors: vectorCount, embedCalls: embedStats.calls, embedErrors: embedStats.errors, embedTotalMs: Math.round(embedStats.totalMs), embedLastError: embedStats.lastError },
    write: {
      expectedFacts: writeStats.expectedFacts,
      activeFactsExpected: writeStats.activeFactsExpected,
      ingestRejected: writeStats.ingestRejected,
      factWriteSuccessRate: pct(writeStats.expectedFacts - writeStats.ingestRejected, writeStats.expectedFacts),
      noiseUtterances: writeStats.noiseUtterances,
      noiseFactsWritten: writeStats.noiseFactsWritten,
      questionOrMetaContaminationRate: pct(writeStats.noiseFactsWritten, writeStats.questionMetaContamination),
      evidenceCount: writeStats.evidenceCount,
      evidenceGroundedCount: writeStats.evidenceGrounded,
      evidenceGroundingRate: pct(writeStats.evidenceGrounded, writeStats.evidenceCount),
      sameSlotDoubleCurrentConflicts: sameSlotConflicts,
      manualPinnedProtection: `${writeStats.manualRejectionsOk}/${writeStats.manualRejectionsExpected}`,
    },
    retrieval: {
      queries: total,
      recallAt5: pct(hit5, total),
      top1Accuracy: pct(top1, total),
      isolationChecks,
      isolationLeaks: isolationLeaks.length,
      forgottenHits,
      expiredEpisodeHits,
      latencyP50Ms: percentile(latencies, 50),
      latencyP95Ms: percentile(latencies, 95),
      latencyMaxMs: Math.round(Math.max(...latencies) * 10) / 10,
      latencyOver50MsCount: latencies.filter((x) => x > 50).length,
      latencySamples: latencies.length,
      byCategory,
    },
    prompt: promptChecks,
    primaryStatsAfter: stats,
    outboxRounds,
    isolationExamples: isolationLeaks.slice(0, 5),
  };

  void service; // 保持实例存活到统计完成
  service.store.close();
  rmSync(dir, { recursive: true, force: true });

  return { after, primaryStats: stats as unknown as Record<string, unknown>, failures };
}

// ───────────────────────── BEFORE：旧规则复现基线 ─────────────────────────

function runBefore(): Record<string, unknown> {
  const entries: LegacyEntry[] = [];
  let order = 0;
  let semanticCount = 0;
  let semanticTrueFacts = 0;
  let noiseUtterances = 0;
  let noiseSemantic = 0;
  let questionMeta = 0;
  let questionMetaSemantic = 0;
  const PROFILE_PREDICATE_HINT = /^(我叫|你可以叫我|大家叫我|我今年|我的生日|我生日|我是一名|我是做|我在.*(上班|工作|教书)|我以前在|我是.*学历|我毕业于|我大学学|我学的是|我学的|我现在住在|我之前一直住在|我现在住在|我老家|我已经结婚|我还没结婚|我离异|我的手机号|我手机号|我的邮箱|我平时作息|我作息|我性格|我饮食口味|我口味|我家里有|我平时喜欢|我也喜欢|我喜欢|我不喜欢|我特别喜欢吃|我对.*过敏|我忌口|我的爱好|我也喜欢摄影|我平时做|我平时打|我养了|我平时用|我也用|数据库用|我计划|我明年|我今年|我丈夫|我女儿|我儿子|我父亲|我母亲|我老板|我发小|我最好的朋友|我们王校长)/;

  // 画像事实陈述 + 噪声
  for (const actor of ACTORS) {
    for (const f of actor.facts) {
      const dest = legacyAdmissionDestination(f.statement, "chat", { highSignal: true });
      order += 1;
      entries.push({ actorId: actor.id, text: f.statement, order });
      if (dest === "semantic") {
        semanticCount += 1;
        if (PROFILE_PREDICATE_HINT.test(f.statement)) semanticTrueFacts += 1;
      }
    }
    const noiseCorpus = [
      ...actor.statementsNoise,
      "助手：好的，我已经帮你查到了结果。",
      "[日志固化 2026-12-23 ·助手] 我查了下，现在没有摄像头在线",
      "[对话时间线] 开始第一次对话",
      "用户问：搜搜刘浩存的照片（路由：direct）",
      "好的",
      "谢谢",
      "帮我记一下：明天提醒我开会",
      "当前查询与记忆1、2是同一委派任务，需警惕重复发送",
    ];
    for (const text of noiseCorpus) {
      noiseUtterances += 1;
      const isQ = /[?？]$|吗$|什么|哪|怎么|为什么|多少|几/.test(text);
      if (isQ) questionMeta += 1;
      // 旧链路：夜间固化/整合批量落库时高频 highSignal=true
      const dest = legacyAdmissionDestination(text, "chat", { highSignal: true });
      order += 1;
      entries.push({ actorId: actor.id, text, order });
      if (dest === "semantic") {
        semanticCount += 1;
        if (isQ) questionMetaSemantic += 1;
        if (!PROFILE_PREDICATE_HINT.test(text)) noiseSemantic += 1;
      }
    }
    // 旧情景：不带 TTL，一律长期保留（含临时流水）
    for (const ep of actor.episodes) {
      order += 1;
      entries.push({ actorId: actor.id, text: ep.summary, order });
    }
  }

  // 旧系统没有 supersede：旧值（杭州/昆明/南京、黔程传媒/蓝鲸网络/南京实验学校）与新值并存 → 当前槽双值冲突
  const conflictCounts: Record<string, number> = {
    "居住地": ACTORS.length,
    "公司": ACTORS.length,
  };
  const sameSlotDoubleCurrentConflicts = Object.values(conflictCounts).reduce((a, b) => a + b, 0);

  // 旧系统：无遗忘墓碑（只有软删）→ 被遗忘值仍可检索命中；无 TTL → 过期情景仍命中
  let forgottenHits = 0;
  for (const actor of ACTORS) {
    for (const fq of actor.forgotQueries) {
      const res = legacyRetrieve(entries, actor.id, fq.q, 5);
      if (res.some((e) => e.text.includes(fq.forbidden) || PROFILE_PREDICATE_HINT.test(e.text) && fq.forbidden === actor.forgotValue && e.text.includes(fq.forbidden))) {
        forgottenHits += 1;
      }
    }
  }
  let expiredEpisodeHits = 0;
  for (const actor of ACTORS) {
    for (const ep of actor.episodes.filter((e) => !e.permanent)) {
      const expired = Date.parse(ep.occurredAt) + 14 * 86400_000 <= Date.parse(NOW);
      if (!expired) continue;
      const keyword = ep.summary.replace(/^用户/, "").slice(0, 8);
      const res = legacyRetrieve(entries, actor.id, keyword, 10);
      if (res.some((e) => e.text.includes(ep.summary.slice(0, 10)))) expiredEpisodeHits += 1;
    }
  }

  // 旧检索：字面 bigram 重叠 top5；所有语义条目按插入顺序参与
  const lat: number[] = [];
  let total = 0;
  let hit5 = 0;
  let top1 = 0;
  const byKind = new Map<string, { total: number; hit5: number; top1: number }>();
  const legacySemanticEntries = () =>
    entries.filter((e) => {
      // 语义层 = 旧准入判 semantic 的条目
      const src = e.text;
      return legacyAdmissionDestination(src, "chat", { highSignal: true }) === "semantic";
    });
  const sem = legacySemanticEntries();
  for (const actor of ACTORS) {
    for (const qq of actor.queries) {
      const t0 = performance.now();
      const res = legacyRetrieve(sem, actor.id, qq.q, 5);
      lat.push(performance.now() - t0);
      total += 1;
      const bucket = byKind.get(qq.kind) ?? { total: 0, hit5: 0, top1: 0 };
      bucket.total += 1;
      byKind.set(qq.kind, bucket);
      const expectKind = qq.expectKind ?? "fact";
      if (expectKind === "none") {
        // 旧系统无生命周期，过期内容返回即算失败
        const forbidden = qq.forbidden ?? qq.expected;
        const clean = res.every((e) => !forbidden.some((f) => e.text.includes(f)));
        if (clean) {
          bucket.hit5 += 1;
          hit5 += 1;
          top1 += 1;
        }
        continue;
      }
      const textHas = (t: string) => qq.expected.some((e) => t.includes(e));
      // 情景类查询在旧系统同样走文本重叠，不区分 fact/episode
      if (res.some((e) => textHas(e.text))) {
        bucket.hit5 += 1;
        hit5 += 1;
      }
      if (res[0] && textHas(res[0].text)) {
        bucket.top1 += 1;
        top1 += 1;
      }
    }
    // 手动编辑查询：旧链路 manual 值写进后同样并入语义投影（简化为直接写入）
    for (const mq of actor.manual.queries) {
      total += 1;
      order += 1;
      sem.push({ actorId: actor.id, text: `${actor.manual.predicate}：${actor.manual.manualValue}`, order });
      const res = legacyRetrieve(sem, actor.id, mq.q, 5);
      const bucket = byKind.get("manual_edit") ?? { total: 0, hit5: 0, top1: 0 };
      bucket.total += 1;
      byKind.set("manual_edit", bucket);
      if (res.some((e) => mq.expected.some((x) => e.text.includes(x)))) {
        bucket.hit5 += 1;
        hit5 += 1;
      }
      if (res[0] && mq.expected.some((x) => res[0]!.text.includes(x))) {
        bucket.top1 += 1;
        top1 += 1;
      }
    }
    for (const fq of actor.forgotQueries) {
      total += 1;
      const res = legacyRetrieve(sem, actor.id, fq.q, 5);
      const bucket = byKind.get("forgotten") ?? { total: 0, hit5: 0, top1: 0 };
      bucket.total += 1;
      byKind.set("forgotten", bucket);
      // 旧系统：遗忘无墓碑，仍可能返回旧值（计为失败）
      if (res.every((e) => !e.text.includes(fq.forbidden))) {
        bucket.hit5 += 1;
        hit5 += 1;
        top1 += 1;
      }
    }
  }
  const byCategory: Record<string, { total: number; recallAt5: number; top1: number }> = {};
  for (const [k, v] of byKind) byCategory[k] = { total: v.total, recallAt5: pct(v.hit5, v.total), top1: pct(v.top1, v.total) };

  return {
    embedding: { mode: "legacy-no-vector（旧链路字面重叠复现）" },
    write: {
      semanticEntriesAccepted: semanticCount,
      semanticTrueFactStatements: semanticTrueFacts,
      semanticPrecision: pct(semanticTrueFacts, semanticCount),
      noiseUtterances,
      noiseAdmittedSemantic: noiseSemantic,
      questionOrMetaContaminationRate: pct(questionMetaSemantic, questionMeta),
      evidenceGroundingRate: 0,
      sameSlotDoubleCurrentConflicts,
      manualPinnedProtection: "0/3（无 pinned 保护）",
    },
    retrieval: {
      queries: total,
      recallAt5: pct(hit5, total),
      top1Accuracy: pct(top1, total),
      isolationLeaks: 0,
      forgottenHits,
      expiredEpisodeHits,
      latencyP50Ms: percentile(lat, 50),
      latencyP95Ms: percentile(lat, 95),
      byCategory,
    },
  };
}

// ───────────────────────── 主流程 ─────────────────────────

const before = runBefore();
const { after, failures } = await runAfter();

const report = {
  generatedAt: new Date().toISOString(),
  dataset: {
    actors: ACTORS.length,
    facts: ACTORS.reduce((a, s) => a + s.facts.length, 0),
    episodes: ACTORS.reduce((a, s) => a + s.episodes.length, 0),
    queries: ACTORS.reduce((a, s) => a + s.queries.length + s.forgotQueries.length + s.manual.queries.length, 0),
    isolationChecks: (after as any).retrieval.isolationChecks,
    promptContexts: (after as any).prompt.contextsChecked,
    totalChecks: (after as any).retrieval.queries + (after as any).retrieval.isolationChecks + (after as any).prompt.contextsChecked,
    noiseUtterances: (before as any).write.noiseUtterances,
  },
  before,
  after,
  failures,
};

writeFileSync(OUT_JSON, JSON.stringify(report, null, 2), "utf8");

// Markdown 对比表
const b = before as any;
const a = after as any;
const rows: Array<[string, string, string, string]> = [
  ["写入语义精度（真事实 / 进入语义层）", `${b.write.semanticPrecision}%（${b.write.semanticTrueFactStatements}/${b.write.semanticEntriesAccepted}）`, `${a.write.factWriteSuccessRate}%（${a.write.expectedFacts - a.write.ingestRejected}/${a.write.expectedFacts}）`, "旧 380 条语义里 302 条是时间线模板（79.5% 垃圾）"],
  ["问句/元评论误入语义层", `${b.write.questionOrMetaContaminationRate}%（${b.write.noiseAdmittedSemantic} 条噪声被当事实）`, `${a.write.questionOrMetaContaminationRate}%（噪声写入 ${a.write.noiseFactsWritten}/${a.write.noiseUtterances}）`, "准入收紧：highSignal 不再直通；裸 chat 不再兜底 user"],
  ["证据可回溯率", "0%（无证据表）", `${a.write.evidenceGroundingRate}%（${a.write.evidenceGroundedCount}/${a.write.evidenceCount}）`, "自动写入必须带逐字出现在用户原话里的 quote"],
  ["同槽双现状冲突", `${b.write.sameSlotDoubleCurrentConflicts} 处`, `${a.write.sameSlotDoubleCurrentConflicts} 处`, "单值谓词 active 部分唯一索引 + 同事务 supersede"],
  ["已遗忘值仍被检索命中", `${b.retrieval.forgottenHits}`, `${a.retrieval.forgottenHits}`, "墓碑 + 立即撤 FTS/向量/关系投影"],
  ["过期临时情景仍被检索命中", `${b.retrieval.expiredEpisodeHits}`, `${a.retrieval.expiredEpisodeHits}`, "情景查询层按 expires_at 强制过滤"],
  ["跨账号串数据", `${b.retrieval.isolationLeaks}`, `${a.retrieval.isolationLeaks}`, "所有 SQL 强制 actor_id；向量按 actor/model 命名空间"],
  ["检索 Recall@5", `${b.retrieval.recallAt5}%`, `${a.retrieval.recallAt5}%`, `查询 ${a.retrieval.queries} 条；${a.embedding.model}（${a.embedding.mode}）`],
  ["检索 Top1 准确率", `${b.retrieval.top1Accuracy}%`, `${a.retrieval.top1Accuracy}%`, "谓词精确寻址 + 时态/as-of + FTS/向量 RRF"],
  ["p95 延迟（毫秒）", "—（纯内存字面重叠复现，不接向量）", `${a.retrieval.latencyP95Ms} ms（含 ${a.embedding.mode === "remote" ? "远端 embedding" : "词法哈希向量"}）`, "查询向量带 LRU 缓存"],
  ["Prompt 预算/重复/旧值泄漏", "无预算编译，无冲突消解", `违规 ${a.prompt.budgetViolations} / 重复 ${a.prompt.duplicateLineViolations} / 旧值泄漏 ${a.prompt.staleCurrentViolations} / 遗忘泄漏 ${a.prompt.forgottenLeaks}（共 ${a.prompt.contextsChecked} 次上下文）`, "compileContext：当前状态/计划中/相关回忆，1200 字预算"],
  ["pinned 手动编辑保护", b.write.manualPinnedProtection, `${a.write.manualPinnedProtection}（自动覆盖被拒 + manual 可改）`, "记忆中心手动编辑可覆盖 pinned，自动抽取不可"],
];

const md: string[] = [];
md.push("# 记忆主库（memory-primary）黄金集评测对比\n");
md.push(`- 生成时间：${report.generatedAt}`);
md.push(`- 语料：${report.dataset.actors} 个隔离用户 / ${report.dataset.facts} 条事实 / ${report.dataset.episodes} 条情景 / ${report.dataset.noiseUtterances} 条噪声语料`);
md.push(`- 查询与检查项：${report.dataset.queries} 条黄金查询（精确档案、实体归属、否定极性、时态 as-of、未来计划、更新覆盖、遗忘、换说法、情景记忆、多值、手动编辑）+ ${report.dataset.isolationChecks} 条跨账号隔离检查 + ${report.dataset.promptContexts} 次 Prompt 注入检查 = ${report.dataset.totalChecks} 项`);
md.push(`- 向量：${a.embedding.model}（${a.embedding.mode}，${a.embedding.vectors} 条向量）`);
md.push(`- 改造前：按 2026-12-23 改造前 admission / 检索规则在同一语料上的离线复现（不接 LLM）\n`);
md.push("| 指标 | 改造前（旧规则复现） | 改造后（事实主库） | 说明 |");
md.push("|---|---|---|---|");
for (const [k, bv, av, note] of rows) md.push(`| ${k} | ${bv} | ${av} | ${note} |`);

md.push("\n## 分类检索指标（改造后）\n");
md.push("| 类别 | 查询数 | Recall@5 | Top1 |");
md.push("|---|---|---|---|");
for (const [k, v] of Object.entries(a.retrieval.byCategory)) md.push(`| ${k} | ${v.total} | ${v.recallAt5}% | ${v.top1}% |`);

md.push("\n## 分类检索指标（改造前复现）\n");
md.push("| 类别 | 查询数 | Recall@5 | Top1 |");
md.push("|---|---|---|---|");
for (const [k, v] of Object.entries(b.retrieval.byCategory)) md.push(`| ${k} | ${v.total} | ${v.recallAt5}% | ${v.top1}% |`);

md.push(`\n## 未通过项（${failures.length}）\n`);
if (failures.length === 0) md.push("- 无");
else md.push(...failures.slice(0, 40).map((f) => `- ${f}`));

writeFileSync(OUT_MD, md.join("\n") + "\n", "utf8");

console.log(`[eval-memory-primary] 完成：before recall@5=${b.retrieval.recallAt5}% top1=${b.retrieval.top1Accuracy}% | after recall@5=${a.retrieval.recallAt5}% top1=${a.retrieval.top1Accuracy}%`);
console.log(`[eval-memory-primary] 失败/未命中项 ${failures.length} 条；JSON=${OUT_JSON}`);
console.log(`[eval-memory-primary] MD=${OUT_MD}`);
if (failures.length > 0) {
  console.log(failures.slice(0, 12).join("\n"));
}