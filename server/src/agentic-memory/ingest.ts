import type { MemoryIndex as Memory } from "./memory-index.js";

import { decideMemoryWrite } from "../services/memory-decision-engine.js";
import { factValueInText } from "../services/memory-record-utils.js";
import {
  normalizeMemorySourceRole,
  type MemorySourceRole,
} from "../services/memory-source-role.js";
import { assertMemoryWriter } from "../memory/memory-authority.js";
import { isEphemeralActorId, warnEphemeralActorMemoryBlocked } from "../agent/actor-id.js";
import { gateLtmWrite } from "./ltm-write-gate.js";
import { peekMemorySuppressionStore } from "./memory-suppression.js";
import { prepareMemoryWrite } from "./write-policy.js";
import {
  createMemoryRecord,
  memoryRecordFromMetadata,
  memoryRecordMetadata,
  type MemoryRecord,
} from "./memory-record.js";
import {
  extractUnified,
  isMemoryUnifiedExtractEnabled,
  isProfileExtractHint,
  type UnifiedExtraction,
  type UnifiedProfileOp,
  type UnifiedUnderstanding,
  type UnifiedLlmClient,
} from "./unified-extractor.js";
import { topicTagsFor } from "./travel-tagger.js";
import { markProfileExtractionDone } from "./profile-extraction-status.js";
import { resolveExtractorRevision } from "./extractor-revision.js";

/** Mem0 add(infer:true) 抽取出的单条记忆 */
export interface Mem0WrittenItem {
  id: string;
  memory: string;
  metadata?: Record<string, unknown>;
}

/**
 * Mem0 落库完成事件（写入钩子入参）。
 * 方案 B（账本落账）、方案 D（溯源登记）都从此处取数——
 * 复用 Mem0 infer 的抽取结果，不额外调 LLM。
 * unified 路径（P1-6）额外携带 corrections/facts（同一次 LLM 的产物，钩子直接消费）。
 */
export interface Mem0WriteEvent {
  actorId: string;
  sourceId: string;
  context: "main" | "notes";
  highSignal: boolean;
  /** 写入边界生成的不可变来源信封 */
  record?: MemoryRecord;
  /** Mem0 infer/unified 抽取结果（含记忆 id，供账本/溯源关联） */
  results: Mem0WrittenItem[];
  /** 统一抽取路径携带：用户纠正（钩子走 supersession + 溯源级联） */
  corrections?: import("./unified-extractor.js").UnifiedCorrection[];
  /** 统一抽取路径携带：对话理解（钩子走理解档案 topic 级 upsert + 演变历史） */
  understandings?: UnifiedUnderstanding[];
  /** 统一抽取路径携带：结构化事实（钩子走事实库字段级 latest-wins upsert） */
  facts?: import("./unified-extractor.js").UnifiedFact[];
  /** 统一抽取路径携带：用户明确要求忘掉的档案字段（钩子走字段级 supersede） */
  forget?: string[];
  /** 统一抽取路径携带：角色→人名指代映射（钩子走事实库 指代·role 字段落库） */
  referents?: import("./unified-extractor.js").UnifiedReferent[];
  /**
   * 统一抽取路径携带：未来个人事件（§3.5 承诺跟进）。钩子消费者是 FollowUpService：
   * 落 commitments(kind='follow_up') 一行 + 到 followAt 经统一管道开口一次。
   */
  followUps?: import("./unified-extractor.js").UnifiedFollowUp[];
  /** 统一抽取路径携带：重要日子（2026-12-24），ImportantDateService 写入钩子消费 */
  importantDates?: import("./unified-extractor.js").UnifiedImportantDate[];
  /** 统一抽取路径携带：待定事项（2026-12-24），写入钩子物化为 tentative 草稿任务 */
  pendingPlans?: import("./unified-extractor.js").UnifiedPendingPlan[];
  /**
   * 统一抽取路径携带：用户画像增量操作（同一次 LLM 的产物）。
   * 画像聚合器注册钩子消费后确定性落位，不再单独跑画像抽取调用。
   */
  profileOps?: UnifiedProfileOp[];
}

