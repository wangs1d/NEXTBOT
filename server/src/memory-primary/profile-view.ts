/**
 * 用户画像视图（Profile View）—— 不是独立存储，而是主库 L1 事实的投影视图。
 *
 * 单一事实源原则：关于「用户本人」的记忆就是主库里 entity='user' 的 active 事实。
 * 画像模块（画像面板 / profile.query 工具 / 画像类 prompt 注入）都从这里派生，
 * 不再各自读 structured_facts / USER_PROFILE.md / user_understanding 另起炉灶。
 *
 * 视图字段与画像页兼容：{ predicate, value, tag, slot, confidence, updatedAt, ... }
 */

import { TAG_LABELS, taxonomyTagFor, type ProfileTag } from "../agentic-memory/field-taxonomy.js";
import type { MemoryFact } from "./types.js";
import { normalizeValueKey, type MemoryPrimaryService } from "./service.js";
import { getMemoryWriteGateway } from "./write-gateway.js";
import { canonicalSlotForPredicate, profileTagForPredicate } from "./profile-slots.js";

export interface ProfileViewFact {
  id: string;
  predicate: string;
  slot: string;
  tag: ProfileTag;
  tagLabel: string;
  value: string;
  polarity: "positive" | "negative";
  temporal: string;
  pinned: boolean;
  confidence: number;
  usagePolicy: string | null;
  sensitive: boolean;
  updatedAt: string;
  observedAt: string;
  evidenceQuote?: string;
}

export interface ProfileView {
  actorId: string;
  facts: ProfileViewFact[];
  /** tag → 事实列表 */
  byTag: Record<string, ProfileViewFact[]>;
  /** slot → 事实列表 */
  bySlot: Record<string, ProfileViewFact[]>;
  generatedAt: string;
}

function firstEvidenceQuote(primary: MemoryPrimaryService, actorId: string, fact: MemoryFact): string | undefined {
  if (Array.isArray(fact.evidence) && fact.evidence.length > 0) return fact.evidence[0]?.quote;
  try {
    const rows = primary.getEvidence(actorId, fact.id);
    return rows.find((r) => r.quote)?.quote;
  } catch {
    return undefined;
  }
}

export function toProfileViewFact(primary: MemoryPrimaryService, actorId: string, fact: MemoryFact): ProfileViewFact {
  const tag = profileTagForPredicate(fact.predicate);
  const sensitive = tag === "finance" || tag === "health";
  const quote = firstEvidenceQuote(primary, actorId, fact);
  return {
    id: fact.id,
    predicate: fact.predicate,
    slot: canonicalSlotForPredicate(fact.predicate),
    tag,
    tagLabel: TAG_LABELS[tag] ?? tag,
    value: fact.value,
    polarity: fact.polarity,
    temporal: fact.temporal,
    pinned: !!fact.pinned,
    confidence: fact.confidence,
    usagePolicy: fact.usagePolicy ?? null,
    sensitive,
    updatedAt: fact.updatedAt,
    observedAt: fact.observedAt,
    ...(quote ? { evidenceQuote: quote } : {}),
  };
}

/** 主库 → 画像视图：只取当前有效（active、非 past）的用户事实；单值槽位天然唯一（主库唯一索引保证）。 */
export function buildProfileView(primary: MemoryPrimaryService, actorId: string): ProfileView {
  const active = primary.listFacts(actorId, { status: "active", limit: 500 });
  const facts = active
    .filter((f) => f.entity === "user" && f.temporal !== "past")
    .map((f) => toProfileViewFact(primary, actorId, f));
  const byTag: Record<string, ProfileViewFact[]> = {};
  const bySlot: Record<string, ProfileViewFact[]> = {};
  for (const f of facts) {
    (byTag[f.tag] ??= []).push(f);
    (bySlot[f.slot] ??= []).push(f);
  }
  return { actorId, facts, byTag, bySlot, generatedAt: new Date().toISOString() };
}

export interface ProfileViewQuery {
  tag?: string;
  keyword?: string;
}

