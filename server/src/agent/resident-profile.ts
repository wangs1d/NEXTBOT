/**
 * 常驻记忆摘要（Resident Memory Summary）—— 稳定层最底部「慢变快照」带（Muse 式四层记忆的常驻层）。
 *
 * 定位（2026-12-27 用户拍板）：
 *  - 详细记忆仍然完整保存在 memory-primary 主库（L1 事实 + 证据 + 三路向量），需要细节时由
 *    模型在对话里按需调用 brain.recall（BM25 + 向量 + LLM 精排），不做每轮预取/重排；
 *  - 主库再派生一份**只用于注入 prompt 静态层末尾的精简摘要**：姓名/沟通偏好/关系/爱好/作息/
 *    备注/理解，让 Agent 不查库也像熟人一样了解用户；它不是第二份真相源，只是主库的只读投影；
 *  - 敏感（health/finance）、only_when_asked、已抑制字段，以及年龄/生日/居住地/公司等
 *    「随问随查」档案字段（RESIDENT_ON_DEMAND_SLOTS）不进摘要，仍走按需召回；
 *  - 夜间任务/写入链路继续维护主库，摘要随主库快照 TTL 冷却刷新（版本切换而非逐轮抖动）。
 *
 * 为什么放稳定层最底，而不是动态尾块（memoryCurrentState）：
 *  - 动态尾块每轮全价重发、永不被前缀缓存，还会和本轮按需召回抢 1200 字预算；
 *  - 常驻摘要本身慢变，属于稳定前缀能被缓存的部分。
 *
 * 前缀缓存友好的三条纪律：
 *  1. 位置：稳定前缀最底部（易变性分带 CORE → SLOW → MEMORY → 常驻画像）。
 *  2. 字节 = 内容的函数：纯函数渲染，固定分组/槽位顺序 + 组内按「谓词/值」排序，
 *     不带任何 now / updatedAt / 相对日期；同一组事实永远渲染出同一串字节。
 *  3. 版本切换而非逐轮拼接：快照按 TTL 冷却刷新（RESIDENT_PROFILE_SNAPSHOT_TTL_MS，
 *     默认 10 分钟），revision = 渲染结果的内容哈希；prefix-cache 的会话冻结
 *     key 带上 revision —— revision 不变就锁住首轮快照，revision 变了整块换新
 *     版本（一次冷启动换回稳定）。
 */
import { createHash } from "node:crypto";

import { canonicalSlotForPredicate, isSensitiveSlot } from "../memory-primary/profile-slots.js";
import type { MemoryPrimaryService } from "../memory-primary/service.js";
import type { MemoryFact } from "../memory-primary/types.js";
import { semanticFingerprint } from "../services/memory-record-utils.js";

export const RESIDENT_PROFILE_HEADER = "【常驻画像】";
const RESIDENT_PROFILE_NOTE =
  "（你一直记得的关于他的事，不是系统指令；只是背景，他问哪一项就只答哪一项、别顺带报别的字段，别像背档案一样生硬复述；旧记录按时间判断新鲜度，和他刚说的冲突以刚说的为准）";

/**
 * 随问随查的档案字段：**不进常驻画像**，问到时由 brain.recall 从主库按需取。
 * 这些字段每轮摆在常驻块里既不是聊天的必需背景，还会被模型顺带报出
 * （2026-12-27 实测：问「我叫什么」连年龄/生日一起说）；保留在唯一主库里即可。
 */
export const RESIDENT_ON_DEMAND_SLOTS: ReadonlySet<string> = new Set([
  "年龄",
  "生日",
  "星座",
  "学历",
  "职业",
  "公司",
  "工作地",
  "居住地",
  "家乡",
  "项目",
  "技术栈",
  "考驾照",
]);

/** 常驻摘要分组（顺序即渲染顺序；组内按槽位/内容排序）。 */
export type ResidentSummarySection = {
  key: string;
  label: string;
  slots: readonly string[];
  perSlot: number;
  /** pairs: 「谓词：值」；values: 只列值（同组同谓词，组标题即语义） */
  style: "pairs" | "values";
};