export type Mem0WriteHook = (event: Mem0WriteEvent) => void | Promise<void>;

/** 低信号统一写入者接管后的投递口（memory-consolidation-service，bootstrap 接线） */
export type LowSignalSink = (entry: {
  actorId: string;
  sourceId: string;
  text: string;
  context: "main" | "notes";
  sourceRole?: MemorySourceRole;
  record?: MemoryRecord;
}) => void;

export class AgenticMemoryIngestService {
  private lowSignalSink: LowSignalSink | null = null;
  private writeHooks: Array<{ hook: Mem0WriteHook; critical: boolean }> = [];
  /** 统一抽取 LLM 客户端（测试注入 fake；生产为 null 走内部 OpenAI 构造） */
  private extractionClient: UnifiedLlmClient | null = null;
  /** 当前画像快照读取口（统一抽取捎带画像任务用；未注入则不带画像） */
  private profileSnapshot: ((actorId: string) => Promise<string | null>) | null = null;
  /** 统一写入者缺位告警的节流计数（避免每轮刷屏） */
  private missingWriterWarned = 0;

  constructor(private readonly memory: Memory) {}

  /** 注入统一抽取客户端（e2e 测试用；生产不调用） */
  setExtractionClient(client: UnifiedLlmClient | null): void {
    this.extractionClient = client;
  }

  /**
   * 注入当前画像快照读取口（bootstrap 接线到 UserProfileAggregator）。
   * 未注入时统一抽取不捎带画像任务，行为与旧版一致。
   */
  setProfileSnapshotProvider(fn: ((actorId: string) => Promise<string | null>) | null): void {
    this.profileSnapshot = fn;
  }

  /**
   * 判断本轮是否需要在统一抽取里捎带画像操作：
   * 高信号轮或命中个人陈述预筛才带当前画像（普通闲聊不增加 prompt 体积）。
   * 读取画像失败按无画像处理，不阻断记忆主链路。
   */
  private async resolveProfileContext(
    actorId: string,
    text: string,
    highSignal: boolean,
  ): Promise<{ currentProfile: string } | undefined> {
    if (!this.profileSnapshot) return undefined;
    if (!highSignal && !isProfileExtractHint(text)) return undefined;
    const currentProfile = await this.profileSnapshot(actorId).catch(() => null);
    return { currentProfile: currentProfile ?? "" };
  }

  /**
   * 注入统一写入者接管口。设置后低信号内容不再走内置内存缓冲，
   * 而是投递给 memory-consolidation-service 的候选队列（唯一整合链路）；
   * 未设置（统一写入者关闭/测试）时保持原缓冲行为。
   */
  setLowSignalSink(sink: LowSignalSink | null): void {
    this.lowSignalSink = sink;
  }

  /**
   * 注册 Mem0 落库后钩子（方案 B/C/D 的统一取数口）。
   * critical 钩子失败阻止成功回执；非关键通知失败只记录告警。
   */
  addWriteHook(hook: Mem0WriteHook, options?: { critical?: boolean }): void {
    this.writeHooks.push({ hook, critical: options?.critical === true });
  }

  /**
   * 旁路结构化产物直投钩子（记忆正文另有落库路径时用）：让批量抽取已经产出的
   * understandings / facts / corrections / referents / forget 仍由同一批钩子
   * 消费者落位，而不是在调用方另写一套落库逻辑。results 传空＝账本与溯源不动作。
   */
  publishUnifiedSideChannels(
    event: Omit<Mem0WriteEvent, "results" | "context"> & { context?: "main" | "notes" },
  ): Promise<void> {
    return this.fireWriteHooks({ context: "main", ...event, results: [] });
  }

  private async fireWriteHooks(event: Mem0WriteEvent): Promise<void> {
    const failures: unknown[] = [];
    for (const { hook, critical } of this.writeHooks) {
      try {
        await hook(event);
      } catch (err) {
        if (critical) failures.push(err);
        else console.error("[agentic-memory] notification hook failed:", err);
      }
    }
    if (failures.length) throw new AggregateError(failures, "Critical memory projections did not commit");
  }

