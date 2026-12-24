import { createHash } from "node:crypto";
import type { AgenticMemoryIngestService } from "../agentic-memory/ingest.js";
import type { AgenticMemoryRetrievalService } from "../agentic-memory/retrieval.js";
import type { AgenticMemoryRecallCompressor } from "../agentic-memory/recall-compressor.js";
import type { MemoryBridgeService } from "../agentic-memory/memory-bridge-service.js";
import type {
  HumanLikeMemoryRecallResult,
  HumanLikeMemoryService,
  MemoryContextKind,
} from "./human-like-memory-service.js";
import { resolveMemorySourceRole, type MemorySourceRole } from "./memory-source-role.js";
import type { MemoryRecord } from "../agentic-memory/memory-record.js";
import { createMemoryRecord, memoryRecordMetadata } from "../agentic-memory/memory-record.js";
import { prepareMemoryWrite } from "../agentic-memory/write-policy.js";
import { admissionMetadata, decideMemoryAdmission, type MemoryTier } from "../memory-hub/admission.js";
import type { MemoryPrimaryService, SpeakerRole } from "../memory-primary/index.js";
import { isJunkUtterance, isSyntheticActor } from "../memory-primary/service.js";
import { extractDeterministicUserFacts } from "../agentic-memory/deterministic-facts.js";
import { extractDeterministicRelationTriples, canonicalRelationPredicate, normalizeSubjectEntity, relationArity, type RelationTripleDraft } from "../agentic-memory/relation-triples.js";

function predicateIsJunk(predicate: string): boolean {
  const p = (predicate ?? "").trim();
  return !p || p.length > 20 || /^(称呼|昵称)$/.test(p);
}

export type NarrativeMemoryContext = "main" | "notes";

/** 合批前的单条原始来源候选：主库 L0 必须逐字写这些原始输入，不能写 LLM 摘要句。 */
export type MemoryEvidenceSourceInput = {
  id?: string;
  sourceEventId?: string;
  text: string;
  sourceRef?: string;
  eventTime?: string;
  observedAt?: string;
  role?: string;
};

/** 记忆条目的来源事件：LTM 结论可回溯到具体哪一轮、发生在何时（而非整理时间）。 */
export type MemoryWriteProvenance = {
  /** 来源事件 id（memory_events.id） */
  sourceEventId?: string;
  /** 批量整理时的多个来源事件 id（一夜事件压成一条结论时用） */
  sourceEventIds?: string[];
  /** 事件发生时刻（ISO，不是入库时间） */
  eventTime?: string;
  /** 结构化来源角色：写入与召回都以该字段为准，不再靠正文猜 */
  sourceRole?: MemorySourceRole;
  /** 写入边界生成的不可变来源信封 */
  record?: MemoryRecord;
  /** 中心站准入分层：long_term（用户稳定事实）/ timeline（短期情景，带 expiresAt） */
  memoryTier?: MemoryTier;
  hubReason?: string;
  expiresAt?: string;
  /** 合批前的逐条原始候选（主库 L0 逐字落这些，L1 证据从这些里选原话子串） */
  evidenceSources?: MemoryEvidenceSourceInput[];
  /** 仅落带 TTL 的 L0 原始事件时间线，不写 L1/L2/旧长期图（LLM 判 reject 的普通用户输入也保留短期证据） */
  l0Only?: boolean;
};

/** persisted=false 表示至少一个必需落库侧未提交，调用方必须保留源流水重试。 */
export type WriteDecidedOutcome = { persisted: boolean; dropped?: boolean };

export type NarrativeMemoryPort = {
  ingest(
    actorId: string,
    text: string,
    source: string,
    opts?: {
      highSignal?: boolean;
      context?: NarrativeMemoryContext;
      sourceRole?: MemorySourceRole;
      /** 写入契约的调用方身份（memory.cognition / memory.longterm 的 producer） */
      writer?: string;
      record?: MemoryRecord;
    },
  ): Promise<void>;
  /**
   * 统一写入者出口：候选已经过整合链路裁决（decideMemoryWrite / 回声过滤 /
   * supersession），此处直接落库，不再二次决策。语义与 ingest 相同
   * （海马体 + Mem0 [+ hybrid 索引]），只是免去重复 LLM 裁决。
   *
   * unified 传入时为统一抽取产物（extraction 已含 memories/facts/commitments/
   * corrections）：Mem0 侧直存（infer:false）并经写入钩子驱动事实注册表等
   * 下游，text 仅作为认知图/hybrid 索引侧的内容。
   */
  writeDecided(
    actorId: string,
    text: string,
    source: string,
    opts: { context: NarrativeMemoryContext; highSignal: boolean } & MemoryWriteProvenance,
    unified?: import("../agentic-memory/unified-extractor.js").UnifiedExtraction,
  ): Promise<WriteDecidedOutcome | void>;
  buildNarrativeRecall(actorId: string, query: string): Promise<string>;
  buildCrossContextRecall(actorId: string, query: string): Promise<string>;
  buildDetailedRecall(actorId: string, query: string): Promise<string>;
  buildSourceRecall(actorId: string, query: string): Promise<string>;
  /** 同 actor 近期是否已写过同一内容（写入回执；未接线返回 false） */
  wasRecentlyWritten?(actorId: string, text: string): boolean;
  runSleepConsolidation(actorIds: string[]): Promise<
    Array<{
      actorId: string;
      dailyCleanupCount: number;
      weeklyMergedCount: number;
      monthlyAbstractedCount: number;
      consistencyFlagCount: number;
      knowledgePromotedCount: number;
      compressionRate: number;
      estimatedRecallPrecision: number;
      plannedActions: number;
      executedActions: number;
      stageReports: Array<{ stage: string; changed: number; notes: string[] }>;
    }>
  >;
  selfCheck(actorId: string, query: string): Promise<{ exists: boolean; domainId: string | null; confidence: number }>;
  getTelemetrySnapshot(): Record<string, unknown>;
};

