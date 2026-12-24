// 手机端「记忆中心」聚合读写接口（记忆与画像架构优化方案 §8 / 第四阶段）
//
//   GET  /api/memory-center               统一读模型（revision + persona/profile/memories）
//   POST /api/memory/claims/:id/correct   {value} 语义纠正（事实 / 画像行 / 理解 / 长期记忆）
//   POST /api/memory/claims/:id/pin       {pinned?: boolean} 固定（自动学习不得覆盖）
//   POST /api/memory/claims/:id/suppress  {suppressed?: boolean} 暂不使用（软抑制）
//   POST /api/memory/claims/:id/forget    {scope?: "memory_only"|"all_projections", text?: string}
//
// 归属一律来自 request-actor（requireActor），不信任 body/query 的 actorId；所有写操作
// 都复用既有权威存储（StructuredFactStore / UserProfileAggregator / UserUnderstandingStore /
// 修改类操作按 actor 隔离（记忆生命周期），并在每个响应里回传最新 revision，客户端据此刷新。
import type { FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";

import { requireActor } from "../../http/request-actor.js";
import { getAgenticMemoryRuntime, getMemoryComponents } from "../../agentic-memory/index.js";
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
  forgetManualDerivedFromPrimary,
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

type Mem0Record = {
  id: string;
  memory?: string;
  metadata?: { actorId?: string; source?: string; importance?: number; highSignal?: boolean; sensitivity?: string };
  createdAt?: string;
  updatedAt?: string;
  /** 存储分区（actor_id 列）里实际命中的变体，用于按归属过滤删除/更新 */
  storedActorId?: string;
};

async function mem0RecordsFor(actorId: string, limit = 200): Promise<Mem0Record[]> {
  const runtime = getAgenticMemoryRuntime();
  if (!runtime?.memory) return [];
  const variants = new Set(actorIdVariants(actorId));
  const records: Mem0Record[] = [];
  for (const variant of actorIdVariants(actorId)) {
    try {
      const all = (await runtime.memory.getAll({
        topK: 500,
        filters: { user_id: variant },
      })) as { results?: Mem0Record[] };
      records.push(...(all.results ?? []).map((r) => ({ ...r, storedActorId: variant })));
    } catch {
      /* 单个变体失败不影响其他变体 */
    }
  }
  const seen = new Set<string>();
  return records
    .filter((m) => !m.metadata?.actorId || variants.has(m.metadata.actorId))
    .filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)))
    .sort((a, b) => String(b.updatedAt ?? b.createdAt ?? "").localeCompare(String(a.updatedAt ?? a.createdAt ?? "")))
    .slice(0, limit);
}

/**
 * 按 id 查归属于 `actorId` 的索引记录（O(1)/变体，带 actor_id 过滤）。
 * 命中返回记录与实际存储变体，后续 update/delete 必须用同一变体再过一次隔离过滤。
 */
async function findOwnedMemoryRecord(
  actorId: string,
  id: string,
): Promise<{ record: Mem0Record; variant: string } | null> {
  const runtime = getAgenticMemoryRuntime();
  if (!runtime?.memory?.getById) return null;
  const variants = new Set(actorIdVariants(actorId));
  for (const variant of actorIdVariants(actorId)) {
    try {
      const item = (await runtime.memory.getById(id, variant)) as Mem0Record | null;
      if (!item) continue;
      const metaActor = item.metadata?.actorId;
      if (metaActor && !variants.has(metaActor)) continue;
      return { record: { ...item, storedActorId: variant }, variant };
    } catch {
      /* 逐变体失败继续 */
    }
  }
  return null;
}

