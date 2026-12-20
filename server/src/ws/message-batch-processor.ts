export type BatchedMessage = {
  text: string;
  visionFrames?: import("../external-model/types.js").VisionFrame[];
  /** 用户照片落盘后的稳定 URL（done 阶段写 WAL，供历史回填真实缩略图） */
  userImageUrls?: string[];
  agentAccessMode?: string;
  clientIp?: string;
  clientLocation?: import("../types/client-location.js").ClientLocationWire;
  /** 发送连接自报设备类别（desktop|mobile）：注入【运行环境】块，agent 感知手机/电脑 */
  deviceClass?: "desktop" | "mobile";
  /** 用户显式选择的技能（工具名）：本轮强制走该技能，不交由模型自行判定。 */
  forcedSkills?: string[];
  interruptedContext?: string;
  originalMessageId: string;
  userId: string;
  timestamp: number;
  /** 当前 WebSocket 完整 sessionId（含 notes:/master: 等前缀），用于记忆上下文区分。 */
  sessionId?: string;
  /** 消息内容类型，用于区分 voice/text_chat 等 channel（如 "audio" → voice） */
  contentType?: string;
  /**
   * 计划交接回执（2026-10-19 handoff）：用户点了「我已完成，继续下一步」。
   * 置位意味着等待步**已在点击原点是 done**，本轮是计划续跑——下游走确定性
   * 任务面路由（multi_step_task），不拿按钮文案去猜意图。
   */
  planContinuation?: {
    stepId: string;
    stepTitle: string;
    nextStepId?: string;
    nextStepTitle?: string;
  };
};

export type MessageBatchProcessorConfig = {
  /** 是否启用批处理，默认 true */
  enabled: boolean;
};

export type BatchTurnContext = {
  /** 本轮代次；客户端隐藏「处理中」UI 后新消息进入下一轮 */
  generation: number;
};

const DEFAULT_CONFIG: MessageBatchProcessorConfig = {
  enabled: true,
};

/**
 * A1 打断合并的时间窗（2026-12-14）：新消息距在途轮开始超过该间隔，才判为
 * 「用户等不及的打断/催促」（同一请求，合并取消旧轮）；窗口内的毫秒级连发
 * 保持「豆包式列队」逐条回复。env NB_INTERRUPT_MERGE_GAP_MS 可调，默认 2.5s。
 */
function resolveInterruptMergeGapMs(): number {
  const n = Number.parseInt(process.env.NB_INTERRUPT_MERGE_GAP_MS ?? "", 10);
  return Number.isFinite(n) && n >= 0 ? n : 2_500;
}
const INTERRUPT_MERGE_GAP_MS = resolveInterruptMergeGapMs();

/**
 * 单轮回复的硬超时兜底：onReady 挂死（如底层 LLM/工具链永不 settle）时
 * processing 标志永不清除，该会话后续所有消息无限排队且无任何错误提示。
 * 超时后放弃本轮（bump generation 让迟到的 settle no-op），继续处理队列。
 * 真实长任务（多波工具 + 180s 级工具）远小于该值，正常路径不受影响。
 */
