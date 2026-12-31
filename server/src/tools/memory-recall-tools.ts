// 记忆回查工具：把短期记忆网关的会话情景台账（EpisodicTurn + BM25）
// 暴露为模型可调用的检索入口。
//
// 设计动机（压缩 + 按需展开，对齐 OpenClaw 2.0 Lossless Claw 思路）：
// 会话历史经滚动摘要/修剪后细节会"被压缩掉"，此前模型没有任何工具能把
// 原始轮次捞回来（数据都在 short-term-task-stack.json，缺的只是工具暴露层）。
// 有了本工具，"有损摘要"升级为"压缩 + 按需展开"。
//
// 2026-10-10 补 memory.recall_history（主流三层记忆的 Recall 层拼图）：
// 分类索引视图落地后，跨会话细节（瞬时旧事原话/被收起的条目）已不常驻上下文，
// 模型"知道有、查不了"——本工具把持久化线程（chat-threads.json + notes）的
// 历史原文暴露为按需检索入口，返回带时间的原文片段。检索动作本身就是闸：
// 模型想引用旧细节必须显式调用，可审计、带时间。

import type { ChatCompletionTool } from "openai/resources/chat/completions";

import type { ToolRegistry } from "./tool-registry.js";
import type { ShortTermMemoryGatewayService } from "../services/short-term-memory-gateway.js";
import type { ChatThreadPersistence } from "../external-model/chat-thread-persist.js";

/** memory.recall_episodic —— 回查当前会话的原始对话轮次 */
export const MEMORY_RECALL_EPISODIC_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "memory.recall_episodic",
    description:
      "回查当前会话的原始对话记录（逐轮原文检索）。当用户追问刚才/之前说过的具体细节、或你需要核对本会话内出现过的原话而最近对话窗口已看不到时调用。返回与 query 最相关的若干轮对话原文（用户问句 + 你的回复 + 时间）。",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "要回查的内容关键词或问题，越具体命中越准",
        },
        k: {
          type: "integer",
          description: "返回轮数，默认 6，最大 20",
          default: 6,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
};

/**
 * memory.recall_history —— 跨会话回查历史对话原文（2026-10-10）。
 * 与 recall_episodic 的分工：episodic=当前会话逐轮；history=当前会话之外的
 * 更早会话/主动会话/笔记线程。recap 只留索引不留细节，细节从这里按需取。
 */
export const MEMORY_RECALL_HISTORY_TOOL: ChatCompletionTool = {
  type: "function",
  function: {
    name: "memory.recall_history",
    description:
      "跨会话回查更早的历史对话原文（当前会话之外的以往对话、主动会话、笔记线程）。当用户提到『上次/之前/那天』说过或聊过的具体内容、或上下文摘要只有索引没有细节而你确需引用原话时调用。返回带发生时间的原文片段——引用时以返回的原文和时间为准，不要凭印象把旧事说成『刚才』。",
    parameters: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "要回查的内容关键词或问题，越具体命中越准",
        },
        k: {
          type: "integer",
          description: "返回片段数，默认 6，最大 20",
          default: 6,
        },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
};

export const MEMORY_RECALL_CHAT_TOOLS: ChatCompletionTool[] = [
  MEMORY_RECALL_EPISODIC_TOOL,
  MEMORY_RECALL_HISTORY_TOOL,
];

import { unifiedRecall } from "../agent/unified-recall.js";

