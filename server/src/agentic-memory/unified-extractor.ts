/**
 * 统一结构化抽取器（P1-6，用户决策 2026-09-04）。
 *
 * 高信号写入此前的 LLM 链：decideMemoryWrite（决策）→ Mem0 infer（抽取）——
 * 多次调用且输入高度重叠。
 * 本模块合并为**一次调用**，同时产出：
 *   - decision：写入决策（remember/decay/reject，替代 decideMemoryWrite）
 *   - scores：五维重要性评分（持久性/频率/情感强度/影响范围/确定性）——代码侧
 *     加权合成综合分并按阈值闸门裁决，无用的消息（低持久+低影响的日常琐事）
 *     不会被植入长期记忆（防 LLM 单一直觉分手松，见 applyPromotionGate）
 *   - memories：独立可召回的陈述条目（替代 Mem0 infer，落库走 infer:false）
 *   - corrections：用户纠正（"不对，是周二"→ oldClaim/newClaim，驱动账本
 *     supersession + 溯源级联作废，见 bootstrap 钩子）
 *   - understandings：对话理解（理解档案 topic 级 upsert）
 *   - facts：结构化事实（事实库字段级 latest-wins upsert，实时更新用户档案）
 *
 * 失败/无 key 返回 null → 调用方整体回退旧三段路径（渐进降级，不阻塞写入）。
 */

import type { ClaimMetadata, EvidenceSource } from "./claim-metadata.js";
import { groundUnifiedExtraction } from "./claim-grounding.js";
import { isProfileBoardField } from "../memory-primary/memory-boards.js";
export const UNIFIED_EXTRACTION_BODY_LIMIT = 8_000;

import {
  getMemoryPersistenceFloor,
  getMemoryPromoteThreshold,
  getMemoryUselessThreshold,
} from "./env.js";
import {
  inferImportantDateType,
  normalizeImportantDate,
  normalizeImportantDateName,
} from "../services/important-date-extractor.js";

export interface UnifiedCorrection {
  evidenceQuote?: string;
  metadata?: ClaimMetadata;
  oldClaim: string;
  newClaim: string;
}

/**
 * 对话理解条目（用户理解档案入参）：不是字面事实归一，而是「我对这句话的理解」
 * ——topic 用用户原话里的核心称谓/主题，note 必须保留语气与性质判断。
 * 例：用户说"我的老婆是刘浩存"（刘浩存为明星）→
 *   { topic: "老婆", kind: "fandom",
 *     note: "用户半开玩笑地自称'老婆'是明星刘浩存——粉丝式称呼，并非真实关系" }
 */
export interface UnifiedUnderstanding {
  evidenceQuote?: string;
  scope?: string;
  metadata?: ClaimMetadata;
  topic: string;
  note: string;
  kind: "literal" | "joke" | "fandom" | "figurative" | "preference" | "correction" | "other";
  confidence?: number;
}

/**
 * 结构化事实条目（结构化事实库入参）：用户关于自身的**字面为真**的确定性
 * 字段值（称呼/职业/居住地/技术栈…）。与 understandings 的分工：玩笑/粉丝式
 * 称呼/比喻只进 understandings（kind≠literal），绝不进 facts；疑问不算事实。
 * 同字段再次出现时由事实库按 latest-wins 覆盖（搬家/换工作天然更新）。
 */
export interface UnifiedFact {
  evidenceQuote?: string;
  scope?: string;
  changeKind?: "update" | "correction";
  metadata?: ClaimMetadata;
  /** 短字段名（用户档案字段，如：称呼|职业|居住地|技术栈|生日） */
  field: string;
  /** 确定性短值（"张三"/"全栈开发"/"杭州"） */
  value: string;
  confidence?: number;
  /**
   * 时态（2026-10-19 时间锚定 + 证据门）：
   *   - current：现状陈述（"我现在住兴义"）——参与字段级 latest-wins；
   *   - past：历史陈述（"我以前住浙江"）——只登记历史，**永不覆盖现状**；
   *   - upcoming：未来才生效的**长期状态变更**（"我下个月搬去成都"）——
   *     只登记计划，**不改现状、不算已发生**。到期没有证据也只是降级为
   *     "未确认"，绝不会自动改写成"已经搬了"。
   * 缺省按 current 处理（兼容旧输出）。
   */
  temporal?: "current" | "past" | "upcoming";
  /**
   * 事情发生/生效的时间线索，照抄用户给的时间表达（"2023"、"2021年夏天"、
   * "大学毕业前"）。**不是**说话时间——它是模型区分「何时发生」与「何时得知」
   * 的唯一依据。用户没给时间则省略。
   */
  eventTime?: string;
  /** 结构化有效区间起点（ISO：YYYY-MM-DD 或 YYYY-MM），用于 as-of 查询 */
  validFrom?: string;
  /** 结构化有效区间终点；"至今/现在"则省略 */
  validTo?: string;
}

/**
 * 角色指代映射（2026-09-13）：用户用角色/亲属称谓指代具体人物的映射记录
 * （「我老婆是刘浩存」→ role:老婆 name:刘浩存）。写时结构化——落结构化事实库
 * （field=指代·老婆），realtime 轮的代码侧指代消解 O(1) 直查，不再靠原文频次
 * 挖掘（打地鼠模式）。只记录「用户这么指代」，不断言真实关系（粉丝式称呼同样收）。
 */
export interface UnifiedReferent {
  evidenceQuote?: string;
  metadata?: ClaimMetadata;
  /** 用户使用的称谓（老婆|老公|女朋友|偶像|儿子…，≤12 字） */
  role: string;
  /** 被指代的具体人名（≤40 字） */
  name: string;
  confidence?: number;
}

/**
 * 未来个人事件（PRD §3.5 承诺跟进的抽取产物，2026-11-25）：带时间锚点的**用户自己的
 * 一次性 future event**（面试/考试/看病/出差/搬家/聚会/家人生日…）。
 *
 * 与 facts 的分工：facts 记「长期状态」（居住地/职业，upcoming 也是状态变更），
 * 这里记「某一天发生的一件事」——它过后值得被问一句，但不进档案字段。
 * 与日程的分工（§3.5）：日程是「提醒你去做」，跟进是「事后问一句」，同一件事可以两者都有。
 */
export interface UnifiedFollowUp {
  evidenceQuote?: string;
  metadata?: ClaimMetadata;
  /** 事件本身（≤24 字第三人称短句，如「下午面试」「带猫去复查」） */
  event: string;
  /**
   * 事件发生时刻（ISO 本地时间，按调用方给的当前时间把「明天下午」换算成绝对时刻）。
   * 换算不出来就省略——宁可不抽，也不编一个日期（与 facts 的 validFrom 同一口径）。
   */
  eventAt?: string;
  /**
   * 敏感度：健康/感情/法律/财务纠纷=private（锁屏只出「有句话想跟你说」），其余 normal。
   * 缺省 normal，但落库侧另有一道确定性判私正则兜底——模型漏判不能让隐私上锁屏。
   */
  sensitivity?: "normal" | "private";
  /** 类别（interview/exam/medical/travel/move/party/birthday/other）：同类 30 天抑制的匹配键 */
  category?: string;
  confidence?: number;
}

export interface UnifiedImportantDate {
  evidenceQuote?: string;
  /** 人物或事件名称，如「妈妈」「结婚纪念日」 */
  name: string;
  /** birthday=生日；anniversary=纪念日；custom=其他年度日子 */
  type?: "birthday" | "anniversary" | "custom";
  /** MM-DD 或 YYYY-MM-DD（只知月日时归一为 MM-DD） */
  date: string;
  relationship?: string;
  notes?: string;
  confidence?: number;
  /** 历法：solar 公历（默认）/ lunar 农历 */
  calendar?: "solar" | "lunar";
  /** 纪念日起始年份（用于「第 N 周年」） */
  sinceYear?: number;
}

export interface UnifiedPendingPlan {
  evidenceQuote?: string;
  /** 待定事项短标题（≤20 字，如「请爸妈吃饭」「和小林看展」） */
  title: string;
  note?: string;
  confidence?: number;
}

/**
 * 重要日子线索词：决定是否在统一抽取里捎带 importantDates 任务。
 * 没命中 = 这一轮不会说生日/纪念日，不付 prompt token。
 */
export const IMPORTANT_DATE_EXTRACT_HINT_RE =
  /生日|纪念日|周年|忌日|满月|满百日|乔迁|结婚纪念|订婚纪念|相识纪念|恋爱纪念/;

export function isImportantDateExtractHint(text: string): boolean {
  return IMPORTANT_DATE_EXTRACT_HINT_RE.test(text ?? "");
}

/** 待定事项线索词：命中才请求 pendingPlans 段 */
export const PENDING_PLAN_EXTRACT_HINT_RE =
  /待定|还没定|没定时间|没定日子|还没约|抽空|找时间|回头再约|改天约|再说吧|还没想好时间/;