async function memoryEntryBelongsTo(actorId: string, id: string): Promise<boolean> {
  const owned = await findOwnedMemoryRecord(actorId, id);
  if (owned) return true;
  // 索引实现不支持 getById 时退回逐变体分页扫描（兼容旧实现/测试 fake）
  const runtime = getAgenticMemoryRuntime();
  if (!runtime?.memory || runtime.memory.getById) return false;
  const PAGE = 500;
  const variants = new Set(actorIdVariants(actorId));
  for (const variant of actorIdVariants(actorId)) {
    try {
      for (let offset = 0; ; offset += PAGE) {
        const page = (await runtime.memory.getAll({
          filters: { user_id: variant },
          topK: PAGE,
          offset,
        })) as { results?: Mem0Record[] };
        const rows = page.results ?? [];
        if (rows.some((r) => r.id === id && (!r.metadata?.actorId || variants.has(r.metadata.actorId)))) return true;
        if (rows.length < PAGE) break;
      }
    } catch {
      /* 逐变体失败继续 */
    }
  }
  return false;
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

  // ── 已确认：结构化事实 + 画像行（按稳定 claimId/factId 定位）──
  const nowIso = new Date().toISOString();
  const confirmed: MemoryCenterItem[] = [];
  const factFields = new Set<string>();
  const seenTexts = new Set<string>();
  const normText = (text: string): string => text.replace(/\s+/g, "").replace(/^[^：:]{1,14}[：:]/, "");
  const activeFacts = factStore?.getActiveFacts(actorId) ?? [];
  for (const fact of activeFacts) {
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

  // ── 记忆：长期记忆（Mem0 投影）/ 事件 / 承诺跟进 ──
  const longTerm = (await mem0RecordsFor(actorId)).map((m) => {
    const source = m.metadata?.source ?? "";
    return {
      id: m.id,
      text: String(m.memory ?? ""),
      source,
      sourceLabel: source.startsWith("import")
        ? "从别的 AI 导入"
        : source.includes("log") || source.includes("freeze")
          ? "对话日志固化"
          : "对话里记下的",
      updatedAt: m.updatedAt ?? m.createdAt ?? null,
      createdAt: m.createdAt ?? null,
      importance: m.metadata?.importance ?? null,
      sensitive: m.metadata?.sensitivity === "private" || m.metadata?.sensitivity === "restricted" || sensitivityOf(String(m.memory ?? "")) !== "normal",
      sensitivity: m.metadata?.sensitivity ?? sensitivityOf(String(m.memory ?? "")),
    };
  });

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
  const runtime = getAgenticMemoryRuntime();
  if (runtime?.memory && (await memoryEntryBelongsTo(actorId, id))) return { kind: "memory", raw: id };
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
      for (const m of await mem0RecordsFor(actorId, 500)) {
        const k = importFactKey(String(m.memory ?? ""));
        if (k) existingKeys.add(k);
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
    const runtime = getAgenticMemoryRuntime();
    if (!runtime?.ingest) {
      return reply.code(503).send({ ok: false, error: "长期记忆未启用" });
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
        // 走统一写入出口（writer 契约），不再绕过 ingest 直调 runtime.memory.add
        const writtenItems = await runtime.ingest.writeDecidedDetailed(actorId, `import:${idempotencyKey}`, text, "main", true, {
          context: "main",
          highSignal: true,
          sourceRole: "user",
          memoryDecision: "remember",
          importance: 0.7,
          imported: true,
          importedAt: nowIso,
        });
        if (writtenItems.some((r) => Boolean(r?.id))) {
          written++;
          existingKeys.add(key);
          // 主库同步：导入的用户事实同时落 L1（manual=true），Prompt 主库上下文立即可见
          writeManualFactsToPrimary(getMemoryComponents().primary, actorId, text, {
            sourceRef: `memory-center:import:${idempotencyKey}`,
            extraMetadata: { imported: true, importedAt: nowIso },
          });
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
        const primary = getMemoryComponents().primary;
        if (primary) {
          const rep = replaceManualFactsInPrimary(
            primary,
            actorId,
            `${target.field}：${target.value}`,
            `${target.field}：${value}`,
            { sourceRef: "memory-center:user-edit", extraMetadata: { factStoreId: result.fact.id } },
          );
          if (!rep.ok) return reply.code(409).send({ ok: false, error: "主库事实同步失败", rejected: rep.result.rejected });
        }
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
        const primary = getMemoryComponents().primary;
        if (primary && metaRow.line?.trim() && metaRow.line.trim() !== value) {
          const labelMatch = /^([^：:\s]{1,12})\s*[：:]/.exec(metaRow.line);
          const newLine = /[：:]/.test(value) || !labelMatch ? value : `${labelMatch[1]!.trim()}：${value}`;
          const rep = replaceManualFactsInPrimary(primary, actorId, metaRow.line, newLine, {
            sourceRef: "memory-center:user-edit",
            extraMetadata: { profileClaimId: resolved.raw },
          });
          if (!rep.ok) return reply.code(409).send({ ok: false, error: "主库事实同步失败", rejected: rep.result.rejected });
        }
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
        const runtime = getAgenticMemoryRuntime();
        if (!runtime?.memory) return reply.code(503).send({ ok: false, error: "记忆系统未启用" });
        const owned = await findOwnedMemoryRecord(actorId, resolved.raw);
        if (!owned) {
          return reply.code(404).send({ ok: false, error: "记忆不存在" });
        }
        const before = owned.record;
        // 主库同步（唯一权威源）：先写新验成功再撤旧，失败关闭返回 409 而不是假 ok
        const primary = getMemoryComponents().primary;
        const textChanged = Boolean(before?.memory && before.memory.trim() !== value.trim());
        if (primary && before?.memory && textChanged) {
          const rep = replaceManualFactsInPrimary(primary, actorId, before.memory, value, {
            sourceRef: `memory-center:edit:${resolved.raw}`,
            extraMetadata: { editedFrom: before.memory.slice(0, 120) },
          });
          if (!rep.ok) {
            return reply.code(409).send({ ok: false, error: "主库事实写入失败，已保留原记忆", rejected: rep.result.rejected });
          }
        }
        // 更新带归属变体过滤：索引层只改 actor_id 匹配的行
        await runtime.memory.update(resolved.raw, value, owned.variant);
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
        const runtime = getAgenticMemoryRuntime();
        if (!runtime?.lifecycle) return reply.code(503).send({ ok: false, error: "记忆系统未启用" });
        const owned = await findOwnedMemoryRecord(actorId, resolved.raw);
        if (!owned) {
          return reply.code(404).send({ ok: false, error: "记忆不存在" });
        }
        const oldText = owned.record.memory ?? "";
        // 删除带归属变体过滤：归属不符索引层不删、不记删除
        const deleted = await runtime.lifecycle.deleteByIds([resolved.raw], { actorId: owned.variant });
        if (deleted.length === 0) return reply.code(404).send({ ok: false, error: "记忆不存在或删除失败" });
        // 主库同步：这条记忆承载的 L1 事实/情景一并遗忘（关键词级墓碑，防再学习）
        const primary = getMemoryComponents().primary;
        if (primary && oldText) forgetManualDerivedFromPrimary(primary, actorId, oldText, "manual_delete");
        recordUserMemoryAction("forget");
        const snapshot = await buildMemoryCenter(actorId);
        return {
          ok: true,
          changed: true,
          revision: snapshot.revision,
          change: { type: "forget", id: resolved.raw },
          affects: { recall: true, memories: true, projections: ["long_term", "recall_index"] },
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
        const runtime = getAgenticMemoryRuntime();
        if (!runtime?.lifecycle) return reply.code(503).send({ ok: false, error: "记忆系统未启用" });
        const records = await mem0RecordsFor(actorId, 500);
        // 按实际存储变体分组删除，每批都带 actor 过滤（隔离收尾）
        const byVariant = new Map<string, string[]>();
        for (const record of records) {
          if (!record.id) continue;
          const variant = record.storedActorId ?? actorId;
          const list = byVariant.get(variant) ?? [];
          list.push(record.id);
          byVariant.set(variant, list);
        }
        let deletedCount = 0;
        for (const [variant, ids] of byVariant) {
          const deleted = await runtime.lifecycle.deleteByIds(ids, { actorId: variant });
          deletedCount += deleted.length;
        }
        cleared.longTerm = deletedCount;
        // 长期记忆清空必须连唯一权威源（memory-primary 主库）一起清，否则 Prompt 主库上下文仍残留
        const primary = getMemoryComponents().primary;
        if (primary) {
          for (const variant of actorIdVariants(actorId)) primary.purgeActor(variant);
        }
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
