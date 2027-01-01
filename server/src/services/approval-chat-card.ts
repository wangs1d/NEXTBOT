/**
 * 审批确认卡（cardType = approval_card）——2027-01-01 用户定调（Muse/豆包式）。
 *
 * 需要拍板的事（出口策略的花钱/不可逆动作、子 Agent 副作用确认、任务审批）
 * 不再依赖「收件箱面板拉取」：确认卡**直接进对话流**——
 *   1. 挂起创建时经 pushApprovalCardToThread 落 WAL + 模型线程 + WS 直投；
 *      离线走系统推送，回 App 历史回填照常看到这张卡（拍板不丢）。
 *   2. 卡上「批准 / 拒绝」走 card.action 确定性通道（approval.resolve）：
 *      零模型轮次、不产生用户消息，服务端解析后同一 builder 原地换卡。
 *   3. 历史/换端回放与当轮渲染同一份 JSON（与 idea-card.ts 同款设计）。
 *
 * 正文（finalText）即 summary：离线推送 title/body、老客户端回退、通知摘要
 * 都靠它；手机端渲染层认出 cardType=approval_card 时气泡正文收起，只画卡
 * （避免同一句话气泡 + 卡片出现两遍）。
 */
import { buildDoneFrame } from "../agent/assistant-turn-publisher.js";
import type { HistoryLandingInput } from "../proactivity/history-landing.js";
import { buildRenderEnvelope } from "../render/protocol.js";

/** 审批来源（与 ApprovalInboxService.ApprovalSource 对齐） */
export type ApprovalCardSource = "proactivity" | "task" | "delegation" | "egress";

/** 卡状态：pending=等拍板；approved/declined=已拍板（无按钮，footer 说明结果） */
export type ApprovalCardState = "pending" | "approved" | "declined";

export type ApprovalCardInput = {
  source: ApprovalCardSource;
  /** 来源内的挂起 id（approvalId / jobId / taskId / confirmId） */
  id: string;
  /** 卡标题（如「需要确认：购买 xx」） */
  title: string;
  /** 摘要（用户可读的一段话，正文与离线推送共用） */
  summary: string;
  /** 是否涉及花钱（true 时卡面显示「涉及资金」徽标） */
  spend?: boolean;
  /** 风险标签（涉及资金 / 不可逆动作 / 写操作） */
  risk?: string;
  /** 过期时间 ms（0/缺省=无期限） */
  expiresAt?: number | null;
};

export const APPROVAL_CARD_ACTION_RESOLVE = "approval.resolve";

/** 出口风险 → 中文标签（与 approval-inbox-service 内部 riskLabel 同口径） */
export function approvalRiskLabel(risk: string): string {
  switch (risk) {
    case "money":
      return "涉及资金";
    case "irreversible":
      return "不可逆动作";
    case "read_only":
      return "只读";
    default:
      return "写操作";
  }
}

/** 源 → 中文来源名（卡面来源行） */
function sourceLabel(source: ApprovalCardSource): string {
  switch (source) {
    case "egress":
      return "执行确认";
    case "delegation":
      return "专家确认";
    case "task":
      return "任务审批";
    default:
      return "行动确认";
  }
}

/**
 * 审批卡构造器。pending 态带「批准执行 / 拒绝」两个按钮；resolved 态去按钮、
 * footer 说明结果。action payload 里带全卡面字段——card.action 原地换卡时
 * 服务端不查库也能重建同一张卡（与 idea.delegate 携带 text 同理）。
 */
