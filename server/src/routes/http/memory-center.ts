// 手机端「记忆中心」聚合读写接口（记忆与画像架构优化方案 §8 / 第四阶段）
//
//   GET  /api/memory-center               统一读模型（revision + persona/profile/memories）
//   POST /api/memory/claims/:id/correct   {value} 语义纠正（事实 / 画像行 / 理解 / 长期记忆）
//   POST /api/memory/claims/:id/pin       {pinned?: boolean} 固定（自动学习不得覆盖）
//   POST /api/memory/claims/:id/suppress  {suppressed?: boolean} 暂不使用（软抑制）
//   POST /api/memory/claims/:id/forget    {scope?: "memory_only"|"all_projections", text?: string}
//
// 归属一律来自 request-actor（requireActor），不信任 body/query 的 actorId；读模型以
// memory-primary 为唯一权威源，旧 StructuredFactStore / 画像行仅作无主库时的兼容回退；
// 修改类操作按 actor 隔离（记忆生命周期），并在每个响应里回传最新 revision，客户端据此刷新。
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

import { requireActor } from "../../http/request-actor.js";
import { getMemoryComponents } from "../../agentic-memory/index.js";
import { actorIdVariants } from "../../agentic-memory/actor-key.js";
import { contentRevision, makeEvidence, type ClaimMetadata } from "../../agentic-memory/claim-metadata.js";
import { classifySensitiveText } from "../../agentic-memory/claim-sensitivity.js";
import {
  assignProfileSlots,
  classifyProfileCategories,
  type ProfileCategory,
  type ProfileSlot,
} from "../../agentic-memory/profile-category.js";
import { confidenceLabel } from "../../agentic-memory/effective-confidence.js";
import { getMemoryDocStore } from "../../agentic-memory/memory-doc.js";
import { getEventMemoryStore } from "../../agentic-memory/event-store.js";
import { getMemoryLifecycleService } from "../../agentic-memory/memory-lifecycle-controller.js";
import { getMemorySuppressionStore } from "../../agentic-memory/memory-suppression.js";
import { UserProfileAggregator } from "../../brain/user-profile-aggregator.js";
import {
  parseProfileLines,
  profileFilesRevision,
  readProfileMeta,
  updateProfileLineMeta,
} from "../../brain/profile-lines-meta.js";
import {
  ageInDays,
  freshnessScore,
  freshnessTier,
  inferFreshnessDomain,
  type FreshnessDomain,
  type FreshnessTier,
} from "../../agentic-memory/time-anchor.js";
import { isSoulDocOwner, readDispositionEntries, readSoulDocForUi } from "../../agent/soul-store.js";
import { getUserPreferences } from "./user-preferences.js";
import { ActorContextService, locationDisplayName } from "../../services/actor-context-service.js";
import { GeofenceService } from "../../services/geofence-service.js";
import { forgetMemoryTarget } from "../../services/memory-forget-service.js";
import {
  replaceManualFactsInPrimary,
  writeManualFactsToPrimary,
} from "../../memory-primary/index.js";
import { recordUserMemoryAction } from "../../services/memory-write-metrics.js";
import {
  extractImportFacts,
  importFactKey,
  sanitizeConfirmedFacts,
} from "../../services/memory-import.js";
import { deriveMilestones, type MemoryMilestone } from "../../services/memory-milestones.js";
import { getDailyJournalService } from "../../services/daily-journal-service.js";
import { deleteFollowUpsForActor, listFollowUps } from "../../services/followup-store.js";
import {
  parseFieldLine,
  profileFieldOfLabel,
} from "../../services/user-personalization/profile-fact-authority.js";
import { UserProfileStore } from "../../services/user-personalization/user-profile-store.js";

const SECTION_TITLE_TO_KEY: Record<string, string> = {
  基本信息: "basic",
  居住与位置: "location",
  兴趣与习惯: "interest",
  沟通偏好: "communication",
  备注: "note",
};
const SECTION_KEY_TO_TITLE: Record<string, string> = Object.fromEntries(
  Object.entries(SECTION_TITLE_TO_KEY).map(([title, key]) => [key, title]),
);

const RECENT_DAYS = 7;

type ClaimSourceType = "user_text" | "user_edit" | "observation" | "import";

interface MemoryCenterItem {
  id: string;
  claimId: string;
  type: "fact" | "line" | "understanding" | "candidate" | "observation";
  text: string;
  field?: string;
  topic?: string;
  section?: string;
  sectionTitle?: string;
  sourceType: ClaimSourceType;
  sourceLabel: string;
  evidenceCount: number;
  confidence: number | null;
  /** 人话置信度标签（第六阶段，不直接暴露模型分数） */
  confidenceLabel?: string;
  /** 置信度的中文依据（仅候选/待确认项带），回答「为什么这么确定」 */
  confidenceReasons?: string[];
  pinned: boolean;
  suppressed: boolean;
  sensitivity: "normal" | "private" | "restricted";
  firstSeenAt: string | null;
  lastConfirmedAt: string | null;
  /** 时间锚生命周期分层：hot / warm / cold / archive / unknown */
  freshness?: FreshnessTier;
  freshnessDomain?: FreshnessDomain;
  /** 动态新鲜度分值（0-1，按领域半衰期×复现次数连续衰减） */
  freshnessScore?: number;
  ageDays?: number;
  isNew: boolean;
  quotes?: string[];
  readOnly?: boolean;
  /** 画像分格（服务端权威：Agent 语义归类结果；前端不再用关键词猜）。 */
  category?: ProfileCategory;
  /** 画像唯一落位（服务端权威：alias / sprout / profile / archived / suppressed）。 */
  slot?: ProfileSlot;
}

function sensitivityOf(...parts: Array<string | null | undefined>): "normal" | "private" | "restricted" {
  return classifySensitiveText(...parts);
}

function sourceLabelOf(type: ClaimSourceType): string {
  switch (type) {
    case "user_edit":
      return "你在设置里填的";
    case "user_text":
      return "对话里你说的";
    case "observation":
      return "我观察到的";
    default:
      return "导入的";
  }
}

function sourceTypeOfMetadata(metadata: ClaimMetadata | undefined, fallbackSourceRef?: string | null): ClaimSourceType {
  const refs = [...(metadata?.evidence ?? []).map((e) => e.sourceRef ?? ""), fallbackSourceRef ?? ""];
  if (refs.some((ref) => /profile-manage|memory-center|user-edit/.test(ref))) return "user_edit";
  if ((metadata?.evidence?.length ?? 0) > 0) return "user_text";
  if (metadata?.epistemicStatus === "inferred") return "observation";
  // 没有证据链的历史行 / 旧投影：保守当作用户说过，不冒充观察
  return "user_text";
}

function manualMetadata(text: string, sourceRef: string, changeKind: "update" | "correction" = "correction"): ClaimMetadata {
  const evidence = makeEvidence(
    { id: `${sourceRef}:${randomUUID()}`, text, sourceRef, observedAt: new Date().toISOString(), role: "user" },
    text.trim(),
  );
  return {
    epistemicStatus: "self_reported",
    verification: "grounded",
    evidence: evidence ? [evidence] : [],
    changeKind,
    usagePolicy: "background",
  };
}

