// 离线事件统一降级（2026-11-26）：WS 不在线（或手机端不在线）时，把需要后台
// 到达的事件镜像到厂商 push 的 data-only 通道，而不是只有提醒/attention 有兜底。
//
// 白名单两条收录路径（2026-12-07 定稿）：
//  - 静态目录：协议既有类型登记在 offline-push-catalog.ts，由 mapEvent 各分支
//    映射（聊天收口/晚报/卡片/看板）；新增协议级类型=去目录加登记。
//  - 自声明（自动收录）：新工具/新内容类型的 WS 帧在 payload 携带 offlinePush
//    策略元数据即自动镜像，无需改任何白名单（见 mapInlineEvent）。
// 边界：
//  - 心跳、遥测、桌面专属控制帧一律不推（两者都不命中即丢弃），避免厂商通道被
//    噪音打爆。
//  - 在线手机端不镜像（mobileDelivered=true）：WS 已经送达，再推就是双份打扰。
//  - 同一个稳定键 10 分钟内只推一次：重发 / 多端 fan-out / 重连补投不会重复弹。
//  - 卡片与看板是状态同步（silent:true）：只写穿、不弹系统通知。
import { createHash } from "node:crypto";

import { ServerEventType } from "@nextbot/agent-protocol";

import type { PushAttemptResult, PushInput } from "./mobile-push-service.js";
import { stripDisplayProtocol } from "../utils/stream-marker-guard.js";

export type OfflineMirrorContext = {
  actorId: string;
  data: string;
  /** 手机端是否已经有在线连接收到这一帧 */
  mobileDelivered: boolean;
};

export type OfflineEventPusherDeps = {
  push: (input: PushInput) => Promise<PushAttemptResult>;
  hasChannel: (actorId: string) => boolean;
  now?: () => number;
};

const DEDUPE_TTL_MS = 10 * 60_000;

type MappedEvent = {
  title: string;
  body: string;
  importance: string;
  kind: string;
  deliveryId: string;
  stableKey: string;
  silent: boolean;
};

/**
 * 自声明推送策略（2026-12-07 自动收录机制）：新内容类型的 WS 帧在 payload 里
 * 携带 offlinePush 元数据即可自动获得离线触达，无需改白名单——
 *   payload.offlinePush = { surface: "banner" | "silent", importance?, dedupeKey? }
 * 约束（防滥用）：
 *  - surface 只认 banner/silent，非法值整帧拒绝（宁可漏不滥发）；
 *  - importance 只认 low/medium/high/critical，非法值回落 medium；
 *  - 带 proactive 的帧不收（主动消息必达由管道负责，镜像再推就是双份）。
 * 静态目录（offline-push-catalog.ts）仍负责协议既有类型；自声明用于新工具。
 */
type InlinePushPolicy = {
  surface?: string;
  importance?: string;
  dedupeKey?: string;
};

const INLINE_SURFACES = new Set(["banner", "silent"]);
const INLINE_IMPORTANCES = new Set(["low", "medium", "high", "critical"]);

function mapInlineEvent(
  type: string,
  payload: Record<string, unknown>,
): MappedEvent | null {
  const raw = payload.offlinePush;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const policy = raw as InlinePushPolicy;
  // 带 proactive 的帧由管道必达，镜像层拒绝（防双份系统通知）
  if (
    payload.proactive &&
    typeof payload.proactive === "object" &&
    Object.keys(payload.proactive as Record<string, unknown>).length > 0
  ) {
    return null;
  }
  if (!policy.surface || !INLINE_SURFACES.has(policy.surface)) return null;
  const importance =
    policy.importance && INLINE_IMPORTANCES.has(policy.importance)
      ? policy.importance
      : "medium";
  const title = (payload.title ?? "").toString().trim() || "NEXTBOT";
  const body = summaryOf(
    (payload.text ?? payload.finalText ?? payload.body ?? payload.summary) as unknown,
    "有新的内容更新",
  );
  const dedupeKey =
    policy.dedupeKey?.toString().trim() ||
    shortHash(`${type}|${JSON.stringify(payload)}`);
  return {
    title,
    body,
    importance,
    kind: `inline:${type}`,
    deliveryId: `inline-${dedupeKey}`,
    stableKey: `inline-${dedupeKey}`,
    silent: policy.surface === "silent",
  };
}

function shortHash(raw: string): string {
  return createHash("sha1").update(raw).digest("hex").slice(0, 20);
}

function summaryOf(value: unknown, fallback: string): string {
  if (typeof value !== "string") return fallback;
  const text = stripDisplayProtocol(value).replace(/\s+/g, " ").trim();
  if (!text) return fallback;
  return text.slice(0, 160);
}

