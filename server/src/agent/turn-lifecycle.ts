import type { ComputeQuotaService } from "../services/compute-quota-service.js";
import type { UserPersonalizationService } from "../services/user-personalization/user-personalization-service.js";
import type { NarrativeMemoryPort } from "../services/narrative-memory-port.js";
import type { TaskExecutionPlan } from "./plan-execute-loop.js";
import { getAgentRuntimeConfig } from "./agent-runtime-config.js";
import { detectMemorySignals, selectHotPathMemoryLines } from "./memory-signal.js";
import type { TurnUnderstanding } from "./task-router.js";
import { getShortTermMemoryConfig } from "../services/short-term-memory-config.js";
import { getTurnWalService } from "../services/turn-wal-service.js";
import type { AgentMemorySyncService } from "../services/agent-memory-sync-service.js";
import { inferMemoryTopic } from "./memory-topic.js";
import { decideMemoryWrite } from "../services/memory-decision-engine.js";

import { getConversationTimelineService } from "../services/conversation-timeline.js";
import {
  isNotesChatSessionId,
  isIncognitoChatSessionId,
} from "./master-chat-session.js";
import type { ShortTermMemoryGatewayService } from "../services/short-term-memory-gateway.js";
import { getMemoryConsolidationService } from "../services/memory-consolidation-service.js";
import { getScheduleHabitStore } from "../services/schedule-habit-store.js";
import { getPresenceFootprintStore } from "../rhythm/presence-footprint-store.js";
import { isEphemeralActorId } from "./actor-id.js";
import { recordTurnEventSafely, type EventToolTrace } from "../agentic-memory/event-store.js";
import { buildEventJournalEntry } from "../agentic-memory/event-builder.js";
import { createMemoryRecord } from "../agentic-memory/memory-record.js";
import { classifyMemorySourceRole, type MemorySourceRole } from "../services/memory-source-role.js";
import { getDailyJournalService } from "../services/daily-journal-service.js";
import { stripDisplayProtocol } from "../utils/stream-marker-guard.js";

export type FinalizeTurnInput = {
  actorId: string;
  userText: string;
  assistantText: string;
  /** 当前会话 sessionId；用于区分主会话 vs 笔记会话的记忆上下文。 */
  sessionId?: string;
  modelCallsConsumed?: number;
  planExecuteUsed?: boolean;
  pePlan?: TaskExecutionPlan | null;
  peExhausted?: boolean;
  messageId?: string;
  /** 本轮语义理解标记（L1 路由产出）：memory_instruction 驱动写入候选的「用户要求记住」信号。 */
  understanding?: TurnUnderstanding;
  /** 本轮工具轨迹（工具循环 onToolExecuted 汇总）：事件层的 kind/status/payload 来源。 */
  toolTraces?: EventToolTrace[];
};

export type FinalizeTurnResult = {
  quotaSuffix?: string;
};

/** 本轮事件的来源标识：随记忆候选一路带到 LTM 条目 metadata（结论可追溯）。 */
type TurnEventProvenance = { eventId: string; eventTime: string };

/**
 * 每轮对话前后统一钩子：记忆召回、写入、配额。
 */
export class TurnLifecycle {
  private readonly stmConfig = getShortTermMemoryConfig();

  constructor(
    private readonly deps: {
      narrativeMemory: NarrativeMemoryPort | null;
      computeQuotaService: ComputeQuotaService | null;
      userPersonalizationService: UserPersonalizationService | null;
      agentMemorySyncService: AgentMemorySyncService | null;
      shortTermMemoryGateway: ShortTermMemoryGatewayService | null;
      /** 用户画像聚合器（惰性取：构造序晚于 BrainCenter 装配） */
      getUserProfileAggregator?: () => {
        observeTurn(
          actorId: string,
          userText: string,
          assistantText: string,
          opts?: { highSignal?: boolean },
        ): void;
      } | null;
    },
  ) {}

