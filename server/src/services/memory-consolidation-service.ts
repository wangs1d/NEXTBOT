/**
 * 统一记忆写入者（对话衍生候选的唯一整合出口，2026-09；2026-12-27 收口为 memory-primary 单库）。
 *
 * 此前对话内容到持久记忆有多条并行写入链路（高信号 fast-path、turn_archive、
 * 低信号缓冲、KV fast-path 行），各自触发、各自裁决、各自落库，同一事实会在
 * 多个存储各存一份副本。
 *
 * 收敛后：
 *  - 所有对话衍生的写入（含低信号路径）只作为「候选」进入本队列；
 *  - 唯一整合链路在本服务：回声过滤 → 裁决（每候选一次）→ 低信号合并
 *    → supersession 退役 → 单一出口写入唯一权威源 memory-primary；
 *  - 用户显式驱动的写入（高信号、brain 工具）保持直写，不进队列。
 *
 * 失败语义：按候选/桶粒度隔离重试（attempts 计数封顶 MAX_FLUSH_ATTEMPTS 次，
 * 防毒候选无限重跑重复烧 LLM token），不再整批回灌。
 */
import OpenAI from "openai";
import { randomUUID } from "node:crypto";
import { MemoryInbox } from "../agentic-memory/memory-inbox.js";

import { getDataDir } from "../config/data-dir.js";
import type { NarrativeMemoryPort } from "./narrative-memory-port.js";
import type { AgentMemorySyncService } from "./agent-memory-sync-service.js";
import type { MemoryDecisionResult } from "./memory-decision-engine.js";
import { decideMemoryWrite } from "./memory-decision-engine.js";
import { isMemoryEcho } from "./memory-echo-guard.js";
import {
  classifyMemorySourceRole,
  type MemorySourceRole,
} from "./memory-source-role.js";
import { createMemoryRecord, type MemoryRecord } from "../agentic-memory/memory-record.js";
import {
  extractUnified,
  isMemoryUnifiedExtractEnabled,
  isProfileExtractHint,
  type UnifiedExtraction,
  type UnifiedLlmClient,
} from "../agentic-memory/unified-extractor.js";
import {
  getLowSignalBufferMaxItems,
  getLowSignalBufferMaxChars,
} from "../agentic-memory/env.js";
import { unifiedLlmClient } from "../external-model/unified-llm.js";
import { decideMemoryAdmission } from "../memory-hub/admission.js";

export type MemoryCandidate = {
  id?: string;
  memberIds?: string[];
  prepared?: { decision: MemoryDecisionResult; text: string; unified?: UnifiedExtraction; l0Only?: boolean };
  actorId: string;
  text: string;
  /** 产生候选的链路：chat:turn_archive / chat:fast_path / cortex:low_signal ... */
  source: string;
  context: "main" | "notes";
  highSignal: boolean;
  /** 结构化来源角色；缺省按文本形态分类，下游不得再靠正文猜角色 */
  sourceRole?: MemorySourceRole;
  /** 写入边界生成的不可变来源信封；下游继承，不重新判定 */
  record?: MemoryRecord;
  createdAt: string;
  /** KV summary 行的话题提示（沿用 inferMemoryTopic 产物） */
  topicHint?: string;
  /** 来源事件 id（LTM 派生条目回溯到具体一轮；缺省表示非对话事件来源） */
  eventId?: string;
  sourceEventIds?: string[];
  /** 来源事件发生时刻（ISO） */
  eventTime?: string;
  /**
   * 本轮真实对话的助手回应（2026-12-31 根源修复）：只作抽取时的语境（判断是自述、请求、
   * 玩笑还是扮演），不参与证据 grounding、永不写成用户事实。
   */
  dialogueContext?: string;
  /** 整合失败回灌次数（封顶后丢弃，防毒候选无限重跑） */
  attempts?: number;
};

/** 合并候选携带的助手回应语境（只作语境，不参与证据 grounding）。 */
function buildDialogueContext(candidates: readonly MemoryCandidate[]): string {
  const parts = candidates
    .map((c) => (c.dialogueContext ?? "").trim())
    .filter((v) => v.length >= 2);
  if (parts.length === 0) return "";
  return parts.join("\n").slice(0, 2400);
}

type DecidedCandidate = {
  candidate: MemoryCandidate;
  decision: MemoryDecisionResult;
  /** 低信号合并摘要后 text 已被替换 */
  text: string;
  /**
   * 统一抽取产物（decide 融合后回填）。存在时 egress 走 writeDecided(unified)
   * ——抽取产物直存且 facts/corrections 驱动事实注册表等下游，不再做二次 LLM 抽取。
   */
  unified?: UnifiedExtraction;
  /** 本决定对应的逐条原始候选（合批时用于主库逐条写真实 L0 原话，而不是把摘要 text 当 L0） */
  sources?: MemoryCandidate[];
  /** 仅落带 TTL 的 L0 原始时间线（非用户上下文 / 被拒日常输入），不进任何长期层 */
  l0Only?: boolean;
};