/**
 * 画像视图查询（画像面板同步展示用，不做相关性匹配）：
 * - 指定 tag：按类目返回
 * - 带 keyword 的语义查询请走 queryProfileViewDynamic（动态 Query + BM25 + 向量 + Agent 精排）
 */
export function queryProfileView(primary: MemoryPrimaryService, actorId: string, q: ProfileViewQuery = {}): { view: ProfileView; facts: ProfileViewFact[]; matchedBy: "tag" | "all" } {
  const view = buildProfileView(primary, actorId);
  const tag = (q.tag ?? "").trim();
  if (tag && tag !== "all") return { view, facts: view.facts.filter((f) => f.tag === tag), matchedBy: "tag" };
  return { view, facts: view.facts, matchedBy: "all" };
}

/**
 * 动态画像查询（profile.query / 专家工具）：用自然语言 query 直接走统一召回内核，
 * 相关性完全由 BM25 + 向量混合检索与 Agent 精排决定，不维护槽位同义词/关键词规则；
 * 若指定 tag 则只在同类目画像事实里按检索排名取命中项。
 */
export async function queryProfileViewDynamic(
  primary: MemoryPrimaryService,
  actorId: string,
  q: ProfileViewQuery = {},
): Promise<{ view: ProfileView; facts: ProfileViewFact[]; matchedBy: "tag" | "search" | "all" }> {
  const view = buildProfileView(primary, actorId);
  const tag = (q.tag ?? "").trim();
  const keyword = (q.keyword ?? "").trim();
  const tagFacts = tag && tag !== "all" ? view.facts.filter((f) => f.tag === tag) : view.facts;
  if (!keyword) return { view, facts: tagFacts, matchedBy: tag && tag !== "all" ? "tag" : "all" };
  const { getMemoryRecallKernel } = await import("./recall-kernel.js");
  const result = await getMemoryRecallKernel(primary).recall({
    actorId,
    query: keyword,
    scene: "profile",
    limit: 24,
    includeEpisodes: false,
  });
  const byId = new Map(tagFacts.map((f) => [f.id, f]));
  const facts: ProfileViewFact[] = [];
  const seen = new Set<string>();
  for (const h of result.hits) {
    if (h.kind !== "fact" || !byId.has(h.id) || seen.has(h.id)) continue;
    seen.add(h.id);
    facts.push(byId.get(h.id)!);
  }
  // 指定 tag 且精排无命中时，同类目事实全部返回（画像页按类展示的兜底）
  if (facts.length === 0 && tag && tag !== "all") return { view, facts: tagFacts, matchedBy: "tag" };
  return { view, facts, matchedBy: "search" };
}
// ──────────────────────────────────────────────────────────────────────────
// USER_PROFILE.md 兼容投影：画像页 / prompt 读取的唯一来源是主库事实
//   - renderUserProfileMarkdown：主库 active 画像事实 → 旧版 markdown 形态（只读投影，不落盘）
//   - applyProfileMarkdownDiff：画像编辑接口提交的新 markdown → 与当前投影做行级 diff → 写主库
// ──────────────────────────────────────────────────────────────────────────

const PROFILE_SECTION_TITLES = ["基本信息", "居住与位置", "兴趣与习惯", "沟通偏好", "理解与印象", "备注"] as const;

const PROFILE_SECTION_BY_PREDICATE: Record<string, string> = {
  姓名: "基本信息", 称呼: "基本信息", 年龄: "基本信息", 生日: "基本信息", 星座: "基本信息",
  学历: "基本信息", 职业: "基本信息", 职位: "基本信息", 公司: "基本信息", 技术栈: "基本信息",
  项目: "基本信息", 专业: "基本信息", 毕业院校: "基本信息", 所在地: "基本信息",
  居住地: "居住与位置", 家乡: "居住与位置", 工作地: "居住与位置",
  爱好: "兴趣与习惯", 喜欢: "兴趣与习惯", 兴趣: "兴趣与习惯", 宠物: "兴趣与习惯", 饮食偏好: "兴趣与习惯", 作息: "兴趣与习惯",
  回复偏好: "沟通偏好", 语气风格: "沟通偏好", 沟通偏好: "沟通偏好", 沟通风格: "沟通偏好",
  持仓: "备注", 备注: "备注",
};