  async prepareNarrativeRecall(actorId: string, text: string): Promise<string | undefined> {
    // 召回触发判定已由调用方（agent-core narrowMemoryCue，模型标记驱动）单点
    // 承担——本方法不再内部二次词表门控（此前三处独立评估正则白名单，改一处漏两处）。
    if (!this.deps.narrativeMemory) return undefined;
    const timeoutMs = getAgentRuntimeConfig().memoryPrompt.narrativeRecallTimeoutMs;
    try {
      const nr = await Promise.race([
        this.deps.narrativeMemory.buildNarrativeRecall(actorId, text),
        new Promise<string>((_, reject) => {
          setTimeout(() => reject(new Error("narrative recall timeout")), timeoutMs);
        }),
      ]);
      return nr.trim() ? nr : undefined;
    } catch {
      return undefined;
    }
  }

  ingestTurnArchive(
    actorId: string,
    userText: string,
    assistantText: string,
    context: "main" | "notes" = "main",
    memoryInstruction = false,
    personalFact = false,
    provenance?: TurnEventProvenance,
  ): void {
    // #3 写入精度：不再把整段 "Turn archive | user…| assistant…" 原文灌进长期记忆图
    // （那是噪声/串台源）。只抽取高价值原子片段（用户要求记住 / Agent 承诺/结论）；
    // 无高价值信号时只落一行极短的"用户意图主干"，再交整合链路裁决是否值得保留。
    // 完整轮次仍由 turn-wal / chat-threads 独立留存，不回落到长期图谱。
    const signal = detectMemorySignals(userText, assistantText, memoryInstruction, personalFact);
    const body = signal.isHighSignal
      ? selectHotPathMemoryLines(signal.extractLines).join("\n")
      : buildTurnArchiveSnapshot(userText, assistantText, signal);
    if (!body) return;
    // 来源角色（2026-12-23 根治）：高信号热路径已由 selectHotPathMemoryLines 只留
    // 用户原话（无 Agent 行）→ user；低信号快照 "Turn | user: …" → user。
    // 任何含 Agent 承诺/结论或 agent 字段的 body 一律不得标成 user，否则会把助手
    // 发言洗成用户事实（此前此分支硬编码 sourceRole: "user"）。
    const hasAgentVoice = /^\s*\[Agent 承诺\/结论\]/m.test(body) || /\|\s*Agent\s*[:：]/i.test(body);
    const sourceRole: MemorySourceRole = hasAgentVoice
      ? classifyMemorySourceRole(body) === "assistant"
        ? "assistant"
        : "mixed"
      : signal.isHighSignal
        ? "user"
        : classifyMemorySourceRole(body) === "unknown"
          ? "user"
          : classifyMemorySourceRole(body);

    // 统一写入者：候选只入队，裁决/回声过滤/supersession/落库都在整合链路单点完成
    const consolidation = getMemoryConsolidationService();
    const createdAt = new Date().toISOString();
    const record = createMemoryRecord({
      actorId,
      sourceRef: provenance?.eventId ? `event:${provenance.eventId}` : "chat:turn_archive",
      text: body,
      sourceRole,
      kind: signal.isHighSignal ? "fact" : "event",
      createdAt,
      sourceEventId: provenance?.eventId,
      eventTime: provenance?.eventTime,
    });
    if (consolidation) {
      consolidation.submitCandidate({
        actorId,
        text: body,
        source: "chat:turn_archive",
        context,
        highSignal: signal.isHighSignal,
        sourceRole: record.sourceRole,
        record,
        createdAt,
        topicHint: inferMemoryTopic(userText),
        dialogueContext: assistantDialogueContext(assistantText),
        ...(provenance ?? {}),
      });
      return;
    }

    if (!this.deps.narrativeMemory) return;
    void (async () => {
      const decision = await decideMemoryWrite(body, {
        actorId,
        source: "chat:turn_archive",
        userText,
        assistantText,
        heuristicHint: "decay",
      });
      await this.deps.narrativeMemory?.ingest(actorId, body, "chat:turn_archive", {
        highSignal: decision.decision === "remember" || decision.decision === "overwrite",
        context,
        sourceRole: record.sourceRole,
        record,
        writer: "TurnLifecycle",
      });
    })().catch(() => {});
  }

