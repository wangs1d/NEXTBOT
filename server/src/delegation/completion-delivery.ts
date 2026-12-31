/**
 * 子 Agent 委派结果交付（2026-12-29 根修）。
 *
 * 背景（线上事故「禾木民宿价格」）：主 Agent 调 flyai 时 `search_hotel` 是 inline 动作，
 * 而 manifest.latency.inlineMaxMs=3000ms < 真实调用 ~4.9s → 主轮拿到 accepted 回执
 * 说「已经交给专家去查了」，工单继续在后台跑完；但编排面终态只发内部事件 + 打日志
 * （agent-core 的 onCompleted 仅 console.info），没有任何「结果落对话线程 + 落 WAL +
 * WS/离线推给用户」的实现 → 阶段性回复之后永远没有下文。
 *
 * 本模块是这条缺口的唯一交付出口：主轮只拿到 accepted 回执的工单（job.resultPending
 * 且无 handoffTaskId），终态时把结果当作一条助手消息交付：
 *   1. 正文：优先从原始工具回执生成用户可读列表（酒店/机票等），否则用信封 digest；
 *   2. 卡片：与对话轮同一渲染决策链（applyDeterministicCards → tool-card-registry），
 *      出卡则随 done 帧的 pushedCards / 信封 card 块下发；
 *   3. 先落库（对话历史 WAL + 模型线程）再 WS 直投；离线走系统推送留底。
 */
import { buildDoneFrame } from "../agent/assistant-turn-publisher.js";
import type { HistoryLandingInput } from "../proactivity/history-landing.js";
import { buildRenderEnvelope } from "../render/protocol.js";
import { applyDeterministicCards } from "../services/deterministic-card-chain.js";
import { stripDisplayProtocol } from "../utils/stream-marker-guard.js";
import type { JobRecord } from "./job-store.js";

export type DelegationDeliveryDeps = {
  /** 按 actorId 投递一帧（WS 连接注册表的键是 actor，旁聊线程走 frame.threadId 路由）。 */
  send: (actorId: string, frame: string) => boolean | void;
  /** 对话历史落账（WAL + 可选模型线程）。 */
  land: (input: HistoryLandingInput) => string | void;
  /** 离线系统推送（在线已送达则跳过）。 */
  push?: (input: { actorId: string; text: string; ok?: boolean; onlineDelivered: boolean }) => void;
  reserveOrder?: (actorId: string) => number | undefined;
};

function scalarText(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return "";
}

function clipText(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
}

/** 飞猪发现类列表结果 → 用户可读清单（酒店/机票/门票/商品等）。 */
export function formatDiscoverResultMessage(
  result: Record<string, unknown>,
  params: Record<string, unknown>,
): string | null {
  if (result.ok === false) return null;
  const items = Array.isArray(result.items)
    ? result.items.filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
    : null;
  const sceneLabel = scalarText(result.sceneLabel);
  if (!items || items.length === 0 || !sceneLabel) return null;

  const from = scalarText(params.from);
  const to = scalarText(params.to) || scalarText(params.destination);
  const city = scalarText(params.city);
  const keyword = scalarText(params.keyword) || scalarText(params.hotelName);
  let place: string;
  if (from && to) place = `${from}→${to}的`;
  else {
    const label = [city, keyword && keyword !== city ? keyword : ""].filter(Boolean).join(" ");
    place = label ? `${label}的` : "";
  }
  const checkIn = scalarText(params.checkInDate);
  const checkOut = scalarText(params.checkOutDate);
  const dateText = checkIn && checkOut ? `（${checkIn} 入住，${checkOut} 退房）` : "";
  const count = typeof result.count === "number" && Number.isFinite(result.count) ? result.count : items.length;
  const note = scalarText(result.note);

  const lines: string[] = [];
  for (let i = 0; i < items.length && i < 8; i += 1) {
    const it = items[i]!;
    const name = clipText(scalarText(it.name) || scalarText(it.title), 48);
    if (!name) continue;
    const bits: string[] = [name];
    const price = typeof it.price === "number" && Number.isFinite(it.price) ? it.price : null;
    if (price != null) bits.push(price <= 0 ? "免费" : `¥${price} 起`);
    const rating = typeof it.rating === "number" && Number.isFinite(it.rating) ? it.rating : null;
    if (rating != null) bits.push(`${rating} 分`);
    const depart = scalarText(it.departTime);
    if (depart) bits.push(`${depart} 出发`);
    const code = scalarText(it.code);
    if (code) bits.push(code);
    lines.push(`${i + 1}. ${bits.join(" · ")}`);
  }
  if (lines.length === 0) return null;

  const head = `${place}${sceneLabel}查到 ${count} 条${dateText}${note ? `（${note}）` : ""}：`;
  const more = items.length > 8 ? `\n（共 ${count} 条，先列前 8 条）` : "";
  return `${head}\n${lines.join("\n")}${more}\n价格来自飞猪实时检索，以页面为准。`;
}