const MAX_CANDIDATE_TEXT_CHARS = 12_000;
const MAX_QUEUE_SIZE = 500;

function clampText(text: string): string {
  return text.length > MAX_CANDIDATE_TEXT_CHARS ? `${text.slice(0, MAX_CANDIDATE_TEXT_CHARS)}...` : text;
}

function envBool(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function envNum(name: string, fallback: number): number {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

export type MemoryConsolidationDeps = {
  narrative: NarrativeMemoryPort | null;
  kvSync: AgentMemorySyncService | null;
  filePath?: string;
};

export class MemoryConsolidationService {
  private queue: MemoryCandidate[] = [];
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  readonly debounceMs: number;
  private readonly filePath: string;
  private loaded = false;
  private readonly inbox: MemoryInbox;
  private readonly actorTails = new Map<string, Promise<void>>();
  private readonly blockedActors = new Set<string>();
  /** 统一抽取 LLM 客户端（测试注入 fake；生产为 null 走内部 OpenAI 构造） */
  private unifiedClient: UnifiedLlmClient | null = null;
  /** 当前画像快照读取口（bootstrap 接线到 UserProfileAggregator） */
  private profileSnapshot: ((actorId: string) => Promise<string | null>) | null = null;

  constructor(private readonly deps: MemoryConsolidationDeps) {
    this.debounceMs = envNum("AGENT_MEMORY_CONSOLIDATION_DEBOUNCE_MS", 30_000);
    this.filePath =
      deps.filePath ??
      (process.env.AGENT_MEMORY_CANDIDATES_FILE?.trim() ||
      `${getDataDir()}/memory-candidates.json`);
    // 2026-12-27 统一单库：候选收件箱表（memory_inbox）并进 memory-primary.db；
    // 仅测试/独立实例显式传 filePath 时用同目录隔离库。
    const explicitInboxPath = deps.filePath ?? process.env.AGENT_MEMORY_CANDIDATES_FILE?.trim();
    const inboxDbPath = explicitInboxPath
      ? `${this.filePath}.sqlite`
      : (process.env.AGENT_MEMORY_PRIMARY_DB?.trim() || `${getDataDir()}/agentic_memory/memory-primary.db`);
    this.inbox = new MemoryInbox(inboxDbPath, this.filePath);
    this.queue = this.inbox.pending();
  }

  /** 注入统一抽取客户端（测试用；生产不调用） */
  setUnifiedClient(client: UnifiedLlmClient | null): void {
    this.unifiedClient = client;
  }

  /**
   * 注入当前画像快照读取口（bootstrap 接线到 UserProfileAggregator）。
   * 注入后，统一抽取这一次调用会捎带 profileOps（画像与记忆/承诺/事实同一次 LLM），
   * 画像因此不再单独发调用。未注入时行为与旧版一致（不请求画像操作）。
   */
  setProfileSnapshotProvider(fn: ((actorId: string) => Promise<string | null>) | null): void {
    this.profileSnapshot = fn;
  }

  /**
   * 判断本次抽取是否捎带画像：高信号轮或命中个人陈述预筛才带当前画像，
   * 普通闲聊不增加 prompt 体积。读画像失败按空画像处理，不阻断记忆主链路。
   */
  private async resolveProfileContext(
    actorId: string,
    text: string,
    highSignal: boolean,
    cache?: Map<string, string | null>,
  ): Promise<{ currentProfile: string } | undefined> {
    if (!this.profileSnapshot) return undefined;
    if (!highSignal && !isProfileExtractHint(text)) return undefined;
    // 同一 flush 内多次抽取复用同一份画像快照，避免每条候选重复读库/拼 markdown
    if (cache?.has(actorId)) return { currentProfile: cache.get(actorId) ?? "" };
    const currentProfile = await this.profileSnapshot(actorId).catch(() => null);
    cache?.set(actorId, currentProfile);
    return { currentProfile: currentProfile ?? "" };
  }

  async load(): Promise<void> {
    if (this.loaded) return;
    this.loaded = true;
    if (this.queue.length) this.scheduleFlush();
  }

  /**
   * 提交一条写入候选。指纹去重（同 actor 同内容的重复候选只保留一份），
   * 并调度防抖整合。持久化失败会抛出；生产方必须保留原事件，不能确认已接收。
   */
  submitCandidate(candidate: MemoryCandidate): void {
    const text = candidate.text?.trim();
    if (!text || text.length < 4) return;
    if (!candidate.actorId) return;
    if (this.blockedActors.has(candidate.actorId)) return;

    if (this.queue.length >= MAX_QUEUE_SIZE) {
      // Retain overflow for diagnosis/replay; never silently evict older jobs.
      this.inbox.save([{ ...candidate, id: candidate.id ?? randomUUID() }], "dead_letter", "queue_capacity");
      return;
    }
    const dup = this.queue.find(
      (c) => c.actorId === candidate.actorId && c.text === text && c.context === candidate.context &&
        c.sourceRole === candidate.sourceRole && c.source === candidate.source && c.eventId === candidate.eventId,
    );
    if (dup) return;

    const record = candidate.record ?? createMemoryRecord({
      actorId: candidate.actorId,
      sourceRef: candidate.eventId ? `event:${candidate.eventId}` : candidate.source,
      text,
      sourceRole: candidate.sourceRole,
      kind: candidate.highSignal ? "fact" : "event",
      createdAt: candidate.createdAt,
      sourceEventId: candidate.eventId,
      eventTime: candidate.eventTime,
    });
    const accepted = {
      ...candidate,
      id: candidate.id ?? randomUUID(),
      text: clampText(text),
      sourceRole: record.sourceRole,
      record,
      createdAt: candidate.createdAt || record.createdAt,
    };
    this.inbox.save([accepted], "pending");
    this.queue.push(accepted);

    // 消息数阈值触发：队列攒够（条数/字符数达阈值，env 迁移自原 ingest 内置缓冲）
    // 立即整合，不等 30s 防抖——高频对话时降低记忆入库延迟。
    const totalChars = this.queue.reduce((sum, c) => sum + c.text.length, 0);
    if (this.queue.length >= getLowSignalBufferMaxItems() || totalChars >= getLowSignalBufferMaxChars()) {
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      void this.flushAll().catch(() => {});
      return;
    }

    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (!this.flushTimer && this.queue.length) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flushAll().catch(() => {});
      }, this.debounceMs);
      this.flushTimer.unref();
    }
  }

  /** 立即整合所有 actor 的待处理候选（防抖触发 / 关停 / 测试用）。 */
  async flushAll(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    const actorIds = [...new Set(this.queue.map((c) => c.actorId))];
    for (const actorId of actorIds) {
      await this.flushActor(actorId).catch((err) => {
        console.error("[memory-consolidation] flushActor failed:", err);
      });
    }
  }

  pendingCount(actorId?: string): number {
    return actorId ? this.queue.filter((c) => c.actorId === actorId).length : this.queue.length;
  }

  getQueueTelemetry(): Record<string, number> { return this.inbox.counts(); }

  /** Operator-triggered recovery after fixing the underlying dependency. */
  retryDeadLetters(actorId: string): number {
    if (this.blockedActors.has(actorId)) throw new Error("Memory actor is being cleared");
    const restored = this.inbox.retryDeadLetters(actorId);
    const queued = new Set(this.queue.map((candidate) => candidate.id));
    this.queue.push(...restored.filter((candidate) => !queued.has(candidate.id)));
    this.scheduleFlush();
    return restored.length;
  }

  /** Prevent in-flight extraction from resurrecting memory during an actor clear. */
  async pauseAndDiscardActor(actorId: string): Promise<void> {
    this.blockedActors.add(actorId);
    await this.actorTails.get(actorId);
    this.queue = this.queue.filter((c) => c.actorId !== actorId);
    this.inbox.clearActor(actorId);
    if (!this.queue.length && this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  resumeActor(actorId: string): void { this.blockedActors.delete(actorId); }

  /** 立即整合单个 actor 的候选（会话结束/WS 断开触发，不等防抖）。 */
  async flushForActor(actorId: string): Promise<void> {
    if (this.pendingCount(actorId) === 0) return;
    await this.flushActor(actorId).catch((err) => {
      console.error("[memory-consolidation] flushForActor failed:", err);
    });
  }

  /** 超过重试次数后保留在死信表，避免毒候选持续占用抽取额度。 */
  private static readonly MAX_FLUSH_ATTEMPTS = 3;

  /** 失败候选按次数回灌；达到上限持久保留死信。 */
  private requeueFailed(candidates: MemoryCandidate[], reason: string): void {
    const requeued: MemoryCandidate[] = [];
    for (const c of candidates) {
      const attempts = (c.attempts ?? 0) + 1;
      if (attempts >= MemoryConsolidationService.MAX_FLUSH_ATTEMPTS) {
        this.inbox.save([{ ...c, attempts }], "dead_letter", reason);
        console.error(`[memory-consolidation] dead letter (${attempts} attempts): ${reason}`);
        continue;
      }
      requeued.push({ ...c, attempts });
    }
    if (requeued.length > 0) {
      this.queue = [...requeued, ...this.queue];
      this.inbox.save(requeued, "pending", reason);
      this.scheduleFlush();
    }
  }

  private async flushActor(actorId: string): Promise<void> {
    const previous = this.actorTails.get(actorId) ?? Promise.resolve();
    const task = previous.catch(() => {}).then(async () => {
      try { await this.processActor(actorId); } catch (err) {
        const recovered = this.inbox.recoverActor(actorId);
        const recoveredIds = new Set(recovered.map((c) => c.id));
        this.queue = this.queue.filter((c) => !recoveredIds.has(c.id));
        this.requeueFailed(recovered, "unexpected_flush_failure");
        throw err;
      }
    });
    this.actorTails.set(actorId, task);
    try { await task; } finally {
      if (this.actorTails.get(actorId) === task) this.actorTails.delete(actorId);
    }
  }

  private async processActor(actorId: string): Promise<void> {
    if (this.blockedActors.has(actorId)) return;
    const batch = this.queue
      .filter((c) => c.actorId === actorId)
      .map((c) => {
        const record = c.record ?? createMemoryRecord({
          actorId: c.actorId,
          sourceRef: c.eventId ? `event:${c.eventId}` : c.source,
          text: c.text,
          sourceRole: c.sourceRole,
          kind: c.highSignal ? "fact" : "event",
          createdAt: c.createdAt,
          sourceEventId: c.eventId,
          eventTime: c.eventTime,
        });
        return { ...c, record, sourceRole: record.sourceRole };
      });
    if (batch.length === 0) return;
    // 先出队再处理；失败按候选/桶粒度回灌（attempts 封顶），不再整批重跑已成功的 LLM 抽取
    this.inbox.save(batch, "running");
    this.queue = this.queue.filter((c) => c.actorId !== actorId);

    const failed: MemoryCandidate[] = [];
    const decided: DecidedCandidate[] = batch.filter((c) => c.prepared).map((candidate) => ({ candidate, ...candidate.prepared! }));

    // 回声过滤：注入过的记忆被模型复述的候选不入库
    // 中心站准入：联想元评论/演化日志/路由噪声/主题词候选在进入抽取前直接丢弃（不烧 LLM）
    const accepted = batch.filter((c) => {
      if (c.prepared || isMemoryEcho(actorId, c.text)) return false;
      const admission = decideMemoryAdmission({
        text: c.text,
        source: c.source,
        sourceRole: c.sourceRole,
        highSignal: c.highSignal,
      });
      return admission.destination !== "drop";
    });

    // 统一抽取协议（高低信号同轨，消灭「低信号事实必须命中关键词才被
    // 结构化对待」的双轨根因）：高信号逐条抽取；低信号按 context 分桶
    // 合并后一次抽取（抽取产物 memories 即压缩后的独立陈述，不再单独摘要）。
    // 抽取不可用（无 key/LLM 失败）时回退旧路径：高信号 decideMemoryWrite、
    // 低信号 summarizeLowSignal + 启发式裁决。
    const profileCache = new Map<string, string | null>();
    const high = accepted.filter((c) => c.highSignal);
    const nonUserHighDecided: DecidedCandidate[] = [];
    for (const candidate of high.filter((c) => c.sourceRole !== "user")) {
      nonUserHighDecided.push({
        candidate,
        decision: {
          decision: "remember",
          confidence: 0.9,
          semanticClass: "temporary_context",
          reasons: ["non_user_source_timeline"],
          importance: 0.3,
        },
        text: candidate.text,
        sources: [candidate],
        l0Only: true,
      });
    }
    // 同一 flush 内的多条高信号用户候选合并成一次 extractUnified（与低信号桶同构）：
    // 此前逐条调用，每句「记住…」都是一次 3.7k system prompt + 1.8k 画像指令的全量请求。
    // 单条时保持原有 sourceEventId 精确回灌；多条时按 memberIds/sourceEventIds 聚合，
    // 失败整批回灌（提取产物会缓存在 prepared 里，重试不再调 LLM）。
    const highUser = high.filter((c) => c.sourceRole === "user");
    if (highUser.length > 1) {
      const sorted = [...highUser].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const combined = clampText(sorted.map((e) => `[${e.source}] ${e.text}`).join("\n\n---\n\n"));
      try {
        const profileContext = isMemoryUnifiedExtractEnabled()
          ? await this.resolveProfileContext(actorId, combined, true, profileCache)
          : undefined;
        const dialogueContext = buildDialogueContext(sorted);
        const unified = isMemoryUnifiedExtractEnabled()
          ? await extractUnified(combined, {
              client: this.unifiedClient ?? undefined,
              actorId,
              sourceRef: sorted[0]!.source,
              sources: sorted.map((candidate) => ({
                id: candidate.eventId ?? candidate.id!,
                text: candidate.text,
                sourceRef: candidate.source,
                observedAt: candidate.createdAt,
                role: "user" as const,
              })),
              ...(profileContext ? { profileContext } : {}),
              ...(dialogueContext ? { dialogueContext } : {}),
            })
          : null;
        if (unified) {
          const persistedText =
            unified.memories.length > 0 ? unified.memories.join("\n") : combined.slice(0, 2000);
          decided.push({
            // candidate.text 保留原始候选原话（不再换成 LLM memories 拼接句），防止重试时把摘要当 L0
            candidate: {
              ...sorted[0]!,
              memberIds: sorted.map((c) => c.id!),
              sourceEventIds: sorted.flatMap((c) => (c.eventId ? [c.eventId] : [])),
            },
            decision: unifiedDecisionResult(unified),
            text: persistedText,
            unified,
            sources: sorted,
          });
        } else {
          for (const candidate of sorted) {
            try {
              const decision = await decideMemoryWrite(candidate.text, {
                actorId,
                source: candidate.source,
                heuristicHint: "remember",
              });
              decided.push({ candidate, decision, text: candidate.text });
            } catch (err) {
              failed.push(candidate);
              console.warn(
                "[memory-consolidation] 高信号候选整合失败（单独回灌）:",
                err instanceof Error ? err.message : err,
              );
            }
          }
        }
      } catch (err) {
        failed.push(...sorted);
        console.warn(
          "[memory-consolidation] 高信号合批整合失败（整批回灌）:",
          err instanceof Error ? err.message : err,
        );
      }
    }
    if (highUser.length === 1) {
      const candidate = highUser[0]!;
      try {
        const profileContext = isMemoryUnifiedExtractEnabled()
          ? await this.resolveProfileContext(actorId, candidate.text, true, profileCache)
          : undefined;
        const dialogueContext = buildDialogueContext([candidate]);
        const unified = isMemoryUnifiedExtractEnabled()
          ? await extractUnified(candidate.text, {
              client: this.unifiedClient ?? undefined,
              actorId,
              sourceRef: candidate.source,
              sourceEventId: candidate.eventId ?? candidate.id,
              ...(profileContext ? { profileContext } : {}),
              ...(dialogueContext ? { dialogueContext } : {}),
            })
          : null;
        if (unified) {
          decided.push({
            candidate,
            decision: unifiedDecisionResult(unified),
            text: candidate.text,
            unified,
            sources: [candidate],
          });
        } else {
          const decision = await decideMemoryWrite(candidate.text, {
            actorId,
            source: candidate.source,
            heuristicHint: "remember",
          });
          decided.push({ candidate, decision, text: candidate.text });
        }
      } catch (err) {
        failed.push(candidate);
        console.warn(
          "[memory-consolidation] 高信号候选整合失败（单独回灌）:",
          err instanceof Error ? err.message : err,
        );
      }
    }
    decided.push(...nonUserHighDecided);

    const low = accepted.filter((c) => !c.highSignal);
    const lowByContext = new Map<string, MemoryCandidate[]>();
    for (const candidate of low) {
      if (candidate.sourceRole !== "user") {
        // 低信号非用户候选（助手回复/工具输出等）：有信息量的落带 TTL 的 L0 时间线（l0Only，不进任何长期图），
        // 寒暄/极短碎语（如「好的呀」）直接跳过不建 L0，避免时间线噪声。
        if (candidate.text.trim().length < 8) continue;
        decided.push({
          candidate,
          decision: {
            decision: "remember",
            confidence: 0.85,
            semanticClass: "temporary_context",
            reasons: ["non_user_low_signal_timeline"],
            importance: 0.25,
          },
          text: candidate.text,
          sources: [candidate],
          l0Only: true,
        });
        continue;
      }
      const key = `${candidate.context}:${candidate.sourceRole}`;
      const arr = lowByContext.get(key) ?? [];
      arr.push(candidate);
      lowByContext.set(key, arr);
    }
    for (const items of lowByContext.values()) {
      const context = items[0]!.context;
      const sorted = [...items].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      const combined = sorted.map((e) => `[${e.source}] ${e.text}`).join("\n\n---\n\n");
      if (combined.length < 20) continue;

      try {
        const profileContext = isMemoryUnifiedExtractEnabled()
          ? await this.resolveProfileContext(actorId, combined, false, profileCache)
          : undefined;
        const dialogueContext = buildDialogueContext(sorted);
        const unified = isMemoryUnifiedExtractEnabled()
          ? await extractUnified(combined, {
              client: this.unifiedClient ?? undefined,
              actorId,
              sources: sorted.map((candidate) => ({ id: candidate.eventId ?? candidate.id!, text: candidate.text, sourceRef: candidate.source, observedAt: candidate.createdAt, role: "user" as const })),
              ...(profileContext ? { profileContext } : {}),
              ...(dialogueContext ? { dialogueContext } : {}),
            })
          : null;
        if (unified) {
          const persistedText =
            unified.memories.length > 0
              ? unified.memories.join("\n")
              : combined.slice(0, 2000);
          decided.push({
            candidate: { ...sorted[0]!, memberIds: sorted.map((c) => c.id!), sourceEventIds: sorted.flatMap((c) => c.eventId ? [c.eventId] : []) },
            decision: unifiedDecisionResult(unified),
            text: persistedText,
            unified,
            sources: sorted,
          });
          continue;
        }

        const summarized = await this.summarizeLowSignal(actorId, combined);
        const decision = await decideMemoryWrite(
          summarized,
          { actorId, source: "chat:low_signal_summary", heuristicHint: "decay" },
          { allowLlm: false },
        );
        decided.push({
          candidate: { ...sorted[0]!, memberIds: sorted.map((c) => c.id!), sourceEventIds: sorted.flatMap((c) => c.eventId ? [c.eventId] : []) },
          decision,
          text: summarized,
          sources: sorted,
        });
      } catch (err) {
        failed.push(...items);
        console.warn(
          "[memory-consolidation] 低信号桶整合失败（桶内候选回灌）:",
          err instanceof Error ? err.message : err,
        );
      }
    }

    if (decided.length > 0) {
      // Cache extraction before external writes. Retry does not call the LLM again.
      for (const d of decided) {
        d.candidate.prepared = { decision: d.decision, text: d.text, unified: d.unified, l0Only: d.l0Only };
        this.inbox.stage(d.candidate);
      }
      try {
        const egressFailed = await this.egress(actorId, decided);
        failed.push(...egressFailed);
      } catch (err) {
        // egress 整体异常（不应发生：内部已逐候选隔离）：全部候选回灌
        failed.push(...decided.map((d) => d.candidate));
        console.error("[memory-consolidation] egress 异常（候选已回灌待重试）:", err);
      }
    }

    const failedIds = new Set(failed.flatMap((c) => c.memberIds ?? [c.id!]));
    this.inbox.acknowledge(batch.filter((c) => !failedIds.has(c.id!)).map((c) => c.id!));
    // A combined bucket is retried through its representative with cached extraction.
    const representatives = new Set(failed.map((c) => c.id!));
    this.inbox.acknowledge([...failedIds].filter((id) => !representatives.has(id)));
    if (failed.length > 0) {
      this.requeueFailed(failed, "flush");
    }
  }

  /** 唯一落库出口：统一写入 memory-primary 唯一权威源（经 narrative port）。返回写失败需回灌的候选。 */
  private async egress(actorId: string, decided: DecidedCandidate[]): Promise<MemoryCandidate[]> {
    const egressFailed: MemoryCandidate[] = [];
    const provenanceOf = (c: MemoryCandidate, sources?: MemoryCandidate[]) => {
      const srcList = sources?.length ? sources : [c];
      const sourceRole = c.record?.sourceRole ?? c.sourceRole ?? classifyMemorySourceRole(c.text);
      const admission = decideMemoryAdmission({
        text: srcList[0]?.text ?? c.text,
        source: c.source,
        sourceRole,
        highSignal: c.highSignal,
      });
      return {
        sourceRole,
        ...(c.record ? { record: c.record } : {}),
        ...(c.eventId ? { sourceEventId: c.eventId } : {}),
        ...(c.sourceEventIds?.length ? { sourceEventIds: c.sourceEventIds } : srcList.flatMap((s) => (s.eventId ? [s.eventId] : [])).length ? { sourceEventIds: srcList.flatMap((s) => (s.eventId ? [s.eventId] : [])) } : {}),
        ...(c.eventTime ? { eventTime: c.eventTime } : {}),
        ...(admission.tier ? { memoryTier: admission.tier } : {}),
        hubReason: admission.reason,
        ...(admission.expiresAt ? { expiresAt: admission.expiresAt } : {}),
        evidenceSources: srcList.map((s) => ({
          id: s.eventId ?? s.id,
          sourceEventId: s.eventId,
          text: s.text,
          sourceRef: s.source,
          eventTime: s.eventTime ?? s.createdAt,
          observedAt: s.eventTime ?? s.createdAt,
          role: s.sourceRole,
        })),
      };
    };
    // Supersession：overwrite/mutable_fact 语义的候选先退役语义重合的旧记忆
    // Structured unified facts have exact supersession hooks. Never delete a
    // merely similar memory before the replacement has actually committed.

    // unified 候选逐条直存（understandings/corrections/facts 经钩子驱动下游）。
    // reject 且无旁路数据（纠正/理解/事实）的候选整体跳过；reject 但携带
    // 旁路数据的仍要走 writeDecided——persistUnifiedExtraction 的 reject 分支
    // 只触发钩子、不落记忆（P0-2 解耦语义：被拒存闲聊里的理解照样要抓）。
    for (const d of decided) {
      if (!d.unified) continue;
      const hasSideData =
        d.unified.understandings.length > 0 ||
        d.unified.corrections.length > 0 ||
        d.unified.facts.length > 0 ||
        (d.unified.profileOps?.length ?? 0) > 0;
      const hasCommands = (d.unified.forget?.length ?? 0) > 0 || (d.unified.referents?.length ?? 0) > 0 || (d.unified.followUps?.length ?? 0) > 0;
      // LLM 判 reject（不值得进长期记忆）的普通用户输入仍落带 TTL 的 L0 原始证据，避免问题/日常陈述零痕迹
      const l0Only = d.l0Only === true || (d.decision.decision === "reject" && !hasSideData && !hasCommands);
      try {
        if (!this.deps.narrative) throw new Error("No narrative writer configured");
        const outcome = await this.deps.narrative.writeDecided(
          actorId,
          d.text,
          d.candidate.source,
          {
            context: d.candidate.context,
            highSignal: d.candidate.highSignal,
            ...provenanceOf(d.candidate, d.sources),
            l0Only,
          },
          l0Only ? undefined : d.unified,
        );
        if (outcome?.persisted === false) throw new Error("Memory write not committed");
      } catch (err) {
        egressFailed.push(d.candidate);
        console.warn(
          "[memory-consolidation] unified 候选落库失败（单独回灌）:",
          err instanceof Error ? err.message : err,
        );
      }
    }

    // 旧路径（unified 不可用回退）候选：按来源角色与上下文分组，避免把助手时间线
    // 和用户事实混成同一条“用户记忆”。
    // 旧路径（unified 不可用回退）候选：启发式 too_short 等 reject 不入库；显式 l0Only 的非用户上下文仍落 L0 时间线
    const legacy = decided.filter((d) => !d.unified && (d.l0Only === true || d.decision.decision !== "reject"));
    const legacyGroups = new Map<string, DecidedCandidate[]>();
    for (const d of legacy) {
      const key = `${d.candidate.context}:${d.candidate.sourceRole ?? "unknown"}`;
      const group = legacyGroups.get(key) ?? [];
      group.push(d);
      legacyGroups.set(key, group);
    }
    for (const group of legacyGroups.values()) {
      if (!this.deps.narrative) { egressFailed.push(...group.map((d) => d.candidate)); continue; }
      // 2026-12-23 修复：旧回退路径不再把多条候选拼成大 body 并硬编码 highSignal:true
      // （低信号事件被抬成事实）；逐条按各自的 highSignal 真实落库，失败只回灌该条。
      for (const d of group) {
        try {
          const outcome = await this.deps.narrative.writeDecided(actorId, d.text, d.candidate.source, {
            context: d.candidate.context,
            highSignal: d.candidate.highSignal,
            ...provenanceOf(d.candidate, d.sources),
            l0Only: d.l0Only === true,
          });
          if (outcome?.persisted === false) throw new Error("Memory write not committed");
          // A similarity hit is not proof of contradiction. Exact field/source
          // supersession belongs to the lifecycle service, never fuzzy deletion.
        } catch (err) {
          egressFailed.push(d.candidate);
          console.warn(
            "[memory-consolidation] legacy 批量落库失败（候选回灌）:",
            err instanceof Error ? err.message : err,
          );
        }
      }
    }

    // KV memory_summary 已下线（2026-11-20）：候选只入 L0 事件/长期图，
    // 读侧由 ContextCompiler 从权威库重建当前状态，不再维护平行摘要槽。
    return egressFailed;
  }

  private async summarizeLowSignal(actorId: string, text: string): Promise<string> {
    const keyLines = extractKeyLowSignalLines(text);
    const resolved = unifiedLlmClient(actorId);
    if (!resolved) {
      return [...keyLines, text.slice(0, 3000)].filter(Boolean).join("\n");
    }
    const model = resolved.config.model;

    try {
      const openai = resolved.client;
      const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
        {
          role: "system",
          content:
            "你是信息摘要器。把多轮低信号对话压缩成简洁中文摘要，保留关键事实、偏好、决定与待办，删除寒暄和无信息量内容。输出纯文本，500字内。",
        },
        { role: "user", content: text },
      ];
      const response = await openai.chat.completions.create({
        model,
        temperature: 0.3,
        messages,
      });
      const summary = response.choices[0]?.message?.content?.trim() || text.slice(0, 3000);
      const { recordLlmUsageByChars } = await import("./llm-token-audit.js");
      recordLlmUsageByChars({
        stage: "memory_flush_summarize",
        inputChars: JSON.stringify(messages).length,
        outputChars: summary.length,
        model,
        actorId,
      });
      return [...keyLines, summary].filter(Boolean).join("\n");
    } catch {
      return [...keyLines, text.slice(0, 3000)].filter(Boolean).join("\n");
    }
  }

}