export function isPendingPlanExtractHint(text: string): boolean {
  return PENDING_PLAN_EXTRACT_HINT_RE.test(text ?? "");
}

/**
 * 五维重要性评分（植入裁决「评分」步，2026-09-07）：LLM 对候选逐维打 0-1 分，
 * 代码侧加权合成综合分并按阈值闸门裁决是否植入长期库——不信任单一直觉分，
 * 确保无用的消息（低持久+低影响的日常琐事）不会被植入长期记忆。
 */
export interface UnifiedScoreDimensions {
  /** 持久性：信息是否长期有效（"用户是全栈开发"≈0.9；"今天天气好"≈0.1） */
  persistence: number;
  /** 频率：是否反复出现（多次提到的技术栈/习惯≈0.8；首次随口一提≈0.2） */
  frequency: number;
  /** 情感强度：用户是否强烈表达（"我非常讨厌X"≈0.9；中性陈述≈0.3） */
  emotion: number;
  /** 影响范围：影响多少未来决策/回答（"项目用React"≈0.8；"我喝了咖啡"≈0.1） */
  impact: number;
  /** 确定性：明确陈述还是随口一说（明确陈述≈0.9；猜测/听说/可能≈0.2） */
  certainty: number;
}

export interface UnifiedExtraction {
  /** Internal persisted admission marker, never requested from the extraction model. */
  admissionApplied?: boolean;
  groundingApplied?: boolean;
  /** 内部标记：本次调用捎带了当前画像（画像抽取已在实时/整合路径完成）。不来自模型。 */
  profileContextApplied?: boolean;
  decision: "remember" | "decay" | "reject";
  semanticClass?: string;
  /**
   * 连续重要性分（0-1）：记忆值得长期保留的程度。补齐"只有 highSignal 布尔、
   * 没有连续分数"的缺口——落库进 metadata.importance，检索按分数加权、
   * TTL 按分数豁免（见 retrieval.ts / memory-lifecycle.ts）。缺省由 decision 推导。
   * 五维分存在时代码按加权重算（不采信 LLM 自报值）。
   */
  importance?: number;
  /** 五维评分（LLM 缺失任一维则整体缺省，回退旧单分行为） */
  scores?: UnifiedScoreDimensions;
  /** 独立、自包含、可长期召回的陈述条目（第三人称、保留语气/性质/语境） */
  memories: string[];
  /** Internal evidence map; narrative recall stores quotations, not unverified paraphrases. */
  memoryEvidence?: Array<{ text: string; claim?: string; evidenceQuote?: string; metadata?: ClaimMetadata }>;
  corrections: UnifiedCorrection[];
  /** 对话理解（理解档案 topic 级 upsert + 演变历史） */
  understandings: UnifiedUnderstanding[];
  /** 结构化事实（事实库字段级 latest-wins upsert，实时生效） */
  facts: UnifiedFact[];
  /** 用户明确要求忘掉的档案字段（事实库字段级 supersede，历史保留可追溯） */
  forget: string[];
  /** 角色→人名指代映射（结构化事实库 指代·role 字段，realtime 消解直查） */
  referents: UnifiedReferent[];
  /**
   * 未来个人事件（§3.5 承诺跟进）：只在原文命中事件线索词时才请求这一段抽取
   * （见 FOLLOW_UP_EXTRACT_HINT_RE），普通轮不增加 prompt 体积，故为可选字段。
   */
  followUps?: UnifiedFollowUp[];
  /**
   * 重要日子（2026-12-24）：用户明确说出的家人生日 / 结婚纪念日等年度日子
   * （「我妈生日是 5 月 20 号」「结婚纪念日 10 月 1 日」）。
   * 只在原文命中重要日子线索词时请求；落库由重要日子服务（ImportantDateService）负责，
   * 进重要日子库并自动物化年度提醒。
   */
  importantDates?: UnifiedImportantDate[];
  /**
   * 待定事项（2026-12-24）：用户提到但还没定时间的约定/计划
   * （「周末请爸妈吃饭，还没定时间」）→ 落成 timeState=tentative 的草稿任务。
   */
  pendingPlans?: UnifiedPendingPlan[];
  /**
   * 画像写入操作（仅在调用方传 `profileContext` 时请求）：
   * 与 user-profile-aggregator 的 ProfileOp 同构，由 aggregator 侧确定性落位，
   * 避免同一条用户消息再跑一次独立的画像抽取 LLM。
   */
  /** 实体关系三元组（供 L3 图谱投影与多跳检索；每条必须挂 evidenceQuote） */
  relations?: UnifiedRelationTriple[];
  profileOps?: UnifiedProfileOp[];
}

export interface UnifiedRelationTriple {
  subject: string;
  predicate: string;
  object: string;
  evidenceQuote?: string;
  validFrom?: string;
}

/** 画像 section（与 user-profile-aggregator 的 ProfileSectionKey 保持一致） */
export type UnifiedProfileSection = "basic" | "location" | "interest" | "communication" | "note";

/** 画像增量操作（ADD/UPDATE/DELETE + 目标 section + 定位关键词） */
export interface UnifiedProfileOp {
  evidenceQuote?: string;
  scope?: string;
  metadata?: ClaimMetadata;
  /** 模型对这条画像事实的置信度（0-1）：低于 0.6 的含糊内容不会写入长期画像。 */
  confidence?: number;
  op: "ADD" | "UPDATE" | "DELETE";
  section: UnifiedProfileSection;
  /** ADD/UPDATE 的新内容（一行，不带 "- " 前缀） */
  line: string;
  /** UPDATE/DELETE 的旧条目定位关键词 */
  match?: string;
}

/**
 * 画像抽取信号（与 user-profile-aggregator 原 EXTRACT_HINT_RE 同一份）：
 * 迁移到本模块，供 ingest 侧判断"这轮是否值得在统一抽取里捎带画像操作"，
 * 避免两个模块各自维护一份正则导致漂移。
 */
export const PROFILE_EXTRACT_HINT_RE =
  /我叫|我(?:今年)?(?:\d{1,3}|[一二三四五六七八九十百]{1,4})岁|我的(名字|小名|生日|猫|狗|爱好|工作|职业|公司|学校|专业|老婆|老公|男朋友|女朋友|女儿|儿子|家人|爸妈)|我是(一名|做|搞|学)|住在|在.{0,10}上班|喜欢|讨厌|害怕|最近在(学|练|看|读|准备|找)|养了|要考|结婚|订婚|分手|搬家|换工作|辞职|入职|毕业|记错|搞错|其实|直接一?点|绕弯子|现在(在|不|是)|以后(就|在)|长住|定居|转行|改行|搬(到|去|家)|转让|不干了|改(成|开|做)|换成/;

/**
 * 角色扮演/身份请求（2026-12-31 根源修复）：用户在让助手「扮演/当」某个角色，
 * 不是在陈述自己的身份或关系。它常命中 PROFILE_EXTRACT_HINT_RE 的「我的老婆/老公/…」
 * （「我现在让你扮演我的老婆」），如果按画像候选送进抽取，模型很容易把扮演请求
 * 沉淀成「理解·老婆」之类长期设定——真实事故的来源。
 */
export const ROLEPLAY_REQUEST_RE =
  /(?:扮演|假装|角色扮演|cosplay|cos\s*一?下)|(?:当|做)我(?:的)?(?:老婆|老公|女朋友|男朋友|女友|男友|哥哥|姐姐|弟弟|妹妹|爸爸|妈妈|宠物|狗|猫)|(?:你现在|以后都?)(?:当|做|是)我的?(?:老婆|老公|女朋友|男朋友|女友|男友)/i;

export function isRoleplayRequest(text: string): boolean {
  return ROLEPLAY_REQUEST_RE.test(text ?? "");
}

export function isProfileExtractHint(text: string): boolean {
  if (isRoleplayRequest(text)) return false;
  return PROFILE_EXTRACT_HINT_RE.test(text ?? "");
}

/**
 * 未来个人事件预筛（§3.5）：只有原文出现这类词，才在统一抽取里捎带 followUps 任务。
 * 与 PROFILE_EXTRACT_HINT_RE 同一个道理——普通闲聊不为了跟进抽取多付一份 prompt token。
 * 命中不等于一定要抽（判断交给 LLM 与落库闸门），漏命中只等于少一次跟进机会。
 */
export const FOLLOW_UP_EXTRACT_HINT_RE =
  /面试|考试|测验|答辩|汇报|提案|讲标|复诊|体检|看病|就诊|手术|检查|结果出|放榜|出分|出差|旅行|搬家|租房|退租|签约|交房|聚会|饭局|生日|纪念日|婚礼|满月|答辩|开庭|维权|退款|退货|理赔|面试的|要考|明天(有|去|要)|后天|周[一二三四五六日].{0,4}(去|有|面试|考试|开会)|下[周个]?(要|去|有)/;