export function registerMemoryRecallTools(
  toolRegistry: ToolRegistry,
  deps: {
    shortTermMemoryGateway: ShortTermMemoryGatewayService | null;
    /** 跨会话检索的数据源（chat-threads.json + notes 持久层）；缺省时 history 工具不注册 */
    chatThreadPersistence?: ChatThreadPersistence | null;
  },
): void {
  if (!deps.shortTermMemoryGateway) return;

  toolRegistry.register("memory.recall_episodic", async (input, context) => {
    const gateway = deps.shortTermMemoryGateway!;
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (!query) {
      return { ok: false, error: "缺少 query 参数：请给出要回查的内容关键词或问题。" };
    }
    const kRaw = Number(input.k);
    const k = Number.isFinite(kRaw) && kRaw > 0 ? Math.min(20, Math.floor(kRaw)) : 6;

    const actorId = (context.actorId ?? context.userId ?? context.sessionId ?? "").trim();
    // 统一召回权威源（scene=tool）：同一融合/门控/重排逻辑，只把最相关的轮次
    // 按相关度降序返回；不再绕过权威源直接调网关按原始分取 top-k。
    const result = await unifiedRecall({
      actorId: actorId || undefined,
      sessionId: context.sessionId,
      query,
      scene: "tool",
      scope: "episodic",
      limit: k,
      deps: { gateway: gateway as never },
    });
    const turns = result.hits.filter((h) => h.source === "episodic" && h.turn).map((h) => h.turn!);
    if (turns.length === 0) {
      return {
        ok: true,
        turns: [],
        message:
          "当前会话没有检索到相关对话轮次。若内容可能在更早的会话，请改用 memory.recall_history 跨会话回查。",
      };
    }

    return {
      ok: true,
      turns: turns.slice(0, k).map((t) => ({
        idx: t.idx,
        time: new Date(t.ts).toISOString().slice(0, 16).replace("T", " "),
        user: t.user,
        assistant: t.assistant,
      })),
      message: `已按相关度返回 ${Math.min(turns.length, k)} 轮会话原文（idx 为会话内轮次序号，越大越新）。引用时忠实于原文，不要凭印象补细节。`,
    };
  });

  const persistence = deps.chatThreadPersistence ?? null;
  if (!persistence) return;

  toolRegistry.register("memory.recall_history", async (input, context) => {
    const query = typeof input.query === "string" ? input.query.trim() : "";
    if (!query) {
      return { ok: false, error: "缺少 query 参数：请给出要回查的内容关键词或问题。" };
    }
    const kRaw = Number(input.k);
    const k = Number.isFinite(kRaw) && kRaw > 0 ? Math.min(20, Math.floor(kRaw)) : 6;

    // 连接权威 actorId 优先：旁聊 sessionId 是线程键（side:<账号>:<id>）不是身份
    const actorId = (context.actorId ?? context.userId ?? context.sessionId ?? "").trim();
    if (!actorId) {
      return { ok: false, error: "无法确定用户身份（无 userId/sessionId），拒绝跨会话检索。" };
    }

    // 同一权威源（scene=tool, scope=history）：概念扩展 + 门控 + 重排，
    // 返回的条目按相关度降序，避免原始词法分数把噪声排在前面。
    const result = await unifiedRecall({
      actorId,
      sessionId: context.sessionId,
      query,
      scene: "tool",
      scope: "history",
      limit: k,
      deps: { persistence },
    });
    const hits = result.hits.filter((h) => h.source === "history");
    if (hits.length === 0) {
      return {
        ok: true,
        hits: [],
        message: "历史会话中没有检索到相关原文。请如实告知用户查不到，不要凭印象编造细节。",
      };
    }

    return {
      ok: true,
      hits: hits.slice(0, k).map((h) => ({
        time: h.time ?? "",
        session: h.sessionKind ?? "其他",
        role: h.role ?? "用户",
        text: h.text,
      })),
      message:
        `已按相关度返回 ${hits.length} 段历史原文（带发生时间）。引用规则：` +
        `①忠实于原文与时间，这些是更早会话的内容，必须按时间说（如『你 X 天前提到』），` +
        `不得说成『刚才/刚刚』；` +
        `②时间以『约』开头的是该会话最后更新时间（非消息精确发生时刻），` +
        `叙述时只能用『之前/更早时候』等模糊表述，禁止当作精确时刻引用。`,
    };
  });
}