  /**
   * 兼容旧调用（默认 context=main）。新调用请显式传 context 区分主会话 vs 笔记会话。
   */
  async ingestText(
    actorId: string,
    sourceId: string,
    text: string,
    opts?: {
      highSignal?: boolean;
      context?: "main" | "notes";
      sourceRole?: MemorySourceRole;
      record?: MemoryRecord;
    },
  ): Promise<void> {
    // v3 写入门：任务态/提醒回执/协议残留不入长期链路
    const gateVerdict = gateLtmWrite(text, sourceId);
    if (!gateVerdict.admit) {
      console.log(`[ltm-gate] 拒绝 ingestText(${gateVerdict.reason}) source=${sourceId}: ${text.slice(0, 60)}`);
      return;
    }
    const t = gateVerdict.cleaned;
    if (!t || t.length < 4) return;

    // 匿名身份治理：无稳定身份的对话不进长期记忆（共享桶 = 跨请求串台源）
    if (isEphemeralActorId(actorId)) {
      warnEphemeralActorMemoryBlocked(actorId, "Mem0 长期记忆写入");
      return;
    }

    const context = opts?.context ?? "main";
    const record = opts?.record ?? createMemoryRecord({
      actorId,
      sourceRef: sourceId,
      text: t,
      sourceRole: opts?.sourceRole,
      kind: opts?.highSignal ? "fact" : "event",
    });
    const sourceRole = record.sourceRole;

    if (opts?.highSignal) {
      await this.ingestHighSignal(
        actorId,
        sourceId,
        t,
        context,
        sourceRole,
        memoryRecordMetadata(record),
      );
      return;
    }

    // 低信号轮不自行抽取：画像/理解/事实的抽取由夜间批（profile-write-scheduler
    // 的 T2，读 turn-wal 全文）统一承担，低信号内容先进整合队列由统一写入者裁决。
    // 2026-11-13 移除旧 PROFILE_WRITE_SCHEDULING=legacy 档——那一档让低信号轮
    // 再跑一次 extractUnified，与夜间批构成两套并行的画像写入实现（残片上抽
    // 画像是 token 浪费与噪音的主要来源）。

    if (this.lowSignalSink) {
      this.lowSignalSink({ actorId, sourceId, text: t, context, sourceRole, record });
      return;
    }

    // 统一写入者未接管（AGENT_MEMORY_CONSOLIDATION_ENABLED=0 / 测试）：低信号
    // 内容没有写者。旧实现在此直写 Mem0（infer:true），那是**第二套抽取语义**
    // ——Mem0 内置蒸馏器与 extractUnified 的决策/评分口径不一致，同一段话在
    // 两条链路上会产出不同的记忆条目。单一写者原则下宁可丢：显式关掉统一
    // 写入者意味着「这一路不写记忆」，不是「换一套语义照写」。
    this.missingWriterWarned += 1;
    if (this.missingWriterWarned <= 3 || this.missingWriterWarned % 100 === 0) {
      console.warn(
        `[agentic-memory] 统一写入者未接管，低信号内容丢弃 ` +
          `（累计 ${this.missingWriterWarned} 条，source=${sourceId}）`,
      );
    }
  }