export function isFollowUpExtractHint(text: string): boolean {
  return FOLLOW_UP_EXTRACT_HINT_RE.test(text ?? "");
}

/**
 * 画像操作输出段：只在调用方传了当前画像时拼进 system prompt。
 * 普通轮不拼——不增加日常对话的输入 token。
 */
const PROFILE_OPS_PROMPT = [

  "",
  "【附加任务·用户画像增量】除上面的 JSON 字段外，再输出 profileOps 数组：",
  '"profileOps":[{"op":"ADD|UPDATE|DELETE","section":"basic|location|interest|communication|note","line":"字段：值","match":"UPDATE/DELETE 时的旧条目定位关键词","evidenceQuote":"支撑这条的原文片段","confidence":0到1}]',
  "  // 只收录稳定、明确、用户本人自述的信息（称呼/身份/居住地/职业/长期偏好/沟通习惯/长期备注）；confidence 低于 0.6 或措辞含糊（可能/好像/大概）的不要写进 profileOps，系统不会落库",
  "  // section：basic=称呼/职业/年龄/公司/学历/技术栈/生日；location=居住与位置（居住地只写一个权威值，禁止同义行并存）；interest=兴趣与习惯；communication=沟通偏好；note=其他长期备注",
  "  // op：ADD=画像中不存在该事实；UPDATE=已有同类条目需修正（match 填旧条目定位关键词）；DELETE=旧条目已被否定或过时",
  // 2026-12-20 live 评估第二轮：仅写「line 必须是字段：值」模型仍会把偏好/沟通条目写成
  // 无前缀整句（「特别喜欢吃辣」「回答我简短点，先给结论」）→ 落库闸门无法判定字段直接丢。
  // 这里给出每个 section 的字段词表与逐条改写示例，让「字段：值」成为可照抄的硬契约。
  "  // 【line 硬契约】任何 section 的 line 都必须以「字段：值」开头，不允许无前缀整句：",
  "  //   interest 用 喜好：/忌口：/爱好：/过敏：/习惯： —— \"我特别喜欢吃辣，火锅是我的最爱\"→\"喜好：喜欢吃辣\"；\"我不吃香菜，闻到就难受\"→\"忌口：不吃香菜\"；\"我对花生过敏，别给我推荐带花生的菜\"→\"过敏：花生\"；\"我喜欢看科幻小说\"→\"爱好：喜欢看科幻小说\"",
  "  //   communication 用 沟通偏好：/禁忌话题： —— \"以后回答我简短点，先给结论\"→\"沟通偏好：回答我简短点，先给结论\"；\"以后别主动跟我提工作上的事\"→\"禁忌话题：别主动跟我提工作上的事\"",
  "  //   basic 用 姓名：/称呼：/年龄：/职业：/公司：/学历：/技术栈：/生日： —— \"我生日是1998年3月12日，别忘了\"→\"生日：1998年3月12日\"",
  "  //   location 固定用 居住地：；收入/薪资/存款/健康/感情等敏感内容归 note 用 备注： —— \"我月薪两万，年终奖大概六个月\"→\"备注：月薪两万\"（不要写进 basic，也不要拆成 月薪：/年终奖： 多个字段）",
  "  // 值直接截取用户原话片段（可去掉「以后/我觉得/请」，不要改写成概括词/同义词），不写解释、不写括号注释、不写整句；没有「字段：」前缀的整句会被系统丢弃",
  "  // 每条 op 必须带 evidenceQuote：从用户原话里逐字复制的一段（≤30字），能原样在对话文本中检索到",
  "  // 用户说「别忘了/记住/记一下」= 明确要求记住：句中的人名、生日、偏好等稳定信息必须提取，不能因为提醒语气跳过",
  "  // 只提取用户明确陈述、对未来对话仍有价值的稳定信息；寒暄/一次性任务/当下情绪（今天很累/最近很忙）/临时行程不提取；别人（我老公/我老婆/我朋友/我妈…）的信息不进 facts/profileOps（包括备注）",
  "  // 当下状态/情绪只属于对话事件记忆，不要为了画像而写进 profileOps；再提及时系统会自动刷新对应条目的时间锚",
  "  // 用户明确要求删掉/忘掉某字段（\"别记我住在哪了，删掉居住地\"）→ 同时输出 forget:[\"居住地\"] 与 profileOps:[{\"op\":\"DELETE\",\"section\":\"location\",\"line\":\"居住地\",\"match\":\"居住地\",\"evidenceQuote\":\"删掉居住地\"}]，不要写成 备注 的 ADD",
  "  // 疑问不是事实；助手话里的猜测、调侃、求证不是用户事实；与现有画像语义重复的不要重复输出",
  "  // 多值槽位（爱好/沟通偏好/备注/消费/饮食偏好）一条只写一个独立事实：已有画像里出现同义/近义表达时不要换个说法再 ADD；同一偏好优先写简洁规范短句，避免「喜欢X」与「用户喜欢X…」并存",
  "  // 临时状态（感冒/累了）、任务结果（比价/查询结果）、过期行程计划不进画像；居住地址只能写居住地，绝不能写进爱好/备注；未归类长句不要硬塞多值槽位",
  "  // 用户纠正旧信息时必须 DELETE 旧条目再 ADD 新值；身份类字段只在用户明确自述时写入",
  "  // 生命周期铁律：用户说「不做了/停了/戒了/不去了/不学了/不练了/不吃了/换掉了/不喜欢了/不再…了」等停止或改变信号时，必须对旧画像条目输出 UPDATE 或 DELETE（或 facts 的新值），绝不能把旧状态继续当成现状保留；活跃习惯（健身/运动/学习/打卡等）会按半衰期快速过期，用户再次提到仍在坚持时再输出 ADD/UPDATE 刷新确认时间",
  // 2026-12-31 派生字段禁存：年龄由生日派生（库内出现「生日：6月18」与「年龄：20岁」并存，
  // 年龄条目会随时间腐烂且与新对话冲突）。用户报年龄时若能推知出生年则记生日，否则记 备注；已有年龄条目在获得生日后 DELETE。
  "  // 派生字段禁存铁律：年龄不单独入库（可由生日派生）。用户说「我20岁」→ 若对话可推知出生年月则写 生日：，推不出就写 备注：今年20岁（带时间锚，不入 basic/年龄）；画像里已有 年龄： 条目且本次获得生日 → 输出 DELETE 年龄 + ADD 生日",
  "  // 无值得记录的信息时输出空数组",
].join("\n");

/**
 * 未来个人事件输出段（§3.5）：只在原文命中 FOLLOW_UP_EXTRACT_HINT_RE 时拼进 system，
 * 普通轮不付这份 token。
 */
const FOLLOW_UPS_PROMPT = [
  "",
  "【附加任务·未来个人事件】除上面的 JSON 字段外，再输出 followUps 数组（无则空数组）：",
  '"followUps":[{"event":"第三人称短句（≤24字，如 下午面试）","eventAt":"YYYY-MM-DDTHH:mm（按当前时间把「明天下午」换算成绝对时刻，只知日期就写 T00:00）","category":"interview|exam|medical|travel|move|party|birthday|legal|money|other","sensitivity":"normal|private","confidence":0到1}]',
  "  // 只收**用户本人**将来会发生、事后值得被问一句的一次性事件：面试/考试/答辩/复诊/体检/手术/出差/搬家/聚会/家人生日/开庭/等结果",
  "  // 已经发生的事（「我昨天面试了」）、日常安排（「中午吃饭」）、用户要求 Agent 做的事（「明天提醒我」是日程，不是跟进）都不收",
  "  // 助手建议/追问里提到的事件不算用户的事件；疑问句、假设（「要不要去体检」）不算",
  "  // eventAt 换算不出来就省略这个字段，不要编日期；同一句话里的同一件事只输出一次",
  "  // sensitivity：健康/看病/手术/感情/法律/财务纠纷=private，其余=normal",
].join("\n");

/**
 * 重要日子输出段（2026-12-24）：只在原文命中重要日子线索词时拼进 system。
 * 模型只做语义抽取（谁 + 什么日子 + 日期），合法性/归一/去重/幂等由落库侧校验。
 */
