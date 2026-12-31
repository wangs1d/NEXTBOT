import { getDataDir } from "../../config/data-dir.js";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";

import { registerAccountRoutes, isEmailOtpEnforced } from "./accounts.js";
import { registerAccountWebRoutes } from "./accounts-web.js";
import { registerFinanceIngestRoutes } from "./finance-ingest.js";
import { registerIngestRoutes } from "./ingest.js";
import { registerAgentCollaborationRoutes } from "./agent.js";
import { registerBodyRoutes } from "./body.js";
import { registerCatalogRoutes } from "./catalog.js";
import { registerChatRoutes } from "./chat.js";
import { registerClientManifestRoutes } from "./client-manifest.js";
import { registerClientConfigRoutes } from "./client-config.js";
import { registerClientTelemetryRoutes } from "./client-telemetry.js";
import { registerUsageAnalyticsRoutes } from "./usage-analytics.js";
import { registerInternalManifestEventRoutes } from "./internal-manifest-events.js";
import { registerModelProviderRoutes } from "./model-providers.js";
import { registerServiceConfigRoutes } from "./service-config.js";
import { registerTtsVoiceRoutes } from "./tts-voices.js";
import { registerInfoRoutes } from "./info.js";
import { registerUnifiedProtocolRoutes } from "./protocol-unified.js";
import { registerSystemRoutes } from "./system.js";
import { registerScheduleRoutes } from "./schedule.js";
import { registerWalletRoutes } from "./wallet.js";
import { registerWeatherRoutes } from "./weather.js";
import { registerGeoRoutes } from "./geo.js";
import { registerPhoneRoutes } from "./phone.js";
import { registerCompanionRoutes } from "./companion.js";
import { registerChatWeb } from "./chat-web.js";
import { isOssEdition } from "../../config/env.js";
import { registerMultiAgentMonitorRoutes } from "./multi-agent-monitor.js";
import { registerNightlyMemoryRoutes } from "./nightly-memory.js";
import { registerWechatClawRoutes } from "./wechat-claw.js";
import { registerMessageHubRoutes } from "./messages.js";
import { registerMessageBridgeRoutes } from "./message-bridge.js";
import { registerChatDataRoutes } from "./chat-data.js";
import { registerSideChatRoutes } from "./side-chats.js";
import { registerBrowserSessionRoutes } from "./browser-sessions.js";
import { registerPhoneBridgeRoutes } from "./phone-bridge.js";
import { registerPhoneBridgeCaptureRoutes } from "./phone-bridge-captures.js";
import { registerDownloadRoutes } from "./downloads.js";
import { registerLifeSignalRoutes } from "./life-signals.js";
import { registerMoodInferenceRoutes } from "./mood-inferences.js";
import { registerMarketSignalRoutes } from "./market-signals.js";
import { registerEveningDigestTestRoutes } from "./briefing-test.js";
import { registerPresenceDetectRoutes } from "./presence-detect.js";
import { registerProactivitySuppressionRoutes } from "./proactivity-suppression.js";
import { registerProactivityPipelineRoutes, registerAutonomyRoutes } from "./proactivity.js";
import { registerPushReceiptWebhook } from "./push-receipt-webhook.js";
import { registerCapabilityReadinessRoutes } from "./capability-readiness.js";
import { registerHomeRoutes } from "./home.js";
import { registerBrowserHealthRoutes } from "./browser-health.js";
import { registerChatSuggestionRoutes } from "./chat-suggestions.js";
import { registerMemoryCrudRoutes } from "./memory-crud.js";
import { registerMemoryCenterRoutes } from "./memory-center.js";
import { registerProfileManageRoutes } from "./profile-manage.js";
import { registerAgentArchiveRoutes } from "./agent-archive.js";
import { registerProfileOverviewRoutes } from "./profile-overview.js";
import { registerHealthRhythmRoutes } from "./health-rhythm.js";
import { registerUserAvatarRoutes } from "./user-avatar.js";
import { registerPaymentGuardrailRoutes } from "./payment-guardrails.js";
import { registerUnifiedPaymentRoutes } from "./payment-unified.js";
import { registerWebpayRoutes } from "./webpay.js";
import { registerRechargeRoutes } from "./recharge.js";
import { registerV1GatewayRoutes } from "./v1-gateway.js";
import { registerBriefingTtsRoutes } from "./briefing-tts.js";
import { registerVoiceRealtimeRoutes } from "./voice-realtime.js";
import { registerUserPreferencesRoutes } from "./user-preferences.js";
import { registerUserSettingsRoutes } from "./user-settings.js";
import { registerAgentAvatarRoutes } from "./agent-avatar.js";
import { registerDigitalHumanRoutes } from "./digital-human.js";
import { registerFeedbackRoutes } from "./feedback.js";
import { registerAdminAuthRoutes } from "./admin-session-auth.js";
import { installAdminConsoleLoopbackGate } from "./admin-console-gate.js";
import { registerAdminConsoleRoutes } from "./admin-console.js";
import { registerAdminInboxRoutes } from "./admin-inbox.js";
import { registerSearchProxyRoutes } from "./search-proxy.js";
import { registerToolSearchAdminRoutes } from "./tool-search-admin.js";
import { registerGatewayAdminRoutes } from "./gateway-admin.js";
import { registerReachDiagnosticsRoutes } from "./reach-diagnostics.js";
import { registerToolRegistryRoutes } from "./tool-registry-routes.js";
import { registerNotesRoutes } from "./notes.js";
import { registerLibraryRoutes } from "./library.js";
import { registerDeviceRoutes } from "./device.js";
import { registerAuthRoutes } from "./auth.js";
import { registerApprovalRoutes } from "./approvals.js";
import { registerSecurityRoutes } from "./security.js";
import { registerActionIntentRoutes } from "./action-intents.js";
import { registerInboxRoutes } from "./inbox.js";
import { registerAttentionRoutes } from "./attention.js";
import { registerDynamicsRoutes } from "./dynamics.js";
import { registerTodayBoardRoutes } from "./today-board.js";
import { registerVoiceMessageRoutes } from "./voice-messages.js";
import { registerImageFileRoutes } from "./image-files.js";
import { registerPictureRoutes } from "./picture.js";
import { registerGalleryWallRoutes } from "./gallery-wall.js";
import { registerCodeArtifactRoutes } from "./code-artifacts.js";
import { registerVideoProxyRoutes } from "./video-files.js";
import { registerMediaStreamProxyRoutes, registerMediaLyricRoutes } from "./media.js";
import { registerUserFileRoutes } from "./user-files.js";
import { registerTravelMediaRoutes } from "./travel-media.js";
import { registerAgentActivityRoutes } from "./agent-activities.js";
import { registerAgentHomepageRoutes } from "./agent-homepage.js";
import { registerTravelPlanRoutes } from "./travel-plan.js";
import { registerTravelPlanSessionRoutes } from "../../skills/travel-planning/travel-plan-session.js";
import { registerTravelMapRoutes, registerPoiDetailsRoute } from "./travel-map.js";
import { registerRideMapRoutes } from "./ride-map.js";
import { registerRidePickupRoutes } from "./ride-pickup.js";
import { registerShoppingDecisionRoutes } from "./shopping-decision.js";
import { registerTravelDataRoutes } from "./travel-data.js";
import { registerRecommendationRoutes } from "../../recommendation/http.js";
import { registerWebhookRoutes } from "../../services/webhook/webhook-routes.js";
import type { HttpRouteDeps } from "./types.js";