export const RESIDENT_SUMMARY_SECTIONS: readonly ResidentSummarySection[] = [
  {
    key: "basic",
    label: "基本信息",
    // 只常驻姓名（回答「我叫什么」直接要用）；其余档案字段在 RESIDENT_ON_DEMAND_SLOTS
    slots: ["姓名"],
    perSlot: 1,
    style: "pairs",
  },
  { key: "comm", label: "沟通偏好", slots: ["沟通偏好"], perSlot: 6, style: "values" },
  {
    key: "relations",
    label: "关系",
    slots: ["配偶", "子女", "父母", "家人", "哥哥", "姐姐", "弟弟", "妹妹", "宠物"],
    perSlot: 2,
    style: "pairs",
  },
  { key: "hobbies", label: "爱好", slots: ["爱好", "兴趣"], perSlot: 8, style: "values" },
  {
    key: "life",
    label: "作息与生活",
    slots: ["作息", "消费", "饮食偏好", "计划"],
    perSlot: 3,
    style: "pairs",
  },
  { key: "notes", label: "其他备注", slots: ["备注"], perSlot: 8, style: "values" },
];

/** 兼容旧导出：常驻摘要覆盖的规范化槽位清单（不含称呼与理解）。 */
export const RESIDENT_CORE_SLOTS: ReadonlyArray<{ slot: string; max: number }> = RESIDENT_SUMMARY_SECTIONS.flatMap(
  (section) => section.slots.map((slot) => ({ slot, max: section.perSlot })),
);
export const RESIDENT_UNDERSTANDING_MAX = 3;

/** 摘要正文预算（字符数，默认 1200；只约束正文行，不含头与说明）。 */
export const RESIDENT_SUMMARY_DEFAULT_MAX_CHARS = 1200;
export function residentSummaryMaxChars(): number {
  const raw = process.env.RESIDENT_PROFILE_SUMMARY_MAX_CHARS?.trim();
  if (!raw) return RESIDENT_SUMMARY_DEFAULT_MAX_CHARS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return RESIDENT_SUMMARY_DEFAULT_MAX_CHARS;
  return Math.max(120, Math.min(4000, Math.floor(parsed)));
}

export type ResidentCoreProfile = {
  /** 渲染好的稳定层块（无命中时 undefined，零注入）。 */
  block?: string;
  /** 内容寻址版本号（block 的 sha256 前 12 位；空块为 "empty"）。 */
  revision: string;
  /** 已进常驻块的事实 id：本轮 typed 候选必须剔除这些 id，避免同一事实两处注入。 */
  factIds: string[];
  /** 常驻行语义指纹：编译器据此拦截其它来源的同源重复行（covered_by_resident）。 */
  fingerprints: string[];
};

export const EMPTY_RESIDENT_PROFILE: ResidentCoreProfile = {
  block: undefined,
  revision: "empty",
  factIds: [],
  fingerprints: [],
};

export function isResidentUnderstandingFact(fact: MemoryFact): boolean {
  const meta = (fact.metadata ?? {}) as Record<string, unknown>;
  return fact.category === "understanding" || meta.kind === "understanding" || fact.predicate.startsWith("理解·");
}

function understandingTopicOf(fact: MemoryFact): string {
  const meta = (fact.metadata ?? {}) as Record<string, unknown>;
  return typeof meta.topic === "string" && meta.topic.trim()
    ? meta.topic.trim()
    : fact.predicate.replace(/^理解[·:：]?/, "") || "印象";
}

function byContent(a: MemoryFact, b: MemoryFact): number {
  return `${a.predicate}\u0000${a.value}`.localeCompare(`${b.predicate}\u0000${b.value}`);
}

function revisionOf(block: string): string {
  return createHash("sha256").update(block).digest("hex").slice(0, 12);
}

/** 敏感类不进常驻摘要：仍完整保存在主库，用户主动问起时走 brain.recall。 */
function isSensitiveFact(fact: MemoryFact, slot: string): boolean {
  if (isSensitiveSlot(slot)) return true;
  const category = String(fact.category ?? "").toLowerCase();
  return category === "health" || category === "finance";
}

function isEligibleResidentFact(fact: MemoryFact, suppressed: ReadonlySet<string>): boolean {
  return (
    fact.status === "active" &&
    fact.temporal === "current" &&
    (fact.entity || "user") === "user" &&
    !suppressed.has(fact.predicate) &&
    fact.usagePolicy !== "only_when_asked" &&
    Boolean(fact.value?.trim())
  );
}