  private async ingestHighSignal(
    actorId: string,
    sourceId: string,
    body: string,
    context: "main" | "notes",
    sourceRole: MemorySourceRole,
    recordMetadata: Record<string, unknown>,
  ): Promise<void> {
    // 只有用户侧陈述进入统一抽取；助手/混合/工具内容只保留来源时间线，绝不蒸馏成用户事实。
    if (sourceRole !== "user") {
      await this.writeDecidedDetailed(actorId, sourceId, body, context, true, recordMetadata);
      return;
    }

    // P1-6 统一抽取：决策 + 记忆 + 纠正 + 事实 一次 LLM 完成。
    // 返回 null（无 key/失败）时整体回退旧三段路径。
    const unifiedEnabled = isMemoryUnifiedExtractEnabled();
    const profileContext = unifiedEnabled
      ? await this.resolveProfileContext(actorId, body, true)
      : undefined;
    const unified = unifiedEnabled
      ? await extractUnified(body, {
          client: this.extractionClient ?? undefined,
          actorId,
          sourceRef: sourceId,
          sourceEventId: typeof recordMetadata.sourceEventId === "string" ? recordMetadata.sourceEventId : undefined,
          ...(profileContext ? { profileContext } : {}),
        })
      : null;
    if (unified) {
      await this.persistUnifiedExtraction(actorId, sourceId, unified, context, true, body, recordMetadata);
      return;
    }

    const decision = await decideMemoryWrite(body, {
      actorId,
      source: sourceId,
      heuristicHint: "remember",
    });

    // 写入决策真正拦截：reject 的内容不落库（此前决策只写 metadata，无否决权）
    if (decision.decision === "reject") return;

    await this.writeDecidedDetailed(actorId, sourceId, body, context, true, {
      ...recordMetadata,
      memoryDecision: decision.decision,
      memorySemanticClass: decision.semanticClass,
      importance: decision.importance,
    });
  }