function memoryCenterKey(id: string, prefix: string): string {
  return id.startsWith(`${prefix}:`) ? id.slice(prefix.length + 1) : id;
}

function isRecent(iso: string | null): boolean {
  if (!iso) return false;
  const t = Date.parse(iso);
  return Number.isFinite(t) && Date.now() - t <= RECENT_DAYS * 24 * 60 * 60 * 1000;
}

type PrimaryLongTermRecord = {
  id: string;
  text: string;
  source: string;
  createdAt: string | null;
  updatedAt: string | null;
  importance: number | null;
  sensitivity: "normal" | "private" | "restricted";
  /** 导入事实的原始句子（存于 metadata.importedText），用于导入去重键匹配 */
  rawText?: string | null;
};

/** 长期记忆读模型：唯一权威 = memory-primary（active 事实 + active 情景）。 */
function primaryLongTermRecords(actorId: string, limit = 200): PrimaryLongTermRecord[] {
  const primary = getMemoryComponents().primary;
  if (!primary) return [];
  const out: PrimaryLongTermRecord[] = [];
  for (const fact of primary.listFacts(actorId, { status: "active", limit: 5000 })) {
    const text = `${fact.predicate}：${fact.value}`;
    out.push({
      id: `mem:fact:${fact.id}`,
      text,
      source: fact.sourceRef ?? "",
      createdAt: fact.createdAt ?? null,
      updatedAt: fact.updatedAt ?? null,
      importance: fact.pinned ? 1 : null,
      sensitivity: sensitivityOf(text),
      rawText: typeof (fact.metadata as Record<string, unknown> | null)?.importedText === "string"
        ? String((fact.metadata as Record<string, unknown>).importedText)
        : null,
    });
  }
  for (const episode of primary.listEpisodes(actorId)) {
    if (episode.status !== "active") continue;
    out.push({
      id: `mem:ep:${episode.id}`,
      text: episode.summary,
      source: "episode",
      createdAt: episode.createdAt ?? null,
      updatedAt: episode.updatedAt ?? null,
      importance: episode.salience ?? null,
      sensitivity: sensitivityOf(episode.summary),
    });
  }
  return out
    .sort((x, y) => String(y.updatedAt ?? y.createdAt ?? "").localeCompare(String(x.updatedAt ?? x.createdAt ?? "")))
    .slice(0, limit);
}

type OwnedPrimaryRecord =
  | { kind: "fact"; rawId: string; text: string; fact: import("../../memory-primary/types.js").MemoryFact }
  | { kind: "episode"; rawId: string; text: string; episode: import("../../memory-primary/types.js").MemoryEpisode };

/** 在 primary 主库分区内按统一 ID（mem:fact:/mem:ep: 或裸 id）定位一条可见记忆。 */
function findOwnedPrimaryRecord(actorId: string, id: string): OwnedPrimaryRecord | null {
  const primary = getMemoryComponents().primary;
  if (!primary) return null;
  const trimmed = id.trim();
  if (!trimmed) return null;
  const tryFact = trimmed.startsWith("mem:fact:") || !trimmed.startsWith("mem:ep:");
  const tryEpisode = trimmed.startsWith("mem:ep:") || !trimmed.startsWith("mem:fact:");
  if (tryFact) {
    const raw = trimmed.startsWith("mem:fact:") ? trimmed.slice("mem:fact:".length) : trimmed;
    const fact = primary.listFacts(actorId, { status: "all", limit: 5000 })
      .find((f) => f.id === raw && f.status !== "forgotten");
    if (fact) return { kind: "fact", rawId: fact.id, text: `${fact.predicate}：${fact.value}`, fact };
  }
  if (tryEpisode) {
    const raw = trimmed.startsWith("mem:ep:") ? trimmed.slice("mem:ep:".length) : trimmed;
    const episode = primary.listEpisodes(actorId, { includeExpired: true })
      .find((e) => e.id === raw && e.status !== "forgotten");
    if (episode) return { kind: "episode", rawId: episode.id, text: episode.summary, episode };
  }
  return null;
}