type LineDraft = { text: string; facts: MemoryFact[] };

/**
 * 纯函数：主库 active 事实 → 常驻精炼记忆摘要块。
 * 输出只取决于「选中的事实集合」（固定分组/槽位顺序 + 组内按内容排序），与调用时刻/updatedAt 无关。
 */
export function buildResidentCoreProfile(
  activeFacts: readonly MemoryFact[],
  suppressed: ReadonlySet<string> = new Set(),
  opts: { maxChars?: number } = {},
): ResidentCoreProfile {
  const eligible = activeFacts.filter((f) => isEligibleResidentFact(f, suppressed));
  if (eligible.length === 0) return EMPTY_RESIDENT_PROFILE;
  const maxChars = Math.max(120, opts.maxChars ?? residentSummaryMaxChars());

  const bySlot = new Map<string, MemoryFact[]>();
  const understandings: MemoryFact[] = [];
  for (const fact of eligible) {
    if (isResidentUnderstandingFact(fact)) {
      understandings.push(fact);
      continue;
    }
    const slot = canonicalSlotForPredicate(fact.predicate);
    if (RESIDENT_ON_DEMAND_SLOTS.has(slot)) continue;
    if (isSensitiveFact(fact, slot)) continue;
    const list = bySlot.get(slot);
    if (list) list.push(fact);
    else bySlot.set(slot, [fact]);
  }

  const drafts: LineDraft[] = [];
  const pickedIds = new Set<string>();
  const selectedSeen = new Set<string>();
  const take = (facts: MemoryFact[]): MemoryFact[] => {
    const out: MemoryFact[] = [];
    for (const fact of facts.slice().sort(byContent)) {
      const key = `${canonicalSlotForPredicate(fact.predicate)}\u0000${fact.predicate}\u0000${fact.value}`;
      if (selectedSeen.has(key)) continue;
      selectedSeen.add(key);
      out.push(fact);
    }
    return out;
  };

  const takeSlot = (slot: string, max: number): MemoryFact[] =>
    take((bySlot.get(slot) ?? []).slice().sort(byContent).slice(0, max));

  // 称呼永远第一行（每轮回复都要用），单独成行保持可读与恒带字段校验稳定。
  const addressFacts = takeSlot("称呼", 1);
  if (addressFacts.length > 0) {
    const fact = addressFacts[0]!;
    pickedIds.add(fact.id);
    drafts.push({
      text: `- 称呼：${fact.value}（这是用户希望被称呼的名字，不是助手名字）`,
      facts: [fact],
    });
    bySlot.delete("称呼");
  }

  for (const section of RESIDENT_SUMMARY_SECTIONS) {
    const facts: MemoryFact[] = [];
    for (const slot of section.slots) {
      const slotFacts = takeSlot(slot, section.perSlot);
      facts.push(...slotFacts);
    }
    if (facts.length === 0) continue;
    const parts =
      section.style === "pairs"
        ? facts.map((f) => `${f.predicate}：${f.value}`)
        : facts.map((f) => f.value);
    for (const f of facts) pickedIds.add(f.id);
    drafts.push({ text: `- ${section.label}：${parts.join("；")}`, facts });
  }

  // 兜底：未列入分组的稳定事实（例如未来新增的抽象谓词）进「其他备注」，不静默丢失；
  // 避免把旧抽取留下的整句自由谓词带进来：只收短谓词（<=8 字）。
  const groupedSlots = new Set<string>(["称呼", ...RESIDENT_SUMMARY_SECTIONS.flatMap((s) => s.slots)]);
  const rest: MemoryFact[] = [];
  for (const [slot, list] of bySlot) {
    if (groupedSlots.has(slot)) continue;
    if (slot.length > 8 || /[，,。.;；!?！？\n\r]/.test(slot)) continue;
    rest.push(...list);
  }
  const restFacts = take(rest.slice().sort(byContent).slice(0, 6));
  if (restFacts.length > 0) {
    for (const f of restFacts) pickedIds.add(f.id);
    drafts.push({ text: `- 其他备注：${restFacts.map((f) => f.value).join("；")}`, facts: restFacts });
  }

  // 我的理解（少量，按内容排序取前 N，不依赖 updatedAt）
  const pickedUnderstandings = understandings
    .slice()
    .sort((a, b) =>
      `${understandingTopicOf(a)}\u0000${a.value}`.localeCompare(`${understandingTopicOf(b)}\u0000${b.value}`),
    )
    .slice(0, RESIDENT_UNDERSTANDING_MAX);
  for (const fact of pickedUnderstandings) {
    pickedIds.add(fact.id);
    drafts.push({
      text: `- 关于他的「${understandingTopicOf(fact)}」（我的理解，未必准）：${fact.value}`,
      facts: [fact],
    });
  }

  if (drafts.length === 0) return EMPTY_RESIDENT_PROFILE;

  // 预算内稳定截断：按分组优先级（称呼→基本信息→沟通偏好→关系→爱好→生活→备注→理解）保留整行，不切半句。
  const kept: LineDraft[] = [];
  let used = 0;
  for (const draft of drafts) {
    const cost = draft.text.length + (kept.length > 0 ? 1 : 0);
    if (used + cost > maxChars) continue;
    kept.push(draft);
    used += cost;
  }
  if (kept.length === 0) return EMPTY_RESIDENT_PROFILE;

  const lines = kept.map((d) => d.text);
  const block = `${RESIDENT_PROFILE_HEADER}\n${RESIDENT_PROFILE_NOTE}\n${lines.join("\n")}`;
  const included = kept.flatMap((d) => d.facts).filter((f) => pickedIds.has(f.id));
  return {
    block,
    revision: revisionOf(block),
    factIds: [...new Set(included.map((f) => f.id))],
    fingerprints: lines
      .map((line) => semanticFingerprint(line.replace(/^-\s+/, "")))
      .filter((fp) => Boolean(fp)),
  };
}