/** 与原 AgenticMemoryIngestService.extractKeyLowSignalLines 一致的高信号行提取。 */
function extractKeyLowSignalLines(text: string): string[] {
  return text
    .split(/\n+/)
    .map((line) => line.trim())
    .filter((line) =>
      /\[.*\]|喜欢|不喜欢|讨厌|偏好|记住|提醒|承诺|决定|计划|待办|重要|生日|纪念日/i.test(line),
    )
    .slice(0, 6);
}

/**
 * decision 映射：unified.decision 与 decideMemoryWrite 的四值语义对齐
 *（remember/decay/reject 直映；unified 无 overwrite，改造类语义由
 * mutable_fact + 事实注册表级联承担）。
 */
function mapUnifiedDecision(decision: UnifiedExtraction["decision"]): MemoryDecisionResult["decision"] {
  if (decision === "remember" || decision === "decay" || decision === "reject") return decision;
  return "decay";
}

/** unified 中文语义类 → MemorySemanticClass（KV 行前缀 / supersession 触发沿用同一形状） */
const UNIFIED_SEMANTIC_CLASS_MAP: Record<string, MemoryDecisionResult["semanticClass"]> = {
  事实: "mutable_fact",
  偏好: "stable_preference",
  人物: "stable_identity",
  计划: "commitment_or_todo",
  承诺: "commitment_or_todo",
  事件: "temporary_context",
  其他: "temporary_context",
};