/** 只保留有值的来源字段，避免把 undefined 写进 Mem0 metadata。 */
function pickProvenance(provenance: MemoryWriteProvenance): MemoryWriteProvenance {
  return {
    ...(provenance.sourceEventId ? { sourceEventId: provenance.sourceEventId } : {}),
    ...(provenance.sourceEventIds?.length ? { sourceEventIds: provenance.sourceEventIds } : {}),
    ...(provenance.eventTime ? { eventTime: provenance.eventTime } : {}),
    ...(provenance.sourceRole ? { sourceRole: provenance.sourceRole } : {}),
    ...(provenance.record ? { record: provenance.record } : {}),
    ...(provenance.memoryTier ? { memoryTier: provenance.memoryTier } : {}),
    ...(provenance.hubReason ? { hubReason: provenance.hubReason } : {}),
    ...(provenance.expiresAt ? { expiresAt: provenance.expiresAt } : {}),
    ...(provenance.evidenceSources?.length ? { evidenceSources: provenance.evidenceSources } : {}),
  };
}

async function unwrapRecall(
  recall: Promise<HumanLikeMemoryRecallResult>,
  compressor: AgenticMemoryRecallCompressor | null,
): Promise<string> {
  const result = await recall;
  if (!result.text) return "";
  return compressor ? compressor.compress(result.text) : result.text;
}

export class NarrativeMemoryFacade implements NarrativeMemoryPort {
  constructor(
    private readonly agenticIngest: AgenticMemoryIngestService | null,
    private readonly agenticRetrieval: AgenticMemoryRetrievalService | null,
    private readonly compressor: AgenticMemoryRecallCompressor | null,
    private readonly humanLikeMemory: HumanLikeMemoryService | null,
    /**
     * 方案 A 记忆桥接（可选）。注入后写入走 bridge.writeUnified（认知图 + Mem0
     * + 双向 linkage 一次完成），主召回走 buildFusedRecall（两路 RRF 融合）；
     * 未注入（AGENT_MEMORY_BRIDGE_ENABLED=false / 单测）保持旧双写 + 短路召回。
     */
    private readonly bridge: MemoryBridgeService | null = null,
    /**
     * 记忆写入后钩子（方案 E 偏好变更触发链路）。fire-and-forget：
     * 写入成功后异步通知（如 PreferenceChangeTrigger.noteMemoryWrite），
     * 钩子失败不影响写入主链路。
     */
    private readonly onWrite?: (actorId: string, text: string, source: string) => void | Promise<void>,
    /**
     * 独立事实主库（memory-primary，唯一权威源，2026-12-23）。注入后：
     *   - 写入：每轮记录 L0 证据事件；unified 抽取出的用户事实落 L1（证据必须逐字可回溯）；
     *     重要事件落 L2 情景（低重要性带 14 天 TTL，高重要性永久）；
     *   - 召回：在主链路召回文本前附上主库编译的【当前状态/计划中/相关回忆】上下文。
     * 未注入（单测/未启用）时保持原行为。
     */
    private readonly primary: MemoryPrimaryService | null = null,
  ) {}