/** 聚合读模型：全部来自权威存储的只读投影，拿不到的数据源出空数组。 */
export async function buildMemoryCenter(actorId: string): Promise<Record<string, any>> {
  const components = getMemoryComponents();
  const factStore = components.factStore;
  const understandingStore = components.understandingStore;

  // 画像能力默认始终开启（自动记下 + 事后纠正/忘掉），不再有学习开关。
  // ── 人设：底层冻结文档只对白名单账号（SOUL_DOC_OWNERS）下发；普通用户只见处事层 ──
  const soulOwner = isSoulDocOwner(actorId);
  // 只下发人设可见段；`样子`（few-shot）留在 SOUL.md 里进系统提示词，不给前端。
  const soul = soulOwner ? readSoulDocForUi(actorId) : null;
  // 每个账号的 agent 名字不同：模板里的 {{AGENT_NAME}} 按该账号自己的名字替换后再下发；
  // 用户还没取名时不兜底产品名，含占位符的整句直接不下发。
  const selfName = getUserPreferences(actorId)?.agentProfile?.displayName?.trim() ?? "";
  const core: Array<Record<string, unknown>> = [];
  if (soul) {
    soul.sections.forEach((section, si) => {
      section.lines.forEach((line, li) => {
        if (!selfName && line.includes("{{AGENT_NAME}}")) return;
        core.push({
          id: `core:s${si}l${li}`,
          section: section.heading || "本我",
          text: selfName ? line.split("{{AGENT_NAME}}").join(selfName) : line,
          readOnly: true,
        });
      });
    });
  }
  const disposition = readDispositionEntries(actorId).map((entry) => ({
    key: entry.key,
    value: entry.value,
    editable: true,
  }));

  // ── 已确认：以 memory-primary 为唯一权威源；旧结构化事实/画像行只作无主库时的只读兼容投影 ──
  const nowIso = new Date().toISOString();
  const confirmed: MemoryCenterItem[] = [];
  const factFields = new Set<string>();
  const seenTexts = new Set<string>();
  const normText = (text: string): string => text.replace(/\s+/g, "").replace(/^[^：:]{1,14}[：:]/, "");
  const primary = components.primary;
  let primaryFacts: ReturnType<NonNullable<typeof primary>["listFacts"]> = [];
  if (primary) {
    try {
      primaryFacts = primary.listFacts(actorId, { status: "active", limit: 500 });
    } catch { /* ignore */ }
  }
  for (const fact of primaryFacts) {
    if (fact.temporal !== "current") continue;
    const factMeta = (fact.metadata ?? {}) as Record<string, unknown>;
    // 理解档案在主库里是 category=understanding 的 L1 事实，单独在 understandingNotes 展示，
    // 不再重复出现在「已确认事实」列表中。
    if (fact.category === "understanding" || factMeta.kind === "understanding") continue;
    const field = fact.predicate;
    const text = `${field}：${fact.value}`;
    const key = normText(text);
    if (factFields.has(field) && seenTexts.has(key)) continue;
    factFields.add(field);
    seenTexts.add(key);
    const metaObj = (fact.metadata ?? {}) as Record<string, unknown>;
    const sourceType = sourceTypeOfMetadata(undefined, fact.sourceRef);
    const confirmedAt = fact.updatedAt ?? fact.createdAt ?? null;
    const domain = inferFreshnessDomain(text);
    const climate = { domain, seenCount: 1, firstSeenAt: fact.createdAt ?? null };
    const quoteRows = Array.isArray(fact.evidence) ? fact.evidence : [];
    confirmed.push({
      id: `mem:fact:${fact.id}`,
      claimId: fact.id,
      type: "fact",
      field,
      section: "basic",
      sectionTitle: SECTION_KEY_TO_TITLE.basic,
      text,
      sourceType,
      sourceLabel: sourceLabelOf(sourceType),
      evidenceCount: Math.max(1, quoteRows.length),
      confidence: fact.confidence,
      confidenceLabel: confidenceLabel(fact.confidence),
      pinned: fact.pinned === true,
      suppressed: fact.usagePolicy === "only_when_asked",
      sensitivity: sensitivityOf(field, fact.value, typeof metaObj.category === "string" ? metaObj.category : undefined),
      firstSeenAt: fact.createdAt ?? null,
      lastConfirmedAt: confirmedAt,
      freshness: freshnessTier(confirmedAt, Date.now(), climate),
      freshnessDomain: domain,
      freshnessScore: freshnessScore(confirmedAt, Date.now(), climate) ?? undefined,
      ageDays: ageInDays(confirmedAt),
      isNew: isRecent(confirmedAt),
      quotes: quoteRows.map((e) => e.quote).filter(Boolean).slice(0, 3),
    });
  }
  const activeFacts = factStore?.getActiveFacts(actorId) ?? [];
  const primaryFieldSet = new Set(primaryFacts.filter((f) => f.temporal === "current").map((f) => f.predicate));
  for (const fact of activeFacts) {
    // 主库已有该谓词的现状时，旧结构化投影不再重复展示（避免手机端两条冲突事实）
    const factText = normText(`${fact.field}：${fact.value}`);
    if (primaryFieldSet.has(fact.field) || seenTexts.has(factText)) continue;
    factFields.add(fact.field);
    factFields.add(fact.field);
    const sourceType = sourceTypeOfMetadata(fact.metadata, fact.sourceRef);
    const confirmedAt = fact.updatedAt ?? fact.observedAt ?? null;
    const domain = inferFreshnessDomain(`${fact.field}：${fact.value}`);
    const climate = { domain, seenCount: fact.confirmCount ?? 1, firstSeenAt: fact.createdAt };
    seenTexts.add(normText(`${fact.field}：${fact.value}`));
    confirmed.push({
      id: `fact:${fact.id}`,
      claimId: fact.id,
      type: "fact",
      field: fact.field,
      section: "basic",
      sectionTitle: SECTION_KEY_TO_TITLE.basic,
      text: `${fact.field}：${fact.value}`,
      sourceType,
      sourceLabel: sourceLabelOf(sourceType),
      evidenceCount: Math.max(1, fact.metadata?.evidence?.length ?? 0, fact.confirmCount ?? 1),
      confidence: fact.confidence,
      confidenceLabel: confidenceLabel(fact.confidence),
      pinned: fact.metadata?.pinned === true,
      suppressed: fact.metadata?.suppressed === true,
      sensitivity: sensitivityOf(fact.field, fact.value, fact.category),
      firstSeenAt: fact.createdAt ?? null,
      lastConfirmedAt: confirmedAt,
      freshness: freshnessTier(confirmedAt, Date.now(), climate),
      freshnessDomain: domain,
      freshnessScore: freshnessScore(confirmedAt, Date.now(), climate) ?? undefined,
      ageDays: ageInDays(confirmedAt),
      isNew: isRecent(confirmedAt),
      quotes: (fact.metadata?.evidence ?? []).map((e) => e.quote).filter(Boolean).slice(0, 3),
    });
  }

  let markdown = "";
  let meta: Awaited<ReturnType<typeof readProfileMeta>> = [];
  try {
    // 只读：不再在 GET 时回填 meta。旧行缺少 meta 时时间保持 null（页面显示「时间未知」），
    // 绝不用「当前时间」冒充刚刚记录——那会把几个月前的旧信息漂新。
    markdown = await new UserProfileAggregator().readProfile(actorId);
    meta = await readProfileMeta(actorId);
  } catch {
    try {
      markdown = await new UserProfileStore().read(actorId);
    } catch {
      markdown = "";
    }
  }
  const metaByLine = new Map(meta.map((m) => [`${m.section}::${m.line.trim()}`, m]));
  for (const { section, line } of parseProfileLines(markdown)) {
    const sectionKey = SECTION_TITLE_TO_KEY[section] ?? "note";
    const parsed = parseFieldLine(line);
    const field = parsed ? profileFieldOfLabel(parsed.label) : undefined;
    // 基本信息里的档案字段已由事实层投影，不重复出两条
    if (field && factFields.has(field)) continue;
    if (/^（.*）$/.test(line.trim())) continue; // 占位行
    // 跨层去重：事实层已有同一内容（忽略字段前缀/空白差异）不再重复出第二条
    if (seenTexts.has(normText(line))) continue;
    seenTexts.add(normText(line));
    const rowMeta = metaByLine.get(`${section}::${line.trim()}`);
    const metadata = rowMeta?.metadata;
    const sourceType = sourceTypeOfMetadata(metadata);
    const claimId = rowMeta?.claimId ?? "";
    const confirmedAt = rowMeta?.lastConfirmedAt ?? null;
    const domain = inferFreshnessDomain(line, section);
    const climate = { domain, seenCount: Math.max(1, rowMeta?.seenCount ?? 1), firstSeenAt: rowMeta?.firstSeenAt };
    confirmed.push({
      id: claimId ? `line:${claimId}` : `line:${sectionKey}:${line}`,
      claimId,
      type: "line",
      section: sectionKey,
      sectionTitle: section,
      text: line,
      sourceType,
      sourceLabel: sourceLabelOf(sourceType),
      evidenceCount: rowMeta?.seenCount ?? 0,
      confidence: null,
      confidenceLabel: "",
      pinned: metadata?.pinned === true,
      suppressed: metadata?.suppressed === true,
      sensitivity: sensitivityOf(line),
      firstSeenAt: rowMeta?.firstSeenAt ?? null,
      lastConfirmedAt: confirmedAt,
      freshness: freshnessTier(confirmedAt, Date.now(), climate),
      freshnessDomain: domain,
      freshnessScore: freshnessScore(confirmedAt, Date.now(), climate) ?? undefined,
      ageDays: ageInDays(confirmedAt),
      isNew: isRecent(rowMeta?.firstSeenAt ?? null),
      quotes: (metadata?.evidence ?? []).map((e) => e.quote).filter(Boolean).slice(0, 3),
    });
  }

  // ── 画像分格（统一权威源）：Agent 语义归类 + 服务端唯一落位 ──
  // 前端只按 slot / category 渲染，不再各自用关键词猜类别、也不再重复展示新条目。
  const slotOf = assignProfileSlots(confirmed);
  const categoryByItemId = new Map<string, ProfileCategory>();
  try {
    const toClassify = confirmed.filter((item) => {
      const slot = slotOf.get(item.id);
      return slot !== "alias" && slot !== "suppressed";
    });
    if (toClassify.length > 0) {
      const classified = await classifyProfileCategories(
        actorId,
        toClassify.map((item) => ({
          key: item.id,
          text: item.text,
          field: item.field,
          section: item.sectionTitle || item.section,
        })),
      );
      for (const [key, category] of classified) categoryByItemId.set(key, category);
    }
  } catch {
    /* 归类失败不阻塞读模型：下面统一落「其他」 */
  }
  for (const item of confirmed) {
    item.slot = slotOf.get(item.id) ?? "profile";
    item.category = categoryByItemId.get(item.id) ?? "其他";
  }

  // ── 最近学到（sprout）：与档案格同一权威源，按 slot 派生，不再独立过滤 ──
  const recent = confirmed
    .filter((item) => item.slot === "sprout")
    .sort((a, b) => String(b.lastConfirmedAt ?? "").localeCompare(String(a.lastConfirmedAt ?? "")));

  // ── 待确认：已从架构上移除（学到就默认记下，不再等用户逐条点头）──
  // 字段保留为空数组仅兼容旧客户端解析；旧版积压由写入队列按新策略自动落位。
  const pending: Array<Record<string, unknown>> = [];

  // ── 历史：被替代的理解 + 过去的事实 ──
  const history: Array<Record<string, unknown>> = [];
  if (understandingStore) {
    for (const change of understandingStore.getChangeLog(actorId, { limit: 20 })) {
      history.push({
        id: change.id,
        type: "understanding",
        topic: change.topic,
        text: change.note,
        successor: change.successorNote,
        at: change.supersededAt,
        label: change.supersededBy === "forget" ? "已遗忘" : "理解已更新",
      });
    }
  }
  if (factStore) {
    for (const past of factStore.getPastFacts(actorId).slice(0, 20)) {
      history.push({
        id: past.id,
        type: "fact",
        topic: past.field,
        text: `${past.field}：${past.value}`,
        successor: null,
        at: past.updatedAt ?? past.createdAt,
        label: "过去的事实",
      });
    }
  }
  history.sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")));

  // ── 系统观察：位置快照 / 围栏（只读）──
  const observations: Array<Record<string, unknown>> = [];
  try {
    // 只展示真实地名：label 若是客户端兜底的坐标串，回落到行政区拼接，绝不显示经纬度。
    const place = locationDisplayName(new ActorContextService().get(actorId)?.location);
    if (place) {
      observations.push({
        id: "location:current",
        type: "observation",
        text: `当前位置：${place}`,
        detail: "跟着设备自动更新，不写进画像",
        readOnly: true,
      });
    }
  } catch {
    /* 位置不可用 */
  }
  try {
    for (const fence of new GeofenceService().list(actorId)) {
      observations.push({
        id: `geofence:${fence.id ?? fence.name}`,
        type: "observation",
        text: `用户围栏「${fence.name}」（半径 ${fence.radiusMeters} 米${fence.enabled ? "" : "，已停用"}）`,
        detail: "到达/离开提醒",
        readOnly: true,
      });
    }
  } catch {
    /* 围栏不可用 */
  }

  // ── 记忆：长期记忆（memory-primary 主库投影）/ 事件 / 承诺跟进 ──
  const longTerm = primaryLongTermRecords(actorId).map((m) => ({
    id: m.id,
    text: m.rawText ?? m.text,
    source: m.source,
    sourceLabel: m.source.startsWith("import") || m.source.includes(":import:")
      ? "从别的 AI 导入"
      : m.source.includes("log") || m.source.includes("freeze")
        ? "对话日志固化"
        : "对话里记下的",
    updatedAt: m.updatedAt,
    createdAt: m.createdAt,
    importance: m.importance,
    sensitive: m.sensitivity !== "normal",
    sensitivity: m.sensitivity,
  }));

  let episodic: Array<Record<string, unknown>> = [];
  try {
    const eventStore = getEventMemoryStore();
    episodic = (eventStore?.recallEvents({ actorId, limit: 30 }) ?? []).map((event) => ({
      id: event.id,
      text: (event.userText || event.answerText || "").trim().slice(0, 200),
      kind: event.kind,
      eventTime: event.eventTime,
      status: event.status,
    })).filter((event) => Boolean(event.text));
  } catch {
    /* 事件记忆未启用 */
  }

  // ── 我记得的第一次：从对话轮次（hm_turns）派生，不新增存储；无轮次时退回最早的长期记忆 ──
  let milestones: MemoryMilestone[] = [];
  try {
    const turns = getDailyJournalService()?.listTurns(actorId, 5000) ?? [];
    milestones = deriveMilestones(turns);
    if (milestones.length === 0 && longTerm.length > 0) {
      milestones = deriveMilestones([], {
        longTerm: longTerm.map((m) => ({ text: m.text, createdAt: m.createdAt })),
      });
    }
  } catch {
    /* 轮次账本不可用：里程碑留空，不阻塞记忆页 */
  }

  let commitments: Array<Record<string, unknown>> = [];
  try {
    commitments = listFollowUps(undefined, actorId, { status: "any", limit: 30 }).map((item) => ({
      id: item.id,
      text: item.event,
      category: item.category,
      status: item.status,
      at: item.eventAt,
      followAt: item.followAt,
      sensitivity: item.sensitivity,
    }));
  } catch {
    /* 承诺库不可用 */
  }

  const freshnessCounts: Record<FreshnessTier, number> = { hot: 0, warm: 0, cold: 0, archive: 0, unknown: 0 };
  for (const item of confirmed) freshnessCounts[item.freshness ?? "unknown"] += 1;
  const activeCount = freshnessCounts.hot + freshnessCounts.warm + freshnessCounts.unknown;
  const oldCount = freshnessCounts.cold + freshnessCounts.archive;
  const data: Record<string, any> = {
    actorId,
    generatedAt: nowIso,
    persona: { core, preferences: disposition, disposition, soulDoc: soulOwner },
    profile: {
      confirmed, recent, pending, history, observations,
      freshness: freshnessCounts,
      counts: { confirmed: confirmed.length, active: activeCount, old: oldCount },
      recentDays: RECENT_DAYS,
    },
    memories: { episodic, commitments, longTerm, milestones },
    baseRevision: profileFilesRevision(actorId),
  };
  data.revision = contentRevision({ ...data, generatedAt: undefined });
  return data;
}

