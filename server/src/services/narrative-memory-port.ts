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
import type { MemoryPrimaryService } from "../memory-primary/index.js";
import { isJunkUtterance, isSyntheticActor } from "../memory-primary/service.js";

export type NarrativeMemoryContext = "main" | "notes";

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

  /** 写入独立事实主库（失败降级只记日志，不影响旧链路）。 */
  private writePrimary(
    actorId: string,
    text: string,
    source: string,
    opts: { sourceRole?: MemorySourceRole; eventTime?: string; highSignal?: boolean; record?: MemoryRecord; sourceEventId?: string } | undefined,
    unified?: import("../agentic-memory/unified-extractor.js").UnifiedExtraction,
  ): void {
    const primary = this.primary;
    if (!primary || !actorId || !text?.trim()) return;
    try {
      // 2026-12-23 修复：调用方未显式带 sourceRole 时（如整合回退路径），按「文本标记 → 来源通道」
      // 兜底解析角色；否则一律是 unknown，用户原话事实会被整批挡在 L1 之外。
      const role = resolveMemorySourceRole(opts?.sourceRole, text, source);
      const speakerRole =
        role === "user" ? "user" : role === "assistant" ? "assistant" : role === "tool" ? "tool" : role === "system" ? "system" : "unknown";
      // 确定性 eventId：同一轮写入被生命周期重放/重试时命中同一条 L0 事件，事实/情景不重复落库
      const eventKey = [actorId, source, role, opts?.eventTime ?? "", opts?.sourceEventId ?? "", text].join("\u0001");
      const eventId = `evt:${createHash("sha1").update(eventKey).digest("hex").slice(0, 32)}`;
      const event = primary.recordEvent(actorId, {
        eventId,
        speakerRole,
        messageKind: "chat",
        text,
        channel: source || "chat",
        eventTime: opts?.eventTime,
        observedAt: opts?.eventTime,
      });
      // 只有用户原话才可能进入 L1/L2；助手/工具/系统/测试账号/垃圾语料一律只留 L0
      if (speakerRole !== "user" || isSyntheticActor(actorId) || isJunkUtterance(text)) return;
      const facts = unified?.facts ?? [];
      for (const f of facts) {
        const quote = f.evidenceQuote && text.includes(f.evidenceQuote) ? f.evidenceQuote : text;
        const outcome = primary.recordFact(actorId, {
          predicate: f.field,
          value: f.value,
          temporal: f.temporal ?? "current",
          validFrom: f.validFrom ?? null,
          validTo: f.validTo ?? null,
          observedAt: opts?.eventTime,
          confidence: typeof f.confidence === "number" ? f.confidence : 0.85,
          sourceEventId: event.id,
          sourceRef: source || null,
          evidence: { quote, eventId: event.id, sourceRole: "user", observedAt: opts?.eventTime },
        });
        if (!outcome.ok) {
          console.log(`[memory-primary] 事实写入被拒（${outcome.reason}）：${f.field}`);
        }
      }
      // 用户明确要求忘掉的字段 → 墓碑 + 立即撤投影
      for (const field of unified?.forget ?? []) {
        if (field?.trim()) primary.forget(actorId, { predicate: field });
      }
      // L2 情景：高重要性事件永久保留，其余为短期流水（14 天 TTL 自动过期）
      const memories = (unified?.memories ?? []).slice(0, 2);
      const importance = typeof unified?.importance === "number" ? unified.importance : 0.5;
      if (memories.length > 0 && (unified?.decision === "remember" || opts?.highSignal)) {
        for (let i = 0; i < memories.length; i++) {
          const m = memories[i]!;
          primary.addEpisode(actorId, {
            episodeId: `ep:${event.id}:m${i}`,
            summary: m.slice(0, 240),
            occurredAt: opts?.eventTime,
            topics: facts.map((f) => f.field).slice(0, 6),
            salience: importance,
            permanent: importance >= 0.75,
            sourceEventIds: [event.id],
          });
        }
      } else if (opts?.highSignal) {
        primary.addEpisode(actorId, {
          episodeId: `ep:${event.id}:hs`,
          summary: text.slice(0, 200),
          occurredAt: opts?.eventTime,
          salience: 0.6,
          permanent: false,
          sourceEventIds: [event.id],
        });
      }
    } catch (err) {
      console.warn("[memory-primary] 写入失败（降级，不影响旧链路）:", err instanceof Error ? err.message : err);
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
    this.writePrimary(actorId, text, source, {
      sourceRole: opts?.sourceRole ?? record.sourceRole,
      highSignal: opts?.highSignal,
      eventTime: opts?.record?.eventTime,
      record,
    });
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
    this.writePrimary(actorId, text, source, opts, unified);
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