  /**
   * 写入统一事实主库（返回是否成功提交主库写入；异常失败由 writeDecided 阻断旧库独写）。
   * 原则：
   *   1) L0 一律写原始候选原话（opts.evidenceSources），绝不把 `用户原话：“…”` 拼接摘要当用户原话；
   *   2) L1 事实证据 quote 必须逐字出现在某条真实 user L0 中，且值在该 quote 中，找不到就不落 L1；
   *   3) 显式遗忘/DELETE 先于新事实处理，新事实用新 L0 的 eventTime 触发重学；
   *   4) 每条原始来源独立算准入 TTL；非 user 来源只落 L0（角色准确、带 TTL），绝不进 L1。
   */
  private writePrimary(
    actorId: string,
    text: string,
    source: string,
    opts: {
      sourceRole?: MemorySourceRole;
      eventTime?: string;
      highSignal?: boolean;
      record?: MemoryRecord;
      sourceEventId?: string;
      sourceEventIds?: string[];
      evidenceSources?: MemoryEvidenceSourceInput[];
      l0Only?: boolean;
    } | undefined,
    unified?: import("../agentic-memory/unified-extractor.js").UnifiedExtraction,
  ): boolean {
    const primary = this.primary;
    if (!primary || !actorId) return true;
    const rawSources: MemoryEvidenceSourceInput[] = (opts?.evidenceSources?.length
      ? opts.evidenceSources
      : [{
          id: opts?.sourceEventId,
          sourceEventId: opts?.sourceEventId,
          text,
          sourceRef: source,
          eventTime: opts?.eventTime,
          observedAt: opts?.eventTime,
          role: opts?.sourceRole,
        }]
    ).filter((s) => s && typeof s.text === "string" && s.text.trim().length > 0);
    if (!rawSources.length && !unified?.facts?.length && !unified?.profileOps?.length) return true;

    try {
      type EvRow = import("../memory-primary/types.js").MemorySourceEvent;
      const l0ById = new Map<string, { event: EvRow; role: SpeakerRole; sourceInput: MemoryEvidenceSourceInput }>();
      for (const s of rawSources) {
        const channel = s.sourceRef ?? source ?? "chat";
        const role = resolveMemorySourceRole(s.role ?? opts?.sourceRole, s.text, channel);
        const speakerRole: SpeakerRole =
          role === "user" ? "user" : role === "assistant" ? "assistant" : role === "tool" ? "tool" : role === "system" ? "system" : "unknown";
        const admission = decideMemoryAdmission({
          text: s.text,
          source: channel,
          sourceRole: speakerRole,
          highSignal: opts?.highSignal,
        });
        if (admission.destination === "drop") continue;
        const evTime = s.eventTime ?? s.observedAt ?? opts?.eventTime;
        const eventKey = [actorId, channel, speakerRole, evTime ?? "", s.sourceEventId ?? s.id ?? "", s.text.trim()].join("\u0001");
        const eventId = `evt:${createHash("sha1").update(eventKey).digest("hex").slice(0, 32)}`;
        const event = primary.recordEvent(actorId, {
          eventId,
          speakerRole,
          messageKind: speakerRole === "assistant" ? "assistant_reply" : speakerRole === "tool" ? "tool_result" : "chat",
          text: s.text,
          channel,
          eventTime: evTime,
          observedAt: s.observedAt ?? evTime,
          expiresAt: admission.expiresAt ?? (speakerRole === "user" ? null : undefined),
        });
        l0ById.set(event.id, { event, role: speakerRole, sourceInput: s });
      }
      if (opts?.l0Only) return true;

      // 显式遗忘 / DELETE 先行：墓碑立好后，本轮新事实用不早于墓碑的 eventTime 重学
      const forgottenFields = new Set<string>();
      const doForgetField = (rawField: string, reason: string) => {
        const f = rawField.trim();
        if (!f || forgottenFields.has(f)) return;
        forgottenFields.add(f);
        primary.forget(actorId, { predicate: f, reason });
      };
      for (const field of unified?.forget ?? []) if (field?.trim()) doForgetField(field, "unified_forget");
      for (const op of unified?.profileOps ?? []) {
        if (op.op !== "DELETE") continue;
        const rawLabel = (op.line || op.match || "").split(/[：:]/)[0] ?? "";
        if (rawLabel.trim()) doForgetField(rawLabel, "profile_op_delete");
      }

      const userL0s = [...l0ById.values()].filter((item) => item.role === "user" && !isJunkUtterance(item.event.text));
      const normWs = (v: string) => v.replace(/\s+/g, " ").trim();
      const compact = (x: string) => x.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
      const findUserL0ForQuote = (quote: string, preferSourceId?: string, value?: string) => {
        const nq = normWs(quote);
        if (!nq) return null;
        const candidates = userL0s.filter((item) => normWs(item.event.text).includes(nq));
        if (!candidates.length) return null;
        const withValue = value ? candidates.filter((item) => compact(item.event.text).includes(compact(value))) : candidates;
        const pool = withValue.length ? withValue : candidates;
        if (preferSourceId) {
          const exact = pool.find((item) =>
            item.sourceInput.sourceEventId === preferSourceId || item.sourceInput.id === preferSourceId);
          if (exact) return exact;
        }
        return pool[0]!;
      };

      const succeededFactKeys = new Set<string>();
      const writeGroundedFact = (
        field: string,
        value: string,
        evInput: { quote: string; sourceEventId?: string },
        meta: Record<string, unknown> | undefined,
        extra?: {
          temporal?: import("../memory-primary/types.js").FactTemporal;
          validFrom?: string | null;
          validTo?: string | null;
          confidence?: number;
          valueArity?: import("../memory-primary/types.js").FactValueArity;
          polarity?: import("../memory-primary/types.js").FactPolarity;
          entity?: string;
        },
      ) => {
        const target = findUserL0ForQuote(evInput.quote, evInput.sourceEventId, value);
        if (!target) return false;
        const epistemicStatus = meta?.epistemicStatus === "inferred" ? "inferred"
          : meta?.epistemicStatus === "unverified" ? "unconfirmed" : "self_reported";
        const outcome = primary.recordFact(actorId, {
          entity: extra?.entity,
          predicate: field,
          value,
          polarity: extra?.polarity,
          valueArity: extra?.valueArity,
          temporal: extra?.temporal ?? "current",
          validFrom: extra?.validFrom ?? null,
          validTo: extra?.validTo ?? null,
          observedAt: target.event.eventTime,
          confidence: extra?.confidence ?? 0.85,
          epistemic: epistemicStatus,
          usagePolicy: meta?.usagePolicy === "only_when_asked" ? "only_when_asked" : "background",
          allowExplicitRelearn: forgottenFields.has(field),
          sourceEventId: target.event.id,
          sourceRef: target.sourceInput.sourceRef ?? source ?? null,
          evidence: {
            quote: evInput.quote,
            eventId: target.event.id,
            sourceRole: "user",
            observedAt: target.event.eventTime,
          },
          metadata: {
            ...(meta ?? {}),
            ...(extra?.entity && extra.entity !== "user" ? { objectIsEntity: meta?.objectIsEntity ?? false } : {}),
            sourceEventIds: [...new Set([
              ...(Array.isArray(opts?.sourceEventIds) ? opts.sourceEventIds : []),
              target.sourceInput.sourceEventId ?? target.sourceInput.id ?? target.event.id,
            ].filter(Boolean))],
          },
        });
        if (outcome.ok) {
          succeededFactKeys.add(`${field}::${value}::${extra?.polarity ?? "positive"}`);
          return true;
        }
        console.log(`[memory-primary] 事实写入被拒（${outcome.reason}）：${field}`);
        return false;
      };

      for (const f of unified?.facts ?? []) {
        const quotePairs: Array<{ quote: string; sourceEventId?: string }> = [];
        const seenQ = new Set<string>();
        const pushQ = (q?: string, sid?: string) => {
          const t = q?.trim();
          if (!t || seenQ.has(`${sid ?? ""}|${t}`)) return;
          seenQ.add(`${sid ?? ""}|${t}`);
          quotePairs.push({ quote: t, ...(sid ? { sourceEventId: sid } : {}) });
        };
        for (const ev of f.metadata?.evidence ?? []) pushQ(ev.quote, ev.sourceEventId ?? undefined);
        if (f.evidenceQuote) pushQ(f.evidenceQuote);
        if (!quotePairs.length) {
          console.warn(`[memory-primary] 跳过无逐字原话证据的 L1：${f.field}`);
          continue;
        }
        const metaRec = (f.metadata as unknown as Record<string, unknown>) ?? undefined;
        writeGroundedFact(f.field, f.value, quotePairs[0]!, metaRec, {
          temporal: f.temporal ?? "current",
          validFrom: f.validFrom ?? null,
          validTo: f.validTo ?? null,
          confidence: typeof f.confidence === "number" ? f.confidence : 0.85,
          valueArity: (f as unknown as { valueArity?: import("../memory-primary/types.js").FactValueArity }).valueArity,
        });
        for (const extraQ of quotePairs.slice(1, 4)) {
          writeGroundedFact(f.field, f.value, extraQ, metaRec, {
            temporal: f.temporal ?? "current",
            validFrom: f.validFrom ?? null,
            validTo: f.validTo ?? null,
            confidence: typeof f.confidence === "number" ? f.confidence : 0.85,
          });
        }
      }

      for (const op of unified?.profileOps ?? []) {
        if (op.op === "DELETE") continue;
        const m = /^([^：:]{1,24})[：:]\s*(.+)$/.exec((op.line ?? "").trim());
        if (!m) continue;
        const field = m[1]!.trim();
        const value = m[2]!.trim();
        const evQuote = op.metadata?.evidence?.[0]?.quote ?? op.evidenceQuote ?? "";
        const evSid = op.metadata?.evidence?.[0]?.sourceEventId ?? undefined;
        if (!evQuote || succeededFactKeys.has(`${field}::${value}::positive`)) continue;
        writeGroundedFact(field, value, { quote: evQuote, sourceEventId: evSid }, (op.metadata as unknown as Record<string, unknown>) ?? undefined);
      }

      // 确定性用户自述补充：LLM 漏抽开放式字段或降级无 unified 时，从逐字 user L0 补高置信 L1
      for (const [evId, entry] of l0ById) {
        if (entry.role !== "user" || isJunkUtterance(entry.event.text)) continue;
        for (const d of extractDeterministicUserFacts(entry.event.text)) {
          const pol = d.polarity ?? "positive";
          if (succeededFactKeys.has(`${d.field}::${d.value}::${pol}`)) continue;
          writeGroundedFact(
            d.field,
            d.value,
            { quote: entry.event.text, sourceEventId: evId },
            { origin: "deterministic_user_rule", epistemicStatus: "self_reported", verification: "grounded" },
            { polarity: d.polarity, valueArity: d.field === "喜欢" ? "multi" : undefined },
          );
        }
      }

      // 实体关系三元组：LLM relations 主抽 + 确定性高置信补充；全部过 user L0 逐字证据与实体包含校验
      const relationSeen = new Set<string>();
      const writeTriple = (draft: RelationTripleDraft) => {
        const subject = normalizeSubjectEntity(draft.subject);
        const object = (draft.object ?? "").trim();
        const predCanon = canonicalRelationPredicate(draft.predicate);
        if (!subject || !object || subject.length > 40 || object.length > 40 || predicateIsJunk(predCanon)) return;
        const dKey = `${subject}|${predCanon}|${object}`;
        if (relationSeen.has(dKey)) return;
        relationSeen.add(dKey);
        // 证据原句必须同时包含主体（或主体为「我」）与宾语（quoteContainsValue 大小写/空白容忍）
        const compactText = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
        const userL0sAll = [...userL0s];
        const matched = draft.evidenceQuote
          ? findUserL0ForQuote(draft.evidenceQuote, undefined, object) ?? userL0sAll.find((x) => compactText(x.event.text).includes(compactText(draft.evidenceQuote!)) && compactText(x.event.text).includes(compactText(object)))
          : null;
        const l0Pool = matched ? [matched, ...userL0sAll.filter((x) => x !== matched)] : userL0sAll;
        const target = l0Pool.find((x) => {
          const ct = compactText(x.event.text);
          return ct.includes(compactText(object)) && (subject === "user" || ct.includes(compactText(subject)));
        });
        if (!target) return;
        const quote = target.event.text;
        writeGroundedFact(
          predCanon.slice(0, 20),
          object.slice(0, 60),
          { quote, sourceEventId: target.event.id },
          { origin: "relation_triple", objectIsEntity: true, epistemicStatus: "self_reported", verification: "grounded" },
          {
            entity: subject,
            valueArity: predCanon === "居住地" ? "single" : relationArity(predCanon),
            validFrom: draft.validFrom ?? null,
          },
        );
      };
      for (const r of unified?.relations ?? []) writeTriple(r);
      for (const [evId, entry] of l0ById) {
        if (entry.role !== "user" || isJunkUtterance(entry.event.text)) continue;
        for (const d of extractDeterministicRelationTriples(entry.event.text)) writeTriple(d);
      }

      // 程序性记忆：从用户原话提炼显式做事规则（内部校验 user L0 与注入安全清洗）
      for (const [evId, entry] of l0ById) {
        if (entry.role !== "user") continue;
        try {
          primary.learnProceduresFromUtterance(actorId, entry.event);
        } catch {
          // 程序性学习失败不阻塞主事实写入
        }
      }

      const memories = (unified?.memories ?? []).slice(0, 3);
      const importance = typeof unified?.importance === "number" ? unified.importance : 0.5;
      const userEventIds = [...l0ById.values()].filter((x) => x.role === "user").map((x) => x.event.id);
      if (userEventIds.length > 0 && !isSyntheticActor(actorId)) {
        const topics = [...new Set([...(unified?.facts ?? []).map((f) => f.field), ...[...succeededFactKeys].map((k) => k.split("::")[0]!)])].slice(0, 6);
        if (memories.length > 0 && (unified?.decision === "remember" || opts?.highSignal)) {
          memories.forEach((m, i) => {
            const matchedIds = userEventIds.filter((eid) => {
              const et = l0ById.get(eid)?.event.text.trim() ?? "";
              return et.length >= 4 && m.includes(et.slice(0, Math.min(20, et.length)));
            });
            const linkedIds = matchedIds.length > 0 ? matchedIds : userEventIds;
            const epKey = `${linkedIds.join(",")}:${m.slice(0, 80)}`;
            primary.addEpisode(actorId, {
              episodeId: `ep:${createHash("sha1").update(epKey).digest("hex").slice(0, 32)}:${i}`,
              summary: m.slice(0, 240),
              occurredAt: l0ById.get(linkedIds[0]!)!.event.eventTime,
              topics,
              salience: importance,
              permanent: importance >= 0.75,
              sourceEventIds: linkedIds,
            });
          });
        }
      }
      return true;
    } catch (err) {
      console.warn("[memory-primary] 写入异常（触发上游回灌，不降级独写旧库）:", err instanceof Error ? (err.stack ?? err.message) : err);
      return false;
    }
  }

