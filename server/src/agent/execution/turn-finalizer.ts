import type { BrainCenter } from "../../brain/index.js";
import type { AgentReply } from "../types.js";
import { getRuntimeKernel } from "../runtime-kernel.js";
import { TurnLifecycle } from "../turn-lifecycle.js";
import type { TaskExecutionPlan } from "../plan-execute-loop.js";
import type { ShortTermMemoryGatewayService } from "../../services/short-term-memory-gateway.js";
import { getDailyJournalService } from "../../services/daily-journal-service.js";
import { getTurnWalService } from "../../services/turn-wal-service.js";
import { isNotesChatSessionId } from "../master-chat-session.js";
import { normalizeTraditionalToSimplified } from "../../utils/simplified-chinese.js";
import {
  detectToolProtocolResidue,
  sanitizeAssistantVisibleText,
} from "../../external-model/stream-chat-helpers.js";
import type { EventToolTrace } from "../../agentic-memory/event-builder.js";

export type FinishTurnMeta = {
  streamedChunks: boolean;
  modelCallsConsumed: number;
  planExecuteUsed: boolean;
  pePlan: TaskExecutionPlan | null;
  peExhausted: boolean;
  messageId?: string;
  sessionId?: string;
  /** 本轮工具轨迹：交给事件记忆层做 kind/status/payload 推导。 */
  toolTraces?: EventToolTrace[];
};

export type TurnFinalizerDeps = {
  turnLifecycle: TurnLifecycle;
  shortTermMemoryGateway: ShortTermMemoryGatewayService | null;
  getBrainCenter: () => BrainCenter | null;
};

export class TurnFinalizer {
  constructor(private readonly deps: TurnFinalizerDeps) {}

  /**
   * 收口原则（2026-10-13 根修定稿）：**已流式送出的文本即最终稿**。
   * 本层不再对正文做任何人格/风格/长度的程序层改写（旧 ReplyStyleGate
   * 确定性删句与隔离重写臂已整体删除——它们在流式之后换稿，是
   * 「先流式输出一段、最后给的回复不一样」的直接根源）。人格约束
   * 归 prompt 层（【说话方式】基准）；本层只保留：
   *   - 输出安全检查（brain-center 事实性安全，非文风）；
   *   - 繁→简出口正规化（确定性 1:1 字符映射，不改变措辞）；
   *   - 轨迹 / 记忆 / 日志记账。
   * 空回复重生于 2026-11-09 按用户指令整体删除：本轮没有正文就如实收尾，
   * 不再补跑一次 LLM——所有「在模型输出之后追加生成」的兜底均已退役。
   */
  async finish(
    actorId: string,
    userText: string,
    assistantText: string,
    meta: FinishTurnMeta,
  ): Promise<AgentReply> {
    const outputSafety = this.deps.getBrainCenter()?.checkOutputSafety(assistantText, {
      actorId,
      sessionId: meta.sessionId,
      userText,
    });
    let sanitizedOutput = outputSafety?.sanitized ?? assistantText;
    // 所有 Agent 回复出口的协议残渣闸门（覆盖非 chat handler 的旁聊/主动/任务路径）。
    if (detectToolProtocolResidue(sanitizedOutput)) {
      console.warn(
        `[TurnFinalizer] stripped residual tool protocol markup before finalize (actor=${actorId}, chars=${sanitizedOutput.length})`,
      );
    }
    sanitizedOutput = sanitizeAssistantVisibleText(sanitizedOutput);

    // 繁→简出口正规化（2026-10-11）：模型偶发把地名/常用词泄成繁体（「興義」），
    // 确定性 1:1 字符映射整串归一。先于记账执行，保证轨迹、
    // 记忆落盘、done 载荷看到的都是简体权威文本。
    const t2s = normalizeTraditionalToSimplified(sanitizedOutput);
    if (t2s.changed) {
      console.warn(
        `[ReplyStyleGate] 繁体收敛：整串替换为简体（${sanitizedOutput.length} 字符）`,
      );
      sanitizedOutput = t2s.text;
    }

    const runtimeKernel = getRuntimeKernel(actorId);
    if (runtimeKernel.isMinimalMode()) {
      const postResult = runtimeKernel.postValidate(sanitizedOutput);
      if (!postResult.ok) {
        console.warn(
          `[RuntimeKernel.postValidate] output matched ${postResult.hitPatterns.length} rule(s):`,
          postResult.violations,
        );
      }
    }

    const trimmed = sanitizedOutput.trim();
    if (!trimmed) {
      // 空回复重生兜底已删除（2026-11-09 用户指令）：空就如实收尾，
      // 不再补跑一次 LLM。空轮不进 quota/记忆/日志记账，与旧空分支一致。
      console.warn("[TurnFinalizer] received empty output, finishing as-is");
      // 但「本轮没正文」不等于「本轮不存在」（2026-12-06 根修）：
      // 纯图片/卡片轮的正文可能整轮为空（内容由 done 阶段的结构化载荷
      // 承载）。WAL 是聊天记录的权威源，这里不落行，done 的
      // replaceAssistantText 就找不到目标行，重装/换设备后整轮
      // （连用户那句提问）都从历史里消失。只补 WAL 一行，不动记账。
      const sessionId = meta.sessionId ?? "";
      if (sessionId && userText.trim().length > 0) {
        // 入口行已由 WS 入口写入（统一消息日志）；这里只做回填/补行。
        // 旁聊 / 笔记同样适用——历史不再依赖 chat-thread-store 的独立通道。
        void getTurnWalService()
          .appendOrUpdateAssistant({
            ts: new Date().toISOString(),
            actorId,
            threadId: sessionId,
            userText,
            assistantText: "",
            messageId: meta.messageId,
            planExecuteUsed: meta.planExecuteUsed,
            context: isNotesChatSessionId(sessionId) ? "notes" : "main",
          })
          .catch((walErr) => {
            console.log(`[TurnFinalizer] WAL 空回复轮落盘失败: ${walErr}`);
          });
      }
      return {
        text: "",
        streamedChunks: meta.streamedChunks,
      };
    }


    const { quotaSuffix } = this.deps.turnLifecycle.finalizeTurn({
      actorId,
      userText,
      assistantText: trimmed,
      sessionId: meta.sessionId,
      modelCallsConsumed: meta.modelCallsConsumed,
      planExecuteUsed: meta.planExecuteUsed,
      pePlan: meta.pePlan,
      peExhausted: meta.peExhausted,
      messageId: meta.messageId,
      toolTraces: meta.toolTraces,
    });

    if (this.deps.shortTermMemoryGateway && meta.sessionId) {
      this.deps.shortTermMemoryGateway.reconcileTaskAfterTurn(meta.sessionId, userText, trimmed);
    }

    // 当日对话日志：规则精简行落盘（零 LLM，fire-and-forget），
    // 供「当天问题扫日志」与夜晚固化消费。
    if (meta.sessionId) {
      getDailyJournalService()?.appendTurn(actorId, meta.sessionId, userText, trimmed);
    }

    return {
      text: quotaSuffix ? `${trimmed}\n\n${quotaSuffix}` : trimmed,
      streamedChunks: meta.streamedChunks,
    };
  }
}
