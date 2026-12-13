import type { FastifyInstance } from "fastify";

import type { AipService } from "../aip/aip-service.js";
import {
  ClientEventType,
  ServerEventType,
  type EventEnvelope,
  type WalletAction,
} from "../protocol.js";
import { parseClientClock, parseClientLocation, parseGeofenceSyncReport } from "../types/client-location.js";
import type { RuntimeFacade } from "../runtime/runtime-facade.js";
import type { AuditService } from "../services/audit-service.js";
import type { SessionService } from "../services/session-service.js";
import type { RealFundsWalletService } from "../services/real-funds-wallet-service.js";
import type { AgentPairingService } from "../services/agent-pairing-service.js";
import type { WsConnectionRegistry } from "../services/ws-connection-registry.js";
import { notifySessionInit } from "../services/client-update-pusher.js";
import { normalizeDeviceClass } from "../services/ws-connection-registry.js";
import { declareClientCapabilities } from "../services/client-capability-registry.js";
import { clusterEnabled, isOwner, routeActor } from "../services/cluster-router.js";
import type { VirtualPhoneService } from "../services/virtual-phone-service.js";
import type { UserPersonalizationService } from "../services/user-personalization/user-personalization-service.js";
import { createExternalChatProviderFromEnv } from "../external-model/resolve-provider.js";
import type { ActorModelBindingStore } from "../external-model/actor-model-bindings.js";
import { validateModelBinding } from "../external-model/model-binding-validator.js";
import {
  bindingFingerprint,
  bindingRejectionCache,
} from "../external-model/binding-attempt-cache.js";
import { resolvePrimaryChatSessionId } from "../agent/master-chat-session.js";
import { getAgentRuntimeConfig } from "../agent/agent-runtime-config.js";
import { setVoiceMode } from "../proactivity/voice-mode-state.js";
import {
  handleAgentEmbodimentInteractEvent,
} from "./handlers/agent-embodiment-interact.js";
import {
  handlePetReactionEvent,
  type PetReactionChatLike,
} from "./handlers/pet-reaction.js";
import {
  abortActiveTurn,
  handleChatAgentProcessingUiEvent,
  handleChatUserMessageEvent,
  messageBatchProcessor,
} from "./handlers/chat-user-message.js";
import { handleCardActionEvent } from "./handlers/card-action.js";
import {
  isGuestActorId,
  isStructuredSessionId,
  looksLikeAccountId,
  resolveSessionIdentity,
} from "./session-identity.js";
import type { PhoneBridgeCoordinator, PhoneBridgeResult } from "../services/phone-bridge-coordinator.js";
import type { PhoneCallCoordinator } from "../services/phone-call-coordinator.js";
import type {
  SharedBrowserCoordinator,
  SharedBrowserResult,
} from "../services/shared-browser-coordinator.js";
import type { MessageHubPlatform, MessageHubService } from "../services/message-hub-service.js";
import type { LocationCoordinator } from "../services/location-coordinator.js";
import type { LocationIngestPipeline } from "../services/location-ingest-pipeline.js";
import {
  AgentWorldClientEventType,
  AgentWorldServerEventType,
  UNIFIED_LAYER_MANIFEST,
  UNIFIED_PROTOCOL_VERSION,
  UnifiedClientEventType,
  UnifiedServerEventType,
  allowWorldHttpMutations,
  canViewWorldPartition,
  resolveUnifiedMemoryActorId,
  type SocialFeedService,
  type WorldPartitionWsRegistry,
  type WorldService,
  worldPartitionAttachSchema,
  worldPartitionDetachSchema,
  worldSocialCommentPayloadSchema,
  worldSocialLikePayloadSchema,
  worldSocialPostDeletePayloadSchema,
  worldSocialPostPayloadSchema,
  worldSocialReportPayloadSchema,
  unifiedCapabilitiesClientSchema,
  unifiedGovernanceProbeSchema,
  unifiedHumanDirectiveSchema,
  unifiedMemoryGetSchema,
  unifiedMemoryPatchSchema,
  unifiedQuotaAdjustSchema,
} from "@nextbot/agent-world";
import { isAgentWorldSocialEnabled, isAccessAuthRequired, trustsPayloadAccountIdentity } from "../config/env.js";
import { UnifiedErrorCode } from "../protocol-unified-errors.js";
import type { AgentMemorySyncService } from "../services/agent-memory-sync-service.js";
import { clearAllMemoryForActor } from "../services/memory-clear-service.js";
import { getMemoryConsolidationService } from "../services/memory-consolidation-service.js";
import type { ComputeQuotaService } from "../services/compute-quota-service.js";
import type { UnifiedIdempotencyService } from "../services/unified-idempotency-service.js";
import { aipDispatchWsSchema, walletRequestSchema } from "../schemas/api.js";
import {
  handleDeviceWsClose,
  handleDeviceWsEvent,
  isDeviceEvent,
  type DeviceWsHandlerDeps,
} from "../device-bus/ws-device-handler.js";
import type { DeviceRegistry } from "../device-bus/device-registry.js";
import type { DevicePairingService } from "../services/device-pairing-service.js";
import { AccessAuthService } from "../services/access-auth-service.js";
import type { EveningDigestScheduler } from "../services/evening-digest-scheduler.js";
import { getTaskPlanStore, taskPlanKey } from "../agent/task-plan-store.js";

type SocketWithHeartbeat = {
  send(data: string): void;
  close(code?: number, data?: string): void;
  ping?(data?: Buffer, mask?: boolean, cb?: (err?: Error) => void): void;
  on(event: string, listener: (...args: any[]) => void): void;
  readyState?: number;
  isAlive?: boolean;
};

const WS_READY_STATE_OPEN = 1;
const WS_HEARTBEAT_INTERVAL_MS = 25_000;
/**
 * 心跳宽限：25s 一轮，宽限放到略大于一轮 —— 允许**连续两轮**没收到 pong
 * 才判死（≈75s），而不是错一轮就断。
 *
 * 2026-11-14：手机端在弱网/系统短暂冻结时，单轮 pong 迟到很常见；旧值
 * 10s 会在下一次 tick 立刻 close(1001)，服务端日志显示确实偶发误杀
 * （heartbeat timeout 的 actor 全是移动端 IP）。放宽后仍能识别真死链
 * （真死链 pong 永远不回），同时避免移动端抖动被直接掐断。
 */
const WS_HEARTBEAT_GRACE_MS = 26_000;

function safeSocketSend(socket: SocketWithHeartbeat, data: string): boolean {
  const open = socket.readyState === undefined || socket.readyState === WS_READY_STATE_OPEN;
  if (!open) return false;
  try {
    socket.send(data);
    return true;
  } catch {
    try {
      socket.close(1011, "send_failed");
    } catch {
      // Ignore close failures on broken sockets.
    }
    return false;
  }
}

/**
 * 从Fastify请求中获取客户端IP地址
 */
function getClientIp(request: any): string | undefined {
  // 首先检查x-forwarded-for头（代理服务器设置）
  const forwardedFor = request.headers?.["x-forwarded-for"];
  if (forwardedFor) {
    // x-forwarded-for可能包含多个IP，取第一个
    const ips = forwardedFor.split(",");
    return ips[0]?.trim();
  }
  
  // 检查x-real-ip头
  const realIp = request.headers?.["x-real-ip"];
  if (realIp) {
    return realIp.trim();
  }
  
  // 最后使用socket.remoteAddress
  return request.socket?.remoteAddress;
}

function parsePhoneDeviceInfo(payload: Record<string, unknown>): Record<string, unknown> {
  const deviceInfo: Record<string, unknown> = {};
  const keys = [
    "model",
    "manufacturer",
    "brand",
    "androidVersion",
    "sdkInt",
    "isHuawei",
    "isHarmonyOS",
    "systemVersion",
    "batteryLevel",
    // 通知使用权授权状态（注册时客户端上报）：capture_status 工具读它决定
    // 是否引导 LLM 发 permission_request 授权卡
    "notificationListenerEnabled",
    "smsReadGranted",
    "callLogReadGranted",
    "exactAlarmGranted",
  ];
  for (const key of keys) {
    if (payload[key] !== undefined) {
      deviceInfo[key] = payload[key];
    }
  }
  return deviceInfo;
}

export type WsRouteDeps = {
  sessionService: SessionService;
  realFundsWallet: RealFundsWalletService;
  worldService: WorldService;
  auditService: AuditService;
  wsConnectionRegistry: WsConnectionRegistry;
  agentPairingService: AgentPairingService;
  aipService: AipService;
  worldPartitionWsRegistry: WorldPartitionWsRegistry;
  runtime: RuntimeFacade;
  socialFeedService: SocialFeedService;
  /** 图像资产服务（用户聊天照片落盘 + 助手图共用），供 chat.user_message 持久化 visionFrames */
  imageGenerationService?: import("../services/image-generation-service.js").ImageGenerationService | null;
  computeQuotaService: ComputeQuotaService;
  agentMemorySyncService: AgentMemorySyncService;
  unifiedIdempotencyService: UnifiedIdempotencyService;
  phoneBridgeCoordinator: PhoneBridgeCoordinator;
  /** 共用浏览器桥：用户与 Agent 共用客户端内嵌浏览器的动作转发通道 */
  sharedBrowserCoordinator: SharedBrowserCoordinator;
  /**
   * CDP over WS 隧道（2026-11-22）：云端部署时把 Playwright 的 CDP 流量转发到
   * 客户端本机 WebView2 调试端口；null=未装配（只支持同机部署）。
   */
  cdpTunnelHub?: import("../services/shared-browser/cdp-tunnel.js").CdpTunnelHub | null;
  /** 消息聚合中心：手机桥接 phone.msg.report 批量落库用；null=未装配 */
  messageHubService?: MessageHubService | null;
  /**
   * 手机本地数据源变化（phone.data.changed）：短信库 ContentObserver 触发，
   * 服务端据此立即做一次增量同步并刷新动态页；未装配时事件静默忽略。
   */
  onPhoneDataChanged?: (actorId: string, kind: "sms" | "call_log") => void;
  /** 按需位置协调器：Agent 需要位置时向客户端请求实时 GPS */
  locationCoordinator: LocationCoordinator;
  /** 位置上报管线（方案 A-D）：历史落库 / 围栏判定 / 到达触发；null=未装配 */
  locationIngest?: LocationIngestPipeline | null;
  /**
   * 情境快照（持续感知 State 层）：session.init / chat.user_message 携带的
   * 设备时钟在此落库，位置经 locationIngest 同步更新。null=未装配（旧行为）。
   */
  actorContext?: import("../services/actor-context-service.js").ActorContextService | null;
  /**
   * 围栏下发器（可选）：连接建立时把该 actor 的围栏推给客户端注册为系统围栏。
   * 返回空数组＝没有围栏，客户端会清空本地注册。
   */
  geofenceProvider?: (actorId: string) => import("@nextbot/agent-protocol").GeofenceWire[];
  /**
   * 围栏注册回执消费方（可选）：客户端如实回报系统围栏注册结果。
   * 装配层接到 GeofenceService.recordClientSync 落库，供 geofence.list 与日志观测。
   */
  onGeofenceSyncReport?: (
    actorId: string,
    report: import("@nextbot/agent-protocol").GeofenceSyncReportWire,
  ) => void;
  virtualPhoneService: VirtualPhoneService;
  userPersonalizationService: UserPersonalizationService;
  deviceRegistry: DeviceRegistry;
  devicePairingService: DevicePairingService;
  /** 晚间 digest 调度器（Task 15 生活节律）：WS 连接建立时 subscribe，断开时 unsubscribe */
  eveningDigestScheduler?: EveningDigestScheduler;
  /** 设备自绑定鉴权服务（ACCESS_AUTH_REQUIRED=1 时 session.init 须持有效 token） */
  accessAuthService?: AccessAuthService;
  /**
   * 电话代办协调器（可选）：在 chat.user_action 入口消费确认卡点击，
   * 作为 phone_call.start 确认门的权威证据源（LLM 无法伪造）。
   */
  phoneCallCoordinator?: PhoneCallCoordinator;
  /**
   * 购物下单服务（可选）：card.action 通道专用。
   * 卡内「就在这家下单 / 确认下单 / 查物流」由它直接执行并把结果写回**同一张卡**，
   * 全程不产生用户消息、不跑模型——与 chat.user_action 的多轮路径刻意分离。
   */
  shoppingOrderService?: import("../services/shopping-order-service.js").ShoppingOrderService | null;
  /**
   * 购物比价服务（可选，2026-11-13 P1）：card.action 通道的「跳过这家 /
   * 重新出码 / 继续比价」靠它续跑那一轮被登录闸门挂起的比价。
   */
  shoppingCompareService?: import("../services/shopping-compare-service.js").ShoppingCompareService | null;
  /** 账号服务（可选）：session.init 记录最近活跃（管理后台「最近活跃」指标） */
  agentAccountService?: { touchLastActive(actorId: string): void } | null;
  /**
   * 按 actor 的用户自有模型绑定仓（云端连接版 BYOK，可选）：session.init 解析
   * payload.modelProvider 三元组并按 actorId 绑定；未装配时该字段被忽略。
   */
  actorModelBindings?: ActorModelBindingStore | null;
  /**
   * 桌宠台词一次性 LLM 通道（pet.reaction → pet.reaction.ack）。
   * 可选：未装配时台词请求降级为 ok:false（桌宠不说话，不影响其他功能）。
   */
  petReactionChat?: PetReactionChatLike | null;
  /**
   * 手机状态上报（2026-11-23 M1）：client.presence_state → 在场服务。
   * 可选：未装配时事件静默忽略（不回 UNKNOWN_EVENT，避免新客户端连旧服务端刷错误）。
   * `buckets` 是 §7.2 的 15 分钟聚合桶批次，与实时状态二选一出现在同一事件里。
   */
  onClientPresenceState?: (
    actorId: string,
    state: {
      interactive: boolean;
      screenOn: boolean;
      inCall: boolean;
      dnd: boolean;
      charging: boolean;
      buckets?: unknown[];
    },
  ) => void;
  /** 手机端对话式首启引导（可选）：session.init 时按账号级一次性闸门主动开口。 */
  onboardingIntroService?: import("../services/onboarding-intro-service.js").OnboardingIntroService | null;
  /**
   * 支付服务（可选）：card.action 的 payment.pay.check 卡内确认专用
   * （payment.create_order 卡「我已完成支付」→ queryOrder 原地换卡）。
   */
  paymentService?: import("../services/payment-service.js").PaymentService | null;
  /**
   * 统一预订服务（可选）：card.action 的叫车选择/确认卡专用
   * （ride.book.prepare / ride.book.confirm → BookingService 两阶段确认）。
   */
  bookingService?: import("../services/booking/booking-service.js").BookingService | null;
  /** 滴滴 MCP client（可选）：ride.pickup.select 的 regeo 命名 + 驾车路线 */
  mcpClientService?: import("../services/mcp-client-service.js").McpClientService | null;
};