  /** 主库编译的上下文块（失败返回空串，不阻塞主召回）。 */
  private async primaryRecallBlock(actorId: string, query: string): Promise<string> {
    if (!this.primary) return "";
    try {
      const res = await this.primary.compileContext(actorId, query);
      return res?.block?.trim() ?? "";
    } catch (err) {
      console.warn("[memory-primary] 召回失败（降级）:", err instanceof Error ? err.message : err);
      return "";
    }
  }

  private joinRecall(base: string, block: string): string {
    if (!block) return base;
    if (!base) return block;
    return `${block}\n\n${base}`;
  }

  async ingest(
    actorId: string,
    text: string,
    source: string,
    opts?: {
      highSignal?: boolean;
      context?: NarrativeMemoryContext;
      sourceRole?: MemorySourceRole;
      /** 写入契约的调用方身份（memory.cognition / memory.longterm 的 producer） */
      writer?: string;
      record?: MemoryRecord;
    },
  ): Promise<void> {
    const context = (opts?.context ?? "main") as MemoryContextKind;
    const record = opts?.record ?? createMemoryRecord({
      actorId,
      sourceRef: source,
      text,
      sourceRole: opts?.sourceRole,
      kind: opts?.highSignal ? "fact" : "event",
    });

    const admission = decideMemoryAdmission({
      text,
      source,
      sourceRole: opts?.sourceRole ?? record.sourceRole,
      highSignal: opts?.highSignal === true,
    });
    if (admission.destination === "drop") return;
    const primaryOk = this.writePrimary(actorId, text, source, {
      sourceRole: opts?.sourceRole ?? record.sourceRole,
      highSignal: opts?.highSignal,
      eventTime: opts?.record?.eventTime,
      record,
    });
    if (this.primary && !primaryOk) throw new Error("Primary memory write failed");
    const tierMeta = admissionMetadata(admission);

    if (this.bridge) {
      const result = await this.bridge.writeUnified(actorId, source, text, {
        context,
        highSignal: opts?.highSignal === true,
        sourceRole: record.sourceRole,
        record,
        memoryTier: admission.tier ?? undefined,
        hubReason: admission.reason,
        expiresAt: admission.expiresAt,
      });
      if (!result.ok) throw new Error(`Memory write incomplete: ${result.status ?? "failed"}`);
      if (result.status !== "rejected") this.fireOnWrite(actorId, text, source);
      return;
    }

    const prepared = prepareMemoryWrite(actorId, source, text);
    if (prepared.rejected) return;
    text = prepared.text;
    if (!this.humanLikeMemory && !this.agenticIngest) throw new Error("No memory writer configured");

    if (this.humanLikeMemory) {
      await this.humanLikeMemory.ingest(actorId, text, source, {
        context,
        metadata: {
          highSignal: opts?.highSignal === true,
          ...memoryRecordMetadata(record),
          ...tierMeta,
        },
        writer: opts?.writer ?? "NarrativeMemoryFacade",
      });
      await this.humanLikeMemory.flushPersistence();
    }

    if (this.agenticIngest) {
      await this.agenticIngest.ingestText(actorId, source, text, {
        highSignal: opts?.highSignal,
        context,
        sourceRole: record.sourceRole,
        record,
      });
    }
    this.fireOnWrite(actorId, text, source);
  }