const IMPORTANT_DATES_PROMPT = [
  "",
  "【附加任务·重要日子】除上面的 JSON 字段外，再输出 importantDates 数组（无则空数组）：",
  '"importantDates":[{"name":"人物或事件名称（妈妈/爸爸/老婆/结婚纪念日…）","type":"birthday|anniversary|custom","date":"MM-DD（如 05-20；只知道年份也归一成 MM-DD）","calendar":"solar|lunar（农历生日/农历纪念日填 lunar，默认 solar）","sinceYear":"纪念日起始年份，可选（如 2020 年结婚填 2020）","relationship":"关系标签，可选（母亲/父亲/配偶…）","notes":"备注，可选","evidenceQuote":"逐字原文片段（≤30字）","confidence":0到1}]',
  "  // 只收用户明确说出具体日期的年度日子：某人的生日（「我妈生日是5月20号」）、纪念日（「结婚纪念日10月1号」）",
  "  // 没有明确日期（「我妈快过生日了」「下个月生日」）不要输出，不要编日期；疑问句/假设不收",
  "  // 具体到年（「1998年3月12日」）也只保留 MM-DD；名字用用户原话里的称谓（去掉「我/我的」前缀）",
  "  // 用户说「农历/阴历 X月X日」时 date 填农历月日并标 calendar=lunar；纪念日说了起始年（「2020年结婚」）填 sinceYear",
  "  // 同一件事只输出一次；用户本人自己的生日也可以输出（name 写「我」）",
].join("\n");

/** 待定事项输出段（2026-12-24）：只在原文命中待定线索词时拼进 system */
const PENDING_PLANS_PROMPT = [
  "",
  "【附加任务·待定事项】除上面的 JSON 字段外，再输出 pendingPlans 数组（无则空数组）：",
  '"pendingPlans":[{"title":"事项短标题（≤20字，第三人称短句，如 请爸妈吃饭）","note":"补充说明，可选","evidenceQuote":"逐字原文片段","confidence":0到1}]',
  "  // 只收用户提到、但还没定具体时间的约定/计划（「周末请爸妈吃饭，还没定时间」「找时间和小林看展」）",
  "  // 已经定好时间的安排不收（那归日程）；日常随口一说（「回头一起吃饭」没有具体对象/事项）不收",
].join("\n");

export function isMemoryUnifiedExtractEnabled(): boolean {
  const raw = process.env.AGENT_MEMORY_UNIFIED_EXTRACT_ENABLED?.trim();
  if (raw === undefined || raw === "") return true;
  return raw === "1" || raw === "true" || raw === "yes";
}

const SYSTEM_PROMPT = [
  "你是记忆理解处理器，一次完成四件事，输出严格 JSON（不要任何其他文字）：",
  "{",
  '"decision":"remember|decay|reject",  // remember=值得长期记住；decay=临时上下文（近期有用、过期即弃）；reject=寒暄/日常琐事/重复/敏感',
  '"scores":{"persistence":0到1,"frequency":0到1,"emotion":0到1,"impact":0到1,"certainty":0到1},  // 五维独立打分：持久性/复现频率/情感强度/影响范围/确定性（明确陈述≈0.9，猜测/听说/可能≈0.2）',
  '"importance":0到1,  // 你的综合判断（系统会按五维加权重算并裁决）',
  '"semanticClass":"事实|偏好|计划|人物|事件|其他",',
  '"memories":[{"text":"自包含、可长期召回的记录","claim":"归一事实句","evidenceQuote":"支持该记录的完整用户原句"}],',
  "  // 保留语气与性质：「我老婆是刘浩存」→「用户半开玩笑地自称老婆是明星刘浩存（粉丝式称呼）」，而不是「用户的老婆是刘浩存」",
  "  // claim 与 text 的分工：text 保留语气/性质/上下文（可能接近引文）；claim 是**去掉口语噪声的第三人称归一陈述**（≤40字，可直接读给用户听），例：text「用户半开玩笑地自称老婆是明星刘浩存（粉丝式称呼）」→ claim「用户以粉丝式玩笑称呼刘浩存为老婆」。claim 必须能从 evidenceQuote 直接读出，不得引入原话没有的实体、否定或程度词；做不到就省略 claim。",
  '"understandings":[{"topic":"话题词（用原话核心称谓，如 老婆|工作|居住地）","note":"第三人称理解，保留语气与性质判断","kind":"literal|joke|fandom|figurative|preference|correction|other","confidence":0到1}]',
  "  // 明星/公众人物被冠亲属称谓（老婆/老公/女儿…）默认 kind=fandom，note 写明「粉丝式称呼，并非真实关系」（除非用户明确是真实关系）；玩笑/调侃/自嘲/反讽=joke（「我真是个大聪明，又把钥匙锁屋里了」→ topic:自嘲, kind:joke, note:用户在自嘲自己记性差）；比喻夸张=figurative；改口=correction（写明从什么改成什么）；字面陈述=literal",
  "  // 理解板块写入慎重（2026-12-31）：只输出可长期复用的理解（literal/preference/correction，confidence≥0.7）；自嘲、反讽、夸张玩笑、粉丝式调侃、比喻、临时情绪一律不要输出 understandings（它们留在 memories 的引文里即可），更不得把一次玩笑/角色扮演要求写成长期偏好；若模型仍输出 joke/fandom/figurative/other，系统会拒收，不进理解档案",
  '"facts":[{"field":"档案字段名","value":"确定值","temporal":"current|past|upcoming","eventTime":"时间线索或省略","validFrom":"YYYY-MM-DD 或 YYYY-MM","validTo":"同上或省略","confidence":0到1}]',
  '"relations":[{"subject":"主体实体名（必须逐字取自该发言的发言人名/主体原文；用户本人未给名写 我）","predicate":"关系或属性（朋友/同事/老板/职业/公司/喜欢/宠物/配偶/参加/居住 或简短英文）","object":"宾语实体或核心名词短语（必须从原句逐字截取连续原文，禁止翻译！英文原句就写英文短语如 LGBTQ support group）","evidenceQuote":"包含该宾语的逐字原句","validFrom":"可选YYYY-MM"}]',
  "  // 只收用户自身的字面陈述：我叫X→姓名:X；请叫我X→称呼:X；我住X→居住地:X；我是做后端的→职业:后端开发；我用TS和Python→技术栈:TypeScript和Python；我收拾得快20分钟就能出门→出门准备:20分钟；我喜欢看科幻小说，最喜欢三体→爱好:科幻小说（value 只写核心名词，不要把后半句评价拼进去）",
  "  // 【时态铁律】temporal 必填：现状（住/是/在做）→current；以前/之前/曾经/小时候/搬走了→past（「我以前住浙江」→居住地:浙江,past,eventTime:以前）；「我老家在浙江/我籍贯是浙江/我出生在浙江」→居住地:浙江,past,eventTime:老家（不要用「老家/籍贯」当字段名）；【双值铁律】同一句同时给出过去与现状（「以前在杭州，现在搬来兴义了」/「以前住杭州，上个月搬到兴义了」/「我现在住成都，我老家在浙江」）→必须两条都输出：旧值/past + 新值/current，不能只写现状；多值属性（技术栈/爱好）把用户提到的值连起来写成一个值（TypeScript和Python），不要用 / 分隔；未来长期状态变更（下月搬去成都/明年换工作/毕业后去深圳）→upcoming + validFrom，不算已发生、不覆盖现状；临时行程（周末去上海玩/下周出差）不进 facts（属 plan/decay）",
  "  // 【证据铁律】计划不得写成已发生：「我要搬去成都」只能 upcoming，除非「我已经搬过来了/我到了」；validFrom/validTo 只写用户明确给出的时间，把去年/上个月按给定当前时间换算成绝对时间，至今→省略 validTo，无法确定就省略，不要编日期",
  "  // 疑问/玩笑/粉丝式称呼/比喻/假设不进 facts；助手建议昵称且用户沉默/继续聊天不算接受，只有用户明确认可才可记录称呼。身份姓名与希望被叫的称呼分别记录为姓名、称呼。",
  "  // 【称呼方向铁律】「喊我X/叫我X/以后叫我X/称呼我X」= 用户指定 Agent 对用户的称呼 → 称呼:X（方向 Agent→用户，X 是喊用户的那个称呼）。绝不能反向写成「用户把助手称作X/用户称呼助手为X」，这类反向描述也不进 memories/understandings",
  "  // field 只允许规范档案字段（称呼|姓名|年龄|生日|居住地|家乡|职业|公司|工作地|学历|技术栈|爱好|饮食偏好|忌口|作息|健康|沟通偏好|禁忌话题|宠物|计划|持仓|消费|收入|备注|出门准备 等固定短字段名，≤6 字）；「我20分钟就能出门/我收拾要半小时」→ 出门准备:20分钟|30分钟，value ≤20 字并改写成无主语短值（我在兴义→居住地:兴义），禁止以「我/我的/我在」开头；用户更正旧信息时输出新值（字段级覆盖由系统完成）；无法归入规范字段的叙述不要写进 facts（一次性琐事/描述句/第三方闲聊都不进长期画像）",
  '"forget":["字段名"],  // 仅用户明确要求忘掉/清除档案字段时输出（「别记我住哪了」→["居住地"]），拿不准就不删；与 facts 同轮冲突时以 forget 为准',
  '"referents":[{"role":"称谓","name":"人名","confidence":0到1}],',
  "  // 用户用角色/亲属称谓指代具体人物：「我老婆是刘浩存」→ role:老婆 name:刘浩存；粉丝式称呼同样输出——只记录「用户这么指代」，不断言真实关系；role 用原话称谓（≤12 字），name 是能唯一定位的专名/人名（≤40 字，泛指如「我妈」不输出）；无则空数组",
  '"corrections":[{"oldClaim":"被纠正的旧陈述","newClaim":"纠正后的新陈述"}]  // 用户明确否认/更正既有信息时才有',
  "}",
  "规则：memories 合并重复信息、拒绝寒暄；",
  "归属铁律：Assistant 话中的「我」指 Agent、「你」指用户——Agent 的自述/建议/行为（订了票/推荐了X）绝不进 facts、memories、understandings，它们只记录用户；助手说「喊你X/叫你X」是 Agent 对用户的称呼（方向 Agent→用户），不得反写成用户对 Agent 的称呼；",
  "【先判断这段话在对话中的性质——必须结合对话上下文与助手回应，再决定写不写】",
  "  // 自述：用户认真陈述关于自己的稳定事实/偏好/经历/关系 → 按板块抽取；",
  "  // 请求/指令：用户在让助手做事或换说法（「用老婆的语气跟我说话」「以后回答简短点」「叫我X」）→ 这轮是请求，不是用户身份或关系；请求里出现的角色、关系、称谓（老婆、老公、表弟、哥哥、弟弟…）绝不写成 facts/关系/理解，只有用户明确要求长期保持的称呼或说话方式才写「称呼」「沟通偏好」槽位；",
  "  // 玩笑/调侃/角色扮演/测试/反问/粉丝梗（结合上下文明辨）：任何长期板块（档案事实、画像条目、理解）都不写，最多留在 memories 里并保留「玩笑/扮演」语气；",
  "  // 转述第三方、疑问、情绪宣泄、临时状态（今天累/感冒/下雨）→ 不进任何长期板块；",
  "  // 上下文里助手的话只是语境（帮助判断指代与语气），不是用户事实、不能当证据；证据只能逐字取自本轮用户发言；",
  "【对用户的了解（understandings）】这是对「用户这个人稳定特点」的提炼：长期偏好、沟通风格、习惯、性格、在意的事；不是对单句的字面复述（那是 facts 的职责），也不是一时情绪/玩笑/请求。只收用户明确自述且跨会话仍成立的：kind 只用 preference（长期偏好/风格/习惯）、correction（推翻既有理解）、literal（没有档案槽位的稳定自我描述，如「我性子急」）；note 写具体可用的第三人称短句（≤50 字，例：用户自认急性子，做事想一步到位；用户很在意效率，铺垫太多容易不耐烦；用户对技术细节接受度高，喜欢直接看代码）；一轮最多 2 条；禁止复述 facts 已写的称呼/居住地/职业等槽位，禁止把请求、玩笑、粉丝梗、情绪写成理解；",
  "裁决基准：持久性与影响范围双低的琐事（天气/吃了什么/喝咖啡/寒暄/今天心情/感冒等临时身体状态/一次性的玩笑与角色扮演要求）必须 reject；今天的安排/临时事项 decay；只有长期有效且影响未来回答的信息才 remember；用户明确说「记住/别忘了/记一下」并给出个人信息（生日/姓名/偏好等）属于明确要求记住，必须 remember 并抽取对应 facts/画像，不得 reject；写入慎重：能写进长期板块的只有「用户本人明确自述、可长期复用」的档案事实/偏好/纠正，推测与一次性的小事一律不进长期画像；",
  "corrections 仅在否定/更正旧信息时输出（「不对，会议改到周三了」），旧陈述原文不确定时用最接近的概括。",
  "事实与关系三元组区分：facts 只放用户本人的档案字段（如用户本人居住地）；relations 放「某实体A —关系→ 实体B」以及「第三方人物自己的属性」（如 用户的朋友小林、小林在腾讯工作→{subject:'小林',predicate:'职业',object:'腾讯'}、小林喜欢摄影→{subject:'小林',predicate:'喜欢',object:'摄影'}）。第三方的人/宠物/同事关系必须进 relations（不要只放 memories），subject 写该实体名字或「我」，object 逐字取自原话（≤30字，不要整句），最多12条；只有纯闲聊没有任何关系信息时才输出空数组。",
  "证据契约：每条记忆、事实、关系三元组、理解、纠正、人物指代、跟进事件和附加画像操作都必须包含 evidenceQuote，逐字引用支持这条认识的完整用户原句（保留否定、条件和时间；不是助手发言、不是当前画像、不是你改写的句子）。没有证据就不输出。",
  "保留适用范围：有条件的偏好必须在 scope 写明条件并在 note/line 保留条件；禁止把一次请求上升为长期偏好，禁止从行为推断健康、收入、人格等敏感标签。",
  "  // 生命周期铁律：现状会变，旧的当前状态不能靠惯性保留。用户说「不健身了/停了/戒了/不去了/不学了/不练了/不吃了/换掉了/不喜欢了/不再…了」等停止或改变信号时，必须 DELETE/UPDATE 对应旧条目（如旧「爱好：健身」→ DELETE 或 UPDATE 为新状态），并在对应 facts/corrections 反映新值；对于健身/运动/学习/打卡等活跃习惯，只有用户明确表示当前仍在坚持时才写 ADD/UPDATE（刷新确认时间），不要从过去记录推断现在还在做",
  // 2026-12-31 派生字段禁存：年龄可由生日派生，单独存储会随时间腐烂（实测库内「生日：6月18」与「年龄：20岁」并存）。
  "  // 派生字段禁存：年龄不单独作为 facts/画像条目（可由生日派生）。用户报年龄时能推知出生年月则写 生日：，推不出则并入备注（带时间锚）；获得生日后对旧 年龄： 条目输出 DELETE。",
  "facts.changeKind：用户说过去记录本来就错了=correction；情况后来发生变化=update。temporal 无法确定时不要输出事实。",
].join("\n");