function mapEvent(type: string, payload: Record<string, unknown>): MappedEvent | null {
  if (type === ServerEventType.ChatAssistantDone) {
    // 主动消息的离线必达由 proactive-pipeline / attention 自己负责（带动作意图、
    // 重试与 dedupKey）。这里再镜像一次会产生第二条系统通知和第二个气泡。
    if (
      typeof payload.proactive === "object" &&
      payload.proactive !== null &&
      Object.keys(payload.proactive as Record<string, unknown>).length > 0
    ) {
      return null;
    }
    const proactive = (payload.proactive ?? {}) as Record<string, unknown>;
    const deliveryId =
      (proactive.deliveryId ?? payload.deliveryId ?? payload.traceId ?? payload.messageId ?? "")
        .toString()
        .trim();
    const messageId = (payload.messageId ?? payload.traceId ?? "").toString().trim();
    if (!deliveryId && !messageId) return null;
    return {
      title: (proactive.title ?? "").toString().trim() || "NEXTBOT",
      body: summaryOf(payload.finalText, "你有一条新回复"),
      importance: (proactive.importance ?? "high").toString(),
      kind: (proactive.kind ?? "chat").toString(),
      deliveryId: deliveryId || messageId,
      stableKey: deliveryId || `chat-${messageId}`,
      silent: false,
    };
  }
  if (type === ServerEventType.EveningDigest) {
    const digest =
      payload.digest && typeof payload.digest === "object" && !Array.isArray(payload.digest)
        ? (payload.digest as Record<string, unknown>)
        : {};
    const date = typeof digest.date === "string" ? digest.date.trim() : "";
    const stableKey =
      (payload.messageId ?? "").toString().trim() ||
      (date ? `evening-digest-${date}` : `evening-digest-${shortHash(JSON.stringify(payload))}`);
    return {
      title: "明日速览",
      body: summaryOf(payload.narrationText ?? digest.narrationText, "你的明日预览已更新"),
      importance: "medium",
      kind: "evening_digest",
      deliveryId: stableKey,
      stableKey,
      silent: false,
    };
  }
  if (type === ServerEventType.AgentVoiceMessage) {
    const messageId = (payload.messageId ?? "").toString().trim();
    const text = summaryOf(payload.transcript ?? payload.text, "");
    const deliveryId = messageId ? `voice-${messageId}` : `voice-${shortHash(JSON.stringify(payload))}`;
    return {
      title: "语音消息",
      body: text || "给你发了一条语音消息",
      importance: "medium",
      // 语音条属于即时聊天内容 → 华为 IM 分类（与正常消息同一权益）
      kind: "message",
      deliveryId,
      stableKey: deliveryId,
      silent: false,
    };
  }
  if (type === ServerEventType.AgentVoiceAlarm || type === "agent.proactive_voice") {
    const text = summaryOf(payload.text, "");
    if (!text) return null;
    const messageId = (payload.messageId ?? payload.deliveryId ?? "").toString().trim();
    const deliveryId = messageId
      ? `voice-${type}-${messageId}`
      : `voice-${type}-${shortHash(JSON.stringify(payload))}`;
    return {
      title: (payload.title ?? "").toString().trim() || (type === "agent.proactive_voice" ? "语音消息" : "语音提醒"),
      body: text,
      importance: (payload.priority ?? "").toString() === "urgent" ? "high" : "medium",
      kind: "message",
      deliveryId,
      stableKey: deliveryId,
      silent: false,
    };
  }
  if (type === "agent.shopping_auto_ready") {
    const messageId = (payload.messageId ?? "").toString().trim();
    const deliveryId = messageId
      ? `shopping-${messageId}`
      : `shopping-${shortHash(JSON.stringify(payload))}`;
    return {
      title: (payload.title ?? "").toString().trim() || "比价好了",
      body: summaryOf(payload.text, "比价结果已经出来了"),
      importance: "medium",
      kind: "message",
      deliveryId,
      stableKey: deliveryId,
      silent: false,
    };
  }
  if (type === ServerEventType.InboxMessage) {
    const messageId = (payload.messageId ?? "").toString().trim();
    if (!messageId) return null;
    const deliveryId = `inbox-${messageId}`;
    return {
      title: (payload.title ?? "").toString().trim() || "新消息",
      body: summaryOf(payload.body, ""),
      importance: (payload.importance ?? "normal").toString(),
      kind: "message",
      deliveryId,
      stableKey: deliveryId,
      silent: false,
    };
  }
  if (type === ServerEventType.WeatherBrief) {
    const body = summaryOf(payload.message, "");
    if (!body) return null;
    const taskId = (payload.taskId ?? "").toString().trim() || shortHash(JSON.stringify(payload));
    const deliveryId = `weather-${taskId}`;
    return {
      title: "天气简报",
      body,
      importance: "medium",
      // 工作事项提醒（华为 WORK）：天气是日程安排的一部分
      kind: "weather_brief",
      deliveryId,
      stableKey: deliveryId,
      silent: false,
    };
  }
  if (type === ServerEventType.CardUpdate) {
    const messageId = (payload.messageId ?? "").toString().trim();
    if (!messageId) return null;
    const cardKey = shortHash(`${messageId}|${JSON.stringify(payload.card ?? {})}`);
    return {
      title: "NEXTBOT",
      body: "一张卡片已更新",
      importance: "low",
      kind: "chat",
      deliveryId: `card-${cardKey}`,
      stableKey: `card-${cardKey}`,
      silent: true,
    };
  }
  if (type === "agent.today_board") {
    const title = (payload.title ?? "").toString().trim() || "今日状态";
    const text = (payload.text ?? "").toString().trim();
    const updatedAt = (payload.updatedAt ?? "").toString();
    return {
      title,
      body: text || "管家在",
      importance: "low",
      kind: "reminder",
      deliveryId: `board-${shortHash(`${title}|${text}|${updatedAt}`)}`,
      stableKey: `board-${shortHash(`${title}|${text}|${updatedAt}`)}`,
      silent: true,
    };
  }
  // 目录未登记的类型：尝试自声明策略（offlinePush 元数据），都没有才拒绝
  return mapInlineEvent(type, payload);
}