  async writeDecided(
    actorId: string,
    text: string,
    source: string,
    opts: { context: NarrativeMemoryContext; highSignal: boolean } & MemoryWriteProvenance,
    unified?: import("../agentic-memory/unified-extractor.js").UnifiedExtraction,
  ): Promise<WriteDecidedOutcome> {
    const context = opts.context as MemoryContextKind;
    const record = opts.record ?? createMemoryRecord({
      actorId,
      sourceRef: opts.sourceEventId ? `event:${opts.sourceEventId}` : source,
      text,
      sourceRole: opts.sourceRole,
      kind: opts.highSignal ? "fact" : "event",
      sourceEventId: opts.sourceEventId,
      eventTime: opts.eventTime,
    });
    // 中心站准入：联想元评论/演化日志/路由噪声等在写入边界直接丢弃（不落任何长期载体）
    const admission = decideMemoryAdmission({
      text,
      source,
      sourceRole: opts.sourceRole ?? record.sourceRole,
      highSignal: opts.highSignal,
    });
    if (admission.destination === "drop") return { persisted: true, dropped: true };
    // 主库优先且失败关闭：主库写异常时不继续写旧库，避免主库空/旧而旧库单独前进的「双轨漂移」。
    const primaryOk = this.writePrimary(actorId, text, source, opts, unified);
    if (this.primary && !primaryOk) return { persisted: false };
    if (opts.l0Only) return { persisted: true };
    // 2026-12-23 修复：上游已裁决的 memoryTier 优先，重算准入不再覆盖它；
    // 仅当上游未给 tier 时采用准入结果；long_term 一律不设过期时间。
    const upstreamTier = opts.memoryTier === "timeline" || opts.memoryTier === "long_term" ? opts.memoryTier : null;
    const effectiveTier = upstreamTier ?? admission.tier;
    const effectiveExpiresAt = effectiveTier === "long_term" ? undefined : (opts.expiresAt ?? admission.expiresAt);
    const tierMeta: Record<string, unknown> = effectiveTier
      ? {
          memoryTier: effectiveTier,
          hubReason: admission.reason,
          ...(effectiveExpiresAt ? { expiresAt: effectiveExpiresAt } : {}),
        }
      : admissionMetadata(admission);
    const provenance = {
      ...pickProvenance(opts),
      record,
      memoryTier: effectiveTier ?? undefined,
      hubReason: admission.reason,
      expiresAt: effectiveExpiresAt,
    };
    if (this.bridge) {
      const result = await this.bridge.writeUnified(
        actorId,
        source,
        text,
        {
          context,
          highSignal: opts.highSignal,
          ...provenance,
        },
        unified,
      );
      if (result.ok && result.status !== "rejected") this.fireOnWrite(actorId, text, source);
      return { persisted: result.ok };
    }
    const prepared = prepareMemoryWrite(actorId, source, text, unified);
    unified = prepared.extraction;
    let attempted = 0;
    let failed = 0;
    if (this.humanLikeMemory && prepared.text) {
      attempted++;
      try {
        const nodeId = await this.humanLikeMemory.ingest(actorId, prepared.text, source, {
          context,
          metadata: { highSignal: opts.highSignal, ...provenance, ...tierMeta },
        });
        // 无异常的 null 是图侧策略性拒绝，不是失败：跳过图侧、继续 Mem0 侧。
        // 判成失败会进生命周期重试账本无限重放（哥帅吗毒丸事故，2026-12-13）。
        if (nodeId) await this.humanLikeMemory.flushPersistence();
      } catch (err) {
        failed++;
        console.error("[NarrativeMemoryFacade] 海马体写入失败:", err);
      }
    }
    if (this.agenticIngest) {
      attempted++;
      try {
        if (unified) {
          await this.agenticIngest.persistUnifiedExtraction(
            actorId,
            source,
            unified,
            context,
            opts.highSignal,
            text,
            provenance,
          );
        } else {
          await this.agenticIngest.writeDecided(
            actorId,
            source,
            text,
            context,
            opts.highSignal,
            provenance,
          );
        }
      } catch (err) {
        failed++;
        console.error("[NarrativeMemoryFacade] Mem0 写入失败:", err);
      }
    }
    const persisted = failed === 0 && (attempted > 0 || prepared.rejected);
    if (persisted && !prepared.rejected) this.fireOnWrite(actorId, text, source);
    return { persisted };
  }