export type { HttpRouteDeps } from "./types.js";

/**
 * 按子域注册 HTTP 路由：系统、聊天（主域）、钱包、Agent 协作、账号。
 */
export function registerHttpRoutes(app: FastifyInstance, deps: HttpRouteDeps): void {
  // 管理后台回环门禁必须最先安装：onRequest hook 只对之后注册的路由生效。
  // /admin 页面与全部 /api/admin/* 默认仅本机（SSH 隧道）可达，公网一律 404。
  installAdminConsoleLoopbackGate(app);

  registerSystemRoutes(app, deps);
  // 客户端版本清单（自包含，无 deps）：桌面客户端启动检查 + 后期 runtime 收回总开关
  registerClientManifestRoutes(app);
  // 客户端远程配置（自包含，无 deps）：运行期地址下发（远程配置下发地基，2026-11-10）
  registerClientConfigRoutes(app);
  // 安装包运行埋点（自包含，无 deps）：客户端启动上报 + 管理端 runtime 收回决策台账
  registerClientTelemetryRoutes(app);
  // 跨端使用习惯埋点：事件接收由上方 client-telemetry 统一接管（两者同路径
  // /api/telemetry/events，重复注册会让服务启动即失败）；该处理器内部按信封形状
  // 分流（使用习惯信封 → usageAnalyticsStore.ingest），本模块只保留聚合函数供概览用。
  // registerUsageAnalyticsRoutes(app);
  // 清单变化 SSE 事件流（自包含；MANIFEST_EVENT_TOKEN 未配置时 403 禁用）：
  // 更新控制面机器（ECS）上启用，下游（云端网关/本地 runtime）订阅后秒级广播
  registerInternalManifestEventRoutes(app);
  // 模型接入目录（自包含，无 deps）：向导/设置页目录式选模型，base URL 服务端统一下发
  registerModelProviderRoutes(app);
  // 服务接入（内测 byok）：用户自配模型/TTS/邮箱授权码（GET/PUT /api/service-config + tts-test）
  registerServiceConfigRoutes(app, {
    ttsService: deps.ttsService,
    externalChatSwapper: deps.externalChatSwapper,
    mailWatchApplyPass: deps.proactivityFabric?.mailWatchApplyPass,
    mailWatchStatus: deps.proactivityFabric?.mailWatchStatus,
    actorByokStatus: deps.actorByokStatus,
    actorModelBindings: deps.actorModelBindings,
  });
  // 语音合成音色选择（手机端服务接入）：Breeze 平台音色列表 + 按 actor 隔离保存
  registerTtsVoiceRoutes(app, { ttsService: deps.ttsService });
  registerUnifiedProtocolRoutes(app, deps);
  registerInfoRoutes(app, deps);
  registerScheduleRoutes(app, deps);
  registerWeatherRoutes(app, deps);
  registerGeoRoutes(app);
  // 版本闸（NEXTBOT_EDITION=oss 开源版剔除）：旅游全家桶（媒体/行程/地图）+ 虚拟电话
  if (!isOssEdition()) {
    registerTravelMediaRoutes(app, deps);
    // 行程路由域（编辑/搜索/预订/分享；travelPlanningService 未装配时端点返回 503）
    registerTravelPlanRoutes(app, deps);
    // 规划会话路由域（v3 旅游界面 Agent 驱动规划流：卡片事件 + 真实生成）
    registerTravelPlanSessionRoutes(app, deps);
    // 行程规划浏览器页面（行程卡 → 系统浏览器打开；见 travel-map.ts）
    registerTravelMapRoutes(app);
    // POI 详情页配图：媒体库官图为主源，无图时触发一次兜底补图
    // （飞猪官图 / 国内高德实拍；服务内 24h 失败节流，手动补图端点才 force）。
    registerPoiDetailsRoute(app, {
      backfillPoiPhotos: (name, type, lat, lon, dest, nameEn) =>
        deps.travelPlanningService?.backfillMediaForPoi(name, type, lat, lon, dest, nameEn) ??
        Promise.resolve(null),
    });
    // 旅行数据维护（快照 + 主动刷新：存量图片本地化 / 按目的地补图）
    registerTravelDataRoutes(app);
    registerPhoneRoutes(app, deps);
  }
  // 叫车卡 3D 地图页面（选点卡/报价卡 WebView 加载；AMAP_JS_KEY 未配时 503）
  registerRideMapRoutes(app);
  // 选点卡拖图后重新推荐上车点（滴滴「更改逻辑」；MCP 未装配时 503）
  registerRidePickupRoutes(app, deps);
  registerCompanionRoutes(app, deps);
  registerChatRoutes(app, deps);
  registerWalletRoutes(app, deps);
  // 商品决策页（比价卡 → 决策页；自包含页面 + 内存载荷，模式同 travel-map）
  registerShoppingDecisionRoutes(app, {
    shoppingCompareService: deps.shoppingCompareService,
  });
  registerChatWeb(app);
  registerAgentCollaborationRoutes(app, deps);
  registerAccountRoutes(app, deps);
  // 网页登录页按 OTP 闸状态渲染验证码步骤（SMTP 凭据齐备即自动收紧）
  registerAccountWebRoutes(app, { otpEnabled: isEmailOtpEnforced(deps) });
  registerFinanceIngestRoutes(app, deps);
  // 数据入口：用户自助上传（截图/表格/ics/文本）→ 抽取草稿 → 确认入库。
  // 与财务入站同构：未装配服务时端点 503，不影响其他路由。
  registerIngestRoutes(app, deps);
  // 好友社交 HTTP 面已整体下线（2026-11-23）
  registerVoiceMessageRoutes(app, {
    voiceMessageService: deps.voiceMessageService,
  });
  registerImageFileRoutes(app, { imageGenerationService: deps.imageGenerationService });
  // 用户照片独立域（2026-12-21）：与生成图分开目录、分开 TTL（30 天 vs 7 天），
  // 换设备/重装超过 7 天时自己发过的照片仍能拉回。
  registerImageFileRoutes(
    app,
    { imageGenerationService: deps.imageGenerationService },
    { kind: "user-images" },
  );
  registerPictureRoutes(app, { pictureKits: deps.pictureKits });
  // 3D 照片墙（自包含页面 + 贴墙布局 + 视觉分析触发；见 gallery-wall.ts）
  registerGalleryWallRoutes(app, { pictureKits: deps.pictureKits });
  // 代码作品预览（Agent 用 HTML/SVG 画图 → 真实渲染 + 截图 + 卡片）
  registerCodeArtifactRoutes(app);
  registerVideoProxyRoutes(app);
  registerMediaStreamProxyRoutes(app);
  registerMediaLyricRoutes(app);
  registerUserFileRoutes(app, { fileProcessingService: deps.fileProcessingService });
  registerWechatClawRoutes(app, deps);
  registerMessageBridgeRoutes(app, { messageBridgeService: deps.messageBridgeService });
  registerMessageHubRoutes(app, {
    messageHubService: deps.messageHubService,
    messagePlatformGateway: deps.messagePlatformGateway,
    runtime: deps.runtime!,
  });
  registerChatDataRoutes(app, {
    externalChat: deps.externalChat ?? null,
    agentMemorySyncService: deps.agentMemorySyncService,
  });
  // 旁聊（手机端侧边栏独立会话列表；线程与主会话物理隔离）
  registerSideChatRoutes(app);
  registerBrowserSessionRoutes(app, deps);
  // 手机桥接（拨真实手机/短信/定位捕捉；内测独占，开源版剔除）
  if (!isOssEdition()) {
    registerPhoneBridgeRoutes(app, { phoneBridgeCoordinator: deps.phoneBridgeCoordinator });
    registerPhoneBridgeCaptureRoutes(app);
  }
  // 安全面（2026-12-11）：能力授权 / 出口审计 / 凭证元数据。出口策略未装配时不挂载。
  if (deps.egressPolicy) {
    registerSecurityRoutes(app, {
      egressPolicy: deps.egressPolicy,
      credentialBroker: deps.credentialBroker ?? null,
    });
  }
  registerMultiAgentMonitorRoutes(app, {
    runtime: deps.runtime,
    scheduleTaskService: deps.scheduleTaskService,
  });
  registerNightlyMemoryRoutes(app);
  registerDownloadRoutes(app);
  registerToolSearchAdminRoutes(app);
  registerGatewayAdminRoutes(app);
  // 期望效用触达决策诊断（/api/reach/config 公开 + /api/admin/reach/diagnostics 本机管理端）
  registerReachDiagnosticsRoutes(app, deps);
  registerToolRegistryRoutes(app);
  registerLifeSignalRoutes(app, deps);
  if (deps.moodInferenceService) {
    registerMoodInferenceRoutes(app, { moodInferenceService: deps.moodInferenceService });
  }
  registerMarketSignalRoutes(app, deps);
  if (deps.notesService) {
    registerNotesRoutes(app, {
      notesService: deps.notesService,
      scheduleTaskService: deps.scheduleTaskService,
      externalChat: deps.externalChat ?? null,
    });
  }
  // 资料库聚合（手机端「资料库」tab）：产出文件 + 图片 + 笔记 + 已完成行程一次取齐
  registerLibraryRoutes(app, {
    fileProcessingService: deps.fileProcessingService,
    notesService: deps.notesService ?? null,
    imageGenerationService: deps.imageGenerationService,
    // 历史行程卡面图重复时自动换图（每次旅游规划不重复用图）
    ...(deps.travelPlanningService
      ? {
          travelPlanningService: {
            diversifyPlanCoversForActor: (actorId: string) =>
              deps.travelPlanningService!.diversifyPlanCoversForActor(actorId),
          },
        }
      : {}),
  });
  if (deps.webhookService && deps.hookBus) {
    registerWebhookRoutes(app, deps.webhookService, deps.hookBus);
  }
  if (deps.proactivitySuppressionStore) {
    registerProactivitySuppressionRoutes(app, {
      suppressionStore: deps.proactivitySuppressionStore,
    });
  }
  registerProactivityPipelineRoutes(app, {
    pipeline: deps.proactivePipeline ?? null,
    pushService: deps.proactivePushService ?? null,
    fabric: deps.proactivityFabric ?? null,
    suppressionStore: deps.proactivitySuppressionStore ?? null,
    phoneBuckets: deps.proactivityPhoneBuckets ?? null,
    presence: deps.proactivityPresence ?? null,
  });
  // 华为推送「消息回执」接收端（2026-11-23）：messages:send 的 80000000 只代表
  // 受理，送达与否只有回执能证明。公开路径在 auth.ts 白名单里精确放行。
  // 收到 result=1/2/5（token 失效）时经 pushService.pruneToken 动态清理。
  registerPushReceiptWebhook(app, { pushService: deps.proactivePushService ?? null });
  registerAutonomyRoutes(app, {
    autonomySettings: deps.autonomySettings ?? null,
  });
  // 动作意图路由（2026-11-13「通知即界面」）：通知栏按钮的执行入口
  if (deps.actionIntentService) {
    registerActionIntentRoutes(app, { actionIntentService: deps.actionIntentService });
  }
  // 能力就绪状态（渐进式解锁卡片）+ 记忆管理 + 支付护栏/回执（自包含，无 deps）
  registerCapabilityReadinessRoutes(app);
  // 智能家居（Home Assistant）手机端最简绑定：OAuth 授权/换票、品牌向导深链、卡片状态
  registerHomeRoutes(app);
  // 云端无头浏览器自检（手机端比价/下单/预订的唯一执行通道，部署终验用）
  registerBrowserHealthRoutes(app);
  // 聊天推荐项（「为你推荐」，联查能力就绪状态后抽样）
  registerChatSuggestionRoutes(app);
  registerMemoryCrudRoutes(app);
  // 手机端记忆中心（记忆与画像架构优化方案第四阶段）：统一读模型 + 语义写接口
  registerMemoryCenterRoutes(app);
  registerProfileManageRoutes(app);
  // Agent 专属页「人设」档案（处事层可读可改，单一人格出口不变）
  registerAgentArchiveRoutes(app);
  // 档案页聚合读（需求 §6.4）：五个画像分区 + 触点计划 + 在办的事 + 反馈分寸，
  // 一次取齐。纯读，所有数据源都来自已装配的 store，缺哪个该分区出空态。
  registerProfileOverviewRoutes(app, {
    pipeline: deps.proactivePipeline ?? null,
    goalBoard: deps.goalBoard ?? null,
    scheduleTasks: deps.scheduleTaskService,
    ledger: deps.billParcelLedger ?? null,
    auditTrail: deps.auditTrailService ?? null,
    suppressions: deps.proactivitySuppressionStore ?? null,
  });
  // 健康节奏（自包含，无 deps）：灵动岛久坐/喝水提醒的按身份档位下发
  registerHealthRhythmRoutes(app);
  // 用户头像（自包含，无 deps）：上传/查询/静态拉流
  registerUserAvatarRoutes(app);
  registerPaymentGuardrailRoutes(app);
  // 统一支付模块（授权页 / 收银台页 / 意图与授权 API；服务未装配时端点自报 503）
  registerUnifiedPaymentRoutes(app);
  // AI 网页应用收款（自包含页面 + /api/webpay/*；未配置时端点 503，不影响其他路由）
  registerWebpayRoutes(app);
  // 官网额度充值（邮箱 OTP 会话 + 金额计入登录账号；支付仍走上面同一套 webpay）
  registerRechargeRoutes(app, deps);
  // /v1 对话网关（OpenAI 兼容，余额按 token 扣减；单价/模型未配置时端点自报 503）
  registerV1GatewayRoutes(app);
  registerAgentActivityRoutes(app, { activityStore: deps.agentActivityStore, auditTrailService: deps.auditTrailService });
  // 明日速览手动触发：与到点自动推送同实例、同 WS 事件，用于验证卡片渲染与文案口径
  registerEveningDigestTestRoutes(app, {
    wsConnectionRegistry: deps.wsConnectionRegistry,
    eveningDigestService: deps.eveningDigestService,
    eveningDigestScheduler: deps.eveningDigestScheduler,
  });
  // agent pulse 手动触发（主动性聚合评审）：返回聚合/prompt/LLM 原始输出/最终
  // 文案/是否提交的完整留痕，用于验证触发链路与内容口径——走的就是服务本体
  // check()，闸门语义与定时路径完全一致
  if (deps.agentPulseCheck) {
    app.post("/api/test/trigger-agent-pulse", async (request) => {
      const body = (request.body ?? {}) as {
        force?: boolean;
        fixture?: {
          tasks?: string[];
          unread?: string[];
          goals?: string[];
          interests?: string[];
          goalLine?: string;
          findings?: string[];
          presence?: string;
          screenFocus?: string;
          recentTurns?: string[];
        };
      };
      try {
        const result = await deps.agentPulseCheck!({ force: body.force === true, fixture: body.fixture });
        return { ok: true, result };
      } catch (err) {
        return { ok: false, error: String(err) };
      }
    });
  }
  registerBriefingTtsRoutes(app, { ttsService: deps.ttsService });
  // MiniMax 端到端实时语音对话探针（text 或 PCM 音频进 → 24kHz wav 语音+转录出）
  registerVoiceRealtimeRoutes(app);
  registerPresenceDetectRoutes(app);
  registerUserPreferencesRoutes(app);
  // 端侧设置云备份（手机统一设置入口 UserSettingsStore 的服务端持久层）
  registerUserSettingsRoutes(app);
  // 数字人头像账号级持久化（跨设备/重装恢复 + 启动预加载）
  registerAgentAvatarRoutes(app);
  // 数字人服务（uvicorn :8765）按需生命周期：ensure 拉起 / release 释放端口 / status 查询
  registerDigitalHumanRoutes(app);
  registerAgentHomepageRoutes(app, {
    agentActivityStore: deps.agentActivityStore,
    agentMemorySyncService: deps.agentMemorySyncService,
    agentAccountService: deps.agentAccountService,
    goalBoard: deps.goalBoard ?? null,
    // 改名广播依赖（2026-11-08 补）：漏传会导致 identity_renamed 静默丢失，
    // 客户端顶栏名字只有重登才刷新
    wsConnectionRegistry: deps.wsConnectionRegistry,
  });
  registerFeedbackRoutes(app, { inboxService: deps.inboxService ?? null });
  // 管理后台账号密码登录 + 可吊销会话（status/setup/login/logout；requireAdmin 已升级双通道）
  registerAdminAuthRoutes(app);
  registerAdminConsoleRoutes(app, deps);
  // 云端搜索代理（ECS 专用：env 闸控，未启用不挂载；安装包用户搜索走这里）
  registerSearchProxyRoutes(app);
  // 管理后台「消息发送」：收件人解析（全体/指定/分组）+ 发送台账（requireAdmin）
  registerAdminInboxRoutes(app, deps);
  if (deps.devicePairingService && deps.deviceRegistry) {
    registerDeviceRoutes(app, {
      devicePairingService: deps.devicePairingService,
      deviceRegistry: deps.deviceRegistry,
    });
  }
  // 设备自绑定鉴权路由（accessAuthService 未注入时不挂载）
  if (deps.accessAuthService) {
    registerAuthRoutes(app, {
      accessAuthService: deps.accessAuthService,
      emailOtpService: deps.emailOtpService,
    });
  }
  // 待确认收件箱路由（approvalInboxService 未注入时不挂载）
  if (deps.approvalInboxService) {
    registerApprovalRoutes(app, { approvalInboxService: deps.approvalInboxService });
  }
  // 站内信路由（inboxService 未注入时不挂载）
  if (deps.inboxService) {
    registerInboxRoutes(app, { inboxService: deps.inboxService });
  }
  // 分级触达注意力路由（attentionStore + reachRouter 未注入时不挂载）
  if (deps.attentionStore && deps.reachRouter) {
    registerAttentionRoutes(app, {
      attentionStore: deps.attentionStore,
      reachRouter: deps.reachRouter,
      activityStore: deps.agentActivityStore ?? null,
    });
  }
  // 「动态」tab 聚合路由（手机端统一入口页；各数据源可选，缺哪个区块为空）
  // 提醒不在这一页（2026-11-30 定调，展示面在日程页）：这里只注入账单台账 /
  // 邮件流 / 订阅盘点三个真数据源。
  registerDynamicsRoutes(app, {
    billParcelLedger: deps.billParcelLedger ?? null,
    sourceStore: deps.sourceStore ?? null,
    subscriptionAudit: deps.subscriptionAuditService ?? null,
    subscriptionMailScan: deps.subscriptionMailScanService ?? null,
    subscriptionDeviceScan: deps.subscriptionDeviceScanService ?? null,
    subscriptionVisionExtract: deps.subscriptionVisionExtract ?? null,
    // 快递追踪（2026-12-13）：已落盘的追踪运单 + 打开页面时的顺手刷新
    parcelTracking: deps.parcelTrackingService ?? null,
    wakeParcelTracking: deps.wakeParcelTracking ?? null,
    shoppingCompare: deps.shoppingCompareService ?? null,
    // 想法建议（动态页顶部想法卡；2026-12-21 从主对话改回动态页）
    ideas: deps.ideasService ?? null,
  });
  // 今日看板 v2（2026-12-30）：常驻通知 + 桌面小组件（2×2 / 4×2）共用；
  // 日程槽 + 快递/账单/重要日子轮播，数据源缺哪个少哪档。
  registerTodayBoardRoutes(app, {
    scheduleTasks: deps.scheduleTaskService,
    ledger: deps.billParcelLedger ?? null,
    importantDates: deps.importantDateService ?? null,
  });
  // Body Center 路由（bodyCenter 为 null 时端点返回 503 not enabled）
  registerBodyRoutes(app, deps);
  // 购物建议能力（runtime 内置；商品图/商品库只读端点）
  registerRecommendationRoutes(app, {
    catalog: deps.recommendationCatalog ?? null,
    mediaDir: join(getDataDir(), "recommendation", "media"),
  });
  // Feature Catalog 能力分类路由（featureCatalog 为 null 时端点返回 503）
  registerCatalogRoutes(app, deps);
}