  /**
   * 统一抽取产物直存（所有 unified 路径共用的落库核心）：
   *   - memories 以 infer:false 直存（抽取已在 extractUnified 完成，Mem0 不再二次调 LLM）；
   *   - Mem0 只是可重建的二级索引（P2-2）：权威事实在认知图 + 结构化事实库，
   *     本方法落库失败不影响上游已落的事实；
   *   - 落库后 fire 钩子，携带 results + understandings + corrections + facts——
 *     bootstrap 钩子据此做账本落账 / 理解档案 upsert（含演变历史）/ 纠正级联 / 事实库更新；
   *   - decision=reject 时记忆不落库，但纠正/理解仍经钩子落地（P0-2 解耦语义）；
   *   - memories 为空且非 reject 时回退 fallbackText（高信号=原句；整合路径传截断后的合并文本）。
   * 供 ingestHighSignal 与 memory-consolidation-service（统一写入者）复用。
   */
  async persistUnifiedExtraction(
    actorId: string,
    sourceId: string,
    extraction: UnifiedExtraction,
    context: "main" | "notes",
    highSignal: boolean,
    fallbackText?: string,
    extraMetadata?: Record<string, unknown>,
  ): Promise<Mem0WrittenItem[]> {
    if (isEphemeralActorId(actorId)) {
      warnEphemeralActorMemoryBlocked(actorId, "Mem0 长期记忆写入");
      return [];
    }

    const record = memoryRecordFromMetadata(extraMetadata) ?? createMemoryRecord({
      actorId,
      sourceRef: sourceId,
      text: fallbackText ?? extraction.memories.join("\n"),
      sourceRole: normalizeMemorySourceRole(extraMetadata?.sourceRole) ?? undefined,
      kind: highSignal ? "fact" : "event",
    });
    if (peekMemorySuppressionStore()?.isBeforeActorClear(actorId, record.createdAt)) return [];
    // 第二阶段收尾（2026-12-20）：实时路径已带当前画像完成统一抽取 → 成功落库/落钩子后记账，
    // 夜间 T2 读 WAL 时按 eventId + 文本指纹跳过同一轮，不再重复抽取（多句消息指纹不一致仍交 T2 补抽）。
    const coveredEventId = typeof extraMetadata?.sourceEventId === "string" ? extraMetadata.sourceEventId.trim() : "";
    const markCoveredExtractionDone = () => {
      if (extraction.profileContextApplied && coveredEventId) {
        markProfileExtractionDone(actorId, coveredEventId, resolveExtractorRevision(), fallbackText ?? "");
      }
    };
    const usedFallback = !extraction.groundingApplied && extraction.memories.length === 0 && !!fallbackText;
    extraction = prepareMemoryWrite(actorId, sourceId, fallbackText ?? "", extraction).extraction!;
    const understandings =
      extraction.understandings.length > 0 ? extraction.understandings : undefined;
    const corrections =
      extraction.corrections.length > 0 ? extraction.corrections : undefined;
    const facts = extraction.facts.length > 0 ? extraction.facts : undefined;
    // forget 防御性取值：测试/旧调用方手工构造的 extraction 可能缺该字段
    const forget = (extraction.forget?.length ?? 0) > 0 ? extraction.forget : undefined;
    const referents = extraction.referents && extraction.referents.length > 0 ? extraction.referents : undefined;
    const followUps = extraction.followUps && extraction.followUps.length > 0 ? extraction.followUps : undefined;
    const importantDates =
      extraction.importantDates && extraction.importantDates.length > 0 ? extraction.importantDates : undefined;
    const pendingPlans =
      extraction.pendingPlans && extraction.pendingPlans.length > 0 ? extraction.pendingPlans : undefined;
    const profileOps =
      extraction.profileOps && extraction.profileOps.length > 0 ? extraction.profileOps : undefined;

    if (extraction.decision === "reject") {
      // 被拒存：results 为空（账本不落 claim），但纠正/理解/事实仍要落地
      if (understandings || corrections || facts || forget || referents || profileOps || followUps || importantDates || pendingPlans) {
        await this.fireWriteHooks({
          actorId,
          sourceId,
          context,
          highSignal,
          record,
          results: [],
          corrections,
          understandings,
          facts,
          forget,
          referents,
          followUps,
          importantDates,
          pendingPlans,
          profileOps,
        });
      }
      markCoveredExtractionDone();
      return [];
    }

    const memories = extraction.memories;
    // 原文兜底标记（写入即精简原则的补丁）：抽取未产出条目时落库的是未蒸馏
    // 原文/合并残片——这类条目打 extractionFallback 标记并压低 importance，
    // TTL 按低分加速淡出（base 90d × (0.5+0.15) ≈ 59d，且不享受 ≥0.8 豁免），
    // 而非按 remember=0.7 的待遇长期占位。精简失败的记忆不值得永久保留。
    if (usedFallback) {
      console.log(
        `[agentic-memory] unified 抽取未产条目，原文兜底入库（extractionFallback，低重要度） source=${sourceId}: ${fallbackText!.slice(0, 60)}`,
      );
    }
    const results: Mem0WrittenItem[] = [];
    const failures: unknown[] = [];
    for (const item of memories) {
      // v3 写入门：任务态/一次性提醒/协议残留/回声体在入口即拒（此前靠生命周期
      // 遗忘回收，实测 327 条里 41 条化石——出口收口后不再产生新污染）
      const verdict = gateLtmWrite(item, sourceId);
      if (!verdict.admit) {
        console.log(`[ltm-gate] 拒绝 Mem0 写入(${verdict.reason}) source=${sourceId}: ${item.slice(0, 60)}`);
        continue;
      }
      const trimmed = verdict.cleaned.length > 12_000 ? `${verdict.cleaned.slice(0, 12_000)}...` : verdict.cleaned;
      const sourceRole = record.sourceRole;
      // 事实字段标签（2026-10-19）：这条记忆承载了哪些档案字段的值。事实变更时
      // fact-supersede 按标签精确退役旧条目——没有标签只能退回文本启发式，
      // 精确度和召回都差一截。只标「值确实出现在本条正文里」的字段，不猜。
      // 同时把事实的结构化区间写进 metadata（P0-2）：检索判断"用户问的是哪个
      // 时间段"时用它，而不是记录时间——2020 年的事 2026 年才说，createdAt 会骗人。
      let factFields: string[] = [];
      let factValidFrom: string | undefined;
      let factValidTo: string | undefined;
      for (const f of facts ?? []) {
        if (!f.value || !factValueInText(f.value, trimmed)) continue;
        factFields.push(f.field);
        if (!factValidFrom && f.validFrom) factValidFrom = f.validFrom;
        if (!factValidTo && f.validTo) factValidTo = f.validTo;
        if (factFields.length >= 4) break;
      }
      try {
        assertMemoryWriter("memory_index", "AgenticMemoryIngestService");
        const addResult = (await this.memory.add([{ role: "user", content: trimmed }], {
          userId: actorId,
          metadata: {
            source: sourceId,
            actorId,
            context,
            highSignal,
            sourceRole,
            memoryDecision: extraction.decision,
            // 连续重要性分（0-1）：检索加权与 TTL 豁免的依据（unified 缺省按 decision 推导）；
            // 原文兜底条目固定低分 0.15，覆盖抽取分（兜底=精简失败，不该享受高待遇）
            importance: usedFallback
              ? 0.15
              : (extraction.importance ?? (extraction.decision === "remember" ? 0.7 : 0.3)),
            ...(usedFallback ? { extractionFallback: true } : {}),
            ...(usedFallback
              ? {}
              : extraction.semanticClass
                ? { memorySemanticClass: extraction.semanticClass }
                : {}),
            extractSource: "unified",
            // 主题标签（旅游等，词表零成本判定；检索侧按 tag 过滤/加权）
            ...(topicTagsFor(trimmed) ? { topicTags: topicTagsFor(trimmed) } : {}),
            ...(factFields.length > 0
              ? {
                  factFields: factFields.join(","),
                  ...(factValidFrom ? { factValidFrom } : {}),
                  ...(factValidTo ? { factValidTo } : {}),
                }
              : {}),
            ...extraMetadata,
            ...memoryRecordMetadata(record),
            ...(extraction.memoryEvidence?.find((claim) => claim.text === item)?.metadata
              ? { claimMetadata: extraction.memoryEvidence.find((claim) => claim.text === item)!.metadata, memoryGrounding: "user_quotation" } : {}),
          },
          // 统一抽取已完成记忆改写，Mem0 侧直存，不再进 infer 的 LLM
          infer: false,
        })) as unknown as { results?: Mem0WrittenItem[] };
        // infer:false 时 Mem0 返回的条目文本即原文；缺 id 的条目跳过钩子关联
        for (const r of addResult?.results ?? []) {
          if (r?.id) results.push(r);
        }
        if (!addResult?.results?.some((item) => item.id)) throw new Error("Memory index returned no write receipt");
      } catch (err) {
        failures.push(err);
        console.error("[agentic-memory] unified 直存失败（跳过该条）:", err);
      }
    }
    // Mem0 全部写入失败但纠正/理解/事实存在时也要触发钩子（不随存储失败丢失）
    if (
      results.length > 0 ||
      understandings ||
      corrections ||
      facts ||
      forget ||
      referents ||
      profileOps || followUps || importantDates || pendingPlans
    ) {
      await this.fireWriteHooks({
        actorId,
        sourceId,
        context,
        highSignal,
        record,
        results,
        corrections,
        understandings,
        facts,
        forget,
        referents,
        followUps,
        importantDates,
        pendingPlans,
        profileOps,
      });
    }
    if (failures.length) throw new AggregateError(failures, "Memory index write incomplete");
    markCoveredExtractionDone();
    return results;
  }