function resolveTurnHardTimeoutMs(): number {
  const n = Number.parseInt(process.env.BATCH_TURN_TIMEOUT_MS ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : 600_000;
}

/**
 * 消息队列处理器：用户持续输入时排队，依次回复。
 *
 * 核心机制：
 * - 首条消息到达后尽快开始处理（同事件循环内多条会先合并为一条）
 * - 处理中到达的新消息进入队列，等当前回复完成后依次处理
 * - 每条用户消息都会得到独立的回复，不会被合并或丢弃
 * - 客户端上报 `chat.agent_processing_ui` active=false 后锁定本轮
 */
export class MessageBatchProcessor {
  private buffers = new Map<string, BatchedMessage[]>();
  private onReadyHandlers = new Map<
    string,
    (merged: BatchedMessage, turn: BatchTurnContext) => Promise<void>
  >();
  private processing = new Set<string>();
  /** 客户端已隐藏「处理中」UI，本轮不可再合并 */
  private turnCommitted = new Set<string>();
  private inFlightMerged = new Map<string, BatchedMessage>();
  private processingGeneration = new Map<string, number>();
  private flushScheduled = new Set<string>();
  private config: MessageBatchProcessorConfig;
  /** 消息队列：处理中到达的新消息排队，依次回复 */
  private messageQueue = new Map<string, BatchedMessage[]>();

  /**
   * turn 级幂等（2026-10-09 发言模型 I5）：已受理的客户端消息 id 及受理时刻。
   *
   * 为什么必须在入口拦：本处理器对"处理中到达的新消息"是**排队各跑一轮**的
   * （见 tryStartOrRestart），一条消息被投递两次就会实打实跑出两轮独立回复——
   * 用户看到的就是"同一句话得到两条回复"，与发言模型 I1（一 turn 一发言）冲突。
   * 重复投递的真实来源是 ack 丢失重传 / 断线重连重投，服务端此前无任何防护。
   */
  private acceptedTurnIds = new Map<string, number>();
  /** 幂等窗口：同一条消息在该窗口内重复投递视为重传 */
  private static readonly TURN_DEDUP_TTL_MS = 10 * 60 * 1000;

  constructor(config?: Partial<MessageBatchProcessorConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  /**
   * 提交一条用户消息到批处理器。
   */
  submit(
    sessionId: string,
    message: Omit<BatchedMessage, "timestamp">,
    onReady: (merged: BatchedMessage, turn: BatchTurnContext) => Promise<void>,
  ): void {
    this.onReadyHandlers.set(sessionId, onReady);

    // turn 级幂等：同一条用户消息（客户端生成的 messageId）只受理一次。
    if (!this.acceptTurnId(sessionId, message.originalMessageId, Date.now())) {
      // 重复投递：原轮的回复仍在/已完成，静默丢弃，不再跑第二轮。
      console.log(
        `[message-batch-processor] session=${sessionId} 重复投递被拒 messageId=${message.originalMessageId}`,
      );
      return;
    }

    if (!this.config.enabled) {
      const turn = this.bumpGeneration(sessionId);
      this.processing.add(sessionId);
      void this.invokeReady(
        sessionId,
        { ...message, timestamp: Date.now() } as BatchedMessage,
        turn,
      );
      return;
    }

    const now = Date.now();
    const buffered: BatchedMessage = { ...message, timestamp: now };

    if (!this.buffers.has(sessionId)) {
      this.buffers.set(sessionId, []);
    }
    this.buffers.get(sessionId)!.push(buffered);

    this.scheduleFlush(sessionId);
  }

  /**
   * 同步客户端「Agent 处理中」UI 状态。
   * active=false 表示处理中组件已消失，锁定当前轮次。
   */
  setClientProcessingUiActive(sessionId: string, active: boolean): void {
    if (active) {
      return;
    }
    this.commitTurn(sessionId);
    if ((this.buffers.get(sessionId)?.length ?? 0) > 0) {
      this.scheduleFlush(sessionId);
    }
  }

  /** 当前轮次是否已被更新的用户消息取代（应停止向客户端推送） */
  isStaleTurn(sessionId: string, generation: number): boolean {
    return (this.processingGeneration.get(sessionId) ?? 0) !== generation;
  }

  /**
   * 受理一条 turn 的客户端消息 id：首次受理返回 true，幂等窗口内的重复投递返回 false。
   * 未携带 id（老客户端）不做幂等限制，保持行为不变。
   */
  private acceptTurnId(sessionId: string, messageId: string | undefined, now: number): boolean {
    const id = (messageId ?? "").trim();
    if (!id) return true;
    const key = `${sessionId}::${id}`;
    const seenAt = this.acceptedTurnIds.get(key);
    if (seenAt !== undefined && now - seenAt < MessageBatchProcessor.TURN_DEDUP_TTL_MS) {
      return false;
    }
    this.acceptedTurnIds.set(key, now);
    if (this.acceptedTurnIds.size > 500) {
      for (const [k, t] of this.acceptedTurnIds) {
        if (now - t >= MessageBatchProcessor.TURN_DEDUP_TTL_MS) this.acceptedTurnIds.delete(k);
      }
    }
    return true;
  }

  /** @deprecated 仅服务端兜底；正常由客户端 processing_ui active=false 触发 */
  markReplyStarted(sessionId: string): void {
    this.commitTurn(sessionId);
  }

  private commitTurn(sessionId: string): void {
    this.turnCommitted.add(sessionId);
  }

  private canMerge(sessionId: string): boolean {
    return !this.turnCommitted.has(sessionId);
  }

  private scheduleFlush(sessionId: string): void {
    if (this.flushScheduled.has(sessionId)) return;
    this.flushScheduled.add(sessionId);
    queueMicrotask(() => {
      this.flushScheduled.delete(sessionId);
      this.tryStartOrRestart(sessionId);
    });
  }

  private tryStartOrRestart(sessionId: string): void {
    const pending = this.buffers.get(sessionId)?.length ?? 0;
    if (pending === 0 && !this.inFlightMerged.has(sessionId)) return;

    if (this.processing.has(sessionId)) {
      const pending = this.takeBuffer(sessionId);
      // A1（2026-12-14 重复根治）：区分「打断催促的同一请求」与「用户有意连发的新请求」。
      // 两个判据必须同时成立才合并取消旧轮：
      //   1. 客户端「处理中」UI 仍 active（canMerge=true，未上报 active=false）——
      //      用户还在等这一轮的答复，尚不认为上一轮已收尾；
      //   2. 新消息距在途轮开始已隔 >= INTERRUPT_MERGE_GAP_MS——「豆包式连发」是
      //      毫秒级连按（每条独立回复，见 queue-semantics 测试），而打断/催促发生在
      //      用户等了几秒还没等到答复之后（真实事故：ai-search 20s 期间用户开口）。
      // 命中则取消在途轮（restartInFlight bumpGeneration → 旧轮 2412 的 isStale
      // 门控其 done），合并成一轮回复，杜绝「两套 done 并存」。
      // 任一不成立（快速连发 / 已确认收尾）→ 保持入队逐条回复，不合并、不丢弃。
      const inFlightAt = this.inFlightMerged.get(sessionId)?.timestamp ?? 0;
      const newestAt = pending[pending.length - 1]?.timestamp ?? 0;
      const isInterruptingSameRequest =
        this.canMerge(sessionId) &&
        inFlightAt > 0 &&
        newestAt - inFlightAt >= INTERRUPT_MERGE_GAP_MS;
      if (pending.length > 0 && isInterruptingSameRequest) {
        console.log(
          `[message-batch-processor] session=${sessionId} 打断合并（同请求，间隔 ${newestAt - inFlightAt}ms）count=${pending.length}`,
        );
        this.restartInFlight(sessionId, pending);
        return;
      }
      if (pending.length > 0) {
        const queue = this.messageQueue.get(sessionId) ?? [];
        queue.push(...pending);
        this.messageQueue.set(sessionId, queue);
        // 排队可观测：统计"回复未完成时用户继续发言"的真实频率，
        // 为客户端排队 UI 与打断/排队语义取舍提供数据依据。
        console.log(
          `[message-batch-processor] session=${sessionId} 处理中新消息入队 count=${pending.length} queueDepth=${queue.length}`,
        );
      }
      return;
    }

    this.flush(sessionId);
  }

  private restartInFlight(sessionId: string, takenPending?: BatchedMessage[]): void {
    const pending = takenPending ?? this.takeBuffer(sessionId);
    const prev = this.inFlightMerged.get(sessionId);
    const merged = this.mergeMessageList(
      prev ? [prev, ...pending] : pending,
    );
    if (!merged) return;

    this.turnCommitted.delete(sessionId);
    const turn = this.bumpGeneration(sessionId);
    this.inFlightMerged.set(sessionId, merged);
    void this.invokeReady(sessionId, merged, turn);
  }

  private flush(sessionId: string): void {
    if (this.processing.has(sessionId)) return;

    const pending = this.takeBuffer(sessionId);
    if (pending.length === 0) return;

    const merged = this.mergeMessageList(pending);
    if (!merged) return;

    const turn = this.bumpGeneration(sessionId);
    this.inFlightMerged.set(sessionId, merged);
    this.processing.add(sessionId);
    this.turnCommitted.delete(sessionId);
    void this.invokeReady(sessionId, merged, turn);
  }

  private takeBuffer(sessionId: string): BatchedMessage[] {
    const messages = this.buffers.get(sessionId) ?? [];
    this.buffers.delete(sessionId);
    return messages;
  }

  private bumpGeneration(sessionId: string): BatchTurnContext {
    const next = (this.processingGeneration.get(sessionId) ?? 0) + 1;
    this.processingGeneration.set(sessionId, next);
    return { generation: next };
  }

  private invokeReady(sessionId: string, merged: BatchedMessage, turn: BatchTurnContext): void {
    const onReady = this.onReadyHandlers.get(sessionId);
    if (!onReady) return;

    // 硬超时兜底：onReady 永不 settle（底层挂死）时强制放弃本轮并解锁队列。
    // 迟到的 settle 会被 generation 不匹配守卫拦下，不会重复清理。
    const hardTimeoutMs = resolveTurnHardTimeoutMs();
    const hardTimeout = new Promise<never>((_, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`batch turn hard timeout: session=${sessionId} exceeded ${hardTimeoutMs}ms`));
      }, hardTimeoutMs);
      timer.unref?.();
    });

    void Promise.race([Promise.resolve(onReady(merged, turn)), hardTimeout])
      .catch((error) => {
        // onReady 内部已有错误处理；这里兜底超时/异常，保证 finally 一定执行
        console.error("[message-batch-processor] turn failed or timed out:", error);
      })
      .finally(() => {
        if (this.processingGeneration.get(sessionId) !== turn.generation) {
          return;
        }
        this.processing.delete(sessionId);
        this.turnCommitted.delete(sessionId);
        this.inFlightMerged.delete(sessionId);

        // 处理队列中的下一条消息
        const queue = this.messageQueue.get(sessionId);
        if (queue && queue.length > 0) {
          const next = queue.shift();
          if (!next) return;
          if (queue.length === 0) {
            this.messageQueue.delete(sessionId);
          }
          const nextTurn = this.bumpGeneration(sessionId);
          this.inFlightMerged.set(sessionId, next);
          this.processing.add(sessionId);
          this.turnCommitted.delete(sessionId);
          void this.invokeReady(sessionId, next, nextTurn);
          return;
        }

        if ((this.buffers.get(sessionId)?.length ?? 0) > 0) {
          this.scheduleFlush(sessionId);
        }
      });
  }

  private mergeMessageList(messages: BatchedMessage[]): BatchedMessage | null {
    if (messages.length === 0) return null;
    return this.mergeMessages(messages);
  }

  private mergeMessages(messages: BatchedMessage[]): BatchedMessage {
    if (messages.length === 1) {
      return messages[0];
    }

    const texts = messages.map((m, i) =>
      i === 0 ? m.text : `[续${i + 1}] ${m.text}`,
    );

    const last = messages[messages.length - 1];
    // 合并批次里的图片帧（2026-12-19 不静默吞图）：此前只取最后一条的
    // visionFrames——用户快速连发两张图（落在同一合并窗）时，前一张图直接被
    // 丢掉，模型只看到最后一张。这里按发送顺序并集，图片一张都不能少。
    const mergedFrames = messages.flatMap((m) => m.visionFrames ?? []);

    return {
      text: texts.join("\n"),
      ...(mergedFrames.length > 0 ? { visionFrames: mergedFrames } : {}),
      // userImageUrls 仍取最后一条：每条消息在 WS 入口已各自落了自己的 WAL 行
      // 和图片 URL，这里若合并写到最后一行会导致历史回放图片重复。
      userImageUrls: last.userImageUrls,
      agentAccessMode: last.agentAccessMode,
      clientIp: last.clientIp,
      clientLocation: last.clientLocation,
      deviceClass: last.deviceClass,
      forcedSkills: last.forcedSkills,
      interruptedContext: last.interruptedContext,
      // 沿用最后一条用户消息的 messageId 作为 traceId：客户端 _pendingAgentUserMessageId
      // 始终是最后发出那条的 id（_armAgentReplyWatchdog 每次覆盖），用合成 batch- id 会让
      // chat.turn_started / chunk 的 traceId 与客户端对不上，导致 _turnState 永远不被赋值。
      originalMessageId: last.originalMessageId,
      userId: last.userId,
      timestamp: Date.now(),
    };
  }

  /**
   * 强制刷新指定会话的所有缓冲消息（用于断开连接等场景）
   */
  forceFlush(
    sessionId: string,
    onReady?: (merged: BatchedMessage, turn: BatchTurnContext) => Promise<void>,
  ): void {
    if (onReady) {
      this.onReadyHandlers.set(sessionId, onReady);
    }
    if (this.processing.has(sessionId) && this.turnCommitted.has(sessionId)) {
      return;
    }
    if (this.processing.has(sessionId)) {
      this.restartInFlight(sessionId);
      return;
    }
    this.flush(sessionId);
  }

  /**
   * 清理资源（服务关闭时调用）
   */
  dispose(): void {
    this.buffers.clear();
    this.onReadyHandlers.clear();
    this.processing.clear();
    this.turnCommitted.clear();
    this.inFlightMerged.clear();
    this.processingGeneration.clear();
    this.flushScheduled.clear();
    this.messageQueue.clear();
  }

  /** 获取指定会话当前缓冲的消息数量（调试用） */
  getBufferSize(sessionId: string): number {
    return this.buffers.get(sessionId)?.length ?? 0;
  }

  /** 获取指定会话当前队列中等待处理的消息数量（调试用） */
  getQueueSize(sessionId: string): number {
    return this.messageQueue.get(sessionId)?.length ?? 0;
  }
}