  ingestFastPath(
    actorId: string,
    lines: string[],
    context: "main" | "notes" = "main",
    topicHint?: string,
    provenance?: TurnEventProvenance,
    assistantText = "",
  ): void {
    const userLines = selectHotPathMemoryLines(lines);
    if (userLines.length === 0) return;

    // 统一写入者：每条高信号原子行一个候选；KV summary 行由整合链路统一落
    const consolidation = getMemoryConsolidationService();
    if (consolidation) {
      const now = new Date().toISOString();
      for (const line of userLines) {
        const record = createMemoryRecord({
          actorId,
          sourceRef: provenance?.eventId ? `event:${provenance.eventId}` : "chat:fast_path",
          text: line,
          sourceRole: "user",
          kind: "fact",
          createdAt: now,
          sourceEventId: provenance?.eventId,
          eventTime: provenance?.eventTime,
        });
        consolidation.submitCandidate({
          actorId,
          text: line,
          source: "chat:fast_path",
          context,
          highSignal: true,
          sourceRole: record.sourceRole,
          record,
          createdAt: now,
          topicHint,
          dialogueContext: assistantDialogueContext(assistantText),
          ...(provenance ?? {}),
        });
      }
      return;
    }

    if (!this.deps.narrativeMemory) return;
    const body = userLines.join("\n");
    const record = createMemoryRecord({
      actorId,
      sourceRef: provenance?.eventId ? `event:${provenance.eventId}` : "chat:fast_path",
      text: body,
      sourceRole: "user",
      kind: "fact",
      sourceEventId: provenance?.eventId,
      eventTime: provenance?.eventTime,
    });
    void (async () => {
      const decision = await decideMemoryWrite(body, {
        actorId,
        source: "chat:fast_path",
        heuristicHint: "remember",
      });
      await this.deps.narrativeMemory?.ingest(actorId, body, "chat:fast_path", {
        highSignal: decision.decision === "remember" || decision.decision === "overwrite",
        context,
        sourceRole: record.sourceRole,
        record,
        writer: "TurnLifecycle",
      });
    })().catch(() => {});
  }