  /**
   * 统一写入者出口：候选已由 memory-consolidation-service 裁决过，
   * 这里直接落库（不再调 decideMemoryWrite），消除高信号路径的双重 LLM 决策。
   */
  async writeDecided(
    actorId: string,
    sourceId: string,
    body: string,
    context: "main" | "notes",
    highSignal: boolean,
    extraMetadata?: Record<string, unknown>,
  ): Promise<void> {
    await this.writeDecidedDetailed(actorId, sourceId, body, context, highSignal, extraMetadata);
  }

  /**
   * Mem0 落库核心（所有持久写入共用）：
   *   - **infer:false**（2026-11-13 统一）：Mem0 只做存储与 embedding 索引，
   *     不参与记忆抽取。抽取语义全局只有一套——统一抽取 extractUnified
   *     （生产主路 persistUnifiedExtraction 本来就是 infer:false）。
   *     此前本方法对非 assistant 内容用 infer:true，等于在统一抽取之外
   *     并行跑 Mem0 内置蒸馏器：两套蒸馏器的决策/评分口径不同，同一段话
   *     走两条路会产出不同的记忆条目（此前只在 unified 抽取失败时触发，
   *     属"第二套抽取语义"）。
   *   - 落库成功后触发 writeHooks（方案 B 账本 / 方案 D 溯源）
   *   - extraMetadata 供 memory-bridge 注入 graphNodeId 等跨层关联字段
   * 返回写入结果；Mem0 未返回明细时 results 为空数组（hooks 不触发）。
   */
  async writeDecidedDetailed(
    actorId: string,
    sourceId: string,
    body: string,
    context: "main" | "notes",
    highSignal: boolean,
    extraMetadata?: Record<string, unknown>,
  ): Promise<Mem0WrittenItem[]> {
    if (peekMemorySuppressionStore()?.isForgotten(actorId, body)) return [];
    const gateVerdict = gateLtmWrite(body, sourceId);
    if (!gateVerdict.admit) {
      console.log(`[ltm-gate] 拒绝 Mem0 infer 写入(${gateVerdict.reason}) source=${sourceId}: ${body.slice(0, 60)}`);
      return [];
    }
    const t = gateVerdict.cleaned;
    if (!t || t.length < 4) return [];

    if (isEphemeralActorId(actorId)) {
      warnEphemeralActorMemoryBlocked(actorId, "Mem0 长期记忆写入");
      return [];
    }

    const trimmed = t.length > 12_000 ? `${t.slice(0, 12_000)}...` : t;
    const record = memoryRecordFromMetadata(extraMetadata) ?? createMemoryRecord({
      actorId,
      sourceRef: sourceId,
      text: trimmed,
      sourceRole: normalizeMemorySourceRole(extraMetadata?.sourceRole) ?? undefined,
      kind: highSignal ? "fact" : "event",
    });
    const sourceRole = record.sourceRole;
    if (peekMemorySuppressionStore()?.isBeforeActorClear(actorId, record.createdAt)) return [];
    assertMemoryWriter("memory_index", "AgenticMemoryIngestService");
    const addResult = (await this.memory.add(
      [{ role: sourceRole === "assistant" ? "assistant" : "user", content: trimmed }],
      {
        userId: actorId,
        metadata: {
          source: sourceId,
          actorId,
          context,
          highSignal,
          sourceRole,
          ...(highSignal ? { memoryDecision: "remember" } : { memoryDecision: "decay" }),
          // 连续重要性分缺省（infer 路径无统一抽取分数）：高信号 0.7 / 低信号 0.3，
          // 调用方可经 extraMetadata 覆盖（如 ingestHighSignal 回退路径带真实决策分）
          importance: highSignal ? 0.7 : 0.3,
          // 主题标签（旅游等，词表零成本判定；检索侧按 tag 过滤/加权）
          ...(topicTagsFor(trimmed) ? { topicTags: topicTagsFor(trimmed) } : {}),
          ...extraMetadata,
          ...memoryRecordMetadata(record),
        },
        // Mem0 只做存储与索引，不做抽取（2026-11-13 统一抽取语义）：
        // 统一抽取 extractUnified 已产出决策/评分/改写文本，这里直存即可。
        // 助手发言同样直存——它的语义由 sourceRole 标记在检索侧过滤，
        // 不需要（也不允许）Mem0 的内置蒸馏器再"理解"一遍。
        infer: false,
      },
    )) as unknown as { results?: Mem0WrittenItem[] };

    const results = addResult?.results ?? [];
    if (!results.some((item) => item.id)) throw new Error("Memory index returned no write receipt");
    if (results.length > 0) {
      await this.fireWriteHooks({ actorId, sourceId, context, highSignal, record, results });
    }
    return results;
  }
}