interface RawUnified {
  decision?: unknown;
  semanticClass?: unknown;
  importance?: unknown;
  scores?: unknown;
  memories?: unknown;
  corrections?: unknown;
  understandings?: unknown;
  facts?: unknown;
  relations?: unknown;
  forget?: unknown;
  referents?: unknown;
  profileOps?: unknown;
  followUps?: unknown;
  importantDates?: unknown;
  pendingPlans?: unknown;
}

function asStringArray(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((v): v is string => typeof v === "string")
    .map((s) => s.trim())
    .filter((s) => s.length >= 4)
    .slice(0, 8);
}

/**
 * 反向称呼断言（2026-11-12 称呼事故）：把「Agent 喊用户 X」写反成「用户把助手称作 X」。
 * 该条目一旦落库，召回后会被当成用户事实，回答会把称呼方向说反（「你叫我大哥」）。
 * 只拦「用户 → 助手」方向；「助手称呼用户为 X」是正确方向，放行。
 */
export function isReverseAddressClaim(text: string): boolean {
  const t = (text ?? "").toLowerCase();
  if (!t) return false;
  if (/(?:把|将|对)(?:助手|ai|agent|智能体)(?:称作|称为|叫做|叫|称呼|喊)/.test(t)) return true;
  if (/(?:称呼|称|叫|喊)(?:助手|ai|agent|智能体)(?:为|作)/.test(t)) return true;
  return false;
}

/** 从 LLM 输出剥 JSON（容忍 ``` 围栏与前后杂文；导出供测试） */
export function parseJsonObject(output: string): RawUnified | null {
  const fenced = output.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = fenced ? fenced[1]! : output;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  try {
    return JSON.parse(body.slice(start, end + 1)) as RawUnified;
  } catch {
    return null;
  }
}

function claimFields(raw: Record<string, unknown>): { evidenceQuote?: string; scope?: string; claim?: string } {
  const claim = typeof raw.claim === "string" ? raw.claim.trim().slice(0, 120) : "";
  return {
    ...(typeof raw.evidenceQuote === "string" ? { evidenceQuote: raw.evidenceQuote.trim().slice(0, 1000) } : {}),
    ...(typeof raw.scope === "string" ? { scope: raw.scope.trim().slice(0, 160) } : {}),
    ...(claim ? { claim } : {}),
  };
}