/* ───────────────────────── 写入辅助 ───────────────────────── */

type IdKind = "fact" | "line" | "understanding" | "memory" | "unknown";

function classifyId(id: string): { kind: IdKind; raw: string } {
  if (id.startsWith("fact:")) return { kind: "fact", raw: id.slice(5) };
  if (id.startsWith("line:")) return { kind: "line", raw: id.slice(5) };
  if (id.startsWith("und:")) return { kind: "understanding", raw: id.slice(4) };
  if (id.startsWith("mem:fact:") || id.startsWith("mem:ep:")) return { kind: "memory", raw: id };
  return { kind: "unknown", raw: id };
}

async function resolveId(actorId: string, id: string): Promise<{ kind: IdKind; raw: string; line?: { claimId: string; line: string; section: string } }> {
  const base = classifyId(id);
  if (base.kind !== "unknown") return base;
  const components = getMemoryComponents();
  if (components.factStore?.getActiveFactById(actorId, id)) return { kind: "fact", raw: id };
  const lineMeta = (await readProfileMeta(actorId)).find((m) => m.claimId === id);
  if (lineMeta) return { kind: "line", raw: id, line: { claimId: id, line: lineMeta.line, section: lineMeta.section } };
  if (components.understandingStore) {
    const found = components.understandingStore.getActiveUnderstandings(actorId).find((note) => note.id === id);
    if (found) return { kind: "understanding", raw: id };
  }
  if (components.primary && findOwnedPrimaryRecord(actorId, id)) return { kind: "memory", raw: id };
  return { kind: "unknown", raw: id };
}