  finalizeTurn(input: FinalizeTurnInput): FinalizeTurnResult {
    const rawFull = input.assistantText.trim();
    // 所有记忆/摘要/WAL/画像出口统一剥展示协议标记与自造协议标签：模型原文里的
    // [RENDER_HINT:chat] 等如果进了 hm_turns/digest，会每轮注回 prompt 被模型模仿
    // （2026-12-22 [REMEDY] 泄漏事故的污染源正是这些记忆里的原始协议标记）。
    const full = stripDisplayProtocol(rawFull);
    // 隐身会话（incognito: 前缀）：画像观察整体跳过——聊可以，画像不长
    const incognito = isIncognitoChatSessionId(input.sessionId);
    // 作息自述捕获（分级提醒的冷启动习惯源）：用户说「我一般1点半睡8点起」即入档，
    // 确定性规则抽取、零 LLM；隐身会话跳过（画像不长），临时 actor 不落盘。
    if (!incognito && !isEphemeralActorId(input.actorId)) {
      // 在场足迹：用户发消息 = 人在线。与工具调用一起构成作息的被动观察源，
      // 作息由 agent 自己观察得出，文本抽取只作补充。
      getPresenceFootprintStore()?.record(input.actorId);
      getScheduleHabitStore()?.captureFromUserText(input.actorId, input.userText);
    }
    if (!rawFull) {
      // 空回复轮也喂画像聚合器：用户半边仍入队（与原 brain-center 阶段3.6.1 行为对齐）
      if (!incognito) {
        this.deps.getUserProfileAggregator?.()?.observeTurn(input.actorId, input.userText, "");
      }
      // 正文为空 ≠ 这一轮不存在（2026-12-06 根修）：
      // 纯图片/卡片轮由工具产出，正文在 done 阶段才由 replaceAssistantText
      // 补写；若这里直接 return，WAL 连行都不落，done 的补写永远找不到目标，
      // 重装/换设备后整轮（含用户提问）从历史里消失——「搜照片的对话不在了」
      // 就是这条路径。只要用户说过话就先把轮次落盘，正文留空等出口补齐。
      const walContext: "main" | "notes" = isNotesChatSessionId(input.sessionId)
        ? "notes"
        : "main";
      const threadId = input.sessionId?.trim() || input.actorId;
      if (input.userText.trim().length > 0) {
        // 入口行通常已由 WS 入口写入；这里只回填/补行（统一消息日志，
        // 主会话 / 旁聊 / 笔记共用同一写入路径，不再按线程类型跳过）。
        void getTurnWalService()
          .appendOrUpdateAssistant({
            ts: new Date().toISOString(),
            actorId: input.actorId,
            threadId,
            userText: input.userText,
            assistantText: "",
            highSignal: false,
            messageId: input.messageId,
            planExecuteUsed: input.planExecuteUsed,
            context: walContext,
          })
          .catch((walErr) => {
            console.log(`[TurnLifecycle] WAL 空回复轮落盘失败: ${walErr}`);
          });
      }
      return this.applyQuota(input);
    }

    const memoryInstruction = input.understanding?.memoryInstruction === true;
    const personalFact = input.understanding?.personalFact === true;
    const signal = detectMemorySignals(input.userText, full, memoryInstruction, personalFact);
    const ts = new Date().toISOString();
    const memContext: "main" | "notes" = isNotesChatSessionId(input.sessionId) ? "notes" : "main";

    // 统一消息日志（2026-12-14）：旁聊 / 笔记也落同一份 per-actor 日志，行上带
    // threadId 做线程隔离；接入时写入的图片 URL 由出口 replace 回填，不受影响。
    // 事件记忆（L0）：与 WAL 同源、同一写点，失败静默；隐身/临时 actor 不写。
    // 返回的事件 id 作为本轮记忆候选的来源标识（LTM 条目带 event_time/source_event_id），
    // 同时随 WAL patch 行落盘（payload.eventId）——T2 夜间批据此跳过实时路径已处理的轮次。
    let provenance: TurnEventProvenance | undefined;
    if (!incognito && !isEphemeralActorId(input.actorId)) {
      const event = recordTurnEventSafely({
        actorId: input.actorId,
        userText: input.userText,
        assistantText: full,
        ts,
        sessionId: input.sessionId,
        messageId: input.messageId,
        context: memContext,
        toolTraces: input.toolTraces,
      });
      if (event) {
        provenance = { eventId: event.id, eventTime: ts };
        // 事件结果与对话流水共用当天 journal：夜间同一条固化链路进长期记忆
        if (event.context === "main") {
          const entry = buildEventJournalEntry(event);
          if (entry) getDailyJournalService()?.appendEventLine(input.actorId, event.eventTime, entry);
        }
      }
    }
    void getTurnWalService()
      .appendOrUpdateAssistant({
        ts,
        actorId: input.actorId,
        threadId: input.sessionId?.trim() || input.actorId,
        userText: input.userText,
        assistantText: full,
        highSignal: signal.isHighSignal,
        messageId: input.messageId,
        replyTs: Date.now(),
        planExecuteUsed: input.planExecuteUsed,
        context: memContext,
        ...(provenance ? { payload: { eventId: provenance.eventId } } : {}),
      })
      .catch((walErr) => {
        console.log(`[TurnLifecycle] WAL 落盘失败（后续出口回写仍会补行）: ${walErr}`);
      });

    if (signal.isHighSignal) {
      // 高信号原子行的两个去向（对齐 Mem0 async_mode / LangMem hot+background）：
      // ① 冷路径：全部候选进整理队列（consolidation.submitCandidate → 夜间去重合并）
      //    或 narrative 长期图（带写决策）；
      // ② 热路径（2026-10-23 恢复，按主流形态）：**用户侧原子事实**（显式要求记住 /
      //    用户自我陈述）经写决策后当轮落 KV——brain.recall 的 kvSummary 召回通道
      //    需要新鲜数据，等夜间整理会丢一整天。
      // 与旧实现的区别（旧实现正是污染源）：只写用户侧事实，**不写** agent 回执/
      // 自述（`[Agent 承诺/结论]`，那是过程叙述，执行状态由日程系统承载）与
      // 「用户: x | Agent: y」对话合并行；落库前过写决策 + ltm-write-gate +
      // ISO 时间戳（appendMemorySummaryLine 统一盖）。行内容是干净原子事实，
      // 不带 [fast-path] 内部标记。承诺板已下线，回执不会再生成为待办，
      // 热路径无条件启用（无 kill switch）。
      // 白天只入候选队列，不直写 KV/画像/事件表——统一由夜间编译器裁决落库。
      this.ingestFastPath(
        input.actorId,
        signal.extractLines,
        memContext,
        inferMemoryTopic(input.userText),
        provenance,
        full,
      );
    }

    const deferArchive =
      this.stmConfig.mode === "enhanced" &&
      (this.stmConfig.deferTurnArchive || signal.isHighSignal);
    if (!deferArchive) {
      this.ingestTurnArchive(
        input.actorId,
        input.userText,
        full,
        memContext,
        memoryInstruction,
        personalFact,
        provenance,
      );
    }

    this.deps.userPersonalizationService?.observeTurn(input.actorId, input.userText, full);
    // 用户画像聚合器观察（2026-09-29 从 brain-center 阶段3.6.1 迁入）：
    // 这里拿得到真实助手全文（原位 cognitive.response 恒空串，画像只见用户半边）；
    // 且任务面轮次也开始喂画像。highSignal 供抽取 token 闸预筛。隐身会话跳过。
    if (!incognito) {
      this.deps.getUserProfileAggregator?.()?.observeTurn(input.actorId, input.userText, full, {
        highSignal: signal.isHighSignal,
      });
    }


    // 对话时间线：主对话轮次计入时间线（笔记会话不算用户对话），首次对话事实落长期记忆。
    if (!input.sessionId || !isNotesChatSessionId(input.sessionId)) {
      getConversationTimelineService()?.recordTurn(input.actorId);
    }

    return this.applyQuota(input);
  }

