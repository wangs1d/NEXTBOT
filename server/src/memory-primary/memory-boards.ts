/**
 * 记忆板块分源（Memory Boards）——长期记忆的「板块地图 + 写入准入」单一入口。
 *
 * 参照人类记忆的分工，把 Agent 对用户的记忆拆成互不混写的板块，每一块
 * 有自己的数据源、写入者与准入规则（2026-12-31 用户拍板：板块分源、写入慎重）：
 *
 *   ┌──────────┬──────────────────────┬──────────────────────────────────────┐
 *   │ 板块      │ 人类记忆类比           │ 存储 / 写入规则                       │
 *   ├──────────┼──────────────────────┼──────────────────────────────────────┤
 *   │ persona  │ 本性 / 价值观          │ 冻结文档 SOUL.md，**不接受任何记忆写入**│
 *   │          │                      │ 只能人工编辑；记忆、画像、理解都不得改写  │
 *   ├──────────┼──────────────────────┼──────────────────────────────────────┤
 *   │ profile  │ 语义记忆：我是谁        │ memory-primary facts 的规范画像槽位     │
 *   │          │                      │ 只收 PROFILE_SLOTS / 白名单备注字段；   │
 *   │          │                      │ 自动写入必须有用户原话证据；不接受推测    │
 *   ├──────────┼──────────────────────┼──────────────────────────────────────┤
 *   │ insight  │ 推断 / 印象            │ 理解档案（predicate=理解·X）            │
 *   │          │                      │ 只收 durable kind（literal/preference/  │
 *   │          │                      │ correction）且高置信；玩笑/粉丝/比喻不落库│
 *   ├──────────┼──────────────────────┼──────────────────────────────────────┤
 *   │ episodic │ 情景记忆：发生过什么     │ memory_episodes / memory_events          │
 *   │          │                      │ 允许大量写入，默认 14 天过期、可衰减；    │
 *   │          │                      │ 夜间认不出槽位的长尾事实降级到这里        │
 *   ├──────────┼──────────────────────┼──────────────────────────────────────┤
 *   │ relation │ 关系 / 人物            │ memory_relations + 指代·role 映射        │
 *   ├──────────┼──────────────────────┼──────────────────────────────────────┤
 *   │ commit   │ 承诺 / 待办            │ commitments 表（时效状态机）             │
 *   └──────────┴──────────────────────┴──────────────────────────────────────┘
 *
 * 读侧（画像页、常驻画像）与写侧（统一写网关、理解档案、夜间巩固）共用本模块的
 * 谓词/种类判据，避免「写的时候放进来、读的时候再过滤」的两套口径。
 */

import type { MemoryFact } from "./types.js";
import { recognizedProfileSlot } from "./profile-slots.js";

export type MemoryBoardId = "persona" | "profile" | "insight" | "episodic" | "relation" | "commit";

export interface MemoryBoardDef {
  id: MemoryBoardId;
  title: string;
  /** 人类记忆类比 */
  analogy: string;
  /** 权威存储 */
  store: string;
  /** 允许的写入者（文档契约，不是运行时鉴权） */
  writers: string;
  /** 准入规则摘要 */
  admission: string;
}

export const MEMORY_BOARDS: Readonly<Record<MemoryBoardId, MemoryBoardDef>> = {
  persona: {
    id: "persona",
    title: "人格",
    analogy: "本性 / 价值观",
    store: "agent/SOUL.md（+ 账号副本 profile/soul/actors/<actor>/SOUL.md）",
    writers: "仅人工编辑（soul-doc 接口）；记忆写入一律禁止",
    admission: "冻结文档，不接受任何自动写入；展示时只拼名字、SOUL 正文、称呼",
  },
  profile: {
    id: "profile",
    title: "用户画像",
    analogy: "语义记忆：我是谁",
    store: "memory-primary facts（规范槽位）",
    writers: "用户自述（统一抽取/画像操作，带原话证据）、用户手动编辑",
    admission: "只收 PROFILE_SLOTS 规范槽位与固定备注白名单；必须有原话证据；不接受整句自由谓词",
  },
  insight: {
    id: "insight",
    title: "理解 / 洞察",
    analogy: "推断 / 印象",
    store: "memory-primary facts（category=understanding，predicate=理解·topic）",
    writers: "统一抽取（高置信）/ 用户手动修改",
    admission: "只收 literal/preference/correction 且 confidence≥0.7；玩笑/粉丝/比喻/一次情绪不落库，不入人设、不上画像页",
  },
  episodic: {
    id: "episodic",
    title: "情景记忆",
    analogy: "发生过什么",
    store: "memory_episodes / memory_events",
    writers: "对话事件、夜间长尾降级、记忆中心手动添加",
    admission: "允许大量写入；默认 14 天过期（可提升为 permanent）；只做召回证据，不冒充长期设定",
  },
  relation: {
    id: "relation",
    title: "关系 / 人物",
    analogy: "谁是谁 / 彼此什么关系",
    store: "memory_relations + 指代·role 映射",
    writers: "统一抽取的关系三元组（带原话）",
    admission: "只记录原话里出现的实体关系；推断的关系不写",
  },
  commit: {
    id: "commit",
    title: "承诺 / 待办",
    analogy: "答应了什么 / 要做什么",
    store: "commitments",
    writers: "跟进事件抽取 / 用户明确安排",
    admission: "时效性内容走状态机，不进画像、不长期保留",
  },
};