function sectionKeyOfTitle(title: string): string {
  return SECTION_TITLE_TO_KEY[title.trim()] ?? (title.trim() || "note");
}

export function registerMemoryCenterRoutes(app: FastifyInstance): void {
  app.get("/api/memory-center", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    try {
      const data = await buildMemoryCenter(actorId);
      return { ok: true, ...data };
    } catch (err) {
      return reply.code(500).send({
        ok: false,
        error: `读取记忆中心失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  app.post<{ Body: Record<string, unknown> }>("/api/memory-center/memories/import", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const body = request.body ?? {};
    const confirm = body.confirm === true;

    // 旧长期记忆文本指纹：预览标「已记过」，确认时跳过，天然幂等。
    const existingKeys = new Set<string>();
    try {
      for (const m of primaryLongTermRecords(actorId, 500)) {
        for (const candidate of [m.text, m.rawText]) {
          const k = importFactKey(candidate ?? "");
          if (k) existingKeys.add(k);
        }
      }
    } catch {
      /* 读不到旧记忆时不做去重，不阻塞导入 */
    }

    if (!confirm) {
      const markdown = typeof body.markdown === "string" ? body.markdown : "";
      if (markdown.trim().length < 4) {
        return reply.code(400).send({ ok: false, error: "把别的 AI 整理好的记忆粘贴进来再试" });
      }
      const extracted = extractImportFacts(markdown);
      if (extracted.facts.length === 0) {
        return reply.code(422).send({
          ok: false,
          error: "没读出能长期记住的事（可能只有标题，或内容都属敏感信息）",
          skippedSensitive: extracted.skippedSensitive,
        });
      }
      const facts = extracted.facts.map((text) => ({
        text,
        duplicate: existingKeys.has(importFactKey(text)),
      }));
      return {
        ok: true,
        facts,
        counts: {
          total: facts.length,
          fresh: facts.filter((f) => !f.duplicate).length,
          duplicate: facts.filter((f) => f.duplicate).length,
          skippedSensitive: extracted.skippedSensitive,
        },
      };
    }

    const facts = sanitizeConfirmedFacts(body.facts);
    if (facts.length === 0) {
      return reply.code(400).send({ ok: false, error: "没有要写入的条目" });
    }
    const primary = getMemoryComponents().primary;
    if (!primary) {
      return reply.code(503).send({ ok: false, error: "长期记忆未启用（memory-primary 未初始化）" });
    }
    const idempotencyKey =
      (typeof body.idempotencyKey === "string" && body.idempotencyKey.trim().slice(0, 64)) ||
      randomUUID();
    const nowIso = new Date().toISOString();
    let written = 0;
    let skippedDuplicate = 0;
    let skippedSensitive = 0;
    let failed = 0;
    for (const text of facts) {
      const key = importFactKey(text);
      if (existingKeys.has(key)) {
        skippedDuplicate++;
        continue;
      }
      if (classifySensitiveText(text) !== "normal") {
        skippedSensitive++;
        continue;
      }
      try {
        // 唯一权威 = memory-primary：导入条目直写 L1 事实（manual=true），Prompt/召回立即可见
        const synced = writeManualFactsToPrimary(primary, actorId, text, {
          sourceRef: `memory-center:import:${idempotencyKey}`,
          extraMetadata: { imported: true, importedAt: nowIso, importedText: text },
        });
        if (synced.written > 0) {
          written++;
          existingKeys.add(key);
        } else {
          failed++;
        }
      } catch {
        failed++;
      }
    }
    if (written === 0 && failed > 0) {
      return reply.code(502).send({ ok: false, error: "写入长期记忆失败，稍后再试" });
    }
    const snapshot = await buildMemoryCenter(actorId);
    return {
      ok: true,
      written,
      skippedDuplicate,
      skippedSensitive,
      failed,
      revision: snapshot.revision,
      change: { type: "import", written },
      affects: { recall: true, prompt: true },
    };
  });

  app.post<{ Params: { id: string }; Body: Record<string, unknown> }>(
    "/api/memory/claims/:id/correct",
    async (request, reply) => {
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const id = String(request.params?.id ?? "").trim();
      const value = typeof request.body?.value === "string" ? request.body.value.trim() : "";
      if (!id || !value) return reply.code(400).send({ ok: false, error: "id and value required" });
      const resolved = await resolveId(actorId, id);
      const components = getMemoryComponents();

      if (resolved.kind === "fact") {
        const factStore = components.factStore;
        if (!factStore) return reply.code(503).send({ ok: false, error: "事实库未启用" });
        const target = factStore.getActiveFactById(actorId, resolved.raw);
        if (!target) return reply.code(404).send({ ok: false, error: "fact not found" });
        const result = factStore.applyFact({
          actorId,
          field: target.field,
          value,
          confidence: 1.0,
          sourceRef: "memory-center:user-edit",
          metadata: manualMetadata(value, "memory-center:user-edit", "correction"),
        }, "MemoryCenterRoute");
        if (!result) return reply.code(400).send({ ok: false, error: "值或字段不合法" });
        await new UserProfileAggregator().reconcileProfileFieldAuthority(actorId);
        if (result.changed && result.previous.length) {
          await getMemoryLifecycleService().execute({
            actorId,
            intent: "supersede",
            target: {
              kind: "fact_field",
              field: target.field,
              newValue: value,
              previousValues: result.previous.map((fact) => fact.value),
            },
            reason: "user_profile_edit",
          });
        }
        // applyFact 已由主库门面落 memory-primary（唯一权威源），不再二次同步旧库。
        recordUserMemoryAction("correct");
        const snapshot = await buildMemoryCenter(actorId);
        return {
          ok: true,
          changed: result.changed,
          revision: snapshot.revision,
          change: { type: "correct", id, factId: result.fact.id, value },
          affects: { profile: true, prompt: true, recall: true },
        };
      }

      if (resolved.kind === "line") {
        const metaRow = (await readProfileMeta(actorId)).find((m) => m.claimId === resolved.raw);
        if (!metaRow) return reply.code(404).send({ ok: false, error: "claim not found" });
        const sectionKey = sectionKeyOfTitle(metaRow.section);
        const result = await new UserProfileAggregator().updateProfile(actorId, [{
          op: "UPDATE",
          section: sectionKey as "basic" | "location" | "interest" | "communication" | "note",
          claimId: resolved.raw,
          line: value,
          match: metaRow.line,
          metadata: manualMetadata(value, "memory-center:user-edit", "correction"),
        }]);
        if (!result.changed) {
          return reply.code(409).send({ ok: false, error: result.skipped[0] ? `未写入：${result.skipped[0]}` : "没有产生变更" });
        }
        // 画像行写入已由 UserProfileStore.write 统一 diff 到 memory-primary，无需二次同步。
        recordUserMemoryAction("correct");
        const snapshot = await buildMemoryCenter(actorId);
        return {
          ok: true,
          changed: true,
          revision: snapshot.revision,
          change: { type: "correct", id, claimId: resolved.raw, value },
          affects: { profile: true, prompt: true, recall: true },
        };
      }

      if (resolved.kind === "understanding") {
        const store = components.understandingStore;
        if (!store) return reply.code(503).send({ ok: false, error: "理解档案未启用" });
        const target = store.getActiveUnderstandings(actorId).find((note) => note.id === resolved.raw);
        if (!target) return reply.code(404).send({ ok: false, error: "understanding not found" });
        const applied = store.applyUnderstanding({
          actorId,
          topic: target.topic,
          note: value,
          kind: "correction",
          confidence: 1,
          sourceRef: "memory-center:user-edit",
          metadata: manualMetadata(value, "memory-center:user-edit", "correction"),
        });
        if (!applied) return reply.code(400).send({ ok: false, error: "纠正未生效" });
        recordUserMemoryAction("correct");
        const snapshot = await buildMemoryCenter(actorId);
        return {
          ok: true,
          changed: applied.changed,
          revision: snapshot.revision,
          change: { type: "correct", id, understandingId: applied.note.id, value },
          affects: { profile: true, prompt: true, recall: true },
        };
      }

      if (resolved.kind === "memory") {
        const primary = getMemoryComponents().primary;
        if (!primary) return reply.code(503).send({ ok: false, error: "记忆系统未启用" });
        const owned = findOwnedPrimaryRecord(actorId, resolved.raw);
        if (!owned) {
          return reply.code(404).send({ ok: false, error: "记忆不存在" });
        }
        if (owned.kind === "fact") {
          // 主库事实：先写新验成功再撤旧，失败关闭返回 409 而不是假 ok
          if (owned.text.trim() !== value.trim()) {
            const rep = replaceManualFactsInPrimary(primary, actorId, owned.text, value, {
              sourceRef: `memory-center:edit:${owned.rawId}`,
              extraMetadata: { editedFrom: owned.text.slice(0, 120) },
            });
            if (!rep.ok) {
              return reply.code(409).send({ ok: false, error: "主库事实写入失败，已保留原记忆", rejected: rep.result.rejected });
            }
          }
        } else {
          // 情景记忆：新摘要入主库，旧情景撤回
          const ep = owned.episode;
          primary.addEpisode(actorId, {
            summary: value,
            occurredAt: ep.occurredAt,
            participants: ep.participants,
            topics: ep.topics,
            salience: ep.salience,
            permanent: ep.permanent,
            expiresAt: ep.expiresAt,
            sourceEventIds: ep.sourceEventIds,
            metadata: { ...(ep.metadata ?? {}), editedFrom: ep.id },
          });
          primary.forget(actorId, { episodeId: ep.id, reason: "manual_edit" });
        }
        recordUserMemoryAction("correct");
        const snapshot = await buildMemoryCenter(actorId);
        return {
          ok: true,
          changed: true,
          revision: snapshot.revision,
          change: { type: "correct", id: resolved.raw, value },
          affects: { recall: true, memories: true },
        };
      }

      return reply.code(404).send({ ok: false, error: "claim not found" });
    },
  );

  app.post<{ Params: { id: string }; Body: Record<string, unknown> }>(
    "/api/memory/claims/:id/pin",
    async (request, reply) => {
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const id = String(request.params?.id ?? "").trim();
      if (!id) return reply.code(400).send({ ok: false, error: "claim id required" });
      const pinned = request.body?.pinned !== false;
      const resolved = await resolveId(actorId, id);
      const components = getMemoryComponents();

      if (resolved.kind === "fact") {
        const fact = components.factStore?.getActiveFactById(actorId, resolved.raw);
        const updated = components.factStore?.updateFactMetadata(actorId, resolved.raw, { pinned });
        if (!updated) return reply.code(404).send({ ok: false, error: "fact not found" });
        const primary = getMemoryComponents().primary;
        if (primary && fact) {
          for (const pf of primary.listFacts(actorId, { status: "active", limit: 500 })) {
            if (pf.predicate === fact.field && pf.value === fact.value) {
              primary.pinFact(actorId, pf.id, pinned);
            }
          }
        }
      } else if (resolved.kind === "line") {
        const updated = await updateProfileLineMeta(actorId, resolved.raw, { pinned });
        if (!updated) return reply.code(404).send({ ok: false, error: "claim not found" });
      } else {
        return reply.code(400).send({ ok: false, error: "仅画像事实与画像行支持固定" });
      }
      recordUserMemoryAction("pin");
      const snapshot = await buildMemoryCenter(actorId);
      return {
        ok: true,
        changed: true,
        pinned,
        revision: snapshot.revision,
        change: { type: "pin", id, pinned },
        affects: { autoLearning: pinned ? "locked" : "unlocked" },
      };
    },
  );

  app.post<{ Params: { id: string }; Body: Record<string, unknown> }>(
    "/api/memory/claims/:id/suppress",
    async (request, reply) => {
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const id = String(request.params?.id ?? "").trim();
      if (!id) return reply.code(400).send({ ok: false, error: "claim id required" });
      const suppressed = request.body?.suppressed !== false;
      const resolved = await resolveId(actorId, id);
      const components = getMemoryComponents();
      const suppressStore = getMemorySuppressionStore();

      if (resolved.kind === "fact") {
        const fact = components.factStore?.getActiveFactById(actorId, resolved.raw);
        if (!fact) return reply.code(404).send({ ok: false, error: "fact not found" });
        components.factStore?.updateFactMetadata(actorId, resolved.raw, { suppressed });
        if (suppressed) suppressStore?.add(actorId, "field", fact.field, "memory-center:suppressed");
        else suppressStore?.remove(actorId, "field", fact.field);
        const primary = getMemoryComponents().primary;
        if (primary) {
          for (const pf of primary.listFacts(actorId, { status: "active", limit: 500 })) {
            if (pf.predicate === fact.field && pf.value === fact.value) {
              primary.setUsagePolicy(actorId, pf.id, suppressed ? "only_when_asked" : "background");
            }
          }
        }
      } else if (resolved.kind === "line") {
        const metaRow = (await readProfileMeta(actorId)).find((m) => m.claimId === resolved.raw);
        if (!metaRow) return reply.code(404).send({ ok: false, error: "claim not found" });
        await updateProfileLineMeta(actorId, resolved.raw, { suppressed });
        if (suppressed) suppressStore?.add(actorId, "text", metaRow.line, "memory-center:suppressed");
        else suppressStore?.remove(actorId, "text", metaRow.line);
      } else {
        return reply.code(400).send({ ok: false, error: "仅画像事实与画像行支持暂不使用" });
      }
      const snapshot = await buildMemoryCenter(actorId);
      return {
        ok: true,
        changed: true,
        suppressed,
        revision: snapshot.revision,
        change: { type: "suppress", id, suppressed },
        affects: { recall: true, prompt: true },
      };
    },
  );

  app.post<{ Params: { id: string }; Body: Record<string, unknown> }>(
    "/api/memory/claims/:id/forget",
    async (request, reply) => {
      const actorId = requireActor(request, reply, { mode: "device" });
      if (!actorId) return;
      const id = String(request.params?.id ?? "").trim();
      if (!id) return reply.code(400).send({ ok: false, error: "claim id required" });
      const text = typeof request.body?.text === "string" ? request.body.text.trim() : "";
      const resolved = await resolveId(actorId, id);
      const components = getMemoryComponents();

      if (resolved.kind === "fact") {
        const factStore = components.factStore;
        if (!factStore) return reply.code(503).send({ ok: false, error: "事实库未启用" });
        const target = factStore.getActiveFactById(actorId, resolved.raw);
        if (!target) return reply.code(404).send({ ok: false, error: "fact not found" });
        const cleared = factStore.clearFact(actorId, target.field);
        await new UserProfileAggregator().reconcileProfileFieldAuthority(actorId, undefined, [target.field]);
        await getMemoryLifecycleService().execute({
          actorId,
          intent: "forget",
          target: { kind: "field", key: target.field },
          reason: "user_forget",
        });
        recordUserMemoryAction("forget");
        const snapshot = await buildMemoryCenter(actorId);
        return {
          ok: true,
          changed: true,
          revision: snapshot.revision,
          change: { type: "forget", id, field: target.field, cleared },
          affects: { profile: true, prompt: true, recall: true, facts: true, history: "archived" },
        };
      }

      if (resolved.kind === "line") {
        const metaRow = (await readProfileMeta(actorId)).find((m) => m.claimId === resolved.raw);
        if (!metaRow) return reply.code(404).send({ ok: false, error: "claim not found" });
        const sectionKey = sectionKeyOfTitle(metaRow.section);
        const result = await new UserProfileAggregator().updateProfile(actorId, [{
          op: "DELETE",
          section: sectionKey as "basic" | "location" | "interest" | "communication" | "note",
          claimId: resolved.raw,
          match: metaRow.line,
          metadata: manualMetadata(metaRow.line, "memory-center:user-edit", "update"),
        }]);
        if (!result.changed) return reply.code(409).send({ ok: false, error: "没有产生变更（可能已被删除）" });
        recordUserMemoryAction("forget");
        const snapshot = await buildMemoryCenter(actorId);
        return {
          ok: true,
          changed: true,
          revision: snapshot.revision,
          change: { type: "forget", id, claimId: resolved.raw },
          affects: { profile: true, prompt: true, recall: true, facts: sectionKey === "basic" },
        };
      }

      if (resolved.kind === "understanding") {
        const store = components.understandingStore;
        if (!store) return reply.code(503).send({ ok: false, error: "理解档案未启用" });
        const removed = store.forgetById(actorId, resolved.raw);
        if (!removed) return reply.code(404).send({ ok: false, error: "understanding not found" });
        recordUserMemoryAction("forget");
        const snapshot = await buildMemoryCenter(actorId);
        return {
          ok: true,
          changed: true,
          revision: snapshot.revision,
          change: { type: "forget", id, understandingId: resolved.raw },
          affects: { profile: true, prompt: true, understanding: true },
        };
      }

      if (resolved.kind === "memory") {
        const primary = getMemoryComponents().primary;
        if (!primary) return reply.code(503).send({ ok: false, error: "记忆系统未启用" });
        const owned = findOwnedPrimaryRecord(actorId, resolved.raw);
        if (!owned) {
          return reply.code(404).send({ ok: false, error: "记忆不存在" });
        }
        // 单一权威直接遗忘：事实/情景立即撤投影并立墓碑，不再有第二套索引副本
        const out = owned.kind === "fact"
          ? primary.forget(actorId, { factId: owned.rawId, reason: "manual_delete" })
          : primary.forget(actorId, { episodeId: owned.rawId, reason: "manual_delete" });
        if (out.forgottenFacts + out.forgottenEpisodes === 0) {
          return reply.code(404).send({ ok: false, error: "记忆不存在或删除失败" });
        }
        recordUserMemoryAction("forget");
        const snapshot = await buildMemoryCenter(actorId);
        return {
          ok: true,
          changed: true,
          revision: snapshot.revision,
          change: { type: "forget", id: resolved.raw },
          affects: { recall: true, memories: true },
        };
      }

      // 事件 / 承诺：按文本走统一遗忘级联（调用方需带 text）
      if (text.length >= 2) {
        const result = await forgetMemoryTarget(actorId, text);
        const snapshot = await buildMemoryCenter(actorId);
        return {
          ok: true,
          changed: true,
          revision: snapshot.revision,
          change: { type: "forget", id, target: text, result },
          affects: { profile: true, prompt: true, recall: true, episodic: true, commitments: true },
        };
      }
      return reply.code(400).send({ ok: false, error: "claim not found；事件/承诺遗忘需在 body 带 text" });
    },
  );

  /* ───────────────────────── 第六阶段：信任控制面（导出 / 分类清空） ───────────────────────── */

  app.get("/api/memory-center/export", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const format = String((request.query as { format?: string } | undefined)?.format ?? "json").trim().toLowerCase();
    if (format !== "json" && format !== "markdown" && format !== "md") {
      return reply.code(400).send({ ok: false, error: "format 仅支持 json / markdown" });
    }
    try {
      const snapshot = await buildMemoryCenter(actorId);
      const exportedAt = new Date().toISOString();
      if (format === "markdown" || format === "md") {
        const markdown = renderMemoryCenterMarkdown(snapshot, exportedAt);
        return reply
          .header("content-type", "text/markdown; charset=utf-8")
          .header("content-disposition", 'attachment; filename="nextbot-memory-export.md"')
          .send(markdown);
      }
      // JSON：不重复带 actorId 之外的会话凭据；仅导出该 actor 自己的记忆中心投影
      return {
        ok: true,
        exportVersion: 1,
        exportedAt,
        revision: snapshot.revision,
        data: { ...snapshot, actorId: undefined },
      };
    } catch (err) {
      return reply.code(500).send({
        ok: false,
        error: `导出记忆失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  app.post<{ Body: Record<string, unknown> }>("/api/memory-center/clear", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const scope = String(request.body?.scope ?? "").trim();
    const allowed = ["episodic", "commitments", "long_term"] as const;
    if (!allowed.includes(scope as (typeof allowed)[number])) {
      return reply.code(400).send({ ok: false, error: `scope 仅支持 ${allowed.join(" / ")}` });
    }

    const cleared: Record<string, number> = {};
    try {
      if (scope === "episodic") {
        const store = getEventMemoryStore();
        cleared.episodic = store ? store.purgeActor(actorId) : 0;
      } else if (scope === "commitments") {
        cleared.commitments = deleteFollowUpsForActor(undefined, actorId);
      } else if (scope === "long_term") {
        const primary = getMemoryComponents().primary;
        if (!primary) return reply.code(503).send({ ok: false, error: "记忆系统未启用" });
        // 长期记忆唯一权威 = memory-primary：按 actor 变体全量清空（L0~L3 + 投影 + outbox）
        let deletedCount = 0;
        for (const variant of actorIdVariants(actorId)) {
          const stats = primary.getStats(variant) as { factsActive?: number; episodesActive?: number } | null;
          deletedCount += Number(stats?.factsActive ?? 0) + Number(stats?.episodesActive ?? 0);
          primary.purgeActor(variant);
        }
        cleared.longTerm = deletedCount;
      }

      const snapshot = await buildMemoryCenter(actorId);
      const affects = scope === "episodic"
        ? { episodic: true, recall: true }
        : scope === "commitments"
          ? { commitments: true }
          : { memories: true, recall: true };
      return {
        ok: true,
        scope,
        cleared,
        revision: snapshot.revision,
        change: { type: "clear", scope },
        affects,
      };
    } catch (err) {
      return reply.code(500).send({
        ok: false,
        error: `清空失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  /* ───────────────────────── 「记忆」文件（memory-doc，只记我和他之间） ───────────────────────── */

  app.get("/api/memory-center/memory-doc", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    try {
      return getMemoryDocStore().getOrSeed(actorId);
    } catch (err) {
      return reply.code(500).send({
        ok: false,
        error: `读取记忆文件失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  app.put<{ Body: Record<string, unknown> }>("/api/memory-center/memory-doc", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const body = request.body ?? {};
    if (typeof body.text !== "string") return reply.code(400).send({ ok: false, error: "text required" });
    const baseRevision = typeof body.baseRevision === "number" && Number.isFinite(body.baseRevision)
      ? body.baseRevision
      : undefined;
    try {
      const res = getMemoryDocStore().save(actorId, body.text, baseRevision, "edit");
      if (!res.ok) {
        if (res.conflict) {
          return reply.code(409).send({ ...res.snapshot, ok: false, conflict: true, error: res.error });
        }
        return reply.code(400).send({ ok: false, error: res.error });
      }
      return res.snapshot;
    } catch (err) {
      return reply.code(500).send({
        ok: false,
        error: `保存记忆文件失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  app.post<{ Body: Record<string, unknown> }>("/api/memory-center/memory-doc/import", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const text = typeof request.body?.text === "string" ? request.body.text : "";
    try {
      const res = getMemoryDocStore().importText(actorId, text);
      if (!res.ok) return reply.code(422).send({ ok: false, error: res.error ?? "读不出内容" });
      return { ...res.snapshot, added: res.added, skippedProfile: res.skippedProfile, skippedDuplicate: res.skippedDuplicate, skippedSensitive: res.skippedSensitive };
    } catch (err) {
      return reply.code(500).send({
        ok: false,
        error: `导入记忆文件失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  app.get("/api/memory-center/memory-doc/export", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    try {
      const doc = getMemoryDocStore().getOrSeed(actorId);
      return reply
        .header("content-type", "text/markdown; charset=utf-8")
        .header("content-disposition", 'attachment; filename="nextbot-memory.md"')
        .send(doc.text ? `${doc.text}\n` : "");
    } catch (err) {
      return reply.code(500).send({
        ok: false,
        error: `导出记忆文件失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  app.post<{ Body: Record<string, unknown> }>("/api/memory-center/memory-doc/reset", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    try {
      return getMemoryDocStore().reset(actorId);
    } catch (err) {
      return reply.code(500).send({
        ok: false,
        error: `清空记忆文件失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });

  app.post<{ Body: Record<string, unknown> }>("/api/memory-center/memory-doc/forget", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const query = typeof request.body?.query === "string" ? request.body.query.trim() : "";
    if (!query) return reply.code(400).send({ ok: false, error: "query required" });
    try {
      const res = getMemoryDocStore().forgetLines(actorId, query);
      return { ...res.snapshot, removed: res.removed };
    } catch (err) {
      return reply.code(500).send({
        ok: false,
        error: `删除记忆条目失败: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  });
}

/* ───────────────────────── 导出渲染（第六阶段） ───────────────────────── */

function markdownList(items: Array<Record<string, unknown>>, render: (item: Record<string, any>) => string, empty: string): string[] {
  if (items.length === 0) return [`- ${empty}`];
  return items.map((item) => `- ${render(item)}`);
}

/** 记忆中心快照 → 人读 Markdown（导出画像与记忆，方案 §7.5）。 */
export function renderMemoryCenterMarkdown(snapshot: Record<string, any>, exportedAt: string): string {
  const lines: string[] = [];
  lines.push("# NextBot 记忆导出", "");
  lines.push(`- 导出时间：${exportedAt}`);
  lines.push(`- 数据版本：${snapshot.revision ?? ""}`, "");

  const persona = snapshot.persona ?? {};
  lines.push("## 人设", "", "### 核心人格（只读）");
  lines.push(...markdownList(persona.core ?? [], (item) => `【${item.section ?? "本我"}】${item.text ?? ""}`, "暂无核心人格"));
  lines.push("", "### 相处设置");
  lines.push(...markdownList(persona.preferences ?? persona.disposition ?? [], (item) => `${item.key ?? ""}：${item.value ?? ""}`, "暂无相处设置"));

  const profile = snapshot.profile ?? {};
  const renderProfileItem = (item: Record<string, any>) => {
    const tags: string[] = [];
    if (item.sectionTitle) tags.push(item.sectionTitle);
    if (item.sourceLabel) tags.push(item.sourceLabel);
    if (item.confidenceLabel) tags.push(item.confidenceLabel);
    if (item.evidenceCount > 0) tags.push(`依据 ${item.evidenceCount} 次`);
    if (item.pinned) tags.push("已固定");
    if (item.suppressed) tags.push("暂不使用");
    return `${item.text ?? item.topic ?? ""}${tags.length ? `（${tags.join("，")}）` : ""}`;
  };
  lines.push("", "## 画像", "", "### 已确认");
  lines.push(...markdownList(profile.confirmed ?? [], renderProfileItem, "暂无已确认画像"));
  lines.push("", "### 最近学到");
  lines.push(...markdownList(profile.recent ?? [], renderProfileItem, "最近 7 天没有新学到的内容"));
  lines.push("", "### 历史与变更");
  lines.push(...markdownList(profile.history ?? [], (item) => `${item.label ?? "历史"}：${item.text ?? ""}${item.at ? `（${item.at}）` : ""}`, "暂无历史"));
  if ((profile.observations ?? []).length > 0) {
    lines.push("", "### 系统观察（不入画像）");
    lines.push(...markdownList(profile.observations ?? [], (item) => `${item.text ?? ""}${item.detail ? `（${item.detail}）` : ""}`, "暂无观察"));
  }

  const memories = snapshot.memories ?? {};
  lines.push("", "## 记忆", "", "### 长期记忆");
  lines.push(...markdownList(memories.longTerm ?? [], (item) => `${item.text ?? ""}${item.sourceLabel ? `（${item.sourceLabel}）` : ""}`, "暂无长期记忆"));
  lines.push("", "### 事件记忆");
  lines.push(...markdownList(memories.episodic ?? [], (item) => `${item.eventTime ?? ""} ${item.text ?? ""}`.trim(), "暂无事件记忆"));
  lines.push("", "### 承诺与跟进");
  lines.push(...markdownList(memories.commitments ?? [], (item) => `[${item.status ?? "active"}] ${item.text ?? ""}${item.followAt ? `（跟进时间 ${new Date(Number(item.followAt)).toISOString()}）` : ""}`, "暂无承诺与跟进"));
  lines.push("");
  return lines.join("\n");
}