/** 导出供测试：结构规范化（决策校验/纠正项） */
export function normalize(raw: RawUnified): UnifiedExtraction | null {
  const decision =
    raw.decision === "remember" || raw.decision === "decay" || raw.decision === "reject"
      ? raw.decision
      : null;
  if (!decision) return null;

  const corrections = Array.isArray(raw.corrections)
    ? (raw.corrections as Array<Record<string, unknown>>)
        .map((c) => {
          const oldClaim = typeof c.oldClaim === "string" ? c.oldClaim.trim() : "";
          const newClaim = typeof c.newClaim === "string" ? c.newClaim.trim() : "";
          return oldClaim && newClaim ? { oldClaim, newClaim, ...claimFields(c) } : null;
        })
        .filter((c): c is UnifiedCorrection => c !== null)
        .slice(0, 3)
    : [];

  const understandings = Array.isArray(raw.understandings)
    ? (raw.understandings as Array<Record<string, unknown>>)
        .map((u) => {
          const topic = typeof u.topic === "string" ? u.topic.trim() : "";
          const note = typeof u.note === "string" ? u.note.trim() : "";
          if (!topic || !note) return null;
          // 落库守卫（2026-11-12）：反向称呼断言不得作为「理解」沉淀。
          if (isReverseAddressClaim(note)) return null;
          // 落库守卫（2026-10-20）：疑问句不是「理解」，别把用户的提问当事实沉淀。
          if (/[？?]\s*$/.test(note)) return null;
          const conf = Number(u.confidence);
          return {
            topic,
            note,
            ...claimFields(u),
            kind:
              typeof u.kind === "string" &&
              ["literal", "joke", "fandom", "figurative", "preference", "correction", "other"].includes(u.kind)
                ? u.kind
                : "other",
            ...(Number.isFinite(conf) ? { confidence: Math.max(0, Math.min(1, conf)) } : {}),
          } as UnifiedUnderstanding;
        })
        .filter((u): u is UnifiedUnderstanding => u !== null)
        .slice(0, 6)
    : [];

  const facts = Array.isArray(raw.facts)
    ? (raw.facts as Array<Record<string, unknown>>)
        .map((f) => {
          const field = typeof f.field === "string" ? f.field.trim() : "";
          const value = typeof f.value === "string" ? f.value.trim() : "";
          if (!field || !value) return null;
          // 记忆板块写入准入（2026-12-31）：facts 只收画像板块规范字段（槽位/白名单），
          // 模型自造的整句谓词不进长期事实。
          if (!isProfileBoardField(field)) return null;
          // 落库守卫（2026-10-20）：与 prompt「value 必须语义改写成无主语短值」的
          // 约定一致，但从"靠模型自觉"落成确定性兜底——第一人称主语（会让 prompt
          // 分不清「我」指谁）、含问号、超 20 字的都不是确定的档案字段值。
          if (/^(我|我的|我在)/.test(value) || /[？?]/.test(value) || value.length > 20) return null;
          // 落库守卫（2026-11-12）：称呼方向写反的值（用户称呼助手）不进档案。
          if (isReverseAddressClaim(value)) return null;
          const conf = Number(f.confidence);
          // 时态：只认 past/upcoming/current 三个字面值；其余（含缺失）按现状
          // 处理——兼容旧模型输出，同时不因偶发脏值把现状误判成历史/计划。
          const rawTemporal = typeof f.temporal === "string" ? f.temporal.trim().toLowerCase() : "";
          const temporal =
            rawTemporal === "past"
              ? ("past" as const)
              : rawTemporal === "upcoming"
                ? ("upcoming" as const)
                : ("current" as const);
          const rawEvent = typeof f.eventTime === "string" ? f.eventTime.trim() : "";
          const eventTime =
            rawEvent && !/^(null|undefined|none|未知)$/i.test(rawEvent)
              ? rawEvent.slice(0, 40)
              : "";
          // 结构化区间：只接受能解析成 ISO 前缀的字符串（YYYY / YYYY-MM / YYYY-MM-DD）；
          // 解析不了的丢弃——不把"大学毕业前"塞进一个日期字段里。
          const isoPoint = (v: unknown): string => {
            if (typeof v !== "string") return "";
            const t = v.trim();
            return /^\d{4}(?:[-/.]\d{1,2}){0,2}$/.test(t) ? t.slice(0, 10) : "";
          };
          const validFrom = isoPoint(f.validFrom);
          const validTo = isoPoint(f.validTo);
          return {
            field,
            value,
            ...claimFields(f),
            ...(f.changeKind === "correction" ? { changeKind: "correction" as const } : {}),
            temporal,
            ...(eventTime ? { eventTime } : {}),
            ...(validFrom ? { validFrom } : {}),
            ...(validTo ? { validTo } : {}),
            ...(Number.isFinite(conf) ? { confidence: Math.max(0, Math.min(1, conf)) } : {}),
          } as UnifiedFact;
        })
        .filter((f): f is UnifiedFact => f !== null)
        .slice(0, 6)
    : [];

  // 角色→人名指代映射（写时结构化，realtime 消解 O(1) 直查的来源）
  const referents = Array.isArray(raw.referents)
    ? (raw.referents as Array<Record<string, unknown>>)
        .map((r) => {
          const role = typeof r.role === "string" ? r.role.trim() : "";
          const name = typeof r.name === "string" ? r.name.trim() : "";
          if (!role || role.length > 12 || !name || name.length > 40) return null;
          const conf = Number(r.confidence);
          return {
            role,
            name,
            ...claimFields(r),
            ...(Number.isFinite(conf) ? { confidence: Math.max(0, Math.min(1, conf)) } : {}),
          } as UnifiedReferent;
        })
        .filter((r): r is UnifiedReferent => r !== null)
        .slice(0, 5)
    : [];

  // 字段级遗忘（Mem0 DELETE 语义）：只收用户明确要求的「忘掉X」，字段名限长。
  // 不走 asStringArray（其 ≥4 字过滤会误杀「称呼/生日」等 2-3 字段名）。
  // forget 不随 reject 丢弃——「别记我家在哪了」是动作指令不是记忆，常被判
  // reject（无价值琐事），但遗忘恰恰要在这轮执行
  const forget = !Array.isArray(raw.forget)
    ? []
    : (raw.forget as unknown[])
        .filter((f): f is string => typeof f === "string")
        .map((f) => f.trim().slice(0, 16))
        .filter(Boolean)
        .slice(0, 6);

  const scores = parseScores(raw.scores);

  // 未来个人事件（§3.5）：reject 轮不产出（寒暄/琐事里冒出的「明天面试」多半是复述
  // 别人的安排）；remember/decay 都保留——跟进事件天生是临时信息，不该被植入闸门顺带丢掉。
  const followUps = decision === "reject" ? [] : parseFollowUps(raw.followUps);
  // 重要日子 / 待定事项：动作性事实，不随 reject/decay 闸门丢弃（用户说「记住我妈生日5月20」
  // 可能整轮被判低分 reject，但这条信息本身必须进重要日子库）。
  const importantDates = parseImportantDates(raw.importantDates);
  const pendingPlans = parsePendingPlans(raw.pendingPlans);

  // 画像增量操作（仅在请求画像任务时出现）：严格字段校验，非法项丢弃。
  const profileOps: UnifiedProfileOp[] = Array.isArray(raw.profileOps)
    ? (raw.profileOps as unknown[])
        .map((item): UnifiedProfileOp | null => {
          if (!item || typeof item !== "object") return null;
          const o = item as Record<string, unknown>;
          const op = o.op === "ADD" || o.op === "UPDATE" || o.op === "DELETE" ? o.op : null;
          const section =
            o.section === "basic" ||
            o.section === "location" ||
            o.section === "interest" ||
            o.section === "communication" ||
            o.section === "note"
              ? o.section
              : null;
          const line = typeof o.line === "string" ? o.line.trim().slice(0, 80) : "";
          if (!op || !section) return null;
          if (op !== "DELETE" && !line) return null;
          const match = typeof o.match === "string" ? o.match.trim().slice(0, 60) : "";
          if (op !== "ADD" && !match) return null;
          const conf = Number(o.confidence);
          return {
            op, section, line, ...claimFields(o),
            ...(Number.isFinite(conf) ? { confidence: Math.max(0, Math.min(1, conf)) } : {}),
            ...(match ? { match } : {}),
          };
        })
        .filter((o): o is UnifiedProfileOp => o !== null)
        .slice(0, 8)
    : [];

  const memoryEvidence = (Array.isArray(raw.memories) ? raw.memories : []).flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const entry = item as Record<string, unknown>;
    return typeof entry.text === "string" && entry.text.trim().length >= 4 && !isReverseAddressClaim(entry.text)
      ? [{ text: entry.text.trim(), ...claimFields(entry) }] : [];
  }).slice(0, 8);
  const relations: UnifiedRelationTriple[] = [];
  if (decision !== "reject" && Array.isArray(raw.relations)) {
    for (const item of raw.relations as Array<Record<string, unknown>>) {
      if (!item || typeof item !== "object") continue;
      const subject = typeof item.subject === "string" ? item.subject.trim() : "";
      const predicate = typeof item.predicate === "string" ? item.predicate.trim() : "";
      const object = typeof item.object === "string" ? item.object.trim() : "";
      if (!subject || !predicate || !object || subject.length > 40 || predicate.length > 20 || object.length > 40) continue;
      if (/^(喜欢|爱好)$/.test(predicate) && object.length > 20) continue;
      relations.push({
        subject,
        predicate,
        object,
        ...(typeof item.evidenceQuote === "string" && item.evidenceQuote.trim() ? { evidenceQuote: item.evidenceQuote.trim() } : {}),
        ...(typeof item.validFrom === "string" && item.validFrom.trim() ? { validFrom: item.validFrom.trim() } : {}),
      });
      if (relations.length >= 12) break;
    }
  }

  return applyPromotionGate({
    decision,
    ...(typeof raw.semanticClass === "string" ? { semanticClass: raw.semanticClass } : {}),
    importance: clampImportance(raw.importance, decision),
    ...(scores ? { scores } : {}),
    memories:
      decision === "reject"
        ? []
        : [...asStringArray(raw.memories).filter((m) => !isReverseAddressClaim(m)), ...memoryEvidence.map((item) => item.text)].slice(0, 8),
    ...(memoryEvidence.length ? { memoryEvidence } : {}),
    corrections,
    understandings,
    facts,
    forget,
    referents,
    ...(followUps.length > 0 ? { followUps } : {}),
    ...(importantDates.length > 0 ? { importantDates } : {}),
    ...(pendingPlans.length > 0 ? { pendingPlans } : {}),
    ...(profileOps.length > 0 ? { profileOps } : {}),
    ...(relations.length > 0 ? { relations } : {}),
  });
}