/**
 * 画像板块除 PROFILE_SLOTS 槽位外，固定允许的条目字段（白名单，非任意自由谓词）。
 * 维护纪律：新增字段必须同时是「长期、关于用户本人、可写进画像」的语义；
 * 一次性/描述性/第三方内容一律不进这张表，走情景记忆。
 */
export const PROFILE_BOARD_EXTRA_FIELDS: ReadonlySet<string> = new Set([
  "备注",
  "沟通偏好",
  "回复偏好",
  "语气风格",
  "技术栈",
  "项目",
  "创业方向",
  "考驾照",
  "创业",
  "消费",
  "喜好",
  "忌口",
  "禁忌话题",
  "习惯",
  "喜欢",
  "不喜欢",
  "公司地点",
  "办公地点",
  "学校",
  "毕业院校",
  "专业",
  "宠物昵称",
  "出门准备",
]);

/** 内部命名空间谓词：不由画像板块准入判断（各有自己的门）。 */
const INTERNAL_PREDICATE_PREFIXES: readonly string[] = ["指代·", "理解·"];

/** 谓词是否属于画像板块（规范槽位或固定白名单字段）。 */
export function isProfileBoardField(predicate: string): boolean {
  const raw = String(predicate ?? "").trim();
  if (!raw) return false;
  if (PROFILE_BOARD_EXTRA_FIELDS.has(raw)) return true;
  return recognizedProfileSlot(raw) !== null;
}

/** 内部命名空间谓词（指代· / 理解·）不走画像板块判据。 */
export function isInternalMemoryPredicate(predicate: string): boolean {
  const raw = String(predicate ?? "").trim();
  return INTERNAL_PREDICATE_PREFIXES.some((prefix) => raw.startsWith(prefix));
}

/** 理解档案事实判据（主库中 category=understanding / 理解· 前缀）。 */
export function isUnderstandingFact(fact: Pick<MemoryFact, "category" | "predicate" | "metadata">): boolean {
  const meta = (fact.metadata ?? {}) as Record<string, unknown>;
  return fact.category === "understanding" || meta.kind === "understanding" || String(fact.predicate ?? "").startsWith("理解·");
}

/** 可长期沉淀的理解种类：稳定的字面理解 / 偏好 / 纠正。 */
export const DURABLE_UNDERSTANDING_KINDS: ReadonlySet<string> = new Set(["literal", "preference", "correction"]);

/** 理解档案写入的最低置信度。 */
export const UNDERSTANDING_MIN_CONFIDENCE = 0.7;

export interface BoardAdmission {
  admit: boolean;
  board: MemoryBoardId;
  reason?: string;
}

/**
 * 自动写入（非人工）到画像板块的准入：
 *   - 必须是规范槽位或白名单字段；
 *   - 整句自由谓词（如夜间旧抽取留下的「雪景特别漂亮位于大山里」）拒收，
 *     调用方应把它降级到情景记忆（episodic）或直接丢弃。
 */
export function admitProfileFactWrite(input: {
  predicate: string;
  manual?: boolean;
  sourceRef?: string | null;
}): BoardAdmission {
  const predicate = String(input.predicate ?? "").trim();
  const manual = input.manual === true || /user-edit|manual|onboarding/i.test(String(input.sourceRef ?? ""));
  if (manual) return { admit: true, board: "profile" };
  if (isInternalMemoryPredicate(predicate)) return { admit: true, board: "profile" };
  if (isProfileBoardField(predicate)) return { admit: true, board: "profile" };
  return { admit: false, board: "profile", reason: "non_profile_board_field" };
}

/**
 * 理解档案写入准入：
 *   - 自动写入只收 durable kind（literal/preference/correction）且 confidence ≥ 0.7；
 *   - 玩笑 / 粉丝式 / 比喻 / 临时情绪（joke/fandom/figurative/other）一律不落理解档案，
 *     它们已经留在情景/对话原话里；
 *   - 人工编辑（memory-center 修改、用户自建）不受此限。
 */
export function admitUnderstandingWrite(input: {
  kind?: string | null;
  confidence?: number | null;
  manual?: boolean;
  sourceRef?: string | null;
}): BoardAdmission {
  const manual = input.manual === true || /user-edit|manual/i.test(String(input.sourceRef ?? ""));
  if (manual) return { admit: true, board: "insight" };
  const kind = String(input.kind ?? "other").trim().toLowerCase();
  if (!DURABLE_UNDERSTANDING_KINDS.has(kind)) {
    return { admit: false, board: "insight", reason: "non_durable_kind" };
  }
  const conf = Number(input.confidence);
  if (Number.isFinite(conf) && conf < UNDERSTANDING_MIN_CONFIDENCE) {
    return { admit: false, board: "insight", reason: "low_confidence" };
  }
  return { admit: true, board: "insight" };
}

/** 给一条主库事实归类所属板块（统计 / 读侧过滤共用）。 */
export function boardOfFact(
  fact: Pick<MemoryFact, "category" | "predicate" | "metadata">,
): MemoryBoardId | "legacy-freeform" {
  if (isUnderstandingFact(fact)) return "insight";
  if (isInternalMemoryPredicate(fact.predicate)) return "relation";
  if (isProfileBoardField(fact.predicate)) return "profile";
  return "legacy-freeform";
}