  /** 写入后钩子（fire-and-forget，异常只记日志不抛出） */
  private fireOnWrite(actorId: string, text: string, source: string): void {
    if (!this.onWrite) return;
    try {
      void Promise.resolve(this.onWrite(actorId, text, source)).catch((err) => {
        console.log(`[NarrativeMemoryFacade] onWrite 钩子失败（忽略）: ${err}`);
      });
    } catch (err) {
      console.log(`[NarrativeMemoryFacade] onWrite 钩子抛错（忽略）: ${err}`);
    }
  }

  async buildNarrativeRecall(actorId: string, query: string): Promise<string> {
    const primaryBlock = await this.primaryRecallBlock(actorId, query);
    if (this.bridge) {
      const fused = await this.bridge.buildFusedRecall(actorId, query, { context: "main" });
      const base = this.compressor && fused ? await this.compressor.compress(fused) : fused;
      return this.joinRecall(base, primaryBlock);
    }

    if (this.humanLikeMemory) {
      const base = await unwrapRecall(
        this.humanLikeMemory.buildRecall(actorId, query, {
          context: "main",
          crossDomain: false,
          detailLevel: "summary",
        }),
        this.compressor,
      );
      return this.joinRecall(base, primaryBlock);
    }

    if (!this.agenticRetrieval) return primaryBlock;
    const recall = await this.agenticRetrieval.buildRecall(actorId, query);
    const base = this.compressor && recall ? await this.compressor.compress(recall) : recall;
    return this.joinRecall(base, primaryBlock);
  }