function isUnderstandingFact(fact: MemoryFact): boolean {
  const meta = (fact.metadata ?? {}) as Record<string, unknown>;
  return fact.category === "understanding" || meta.kind === "understanding" || fact.predicate.startsWith("理解·");
}

function understandingTopicOf(fact: MemoryFact): string {
  const meta = (fact.metadata ?? {}) as Record<string, unknown>;
  return typeof meta.topic === "string" && meta.topic.trim()
    ? meta.topic.trim()
    : fact.predicate.replace(/^理解[·:：]?/, "") || "印象";
}

export function profileSectionForFact(fact: MemoryFact): string | null {
  if (isUnderstandingFact(fact)) return "理解与印象";
  const meta = fact.metadata;
  const s = meta && typeof meta === "object" && typeof (meta as Record<string, unknown>).section === "string"
    ? String((meta as Record<string, unknown>).section)
    : "";
  if ((PROFILE_SECTION_TITLES as readonly string[]).includes(s)) return s;
  return PROFILE_SECTION_BY_PREDICATE[fact.predicate] ?? null;
}

function isProfileRawLine(fact: MemoryFact): boolean {
  const meta = fact.metadata as Record<string, unknown> | null;
  return !!(meta && meta.rawLine === true) || fact.predicate === "备注" || fact.predicate === "沟通偏好";
}

function renderProfileFactLine(fact: MemoryFact): string {
  if (isUnderstandingFact(fact)) return `- 关于「${understandingTopicOf(fact)}」的理解（推测，未必准）：${fact.value}`;
  if (isProfileRawLine(fact)) return `- ${fact.value}`;
  return `- ${fact.predicate}：${fact.value}`;
}

function profileFactSortKey(f: MemoryFact): string {
  return `${f.createdAt || ""}|${f.id}`;
}

/** 主库画像事实 → 旧版 USER_PROFILE.md 形态（只读投影，不写任何文件）。 */
export function renderUserProfileMarkdown(primary: MemoryPrimaryService, actorId: string): string {
  const active = primary.listFacts(actorId, { status: "active", limit: 1000 })
    .filter((f) => f.entity === "user" && f.temporal !== "past" && f.status === "active" && profileSectionForFact(f));
  const out: string[] = [
    "# 用户画像",
    "",
    `> 本文件由记忆主库实时投影（唯一事实源：memory-primary）。最后更新：${new Date().toISOString()}`,
    `> 用户标识：\`${actorId}\``,
    "",
  ];
  for (const title of PROFILE_SECTION_TITLES) {
    const facts = active.filter((f) => profileSectionForFact(f) === title).sort((a, b) => profileFactSortKey(a).localeCompare(profileFactSortKey(b)));
    out.push(`## ${title}`, "");
    if (facts.length > 0) {
      for (const f of facts) out.push(renderProfileFactLine(f));
    } else if (title === "沟通偏好") {
      // 不再写死「语气风格/回复偏好」系统样板行：没有真实事实就留空，避免被当成记住的偏好。
      out.push("- （暂无记录）");
    } else if (title === "基本信息") {
      out.push("- （待了解：称呼、所在地、职业等）");
    } else if (title === "居住与位置") {
      out.push("- （待了解：居住地、常去地点等）");
    } else if (title === "备注") {
      out.push("- （重要但不宜归类到以上的信息）");
    }
    out.push("");
  }
  return out.join("\n");
}

interface EditableProfileEntry {
  section: string;
  predicate: string;
  value: string;
  rawLine: boolean;
  text: string;
}

const HOLDING_LINE_RE = /^(?:持有|持仓|重仓|持股|拿着|买了|投资了)\s*[:：]?\s*(.+)$/;