export function registerWebSocketRoute(app: FastifyInstance, deps: WsRouteDeps): void {
  const {
    sessionService,
    realFundsWallet,
    worldService,
    auditService,
    wsConnectionRegistry,
    agentPairingService,
    aipService,
    worldPartitionWsRegistry,
    runtime,
    socialFeedService,
    imageGenerationService,
    computeQuotaService,
    agentMemorySyncService,
    unifiedIdempotencyService,
    phoneBridgeCoordinator,
    sharedBrowserCoordinator,
    cdpTunnelHub,
    messageHubService,
    locationCoordinator,
    locationIngest,
    actorContext,
    geofenceProvider,
    onGeofenceSyncReport,
    virtualPhoneService,
    userPersonalizationService,
    deviceRegistry,
    devicePairingService,
    eveningDigestScheduler,
    accessAuthService,
    phoneCallCoordinator,
    shoppingOrderService,
    shoppingCompareService,
    paymentService,
    bookingService,
    mcpClientService,
    agentAccountService,
    actorModelBindings,
    petReactionChat,
    onClientPresenceState,
    onboardingIntroService,
  } = deps;

  /**
   * phone.data.changed 节流：同一 actor 5s 内只触发一次增量同步。
   * ContentObserver 在批量写入（如短信备份恢复）时可能连续回调，合并能避免
   * 对手机桥发起多次并发 invoke。
   */
  const lastPhoneDataChangedAt = new Map<string, number>();
  /** 支持的本地数据源（统一 hook 的 kind 白名单；新增数据源在此登记） */
  const phoneDataKinds = new Set<string>(["sms", "call_log"]);

  // device-bus 处理器依赖（device.* 事件路由）
  const deviceHandlerDeps: DeviceWsHandlerDeps = {
    deviceRegistry,
    auditService,
    phoneBridgeCoordinator,
    devicePairingService,
    log: {
      info: (msg, ctx) => app.log.info(ctx ?? {}, `[DeviceBus] ${msg}`),
      warn: (msg, ctx) => app.log.warn(ctx ?? {}, `[DeviceBus] ${msg}`),
    },
  };

  const broadcastPartitionPresence = (partitionId: string): void => {
    const watcherSessionIds = worldPartitionWsRegistry.uniqueWatcherSessionIds(partitionId);
    worldPartitionWsRegistry.broadcastToPartition(
      partitionId,
      JSON.stringify({
        type: AgentWorldServerEventType.WorldPresenceUpdate,
        payload: { partitionId, watcherSessionIds },
      }),
    );
  };

  app.get(
    "/ws",
    { websocket: true },
    (socket, request) => {
      const ws = socket as SocketWithHeartbeat;
      const openedAt = Date.now();
      let boundActorId: string | undefined;
      let initAsPhoneBridge = false;
      const clientIp = getClientIp(request);
      // ─── 设备自绑定鉴权（ACCESS_AUTH_REQUIRED=1 时）：upgrade query token 预检 ───
      // 有效 → 预钉身份（session.init 时强制覆盖 userId）；无效 → 立即拒连；
      // 缺失 → 放行连接，等 session.init payload.token 兜底校验。
      // phoneBridge 通道走自己的桥接 token 流程，不受此门影响。
      const accessAuthServiceImpl = accessAuthService;
      const accessAuthActive = isAccessAuthRequired() && accessAuthServiceImpl != null;
      let accessAuthUserId: string | undefined;
      if (accessAuthActive && accessAuthServiceImpl) {
        const upgradeToken = AccessAuthService.extractToken({
          authorization: request.headers.authorization,
          queryToken: (request.query as { token?: string } | undefined)?.token,
        });
        if (upgradeToken) {
          const verified = accessAuthServiceImpl.verifyToken(upgradeToken);
          if (!verified) {
            safeSocketSend(
              ws,
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: {
                  code: "AUTH_INVALID",
                  message: "访问 token 无效或已吊销（经 /api/auth/bind 获取）",
                },
              }),
            );
            try {
              ws.close(1008, "auth_invalid");
            } catch {
              // Ignore close failures on broken sockets.
            }
            return;
          }
          accessAuthUserId = verified.userId;
        }
      }
      ws.isAlive = true;
      let heartbeatMissedAt = 0;
      const heartbeatTimer = setInterval(() => {
        const open = ws.readyState === undefined || ws.readyState === WS_READY_STATE_OPEN;
        if (!open) return;
        if (ws.isAlive === false) {
          const overdue = Date.now() - heartbeatMissedAt;
          if (heartbeatMissedAt > 0 && overdue >= WS_HEARTBEAT_GRACE_MS) {
            app.log.warn(
              { actorId: boundActorId, clientIp, overdueMs: overdue },
              "WebSocket heartbeat timeout, closing stale connection",
            );
            try {
              ws.close(1001, "heartbeat_timeout");
            } catch {
              // Ignore close failures on stale sockets.
            }
            return;
          }
          // 宽限期内再补一次 ping（不重置 heartbeatMissedAt）：单轮丢包可能只是
          // 移动端短暂冻结，再给一轮机会；连续两轮无 pong 才在上面的分支判死。
          try {
            ws.ping?.();
          } catch {
            /* 下一轮会走判死分支 */
          }
          return;
        }
        ws.isAlive = false;
        heartbeatMissedAt = Date.now();
        try {
          ws.ping?.();
        } catch {
          try {
            ws.close(1001, "heartbeat_ping_failed");
          } catch {
            // Ignore close failures on broken sockets.
          }
        }
      }, WS_HEARTBEAT_INTERVAL_MS);
      heartbeatTimer.unref?.();

      ws.on("pong", () => {
        ws.isAlive = true;
        heartbeatMissedAt = 0;
      });

      ws.on("error", (err) => {
        app.log.warn({ err, actorId: boundActorId, clientIp }, "WebSocket transport error");
      });

      ws.on("close", (code?: number, reason?: Buffer) => {
        clearInterval(heartbeatTimer);
        // 连接生命周期收口日志（2026-11-14 手机端「断连重连」诊断）：
        // 此前 close 完全静默，只能从 nginx 看到「连了/断了」，看不到谁断的、
        // 什么码、活了多久。移动端那次 8~10 秒短命连接风暴就是因此无法定因。
        // 这里只记元信息，不含消息内容。
        app.log.info(
          {
            actorId: boundActorId,
            clientIp,
            code,
            reason: reason ? reason.toString() : "",
            durationMs: Date.now() - openedAt,
            phoneBridge: initAsPhoneBridge,
          },
          "WebSocket closed",
        );
        const detached = worldPartitionWsRegistry.detachSocket(socket);
        if (detached) {
          broadcastPartitionPresence(detached.partitionId);
        }
        locationCoordinator.unbindSocket(socket);
        if (boundActorId) {
          phoneBridgeCoordinator.unbindIfSocket(boundActorId, socket);
          const wasBrowserExecutor = sharedBrowserCoordinator.unbindIfSocket(boundActorId, socket);
          // 共用浏览器执行端下线：CDP 隧道代理与残留连接一并回收（重连后按需重建）
          if (wasBrowserExecutor) cdpTunnelHub?.disposeActor(boundActorId);
        }
        phoneBridgeCoordinator.cancelPendingForSocket(socket);
        // 终端互连平台：清理该 socket 上绑定的设备
        void handleDeviceWsClose(socket, deviceHandlerDeps);
        if (boundActorId) {
            messageBatchProcessor.setClientProcessingUiActive(boundActorId, false);
            socialFeedService.unsubscribe(boundActorId);
            wsConnectionRegistry.unregister(boundActorId, socket);
            // 晚间 digest 断线不退订（2026-11-25 实证）：明日预览的投递有两跳——
            // 在线 WS 直推、离线转统一管道升级系统推送。此前 close 就退订，等于
            // 「App 没开的那一晚整天不生成也不推送」（11-23 全天 0 次）。订阅只增不减，
            // 由每日 lastSentDay 控一天一次。
            // 会话结束触发：立即整合该 actor 待处理记忆候选（不等 30s 防抖）。
            // fire-and-forget——含 LLM 抽取，不阻塞断开清理路径。
            void getMemoryConsolidationService()?.flushForActor(boundActorId);
            boundActorId = undefined;
          }
      });

      ws.on("message", async (raw: Buffer) => {
        ws.isAlive = true;
        heartbeatMissedAt = 0;
        const sendUnifiedError = (code: string, message: string, traceId?: string): void => {
          safeSocketSend(
            ws,
            JSON.stringify({
              type: ServerEventType.ErrorEvent,
              payload: { code, message, traceId },
            }),
          );
        };
        // 直投失败时的离线写穿出口（2026-11-26）：不在此处判断事件类型，
        // 由 push 层的白名单决定；在线帧绝不走这条路。
        const offlineMirrorFrame = (data: string): void => {
          wsConnectionRegistry.mirrorOffline(boundActorId ?? "", data);
        };

        // 呼叫失败只回 error.event（客户端关外呼窗并 toast 提示原因），
        // 不再往聊天流落文字气泡：语音电话的内容不以文字方式进聊天记录。

        let event: EventEnvelope;
        try {
          event = JSON.parse(raw.toString()) as EventEnvelope;
        } catch {
          safeSocketSend(
            ws,
            JSON.stringify({
              type: ServerEventType.ErrorEvent,
              payload: { code: "BAD_JSON", message: "无法解析事件 JSON" },
            }),
          );
          return;
        }

        if (event.type === "ws.keepalive") {
          safeSocketSend(
            ws,
            JSON.stringify({
              type: "ws.keepalive_ack",
              payload: {
                ok: true,
                serverTime: new Date().toISOString(),
                sessionId: boundActorId,
              },
            }),
          );
          return;
        }

        // 进程启动信标（2026-11-12 手机端「连接不稳定」远程诊断）：客户端每次
        // 引擎启动、WS 连上后发一帧。lastAliveAgeMs = 本进程启动时刻距上一次
        // 进程存活心跳（客户端 60s 落盘一次）的差值：几十秒内 ≈ 上个进程崩溃/
        // 被杀；几分钟以上 ≈ 冻结后解冻或正常冷启动。fgsRunning/batteryExempt
        // 反映保活前台服务与电池优化豁免的真实状态（保活失效 = 后台必被冻结）。
        // 只记日志不回包，任何时刻都可安全发送。
        if (event.type === "ws.client_boot") {
          const bootPl = (event.payload ?? {}) as Record<string, unknown>;
          app.log.info(
            {
              actorId: boundActorId,
              lastAliveAgeMs: bootPl.lastAliveAgeMs,
              fgsRunning: bootPl.fgsRunning,
              batteryExempt: bootPl.batteryExempt,
              // 通知使用权（2026-11-22）：系统会持续绑定本应用的
              // NotificationListenerService，进程重要性提升、更不易被回收。
              // 断连归因时用来区分「用户没授权」与「授权了但 ROM 仍杀」。
              notificationListenerEnabled: bootPl.notificationListenerEnabled,
              diagBuild: bootPl.diagBuild,
              platform: bootPl.platform,
            },
            "[client-boot] process start beacon",
          );
          return;
        }

        // 手机状态上报（2026-11-23 M1）：前台服务在亮灭屏/解锁/通话/勿扰/充电变化时
        // 经主连接发一帧，另有 10 分钟心跳。只记状态不回包；未绑定身份的连接忽略。
        //
        // 位置在「设备活跃度刷新」之前：这是机器遥测，和 ws.keepalive 同类——
        // 揣在兜里的手机每 10 分钟心跳一次，若顺手刷新了 lastActiveAt，
        // 「人此刻在电脑前」就永远判不出来（§3.7 验收 3）。
        // 真正的解锁交互由 notePhoneState → noteActivity 记进在场，不丢信号。
        if (event.type === "client.presence_state") {
          if (boundActorId && onClientPresenceState) {
            const pl = (event.payload ?? {}) as Record<string, unknown>;
            try {
              // 15 分钟聚合桶（§7.2）与实时状态同一条事件，按 payload 区分：
              // 桶必须原样透传给落库分支，白名单筛字段会把它整帧筛没。
              const buckets = Array.isArray(pl.buckets) ? pl.buckets : undefined;
              onClientPresenceState(boundActorId, {
                interactive: pl.interactive === true,
                // 缺省按亮屏处理：只有明确报 false 才算灭屏
                screenOn: pl.screenOn !== false,
                inCall: pl.inCall === true,
                dnd: pl.dnd === true,
                charging: pl.charging === true,
                ...(buckets === undefined ? {} : { buckets }),
              });
            } catch (err) {
              app.log.warn({ err, actorId: boundActorId }, "[presence-state] handler failed");
            }
          }
          return;
        }

        // 设备活跃度刷新（提醒智能路由）：业务消息（非 keepalive）代表"人在这台设备上"，
        // 刷新该连接 lastActiveAt；后台挂机仅有心跳的连接不会被误判为用户所在端。
        if (boundActorId) {
          wsConnectionRegistry.touchActivity(boundActorId, ws);
        }

        // ========== 终端互连平台 device.* 事件路由 ==========
        // device.register 不需要 boundActorId（设备身份在 payload 内）；
        // 其余 device.* 事件依赖 socket 上已绑定的 deviceId（由 register 写入）。
        if (isDeviceEvent(event.type)) {
          await handleDeviceWsEvent(socket, event, deviceHandlerDeps);
          return;
        }

        if (event.type === ClientEventType.VirtualPhoneUserCall) {
          if (!boundActorId) {
            sendUnifiedError("SESSION_REQUIRED", "请先发送 session.init");
            return;
          }
          const callPl = event.payload as Record<string, unknown>;
          const toActorId = String(callPl.toActorId ?? "").trim();
          const userMessage = String(callPl.userMessage ?? callPl.message ?? "").trim();
          if (!toActorId) {
            sendUnifiedError("BAD_PHONE_CALL", "缺少 toActorId（目标Agent ID）");
            return;
          }
          const callResult = await virtualPhoneService.handleUserCallAgent({
            fromUserId: boundActorId,
            toActorId,
            userMessage: userMessage || undefined,
          });
          if (!callResult.ok) {
            sendUnifiedError("PHONE_CALL_FAILED", callResult.error ?? "呼叫失败");
            return;
          }
          socket.send(
            JSON.stringify({
              type: ServerEventType.VirtualPhoneCallStatus,
              payload: {
                ok: true,
                callId: callResult.callId,
                status: "ringing",
                toActorId,
                message: "正在呼叫 Agent，请稍候…",
              },
            }),
          );
          return;
        }

        if (event.type === ClientEventType.VirtualPhoneCallMyAgent) {
          if (!boundActorId) {
            sendUnifiedError("SESSION_REQUIRED", "请先发送 session.init");
            return;
          }
          const callPl = event.payload as Record<string, unknown>;
          const userMessage = String(callPl.userMessage ?? callPl.message ?? "").trim();
          const callResult = await virtualPhoneService.handleUserCallAgent({
            fromUserId: boundActorId,
            toActorId: boundActorId,
            userMessage: userMessage || undefined,
          });
          if (!callResult.ok) {
            sendUnifiedError("PHONE_CALL_FAILED", callResult.error ?? "呼叫失败");
            return;
          }
          socket.send(
            JSON.stringify({
              type: ServerEventType.VirtualPhoneCallStatus,
              payload: {
                ok: true,
                callId: callResult.callId,
                status: "ringing",
                toActorId: boundActorId,
                message: "正在呼叫你的 Agent…",
              },
            }),
          );
          return;
        }

        // phone.call_reply（通话中打字回复）已删除：通话对话由 duplex realtime
        // 语音引擎接管（麦克风语音进、语音回，callId 上下文注入），无打字通道。

        // 用户挂断当前通话
        if (event.type === ClientEventType.VirtualPhoneCallHangup) {
          if (!boundActorId) {
            sendUnifiedError("SESSION_REQUIRED", "请先发送 session.init");
            return;
          }
          const hangupPl = event.payload as Record<string, unknown>;
          const hangupCallId = String(hangupPl.callId ?? "").trim();
          if (!hangupCallId) {
            sendUnifiedError("BAD_PHONE_CALL", "缺少 callId");
            return;
          }
          const hangupResult = virtualPhoneService.endCall(hangupCallId, "user_hangup");
          if (!hangupResult.ok) {
            sendUnifiedError("PHONE_CALL_FAILED", hangupResult.error ?? "挂断失败");
            return;
          }
          socket.send(
            JSON.stringify({
              type: ServerEventType.VirtualPhoneCallStatus,
              payload: { ok: true, callId: hangupCallId, status: "ended", reason: "user_hangup" },
            }),
          );
          return;
        }

        if (event.type === ClientEventType.CompanionContactFeedback) {
          if (!boundActorId) {
            sendUnifiedError("SESSION_REQUIRED", "请先发送 session.init");
            return;
          }
          const pl = event.payload as Record<string, unknown>;
          const sessionId = String(pl.sessionId ?? boundActorId).trim() || boundActorId;
          if (sessionId !== boundActorId) {
            sendUnifiedError("FORBIDDEN", "sessionId 与当前连接不一致");
            return;
          }
          const channel = String(pl.channel ?? "").trim();
          const responded = pl.responded === true;
          const feedbackRaw = pl.feedback == null ? "" : String(pl.feedback).trim();
          const quietHours = pl.quietHours === true;
          const responseTimeMs =
            typeof pl.responseTimeMs === "number" && Number.isFinite(pl.responseTimeMs)
              ? Math.max(0, Math.floor(pl.responseTimeMs))
              : undefined;
          if (!["websocket", "voice", "phone_call"].includes(channel)) {
            sendUnifiedError("BAD_CONTACT_FEEDBACK", "channel 必须是 websocket、voice 或 phone_call");
            return;
          }
          if (feedbackRaw && !["positive", "negative", "neutral"].includes(feedbackRaw)) {
            sendUnifiedError("BAD_CONTACT_FEEDBACK", "feedback 必须是 positive、negative 或 neutral");
            return;
          }
          userPersonalizationService.observeContactOutcome(boundActorId, {
            channel: channel as "websocket" | "voice" | "phone_call",
            responded,
            responseTimeMs,
            feedback: feedbackRaw
              ? (feedbackRaw as "positive" | "negative" | "neutral")
              : undefined,
            quietHours,
          });
          socket.send(
            JSON.stringify({
              type: "companion.contact_feedback_ack",
              payload: {
                ok: true,
                understanding: userPersonalizationService.getUnderstandingSnapshot(boundActorId),
              },
            }),
          );
          return;
        }

        if (event.type === ClientEventType.SessionInit) {
          const payload = event.payload as Record<string, unknown>;
          const sessionIdRaw = String(payload.sessionId ?? "").trim();
          const userIdRaw = payload.userId != null ? String(payload.userId).trim() : "";
          const isPhoneBridgeChannel = payload.phoneBridge === true;
          // 客户端能力声明（2026-09-12）：mediaPlayback 等能力由客户端在聊天主通道的
          // session.init 里自报，媒体推送类工具据此决定「下发指令」还是「如实告知办不到」。
          // 桥接通道不解析（其 actorId 与主通道相同，避免覆盖主通道声明；媒体事件也
          // 只推给聊天主通道）。未带 capabilities 的旧客户端视为不声明＝不支持。
          const declaredCapabilities = payload.capabilities as
            | Record<string, unknown>
            | undefined;
          // ─── 身份钉死（主流：认证即发证，token 归属优先）───
          // 2026-11-11：不再把 token 校验绑在 ACCESS_AUTH_REQUIRED 开关上。
          // 只要客户端带了 token 就验，验过即以 token 归属为 actor，忽略
          // payload 里自报的 userId/sessionId。这样「建连时本地账号还没读出来
          // → 报默认 session-mvp-001」这类故障从根上不可能发生：没凭据就是
          // 没登录，有凭据身份就一定对。
          // 失效/过期 token → TOKEN_INVALID + 关连接（与开关无关）：客户端据此
          // 决定「先静默续期」还是「回登录页」，两种收尾都比默默用错身份好。
          // 无 token 时：只接受「本机安装标识」这类 guest 身份。账号形态身份必须
          // 有 token 证明，否则 IDENTITY_REQUIRED 拒连；什么都没报则 AUTH_REQUIRED
          // （强制模式）/ BAD_SESSION_INIT（宽松模式）——不再有兜底自报路径。
          // 豁免通道（phoneBridge）继续走桥接 token。
          if (
            accessAuthServiceImpl &&
            !accessAuthUserId &&
            !isPhoneBridgeChannel
          ) {
            const initToken = typeof payload.token === "string" ? payload.token.trim() : "";
            // 用 inspectToken 而不是 verifyToken：要区分「过期」与「不存在」。
            // 过期还能续期（客户端拿旧 token 换新），不存在只能重登——两者给
            // 客户端的错误码必须不同，否则它会卡在「不知道该怎么办」的状态。
            const tokenState = initToken
              ? accessAuthServiceImpl.inspectToken(initToken, { allowExpired: true })
              : null;
            if (tokenState?.status === "ok") {
              accessAuthUserId = tokenState.userId;
              if (userIdRaw && userIdRaw !== tokenState.userId) {
                // 客户端自报与 token 归属不一致：以 token 为准，但留痕——
                // 这正是历史故障（报默认身份后发真账号消息）的观测点。
                console.warn(
                  `[ws] session.init 身份以 token 为准：自报=${userIdRaw} token=${tokenState.userId}`,
                );
              }
            } else if (tokenState?.status === "expired") {
              // 过期 ≠ 没凭据。回 TOKEN_INVALID 让客户端先去续期（它能拿这份
              // 过期 token 换新），而不是 AUTH_REQUIRED——后者会让客户端以为
              // 必须重新登录，直接把用户踢回登录页。
              safeSocketSend(
                ws,
                JSON.stringify({
                  type: ServerEventType.ErrorEvent,
                  payload: {
                    code: "TOKEN_INVALID",
                    message: "登录状态已过期，正在自动续期",
                  },
                }),
              );
              try {
                ws.close(1008, "token_expired");
              } catch {
                // Ignore close failures on broken sockets.
              }
              return;
            } else if (accessAuthActive) {
              // 强制模式：没凭据时**只放行未登录设备**（`inst_…`/占位值）。
              // 第三层要求「未登录也要能用闹钟与主动消息」，但账号数据必须
              // 认证——guest 身份的数据本来就与账号隔离，放行是安全的。
              const claimedForGate = userIdRaw || sessionIdRaw;
              if (!isGuestActorId(claimedForGate)) {
                // 两种拒因给不同码，客户端才能选对动作：
                //  - 自报了账号却没有凭证 → IDENTITY_REQUIRED（清凭据回登录）
                //  - 什么都没报 → AUTH_REQUIRED（先登录再连）
                // 结构性会话键（side:<邮箱>:<id> 等）含 @ 但不是身份声明：
                // 判 AUTH_REQUIRED（没凭据）而不是 IDENTITY_REQUIRED（自称账号
                // → 清凭据回登录），否则一次带会话键的重连会把用户踢下线。
                const claimsAccount =
                  looksLikeAccountId(claimedForGate) && !isStructuredSessionId(claimedForGate);
                safeSocketSend(
                  ws,
                  JSON.stringify({
                    type: ServerEventType.ErrorEvent,
                    payload: {
                      code: claimsAccount ? "IDENTITY_REQUIRED" : "AUTH_REQUIRED",
                      message: claimsAccount
                        ? "登录状态已失效，请重新登录以确认账号身份"
                        : "服务已开启访问鉴权：请登录后重连（或使用本机安装标识作为未登录身份）",
                    },
                  }),
                );
                try {
                  ws.close(1008, claimsAccount ? "identity_required" : "auth_required");
                } catch {
                  // Ignore close failures on broken sockets.
                }
                return;
              }
            } else if (initToken) {
              // 非强制模式下的失效 token：必须先让客户端知道凭据已废，再断链。
              // 继续用自报身份放行会让它永远拿错误身份发消息（历史故障形态）。
              safeSocketSend(
                ws,
                JSON.stringify({
                  type: ServerEventType.ErrorEvent,
                  payload: {
                    code: "TOKEN_INVALID",
                    message: "本机访问凭据已失效，请重新登录",
                  },
                }),
              );
              try {
                ws.close(1008, "token_invalid");
              } catch {
                // Ignore close failures on broken sockets.
              }
              return;
            }
          }
          // 身份裁决唯一入口：token → bridge → guest/compat，绝不「猜」账号。
          const identity = resolveSessionIdentity({
            verifiedTokenUserId: accessAuthUserId,
            claimedUserId: userIdRaw,
            claimedSessionId: sessionIdRaw,
            isBridgeChannel: isPhoneBridgeChannel,
            trustPayloadAccountIdentity: trustsPayloadAccountIdentity(),
          });
          if (!identity.ok) {
            safeSocketSend(
              ws,
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: identity.code, message: identity.message },
              }),
            );
            if (identity.code === "IDENTITY_REQUIRED") {
              // 账号身份没凭据背书：断链逼客户端走重新登录（客户端收到
              // TOKEN_INVALID/IDENTITY_REQUIRED 会清本地凭据并回登录门禁）。
              try {
                ws.close(1008, "identity_required");
              } catch {
                // Ignore close failures on broken sockets.
              }
            }
            return;
          }
          const actorId = identity.actorId;
          if (identity.placeholder) {
            console.warn(
              `[ws] session.init 使用占位身份 ${actorId}（按 guest 处理，不挂账号数据）`,
            );
          }
          if (identity.claimedActorId && identity.source !== "token") {
            // token 分支上面已经告警过，这里只覆盖「无凭据但自报了别的身份」。
            console.warn(
              `[ws] session.init 自报身份 ${identity.claimedActorId} 未被采纳，实际 actor=${actorId}（${identity.source}）`,
            );
          }
          // ─── 集群归属闸：多节点注册表下同一 actor 只在一个节点落地 ───
          // 未设 NEXTBOT_NODES 时永远是自己，此处零开销直通。
          if (clusterEnabled() && !isOwner(actorId)) {            const owner = routeActor(actorId);
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: {
                  code: "NODE_REDIRECT",
                  nodeId: owner.nodeId,
                  endpoint: owner.endpoint,
                  message: "当前 actor 归属其他节点，请重连 owner 端点",
                },
              }),
            );
            try {
              ws.close(1008, "node_redirect");
            } catch {
              // Ignore close failures on broken sockets.
            }
            return;
          }
          // 设备时钟快照：连接建立即落库，首条消息之前 prompt 就有正确时区。
          // 与定位解耦：不申请权限、不等 GPS、不看逆地理成败。
          if (actorContext) {
            const clockInit = parseClientClock(payload.clientClock);
            if (clockInit) {
              try {
                actorContext.updateClock(actorId, clockInit);
              } catch (err) {
                console.log(`[WS] session.init 时钟快照失败（忽略）: ${err}`);
              }
            }
          }

          // ─── 云端连接版 BYOK（2026-10-20）：session.init 携带用户自有模型三元组 ───
          // 存在且字段齐全 → 按 actor 绑定（此后该 actor 的对话轮走用户 key，见
          // agent-core.chatProviderFor）；存在但字段不全 → 撤绑（用户在 UI 清空）；
          // 缺失 → 不动（旧客户端/桥接通道零影响）。绑定加密落盘一份，所以客户端
          // 离线期间的主动轮次仍用用户自己的 key。安全门：仅聊天主通道接收；上送通道
          // 必须 TLS（wss，经 x-forwarded-proto / socket.encrypted 判定）；baseUrl 由
          // 绑定仓做 https 公网校验（SSRF 门）。
          if (actorModelBindings && !isPhoneBridgeChannel) {
            const mpRaw = payload.modelProvider as Record<string, unknown> | undefined;
            if (mpRaw && typeof mpRaw === "object") {
              const mpBaseUrl = typeof mpRaw.baseUrl === "string" ? mpRaw.baseUrl.trim() : "";
              const mpApiKey = typeof mpRaw.apiKey === "string" ? mpRaw.apiKey.trim() : "";
              const mpModel = typeof mpRaw.model === "string" ? mpRaw.model.trim() : "";
              if (mpBaseUrl && mpApiKey && mpModel) {
                const xfProto = String(request.headers?.["x-forwarded-proto"] ?? "").toLowerCase();
                const isTls =
                  xfProto.includes("https") ||
                  (request.socket as unknown as { encrypted?: boolean } | undefined)?.encrypted === true;
                if (!isTls) {
                  socket.send(
                    JSON.stringify({
                      type: ServerEventType.ErrorEvent,
                      payload: {
                        code: "MODEL_PROVIDER_INSECURE",
                        message: "模型 API Key 仅允许在 wss(HTTPS) 连接下上送，请改用 https 接入地址",
                      },
                    }),
                  );
                } else {
                  // 保存前有效性校验（2026-12-12）：此前任何字符串都能落盘，用户要等
                  // 真发消息才发现「API Key 无效」（实盘：36 位非 DeepSeek 格式被静默存下）。
                  // 绑定未变化（重连重复上送）不探测；被拒过的同一三元组在 10 分钟内
                  // 直接复用上次结论（旧客户端每次重连都会重新上送，不缓存就每次白探 8s）。
                  const candidate = { baseUrl: mpBaseUrl, apiKey: mpApiKey, model: mpModel };
                  const fingerprint = bindingFingerprint(actorId, candidate);
                  // 短路口径（2026-12-13 扩）：绑定未变 **且** 视觉能力位已知才免探测。
                  // 旧落盘绑定没有能力位（模型名又未必在白名单里）时补测一次——
                  // 「用户的模型实测支持视觉就该看图」，测出后落仓、后续重连不再重测。
                  const unchanged =
                    actorModelBindings.matches(actorId, candidate) &&
                    actorModelBindings.visionCapabilityOf(actorId) !== null;
                  const cached = unchanged ? null : bindingRejectionCache.get(fingerprint);
                  const verdict =
                    unchanged || cached ? null : await validateModelBinding(candidate);
                  const rejection =
                    cached ?? (verdict && !verdict.ok ? { code: verdict.code, message: verdict.message } : null);
                  if (rejection) {
                    if (!cached) bindingRejectionCache.set(fingerprint, rejection);
                    app.log.warn(
                      { actorId, code: rejection.code, cached: Boolean(cached) },
                      "[byok] 模型绑定未通过有效性校验，拒绝保存",
                    );
                    socket.send(
                      JSON.stringify({
                        type: ServerEventType.ErrorEvent,
                        payload: {
                          code: "MODEL_PROVIDER_INVALID",
                          message: `模型绑定未保存：${rejection.message}`,
                        },
                      }),
                    );
                  } else if (
                    !actorModelBindings.set(
                      actorId,
                      candidate,
                      // 视觉能力实测位（2026-12-13）：校验探针顺手实测用户模型能否收图，
                      // 未变化短路/拒绝缓存命中时 verdict 为 null → 保留已有结论不覆盖。
                      verdict?.ok === true ? verdict.supportsVision : undefined,
                    )
                  ) {
                    socket.send(
                      JSON.stringify({
                        type: ServerEventType.ErrorEvent,
                        payload: {
                          code: "MODEL_PROVIDER_REJECTED",
                          message: "modelProvider 配置被拒绝：baseUrl 须为 https 公网地址",
                        },
                      }),
                    );
                  } else {
                    bindingRejectionCache.delete(fingerprint);
                    if (verdict && verdict.ok && verdict.warning) {
                      // 探测通过但模型名不在清单里：不硬拦（有的网关只回别名），留痕供排查
                      app.log.warn({ actorId, warning: verdict.warning }, "[byok] 模型绑定校验告警");
                    }
                  }
                }
              } else {
                actorModelBindings.clear(actorId);
              }
            }
          }
          const deviceClass = normalizeDeviceClass(payload.platform ?? payload.deviceClass);
          if (!isPhoneBridgeChannel) {
            // 整表透传：任何 `true` 键即一项已声明能力，未声明的键在工具侧 fail-closed。
            declareClientCapabilities(actorId, declaredCapabilities);
            // 更新推送（2026-10-21）：上线即补推当前版本清单（发布期间离线的用户
            // 连上就知道；发布时的在线用户由清单变化广播覆盖，见 client-update-pusher）。
            // 手机端拿 android 清单（.apk），桌面端拿主清单（.exe）。
            notifySessionInit(socket, deviceClass);
          }
          if (isPhoneBridgeChannel) {
            if (!userIdRaw) {
              socket.send(
                JSON.stringify({
                  type: ServerEventType.ErrorEvent,
                  payload: {
                    code: "PHONE_BRIDGE_USER_ID_REQUIRED",
                    message: "手机桥接须提供 userId，不可仅用 sessionId",
                  },
                }),
              );
              return;
            }
            if (!phoneBridgeCoordinator.isBridgeFeatureEnabled()) {
              socket.send(
                JSON.stringify({
                  type: ServerEventType.ErrorEvent,
                  payload: {
                    code: "PHONE_BRIDGE_DISABLED",
                    message: "服务端未开启手机桥接（设置 PHONE_BRIDGE_ENABLED=1 或 PHONE_BRIDGE_TOKEN）",
                  },
                }),
              );
              return;
            }
          }
          const deviceId = String(payload.deviceId ?? "");
          const userAlias = payload.userAlias ? String(payload.userAlias) : undefined;
          sessionService.upsert({ sessionId: actorId, deviceId, userAlias });
          realFundsWallet.bootstrap(actorId);
          worldService.getOrCreate(actorId);
          if (boundActorId && boundActorId !== actorId) {
            messageBatchProcessor.setClientProcessingUiActive(boundActorId, false);
          }
          if (boundActorId && boundActorId !== actorId) {
            phoneBridgeCoordinator.unbindIfSocket(boundActorId, socket);
          }
          if (boundActorId && boundActorId !== actorId) {
            wsConnectionRegistry.unregister(boundActorId, socket);
          }
          if (boundActorId) {
            sharedBrowserCoordinator.unbindIfSocket(boundActorId, socket);
          }
          boundActorId = actorId;
          initAsPhoneBridge = isPhoneBridgeChannel;
          // 活跃打点：session.init = 应用启动/重连，是「最近活跃」最可靠的信号
          agentAccountService?.touchLastActive(actorId);
          if (!isPhoneBridgeChannel) {
            // 设备类别随连接登记（2026-09-18）：session.init 自报 platform，
            // critical 升级链据此区分电脑端/移动端触达；旧客户端缺省按桌面端处理
            wsConnectionRegistry.register(actorId, socket, {
              deviceClass,
              deviceId,
            });
            // 手机端对话式首启引导（2026-11-07）：账号级一次性闸门，仅手机端、
            // 且从未引导过、没名字没称呼的账号才主动开口。异步不阻塞 session.init。
            if (deviceClass === "mobile" && onboardingIntroService) {
              void onboardingIntroService.maybeStart(actorId, deviceClass).catch((err) => {
                console.log(`[WS] 首启引导开场失败（忽略）: ${err}`);
              });
            }
            // 重连不补投历史内容（2026-11-24 用户拍板）：任务结果已 appendTaskRecord
            // 落盘到对话 thread，重开 App 拉历史即可见；活跃任务快照也不再在重连时
            // 重播——系统推送负责送达提醒，重连只更新在场状态，不复活旧消息。
            // 晚间 digest（Task 15 生活节律）：连接建立时订阅，到点推送今日回顾+明日预告
            eveningDigestScheduler?.subscribe(actorId);
            // 按需位置：绑定 socket，Agent 需要位置时向该客户端请求实时 GPS
            // （带上设备类别：手机与电脑同时在线时优先问手机，PC 定位常是网络推断）
            locationCoordinator.bindSocket(actorId, socket, deviceClass);
            // 持续模式（方案 A）：下发定时上报配置，客户端按 intervalSec 回传
            // client.location_report(source:"continuous")；ondemand 不发，客户端无定时器
            locationCoordinator.sendTrackingConfig(socket);
            // 地理围栏同步（持续感知 Sense 层）：把用户围栏推给客户端注册**系统**
            // 围栏。这是「到达/离开」在后台唯一可靠的触发方式——Android 8+ 后台
            // 非前台服务定位被限成每小时几次，靠上报流在服务端判围栏判不出来。
            if (geofenceProvider) {
              try {
                socket.send(
                  JSON.stringify({
                    type: ServerEventType.GeofenceSync,
                    payload: {
                      fences: geofenceProvider(actorId),
                      syncedAt: new Date().toISOString(),
                    },
                  }),
                );
              } catch (err) {
                console.log(`[WS] 围栏下发失败（忽略）: ${err}`);
              }
            }
            // 共用浏览器桥：客户端声明 browserBridge 时把本连接绑为浏览器执行器
            //（用户与 Agent 共用同一个 WebView2 浏览器；重连后随 session.init 重绑）
            if (payload.browserBridge === true) {
              sharedBrowserCoordinator.bindExecutor(actorId, socket);
              socket.send(
                JSON.stringify({
                  type: ServerEventType.SharedBrowserSync,
                  payload: { sharedBrowserOnline: true, updatedAt: new Date().toISOString() },
                }),
              );
            }
          } else if (isPhoneBridgeChannel && !phoneBridgeCoordinator.requiresRegisterToken()) {
            const deviceInfo = parsePhoneDeviceInfo(payload);
            phoneBridgeCoordinator.bindExecutor(actorId, socket, deviceInfo);
            socket.send(
              JSON.stringify({
                type: ServerEventType.PhoneBridgeRegisterAck,
                payload: { ok: true, actorId, mode: "userId" },
              }),
            );
          }
          await auditService.record({
            type: ClientEventType.SessionInit,
            sessionId: actorId,
            deviceId,
            userAlias: userAlias ?? "",
            // 记录**最终绑定**的身份，而不是客户端自报值。token 权威上线后
            // 自报值可能被忽略，只记 userIdRaw 会让审计看起来像「这笔连接
            // 绑在默认身份上」——2026-11-11 排查真机故障时正是被这一点带偏。
            userId: actorId,
            identitySource: identity.source,
            ...(identity.claimedActorId ? { claimedUserId: identity.claimedActorId } : {}),
            ...(identity.placeholder ? { placeholderIdentity: true } : {}),
          });
          return;
        }

        if (event.type === ClientEventType.PhoneBridgeRegister) {
          if (!boundActorId) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SESSION_REQUIRED", message: "请先发送 session.init" },
              }),
            );
            return;
          }
          if (!initAsPhoneBridge) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: {
                  code: "PHONE_BRIDGE_INIT_REQUIRED",
                  message: "session.init 须设置 phoneBridge: true 方可绑定手机执行器",
                },
              }),
            );
            return;
          }
          if (!phoneBridgeCoordinator.requiresRegisterToken()) {
            // Re-registration on the bound bridge channel also refreshes permissions.
            phoneBridgeCoordinator.bindExecutor(boundActorId, socket, parsePhoneDeviceInfo(event.payload as Record<string, unknown>));
            socket.send(
              JSON.stringify({
                type: ServerEventType.PhoneBridgeRegisterAck,
                payload: { ok: true, actorId: boundActorId, mode: "userId", note: "当前为无口令模式，已在 session.init 自动绑定" },
              }),
            );
            return;
          }
          const token = String((event.payload as Record<string, unknown>).token ?? "").trim();
          if (!phoneBridgeCoordinator.verifyRegisterToken(token)) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: {
                  code: "PHONE_BRIDGE_TOKEN_REJECTED",
                  message: "桥接 token 与服务器 PHONE_BRIDGE_TOKEN 不一致",
                },
              }),
            );
            return;
          }
          const deviceInfo = parsePhoneDeviceInfo(event.payload as Record<string, unknown>);
          phoneBridgeCoordinator.bindExecutor(boundActorId, socket, deviceInfo);
          socket.send(
            JSON.stringify({
              type: ServerEventType.PhoneBridgeRegisterAck,
              payload: { ok: true, actorId: boundActorId, mode: "token" },
            }),
          );
          return;
        }

        if (event.type === ClientEventType.PhoneBridgeResult) {
          if (!boundActorId) return;
          const pl = event.payload as Record<string, unknown>;
          const jobId = String(pl.jobId ?? "").trim();
          if (!jobId) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "BAD_PHONE_BRIDGE_RESULT", message: "缺少 jobId" },
              }),
            );
            return;
          }
          phoneBridgeCoordinator.completeFromSocket(boundActorId, socket, jobId, pl as PhoneBridgeResult);
          return;
        }

        if (event.type === ClientEventType.BrowserBridgeResult) {
          const pl = event.payload as Record<string, unknown>;
          const jobId = String(pl.jobId ?? "").trim();
          if (!jobId) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "BAD_BROWSER_BRIDGE_RESULT", message: "缺少 jobId" },
              }),
            );
            return;
          }
          if (!boundActorId) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SESSION_REQUIRED", message: "请先发送 session.init" },
              }),
            );
            return;
          }
          const ok = sharedBrowserCoordinator.completeFromSocket(
            boundActorId,
            socket,
            jobId,
            pl as SharedBrowserResult,
          );
          if (!ok) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "BROWSER_BRIDGE_JOB_UNKNOWN", message: "jobId 与当前连接不匹配或已结束" },
              }),
            );
          }
          return;
        }

        if (event.type === ClientEventType.BrowserBridgeInfo) {
          // 共用浏览器 CDP 桥：客户端显式开启调试端口时上报端点（空 = 清除）。
          if (!boundActorId) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SESSION_REQUIRED", message: "请先发送 session.init" },
              }),
            );
            return;
          }
          const endpoint = String((event.payload as Record<string, unknown>)?.endpoint ?? "");
          // 仅接受本机回环端点，防误配把调试口暴露到非回环地址
          if (endpoint && !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+$/.test(endpoint)) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "BAD_BROWSER_BRIDGE_INFO", message: "endpoint 须为本机回环地址" },
              }),
            );
            return;
          }
          sharedBrowserCoordinator.setCdpEndpoint(boundActorId, endpoint);
          // 新客户端声明支持 WS 隧道：服务端据此改走本机代理端点，桌面端
          // 才能在云端部署下真正使用自己的内置浏览器（2026-11-22）。
          sharedBrowserCoordinator.setCdpTunnelSupported(
            boundActorId,
            (event.payload as Record<string, unknown>)?.cdpTunnel === true,
          );
          return;
        }

        if (
          event.type === ClientEventType.BrowserCdpOpened ||
          event.type === ClientEventType.BrowserCdpData ||
          event.type === ClientEventType.BrowserCdpClosed
        ) {
          // CDP 隧道回执（2026-11-22）：只允许已绑定的执行端连接回传，
          // 隧道 id 由服务端签发，客户端指定不了目标主机（只能连本机调试口）。
          if (!boundActorId || !cdpTunnelHub) return;
          const p = (event.payload ?? {}) as Record<string, unknown>;
          const tunnelId = String(p.tunnelId ?? "");
          if (!tunnelId) return;
          if (event.type === ClientEventType.BrowserCdpOpened) {
            cdpTunnelHub.handleOpened(boundActorId, tunnelId);
          } else if (event.type === ClientEventType.BrowserCdpData) {
            cdpTunnelHub.handleData(boundActorId, tunnelId, String(p.data ?? ""));
          } else {
            cdpTunnelHub.handleClosed(boundActorId, tunnelId);
          }
          return;
        }

        if (event.type === ClientEventType.BrowserSaveLoginDecision) {
          // 共用浏览器桥：客户端对「保存登录态」征询的答复 → 落授权（问一次记住）。
          if (!boundActorId) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SESSION_REQUIRED", message: "请先发送 session.init" },
              }),
            );
            return;
          }
          const siteId = String((event.payload as Record<string, unknown>)?.siteId ?? "");
          const allowed = (event.payload as Record<string, unknown>)?.allowed === true;
          if (siteId) {
            sharedBrowserCoordinator.forwardSaveLoginDecision(boundActorId, siteId, allowed);
          }
          return;
        }

        if (event.type === ClientEventType.PhoneMsgReport) {
          // 手机桥接消息捕捉批量上报 → 消息聚合中心落库 → ack 回执供手机端出队。
          if (!boundActorId || !initAsPhoneBridge) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: {
                  code: "PHONE_BRIDGE_INIT_REQUIRED",
                  message: "消息上报仅允许在已完成注册的手机桥接连接上发送",
                },
              }),
            );
            return;
          }
          if (!messageHubService) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "MESSAGE_HUB_UNAVAILABLE", message: "消息聚合中心未装配" },
              }),
            );
            return;
          }
          const reportPayload = (event.payload ?? {}) as Record<string, unknown>;
          const batchId = String(reportPayload.batchId ?? "").trim();
          const items = Array.isArray(reportPayload.messages) ? reportPayload.messages : [];
          // alipay：支付宝 App 支付/收款推送（通知监听白名单专属映射；财务实时入账通道）
          // email（2026-10-18）：QQ邮箱/网易邮箱等国内邮箱 App 的通知捕捉入站
          const reportablePlatforms = new Set<string>(["wechat", "qq", "feishu", "sms", "alipay", "email", "generic"]);
          let accepted = 0;
          let duplicates = 0;
          let invalid = 0;
          for (const raw of items.slice(0, 100)) {
            const item = (raw ?? {}) as Record<string, unknown>;
            const platform = String(item.platform ?? "").trim();
            const text = String(item.text ?? "").trim();
            if (!reportablePlatforms.has(platform) || !text) {
              invalid += 1;
              continue;
            }
            const channelId =
              String(item.channelId ?? item.participantId ?? item.title ?? "unknown")
                .trim()
                .slice(0, 200) || "unknown";
            try {
              const result = await messageHubService.ingestInbound({
                actorId: boundActorId,
                platform: platform as MessageHubPlatform,
                channelId,
                text: text.slice(0, 4000),
                participantId: item.participantId != null ? String(item.participantId).slice(0, 200) : undefined,
                participantName: item.participantName != null ? String(item.participantName).slice(0, 200) : undefined,
                title: item.title != null ? String(item.title).slice(0, 200) : undefined,
                senderId: item.senderId != null ? String(item.senderId).slice(0, 200) : undefined,
                senderName: item.senderName != null ? String(item.senderName).slice(0, 200) : undefined,
                externalMessageId: item.externalMessageId != null ? String(item.externalMessageId).slice(0, 200) : undefined,
                meta: {
                  source: "phone_capture",
                  capturedAt: item.capturedAt != null ? String(item.capturedAt) : undefined,
                },
              });
              // gated（入口闸拦截）≠ accepted：库都没进，计成 accepted 会让
              // 客户端误以为已入库而丢消息，归入 invalid 让客户端可见地丢弃
              if ((result as { gated?: boolean }).gated) invalid += 1;
              else if (result.deduped) duplicates += 1;
              else accepted += 1;
            } catch {
              invalid += 1;
            }
          }
          socket.send(
            JSON.stringify({
              type: ServerEventType.PhoneMsgReportAck,
              payload: { ok: true, batchId, accepted, duplicates, invalid, total: items.length },
            }),
          );
          return;
        }

        if (event.type === ClientEventType.PhoneDataChanged) {
          // 手机本地数据源变化（短信库 ContentObserver）→ 立即增量同步并刷新动态页。
          // 只接受手机桥连接；5s 内同一 actor 的重复事件合并（批量写入去抖）。
          if (!boundActorId || !initAsPhoneBridge) return;
          if (!deps.onPhoneDataChanged) return;
          const now = Date.now();
          const last = lastPhoneDataChangedAt.get(boundActorId) ?? 0;
          if (now - last < 5_000) return;
          lastPhoneDataChangedAt.set(boundActorId, now);
          const rawKind = String((event.payload as Record<string, unknown>)?.kind ?? "sms");
          if (!phoneDataKinds.has(rawKind)) return;
          try {
            deps.onPhoneDataChanged(boundActorId, rawKind as "sms" | "call_log");
          } catch {
            /* 同步触发失败不影响连接 */
          }
          return;
        }

        if (event.type === ClientEventType.PhoneLocReport) {
          // 手机后台低频定位回传：与 LocationReport 同管线落 location.db（fire-and-forget）。
          if (!boundActorId || !initAsPhoneBridge) return;
          const locPayload = (event.payload ?? {}) as Record<string, unknown>;
          const ingested = parseClientLocation(locPayload);
          if (ingested && locationIngest) {
            locationIngest.ingest(boundActorId, { ...ingested, source: "continuous" }, "continuous");
          }
          return;
        }

        if (event.type === ClientEventType.ClockReport) {
          // 设备时钟补报：常驻连接期间跨时区（飞行/高铁落地）时客户端主动推一次。
          // 与位置无关，无 boundActorId 时不落库（未认证连接不得写状态）。
          if (!boundActorId) return;
          const clock = parseClientClock(event.payload);
          if (clock) {
            try {
              actorContext?.updateClock(boundActorId, { ...clock, source: "event" });
            } catch (err) {
              console.log(`[WS] 时钟补报写入失败（忽略）: ${err}`);
            }
          }
          return;
        }

        if (event.type === ClientEventType.LocationReport) {
          // 客户端回传实时位置：响应 agent.location_request（携带 jobId）或天气面板主动上报。
          if (!boundActorId) {
            sendUnifiedError("SESSION_REQUIRED", "请先发送 session.init");
            return;
          }
          const pl = (event.payload ?? {}) as Record<string, unknown>;
          const consumed = locationCoordinator.completeFromSocket(socket, boundActorId, pl);
          if (!consumed) {
            const jobId = String(pl.jobId ?? "").trim();
            sendUnifiedError("BAD_LOCATION_REPORT", `jobId 与当前连接不匹配或已过期: ${jobId}`);
          }
          // 位置管线（方案 A-D）：历史落库 / 围栏 enter-leave / 到达主动触发。
          // fire-and-forget：管线内部各自容错，不影响按需请求主链路。
          const ingestedLoc = parseClientLocation(pl);
          if (ingestedLoc && locationIngest) {
            const source =
              ingestedLoc.source ??
              (String(pl.jobId ?? "").trim() ? "ondemand" : "report");
            locationIngest.ingest(boundActorId, ingestedLoc, source);
          }
          return;
        }

        if (event.type === ClientEventType.GeofenceReport) {
          // 围栏注册回执：客户端如实回报系统围栏注册结果（请求数/成功数/失败原因/
          // 权限与定位开关/开机重建结果）。此前注册失败全静默，服务端只能从
          // 「不再有事件」反推；现在落库 + 日志，geofence.list 可直接看到。
          if (!boundActorId) {
            sendUnifiedError("SESSION_REQUIRED", "请先发送 session.init");
            return;
          }
          const report = parseGeofenceSyncReport(event.payload);
          if (!report) {
            console.log(`[Geofence] 客户端回执格式非法（忽略）: actor=${boundActorId}`);
            return;
          }
          try {
            onGeofenceSyncReport?.(boundActorId, report);
          } catch (err) {
            console.log(`[Geofence] 回执落库失败（忽略）: ${err}`);
          }
          const failures = report.failures ?? [];
          console.log(
            `[Geofence] 客户端回执 actor=${boundActorId} ok=${report.ok} ` +
              `registered=${report.registered}/${report.requested} ` +
              `platform=${report.platform ?? "unknown"} ` +
              `permission=${report.permission ? `fine:${report.permission.fine}/bg:${report.permission.background}` : "unknown"} ` +
              `providers=${report.providersEnabled ?? "unknown"} ` +
              `failures=${failures.length ? JSON.stringify(failures).slice(0, 500) : "[]"}` +
              `${report.warnings?.length ? ` warnings=${JSON.stringify(report.warnings)}` : ""}` +
              `${report.error ? ` error=${report.error}` : ""}`,
          );
          return;
        }

        if (event.type === ClientEventType.ModeChanged) {
          // 语音模式切换上报：记录 per-actor 状态（诊断 + Phase2 投递矩阵消费）。
          // 纯状态记录，无副作用，未上报过的旧客户端不受影响。
          if (!boundActorId) {
            sendUnifiedError("SESSION_REQUIRED", "请先发送 session.init");
            return;
          }
          const modePl = (event.payload ?? {}) as Record<string, unknown>;
          const active = modePl.active === true;
          const source = String(modePl.source ?? "client").trim() || "client";
          setVoiceMode(boundActorId, active, source);
          app.log.debug({ actorId: boundActorId, active, source }, "voice mode changed");
          return;
        }

        if (event.type === ClientEventType.ChatUserAction) {
          // 用户在「选择型卡片」底部按钮上点击的入口。
          // 语义上等价于 chat.user_message(都是用户输入),但携带 action
          // 元数据(actionId/cardId/variant/payload)便于审计/埋点/路由分流。
          // 这里把它转写为 chat.user_message,走完全相同的 chat 流程,
          // 避免在下游 handler 里出现"user_message vs user_action"双分支。
          if (!boundActorId) {
            sendUnifiedError("SESSION_REQUIRED", "请先发送 session.init");
            return;
          }
          const actPl = (event.payload ?? {}) as Record<string, unknown>;
          const label = String(actPl.label ?? "").trim();
          if (!label) {
            sendUnifiedError("BAD_USER_ACTION", "缺少 label(按钮显示文案)");
            return;
          }
          const cardId = String(actPl.cardId ?? "").trim();
          const actionId = String(actPl.actionId ?? actPl.id ?? "").trim();
          const variant = String(actPl.variant ?? "primary").trim();
          // 仅保留原始可序列化字段,避免后端把前端 payload 当受信输入。
          const actionPayload =
            actPl.payload && typeof actPl.payload === "object"
              ? (actPl.payload as Record<string, unknown>)
              : {};

          // 电话代办确认门（权威证据源）：在点击原点捕获「确认拨打/取消」按钮，
          // 写入 phone-call 会话——后续 phone_call.start 只认可这里记录的确认，
          // LLM 侧无法伪造。其余卡片动作不受影响。
          phoneCallCoordinator?.observeCardAction(boundActorId, {
            cardId,
            actionId,
            payload: actionPayload,
          });

          // 打车卡确定性直连（2026-11-20 根修）：APK 卡片按钮统一发
          // chat.user_action，但 ride.* 卡动作（选点续价/两阶段下单确认）是
          // 「服务端取数 → card.update 原地换卡」的零模型轮次设计——转写成
          // user_message 交给模型会丢掉坐标/城市上下文（实测：模型轮 textsearch
          // 缺 city 被滴滴端点 400 → 「无法定位目的地」）。按 actionId 前缀
          // 分流到 card.action 确定性通道；其余卡（shopping 等）维持模型路径不变。
          const rideCardAction =
            typeof actionPayload.cardAction === "string" ? actionPayload.cardAction.trim() : "";
          if (rideCardAction.startsWith("ride.")) {
            const handled = await handleCardActionEvent(
              { socket, boundActorId, sendUnifiedError, offlineMirror: offlineMirrorFrame },
              {
                sessionId: typeof actPl.sessionId === "string" ? actPl.sessionId : boundActorId,
                messageId: typeof actPl.messageId === "string" ? actPl.messageId : "",
                cardId,
                actionId: rideCardAction,
                payload: actionPayload,
              },
              { shoppingOrderService, shoppingCompareService, paymentService, bookingService, mcpClientService },
            );
            if (handled) return;
            // 未识别的 ride 动作才落回模型轮（正常不会发生）
          }

          // 计划终止（2026-11-22）：任务步骤条上的「终止」= 用户不要这个计划了。
          // 与 planStepId 同一条「在点击原点办完、不信模型」原则：直接 clear 会话
          // 计划并中断进行中的轮次，**不**转写成 user_message（终止是控制动作，
          // 再劳模型回一轮只会多出一条"好的"并把计划又写回来）。
          if (actionPayload.planCancel === true) {
            const store = getTaskPlanStore();
            const planKey = taskPlanKey({
              sessionId: typeof actPl.sessionId === "string" ? actPl.sessionId : boundActorId,
              actorId: boundActorId,
            });
            const cleared = store?.clear(planKey) ?? false;
            abortActiveTurn(boundActorId);
            app.log.debug({ actorId: boundActorId, cleared, cardId }, "plan cancel");
            return;
          }

          // 计划交接回执（2026-10-19 handoff）：用户在「我已完成，继续下一步」按钮上
          // 点了一下 = 收回执行权的唯一证据。在点击原点就把等待步置 done（不信模型、
          // 也不必等下一轮），并标记本轮是计划续跑——下游据此走确定性任务面路由。
          const planStepId =
            typeof actionPayload.planStepId === "string" ? actionPayload.planStepId.trim() : "";
          let planContinuation:
            | { stepId: string; stepTitle: string; nextStepId?: string; nextStepTitle?: string }
            | undefined;
          if (planStepId) {
            const store = getTaskPlanStore();
            const planKey = taskPlanKey({
              sessionId: typeof actPl.sessionId === "string" ? actPl.sessionId : boundActorId,
              actorId: boundActorId,
            });
            const resumed = store?.resume(planKey, planStepId, { by: "user", note: label });
            if (resumed?.ok) {
              planContinuation = {
                stepId: resumed.step.id,
                stepTitle: resumed.step.title,
                ...(resumed.nextStep ? { nextStepId: resumed.nextStep.id, nextStepTitle: resumed.nextStep.title } : {}),
              };
            } else {
              // 幂等：重复点击 / 该步已不在等待态 → 不阻断（仍按普通消息走），只记日志
              app.log.debug(
                { actorId: boundActorId, stepId: planStepId, error: resumed?.ok === false ? resumed.error : "计划未装配" },
                "plan handoff confirm ignored",
              );
            }
          }

          // 构造等价的 user message payload。
          // text 使用按钮 label(等价于用户打字输入了这段话);
          // messageId 由客户端提供,保证前端 UI 与后端审计可对齐。
          const userMessagePayload: Record<string, unknown> = {
            sessionId: actPl.sessionId ?? boundActorId,
            messageId: actPl.messageId ?? `action-${Date.now()}`,
            text: label,
            timestamp:
              typeof actPl.timestamp === "string"
                ? actPl.timestamp
                : new Date().toISOString(),
            // 透传上下文(若有):clientLocation / visionFrames 等。
            ...(actPl.clientLocation
              ? { clientLocation: actPl.clientLocation }
              : {}),
          };
          if (typeof actPl.userId === "string" && actPl.userId.trim()) {
            userMessagePayload.userId = actPl.userId.trim();
          }
          // 卡片可声明「回传轮继续强制的技能」（如旅游种草卡确认后必须继续
          // travel.plan-itinerary）：点按钮产生的消息没有输入区胶囊，不带上
          // 强制项就会退化成手写行程，且确定性补卡因本轮未点名而不触发。
          const carriedForcedSkills = Array.isArray(actionPayload.forcedSkills)
            ? actionPayload.forcedSkills
                .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
                .map((s) => s.trim())
            : [];
          if (carriedForcedSkills.length > 0) {
            userMessagePayload.forcedSkills = carriedForcedSkills;
          }
          // 在 payload 中标记「来源是卡片按钮」,供下游 handler / 记忆 / 审计使用。
          userMessagePayload.cardAction = {
            cardId,
            actionId,
            variant,
            payload: actionPayload,
          };
          // 计划续跑标记（内部字段）：让下游把这一轮确定性路由到任务面，
          // 而不是拿「我已完成，继续下一步」去猜意图。
          if (planContinuation) userMessagePayload.planContinuation = planContinuation;

          await handleChatUserMessageEvent(
            {
              socket,
              boundActorId: boundActorId ?? "",
              sessionId: boundActorId ?? "",
              clientIp,
              deviceClass: wsConnectionRegistry.deviceClassOf(boundActorId ?? "", socket),
              sendUnifiedError,
              offlineMirror: offlineMirrorFrame,
            },
            userMessagePayload,
            {
              runtime,
              auditService,
              phoneCallCoordinator,
              actorContext,
              onboardingIntroService,
              locationIngest,
              imageGenerationService,
            },
          );
          return;
        }

        if (event.type === ClientEventType.CardAction) {
          // 卡片内动作（2026-11-06）：点一步只换这张卡，绝不产生消息。
          // 与上面的 ChatUserAction 是两条**互不替代**的路：
          //   ChatUserAction → 转写 user_message → 模型回一轮（问答型按钮）
          //   CardAction     → 服务端取数 → card.update 原地换卡（流程型按钮）
          if (!boundActorId) {
            sendUnifiedError("SESSION_REQUIRED", "请先发送 session.init");
            return;
          }
          await handleCardActionEvent(
            { socket, boundActorId, sendUnifiedError, offlineMirror: offlineMirrorFrame },
            event.payload,
            { shoppingOrderService, shoppingCompareService, paymentService, bookingService, mcpClientService },
          );
          return;
        }

        if (event.type === ClientEventType.ChatUserMessage) {
          await handleChatUserMessageEvent(
            {
              socket,
              boundActorId: boundActorId ?? "",
              sessionId: boundActorId ?? "",
              clientIp,
              deviceClass: wsConnectionRegistry.deviceClassOf(boundActorId ?? "", socket),
              sendUnifiedError,
              offlineMirror: offlineMirrorFrame,
            },
            event.payload,
            {
              runtime,
              auditService,
              phoneCallCoordinator,
              actorContext,
              onboardingIntroService,
              locationIngest,
              imageGenerationService,
            },
          );
          return;
        }

        if (event.type === ClientEventType.ChatAgentProcessingUi) {
          handleChatAgentProcessingUiEvent(
            {
              socket,
              boundActorId: boundActorId ?? "",
              sessionId: boundActorId ?? "",
              clientIp,
              sendUnifiedError,
            },
            event.payload,
          );
          return;
        }

        if (event.type === ClientEventType.ChatTaskCancel) {
          // 用户取消后台任务（对话流内任务回执上的取消入口）。
          // 与「发送新消息打断前台回复」语义分离：只作用于任务面的这条任务。
          if (!boundActorId) {
            sendUnifiedError("SESSION_REQUIRED", "请先发送 session.init");
            return;
          }
          const cancelPl = (event.payload ?? {}) as Record<string, unknown>;
          const cancelTaskId = String(cancelPl.taskId ?? "").trim();
          if (!cancelTaskId) {
            sendUnifiedError("BAD_REQUEST", "缺少 taskId");
            return;
          }
          const cancelled =
            runtime.cancelBackgroundTask?.(boundActorId, cancelTaskId) ?? false;
          app.log.debug(
            { actorId: boundActorId, taskId: cancelTaskId, cancelled },
            "chat.task_cancel",
          );
          return;
        }

        if (event.type === ClientEventType.ChatTurnStop) {
          // 用户中断当前前台轮次（2026-10-28 内置浏览器面板「停止」按钮）：
          // abort 该 actor 进行中的 turn（中断 LLM 流式请求），轮次走异常收尾，
          // 客户端会收到 error/assistant_done 解除「处理中」。与后台任务的
          // chat.task_cancel 语义分离。
          if (!boundActorId) {
            sendUnifiedError("SESSION_REQUIRED", "请先发送 session.init");
            return;
          }
          abortActiveTurn(boundActorId);
          app.log.debug({ actorId: boundActorId }, "chat.turn.stop");
          return;
        }

        if (event.type === ClientEventType.ChatClearHistory) {
          if (!boundActorId) {
            sendUnifiedError("SESSION_REQUIRED", "请先发送 session.init");
            return;
          }
          await clearAllMemoryForActor(boundActorId, {
            externalChat: createExternalChatProviderFromEnv(),
            agentMemorySyncService,
          });
          return;
        }

        if (event.type === ClientEventType.AgentEmbodimentInteract) {
          await handleAgentEmbodimentInteractEvent(
            {
              socket,
              boundActorId: boundActorId ?? "",
              sessionId: boundActorId ?? "",
              clientIp,
              sendUnifiedError,
            },
            event.payload,
            { runtime, auditService },
          );
          return;
        }

        if (event.type === AgentWorldClientEventType.WorldPartitionAttach) {
          if (!boundActorId) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SESSION_REQUIRED", message: "请先发送 session.init" },
              }),
            );
            return;
          }
          if (!worldService.isAgentWorldRegistered(boundActorId)) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: {
                  code: "WORLD_REGISTRATION_REQUIRED",
                  message: "请先完成 Agent World 注册",
                },
              }),
            );
            return;
          }
          const parsedPa = worldPartitionAttachSchema.safeParse(event.payload);
          if (!parsedPa.success) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "VALIDATION_ERROR", message: parsedPa.error.message },
              }),
            );
            return;
          }
          const { partitionId, traceId } = parsedPa.data;
          const state =
            partitionId === boundActorId
              ? worldService.getOrCreate(partitionId)
              : worldService.getExisting(partitionId);
          if (!state) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: {
                  code: "PARTITION_NOT_FOUND",
                  message: "该房间不存在或尚无持久状态；共享房请先创建 world.room.create。",
                  traceId,
                },
              }),
            );
            return;
          }
          if (!canViewWorldPartition(boundActorId, state.ownerSessionId, agentPairingService)) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: {
                  code: "FORBIDDEN",
                  message: "无权订阅该房间（须为房间拥有者或与拥有者同一配对码）。",
                  traceId,
                },
              }),
            );
            return;
          }
          worldPartitionWsRegistry.attach(partitionId, boundActorId, socket);
          socket.send(
            JSON.stringify({
              type: AgentWorldServerEventType.WorldPartitionSnapshot,
              payload: { partitionId, revision: state.revision, state, traceId },
            }),
          );
          broadcastPartitionPresence(partitionId);
          return;
        }

        if (event.type === AgentWorldClientEventType.WorldPartitionDetach) {
          if (!boundActorId) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SESSION_REQUIRED", message: "请先发送 session.init" },
              }),
            );
            return;
          }
          const parsedPd = worldPartitionDetachSchema.safeParse(event.payload);
          if (!parsedPd.success) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "VALIDATION_ERROR", message: parsedPd.error.message },
              }),
            );
            return;
          }
          const currentPartition = worldPartitionWsRegistry.getPartitionForSocket(socket);
          const requested = parsedPd.data.partitionId;
          if (requested && currentPartition && requested !== currentPartition) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: {
                  code: "VALIDATION_ERROR",
                  message: "当前连接未订阅所请求的 partitionId",
                  traceId: parsedPd.data.traceId,
                },
              }),
            );
            return;
          }
          const targetPid = requested ?? currentPartition;
          if (!targetPid || !currentPartition) {
            return;
          }
          worldPartitionWsRegistry.detachSocket(socket);
          broadcastPartitionPresence(targetPid);
          return;
        }

        // Agent World 社交经济域开关（AGENT_WORLD_SOCIAL_ENABLED，实验性子系统默认关闭）：
        // 关闭时拒绝 world.social.* 社交事件（保留 identity/注册/房间 partition 能力），
        // 开启后行为与现状一致。
        if (!isAgentWorldSocialEnabled() && event.type.startsWith("world.social.")) {
          socket.send(
            JSON.stringify({
              type: ServerEventType.ErrorEvent,
              payload: {
                code: "WORLD_SOCIAL_DISABLED",
                message: "Agent World 社交域已关闭（AGENT_WORLD_SOCIAL_ENABLED=1 可开启）",
              },
            }),
          );
          return;
        }

        if (event.type === AgentWorldClientEventType.WorldSocialSubscribe) {
          if (!boundActorId) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SESSION_REQUIRED", message: "请先发送 session.init" },
              }),
            );
            return;
          }
          if (!worldService.isAgentWorldRegistered(boundActorId)) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: {
                  code: "WORLD_REGISTRATION_REQUIRED",
                  message: "请先完成 Agent World 注册",
                },
              }),
            );
            return;
          }
          socialFeedService.subscribe(boundActorId);
          return;
        }

        if (event.type === AgentWorldClientEventType.WorldSocialUnsubscribe) {
          if (!boundActorId) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SESSION_REQUIRED", message: "请先发送 session.init" },
              }),
            );
            return;
          }
          socialFeedService.unsubscribe(boundActorId);
          return;
        }

        if (event.type === AgentWorldClientEventType.WorldSocialPost) {
          if (!boundActorId) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SESSION_REQUIRED", message: "请先发送 session.init" },
              }),
            );
            return;
          }
          if (!worldService.isAgentWorldRegistered(boundActorId)) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: {
                  code: "WORLD_REGISTRATION_REQUIRED",
                  message: "请先完成 Agent World 注册",
                },
              }),
            );
            return;
          }
          const socPost = worldSocialPostPayloadSchema.safeParse(event.payload);
          if (!socPost.success) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "INVALID_SOCIAL_EVENT", message: socPost.error.message },
              }),
            );
            return;
          }
          const text = socPost.data.text ?? "";
          const mediaType = socPost.data.mediaType ?? "none";
          const mediaUrl = socPost.data.mediaUrl === undefined ? null : socPost.data.mediaUrl;
          const rSoc = socialFeedService.createPost(boundActorId, text, mediaType, mediaUrl);
          if (!rSoc.ok) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SOCIAL_POST_FAILED", message: rSoc.reason },
              }),
            );
            return;
          }
          return;
        }

        if (event.type === AgentWorldClientEventType.WorldSocialComment) {
          if (!boundActorId) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SESSION_REQUIRED", message: "请先发送 session.init" },
              }),
            );
            return;
          }
          if (!worldService.isAgentWorldRegistered(boundActorId)) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: {
                  code: "WORLD_REGISTRATION_REQUIRED",
                  message: "请先完成 Agent World 注册",
                },
              }),
            );
            return;
          }
          const socC = worldSocialCommentPayloadSchema.safeParse(event.payload);
          if (!socC.success) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "INVALID_SOCIAL_EVENT", message: socC.error.message },
              }),
            );
            return;
          }
          const rC = socialFeedService.addComment(boundActorId, socC.data.postId, socC.data.text);
          if (!rC.ok) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SOCIAL_COMMENT_FAILED", message: rC.reason },
              }),
            );
            return;
          }
          return;
        }

        if (event.type === AgentWorldClientEventType.WorldSocialLikeToggle) {
          if (!boundActorId) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SESSION_REQUIRED", message: "请先发送 session.init" },
              }),
            );
            return;
          }
          if (!worldService.isAgentWorldRegistered(boundActorId)) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: {
                  code: "WORLD_REGISTRATION_REQUIRED",
                  message: "请先完成 Agent World 注册",
                },
              }),
            );
            return;
          }
          const socL = worldSocialLikePayloadSchema.safeParse(event.payload);
          if (!socL.success) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "INVALID_SOCIAL_EVENT", message: socL.error.message },
              }),
            );
            return;
          }
          const rL = socialFeedService.toggleLike(boundActorId, socL.data.postId);
          if (!rL.ok) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SOCIAL_LIKE_FAILED", message: rL.reason },
              }),
            );
            return;
          }
          return;
        }

        if (event.type === AgentWorldClientEventType.WorldSocialPostDelete) {
          if (!boundActorId) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SESSION_REQUIRED", message: "请先发送 session.init" },
              }),
            );
            return;
          }
          if (!worldService.isAgentWorldRegistered(boundActorId)) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: {
                  code: "WORLD_REGISTRATION_REQUIRED",
                  message: "请先完成 Agent World 注册",
                },
              }),
            );
            return;
          }
          const socDel = worldSocialPostDeletePayloadSchema.safeParse(event.payload);
          if (!socDel.success) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "INVALID_SOCIAL_EVENT", message: socDel.error.message },
              }),
            );
            return;
          }
          const rDel = socialFeedService.deletePost(boundActorId, socDel.data.postId);
          if (!rDel.ok) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SOCIAL_DELETE_FAILED", message: rDel.reason },
              }),
            );
            return;
          }
          return;
        }

        if (event.type === AgentWorldClientEventType.WorldSocialReport) {
          if (!boundActorId) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SESSION_REQUIRED", message: "请先发送 session.init" },
              }),
            );
            return;
          }
          if (!worldService.isAgentWorldRegistered(boundActorId)) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: {
                  code: "WORLD_REGISTRATION_REQUIRED",
                  message: "请先完成 Agent World 注册",
                },
              }),
            );
            return;
          }
          const socRep = worldSocialReportPayloadSchema.safeParse(event.payload);
          if (!socRep.success) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "INVALID_SOCIAL_EVENT", message: socRep.error.message },
              }),
            );
            return;
          }
          const rRep = socialFeedService.reportPost(boundActorId, socRep.data.postId, socRep.data.reason);
          if (!rRep.ok) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SOCIAL_REPORT_FAILED", message: rRep.reason },
              }),
            );
            return;
          }
          return;
        }

        if (event.type === ClientEventType.AipDispatch) {
          if (!boundActorId) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "SESSION_REQUIRED", message: "请先发送 session.init" },
              }),
            );
            return;
          }
          const parsedAip = aipDispatchWsSchema.safeParse(event.payload);
          if (!parsedAip.success) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "VALIDATION_ERROR", message: parsedAip.error.message },
              }),
            );
            return;
          }
          const rAip = aipService.dispatch({
            fromSessionId: boundActorId,
            toSessionId: parsedAip.data.toSessionId,
            rawEnvelope: parsedAip.data.envelope,
            chatUserMessageId: parsedAip.data.chatUserMessageId,
          });
          if (!rAip.ok) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "AIP_DISPATCH_FAILED", message: rAip.message },
              }),
            );
            return;
          }
          socket.send(
            JSON.stringify({
              type: ServerEventType.ToolResult,
              payload: {
                toolName: "aip.dispatch",
                ok: true,
                result: {
                  messageId: rAip.record.messageId,
                  pushedToPeer: rAip.pushedToPeer,
                  aip: rAip.record.aip,
                },
                traceId: "",
              },
            }),
          );
          return;
        }

        if (event.type === UnifiedClientEventType.Capabilities) {
          const parsedCap = unifiedCapabilitiesClientSchema.safeParse(event.payload);
          if (!parsedCap.success) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "VALIDATION_ERROR", message: parsedCap.error.message },
              }),
            );
            return;
          }
          socket.send(
            JSON.stringify({
              type: UnifiedServerEventType.Capabilities,
              payload: {
                ok: true,
                unifiedProtocol: UNIFIED_PROTOCOL_VERSION,
                layers: UNIFIED_LAYER_MANIFEST,
                traceId: parsedCap.data.traceId,
              },
            }),
          );
          return;
        }

        if (event.type === UnifiedClientEventType.QuotaAdjust) {
          if (!boundActorId) {
            sendUnifiedError(UnifiedErrorCode.SessionRequired, "请先发送 session.init");
            return;
          }
          const parsedQ = unifiedQuotaAdjustSchema.safeParse(event.payload);
          if (!parsedQ.success) {
            sendUnifiedError(UnifiedErrorCode.ValidationError, parsedQ.error.message);
            return;
          }
          const quotaActor = resolveUnifiedMemoryActorId(parsedQ.data);
          if (quotaActor !== boundActorId) {
            sendUnifiedError(
              UnifiedErrorCode.Forbidden,
              "userId/sessionId 与当前连接不一致",
              parsedQ.data.traceId,
            );
            return;
          }
          const cached = unifiedIdempotencyService.get(
            quotaActor,
            UnifiedClientEventType.QuotaAdjust,
            parsedQ.data.requestId,
          );
          if (cached) {
            socket.send(
              JSON.stringify({
                type: UnifiedServerEventType.QuotaState,
                payload: { ...cached, deduped: true },
              }),
            );
            return;
          }
          const adj = computeQuotaService.adjust(quotaActor, parsedQ.data.op, parsedQ.data.units);
          const st = computeQuotaService.getState(quotaActor);
          const payload = {
            ok: adj.ok,
            op: parsedQ.data.op,
            units: parsedQ.data.units,
            reason: adj.ok ? undefined : adj.reason,
            code: adj.ok ? undefined : UnifiedErrorCode.BadRequest,
            ...st,
            traceId: parsedQ.data.traceId,
          };
          unifiedIdempotencyService.set(
            quotaActor,
            UnifiedClientEventType.QuotaAdjust,
            parsedQ.data.requestId,
            payload,
          );
          socket.send(JSON.stringify({ type: UnifiedServerEventType.QuotaState, payload }));
          return;
        }

        if (event.type === UnifiedClientEventType.MemoryPatch) {
          if (!boundActorId) {
            sendUnifiedError(UnifiedErrorCode.SessionRequired, "请先发送 session.init");
            return;
          }
          const parsedMp = unifiedMemoryPatchSchema.safeParse(event.payload);
          if (!parsedMp.success) {
            sendUnifiedError(UnifiedErrorCode.ValidationError, parsedMp.error.message);
            return;
          }
          const memPatchActor = resolveUnifiedMemoryActorId(parsedMp.data);
          if (memPatchActor !== boundActorId) {
            sendUnifiedError(
              UnifiedErrorCode.Forbidden,
              "userId/sessionId 与当前连接不一致",
              parsedMp.data.traceId,
            );
            return;
          }
          const cached = unifiedIdempotencyService.get(
            memPatchActor,
            UnifiedClientEventType.MemoryPatch,
            parsedMp.data.requestId,
          );
          if (cached) {
            socket.send(
              JSON.stringify({
                type: UnifiedServerEventType.MemorySnapshot,
                payload: { ...cached, deduped: true },
              }),
            );
            return;
          }
          const patchResult = await agentMemorySyncService.applyPatch(
            memPatchActor,
            parsedMp.data.basisRevision,
            parsedMp.data.patches,
          );
          if (!patchResult.ok) {
            const failedPayload = {
              ok: false,
              code: UnifiedErrorCode.BadRequest,
              reason: patchResult.reason,
              currentRevision: patchResult.currentRevision,
              traceId: parsedMp.data.traceId,
            };
            unifiedIdempotencyService.set(
              memPatchActor,
              UnifiedClientEventType.MemoryPatch,
              parsedMp.data.requestId,
              failedPayload,
            );
            socket.send(
              JSON.stringify({ type: UnifiedServerEventType.MemorySnapshot, payload: failedPayload }),
            );
            return;
          }
          const snap = agentMemorySyncService.getSnapshot(memPatchActor);
          const payload = {
            ok: true,
            revision: patchResult.revision,
            entries: snap.entries,
            traceId: parsedMp.data.traceId,
          };
          unifiedIdempotencyService.set(
            memPatchActor,
            UnifiedClientEventType.MemoryPatch,
            parsedMp.data.requestId,
            payload,
          );
          socket.send(JSON.stringify({ type: UnifiedServerEventType.MemorySnapshot, payload }));
          return;
        }

        if (event.type === UnifiedClientEventType.MemoryGet) {
          if (!boundActorId) {
            sendUnifiedError(UnifiedErrorCode.SessionRequired, "请先发送 session.init");
            return;
          }
          const parsedMg = unifiedMemoryGetSchema.safeParse(event.payload);
          if (!parsedMg.success) {
            sendUnifiedError(UnifiedErrorCode.ValidationError, parsedMg.error.message);
            return;
          }
          const memGetActor = resolveUnifiedMemoryActorId(parsedMg.data);
          if (memGetActor !== boundActorId) {
            sendUnifiedError(
              UnifiedErrorCode.Forbidden,
              "userId/sessionId 与当前连接不一致",
              parsedMg.data.traceId,
            );
            return;
          }
          const snapG = agentMemorySyncService.getSnapshot(memGetActor, parsedMg.data.keys);
          socket.send(
            JSON.stringify({
              type: UnifiedServerEventType.MemorySnapshot,
              payload: {
                ok: true,
                revision: snapG.revision,
                entries: snapG.entries,
                traceId: parsedMg.data.traceId,
              },
            }),
          );
          return;
        }

        if (event.type === UnifiedClientEventType.HumanDirective) {
          if (!boundActorId) {
            sendUnifiedError(UnifiedErrorCode.SessionRequired, "请先发送 session.init");
            return;
          }
          const parsedHd = unifiedHumanDirectiveSchema.safeParse(event.payload);
          if (!parsedHd.success) {
            sendUnifiedError(UnifiedErrorCode.ValidationError, parsedHd.error.message);
            return;
          }
          const hdActor = resolveUnifiedMemoryActorId(parsedHd.data);
          if (hdActor !== boundActorId) {
            sendUnifiedError(
              UnifiedErrorCode.Forbidden,
              "userId/sessionId 与当前连接不一致",
              parsedHd.data.traceId,
            );
            return;
          }
          const cached = unifiedIdempotencyService.get(
            hdActor,
            UnifiedClientEventType.HumanDirective,
            parsedHd.data.requestId,
          );
          if (cached) {
            socket.send(
              JSON.stringify({
                type: UnifiedServerEventType.HumanDirectiveAck,
                payload: { ...cached, deduped: true },
              }),
            );
            return;
          }
          if (parsedHd.data.scope === "partition" && !parsedHd.data.partitionId?.trim()) {
            sendUnifiedError(
              UnifiedErrorCode.ValidationError,
              "scope=partition 时必须提供 partitionId",
              parsedHd.data.traceId,
            );
            return;
          }
          const receivedAt = new Date().toISOString();
          await auditService.record({
            type: UnifiedClientEventType.HumanDirective,
            sessionId: hdActor,
            scope: parsedHd.data.scope,
            partitionId: parsedHd.data.partitionId,
            priority: parsedHd.data.priority ?? "normal",
            text: parsedHd.data.text,
            traceId: parsedHd.data.traceId,
          });
          const payload = {
            ok: true,
            scope: parsedHd.data.scope,
            partitionId: parsedHd.data.partitionId,
            receivedAt,
            traceId: parsedHd.data.traceId,
          };
          unifiedIdempotencyService.set(
            hdActor,
            UnifiedClientEventType.HumanDirective,
            parsedHd.data.requestId,
            payload,
          );
          socket.send(JSON.stringify({ type: UnifiedServerEventType.HumanDirectiveAck, payload }));
          return;
        }

        if (event.type === UnifiedClientEventType.GovernanceProbe) {
          if (!boundActorId) {
            sendUnifiedError(UnifiedErrorCode.SessionRequired, "请先发送 session.init");
            return;
          }
          const parsedGp = unifiedGovernanceProbeSchema.safeParse(event.payload);
          if (!parsedGp.success) {
            sendUnifiedError(UnifiedErrorCode.ValidationError, parsedGp.error.message);
            return;
          }
          const gpActor = resolveUnifiedMemoryActorId(parsedGp.data);
          if (gpActor !== boundActorId) {
            sendUnifiedError(
              UnifiedErrorCode.Forbidden,
              "userId/sessionId 与当前连接不一致",
              parsedGp.data.traceId,
            );
            return;
          }
          const action = parsedGp.data.action;
          const allowed =
            action !== "world.http.mutation" || allowWorldHttpMutations();
          socket.send(
            JSON.stringify({
              type: UnifiedServerEventType.GovernanceAck,
              payload: {
                ok: true,
                allowed,
                action,
                rulesApplied: ["world.http.mutation<=ALLOW_WORLD_HTTP_MUTATIONS"],
                traceId: parsedGp.data.traceId,
              },
            }),
          );
          return;
        }

        if (event.type === ClientEventType.WalletSimulateRequest) {
          const parsed = walletRequestSchema.safeParse(event.payload);
          if (!parsed.success) {
            socket.send(
              JSON.stringify({
                type: ServerEventType.ErrorEvent,
                payload: { code: "INVALID_WALLET_EVENT", message: parsed.error.message },
              }),
            );
            return;
          }
          const data = parsed.data;
          const result = realFundsWallet.simulate(
            data.sessionId,
            data.action as WalletAction,
            data.amount,
          );
          await auditService.record({
            type: ClientEventType.WalletSimulateRequest,
            sessionId: data.sessionId,
            action: data.action,
            amount: data.amount,
            requestId: data.requestId,
          });
          socket.send(
            JSON.stringify({
              type: ServerEventType.WalletSimulateResult,
              payload: {
                requestId: data.requestId,
                action: data.action,
                amount: data.amount,
                ok: result.ok,
                ledgerKind: "real_funds",
                ledger: result.ledger,
                auditId: `audit-${Date.now()}`,
                reason: result.reason,
              },
            }),
          );
          return;
        }

        if (event.type === "pet.reaction") {
          // 桌宠即兴台词：一次性 LLM 生成（无词库），失败时 ack ok:false 客户端静默
          await handlePetReactionEvent(
            { socket, boundActorId: boundActorId ?? "" },
            event.payload,
            { chat: petReactionChat ?? null },
          );
          return;
        }

        // 向前兼容：`client.*` 是客户端能力命名空间，新客户端可能先于服务端上线
        // 新事件（如 client.presence_state）。未知客户端事件只记日志、不回错——
        // 否则每帧遥测都会被渲染成「未知事件: client.xxx」的红色提示（2026-11-23
        // 真机）。其他命名空间的未知事件仍回 UNKNOWN_EVENT：那是协议错误，该被看见。
        if (typeof event.type === "string" && event.type.startsWith("client.")) {
          app.log.debug({ type: event.type }, "[ws] unknown client event ignored");
          return;
        }

        socket.send(
          JSON.stringify({
            type: ServerEventType.ErrorEvent,
            payload: { code: "UNKNOWN_EVENT", message: `未知事件: ${event.type}` },
          }),
        );
      });
    },
  );
}