/** 组委派终态的用户可见正文。 */
export function composeDelegationResultText(job: JobRecord): string {
  const env = job.envelope;
  if (!env) return "";
  if (env.status === "failed") {
    const reason = clipText(scalarText(env.error?.message), 100);
    return reason ? `刚才帮你查的内容没拿到：${reason}` : "刚才帮你查的内容没拿到，稍后再让我试一次吧。";
  }
  const raw = job.uiReceipt?.result;
  if (raw && typeof raw === "object") {
    const list = formatDiscoverResultMessage(raw, (job.brief?.params ?? {}) as Record<string, unknown>);
    if (list) return list;
  }
  const digest = clipText(scalarText(env.digest), 800);
  if (digest) return digest;
  return env.status === "partial" ? "这件事先完成了一部分，可以再让我继续。" : "刚才的事处理完了。";
}

/**
 * 交付一条委派终态结果。仅用于「主轮只拿到 accepted 回执」的工单
 * （调用方应校验 job.resultPending && !job.handoffTaskId）。
 */
export function deliverDelegationResult(
  job: JobRecord,
  deps: DelegationDeliveryDeps,
): { delivered: boolean; messageId?: string; text?: string } {
  const env = job.envelope;
  if (!env) return { delivered: false };
  if (job.handoffTaskId) return { delivered: false }; // 已移交任务面，由 TaskHub 负责回灌
  if (env.status === "cancelled" || env.status === "needs_input" || env.status === "needs_confirm") {
    return { delivered: false };
  }
  const actorId = job.actorId?.trim();
  if (!actorId) return { delivered: false };

  const baseText = composeDelegationResultText(job);
  if (!baseText.trim()) return { delivered: false };

  // 卡片：只有原始工具回执在场才出卡（与对话轮同一条渲染决策链）
  let text = baseText;
  let cards: Array<Record<string, unknown>> = [];
  const receipt = job.uiReceipt;
  if (env.status !== "failed" && receipt && receipt.result && typeof receipt.result === "object") {
    try {
      const carded = applyDeterministicCards({
        actorId,
        text: baseText,
        registryResults: [{ toolName: receipt.tool, result: receipt.result }],
      });
      const cleaned = stripDisplayProtocol(carded.text).trim();
      if (cleaned) text = cleaned;
      cards = carded.cards;
    } catch (err) {
      console.log(`[Delegation] job=${job.jobId} 出卡失败（仅交付正文）: ${String(err)}`);
    }
  }
  text = stripDisplayProtocol(text).trim() || baseText;

  const messageId = `assistant-delegation-${job.jobId}`;
  const threadId = job.sessionId && job.sessionId !== actorId ? job.sessionId : undefined;
  const order = deps.reserveOrder?.(actorId);
  const ok = env.status === "completed" || env.status === "partial";

  const landing = deps.land({
    actorId,
    messageId,
    text,
    source: "delegation_result",
    kind: "delegation_result",
    ...(threadId ? { threadId } : {}),
    // 挂到产生它的那条用户消息上：删除/撤回该轮时结果一并清理
    ...(job.parentTurnId ? { turnId: job.parentTurnId } : {}),
    thread: true,
    ...(cards.length > 0 || typeof order === "number"
      ? {
          walExtra: {
            ...(cards.length > 0 ? { pushedCards: cards } : {}),
            ...(typeof order === "number" ? { order } : {}),
          },
        }
      : {}),
  });
  // 幂等账本命中：同一条结果已落过库（重试/重复终态），不重复推送
  if (landing === "skipped_duplicate") return { delivered: false, messageId, text };

  const envelope = buildRenderEnvelope({
    finalText: text,
    ...(cards.length > 0 ? { pushedCards: cards } : {}),
  });
  const frame = buildDoneFrame({
    sessionId: actorId,
    traceId: `delegation-${job.jobId}`,
    ...(threadId ? { threadId } : {}),
    envelope,
    messageId,
    ...(typeof order === "number" ? { order } : {}),
    extra: {
      toolCalls: [],
      source: "delegation_result",
      ...(cards.length > 0 ? { pushedCards: cards } : {}),
    },
  });
  let delivered = false;
  try {
    delivered = Boolean(deps.send(actorId, frame));
  } catch {
    delivered = false;
  }
  deps.push?.({ actorId, text, ok, onlineDelivered: delivered });
  return { delivered, messageId, text };
}