/** unified 抽取结果 → 决策结构（egress 判定与 KV 行前缀复用 decideMemoryWrite 的形状） */
function unifiedDecisionResult(unified: UnifiedExtraction): MemoryDecisionResult {
  return {
    decision: mapUnifiedDecision(unified.decision),
    confidence: 0.9,
    semanticClass:
      (unified.semanticClass && UNIFIED_SEMANTIC_CLASS_MAP[unified.semanticClass]) ||
      (unified.decision === "decay" ? "temporary_context" : "stable_identity"),
    reasons: ["unified_extract"],
    // LLM 直出的连续分；缺省按决策推导（remember 0.75 / decay 0.3 / reject 0.1）
    importance:
      unified.importance ??
      (unified.decision === "remember" ? 0.75 : unified.decision === "decay" ? 0.3 : 0.1),
  };
}

let singleton: MemoryConsolidationService | null = null;

export function getMemoryConsolidationService(): MemoryConsolidationService | null {
  return singleton;
}

/** bootstrap 装配：依赖齐备且开关开启时启用统一写入者；否则返回 null（各链路走旧路径）。 */
export function configureMemoryConsolidation(deps: MemoryConsolidationDeps): MemoryConsolidationService | null {
  if (!envBool("AGENT_MEMORY_CONSOLIDATION_ENABLED", true)) {
    console.info("[memory-consolidation] disabled by AGENT_MEMORY_CONSOLIDATION_ENABLED");
    singleton = null;
    return null;
  }
  if (!deps.narrative) {
    console.info("[memory-consolidation] disabled: no narrative egress");
    singleton = null;
    return null;
  }
  singleton = new MemoryConsolidationService(deps);
  void singleton.load();
  console.info(
    `[memory-consolidation] unified writer ready (debounce=${singleton["debounceMs"]}ms)`,
  );
  return singleton;
}

/** 测试专用：清空单例。 */
export function resetMemoryConsolidationForTests(): void {
  singleton = null;
}