/**
 * 建一个「WS 离线 → push 镜像」回调，直接挂到 WsConnectionRegistry.onOfflineEvent。
 * 返回值是给测试/诊断用的 handle，不改变 registry 的投递返回值。
 */
export function createOfflineEventPusher(deps: OfflineEventPusherDeps) {
  const now = deps.now ?? Date.now;
  const recentlyPushed = new Map<string, number>();

  function alreadyPushed(key: string): boolean {
    const at = recentlyPushed.get(key);
    if (at === undefined || now() - at > DEDUPE_TTL_MS) return false;
    return true;
  }

  function remember(key: string): void {
    for (const [k, at] of recentlyPushed) {
      if (now() - at > DEDUPE_TTL_MS) recentlyPushed.delete(k);
    }
    recentlyPushed.set(key, now());
  }

  return {
    handle(ctx: OfflineMirrorContext): void {
      if (ctx.mobileDelivered) return;
      let frame: unknown;
      try {
        frame = JSON.parse(ctx.data);
      } catch {
        return;
      }
      if (!frame || typeof frame !== "object") return;
      const { type, payload } = frame as Record<string, unknown>;
      // 白名单（目录登记）之外不再直接拒绝：mapEvent 内部会尝试自声明
      // offlinePush 策略（新工具自动收录路径），两者都不是才丢弃
      if (typeof type !== "string") return;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
      // 无推送通道（token 被清/注册失败/厂商未配置）时直接丢弃：这条留痕是
      // 「服务端生成了但用户没收到」的唯一证据——此前静默返回，2026-12-01
      // 晚间速览没送达完全无迹可循。
      if (!deps.hasChannel(ctx.actorId)) {
        console.log(`[OfflinePush] 无推送通道，跳过 type=${type} actor=${ctx.actorId}`);
        return;
      }
      const mapped = mapEvent(type, payload as Record<string, unknown>);
      if (!mapped || alreadyPushed(mapped.stableKey)) return;
      remember(mapped.stableKey);
      void deps
        .push({
          actorId: ctx.actorId,
          ...mapped,
          event: type,
          wire: ctx.data,
        })
        .then((result) => {
          if (result.ok) {
            // 晚间速览一天只发一次，成功留痕便于核对「到底推没推」
            if (type === ServerEventType.EveningDigest) {
              console.log(
                `[OfflinePush] 已推送 type=${type} actor=${ctx.actorId} provider=${result.provider}`,
              );
            }
            return;
          }
          console.log(
            `[OfflinePush] 推送失败 type=${type} actor=${ctx.actorId} provider=${result.provider} reason=${result.reason ?? ""}`,
          );
        })
        .catch((err) => {
          /* push 失败保持静默不影响主链路，但必须留痕：WAL / 看板 refresh 仍是兜底 */
          console.log(`[OfflinePush] 推送异常 type=${type} actor=${ctx.actorId}: ${err}`);
        });
    },
  };
}