  async buildCrossContextRecall(actorId: string, query: string): Promise<string> {
    const primaryBlock = await this.primaryRecallBlock(actorId, query);
    if (this.bridge) {
      const fused = await this.bridge.buildFusedRecall(actorId, query, { context: "any" });
      const base = this.compressor && fused ? await this.compressor.compress(fused) : fused;
      return this.joinRecall(base, primaryBlock);
    }

    if (this.humanLikeMemory) {
      const base = await unwrapRecall(
        this.humanLikeMemory.buildRecall(actorId, query, {
          context: "main",
          crossDomain: true,
          detailLevel: "summary",
        }),
        this.compressor,
      );
      return this.joinRecall(base, primaryBlock);
    }

    if (!this.agenticRetrieval) return primaryBlock;
    const recall = await this.agenticRetrieval.buildCrossContextRecall(actorId, query);
    const base = this.compressor && recall ? await this.compressor.compress(recall) : recall;
    return this.joinRecall(base, primaryBlock);
  }

  async buildDetailedRecall(actorId: string, query: string): Promise<string> {
    if (!this.humanLikeMemory) return this.buildNarrativeRecall(actorId, query);
    return unwrapRecall(
      this.humanLikeMemory.buildRecall(actorId, query, {
        context: "main",
        crossDomain: true,
        detailLevel: "detail",
      }),
      this.compressor,
    );
  }