  private applyQuota(input: FinalizeTurnInput): FinalizeTurnResult {
    const units = getAgentRuntimeConfig().quota.unitsPerModelCall;
    const modelCalls = Math.max(1, input.modelCallsConsumed ?? 1);
    if (!this.deps.computeQuotaService || !Number.isFinite(units) || units <= 0) {
      return {};
    }

    const totalConsume = units * modelCalls;
    const adj = this.deps.computeQuotaService.adjust(input.actorId, "consume", totalConsume);
    if (!adj.ok) {
      return {
        quotaSuffix: `（提示：算力配额不足，本次按 ${modelCalls} 次模型调用未扣减共 ${totalConsume} 单位；请扩大 COMPUTE_QUOTA_DEFAULT_UNITS 或释放预留。）`,
      };
    }
    return {};
  }
}

/**
 * #3 写入精度：把一轮对话压成"高价值原子片段"。有显式记忆信号时只保留
 * 那些原子行；否则只留一行用户意图主干（≤120 字），避免把整段 assistant
 * 输出灌进长期记忆图（噪声/串台源）。低价值闲聊大概率不会被 decideMemoryWrite
 * 判为 remember，从而不落长期图谱。
 */
/**
 * 助手回应 → 抽取语境（2026-12-31 根源修复）：真实对话那一刻的回应帮助抽取器判断
 * 用户的话是自述、请求、玩笑还是角色扮演；只是语境，不能当用户事实证据。
 */
function assistantDialogueContext(assistantText: string): string {
  const t = stripDisplayProtocol(assistantText ?? "").replace(/\s+/g, " ").trim();
  if (t.length < 2) return "";
  return `助手回应：${t.slice(0, 500)}`;
}

function buildTurnArchiveSnapshot(
  userText: string,
  assistantText: string,
  signal: ReturnType<typeof detectMemorySignals>,
): string {
  if (signal.extractLines.length > 0) {
    return signal.extractLines.join("\n");
  }
  const user = userText.trim().replace(/\s+/g, " ");
  if (!user) return "";
  return `Turn | user: ${user.slice(0, 120)}`;
}
