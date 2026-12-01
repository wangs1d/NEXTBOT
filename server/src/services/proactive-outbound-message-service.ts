export type ProactiveOutboundChannel = "websocket" | "voice" | "phone_call" | "console";

import type { ArbitrationDecision, ProactiveProposal } from "../proactivity/pipeline-types.js";
import { readJson, writeJson } from "../proactivity/persist-file.js";
import { appendAssistantTranscript } from "./turn-wal-service.js";

/** 统一管道提交入口（ProactivePipeline.submitProposal 的薄包装类型） */
export type ProactivePipelineSubmitter = (p: ProactiveProposal) => ArbitrationDecision;

export type ProactiveOutboundMessage = {
  id: string;
  actorId: string;
  title: string;
  text: string;
  reason: string;
  channel: ProactiveOutboundChannel;
  createdAt: string;
  meta?: Record<string, unknown>;
};

export type ProactiveOutboundEligibility = {
  allowed: boolean;
  reason: string;
};

export type ProactiveOutboundMessageSender = (
  actorId: string,
  payload: Record<string, unknown>,
) => Promise<boolean> | boolean;

export type ProactiveOutboundMemoryWriter = (
  actorId: string,
  line: string,
  topicHint?: string,
) => Promise<void> | void;

type ThreadContextOptions = {
  category?: string;
  tags?: string[];
  lookbackMs?: number;
};

function formatRelativeTime(atIso: string, now = new Date()): string {
  const at = new Date(atIso);
  if (Number.isNaN(at.getTime())) return atIso;

  const diffMs = now.getTime() - at.getTime();
  if (diffMs < 0) return "just ahead";

  const minutes = Math.floor(diffMs / 60_000);
  const hours = Math.floor(diffMs / 3_600_000);
  const days = Math.floor(diffMs / 86_400_000);

  if (minutes <= 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days === 1) return "1d ago";
  if (days < 7) return `${days}d ago`;
  if (days < 30) return `${Math.floor(days / 7)}w ago`;
  return `${Math.floor(days / 30)}mo ago`;
}

function compactText(text: string, maxLength = 96): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) return normalized;
  return `${normalized.slice(0, maxLength - 1)}...`;
}

function normalizeReasonCategory(reason: string): string | null {
  const match = reason.match(/^anticipation:(.+)$/);
  return match?.[1] ?? null;
}