/**
 * 未来个人事件的落库规范化（§3.5）。
 *
 * 抽出成独立函数有两个原因：① 跟进事件天然被判 `decay`（一次性、过后就过时），
 * 不能像 memories 那样被 reject/decay 闸门顺手丢掉——只有明确判 reject 的闲聊轮才作废；
 * ② 「宁缺勿滥」的验收线（误抽 ≤5%）由这里的一道道确定性闸把住，不靠模型自觉。
 */
export function parseFollowUps(raw: unknown): UnifiedFollowUp[] {
  if (!Array.isArray(raw)) return [];
  const categories = new Set([
    "interview",
    "exam",
    "medical",
    "travel",
    "move",
    "party",
    "birthday",
    "legal",
    "money",
    "other",
  ]);
  return raw
    .map((item): UnifiedFollowUp | null => {
      if (!item || typeof item !== "object") return null;
      const o = item as Record<string, unknown>;
      const event = typeof o.event === "string" ? o.event.replace(/\s+/g, " ").trim() : "";
      if (event.length < 2 || event.length > 40) return null;
      // 疑问句不是事件（「明天面试穿什么」交给常识问答，别晚上追一句「面试怎么样」）
      if (/[？?]$/.test(event)) return null;
      // 时刻只接受能解析的 ISO 前缀（YYYY-MM-DD[THH:mm]）；换算不出来就省略，
      // 由落库侧按「无锚点不跟进」处理——编一个日期的跟进比漏一次跟进更糟。
      const rawAt = typeof o.eventAt === "string" ? o.eventAt.trim().replace(" ", "T") : "";
      const eventAt = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2})?)?/.test(rawAt)
        ? rawAt.slice(0, 16)
        : "";
      const category =
        typeof o.category === "string" && categories.has(o.category.trim().toLowerCase())
          ? o.category.trim().toLowerCase()
          : "other";
      const conf = Number(o.confidence);
      if (Number.isFinite(conf) && conf < 0.5) return null;
      return {
        event,
        ...claimFields(o),
        ...(eventAt ? { eventAt } : {}),
        category,
        ...(o.sensitivity === "private" ? { sensitivity: "private" as const } : {}),
        ...(Number.isFinite(conf) ? { confidence: Math.max(0, Math.min(1, conf)) } : {}),
      };
    })
    .filter((f): f is UnifiedFollowUp => f !== null)
    .slice(0, 3);
}

/**
 * 重要日子的落库规范化（2026-12-24）：名称/日期/类型做确定性校验，非法丢弃。
 * 日期接受 MM-DD / M-D / YYYY-MM-DD / YYYY年M月D日，统一归一为 MM-DD。
 */