  async buildSourceRecall(actorId: string, query: string): Promise<string> {
    if (!this.humanLikeMemory) return this.buildNarrativeRecall(actorId, query);
    return unwrapRecall(
      this.humanLikeMemory.buildRecall(actorId, query, {
        context: "main",
        crossDomain: true,
        detailLevel: "source",
      }),
      this.compressor,
    );
  }

  wasRecentlyWritten(actorId: string, text: string): boolean {
    return this.bridge?.hasRecentWrite(actorId, text) ?? false;
  }

  async runSleepConsolidation(actorIds: string[]): Promise<
    Array<{
      actorId: string;
      dailyCleanupCount: number;
      weeklyMergedCount: number;
      monthlyAbstractedCount: number;
      consistencyFlagCount: number;
      knowledgePromotedCount: number;
      compressionRate: number;
      estimatedRecallPrecision: number;
      plannedActions: number;
      executedActions: number;
      stageReports: Array<{ stage: string; changed: number; notes: string[] }>;
    }>
  > {
    if (!this.humanLikeMemory || actorIds.length === 0) return [];
    return this.humanLikeMemory.runSleepCycleForActors(actorIds);
  }

  async selfCheck(actorId: string, query: string): Promise<{ exists: boolean; domainId: string | null; confidence: number }> {
    if (!this.humanLikeMemory) return { exists: false, domainId: null, confidence: 0 };
    const recall = await this.humanLikeMemory.buildRecall(actorId, query, {
      context: "main",
      crossDomain: false,
      detailLevel: "summary",
      limit: 1,
    });
    return {
      exists: recall.recalledNodeIds.length > 0,
      domainId: recall.recalledNodeIds.length > 0 ? recall.domainId : null,
      confidence: recall.confidence,
    };
  }

  getTelemetrySnapshot(): Record<string, unknown> {
    return this.humanLikeMemory?.getTelemetrySnapshot() ?? {};
  }
}

export function createNarrativeMemoryPort(opts: {
  agenticIngest: AgenticMemoryIngestService | null;
  agenticRetrieval: AgenticMemoryRetrievalService | null;
  compressor: AgenticMemoryRecallCompressor | null;
  humanLikeMemory: HumanLikeMemoryService | null;
  bridge?: MemoryBridgeService | null;
  /** 写入后钩子（方案 E 偏好变更触发链路；fire-and-forget） */
  onWrite?: (actorId: string, text: string, source: string) => void | Promise<void>;
  /** 独立事实主库（可选；注入后自动 L0/L1/L2 写入与主库上下文召回） */
  primary?: MemoryPrimaryService | null;
}): NarrativeMemoryPort | null {
  if (!opts.agenticIngest && !opts.agenticRetrieval && !opts.humanLikeMemory && !opts.bridge && !opts.primary) {
    return null;
  }
  return new NarrativeMemoryFacade(
    opts.agenticIngest,
    opts.agenticRetrieval,
    opts.compressor,
    opts.humanLikeMemory,
    opts.bridge ?? null,
    opts.onWrite,
    opts.primary ?? null,
  );
}