function extractMetaStringArray(meta: Record<string, unknown> | undefined, key: string): string[] {
  const value = meta?.[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

function areRelatedCategories(current: string | undefined, previous: string | undefined): boolean {
  if (!current || !previous) return false;
  if (current === previous) return true;

  const relatedGroups = [
    new Set(["warning", "follow_up", "planning"]),
    new Set(["care", "follow_up"]),
    new Set(["planning", "opportunity", "follow_up"]),
  ];

  return relatedGroups.some((group) => group.has(current) && group.has(previous));
}

export class ProactiveOutboundMessageService {
  private readonly history = new Map<string, ProactiveOutboundMessage[]>();

  constructor(
    private readonly sendToClient: ProactiveOutboundMessageSender | null,
    private readonly memoryWriter: ProactiveOutboundMemoryWriter | null = null,
    /**
     * 统一管道提交入口（收敛改造 2026-09-05）：注入后 send() 把消息组装为
     * ProactiveProposal 转投 ProactivePipeline——去重/仲裁/离线挂起/outcome 反馈
     * 全由管道承担（legacy 直发路径离线只 console.log，消息即丢）。
     * 未注入时保持原直发行为（向后兼容，测试/独立场景）。
     */
    private readonly pipelineSubmit?: ProactivePipelineSubmitter,
    /**
     * 主动消息历史落盘路径（2026-12-01）：此前 history 只在内存 Map 里，
     * 服务重启即清空，getRecent/countSince/getThreadContext 全部失忆。
     * 传入路径后构造时读盘恢复、每次 send 后落盘。
     */
    private readonly persistPath?: string,
  ) {
    if (!persistPath) return;
    const raw = readJson<Record<string, ProactiveOutboundMessage[]>>(persistPath, {});
    for (const [actorId, list] of Object.entries(raw)) {
      if (!Array.isArray(list)) continue;
      const clean = list.filter(
        (m): m is ProactiveOutboundMessage =>
          !!m &&
          typeof m === "object" &&
          typeof m.id === "string" &&
          typeof m.actorId === "string" &&
          typeof m.text === "string" &&
          typeof m.createdAt === "string",
      );
      if (clean.length > 0) this.history.set(actorId, clean.slice(-30));
    }
  }

  /** 主动消息历史落盘（低频写：一次 send 一次）。失败静默，内存态仍可用。 */
  private persistHistory(): void {
    if (!this.persistPath) return;
    try {
      writeJson(this.persistPath, Object.fromEntries(this.history));
    } catch {
      /* 磁盘不可写不影响投递主链路 */
    }
  }

  async send(message: Omit<ProactiveOutboundMessage, "id" | "createdAt" | "channel"> & {
    channel?: ProactiveOutboundChannel;
  }): Promise<boolean> {
    const payload: ProactiveOutboundMessage = {
      ...message,
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
      createdAt: new Date().toISOString(),
      channel: message.channel ?? "websocket",
    };

    const list = this.history.get(payload.actorId) ?? [];
    list.push(payload);
    if (list.length > 30) list.splice(0, list.length - 30);
    this.history.set(payload.actorId, list);
    this.persistHistory();

    let sent: boolean;
    if (this.pipelineSubmit) {
      const decision = this.pipelineSubmit(this.toProposal(payload));
      sent = decision.verdict === "delivered";
      if (!sent) {
        // merged=去重合并 / deferred=离线挂起择机发 —— 都不是丢消息，不打扰调用方
        console.log(
          `[ProactiveOutbound] 提案未即时投递（verdict=${decision.verdict}）: ${payload.title}`,
        );
      }
    } else {
      const envelope = {
        type: "agent.proactive_message",
        payload,
      };
      sent = await Promise.resolve(this.sendToClient?.(payload.actorId, envelope) ?? false);
      if (!sent) {
        console.log(`[ProactiveOutbound] ${payload.actorId}: ${payload.title} - ${payload.text}`);
      } else if (payload.channel === "websocket" && payload.text.trim()) {
        // legacy 直发路径（未注入统一管道）同样要进聊天记录权威源（2026-12-01）。
        // 管道模式下由投递出口统一留底，这里不会走到。
        void appendAssistantTranscript({
          actorId: payload.actorId,
          messageId: `proactive-outbound-${payload.id}`,
          text: payload.text,
        });
      }
    }
    await Promise.resolve(
      this.memoryWriter?.(
        payload.actorId,
        this.formatRelationshipHistoryLine(payload),
        this.resolveTopicHint(payload),
      ) ?? null,
    );
    return sent;
  }

  /**
   * 消息 → 统一管道提案：directText 直投（零 LLM）；urgency（0-10）映射重要性；
   * reason 类别映射 kind（命中频控器的已知冷却表）；dedupKey 含 reason+标题指纹
   * （同类话题短窗口内去重合并）。
   */
  private toProposal(m: ProactiveOutboundMessage): ProactiveProposal {
    const urgency = typeof m.meta?.urgency === "number" ? (m.meta.urgency as number) : null;
    const importance: ProactiveProposal["importance"] =
      urgency === null ? "medium" : urgency >= 8 ? "high" : urgency >= 5 ? "medium" : "low";
    const category = normalizeReasonCategory(m.reason);
    const kind =
      category === "care"
        ? "care"
        : category === "follow_up" || category === "planning"
          ? "followup"
          : "life_reminder";
    const createdAtMs = Date.parse(m.createdAt);
    return {
      proposalId: m.id,
      actorId: m.actorId,
      kind,
      tier: "social",
      importance,
      dedupKey: `outbound:${m.reason}:${m.actorId}:${compactText(m.title, 40)}`,
      title: m.title,
      summary: compactText(m.text, 200),
      evidence: [
        `reason=${m.reason}`,
        `channel=${m.channel}`,
        ...(urgency !== null ? [`urgency=${urgency.toFixed(1)}`] : []),
      ],
      directText: m.text,
      createdAt: Number.isFinite(createdAtMs) ? createdAtMs : Date.now(),
      source: "legacy-runtime",
    };
  }

  getRecent(actorId: string, limit = 5): ProactiveOutboundMessage[] {
    return [...(this.history.get(actorId) ?? [])].slice(-limit);
  }

  countSince(actorId: string, windowMs: number): number {
    const now = Date.now();
    return (this.history.get(actorId) ?? []).filter((item) => {
      const createdAt = Date.parse(item.createdAt);
      return Number.isFinite(createdAt) && now - createdAt <= windowMs;
    }).length;
  }

  // 质量驱动：移除硬性配额限制，仅记录推送频率供其他模块参考。
  // 真实有价值的信号（高 urgency / warning 类）不会被任何硬性限额拦截。
  assessFatigue(actorId: string, windowMs = 60 * 60_000): ProactiveOutboundEligibility {
    const now = Date.now();
    const recent = (this.history.get(actorId) ?? []).filter((item) => {
      return now - Date.parse(item.createdAt) <= windowMs;
    });
    return {
      allowed: true,
      reason: recent.length >= 8 ? "high_activity_logged" : recent.length >= 3 ? "moderate_activity" : "clear",
    };
  }

  getThreadContext(actorId: string, reason: string, options?: ThreadContextOptions): string | null {
    const now = Date.now();
    const lookbackMs = options?.lookbackMs ?? 36 * 60 * 60_000;
    const targetCategory = options?.category ?? normalizeReasonCategory(reason);
    const targetTags = new Set(options?.tags ?? []);
    const history = [...(this.history.get(actorId) ?? [])].reverse();

    const exact = history.find((item) => item.reason === reason);
    if (exact) {
      return `Previous proactive note (${formatRelativeTime(exact.createdAt)} at ${exact.createdAt}): ${compactText(exact.text)}`;
    }

    const related = history.find((item) => {
      const createdAtMs = Date.parse(item.createdAt);
      if (!Number.isFinite(createdAtMs) || now - createdAtMs > lookbackMs) return false;
      if (!item.reason.startsWith("anticipation:")) return false;

      const previousCategory =
        typeof item.meta?.category === "string"
          ? item.meta.category
          : normalizeReasonCategory(item.reason);
      const previousTags = extractMetaStringArray(item.meta, "tags");
      const sharedTag = previousTags.some((tag) => targetTags.has(tag));

      return areRelatedCategories(targetCategory ?? undefined, previousCategory ?? undefined) || sharedTag;
    });

    if (!related) return null;
    const previousCategory =
      typeof related.meta?.category === "string"
        ? related.meta.category
        : normalizeReasonCategory(related.reason);
    return `Related proactive thread from ${previousCategory ?? "recent context"} (${formatRelativeTime(related.createdAt)} at ${related.createdAt}): ${compactText(related.text)}`;
  }

  private formatRelationshipHistoryLine(message: ProactiveOutboundMessage): string {
    const threadLabel = message.reason.startsWith("anticipation:")
      ? message.reason.slice("anticipation:".length)
      : message.reason;
    const text = compactText(message.text, 180);
    const title = compactText(message.title, 72);
    return `主动消息线程 ${threadLabel} | ${title}: ${text}`;
  }

  private resolveTopicHint(message: ProactiveOutboundMessage): string {
    if (message.reason.startsWith("anticipation:")) {
      const category = message.reason.slice("anticipation:".length);
      if (category === "care") return "relationship";
      if (category === "follow_up" || category === "planning") return "social";
      if (category === "warning") return "security";
      if (category === "opportunity") return "info";
    }
    return "social";
  }
}