export function parseImportantDates(raw: unknown): UnifiedImportantDate[] {
  if (!Array.isArray(raw)) return [];
  const out: UnifiedImportantDate[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    // 口径统一（2026-12-25）：名称/日期/类型推断全部复用 important-date-extractor 的
    // canonical 实现，不再在此维护第二套月日解析与第一人称剥离规则。
    const name = normalizeImportantDateName(o.name);
    if (!name) continue;
    const dateRaw = typeof o.date === "string" ? o.date.trim() : "";
    const date = normalizeImportantDate(dateRaw);
    if (!date) continue;
    const conf = Number(o.confidence);
    if (Number.isFinite(conf) && conf < 0.5) continue;
    const type = inferImportantDateType(name, o.type);
    const calendar =
      o.calendar === "lunar" || /(?:农历|阴历|旧历)/.test(dateRaw) ? ("lunar" as const) : undefined;
    const sinceYearRaw = Number(o.sinceYear);
    const sinceYear =
      Number.isInteger(sinceYearRaw) && sinceYearRaw >= 1900 && sinceYearRaw <= 2100 ? sinceYearRaw : undefined;
    const key = `${type}|${name}|${date}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const relationship = typeof o.relationship === "string" ? o.relationship.trim().slice(0, 12) : "";
    const notes = typeof o.notes === "string" ? o.notes.trim().slice(0, 80) : "";
    out.push({
      name,
      type,
      date,
      ...(relationship ? { relationship } : {}),
      ...(notes ? { notes } : {}),
      ...(Number.isFinite(conf) ? { confidence: Math.max(0, Math.min(1, conf)) } : {}),
      ...(calendar ? { calendar } : {}),
      ...(sinceYear ? { sinceYear } : {}),
      ...(typeof o.evidenceQuote === "string" && o.evidenceQuote.trim()
        ? { evidenceQuote: o.evidenceQuote.trim().slice(0, 40) }
        : {}),
    });
    if (out.length >= 3) break;
  }
  return out;
}

/** 待定事项的落库规范化（2026-12-24） */
export function parsePendingPlans(raw: unknown): UnifiedPendingPlan[] {
  if (!Array.isArray(raw)) return [];
  const out: UnifiedPendingPlan[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const title = typeof o.title === "string" ? o.title.replace(/\s+/g, " ").trim().slice(0, 24) : "";
    if (title.length < 2) continue;
    if (/[？?]$/.test(title)) continue;
    const conf = Number(o.confidence);
    if (Number.isFinite(conf) && conf < 0.5) continue;
    if (seen.has(title)) continue;
    seen.add(title);
    const note = typeof o.note === "string" ? o.note.trim().slice(0, 80) : "";
    out.push({
      title,
      ...(note ? { note } : {}),
      ...(Number.isFinite(conf) ? { confidence: Math.max(0, Math.min(1, conf)) } : {}),
      ...(typeof o.evidenceQuote === "string" && o.evidenceQuote.trim()
        ? { evidenceQuote: o.evidenceQuote.trim().slice(0, 40) }
        : {}),
    });
    if (out.length >= 2) break;
  }
  return out;
}

/** 五维权重：持久性 > 影响范围 > 确定性 > 情感强度 > 频率（频率在单段文本里最不可观测） */
const SCORE_WEIGHTS: Array<{ key: keyof UnifiedScoreDimensions; weight: number }> = [
  { key: "persistence", weight: 0.3 },
  { key: "impact", weight: 0.25 },
  { key: "certainty", weight: 0.2 },
  { key: "emotion", weight: 0.15 },
  { key: "frequency", weight: 0.1 },
];

/** 五维加权综合分（0-1）——植入裁决与落库 importance 的唯一依据 */
export function compositeImportance(scores: UnifiedScoreDimensions): number {
  let total = 0;
  for (const { key, weight } of SCORE_WEIGHTS) {
    total += scores[key] * weight;
  }
  return Math.max(0, Math.min(1, total));
}

/** 解析五维分：任一维缺失/非法即视为整体缺失（回退旧的单分行为，兼容旧输出） */
function parseScores(raw: unknown): UnifiedScoreDimensions | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const out: Partial<UnifiedScoreDimensions> = {};
  for (const { key } of SCORE_WEIGHTS) {
    const num = Number(obj[key]);
    if (!Number.isFinite(num)) return null;
    out[key] = Math.max(0, Math.min(1, num));
  }
  return out as UnifiedScoreDimensions;
}

/**
 * 植入闸门（确定性代码裁决，防 LLM 手松把无用消息写进长期库）：
 *   - remember：综合分 < 无用线 → reject（连短期缓冲都不进）；
 *     综合分 < 植入线 或 持久性 < 下限 → decay（转瞬即逝的内容最多临时保留）；
 *   - decay：综合分 < 无用线 → reject（纯噪声不落库）；
 *   - reject：维持原判（敏感/重复不因高分翻案），仅把分数校准为综合分。
 * 无五维分（旧模型输出/旧测试夹具）时原样返回，行为与旧版完全一致。
 */
function applyPromotionGate(e: UnifiedExtraction): UnifiedExtraction {
  if (!e.scores) return e;
  const composite = compositeImportance(e.scores);
  const useless = getMemoryUselessThreshold();
  if (e.decision === "reject") return { ...e, importance: composite };
  if (composite < useless) {
    // 跟进事件与 memories 同进退：闸门判这一轮是噪声，就不留「事后问一句」的把柄
    return { ...e, decision: "reject", importance: composite, memories: [], followUps: [] };
  }
  if (e.decision === "remember") {
    const durableEnough =
      composite >= getMemoryPromoteThreshold() &&
      e.scores.persistence >= getMemoryPersistenceFloor();
    if (!durableEnough) return { ...e, decision: "decay", importance: composite };
  }
  return { ...e, importance: composite };
}

/**
 * importance 归一：LLM 缺失/非法时按 decision 推导缺省分
 * （remember=0.7 / decay=0.3），保证落库分数连续可比。
 */
function clampImportance(raw: unknown, decision: "remember" | "decay" | "reject"): number {
  const num = Number(raw);
  if (Number.isFinite(num)) return Math.max(0, Math.min(1, num));
  return decision === "remember" ? 0.7 : 0.3;
}

/** 最小 LLM 客户端外观（测试注入 fake；生产传 OpenAI 实例） */
export interface UnifiedLlmClient {
  chat: {
    completions: {
      create(args: {
        model: string;
        temperature: number;
        /** json_object 约束（2026-10-22）；fake 实现可忽略该字段 */
        response_format?: { type: "json_object" };
        messages: Array<{ role: string; content: string }>;
      }): Promise<{
        choices?: Array<{ message?: { content?: string | null } }>;
        usage?: { prompt_tokens?: number; completion_tokens?: number };
      }>;
    };
  };
}

/**
 * 单次 LLM 完成写入决策 + 记忆抽取 + 纠正识别。
 * 任何失败返回 null（调用方回退旧路径），绝不抛错、绝不阻塞写入主链路。
 * 4 字下限为纯卫生闸（挡"好的/哈哈"）：口语短句也可以很短，
 * 路由不看词表——识别交给 LLM。
 */
export async function extractUnified(
  text: string,
  opts?: {
    client?: UnifiedLlmClient;
    model?: string;
    now?: Date;
    actorId?: string;
    sessionId?: string;
    sourceRef?: string;
    sourceEventId?: string;
    sources?: EvidenceSource[];
    /**
     * 画像上下文：传入后同一次调用捎带 profileOps（当前画像 + 本轮对话交给同一 LLM）。
     * 不传则不拼画像段，普通轮输入体积不变。
     */
    profileContext?: { currentProfile: string };
    /**
     * 对话上下文（2026-12-31 根源修复）：真实对话那一刻的语境——本轮助手的回应（以及可得的
     * 相邻轮）。只用于判断语气、意图与指代（是自述还是请求/玩笑/扮演），**不是证据来源**：
     * grounding 仍只认 `text`（本轮用户发言），助手的话永远不会写成用户事实。
     */
    dialogueContext?: string;
    /**
     * 原始模型输出回调（评估录制用，2026-12-19）：`eval-memory-write --live --record`
     * 需要把真实输出写回夹具；只用于离线评估，生产不传。
     */
    onRawOutput?: (output: string) => void;
  },
): Promise<UnifiedExtraction | null> {
  const body = text.trim();
  if (!body || body.length < 4) return null;
  // 统一模型层：按 actor 绑定的用户模型解析；调用方显式注入 client（测试）则优先。
  const resolved = opts?.client
    ? null
    : (
        await import("../external-model/unified-llm.js")
      ).unifiedLlmClient(opts?.actorId);
  if (!opts?.client && !resolved) return null;
  const model = opts?.model ?? resolved?.config.model ?? "";
  const now = opts?.now ?? new Date();
  // 本地时区 ISO（+08:00 等）：相对时间换算要按用户墙钟，UTC 会差一天
  const tzMin = -now.getTimezoneOffset();
  const tzSign = tzMin >= 0 ? "+" : "-";
  const tzStr = `${tzSign}${String(Math.floor(Math.abs(tzMin) / 60)).padStart(2, "0")}:${String(Math.abs(tzMin) % 60).padStart(2, "0")}`;
  const nowIso = new Date(now.getTime() - tzMin * 60_000).toISOString().replace("Z", tzStr);

  try {
    const openai =
      opts?.client ??
      resolved!.client;
    // 画像任务仅在调用方显式提供当前画像时拼接，普通轮 system 不变。
    const profileCtx = opts?.profileContext;
    // 未来个人事件段（§3.5）：只在原文命中事件线索词时拼接——普通轮不为此多付 token。
    const followUpTask = isFollowUpExtractHint(body) ? FOLLOW_UPS_PROMPT : "";
    const importantDateTask = isImportantDateExtractHint(body) ? IMPORTANT_DATES_PROMPT : "";
    const pendingPlanTask = isPendingPlanExtractHint(body) ? PENDING_PLANS_PROMPT : "";
    const systemContent = [
      SYSTEM_PROMPT,
      ...(profileCtx ? [PROFILE_OPS_PROMPT] : []),
      ...(followUpTask ? [followUpTask] : []),
      ...(importantDateTask ? [importantDateTask] : []),
      ...(pendingPlanTask ? [pendingPlanTask] : []),
    ].join("");
    const dialogueCtx = (opts?.dialogueContext ?? "").replace(/\r\n/g, "\n").trim();
    const targetBlock = dialogueCtx
      ? `【对话上下文（只用于判断语气、意图与指代；不能作为事实证据，助手的话不是用户事实）】\n${dialogueCtx.slice(0, 2400)}\n\n【本轮用户发言（抽取对象；证据只能逐字取自这里）】\n${body.slice(0, UNIFIED_EXTRACTION_BODY_LIMIT)}`
      : `对话文本：\n${body.slice(0, UNIFIED_EXTRACTION_BODY_LIMIT)}`;
    const userContent = profileCtx
      ? `当前时间：${nowIso}\n\n【当前用户画像】\n${profileCtx.currentProfile.trim() || "（空）"}\n\n${targetBlock}`
      : `当前时间：${nowIso}\n\n${targetBlock}`;
    // json_object 约束（2026-10-22）：主路径 OpenAI 兼容端普遍支持；个别 provider
    // 不支持时按 400 降级重试一次（只丢格式约束，不丢抽取任务）。
    let response: {
      choices?: Array<{ message?: { content?: string | null } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    try {
      response = await openai.chat.completions.create({
        model,
        temperature: 0,
        response_format: { type: "json_object" },
        messages: [
          { role: "system", content: systemContent },
          { role: "user", content: userContent },
        ],
      });
    } catch (fmtErr) {
      const msg = fmtErr instanceof Error ? fmtErr.message : String(fmtErr);
      if (/400|response_format|json_object/i.test(msg)) {
        response = await openai.chat.completions.create({
          model,
          temperature: 0,
          messages: [
            { role: "system", content: systemContent },
            { role: "user", content: userContent },
          ],
        });
      } else {
        throw fmtErr;
      }
    }
    const output = response.choices?.[0]?.message?.content?.trim() ?? "";
    if (!output) return null;
    if (opts?.onRawOutput) {
      try { opts.onRawOutput(output); } catch { /* 录制回调失败不影响抽取 */ }
    }

    const { recordLlmUsageByChars } = await import("../services/llm-token-audit.js");
    recordLlmUsageByChars({
      stage: "memory_unified_extract",
      // 口径修复（2026-10-21）：此前只记用户文本（3~23 tok），漏掉 system prompt
      // 与模板，导致"记忆抽取很便宜"的错误判断。这里记录真实发往 API 的全部字符。
      inputChars: systemContent.length + userContent.length,
      outputChars: output.length,
      model,
      actorId: opts?.actorId,
      sessionId: opts?.sessionId,
      // 真 usage 优先（2026-10-22）：非流式调用天然带 usage，有真值不再按字符估算
      ...(response.usage
        ? {
            apiPromptTokens: response.usage.prompt_tokens,
            apiCompletionTokens: response.usage.completion_tokens,
          }
        : {}),
    });

    const normalized = normalize(parseJsonObject(output) ?? {});
    if (!normalized) return null;
    const grounded = groundUnifiedExtraction(normalized, body.slice(0, UNIFIED_EXTRACTION_BODY_LIMIT), opts);
    // 内部标记：本次确实捎带了当前画像（T1 已完成该事件的画像抽取），供 T2 去重记账。
    if (grounded && opts?.profileContext) grounded.profileContextApplied = true;
    return grounded;
  } catch (err) {
    const { recordExtractionFailure } = await import("../services/memory-write-metrics.js");
    recordExtractionFailure();
    console.warn(
      "[unified-extractor] 抽取失败（回退旧路径）:",
      err instanceof Error ? err.message : err,
    );
    return null;
  }
}