/** 解析画像 markdown 里可编辑的 bullet 行（占位行/系统样板行不算事实）。 */
export function parseEditableProfileEntries(markdown: string): EditableProfileEntry[] {
  const out: EditableProfileEntry[] = [];
  let section = "";
  for (const raw of markdown.split(/\r?\n/)) {
    const line = raw.trim();
    const h = /^##\s+(.+)$/.exec(line);
    if (h) { section = h[1]!.trim(); continue; }
    if (!/^[-*]\s+/.test(line)) continue;
    const text = line.replace(/^[-*]\s+/, "").trim();
    if (!text || /^（.*）$/.test(text)) continue;
    if (/^(语气风格|回复偏好)\s*[：:]/.test(text)) continue; // 系统样板行
    if (!section) continue;
    const holding = HOLDING_LINE_RE.exec(text);
    if (holding) {
      out.push({ section, predicate: "持仓", value: holding[1]!.trim(), rawLine: false, text });
      continue;
    }
    const field = /^([^：:\s]{1,12})\s*[：:]\s*(.+)$/.exec(text);
    if (field) {
      out.push({ section, predicate: field[1]!.trim(), value: field[2]!.trim(), rawLine: false, text });
      continue;
    }
    // 自由文本行：按分区落成爱好/备注事实（保留原句）
    const predicate = section === "兴趣与习惯" ? "爱好" : section === "沟通偏好" ? "沟通偏好" : "备注";
    out.push({ section, predicate, value: text, rawLine: true, text });
  }
  return out;
}

/**
 * 画像编辑写回主库：比较「当前主库投影」与提交的新 markdown，行级 diff：
 *   - 同分区同谓词的值变化 → 写新值（网关自动把旧值退为历史）
 *   - 新行 → 写主库；删除行 → 按 factId 遗忘；自由文本按值精确匹配
 */
export function applyProfileMarkdownDiff(
  primary: MemoryPrimaryService,
  actorId: string,
  oldMarkdown: string,
  newMarkdown: string,
): { written: number; forgotten: number } {
  const oldEntries = parseEditableProfileEntries(oldMarkdown);
  const newEntries = parseEditableProfileEntries(newMarkdown);
  const keyOf = (e: EditableProfileEntry) => `${e.section}|${e.predicate}|${normalizeValueKey(e.value)}`;
  const oldKeys = new Set(oldEntries.map(keyOf));
  const newKeys = new Set(newEntries.map(keyOf));
  const removed = oldEntries.filter((e) => !newKeys.has(keyOf(e)));
  const added = newEntries.filter((e) => !oldKeys.has(keyOf(e)));
  const gateway = getMemoryWriteGateway(primary);
  let written = 0;
  let forgotten = 0;
  const active = primary.listFacts(actorId, { status: "active", limit: 1000 });
  const findFact = (e: EditableProfileEntry): MemoryFact | undefined => {
    const vk = normalizeValueKey(e.value);
    return active.find((f) => f.predicate === e.predicate && f.valueKey === vk && (profileSectionForFact(f) ?? e.section) === e.section)
      ?? active.find((f) => f.predicate === e.predicate && f.valueKey === vk);
  };
  // 谓词被更新（旧值删 + 新值加）时不遗忘旧值，交给网关写入时 supersede
  const addedPredicates = new Set(added.map((e) => `${e.section}|${e.predicate}`));
  for (const e of removed) {
    if (addedPredicates.has(`${e.section}|${e.predicate}`)) continue;
    const fact = findFact(e);
    if (!fact) continue;
    const r = primary.forget(actorId, { factId: fact.id, reason: "profile_manage_delete" });
    forgotten += r.forgottenFacts;
  }
  for (const e of added) {
    const outcome = gateway.writeFact(actorId, {
      entity: "user",
      predicate: e.predicate,
      value: e.value,
      polarity: "positive",
      temporal: "current",
      confidence: 1,
      sourceRef: "profile-manage:user-edit",
      metadata: { section: e.section, rawLine: e.rawLine, quote: e.text, origin: "profile_view" },
      manual: true,
    });
    if (outcome.ok) written += 1;
  }
  return { written, forgotten };
}