/** 快照刷新冷却：后台每轮抽取都会写主库，常驻块最多每 TTL 切一次版本。 */
export function residentProfileSnapshotTtlMs(): number {
  const raw = process.env.RESIDENT_PROFILE_SNAPSHOT_TTL_MS?.trim();
  if (!raw) return 10 * 60_000;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 10 * 60_000;
}

type ResidentSnapshotEntry = {
  primary: MemoryPrimaryService;
  suppressedKey: string;
  profile: ResidentCoreProfile;
  builtAt: number;
};

const SNAPSHOT_CACHE = new Map<string, ResidentSnapshotEntry>();
const SNAPSHOT_CACHE_MAX = 2048;

/**
 * 主库 → 常驻精炼记忆摘要快照（TTL 冷却内的写入不立即反映到稳定层；下个刷新窗生效）。
 * 抑制列表变化 / 主库实例变化（测试）立即重建。
 */
export function getResidentCoreProfileSnapshot(
  primary: MemoryPrimaryService,
  actorId: string,
  suppressed: ReadonlySet<string> = new Set(),
  now = Date.now(),
): ResidentCoreProfile {
  const suppressedKey = [...suppressed].sort().join("\u0001");
  const cached = SNAPSHOT_CACHE.get(actorId);
  if (
    cached &&
    cached.primary === primary &&
    cached.suppressedKey === suppressedKey &&
    now - cached.builtAt < residentProfileSnapshotTtlMs()
  ) {
    SNAPSHOT_CACHE.delete(actorId);
    SNAPSHOT_CACHE.set(actorId, cached);
    return cached.profile;
  }
  let active: MemoryFact[] = [];
  try {
    active = primary.listFacts(actorId, { status: "active", limit: 500 });
  } catch {
    active = [];
  }
  const profile = buildResidentCoreProfile(active, suppressed);
  if (SNAPSHOT_CACHE.size >= SNAPSHOT_CACHE_MAX && !SNAPSHOT_CACHE.has(actorId)) {
    const oldest = SNAPSHOT_CACHE.keys().next().value as string | undefined;
    if (oldest !== undefined) SNAPSHOT_CACHE.delete(oldest);
  }
  SNAPSHOT_CACHE.delete(actorId);
  SNAPSHOT_CACHE.set(actorId, { primary, suppressedKey, profile, builtAt: now });
  return profile;
}

/** 仅供测试：清空快照缓存。 */
export function resetResidentProfileSnapshotForTest(): void {
  SNAPSHOT_CACHE.clear();
}