export function buildApprovalCard(
  input: ApprovalCardInput,
  opts: { state?: ApprovalCardState; footer?: string } = {},
): Record<string, unknown> {
  const state = opts.state ?? "pending";
  const resolved = state !== "pending";
  const lines: Array<Record<string, unknown>> = [];
  if (input.spend) {
    lines.push({ kind: "badge", text: input.risk || "涉及资金" });
  }
  if (input.expiresAt && input.expiresAt > 0) {
    const left = input.expiresAt - Date.now();
    if (left > 0) {
      const mins = Math.max(1, Math.round(left / 60_000));
      lines.push({ kind: "note", text: mins >= 60 ? `${Math.round(mins / 60)} 小时内有效` : `${mins} 分钟内有效` });
    }
  }
  return {
    cardId: `approval-${input.source}-${input.id}`,
    cardType: "approval_card",
    // 通用卡回退展示（不认识专用 widget 的老客户端至少能把事项读出来）
    title: input.title,
    items: lines,
    footer: resolved ? (opts.footer ?? (state === "approved" ? "已批准" : "已拒绝")) : "",
    ...(resolved
      ? {}
      : {
          actions: [
            {
              id: "approval_approve",
              label: "批准执行",
              variant: "primary",
              payload: {
                cardAction: APPROVAL_CARD_ACTION_RESOLVE,
                source: input.source,
                id: input.id,
                decision: "approve",
                title: input.title,
                summary: input.summary,
                spend: input.spend === true,
                risk: input.risk ?? "",
                expiresAt: input.expiresAt ?? null,
              },
            },
            {
              id: "approval_decline",
              label: "拒绝",
              variant: "ghost",
              payload: {
                cardAction: APPROVAL_CARD_ACTION_RESOLVE,
                source: input.source,
                id: input.id,
                decision: "decline",
                title: input.title,
                summary: input.summary,
                spend: input.spend === true,
                risk: input.risk ?? "",
                expiresAt: input.expiresAt ?? null,
              },
            },
          ],
        }),
    extra: {
      approval: {
        source: input.source,
        id: input.id,
        title: input.title,
        summary: input.summary,
        spend: input.spend === true,
        risk: input.risk ?? "",
        expiresAt: input.expiresAt ?? null,
        state,
        sourceLabel: sourceLabel(input.source),
      },
    },
  };
}

/** 推进依赖（与 completion-delivery.DelegationDeliveryDeps 同形，装配层注入） */
export type ApprovalCardDeliveryDeps = {
  /** 按 actorId 投递一帧（WS 连接注册表）。 */
  send: (actorId: string, frame: string) => boolean | void;
  /** 对话历史落账（WAL + 可选模型线程）。 */
  land: (input: HistoryLandingInput) => string | void;
  /** 离线系统推送（在线已送达则跳过）。 */
  push?: (input: { actorId: string; text: string; ok?: boolean; onlineDelivered: boolean }) => void;
  reserveOrder?: (actorId: string) => number | undefined;
};

/**
 * 把一张审批卡推进对话流：先落库（WAL + 线程，重连/换端回放不丢）再 WS 直投，
 * 离线走系统推送。幂等由 land 的去重账本兜底（同 messageId 不重落）。
 */
export function pushApprovalCardToThread(
  actorId: string,
  input: ApprovalCardInput,
  deps: ApprovalCardDeliveryDeps,
  threadId?: string,
): { delivered: boolean; messageId: string } {
  const card = buildApprovalCard(input);
  const text = input.summary.trim() || input.title;
  const messageId = `assistant-approval-${input.source}-${input.id}`;
  const order = deps.reserveOrder?.(actorId);
  deps.land({
    actorId,
    messageId,
    text,
    source: "approval_card",
    kind: "approval_card",
    ...(threadId && threadId !== actorId ? { threadId } : {}),
    thread: true,
    ...(typeof order === "number" ? { walExtra: { pushedCards: [card], order } } : { walExtra: { pushedCards: [card] } }),
  });
  // WS 帧：与对话回复同一事件契约（done + pushedCards），客户端按卡渲染
  const envelope = buildRenderEnvelope({ finalText: text, pushedCards: [card] });
  const frame = buildDoneFrame({
    sessionId: actorId,
    traceId: `approval-${input.source}-${input.id}`,
    ...(threadId && threadId !== actorId ? { threadId } : {}),
    envelope,
    messageId,
    ...(typeof order === "number" ? { order } : {}),
    extra: {
      toolCalls: [],
      source: "approval_card",
      pushedCards: [card],
    },
    proactive: {
      deliveryId: `approval_${input.source}_${input.id}`,
      title: input.title,
      kind: "approval_card",
      source: "approval_card",
      importance: "high",
      why: "需要你拍板后才能继续",
    },
  });
  let delivered = false;
  try {
    delivered = Boolean(deps.send(actorId, frame));
  } catch {
    delivered = false;
  }
  deps.push?.({ actorId, text: `${input.title}：${text}`, ok: true, onlineDelivered: delivered });
  return { delivered, messageId };
}
