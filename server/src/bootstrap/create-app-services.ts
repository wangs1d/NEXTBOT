import { getDataDir } from "../config/data-dir.js";
import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import websocket from "@fastify/websocket";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import Fastify from "fastify";
import { registerReadinessGate } from "./readiness-hook.js";
import { RuntimeLifecycle } from "../runtime/lifecycle.js";
import { startRuntimeMetrics } from "../runtime/performance-metrics.js";
import { workerPool } from "../services/worker-pool.js";
import { createExternalChatProviderFromEnv, MutableExternalChatProvider, ActorModelBindingStore, resolvePrimaryLlmClientConfig } from "../external-model/index.js";
import { registerActorModelBindings, registerPlatformLlmConfig } from "../external-model/unified-llm.js";
import { applyPersistedServiceConfig, serviceSecretsEncryptedAtRest } from "../config/service-config-store.js";
import { PictureKitRegistry } from "../services/picture-kit-registry.js";
import { getChatThreadPersistence } from "../external-model/chat-thread-persist.js";
import { initThinkingBudget, describeThinkingBudgetForStartup } from "../external-model/thinking-policy.js";
import { createRecommendationCatalog } from "../recommendation/index.js";
import { buildCommitmentPrompt, getActiveCommitments } from "../services/commitment-prompt-provider.js";
import { settleScheduleCommitment, upsertScheduleCommitment } from "../services/commitment-store.js";
import { pushReminderDirectly, reminderStableMessageId } from "../services/reminder-redelivery-service.js";
import { ReminderDeliveryLedger, renderDeliveryReceiptBlock } from "../services/reminder-delivery-ledger.js";
import { buildReminderCardFired } from "../services/reminder-card-state.js";
import {
  taskCompletionPushSummary,
  type TaskCompletionPushPort,
} from "../services/task-completion-push.js";
import { getChatThreadStore } from "../external-model/chat-thread-store.js";
import { createLlmRollingRecapSummarizer } from "../services/conversation-rolling-summarizer.js";
import { registerHttpRoutes } from "../routes/http/index.js";

import { AgentAccountService } from "../services/agent-account-service.js";
import { BetaWhitelistService } from "../services/beta-whitelist-service.js";
import { BetaInviteService, BetaWaitlistService } from "../services/beta-invite-service.js";
import { AgentMemorySyncService } from "../services/agent-memory-sync-service.js";
import { createAgentCore } from "../agent/agent-runtime.js";
import { DirectRuntimeAdapter, type RuntimeFacade } from "../runtime/runtime-facade.js";
import { PromptContextBuilder, buildClientSurfacesBlock } from "../agent/prompt-context-builder.js";
import { buildActiveGoalsPromptBlock } from "../agent/active-goals-prompt.js";
import { getTaskPlanStore, initTaskPlanStore } from "../agent/task-plan-store.js";
import { BrowserRuntime, requestBrowserHumanHandoff } from "../services/browser-runtime/index.js";
import { TaskPlanProbeRunner } from "../agent/task-plan-probe-runner.js";
import { getToolResultProcessor } from "../services/tool-result-processor.js";
import { extractNextUpSuggestions } from "../services/reply-envelope.js";
import { createStreamMarkerGuard } from "../utils/stream-marker-guard.js";
import { getRuntimeKernel } from "../agent/runtime-kernel.js";
import {
  formatAgentRuntimeConfigSummary,
  getAgentRuntimeConfig,
} from "../agent/agent-runtime-config.js";
import { resolvePrimaryChatSessionId } from "../agent/master-chat-session.js";
import { UserPersonalizationService } from "../services/user-personalization/user-personalization-service.js";
import type { PlaceCoord, ProfileEntityRef } from "../services/user-personalization/profile-entity-identity.js";
import { createHash } from "node:crypto";

import { createNarrativeMemoryPort, type NarrativeMemoryPort } from "../services/narrative-memory-port.js";
import { initMemoryManagerService, getMemoryManagerService } from "../services/memory-manager-service.js";
import { initHumanLikeMemoryService } from "../services/human-like-memory-service.js";
import { getAgenticMemoryRuntime, registerMemoryComponents } from "../agentic-memory/index.js";
import { embedTexts, resolveEmbeddingEndpoint } from "../services/openai-embedding-client.js";
import {
  ensureLocalRerankerEndpoint,
  warmLocalReranker,
} from "../tools/tool-search/local-reranker/local-reranker-endpoint.js";
import { createMemoryBridgeIfEnabled } from "../agentic-memory/memory-bridge-service.js";
import { createAgenticLedgerIfEnabled } from "../agentic-memory/ledger.js";
import { createProvenanceIfEnabled } from "../agentic-memory/provenance.js";
import {
  createUserUnderstandingStoreIfEnabled,
} from "../agentic-memory/user-understanding-store.js";
import {
  canonicalFactField,
  createStructuredFactStoreIfEnabled,
  isProfileField,
  isTailCategory,
  tailKindOf,
} from "../agentic-memory/structured-fact-store.js";
import { LifeModelStore } from "../agentic-memory/life-model-store.js";
import {
  reconcileProfileFactsForActors,
  reconcileProfileFactsRuntime,
} from "../services/user-personalization/profile-fact-authority-runtime.js";
import { createMemoryFtsStoreIfEnabled } from "../agentic-memory/fts-store.js";
import { getMemoryLifecycleService, retryPendingMemoryLifecycleOperations, registerMemoryLifecycleExecutor, startMemoryLifecycleRetryWorker } from "../agentic-memory/memory-lifecycle-controller.js";
import { attachProactiveMemoryLifecycle } from "../proactivity/memory-lifecycle-bridge.js";
import { readProactiveMemories, readIdeaMemories, proactiveMemoryRevision, isProactiveEvidenceAllowed } from "../proactivity/memory-context.js";
import { chatGuideOf, isEssentialProactive, policyOf, reviewGuideOf } from "../proactivity/frequency-policy.js";
import { createMemoryRecord } from "../agentic-memory/memory-record.js";
import {
  AppendSlotStore,
  migrateAppendSlotsFromKv,
  type LegacySlotKv,
} from "../agentic-memory/append-slot-kv.js";
import { startEvalActorTtlSweeper } from "../agentic-memory/eval-actor-purge.js";
import { openAgenticSqlite } from "../agentic-memory/sqlite-store.js";
import { initMemorySuppressionStore } from "../agentic-memory/memory-suppression.js";
import { getMemoryHealthSnapshot } from "../agentic-memory/health.js";
import { registerTaskDispatchTool } from "../tools/task-dispatch-tool.js";
import { registerTaskPlaneTools } from "../tools/task-plane-tools.js";
import { getAgentTaskStore } from "../services/agent-task-store.js";
import { getAgentTaskOrchestrator } from "../services/agent-task-orchestrator.js";
import { getTaskHub } from "../task-plane/task-hub.js";
import { scheduleInterruptedTaskRecovery } from "../task-plane/restart-recovery.js";
import { AutonomySettingsStore } from "../services/autonomy-settings-store.js";
import { ActorContextService } from "../services/actor-context-service.js";
import { AbstractChatProvider } from "../external-model/abstract-chat-provider.js";
import { GeofenceService, isPublicHttpUrl } from "../services/geofence-service.js";
import { haversineMeters } from "../services/geo-utils.js";
import { LocationHistoryService } from "../services/location-history-service.js";
import { PlaceSemanticsService } from "../services/place-semantics-service.js";
import { LocationIngestPipeline } from "../services/location-ingest-pipeline.js";
import {
  getLocationDbPath,
  getLocationHistoryRetentionDays,
  isAutoObserveFrequentPlacesEnabled,
  isLocationHistoryEnabled,
} from "../config/location-env.js";
import { LocationSensor } from "../rhythm/sensors/location-sensor.js";
import { createProactiveOutreachExecutor } from "../proactivity/proactive-outreach-executor.js";
import { getDailyDigestService } from "../services/daily-digest-service.js";
import { getShortTermMemoryConfig } from "../services/short-term-memory-config.js";
import { initShortTermMemoryGatewayService } from "../services/short-term-memory-gateway.js";
import { initDailyJournalService, getDailyJournalService } from "../services/daily-journal-service.js";
import { EveningDigestService } from "../services/evening-digest-service.js";
import { DdlRadarService } from "../services/ddl-radar-service.js";
import { IngestService } from "../services/ingest-service.js";
import { createIngestVisionExtract } from "../services/ingest-vision.js";
import { EveningDigestScheduler } from "../services/evening-digest-scheduler.js";
import { getTurnWalService } from "../services/turn-wal-service.js";
import { attachHistoryThread, getHistoryLanding } from "../proactivity/history-landing.js";
import { registerPreviewDigestSource } from "../services/tomorrow-preview-bridge.js";
import { LifeRhythmEngine } from "../rhythm/engine.js";
import { RhythmProfileStore } from "../rhythm/profile-store.js";
import { UserTimingService } from "../proactivity/user-timing-service.js";
import { TouchpointPlanner } from "../proactivity/touchpoint-planner.js";
import { BriefingEvaluator } from "../proactivity/briefing-evaluator.js";
import {
  ProactiveContextService,
  registerBuiltinContextProviders,
  renderContextPromptLines,
} from "../proactivity/context/index.js";
import { NightlyRhythmAnalyzer } from "../rhythm/nightly-rhythm-analyzer.js";
import { SleepWindowSensor } from "../rhythm/sensors/sleep-window-sensor.js";
import { PhoneUsageSensor, type PhoneBucketReader } from "../rhythm/sensors/phone-usage-sensor.js";
import { DesktopActivitySensor } from "../rhythm/sensors/desktop-activity-sensor.js";
import { InteractionSignalSensor } from "../rhythm/sensors/interaction-signal-sensor.js";
import { createReminderReschedulerConsumer } from "../rhythm/consumers/reminder-rescheduler.js";
import { createReceptiveHoursWriterConsumer } from "../rhythm/consumers/receptive-hours-writer.js";
import { createProactiveCandidateSourceConsumer } from "../rhythm/consumers/proactive-candidate-source.js";
import type { RhythmProfileUpdatedPayload } from "@nextbot/agent-protocol";
import {
  initNightlyMemoryTaskService,
  getNightlyMemoryTaskService,
} from "../services/nightly-memory-task-service.js";
import { 
  initDailyChatSyncService,
  getDailyChatSyncService,
} from "../services/daily-chat-sync-service.js";
import { ProactiveOutboundMessageService } from "../services/proactive-outbound-message-service.js";
import {
  ArrivalMonitorService,
  JuheTrainProvider,
  ManualScheduleProvider,
  VariflightFlightProvider,
} from "../services/arrival-concierge/index.js";
import { HabitLoopService } from "../services/habit-loop/index.js";
import {
  configureChatSuggestionProfileSource,
  configureChatSuggestionUsageSource,
} from "../services/chat-suggestions-service.js";
import { MiniMaxRealtimeEngine, VoiceDuplexService } from "../services/voice-duplex/index.js";
import { registerVoiceDuplexWsRoute } from "../ws/voice-duplex-route.js";
import type { TravelTicketProvider } from "../services/booking/providers/travel-ticket-provider.js";
import { LifeSignalHubService } from "../services/life-signal-hub-service.js";
import { AnticipationEngineService } from "../services/anticipation-engine-service.js";
import { HookBus, setHookBus } from "../services/hooks/index.js";
import { WebhookService } from "../services/webhook/index.js";
import { AgentPairingService } from "../services/agent-pairing-service.js";
import { AgentRelayService } from "../services/agent-relay-service.js";
import { AuditService } from "../services/audit-service.js";
import { EmailRegistrationService } from "../services/email-registration-service.js";
import { InfoHubService } from "../services/info-hub-service.js";
import { RealFundsWalletService } from "../services/real-funds-wallet-service.js";
import { PaymentService } from "../services/payment-service.js";
import { AlipayBotService } from "../services/alipay-bot-service.js";
import { ScheduleIntentService } from "../services/schedule-intent-service.js";
import { addPendingScheduleTask, ScheduleTaskService } from "../services/schedule-task-service.js";
import { ImportantDateService } from "../services/important-date-service.js";
import { ImportantDateScanService } from "../services/important-date-scan-service.js";
import {
  DomainEventOutbox,
  setActiveDomainEventOutbox,
} from "../services/domain-event-outbox.js";
import { DomainEventWorker } from "../services/domain-event-worker.js";
import {
  IMPORTANT_DATE_EVENT_KINDS,
  ImportantDateEventConsumer,
} from "../services/important-date-event-consumer.js";
import { backgroundRuntime } from "../services/background-scheduler.js";
import { habitHintsFromSleepSamples } from "../services/schedule-reminder-policy.js";
import {
  getScheduleHabitStore,
  initScheduleHabitStore,
} from "../services/schedule-habit-store.js";
import {
  getPresenceFootprintStore,
  initPresenceFootprintStore,
} from "../rhythm/presence-footprint-store.js";
import { ScheduleConflictService } from "../services/schedule-conflict-service.js";
import { ScheduleBookingBridge } from "../services/schedule-booking-bridge.js";
import { IcsSubscriptionService, readIcsWatchConfig } from "../services/ics-subscription-service.js";
import {
  MailScheduleBridge,
  suppressMailInterrupt,
  type MailScheduleSyncReport,
} from "../services/mail-schedule-extractor.js";
import { extractSmsScheduleDrafts } from "../services/sms-schedule-extractor.js";
import { estimateDriveMinutes } from "../services/route-duration-service.js";

/** 出发预留起点的新鲜度阈值：最近已知定位超过该时长改走按需实时定位 */
const ROUTE_ORIGIN_FRESH_MS = 2 * 60 * 60_000;
/** 路程估时整体预算：策略计算（建任务/改期）不能被外网路线请求拖死 */
const ROUTE_ESTIMATE_BUDGET_MS = 6_000;
import { SessionService } from "../services/session-service.js";
import { TtsService } from "../services/tts-service.js";
import { VirtualPhoneService } from "../services/virtual-phone-service.js";
import { VoiceCapabilityService } from "../services/voice-capability-service.js";
import { VoiceMessageService } from "../services/voice-message-service.js";
import { ImageGenerationService } from "../services/image-generation-service.js";
import { FileProcessingService } from "../services/file-processing-service.js";
import { EmailSmsService } from "../services/email-sms-service.js";
import { EmailOtpService } from "../services/email-otp-service.js";
import { MediaMusicService } from "../services/media-music-service.js";
import { createImapflowClient, purgeStoredOtpMailSignals } from "../services/mail-watch-service.js";
import { MailWatchRegistry } from "../services/mail-watch-registry.js";
import { SubscriptionMailScanService } from "../services/subscription-mail-scan-service.js";
import { SubscriptionDeviceScanService } from "../services/subscription-device-scan-service.js";
import { createSubscriptionRenewalReporter } from "../services/subscription-renewal-reporter.js";
import { BillParcelLedger } from "../services/bill-parcel-ledger.js";
import { BillParcelIngestService } from "../services/bill-parcel-ingest-service.js";
import { assessSmsUsefulness, redactOtp } from "../services/sms-usefulness.js";
import { BillParcelReactiveReporter } from "../services/bill-parcel-reporter.js";
import { ParcelTrackingStore } from "../services/parcel-tracking/parcel-tracking-store.js";
import { ParcelTrackingService } from "../services/parcel-tracking/parcel-tracking-service.js";
import { resolveParcelTrackingProviderFromEnv } from "../services/parcel-tracking/resolve-provider.js";
import { ParcelStatusReporter } from "../services/parcel-status-reporter.js";
import { ParcelTrackingSensor } from "../proactivity/sensors/parcel-tracking-sensor.js";
import { buildMonthlyBillSummary } from "../services/monthly-bill-summary.js";
import {
  FinanceBillAutoFetchService,
  createPlaywrightAlipayBillFetcher,
} from "../services/finance-bill-auto-fetch-service.js";
import { isBillRelatedMail } from "../services/finance-ingest-service.js";
import { FinanceDeepService } from "../services/finance-deep-service.js";
import { SubscriptionAuditService } from "../services/subscription-audit-service.js";
import { BillManagementService } from "../services/bill-management-service.js";
import { FinanceIngestService } from "../services/finance-ingest-service.js";
import { SocialOutreachService } from "../services/social-outreach-service.js";
import { CodeSandboxService } from "../services/code-sandbox-service.js";
import { ShoppingOrderService } from "../services/shopping-order-service.js";
import { ShoppingOrderStore } from "../services/shopping-order-store.js";
import { ShoppingCompareService } from "../services/shopping-compare-service.js";
import { buildToolCard } from "../services/tool-card-registry.js";
import { recordShoppingDecisionPage } from "../services/shopping-decision-store.js";
import { AgentBrowserService } from "../services/agent-browser-service.js";
import { BrowserWorker } from "../services/browser-worker/browser-worker.js";
import { AgentBrowserBackend, SharedBridgeBackend } from "../services/browser-worker/backend.js";
import { createLlmBrowserBrain } from "../services/browser-worker/llm-brain.js";
import { isBrowserWorkerEnabled } from "../services/browser-worker/env.js";
import { BrowserSiteMemory } from "../services/browser-worker/site-memory.js";
import {
  BookingService,
  BookingOrderStore,
  buildDefaultBookingProviders,
  getBookingConfig,
} from "../services/booking/index.js";
import {
  buildQuoteAggregator,
  createSharedBrowserRunner,
} from "../services/booking/quote/index.js";
import { VoiceDialogueService } from "../services/voice-dialogue/voice-dialogue-service.js";
import { OpenAITTSAdapter } from "../services/voice-dialogue/adapters/openai-tts-adapter.js";
import { MiniMaxTTSAdapter } from "../services/voice-dialogue/adapters/minimax-tts-adapter.js";
import { MiniMaxRealtimeService } from "../services/voice-dialogue/minimax-realtime-service.js";
import { OpenAILLMAdapter } from "../services/voice-dialogue/adapters/openai-llm-adapter.js";
import { createIntelligentReminderSystem } from "../services/intelligent-reminder/index.js";
import { UpstreamSearchService } from "../services/upstream-search-service.js";
import { VideoGrabService, setVideoGrabServiceRef } from "../services/video-grab-service.js";
import { WsConnectionRegistry } from "../services/ws-connection-registry.js";
import { startClientUpdatePusher } from "../services/client-update-pusher.js";
import { SkillManager } from "../skills/index.js";
import { registerAlipayPaymentBuiltinSkills } from "../skills/builtin/alipay-payment-skills.js";
import { registerMerchantOrderBuiltinSkills } from "../skills/builtin/merchant-order-skills.js";
import { registerFinanceIngestBuiltinSkills } from "../skills/builtin/finance-ingest-skills.js";
import { registerBookingTravelBuiltinSkills } from "../skills/builtin/booking-travel-skills.js";
import { registerArrivalConciergeBuiltinSkills } from "../skills/builtin/arrival-concierge-skills.js";
import { registerPictureBuiltinSkills } from "../skills/builtin/picture-skills.js";
import { registerTravelPlanningBuiltinSkills } from "../skills/travel-planning/travel-planning-skills.js";
import { registerTravelCommuteBuiltinSkills } from "../skills/travel-planning/travel-commute-skills.js";
import { PlanningService as TravelPlanningService } from "../skills/travel-planning/travel-planning-service.js";
import { TravelHeatEnricher } from "../skills/travel-planning/travel-heat-enricher.js";
import { travelPlanStore } from "../skills/travel-planning/travel-plan-store.js";
import { travelMemoir } from "../services/travel-memoir-service.js";
import { TravelPoiVideoService } from "../services/travel-poi-video-service.js";
import { TransferWatchService } from "../services/transfer-watch-service.js";
import { travelDataRefresh } from "../skills/travel-planning/travel-data-refresh.js";
import { MerchantOrderService } from "../services/merchant-order-service.js";
import { SkillValidator } from "../skills/skill-validator.js";
import type { SkillMetadata } from "../skills/types.js";
import { registerAgentIdentityTools } from "../tools/agent-identity-tools.js";
import {
  AGENT_NAME_KV_KEY,
  buildIdentityNameLine,
  parseAgentIdentityKv,
} from "../services/agent-identity.js";
import { buildPersonaPrompt } from "../agent/soul-store.js";
import { registerPaymentTools } from "../tools/payment-tools.js";
import { registerUnifiedPaymentTools } from "../tools/unified-payment-tools.js";
import { initUnifiedPaymentService } from "../payments/unified-payment-service.js";
import { QrAssistService } from "../services/qr-assist-service.js";
import { registerAgentVoiceTools } from "../tools/agent-voice-tools.js";
import {
  buildCapabilityModules,
  getAllCapabilityModuleIntentRules,
  registerAllCapabilityModules,
  type CapabilityModuleDeps,
} from "../tools/capability-modules/index.js";
import { setExtraIntentRules } from "../tools/tool-search/intent-metadata.js";
import {
  FeatureCatalog,
  buildCatalogIntentRules,
  classifyFeatureByName,
} from "../catalog/index.js";
import { setCapabilityModuleDeps, getBuiltinAgentChatTools, invalidateBuiltinToolsCache, setDeclaredSkillTimeoutResolver, declaredSkillTimeoutFromManager } from "../external-model/openai-compatible-tool-loop.js";
import { formatNextRunAtLocal, registerCalendarTools } from "../tools/calendar-tools.js";
import { registerClockTools } from "../tools/clock-tools.js";
import { registerLifeTools } from "../tools/life-tools.js";
import { registerCompositeTools } from "../external-model/composite-chat-tools.js";
import { registerExpertEntryTools } from "../agents/entry-tools.js";
import { DeviceRegistry } from "../device-bus/device-registry.js";
import { createPhoneAdapterFactory } from "../device-bus/adapters/phone-adapter.js";
import { createTabletAdapterFactory } from "../device-bus/adapters/tablet-adapter.js";
import { createGlassesAdapterFactory } from "../device-bus/adapters/glasses-adapter.js";
import { createCameraAdapterFactory } from "../device-bus/adapters/camera-adapter.js";
import { DevicePairingService } from "../services/device-pairing-service.js";
import { AccessAuthService } from "../services/access-auth-service.js";
import { registerAccessAuthHook } from "../routes/http/auth.js";
import { ActorResolutionError, requireActor } from "../http/request-actor.js";
import { ApprovalInboxService, isSpendConfirmation } from "../services/approval-inbox-service.js";
import { registerWeatherTools } from "../tools/weather-tools.js";
import { ToolRegistry } from "../tools/tool-registry.js";
import type { ToolContext } from "../tools/tool-registry.js";
import { resolveActorId, isEphemeralActorId } from "../agent/actor-id.js";
import { SharedBrowserCoordinator } from "../services/shared-browser-coordinator.js";
import { SharedBrowserCdpGateway } from "../services/shared-browser/cdp-gateway.js";
import { CdpTunnelHub } from "../services/shared-browser/cdp-tunnel.js";
import { LocationCoordinator } from "../services/location-coordinator.js";
import { WechatClawBindingService } from "../services/wechat-claw-binding-service.js";
import { WechatClawBridgeService } from "../services/wechat-claw-bridge-service.js";
import { MessageHubService, type MessageHubPlatform } from "../services/message-hub-service.js";
import { MessagePlatformGateway } from "../services/message-platform-gateway.js";
import { MessageBridgeService } from "../services/message-bridge-service.js";
import { PhoneDataService, missedCallScanSignals } from "../services/phone-data-service.js";
import { registerAlarmTools } from "../tools/alarm-tools.js";
import { PhoneBridgeCoordinator } from "../services/phone-bridge-coordinator.js";
import { PhoneCallCoordinator } from "../services/phone-call-coordinator.js";
import { registerWebTools } from "../tools/web-tools.js";
import { registerMarketQuoteTools } from "../tools/market-quote-tools.js";
import { registerVideoTools } from "../tools/video-tools.js";
import { registerHttpTools } from "../tools/http-tools.js";
import { registerMcpTools } from "../tools/mcp-tools.js";
import { buildMcpChatTools } from "../tools/mcp-tools.js";
import { McpClientService } from "../services/mcp-client-service.js";
import { setMcpChatTools, setBrainChatTools, setBodyChatTools, setMemoryChatTools } from "../external-model/openai-compatible-tool-loop.js";
import { buildEmbeddingViews, ensureToolEmbeddings, isEmbeddingSearchEnabled } from "../tools/tool-search/tool-embedding.js";
import { getToolSearchConfig } from "../tools/tool-search/env.js";
import { checkChatToolDriftAtStartup } from "../tools/chat-tool-drift.js";
import { registerBrainTools, BRAIN_TOOLS } from "../tools/brain-tools.js";
import { registerMemoryRecallTools, MEMORY_RECALL_CHAT_TOOLS } from "../tools/memory-recall-tools.js";
import { MEMORY_INVALIDATION_CHAT_TOOLS } from "../tools/memory-invalidation-tools.js";
import { configureMemoryConsolidation } from "../services/memory-consolidation-service.js";
import { registerBrowserTools } from "../tools/browser-tools.js";
import { BrowserSessionService } from "../services/browser-session-service.js";
import { registerSkillManageTools } from "../tools/skill-manage-tools.js";
import { NotesService } from "../services/notes-service.js";
import {
  applyFrequencyTier,
  frequencyTierOf as getUserFrequencyTier,
  getUserPreferences,
  listPrefsActorIds,
  patchAgentProfile,
} from "../routes/http/user-preferences.js";
import { registerCapabilityQueryTools } from "../tools/agent-capability-query-tools.js";
import { ServerEventType } from "../protocol.js";
import { embodimentAlert, embodimentThinking } from "../services/agent-embodiment.js";
import { formatReminderDisplayMessage } from "../tools/schedule-user-reply.js";
import { WeatherPrefsService } from "../services/weather-prefs-service.js";
import { WeatherService } from "../services/weather-service.js";
import { ComputeQuotaService } from "../services/compute-quota-service.js";
import { registerWebSocketRoute } from "../ws/connection.js";
import { UnifiedIdempotencyService } from "../services/unified-idempotency-service.js";
import { join } from "path";
import {
  getHttpRateLimitRuntime,
  isAccessAuthRequired,
  isOssEdition,
} from "../config/env.js";
import { registerHttpRateLimit } from "../http-rate-limit/http-rate-limit.js";
import type { AppServices } from "./types.js";
import { CompanionService } from "../services/companion-service.js";
import { MarketSignalService } from "../services/market-signal-service.js";
import { MoodInferenceService } from "../services/mood-inference-service.js";
import {
  notifyScheduleTasksChanged,
  scheduleWsPayloadDeleted,
  scheduleWsPayloadFromTask,
} from "../services/schedule-ws-notify.js";
import {
  BrainCenter,
  CapabilityCortex,
  AwarenessCortex,
  ProactionCortex,
  SensoryCortex,
  MemoryCortex,
  SynapseBus,
  LimbicCortex,
  PlannerCortex,
  BrainStem,
  Cerebellum,
  RuleRouter,
  ActionExecutor,
  DecisionHub,
  WorkingMemoryCortex,
  TaskSwitchingCortex,
  ContextCortex,
  ToolPlanningCortex,
  OnlineLearningCortex,
  EmotionModulator,
  type BrainSignalInput,
  type BrainDecision,
  type BrainDecisionAction,
  type CognitiveEngine,
  type CognitiveInput,
  type CognitiveContext,
  type EndToEndDecisionMaker,
  type MemoryCortexLike,
  type RecentConversationProvider,
  type DelegateJudge,
  createCognitiveEngineFromEnv,
  createDefaultEndToEndDecisionMaker,
  createDefaultDelegateJudge,
  createWorldModelFromEnv,
  getTransitionStore,
  // 记忆认知架构升级（Phase 4）：7 个子模块
  MemoryAssociativeGraph,
  MemoryMetacognitionBridge,
  MemoryForgettingController,
  MemorySchemaFormation,
  MemorySalienceFilter,
  MemoryExperienceLearningLoop,
  // 推理引擎（多线索交叉推理）
  MemoryInferenceEngine,
  // 4 项仿人推理能力扩展：规则自学习 + 类比迁移 + 情感调制 + 无意识触发
  RuleLearner,
  AnalogyMigrator,
  InferenceEmotionModulator,
  BrainStemAutoInferer,
  // LLM 规则归纳器：让 LLM 从历史记忆中归纳因果规则（仅参与"学规则"）
  LLMRuleInducer,
} from "../brain/index.js";
import {
  BodyCenter,
  BodyBus,
  BodyGateway,
  ReflexArc,
  type BodyAction,
  type BodyActionResult,
  type BodySenseQuery,
  type BodySenseResult,
  type BodyModuleSnapshot,
} from "../body/index.js";
import { Eye } from "../body/eye.js";
import { SemanticAwarenessInferrerImpl } from "../brain/semantic-awareness-inferrer.js";
// 记忆模块整体优化：画像聚合 / 查询扩展 / 隐式反馈 / 记忆目录
import { createUserProfileAggregator } from "../brain/user-profile-aggregator.js";
import { RecallQueryExpander } from "../brain/memory-query-expander.js";
import { MemoryImplicitFeedbackDetector } from "../brain/memory-implicit-feedback.js";
import { MemoryInventory, setGlobalMemoryInventory } from "../brain/memory-inventory.js";
import {
  ConversationTimelineService,
  setConversationTimelineService,
} from "../services/conversation-timeline.js";
import { Ear } from "../body/ear.js";
import { VestibularApparatus } from "../body/vestibular-apparatus.js";
import { HomeostasisCore } from "../body/homeostasis-core.js";
import { registerBodyTools, BODY_CHAT_TOOLS } from "../tools/body-tools.js";
import { getAgentTaskSafety } from "../services/agent-task-safety.js";
import { detectAssistantToneMode } from "../services/assistant-tone-policy.js";
import {
  detectEmotionFromText,
  detectPreferredToneFromText,
  buildToneGuidance,
  type EmotionState,
} from "../services/user-personalization/emotion-tone.js";
import { runPlanExecuteLoop, type PlanExecuteLoopResult } from "../agent/plan-execute-loop.js";
import { InboxService } from "../services/inbox-service.js";
import { setBudgetAlertSink } from "../services/llm-budget-guard.js";
import { ProactiveContactPolicyService } from "../services/proactive-contact-policy.js";
// 主动性多元化模块（ProactivityHub）+ 节律感知（RhythmCore）+ 统一主动性管道
import { ProactivityHub } from "../proactivity/proactivity-hub.js";
import { InterestWatcher } from "../proactivity/interest-watcher.js";
import { startMediaRetention } from "../services/media-retention-service.js";
import { ProactivitySuppressionStore } from "../proactivity/suppression-store.js";
import { FrequencyGovernor } from "../proactivity/frequency-governor.js";
import { PresenceService } from "../proactivity/presence-service.js";
import { PhoneSignalBucketStore } from "../proactivity/phone-signal-buckets.js";
import { ProactiveDeliveryService } from "../proactivity/delivery-service.js";
// ─── 「通知即界面」（2026-11-13）：通知栏按钮 = 聊天卡按钮的第二个渲染面 ───
import { ActionIntentStore } from "../proactivity/action-intent-store.js";
import {
  ActionIntentService,
  loadActionIntentSecret,
} from "../proactivity/action-intent-service.js";
import { registerNotificationActionExecutors } from "../proactivity/notification-action-executors.js";
// §4.3「回复」闭环：通知栏回的一句话经此进主会话（与 WS chat.user_message 同一个 AgentCore）
import { runChatTurnForActor } from "../services/chat-turn-runner.js";
// 「了解你」画像缺口提问（PRD §3.6）：每日一问 + 答案入档
// 承诺跟进（PRD §3.5）：未来个人事件的事后一句，落 commitments(kind='follow_up')
import { FollowUpService, isFollowUpFeatureEnabled, setFollowUpService } from "../proactivity/followup-service.js";
// 轻量健康（PRD §10 需求八）：用药提醒 / 作息周报 / 喝水久坐。不开定时器、不新建存储、
// 不新造按钮——三类提案只经 submitProposal，闭环只认 proactive.outcome 回灌
import { HealthService, isHealthFeatureEnabled, setHealthService } from "../proactivity/health-service.js";
import { NOTIFY_ACTION, DEFAULT_SCHEDULE_SNOOZE_MS } from "../proactivity/notification-actions.js";
import { AgentActivityStore } from "../proactivity/activity-store.js";
import { AttentionStore } from "../proactivity/attention-store.js";
import { ReachRouter, type ReachChannelDeps } from "../proactivity/reach-router.js";
import { OutcomeStore } from "../proactivity/outcome-store.js";
import { AgentPulseService } from "../proactivity/agent-pulse.js";
import { AgentChatService } from "../proactivity/agent-chat.js";
// 共享上下文快照（2026-11-25 接缝 2）：pulse 与情报判断吃同一份事实
import {
  buildSharedContext,
  collectOpenLoops,
  presenceText,
  screenFocusText,
  type SharedContextSnapshot,
} from "../proactivity/context-snapshot.js";
import { listFollowUps } from "../services/followup-store.js";
import { intelTierFor } from "../proactivity/intel/intel-tier.js";
// ─── 五层主动性架构（传感→评估→仲裁→目标→表达）───
import { registerFeeder } from "../proactivity/sensors/kernel.js";
import type { ScreenFocusKind, Signal } from "../proactivity/sensors/types.js";
import { ScreenFocusSensor } from "../rhythm/sensors/screen-focus-sensor.js";
// 外部信源收编（2026-10-10）：邮件/日历/财务 → ProactiveSensor 适配器
import { buildMailSignal } from "../proactivity/sensors/mail-signal.js";
import { IcsSensor } from "../proactivity/sensors/ics-sensor.js";
import { FinanceSensor } from "../proactivity/sensors/finance-sensor.js";
import { SubscriptionSensor, RENEWAL_AHEAD_DAYS, RENEWAL_REMIND_HOUR } from "../proactivity/sensors/subscription-sensor.js";
import { PhoneDataFallbackSensor } from "../proactivity/sensors/phone-data-fallback-sensor.js";
import { SourceStore, sourceStoreRoot } from "../proactivity/source-store.js";
import { ArbiterV2, interruptCost } from "../proactivity/arbiter-v2.js";
import { ReachDecisionService } from "../proactivity/reach-decision-service.js";
import {
  appendEventAudit,
} from "../proactivity/mapping-executor.js";
import { registerBuiltinProactiveSources } from "../proactivity/module.js";
import {
  createProactivityRulesLayer,
  createBranchesLayer,
  createLocationTriggers,
  createSensorLayer,
} from "../proactivity/module-factory.js";
import { WorldBoard, bridgeSensorKernelToBoard } from "../proactivity/world-board.js";
import { deriveOrderSignal } from "../proactivity/shopping-signal.js";
import { registerOrderStatusTools } from "../tools/shopping-tools.js";
import { registerBillParcelTools } from "../tools/bill-parcel-tools.js";
import { TurnAsideQueue } from "../proactivity/turn-aside-queue.js";
import { formatCurrentStatePrompt } from "../agent/current-state-prompt.js";
import { resolveAutoMailAccounts } from "../proactivity/auto-mail-account.js";



/** 读 ndjson 尾部 N 行（P3 自诊断用；文件缺失/损坏返回空） */
function readNdjsonTail(path: string, maxLines: number): unknown[] {
  try {
    if (!existsSync(path)) return [];
    const raw = readFileSync(path, "utf8");
    const lines = raw.trim().split("\n");
    const out: unknown[] = [];
    for (const line of lines.slice(-maxLines)) {
      try {
        out.push(JSON.parse(line));
      } catch {
        /* 跳过半行 */
      }
    }
    return out;
  } catch {
    return [];
  }
}
import { GoalBoard } from "../proactivity/goal-board.js";
import { GoalPlanner } from "../proactivity/goal-planner.js";
import { GoalRunner } from "../proactivity/goal-runner.js";
import { GoalIntrospector } from "../proactivity/goal-introspector.js";
import { GoalNightlyJob, createGoalSemanticVerifier } from "../proactivity/goal-nightly.js";
import { buildGoalCostReport } from "../proactivity/goal-cost.js";
import { buildUnifiedGoalView } from "../proactivity/goal-unified-view.js";
import { GoalSignalBridge } from "../proactivity/goal-signal-bridge.js";
import { DiscoveryLayer, primarySubjectOf } from "../proactivity/discovery-layer.js";
import { AuditTrailService } from "../proactivity/audit-timeline.js";
import { ProactiveCaller, type CallOutcome } from "../proactivity/proactive-caller.js";
import { fabricSelftest } from "../proactivity/selftest.js";
import { CostCalibrator } from "../proactivity/cost-calibrator.js";
import { subscribeProactiveOutcomeFanout } from "../proactivity/outcome-fanout.js";
import { ScheduleAssertionStore } from "../proactivity/branches/schedule-assertion-store.js";
import { WatchTaskStore } from "../proactivity/branches/watch-tasks.js";
import { IntelService } from "../proactivity/intel/intel-service.js";
import {
  bridgeSensorKernelToIntel,
  ContentSourceRegistry,
} from "../proactivity/intel/content-source-registry.js";
import { createIntelJudge } from "../proactivity/intel/intel-judge.js";
import {
  IdeasService,
  type IdeasBlockedSurface,
  type IdeasScanItem,
  type IdeasTurn,
} from "../proactivity/ideas/ideas-service.js";
import { readWalTurns } from "../services/profile-write-scheduler.js";
import { createIntelComposer } from "../proactivity/intel/intel-compose.js";
import { createChatProviderResolver } from "../external-model/chat-provider-resolver.js";
import { describeProactivityModelPins, proactivityModelPin } from "../proactivity/model-pins.js";
import { WatchBoard } from "../services/watch-board.js";
import { UserRhythmStore, parsePrepMinutesFromFact } from "../services/user-rhythm-store.js";
import { createUserStyleBrief } from "../brain/user-style-brief.js";
import { ProfileRouter, setProfileRouter } from "../brain/profile-router.js";
import { registerProfileQueryTool } from "../tools/profile-query-tool.js";
import { SpeechHub } from "../proactivity/speech-express.js";
import { TurnLocationHook, formatActorLocationBrief } from "../services/turn-location-hook.js";
import { OnboardingIntroService } from "../services/onboarding-intro-service.js";
import { setOnboardingHintRuntime } from "../services/onboarding-state.js";
import {
  MobilePushService,
  type PushAttemptResult,
  type PushInput,
} from "../proactivity/mobile-push-service.js";
import { createOfflineEventPusher } from "../proactivity/offline-event-pusher.js";
import { AlarmClockService, buildWakeFallback } from "../services/alarm-clock/alarm-clock-service.js";
import { registerAlarmRoutes } from "../routes/http/alarms.js";
import { ProactivePipeline, IN_CONVERSATION_WINDOW_MS } from "../proactivity/proactive-pipeline.js";
import { MessageOutbox } from "../proactivity/message-outbox.js";
import { unreadFactId, goalFactId } from "../proactivity/fact-identity.js";
import { EgressPolicyService } from "../security/egress-policy.js";
import { CredentialBroker } from "../security/credential-broker.js";
import { SilenceLog } from "../proactivity/silence-log.js";
import { PendingConfirmationStore } from "../proactivity/pending-confirmation-store.js";
import { PreferenceChangeTrigger } from "../proactivity/triggers/preference-change-trigger.js";
import type { ProactiveImportance, ProactiveProposal } from "../proactivity/pipeline-types.js";
import { registerAgentTasksTools } from "../tools/agent-tasks-tools.js";
import {
  ConsumptionLedgerListener,
  isConsumptionTool,
  summarizeToolPayload,
} from "../services/consumption-ledger-listener.js";
import { fetchHotRankings } from "../services/hot-rankings.js";
import { RhythmCore } from "../body/rhythm-core.js";
import { UserProfileStore } from "../services/user-personalization/user-profile-store.js";

/**
 * MCP 工具发现放到后台：单 server 最长 15s，stdio initialize 卡死时吃满 30s，
 * 不能让这段时间挡住服务监听。发现完成后再注册工具（注册表与聊天工具列表
 * 都支持后置写入），失败只丢这一批外部工具。
 */
async function discoverMcpToolsInBackground(
  mcpClientService: McpClientService,
  toolRegistry: ToolRegistry,
  log: (line: string) => void,
): Promise<void> {
  const startedAt = Date.now();
  try {
    await mcpClientService.discoverTools();
  } catch (err) {
    log(`[MCP] 工具发现失败: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  const tools = mcpClientService.listTools();
  if (tools.length === 0) {
    log("[MCP] 已配置 server 但未发现可用工具，请确认 mcporter 中已正确配置 server alias");
    return;
  }
  registerMcpTools(toolRegistry, mcpClientService);
  setMcpChatTools(buildMcpChatTools(mcpClientService));
  // 工具向量预热（2026-11-20）：本地 bge 侧车就绪后，后台把可检索工具的向量算进
  // 缓存——否则首个 tool_discover(query) 要现算 200+ 条，混合召回首轮不可用。
  void (async () => {
    try {
      const cfg = getToolSearchConfig();
      if (!isEmbeddingSearchEnabled()) {
        log("[tool-embedding] 语义向量通道未启用，跳过预热（检索保持 BM25）");
        return;
      }
      const useLocal = cfg.embeddingProvider !== "openai" && cfg.neuralEmbedEnabled !== "off";
      if (!useLocal) {
        // 远端档（ECS 2vCPU 本地宿主不稳）：直接预热 SiliconFlow bge-m3
        const seen = new Set<string>();
        const items = getBuiltinAgentChatTools()
          .filter((t) => t.type === "function" && Boolean(t.function?.name) && !seen.has(t.function!.name) && seen.add(t.function!.name))
          .map((t) => ({
            registryName: (t as { function: { name: string } }).function.name,
            embeddingViews: buildEmbeddingViews(t),
          }));
        const stats = await ensureToolEmbeddings(items);
        log("[tool-embedding] 预热完成 computed=" + stats.computed + " reused=" + stats.reused + " failed=" + stats.failed);
        return;
      }
      // 本地档：等 bge 侧车真正可推理（端口绑定 ≠ 模型就绪，否则熔断器会被打开）
      const { probeNeuralSidecar } = await import("../tools/tool-search/neural-sidecar.js");
      if (!(await probeNeuralSidecar(15_000))) throw new Error("工具向量通道 15s 内未就绪");
      const seen = new Set<string>();
      const items = getBuiltinAgentChatTools()
        .filter((t) => {
          if (t.type !== "function") return false;
          const name = t.function.name;
          return Boolean(name) && !seen.has(name) && seen.add(name);
        })
        .map((t) => ({
          registryName: (t as { function: { name: string } }).function.name,
          embeddingViews: buildEmbeddingViews(t),
        }));
      const stats = await ensureToolEmbeddings(items);
      log("[tool-embedding] 预热完成 computed=" + stats.computed + " reused=" + stats.reused + " failed=" + stats.failed);
    } catch (e) {
      log("[tool-embedding] 预热失败（不影响主链路）: " + (e instanceof Error ? e.message : String(e)));
    }
  })();
  log(
    `[MCP] 已发现并注册 ${tools.length} 个 MCP 工具（${mcpClientService
      .listServers()
      .map((s) => s.alias)
      .join(", ")}，耗时 ${Date.now() - startedAt}ms）`,
  );
}

/** 日志字段抹除路径：请求头/体里的凭据即使被序列化进日志也只留 ***（不落密钥） */
const LOGGER_OPTIONS = {
  redact: {
    paths: [
      "req.headers.authorization",
      "req.headers.x-api-key",
      "req.body.apiKey",
      "req.body.modelProvider.apiKey",
      "req.body.tts.apiKey",
      "req.body.mail.pass",
    ],
    censor: "***",
  },
};

export async function createAppServices(
  options: { socketMode?: boolean } = {},
): Promise<AppServices> {
  // socketMode：端口由监督进程持有，本进程只消费它递来的连接，因此不自建监听。
  const app = Fastify(
    options.socketMode
      ? { logger: LOGGER_OPTIONS, serverFactory: (handler) => createServer(handler) }
      : { logger: LOGGER_OPTIONS },
  );
  registerReadinessGate(app);
  const stopRuntimeMetrics = startRuntimeMetrics();
  app.addHook("onClose", async () => stopRuntimeMetrics());
  await app.register(cors, {
    origin: true,
    credentials: true,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
  });
  // 限流按身份分键要用已验证 token，但 token 服务在下面才 new 出来 —— 这里留一个
  // 后绑定引用：hook 每个请求实时读取，注册顺序（早于鉴权周界）保持不变。
  let accessAuthServiceForLimit: AccessAuthService | null = null;
  await registerHttpRateLimit(app, getHttpRateLimitRuntime(), {
    resolveVerifiedActor(req) {
      const token = AccessAuthService.extractToken({
        authorization: req.headers.authorization,
        queryToken: (req.query as { token?: string } | undefined)?.token,
      });
      if (!token) return null;
      return accessAuthServiceForLimit?.verifyToken(token)?.userId ?? null;
    },
  });
  await app.register(websocket);
  await app.register(multipart, { limits: { fileSize: 500 * 1024 * 1024 } });

  const sessionService = new SessionService();
  // 启动期并行化：把无相互依赖的持久化 load / MCP 工具发现收集为并行任务，
  // 在首次使用其结果之前统一等待，避免各文件 IO 串行累加启动耗时。
  const bootLoads: Promise<unknown>[] = [];
  bootLoads.push(getChatThreadPersistence().load());
  // 滚动摘要增强器：trim 丢弃历史消息时，LLM 增量生成高质量 recap（模拟人类记忆，保留原意）。
  // 未配置任何 provider 密钥时返回 null（仅保留已有 recap 行，不影响对话主链路）。
  getChatThreadStore().setRecapSummarizer(createLlmRollingRecapSummarizer());
  const scheduleTaskService = new ScheduleTaskService();
  // 用户作息偏好（分级提醒的冷启动习惯源）：顶层初始化，与 brain 开关解耦——
  // 设置接口 / 对话自述捕获在任何形态下都可用；habit provider 在 brain 块内装配。
  initScheduleHabitStore();
  // 在场足迹：作息由 agent 观察「用户何时在线」得出（工具调用 / 对话 / 设备上下线打点），
  // 顶层初始化，与 brain 开关解耦——打点在任何形态下都要生效，否则观察链断供。
  initPresenceFootprintStore();
  // 日程冲突检测 + 预订↔日程联动桥（程序层能力，LLM 只负责转述）
  const scheduleConflictService = new ScheduleConflictService(scheduleTaskService);
  const scheduleBookingBridge = new ScheduleBookingBridge(scheduleTaskService, scheduleConflictService);
  const weatherService = new WeatherService();
  const weatherPrefsService = new WeatherPrefsService();
  const infoHubService = new InfoHubService();
  const browserSessionService = new BrowserSessionService();
  const upstreamSearchService = new UpstreamSearchService(infoHubService);
  const videoGrabService = new VideoGrabService();
  setVideoGrabServiceRef(videoGrabService);
  const realFundsWallet = new RealFundsWalletService();
  const paymentService = new PaymentService();
  const alipayBotService = new AlipayBotService();
  // 商家下单服务：从 data/merchants.json 加载商家目录，按意图路由商家并桥接支付宝下单→支付短链
  const merchantOrderService = new MerchantOrderService(
    process.env.MERCHANT_REGISTRY_FILE ?? join(getDataDir(), "merchants.json"),
    alipayBotService,
  );
  bootLoads.push(merchantOrderService.load());
  const auditService = new AuditService();
  const computeQuotaService = new ComputeQuotaService();
  const companionService = new CompanionService();
  const agentMemorySyncService = new AgentMemorySyncService();
  // 重要日子服务（2026-12-25 架构优化）：独立 SQLite 权威库（ImportantDateStore）+ 单一行锁写入，
  // 不再整表读写 AgentMemorySyncService KV。全进程唯一实例：工具 / HTTP 路由 / 增量扫描 /
  // 晚览读侧共用同一份；年度提醒任务由本服务物化并锁定所有权（外部 update/delete 被拒）。
  const importantDateService = new ImportantDateService({
    scheduleTaskService,
  });
  // 统一持久事件箱（2026-12-25 后台架构统一 P0）：所有重要日子相关 Hook 只入箱，
  // 由 DomainEventWorker 毫秒级消费进唯一主链路；进程重启/崩溃不丢。
  const domainEventOutbox = new DomainEventOutbox();
  setActiveDomainEventOutbox(domainEventOutbox);
  const unifiedIdempotencyService = new UnifiedIdempotencyService();
  // ─── 安全边界（2026-12-11，Sentinel 式）───
  // 出口策略：花钱/不可逆动作必须有用户侧能力授权，其余放行并审计。
  // 凭证保险箱：真实密钥只在宿主侧注入，模型上下文只出现 `$cred:connector:name`。
  const securityDataDir = join(getDataDir(), "security");
  const egressPolicy = new EgressPolicyService({
    grantsPath: join(securityDataDir, "capabilities.json"),
    auditPath: join(securityDataDir, "egress-audit.ndjson"),
  });
  let credentialBroker: CredentialBroker | null = null;
  try {
    credentialBroker = new CredentialBroker({ dataDir: securityDataDir });
  } catch (err) {
    console.warn(`[Security] 凭证保险箱不可用（凭证代理禁用）: ${err instanceof Error ? err.message : String(err)}`);
  }
  const toolRegistry = new ToolRegistry({
    egress: egressPolicy,
    ...(credentialBroker ? { credentials: credentialBroker } : {}),
  });
  const lifeSignalHubService = new LifeSignalHubService(
    join(getDataDir(), "life-signals.json"),
  );
  bootLoads.push(lifeSignalHubService.load());
  const anticipationEngineService = new AnticipationEngineService(
    join(getDataDir(), "anticipation-candidates.json"),
  );
  bootLoads.push(anticipationEngineService.load());
  const marketSignalService = new MarketSignalService(lifeSignalHubService);
  const messageHubService = new MessageHubService(join(getDataDir(), "message-hub.json"));
  bootLoads.push(messageHubService.load());
  // 订单信号派生的 emit 闭包（2026-10-19 handoff 数据源半边）：晚绑定——
  // sensorKernel 在下方才创建。
  let emitShoppingOrder:
    | ((signal: Omit<import("../proactivity/sensors/types.js").Signal, "stream">) => void)
    | null = null;
  // 账单/快递流的信号出口（晚绑定：sensorKernel 在下方才创建）。
  // 声明提前是因为汇入服务的 emit 闭包会在装配早期就被创建——
  // 若等到后面才声明，闭包早于声明执行会踩 TDZ。
  let emitBillParcel:
    | ((signal: Omit<import("../proactivity/sensors/types.js").Signal, "stream">) => void)
    | null = null;
  // 快递追踪服务（2026-12-13）晚绑定：账单/快递汇报器的「快递是否已被追踪接手」回调、
  // 工具与通知执行器都在本服务之前或之后构造，统一经 ref 取同一个实例。
  // 快递状态汇报器在管道装配段创建（被动短信推出的状态变化经它直接汇报）。
  const parcelTrackingRef: { current: ParcelTrackingService | null } = { current: null };
  const parcelStatusReporterRef: { current: ParcelStatusReporter | null } = { current: null };
  // 账单/快递主动汇报的同类冷却与提案构造已抽到 BillParcelReactiveReporter（可测）。
  // submit 晚绑定：proactivePipeline 在本服务之后才创建，直接引用会踩 TDZ，
  // 故经 ref 间接取——调用发生时管道已就绪。
  const billParcelReporter = new BillParcelReactiveReporter({
    submit: (proposal) => proactivePipelineRef.current?.submitProposal(proposal),
    // 快递由追踪链路负责开口时，本汇报器只报账单部分（2026-12-13）；
    // 追踪没装上 / 这个单号没盯上时返回 false，照旧兜底通知取件码。
    parcelHandledByTracking: (info) => {
      const parcel = info.entries.find((e) => e.category === "parcel");
      return !!parcel?.trackingNo && parcelTrackingRef.current?.isTracking(info.actorId, parcel.trackingNo) === true;
    },
  });
  // ─── 快递追踪（2026-12-13）───
  // 数据源：快递100（有 key）或 fixture（离线演示）；PARCEL_TRACKING_DISABLED=1 整体关闭。
  // 存储按用户分文件（data/parcel-tracking/<actorId>.json）。
  // 晚绑定 ref 已在文件上方声明：账单/快递汇报器与本服务构造顺序不同，调用时才取。
  const parcelTrackingProvider = resolveParcelTrackingProviderFromEnv();
  const parcelTrackingStore = new ParcelTrackingStore({ dataPath: getDataDir() });
  const parcelTrackingService = new ParcelTrackingService({
    store: parcelTrackingStore,
    provider: parcelTrackingProvider,
  });
  // 晚绑定回填：此处之后构造的账单/快递汇报器、工具、执行器都能取到同一个实例
  parcelTrackingRef.current = parcelTrackingService;
  // 入站消息**分发器**（2026-11-13 修 bug：此前此处与装配层下方各赋一次
  // messageHubService.onInbound，后者整体覆盖前者 → 订单信号派生（deriveOrderSignal /
  // emitShoppingOrder）永远不执行，shopping 流恒空、订单查询工具永远查不到东西）。
  //
  // 改成「注册 handler」而非「整体覆盖」：任何后续装配都只能追加链路，不能顶掉
  // 已装好的链路。分发器在消息中心创建后立刻装上，因此不存在"消息先到、handler
  // 还没装"的窗口期（此前正是这个窗口期让第一次赋值形同虚设）。
  const inboundHandlers: Array<
    (input: import("../services/message-hub-service.js").MessageHubInboundInput, message: import("../services/message-hub-service.js").MessageHubMessage) => void
  > = [];
  messageHubService.onInbound = (input, message) => {
    for (const handler of inboundHandlers) {
      try {
        handler(input, message);
      } catch (e) {
        console.warn(
          `[MessageHub] 入站 handler 异常（忽略，不影响其他链路）: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
    }
  };
  // 订单信号派生（2026-10-19 handoff 数据源半边）：手机通知捕捉里命中订单词的
  // （美团/饿了么/骑手/已送达…），派生成 shopping 流信号喂进 SensorKernel →
  // 跨源采集库。查询面是 order.status 工具（tools/shopping-tools.ts）。
  // （包裹聚合已下线，2026-10-28 用户拍板：查快递直接走平台订单页实时状态）
  inboundHandlers.push((input, message) => {
    const inboundText = message.text ?? input.text ?? "";
    if (emitShoppingOrder) {
      const signal = deriveOrderSignal({
        actorId: input.actorId,
        platform: String(input.platform ?? ""),
        title: input.title ?? "",
        text: inboundText,
      });
      if (signal) emitShoppingOrder(signal);
    }
  });
  const messagePlatformGateway = new MessagePlatformGateway();

  const skillManager = new SkillManager();
  skillManager.configureEnabledPersistence(join(getDataDir(), "skill-enabled.json"));
  // 自我进化技能（code + procedural）磁盘持久化目录：跨重启恢复"越用越强"的技能
  skillManager.configureEvolvedSkillsDir(join(getDataDir(), "skills-evolved"));
  skillManager.configureProceduralSkillsDir(join(getDataDir(), "skills"));
  // SkillCurator 质量巡检：每小时归档长期未使用的 procedural 技能（磁盘保留，不物理删除）
  backgroundRuntime.schedule({
    name: "skill-curator-grooming",
    owner: "skills",
    criticality: "low",
    intervalMs: 60 * 60 * 1000,
    firstDelayMs: 60 * 60 * 1000,
    skipWhenBusy: true,
    timeoutMs: 60_000,
    run: () => {
      try {
        skillManager.runCuratorGrooming();
      } catch (e) {
        console.warn("[SkillCurator] 巡检异常:", e);
      }
    },
  });
  const skillMetadataValidator = {
    validateMetadata(metadata: unknown) {
      return SkillValidator.validateMetadata(metadata as SkillMetadata);
    },
  };
  // 社区技能（world free-market）已随 Agent World 删除（2026-12-14）。
  toolRegistry.setSkillManager(skillManager);
  // 工具超时预算 ← 技能声明（2026-10-12）：把 `SkillMetadata.timeoutMs` 接进工具循环的
  // 超时解析，作为**下界**（工具的通用兜底档/30s 默认值不得把它吃掉）。
  // 事故背景：声明此前只被 skill-sandbox 消费，实盘量出 10 个技能声明 30~120s 全被
  // 30s 钳住（travel.plan-itinerary 声明 120s / 实测 57s → 被击杀 → 行程卡整轮缺席）。
  // 接上之后，新增慢工具只需在技能里声明 timeoutMs，不必再改工具循环。
  setDeclaredSkillTimeoutResolver(declaredSkillTimeoutFromManager(skillManager));
  // 技能管理工具（skill.list / skill.view / skill.manage）：让 LLM 自主查询/沉淀/修补 procedural 技能
  registerSkillManageTools(toolRegistry, skillManager);

  registerWebTools(toolRegistry, infoHubService, upstreamSearchService, videoGrabService);
  registerVideoTools(toolRegistry, videoGrabService, upstreamSearchService);
  registerHttpTools(toolRegistry);

  // ========== MCP 客户端服务 ==========
  const mcpClientService = new McpClientService();
  await Promise.all(bootLoads);
  // MCP 工具发现不在启动关键路径上：它要 spawn 子进程 / 调 HTTP 端点，单 server
  // 最长 15s，stdio initialize 卡死时吃满 30s 超时。发现完成后再补注册工具即可，
  // 期间服务照常监听，聊天工具列表随之刷新。
  if (mcpClientService.listServers().length > 0) {
    void discoverMcpToolsInBackground(mcpClientService, toolRegistry, (line) =>
      app.log.info(line),
    );
  } else {
    app.log.info("[MCP] 未配置 MCP Server（可通过 data/mcp-servers.json 或 MCP_SERVERS 环境变量配置）");
  }

  registerBrowserTools(toolRegistry, browserSessionService);
  registerClockTools(toolRegistry);
  registerWeatherTools(toolRegistry, weatherService);
  registerMarketQuoteTools(toolRegistry);
  let messageBridgeService: MessageBridgeService;

  const agentRelayService = new AgentRelayService();
  const wsConnectionRegistry = new WsConnectionRegistry();
  // 客户端版本更新推送（2026-10-21）：配了 UPDATE_MANIFEST_SOURCE_URL 才启用——
  // 云端版（腾讯机）与 byok 本地 runtime 各自从更新控制面拉清单、变化沿 wss 广播
  startClientUpdatePusher(wsConnectionRegistry);

  scheduleTaskService.setWeatherBriefHandler(async (task) => {
    const prefs = weatherPrefsService.get(task.sessionId);
    // 兜底同明日速览（2026-10-23）：天气位置偏好无客户端写入口，取最新定位
    const loc = prefs ?? (await weatherLocationProvider(task.sessionId));
    if (!loc) {
      return { type: "weather_brief", ok: false, error: "没有可用定位，请先在客户端开启定位后重试" };
    }
    const brief = await weatherService.getBrief(
      loc.latitude,
      loc.longitude,
      loc.timezone || task.timezone || "auto",
      loc.label,
    );
    const message = `${brief.locationLabel ? `${brief.locationLabel} ` : ""}${brief.weatherText}，当前 ${Math.round(brief.currentTempC)}°C（体感 ${Math.round(brief.apparentTempC)}°C），今日 ${Math.round(brief.todayMinC)}–${Math.round(brief.todayMaxC)}°C。穿衣建议：${brief.clothingAdvice}`;
    wsConnectionRegistry.trySend(
      task.sessionId,
      JSON.stringify({
        type: ServerEventType.WeatherBrief,
        payload: { taskId: task.taskId, message, brief },
      }),
    );
    // 留底由离线镜像出口统一做（offline-event-pusher，2026-12-07 定调）：
    // 天气简报 / 比价结果离线漏投后靠它回填对话线程，这里不重复写。
    return {
      type: "weather_brief",
      ok: true,
      title: task.title,
      message,
      brief,
    };
  });
  const agentPairingService = new AgentPairingService();
  const ttsService = new TtsService();
  const virtualPhoneService = new VirtualPhoneService(ttsService, wsConnectionRegistry);

  // 初始化语音对话服务（LLM + TTS 抽象层）
  const voiceDialogueService = new VoiceDialogueService();

  // 注册 OpenAI provider（默认）
  const openaiLLMAdapter = new OpenAILLMAdapter();
  voiceDialogueService.registerProvider("openai", {
    tts: new OpenAITTSAdapter(ttsService),
    llm: openaiLLMAdapter,
  });
  // 零配置启动门禁：byok 捆绑形态下用户首启还没填 key，这里必须能过——
  // 否则服务在装配期就 abort，3000 从不监听，客户端只能「界面能开但连不上」。
  if (!openaiLLMAdapter.isConfigured()) {
    app.log.warn(
      "[VoiceDialogue] 未配置 OPENAI_API_KEY —— 语音通话的 LLM 暂不可用" +
        "（服务已降级，不影响其它能力）；在「设置-模型服务」填入 key 后重启 runtime 即恢复。",
    );
  }

  // 注册 MiniMax TTS provider（speech-2.5，中文拟真度最佳，优先使用）
  const minimaxTTS = new MiniMaxTTSAdapter();
  if (minimaxTTS.isEnabled()) {
    voiceDialogueService.registerProvider("minimax", {
      tts: minimaxTTS,
      llm: new OpenAILLMAdapter(),
    });
    voiceDialogueService.setDefaultProvider("minimax");
    app.log.info("[VoiceDialogue] MiniMax TTS 已启用，设为默认提供商");
  }

  if (!minimaxTTS.isEnabled()) {
    app.log.info("[VoiceDialogue] MiniMax TTS 未配置，语音对话使用 OpenAI 作为默认提供商");
    voiceDialogueService.setDefaultProvider("openai");
  }

  // 初始化 Agent 底层语音能力中枢（TTS + WS 推送）。
  // 作为 Agent 的底层能力，被 voice.speak 工具、智能提醒、主动消息等场景统一调度。
  const voiceMessageService = new VoiceMessageService();
  voiceMessageService.setTtsService(ttsService);
  // 初始化图像生成能力服务（OpenAI 兼容 text-to-image，下载到本地静态目录）。
  // 与语音消息同模式：独立目录 data/images/{actorId}/{imageId}.png，HTTP 走 /agent/images。
  const imageGenerationService = new ImageGenerationService();
  upstreamSearchService.setImageStorageService(imageGenerationService);
  // 初始化文件/文档处理能力服务（read/write/parse_pdf/parse_office/export_format）。
  // 独立目录 data/user-files/{actorId}/{fileName}，HTTP 走 /agent/files。
  const fileProcessingService = new FileProcessingService();
  // 初始化邮件/短信主动发送服务（SMTP + 阿里云短信，凭证从环境变量读取）。
  const emailSmsService = new EmailSmsService();
  app.addHook("onClose", () => emailSmsService.close());
  // 邮箱所有权验证码（OTP）：注册/登录前向自报邮箱发码证明所有权；
  // 凭据复用 emailSmsService 的 OUTBOUND_SMTP_*（未配置时 OTP 闸不生效）。
  // 状态落盘（data/email-otp.json）并在启动时恢复：重启不能把用户已收到的
  // 验证码一起作废（2026-12-08 线上：发码 3 秒后重启，登录被判验证码失效）。
  const emailOtpService = new EmailOtpService();
  await emailOtpService.load();
  // 初始化媒体音乐服务（搜索 + WS 推送播放控制事件）。
  // 登录音源（2026-09-18）：注入浏览器会话库——用户导入 music.163.com Cookie 并授权后，
  // 播放 URL 解析带用户身份（VIP 曲目用其会员权益）；无会话自动回退匿名。
  const mediaMusicService = new MediaMusicService(wsConnectionRegistry, undefined, browserSessionService);
  // 初始化健康/运动数据服务（data/health/{actorId}.json，1s 防抖落盘）。
  // 初始化财务深度服务（data/finance/{actorId}/{transactions,budgets}.json + reports/）。
  const financeDeepService = new FinanceDeepService(join(getDataDir(), "finance"));
  // 初始化订阅盘点服务（财务管家 P0：候选检测/确认/使用率/续费前提醒，
  // 与账本同目录 subscriptions.json，懒加载 + 写穿）。
  const subscriptionAuditService = new SubscriptionAuditService({
    financeDeepService,
  });
  // 扣款驱动（2026-12-13）：importTransactions 是财务账本唯一的写入口，每入一笔就触发
  // 订阅台账对账——匹配到已确认订阅的扣款时回写最近扣款日、续费日推到下一期，台账写入
  // 钩子再唤醒续费传感器。事件驱动，这里不起定时器；钩子出错只记日志，不影响记账。
  financeDeepService.setTransactionHandler((actorId) => {
    subscriptionAuditService
      .syncFromLedger(actorId)
      .catch((error) => console.error("[Bootstrap] 订阅扣款对账失败:", error));
  });
  // 服务端主动读图的视觉模型（与主对话外部模型对齐，模型不支持看图/未配 key 时为 null）：
  // 数据入口的截图抽取和订阅页的截图识别共用这一个实例，别处不要再各造一份。
  const ingestVisionExtract = createIngestVisionExtract();
  // 初始化账单管理服务（订阅与财务清理：账单追踪/到期提醒/缴费入账联动预算，
  // 与账本同目录 bills.json，懒加载 + 写穿）。
  const billManagementService = new BillManagementService({
    financeDeepService,
  });
  // 初始化社交主动出击服务（Twitter OAuth 1.0a + 微博 + 小红书/朋友圈占位，凭证从环境变量读取）。
  const socialOutreachService = new SocialOutreachService();
  // 初始化代码执行沙盒服务（python/node 子进程，独立工作目录 data/sandbox/{actorId}/{workspaceId}/）。
  const codeSandboxService = new CodeSandboxService();
  // 初始化购物/下单服务（页面执行：内置浏览器优先 + 无头兜底 + 扫码登录门）。
  // 本地订单表 data/shopping/orders.json（单日预算统计依据）+ 支付宝钱包通道（收银台代付）。
  const shoppingOrderStore = new ShoppingOrderStore(join(getDataDir(), "shopping", "orders.json"));
  // 共用浏览器桥：用户与 Agent 共用客户端内嵌浏览器（WebView2）。
  // Agent 的 shared_browser.* 动作经此转发到用户正在看的浏览器执行；
  // 所有 invoke/失败写审计（AuditService）。
  const sharedBrowserCoordinator = new SharedBrowserCoordinator(auditService);
  // 可信输入网关（CDP 桥）：总开关 SHARED_BROWSER_CDP_ENABLED（默认关）；
  // 客户端显式开启调试端口并上报端点后，trusted 工具用 Playwright 直连用户浏览器。
  const sharedBrowserCdpGateway = new SharedBrowserCdpGateway();
  // CDP over WS 隧道（2026-11-22）：云端部署下客户端上报的 127.0.0.1 调试端口
  // 服务端不可达，这里在服务端本机开代理、经聊天 WS 把字节转发到用户电脑，
  // 让桌面端真正使用自己的内置浏览器（登录态即用户本人），与手机端共用同一账号。
  const cdpTunnelHub = new CdpTunnelHub({
    send: (actorId, payload) => sharedBrowserCoordinator.sendToExecutor(actorId, payload),
  });
  // 通用浏览器层（内置浏览器优先 + 无头+Cookie 兜底）：购物、通用网页操作
  // （agent_browser）、预订报价共用同一套面板租约与登录门。
  const browserRuntime = new BrowserRuntime({
    coordinator: sharedBrowserCoordinator,
    gateway: sharedBrowserCdpGateway,
    browserSessionService,
    cdpTunnel: cdpTunnelHub,
  });
  // 开机预热常驻 Chromium（2026-11-19）：服务启动就把浏览器进程与渲染管线建好，
  // 用户第一次真要开网页时不再吃冷启动（云端首次任务省 1~3 秒，也少一次风控
  // 「全新实例」指纹）。best-effort：异步、不阻塞启动、失败静默。
  void browserRuntime
    .warmup()
    .then((ok) => {
      if (ok) console.log("[browser] 常驻 Chromium 已预热（复用实例，不再每次冷启动）");
    })
    .catch(() => {});
  // 保存登录态须用户同意（2026-10-25 拍板）：征询走共用浏览器桥推客户端弹条，
  // 答复经 ws 回来落到会话存储（问一次记住，deny 后不再问也不再存）。
  sharedBrowserCoordinator.onSaveLoginDecision = (actorId, siteId, allowed) => {
    void browserSessionService.setCaptureConsent(actorId, siteId, allowed);
  };
  // 浏览器层判到 human-required（登录墙 / 验证码）→ 长流程 handoff：
  // 一轮里多个站点需要用户时合并成一次等待步，浏览器页留在可见面板。
  const requestBrowserHandoff = (info: {
    actorId: string;
    sessionId: string;
    siteLabels: string[];
    reason: "login" | "captcha";
    goal?: string;
    continueStep?: string;
    /** 自动检测配置（透传 requestBrowserHumanHandoff；见 browser-human-handoff.ts） */
    probe?: { tool: string; args?: Record<string, unknown>; expect?: string; gapMs?: number };
  }) => {
    try {
      requestBrowserHumanHandoff(info);
    } catch {
      /* 交接失败只丢增强，工具结果里的指引照常返回 */
    }
  };
  // 购物语义的薄包装（续跑步骤固定「继续抓取报价」）。
  // 2026-11-02 用户拍板：handoff 不要求用户点按钮——带 probe 配置走自动检测，
  // TaskPlanProbeRunner 每 12s 窥视一次面板页（只读不导航），登录/验证一完成
  // 就自动收回执行权续跑；「我已完成」按钮仅作兜底。
  const requestShoppingUserHandoff = (info: {
    actorId: string;
    sessionId: string;
    platforms: string[];
    platformLabels: string[];
    reason: "login" | "captcha";
  }) => {
    requestBrowserHandoff({
      actorId: info.actorId,
      sessionId: info.sessionId,
      siteLabels: info.platformLabels,
      reason: info.reason,
      goal:
        info.reason === "login"
          ? `登录${info.platformLabels.join("、")}后继续抓取报价`
          : `完成${info.platformLabels.join("、")}的安全验证后继续抓取报价`,
      continueStep: "继续抓取报价",
      probe: {
        tool: "shared_browser.panel_state",
        args: { siteId: info.platforms[0] ?? "" },
        // matches() 做序列化包含匹配：面板页不再被登录墙/验证码拦住 → blocked:false
        expect: '"blocked":false',
        gapMs: 12_000,
      },
    });
  };
  const shoppingOrderService = new ShoppingOrderService({
    browserSessionService,
    askSaveLoginConsent: (actorId, siteId, siteLabel) =>
      sharedBrowserCoordinator.askSaveLoginConsent(actorId, siteId, siteLabel),
    // 登录墙 / 验证码这类只有用户本人能过的环节 → 长流程 handoff
    // （等待步 + 「我已完成」回执后由 Plan 续跑）；浏览器页留在该页面。
    onUserActionRequired: requestShoppingUserHandoff,
    audit: auditService,
    store: shoppingOrderStore,
    alipayBot: alipayBotService,
    browserExecutor: browserRuntime,
    imageStore: imageGenerationService,
  });
  // 初始化购物比价服务（跨平台同款比价 + 降价监控 + 保险/服务调研对比，只读零副作用）。
  // 到价推送 onPriceAlert 在 ProactivityHub 装配段经 setOnPriceAlert 晚接线。
  // 取数链路：Playwright + 已授权 Cookie（内置浏览器兜底）。
  const shoppingCompareService = new ShoppingCompareService({
    shoppingOrderService,
    upstreamSearchService,
    onUserActionRequired: requestShoppingUserHandoff,
    dataDir: join(getDataDir(), "shopping"),
    // 云端浏览器取回的真实主图落本机（手机端只跟自己的服务端取图）
    imageStore: imageGenerationService,
    // 登录自动闭环（2026-11-21）：后台检测到扫码登录成功 → 自动续跑比价 →
    // 把比价卡主动推给用户，不必回来点「我扫好了 / 继续比价」。
    // synapseBus 在启动后段（3385/4306）赋值，poll 是异步 tick，届时已就绪。
    onLoginAutoReady: (actorId, sessionId, result) => {
      const card = buildToolCard("shopping.compare.prices", result);
      if (!card) return;
      const messageId = `shopping-auto-${sessionId}-${Date.now()}`;
      const text = "登录搞定，我把这几个平台的价格一起比好了——";
      const shoppingOrder = getHistoryLanding().reserveOrder(actorId);
      // 先落库再推送（在线也不丢）：此前只靠离线镜像留底，用户在线收到卡后
      // 重装/换设备/重启 App 历史里没有这条（卡片凭空消失）。
      try {
        getHistoryLanding().land({
          actorId,
          messageId,
          text,
          source: "push_delivered",
          kind: "shopping_compare",
          threadId: sessionId,
          walExtra: {
            pushedCards: [card],
            ...(typeof shoppingOrder === "number" ? { order: shoppingOrder } : {}),
          },
        });
      } catch (err) {
        app.log.warn({ err, actorId }, "[ShoppingCompare] 比价结果卡留底失败（忽略）");
      }
      const bus = synapseBus;
      const payload = {
        type: "agent.shopping_auto_ready",
        payload: {
          title: "比价好了",
          text,
          card,
          messageId,
          ...(typeof shoppingOrder === "number" ? { order: shoppingOrder } : {}),
        },
      };
      if (bus) {
        void bus.sendToUser(actorId, payload);
      } else {
        // 总线尚未装配（启动早期）：直推 WS 兜底，不丢结果
        wsConnectionRegistry.trySend(actorId, JSON.stringify(payload));
      }
      console.log(`[ShoppingCompare] 登录自动闭环：已向 ${actorId} 推送比价结果卡`);
    },
  });
  // 初始化 Agent 通用网页操作服务（有状态会话池，通用网页多步操作：open/click/type/scroll/screenshot/extract_text/wait_for/close）。
  // 执行层复用通用浏览器层：内置浏览器优先；撞登录墙/验证码时走通用 human handoff。
  const agentBrowserService = new AgentBrowserService({
    browserSessionService,
    audit: auditService,
    qrAssist: new QrAssistService({ imageStore: imageGenerationService }),
    runtime: browserRuntime,
    onHumanRequired: (info) =>
      requestBrowserHandoff({
        actorId: info.actorId,
        sessionId: info.sessionId,
        siteLabels: info.siteLabels,
        reason: info.reason,
        goal:
          info.reason === "login"
            ? `登录${info.siteLabels.join("、")}后继续网页任务`
            : `完成${info.siteLabels.join("、")}的安全验证后继续网页任务`,
        continueStep: "继续原来的网页任务",
      }),
  });
  // 共用浏览器桥（sharedBrowserCoordinator / sharedBrowserCdpGateway）已提前到
  // shopping-order 装配段创建：购物页面获取器（内置浏览器优先）复用同一实例。
  // 初始化统一预订服务（方案 A：网约车/家政/餐厅共用编排——两阶段确认 +
  // 单笔/单日限额 + 订单落库；Provider 按 BOOKING_MODE 组装）。
  const bookingConfig = getBookingConfig();
  // 实时报价比价抽象层：local 价格库保底 + 飞猪 FlyAI CLI 实时源（酒店/机票/火车票，
  // 装 flyai CLI 即出价：npm i -g @fly-ai/flyai-cli）+ 浏览器代查源（携程机票）。
  // 源可用性由各自 fetch 内部判定（CLI 未装 / Playwright 未装都如实返回错误），
  // 聚合器汇总，故这里无条件挂载。
  const quoteAggregator = buildQuoteAggregator({
    browserRunner: agentBrowserService,
    // 内置浏览器补价通道：飞猪体验模式（无 API key）价格脱敏时，用用户自己
    // 登录过的可见浏览器开详情页读实价；不可用时该源如实报错，不编价格。
    sharedBrowserRunner: createSharedBrowserRunner(browserRuntime),
  });
  const bookingProviders = buildDefaultBookingProviders(bookingConfig, {
    quoteAggregator,
    // 滴滴官方 MCP 桥接（travel-upgrade-plan P2）：接驳下单真实走滴滴
    mcpClient: mcpClientService,
  });
  const bookingOrderStore = new BookingOrderStore(join(getDataDir(), "booking", "orders.json"));
  // 行后旅行回忆录（travel 双端⑦）：订单库/账本服务在这里注入真实实例
  // （travel-map 路由经 travelMemoir 单例取用，避免同文件双实例读写不一致）
  travelMemoir.configure({
    travelPlanStore,
    bookingOrderStore,
    financeDeepService,
  });
  const bookingService = new BookingService({
    providers: bookingProviders,
    store: bookingOrderStore,
    audit: auditService,
    config: bookingConfig,
  });
  app.log.info(
    `[Booking] 统一预订层已启用（mode=${bookingConfig.mode}，providers=[${bookingProviders.map((p) => `${p.key}:${p.domain}`).join(",")}]，限额 ¥${bookingConfig.maxAmountCny}/单、¥${bookingConfig.dailyBudgetCny}/日）`,
  );
  // 期望效用触达决策层（voice.* / 未来的 phone.* 等主动发声共用）。
  // 依赖的 arbiter / outcome store / presence 在装配后段才创建，用 holder 晚绑定：
  // 闭包在**运行时**（工具被调用时）才读取，那时依赖已就绪。
  const reachRefs: {
    arbiter?: ArbiterV2;
    outcomes?: InstanceType<typeof OutcomeStore>;
    isOnline?: (actorId: string) => boolean;
  } = {};
  const reachDecisionService = new ReachDecisionService({
    feedback: (actorId, kind) =>
      reachRefs.outcomes?.outcomeCounts(actorId, kind) ?? { positive: 0, negative: 0 },
    contextCost: (actorId) =>
      reachRefs.arbiter ? interruptCost(reachRefs.arbiter.snapshot(actorId)) : 0,
    recentBurst: (actorId) => reachRefs.arbiter?.snapshot(actorId).recentBurst ?? 0,
    online: (actorId) => reachRefs.isOnline?.(actorId) ?? true,
  });

  const voiceCapabilityService = new VoiceCapabilityService({
    ttsService,
    voiceDialogueService,
    wsRegistry: wsConnectionRegistry,
    voiceMessageService,
    logger: app.log,
  });
  if (voiceCapabilityService.getCapabilityInfo().ttsEnabled) {
    app.log.info(
      `[VoiceCapability] 已启用（TTS 提供商：${voiceCapabilityService.getCapabilityInfo().ttsProvider}）`,
    );
  } else {
    app.log.warn("[VoiceCapability] TTS 未启用，voice.send_message 工具将仅推送文字兜底");
  }

  // 初始化手机桥接协调器（须在智能提醒系统之前，供智能提醒调度振铃）
  let phoneDataServiceRef: PhoneDataService | null = null;
  // 手机本机会员短信直读（2026-12-08）：手机上线/绑定后自动回溯订阅扣款短信。
  // 服务在装配后段才创建，这里先声明晚绑定，避免为它调整启动顺序。
  let subscriptionDeviceScanRef: SubscriptionDeviceScanService | null = null;
  const phoneBridgeCoordinator = new PhoneBridgeCoordinator({
    onSync: (actorId, payload) => {
      wsConnectionRegistry.trySend(
        actorId,
        JSON.stringify({ type: ServerEventType.PhoneBridgeSync, payload }),
      );
      if (payload.phoneBridgeOnline) {
        // 同步完成后告知客户端刷新「动态」页（2026-12-03）：用户刚授权短信时，
        // 服务端 register → syncActor 拉到数据，短信卡不必等切 tab 才出现。
        // 事件走聊天 WS，客户端动态页订阅后静默重拉（hook 驱动，无定时轮询）。
        void phoneDataServiceRef
          ?.syncActor(actorId)
          .then(() => {
            // 手机刚绑定/上线：设备直读会员短信（非强制，6 小时内不重复扫）
            void subscriptionDeviceScanRef?.scanActor(actorId);
            wsConnectionRegistry.trySend(
              actorId,
              JSON.stringify({
                type: ServerEventType.DynamicsUpdated,
                payload: { source: "phone", at: new Date().toISOString() },
              }),
            );
          })
          .catch(() => {});
      }
    },
  });
  // 站内消息的 sms 平台经手机桥真发（SmsManager + 手机确认窗）
  messagePlatformGateway.setPhoneBridgeSender({
    hasExecutor: (actorId) => phoneBridgeCoordinator.hasExecutor(actorId),
    invoke: (actorId, action, params) => phoneBridgeCoordinator.invoke(actorId, action, params),
  });

  // 电话代办协调器（phone_call.* 工具族）：agent 代用户向第三方真人拨真实电话。
  // 默认 PHONE_CALL_ENABLED=false（工具对 LLM 不可见）；确认门权威证据在
  // connection.ts 的 chat.user_action 原点记录。站内信回执在 inboxService
  // 构造后经 setInbox 晚绑定（见下方装配段）。
  const phoneCallCoordinator = new PhoneCallCoordinator({
    bridge: {
      hasExecutor: (actorId) => phoneBridgeCoordinator.hasExecutor(actorId),
      invoke: (actorId, action, params, timeoutMs) =>
        phoneBridgeCoordinator.invoke(actorId, action, params, timeoutMs),
    },
    pushPort: {
      trySend: (actorId, data) => wsConnectionRegistry.trySend(actorId, data),
    },
    audit: auditService,
    logger: {
      info: (msg) => app.log.info(msg),
      warn: (msg) => app.log.warn(msg),
    },
  });

  // 提醒触达台账（统一回执层，2026-11-30）：弹窗/推送送达后记一条「已触达」，
  // 对话 prompt 与 AgentPulse 材料同源消费——主动推送不再把已送达提醒当
  // 未完成事项重提（根因：送达事件此前只存在于客户端屏幕与服务端日志）。
  const reminderDeliveryLedger = new ReminderDeliveryLedger({
    statePath: join(getDataDir(), "reminder-deliveries", "ledger.json"),
    // 回执行里的 HH:mm 按用户设备时区渲染（actorContext 在下方装配，惰性调用）：
    // 服务器跑 UTC，不接这条 15:00 的提醒会写成「07:00 已送达」。
    timezoneFor: (actorId) => actorContext.resolveClock(actorId).timezone,
  });
  reminderDeliveryLedger.load();

  // 初始化智能提醒系统（弹窗 → TTS闹钟 → 电话呼叫 三级升级链）
  const intelligentReminder = createIntelligentReminderSystem({
    virtualPhoneService,
    phoneBridgeCoordinator,
    voiceDialogueService,
    voiceCapabilityService,
    sendToClient: async (userId, payload) => {
      await wsConnectionRegistry.trySend(userId, JSON.stringify(payload));
    },
    // 设备分级触达（2026-09-18）：按连接登记的 deviceClass 区分电脑端/移动端，
    // 两端全离线时升级链直达 推送→短信→微信 离线必达，不再假装 WS 弹窗成功
    getDevicePresence: (userId) => ({
      desktopOnline: wsConnectionRegistry.hasDeviceClass(userId, "desktop"),
      mobileOnline: wsConnectionRegistry.hasDeviceClass(userId, "mobile"),
    }),
    // 离线必达主力：手机系统级推送（proactivePushService 在下方装配段创建，
    // 回调在提醒触发时才执行，届时必已初始化）。走统一出口——推送成功即写回
    // 对话线程/WAL，用户点进对话能看到同一条，Agent 也知道自己提醒过什么。
    offlinePush: (input) => pushWithChatMirror(input),
    // 离线末级兜底：真实短信。收件人取 REMINDER_SMS_TO（私人管家单主人场景）；
    // 号码未配置或阿里云 SMS 凭证不齐时如实失败，链路继续落微信/站内信
    offlineSms: async (_userId, text) => {
      const to = (process.env.REMINDER_SMS_TO ?? "").trim();
      if (!to || !emailSmsService.isSmsEnabled()) {
        return { ok: false, reason: "sms_not_configured" };
      }
      return emailSmsService.sendSms({ to, text, templateParams: JSON.stringify({ content: text }) });
    },
    // 升级链持久化：提醒实例与升级计时落盘，重启后恢复并补升级（此前重启即蒸发）
    statePath: join(getDataDir(), "intelligent-reminder", "active-reminders.json"),
    onContactOutcome: (params) => {
      const channel = params.channel === "popup" ? "websocket" : "phone_call";
      userPersonalizationService.observeContactOutcome(params.userId, {
        channel,
        responded: params.responded,
        responseTimeMs: params.responseTimeMs,
        feedback: params.feedback,
        quietHours: params.quietHours,
      });
    },
    logger: app.log,
  });
  await intelligentReminder.userResponsePersistence.load();
  // 恢复重启前残留的升级链（错过升级时刻的提醒立即补升级）
  const restoredReminders = await intelligentReminder.reminderService.load();
  if (restoredReminders > 0) {
    app.log.info(`[reminder] 已从磁盘恢复 ${restoredReminders} 条提醒实例（含升级计时）`);
  }

  // 提醒结果 → 对话面的晚绑定记录器（chat thread 的 [后台任务记录] system 通道）。
  // taskChangeHandler 在 externalChat 装配（本文件更后段）之前注册，闭包走晚绑定。
  let recordReminderResultToThread:
    | ((sessionId: string, goal: string, resultText: string) => void)
    | undefined;

  /**
   * 日程传感器唤醒（2026-12-10 定稿：事件驱动为主 + 24h 低频兜底）。
   * sensorKernel 在装配后段才创建，这里晚绑定；任务一变就唤醒传感器立即采集，
   * 不必等 24h 兜底窗口。所有变更口径已由 setTaskChangeHandler 统一覆盖。
   */
  const wakeScheduleSensorRef: { current: (() => void) | null } = { current: null };

  scheduleTaskService.setTaskChangeHandler(async (action, task) => {
    // 事件驱动：日程任何变更立即唤醒传感器重采（新建/改期秒级进世界板，临会提醒不漏）
    wakeScheduleSensorRef.current?.();
    notifyScheduleTasksChanged(
      wsConnectionRegistry,
      action === "deleted"
        ? scheduleWsPayloadDeleted(task.sessionId, task.taskId)
        : scheduleWsPayloadFromTask(task, action),
    );
    // 待办权威源写路径（2026-11-12 根修）：此前 commitments 表只读不写，
    // 【待办与承诺】块恒空——提醒在对话面只有 scheduleSnapshot 一条命。
    // created/active → upsert；completed → fulfilled；cancelled/failed/deleted → cancelled。
    if (task.kind === "reminder") {
      try {
        if (action === "created" || (action === "updated" && task.status === "active")) {
          upsertScheduleCommitment({
            actorId: task.sessionId,
            taskId: task.taskId,
            text: `提醒：${task.shortTitle || task.reminderMessage || task.title || task.description}`,
            deadline: task.nextRunAt ?? task.runAt,
            category: task.category,
          });
        } else if (action === "updated" && task.status === "completed") {
          settleScheduleCommitment(task.sessionId, task.taskId, "fulfilled");
        } else if (
          action === "deleted" ||
          (action === "updated" && (task.status === "cancelled" || task.status === "failed"))
        ) {
          settleScheduleCommitment(task.sessionId, task.taskId, "cancelled");
        }
      } catch {
        /* 待办同步失败不影响提醒主链路（commitment-store 内部已兜底告警） */
      }
      // 提醒结果写回对话线程（2026-11-12 根修「一分钟后就会提醒你」复读事故）：
      // 任务完成/失败时落一条 [后台任务记录] system 帧，下一轮对话天然携带
      // 「这条提醒已触发/没触发」的权威状态，模型不再只能复读历史轮原话。
      if (action === "updated" && (task.status === "completed" || task.status === "failed")) {
        const when = task.lastRunAt ?? task.runAt;
        const localTime = Number.isFinite(Date.parse(when))
          ? new Intl.DateTimeFormat("zh-CN", {
              timeZone: task.timezone || "Asia/Shanghai",
              hour: "2-digit",
              minute: "2-digit",
              hourCycle: "h23",
            }).format(new Date(when))
          : when;
        const resultText =
          task.status === "completed"
            ? `已于本地 ${localTime} 触发完成。`
            : `到点未成功执行（本地 ${localTime} 前后），已按失败收口。`;
        recordReminderResultToThread?.(
          task.sessionId,
          `到点提醒：${task.shortTitle || task.reminderMessage || task.title || task.description}`,
          resultText,
        );
      }
    }
  });

  // 到点提醒手机不在场时的晚绑定回调（2026-11-24 起直接走手机系统推送，
  // 不再入队补投）。在线时 ScheduleReminderFired 原生弹窗 + 手机端对话气泡
  // （agent.proactive_message 定向手机，见下方 handler）双触达。
  let onReminderOfflineRedeliver:
    | ((
        taskId: string,
        sessionId: string,
        title: string,
        message: string,
        runAt: string,
        preReminder: boolean,
        stageId?: string,
      ) => void)
    | undefined;
  // 到点组稿兜底（2026-12-05 用户定调「到点提醒的回复一定要经过一次 LLM」）：
  // 存量任务/漏写路径没有模型手笔文案（reminderMessage 空）时，投递前用
  // SpeechHub 按人格+事实补组一次稿；晚绑定同 preReminderPolish 惯例。
  let reminderFireCompose:
    | ((input: { sessionId: string; facts: Record<string, unknown>; fallback: string }) => Promise<string>)
    | undefined;
  // 通知闭环 M1（2026-11-23）：到点提醒带「完成 / 15 分钟后」两键。
  // actionIntentService 在下方主动性装配块才创建，这里经 ref 晚绑定（同 proactivePipelineRef 惯例）；
  // 未就绪时提醒照发，只是不带按钮。
  const reminderActionIntentsRef: { current: ActionIntentService | null } = { current: null };
  scheduleTaskService.setReminderHandler(async (task, message, options) => {
    // 到点组稿兜底（2026-12-05）：reminderMessage 缺失（存量任务/漏写路径）说明
    // 文案没经过模型手笔——投递前补一次 LLM 组稿，失败回落传入 message（已是
    // 中性词，原句 title/description 在投递链里已不兜底）。预告段有自己的
    // preReminderPolish，不重复组稿。
    // 本次触发的这一跳（不是推进后的下一次）：到点提醒的 firedAt / 稳定消息 id /
    // 触达台账都锚在这一刻。重复提醒的 nextTaskState 已是下一次，不能拿来当本次。
    const firedAtIso = task.nextRunAt ?? task.runAt;
    let outboundBase = message;
    // 组稿只在「完全没有模型手笔」时发生（2026-12-06）：shortTitle 也是模型写的
    // 中性事项词，有它就直接投递，不在投递链上等 LLM（此前只有 reminderMessage
    // 才跳过组稿，模型常只写 shortTitle，弹窗被 LLM 拖慢数秒乃至 8s 超时）。
    if (
      !task.reminderMessage?.trim() &&
      !task.shortTitle?.trim() &&
      options?.preReminder !== true &&
      reminderFireCompose
    ) {
      outboundBase = await reminderFireCompose({
        sessionId: task.sessionId,
        facts: {
          事项: task.shortTitle || task.description || "",
          开始时间: formatNextRunAtLocal(
            task.nextRunAt ?? task.runAt,
            task.timezone || "Asia/Shanghai",
          ),
          ...(task.location?.trim() ? { 地点: task.location.trim() } : {}),
          提醒性质: "到点提醒：这件事现在到时间了",
        },
        fallback: message,
      }).catch(() => message);
    }
    const displayMessage = formatReminderDisplayMessage(outboundBase);
    // 到点提醒 vs 提前量预告：客户端据此分流（岛默认短档 / 岛长驻留档；
    // 2026-10-05 定调提醒统一归灵动岛，桌面弹窗退役为纯决策出口）。
    // 预告段无 task.title 时给出段名，避免岛上只有泛化「提醒」。
    const preReminder = options?.preReminder === true;
    // 提前段稳定身份（ReminderPlan.stageId）：多段预告按段区分 messageId/台账/推送 key
    const stageId = preReminder ? options?.stageId?.trim() || undefined : undefined;
    // 事项标题回退链：shortTitle（模型产出的中性事项词）→ reminderMessage（模型手笔）
    // → title（原文兜底）。此前只取 shortTitle/title，模型只写 reminderMessage 时
    // 主动消息的标题是空串，锁屏/通知栏看不到是哪件事。
    const eventTitle =
      task.shortTitle?.trim() || task.reminderMessage?.trim() || task.title?.trim() || "";
    // 到点触发：原确认卡原地刷成「已提醒」（设计契约：到点只更新原卡，不追加新卡）。
    // 主动提醒文案仍走下面的投递链，与确认卡解耦。
    if (!preReminder) {
      const firedCard = buildReminderCardFired(task.sessionId, task.taskId);
      if (firedCard) {
        const frame = JSON.stringify({
          type: ServerEventType.CardUpdate,
          payload: { messageId: firedCard.messageId, card: firedCard.card, ok: true },
        });
        const mobileOnline = wsConnectionRegistry.hasDeviceClass(task.sessionId, "mobile");
        const sent = wsConnectionRegistry.trySend(task.sessionId, frame);
        if (!sent || !mobileOnline) {
          // 到点手机不在线（或全端离线）：card.update 走离线镜像静默写穿，
          // 重连补投时原地刷新为「已提醒」——卡片只会被划掉，绝不消失。
          wsConnectionRegistry.mirrorOffline(task.sessionId, frame);
        }
      }
    }
    // 文案单一来源（2026-12-24）：主文案与各提前段文案都由主 Agent 创建时一次写全并
    // 存进 reminderPlan，到点/提前段只做投递，链路上不再有二次 LLM 润色。
    const outboundMessage = displayMessage;
    // ── Write-ahead 留痕（2026-12-09 架构定调）────────────────────────────
    // 到点提醒和对话回复、主动消息走**同一条**写前留痕链：先把正文写进 turn
    // WAL，再发 WS / 厂商推送。推送只是通知渠道，WAL 才是「消息已存在」的
    // 唯一真相源——客户端点通知、回前台、重连都按同一个 messageId 从 WAL
    // 回填，因此任何一次投递失败/丢帧都不会让消息从历史里消失。
    // 预告档（preReminder）与主提醒同一口径（2026-12-13）：通知栏里出现过的每一条
    // 提醒，聊天记录里都能翻到。
    const reminderDeliveryId = reminderStableMessageId(task.taskId, firedAtIso, preReminder, stageId);
    // 主提醒与预告档一律先落库（2026-12-13，对齐主流 IM「消息与通知分离」）：
    // 聊天记录里能翻到每一条提醒，有没有弹窗只取决于通知通道。
    getHistoryLanding().land({
      actorId: task.sessionId,
      messageId: reminderDeliveryId,
      text: outboundMessage,
      ts: Number.isFinite(Date.parse(firedAtIso)) ? Date.parse(firedAtIso) : undefined,
      source: "write_ahead",
      kind: "schedule_reminder",
    });
    const wsDelivered = wsConnectionRegistry.trySend(
      task.sessionId,
      JSON.stringify({
        type: ServerEventType.ScheduleReminderFired,
        payload: {
          taskId: task.taskId,
          title: eventTitle,
          shortTitle: task.shortTitle,
          message: outboundMessage,
          reminderMessage: message,
          preReminder,
          ...(stageId ? { stageId, stageLabel: options?.stageLabel } : {}),
          recurrence: task.recurrence,
          status: task.status,
          nextRunAt: task.nextRunAt,
          // 本次实际触发时刻（快照，见 handler 开头）：客户端 / 台账 / 通知 id
          // 都锚在这一刻，不再拿推进后的下一次。
          firedAt: Number.isFinite(Date.parse(firedAtIso)) ? Date.parse(firedAtIso) : undefined,
          // 到点主提醒的通知 id 与随后定向手机的对话气泡共用同一口径：
          // 两次 show 落到同一个系统通知 id 上，只留一条横幅（带按钮的那条）。
          ...(preReminder ? {} : { deliveryId: reminderStableMessageId(task.taskId, firedAtIso, false) }),
        },
      }),
    );
    if (wsDelivered) {
      embodimentAlert(
        task.sessionId,
        (json) => wsConnectionRegistry.trySend(task.sessionId, json),
        outboundMessage,
        "schedule.reminder_fired",
      );
      // 触达回执（统一回执层）：WS 任一端送达即记桌面弹窗通道——主动推送面
      // 据此知道「这条提醒已经响过了」，不再把它当未完成事项重提。
      reminderDeliveryLedger.recordDelivered({
        actorId: task.sessionId,
        taskId: task.taskId,
        title: eventTitle || "提醒",
        runAt: firedAtIso,
        preReminder,
        ...(stageId ? { stageId } : {}),
        channel: "desktop_island",
      });
    }
    // 手机端不在场（2026-10-13 根修「桌面在线 → 手机错过到点提醒」）：
    // WS 全端 fan-out 任一端在线即算送达的旧语义，会让桌面在线时手机端
    // （后台断连/被杀）永远收不到。手机不在线就补挂一条只面向手机端的
    // 管道提案（定向投递）：手机重连即直推，或升级手机系统推送——桌面
    // 已收到的 reminder_fired 不抵扣手机，也不会吃重复通知。
    if (!wsConnectionRegistry.hasDeviceClass(task.sessionId, "mobile")) {
      onReminderOfflineRedeliver?.(
        task.taskId,
        task.sessionId,
        eventTitle,
        outboundMessage,
        firedAtIso,
        preReminder,
        stageId,
      );
    } else {
      if (!wsDelivered) {
        // 手机在线但 fan-out 竞态失败：维持原离线管道兜底
        onReminderOfflineRedeliver?.(
          task.taskId,
          task.sessionId,
          eventTitle,
          outboundMessage,
          firedAtIso,
          preReminder,
          stageId,
        );
      }
      // 手机在线的到点主提醒：补一条定向手机的主动消息（2026-11-04）——
      // reminder_fired 横幅是瞬时浮层，对话流里没痕迹；用户要 agent 在
      // 对话里「主动说一句」，且只有手机端需要（桌面走灵动岛原路不受影响）。
      // importance=normal → 告知类，客户端落文字气泡不弹决策卡；
      // kind=schedule_reminder 供客户端跳过重复横幅（reminder_fired 已弹过）。
      if (preReminder !== true) {
        const reminderRunAt = firedAtIso;
        // reminderDeliveryId 已在上方 write-ahead 留痕时按同一稳定键算好：        // WS 横幅、WAL 留底、对话气泡、系统通知 id 四者同一 messageId。
        const reminderPayload: Record<string, unknown> = {
          deliveryId: reminderDeliveryId,
          // 稳定 messageId：与触发身份绑定，客户端按 (sessionId, messageId) upsert 去重。
          messageId: reminderDeliveryId,
          title: eventTitle,
          text: outboundMessage,
          importance: "normal",
          kind: "schedule_reminder",
          source: "schedule",
          ...(Number.isFinite(Date.parse(reminderRunAt))
            ? { firedAt: Date.parse(reminderRunAt) }
            : {}),
        };
        // 单次提醒才给按钮：重复提醒「完成」与「推迟」都会误改之后每一次的调度
        const intents = reminderActionIntentsRef.current;
        if (intents && task.recurrence === "none" && !task.cronExpression && options?.adHoc !== true) {
          try {
            const intent = intents.register({
              actorId: task.sessionId,
              kind: "schedule_reminder",
              title: eventTitle || "日程提醒",
              body: outboundMessage.slice(0, 300),
              risk: "L0",
              deliveryId: reminderDeliveryId,
              actions: [
                { actionId: NOTIFY_ACTION.scheduleComplete, label: "完成", kind: "execute", payload: { ref: task.taskId } },
                {
                  actionId: NOTIFY_ACTION.scheduleSnooze,
                  label: "15 分钟后",
                  kind: "execute",
                  payload: { ref: task.taskId, delayMs: DEFAULT_SCHEDULE_SNOOZE_MS },
                },
              ],
            });
            reminderPayload.actionIntent = intents.renderForClient(intent);
          } catch (err) {
            console.log(`[schedule] 提醒动作意图签发失败（提醒照发，不带按钮）task=${task.taskId}: ${err}`);
          }
        }
        const reminderSent = wsConnectionRegistry.trySendToDeviceClasses(
          task.sessionId,
          JSON.stringify({ type: "agent.proactive_message", payload: reminderPayload }),
          ["mobile"],
        );
        if (reminderSent) {
          // 触达回执（统一回执层）：手机对话气泡送达也是一次触达，同实例多通道累加
          reminderDeliveryLedger.recordDelivered({
            actorId: task.sessionId,
            taskId: task.taskId,
            title: eventTitle || "提醒",
            runAt: reminderRunAt,
            preReminder,
            ...(stageId ? { stageId } : {}),
            channel: "mobile_bubble",
          });
        }
      }
    }
    // 不再根据"起床/叫醒"等关键词自动拨打电话
    // 日程提醒应仅通过 WebSocket 推送 + embodimentAlert 通知用户
    // 如需电话提醒，用户应显式使用 phone.call_user 工具
  });

  const agentAccountService = new AgentAccountService();
  const emailRegistrationService = new EmailRegistrationService();
  // 内测注册白名单（HTTP 注册闸用；名单文件热读，后台改完即生效）
  const betaWhitelistService = new BetaWhitelistService();
  // 内测自助通道：候补申请队列（登录页排队→后台批量审批）+ 邀请码（登录页填码过闸）
  const betaWaitlistService = new BetaWaitlistService();
  const betaInviteService = new BetaInviteService();
  // 财务入站记账服务（构造提前到 skill 注册之前；LLM/推送回调由装配层后置注入）。
  const financeIngestService = new FinanceIngestService({
    financeDeepService,
    agentAccountService,
  });

  // 加载持久化数据
  await Promise.all([
    scheduleTaskService.load(),
    companionService.load(),
    agentPairingService.load(),
    agentAccountService.load(),
    emailRegistrationService.load(),
    virtualPhoneService.load(),
  ]).catch((err) => {
    app.log.error({ err }, "Failed to load persisted data");
  });
  
  registerPaymentTools(toolRegistry, paymentService, new QrAssistService({ imageStore: imageGenerationService }));
  // 统一支付模块（2026-11-13）：授权 → 额度/护栏 → 确认 → 渠道下单/收款码 → 查单/退款。
  // 与上面的 payment.create_order 并存：老工具保持不变，新链路统一走 payment.pay。
  registerUnifiedPaymentTools(
    toolRegistry,
    initUnifiedPaymentService({ alipayBotService, paymentService }),
    new QrAssistService({ imageStore: imageGenerationService }),
  );
  // 版本闸（NEXTBOT_EDITION=oss 开源版剔除）：虚拟电话工具族
  // （好友联络工具族已整体下线 2026-11-23；世界状态工具 2026-12-14 删除）
  if (!isOssEdition()) {
  }
  registerAgentVoiceTools(toolRegistry, voiceCapabilityService);
  // task.dispatch（2026-09-05 前后台架构）：前台派后台任务原语。launch 晚绑定——
  // 工具注册发生在 registry 装配期（agentCore 尚未创建），agentCore 就绪后接上。
  const taskDispatchLauncherRef: {
    fn: ((input: {
      actorId: string;
      sessionId?: string;
      chatUserMessageId?: string;
      goal: string;
      note?: string;
    }) => string | null) | null;
  } = { fn: null };
  registerTaskDispatchTool(toolRegistry, {
    launch: (input) =>
      taskDispatchLauncherRef.fn?.(input) ??
      (() => {
        console.warn("[task.dispatch] launch 未就绪（agentCore 未初始化），拒绝派发");
        return null;
      })(),
  });
  // 任务委派闭环的对话面查询/取消原语（2026-09-19 P0-2）：task.status 零 LLM
  // 直答结构化查询、task.cancel 与客户端 chat.task_cancel 同语义（终态标记 →
  // dispatchBackgroundTask 的 isCancelled 软取消生效）。
  registerTaskPlaneTools(toolRegistry);
  // 注册能力模块：schema 经 getBuiltinAgentChatTools 合并、intent 规则并入 BM25 调权、handler 注册到 ToolRegistry。
  // 通过 setCapabilityModuleDeps 让 getBuiltinAgentChatTools 自动合并 ChatCompletionTool；
  // 通过 setExtraIntentRules 把模块意图元数据合并到 BM25 调权；
  // registerAllCapabilityModules 把 handler 注册到 ToolRegistry。
  // 图片能力套件(图库/解析/缩略图/存储管理)，按 actor 分区在 data/pictures/<actorKey>
  const pictureKits = new PictureKitRegistry({
    rootDir: join(getDataDir(), "pictures"),
    batchOutputDir: join(getDataDir(), "pictures", "batch"),
  });
  // ─── 能力模块装配 ───
  const capabilityModuleDeps: CapabilityModuleDeps = {
    pictureKits,
    financeDeepService,
    subscriptionAuditService,
    billManagementService,
    codeSandboxService,
    shoppingOrderService,
    shoppingCompareService,
    agentBrowserService,
    sharedBrowserCoordinator,
    sharedBrowserCdpGateway,
    bookingService,
    mcpClientService,
  };
  setCapabilityModuleDeps(capabilityModuleDeps);
  // 意图规则 = 能力模块静态规则 + Feature Catalog 生活域检索词（12 域 aliases）
  setExtraIntentRules([
    ...getAllCapabilityModuleIntentRules(capabilityModuleDeps),
    ...buildCatalogIntentRules(),
  ]);
  registerAllCapabilityModules(toolRegistry, capabilityModuleDeps);

  // 注册支付宝 AI 支付内置Skills（真实购买能力，封装项目内置 alipay-bot CLI）
  registerAlipayPaymentBuiltinSkills((skill) => skillManager.register(skill), {
    alipayBotService,
    qrAssist: new QrAssistService({ imageStore: imageGenerationService }),
  });

  // 注册商家下单内置Skills（官方「智能体接入」模式：下单→alipay_ 短链→submit-payment 支付）
  registerMerchantOrderBuiltinSkills((skill) => skillManager.register(skill), {
    merchantOrderService,
  });

  // 注册财务管家接入内置Skills（快捷指示：开启自动记账/绑定账单邮箱/粘贴账单入账/状态）
  registerFinanceIngestBuiltinSkills((skill) => skillManager.register(skill), {
    financeIngestService,
  });

  // 注册旅游规划内置Skills（承接 3D-Travel 项目能力：规则引擎行程生成 + POI 缓存）
  // 版本闸：开源版剔除 travel.* 技能族（服务本体保留构造——行程路由 deps / shutdown 仍引用）
  //
  // 配图主源接 upstreamSearchService（API 优先、cn.bing.com 兜底、结果转存本地 PNG）：
  // 原来只走 Wikimedia，而 commons/zh.wikipedia 在本机网络下实测 http=000，
  // 导致 POI 照片覆盖率只有 3.4%、且每个 POI 都要先白等一轮超时。这里失败也不会
  // 让配图断掉——PlanningService 内部另有一层必应直抓兜底。
  // 社交热度回填器（travel-upgrade-plan）：小红书/抖音聚合 + LLM 名单内归类。
  // llmComplete 闭包引用 externalChat（声明在下方，运行时调用时已初始化）。
  const travelHeatEnricher = new TravelHeatEnricher({
    searchXiaohongshu: (q, limit) => upstreamSearchService.searchXiaohongshu(q, limit ?? 8),
    searchDouyin: (q, limit) => upstreamSearchService.searchDouyin(q, limit ?? 8),
    llmComplete: async (prompt) => {
      if (!externalChat?.isEnabled()) return "";
      let full = "";
      await externalChat.streamCompletion(
        `travel-heat-${Date.now()}`,
        { text: prompt },
        (delta: string) => { full += delta; },
        undefined,
        // 一次性归类任务：ephemeral 不进 provider 历史、关 thinking 降延迟
        { ephemeralTurn: true, disableThinking: true, maxThreadMessages: 0 },
      );
      return full;
    },
  });
  // 旅游卡片不用图片搜索端口（2026-12-11 用户定调）：配图主源是媒体库里的
  // 飞猪官图，兜底只走国内高德实拍（Wikimedia 已于 2026-12-15 下线）。搜索端口仅服务日常
  // search_images 工具。这里只注入天气与热度依赖。
  const travelPlanningService = new TravelPlanningService(weatherService, travelHeatEnricher);
  // 2026-10-12 用户决定下线 POI 视频能力，评论的数据来源是视频评论区（无视频即无评论），
  // 两者一并下线：searchVideos / searchReviews 端口、media 表的 video/review 行、
  // 桌面与手机端的渲染区块全部移除。媒体库只剩照片一类。
  // 若日后重启评论能力，来源得换（结构化评论源要登录态），不能直接复用这段。

  // 旅行数据维护：把媒体补全能力（照片+视频+评论）接进维护服务，
  // 并在启动后延迟跑一次存量图片本地化（把历史遗留的第三方外链抓成本机资产）。
  travelDataRefresh.setMediaFetcher((name, type, lat, lon, destination, nameEn) =>
    travelPlanningService.backfillMediaForPoi(name, type, lat, lon, destination, nameEn, true),
  );
  travelDataRefresh.scheduleStartupLocalize();
  // 存量行程封面分流：同目的地多份行程不再共用一张卡面图（启动后延迟跑一次）
  travelPlanningService.scheduleCoverDiversification();
  // POI 打卡视频回填（travel 视频下放）：搜索走 searchVideos 三源（B站 API/Bing/社交中转），
  // 从严过滤后每景点只落 1 条播放页 URL（不下载视频文件）；PA_TRAVEL_POI_VIDEO=0 关闭
  const travelPoiVideoBackfill = new TravelPoiVideoService(
    { searchVideos: (q, limit) => upstreamSearchService.searchVideos(q, limit) },
    travelPlanStore,
  );
  if (!isOssEdition()) {
    registerTravelPlanningBuiltinSkills((skill) => skillManager.register(skill), {
      travelPlanningService,
      // 旅行画像读取口（travel-upgrade-plan 画像引擎）：闭包延迟取 userPersonalizationService
      //（声明在本调用之后，运行时才执行，TDZ 安全）；personalization 以 sessionId 为 actorId 索引
      getUserTravelProfile: (sessionId) =>
        sessionId ? userPersonalizationService.getTravelProfile(sessionId) : undefined,
      // POI 打卡视频回填（travel 视频下放）：行程落盘后后台逐景点补 1 条真实相关播放页
      poiVideoBackfill: (plan) => travelPoiVideoBackfill.backfillForPlan(plan),
    });

    // 注册出行通勤内置Skills（实时路况出发建议 + 票夹 + 打包清单；复用同一 WeatherService）
    registerTravelCommuteBuiltinSkills((skill) => skillManager.register(skill), {
      travelPlanningService,
      weatherService,
    });
  }

  // Agent World 整体删除（2026-12-14）：world 工具/路由/WS 分区/社交经济域全部下线。
  // Feature Catalog：能力分类统一层（分类视图，不注册能力）。
  // build() 在全部注册完成后调用（hookBus 段首次 + onReady 二次刷新，
  // MCP 工具异步加载，onReady 时已就绪）。
  const featureCatalog = new FeatureCatalog(toolRegistry, skillManager, mcpClientService);
  registerCapabilityQueryTools(toolRegistry, { skillManager, virtualPhoneService });

  // 2026-12-23：本地 bge-small-zh 引擎已下线删除，统一使用远端 BAAI/bge-m3
  // （AGENT_EMBEDDING_BASE_URL + AGENT_EMBEDDING_API_KEY，默认 1024 维）。
  const embeddingEndpoint = resolveEmbeddingEndpoint();
  if (embeddingEndpoint) {
    console.info(
      `[embedding] 远端向量端点已配置 model=${embeddingEndpoint.model} base=${embeddingEndpoint.baseUrl}`,
    );
  } else {
    console.warn("[embedding] 未配置远端向量端点（AGENT_EMBEDDING_BASE_URL/API_KEY）；向量化通道降级为词法");
  }
  void ensureLocalRerankerEndpoint().then((endpoint) => endpoint ? warmLocalReranker() : false);

  const agenticMemoryRuntime = getAgenticMemoryRuntime();
  // 两个内存服务初始化相互独立（narrative 装配只依赖 humanLikeMemory），并行加载。
  // DailyJournal：当日对话日志（白天写入 + 当天词法检索 + 夜晚固化数据源）。
  const [humanLikeMemory, shortTermMemoryGateway] = await Promise.all([
    initHumanLikeMemoryService(),
    initShortTermMemoryGatewayService(),
  ]);
  initDailyJournalService();

  // 启动时统一向量空间：缺向量 / 维度与当前 embedding 端点不一致的节点全部重算。
  // 召回侧不再用关键词集合冒充向量，因此这一步是语义召回可用的前提。
  void humanLikeMemory
    .backfillNodeVectors()
    .then((r) => {
      if (r.embedded > 0 || r.failed > 0) {
        console.log(
          `[memory-backfill] 向量回填完成: 扫描 ${r.scanned}，回填 ${r.embedded}，失败 ${r.failed}`,
        );
      }
    })
    .catch((err) => console.error("[memory-backfill] 向量回填异常:", err));


  // ─── 方案 A/B/D：agentic-memory 三件套（桥接 / 账本 / 溯源）───
  // 共用同一 SQLite 文件（AGENT_AGENTIC_MEMORY_DB，缺省 data/agentic_memory/
  // agentic-memory.db），各建各表；各自 env 开关独立回退，互不阻断。
  const agenticLedger = createAgenticLedgerIfEnabled();
  const memoryFtsStore = createMemoryFtsStoreIfEnabled();
  const provenance = createProvenanceIfEnabled({
    memory: agenticMemoryRuntime?.memory ?? null,
    graph: humanLikeMemory,
    ledger: agenticLedger,
    fts: memoryFtsStore,
  });
  const userUnderstandingStore = createUserUnderstandingStoreIfEnabled();
  const structuredFactStore = createStructuredFactStoreIfEnabled();

  // ─── 重要日子：Hook → Outbox → Worker 主链路 + 低频对账（2026-12-25 后台架构统一 P0）───
  // 主链路：用户消息入口 / 统一抽取 / 账本写入 / 结构化事实 四个 Hook 同步入箱，
  // DomainEventWorker 立即唤醒消费（通常毫秒级）→ 唯一 ImportantDateService。
  // 兜底：ImportantDateScanService 退居对账（历史补偿 + 漏投递 + 提醒自愈），
  // 由 BackgroundRuntime 统一注册：启动 12s 后跑一次，之后每小时一次（env 可调）。
  const importantDateScanService = new ImportantDateScanService({
    importantDateService,
    ledger: agenticLedger,
    factStore: structuredFactStore ?? null,
    extraActorIds: () => agentMemorySyncService.listSessionIds(),
  });
  const importantDateEventConsumer = new ImportantDateEventConsumer({
    importantDateService,
    addPendingPlan: (input) => addPendingScheduleTask(scheduleTaskService, input),
  });
  const domainEventWorker = new DomainEventWorker({
    outbox: domainEventOutbox,
    handler: async (event) => {
      await importantDateEventConsumer.handle(event);
    },
  });
  domainEventWorker.start();
  backgroundRuntime.schedule({
    name: "domain-event-outbox-drain",
    owner: "infra",
    criticality: "high",
    intervalMs: 5000,
    firstDelayMs: 800,
    skipWhenBusy: false,
    timeoutMs: 30_000,
    run: async () => {
      await domainEventWorker.drainOnce();
    },
  });
  const reconcileEnvRaw = Number(process.env.IMPORTANT_DATE_RECONCILE_INTERVAL_MS ?? "");
  const importantDateReconcileMs =
    process.env.IMPORTANT_DATE_RECONCILE_INTERVAL_MS !== undefined &&
    Number.isFinite(reconcileEnvRaw)
      ? reconcileEnvRaw
      : 60 * 60_000;
  if (importantDateReconcileMs > 0) {
    backgroundRuntime.schedule({
      name: "important-date-reconcile",
      owner: "important-date",
      criticality: "low",
      intervalMs: importantDateReconcileMs,
      firstDelayMs: 12_000,
      skipWhenBusy: true,
      timeoutMs: 120_000,
      run: async () => {
        await importantDateScanService.scanAll();
      },
    });
  }
  app.addHook("onClose", async () => {
    domainEventWorker.stop();
    backgroundRuntime.cancel("domain-event-outbox-drain");
    backgroundRuntime.cancel("important-date-reconcile");
    setActiveDomainEventOutbox(null);
  });
  // ─── 独立事实主库（memory-primary，2026-12-23）───
  // L0 证据事件 / L1 事实（唯一权威源）/ L2 情景 / L3 关系投影，全部按 actor 隔离。
  // 首次启动且主库为空时，自动从旧 structured_facts / life_episodes / hm_nodes 幂等迁移。
  let primaryMemoryService: import("../memory-primary/index.js").MemoryPrimaryService | null = null;
  try {
    const { getMemoryPrimaryService, isMemoryPrimaryEnabled, migrateLegacyMemory, resolvePrimaryMemoryDbPath } =
      await import("../memory-primary/index.js");
    if (isMemoryPrimaryEnabled()) {
      primaryMemoryService = getMemoryPrimaryService();
      const stats = primaryMemoryService.getStats();
      if (stats.factsActive + stats.factsSuperseded + stats.episodesActive === 0) {
        const { getAgenticMemoryDir } = await import("../agentic-memory/env.js");
        const report = migrateLegacyMemory(primaryMemoryService, {
          legacyAgenticDbPath: process.env.AGENT_AGENTIC_MEMORY_DB?.trim() || join(getAgenticMemoryDir(), "agentic-memory.db"),
          legacyHumanDbPath: process.env.AGENT_HUMAN_MEMORY_DB?.trim() || join(process.cwd(), "data", "human-memory.sqlite"),
        });
        console.info(
          `[memory-primary] 旧库迁移完成 db=${resolvePrimaryMemoryDbPath()} ` +
            `facts(active=${report.legacy.structuredFacts.migratedActive},history=${report.legacy.structuredFacts.migratedHistory},superseded=${report.legacy.structuredFacts.markedSuperseded}) ` +
            `episodes=${report.legacy.episodes.migrated} hmNodes=${report.legacy.hmNodes.migrated} ` +
            `skipped(synthetic=${report.legacy.structuredFacts.syntheticSkipped + report.legacy.episodes.syntheticSkipped + report.legacy.hmNodes.syntheticSkipped},junk=${report.legacy.hmNodes.junkSkipped})`,
        );
      } else {
        console.info(
          `[memory-primary] 已启用 db=${resolvePrimaryMemoryDbPath()} ` +
            `facts(active=${stats.factsActive},superseded=${stats.factsSuperseded}) episodes=${stats.episodesActive} vectors=${stats.vectors}`,
        );
      }
      // 启动幂等补证据：为历史迁移/早期写入但缺证据行的 active 事实补建带来源说明的 L0 与证据行
      try {
        const repairedEvidence = primaryMemoryService.repairAllMissingEvidence();
        if (repairedEvidence > 0) {
          console.info(`[memory-primary] 启动补证据完成：补建 ${repairedEvidence} 条事实证据链`);
        }
      } catch (err) {
        console.warn("[memory-primary] 启动补证据失败（忽略，不影响启动）:", err instanceof Error ? err.message : err);
      }
      // 后台回填向量投影（幂等，只处理 outbox 待办）
      const vectorTimer = setTimeout(() => {
        void primaryMemoryService?.flushVectorOutbox(64).then((r) => {
          if (r.embedded > 0 || r.failed > 0) {
            console.info(`[memory-primary] 向量回填 embedded=${r.embedded} failed=${r.failed}`);
          }
        }).catch(() => {});
      }, 8_000);
      vectorTimer.unref();
      // 周期维护：情景 TTL 归档投影 + 遗忘 30 天后物理清理 + 向量 outbox 补齐
      backgroundRuntime.schedule({
        name: "memory-primary-maintenance",
        owner: "memory",
        criticality: "normal",
        intervalMs: 6 * 60 * 60 * 1000,
        firstDelayMs: 6 * 60 * 60 * 1000,
        skipWhenBusy: true,
        timeoutMs: 10 * 60_000,
        run: async () => {
          try {
            const r = primaryMemoryService?.runMaintenance();
            if (r && (r.archivedEpisodes > 0 || r.purgedForgotten > 0 || r.purgedEvents > 0)) {
              console.info(
                `[memory-primary] 维护完成 archivedEpisodes=${r.archivedEpisodes} purgedForgotten=${r.purgedForgotten} purgedEvents=${r.purgedEvents}`,
              );
            }
            await primaryMemoryService?.flushVectorOutbox(64);
          } catch (err) {
            console.warn("[memory-primary] 维护失败（忽略）:", err instanceof Error ? err.message : err);
          }
        },
      });
    }
  } catch (err) {
    console.warn("[memory-primary] 初始化失败（降级，不影响旧记忆链路）:", err instanceof Error ? err.message : err);
    primaryMemoryService = null;
  }
  // 用户生活模型（Life Model，2026-10-20）：记忆四层金字塔第 ④ 层——把散在
  // 结构化事实 / 图式 / 经验学习 / 关系图谱里的产出收敛为「实体-关系-时间」模型。
  // 与其余 agentic-memory 表共用同一 SQLite（隐私级联天然覆盖）；初始化失败降级 null。
  let lifeModelStore: LifeModelStore | null = null;
  try {
    lifeModelStore = new LifeModelStore();
  } catch (err) {
    console.warn("[life-model] 初始化失败（降级，生活模型不可用）:", err);
  }
  // 事实写后副作用（单一出口）：
  //   · 非 user 主体 → 物化 life_entities（零新增调用）；
  //   · 长尾事实 → 认知图节点，让联想扩散的种子/激活目标覆盖到偏好与自称。
  // Durable fact projections are wired below, after profile dependencies exist.
  // FTS 关键词第三路（混合检索 P0）：与四件套共用同一 SQLite 文件，
  // 作为 bridge 融合召回的 BM25 rank 来源；关闭/初始化失败返回 null（无害降级）。
  const memoryBridge = createMemoryBridgeIfEnabled({
    memory: agenticMemoryRuntime?.memory ?? null,
    graph: humanLikeMemory,
    ingest: agenticMemoryRuntime?.ingest ?? null,
    retrieval: agenticMemoryRuntime?.retrieval ?? null,
    fts: memoryFtsStore,
  });

  // 档案字段单一权威源（2026-10-09）：结构化事实库是「称呼/职业/居住地…」的
  // 唯一权威。字段值变更后，去抖收敛 USER_PROFILE.md 与 KV 槽位里的副本到权威值，
  // 保证客户端 / 画像 / prompt 三处读到的永远同一份（此前各自独立写导致漂移）。
  const profileFactReconcileTimers = new Map<string, NodeJS.Timeout>();
  const scheduleProfileFactReconcile = (actorId: string): void => {
    if (!actorId || profileFactReconcileTimers.has(actorId)) return;
    const timer = setTimeout(() => {
      profileFactReconcileTimers.delete(actorId);
      void (async () => {
        try {
          const agg = brainCenter?.getUserProfileAggregator?.() ?? null;
          const report = agg
            ? await agg.reconcileProfileFieldAuthority(actorId, agentMemorySyncService)
            : await reconcileProfileFactsRuntime(actorId, agentMemorySyncService);
          if (report.profileChanged || report.legacyProfileKvCleared) {
            console.info(
              `[profile-fact-authority] 收敛 ${actorId}: ` +
                `画像${report.profileChanged ? "已投影" : "不变"}` +
                `${report.legacyProfileKvCleared ? "，清 KV 画像全文副本" : ""}`,
            );
          }
        } catch {
          /* 收敛失败不阻断记忆写入主链路 */
        }
      })();
    }, 900);
    timer.unref?.();
    profileFactReconcileTimers.set(actorId, timer);
  };

  // 用户节奏档案晚绑定容器（承诺板下线后的个性化闭环，见 user-rhythm-store）：
  // explicit 自述经统一抽取→事实钩子桥接落档（对话里说"我20分钟就能出门"即生效）。
  const userRhythmRef: { current: UserRhythmStore | null } = { current: null };
  const reconcileFactProfile = async (actorId: string, forgottenFields?: readonly string[]) => {
    const aggregator = brainCenter?.getUserProfileAggregator?.();
    return aggregator
      ? aggregator.reconcileProfileFieldAuthority(actorId, agentMemorySyncService, forgottenFields)
      : reconcileProfileFactsRuntime(actorId, agentMemorySyncService, forgottenFields);
  };
  registerMemoryLifecycleExecutor("forget:profile", async (_action, plan) => {
    const closure = plan.results?.["resolve:closure"] as { factFields?: string[] } | undefined;
    const forgotten = (closure?.factFields ?? []).filter((field) => !structuredFactStore?.getFact(plan.actorId, field));
    await reconcileFactProfile(plan.actorId, forgotten);
    return { reconciled: true, limitation: "Only authoritative fact fields can be rebuilt; unlinked free-form history requires erasure inventory" };
  });

  // Every fact writer shares the authority's transactional outbox. Single owner.
  if (structuredFactStore) {
    const drainFactProjections = async (): Promise<void> => {
      await structuredFactStore.projections.drain(async ({ id, payload }) => {
        const { fact } = payload;
        if (!structuredFactStore.isProjectionCurrent(fact)) return;
        if (fact.entity !== "user" && lifeModelStore) {
          lifeModelStore.upsertEntity({ actorId: fact.actorId, kind: "person", canonicalName: fact.entity,
            seenAt: fact.updatedAt, confidence: 0.6, sourceRef: fact.sourceRef ?? "structured_fact" });
        }
        if (isTailCategory(fact.category)) {
          const report = await humanLikeMemory.linkTailFactNodes(fact.actorId, [{ id: fact.id, value: fact.value,
            field: fact.field, kind: tailKindOf(fact.category), confidence: fact.confidence, sourceRef: fact.sourceRef }]);
          if (report.skipped && fact.value.length >= 6) throw new Error("Tail fact projection incomplete");
          await humanLikeMemory.flushPersistence();
        }
        if (fact.entity === "user" && fact.temporal === "current" && isProfileField(fact.field)) {
          await reconcileFactProfile(fact.actorId);
          if (!structuredFactStore.isProjectionCurrent(fact)) return;
          const lifecycle = getMemoryLifecycleService();
          // Durable handoff, not a nested await on the lifecycle actor lock.
          // Forget can now drain projections without cyclically waiting on itself.
          const accepted = lifecycle.enqueue(lifecycle.getRequest(`fact-projection:${id}`) ?? { opId: `fact-projection:${id}`,
            actorId: fact.actorId, intent: "supersede", reason: "profile_fact_changed",
            target: { kind: "fact_field", field: fact.field, newValue: fact.value,
              previousValues: structuredFactStore.getAllValuesForField(fact.actorId, fact.field).filter((value) => value !== fact.value) } });
          void lifecycle.replay(accepted.opId).catch((error) => console.warn("[memory-outbox] retirement remains pending:", error));
        }
      });
    };
    structuredFactStore.setFactObserver((fact) => {
      // Hook：结构化事实写入 → 重要日子 Outbox（只做关键词快筛 + 入箱，不阻塞投影）
      try {
        if (fact && /生日|纪念日/.test(`${fact.field} ${fact.value}`)) {
          domainEventOutbox.enqueue({
            actorId: fact.actorId,
            kind: IMPORTANT_DATE_EVENT_KINDS.factClaim,
            sourceRef: `fact:${fact.id}`,
            payload: { factId: fact.id, field: fact.field, value: fact.value },
          });
        }
      } catch (err) {
        console.warn("[important-date] 事实 Hook 入箱失败（忽略）:", err);
      }
      void drainFactProjections().catch((err) => console.warn("[memory-outbox] dispatch failed:", err));
    });
    void import("../services/background-scheduler.js").then(({ backgroundScheduler }) => {
      backgroundScheduler.schedule({ name: "memory-fact-projections", intervalMs: 10_000,
        firstDelayMs: 5000, skipWhenBusy: false, run: drainFactProjections });
    });
  }

  // Mem0 落库钩子（方案 B/D 的统一取数口）：账本落 claim → 溯源登记。
  agenticMemoryRuntime?.ingest.addWriteHook((event) => {
    if (!agenticLedger && !provenance && !userUnderstandingStore && !structuredFactStore && !memoryFtsStore) return;
    const projectionFailures: unknown[] = [];
    if (!structuredFactStore && ((event.facts?.length ?? 0) + (event.referents?.length ?? 0) > 0)) {
      throw new Error("Structured memory store unavailable");
    }
    if (!userUnderstandingStore && event.understandings?.length) throw new Error("Understanding store unavailable");
    if (event.results.length > 0) {
      // FTS 关键词索引（混合检索 P0）：与账本同源取数，同步 SQLite 写（μs 级），
      // 失败不阻断账本/溯源主链路
      try {
        memoryFtsStore?.indexMemories(
          event.actorId,
          event.results.map((item) => ({
            id: item.id,
            memory: item.memory,
            metadata: { ...(item.metadata ?? {}), context: event.context },
          })),
        );
      } catch (err) {
        console.warn("[agentic-memory] FTS 索引钩子失败（忽略）:", err);
      }
      const records = agenticLedger
        ? agenticLedger.appendBatch(
            event.results.map((item) => ({
              actorId: event.actorId,
              claim: item.memory,
              sourceRef: event.record?.sourceRef ?? event.sourceId,
              confidence: null,
              mem0Id: item.id,
              metadata: {
                context: event.context,
                highSignal: event.highSignal,
                ...(item.metadata ?? {}),
              },
            })),
          )
        : [];
      // Hook：账本新增用户断言 → 重要日子 Outbox（用户原话，sourceRef=ledger:<id>）
      if (records.length) {
        for (const rec of records) {
          try {
            if (/生日|纪念日/.test(rec.claim)) {
              domainEventOutbox.enqueue({
                actorId: event.actorId,
                kind: IMPORTANT_DATE_EVENT_KINDS.ledgerClaim,
                sourceRef: `ledger:${rec.id}`,
                payload: { ledgerId: rec.id, claim: rec.claim },
              });
            }
          } catch (err) {
            console.warn("[important-date] 账本 Hook 入箱失败（忽略）:", err);
          }
        }
      }
      provenance?.recordDerivations(event.record?.sourceRef ?? event.sourceId, event.actorId, {
        mem0Ids: event.results.map((item) => item.id),
        ledgerIds: records.map((r) => r.id),
      });
    }
    // P1-6 纠正闭环：用户否认/更正既有信息 → 旧 claim supersede +
    // 溯源级联（账本 void、Mem0 删除、认知图 overridden）
    for (const correction of event.corrections ?? []) {
      const oldClaims = agenticLedger?.findActiveClaimsByText(event.actorId, correction.oldClaim, 3) ?? [];
      for (const old of oldClaims) {
        if (old.id === event.results.find((r) => r.memory === correction.newClaim)?.id) continue;
        if (provenance) {
          void provenance
            .invalidateClaim(old.id, `用户纠正 → ${correction.newClaim}`)
            .catch(() => {});
        } else {
          agenticLedger?.supersede(
            old.id,
            `void:correction:${Date.now().toString(36)}`,
            `用户纠正 → ${correction.newClaim}`,
          );
        }
      }
    }
    // 角色→人名指代映射（2026-09-13 写时结构化）：落结构化事实库
    // field=指代·role，realtime 轮的代码侧指代消解 O(1) 直查该字段，
    // 不再依赖原文频次挖掘。只记录「用户这么指代」，不断言真实关系。
    for (const referent of event.referents ?? []) {
      try {
        const result = structuredFactStore?.applyFact({
          actorId: event.actorId,
          field: `指代·${referent.role}`,
          value: referent.name,
          metadata: referent.metadata,
          sourceRef: event.record?.sourceRef ?? event.sourceId,
          confidence: referent.confidence ?? null,
        }, "UnifiedExtractionHook");
        if (result?.changed) {
          console.info(
            `[structured-facts] 指代映射登记 actor=${event.actorId} 指代·${referent.role}=${referent.name}`,
          );
        }
      } catch (err) {
        projectionFailures.push(err);
      }
    }
    // 用户理解档案：agent 对用户理解的结构化沉淀（topic + 理解句 + 性质标注）。
    // 同 topic 新理解生效即旧理解入「演变历史」（同事务，不删除——旧对话是
    // 真实发生的事，可追溯）；理解是「修订」而非「证伪」，不做跨存储抹除，
    // 矛盾由注入层的理解权威块 + 演变历史消解。
    for (const understanding of event.understandings ?? []) {
      try {
        const result = userUnderstandingStore?.applyUnderstanding({
          actorId: event.actorId,
          topic: understanding.topic,
          note: understanding.note,
          kind: understanding.kind,
          metadata: understanding.metadata,
          sourceRef: event.record?.sourceRef ?? event.sourceId,
          confidence: understanding.confidence ?? null,
        });
        if (result?.changed) {
          console.info(
            `[user-understanding] 理解${result.previous.length > 0 ? "修订" : "新增"} ` +
              `actor=${event.actorId} topic=${understanding.topic}: ${understanding.note}`,
          );
        }
      } catch (err) {
        projectionFailures.push(err);
      }
    }
    // 结构化事实库：用户档案字段的实时更新通道（确定性高、字段固定，KV 式
    // 精确寻址）。同字段新值生效即旧值入演变历史（latest-wins，不删除——
    // 旧值可追溯）；更新类事实（搬家/换工作）由此天然覆盖，不自相矛盾。
    for (const fact of event.facts ?? []) {
      try {
        const result = structuredFactStore?.applyFact({
          actorId: event.actorId,
          field: fact.field,
          value: fact.value,
          metadata: fact.metadata,
          sourceRef: event.record?.sourceRef ?? event.sourceId,
          confidence: fact.confidence ?? null,
          // 时态与事发时间（2026-10-19 时间锚定）：past 只登记历史、不改现状；
          // upcoming 只登记计划、也不改现状（到期无证据只降级为"未确认"）；
          // eventTime/validFrom/validTo 是"事情何时发生"，与 observed_at 分开存。
          temporal:
            fact.temporal === "past"
              ? "past"
              : fact.temporal === "upcoming"
                ? "upcoming"
                : "current",
          eventTime: fact.eventTime ?? null,
          validFrom: fact.validFrom ?? null,
          validTo: fact.validTo ?? null,
        }, "UnifiedExtractionHook");
        if (result?.changed) {
          console.info(
            `[structured-facts] 字段${result.previous.length > 0 ? "变更" : "新增"} ` +
              `actor=${event.actorId} ${fact.field}=${fact.value}` +
              (fact.eventTime ? `（事发 ${fact.eventTime}）` : "") +
              (result.previous.length > 0 ? `（原值：${result.previous[0]!.value}）` : ""),
          );
          // 档案字段变更 → 收敛其它存储里的副本（单一权威源）
          if (isProfileField(fact.field)) {
            // applyFact already committed reconciliation/retirement in its outbox.
          }
        } else if (result?.ignored) {
          // 时间锚定的各个拦截口都留痕：past=用户说的是过去，不改现状；
          // upcoming=计划，不改现状；low_confidence=新值明显比现状弱
          const reasonLabel =
            result.ignored === "past"
              ? "（登记为历史陈述）"
              : result.ignored === "upcoming"
                ? "（登记为计划，未发生）"
                : `（现状：${result.fact.value}，置信 ${result.fact.confidence ?? "?"}）`;
          console.info(
            `[structured-facts] 未覆盖（${result.ignored}）` +
              `actor=${event.actorId} ${fact.field}=${fact.value}${reasonLabel}`,
          );
        }
        // 用户节奏桥接（个性化闭环 explicit 路径）：出门准备类事实 → 节奏档案。
        // 结构化事实照常落库（画像权威源不变），这里只做策略因子的确定性分发。
        const prepMin = parsePrepMinutesFromFact(fact.field, fact.value);
        if (prepMin != null) {
          const applied = userRhythmRef.current?.setDeparturePrepMin(event.actorId, prepMin) ?? null;
          if (applied != null) {
            console.info(`[user-rhythm] 自述节奏落档 actor=${event.actorId} 出门准备=${applied} 分钟`);
          }
        }
      } catch (err) {
        projectionFailures.push(err);
      }
    }
    // 字段级遗忘（Mem0 DELETE 语义）：用户明确要求忘掉的字段 supersede 下线，
    // 历史行保留可追溯；档案字段清档后同样收敛其它存储副本
    for (const field of event.forget ?? []) {
      try {
        const lifecycle = getMemoryLifecycleService();
        const accepted = lifecycle.enqueue({
          actorId: event.actorId,
          intent: "forget",
          target: { kind: "field", key: field },
          reason: "unified_extraction_forget",
        });
        void lifecycle.replay(accepted.opId).then((result) => {
          const cleared = Number((result.actions["forget:facts"] as { facts?: number } | undefined)?.facts ?? 0);
          if (cleared > 0) {
            console.info(
              `[structured-facts] 字段遗忘 actor=${event.actorId} ${field}（下线 ${cleared} 条）`,
            );
            if (isProfileField(field)) {
              scheduleProfileFactReconcile(event.actorId);
            }
          }
        }).catch((err) => {
          console.warn("[structured-facts] 字段遗忘失败（操作已落盘，等待重放）:", err);
        });
      } catch (err) {
        projectionFailures.push(err);
      }
    }
    if (projectionFailures.length) throw new AggregateError(projectionFailures, "Authoritative memory projections failed");
  }, { critical: true });

  // ─── P0-3/P2-15：索引删除调和 + 存量 linkage 回填 ───
  // 索引记录被删（旧生命周期/记忆中心删除）→ 通知 bridge 摘除 linkage + FTS 摘除索引；
  // 启动后 30s 做一次存量回填（旧记忆没有 linkage/词面索引，同步/召回都扫不到）。
  agenticMemoryRuntime?.lifecycle.setDeletedNotifier((ids) => {
    memoryBridge?.handleMem0Deleted(ids);
    try {
      memoryFtsStore?.remove(ids);
    } catch {
      /* FTS 摘除失败静默（残留行会被下次 upsert/清理回收） */
    }
  });
  // 存量回填默认关闭（2026-11-01 提速）：两条回填都会调用 mem0
  // `getAll({topK:10000})` 全量拉取（实测单次阻塞事件循环 7.9s、空闲期也有
  // 0.5~2s 抖动），把整个进程的流式输出/工具回执一起拖慢。长期记忆的正确
  // 读路径是「按需召回」（cognize 的 recallGate + brain.recall 工具），而不是
  // 启动期全量重建索引；新写入的记忆仍会在写点实时建索引/linkage。
  // 需要为历史数据重建时显式设 AGENT_MEMORY_FTS_BACKFILL=1 / AGENT_MEMORY_BRIDGE_BACKFILL=1。
  if (memoryBridge && process.env.AGENT_MEMORY_BRIDGE_BACKFILL?.trim() === "1") {
    const backfillTimer = setTimeout(() => {
      void memoryBridge.backfillLinks().catch(() => {});
    }, 30_000);
    backfillTimer.unref();
  }
  if (memoryFtsStore && process.env.AGENT_MEMORY_FTS_BACKFILL?.trim() === "1") {
    const ftsBackfillTimer = setTimeout(() => {
      // 候选 actor：session 登记 ∪ journal 目录（mem0ai v3 getAll 须按 user_id 过滤）
      const actorCandidates = new Set<string>(agentMemorySyncService.listSessionIds());
      for (const id of getDailyJournalService()?.listActorIds?.() ?? []) actorCandidates.add(id);
      void memoryFtsStore
        .backfillFromMem0(agenticMemoryRuntime?.memory ?? null, [...actorCandidates])
        .catch(() => {});
    }, 30_000);
    ftsBackfillTimer.unref();
  }

  // 组件注册表：clear-service / prompt-context / health 快照从这里取实例
  // 软抑制存储（"别再提这个"，2026-10-19）：启动期建一次，prompt/召回热路径
  // 只走 peek（不建库），避免在未装配环境里顺手写出库文件。
  try {
    initMemorySuppressionStore();
  } catch (err) {
    console.warn("[memory-suppression] 初始化失败（软抑制不可用，忽略）:", err);
  }

  registerMemoryComponents({
    ledger: agenticLedger,
    provenance,
    bridge: memoryBridge,
    understandingStore: userUnderstandingStore,
    factStore: structuredFactStore,
    fts: memoryFtsStore,
    lifeModel: lifeModelStore,
    primary: primaryMemoryService,
  });

  // ─── 档案字段单一权威源：启动期一次性收敛（2026-10-09）───
  // 存量用户此前的漂移（画像/KV 里的称呼副本、别名重复行、行内历史注解）在启动后
  // 做一次幂等收敛；此后由写钩子 + 夜间任务维持。延后 25s 让装配完成
  // （聚合器在 brain 块内创建，收敛走它的串行链）。
  if (process.env.AGENT_PROFILE_FACT_AUTHORITY_RECONCILE?.trim() !== "0") {
    const authorityTimer = setTimeout(() => {
      void (async () => {
        try {
          const actors = new Set<string>(agentMemorySyncService.listSessionIds());
          for (const id of getDailyJournalService()?.listActorIds?.() ?? []) actors.add(id);
          const target = [...actors].filter((id) => id && !isEphemeralActorId(id));
          if (target.length === 0) return;
          const { scanned, changed } = await reconcileProfileFactsForActors(
            target,
            agentMemorySyncService,
          );
          if (changed > 0) {
            console.info(
              `[profile-fact-authority] 启动收敛完成：${changed}/${scanned} 个 actor 有变更`,
            );
          }
        } catch (err) {
          console.warn("[profile-fact-authority] 启动收敛失败（忽略）:", err);
        }
      })();
    }, 25_000);
    authorityTimer.unref();
  }

  // ─── 方案 E：记忆写入 → 偏好变更触发链路 ───
  // NarrativeMemoryFacade.ingest 写入后钩子（fire-and-forget）→ 检测偏好变更
  // 信号（零 LLM 正则）→ 与事实主库版本化联动（同主题换值 = 反转 → 确认提案）。
  // 事实库惰性共享 nightly 巩固服务的同一 UserFactStore 单例（getFactStore），
  // 避免双实例缓存导致反转检测读到陈旧偏好。
  // 提交口前向引用：统一管道在下方构造完成后回填（构造前的写入按冷却去重，
  // 极早期丢失一次偏好提示无碍——记忆侧学习照常进行）。
  const proactiveSubmitRef: { current?: (p: ProactiveProposal) => void } = {};
  const preferenceChangeTrigger = new PreferenceChangeTrigger({
    submit: (p) => proactiveSubmitRef.current?.(p),
    // 偏好事实两源并读：权威在 structured_facts(tail:preference)；legacy JSON
    // 只在迁移完成前仍有存量（按值去重，同一句不会重复参与反转判定）。
    getPreferenceFacts: async (actorId) => {
      const seen = new Set<string>();
      const out: Array<{ subject: string; value: string }> = [];
      for (const f of structuredFactStore?.getTailFacts(actorId, { kind: "preference" }) ?? []) {
        const value = f.value.trim();
        if (!value || seen.has(value)) continue;
        seen.add(value);
        out.push({ subject: f.field, value });
      }
      const legacy =
        getNightlyMemoryTaskService()?.getFactStore().getFacts(actorId, { kind: "preference" }) ?? [];
      for (const f of await legacy) {
        const value = f.value.trim();
        if (!value || seen.has(value)) continue;
        seen.add(value);
        out.push({ subject: f.subject, value });
      }
      return out;
    },
  });

  const narrativeMemoryCore = createNarrativeMemoryPort({
    agenticIngest: agenticMemoryRuntime?.ingest ?? null,
    agenticRetrieval: agenticMemoryRuntime?.retrieval ?? null,
    compressor: agenticMemoryRuntime?.compressor ?? null,
    humanLikeMemory,
    bridge: memoryBridge,
    primary: primaryMemoryService,
    onWrite: (actorId, text, source) => {
      void preferenceChangeTrigger.noteMemoryWrite(actorId, text, { sourceRef: source });
    },
  });

  const narrativeMemory: NarrativeMemoryPort | null = narrativeMemoryCore
    ? new Proxy(narrativeMemoryCore, {
        get(target, property, receiver) {
          if (property === "ingest" || property === "writeDecided") {
            return async (
              actorId: string,
              text: string,
              source: string,
              opts?: Record<string, unknown>,
              unified?: unknown,
            ) => {
              const decided = property === "writeDecided";
              const highSignal = opts?.highSignal === true;
              const sourceEventId = typeof opts?.sourceEventId === "string" ? opts.sourceEventId : undefined;
              const sourceRole = typeof opts?.sourceRole === "string" ? opts.sourceRole : undefined;
              const eventTime = typeof opts?.eventTime === "string" ? opts.eventTime : undefined;
              const context = typeof opts?.context === "string" ? opts.context : "main";
              let record = (opts?.record as import("../agentic-memory/memory-record.js").MemoryRecord | undefined) ?? createMemoryRecord({
                actorId,
                sourceRef: !decided || !sourceEventId ? source : `event:${sourceEventId}`,
                text,
                sourceRole: sourceRole as import("../services/memory-source-role.js").MemorySourceRole | undefined,
                kind: highSignal ? "fact" : "event",
                sourceEventId,
                eventTime,
              });
              const fingerprint = createHash("sha1")
                .update(JSON.stringify([
                  actorId,
                  source,
                  text,
                  sourceEventId ?? "",
                  sourceRole ?? "",
                  eventTime ?? "",
                  context,
                  highSignal,
                  decided,
                ]))
                .digest("hex")
                .slice(0, 24);
              const lifecycle = getMemoryLifecycleService();
              const previous = lifecycle.getRequest(`memory-upsert:${fingerprint}`);
              if (!opts?.record && previous?.target.kind === "record") record = previous.target.record;
              const result = await lifecycle.execute({
                opId: `memory-upsert:${fingerprint}`,
                actorId,
                intent: "upsert",
                target: {
                  kind: "record",
                  record,
                  text,
                  source,
                  options: { ...opts, record, ...(decided ? { decided: true, unified } : {}) },
                },
                reason: decided ? "memory_write_decided" : "memory_ingest",
              });
              return result.actions["upsert:narrative"];
            };
          }
          const value = Reflect.get(target, property, receiver) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      })
    : null;

  if (narrativeMemoryCore) {
    registerMemoryLifecycleExecutor("upsert:narrative", async (action, plan) => {
      const payload = action.payload;
      const options = (payload.options ?? {}) as Record<string, unknown>;
      const { decided: _decided, unified, ...writeOptions } = options;
      if (options.decided === true) {
        return narrativeMemoryCore.writeDecided(
          plan.actorId,
          String(payload.text),
          String(payload.source),
          writeOptions as Parameters<NarrativeMemoryPort["writeDecided"]>[3],
          unified as Parameters<NarrativeMemoryPort["writeDecided"]>[4],
        );
      }
      await narrativeMemoryCore.ingest(
        plan.actorId,
        String(payload.text),
        String(payload.source),
        writeOptions as Parameters<NarrativeMemoryPort["ingest"]>[3],
      );
      return { persisted: true };
    });
  }

  void retryPendingMemoryLifecycleOperations(true)
    .then((retriedLifecycleOps) => {
      if (retriedLifecycleOps > 0) {
        console.info(`[memory-lifecycle] 启动重放完成 ${retriedLifecycleOps} 个未完成操作`);
      }
    })
    .catch((err) => {
      console.warn("[memory-lifecycle] 启动重放失败（保留操作日志）:", err);
    })
    .finally(() => { startMemoryLifecycleRetryWorker(); });

  // ─── 统一记忆写入者（四路合一）：对话衍生的写入候选全部进整合队列，
  // 由单一链路完成 回声过滤 → 裁决 → 低信号摘要 → supersession → 落库。
  // 未启用（env 关闭/依赖缺失）时返回 null，各链路自动回退旧直写路径。
  const memoryConsolidation = configureMemoryConsolidation({
    narrative: narrativeMemory,
    kvSync: agentMemorySyncService,
    memory: agenticMemoryRuntime?.memory ?? null,
  });
  agenticMemoryRuntime?.ingest.setLowSignalSink(
    memoryConsolidation
      ? (entry) =>
          memoryConsolidation.submitCandidate({
            actorId: entry.actorId,
            text: entry.text,
            source: "cortex:low_signal",
            context: entry.context,
            highSignal: false,
            sourceRole: entry.sourceRole ?? "user",
            record: entry.record,
            createdAt: entry.record?.createdAt ?? new Date().toISOString(),
          })
      : null,
  );

  // ─── 记忆回查工具：episodic（当前会话逐轮）+ history（跨会话历史原文，2026-10-10）───
  registerMemoryRecallTools(toolRegistry, {
    shortTermMemoryGateway,
    chatThreadPersistence: getChatThreadPersistence(),
  });
  setMemoryChatTools([...MEMORY_RECALL_CHAT_TOOLS, ...MEMORY_INVALIDATION_CHAT_TOOLS]);

  // DailyDigest 仅承载当日 RAM 摘要（prompt 注入），长期归档已收敛到 journal 夜间固化
  const dailyDigestService = getDailyDigestService();
  await dailyDigestService.load();

  initMemoryManagerService(narrativeMemory, agentMemorySyncService);
  const stmConfig = getShortTermMemoryConfig();

  // ─── 用户时刻统一取用口（2026-10-16 接口统一，用户拍板）───
  // 「按对用户的了解动态设置时刻」的能力此前散落多处（晚报调度器直连
  // RhythmCore、夜间固化直连 AwarenessCortex、过劳提醒经 body 信号 payload
  // 捎带 learnedBedtimeHour……），现统一注册到 UserTimingService：新的
  // 定时场景一律从这里取学到的就寝/起床时刻/睡眠窗口，不再各自直连数据源。
  // 注册序 = 数据质量优先级：在线活跃学习 > 在场足迹推导 > 会话睡眠窗口。
  // rhythmCore/awarenessCortex 声明在后，闭包运行期已初始化，可选链安全。
  const userTiming = new UserTimingService();
  userTiming.registerSource({
    name: "rhythm-core",
    bedtimeHour: (actorId) => rhythmCore?.learnedBedtimeHour(actorId) ?? null,
  });
  userTiming.registerSource({
    name: "presence-footprint",
    bedtimeHour: (actorId) =>
      getPresenceFootprintStore()?.deriveSleepWindow(actorId).sleepStartHour ?? null,
    wakeHour: (actorId) =>
      getPresenceFootprintStore()?.deriveSleepWindow(actorId).wakeHour ?? null,
  });
  userTiming.registerSource({
    name: "awareness-sleep-window",
    bedtimeHour: (actorId) =>
      awarenessCortex?.getLearnedSleepWindow(actorId)?.startHour ?? null,
    wakeHour: (actorId) =>
      awarenessCortex?.getLearnedSleepWindow(actorId)?.endHour ?? null,
    sleepWindow: (actorId) => awarenessCortex?.getLearnedSleepWindow(actorId) ?? null,
  });

  const nightlyMemoryService = initNightlyMemoryTaskService({
    timezone: stmConfig.digestTimezone,
  });
  if (nightlyMemoryService) {
    const memoryManager = (await import("../services/memory-manager-service.js")).getMemoryManagerService();
    nightlyMemoryService.setDependencies(
      memoryManager,
      agentMemorySyncService,
      narrativeMemory,
    );
    if (lifeModelStore) nightlyMemoryService.setLifeModelStore(lifeModelStore);
    // 长尾事实入图（存量补节点）：增量走事实库写后钩子，夜间只补历史。
    nightlyMemoryService.setTailFactLinker((actorId, facts) =>
      humanLikeMemory.linkTailFactNodes(actorId, facts),
    );
    // 重要日子夜间兜底扫描（2026-12-25）：改为委托同一个增量扫描器（水位线扫描 +
// 结构化事实 + 自愈提醒），夜间巩固后立即补跑一次，与 10 分钟轻量定时器共用同一实例。
    nightlyMemoryService.setImportantDateScanner(async (actorIds) => {
      const result = await importantDateScanService.scanAll(actorIds);
      return result.written;
    });
    // 认知图孤立节点重连（存量补边）：建边不再截断候选，历史零边节点靠夜间收敛。
    nightlyMemoryService.setGraphRelinker((actorId, limit) =>
      humanLikeMemory.relinkIsolatedNodes(actorId, limit),
    );
    // 记忆中心站生命周期：准入分层回收（时间线 TTL）、派生噪声退役、同事实覆盖、去重、每账号配额
    nightlyMemoryService.setHubLifecycleRunner(async (actorIds) => {
      const report = humanLikeMemory.runHubLifecycle({ actorIds });
      await humanLikeMemory.flushPersistence().catch(() => {});
      // 退役节点同步删除读侧投影（Mem0 + FTS），保证软删的记忆不会从向量/词法路继续被召回
      try {
        const { getMemoryComponents } = await import("../agentic-memory/index.js");
        const sync = await getMemoryComponents().bridge?.syncForgetting();
        if (sync) console.log(`[MemoryHub] projection forgetting sync: ${JSON.stringify(sync)}`);
      } catch (err) {
        console.log(`[MemoryHub] projection sync failed (ignored): ${err}`);
      }
      return report.stats;
    });
    nightlyMemoryService.startScheduler();
    app.log.info(
      `[NightlyMemory] Night mode: ${nightlyMemoryService.isInNightMode() ? "🌙 ON" : "☀️ OFF"} (${stmConfig.digestTimezone})`,
    );
    // 计划到期补扫（2026-10-19 P0）：夜间任务一天只跑一次且可能被早退跳过；
    // 进程启动 30s 后补一次，白天重启也不会让到期计划悬着。
    const planSweepTimer = setTimeout(() => {
      void getNightlyMemoryTaskService()
        ?.runPlanSweepForAllActors()
        .then((n) => {
          if (n > 0) app.log.info(`[NightlyMemory] 启动补扫：${n} 条计划到期未确认`);
        })
        .catch(() => {});
    }, 30_000);
    planSweepTimer.unref();
  }
  
  const chatSyncService = initDailyChatSyncService();
  if (chatSyncService) {
    chatSyncService.setDependencies(dailyDigestService, agentMemorySyncService);
    app.log.info(`[DailyChatSync] Service initialized and ready`);
  }
  
  app.log.info(
    `[ShortTermMemory] mode=${stmConfig.mode}, wal=${stmConfig.walEnabled ? "on" : "off"}, digest=${stmConfig.digestEnabled ? "on" : "off"}, deferArchive=${stmConfig.deferTurnArchive ? "on" : "off"}, tz=${stmConfig.digestTimezone}`,
  );


  // 服务接入（内测 byok）：单机形态先重放自配密钥（service-config.json + 加密仓 → env），
  // 再解析 provider 装入可热替换代理；PUT /api/service-config 经 externalChatSwapper 热生效。
  //
  // 多租户云端（ACCESS_AUTH_REQUIRED=1）**不重放**：那份装机文件是「一个用户的 key
  // 全站生效」的单用户形态。平台默认模型 provider 由部署方在 server/.env 独立显式声明
  // （EXTERNAL_MODEL_PROVIDER=openai + OPENAI_API_KEY / OPENAI_BASE_URL / OPENAI_MODEL）；
  // 用户自有 key 一律按 actor 加密落盘（session.init 上送 → model-keys/<actor>.enc），
  // agent-core.chatProviderFor 优先取用户 BYOK、无绑定才回落平台默认。
  //
  // 2026-11-12 根因：旧实现里平台 provider 寄生在「装机配置重放」上——
  // applyServiceConfigToEnv 会把 .env 中显式写的 EXTERNAL_MODEL_PROVIDER=none 静默覆写成
  // openai。开强制鉴权时把整条重放 gate 掉，.env 的 none 立刻生效，
  // createExternalChatProviderFromEnv() 返回 null，所有未绑定 BYOK 的用户每轮都吃
  // 「模型服务还没配置好」。根治 = 两个配置源彻底解耦，而不是恢复重放——恢复重放
  // 等于把一份用户自配 key 重新变成全站默认，与多租户隔离相冲突。
  if (!isAccessAuthRequired()) {
    const replayed = await applyPersistedServiceConfig();
    if (replayed?.model?.apiKey && !serviceSecretsEncryptedAtRest()) {
      console.warn(
        "[ServiceConfig] 未配置 MODEL_KEY_SECRET：自配密钥明文留在 data/service-config.json 里（配上主密钥后下次启动会自动挪进 service-secrets/machine.enc）",
      );
    }
  }
  const platformChatProvider = createExternalChatProviderFromEnv();
  if (isAccessAuthRequired()) {
    // 多租户云端定调（2026-12-12）：模型调用 BYOK-only——平台 key 不再兜底用户轮，
    // 只留给搜索引擎等平台侧统一服务。未绑定 key 的用户轮次吃配置引导文案，
    // 这是有意行为，不再是故障。
    console.log(
      "[PlatformModel] 多租户云端模式：用户模型调用一律 BYOK-only（无绑定 → 引导用户去「设置 → 模型」配置），" +
        "平台模型 provider 不参与用户轮兜底；搜索引擎等平台侧服务不受影响。",
    );
  } else if (!platformChatProvider) {
    // 单机形态：装机 key 本来就是机主自填的，缺了才真的要报。
    console.warn(
      "[PlatformModel] 单机形态没有可用的模型 provider：请显式配 EXTERNAL_MODEL_PROVIDER=openai 与 OPENAI_API_KEY/OPENAI_BASE_URL/OPENAI_MODEL。",
    );
  }
  const externalChatHost = new MutableExternalChatProvider(platformChatProvider);
  const externalChat = externalChatHost;
  // ─── 浏览器子 Agent（2026-12-01 执行与推理解耦）────────────────────────────
  //
  // 为什么在这里构造：Worker 需要外部模型 provider（browser_task 的决策脑），而
  // provider 晚于 capabilityModuleDeps 构造——所以用「先建对象、后赋值」的晚绑定
  // （capabilityModuleDeps.browserWorker 是一个可在调用时读取的槽位）。
  //
  // 通道：AgentBrowserBackend（既有会话池：内置浏览器优先 / 无头兜底）为默认；
  // SharedBridgeBackend（用户当前页面）按 backend=shared 显式选用。
  // 闸门：Worker 内所有 click/type 过 services/browser/risk-policy；high 风险必须
  // 由调用方（browser_task handler 的两阶段确认）给出 approved，否则不执行。
  if (isBrowserWorkerEnabled()) {
    const browserWorker = new BrowserWorker({
      backends: [new SharedBridgeBackend(sharedBrowserCoordinator), new AgentBrowserBackend(agentBrowserService)],
      // 决策脑按 actorId 取 provider（resolveChatProvider 声明在本段之后，闭包惰性求值）
      brain: createLlmBrowserBrain({ provider: (actorId) => resolveChatProvider(actorId) }),
      siteMemory: new BrowserSiteMemory(join(getDataDir(), "browser-site-memory.json")),
      audit: auditService,
      // 需要用户本人操作时，复用既有 handoff 推卡（当前页截图 + 指引进聊天）。
      onHandoff: async ({ ctx, sessionId, instruction }) => {
        const res = await agentBrowserService
          .handoff(ctx, sessionId, { instruction })
          .catch(() => ({ ok: false }) as { ok: boolean });
        return Boolean((res as { cardPushed?: boolean }).cardPushed);
      },
    });
    capabilityModuleDeps.browserWorker = browserWorker;
  }
  // 提醒结果 → 对话线程记录器接线（晚绑定，见 taskChangeHandler 注册处）：
  // 走 chat thread 的 [后台任务记录] system 通道——给模型看的事实，不是 assistant 气泡。
  recordReminderResultToThread = (sessionId, goal, resultText) => {
    try {
      externalChat.appendTaskRecord?.(sessionId, goal, resultText);
    } catch {
      /* thread 并入失败不影响提醒主链路 */
    }
  };
  // 按 actor 的用户自有模型绑定（云端连接版 BYOK）：session.init 上送时由 ws 层写入，
  // 加密落盘一份（离线期间的主动轮次要用用户自己的 key），agent-core 经 chatProviderFor 取用。
  const actorModelBindings = new ActorModelBindingStore();
  // 统一模型调用层（2026-12-14）：所有旁路模型调用经 unified-llm 取「当前账号
  // 绑定」；平台侧只保留显式配置的 binding（单机装机形态），云端 none 即无。
  registerActorModelBindings(() => actorModelBindings);
  registerPlatformLlmConfig(() => resolvePrimaryLlmClientConfig());
  {
    const p = actorModelBindings.persistence();
    if (p.undecryptable > 0) {
      console.warn(
        `[ModelKey] ${p.undecryptable} 份用户模型 key 解不开（主密钥轮换过？）：这些用户的轮次会跑不了，需客户端重新上送`,
      );
    }
    if (!p.vaultEnabled && p.stored === 0) {
      console.warn(
        "[ModelKey] 未配置 MODEL_KEY_SECRET：用户模型 key 只驻留内存，重启到重连之间的主动轮次会跳过",
      );
    }
  }
  // 统一 chat 模型出口（2026-12-08 定调）：用户轮、情报判定/成稿、主动开口、
  // 分支浓缩、后台任务一律按 actorId 取 provider——BYOK 优先、无绑定回落平台。
  // 归属统一（谁的钱）/ 口径人格统一（谁的嗓子），模型型号仍默认跟随该 provider 主模型。
  // 专模（embedding/TTS/识图 VLM/图像生成/语音对话）不走此出口，各自单配。
  const resolveChatProvider = createChatProviderResolver({
    bindings: () => actorModelBindings,
    // 2026-12-13 运营方兜底删除（产品定调：模型 key 全部用户自配）：无绑定 → null，
    // 轮次吃「模型服务还没配置好」引导文案。平台 env provider 只留给平台侧统一服务。
  });
  console.log(describeProactivityModelPins());
  // 同一条 BYOK-only 口径（2026-12-13 兜底删除）：无绑定 → null，各消费方自行降级。
  const resolveIsolatedChatProvider = createChatProviderResolver({
    bindings: () => actorModelBindings,
  });
  // 主动话术生成器（内容型场景：行程变化/消息来临 → LLM 主动回复；模板兜底）。
  // 用量纪律：每日熔断 PROACTIVITY_MAX_PHRASE_PER_DAY（默认 30），PROACTIVITY_PHRASE_LLM=0 关闭。
  // 用户画像浅层摘要（画像架构优化）：所有 agent 主动开口的话术都携带用户的
  // 细节区分。画像聚合器在 brain 段才构造，经晚绑定容器回填（未装配 = 无画像）。
  const userProfileAggregatorRef: {
    current: import("../brain/user-profile-aggregator.js").UserProfileAggregator | null;
  } = { current: null };
  // 人格提供者晚绑定：主动开口的 LLM 层（SpeechHub 统一出口）与主对话共用
  // 同源的专门人格提示文件（agent/SOUL.md → soul-store）。
  const personaSoulProviderRef: {
    current: ((sessionId: string) => string | null) | null;
  } = { current: null };
  /**
   * 主动消息的「用户此刻位置」提供者（2026-11-22）。
   *
   * 位置能力（情境快照/协调器/钩子）在下方位置段落才装配，这里用晚绑定容器：
   * 主动开口（light 润色 / full 做事）统一经 SpeechHub.buildSystemPrompt 注入，
   * 场景代码不用各自携带位置。未装配 = 不注入（老行为）。
   */
  const turnLocationBriefRef: {
    current: ((actorId: string) => Promise<string | null>) | null;
  } = { current: null };
  const speechHub = new SpeechHub({
    chat: (actorId) => resolveChatProvider(actorId),
    dataPath: join(getDataDir(), "proactivity"),
    personaPrompt: (sessionId) => personaSoulProviderRef.current?.(sessionId) ?? null,
    styleBrief: createUserStyleBrief({
      readProfile: async (actorId) =>
        (await userProfileAggregatorRef.current?.readProfile(actorId)) ?? "",
    }),
    // 主动消息从后台自动取位置：不依赖用户消息携带，也不要求场景自带 facts。
    locationBrief: (actorId) => turnLocationBriefRef.current?.(actorId) ?? null,
  });
  // 文案单一来源（2026-12-24）：提前段文案由 Agent 决策建钟时一次写全，
  // 旧的「建钟后二次 LLM 润色」已取消（它会让数字写法与主提醒漂移：十二点 vs 12点）。
  // 到点组稿兜底回填：同 SpeechHub light 档，kind 只进材料与审计（禁 per-kind 指令）。
  reminderFireCompose = (input) =>
    speechHub.speak({
      kind: "schedule_reminder_fired",
      sessionId: input.sessionId,
      facts: input.facts,
      fallback: input.fallback,
      tier: "light",
      importance: "high",
    });
  // 画像 v2 统一输出（ProfileRouter）：query/brief 视图 + profile.query 工具取数口。
  // 主对话按需注入（2026-11-12 根修）：意图词表路由与 identity 恒带层已退役，
  // 注入走 T2 字面命中 + T3 语义召回（brain/profile-semantic-recall.ts），Agent
  // 需要更多画像时用 profile.query 自查（Letta 型兜底）。画像聚合器晚绑定回填。
  const profileRouter = new ProfileRouter({
    factStore: {
      getActiveFactsByCategory: (actorId, categories, entity, limit) =>
        structuredFactStore?.getActiveFactsByCategory(actorId, categories, entity, limit) ?? [],
    },
    // T2 字段命中信号：用户原话里出现画像字段名 → 直提召回（精度最高的一级）
    matchFieldsInText: (actorId, text) =>
      structuredFactStore?.matchFieldsInText(actorId, text) ?? [],
    matchFactsInText: (actorId, text) =>
      structuredFactStore?.matchFactsInText(actorId, text) ?? [],
    readProfile: async (actorId) =>
      (await userProfileAggregatorRef.current?.readProfile(actorId)) ?? "",
  });
  setProfileRouter(profileRouter);
  registerProfileQueryTool(toolRegistry);
  const moodInferenceService = new MoodInferenceService({
    chat: (actorId) => resolveChatProvider(actorId),
    persistFilePath: join(getDataDir(), "mood-inferences.jsonl"),
    logger: {
      info: (msg) => app.log.info(msg),
      warn: (msg) => app.log.warn(msg),
      error: (msg) => app.log.error(msg),
    },
  });
  await moodInferenceService.load();
  app.log.info("[MoodInference] 服务已初始化并加载历史数据");

  const notesService = new NotesService(getDataDir());
  await notesService.load().catch((err) => {
    app.log.error({ err }, "NotesService 加载失败");
  });
  const userPersonalizationService = new UserPersonalizationService(
    agentMemorySyncService,
    (actorId) => resolveChatProvider(actorId),
  );
  /**
   * 天气定位被动兜底（2026-10-23）：`WeatherPrefsService` 只有 PUT /weather/prefs
   * 一个写入口、客户端从不调用，于是明日速览/天气一行话/weather_brief 三处恒拿不到
   * 天气（「天气我这儿没真实数据」）。这里补上真实存在的定位源——位置历史
   * （手机后台低频回传落 location.db）。
   * 刻意不做按需 GPS 请求：这三条都是后台定时路径，唤醒手机定位并等 12s 不值当。
   * 超过 24h 的样本按「无位置」处理（宁可不说天气，也不报别的城市的天气）。
   * locationHistoryService 在本函数稍后构造，引用包在闭包内惰性求值。
   */
  const WEATHER_LOCATION_MAX_AGE_MS = 24 * 60 * 60_000;
  const weatherLocationProvider = async (sessionId: string) => {
    const sample = locationHistoryService?.latest(sessionId);
    if (!sample) return null;
    if (Date.now() - Date.parse(sample.recordedAt) > WEATHER_LOCATION_MAX_AGE_MS) return null;
    return {
      latitude: sample.latitude,
      longitude: sample.longitude,
      timezone: sample.timezone ?? undefined,
      label: sample.label ?? undefined,
    };
  };
  // 数据入口（统一上传）：用户自助把课表/DDL/行程塞进来——截图、复制的表格、
  // .ics 文件、一段文字都行，按信息形态选抽取器（见 ingest-extractors 的说明）。
  //   - chat：文本抽取走一次性 LLM（ephemeral，不进对话线程、不污染前缀缓存）
  //   - visionExtract：截图抽取。当前模型不支持 image_url 或未配置时为 null，
  //     此时入口页如实显示"读不了图"，用户可改传 ics / 表格（不该假装能读）
  //   - scheduleTasks：课表条目的真实载体。落成 weekly 周期日程后自动获得
  //     到点提醒 / 今日安排 / schedule-sensor 扫进世界板，不再只躺在台账里
  const ingestService = new IngestService({
    chat: (actorId) => resolveChatProvider(actorId),
    visionExtract: ingestVisionExtract,
    scheduleTasks: scheduleTaskService,
  });
  // DDL 雷达（大学生线三级提醒梯度）：确定性扫描作业类日程 + 用户上传的
  // 截止项，分档后交给既有投递面（明日速览 L2）。只读，不推送。
  const ddlRadarService = new DdlRadarService({
    scheduleTaskService,
    ingestService,
  });

  // ─── Task 15 生活节律：晚间 digest「今日回顾 + 明日预告」（场景A）───
  // 数据源全确定性（journal 当日要点 / 当日账本新增 / 明日日程 / 次日天气预警）；
  // 文案交给 agent（2026-10-13 定调）：需要提前提醒的信息 → LLM 动态产出，
  // system 注入 agent 人格正文（buildPersonaPrompt，与主对话同源，文案
  // 受 agent 人格影响），失败/未启用回退确定性模板；送达链路走
  // WS 推送 EveningDigest 事件（两端离线由统一管道兜底）。
  const personaSoulProvider = (sessionId: string): string | null => {
    try {
      // 名字自我认知（与聊天面同源：记忆同步 KV 的 agent.name）
      let identityLine: string | undefined;
      let selfName: string | undefined;
      try {
        const identityRaw = agentMemorySyncService
          .getSnapshot(sessionId, [AGENT_NAME_KV_KEY])
          .entries[AGENT_NAME_KV_KEY];
        const identity = parseAgentIdentityKv(identityRaw);
        identityLine = identity ? buildIdentityNameLine(identity) : undefined;
        selfName = identity?.displayName;
      } catch {
        /* 名字缺失不阻塞人格正文 */
      }
      // 用户称呼（agent 叫用户的称呼；与聊天面同源，不回退 displayName）
      let userAlias: string | undefined;
      try {
        userAlias =
          structuredFactStore?.getFact(sessionId, "称呼")?.value?.trim() ||
          undefined;
      } catch {
        /* 称呼缺失不阻塞人格正文 */
      }
      return buildPersonaPrompt({ actorId: sessionId, userAlias, identityLine, selfName }) || null;
    } catch {
      return null;
    }
  };
  // 人格正文单点回填：SpeechHub 统一出口、情报成稿与睡前备忘共用同一份【人格】块。
  personaSoulProviderRef.current = personaSoulProvider;
  const eveningDigestService = new EveningDigestService({
    scheduleTaskService,
    weatherService,
    weatherPrefsService,
    // 天气位置偏好从未被客户端写入 → 明日天气兜底取位置历史的最新定位
    locationProvider: weatherLocationProvider,
    // system 块装配单点化：narration 的 system 走 SpeechHub（人格 + 通用纪律），
    // 任务数据段仍由 digest 自己的 user prompt 承担
    soulProvider: (sessionId) =>
      speechHub.buildSystemPrompt({
        sessionId,
        kind: "evening_digest",
        tier: "light",
        maxChars: 150,
        multiline: true,
      }),
    // DDL 三级梯度 L2 档：明天要交的 + 今天已过期的（睡前最该交代的一句）
    ddlRadar: ddlRadarService,
    // 近期重要日子（2026-11-04 从晨报迁来）：7 天窗口，读重要日子服务（KV important_dates，
// 2026-12-24 起由 ImportantDateService 统一写入，不再是孤儿 KV）
    importantDaysStore: importantDateService,
    llmComplete: externalChat?.isEnabled()
      ? async (prompt, opts) => {
          let full = "";
          await externalChat!.streamCompletion(
            `evening-digest-${Date.now()}`,
            { text: prompt },
            (delta: string) => {
              full += delta;
            },
            undefined,
            {
              // soul 走 system（agent 人格），睡前 prompt 走 user（ephemeral 不进历史）
              systemPromptOverride: opts?.systemPrompt,
              ephemeralTurn: true,
              disableThinking: true,
              maxThreadMessages: 0,
            },
          );
          return full;
        }
      : undefined,
  });
  // 轻量健康（PRD §10 需求八）：本模块一个定时器都不开（§1.3），三类时刻全借既有事件——
  // 晚间「明日预览」触发（下面 onDigestTriggered）、用户活跃、对话轮。服务本身要等触点
  // 计划 / 节律引擎 / 统一管道就位（下方主动性装配块）才构造，这里先留晚绑定句柄
  // （同 reminderActionIntentsRef 惯例）：没就绪时这些入口整体跳过，不影响晚报本身。
  const healthServiceRef: { current: HealthService | null } = { current: null };
  const eveningDigestScheduler = new EveningDigestScheduler({
    digestService: eveningDigestService,
    // 推送时刻动态学习（2026-10-16）：经 UserTimingService 多源取就寝时刻
    // → 就寝前 30 分钟（钳位 [20:00, 23:30]）；未学出回退默认 21:00。
    // 发送规则（2026-10-27 用户拍板）：到点那一分钟发一次，过点不补发。
    bedtimeHourOf: (sessionId) => userTiming.bedtimeHour(sessionId),
    onDigestTriggered: (sessionId, digest) => {
      // §10 需求八：这一刻就是当天唯一的健康检查钟——排今天/明天的用药打卡、把没落账
      // 的那句漏服提一次、周日带一句作息周报（三条都只走 submitProposal，落点由触点计划定）
      healthServiceRef.current?.evaluateEveningSlot(sessionId);
      const messageId = `evening-digest-${digest.date}`;
      const frame = JSON.stringify({
        type: ServerEventType.EveningDigest,
        payload: {
          sessionId,
          messageId,
          ts: Date.now(),
          narrationText: digest.narrationText,
          digest,
        },
      });
      // 手机优先；手机离线时 registry 仍会触发完整事件透传，桌面只作在线兜底。
      wsConnectionRegistry.trySendToDeviceClassOrder(sessionId, frame, ["mobile", "desktop"]);
      // 无论走 WS 还是厂商 push，都留结构化轮次，超长透传和换设备历史都能还原卡片。
      getHistoryLanding().land({
        actorId: sessionId,
        messageId,
        text: digest.narrationText,
        source: "write_ahead",
        kind: "evening_digest",
        walExtra: { eveningDigest: digest },
      });
    },
  });

  // ─── 明日预览接生产投递（2026-11-05）────────────────────────────────────
  // 聊天里问「明天什么安排」时，把当日 digest 作为场景数据面注入渲染出口，
  // 由 render/scenes/tomorrow-preview.scene 确定性排版（版式不再靠 prompt）。
  // 取数优先级：今晚已推过的缓存 → 轻量现生成（跳过 LLM 文案，只要数据）。
  // 现生成失败/超时由桥的 2.5s 上限兜住，回复照常走常规链路。
  {
    const inflight = new Map<string, Promise<Record<string, unknown> | undefined>>();
    const failedAt = new Map<string, number>();
    const FAIL_COOLDOWN_MS = 5 * 60_000;
    registerPreviewDigestSource(async (sessionId) => {
      const cached = eveningDigestScheduler.latestPreviewFacts(sessionId);
      if (cached) return cached as unknown as Record<string, unknown>;
      const lastFail = failedAt.get(sessionId);
      if (lastFail && Date.now() - lastFail < FAIL_COOLDOWN_MS) return undefined;
      const running = inflight.get(sessionId);
      if (running) return running;
      // 问答面事实（含行程/截止/重要日子）——不能用 latestDigest 那个推送面，
      // 推送面按 §3.4 只剩天气与闲聊，拿它答题会回「没有日程」
      const job = eveningDigestService
        .generatePreviewFacts(sessionId)
        .then((facts) => {
          eveningDigestScheduler.rememberPreviewFacts(sessionId, facts);
          return facts as unknown as Record<string, unknown>;
        })
        .catch(() => {
          failedAt.set(sessionId, Date.now());
          return undefined;
        })
        .finally(() => inflight.delete(sessionId));
      inflight.set(sessionId, job);
      return job;
    });
  }

  // ─── 旅游接驳提醒（travel-upgrade-plan P2）：行程交通大段（高铁/航班）到点 ───
  // 询问是否预约滴滴（确认后 Agent 走 ride_hailing.quote/book 真实下单）。调度
  // 模式仿晚间 digest：每分钟 tick；WS 在线直推手机端确认卡，不在线走 proactive
  // 管道 must 层兜底（directText 零 LLM，重连即直推——覆盖航班落地恢复网络场景）。
  // 在途行程的提醒只投手机端（2026-10-26）：人在路上，电脑端不响。
  const transferWatchService = new TransferWatchService({
    listPlans: () => travelPlanStore.listPlansWithTransfers(),
    setPickupState: (planId, segmentNo, state) =>
      travelPlanStore.setTransferPickupState(planId, segmentNo, state),
    // 返程出发提醒经 UserTimingService 动态反算最晚出发时刻（提醒不早于起床后 30 分钟）
    getWakeHour: (actorId) => userTiming.wakeHour(actorId),
    onReminder: (payload) => {
      if (!payload.sessionId) {
        app.log.warn({ planId: payload.planId, no: payload.segment.no },
          "[TransferWatch] 行程无 sessionId，跳过接驳提醒推送");
        return;
      }
      const transferMessageId = `transfer-reminder-${payload.planId}-${payload.segment.no}-${payload.phase}`;
      const transferOrder = getHistoryLanding().reserveOrder(payload.sessionId);
      const sent = wsConnectionRegistry.trySendToDeviceClasses(
        payload.sessionId,
        JSON.stringify({
          type: ServerEventType.AgentTransferReminder,
          payload: {
            sessionId: payload.sessionId,
            messageId: transferMessageId,
            ...(typeof transferOrder === "number" ? { order: transferOrder } : {}),
            planId: payload.planId,
            destination: payload.destination,
            segment: payload.segment,
            minutesUntil: payload.minutesUntil,
            message: payload.message,
            phase: payload.phase,
          },
        }),
        ["mobile"],
      );
      if (sent) {
        // 已送达对话流：同步写 WAL（历史回填按同一 messageId 去重），离线/换设备也能翻到。
        try {
          getHistoryLanding().land({
            actorId: payload.sessionId,
            messageId: transferMessageId,
            text: payload.message,
            source: "push_delivered",
            kind: "transfer_reminder",
            threadId: payload.sessionId,
            ...(typeof transferOrder === "number" ? { walExtra: { order: transferOrder } } : {}),
          });
        } catch (err) {
          app.log.warn({ err, planId: payload.planId }, "[TransferWatch] 接驳提醒留底失败（忽略）");
        }
      }
      if (!sent) {
        // 手机端离线：must 层兜底，定向手机（用户重连后 directText 直推原文）
        proactivePipeline.submitProposal({
          proposalId: `p_${Date.now().toString(36)}_transfer`,
          actorId: payload.sessionId,
          kind: "transfer_reminder",
          tier: "must",
          importance: "high",
          dedupKey: `transfer:${payload.planId}:${payload.segment.no}:${payload.phase}`,
          title: "接驳提醒",
          summary: payload.message.slice(0, 200),
          evidence: ["transfer_watch_scheduled", "ws_push_failed"],
          directText: payload.message,
          createdAt: Date.now(),
          source: "time",
          targetDeviceClass: "mobile",
        });
      }
    },
  });
  transferWatchService.start();
  app.log.info("[TransferWatch] 接驳提醒调度器已启动");

  // ─── Task 20 生活节律引擎：观察 → 建模 → 调整 闭环 ───
  // 中枢只拥有节律画像（data/rhythm_profiles/*.json，atomic 落盘）；数据从
  // 既有源拉取（AwarenessCortex 睡眠样本 / LifeSignalHub 桌面与交互信号 /
  // 触达反馈回灌），产出经三个消费方落权：A 重排节律提醒、B 回填
  // receptiveHours（ContactPolicy 直接受益）、C rhythm_insight 关怀信号
  // 走现有主动管线。决策权仍归 ContactPolicy/Fatigue/ProactionCortex。
  // RHYTHM_ENGINE_ENABLED=0 可整体关闭。
  const rhythmEnabled = !["0", "false", "off"].includes(
    (process.env.RHYTHM_ENGINE_ENABLED ?? "").trim().toLowerCase(),
  );
  let rhythmSleepSensor: SleepWindowSensor | null = null;
  let rhythmEngine: LifeRhythmEngine | null = null;
  /** 分级提醒策略的作息画像回退源（rhythm 关闭时为 null，仅剩睡眠样本直读） */
  let rhythmProfileStoreRef: RhythmProfileStore | null = null;
  /** 屏幕状态条件化的信号源（proactivity 内核 signals 日志；内核创建后赋值） */
  let screenSignalSourceRef: (() => Signal[]) | null = null;
  /** 手机 15 分钟桶的只读口（proactivity 内核的 PhoneSignalBucketStore；晚绑定同上） */
  let phoneBucketReaderRef: PhoneBucketReader | null = null;
  if (rhythmEnabled) {
    const rhythmProfileStore = new RhythmProfileStore(join(getDataDir(), "rhythm_profiles"));
    await rhythmProfileStore.load();
    rhythmProfileStoreRef = rhythmProfileStore;
    rhythmEngine = new LifeRhythmEngine({ profileStore: rhythmProfileStore });
    rhythmSleepSensor = new SleepWindowSensor();
    rhythmEngine.registerSensor(rhythmSleepSensor);
    rhythmEngine.registerSensor(new DesktopActivitySensor(lifeSignalHubService));
    rhythmEngine.registerSensor(new InteractionSignalSensor(lifeSignalHubService));
    // 屏幕状态条件化（receptivity）：内核 signals 日志（含 screen_foreground 分类）
    // → 开会/写代码/游戏等强勿扰时段的弱负观察。内核在本函数较后创建，用闭包延迟取。
    rhythmEngine.registerSensor(new ScreenFocusSensor(() => screenSignalSourceRef?.() ?? []));
    // 手机使用桶（PRD §7.3）：夜间 collect 时按 actor 拉那段桶，自己不起轮询、
    // 不新建存储——数据由 ws/connection.ts 的 presence_state 分支写进来。
    // 注册在桌面睡眠窗之后：同一天手机与桌面都给样本时由模型器按来源优先级裁决
    // （phone-usage > sleep-window，见 dimensions/grouping.ts），采集顺序不参与。
    rhythmEngine.registerSensor(
      new PhoneUsageSensor({
        list: (actorId, from, to) => phoneBucketReaderRef?.list(actorId, from, to) ?? [],
      }),
    );
    rhythmEngine.subscribe(createReminderReschedulerConsumer(scheduleTaskService, rhythmEngine));
    rhythmEngine.subscribe(createReceptiveHoursWriterConsumer(userPersonalizationService));
    rhythmEngine.subscribe(createProactiveCandidateSourceConsumer(lifeSignalHubService, rhythmEngine));
    // WS 摘要推送（客户端可展示节律洞察 / 调整说明；离线静默跳过）
    rhythmEngine.subscribe((update) => {
      const adjusted: string[] = [];
      for (const [taskId, slot] of Object.entries(update.profile.reminderSlots)) {
        if (slot.lastAdjustedAt && !slot.pinnedByUser) adjusted.push(taskId);
      }
      const payload: RhythmProfileUpdatedPayload = {
        actorId: update.actorId,
        changedDimensions: update.changedDimensions,
        adjustedReminderTaskIds: adjusted,
        insights: update.insights.map((insight) => ({
          id: insight.id,
          dimension: insight.dimension,
          kind: insight.kind,
          text: insight.text,
          confidence: insight.confidence,
          generatedAt: insight.generatedAt,
        })),
        updatedAt: update.profile.updatedAt,
      };
      wsConnectionRegistry.trySend(
        update.actorId,
        JSON.stringify({ type: ServerEventType.RhythmProfileUpdated, payload }),
      );
    });
    // 触达结果回灌：personalization 的既有 outcome 消费点桥接到引擎（在线 EWMA）
    userPersonalizationService.registerContactOutcomeListener((actorId, params) => {
      const outcome = params.responded ? "accepted" : params.feedback === "negative" ? "dismissed" : "ignored";
      rhythmEngine?.recordContactOutcome(actorId, outcome, params.at);
    });
    const rhythmAnalyzer = new NightlyRhythmAnalyzer({
      engine: rhythmEngine,
      listActorIds: () => {
        const actorIds = new Set<string>();
        for (const id of agentMemorySyncService.listSessionIds()) {
          if (id && id !== "system") actorIds.add(id);
        }
        for (const id of getDailyJournalService()?.listActorIds?.() ?? []) {
          if (id) actorIds.add(id);
        }
        return [...actorIds];
      },
    });
    rhythmAnalyzer.start();
    app.log.info("[RhythmEngine] 生活节律引擎已启动（夜间统计建模 + 三出口落权）");
  }

  const scheduleIntentService = new ScheduleIntentService(externalChat);
  // 购物建议商品库（runtime 内置能力）：仅 HTTP 只读端点在用；数据落 data/recommendation/。
  const recommendationCatalog = createRecommendationCatalog(
    join(getDataDir(), "recommendation"),
  );
  registerLifeTools(toolRegistry, scheduleTaskService, scheduleIntentService);
  // 闹钟服务在装配序列后段（alarm-clock 段）才构造；calendar 工具经此 getter 懒取用，
  // 创建「闹钟类提醒」时同步补建真闹钟（alarm.sync → 手机端本地精确响铃）
  let alarmClockServiceRef: AlarmClockService | null = null;
  // 上传树枝日程主张库（2026-10-22 树状架构 Phase 1）：calendar.batch_create 批量导入
  // 课表/行程表 → 事实主张版本链入库；消费方 AssertionConflictWatcher 在主动性段装配
  const scheduleAssertionStore = new ScheduleAssertionStore({
    persistPath: join(getDataDir(), "proactivity", "schedule-assertions.json"),
  });
  registerCalendarTools(toolRegistry, scheduleTaskService, scheduleIntentService, scheduleConflictService, () => alarmClockServiceRef, scheduleAssertionStore, () => importantDateService);
  // 盯梢任务（2026-10-22 Muse 对齐件）：任务由 HTTP 面板登记（对话创建入口已随工具删除），
  // 创建时一次 LLM 提取关键词，运行期匹配零 LLM；消费方 WatchTaskWatcher
  // 在主动性段装配。Muse 的"任务驱动盯梢"对齐件 + 截止×日历缺口推理。
  const watchTaskStore = new WatchTaskStore({
    persistPath: join(getDataDir(), "proactivity", "watch-tasks.json"),
  });
  // 统一盯梢门面（2026-10-23）：单一入口，topic→watchTaskStore /
  // price→shoppingCompareService 路由；盯梢入口与 shopping.compare.watch
  // 两条工具链保持不变，门面只做统一登记/视图/生命周期。
  const watchBoard = new WatchBoard({
    topic: watchTaskStore,
    price: shoppingCompareService,
    defaultPlatform: "taobao",
  });

  // ========== 终端互连平台 device-bus ==========
  // 统一抽象手机 / 桌面 / 摄像头 / 眼镜等终端，按 deviceId 多设备并存。
  // 与现有 wsConnectionRegistry（单 session 单连接）共存，互不依赖。
  const deviceRegistry = new DeviceRegistry();
  deviceRegistry.registerFactory(createPhoneAdapterFactory());
  deviceRegistry.registerFactory(createTabletAdapterFactory());
  deviceRegistry.registerFactory(createGlassesAdapterFactory());
  deviceRegistry.registerFactory(createCameraAdapterFactory());
  app.log.info(
    `[DeviceBus] 已注册适配器工厂: ${deviceRegistry.getRegisteredKinds().join(", ")}`,
  );

  // 设备配对服务：用户生成配对码 → 设备端提交配对码完成绑定
  const devicePairingService = new DevicePairingService();
  await devicePairingService.load();
  // 设备自绑定鉴权服务（ACCESS_AUTH_REQUIRED=1 时 /api/* 周界强制）：token 仅落
  // sha256 哈希（data/access-tokens.json，原子写），绑定码内存态 10 分钟一次性。
  // 未开启时零行为变更。
  const accessAuthService = new AccessAuthService();
  await accessAuthService.load();
  // 凭据吊销 → 踢掉该设备的旧连接：只删 token 不踢连接，旧 socket 会继续
  // 以旧账号身份读写，直到心跳超时（换号登录/登出后尤其危险）。
  accessAuthService.onDeviceRevoked = (deviceId) => {
    const closed = wsConnectionRegistry.closeByDevice(deviceId);
    if (closed > 0) {
      console.log(`[access-auth] 凭据吊销，已断开设备 ${deviceId} 的 ${closed} 条连接`);
    }
  };
  // 过期超过续期宽限期的记录在启动时清掉：不清理会让 access-tokens.json
  // 无限增长，且 /api/auth/devices 里出现早已作废的幽灵设备。
  const prunedTokens = accessAuthService.cleanupExpiredTokens();
  if (prunedTokens > 0) {
    console.log(`[access-auth] 启动清理过期设备凭据 ${prunedTokens} 条`);
  }
  // 把同一份实例交给限流 hook（限流在 690 行附近先注册，此时还没 new 出来）
  accessAuthServiceForLimit = accessAuthService;
  if (isAccessAuthRequired() && !accessAuthService.hasAnyTokens()) {
    // bootstrap：鉴权已开但一台设备都没绑过 → 控制台打印一枚引导绑定码，
    // 让首台设备免凭证完成绑定（此后 /api/auth/pairing-code 须持有效 token）。
    const bootstrapUserId = process.env.ACCESS_BOOTSTRAP_USER_ID?.trim() || "owner";
    const bootstrapCode = accessAuthService.issueBindingCode(bootstrapUserId);
    console.log(
      `[access-auth] 引导模式：尚无绑定设备。首台设备绑定码 ${bootstrapCode}` +
        `（userId=${bootstrapUserId}，10 分钟有效，一次性）。` +
        `新设备提交 POST /api/auth/bind {"code":"${bootstrapCode}","deviceId":"..."} 完成绑定。`,
    );
  }
  // 设备上下线广播：订阅 DeviceRegistry，推送给 ownerUserId 的 WS session
  deviceRegistry.subscribe((event) => {
    // 在场足迹：设备上线（电脑/手机/平板接入）= 用户在场，作息的被动观察源之一。
    // 与「工具调用 / 对话」同源打分；ownerUserId 与 actorId 不一致时只是多一份
    // 独立档案，不会污染主档案。
    const footprintOwner =
      event.kind === "online" ? event.descriptor.ownerUserId : event.ownerUserId;
    if (footprintOwner && footprintOwner !== "system") {
      getPresenceFootprintStore()?.record(footprintOwner);
    }
    let ownerUserId: string | undefined;
    let payload: { type: string; payload: Record<string, unknown> } | undefined;
    if (event.kind === "online") {
      ownerUserId = event.descriptor.ownerUserId;
      payload = {
        type: ServerEventType.DeviceOnline,
        payload: {
          deviceId: event.descriptor.deviceId,
          kind: event.descriptor.kind,
          name: event.descriptor.name,
          ownerUserId: event.descriptor.ownerUserId,
          capabilities: event.descriptor.capabilities,
          status: event.descriptor.status,
        },
      };
    } else if (event.kind === "offline") {
      ownerUserId = event.ownerUserId;
      payload = {
        type: ServerEventType.DeviceOffline,
        payload: {
          deviceId: event.deviceId,
          ownerUserId: event.ownerUserId,
          reason: event.reason,
        },
      };
    } else if (event.kind === "status_changed") {
      ownerUserId = event.ownerUserId;
      payload = {
        type: ServerEventType.DeviceListChanged,
        payload: {
          deviceId: event.deviceId,
          ownerUserId: event.ownerUserId,
          status: event.status,
        },
      };
    } else if (event.kind === "capability_changed") {
      ownerUserId = event.ownerUserId;
      payload = {
        type: ServerEventType.DeviceListChanged,
        payload: {
          deviceId: event.deviceId,
          ownerUserId: event.ownerUserId,
          capabilities: event.capabilities,
        },
      };
    }
    if (ownerUserId && payload) {
      wsConnectionRegistry.trySend(ownerUserId, JSON.stringify(payload));
    }
  });

  // 复合工具层：把同链路的细分执行器收进 action 分流（模型只见复合入口）。
  registerCompositeTools(toolRegistry);
  // 专家入口工具（2026-12-23 全量收编）：code/picture/memory/plan/local_service 等
  // 新建复合槽的执行器（按 manifest.actionTools 路由到私有工具）。
  registerExpertEntryTools(toolRegistry);
  // P0-3 动态技能固定槽（2026-12-23）：用户自建/进化技能不再直接进主 Agent 工具面
  // （防延迟目录桥回流），统一经常驻 memory 槽的 skill_run 动作执行：按 name 找到已启用技能并
  // 转发到其注册工具（args 为技能参数对象）。
  toolRegistry.register("skill.run", async (input, context) => {
    const skillName = typeof input.name === "string" ? input.name.trim() : "";
    if (!skillName) return { ok: false, error: "skill.run 缺少必填参数 name（技能名来自 skill_list/skill_view）" };
    const enabled = skillManager.list(true);
    if (!enabled.some((s) => s.name === skillName)) {
      return { ok: false, error: `未找到已启用的技能「${skillName}」；先调 memory(action=skill_list) 查看可用技能名` };
    }
    const rawArgs = input.args;
    const skillArgs =
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Record<string, unknown>)
        : {};
    const out = await toolRegistry.execute(skillName, skillArgs, context);
    if (out.ok !== false) return out.result;
    const payload =
      out.result && typeof out.result === "object" && !Array.isArray(out.result)
        ? (out.result as Record<string, unknown>)
        : { error: String(out.result ?? "技能执行失败") };
    return { ...payload, ok: false };
  });
  const promptContextBuilder = new PromptContextBuilder({
    agentMemorySyncService,
    skillManager,
    virtualPhoneService,
    scheduleTaskService,
    shortTermMemoryGateway,
  });
  // 任务完成系统推送：proactivePushService 在装配下段才创建，先晚绑定空实现，
  // 待推送服务就绪后替换 fn（任务触发推送时必然已装配完毕）。
  const taskCompletionPushRef: { fn: TaskCompletionPushPort } = { fn: () => {} };
  const agentCore = createAgentCore({
    toolRegistry,
    externalChat,
    computeQuotaService,
    agentMemorySyncService,
    userPersonalizationService,
    skillManager,
    narrativeMemory,
    virtualPhoneService,
    scheduleTaskService,
    shortTermMemoryGateway,
    lifeSignalHubService,
  });
  agentCore.setPhoneBridgeCoordinator(phoneBridgeCoordinator);
  agentCore.setLifeSignalHubService(lifeSignalHubService);
  agentCore.setWsRegistry(wsConnectionRegistry);
  agentCore.setActorModelBindings(actorModelBindings);
  agentCore.setTaskCompletionPush((input) => taskCompletionPushRef.fn(input));

  // task.dispatch launch 晚绑定（2026-09-05 前后台架构）：派发端接到 agentCore
  taskDispatchLauncherRef.fn = (input) =>
    agentCore.dispatchBackgroundTask(input.actorId, input);

  // Runtime 统一入口：进程无关契约。同进程模式直接包裹 AgentCore；
  // 拆进程后此处的实现可替换为 WsRuntimeClient（RUNTIME_MODE=remote）。
  const runtime: RuntimeFacade = new DirectRuntimeAdapter(agentCore);

  // 用户→Agent 通话接通后：走 AgentCore 主对话管线生成回应（转 TTS 随 connected 下发）
  virtualPhoneService.setUserCallAgentHandler(async ({ fromUserId, toActorId, userMessage }) => {
    const prompt = [
      "【系统通知 · 用户来电】",
      "用户通过虚拟电话呼叫你，通话已接通。",
      userMessage
        ? `用户在拨通时留言：${userMessage}`
        : "用户拨通时没有留言，请简短问候并询问有什么可以帮忙。",
      "",
      "请用简短中文口语直接回应（将转为语音播报给用户），不要输出 Markdown、列表或表情符号。",
    ].join("\n");
    const reply = await runtime.handleUserMessage(toActorId, prompt, {
      chatUserMessageId: `phone-user-call:${fromUserId}:${Date.now()}`,
      preferFullPipeline: true,
    });
    await runtime.runToolIfNeeded(toActorId, reply, {
      chatUserMessageId: `phone-user-call-tool:${fromUserId}:${Date.now()}`,
    });
    return { replyText: reply.text.trim() };
  });

  // 通话中用户打字回复（phone.call_reply）已删除：通话对话由 duplex realtime
  // 语音引擎接管（virtualPhoneService.setRealtimeVoiceEnabled，见下方 VoiceDuplex 装配处）。

  scheduleTaskService.setAgentTaskHandler(async (task) => {
    const prompt = task.agentTask?.prompt?.trim();
    if (!prompt) {
      throw new Error("Agent 自动化任务缺少 prompt");
    }
    // 无人值守任务默认沙箱权限（收紧）：定时 agent_task 没有用户在场确认，
    // 默认 full 等于给了一个可自主执行任意工具（含金额/外发类）的常驻后门。
    // 显式声明 accessMode 的任务不受影响；确需旧行为可设
    // SCHEDULE_AGENT_TASK_DEFAULT_ACCESS_MODE=full。
    const accessMode =
      task.agentTask?.accessMode ??
      (process.env.SCHEDULE_AGENT_TASK_DEFAULT_ACCESS_MODE === "full" ? "full" : "sandbox");
    wsConnectionRegistry.trySend(
      task.sessionId,
      JSON.stringify({
        type: ServerEventType.ScheduleAgentTaskFired,
        payload: {
          taskId: task.taskId,
          title: task.title,
          status: "started",
          prompt,
        },
      }),
    );
    embodimentThinking(
      task.sessionId,
      (json) => wsConnectionRegistry.trySend(task.sessionId, json),
      task.title || "自动化任务执行中",
      { phase: "agent_task", source: "schedule.agent_task_fired" },
    );
    // 定时任务结果同样是 LLM 产物：回复末尾的 NEXT_UP 协议块不能在流式/定稿
    // 通道漏给用户（此前这条路径是裸 delta + 裸 reply.text）。
    // 2026-11-05 文字打字机退役（模型仍流式生成）：定时任务结果只由一次 ChatAssistantDone 下发。
    // ScheduleAgentTaskFired 是状态事件（客户端形象层消费），不负责把正文落进聊天流，
    // 所以这里必须补一条终态，否则删掉 chunk 后在线用户看不到任务回复。
    const reply = await runtime.handleUserMessage(task.sessionId, prompt, {
      chatUserMessageId: `schedule:${task.taskId}:${Date.now()}`,
      agentAccessMode: accessMode,
    });
    const displayText = extractNextUpSuggestions(reply.text ?? "").text;
    const toolRun = await runtime.runToolIfNeeded(task.sessionId, reply, {
      chatUserMessageId: `schedule:${task.taskId}:tool`,
      agentAccessMode: accessMode,
    });
    const result = {
      type: "agent_task",
      ok: toolRun.ok,
      title: task.title,
      prompt,
      text: displayText,
      toolName: reply.toolName,
      toolResult: toolRun.result,
    };
    // 完成事件离线投递失败即丢弃这一路（2026-11-24 用户拍板：重连不补投旧内容）。
    // 结果正文已随 ScheduleAgentTaskFired / appendTaskRecord 落盘，重开 App 拉历史可见。
    const completionDelivered = wsConnectionRegistry.trySend(
      task.sessionId,
      JSON.stringify({
        type: ServerEventType.ScheduleAgentTaskFired,
        payload: {
          taskId: task.taskId,
          title: task.title,
          status: toolRun.ok ? "completed" : "failed",
          result,
        },
      }),
    );
    // 一次性终态：正文全文随 done 落进聊天流（替代原逐字 chunk）。
    if (displayText.trim()) {
      wsConnectionRegistry.trySend(
        task.sessionId,
        JSON.stringify({
          type: ServerEventType.ChatAssistantDone,
          payload: {
            sessionId: task.sessionId,
            messageId: `schedule:${task.taskId}:a`,
            finalText: getToolResultProcessor().processAssistantText(displayText, {
              userText: prompt,
            }),
            source: "schedule.agent_task",
          },
        }),
      );
    }
    // 任务跑完→系统推送（2026-11-24 用户拍板）：在线已有终态事件不重复弹；
    // 离线推一次标题+摘要，失败即丢。结果正文已落盘，重开 App 拉历史可见。
    taskCompletionPushRef.fn({
      actorId: task.sessionId,
      text: displayText,
      ok: toolRun.ok,
      onlineDelivered: completionDelivered,
    });
    return result;
  });

  const proactiveOutbound = new ProactiveOutboundMessageService(async (userId, payload) => {
    const proactivePayload =
      payload && typeof payload.payload === "object" && payload.payload
        ? (payload.payload as Record<string, unknown>)
        : null;
    const title = String(proactivePayload?.title ?? "Agent 主动联系");
    const text = String(proactivePayload?.text ?? "");
    const channel = String(proactivePayload?.channel ?? "websocket");

    if (channel === "phone_call") {
      const result = await virtualPhoneService.callUserWithRinging({
        fromActorId: userId,
        toUserId: userId,
        transcript: `${title}。${text}`,
        ringStyle: "reminder",
      });
      if (result.ok && result.pushed) return true;
    }

    if (channel === "voice") {
      // 委托给 VoiceCapabilityService 统一推送主动语音（合成 + WS 一站式）
      return voiceCapabilityService.pushProactiveVoice(userId, title, text);
    }

    return wsConnectionRegistry.trySend(userId, JSON.stringify(payload));
    // 第三参数 null = 无关系记忆写入（原构造即未传）；第四参数：统一管道提交入口（收敛改造）
    // ——send() 组装提案转投 ProactivePipeline，自动获得去重/仲裁/离线挂起（重连直推）/
    // outcome 反馈；proactivePipeline 在下方装配段创建，箭头函数惰性求值（无 TDZ 问题）。
  }, null, (p) => proactivePipeline.submitProposal(p));

  // ─── Brain Center 开关 ───
  // BRAIN_CENTER_ENABLED 未设置或非 "0"/"false"/"off" → 默认启用 brain
  // （旧 ProactiveAgentCenter / ProactiveLifeRuntimeService 已删，2026-12-01 出口统一：
  //   主动开口唯一出口 = ProactivePipeline，brain 关闭时没有备胎）
  const brainEnabled = !["0", "false", "off"].includes(
    (process.env.BRAIN_CENTER_ENABLED ?? "").trim().toLowerCase(),
  );
  const brainNeuroEnabled = !["0", "false", "off"].includes(
    (process.env.BRAIN_NEURO_ENABLED ?? "").trim().toLowerCase(),
  );

  // ─── Brain Center 装配 ───
  // 启用 brain 时：实例化四皮层、注册子系统、注入 prompt builder、启动。
  let brainCenter: BrainCenter | null = null;
  // synapseBus 在 brainNeuroEnabled 块内创建；此处预先声明，
  // 供 brainEnabled 块内的主动决策闭环在 neuro 未启用时降级为 null。
  let synapseBus: SynapseBus | null = null;
  // proactionCortex / memoryCortex 外层声明：端到端认知装配需要同时访问两者
  // （proactionCortex 在 brainEnabled 块创建，memoryCortex 在 brainNeuroEnabled 块创建）
  let proactionCortex: ProactionCortex | null = null;
  let memoryCortex: MemoryCortex | null = null;
  // awarenessCortex 外层声明：brainNeuroEnabled 块内 BrainStem/Cerebellum 需注入 observe()
  let awarenessCortex: AwarenessCortex | null = null;
  // capabilityCortex / limbicCortex 外层声明：Step 7 DecisionHub 装配块需访问两者
  // （capabilityCortex 在 brainEnabled 块创建，limbicCortex 在 brainNeuroEnabled 块创建，
  //  DecisionHub 装配块在两者之外，故需提升至外层作用域）
  let capabilityCortex: CapabilityCortex | null = null;
  let limbicCortex: LimbicCortex | null = null;
  // 顺嘴搭车队列（2026-10-01 P1）：low 级主动意图挂起等下一轮对话织入回复末尾。
  // 共享单例——主动外发执行器（挂起点）与 ProactivityHub（挂起点+取货口）用同一队列。
  const turnAsideQueue = new TurnAsideQueue();
  if (brainEnabled) {
    brainCenter = new BrainCenter();
    brainCenter.registerRuntimeKernel(getRuntimeKernel());

    // RuntimeKernel minimal 模式下，会话首条 system 由 thread-store 注入一次：
    // - thread-store 在创建/恢复会话时调用 sessionSystemProvider() 取 system 文本写入 msgs[0]
    // - provider 检测到 suppressRuntimeSuffixes + overrideSys 时跳过覆盖 msgs[0]（首轮注入一次）
    // - 靠前缀缓存命中降低每轮字节重发开销（content 不变时命中 cache-read）
    // 注：此处使用 singleton kernel；若需 per-actor 个性化 sessionSys，需在 provider 层透传 actorId（独立大改）
    getChatThreadStore().setSessionSystemProvider(() => getRuntimeKernel().buildSessionSystem() ?? null);
    capabilityCortex = new CapabilityCortex();
    awarenessCortex = new AwarenessCortex();
    // 睡眠样本落盘（2026-10-01 rhythm 断供根修）：重启不丢积累，3 晚即可
    // 凑齐 SLEEP_WINDOW_MIN_SAMPLES 让节律引擎有真实作息数据
    awarenessCortex.setPersistPath(join(getDataDir(), "proactivity"));
    proactionCortex = new ProactionCortex();
    // CapabilityCortex：注入回 prompt builder（让能力域出现在 prompt 中）

    // AwarenessCortex：注册生命信号子系统
    awarenessCortex.registerLifeSignalHub(lifeSignalHubService);
    // 注：MoodInferenceService 已不再注册（2026-11-01 提速，情绪交给主模型看上下文）。
    awarenessCortex.registerAnticipation(anticipationEngineService);
    // Stage 3 Task 4：注入 schedule-task-service，用于 meeting 状态识别
    awarenessCortex.registerScheduleTask(scheduleTaskService);
    // 分级提醒策略的作息画像：优先用户自述/设定（冷启动立即可用），再回退
    // AwarenessCortex 实时睡眠样本（10 分钟一拍）、节律画像消化态；样本 <3 条
    // 返回 null，策略层走默认时刻（宁缺勿错）。
    // 取值顺序：显式设定 > 睡眠样本(≥3) > 对话自述 > 节律画像维度。
    scheduleTaskService.setReminderHabitProvider((sessionId) => {
      const routine = getScheduleHabitStore()?.get(sessionId) ?? null;
      if (routine?.source === "explicit") {
        return {
          sleepStartHour: routine.sleepStartHour,
          wakeHour: routine.wakeHour,
          sampleCount: 1,
          source: "explicit",
        };
      }
      // 被动观察（首选）：在场足迹——agent 记录用户何时在线，连续几晚即框出作息。
      // 用户「做」什么比「说」什么更硬，且不像睡眠样本那样要求判出 sleeping 状态。
      const observed = getPresenceFootprintStore()?.deriveSleepWindow(sessionId, {
        lookbackDays: 14,
      });
      if (observed && observed.sleepStartHour != null) {
        return {
          sleepStartHour: observed.sleepStartHour,
          wakeHour: observed.wakeHour,
          sampleCount: observed.nightCount,
          source: "observed",
        };
      }
      const direct = habitHintsFromSleepSamples(
        awarenessCortex?.getRecentSleepWindowSamples(sessionId, 14) ?? [],
      );
      if (direct) return direct;
      if (routine) {
        return {
          sleepStartHour: routine.sleepStartHour,
          wakeHour: routine.wakeHour,
          sampleCount: 1,
          source: "chat",
        };
      }
      const sleep = rhythmProfileStoreRef?.get(sessionId)?.dimensions.sleep;
      if (sleep && sleep.sampleCount >= 3 && sleep.windowStartHour != null) {
        return {
          sleepStartHour: sleep.windowStartHour,
          wakeHour: sleep.windowEndHour,
          sampleCount: sleep.sampleCount,
        };
      }
      return null;
    });
    // Task 20：节律引擎睡眠传感器接 AwarenessCortex 逐日睡眠样本
    // （brain 关闭时传感器无数据源，静默空转，其余维度不受影响）
    rhythmSleepSensor?.bindSource(awarenessCortex);

    // ProactionCortex：注册 contact policy + awareness（legacy 主动服务已删，2026-12-01）
    const proactiveContactPolicyService = new ProactiveContactPolicyService();
    proactionCortex.registerContactPolicy(proactiveContactPolicyService);
    // B3: 注入 AwarenessCortex，让 disturb 评分感知用户活动状态（busy/sleeping/just_off_work）
    proactionCortex.registerAwareness(awarenessCortex);
    // Stage 3 Task 4：反向注入 ProactionCortex，让 AwarenessCortex 查询 recentDecisions
    // 识别 in_focus 状态（持续 busy > 25min 且无 speak 打断）
    awarenessCortex.registerProaction(proactionCortex);
    // 语义觉察推断器：让 observeWithMental 能产出 UserMentalState（纯规则、零 token）。
    // 供对话内主动钩子(AgentCore.maybeTriggerConversationProactive)在需要主动开口时
    // 按需感知用户当下意图，避免常驻注入浪费 token。
    awarenessCortex.registerSemanticInferrer(new SemanticAwarenessInferrerImpl());
    // 端到端认知装配（registerMemory + registerEndToEndMaker + registerCognitiveEngine）
    // 已移到 memoryCortex 声明之后（见 brainNeuroEnabled 块内），避免作用域问题
    // （legacy 主动服务与 BRAIN_PROACTION_LEGACY 已删，2026-12-01 出口统一）

    // 注册皮层到 BrainCenter
    brainCenter.registerCapability(capabilityCortex);
    brainCenter.registerAwareness(awarenessCortex);
    brainCenter.registerProaction(proactionCortex);

    // 注：BrainCenter.start() / registerBrainTools / setBrainChatTools
    // 已移至 5 个神经解剖分区装配完成之后调用，确保 9 分区均注册后再启动。

    // ─── 主动决策闭环：LifeSignalHub → BrainCenter.decide → 投递 ───
    // 通用路径：任何 LifeSignal 都直接转为 BrainSignalInput，喂给 ProactionCortex
    // 的 value/disturbance 双轨评分。不依赖 AwarenessCortex 的活动类型枚举，
    // 也不需要为新场景扩建关键词——信号自身的 importance/source/kind/metrics
    // 已足够驱动通用决策。AwarenessCortex 的活动推断仅用于 observe() 查询
    // 和（未来）打扰评分上下文，不再是主动决策的瓶颈入口。
    lifeSignalHubService.subscribe((signal) => {
      if (!brainCenter) return;
      // const 本地引用：let brainCenter 在 .then 闭包内会被还原为可空，
      // 用 const bc 锁定窄化，使 scheduleProactive 可直接调用。
      const bc = brainCenter;
      const brainSignal: BrainSignalInput = {
        actorId: signal.actorId,
        kind: signal.kind,
        title: signal.title,
        summary: signal.summary,
        importance: signal.importance,
        metadata: {
          source: signal.source,
          tags: signal.tags,
          metrics: signal.metrics,
          occurredAt: signal.occurredAt,
          description: signal.description,
        },
      };
      // 异步触发决策，不阻塞信号分发
      void bc.decide(brainSignal).then((decision) => {
        if (decision.outcome !== "speak") return;
        // 交小脑调度时机：busy/sleeping → defer 待复查；抑制窗口内 → defer 不抢话；
        // 否则犹豫 0.8-2.5s 后执行（执行前再查抑制窗口，犹豫期被打断则取消）。
        // 小脑未注册时（neuro 关闭）BrainCenter.scheduleProactive 直接 fire。
        void bc
          .scheduleProactive(decision, brainSignal, () =>
            executeProactiveOutreach(decision, brainSignal),
          )
          .catch((err) => {
            console.log(`[BrainCenter] 主动决策执行失败: ${err}`);
          });
      }).catch((err) => {
        console.log(`[BrainCenter] decide 调用失败: ${err}`);
      });
    });

    // ─── 主动决策执行器：已移交 proactivity 模块（proactive-outreach-executor.ts）───
    // bootstrap 只做接线：BrainCenter 决策 speak 后，由执行器完成「主动做事 + 话术生成 + 投递」。
    // brainCenter 以 getter 传入：装配段才赋值，执行时才取值。
    // speakDirect 走 proactivePipelineRef 晚绑定（管道在下方装配段创建，箭头函数惰性求值无 TDZ）。
    const executeProactiveOutreach = createProactiveOutreachExecutor({
      externalChat: (actorId) => resolveChatProvider(actorId),
      toolRegistry,
      brainCenter: () => brainCenter,
      speakDirect: (p) =>
        proactivePipelineRef.current?.speakDirect(p) ?? { delivered: false, pushed: false },
      // 顺嘴搭车：low 级主动消息挂起等下一轮对话织入（与 hub 共享同一队列实例）
      turnAsideQueue,
      // 死信闸：全设备离线时放弃话术生成（省 LLM 调用，不产生假台账）
      isActorOnline: (actorId) => proactivityPresence.isOnline(actorId),
      // 统一开口出口：full 档 system 块装配（人格正文/纪律/画像）与用量记账
      speech: speechHub,
    });

  }

  // ========== Webhook 事件驱动 ==========
  // 1) 先建 hookBus（全局唯一事件总线）
  // 2) WebhookService 启动时自动订阅 hookBus，业务代码只需 emit hook
  // 3) 其它服务也通过 hookBus 发事件，无需再 bind WebhookService
  const hookBus = new HookBus();
  setHookBus(hookBus); // 替换单例，便于无 DI 上下文的代码也能 emit

  // ── Feature Catalog：首次构建（覆盖至此已注册的工具/技能）并注入消费方 ──
  featureCatalog.build();
  // CATALOG_WRITE_DOCS=1 时把能力地图落盘到仓库 docs/（自动生成，勿手改）
  if (process.env.CATALOG_WRITE_DOCS === "1") {
    try {
      const { writeFile, mkdir } = await import("node:fs/promises");
      const docsDir = join(process.cwd(), "..", "docs");
      await mkdir(docsDir, { recursive: true });
      await writeFile(join(docsDir, "CAPABILITY_MAP.md"), featureCatalog.toMarkdown(), "utf8");
      app.log.info("[FeatureCatalog] 能力地图已写入 docs/CAPABILITY_MAP.md");
    } catch (err) {
      app.log.warn(`[FeatureCatalog] 能力地图写盘失败（忽略）: ${err}`);
    }
  }

  const webhookService = new WebhookService(hookBus);
  webhookService.start();

  // 把 hookBus 注入到业务服务。
  // 业务服务 emit 的事件会被 hookBus 路由到所有订阅者，
  // 其中 WebhookService 已经自动订阅，会推送到外部端点。
  marketSignalService.bindHookBus(hookBus);
  lifeSignalHubService.bindHookBus(hookBus);

  // ── 习惯学习 → 自动执行闭环 ──
  // 观察源：①工具执行事件（下方 notifier 全量喂入）②位置历史（惰性闭包，
  // locationHistoryService 在本函数稍后构造，tick 触发时必已就绪）。
  // 执行出口：toolExecutor 走 toolRegistry（保留可用性/沙箱/两阶段等全部门禁）。
  const habitLoopService = new HabitLoopService({
    outbound: proactiveOutbound,
    storeFile: join(getDataDir(), "habit-loop", "rules.json"),
    observationsFile: join(getDataDir(), "habit-loop", "observations.json"),
    toolExecutor: async (tool, input, actorId, mode) => {
      // 分类层护栏：自动执行路径禁止 spend（花钱）/outbound（外发第三方）工具；
      // 用户已确认（confirmed）路径不拦（金融类仍有 AgentTaskSafety/两阶段确认兜底）
      if (mode === "auto") {
        const cls = classifyFeatureByName(tool);
        if (cls.risk === "spend" || cls.risk === "outbound") {
          return {
            ok: false,
            result: {
              error: `习惯自动执行已拦截：${tool} 属于 ${cls.risk === "spend" ? "花钱" : "外发第三方"}类工具，自动模式不允许。请改用每次确认模式，或换用低风险动作`,
            },
          };
        }
      }
      try {
        return await toolRegistry.execute(tool, input, {
          sessionId: `habit-loop-${actorId}`,
          userId: actorId,
        });
      } catch (err) {
        return { ok: false, result: { error: err instanceof Error ? err.message : String(err) } };
      }
    },
    locationLister: async (actorId, sinceMs) => {
      if (!locationHistoryService) return [];
      const samples = locationHistoryService.query(actorId, new Date(sinceMs));
      return samples.map((s) => ({
        at: Date.parse(s.recordedAt) || 0,
        latitude: s.latitude,
        longitude: s.longitude,
        label: s.label ?? undefined,
      }));
    },
  });
  // 用户节奏因子（2026-10-23 个性化闭环）：出门准备分钟按人给——explicit 自述
  // 单条生效；observed 需 ≥2 次实测（宁缺勿错）。学习回写见 UserRhythmStore。
  const userRhythmStore = new UserRhythmStore({
    persistPath: join(getDataDir(), "schedule", "user-rhythm.json"),
  });
  userRhythmRef.current = userRhythmStore;
  scheduleTaskService.setReminderRhythmProvider((sessionId) => {
    const storeHints = userRhythmStore.hintsFor(sessionId);
    if (storeHints.departurePrepMin != null) return storeHints; // 实测/自述档案优先
    // 画像事实库 rhythm 类（统一抽取自述桥接落库）→ 节奏因子（observed 级）
    try {
      const rows = profileRouter.query(sessionId, ["rhythm"]);
      const prepRow = rows.find((r) => /出门准备|收拾/.test(r.field));
      if (prepRow) {
        const min = parsePrepMinutesFromFact(prepRow.field, prepRow.value);
        if (min != null) return { departurePrepMin: min, source: "observed" as const };
      }
    } catch {
      /* rhythm 查询失败回退 null（策略走默认） */
    }
    return storeHints;
  });
  habitLoopService.start();
  // habit-loop 技能已删除（2026-12-14）；HabitLoopService 保留服务后台建议流。
  // 「为你推荐」按用户个性化：注入工具执行观察（只读快照，服务端按 actorId 过滤）
  // 与画像行为信号（按用户加权轮换）。无身份调用完全不个性化。
  configureChatSuggestionUsageSource(() => habitLoopService.getToolUsageObservations());
  configureChatSuggestionProfileSource((actorId) => {
    const b = userPersonalizationService.getBehaviorSignals(actorId);
    return {
      shoppingInterest: b.shoppingInterest,
      planningInterest: b.planningInterest,
      companionNeed: b.companionNeed,
      privacyConcern: b.privacyConcern,
    };
  });

  // ── 图片能力套件 skill 化（图库按 actor 分区，见上方 PictureKitRegistry）──
  // picture.gallery 与 capability-module 工具同名接管执行；
  // 注册后经工具目录导出以 resource_type="skill" 同步进 tool-router skill 库。
  registerPictureBuiltinSkills((skill) => skillManager.register(skill), { pictureKits });

  // ── 到站管家（接站 / 接机 / 到站打车）──
  // 状态 provider 链：航旅纵横（航班实时）→ 聚合数据（车次时刻表）→
  // 票面兜底；缺 key 自动降级，实时性由设备定位兜底。
  const arrivalMonitorService = new ArrivalMonitorService({
    outbound: proactiveOutbound,
    providers: [new VariflightFlightProvider(), new JuheTrainProvider(), new ManualScheduleProvider()],
    emailSms: emailSmsService,
    platformGateway: messagePlatformGateway,
    // 定位兜底：无实时动态 API 时按设备最新定位判定「已到站」。
    // locationHistoryService 在本函数稍后构造，引用必须整体包在闭包内惰性求值。
    getLocation: (actorId) => {
      if (!locationHistoryService) return null;
      const sample = locationHistoryService.latest(actorId);
      return sample
        ? { latitude: sample.latitude, longitude: sample.longitude, label: sample.label ?? undefined }
        : null;
    },
  });
  arrivalMonitorService.start();
  // 到站管家技能（版本闸：开源版剔除；监控服务生命周期保持启停对称）
  if (!isOssEdition()) {
    registerArrivalConciergeBuiltinSkills((skill) => skillManager.register(skill), {
      arrivalMonitor: arrivalMonitorService,
      bookingService,
    });
  }

  // ── 旅行票务预订闭环（travel 域结算/出票技能；版本闸：开源版剔除）──
  const travelTicketProvider =
    (bookingService.providersForDomain("travel")[0] as TravelTicketProvider | undefined) ?? null;
  if (!isOssEdition()) {
    if (travelTicketProvider) {
      registerBookingTravelBuiltinSkills((skill) => skillManager.register(skill), {
        alipayBotService,
        bookingOrderStore,
        travelTicketProvider,
        audit: auditService,
      });
    } else {
      app.log.warn("[BookingTravel] travel 域 provider 未注册，跳过结算技能装配");
    }
  }

  // ── 全双工实时语音（WS /ws/voice-duplex）──
  // 引擎装配：云端 MiniMax 只是「实时语音引擎端口」的一个实现。接入本地引擎或
  // 换其它云端时，只需往 realtimeEngines 里加一个 RealtimeVoiceEngine 实现；
  // 会话层、协议层、客户端均不动。识别（ASR）由 realtime 引擎在云端自带。
  const minimaxRealtimeService = new MiniMaxRealtimeService();
  const minimaxEngine = new MiniMaxRealtimeEngine(minimaxRealtimeService);
  // 电话通话同步切 realtime：开启后通话对话由 duplex 引擎按 callId 上下文接管，
  // phone.call_reply 打字回复与接通首问 LLM 链路停用。
  virtualPhoneService.setRealtimeVoiceEnabled(minimaxEngine.isEnabled());
  const voiceDuplexService = new VoiceDuplexService({
    realtimeEngines: [minimaxEngine],
    // 通话上下文注入：session.start 带 sessionId=callId 时，把通话场景并进 realtime 人设
    callVoiceContext: (callId) => virtualPhoneService.getCallVoiceContext(callId),
    systemPrompt: process.env.VOICE_DUPLEX_SYSTEM_PROMPT?.trim() || undefined,
    maxSessions: 16,
  });
  registerVoiceDuplexWsRoute(app, voiceDuplexService, { accessAuthService });
  app.log.info(
    minimaxEngine.isEnabled()
      ? `[VoiceDuplex] 全双工语音已启用（/ws/voice-duplex，引擎=${minimaxEngine.descriptor.name}）`
      : "[VoiceDuplex] 未装配可用实时语音引擎，/ws/voice-duplex 会话将被拒绝（需 MINIMAX_API_KEY）",
  );

  // ── Task 16 消费管家：工具执行成功事件（tool.executed）发布 ──
  // 工具执行统一出口（ToolRegistry.execute 成功路径）→ 通知器 → 仅消费类
  // 工具（支付/钱包/跑腿/下单）成功后 emit（副作用工具仅成功时发布；
  // 摘要化 payload：长字符串截断防二维码 dataURL 撑爆事件历史）。
  toolRegistry.setToolExecutedNotifier((info) => {
    // 习惯闭环观察源：全量工具执行（消费过滤只影响 hookBus 发布）
    habitLoopService.recordToolEvent(info.actorId, info.tool);
    if (!isConsumptionTool(info.tool)) return;
    hookBus.emit(
      "tool.executed",
      {
        toolName: info.tool,
        args: summarizeToolPayload(info.input),
        result: summarizeToolPayload(info.result),
        actorId: info.actorId,
        timestamp: info.timestamp,
      },
      { actorId: info.actorId, source: "tool-registry" },
    );
  });

  app.log.info(`[AgentRuntime] ${formatAgentRuntimeConfigSummary(getAgentRuntimeConfig())}`);

  // 按需位置协调器：Agent 需要位置（位置类工具）时向客户端请求实时 GPS。
  const locationCoordinator = new LocationCoordinator();
  agentCore.setLocationCoordinator(locationCoordinator);

  // 分级提醒策略的实时路程因子（2026-10-05）：出发预留不再按 venue 静态表，
  // 用「用户当前位置 × 任务地点」的驾车实时路程。位置取用顺序：最近已知定位
  // （2 小时内新鲜）→ 按需向客户端请求实时 GPS（8s 等待，复用协调器新鲜缓存）
  // → 都没有则回退静态表（行为不劣于现状）。整体 6s 预算，策略计算不拖死建任务。
  scheduleTaskService.setRouteEstimator(async (input) => {
    if (!input.location?.trim()) return null;
    let origin: { latitude: number; longitude: number } | undefined;
    const sample = locationHistoryService?.latest(input.sessionId);
    if (sample && Date.now() - Date.parse(sample.recordedAt) <= ROUTE_ORIGIN_FRESH_MS) {
      origin = { latitude: sample.latitude, longitude: sample.longitude };
    } else {
      const live = await locationCoordinator
        .requestLocation(input.sessionId, "schedule-depart-route")
        .catch(() => null);
      if (live) origin = { latitude: live.latitude, longitude: live.longitude };
    }
    if (!origin) return null;
    const budget = <T>(p: Promise<T>, ms: number): Promise<T | null> =>
      Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))]);
    return budget(
      estimateDriveMinutes({
        destinationText: input.location,
        origin,
        osrmFallback: (from, to) => travelPlanningService.computeRoute(from, to),
      }),
      ROUTE_ESTIMATE_BUDGET_MS,
    );
  });

  // ─── 位置能力（方案 A-D）：缺省 continuous 持续上报（Agent 持续可知）；显式 ondemand 退回按需 ───
  // 方案 C 地理围栏：用户显式创建围栏才存在位置触发，独立于持续模式常驻装配。
  const locationGeofenceService = new GeofenceService();
  // ─── 情境快照（持续感知 State 层，2026-11-05）───
  // 时区与位置的唯一权威快照：WS 层（session.init / chat / location_report）写入，
  // prompt 装配与时钟工具同步读取。定位失败、权限被拒、室内无 fix 都不影响时区。
  // 落盘 data/location/actor-context.json（与位置历史同目录，本地不上云）。
  const actorContext = new ActorContextService();
  agentCore.setActorContext(actorContext);
  // 线程时间轴 / [ts:] 帧与【当前时间】块同源：provider 侧按 sessionId 反查快照。
  // 会话 id 可能带 master:/notes: 前缀（与 actorId 不同），两种键都试一次；
  // 都查不到就返回 undefined，退回服务器时区（旧行为，不会更差）。
  AbstractChatProvider.setTimezoneResolver((sessionId) => {
    const direct = actorContext.resolveClock(sessionId);
    if (direct.source !== "server") return direct.timezone;
    const stripped = sessionId.replace(/^(master|notes|incognito):/, "");
    if (!stripped || stripped === sessionId) return undefined;
    const alt = actorContext.resolveClock(stripped);
    return alt.source === "server" ? undefined : alt.timezone;
  });
  // 围栏配置变更 → 立即向在线客户端重新下发（否则用户新建围栏后要等下次重连
  // 才会注册成系统围栏，表现为「明明设了却一直不触发」）。
  locationGeofenceService.setOnChanged((actorId) => {
    try {
      const fences = locationGeofenceService
        .list(actorId)
        .filter((f) => f.enabled)
        .map((f) => ({
          id: f.id,
          name: f.name,
          latitude: f.latitude,
          longitude: f.longitude,
          radiusMeters: f.radiusMeters,
          event: f.event,
        }));
      locationCoordinator.sendEventToActor(actorId, "agent.geofence_sync", {
        fences,
        syncedAt: new Date().toISOString(),
      });
    } catch (err) {
      console.log(`[Location] 围栏变更下发失败（忽略）: ${err}`);
    }
  });

  // 方案 B 位置历史：默认开启（2026-09-05，本地 SQLite 不上云，LOCATION_HISTORY_ENABLED=0 关闭）。
  // 常去地点/日行程挖掘（画像投影 + place 工具，零 LLM）依赖历史样本。
  const locationTrackingMode = locationCoordinator.getTrackingConfig().mode;
  const locationHistoryEnabled = isLocationHistoryEnabled(locationTrackingMode);
  const locationHistoryService = locationHistoryEnabled ? new LocationHistoryService() : null;
  // 最近已知位置的第二级来源：内存缓存 miss（重启/热重载后必 miss）时回落到
  // 本地位置历史，位置类工具因此不必每次都能现拉到 GPS。
  locationCoordinator.setLastKnownProvider((actorId) => {
    const sample = locationHistoryService?.latest(actorId);
    if (!sample) return null;
    const at = Date.parse(sample.recordedAt);
    if (!Number.isFinite(at)) return null;
    return {
      payload: {
        latitude: sample.latitude,
        longitude: sample.longitude,
        ...(sample.city ? { city: sample.city } : {}),
        ...(sample.district ? { district: sample.district } : {}),
        ...(sample.region ? { region: sample.region } : {}),
        ...(sample.country ? { country: sample.country } : {}),
        ...(sample.timezone ? { timezone: sample.timezone } : {}),
        ...(sample.label ? { label: sample.label } : {}),
      },
      at,
    };
  });
  // 位置历史注入 AgentCore：实时位置仍走 prompt；常去地点改为画像投影 + place 工具。
  agentCore.setLocationHistory(locationHistoryService);

  // ── 地点语义（方案 E）：POI 先验 + 停留时间分布 → 家/公司/常去地点 ──
  // 与位置历史共用 location.db；历史关闭时只读已持久化的旧结果（不再重算）。
  const placeSemanticsService = new PlaceSemanticsService({
    history: locationHistoryService,
    // 语义重算/clarify 后把常去地点重新投影进用户画像（按需召回，见下方 sync）。
    onPlacesUpdated: (actorId) => syncPlacesToProfile(actorId),
  });
  agentCore.setPlaceSemantics(placeSemanticsService);

  // ─── 每轮位置感知钩子（2026-11-22，位置与时间同级动态注入）───
  // 聊天/任务面：AgentCore 每轮装配前调用；主动消息：SpeechHub 经晚绑定
  // locationBrief 调用（先刷新再读快照，全程服务端发起，不依赖用户消息携带）。
  const turnLocationHook = new TurnLocationHook({
    context: actorContext,
    coordinator: locationCoordinator,
    places: placeSemanticsService,
  });
  agentCore.setTurnLocationHook(turnLocationHook);
  turnLocationBriefRef.current = async (actorId: string) => {
    try {
      // 主动消息「从后台自动获取就行」：不等设备回包（budget=0），只读服务端
      // 当前状态；同时把一次刷新请求丢到后台，回包后写快照供下一轮/下一条用。
      // 因此主动开口不会因为定位多等一两秒，也不会拿设备离线当理由编位置。
      await turnLocationHook.run(actorId, { reason: "proactive", budgetMs: 0 });
      const state = turnLocationHook.peek(actorId);
      if (!state.available || state.ageMs == null) return null;
      const loc = actorContext.get(actorId)?.location;
      if (!loc) return null;
      return formatActorLocationBrief(loc, state.ageMs);
    } catch {
      return null;
    }
  };
  /**
   * 常去地点 → 用户画像（2026-11-19；2026-11-30 加语义标注）。
   *
   * 位置围栏是长期画像事实，属于「用户信息」，写进画像的「常去地点」栏，随画像
   * 动态注入（gateProfileMarkdownForPrompt 按 query 词面相关性门控），不占独立的
   * prompt 动态块。这一栏的值带语义标注：家=X、公司=Y，其余为高频到访地点——
   * 让模型明确「九华苑就是家」，而不是把地名与家当成两个并列信息。
   * 家/公司优先（确认或高置信），其余用 DBSCAN 到访次数补足。
   */
  const syncPlacesToProfile = (actorId: string): void => {
    try {
      const timezone = actorContext.resolveClock(actorId).timezone;
      // 家/公司的地点名来自该用户自己的语义记录（动态占位，非硬编码）。
      //
      // 2026-12-02 根修：此前用 `r === \`家=${name}\`` 判断「高频地点是否已是
      // 家/公司」——左侧是「家=九华苑」、右侧是裸名，**永远不相等**，于是同一个
      // 家必然被写成「家=九华苑」与「九华苑」两行。改为携带坐标交给实体同一性层
      // 判定（坐标优先、名称归一兜底），见 profile-entity-identity。
      const residences: ProfileEntityRef[] = [];
      const coordIndex = new Map<string, PlaceCoord>();
      for (const kind of ["home", "work"] as const) {
        const record = placeSemanticsService
          .load(actorId)
          .find((place) => place.kind === kind && (place.confirmed || place.confidence >= 0.6));
        const name = record?.label?.trim() || record?.poiName?.trim();
        if (!name) continue;
        residences.push({
          key: `place:${kind}`,
          value: name,
          latitude: record!.latitude,
          longitude: record!.longitude,
          radiusMeters: record!.radiusMeters,
        });
        coordIndex.set(name, {
          latitude: record!.latitude,
          longitude: record!.longitude,
          radiusMeters: record!.radiusMeters,
        });
      }
      const frequent: ProfileEntityRef[] = [];
      for (const place of locationHistoryService?.mineFrequentPlaces(actorId, {
        maxPlaces: 5,
        minPoints: 3,
        timezone,
      }) ?? []) {
        const name = place.label?.trim();
        if (!name) continue;
        coordIndex.set(name, {
          latitude: place.latitude,
          longitude: place.longitude,
          radiusMeters: place.radiusMeters,
        });
        frequent.push({
          key: "place:frequent",
          value: name,
          latitude: place.latitude,
          longitude: place.longitude,
          radiusMeters: place.radiusMeters,
        });
      }
      void userPersonalizationService.syncFrequentPlaces(actorId, {
        residences,
        frequent,
        coords: coordIndex,
      });
    } catch (err) {
      console.log(`[Location] 常去地点写入画像失败（忽略）: ${err}`);
    }
  };
  // 启动回填：首次上报会按保留期 prune 老样本，必须先用手里的历史把「家/公司」
  // 算出来并持久化；否则用户已有的数据来不及参与语义推断就被清掉了。
  for (const actorId of locationHistoryService?.listActors() ?? []) {
    void placeSemanticsService.getPlaces(actorId).catch(() => {});
  }
  // 用户「忘掉地点」或清位置历史时，必须把为语义注册的 observe 围栏一起删掉：
  // 否则语义删了、系统定位服务里还留着家庭坐标，隐私口径不一致。
  const removeAutoPlaceFences = (actorId: string, placeId?: string): void => {
    try {
      for (const fence of locationGeofenceService.list(actorId)) {
        const source = String(fence.actionConfig.source ?? "");
        // 两类自动围栏：用户确认家/公司后的 observe，以及常去地点自动 observe。
        if (source !== "place_semantics" && source !== "frequent_place") continue;
        if (placeId && String(fence.actionConfig.placeId ?? "") !== placeId) continue;
        locationGeofenceService.delete(actorId, fence.id);
      }
    } catch (err) {
      console.log(`[Location] 自动围栏清理失败（忽略）: ${err}`);
    }
  };
  // 常去地点 observe 系统围栏（env 显式开启；默认关，避免把推断地点自动写进系统定位服务）。
  // App 退后台/被杀后，系统围栏是唯一还能拿到「进了/离开了哪个常去地点」的通道。
  const frequentFenceSyncAt = new Map<string, number>();
  const syncFrequentPlaceFences = (actorId: string): void => {
    if (!isAutoObserveFrequentPlacesEnabled() || !locationHistoryService) return;
    const nowMs = Date.now();
    const last = frequentFenceSyncAt.get(actorId) ?? 0;
    if (nowMs - last < 30 * 60 * 1000) return;
    frequentFenceSyncAt.set(actorId, nowMs);
    try {
      const places = locationHistoryService
        .mineFrequentPlaces(actorId, {
          maxPlaces: 5,
          minPoints: 3,
          timezone: actorContext.resolveClock(actorId).timezone,
        })
        .filter(
          (place) =>
            place.visitCount >= 8 &&
            !!place.label?.trim() &&
            place.radiusMeters <= 400,
        );
      const allFences = locationGeofenceService.list(actorId);
      const existing = allFences.filter(
        (fence) => String(fence.actionConfig.source ?? "") === "frequent_place",
      );
      const keep = new Set<string>();
      for (const place of places) {
        keep.add(place.id);
        const exists = existing.some(
          (fence) => String(fence.actionConfig.placeId ?? "") === place.id,
        );
        if (exists) continue;
        // 用户已在该地点手动建过围栏：不重复注册，避免系统定位服务里出现两个重叠围栏。
        const covered = allFences.some(
          (fence) =>
            String(fence.actionConfig.source ?? "") !== "frequent_place" &&
            haversineMeters(fence, place) <= Math.max(fence.radiusMeters, 100) + 50,
        );
        if (covered) continue;
        locationGeofenceService.create(actorId, {
          name: `常去地点（自动）· ${place.label!.trim()}`.slice(0, 80),
          latitude: place.latitude,
          longitude: place.longitude,
          // 簇半径 + 50m 容差，夹紧到 100..300m：太大会把路上也算作到达。
          radiusMeters: Math.min(300, Math.max(100, Math.round(place.radiusMeters + 50))),
          event: "both",
          actionType: "observe",
          actionConfig: {
            source: "frequent_place",
            placeId: place.id,
            label: place.label,
          },
          coordSystem: "wgs84",
        });
      }
      for (const fence of existing) {
        const placeId = String(fence.actionConfig.placeId ?? "");
        if (placeId && !keep.has(placeId)) {
          locationGeofenceService.delete(actorId, fence.id);
        }
      }
    } catch (err) {
      console.log(`[Location] 常去地点自动围栏同步失败（忽略）: ${err}`);
    }
  };
  // 方案 D 节律联动：位置历史（若有）作为 receptivity 的移动负信号喂入节律引擎
  if (locationHistoryService && rhythmEngine) {
    rhythmEngine.registerSensor(new LocationSensor(locationHistoryService));
  }
  if (locationHistoryEnabled) {
    app.log.info(
      `[Location] 位置历史已开启（tracking=${locationTrackingMode}，保留 ${getLocationHistoryRetentionDays()} 天，本地 ${getLocationDbPath()}）；常去地点将注入对话 prompt`,
    );
  } else {
    app.log.info("[Location] 位置历史已关闭（LOCATION_HISTORY_ENABLED=0），仅按需定位与显式围栏生效");
  }

  // ─── Body Center 开关 ───
  // BODY_CENTER_ENABLED 未设置或非 "0"/"false"/"off" → 默认启用身体中心
  // 关闭时：整个 body/ 模块不实例化、BrainCenter.registerBodyGateway 会内部跳过
  const bodyCenterEnabled = !["0", "false", "off"].includes(
    (process.env.BODY_CENTER_ENABLED ?? "").trim().toLowerCase(),
  );

  // ─── Body Center 装配 ───
  // 启用 body 时：实例化 BodyModule（Eye/Ear/Vestibular/Homeostasis/Rhythm）+ BodyBus + ReflexArc + BodyGateway + BodyCenter
  // 关闭 body 时（BODY_CENTER_ENABLED=0）：整个 body/ 模块不实例化、不启动，
  //   BrainCenter.registerBodyGateway 内部会因 isBodyCenterEnabled() 返回 false 而忽略注入
  let bodyCenter: BodyCenter | null = null;
  let reflexArc: ReflexArc | null = null;
  // 节律感知核心（body 侧）：连续工作 / 深夜活跃检测；外层声明供 ProactivityHub 装配层引用。
  let rhythmCore: RhythmCore | null = null;
  if (bodyCenterEnabled) {
    // 1. BodyBus + ReflexArc（硬安全门，纯规则匹配）
    const bodyBus = new BodyBus();
    reflexArc = new ReflexArc();
    // 局部 const 引用：reflexArc 是外层 let（可空），闭包内 TS 无法自动窄化，
    // 用 reflexArcInst 在 if 块内保留 non-null 窄化。
    const reflexArcInst = reflexArc;

    // 2. BodyGateway：注入 ReflexArc + 兜底 ToolRegistry
    const bodyGateway = new BodyGateway({
      reflexArc,
      fallbackToolRegistry: {
        execute: async (name, args, opts) => {
          const actorId = opts?.actorId ?? "body-gateway";
          return toolRegistry.execute(name, args, {
            sessionId: actorId,
            userId: actorId,
            agentAccessMode: "full",
          });
        },
      },
    });

    // 3. 子系统适配器：真实服务接口 → BodyModule 期望的最小化结构接口
    //    （避免修改 body/ 目录，所有适配在装配层完成）

    // 3.1 DeviceRegistry → DeviceRegistryLike（Eye & HomeostasisCore 共用）
    //     真实 DeviceRegistry.invoke 返回 DeviceInvokeResult {ok, data?, error?}，
    //     期望 {ok, result?}；真实 openStream(deviceId, params) 返回 {ok, streamId, stream, error?}，
    //     期望 openStream(deviceId, streamId, params) 返回 AsyncIterable<{type, payload}>
    const deviceRegistryAdapter = {
      listByCapability: (_cap: string) => [] as Array<{ deviceId: string; kind: string }>,
      async invoke(
        deviceId: string,
        action: string,
        params: Record<string, unknown>,
      ): Promise<{ ok: boolean; result?: unknown }> {
        const r = await deviceRegistry.invoke(deviceId, action, params);
        return { ok: r.ok, result: r.data };
      },
      openStream(
        deviceId: string,
        _streamId: string,
        params: Record<string, unknown>,
      ): AsyncIterable<{ type: string; payload: Record<string, unknown> }> {
        const r = deviceRegistry.openStream(deviceId, params);
        if (!r.ok || !r.stream) {
          return (async function* () {
            /* empty stream */
          })();
        }
        const upstream = r.stream;
        return (async function* () {
          for await (const chunk of upstream) {
            yield {
              type: chunk.kind,
              payload:
                typeof chunk.data === "object" && chunk.data !== null
                  ? (chunk.data as Record<string, unknown>)
                  : { data: chunk.data },
            };
          }
        })();
      },
    };

    // 3.4 ComputeQuotaService → ComputeQuotaLike（HomeostasisCore 用）
    //     真实 ComputeQuotaService.getState(sessionId) 返回 {limit, reserved, consumed, available}
    //     期望 getQuota() → number 0-1（配额剩余比例）
    const computeQuotaAdapter = {
      getQuota(): number {
        const s = computeQuotaService.getState("default");
        return s.limit > 0 ? s.available / s.limit : 1;
      },
    };

    // 4. BodyModule（注入现有服务 + 适配器为子系统）
    // 注：Hand / Mouth 已移除——工具执行统一走 capability-modules / 各 tools/*.ts
    //     直接注册到 ToolRegistry，经 BodyGateway fallback 兜底，不再有器官门面。
    const eye = new Eye({
      bodyBus,
      deviceRegistry: deviceRegistryAdapter,
    });

    const ear = new Ear({
      bodyBus,
    });

    const vestibularApparatus = new VestibularApparatus({
      bodyBus,
      wsRegistry: wsConnectionRegistry,
    });

    const homeostasisCore = new HomeostasisCore({
      bodyBus,
      computeQuotaService: computeQuotaAdapter,
      deviceRegistry: deviceRegistryAdapter,
    });

    // 5. ReflexArc → BodyModuleLike 适配器
    //    ReflexArc 本身实现 ReflexArcLike（check/registerPattern/listPatterns），
    //    但 BodyCenter.setReflex 期望 BodyModuleLike（name/label/tools/act/sense/snapshot）。
    //    BodyGateway 已通过构造参数注入 reflexArc 作为硬安全门（execute 入口先过反射弧检查），
    //    此处适配器仅用于把 ReflexArc 纳入 BodyCenter.snapshot()/start()/stop() 统一管理。
    const reflexModuleAdapter = {
      name: "reflex" as const,
      label: "反射弧（脊髓反射）",
      tools: [] as string[],
      async act(_action: BodyAction): Promise<BodyActionResult> {
        // ReflexArc 已在 BodyGateway.execute 入口处生效，此处不会触达；
        // 返回 ok=true 空结果，避免万一被路由到时阻塞调用方。
        return { ok: true, result: {} };
      },
      async sense(_query: BodySenseQuery): Promise<BodySenseResult> {
        return {
          ok: true,
          data: { patterns: reflexArcInst.listPatterns().length },
        };
      },
      snapshot(): BodyModuleSnapshot {
        return {
          name: "reflex",
          label: "反射弧（脊髓反射）",
          tools: [],
          online: true,
          subsystems: ["reflex-arc"],
          lastActivityAt: null,
        };
      },
    };

    // 6. BodyCenter 外观类
    bodyCenter = new BodyCenter(bodyGateway, bodyBus);
    bodyCenter.setEye(eye);
    bodyCenter.setEar(ear);
    bodyCenter.setVestibularApparatus(vestibularApparatus);
    bodyCenter.setHomeostasis(homeostasisCore);
    bodyCenter.setReflex(reflexModuleAdapter);
    // 6.0 节律感知核心（第 10 个 BodyModule）：用户作息学习（最后活跃→就寝
    //     基线），经 UserTimingService 统一取用口供各定时场景消费
    //     （过劳检测/干预链路 2026-10-16 已删除）。
    rhythmCore = new RhythmCore({ bodyBus }, join(getDataDir(), "body"));
    bodyCenter.registerModule(rhythmCore);

    // 6.1 工具路由：仅保留仍有 BodyModule 承接的前缀（当前为空——
    //      工具执行统一由 capability-modules / tools/*.ts 直接注册的 handler 承接，
    //      BodyGateway.execute 对未路由工具走 fallbackToolRegistry 兜底，
    //      并在入口先过 ReflexArc 硬安全门）。
    //      eye.* / ear.* 走 BodyGateway.sense 上行通路，不走 execute 下行。
    //      reflex 是反射弧硬安全门，在 execute 入口已先于路由生效。

    // 5. 工具下沉：仍有工具门面的 BodyModule 通过 registerTools 挂到 ToolRegistry，
    //    handler 内部委托 this.act()；handler 调用栈：ToolRegistry → BodyModule.act → 子系统执行
    eye.registerTools(toolRegistry);
    ear.registerTools(toolRegistry);
    // homeostasisCore.tools=[] 跳过
    // reflexArc 无 registerTools 方法（不在 BodyModuleLike 工具下沉范围内）

    // 6. 注册 body.* LLM 工具（body.where_am_i / body.state / body.list_modules / body.calibrate）
    registerBodyTools(toolRegistry, bodyCenter);
    // 把 body.* 工具 schema 暴露给 LLM（与 setBrainChatTools 对称）。
    // bodyCenterEnabled=false 时本分支不进入，BODY_CHAT_TOOLS 不注入，保持原 getBuiltinAgentChatTools 行为。
    setBodyChatTools(BODY_CHAT_TOOLS);

    app.log.info(`[BodyCenter] 已装配 BodyModule（Eye/Ear/Vestibular/Homeostasis/Reflex/Rhythm）`);
    app.log.info(`[BodyCenter] 已下沉工具到 ToolRegistry（body.* 工具已注册）`);
    app.log.info(`[BodyCenter] ReflexArc 已加载 ${reflexArc.listPatterns().length} 条内置危险模式`);
  }

  // ─── Brain Center 神经解剖分区装配 ───
  // BRAIN_NEURO_ENABLED 未设置或非 "0"/"false"/"off" → 默认启用 5 个新分区
  // 关闭时：5 个新分区不实例化，BrainCenter 回退到 4 皮层模式
  //
  // 世界模型（World Model）在外层创建：两个装配块（神经分区块 + 端到端认知块）
  // 都需要访问。BRAIN_WORLD_MODEL_ENABLED=0 时不实例化，所有皮层走原路径（零影响）。
  const worldModel = createWorldModelFromEnv();
  if (worldModel) {
    console.log("[BrainCenter] WorldModel 已创建（RuleBasedWorldModel），将在各皮层装配时注入");
  }
  if (brainEnabled && brainNeuroEnabled && brainCenter) {
    // SynapseBus（突触总线 / 胼胝体）—— 先创建，供各皮层注册并建立订阅关系
    synapseBus = new SynapseBus();
    synapseBus.registerHookBus(hookBus);
    synapseBus.registerMessageHub(messageHubService);
    synapseBus.registerWsRegistry(wsConnectionRegistry);

    // SensoryCortex（感官皮层：耳/眼/嘴）
    const sensoryCortex = new SensoryCortex();
    sensoryCortex.registerVoiceDialogue(voiceDialogueService);
    sensoryCortex.registerVoiceCapability(voiceCapabilityService);
    sensoryCortex.registerSynapseBus(synapseBus);
    brainCenter.registerSensory(sensoryCortex);

    // ─── SubTask 14.2 续：BodyBus 上行通路接入 brain ───
    // BodyBus 桥接到 SynapseBus（body.* 信号上达 brain 域）
    // BodyBus → SynapseBus.fire，让 brain 侧皮层通过 SynapseBus.subscribe 收到身体信号
    if (bodyCenter) {
      const bodyBus = bodyCenter.getBus();
      bodyBus.bridgeToSynapse(synapseBus);
      // AwarenessCortex 订阅 body.homeostasis.battery_low / body.vestibular.device_switch
      awarenessCortex?.attachBodyBus(bodyBus);
    }

    // MemoryCortex（记忆皮层 / 海马体）
    memoryCortex = new MemoryCortex();
    memoryCortex.registerShortTerm(shortTermMemoryGateway);
    if (agenticMemoryRuntime) {
      memoryCortex.registerAgentic(agenticMemoryRuntime);
    }
    memoryCortex.registerHumanLike(humanLikeMemory);
    // P0-1/P1-7：写入 fallback 收拢到 bridge（带 linkage）；召回走单次融合
    if (memoryBridge) {
      memoryCortex.registerBridge(memoryBridge);
    }
    if (narrativeMemory) {
      memoryCortex.registerNarrative(narrativeMemory);
    }
    memoryCortex.registerKvSummary(agentMemorySyncService);
    // 追加型槽位迁出 KV JSON（2026-12-01）：recall_anchors / memory_strength /
    // session_epitome 改为 SQLite 单行 upsert，搬完即删旧键，避免每轮重写 700KB
    // 的 agent-memory-sync.json。失败只降级为旧路径，不影响启动。
    void (async () => {
      let store: AppendSlotStore | null = null;
      try {
        store = new AppendSlotStore();
        await migrateAppendSlotsFromKv(
          agentMemorySyncService as unknown as LegacySlotKv,
          store,
        );
      } catch (err) {
        console.warn(
          "[append-slot-kv] 启动迁移失败（继续使用 KV）：",
          err instanceof Error ? err.message : err,
        );
      } finally {
        store?.close();
      }
    })();
    // 测试数据 TTL 扫描（用户决策 2026-12-02）：测试/评测内容按最后写入时间
    // 过期即清（默认 30min），每 5 分钟扫一轮；不进夜间批。
    startEvalActorTtlSweeper({
      dataDir: getDataDir(),
      kv: agentMemorySyncService as unknown as LegacySlotKv,
      humanMemory: humanLikeMemory,
      openDb: () => openAgenticSqlite(),
    });
    const memoryManagerService = getMemoryManagerService();
    if (memoryManagerService) {
      memoryCortex.registerMemoryManager(memoryManagerService);
    }
    if (nightlyMemoryService) {
      memoryCortex.registerNightlyScheduler(nightlyMemoryService);
    }
    memoryCortex.registerSynapseBus(synapseBus);
    brainCenter.registerMemory(memoryCortex);

    // ─── Phase 1：长期关系图谱 ───
    // 复用 HumanLikeMemoryService 的 relationship domain 作为存储后端，
    // 让 MemoryCortex.recall(domain="relationship") 能拉到关系轨迹摘要（≤200 char）。
    // 不新增 LLM 调用，纯规则读取 + 压缩输出。
    try {
      const { RelationshipGraphService } = await import("../services/relationship-graph-service.js");
      const relationshipGraph = new RelationshipGraphService(humanLikeMemory);
      relationshipGraph.setLifeModelStore(lifeModelStore);
      memoryCortex.registerRelationshipGraph(relationshipGraph);
      // 生活模型通道（实体/关系）并入召回仲裁；未初始化时传 null（通道跳过）
      memoryCortex.registerLifeModelStore(lifeModelStore);
      // 关系状态 → 生活模型收敛（真实挂载）：每轮 getPromptSlice 更新 warmth/rapport
      // 后回调，规则化里程碑检测（零 LLM）→ 建/刷 self_agent 边 + 追加轨迹点。
      userPersonalizationService.setRelationshipStateObserver((actorId, state) => {
        void relationshipGraph.detectAndRecordMilestone(actorId, state).catch(() => {});
      });
      console.log("[BrainCenter] 已注册 RelationshipGraphService（Phase 1 关系图谱）");
    } catch (err) {
      console.log("[BrainCenter] RelationshipGraphService 注册失败（忽略）:", err);
    }

    // 缺口 3 修复：注入 AwarenessCortex 到 nightly 服务，启用"夜间 + sleeping"双条件触发 dreaming
    // 注意：awarenessCortex 在 brainNeuroEnabled 块内创建（行 1093），
    // 此处注入若 awarenessCortex 未创建则传 null（降级为仅时间窗触发）
    if (nightlyMemoryService) {
      if (awarenessCortex) nightlyMemoryService.setAwarenessCortex(awarenessCortex);
      // 动态夜间窗口改走统一取用口（2026-10-16 接口统一）；
      // userTiming 不依赖 awarenessCortex，无它也要注入（多源兜底）
      nightlyMemoryService.setUserTiming(userTiming);
    }

    // 突触总线注册到 BrainCenter（各皮层已通过 registerSynapseBus 建立订阅）
    brainCenter.registerSynapse(synapseBus);

    // LimbicCortex（边缘皮层 / 杏仁核 + 情感）
    limbicCortex = new LimbicCortex();
    limbicCortex.registerTaskSafety(getAgentTaskSafety());
    // 注：不再注册 MoodInferenceService（2026-11-01 提速）：LimbicCortex 的 inferEmotion
    // 会委托它每轮打一次 LLM；不注册时退化为 EmotionModulator（纯规则、零延迟）。

    // 包装 assistant-tone-policy 函数为 TonePolicyLike 对象
    // services/assistant-tone-policy.ts 导出的是函数而非类，此处适配 decide 入口。
    const tonePolicyAdapter = {
      decide: (text: string, _emotion: unknown) =>
        detectAssistantToneMode(text),
    };
    limbicCortex.registerTonePolicy(tonePolicyAdapter);

    // 包装 emotion-tone 函数为 EmotionToneLike 对象
    // services/user-personalization/emotion-tone.ts 同样是函数模块，此处适配。
    const emotionToneAdapter = {
      detectEmotionFromText,
      detectPreferredToneFromText,
      buildToneGuidance: (state: unknown) =>
        buildToneGuidance(state as EmotionState),
    };
    limbicCortex.registerEmotionTone(emotionToneAdapter);

    limbicCortex.registerSynapseBus(synapseBus);
    brainCenter.registerLimbic(limbicCortex);

    // PlannerCortex（额叶规划皮层）
    const plannerCortex = new PlannerCortex();
    // 2026-09-05 双面架构：路由唯一权威是 llm-task-router（routeTurnByLlm），
    // 不再向 PlannerCortex 注册词法路由（旧 routeTask 已删除）。

    // PlanExecuteLoop 适配器：将 runPlanExecuteLoop 函数包装为 { plan, execute, react } 对象。
    // - plan(goal): 调用 runPlanExecuteLoop 生成计划（函数内部已含执行），缓存结果。
    // - execute(plan): 返回缓存的执行结果（plan=null 触发 applyExecutionResult 将所有
    //   pending step 标记为 completed，避免 mergeStepStatuses 把 step 回退为 pending）。
    // - react(observation): 原样返回（PlannerCortex 为同步调用）。
    // 限制：规划皮层无 per-request 的 toolCtx/baseStreamOpts，工具执行由 AgentCore 主路径
    //       处理；此适配器让 PlannerCortex.plan() 能产出 LLM 生成的结构化计划，替代关键词兜底。
    let lastPeResult: PlanExecuteLoopResult | null = null;
    const planExecuteAdapter = {
      plan: async (goal: string, opts?: unknown) => {
        if (!externalChat) {
          return { finalText: "", plan: null };
        }
        const actorId = (opts as { actorId?: string } | undefined)?.actorId ?? "planner-cortex";
        lastPeResult = await runPlanExecuteLoop({
          provider: externalChat,
          planSessionId: `planner-cortex:${actorId}:${Date.now()}`,
          userText: goal,
          toolCtx: undefined,
          baseStreamOpts: undefined,
        });
        return lastPeResult;
      },
      execute: async (_plan: unknown, _opts?: unknown) => {
        return { finalText: lastPeResult?.finalText ?? "", plan: null };
      },
      react: (observation: unknown) => observation,
    };
    plannerCortex.registerPlanExecuteLoop(planExecuteAdapter);

    // 注册 ToolExecutor：让 PlannerCortex.execute 在 PlanExecuteLoop 返回空时
    // fallback 到真实执行 expectedTools，实现 plan→execute→react 闭环。
    plannerCortex.registerToolExecutor({
      execute: async (name, args, opts) => {
        const actorId = opts?.actorId ?? "planner-cortex";
        return toolRegistry.execute(name, args, {
          sessionId: actorId,
          userId: actorId,
          agentAccessMode: "full",
        });
      },
    });

    // 2026-08-29 master 委派层已删除：PlannerCortex.delegate 无真实委派目标，
    // 不再注册 MasterCoordinator（任务统一走 plan-and-execute 全量工具循环）。

    brainCenter.registerPlanner(plannerCortex);

    // ─── DelegateJudge 装配（shouldDelegate 的 LLM 语义判断）───
    // 仅在边界情况（步骤数 > 阈值但规则未命中委派关键词）时调用 LLM 做语义判断。
    // 热路径成本控制：白名单预筛 + 规则快速路径 + 步骤数阈值 → 绝大多数请求不触发 LLM。
    // BRAIN_LLM_SHOULDDELEGATE_ENABLED=0 时降级到纯规则 shouldDelegate。
    // 决策器实现已抽到 brain/decision-maker-factory.ts，支持未来"换大脑"时同步替换。
    const delegateJudge = createDefaultDelegateJudge((actorId) => resolveIsolatedChatProvider(actorId));
    plannerCortex.registerDelegateJudge(delegateJudge);

    // ─── subcortical 分区（脑干/小脑）───
    // 脑干：自主节律——45s 心跳扫描，察觉 sustained_busy / late_night / 趋势翻转，
    //       产出合成 LifeSignal 回流 hub，让 Agent 具备"自己察觉"的持续感知。
    // 小脑：时序协调——皮层决定说，小脑决定何时说。busy/sleeping defer、
    //       用户开口打断时清空 defer 队列 + 设 60s 抑制窗口，避免抢话。
    // 两者均注入 awarenessCortex.observe() 用于读用户活动状态。
    // 生命周期由 BrainCenter.start()/stop() 统一托管（startCortex/stopCortex）。
    if (awarenessCortex) {
      const brainStem = new BrainStem();
      brainStem.registerLifeSignalHub(lifeSignalHubService);
      brainStem.registerAwareness(awarenessCortex);
      brainStem.registerUserPersonalization(userPersonalizationService);
      // 人格/情绪簇集成：注入 MemoryCortex 引用，使 PersonalityAdjuster
      // 能在 observeTurnAsync 中读写 MemoryCortex.personalityCache
      if (memoryCortex) {
        userPersonalizationService.registerMemoryCortex(memoryCortex);
      }
      brainCenter.registerBrainStem(brainStem);

      const cerebellum = new Cerebellum();
      cerebellum.registerAwareness(awarenessCortex);
      brainCenter.registerCerebellum(cerebellum);
    }

    // ─── Phase 4：多模态融合皮层 ───
    // 纯规则冲突检测 + 优先级仲裁，无 LLM 调用、不增加 token。
    // BRAIN_MULTIMODAL_FUSION_ENABLED=0 时 BrainCenter 内部自动降级回 buildSensoryFrame。
    if (sensoryCortex) {
      const { MultimodalFusionCortex } = await import("../brain/multimodal-fusion-cortex.js");
      brainCenter.registerMultimodalFusion(new MultimodalFusionCortex());
    }

    // ─── 世界模型（World Model）装配：第一部分 ───
    // plannerCortex 在此块内创建，注入 WorldModel 开启 model-based planning 能力。
    // predictiveCodingFeed / metaCognition 在第二块创建，由第二部分注入。
    if (worldModel) {
      plannerCortex.registerWorldModel(worldModel);
      console.log("[BrainCenter] WorldModel 已注入 PlannerCortex（model-based planning）");
    }
  }

  // ─── 端到端认知装配（整体端到端调度的核心）───
  // proactionCortex 在 brainEnabled 块创建，memoryCortex 在 brainNeuroEnabled 块创建。
  // 两者就绪后注入端到端决策器：一次 LLM 完成"理解+决策+响应"，不再切片式串联各脑区。
  if (proactionCortex && memoryCortex && brainCenter) {
    // ProactionCortex 主动认知端到端：注入记忆 + 端到端决策器
    proactionCortex.registerMemory(memoryCortex as unknown as MemoryCortexLike);
    // 注入最近对话提供者：让主动决策能感知用户当前话题走向，
    // 避免用户已转换话题后还回去讲旧话题（根源修复"重复且不正面回复"问题）。
    const recentConvProvider: RecentConversationProvider = {
      fetchRecentConversation(actorId: string, limit = 6): string {
        try {
          const chatSessionId = resolvePrimaryChatSessionId(
            actorId,
            getAgentRuntimeConfig().masterDelegation.enabled,
          );
          const messages = getChatThreadStore().thread(chatSessionId, "");
          const recent = messages.slice(-limit);
          const lines: string[] = [];
          for (const msg of recent) {
            const role = msg.role === "user" ? "用户" : msg.role === "assistant" ? "Agent" : null;
            if (!role) continue;
            const content = typeof msg.content === "string" ? msg.content : "[多模态消息]";
            const cleaned = content.replace(/^\[ts:[^\]]+\]\n?/, "").trim();
            if (cleaned) lines.push(`${role}：${cleaned}`);
          }
          return lines.join("\n");
        } catch {
          return "";
        }
      },
    };
    proactionCortex.registerRecentConversationProvider(recentConvProvider);
    // 决策器实现已抽到 brain/decision-maker-factory.ts，支持未来"换大脑"时同步替换。
    const endToEndMaker = createDefaultEndToEndDecisionMaker((actorId) => resolveIsolatedChatProvider(actorId));
    proactionCortex.registerEndToEndMaker(endToEndMaker);

    // 注册 ActionExecutor：让 ProactionCortex 决策后能直接执行环境控制类动作
    // （如关窗/调空调/创建日程），而非只发消息。注入 ToolRegistry 的包装。
    proactionCortex.registerActionExecutor({
      execute: async (name, args, opts) => {
        const actorId = opts?.actorId ?? "proaction-cortex";
        return toolRegistry.execute(name, args, {
          sessionId: actorId,
          userId: actorId,
          agentAccessMode: "full",
        });
      },
    });

    // BrainCenter 被动认知端到端：注入认知引擎（一次 LLM 完成路由+响应+记忆判断）
    // 认知引擎实现已抽到 brain/cognitive-engine-factory.ts，通过 COGNITIVE_ENGINE_IMPL 环境变量
    // 配置驱动选择不同实现，支持未来"换大脑"（升级到更强 LLM / 切换到 AGI 世界模型）。
    const cognitiveEngine = createCognitiveEngineFromEnv();
    brainCenter.registerCognitiveEngine(cognitiveEngine);

    // ─── Step 7 扩展：DecisionHub 装配（规则驱动端到端认知）───
    // 替代 cognitiveEngine 的 LLM 路由判断：规则驱动，避免幻觉。
    // BrainCenter.cognize 阶段 2 优先调用 DecisionHub.decidePassive，
    // 未注册时回退到 cognitiveEngine（向后兼容）。
    const ruleRouter = new RuleRouter();
    const actionExecutor = new ActionExecutor({
      execute: async (name, args, opts) => {
        const actorId = opts?.actorId ?? "decision-hub";
        return toolRegistry.execute(name, args, {
          sessionId: actorId,
          userId: actorId,
          agentAccessMode: "full",
        });
      },
    });
    // 注入 LimbicCortex 用于统一安全检查
    if (limbicCortex) {
      actionExecutor.registerLimbic(limbicCortex as unknown as import("../brain/action-executor.js").LimbicCortexLike);
    }
    // Task 12 工具下沉：把 BodyGateway 注入 ActionExecutor，
    // 使 BrainCenter 决策的 BrainDecisionAction 走 BodyGateway（先过反射弧，再路由到 BodyModule.act），
    // 未下沉工具降级到 ActionExecutor 自带的 toolRegistry fallback。
    // bodyCenter 为 null（BODY_CENTER_ENABLED=0）时不注入，ActionExecutor 自动走原 toolRegistry 直连路径。
    if (bodyCenter) {
      actionExecutor.registerBodyGateway(bodyCenter.getGateway());
      // P0-2 工具执行反馈闭环：注入 BodyBus，让 execute 成功/失败后回流信号
      // 到 BodyBus（body.action.executed / body.action.failed），
      // 下一轮 cognize 可通过 BodyBus 感知上一轮 hand 做了什么。
      actionExecutor.registerBodyBus(bodyCenter.getBus());
    }
    const decisionHub = new DecisionHub(ruleRouter, actionExecutor);
    // 注入共享认知能力（记忆/状态/能力）
    if (memoryCortex) {
      decisionHub.registerMemory(memoryCortex as unknown as import("../brain/decision-hub.js").MemoryCortexLike);
    }
    if (awarenessCortex) {
      decisionHub.registerAwareness(awarenessCortex as unknown as import("../brain/decision-hub.js").AwarenessCortexLike);
    }
    if (capabilityCortex) {
      decisionHub.registerCapability(capabilityCortex as unknown as import("../brain/decision-hub.js").CapabilityCortexLike);
    }
    brainCenter.setDecisionHub(decisionHub);
    console.log("[BrainCenter] DecisionHub 装配完成（规则驱动端到端认知 + 统一 ActionExecutor）");

    // ─── Step 7 扩展：7 个新皮层模块装配 ───
    // 类人化 4 模块 + Agent 特化 3 模块，全部注册到 BrainCenter + DecisionHub
    const workingMemoryCortex = new WorkingMemoryCortex();
    const taskSwitchingCortex = new TaskSwitchingCortex();
    taskSwitchingCortex.registerWorkingMemory(workingMemoryCortex); // 任务切换联动工作记忆
    const contextCortexLocal = new ContextCortex();
    if (awarenessCortex) {
      contextCortexLocal.registerAwareness(awarenessCortex as unknown as import("../brain/context-cortex.js").ContextAwarenessLike);
    }
    const toolPlanningCortex = new ToolPlanningCortex();
    const onlineLearningCortex = new OnlineLearningCortex();

    // 注册到 BrainCenter
    brainCenter.registerWorkingMemoryCortex(workingMemoryCortex);
    brainCenter.registerTaskSwitchingCortex(taskSwitchingCortex);
    brainCenter.registerContextCortex(contextCortexLocal);
    brainCenter.registerToolPlanningCortex(toolPlanningCortex);
    brainCenter.registerOnlineLearningCortex(onlineLearningCortex);

    const emotionModulator = new EmotionModulator();
    brainCenter.registerEmotionModulator(emotionModulator);
    decisionHub.registerEmotionModulator(emotionModulator);

    // 深度优化：让脑干定期调度 WorkingMemoryCortex.decay() 和白天 idle 记忆整理
    // 通过 BrainCenter.getBrainStem() 拿回 brainStem 引用（brainStem 在上方 if 块内创建）
    const brainStemRef = brainCenter.getBrainStem() as unknown as
      | (import("../brain/brain-stem.js").BrainStem & {
          registerWorkingMemory(wm: import("../brain/brain-stem.js").BrainStemWorkingMemoryLike): void;
          registerMemoryConsolidator(mc: import("../brain/brain-stem.js").BrainStemMemoryConsolidatorLike): void;
          registerSequencePatternMiner(miner: import("../services/sequence-pattern-miner.js").SequencePatternMiner): void;
        })
      | null;
    if (brainStemRef) {
      brainStemRef.registerWorkingMemory(workingMemoryCortex);
      // 仿人记忆连续性：白天 idle 时触发轻量记忆整理，不必等到夜晚 dreaming
      const memMgrForBrainStem = getMemoryManagerService();
      if (memMgrForBrainStem) {
        brainStemRef.registerMemoryConsolidator(memMgrForBrainStem);
      }

      // ─── Phase 3：序列模式预测 ───
      // 让脑干心跳扫描时调 SequencePatternMiner 从 LifeSignalHub 历史挖掘序列模式，
      // 当前事件流匹配模式前缀时合成 predicted_action 信号。
      // 纯规则无 LLM 调用，PredictiveActionSynthesizer 已在 BrainStem 内部实例化。
      try {
        const { SequencePatternMiner } = await import("../services/sequence-pattern-miner.js");
        const miner = new SequencePatternMiner(lifeSignalHubService);
        brainStemRef.registerSequencePatternMiner(miner);
        console.log("[BrainStem] 已注册 SequencePatternMiner（Phase 3 序列预测）");
      } catch (err) {
        console.log("[BrainStem] SequencePatternMiner 注册失败（忽略）:", err);
      }
    }

    // ─── 记忆认知架构升级（Phase 4）：7 个子模块装配 ───
    // 主开关 BRAIN_MEMORY_COGNITIVE_ENABLED 缺省开启；关闭时 7 个子模块均不实例化，
    // MemoryCortex 行为与升级前完全一致（零影响降级）。
    // 各子模块内部还有独立开关（如 BRAIN_MEMORY_ASSOCIATIVE_ENABLED 等），
    // 控制运行时方法行为；此处仅负责实例化与注入。
    const memoryCognitiveEnabled = !["0", "false", "off"].includes(
      (process.env.BRAIN_MEMORY_COGNITIVE_ENABLED ?? "").trim().toLowerCase(),
    );
    if (memoryCognitiveEnabled) {
      try {
        // 实例化子模块（依赖注入：humanLikeMemory / knowledge 服务 / synapseBus）
        const associativeGraph = new MemoryAssociativeGraph({
          humanLike: humanLikeMemory as unknown as import("../brain/memory-cognitive/memory-associative-graph.js").HumanLikeMemoryAssociativeLike,
        });
        const metacognitionBridge = new MemoryMetacognitionBridge({
          memoryCortex: memoryCortex as unknown as import("../brain/memory-cognitive/memory-metacognition-bridge.js").MemoryCortexLike,
        });
        const forgettingController = new MemoryForgettingController();
        forgettingController.registerHumanLikeMemory(
          humanLikeMemory as unknown as import("../brain/memory-cognitive/memory-forgetting-controller.js").HumanLikeMemoryForgettingLike,
        );
        if (synapseBus) {
          forgettingController.registerSynapseBus(
            synapseBus as unknown as import("../brain/memory-cognitive/memory-forgetting-controller.js").SynapseBusLike,
          );
        }
        // P2 遗忘曲线收尾：夜间巩固流水线跑完后统一衰减/剪枝（共享曲线 + 访问频率 +
        // 情绪显著度）。注意这里用懒 getter，避免依赖 nightly 服务的创建顺序。
        getNightlyMemoryTaskService()?.setDecayRunner(async (actorIds) => {
          const totals = { scanned: 0, decayed: 0, pruned: 0 };
          for (const actorId of actorIds) {
            try {
              const stats = await forgettingController.continuousScore(actorId);
              totals.scanned += stats.scanned;
              totals.decayed += stats.decayed;
              totals.pruned += stats.pruned;
            } catch (err) {
              console.warn(`[MemoryForgetting] night decay failed for ${actorId}:`, err);
            }
          }
          return totals;
        });
        const salienceFilter = new MemorySalienceFilter();
        const experienceLearningLoop = new MemoryExperienceLearningLoop();
        // 图式形成（记忆建立联系）：同 sceneTag 经验 ≥3 条时 LCS 抽取公共步骤；
        // 2026-10-22 重新接线——写入侧由 MemoryCortex.scheduleSchemaFormation 触发，
        // 读出侧 recall 匹配图式返回 schemaHint。
        const schemaFormation = new MemorySchemaFormation({
          humanLike: humanLikeMemory as unknown as import("../brain/memory-cognitive/memory-schema-formation.js").HumanLikeMemorySchemaLike,
        });
        // 生活模型持久化（P0 接线）：图式写入 life_patterns、经验/信念写入
        // life_episodes/life_beliefs，否则原纯内存 Map 重启即失。未初始化时跳过。
        if (lifeModelStore) {
          schemaFormation.setPersistence(lifeModelStore);
          experienceLearningLoop.setPersistence(lifeModelStore);
        }

        // 推理引擎（多线索交叉推理）：BRAIN_MEMORY_INFERENCE_ENABLED 缺省开启
        // 注入依赖：humanLikeMemory（读节点 + 回写）+ associativeGraph（扩散）
        // 关闭时不实例化，MemoryCortex.inferFromClues 始终返回空结果（优雅降级）
        let inferenceEngine: MemoryInferenceEngine | null = null;
        const inferenceEnabled = !["0", "false", "off"].includes(
          (process.env.BRAIN_MEMORY_INFERENCE_ENABLED ?? "").trim().toLowerCase(),
        );
        // 4 项仿人推理能力的环境开关（各自独立，缺省开启）
        const ruleLearningEnabled = !["0", "false", "off"].includes(
          (process.env.BRAIN_MEMORY_RULE_LEARNING_ENABLED ?? "").trim().toLowerCase(),
        );
        const analogyMigrationEnabled = !["0", "false", "off"].includes(
          (process.env.BRAIN_MEMORY_ANALOGY_MIGRATION_ENABLED ?? "").trim().toLowerCase(),
        );
        const emotionModulationEnabled = !["0", "false", "off"].includes(
          (process.env.BRAIN_MEMORY_EMOTION_MODULATION_ENABLED ?? "").trim().toLowerCase(),
        );
        const autoInferenceEnabled = !["0", "false", "off"].includes(
          (process.env.BRAIN_MEMORY_AUTO_INFERENCE_ENABLED ?? "").trim().toLowerCase(),
        );

        if (inferenceEnabled) {
          // 4 项仿人推理能力扩展（各自独立开关，未启用时不实例化）
          const inferenceHumanLike = humanLikeMemory as unknown as import("../brain/memory-cognitive/memory-inference-engine.js").HumanLikeMemoryInferenceLike;
          // LLM 规则归纳器：BRAIN_MEMORY_LLM_INDUCER_ENABLED 缺省开启
          // 仅当 externalChat 可用且 ruleLearning 开启时才实例化（否则降级到纯算法）
          const llmInducerEnabled = !["0", "false", "off"].includes(
            (process.env.BRAIN_MEMORY_LLM_INDUCER_ENABLED ?? "").trim().toLowerCase(),
          );
          const llmInducer =
            llmInducerEnabled && externalChat?.isEnabled()
              ? new LLMRuleInducer({ chatFor: (actorId) => resolveChatProvider(actorId) })
              : null;
          if (llmInducer) {
            console.log("[BrainCenter] LLM 规则归纳器已启用（学规则用 LLM，推理仍走算法）");
          } else if (llmInducerEnabled) {
            console.log("[BrainCenter] LLM 规则归纳器未启用（chatProvider 不可用，降级到纯算法）");
          }
          const ruleLearner = ruleLearningEnabled
            ? new RuleLearner({ humanLike: inferenceHumanLike, llmInducer })
            : null;
          const analogyMigrator = analogyMigrationEnabled
            ? new AnalogyMigrator()
            : null;
          const emotionModulator = emotionModulationEnabled
            ? new InferenceEmotionModulator()
            : null;

          inferenceEngine = new MemoryInferenceEngine({
            humanLike: inferenceHumanLike,
            associativeGraph,
            emotionModulator,
            ruleLearner,
            analogyMigrator,
            // 注入 llmInducer：若 ruleLearner 未注入但 llmInducer 已注入，自动创建
            llmInducer,
          });

          // 无意识触发（BrainStemAutoInferer）：注册到 BrainStem 心跳
          // 每 N 次心跳自动跑推理，结果存入缓存（不主动通知用户）
          if (autoInferenceEnabled && brainStemRef) {
            const autoInferer = new BrainStemAutoInferer({
              inferenceEngine,
              humanLike: inferenceHumanLike,
            });
            brainStemRef.onHeartbeat(() => {
              const actors = brainStemRef.getKnownActors();
              for (const actorId of actors) {
                void autoInferer.onHeartbeat(actorId);
              }
            });
            console.log("[BrainStem] 已桥接 BrainStemAutoInferer 到 45s 心跳（无意识推理）");
          }

          // LLM 规则归纳器：启动时自动触发一次 autoLearn（避免冷启动）
          // 仅在 llmInducer 已注入且 chatProvider 可用时触发
          // 失败静默降级（不阻塞服务启动）
          if (llmInducer) {
            const bootstrapActorIds = process.env.BRAIN_MEMORY_LLM_INDUCER_BOOTSTRAP_ACTORS;
            const actorIdsToLearn = bootstrapActorIds
              ? bootstrapActorIds.split(",").map((s) => s.trim()).filter(Boolean)
              : ["default"];
            void (async () => {
              try {
                for (const aid of actorIdsToLearn) {
                  const learned = await inferenceEngine!.autoLearn(aid);
                  if (learned.length > 0) {
                    console.log(
                      `[BrainCenter] 启动时 LLM 规则归纳完成 actor=${aid} 学到 ${learned.length} 条规则`,
                    );
                  }
                }
              } catch (err) {
                console.log(`[BrainCenter] 启动时 LLM 规则归纳失败（忽略，不影响启动）: ${err}`);
              }
            })();
          }
        }

        // 通过 BrainCenter.registerMemoryCognitiveSubmodules 统一注入到 MemoryCortex
        brainCenter.registerMemoryCognitiveSubmodules({
          associativeGraph,
          metacognitionBridge,
          forgettingController,
          salienceFilter,
          experienceLearningLoop,
          inferenceEngine,
        });

        // 图式形成注册（2026-10-22 重新接线）：写入侧 scheduleSchemaFormation 触发抽取，
        // 读出侧 recall 经 attachSchemaHint 返回图式提示（此前实例化后从未 register）。
        memoryCortex.registerSchemaFormation(schemaFormation);

        // ─── 记忆模块整体优化装配（P0/P1/P2）──────────────────────────
        // P0-1 用户画像聚合器：USER_PROFILE.md 动态更新（对话内 LLM 结构化抽取
        //   ADD/UPDATE/DELETE → 确定性落位；无轮次队列、无后台整文合成）。
        const userProfileAggregator = createUserProfileAggregator();
        userProfileAggregatorRef.current = userProfileAggregator;
        brainCenter.registerUserProfileAggregator(userProfileAggregator);
        // 画像写入直达落位：Agent 的统一抽取结果经聚合器确定性写进画像，
        // 不再经过候选队列 / 待确认 / 人工审核层。总开关只保留「自动学习」。
        // 2026-10-21 抽取链路合并：画像增量与记忆/事实走同一次统一抽取调用。
        // ingest 侧读取当前画像快照并入 prompt，产物 profileOps 经写入钩子回到这里
        // 确定性落位——不再单独为画像跑一次 LLM。
        agenticMemoryRuntime?.ingest.setProfileSnapshotProvider((actorId) =>
          userProfileAggregator.readProfile(actorId),
        );
        // 对话主链路走统一写入者（memory-consolidation-service）时，抽取发生在那条链路，
        // 这里必须同样注入画像快照口，否则 profileOps 永远不被请求、画像断流。
        memoryConsolidation?.setProfileSnapshotProvider((actorId) =>
          userProfileAggregator.readProfile(actorId),
        );
        agenticMemoryRuntime?.ingest.addWriteHook((event) => {
          if (!event.profileOps || event.profileOps.length === 0) return;
          void userProfileAggregator
            .applyProfileOpsFromUnified(event.actorId, event.profileOps)
            .catch((err) => {
              console.warn("[profile-write] 画像直写失败（下轮抽取会重新校正）:", err);
            });
        });
        // 存量画像净噪（2026-10-20）：启动时一次性扫 data/user_profiles/*/USER_PROFILE.md，
        // 用确定性规则清掉历史坏行（疑问句/对助手的 meta 观察/临时行程/行为频率/
        // 无权威字段如「常用语言」/残留占位行）。零 LLM、幂等、不阻塞启动。
        void userProfileAggregator.sanitizeStoredProfiles().catch(() => {
          /* 净噪失败不阻断启动 */
        });
        // 画像事实写入单一所有权：聚合器 LLM 抽取可用时，UserPersonalizationService
        // 不再走正则 patches（曾把「我叫什么？」的疑问词写成称呼）与周期性 LLM 整文件重写，
        // 避免两条写路径互相覆盖。
        userPersonalizationService.setProfileWritesDelegatedToAggregator(
          userProfileAggregator.canExtract,
        );
        // 画像写入只在对话内发生（统一抽取一次调用捎带 profileOps → 确定性落位）。
        // 不再从记忆整理（夜间 dreaming / idle）反触发整文画像 LLM 重写。

        // P1-1 召回查询扩展器：recall 前指代消解 + 话题扩展 + 多意图拆分
        //（单窗口长会话优化核心，纯规则零延迟）。
        brainCenter.registerRecallQueryExpander(new RecallQueryExpander());

        // P1-3 隐式反馈检测器：纠正/认同/重复提问/换话题 → 记忆相关性反馈回灌。
        brainCenter.registerImplicitFeedbackDetector(new MemoryImplicitFeedbackDetector());

        // P2-1 记忆目录（元认知）：统计记忆规模/时间分布/主题，供 prompt 注入
        //   "我知道你什么"摘要（brainCenter.getInventorySummary 消费）。
        //   全局单例：prompt-context-builder assembleMemory 同步读缓存注入【记忆目录】。
        const memoryInventory = new MemoryInventory(null);
        memoryCortex.registerMemoryInventory(memoryInventory);
        setGlobalMemoryInventory(memoryInventory);
        // 对话时间线：记录首次对话时间/累计轮次/最近对话，首次事实落长期记忆图。
        // 全局单例：turn-lifecycle 每轮 recordTurn，prompt-context-builder 注入摘要。
        setConversationTimelineService(new ConversationTimelineService());
        // ────────────────────────────────────────────────────────────

        // 心跳桥接：BrainStem 45s 心跳 → ForgettingController.continuousScore
        // 让遗忘曲线打分跟随脑干节律，无需额外定时器。
        // 回调内遍历 brainStemRef.getKnownActors()，对每个 actor 执行连续打分。
        if (brainStemRef) {
          brainStemRef.onHeartbeat(() => {
            const actors = brainStemRef.getKnownActors();
            for (const actorId of actors) {
              void forgettingController.continuousScore(actorId);
            }
          });
          console.log("[BrainStem] 已桥接 ForgettingController.continuousScore 到 45s 心跳");
        }

        console.log("[BrainCenter] 记忆认知架构升级（Phase 4）：7 个子模块装配完成");
      } catch (err) {
        console.log("[BrainCenter] 记忆认知架构升级装配失败（降级到原行为）:", err);
      }
    }

    // 深度优化：TopicExtractor（LLM 驱动）已下线（2026-11-01 提速）：
    // 每轮额外一次 LLM 实测恒定 2s 超时且输出为空，工作记忆主题词改为纯规则路径。

    // 注入到 DecisionHub（让 decidePassive 调用新模块）
    decisionHub.registerWorkingMemory(workingMemoryCortex);
    decisionHub.registerTaskSwitching(taskSwitchingCortex);
    decisionHub.registerContextCortex(contextCortexLocal);
    decisionHub.registerToolPlanning(toolPlanningCortex);
    decisionHub.registerOnlineLearning(onlineLearningCortex);

    console.log("[BrainCenter] Step 7 扩展装配完成（7 个新皮层模块全部接入 BrainCenter + DecisionHub）");
  }

  // ─── Brain Center 启动 + 工具注册（移至此处确保 9 分区均注册后再启动）───
  if (brainEnabled && brainCenter) {
    await brainCenter.start();
    // 预热：启动后立即触发一次 BrainStem 扫描（加速首次记忆整理触发）
    void brainCenter.sweepBrainStem().catch(() => {});
    console.log("[BrainCenter] 预热完成（BrainStem 首次扫描已触发）");

    // 注册 brain.* 工具到 ToolRegistry，并把 schema 暴露给 LLM。
    // brainCenter 为 null 时（brain 未启用），registerBrainTools 不会注册任何 handler，
    // setBrainChatTools 也不会被调用，BRAIN_TOOLS schema 不进入 LLM 可见列表。
    registerBrainTools(toolRegistry, brainCenter);
    setBrainChatTools(BRAIN_TOOLS);

    // ─── 把 ToolRegistry 已注册工具名注入 CapabilityCortex ───
    // 让 introspect 返回的 descriptor.tools 是真实工具名，
    // 而非 loadSeed 时的空数组。必须在所有 registerXxxTools 完成后调用。
    if (capabilityCortex) {
      // 先从 capability-modules 自动派生 domain → toolNames 映射，
      // 新增 capability-module 时不需要改 DOMAIN_TOOL_PATTERNS
      const modules = buildCapabilityModules(capabilityModuleDeps);
      for (const mod of modules) {
        const toolNames = mod.chatTools
          .map((t) => (t.type === "function" && t.function?.name ? t.function.name : ""))
          .filter(Boolean);
        if (toolNames.length > 0) {
          capabilityCortex.registerDomainToolNames(mod.domain, toolNames);
        }
      }
      capabilityCortex.attachToolNames(toolRegistry.list());
    }

    // ─── SubTask 14.2: BodyCenter 注入 BrainCenter（下行通路）───
    // brainCenter.registerBodyGateway 内部会检查 BODY_CENTER_ENABLED，
    // 关闭时（isBodyCenterEnabled=false）会忽略注入，回退纯脑模式。
    if (bodyCenter) {
      brainCenter.registerBodyGateway(bodyCenter.getGateway());
      // DecisionHub 内部 ActionExecutor 也注入 bodyGateway（让 decidePassive 走 BodyGateway）
      // ActionExecutor 在 brainNeuroEnabled 块内创建，此处通过 BrainCenter 间接拿不到，
      // 已通过 brainCenter.registerBodyGateway 在 cognize 阶段 1 调 bodyGateway.sense 覆盖；
      // decidePassive 路径走 BrainCenter.cognize → CognitiveEngine → 主 Agent toolLoop，
      // 主 Agent 的 toolLoop 经 ChatToolExecutionContext.executeTool 直接调 toolRegistry.execute，
      // 而下沉到 BodyModule 的工具已被 registerTools 注册到 toolRegistry，故能间接命中 BodyModule.act。
      // 这里只注入 brainCenter.bodyGateway，让 cognize 能感知 where_am_i + bodyState。
    }
  }

  // ─── Body Center 启动（在 BrainCenter 启动之前或之后均可，无强依赖）───
  if (bodyCenterEnabled && bodyCenter) {
    await bodyCenter.start();
    app.log.info("[BodyCenter] 已启动");
    const snap = bodyCenter.snapshot();
    app.log.info(
      `[BodyCenter] 模块清单: ${snap.modules
        .map((m) => `${m.name}(${m.tools.length}个工具,${m.online ? "在线" : "离线"})`)
        .join(", ")}`,
    );
  }

  // 把 brainCenter 注入 agentCore：可用时 handleUserMessage 走 cognize() 端到端认知入口，
  // BRAIN_CENTER_ENABLED=0 时 brainCenter 为 null，agentCore 降级到原切片路径。
  agentCore.setBrainCenter(brainCenter);

  // 内置浏览器当前页进动态层：coordinator 已留存客户端回包里的 URL，这里只做带龄期的
  // 一行事实注入；无上报返回 null（不注入、不占位）。
  promptContextBuilder.setClientSurfacesProvider((actorId) => {
    const snapshot = sharedBrowserCoordinator.lastUrlSnapshot(actorId);
    if (!snapshot) return null;
    return buildClientSurfacesBlock(snapshot.url, snapshot.at) ?? null;
  });

  const wechatClawBindingService = new WechatClawBindingService();
  void wechatClawBindingService.load();
  const wechatClawBridgeService = new WechatClawBridgeService(runtime, {
    weatherPrefsService,
    ttsService,
    messageHubService,
  });
  messageBridgeService = new MessageBridgeService(runtime, messageHubService);

  // ─── ProactivityHub 主动性多元化模块装配 ───
  // 多元触发（对话关怀/任务恭喜/待办闭环/过劳干预/问候）+ 全局频控
  // （FrequencyGovernor：每日预算 + 分 kind 冷却）+ 两种行为模式：
  //   speak → LifeSignalHub 发布 → BrainCenter.decide → ProactionCortex 既有闭环
  //   act   → 白名单工具静默后台执行（media/calendar，无删除类）
  // （advise 模式已随 AdviceStore 死代码一并移除：advise 请求统一改道 speak）
  //
  // 负反馈抑制表（Task 20 统一频控框架）：用户「别再提醒我这个」类负反馈的
  // 持久化抑制（data/proactivity-suppression/{actorId}.json，kind + 关键词），
  // hub 每次主动发送前检查；对话工具 proactivity.feedback + HTTP 路由负责写入。
  const proactivitySuppressionStore = new ProactivitySuppressionStore({
    dirPath:
      process.env.PROACTIVITY_SUPPRESSION_DIR ??
      join(getDataDir(), "proactivity-suppression"),
  });
  await proactivitySuppressionStore.load();
  // 共享频控器：hub 快路径与统一管道同一预算口径（单一预算才是真预算），
  // 状态由 ProactivePipeline 落盘 data/proactivity/frequency.json，重启恢复
  const proactivityGovernor = new FrequencyGovernor();
  // 每用户自主性等级 + 勿扰（客户端设置页可调；等级经 hub 执行端生效，勿扰经 governor 全局生效）
  const autonomySettings = new AutonomySettingsStore(
    join(getDataDir(), "autonomy-settings.json"),
  );
  proactivityGovernor.setDndCheck((actorId) => autonomySettings.isDnd(actorId));
  // 频率档（§3.10）：社交预算与「跟进/了解你」开关按用户在设置页选的那档走
  proactivityGovernor.setTierCheck((actorId) => getUserFrequencyTier(actorId));
  // 在场感知（active/idle/offline）：WS 连接事件 + 对话活跃喂入，供仲裁择时与投递选通道
  // 设备类别（2026-11-23 §3.7）：多端在线时要挑「打断成本最低的那一端」弹横幅，
  // 所以把注册表的在线类别注入进来；未注入的调用方（单测）退化为不分级。
  const proactivityPresence = new PresenceService({
    onlineDeviceClasses: (actorId) => wsConnectionRegistry.getOnlineDeviceClasses(actorId),
    // 真人活动端（手机的亮灭屏心跳不算，见 ws/connection.ts 的 presence_state 分支）
    attendedDeviceClass: (actorId) =>
      wsConnectionRegistry.mostRecentActiveDeviceClass(actorId, PresenceService.IDLE_AFTER_MS) ?? null,
  });
  // 手机状态 15 分钟桶（2026-11-23 §7.2）：端侧聚合、原始事件不出端，这里只落桶。
  // 时机模型（§3.7）读实时状态，作息分析读这份历史——两条口径分开存才不会互相污染。
  const phoneSignalBuckets = new PhoneSignalBucketStore(
    join(getDataDir(), "proactivity", "phone-buckets.json"),
  );
  // 作息采集接上这份桶（§7.3）：节律引擎在上方已注册 phone-usage 传感器，这里补上
  // 只读口——同一个实例、同一份文件，不再第二份存储、不再第二条采集链。
  phoneBucketReaderRef = phoneSignalBuckets;
  // 沉默日志（方案 B）：hub act 沉默与管道 silenced 共用同一实例，落盘 data/proactivity/silence-log.json
  const proactivitySilenceLog = new SilenceLog(
    join(getDataDir(), "proactivity", "silence-log.json"),
  );
  // 挂起确认存储（ask_first）：hub 行动级与管道提案级共用，落盘 data/proactivity/confirmations.json
  const proactivityConfirmations = new PendingConfirmationStore(
    join(getDataDir(), "proactivity", "confirmations.json"),
  );
  // ─── 分级触达（ReachRouter）：「多急 × 要不要拍板」决定通道，ack 归一 ───
  // 通道阶梯 chat→popup→voice→phone（phone 仅 interrupt 白名单），
  // 静默事件只进台账。通道适配在此装配；push/台账在下方创建后补齐（闭包晚绑定）。
  const attentionStore = new AttentionStore(
    join(getDataDir(), "proactivity", "attention.json"),
  );
  const reachChannels: ReachChannelDeps = {
    // L2 对话气泡：synapseBus（WS 直投 + MessageHub 离线落箱补投）→ wsRegistry 直推兜底。
    // 返回值=真实送达判据（出口统一 2026-12-01）：MessageHub 落箱只是补投登记，
    // 不算送达——返回 false 让 ReachRouter 走手机系统推送兜底（此前恒 true，
    // 兜底是死代码，告知类 attention 事件手机离线时一条推送都收不到）。
    sendChat: async (actorId, payload) => {
      if (synapseBus) {
        await synapseBus.sendToUser(actorId, payload);
      } else {
        wsConnectionRegistry.trySend(actorId, JSON.stringify(payload));
      }
      const conns = wsConnectionRegistry.getOnlineDeviceClasses(actorId);
      return conns.length > 0;
    },
    // L3 弹窗卡（reminder_popup：客户端弹需点掉的对话框）
    sendPopup: (actorId, payload) =>
      Promise.resolve(wsConnectionRegistry.trySend(actorId, JSON.stringify(payload))),
    // L4 虚拟来电（reminder 风格振铃；仅 interrupt 事件会到达此级）
    placeCall: (actorId, text) =>
      virtualPhoneService
        .callUserWithRinging({
          fromActorId: actorId,
          toUserId: actorId,
          transcript: text,
          ringStyle: "reminder",
        })
        .then((r) => r.ok === true)
        .catch(() => false),
  };
  const reachRouter = new ReachRouter(attentionStore, reachChannels);
  reachRouter.start();

  // 世界状态板前向引用：hub 的对话轮回调入板（板在传感装配段构造）
  const worldBoardRef: { current: WorldBoard | null } = { current: null };
  const proactivityHub = new ProactivityHub({
    frequencyGovernor: proactivityGovernor,
    silenceLog: proactivitySilenceLog,
    pendingConfirmations: proactivityConfirmations,
    // 统一话术层（2026-10-27 模板层删除）：直达通道 speak 一律经 SpeechHub
    // light 由 LLM 组织语言，内部素材不再被模板/原句直投给用户
    speechHub,
    // 顺嘴搭车队列：low 级 speak 挂起等下一轮对话；agent-core 经
    // takeTurnAsideForTurn 取走织入（与主动外发执行器共享同一实例）。
    // medium 过期升级（2026-10-01 扩面）：6h 没搭上车就重投正常通道——
    // source=turn_aside_expiry 让 hub 跳过再次搭车（防回环），走直达通道
    // 的 ArbiterV2 正常择时
    turnAsideQueue,
    // 死信闸：全设备离线的 speak 信号直接放弃（省话术 LLM + 不产生假台账）
    presence: proactivityPresence,
    // 每用户自主性等级：0=只建议 1=标准 2=高效（客户端设置页可调）
    autonomyLevel: (actorId) => autonomySettings.getLevel(actorId),
    // 对话轮整理进状态板会话层（决策层只看板，不翻聊天原文）
    onConversationTurn: (actorId, text) => {
      worldBoardRef.current?.append(actorId, "session", "recentTurns", { at: Date.now(), text }, 20);
      // §10 需求八的自述口：「吃过了」「别再提醒我喝水」这类短答就地收口（判不准返回 null，
      // 不吞话、不改写，正常聊天链路完全不受影响）——这是用药打卡的第二条回执路径
      healthServiceRef.current?.captureFromUserText(actorId, text);
    },
    // 用户消息入口 Hook（主链路）：同步关键词快筛 + 入 Outbox，毫秒级异步消费；
    // 不依赖这条消息是否通过长期记忆门控，也不阻塞对话响应。
    onUserMessage: (actorId, text) => {
      try {
        if (!text || !/生日|纪念日/.test(text)) return;
        const sourceRef = `message:${actorId}:${Date.now().toString(36)}:${Math.random().toString(36).slice(2, 8)}`;
        domainEventOutbox.enqueue({
          actorId,
          kind: IMPORTANT_DATE_EVENT_KINDS.userMessage,
          sourceRef,
          payload: { claim: text },
        });
      } catch (err) {
        console.warn("[important-date] 消息入口 Hook 入箱失败（忽略）:", err);
      }
    },
    // 防重记忆持久化：跨栈去重重启不失效
    dataPath: join(getDataDir(), "proactivity"),
    // 分级触达：ask_first 挂起确认 → Router 投递+升级（hub 的 speak 信号已投
    // chat，这里 assumeDelivered 避免双发；未响应时步进升 popup/voice）
    onPendingConfirmation: (entry) => {
      const spend = isSpendConfirmation(entry, featureCatalog);
      void reachRouter
        .route({
          actorId: entry.actorId,
          kind: entry.kind,
          title: `${spend ? "需要确认" : "主动行动"}：${entry.rationale.slice(0, 60)}`,
          summary: entry.rationale,
          urgency: "alert",
          decision: "confirm",
          spend,
          deadlineAt: entry.expiresAt,
          confirmId: entry.confirmId,
          assumeDelivered: "chat",
        })
        .catch(() => {});
    },
    onConfirmationResolved: (entry, approved, executed) => {
      reachRouter.resolveByConfirmId(
        entry.confirmId,
        approved ? (executed ? "已确认执行" : "已确认未执行") : "已拒绝",
      );
    },
    publishSignal: (signal) => {
      lifeSignalHubService.publish({
        id: `proactivity:${signal.kind}:${signal.actorId}:${Date.now()}`,
        actorId: signal.actorId,
        source: "agent_inference",
        kind: signal.kind,
        title: signal.title,
        summary: signal.summary,
        tags: signal.tags,
        importance: signal.importance,
        evidence: signal.evidence,
        occurredAt: new Date().toISOString(),
        metadata: signal.metadata,
      });
    },
    executeTool: (tool, args, actorId) =>
      toolRegistry.execute(tool, args, {
        sessionId: actorId,
        userId: actorId,
        agentAccessMode: "full",
      }),
    // 对话活跃事件 → 节律感知 + 在场感知（连续工作/深夜检测 + active/idle 判定的数据源）
    onUserActivity: (actorId, source) => {
      rhythmCore?.noteActivity(actorId, source);
      proactivityPresence.noteActivity(actorId);
      // §10 需求八的第二个无钟入口：用户一动就把今天漏排的用药打卡补上（一天一次）、
      // 评估一次久坐（默认关时内部直接返回）
      healthServiceRef.current?.onUserTouch(actorId);
    },
    // （LLM 通用路径已随 2026-09-24 架构定稿拆除：决策=状态板映射规则，零 LLM）




    // 负反馈抑制表：用户「别再提醒」意愿优先于时间冷却，发送前检查
    suppressionStore: proactivitySuppressionStore,
  });
  // 顺嘴 medium 过期升级接线：6h 没搭上车的中优消息重投正常通道（hub 内
  // source=turn_aside_expiry 防再次搭车回环；走 ArbiterV2 正常择时投递）
  turnAsideQueue.setOnExpire((item) => {
    proactivityHub.submitIntent({
      actorId: item.actorId,
      kind: item.kind as Parameters<typeof proactivityHub.submitIntent>[0]["kind"],
      importance: item.importance,
      title: item.title,
      summary: item.hint || item.title,
      mode: "speak",
      source: "turn_aside_expiry",
      // 时效准入闸：带上事件真实发生时刻（挂起时刻）——过期升级属"延迟投递"，
      // 相关闸豁免，但超保质期（followup 24h）仍会被拦，防"隔夜补刀"翻旧账
      originAt: item.createdAt,
    });
  });
  // 接线 1：agent-core（对话内触发 + advise 注入 + 编排器任务完成恭喜随内部传递）
  agentCore.setProactivityHub(proactivityHub);
  // ── 位置方案 D/E：到达常去地点问候 + 回家/离家/到公司/到外地语义转换 ──
  // 统一模块层 · 方案 B 第二步（2026-11-19）：两个位置触发器的装配收口到
  // proactivity/module-factory.ts 的 createLocationTriggers（逐字迁移）；
  // 位置上报入口与清除失效回调留在 bootstrap，经返回句柄消费。
  const { locationTrigger, placeTransitionTrigger } = createLocationTriggers({
    locationHistory: locationHistoryService,
    geofence: locationGeofenceService,
    placeSemantics: placeSemanticsService,
    submitIntent: (intent) => proactivityHub.submitIntent(intent),
  });
  // 用户清除位置历史时同步失效到达触发器/语义触发器的缓存：已删数据不再驱动主动行为
  locationHistoryService?.setOnCleared((actorId) => {
    locationTrigger.invalidate(actorId);
    placeTransitionTrigger.invalidate(actorId);
    removeAutoPlaceFences(actorId);
    placeSemanticsService.forget(actorId);
    // 快照里的位置也必须同步消失：否则「已删除」的坐标仍会经 prompt 注入泄漏。
    // 时钟保留——用户清的是位置，不是时区。
    actorContext.clearLocation(actorId);
  });
  // ── 位置方案 C 出口：围栏事件 → 全量审计 + 按 actionType 分发动作 ──
  locationGeofenceService.setNotifier((event) => {
    void auditService
      .record({
        type: "geofence.triggered",
        actorId: event.fence.actorId,
        fenceId: event.fence.id,
        fenceName: event.fence.name,
        kind: event.kind,
        actionType: event.fence.actionType,
        distanceMeters: event.distanceMeters,
        latitude: event.location.latitude,
        longitude: event.location.longitude,
        at: event.at,
      })
      .catch(() => {});
    const { fence } = event;
    const where = `${fence.latitude.toFixed(4)}, ${fence.longitude.toFixed(4)}`;
    if (fence.actionType === "reminder") {
      const title = String(fence.actionConfig.title ?? fence.name);
      const note = String(fence.actionConfig.note ?? "").trim();
      void toolRegistry
        .execute(
          "calendar",
          {
            action: "create",
            kind: "reminder",
            title,
            shortTitle: title.slice(0, 12),
            description:
              note ||
              `地理围栏「${fence.name}」${event.kind === "enter" ? "到达" : "离开"}时自动创建的提醒`,
            runAt: new Date(Date.now() + 5000).toISOString(),
          },
          { sessionId: fence.actorId, userId: fence.actorId, agentAccessMode: "full" },
        )
        .catch((err) => {
          app.log.warn(`[Location] 围栏提醒创建失败（${fence.name}）: ${err}`);
        });
      return;
    }
    if (fence.actionType === "agent_task") {
      const goal = String(fence.actionConfig.goal ?? "").trim();
      if (!goal) return;
      const taskId = agentCore.submitAutonomousTask(
        fence.actorId,
        `${goal}（地理围栏「${fence.name}」${event.kind === "enter" ? "到达" : "离开"}触发，位置 ${where}）`,
      );
      if (taskId) {
        proactivityHub.submitIntent({
          actorId: fence.actorId,
          kind: "geofence_event",
          importance: "low",
          title: `围栏任务已启动：${fence.name}`,
          summary:
            `你到${event.kind === "enter" ? "达" : "离开"}了「${fence.name}」，已按约定启动任务「${goal}」。` +
            `用一句话轻声告知用户任务已经开始即可，不要展开细节。`,
          mode: "speak",
          source: "location",
        });
      }
      return;
    }
    if (fence.actionType === "webhook") {
      const url = String(fence.actionConfig.url ?? "");
      // 创建时已校验；分发前复检（防旧数据绕过 SSRF 门槛）
      if (!isPublicHttpUrl(url)) return;
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      const extra = fence.actionConfig.headers;
      if (extra && typeof extra === "object") {
        for (const [k, v] of Object.entries(extra as Record<string, unknown>)) {
          if (typeof v === "string" && k.trim()) headers[k.trim()] = v;
        }
      }
      const secret = String(fence.actionConfig.secret ?? "");
      if (secret) headers["X-Geofence-Secret"] = secret;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10_000);
      void fetch(url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          event: "geofence." + event.kind,
          fence: { id: fence.id, name: fence.name, radiusMeters: fence.radiusMeters },
          at: event.at,
          location: event.location,
          distanceMeters: event.distanceMeters,
        }),
        signal: controller.signal,
      })
        .then((res) => {
          app.log.info(`[Location] 围栏 webhook 已回调（${fence.name}，status=${res.status}）`);
        })
        .catch((err) => {
          app.log.warn(`[Location] 围栏 webhook 回调失败（${fence.name}）: ${err}`);
        })
        .finally(() => clearTimeout(timer));
      return;
    }
  });
  // 位置上报管线（WS 层消费）：历史落库 → 围栏判定 → 到达触发
  const locationIngest = new LocationIngestPipeline({
    history: locationHistoryService,
    geofence: locationGeofenceService,
    places: placeSemanticsService,
    // 快照与事件流同源：每次上报（含被历史频控丢弃的）都刷新 Actor 当前状态
    context: actorContext,
    onLocationReported: (actorId, loc) => {
      locationTrigger.handleLocationReport(actorId, loc);
      // 常去地点 observe 围栏（env 开启时）随上报节流同步：后台进出的唯一可靠通道。
      syncFrequentPlaceFences(actorId);
    },
    // 语义转换同样不受频控影响：geofence 触发的那一条 fix 必须能看到
    onLocationObserved: (actorId, loc) => {
      // 后台预热地点语义（TTL 内零成本）：否则用户不聊天时永远没有语义，
      // 转换触发器只能读空库——主动行为必须先有「家/公司」这个前提。
      void placeSemanticsService.getPlaces(actorId).catch(() => {});
      placeTransitionTrigger.handleLocationReport(actorId, {
        latitude: loc.latitude,
        longitude: loc.longitude,
        ...(loc.accuracyMeters != null ? { accuracyMeters: loc.accuracyMeters } : {}),
        ...(loc.trigger ? { trigger: loc.trigger } : {}),
        ...(loc.city ? { city: loc.city } : {}),
        ...(loc.district ? { district: loc.district } : {}),
      });
    },
  });
  // 接线 2：session-epitome 待办闭环（完成检测 → hub.onUserLoopCompleted 恭喜）
  memoryCortex?.setEpitomeLoopClosedListener((actorId, loopText) => {
    proactivityHub.onUserLoopCompleted(actorId, loopText);
  });
  // ─── InterestWatcher 兴趣话题追踪装配（对标扣子主动推送体验）───
  // 用户长期关注的话题从对话中被 LLM 挖出，
  // 后台每 tick 拉一次实时热搜（微博/百度/知乎/B站聚合），命中用户兴趣 →
  // 指纹去重 + 2h 间隔 → onInterestAlert → hub 直达通道模板直投（零 LLM）。
  // 频控双层：本模块同兴趣去重 + FrequencyGovernor（interest_alert 4h 冷却/每日预算）。
  // 语义兜底（2026-12-23）：字面包含未命中时走统一远端 bge-m3（1024 维）余弦匹配
  const interestWatcher = new InterestWatcher({
    persistPath:
      process.env.INTEREST_WATCH_FILE ??
      join(getDataDir(), "interest-watch.json"),
    fetchHot: async (limit) => {
      const res = await fetchHotRankings(limit);
      return res.items.map((item) => ({
        title: item.title,
        platform: item.platform,
        url: item.url,
        hot: item.hot,
      }));
    },
    embed: async (texts) => {
      try {
        return await embedTexts(texts);
      } catch (err) {
        console.log(`[InterestWatcher] 嵌入端点不可用（退回字面匹配）: ${err}`);
        return null;
      }
    },
    onHit: (actorId, interest, hit) => {
      proactivityHub.onInterestAlert(actorId, interest.name, hit);
    },
  });
  await interestWatcher.load();
  // prompt 注入：每轮告知 agent 用户关注什么（【用户兴趣关注列表】块）
  agentCore.setInterestListProvider((actorId) => interestWatcher.listForPrompt(actorId));
  interestWatcher.start();
  // 媒体只保留 7 天（用户端已本地保存 + 预加载），每天清理一次原图与缩略图缓存。
  startMediaRetention();
  proactivityHub.start();
  console.log("[Bootstrap] ProactivityHub 已装配（多元触发 + 频控 + speak/act/advise）");
  // 定时任务死信通知：连续失败进入死信（停止重试）时通报一次。aside-only（2026-10-27）：
  // title/summary 是给 agent 看的内部通报，只能经顺嘴搭车织入下一轮对话由 agent 转述，
  // 绝不直投为独立气泡（直达通道模板兜底曾把「定时任务「X」已暂停」原句弹出）。
  // importance 压 low：搭车 2h 无人接话就作废（medium 过期会升级直投，漏回同一个洞）。
  scheduleTaskService.setTaskDeadLetterHandler((task) => {
    proactivityHub.submitIntent({
      actorId: task.sessionId,
      kind: "life_reminder",
      importance: "low",
      asideOnly: true,
      title: `定时任务「${task.title ?? task.description.slice(0, 30)}」已暂停`,
      summary:
        `这个任务连续 ${task.consecutiveFailures ?? 0} 次执行失败（${task.lastError ?? "原因未知"}），` +
        `我先停止自动重试，避免继续空跑。想让我修好后恢复，随时说一声。`,
      mode: "speak",
      source: "time",
    });
  });
  // 定时任务迟跑未执行通报：runtime 离线跨过触发点且迟到超阈时不再静默执行、
  // 也不再无人知晓——aside-only 顺嘴通报一次（2026-10-27 定性：这是给 agent 看
  // 的事件素材，由 agent 下一轮对话顺嘴转述并问要不要补，不是独立弹出的提醒）。
  scheduleTaskService.setTaskMissedHandler((task, plannedAt) => {
    proactivityHub.submitIntent({
      actorId: task.sessionId,
      kind: "life_reminder",
      importance: "low",
      asideOnly: true,
      title: `定时任务「${task.title ?? task.description.slice(0, 30)}」错过了，已跳过`,
      summary:
        `原定 ${plannedAt} 的这个任务在 runtime 未运行期间错过了，我没有补跑。` +
        `还需要的话说一声，我重新安排一次。`,
      mode: "speak",
      source: "time",
    });
  });
  // 确认超时不再静默：过期未回复的确认逐条告知用户（"没等到回复，先不做了"）。
  // 防重入：通知路径若再触发 prune（理论上不会）不递归。
  let notifyingExpiredConfirmations = false;
  proactivityConfirmations.setExpiredHandler((entries) => {
    if (notifyingExpiredConfirmations || entries.length === 0) return;
    notifyingExpiredConfirmations = true;
    try {
      for (const e of entries) {
        proactivityHub.submitIntent({
          actorId: e.actorId,
          kind: "life_reminder",
          importance: "low",
          title: "确认超时已取消",
          summary: `刚才想请你确认的「${e.rationale.slice(0, 60)}」一直没等到回复，我先不做了。需要的话随时说一声。`,
          mode: "speak",
          source: "confirmation_expiry",
        });
      }
    } finally {
      notifyingExpiredConfirmations = false;
    }
  });

  // ─── 五层主动性架构装配（L1 传感 → L2 评估 → L3 仲裁 → L4 目标）───
  // 全部零 LLM：传感层持续追踪状态 delta，评估器把 delta 变成事件，
  // 仲裁层按"打断成本 × 紧迫度"裁决何时说，目标板后台预执行备结果。
  // LLM 只在两个点出现：InitiativeEngine 开放评估（有熔断上限）+ 可选话术。
  const proactivityFabricPath = join(getDataDir(), "proactivity");
  const briefingEvaluatorRef: { current?: BriefingEvaluator } = {};
  // 简报评审：按 actorId 取 provider（原实现每次 createExternalChatProviderFromEnv() 新建
  // 一个平台 provider——绕过热替换与 BYOK，用户 A 的选题成稿却烧平台额度，已修）。
  const completeProactiveReview = async (
    prompt: string,
    actorId: string,
    auditStage = "proactive_review",
  ): Promise<string> => {
    const provider = resolveChatProvider(actorId);
    if (!provider?.isEnabled()) throw new Error("proactive_review_model_unavailable");
    return (await provider.streamCompletion(
      `proactive-review-${Date.now()}`, { text: prompt }, () => {}, undefined,
      { ephemeralTurn: true, disableThinking: true, maxThreadMessages: 0, auditStage },
    )) ?? "";
  };
  /** 管道 outcome 存储（提升为命名引用：CostCalibrator 定时读取） */
  let outcomesStoreForCalibrator: InstanceType<typeof OutcomeStore> | null = null;
  // 统一模块层 · 方案 B 第三步（2026-11-19）：感知内核核心簇（日程/文件
  // 传感器 + goal/message feeder + presence 追踪）装配收口到
  // proactivity/module-factory.ts 的 createSensorLayer（逐字迁移）。
  // 邮件/ICS/账本传感器与运行期设备 feeder 的依赖在后段才就绪，仍经 kernel.register
  // 晚注册（行为不变）。
  const proactivitySensors = createSensorLayer({
    dataPath: proactivityFabricPath,
    scheduleTasks: scheduleTaskService,
    hub: proactivityHub,
    presence: proactivityPresence,
  });
  const sensorKernel = proactivitySensors.kernel;
  const scheduleSensor = proactivitySensors.scheduleSensor;
  // 绑定日程变更唤醒钩子（handler 在前段已注册，kernel 此刻才就绪）
  wakeScheduleSensorRef.current = () => { sensorKernel.wake(scheduleSensor.id); };
  const goalFeeder = proactivitySensors.goalFeeder;
  /** 入站消息 feeder（MessageHub onInbound 推送） */
  const messageFeeder = proactivitySensors.messageFeeder;
  /** 物理设备 feeder 缓存（sensorId → emit；device-signal 上行入口用） */
  const deviceFeeders = proactivitySensors.deviceFeeders;
  const primaryActor = proactivitySensors.primaryActor;
  // 屏幕状态条件化信号源：内核 signals 日志（落盘持久，重启不丢；最近 600 条覆盖数日窗口）
  screenSignalSourceRef = () => sensorKernel.recentLog(600);
  proactivitySensors.start();
  // 单源回退开关（原定义在邮件/ICS/财务传感器注册处，2026-12-10 随邮件 feeder 前移）
  const sensorFabricDisabled = (name: string) => process.env[`SENSOR_FABRIC_${name}`] === "0";
  // 邮件内容流 feeder（2026-12-10 统一收编，替代 MailSensor 轮询回放）：MailWatch
  // onNewMessage（IDLE 实时 + IMAP 轮询补拉共用 handleIncoming，每封恰好一次）在
  // 票务识别后 emit → 信号桥 → 情报链 + SourceStore。实时性严格更优（同步分发，
  // 无 2~15min 轮询延迟）；「轮询兜底」由 MailWatch 自身的 IMAP 轮询承担。
  // 单源回退：SENSOR_FABRIC_MAIL=0 不注册，邮件不进传感层（历史开关语义保留）。
  const emitMailWatch = sensorFabricDisabled("MAIL")
    ? null
    : registerFeeder(sensorKernel, "mail_watch", "mail");

  // 目标板（L4 预执行）：后台预执行结果经 goal 流进评估器
  const goalBoard = new GoalBoard({
    dataPath: proactivityFabricPath,
    emitGoal: (goal) => {
      goalFeeder({
        at: Date.now(),
        fingerprint: `goal:${goal.goalId}:${goal.status}:${goal.rev ?? 0}`,
        salience: goal.status === "ready" ? "medium" : "low",
        delta: `目标「${goal.title}」状态 → ${goal.status}`,
        payload: {
          goalId: goal.goalId,
          title: goal.title,
          status: goal.status,
          type: goal.type,
          body: String(goal.payload?.body ?? ""),
        },
      });
    },
  });

  // 成本自校准器（P1）：outcome 接受率 EWMA 驱动 alert 档阈值呼吸（零 LLM）
  const costCalibrator = new CostCalibrator(proactivityFabricPath);
  // 喂入源见下方 subscribeProactiveOutcomeFanout（proactive.outcome hook 单一来源）：
  // 各面（HTTP 回传 / 通知按钮 / 对话内表态）都汇到 pipeline.recordOutcome，
  // 由那一个出口发事件。此前这里只挂 HTTP 路由一条路，按钮点了不涨不降。

  // 主动呼叫器（L5）：遇到事情真实打电话汇报 + 通话内多轮对话。
  // 触发是确定性策略（kind 白名单 + critical 豁免静默 + 分 kind 呼叫冷却），
  // LLM 只花在接通后的每轮口语回复；无应答自动降级文本补达。
  const proactiveCaller = new ProactiveCaller({
    virtualPhone: virtualPhoneService,
    // 通话内每轮口语回复：按 actorId 取 provider（BYOK 优先），与用户轮同一份额度
    turnLlm: async (history, actorId) => {
      const turnChat = resolveChatProvider(actorId);
      if (!turnChat?.isEnabled()) return "";
      let full = "";
      const last = history[history.length - 1];
      await turnChat.streamCompletion(
        `proactive_call:${Date.now()}`,
        { text: last?.content ?? "" },
        (delta: string) => {
          full += delta;
        },
        undefined,
        {
          systemPromptOverride: history
            .filter((m) => m.role === "system")
            .map((m) => m.content)
            .join(" "),
          ephemeralTurn: true,
          disableThinking: true,
          maxThreadMessages: 0,
          ...(proactivityModelPin("phrase") ? { modelOverride: proactivityModelPin("phrase") } : {}),
        },
      );
      return full;
    },
    dataPath: proactivityFabricPath,
    // 振铃无应答/设备离线 → 文本兜底（信息必达，空响不打扰）
    fallbackTextDelivery: (actorId, title, text) => {
      proactivePipeline.submitProposal({
        proposalId: `call_fallback_${Date.now().toString(36)}`,
        actorId,
        kind: "life_reminder",
        tier: "must",
        importance: "high",
        dedupKey: `call_fallback:${title.slice(0, 40)}`,
        title,
        summary: text.slice(0, 120),
        directText: text,
        evidence: ["proactive_call_fallback"],
        createdAt: Date.now(),
        source: "proactive_call",
      });
    },
    onOutcome: (input) => {
      // 通话结果回灌：接受率口径（replied=正反馈，no_response/user_hangup=负反馈）
      costCalibrator.observe(input.outcome === "replied" ? "accepted" : "ignored");
      appendEventAudit(join(getDataDir(), "proactivity", "events.ndjson"), {
        at: Date.now(),
        eventId: input.callId || `call_${Date.now().toString(36)}`,
        kind: `call:${input.kind}`,
        urgency: "alert",
        actorId: input.actorId,
        action: input.outcome,
        title: `通话结束（${input.transcript.length} 轮）`,
      });
    },
  });

  // 注意力仲裁器（L3）：打断成本 = 屏幕上下文 × 对话占用 × 日程临近 × 接受度
  const arbiterV2 = new ArbiterV2({
    presence: proactivityPresence,
    // 打断成本必须按被投递的那个人算：全局"最近说的那句话/最近看到的屏幕"
    // 会把 A 的专注状态套到 B 的投递决策上。
    lastConversationAt: (actorId) => proactivityHub.lastInteractionAtOf(actorId) ?? null,
    screenFocus: (actorId) =>
      (worldBoardRef.current?.read<{ kind?: string }>(actorId, "current", "screenFocus")
        ?.kind as ScreenFocusKind | undefined) ?? null,
    nextEventMin: (actorId) => {
      const runAt = worldBoardRef.current?.read<{ runAt?: number }>(actorId, "obligations", "nextEvent")
        ?.runAt;
      return typeof runAt === "number"
        ? Math.round((runAt - Date.now()) / 60_000)
        : (scheduleSensor.latest(actorId)?.min ?? null);
    },
    receptivity: (actorId) => {
      try {
        const hour = new Date().getHours();
        // 节律画像（行为作息推导）× 真实投递接受率（按时段，Laplace 平滑）融合：
        // 用户在该时段「实际接不接受主动消息」比推导画像更硬——样本 ≥3 时
        // 六四开加权（outcome 为主），不足时维持节律画像原值（零样本零影响）
        const byHour = rhythmEngine?.getProfile(actorId)?.dimensions?.receptivity?.byHour;
        const rhythmV = byHour?.[hour];
        const base =
          typeof rhythmV === "number" && Number.isFinite(rhythmV) ? Math.max(0, Math.min(1, rhythmV)) : 0.5;
        const outcomes = outcomesStoreForCalibrator ?? (outcomesStoreForCalibrator = new OutcomeStore(join(getDataDir(), "proactivity", "outcomes.json")));
        const stat = outcomes.hourlyReceptivity(actorId).get(hour);
        if (stat && stat.samples >= 3) return Math.max(0, Math.min(1, 0.6 * stat.rate + 0.4 * base));
        return base;
      } catch {
        return 0.5;
      }
    },
    primaryActorId: primaryActor,
    alertMidThreshold: () => costCalibrator.alertMidThreshold(),
    // 稳定态放行成本上限（2026-10-10）：缺省 4.5；env 可放宽到 ≤6 让"一直在
    // 写代码/用终端"的用户也能收到积压的轻消息（原先恒 >4.5 会饿死到 TTL）
    parkCostCeil: () => {
      const raw = Number.parseFloat(process.env.PROACTIVITY_PARK_COST_CEIL ?? "");
      return Number.isFinite(raw) && raw > 0 ? Math.min(10, raw) : 4.5;
    },
    // 挂起项过期降级投递（2026-10-10）：不再静默丢弃——把"等了但没等到时机"
    // 的事件经管道离线兜底（落站内信）说出。管道晚绑定（下方 ref 已声明）。
    onParkExpire: (entry) => {
      try {
        entry.deliver();
        console.log(`[ArbiterV2] 挂起过期降级投递 label=${entry.label}`);
      } catch (err) {
        console.log(`[ArbiterV2] 挂起过期降级投递失败（忽略）label=${entry.label}: ${err}`);
      }
    },
  });

  // 晚绑定期望效用决策层的依赖：arbiter / outcome store / 在线判定均已就绪。
  // 在线判定用 presence 服务（内部基于 WS 注册表，离线即 offline → 决策层 defer）。
  reachRefs.arbiter = arbiterV2;
  reachRefs.outcomes =
    outcomesStoreForCalibrator ??
    (outcomesStoreForCalibrator = new OutcomeStore(join(getDataDir(), "proactivity", "outcomes.json")));
  reachRefs.isOnline = (actorId) => proactivityPresence.isOnline(actorId);

  // 结果回灌闭环（2026-11-23 主动触达 M1，需求 §4.6）：管道落库即发
  // `proactive.outcome`，这里是唯一订阅方——一次用户表态同时喂三个学习器。
  // 此前只有 HTTP 回传路由单点喂校准器，WS 确认卡与通知按钮点了等于没点：
  // 同一个动作从不同面发生，学习信号只从一面产生，谁也调不准。
  subscribeProactiveOutcomeFanout(hookBus, {
    calibrate: (outcome) => costCalibrator.observe(outcome),
    // 节律接受度：与 personalization 的 contact_feedback 桥接同一条维度，
    // 但覆盖它够不到的面——锁屏上划走从不回传 contact_feedback。
    // 同一动作从两面到齐时值相同（responded↔accepted 都映射 1），EWMA 方向不变。
    contactOutcome: (actorId, outcome, at) => rhythmEngine?.recordContactOutcome(actorId, outcome, at),
    // 提醒槽位：只认带业务实体 ref 的投递（到点提醒的「完成 / 推迟」），
    // 学到的是「这个时刻的提醒你到底要不要」，供 reminder-rescheduler 重排。
    reminderSlot: (actorId, taskId, outcome, at) =>
      void rhythmEngine?.recordReminderFeedback(actorId, taskId, outcome, at),
  });

  // 评估器链（L2）：信号 delta → AttentionEvent（正文模板直出，零 LLM）
  // 感知 → 目标桥晚绑定容器（goalPlanner 在下方创建后填充；见 activeGoalLine）
  const goalSignalBridgeRef: { current: import("../proactivity/goal-signal-bridge.js").GoalSignalBridge | null } = { current: null };
  // 共享发现层晚绑定容器（sourceStore/goalBoard 在下方创建后填充；见 activeGoalLine）
  const discoveryRef: { current: DiscoveryLayer | null } = { current: null };
  // 规则数据源（原 builtinServices）已迁入统一模块层工厂（方案 B 第一步，2026-11-19）：
  // createProactivityRulesLayer 内部 buildRuleServices 逐字承载，见 proactivity/module-factory.ts。
  // agentPulse 等消费方改用 proactivityRulesLayer.services（下方别名 builtinServices 保持不动）。
  // 世界状态板：传感信号分层整理成"专属给规则看的现在"（程序采集+整理，零判断零 LLM）
  const worldBoard = new WorldBoard({ dataPath: proactivityFabricPath });
  worldBoardRef.current = worldBoard;
  // 无 actorId 的传感信号（本机屏幕/剪贴板/文件等）只在"单活跃用户"装机下才归到那个人；
  // 云端多租户里这些信号不知道属于谁，宁可丢，也不能记到最近交互的那个账号头上。
  bridgeSensorKernelToBoard(sensorKernel, worldBoard, () => {
    const cutoff = Date.now() - 7 * 24 * 60 * 60_000;
    const active = proactivityHub.exportActors().filter((a) => a.lastInteractionAt >= cutoff);
    return active.length === 1 ? active[0]!.actorId : null;
  });
  // P0 清板（2026-10-01）：板上 actor 坟场一次性清理——7 天无交互的测试/
  // 历史账号（E2E/bench/profile 全家 143 个）不再常驻每 tick 全量评估；
  // 幽灵键（历史接线 bug 把函数源码当 actorId）一并移除。
  // WorldBoard 无删 API，直接操作底层数据文件（板结构稳定：{actors:{id:四层}}）。
  try {
    const boardFile = join(proactivityFabricPath, "world-board.json");
    if (existsSync(boardFile)) {
      const raw = JSON.parse(readFileSync(boardFile, "utf8")) as {
        actors?: Record<string, unknown>;
      };
      const known = new Map(
        proactivityHub.exportActors().map((a) => [a.actorId, a.lastInteractionAt]),
      );
      const nowMs = Date.now();
      let removed = 0;
      for (const id of Object.keys(raw.actors ?? {})) {
        const isGhost = id.includes("exportActors") || id.startsWith("()=>");
        const lastAt = known.get(id);
        const isStale = lastAt == null || nowMs - lastAt > 7 * 24 * 60 * 60_000;
        if (isGhost || isStale) {
          delete raw.actors![id];
          removed++;
        }
      }
      if (removed > 0) {
        writeFileSync(boardFile, JSON.stringify(raw));
        console.log(`[Bootstrap] 状态板已清理僵尸 actor：移除 ${removed} 个（7 天无交互/幽灵键）`);
      }
    }
  } catch (err) {
    console.log(`[Bootstrap] 状态板清理失败（忽略）: ${err}`);
  }
  // P0（2026-10-01「顺嘴要贴此刻」）：状态板当下层接进对话面——agent-core 每轮
  // 读 current（屏幕焦点/在线状态）注入【当下状态】块。此前板只喂映射规则，
  // 聊天回复对「用户此刻在干嘛」零输入，顺嘴只能拿旧记忆套模板（熬夜→劝睡事故）。
  agentCore.setCurrentStateProvider((actorId: string) =>
    formatCurrentStatePrompt(worldBoard, actorId),
  );
  // 映射执行器（L2）：规则表读状态板 → AttentionEvent（正文模板直出，零 LLM）
  // 统一模块层（2026-11-19）：装配主动性子系统时登记内置触发源目录——
  // describeProactivity() 从此是「agent 主动性全景」的唯一事实来源。
  registerBuiltinProactiveSources();
  // 统一模块层 · 方案 B 第一步：规则层装配（数据源 + MappingExecutor）收口到
  // proactivity/module-factory.ts；投递出口在管线下游就绪后 attachDelivery 晚绑定。
  const proactivityRulesLayer = createProactivityRulesLayer({
    board: worldBoard,
    dataPath: proactivityFabricPath,
    defaultActorId: primaryActor,
    hub: proactivityHub,
    scheduleTasks: scheduleTaskService,
    messageHub: messageHubService,
    goalBoard,
    interestWatcher,
    goalSignalBridgeRef,
    discoveryRef,
  });
  // 兼容别名：下游（agentPulse/诊断探针/停机）沿用原变量名，后续步骤再统一收口
  const mappingExecutor = proactivityRulesLayer.executor;
  const builtinServices = proactivityRulesLayer.services;
  console.log("[Bootstrap] 主动性已装配（传感→状态板→映射规则→仲裁→目标，零 LLM）");

  // ─── 共享上下文读取口（2026-11-25 接缝 2）───
  // AgentPulse 与情报判断从此吃同一份「他此刻在哪/在干什么/多久没说话/什么没聊完」。
  // 零 LLM、不新增采集：只把世界板 + 在场 + 位置 + 情绪 + 未闭环事读一遍再归一，
  // version 随内容变化写进提案 evidence，诊断可归因「这句话基于哪版上下文」。
  const readSharedContext = (actorId: string): SharedContextSnapshot => {
    const board = worldBoardRef.current;
    const presenceRow = board?.read<{ state?: string; since?: number }>(actorId, "current", "presence");
    const focusRow = board?.read<{ kind?: string; since?: number }>(actorId, "current", "screenFocus");
    const turns =
      board?.read<Array<{ at?: number; text?: string }>>(actorId, "session", "recentTurns") ?? [];
    const locCtx = actorContext.get(actorId);
    const loc = locCtx?.location;
    const place = loc
      ? {
          kind: loc.placeKind,
          ...(loc.placeLabel ? { label: loc.placeLabel } : {}),
          ...(loc.city ? { city: loc.city } : {}),
          ...(loc.poi ? { poi: loc.poi } : {}),
          updatedMinutesAgo: Math.max(0, Math.round((Date.now() - loc.observedAt) / 60_000)),
        }
      : null;
    const moodRaw = userPersonalizationService.getRecentMood(actorId);
    const lastConvAt = proactivityHub.lastInteractionAtOf(actorId);
    // 没聊完的事：在办目标 + 已过点未完成的单次日程 + 待跟进的承诺（PRD §3.5）
    let followUps: Array<{ event: string }> = [];
    try {
      followUps = listFollowUps(undefined, actorId, { status: "active", limit: 5 });
    } catch {
      followUps = [];
    }
    const overdue = (builtinServices.listPulseTasks?.(actorId) ?? []).filter((t) => t.overdue === true);
    return buildSharedContext({
      actorId,
      presence: presenceRow ?? null,
      screenFocus: focusRow ?? null,
      place,
      activity: locCtx?.activity ?? null,
      mood: moodRaw === "neutral" ? null : (moodRaw as "positive" | "negative" | "stressed"),
      idleMinutes:
        lastConvAt == null ? null : Math.max(0, Math.round((Date.now() - lastConvAt) / 60_000)),
      interests: builtinServices.interestLines?.(actorId) ?? [],
      findings: (discoveryRef.current?.allUnconsumed(actorId, 5) ?? []).map(
        (f) => `${f.source}：${f.content.slice(0, 80)}`,
      ),
      recentTurns: turns
        .slice(0, 4)
        .map((t) => String(t.text ?? "").slice(0, 80))
        .filter((t) => t.length > 0),
      openLoops: collectOpenLoops({
        activeGoal: builtinServices.activeGoalLine?.(actorId) ?? null,
        overdueTasks: overdue,
        followUps,
      }),
    });
  };

  // ─── 统一上下文入口（2026-12-22）───
  // 所有判断入口（通道 A 信息评审 / 通道 B 主动闲聊 / 情报判断）只读这一份 packet，
  // 不再各自手拼字段。采集侧（SensorKernel / SourceStore / WorldBoard）+ 节律侧 +
  // 画像/记忆/预算由 Provider 注册制统一汇总；睡眠/专注/通勤等需物理设备的层先留位不产数。
  registerBuiltinContextProviders({ readShared: (actorId) => readSharedContext(actorId) });
  const proactiveContext = new ProactiveContextService({ now: () => Date.now() });
  // 状态板一变就作废当前缓存（下次取 packet 重新汇总）
  worldBoard.onChange((actorId) => proactiveContext.invalidate(actorId));

  // 主动性模块的消息聚合开口（2026-10-25 取代 digest_beat 固定节拍「心跳回顾」）：
  // 聚合同一批程序数据（日程/课表/未读/就绪目标/关注话题/活动目标，**不含天气**——
  // 天气归晚间 digest 的明日预告），材料有新增且过了打扰闸（最小间隔/
  // 每日上限/负反馈抑制）才调一次 LLM 审阅；agent 判断值得说才产出一条无标题的
  // 普通主动消息（NOP = 沉默）。确定性闸门在前省 token，投递继承统一管道全部语义
  // （去重/静默择时/离线挂起重连补投/频控记账）。
  const agentPulseService = new AgentPulseService({
    // 与映射规则同一活跃口径；多租户下逐用户评审，不再只服务"最近交互的那一个"。
    // 2026-11-19：窗口 7 天 → 30 天——原窗口下「一周没聊 = 彻底消失」，和
    // 「有存在感」直接冲突。关系时钟本身已限 4h 一次 + 只走白天时段，不会变骚扰。
    actors: () =>
      proactivityHub
        .exportActors()
        // 主动性资格只给登录账号：游客 inst_ 身份无推送/提醒数据，白扫浪费（2026-12-07 定调）
        .filter((a) => a.actorId.includes("@") && Date.now() - a.lastInteractionAt < 30 * 24 * 60 * 60_000)
        .map((a) => a.actorId),
    aggregate: async (actorId) => {
      const tasks = (builtinServices.listPulseTasks?.(actorId) ?? [])
        .map((t) => {
          const at = typeof t.runAt === "number" ? t.runAt : Date.parse(String(t.runAt ?? ""));
          if (!Number.isFinite(at)) return null;
          const hhmm = new Date(at).toTimeString().slice(0, 5);
          return {
            at: hhmm,
            originAt: at,
            title: t.title,
            // 只有「单次、未取消」才有可落点的领域动作；周期日程/预告事实不挂按钮
            ...(t.actionable ? { ref: t.taskId } : {}),
            ...(t.overdue ? { overdue: true } : {}),
            // 预告类事实（提醒类日程未过点）：只报"标题 + 计划时刻"，措辞由 Agent 组织
            ...(t.leadOnly ? { leadOnly: true } : {}),
            // 30 分钟临近档：进材料指纹（pulseSignature 序列化整个 tasks），
            // 让"日程从远到近"刷新一次评审机会；不写进 Prompt 事实行，不是话术规则
            ...(typeof t.leadTier === "number" ? { leadTier: t.leadTier } : {}),
          };
        })
        .filter((t): t is NonNullable<typeof t> => t !== null);
      const unreadFacts = builtinServices.unreadSenders?.(actorId) ?? [];
      const unread = [...new Set(unreadFacts.map((f) => f.name))];
      const goalFacts = builtinServices.readyGoals?.(actorId) ?? [];
      const goals = goalFacts.map((g) => g.title);
      const goalLine = builtinServices.activeGoalLine?.(actorId) ?? null;
      // 共享上下文（2026-11-25 接缝 2）：在场/屏幕/位置/活动/情绪/未闭环事/关注话题
      // 不再在这里各拼一份，改由 readSharedContext 统一归一——情报判断读的也是它。
      const ctx = readSharedContext(actorId);
      // 今天已经主动说过的话（2026-12-03）：pulse 复审必须知道自己说过什么，
      // 否则同一件事/同一种话头会被反复开口（用户实感：一天收到七八条同类消息）。
      // 只取今天、最多 6 条、正文截断——它是「别重复」的事实依据，不是让模型背台词。
      const dayStart = new Date();
      dayStart.setHours(0, 0, 0, 0);
      const spokenToday = (
        worldBoardRef.current?.read<Array<{ at?: number; text?: string }>>(
          actorId,
          "session",
          "proactiveSpoken",
        ) ?? []
      )
        .filter((x) => (x.at ?? 0) >= dayStart.getTime())
        .sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
        .slice(0, 6)
        .map((x) => {
          const d = new Date(x.at ?? Date.now());
          const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
          return `${hhmm} ${String(x.text ?? "").replace(/\s+/g, " ").slice(0, 80)}`;
        })
        .filter((line) => line.trim().length > 0);
      // 「你记得的他」：画像里的短事实（称呼/城市/职业/偏好），闲聊的锚点。
      // 只取 key：value 型短行、敏感字段过滤——主动消息会出现在锁屏上，
      // 记忆里有的事不等于适合这个渠道说。画像读失败不影响主动性。
      const rapport: string[] = []; // authoritative typed memory is read once by the batch
      // 人格与长期记忆（2026-11-25）：主动评审不是一套独立的推送 prompt——
      // 同一份 SOUL 人格 + 按当前材料召回的长期记忆，和对话回合同一副嗓子。
      const persona = personaSoulProviderRef.current?.(actorId) ?? null;
      const memories: string[] = [];
      // 2026-11-19：不再「材料全空就 return null」——那等于「没事发生就永不开口」，
      // 主动性退化成告警器。空材料也返回，由 AgentPulse 的关系时钟决定要不要评审。
      return {
        tasks,
        unread,
        goals,
        unreadFacts,
        goalFacts,
        interests: ctx.interests,
        goalLine,
        findings: ctx.findings,
        structuredFindings: discovery.allUnconsumed(actorId, 24),
        presence: presenceText(ctx),
        screenFocus: screenFocusText(ctx),
        recentTurns: ctx.recentTurns,
        idleMinutes: ctx.idleMinutes,
        // 接话的锚点（2026-11-25）：此前只在 fixture 里有值，真实聚合从没填过
        openLoops: ctx.openLoops,
        // 已触达提醒（统一回执层，2026-11-30）：送达事实进材料，pulse 不再把
        // 弹窗响过的提醒当未完成事项重提
        deliveredReminders: reminderDeliveryLedger.recentDeliveredLines(actorId),
        rapport,
        place: ctx.place,
        activity: ctx.activity,
        mood: ctx.mood,
        contextVersion: ctx.version,
        persona,
        memories,
        spokenToday,
      };
    },
    intakeAggregate: (actorId, aggregate, opportunity) => {
      const evaluator = briefingEvaluatorRef.current;
      if (!evaluator) throw new Error("proactive_batch_not_ready");
      let intaken = 0;
      for (const f of aggregate.structuredFindings ?? []) {
        evaluator.intakeProposal({
          proposalId: f.fingerprint, actorId, kind: "discovery", tier: "social", importance: "medium",
          dedupKey: f.fingerprint, title: "", summary: f.content, evidence: [f.source, f.fingerprint],
          createdAt: f.at, originAt: f.at, expiresAt: f.at + f.ttlMs, source: f.source,
          sourceKey: f.fingerprint, sourceRefs: [f.fingerprint], subject: f.subject, findingFingerprints: [f.fingerprint],
        });
        intaken += 1;
      }
      for (const task of aggregate.tasks) {
        const current = task.ref ? scheduleTaskService.getTask(task.ref) : undefined;
        if (!current || current.status !== "active" || !task.overdue || !task.originAt) continue;
        evaluator.intakeProposal({
          proposalId: `pulse_task:${current.taskId}`, actorId, kind: "pulse_task", tier: "social", importance: "medium",
          dedupKey: `pulse_task:${current.taskId}`, sourceKey: `schedule:${current.taskId}`,
          sourceVersion: current.updatedAt, sourceRefs: [`schedule:${current.taskId}`],
          title: current.title ?? task.title, summary: `安排时间 ${task.at}，事项：${task.title}。目前仍为 active；到点不等于用户未完成，不可擅自断言。`,
          evidence: [`schedule:${current.taskId}`], createdAt: opportunity.at, originAt: task.originAt,
          source: "pulse_schedule", detail: { taskId: current.taskId },
          notifyOptions: [{ action: "schedule_complete", label: "已完成", ref: current.taskId }, { action: "schedule_snooze", label: "稍后提醒", ref: current.taskId }],
        });
        intaken += 1;
      }
      // 日程预告事实（2026-12-12，用户拍板「不要硬规则，只让 Prompt 引导 Agent」）：
      // 提醒类日程里尚未过点的，作为**原始事实**进评审——只有标题 + 计划时刻，
      // 绝不写「N 分钟后开始」这类模板话术；说不说、提前多久说、怎么措辞全交给 Agent。
      // 去重：sourceKey 钉在「日程 + 当天」，sourceVersion 钉在 30 分钟临近档——
      // 同一档只入队一条（挡重复推送），跨档才刷新评审机会（给 Agent 重新判断的窗口）。
      for (const task of aggregate.tasks) {
        if (!task.leadOnly || task.overdue || !task.originAt || typeof task.leadTier !== "number") continue;
        const localDay = new Date(task.originAt).toISOString().slice(0, 10);
        const leadKey = `schedule_lead:${task.title}:${localDay}`;
        evaluator.intakeProposal({
          proposalId: `pulse_lead:${leadKey}:${task.leadTier}`,
          actorId, kind: "pulse_schedule_lead", tier: "social", importance: "medium",
          dedupKey: leadKey, sourceKey: leadKey, sourceVersion: task.leadTier,
          title: "",
          // 纯事实素材：标题 + 计划时刻。说不说、何时说、怎么说全交给 Agent，
          // 人格/记忆/语气由统一评审路线（persona + memories）自带，不加教学式约束。
          summary: `今天的安排：「${task.title}」计划 ${task.at}。`,
          evidence: ["pulse_schedule_lead", `lead:${leadKey}`],
          createdAt: opportunity.at, originAt: task.originAt,
          // 过点即失效：过了计划时刻就不再预告（到点提醒由 ScheduleTaskService 负责）
          expiresAt: task.originAt,
          source: "pulse_schedule_lead", subject: task.title,
        });
        intaken += 1;
      }
      // 未读消息：只带发件人（不读正文，正文在消息中心由 Agent 按需查）。
      // 2026-12-05 修：批量评审只收结构化发现 + 逾期任务，未读/目标这类老 pulse 材料
      // 被静默丢弃——聚合认为"有材料"，评审队列却是空的，主动性于是退化成几乎不开口。
      // 2026-12-11：身份钉在「会话 + 来信时刻」这一条事实上，不再用当天日期桶。
      for (const fact of (aggregate.unreadFacts ?? []).slice(0, 3)) {
        const name = fact.name.trim();
        if (!name) continue;
        const identity = unreadFactId(actorId, fact.conversationId, fact.at);
        evaluator.intakeProposal({
          proposalId: `pulse_unread:${identity}`, actorId, kind: "pulse_unread", tier: "social", importance: "low",
          dedupKey: identity,
          sourceKey: `pulse_unread:${fact.conversationId}`, sourceVersion: fact.at,
          title: "", summary: `${name} 那边还有未读消息没看（只看到未读状态，没读正文，不要编内容）。`,
          evidence: ["pulse_unread", `sender:${name}`, `conversation:${fact.conversationId}`],
          createdAt: opportunity.at, originAt: fact.at, expiresAt: opportunity.at + 6 * 3600_000,
          source: "pulse_unread", subject: name,
        });
        intaken += 1;
      }
      // 目标板里已经备好的结果：用户点名要做的事做完了，值得告诉他。
      // 身份 = goalId + 结果版本；同一结果不会因为跨天重新变成新事实。
      for (const fact of (aggregate.goalFacts ?? []).slice(0, 3)) {
        const name = fact.title.trim();
        if (!name) continue;
        const goalId = fact.id ?? name;
        const identity = goalFactId(actorId, goalId, fact.version ?? name);
        evaluator.intakeProposal({
          proposalId: `pulse_goal:${identity}`, actorId, kind: "pulse_goal", tier: "social", importance: "medium",
          dedupKey: identity,
          sourceKey: `pulse_goal:${goalId}`, sourceVersion: fact.version ?? name,
          title: "", summary: `你之前交代的事有结果了：${name}`,
          evidence: ["pulse_goal", `goal:${goalId}`], createdAt: opportunity.at,
          originAt: opportunity.at, expiresAt: opportunity.at + 6 * 3600_000,
          source: "pulse_goal", subject: name,
        });
        intaken += 1;
      }
      // 注（2026-12-22）：旧的 social_opportunity 伪发现不再入队——「没材料也想说句话」
      // 已独立为通道 B（AgentChatService：统一上下文入口 → 对话同构上下文 → 统一管道），
      // 不再跟后台发现抢同一个评审批次，也不再把「想聊天」伪装成一条事实。
      return intaken;
    },
    // Fixture diagnostics retain their isolated reviewer; production uses the raw intake above.
    // 决策器（同机实测稳定出字）：**新建** provider（不走共享 externalChat 的
    // prefix 管线）+ 指令全放 user 消息（不用 systemPromptOverride）+ 关思考。
    // 两个坑都已踩实（2026-10-25 pulse 实测）：
    //  ① 结果必须取 streamCompletion 的**返回值**——流式净化器对无句末标点的
    //     短输出（"NOP"/"在的"）会把增量永久吞在 pending 缓冲，onDelta 恒空
    //     （emotion-recognition 2026-09-28 同款修复）；
    //  ② deepseek-flash 空白输出兜底：返回值仍空时开思考重试一次。
    llmComplete: externalChat?.isEnabled()
      ? async (prompt, actorId) => {
          const run = async (disableThinking: boolean): Promise<string> => {
            // 归属统一：BYOK 用户走自己的 key；平台用户每次新建独立实例（原行为）
            const provider = resolveIsolatedChatProvider(actorId);
            if (!provider) return "";
            const full = await provider.streamCompletion(
              `agent-pulse-${Date.now()}`,
              { text: prompt },
              () => {},
              undefined,
              {
                ephemeralTurn: true,
                disableThinking,
                maxThreadMessages: 0,
                // 审计归位（同 mood_inference 口径）：不传会被记成 main_chat，
                // 污染主对话成本账——pulse 的 token 消耗单独一栏可查
                auditStage: "agent_pulse",
              },
            );
            return full ?? "";
          };
          const first = await run(true);
          if (first.trim()) return first;
          console.warn("[AgentPulse] 首轮输出空白，开思考重试一次");
          return run(false);
        }
      : undefined,
    // 门控沿旧语义：平台 provider 未启用时整个 pulse 关闭（部署预期平台有模型；
    // 纯 BYOK 部署会出现「pulse 不跑」，属已知取舍，不是漏配）。启用后每次调用
    // 按 actorId 取 provider——BYOK 用户烧自己的 key，平台用户仍走独立实例。
    // 统一主动语气层：初稿过 SpeechHub light 档（人格 + 用户画像语气 + 模型钉位 +
    // 每日熔断），与其它主动消息同一副嗓子；失败回退初稿不阻塞
    polish: (input) =>
      speechHub.speak({
        kind: input.kind,
        sessionId: input.sessionId,
        facts: input.facts,
        fallback: input.fallback,
        tier: "light",
        evidence: input.evidence,
      }),
    submitProposal: (p) => {
      // 管道在下方主动性段才构造：闭包晚绑定（首查延迟 3min，装配早已完成）。
      // 返回仲裁结果（测试端点据此回显 verdict）
      return proactivePipeline.submitProposal(p);
    },
    statePath: join(proactivityFabricPath, "agent-pulse.json"),
  });

  // ─── 购物降价监控装配（复用 InterestWatcher 轮询模式，tick=PRICE_WATCH_TICK_MS 默认 60min）───
  // shopping.compare.watch 工具入库 → 后台定时复查价格 → 到价且为新低价 →
  // 话术润色（SpeechHub light 档，模板兜底）→ 统一管道 must 层主动推。
  // 管道在下方主动性段才构造：经晚绑定容器回填（构造前的命中走 hub speak 兜底）。
  const proactivePipelineRef: { current: ProactivePipeline | null } = { current: null };
  await shoppingCompareService.load();
  // 比价完成 → 决策页存档（内存载荷，模式同 travel-plans）：比价回执据此携带
  // decisionPageUrl，比价卡「打开比价决策页」行直达。失败静默不影响比价。
  shoppingCompareService.setOnCompareResult((_actorId, payload) =>
    recordShoppingDecisionPage(payload),
  );
  shoppingCompareService.setOnPriceAlert((actorId, watch, hit) => {
    void (async () => {
      const fallback =
        `你让我盯着「${watch.query}」的价格——${watch.platform} 现在 ¥${hit.priceCny}，` +
        `已经低于你说的 ¥${watch.targetPrice} 了。` +
        (hit.url ? `链接在这儿：${hit.url}。` : "") +
        `要我发你看看吗？`;
      const directText = proactivePipelineRef.current?.usesBatchReview ? fallback : await speechHub
        .speak({
          kind: "price_watch_hit",
          sessionId: actorId,
          facts: {
            item: watch.query,
            platform: watch.platform,
            price: `¥${hit.priceCny}`,
            target: `¥${watch.targetPrice}`,
            ...(hit.title ? { offer: hit.title } : {}),
            ...(hit.url ? { url: hit.url } : {}),
          },
          fallback,
          tier: "light",
          // 用户自己设的盯梢 = 用户自己下的单：值得花一次 LLM（不传 importance → 门槛不拦截）
        })
        .catch(() => fallback);
      const pipeline = proactivePipelineRef.current;
      if (!pipeline) {
        // 管道未就绪（启动早期命中）：退回 hub speak 闭环，不丢命中
        proactivityHub.submitIntent({
          actorId,
          kind: "life_reminder",
          importance: "medium",
          title: `「${watch.query}」已降到 ¥${hit.priceCny}`,
          summary: directText,
          mode: "speak",
          source: "finance",
        });
        return;
      }
      pipeline.submitProposal({
        proposalId: `pw_${watch.id}_${hit.priceCny}`,
        actorId,
        kind: "price_watch_hit",
        tier: "must", // 用户点名盯的价格，绕过社交预算
        importance: "medium",
        dedupKey: `price_hit:${watch.id}:${hit.priceCny}`,
        title: `「${watch.query}」已降到 ¥${hit.priceCny}`,
        summary: `商品：${watch.query}；平台：${watch.platform}；当前价：${hit.priceCny}元；目标价：${watch.targetPrice}元。${hit.url ?? ""}`,
        evidence: ["price_watch", `watch:${watch.id}`, `platform:${watch.platform}`, `target:${watch.targetPrice}`],
        directText,
        createdAt: Date.now(),
        source: "price_watch",
        subject: watch.query,
        ...(hit.url ? { detail: { 链接: hit.url } } : {}),
        utility: {
          risk: { reversible: true, financialImpact: "none", dataSensitivity: "personal", thirdPartyImpact: false },
          authorization: "none",
        },
      });
    })().catch((err) => {
      console.log(`[price-watch] 到价提案处理失败（忽略）: ${err instanceof Error ? err.message : err}`);
    });
  });
  shoppingCompareService.start();
  console.log("[Bootstrap] 购物降价监控已装配（shopping.compare.watch）");

  // ─── 情报链路（统一入口闸 → 面板 → 判断 → 成稿 → 开口）───
  // 所有信源只交原文；入口闸挡一次性口令/营销/账号流水（安全告警与交易放行），
  // 提炼成「目录行 + 详情」进面板；模型只看目录行决定 now/later/never，判定要说的
  // 才懒加载详情、带人格写成一句话。说出后条目从面板删除，留历史与墓碑。
  // 没有每日配额、最小间隔、关键词分类：频率由判断本身与投递回执调控。
  // 模型不可用时条目留在面板（attempts/lastError 可见），恢复后重判，不生造话术。
  const intelStyleBrief = createUserStyleBrief({
    readProfile: async (actorId) =>
      (await userProfileAggregatorRef.current?.readProfile(actorId)) ?? "",
  });
  const intelService = new IntelService({
    enqueueFinding: (entry) => {
      const evaluator = briefingEvaluatorRef.current;
      if (!evaluator) return false;
      const rawAt = entry.raw.date ? Date.parse(entry.raw.date) : entry.receivedAt;
      evaluator.intakeProposal({
        proposalId: `intel:${entry.id}:${entry.version}`, actorId: entry.actorId, kind: "intel", tier: "social", importance: "medium",
        dedupKey: `intel:${entry.id}`, sourceKey: `intel:${entry.id}`, sourceVersion: entry.version,
        sourceRefs: entry.refs, title: entry.raw.title, summary: entry.detail || entry.brief,
        evidence: [entry.source, ...entry.refs], createdAt: entry.receivedAt,
        originAt: Number.isFinite(rawAt) ? rawAt : entry.receivedAt,
        expiresAt: entry.expiresAt ?? entry.judgment?.expiresAt, source: "intel_service",
      });
      return true;
    },
    dataPath: proactivityFabricPath,
    presence: proactivityPresence,
    inConversation: (actorId) => {
      const last = proactivityHub.lastInteractionAtOf(actorId);
      return (
        proactivityPresence.getPresence(actorId, Date.now()) === "active" &&
        last !== null &&
        Date.now() - last <= IN_CONVERSATION_WINDOW_MS
      );
    },
    actors: () => {
      // 主动性资格只给登录账号：游客 inst_ 身份无推送/提醒数据（2026-12-07 定调）
      const ids = new Set(
        proactivityHub.exportActors().filter((a) => a.actorId.includes("@")).map((a) => a.actorId),
      );
      const primary = primaryActor();
      if (primary) ids.add(primary);
      return [...ids];
    },
    judge: createIntelJudge({
      chat: (actorId) => resolveChatProvider(actorId),
    }),
    compose: createIntelComposer({
      chat: (actorId) => resolveChatProvider(actorId),
      personaPrompt: (actorId) => personaSoulProviderRef.current?.(actorId) ?? null,
    }),
    // 白名单与邮箱盯梢共用同一份配置：用户钦点的发件人永远绕过入口闸
    vipSenders: (process.env.MAIL_WATCH_VIP_SENDERS ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    styleBrief: (actorId) => intelStyleBrief(actorId),
    // 共享上下文（2026-11-25 接缝 2）：与 AgentPulse 读同一份「他此刻在哪/在干什么/
    // 什么还没聊完」，判断不再是一个只看邮件、一个只看日程的两个瞎子。
    context: (actorId) => readSharedContext(actorId),
    feedback: () =>
      (proactivePipelineRef.current?.diagnostics().recentOutcomes ?? []).map((o) => ({
        at: o.at,
        kind: o.kind,
        outcome: o.outcome,
      })),
    onMemoryCandidate: (actorId, candidate, meta) => {
      if (isEphemeralActorId(actorId)) return;
      void humanLikeMemory
        .ingest(actorId, candidate, "intel:panel", {
          context: "main",
          metadata: { entryId: meta.entryId, eventKey: meta.eventKey },
        })
        .catch((e) => {
          app.log.warn(`[intel] 记忆沉淀失败（忽略）: ${e instanceof Error ? e.message : String(e)}`);
        });
    },
    deliver: async ({ entry, message }) => {
      const pipeline = proactivePipelineRef.current;
      if (!pipeline) return "retry";
      // 投递层级（2026-11-25 接缝 3）：只有「等不了」的情报直投（要拍板 / 4h 内失效），
      // 其余降为 social 进当天触点槽，与其它候选合并说——不再每条情报都即时弹一次。
      const tier = intelTierFor(entry, Date.now());
      // 正文直接用成稿模型写的这句话：不再过润色层，也不机器拼接类别前缀
      const decision = pipeline.submitProposal({
        proposalId: `intel_${entry.id}`,
        actorId: entry.actorId,
        kind: "intel",
        tier: tier.tier,
        importance: tier.tier === "must" ? "high" : "medium",
        dedupKey: `intel:${entry.id}`,
        title: entry.brief.slice(0, 120),
        summary: message.slice(0, 200),
        evidence: [
          entry.source,
          `intel_tier:${tier.reason}`,
          `ctx=${readSharedContext(entry.actorId).version}`,
          ...(entry.judgment?.reason ? [entry.judgment.reason] : []),
          ...entry.refs,
        ]
          .filter(Boolean)
          .slice(0, 8),
        directText: message,
        createdAt: Date.now(),
        ...(entry.judgment?.expiresAt !== undefined || entry.expiresAt !== undefined
          ? { expiresAt: entry.expiresAt ?? entry.judgment?.expiresAt }
          : {}),
        source: "intel_service",
      });
      if (
        decision.verdict === "delivered" ||
        decision.verdict === "merged" ||
        decision.verdict === "deferred"
      ) {
        return "delivered";
      }
      if (decision.verdict === "suppressed" || decision.verdict === "silenced" || decision.verdict === "expired") {
        return "dropped";
      }
      return "retry";
    },
  });
  intelService.start();
  console.log("[Bootstrap] 情报链路已装配（统一闸口 + 面板 + 判断/成稿两段模型；巡检 60s）");

  // ─── 用户邮箱盯梢（MailWatch）───
  // IMAP 轮询（自适应节奏）→ 营销过滤 → 原文入池（说不说交给模型判断）：
  //   非营销邮件 → 情报链路（模型判断 now/later/never，见上）；票务邮件另交日程桥。
  //   全部邮件   → message-hub 落库（platform=email，进消息中心统计）。
  // 财务实时通道（2026-09-18）：账单/支付类新邮件 → isBillRelatedMail 粗筛 →
  //   ingestText（LLM 抽取 + 指纹去重 + 入账，入账后经 setOnIngested 轻提醒）。
  //   这是"后台自动获取财务数据"里延迟最低的通道（邮件到达即入账，秒~分钟级）；
  //   浏览器拉取通道（FinanceBillAutoFetchService）负责兜底对账，两者靠幂等键互补。
  // MAIL_WATCH_ENABLED=0 或配置不齐时 start() 如实 no-op，状态查 mailWatch.statusFor(actorId)。
  // 票务/日历邮件 → 日程物化桥（2026-09-25）：粗筛命中才解 MIME（ICS 附件直取 +
  // 12306/出票/酒店模板规则），静默落 source=email 日程，一轮汇总一条轻提醒。
  const mailScheduleBridge = new MailScheduleBridge({
    tasks: scheduleTaskService,
    notify: (intent) => proactivityHub.submitIntent(intent),
    // 漏检埋点（2026-10-11）：预筛判定"像票务"但规则解不出结构化字段 → 记一条。
    // 只观测不改变行为；计数快照经 proactivityFabric.mailTicketMissStats 查询，
    // 用于评估"要不要为这一小撮开一次有边界的 LLM 兜底"。日志按 actor 归属便于排障。
    onMiss: (miss) => {
      app.log.warn(
        `[mail-ticket] 疑似票务邮件未识别（漏检埋点）：reason=${miss.reason} ` +
          `from=${miss.from} subject=${miss.subject} bodyChars=${miss.bodyChars}`,
      );
    },
  });
  // 账单/快递汇总台账（2026-11-13）：邮件与短信识别出的条目汇到一处，
  // 提供"这个月账单多少钱""快递单号/取件码是多少"的查询面。
  // emit 闭包晚绑定（sensorKernel 在下方才创建）——台账先可用，信号出口后接。
  const billParcelLedger = new BillParcelLedger({ dataPath: getDataDir() });
  billParcelLedger.load();
  const billParcelIngest = new BillParcelIngestService({
    ledger: billParcelLedger,
    emit: (signal) => emitBillParcel?.(signal),
    // 主动汇报（2026-11-13 建，2026-11-19 抽成可测模块）：识别到新的账单/快递
    // → BillParcelReactiveReporter 做冷却 + 文案 + 提案 → 走主动提案链路直接告知。
    // 这是「自动识别并汇总」闭环的最后一环：识别只进台账，用户是不知道的。
    //
    // 节奏差异（在 reporter 内实现，注释见该模块）：
    //   - 快递 = 时效刚需 → high + 10min 冷却；
    //   - 账单 = 汇总型 → medium + 6h 冷却，真正的汇总口径交给台账与工具。
    onMatched: (info) => billParcelReporter.report(info),
    // 快递追踪接线（2026-12-13）：**接在台账去重之前**——同一单号的后续短信
    // （「已签收」「已入柜」）也会到这里，追踪据此并入状态；没有单号的取件通知
    // 会把取件码补给唯一的待取运单。追踪没配数据源时也照样建记录（界面可见），
    // 只是查不到轨迹——绝不让快递信息因为没 key 就消失。
    onParcelSignal: (signal) => {
      const tracking = parcelTrackingRef.current;
      if (!tracking) return;
      const outcome = tracking.ingestSignal({
        actorId: signal.actorId,
        trackingNo: signal.trackingNo,
        pickupCode: signal.pickupCode,
        carrier: signal.carrier,
        text: signal.text,
        at: signal.at,
        source: signal.source === "email" ? "email" : signal.source === "notification" ? "notification" : "sms",
        ledgerEntryId: signal.ledgerEntryId,
      });
      // 被动短信推断出状态变化：同样交给汇报器（与扫描共用「每状态只推一次」）
      if (outcome?.statusChanged && outcome.record && outcome.previousStatus) {
        parcelStatusReporterRef.current?.report([{
          actorId: signal.actorId,
          record: outcome.record,
          previousStatus: outcome.previousStatus,
        }]);
      }
    },
  });
  // 订阅自动发现（2026-12-08）：绑定邮箱后扫描订阅/收据类邮件 → 写订阅台账 +
  // 账单台账「订阅续费」流水。晚绑定到 MailWatch 的两个回调里（先声明后赋值）。
  let subscriptionMailScan: SubscriptionMailScanService | null = null;
  const mailWatch = new MailWatchRegistry({
    env: process.env,
    // 单机装机（未开周界鉴权）允许"没带身份"的授权码提交认给本机唯一账号；
    // 云端多租户必须带身份，否则凭据不知道绑给谁
    allowAnonymousFallback: !isAccessAuthRequired(),
    messageHub: messageHubService,
    // 账单/快递识别：邮件侧与短信侧共用同一套规则与台账（2026-11-13）
    billParcel: billParcelIngest,
    // 订阅自动发现（2026-12-08）：新邮件先过一遍订阅抽取（早于营销/noise 短路），
    // 绑定邮箱成功后自动扫最近的订阅收据邮件。闭包晚绑定：扫描服务在下面才创建。
    onSubscriptionMail: (mail) => {
      void subscriptionMailScan?.ingestMail(mail);
    },
    onAccountBound: (actorId) => {
      void subscriptionMailScan?.scanActor(actorId, { force: true });
    },
    // 生产 IMAP 客户端（imapflow，每轮 poll 新建连接用完即弃）。此前从未注入——
    // 邮件链即使填了授权码也会「running=true 但空转」（2026-10-01 补接线）。
    // cfg 由 service 每轮传入（含运行时 applyPass 设置的授权码）。
    clientFactory: (cfg) => createImapflowClient(cfg),
    onNewMessage: (mail, classification) => {
      // 财务实时入账：账单/支付类邮件直接喂给财务抽取链路（fire-and-forget，
      // 失败只记日志不打断盯梢；是否真有交易由 ingestText 的 LLM 抽取如实判断）
      if (isBillRelatedMail({ from: mail.from, subject: mail.subject, text: mail.textSnippet ?? "" })) {
        const billText =
          `发件人: ${mail.from}\n主题: ${mail.subject}\n时间: ${mail.date ?? ""}\n正文:\n${mail.textSnippet ?? ""}`;
        void financeIngestService
          .ingestText(mail.actorId, billText)
          .then((r) => {
            if (r.ok) {
              app.log.info(`[mail-watch] 账单邮件已自动入账（${mail.from}）: ${r.message}`);
            }
          })
          .catch((e) => {
            app.log.warn(`[mail-watch] 账单邮件自动入账失败（忽略）: ${e instanceof Error ? e.message : String(e)}`);
          });
      }
      // 票务/日历提取支路 + 提醒闸门（2026-10-05 邮箱=信息采集定调）：
      // 提取先于闸门完成——邮件一旦成功识别为票务/预订（哪怕草稿全被时间闸
      // skipped，如过期票），就不再当场 high 打扰：提醒交给日程策略层按事件
      // 时间自动排（前晚备忘/出发预留），桥内那条 medium 汇总保留。
      // 未识别为票务的（验证码/账单/航班延误类模板未命中）保持原闸门当场提醒。
      void (async () => {
        let ticketReport: MailScheduleSyncReport | null = null;
        try {
          ticketReport = await mailScheduleBridge.onMail(mail);
          if (ticketReport && ticketReport.created + ticketReport.updated + ticketReport.cancelled > 0) {
            app.log.info(
              `[mail-watch] 票务邮件已同步日程（${mail.subject}）: +${ticketReport.created} ~${ticketReport.updated} -${ticketReport.cancelled}`,
            );
          }
        } catch (e) {
          app.log.warn(`[mail-watch] 票务邮件日程提取失败（忽略）: ${e instanceof Error ? e.message : String(e)}`);
        }
        // 邮件情报入口统一收编（2026-12-10）：不再直调 intelService.ingestMail，与
        // 短信/通话一样走「内核 feeder → 信号桥 → 情报链」唯一链路（闸口/去重/
        // 墓碑/统一管道全共用）。票务已由日程桥接管的邮件仍进 SourceStore 检索，
        // 但带 intelSkip 免进情报判断——提醒由日程策略层按事件时间排，防两头说。
        emitMailWatch?.(
          buildMailSignal(mail, classification.importance, {
            intelSkip: suppressMailInterrupt(ticketReport),
          }),
        );
      })();
      // 动态页事件驱动刷新：IDLE 收到的新邮件已落 sourceStore，广播后客户端立即重拉，
      // 不再依赖页面 2 分钟空闲刷新。广播失败不影响邮件处理主链路。
      try {
        wsConnectionRegistry.trySend(
          mail.actorId,
          JSON.stringify({
            type: ServerEventType.DynamicsUpdated,
            payload: { source: "mail", at: new Date().toISOString() },
          }),
        );
      } catch {
        /* 广播失败忽略 */
      }
    },
  });
  subscriptionMailScan = new SubscriptionMailScanService({
    mailWatch,
    subscriptions: subscriptionAuditService,
    ledger: billParcelLedger,
    logger: (level, message) => {
      if (level === "warn") app.log.warn(`[subscription-mail-scan] ${message}`);
      else app.log.info(`[subscription-mail-scan] ${message}`);
    },
  });
  // 手机本机会员短信直读（2026-12-08）：不依赖邮箱，直接读短信库里的
  // 会员/续费/扣款短信；手机上线时自动扫，订阅页也可手动触发。
  subscriptionDeviceScanRef = new SubscriptionDeviceScanService({
    phone: phoneBridgeCoordinator,
    subscriptions: subscriptionAuditService,
    ledger: billParcelLedger,
    logger: (level, message) => {
      if (level === "warn") app.log.warn(`[subscription-device-scan] ${message}`);
      else app.log.info(`[subscription-device-scan] ${message}`);
    },
  });
  // P2 邮箱自动接入（2026-10-01，2026-11-02 改逐账号）：注册登录留下的邮箱逐个接线
  // （host 按域映射、actorId=该账号）。env 显式配置的部署方邮箱优先不覆盖；IMAP 授权码
  // 仍需每个用户自己填一次（服务端无从得知，状态如实报等待授权码）。
  try {
    mailWatch.attachAutoAccounts(resolveAutoMailAccounts(agentAccountService));
  } catch (err) {
    console.log(`[Bootstrap] 邮箱自动接入失败（忽略）: ${err}`);
  }
  mailWatch.start();
  const mailAccounts = mailWatch.list();
  console.log(
    `[Bootstrap] 邮箱盯梢：已挂 ${mailAccounts.length} 个账号，起盯 ${mailWatch.runningCount()} 个` +
      (mailAccounts.length > mailWatch.runningCount() ? "（其余等待用户在设置页填授权码）" : ""),
  );

  // ─── ICS 日历订阅轮询（2026-09-24，「日程零手工」外部信源）───
  // 拉取用户配置的 .ics 订阅链接 → RFC5545 子集解析 → 事件键 diff →
  // 自动落成 source=ics 的日程（新增/改期/取消反向同步），变更走一次汇总提醒。
  // ICS_SUB_ENABLED=0 或未配 ICS_SUB_URLS 时 start() 如实 no-op，状态查 icsSubscriptionService.status()。
  const icsSubscriptionService = new IcsSubscriptionService({
    config: readIcsWatchConfig(process.env),
    tasks: scheduleTaskService,
    notify: (intent) => proactivityHub.submitIntent(intent),
  });
  icsSubscriptionService.start();
  {
    const icsStatus = icsSubscriptionService.status();
    console.log(
      `[Bootstrap] ICS 日历订阅 ${icsStatus.enabled && icsStatus.feeds.length > 0 ? `已启动（${icsStatus.feeds.length} 个订阅源，每 ${icsStatus.pollSec}s）` : "未启用（ICS_SUB_ENABLED/ICS_SUB_URLS）"}`,
    );
  }

  // ─── 财务账单后台自动拉取（2026-09-18，"系统后台自动获取财务数据"）───
  // 双模式调度：准实时（FINANCE_BILL_AUTO_FETCH_INTERVAL_MIN>0，每 N 分钟拉增量，
  // 下限 10 分钟防支付宝风控）或 每日定点（默认 21 点）。用用户支付宝登录态
  // （Cookie 双门禁同购物域）拉交易明细 → 确定性 id 幂等去重 → 仅新增入账 →
  // 有新增时轻提醒。秒~分钟级的"实时"主力是上面的账单邮件通道（邮件到达即入账），
  // 本服务负责登录态全量兜底对账。开关按账号：只有用户自己开启（finance.bills.auto_fetch
  // =on，或部署方用 FINANCE_BILL_AUTO_FETCH_ACTORS 点名）才进调度，
  // FINANCE_BILL_AUTO_FETCH_ENABLED=0 是部署级一键停摆；finance.bills.sync_now 仍可手动拉一次。
  const financeBillAutoFetch = new FinanceBillAutoFetchService({
    browserSessions: browserSessionService,
    financeDeepService,
    fetcher: createPlaywrightAlipayBillFetcher(browserSessionService),
    logger: (level, message) => app.log[level](message),
    onSynced: (actorId, summary) => {
      if (summary.added <= 0) return;
      proactivityHub.submitIntent({
        actorId,
        kind: "life_reminder",
        importance: "low",
        title: "账单已自动同步",
        summary:
          `支付宝账单自动同步完成：新增 ${summary.added} 笔入账` +
          `${summary.duplicates > 0 ? `（另有 ${summary.duplicates} 笔已存在，未重复记账）` : ""}。` +
          `消费统计与预算进度已更新。像管家顺手记完账一样轻描淡写提一句即可，不必展开。`,
        mode: "speak",
        source: "finance",
      });
    },
  });
  financeBillAutoFetch.start();
  toolRegistry.register(
    "finance.bills.sync_now",
    async (input: Record<string, unknown>, context: ToolContext) => {
      void input;
      const actorId = resolveActorId(context);
      const result = await financeBillAutoFetch.runNow(actorId);
      if (!result.ok) {
        return {
          ok: false,
          error: result.error,
          hint:
            "后台自动拉取需要：用户在网页登录支付宝后导入 Cookie（siteId=alipay）并授权 agentAllowed。" +
            "在此之前可让用户直接粘贴账单导出文本（finance 的 action=import 支持自动识别）。",
        };
      }
      return {
        ok: true,
        added: result.added,
        duplicates: result.duplicates,
        summary:
          `支付宝账单同步完成：新增 ${result.added} 笔` +
          `${result.duplicates > 0 ? `，${result.duplicates} 笔已存在未重复入账` : ""}` +
          `${result.note ? `（${result.note}）` : ""}`,
      };
    },
  );
  const financeAutoFetchStatus = financeBillAutoFetch.status();
  console.log(
    `[Bootstrap] 财务账单自动拉取 ${
      !financeAutoFetchStatus.enabled
        ? "已被部署级开关关掉（FINANCE_BILL_AUTO_FETCH_ENABLED=0）"
        : financeAutoFetchStatus.mode === "interval"
          ? `调度就绪（准实时：每 ${financeAutoFetchStatus.intervalMin} 分钟），已开启账号 ${
              financeBillAutoFetch.listEnrolled().length
            } 个`
          : `调度就绪（每日 ${financeAutoFetchStatus.hour} 点），已开启账号 ${
              financeBillAutoFetch.listEnrolled().length
            } 个`
    }；用户可用 finance.bills.auto_fetch 自助开关（需已导入支付宝 Cookie）`,
  );
  // 账号级开关：后台拉账单用的是用户自己的支付宝登录态，开不开由于他本人决定，
  // 部署方只留 env 硬闸。status/on/off 三个动作都只作用于当前请求的 actor。
  toolRegistry.register(
    "finance.bills.auto_fetch",
    async (input: Record<string, unknown>, context: ToolContext) => {
      const actorId = resolveActorId(context);
      const action = String(input.action ?? "status").trim().toLowerCase();
      const num = (v: unknown): number | undefined =>
        v == null || !Number.isFinite(Number(v)) ? undefined : Number(v);
      if (action === "on" || action === "off") {
        const r =
          action === "on"
            ? financeBillAutoFetch.enroll(actorId, { intervalMin: num(input.intervalMin), hour: num(input.hour) })
            : financeBillAutoFetch.unenroll(actorId);
        if (!r.ok) return { ok: false, error: r.error };
        if (action === "off") {
          return { ok: true, enrolled: false, summary: "账单后台自动同步已关闭，之后不会再定时拉你的支付宝明细。" };
        }
        const st = financeBillAutoFetch.status(actorId);
        const me = st.actors.find((a) => a.actorId === actorId);
        const rhythm =
          (me?.intervalMin ?? st.intervalMin) > 0
            ? `每 ${(me?.intervalMin ?? st.intervalMin)} 分钟拉一次增量`
            : `每天 ${(me?.hour ?? st.hour)} 点拉一次`;
        return {
          ok: true,
          enrolled: true,
          summary:
            `账单后台自动同步已开启：${rhythm}。` +
            (st.enabled ? "" : "注意：部署侧的总开关当前是关的，到点不会执行。"),
        };
      }
      const st = financeBillAutoFetch.status(actorId);
      const me = st.actors.find((a) => a.actorId === actorId);
      if (!me?.enrolled) {
        return { ok: true, enrolled: false, summary: "账单后台自动同步当前是关闭状态。" };
      }
      const last = !me.lastRunAt
        ? "还没跑过"
        : me.lastOk
          ? `上次 ${me.lastRunAt} 成功，入账 ${me.lastAdded ?? 0} 笔`
          : `上次 ${me.lastRunAt} 失败：${me.lastError ?? "原因未记录"}`;
      const rhythm =
        me.intervalMin && me.intervalMin > 0 ? `每 ${me.intervalMin} 分钟` : `每天 ${me.hour} 点`;
      return {
        ok: true,
        enrolled: true,
        summary: `账单后台自动同步已开启（${rhythm}）；${last}。`,
      };
    },
  );

  // ─── 外部信源收编 × 跨源统一采集库（2026-10-10 扫描架构 P0）───
  // 此前外部信源（邮件/日历/财务）各扫各的、各存各的目录，产出不进 SensorKernel，
  // 导致：① 无"自己的数据库"无法跨源查询；② 无法跨源关联（邮件航班+日历行程+账单
  // 酒店）；③ 邮件链路挂了主系统不感知。这里把三者适配成 ProactiveSensor 收编进
  // 统一内核（调度/退避/水位/健康白送），并把内核信号汇聚进 SourceStore。
  // 单源回退：SENSOR_FABRIC_MAIL=0 / SENSOR_FABRIC_ICS=0 / SENSOR_FABRIC_FINANCE=0；
  // 整库回退：SENSOR_SOURCE_STORE=0。适配器只做形状转换，业务逻辑仍留在原服务。
  const sourceStore = new SourceStore({ dataPath: proactivityFabricPath });
  const phoneDataService = new PhoneDataService(phoneBridgeCoordinator, sourceStore, {
    // 短信同步 → 账单/快递识别（2026-12-03）：手机 SMS Provider 拉下来的记录
    // 以前只进 SourceStore，进不了「动态」页的快递/账单卡；这里把新同步到的
    // 短信喂给统一识别器，取件码/单号/金额就会落台账并刷新对应卡片。
    // 首次同步可能带出历史存量：只吃最近 7 天，避免把几个月前的快递全翻出来。
    onNewRecords: (actorId, kind, records, meta) => {
      // 通话记录：全量入库照旧；主动扫描只吃「动态新增的未接来电」。
      // 规则（首次不扫、只扫未接、只看最近 24h）集中在 missedCallScanSignals。
      if (kind === "call_log") {
        for (const signal of missedCallScanSignals(actorId, kind, records, {
          incremental: meta.incremental,
        })) {
          try {
            proactivitySensors.callLogFeeder(signal);
          } catch {
            /* 单条信号失败不影响通话记录入库与同步主链路 */
          }
        }
        return;
      }
      if (kind !== "sms") return;
      // 短信三条后续链路的取数窗口不同：
      //   - 账单/快递：只吃最近 7 天新增（历史存量不该重复入账）；
      //   - 票务/预约：提前预订的短信可能早于 7 天，放宽到 30 天，真正过期的事件
      //     由日程物化桥的时间闸拦掉（宁漏不误）；
      //   - 情报判断：只吃**当天**来信。首次全量同步/外部改动重扫会带出几十天的
      //     历史短信，旧短信（如云服务/运营商的未读提醒）会被当成新材料再推一遍。
      const billCutoff = Date.now() - 7 * 24 * 60 * 60_000;
      const scheduleCutoff = Date.now() - 30 * 24 * 60 * 60_000;
      const todayStart = new Date();
      todayStart.setHours(0, 0, 0, 0);
      const intelCutoff = todayStart.getTime();
      const scheduleDrafts: ReturnType<typeof extractSmsScheduleDrafts> = [];
      const intelSignals: Array<Parameters<typeof proactivitySensors.smsFeeder>[0]> = [];
      for (const signal of records) {
        if (signal.at < scheduleCutoff) continue;
        const payload = (signal.payload ?? {}) as Record<string, unknown>;
        if (payload.recordType !== "record") continue;
        const text = String(payload.body ?? "").trim();
        if (!text) continue;
        // 自己发出的短信（Android TYPE=2 / sent）不参与识别
        if (/^(2|sent|outbox|out)$/i.test(String(payload.direction ?? ""))) continue;
        const address = String(payload.address ?? "").trim();
        if (signal.at >= billCutoff) {
          try {
            billParcelIngest.ingest({
              actorId,
              source: "sms",
              text,
              at: signal.at,
              externalId: String(payload.id ?? signal.fingerprint),
            });
          } catch {
            /* 单条识别失败不影响其余短信与同步主链路 */
          }
          // 订阅扣款短信实时汇入（2026-12-08）：会员续费短信不需要等页面打开
          void subscriptionDeviceScanRef?.ingestSms(actorId, {
            body: text,
            atMs: signal.at,
            direction: String(payload.direction ?? ""),
            id: payload.id,
          });
        }
        try {
          // ① 票务/酒店/预约：确定性规则抽出结构化条目 → 落日程（source=sms）。
          // 抽出了结构（哪怕后续因过期被时间闸跳过）就不再交给判断模型，
          // 避免同一件事既进日程又被主动说一遍。
          const drafts = extractSmsScheduleDrafts({ address, text, atMs: signal.at });
          if (drafts.length > 0) {
            scheduleDrafts.push(...drafts);
            continue;
          }
          // ② 抽不出结构化条目、但确有生活信号的短信（到账/欠费/罚单/停电…），
          // 交给情报判断池：由模型决定现在说 / 稍后说 / 不说，不全量喂原始短信。
          // 只收当天来信（见上方 intelCutoff）：历史短信不再回炉重判重推。
          const verdict = assessSmsUsefulness(text);
          if (signal.at >= intelCutoff && verdict.useful && verdict.reason === "life_signal") {
            intelSignals.push({
              actorId,
              at: signal.at,
              fingerprint: `sms:intel:${signal.fingerprint}`,
              salience: "medium",
              delta: `短信 ${address || "未知号码"}：${redactOtp(text).slice(0, 160)}`,
              payload: {
                // 不冒充真实短信记录：动态页/对话上下文的短信卡只认 recordType=record，
                // 这条仅供情报链路判断，避免同一内容在卡片里出现两次。
                recordType: "sms_intel",
                from: address || undefined,
                address,
                text: redactOtp(text).slice(0, 300),
                sourceFingerprint: signal.fingerprint,
              },
            });
          }
        } catch {
          /* 单条提取失败不影响其余短信与同步主链路 */
        }
      }
      if (scheduleDrafts.length > 0) {
        void mailScheduleBridge.syncDrafts(actorId, scheduleDrafts).catch((e) => {
          app.log.warn(
            `[sms-schedule] 短信票务同步日程失败（忽略）: ${e instanceof Error ? e.message : String(e)}`,
          );
        });
      }
      for (const signal of intelSignals) {
        try {
          proactivitySensors.smsFeeder(signal);
        } catch {
          /* 单条信号失败不影响短信入库与同步主链路 */
        }
      }
    },
  });
  phoneDataServiceRef = phoneDataService;


  // 启动即清除采集库里已落库的验证码历史信号（2026-11-14 用户定稿「全部删除」：
  // 11-13 旧策略降级落库的验证码漏进了动态页 mail 区块）。须在 loadRecent 之前
  // 执行，重建的内存窗口才是干净的。
  try {
    const purged = purgeStoredOtpMailSignals(sourceStoreRoot(proactivityFabricPath));
    if (purged.removed > 0) {
      console.log(`[Bootstrap] 已清除跨源库中验证码历史信号 ${purged.removed} 条（${purged.files} 个分区文件）`);
    }
  } catch (e) {
    console.warn(`[Bootstrap] 验证码历史信号清理失败（忽略）：${e instanceof Error ? e.message : String(e)}`);
  }

  // ─── 共享发现层（2026-10-19，架构收口）───
  // 一条总线（SourceStore 的 finding 条目）+ 一个共同键（subject）+ 一个单开口闸
  // （composeBeforeOpen）。此前 GoalRunner / 夜间内省 / 感知规则桥 / 邮件 / 日历 /
  // 天气 / 财务 各写各的、各说各的，源数一涨就 N²；现在它们先把"发现"写进同一条
  // 总线，开口前统一读合成——"信息汇总、各自联系"由总线与实体倒排自然产生。
  // 目标侧的开口记账接 GoalBoard（goalId 上次开口跨重启仍有效），其余留内存。
  const discovery = new DiscoveryLayer({
    store: sourceStore,
    goalOpens: {
      lastOpenedAt: (subject) => goalBoard.get(subject)?.lastOpenedAt,
      markOpened: (subject, at) => goalBoard.noteOpened(subject, at),
    },
  });
  discoveryRef.current = discovery;
  // 顺嘴搭车出口接入共享发现层（2026-10-19 二期）：取货织入时也走同一道 composeBeforeOpen
  // （读走同主题他人发现并预留，不拼旁注）+ 取走即说出地结算预留。晚绑定：hub 早于 discovery 构造。
  proactivityHub.setDiscovery(discovery);
  if (!sensorFabricDisabled("ICS")) {
    sensorKernel.register(new IcsSensor({ fetchEventsSince: (since) => icsSubscriptionService.fetchEventsSince(since) }));
  }
  if (!sensorFabricDisabled("FINANCE")) {
    sensorKernel.register(
      new FinanceSensor(
        { getTransactions: (...args) => financeDeepService.getTransactions(...args) },
        () => {
          const cutoff = Date.now() - 7 * 24 * 60 * 60_000;
          return proactivityHub
            .exportActors()
            .filter((a) => a.lastInteractionAt >= cutoff)
            .map((a) => a.actorId);
        },
      ),
    );
  }
  // 手机授权源 24h 低频兜底（2026-12-10）：事件驱动（phone.data.changed / 上线
  // onSync）为主，这里只兜底事件丢失/重启场景。触发的是与事件驱动同一个
  // syncKind 入口 → SourceStore → feeder → 信号桥 → 情报链，无旁路、无双投。
  if (!sensorFabricDisabled("PHONE_FALLBACK")) {
    sensorKernel.register(
      new PhoneDataFallbackSensor({
        syncKind: (actorId, kind) => phoneDataService.syncKind(actorId, kind),
        onlineActorIds: () => phoneBridgeCoordinator.onlineActorIds(),
      }),
    );
  }
  // 内核 → SourceStore：所有信号（内线 + 外线）统一汇聚进"自己的数据库"
  sensorKernel.onSignal((signal) => sourceStore.feed(signal));
  // 订单流 feeder（2026-10-19）：MessageHubService.onInbound 里派生的 shopping
  // 信号从这里进内核。此刻起 onInbound 的派生开始生效（晚绑定闭环）。
  emitShoppingOrder = registerFeeder(sensorKernel, "shopping_orders", "shopping");
  // 账单/快递流 feeder（2026-11-13）：邮件与短信识别出的条目从这里进内核，
  // 汇入跨源采集库（SourceStore），"提到某单号/某笔金额的所有来源"可一次命中。
  emitBillParcel = registerFeeder(sensorKernel, "bill_parcel", "bill_parcel");
  // order.status：只读跨源库的订单状态查询（probe 判定 / 模型按需查）。
  // 只读工具，handoff 等待期不被 act_external 收缩拦下。
  registerOrderStatusTools(toolRegistry, { sourceStore });
  // bill_parcel.list / bill_parcel.summary：账单与快递汇总查询（2026-11-13）。
  // 查询面是台账（邮件+短信两条链路汇入的识别结果），不现打外部接口。
  registerBillParcelTools(toolRegistry, { ledger: billParcelLedger });
  console.log(
    `[Bootstrap] 跨源统一采集库 ${sourceStore.enabled() ? "已启用" : "已关闭（SENSOR_SOURCE_STORE=0）"}；` +
      `外部信源收编 mail=${!sensorFabricDisabled("MAIL")} ics=${!sensorFabricDisabled("ICS")} finance=${!sensorFabricDisabled("FINANCE")} subscription=${!sensorFabricDisabled("SUBSCRIPTION")}`,
  );
  // ─── 内容源动态接入（2026-12-01，Muse 对齐件）───
  // 信号桥：任何传感器/feeder 的内容类信号（finance/schedule/file/shopping/weather/
  // call_log，白名单与排他理由见 content-source-registry.ts）带自然语言 delta 自动进
  // 情报面板——传感器注册即接入，不必再各写开口旁路；闸口/判断/频控全在 intel 链。
  // 轮询注册表：无传感器的内容源（RSS/订阅页/API…）运行时 registerSource 即接入，
  // 游标落盘、按 cadence 拉取，失败退避重试。诊断面 GET /api/proactivity/intel-sources。
  const intelBridge = bridgeSensorKernelToIntel(sensorKernel, {
    ingest: (input) => intelService.ingest(input),
  });
  const contentSourceRegistry = new ContentSourceRegistry({
    dataPath: proactivityFabricPath,
    ingest: (input) => intelService.ingest(input),
    actors: () => {
      // 主动性资格只给登录账号：游客 inst_ 身份无推送/提醒数据（2026-12-07 定调）
      const ids = new Set(
        proactivityHub.exportActors().filter((a) => a.actorId.includes("@")).map((a) => a.actorId),
      );
      const primary = primaryActor();
      if (primary) ids.add(primary);
      return [...ids];
    },
  });
  contentSourceRegistry.start();
  console.log(
    "[Bootstrap] 内容源动态接入已装配（内核信号桥 → 情报面板；轮询源注册表 60s 巡检）",
  );
  // 思考档位学习（2026-11-12）：启动即加载历史延迟曲线，决定每个模型下发哪一档。
  // 换模型后「莫名变慢」的第一现场就在这里——隐性陷阱（不下发档位反而更慢）用
  // warn 级别打出来，别等用户抱怨才人肉排查。统计文件缺失/损坏都只降级为空表。
  try {
    initThinkingBudget();
    const budget = describeThinkingBudgetForStartup();
    console.log(budget.line);
    for (const trap of budget.traps) {
      console.warn(
        `[thinking-budget] 隐性档位陷阱：${trap.model} 不下发档位时首字 ${trap.noneP50}ms，` +
          `显式档位仅 ${trap.explicitP50}ms（${trap.ratio}x）。已强制显式下发，勿回退为「不传」。`,
      );
    }
  } catch (e) {
    console.warn(
      `[thinking-budget] 启动加载失败（忽略，按默认档运行）：${e instanceof Error ? e.message : String(e)}`,
    );
  }
  // 启动分段加载：把最近 N 天日分区重建进内存窗口 + 实体索引（对齐 Muse「扫进自己的库、
  // 随时可查」——重启后历史仍可跨源检索，不再"重启即失忆"）。延迟到启动完成后执行，
  // 避免同步读盘阻塞引导；只读不写。SENSOR_SOURCE_LOAD_DAYS=0 关闭。
  if (sourceStore.enabled() && sourceStore.loadDays() > 0) {
    const loadTimer = setTimeout(() => {
      try {
        const loaded = sourceStore.loadRecent();
        if (loaded > 0) {
          console.log(
            `[Bootstrap] 跨源库启动加载 ${loaded} 条历史信号（最近 ${sourceStore.loadDays()} 天）；` +
              `保留 ${sourceStore.retentionDays()} 天`,
          );
        }
      } catch (e) {
        console.warn(`[Bootstrap] 跨源库启动加载失败（忽略）：${e instanceof Error ? e.message : String(e)}`);
      }
    }, 1500);
    if (typeof loadTimer.unref === "function") loadTimer.unref();
  }

  // 短信/通话记录改为事件驱动（2026-12-08）：
  //   - 短信：Android ContentObserver 监听 content://sms → phone.data.changed →
  //     onPhoneDataChanged（registerWebSocketRoute 注入）→ 立即增量同步；
  //   - 授权/手机桥上线：PhoneBridgeCoordinator.onSync 里立即同步一次。
  // 不再装配分钟级定时轮询；旧 PHONE_DATA_SYNC_INTERVAL_MIN 一并废弃。

  // ─── Task 16 消费管家闭环装配（场景B）───
  // 工具执行成功 → hookBus tool.executed → 自动入账（finance-deep）
  // → 预算超支检测（life_reminder 单次提醒）→ 每月 1 日上月消费月报
  // （确定性数据 + 单次 LLM 总结，monthly_report kind）。
  const consumptionLedgerListener = new ConsumptionLedgerListener({
    financeDeepService,
    // 订阅盘点：月报末尾追加订阅盘点段（确认订阅/月成本/低使用率/疑似候选）
    subscriptionAudit: subscriptionAuditService,
    // 预算超支 → 经 ProactivityHub speak 闭环（life_reminder kind 频控）
    onBudgetAlert: (actorId, message) => {
      proactivityHub.submitIntent({
        actorId,
        kind: "life_reminder",
        importance: "medium",
        title: "预算超支提醒",
        summary: message,
        mode: "speak",
        source: "finance",
      });
    },
    // 月报生成完成 → monthly_report kind 推送
    onMonthlyReport: (actorId, reportText) => {
      proactivityHub.submitIntent({
        actorId,
        kind: "monthly_report",
        importance: "low",
        title: "上月消费月报",
        summary: reportText,
        mode: "speak",
        source: "finance",
      });
    },
    // 钱的月报（PRD §9）：同一个月度边界多推一条「{月份}账单小结好了」。
    //  - 触发复用本类既有的每日扫描 tick，不新起定时器；
    //  - 出口只走统一管道（proactivePipelineRef 晚绑定），不绕过仲裁/频控/触点；
    //  - kind 用 action.bill_parcel —— touchpoint-planner 的 SLOT_PREFERENCE 已把
    //    bill_parcel 排进「午间 → 下班 → 早安」，正是 §9 要的早安/午间槽；
    //  - 文案取 pushText：签名只吃月份数字，金额物理上进不了这条通知。
    monthStartExtraActors: () => billParcelLedger.actorIds(),
    onMonthStart: async (actorId, now) => {
      const digest = await buildMonthlyBillSummary(
        { ledger: billParcelLedger, subscriptionAudit: subscriptionAuditService },
        actorId,
        now,
      );
      if (digest.totals.count === 0 && digest.subscriptions.forecastCount === 0) return;
      const proposal = {
        proposalId: `monthly_digest:${digest.month}:${actorId}`,
        actorId,
        kind: "action.bill_parcel",
        tier: "social" as const,
        importance: "low" as const,
        dedupKey: `monthly_digest:${digest.month}:${actorId}`,
        title: `${digest.monthLabel}账单小结`,
        summary: digest.pushText,
        evidence: [
          "monthly_digest",
          `month:${digest.month}`,
          `count:${digest.totals.count}`,
          `complete:${digest.complete}`,
        ],
        // 推送正文就是这一句：通知里不出现任何金额（§9 硬要求）
        directText: digest.pushText,
        createdAt: now.getTime(),
        source: "finance",
        subject: "账单月报",
        notifyOptions: [{ action: "acknowledge" as const, label: "知道了" }],
      };
      const pipeline = proactivePipelineRef.current;
      if (pipeline) pipeline.submitProposal(proposal);
      else console.log(`[Bootstrap] 月度小结暂无法投递（管道未就绪）actor=${actorId}`);
    },
    // 单次 LLM 总结（与 ProactivityHub llmComplete 同模式，克制调用）
    llmComplete: externalChat?.isEnabled()
      ? async (prompt) => {
          let full = "";
          await externalChat!.streamCompletion(
            `finance-report-${Date.now()}`,
            { text: prompt },
            (delta: string) => {
              full += delta;
            },
            undefined,
            {
              systemPromptOverride: prompt,
              ephemeralTurn: true,
              disableThinking: true,
              maxThreadMessages: 0,
            },
          );
          return full;
        }
      : undefined,
  });
  consumptionLedgerListener.subscribe(hookBus);
  consumptionLedgerListener.start();

  // 订阅续费提醒不在这里装配（2026-12-13 改事件驱动）：传感器必须在管道之后注册——
  // 注册即采，提交出口得先就绪。见下方「订阅续费提醒」一段。

  // ─── 账单管理装配（订阅与财务清理）───
  // 每日扫描：到期前 3 天 / 已逾期 → life_reminder 主动提醒（同一到期日单次）；
  // 缴费经 pay_bill 工具入账联动预算，不占扫描。
  billManagementService.setOnBillReminder((actorId, message) => {
    proactivityHub.submitIntent({
      actorId,
      kind: "life_reminder",
      importance: "medium",
      title: "账单到期提醒",
      summary: message,
      mode: "speak",
      source: "finance",
    });
  });
  billManagementService.start();

  // ─── 统一主动性管道装配（docs/proactivity-architecture.md §4）───
  // 触发源只提交提案；管道承担 去重 → 仲裁（过期/负反馈抑制/静默择时/分层预算/在场择时，
  // 纯规则零 LLM）→ 投递（全部在线设备 fan-out 直推，两端离线升级手机推送）→ outcome 回传自适应冷却。
  // 频控与 hub 共用 proactivityGovernor（单一预算口径）；known actor 状态随管道落盘重启恢复，
  // 重启后 hub 才能在用户开口前自主发起问候。
  // 消息 outbox（2026-12-11，对齐 Muse「消息即历史」）：所有主动消息先落这条账，
  // 再让各通道（WS/手机推送）读同一条冻结正文；通知只是消息的外壳。
  // 放在推送服务之前：提醒/任务回执等直接推送也要先有消息行。
  const proactiveMessageOutbox = new MessageOutbox(
    join(getDataDir(), "proactivity", "outbox.json"),
  );
  const proactivePushService = new MobilePushService({
    registryPath: join(getDataDir(), "proactivity", "push-tokens.json"),
  });
  // 对话历史落账管线（2026-12-13 统一出口，见 proactivity/history-landing.ts）：
  // 主动管道、离线事件镜像、到点提醒、直接推送出口、任务完成留底——所有「消息进
  // 对话历史」都走 getHistoryLanding() 这同一个实例，幂等与「进不进模型线程」的
  // 口径只在这一处管。这里接入模型对话线程写入器（Agent 主动说过的话才进线程）。
  attachHistoryThread((entry) => {
    getChatThreadStore().appendAssistantFollowup(
      resolvePrimaryChatSessionId(entry.actorId),
      undefined,
      entry.text,
    );
  });
  /**
   * 推送 → 对话留痕（2026-12-03 用户定调）：只要一条消息要弹系统通知，它就必须
   * 同时进入 Agent 的对话线程与聊天记录（WAL）——通知栏只是同一句话的另一种
   * 呈现，不是第二条通道。2026-12-13 起顺序改为「先落库、再推送」（对齐主流 IM）：
   * 推送成不成功、有没有推送通道，都不影响消息已经存在于聊天记录里。
   *
   * 不镜像的三类（内容已经在对话里，再写就是双泡）：
   *  - `event`：WS 事件的离线镜像（聊天回复 / 明日预览 / 卡片），原事件已落线程；
   *  - `silent`：卡片/看板状态同步，本来就只写穿不弹通知；
   *  - `task`：任务结果全文已由 appendTaskRecord 落线程（推送只是摘要）。
   */
  async function pushWithChatMirror(input: PushInput): Promise<PushAttemptResult> {
    // I1：先落消息行，再通知。提醒/任务回执等直接推送也遵守同一条不变量。
    const mirrorText = String(input.body ?? "").trim();
    const shouldMirror =
      !input.skipChatMirror && !input.silent && !input.event && input.kind !== "task" && input.kind !== "evening_digest" && !!mirrorText;
    const outboxMessageId = `pm_push_${input.stableKey ?? input.deliveryId}`;
    // 先落库，再推送（2026-12-13，对齐主流 IM「消息与通知分离」）：消息先进入对话
    // 线程 + WAL，之后才去弹系统通知。有没有推送通道、推送成不成功，都不影响
    // 「这条消息已经存在于聊天记录里」。同一 messageId 只落一条（管线幂等）。
    if (shouldMirror) {
      getHistoryLanding().land({
        actorId: input.actorId,
        messageId: `push-${input.stableKey ?? input.deliveryId}`,
        text: mirrorText,
        kind: input.kind,
        thread: true,
        source: "push_delivered",
      });
    }
    if (shouldMirror) {
      proactiveMessageOutbox.record({
        messageId: outboxMessageId,
        actorId: input.actorId,
        topicId: `push:${input.kind}`,
        kind: input.kind,
        title: input.title,
        text: mirrorText,
        importance:
          input.importance === "critical" || input.importance === "high" || input.importance === "medium"
            ? input.importance
            : "low",
        channel: "mobile_push",
      });
    }
    const result = await proactivePushService.push(input);
    if (!result.ok) {
      if (shouldMirror) proactiveMessageOutbox.markAttempt(outboxMessageId, "mobile_push", input.deliveryId, String(result.reason ?? ""));
      // 推送只是通知外壳：失败不影响消息已经在对话历史里。返回失败，调用方的
      // 升级链（短信 / 微信）照常继续尝试触达。
      return result;
    }
    if (shouldMirror) proactiveMessageOutbox.markDelivered(outboxMessageId, { channel: "mobile_push", deliveryId: input.deliveryId });
    // 对话留痕已在推送之前完成；幂等命中（同一件事已推过）时管线同样只落一条。
    return result;
  }
  // 离线事件统一镜像（2026-11-26）：聊天回复 / 卡片 / 看板在手机端不在线时
  // 经厂商 push 的 data-only 写穿，客户端冷启动再按 WAL 历史补齐。
  // 只认白名单事件，在线手机端不镜像，同一稳定键 10 分钟内不重复推。
  // 没有推送通道时不弹窗，消息仍经同一条落账管线进对话历史。
  const offlineEventPusher = createOfflineEventPusher({
    push: (input) => proactivePushService.push(input),
    hasChannel: (actorId) => proactivePushService.hasChannel(actorId),
    historyLanding: getHistoryLanding(),
  });
  wsConnectionRegistry.onOfflineEvent = (actorId, data, mobileDelivered) =>
    offlineEventPusher.handle({ actorId, data, mobileDelivered });
  eveningDigestScheduler.start();
  app.log.info("[EveningDigest] 晚间 digest 调度器已启动（手机优先投递已就绪）");
  // 推送 token 死亡 → 闭环自愈（2026-11-24 实际事故：token 被回执清掉后，
  // 客户端不知道要重新上报，离线推送从此 no_registered_token 静默瘫痪）。
  // 清 token 的瞬间向该 actor 的在线设备下发 push.re_register，客户端清掉
  // 本地注册状态并重新申请/上报 token。
  proactivePushService.onTokenPruned = (actorId, provider) => {
    try {
      wsConnectionRegistry.trySend(
        actorId,
        JSON.stringify({
          type: ServerEventType.PushReRegister,
          payload: { provider, reason: "dead_token_pruned" },
        }),
      );
      console.log(`[MobilePushService] token 被清，已通知 ${actorId} 重注册 provider=${provider}`);
    } catch (err) {
      console.warn(`[MobilePushService] push.re_register 下发失败 actor=${actorId}: ${err}`);
    }
  };
  // 任务完成系统推送端口就绪（agentCore / 定时任务共用同一晚绑定句柄）。
  //
  // 出口统一（2026-12-03，对齐 Muse「一个主聊天」）：任务结果不再自己调厂商推送，
  // 而是作为一条提案进管道——于是它和别的主动消息共享同一套「说过没有 / 间隔 /
  // 事由冷静期 / 落历史」语义。此前这条路完全绕过频控：任务跑完就推，不入历史、
  // 不查重，用户看到的就是「通知里有一句话，对话里翻不到」。
  taskCompletionPushRef.fn = (input) => {
    if (input.onlineDelivered) return; // 在线已送达 → 不重复弹
    const summary = taskCompletionPushSummary(input.text);
    const dedupKey = `taskdone:${input.actorId}:${summary.slice(0, 40)}`;
    proactivePipelineRef.current?.submitProposal({
      proposalId: `p_taskdone_${Date.now().toString(36)}`,
      actorId: input.actorId,
      kind: "agent_task",
      // 用户点名要的事（他让 Agent 跑的任务）→ 必达层：不排队等触点、不被间隔闸压住
      tier: "must",
      importance: input.ok === false ? "high" : "medium",
      dedupKey,
      topicId: `task:${dedupKey}`,
      title: input.ok === false ? "任务没跑成" : "任务跑完了",
      summary,
      directText: summary,
      evidence: ["task_completion", `ok=${input.ok !== false}`],
      createdAt: Date.now(),
      source: "agent_task",
    });
  };
  // ─── 动作意图服务（2026-11-13「通知即界面」）───
  // 通知栏按钮的唯一真相源：签发一次性 HMAC token、验签、幂等执行、落审计。
  // 聊天卡按钮与通知栏按钮共用**同一个 intent**——两个渲染面，同一套语义与审计。
  // 签名密钥落 data/secret/action-intent.key（跨重启稳定：通知可能几小时后才被点开，
  // 服务重启不该让用户手里的按钮失效）。
  const actionIntentService = new ActionIntentService({
    store: new ActionIntentStore(join(getDataDir(), "proactivity", "action-intents.json")),
    secret: loadActionIntentSecret(join(getDataDir(), "secret", "action-intent.key")),
  });
  // 到点提醒的「完成 / 15 分钟后」两键经此晚绑定（见 setReminderHandler 处）
  reminderActionIntentsRef.current = actionIntentService;
  // 跨端消除（2026-11-23 通知闭环 M1）：一处点了按钮，向该账号全部在线设备广播，
  // 其他设备收起同一条还带按钮的通知（客户端 LocalNotificationService.dismissIfPending；
  // 已变成回执的那条不动）。不复用 card.update：后者按 messageId 换对话卡，键不同。
  // 服务构造早于这里的装配，经 setOnExecuted 回填（与 reminderActionIntentsRef 同为晚绑定）。
  actionIntentService.setOnExecuted(({ intent, actionId, result }) => {
    wsConnectionRegistry.trySend(
      intent.actorId,
      JSON.stringify({
        type: "action_intent.resolved",
        payload: {
          intentId: intent.intentId,
          ...(intent.deliveryId ? { deliveryId: intent.deliveryId } : {}),
          actionId,
          ok: result.ok,
          message: result.message,
        },
      }),
    );
  });
  // 助手动态台账：action.* 代办提案投递成功后落一条记录，右侧面板「助手动态」卡读取
  const agentActivityStore = new AgentActivityStore(
    join(getDataDir(), "proactivity", "activities.json"),
  );
  // ─── 计划推进（2026-09-24，对标 Muse 大目标模式）+ 行为审计时间线 ───
  // plan 型目标拆步 → 逐步派后台任务（agentCore.dispatchBackgroundTask）→
  // TaskHub 终态回调自动推进下一步；外部副作用步骤转「等你确认」（敏感动作分级闸）。
  // 成本治理（2026-10-01）：goal 步骤是全量后台 agent 任务、不占社交预算，
  // 是主动性链路唯一可能失控的 LLM 花费口——三层闸：
  //   ① 每日派发上限 PROACTIVITY_GOAL_DAILY_BUDGET（默认 24）——超出返回 null，
  //     步骤停在 todo（goal-planner 如实标注「预算超限」）
  //   ② 轻步骤通道（总结/整理类，goal-planner.isLightStep）按小预算快档派发
  //   ③ token 审计单列 goal_plan_stage（usage 台账可见主动性执行成本）
  const goalDailyBudget = (() => {
    const raw = process.env.PROACTIVITY_GOAL_DAILY_BUDGET;
    const n = raw ? Number.parseInt(raw, 10) : NaN;
    return Number.isFinite(n) && n > 0 ? n : 24;
  })();
  const goalLaneState = { day: "", dispatched: 0 };
  const goalLaneEnabled = () => process.env.GOAL_PLAN_LIGHT_LANE !== "0";
  const goalPlanner = new GoalPlanner({
    goalBoard,
    launchTask: (input) => {
      const today = new Date().toISOString().slice(0, 10);
      if (goalLaneState.day !== today) {
        goalLaneState.day = today;
        goalLaneState.dispatched = 0;
      }
      if (goalLaneState.dispatched >= goalDailyBudget) {
        console.warn(
          `[GoalPlanner] 当日 goal 步骤派发已达上限 ${goalDailyBudget}（PROACTIVITY_GOAL_DAILY_BUDGET），步骤保持待办`,
        );
        return null;
      }
      const taskId = agentCore.dispatchBackgroundTask(input.actorId, {
        ...(input.sessionId ? { sessionId: input.sessionId } : {}),
        goal: input.goal,
        source: "goal_plan",
        auditStage: "goal_plan_stage",
        ...(input.light && goalLaneEnabled()
          ? { turnPlan: { budget: 2, capabilities: ["full"], tier: "flash" } }
          : {}),
      });
      if (taskId) goalLaneState.dispatched += 1;
      return taskId;
    },
    recordActivity: (input) => {
      agentActivityStore.record({
        actorId: input.actorId,
        kind: "action.plan",
        title: input.title,
        summary: input.summary,
        ...(input.status ? { status: input.status } : {}),
        dedupKey: `plan-notify:${input.actorId}:${input.title}:${input.summary}`,
      });
    },
  });
  goalPlanner.attachTaskHub(getTaskHub());
  goalPlanner.reconcile(getTaskHub());
  capabilityModuleDeps.goalPlanner = goalPlanner;

  // ─── 在办目标进对话面（2026-10-19 三层尺度架构 · P0-A）───
  // 此前 goal 只在 proactivity 侧存在，prompt 层 grep 零命中：用户在对话里说
  // "下周去三亚"，当轮答完就蒸发；用户问"那事怎么样了"只能靠记忆模糊召回。
  // 这里把活跃目标摘要（前 3 条）接进动态层，每轮 ≈100 tokens。
  agentCore.setActiveGoalsProvider((actorId) =>
    buildActiveGoalsPromptBlock({ goalBoard, goalPlanner, actorId }),
  );

  // ─── 待办的权威读取（2026-11-12 写入收敛配套）───
  // 待办权威源是 agentic_memory.db#commitments（状态机 + 截止时间）；
  // 原先读的 KV memory_open_loops / memory_commitments 已停写，这里换掉读路径。
  agentCore.setCommitmentsProvider((actorId) => buildCommitmentPrompt(actorId) ?? null);

  // ─── 提醒触达回执（统一回执层，2026-11-30）───
  // 弹窗/推送已送达的提醒从台账渲染成回执块进对话 prompt：待办块说"还有什么没办"，
  // 回执块说"哪些已经送达过"，主动推送/对话都不再把已触达提醒当未完成事项重提。
  agentCore.setDeliveryReceiptProvider(
    (actorId) =>
      renderDeliveryReceiptBlock(reminderDeliveryLedger.recentDeliveredLines(actorId)) ?? null,
  );

  // ─── 会话级任务计划（2026-10-19 三层尺度架构 · P0-B）───
  // TaskPlan 是三层尺度里的中间层：单次多步任务、会话内可续跑、完成即归档。
  // 存储独立（data/session-plans/），绝不进 goals.json——短任务会冲爆长期台账，
  // 而那里是每轮注入的数据源。进程级单例，工具层 getTaskPlanStore() 直取。
  initTaskPlanStore({ dataPath: getDataDir() });

  // ─── 等待步的客观探测（2026-10-19 handoff · checkMode=probe）───
  // 把执行权交给用户后，「他做完了」有两种收回方式：他自己点（已接），或客观
  // 事实已经到了（订单/日程/文件）。后者只能由代码定期查——零 LLM 决策，查到即
  // resume，然后起一轮受控续跑（只做下一步，不重播全表）。
  // 关：PLAN_PROBE_RUNNER_ENABLED=0。
  {
    const planStore = getTaskPlanStore();
    if (planStore) {
      const planProbeRunner = new TaskPlanProbeRunner({
        store: planStore,
        // tick 15s：登录墙探测（步级 gap 12s）要跟得上用户扫码的速度；
        // 其它 probe 步仍受 5min 步级 gap 约束，tick 提频只是扫描，不增外部调用。
        intervalMs: 15_000,
        executeProbe: async ({ actorId, sessionId, tool, args }) => {
          const res = await toolRegistry.execute(tool, args ?? {}, {
            sessionId,
            userId: actorId,
          } as ToolContext);
          return { ok: res.ok, result: res.result };
        },
        onResumed: ({ actorId, sessionId, step, nextStep }) => {
          const prompt = nextStep
            ? `（计划续跑：第「${step.title}」步已确认完成，继续下一步「${nextStep.title}」。直接做，不要重新问已完成的信息。）`
            : `（计划续跑：第「${step.title}」步已确认完成，计划全部完成，向用户简单收尾说结果。）`;
          const messageId = `plan-probe-${Date.now()}`;
          const assistantMsgId = `${messageId}-a`;
          // 续跑结果同样是 LLM 产物：NEXT_UP 协议块不得漏进流式气泡/定稿文本。
          const probeGuard = createStreamMarkerGuard();
          const sendProbeChunk = (chunk: string): void => {
            // 2026-11-05 文字打字机退役（模型仍流式生成）：续跑结果只由下方 ChatAssistantDone 下发。
            void chunk;
            return;
          };
          void runtime
            .handleUserMessage(actorId, prompt, {
              chatUserMessageId: messageId,
              sessionId,
              onAssistantDelta: (delta) => {
                const safe = probeGuard.feed(delta);
                if (safe) sendProbeChunk(safe);
              },
            })
            .then((reply) => {
              const probeTail = probeGuard.flush();
              if (probeTail) sendProbeChunk(probeTail);
              const text = extractNextUpSuggestions((reply.text ?? "").trim()).text;
              if (!reply.streamedChunks && text) {
                sendProbeChunk(text);
              }
              wsConnectionRegistry.trySend(
                actorId,
                JSON.stringify({
                  type: ServerEventType.ChatAssistantDone,
                  payload: {
                    sessionId: actorId,
                    messageId: assistantMsgId,
                    finalText: getToolResultProcessor().processAssistantText(text, { userText: prompt }),
                    toolCalls: reply.toolName ? [reply.toolName] : [],
                  },
                }),
              );
            })
            .catch((err) => {
              app.log.warn({ err, actorId }, "plan probe 续跑失败");
            });
        },
      });
      planProbeRunner.start();
    }
  }

  // ─── 感知 ↔ 目标双向桥（2026-10-10，阶段二）───
  // 让规则文案带目标上下文（"你还在推进「学英语」…"），并为 GoalRunner 提供
  // "某步骤是否需要检索"的判定。方向 A 经 builtinServices.activeGoalLine 注入规则；
  // 方向 B 经 GoalRunner.planRetrieval 触发按需检索。
  const goalSignalBridge = new GoalSignalBridge({ goalPlanner });
  goalSignalBridgeRef.current = goalSignalBridge;

  // ─── GoalRunner：目标后台自主循环（2026-10-10，对标 Muse「Goal 为主引擎」）───
  // plan 型目标此前只能靠模型在对话里被动调 goal.plan.advance——没有对话就完全静止。
  // GoalRunner 补上"谁在后台定期推它"：常驻 tick 扫描活跃计划，复用 GoalPlanner.advance
  // （不绕预算闸，所有派发仍走上面的 launchTask 三道护栏）。只在"值得开口"时产提案
  // （外部步骤等确认 / 计划完成 / 阶段进展），静默推进不打扰。GOAL_RUNNER_ENABLED=0 关。
  const goalRunner = new GoalRunner({
    goalPlanner,
    // 2026-10-19：退避闸（failStreak≥2 冻结）、目标级预算、track/preexec 过期收尾
    goalBoard,
    listActors: () => proactivityHub.exportActors().map((a) => a.actorId),
    // 开口只到 hub 为止：subject=goalId 让共享发现层把它和夜间内省/规则桥的发现
    // 汇到同一个共同键上，等级判定与"重复降档"交给 composeBeforeOpen 统一做
    // （2026-10-19 起不再由生产者自己写死等级）。
    emitProposal: (p) =>
      proactivityHub.submitIntent({
        actorId: p.actorId,
        kind: "life_reminder",
        importance: p.importance,
        title: p.title,
        summary: p.summary,
        mode: "speak",
        source: "goal",
        subject: p.goalId,
        needsUser: p.needsUser,
      }),
    // 方向 B（目标 → 感知）：派发前判定下一步是否需要检索（如"查机票"）。
    planRetrieval: (goal, step) => goalSignalBridge.retrievalRequestFor(goal, step),
    // 方向 B 落地（2026-10-19）：检索结果写回该步 note（此前只打日志，是条假通路）。
    // - source 通道：跨源采集库按实体检索（"提到三亚的所有来源"），进程内零成本可查。
    // - realtime 通道：进程内没有直接的联网检索入口（检索能力在任务面工具里），
    //   不假装已查到——只把"要查什么"落到步骤上，由派发出去的那一步带工具查证。
    retrieveForStep: ({ actorId, query, channel }) => {
      try {
        if (channel === "source") {
          const hits = sourceStore.findByEntity(query, { limit: 3, actorId });
          if (hits.length === 0) return null;
          return {
            summary: hits.map((h) => `${h.stream}：${(h.delta ?? h.entity).slice(0, 60)}`).join("；"),
          };
        }
        return { summary: `该步需要最新信息，派发后先联网核实：${query}` };
      } catch {
        return null; // 检索失败不阻断推进
      }
    },
  });
  goalRunner.start();
  capabilityModuleDeps.goalRunner = goalRunner;

  // ─── 目标夜间内省（2026-10-19，L3 日批档）───
  // L2 只回答「下一步做什么」，「这个目标还需不需要存在」要判断力但一天一次就够：
  // 确定性扫描闲置/显著度/partial 验收，产出 finding 供夜间任务开口或作废。
  // 语义终审（可选，每晚 ≤5 次 flash）：确定性判不了"办得对不对"，它能把
  // 「步骤做完但没留结果说明」的 partial 计划复核翻案；未配置模型则全程零 LLM。
  const goalIntrospector = new GoalIntrospector({
    goalBoard,
    ...(externalChat?.isEnabled() ? { semanticVerifier: createGoalSemanticVerifier((actorId) => resolveChatProvider(actorId)) } : {}),
  });

  // L3 排期与开口（2026-10-19）：内省引擎此前只在 HTTP 查询时被动读，闲置衰减/
  // 过期/复核的副作用在生产从不发生。这里补上"谁在夜里调它、结果怎么开口"：
  // 每晚 3 点跑一遍，finding → proactivityHub.submitIntent（频控/负反馈
  // 抑制由那条管道统一处理，不新增闸门）。GOAL_NIGHTLY=0 关。
  const goalNightly = new GoalNightlyJob({
    introspector: goalIntrospector,
    listActors: () => proactivityHub.exportActors().map((a) => a.actorId),
    emit: (p) =>
      proactivityHub.submitIntent({
        actorId: p.actorId,
        kind: p.kind,
        importance: p.importance,
        title: p.title,
        summary: p.summary,
        mode: "speak",
        source: p.source,
        subject: p.goalId,
        needsUser: p.needsUser,
      }),
  });
  goalNightly.start();

  // 行为审计时间线（对标 Muse「全量审计轨迹」）：聚合 台账/目标板/任务面/挂起确认，
  // 出口 = GET /agent/audit-timeline + activity.timeline 工具（memory-governance 模块）
  const auditTrailService = new AuditTrailService({
    activityStore: agentActivityStore,
    goalBoard,
    taskHub: getTaskHub(),
    pendingConfirmations: proactivityConfirmations,
  });
  capabilityModuleDeps.auditTrailService = auditTrailService;
  capabilityModuleDeps.interestWatcher = interestWatcher;
  capabilityModuleDeps.goalBoard = goalBoard;
  console.log(
    "[Bootstrap] 计划推进 + 行为审计已装配（goal.plan.* / memory.forget / activity.timeline）",
  );
  // 任务面台账/离线结果落盘：重启后台账恢复（非终态如实标记 failed，
  // "怎么样了"答得出"重启中断"）；已入箱未投递的任务结果重连后照常补投
  getTaskHub().enablePersistence(join(getDataDir(), "task-plane", "task-hub.json"));
  // 被打断任务收口 + 自动重跑（2026-09-23）：清扫只标 failed（无连接无监听，
  // 终态送不出去），由 restart-recovery 延迟统一处理——沿原结果通道推收口
  // 通知（状态带据此收口），再把"被重启错杀"的任务自动重派（代数封顶防死循环）。
  scheduleInterruptedTaskRecovery({ agentCore, registry: wsConnectionRegistry });
  // 足迹卡实时刷新：新条目落库即向该 actor 在线设备推 agent.activity_new
  // （客户端收到后立即重拉台账，替代 1 分钟轮询的滞后；离线时推丢由轮询兜底）
  agentActivityStore.onRecord = (activity) => {
    wsConnectionRegistry.trySend(
      activity.actorId,
      JSON.stringify({
        type: "agent.activity_new",
        payload: {
          activityId: activity.id,
          kind: activity.kind,
          title: activity.title,
          status: activity.status,
        },
      }),
    );
  };
  // 代办足迹执行类上报工具：Agent 办完代办（订牛奶/缴费/改日程…）后自主调用落账
  // 代办足迹写入仍由 HTTP 侧（POST /agent/activities）承担。
  // 身份与主页打理工具：agent.update_identity（取名/改名唯一写入口）+ agent.update_homepage
  registerAgentIdentityTools(toolRegistry, {
    accounts: agentAccountService,
    memorySync: agentMemorySyncService,
    wsRegistry: wsConnectionRegistry,
  });
  // 存量回填（2026-10-20）：名字统一管道上线前，部分账号只写了「账号 + prefs」，
  // 漏了 prompt 自我认知用的 `agent.name` KV（小来包 就是这种半截态），另有从
  // 已删除的出厂默认名继承下来的错配 handle（terminator_line）。启动时一次性补写，
  // 此后所有名字写入都收口到 applyAgentIdentityRename。异步执行，不阻塞启动。
  void (async () => {
    try {
      // 先确保 KV 磁盘快照已加载（load 幂等），否则会把半截态误判成「KV 为空」而回填
      await agentMemorySyncService.load();
      const actorIds = await listPrefsActorIds();
      for (const actorId of actorIds) {
        const profile = getUserPreferences(actorId).agentProfile;
        const origin = profile.nameOrigin;
        if ((origin !== "user" && origin !== "self") || !profile.displayName.trim()) continue;
        // 遗留错配 handle：来自已删除的出厂默认名（晨昏线 @terminator_line）→ 清空
        const legacyHandle = profile.handle === "terminator_line";
        const kvRaw = agentMemorySyncService
          .getSnapshot(actorId, [AGENT_NAME_KV_KEY])
          .entries[AGENT_NAME_KV_KEY];
        if (!parseAgentIdentityKv(kvRaw)?.displayName) {
          const ok = await agentMemorySyncService.setEntryAndWait(
            actorId,
            AGENT_NAME_KV_KEY,
            JSON.stringify({
              displayName: profile.displayName.trim(),
              handle: legacyHandle ? "" : profile.handle.trim(),
              origin,
              updatedAt: profile.updatedAt ?? new Date().toISOString(),
            }),
          );
          console.log(
            `[agent-identity-backfill] ${actorId} agent.name 回填${ok ? "成功" : "失败"}：${profile.displayName.trim()}`,
          );
        }
        if (legacyHandle) {
          patchAgentProfile(actorId, { handle: "" }, { allowIdentity: true });
          console.log(`[agent-identity-backfill] ${actorId} 清除遗留错配 handle`);
        }
      }
    } catch (e) {
      console.warn("[agent-identity-backfill] 存量回填异常（不影响启动）", e);
    }
  })();
  // 站内信：平台/运营侧 → 用户收件箱（data/inbox/{actorId}.json 持久化 + 在线 WS 直推）
  const inboxService = new InboxService({
    rootDir: join(getDataDir(), "inbox"),
    wsRegistry: wsConnectionRegistry,
  });
  // LLM 预算告警出口（上线护栏）：阈值命中（80% warn / 100% exceeded 各一次）
  // 发站内信给指定管理员 actor；未配置 AGENT_LLM_BUDGET_ALERT_ACTOR 则仅 console。
  const budgetAlertActor = process.env.AGENT_LLM_BUDGET_ALERT_ACTOR?.trim();
  if (budgetAlertActor) {
    setBudgetAlertSink((status) => {
      void inboxService
        .send({
          actorId: budgetAlertActor,
          title: `LLM 预算${status.level === "exceeded" ? "超限" : "告警"}`,
          body: `${status.scope === "daily" ? "单用户单日" : "会话"}维度 ${status.key} 已用 ${status.usedTokens}/${status.limitTokens} tokens，请检查用量是否异常。`,
          importance: "high",
        })
        .catch(() => {});
    });
  }
  // 电话代办结果回执的必达通道（晚绑定：inboxService 构造晚于 coordinator）
  phoneCallCoordinator.setInbox({
    send: (input) => inboxService.send(input),
  });
  // 分级触达通道补齐：离线推送（push 服务刚创建）+ 静默执行台账（晚绑定闭包）
  reachChannels.sendPush = (input) =>
    Promise.resolve(pushWithChatMirror(input))
      .then((r) => r?.ok === true)
      .catch(() => false);
  reachChannels.recordActivity = (input) => {
    agentActivityStore.record({
      actorId: input.actorId,
      kind: input.kind,
      title: input.title,
      summary: input.summary,
    });
  };
  // ─── 每日触点计划（2026-11-23 §3.4）───
  // 非紧急候选不再「想到就说」：当天的话按作息排进早/出门/午/下班/明日预览五个
  // 触点，同一触点攒几条就一次说完。排槽只改写 deliverAfter，到点由管道既有的
  // 30s flush 触发——计划层因此没有任何自己的定时器（PRD §1.3 硬约束）。
  const touchpointPlanner = new TouchpointPlanner({
    timing: userTiming,
    // 明日预览的钟 = 晚报调度器那一个（env 覆盖 > 就寝前 30min > 21:00）：
    // 两处各算各的会在两个时间说同一件事
    previewMinutesOf: (actorId) => eveningDigestScheduler.triggerMinutesOf(actorId),
    // 作息学到什么程度：直接读节律引擎的真实置信度（§7.4 替掉此前「就寝+起床都有值
    // 就报 0.8」的二值伪码——那两个数可能同源互抄，0.8 是编的）。引擎按维度加权
    // （wake 0.5 / sleep 0.3 / commute 0.2），样本不足就是低分，冷启动闸自然生效；
    // RHYTHM_ENGINE_ENABLED=0 或画像还没落盘时取 0，计划层回落默认钟。
    rhythmConfidence: (actorId) => rhythmEngine?.rhythmConfidence(actorId) ?? 0,
    // 出门/下班两趟的钟（§7.3 新 commute 维度的分组中位数）。没学到给两个 null，
    // 计划层就不排这两个 slot——不拿默认钟冒充"按你的作息"。
    commuteMinutesOf: (actorId, date) =>
      rhythmEngine?.commuteMinutesOf(actorId, date) ?? { leaveHome: null, leaveWork: null },
    // 频率档（§3.10）：「只在有事时」只留早安与明日预览两个触点
    frequencyTierOf: (actorId) => getUserFrequencyTier(actorId),
    path: join(getDataDir(), "proactivity", "touchpoints.json"),
  });
  // ─── 承诺跟进（2026-11-25 PRD §3.5）───
  // 对话里提过的未来事件（面试/考试/看病/搬家…）事后接一句「它记得我」。
  // 抽取挂在统一抽取的写入钩子上（与 profileOps/事实同一批产物，零额外 LLM 调用），
  // 事件落 commitments(kind='follow_up')，开口只经 submitProposal：kind=commitment
  // 在触点计划里有落点偏好（下班/明日预览），本模块没有任何定时器。
  const followUpService = new FollowUpService({
    // 晚绑定：管道在下方才构造，跟进提案到点才提交（同 proactivePipelineRef 惯例）
    submit: (proposal) => proactivePipelineRef.current?.submitProposal(proposal),
    // §3.10「只在有事时」档不跟进；社交日预算由管道的 tier=social 统一管
    governor: proactivityGovernor,
    // 「别跟进这个」→ 同类事件 30 天抑制（复用既有负反馈抑制表，TTL 在 service 里判）
    suppression: proactivitySuppressionStore,
    // followAt 用真实触点时刻（planOf 只算当天，逐日问它）
    slotTimes: (actorId, atMs) =>
      touchpointPlanner
        .planOf(actorId, atMs)
        .slots.map((s) => ({ kind: s.kind as string, windowStart: s.windowStart })),
    butlerName: (actorId) =>
      parseAgentIdentityKv(
        agentMemorySyncService.getSnapshot(actorId, [AGENT_NAME_KV_KEY]).entries[AGENT_NAME_KV_KEY],
      )?.displayName ?? "",
    enabled: isFollowUpFeatureEnabled,
  });
  // 「别跟进这个」按钮的执行器（notification-action-executors.ts）从这里取实例
  setFollowUpService(followUpService);
  agenticMemoryRuntime?.ingest.addWriteHook((event) => {
    if (!event.followUps?.length) return;
    try {
      followUpService.ingestFromExtraction({
        actorId: event.actorId,
        sourceRef: event.record?.sourceRef ?? event.sourceId,
        followUps: event.followUps,
      });
    } catch (err) {
      // 跟进是锦上添花：失败不阻断记忆写入主链路（下一次归档批会再抽到同一件事）
      console.warn("[follow-up] 跟进事件落库失败（忽略）:", err);
    }
  });
  // 重要日子 / 待定事项写入钩子（2026-12-24，2026-12-25 改为 Outbox 主链路）：
  // 与统一抽取同一批产物、零额外 LLM 调用；Hook 本身只同步入箱（幂等、不丢），
  // 由 DomainEventWorker 异步消费：importantDates → ImportantDateService.ingestLLM，
  // pendingPlans → addPendingScheduleTask（唯一草稿入口，去重 + 清理都走它）。
  agenticMemoryRuntime?.ingest.addWriteHook((event) => {
    if (!event.importantDates?.length && !event.pendingPlans?.length) return;
    const actorId = event.actorId;
    const sourceRef = event.record?.sourceRef ?? event.sourceId;
    try {
      if (event.importantDates?.length) {
        domainEventOutbox.enqueue({
          actorId,
          kind: IMPORTANT_DATE_EVENT_KINDS.llmCandidates,
          sourceRef,
          dedupeKey: "unified-extraction",
          payload: { candidates: event.importantDates },
        });
      }
      if (event.pendingPlans?.length) {
        domainEventOutbox.enqueue({
          actorId,
          kind: IMPORTANT_DATE_EVENT_KINDS.pendingPlans,
          sourceRef,
          dedupeKey: "unified-extraction",
          payload: { plans: event.pendingPlans },
        });
      }
    } catch (err) {
      console.warn("[important-date] 统一抽取 Hook 入箱失败（忽略）:", err);
    }
  });
  // ─── 轻量健康（PRD §10 需求八，P2）───
  // 用药提醒 / 作息周报 / 喝水久坐。三条硬口径（见 health-service.ts 头注释）：
  //  · 不新建存储：用药的「吃什么、几点、多久一次」唯一出处仍是上面的 ScheduleTaskService
  //    （对话说「每天早饭后吃维生素 D」建的就是那条重复提醒），本模块只加类型化读侧视图
  //    + 一份打卡流水 data/proactivity/health.json（原子写）；
  //  · 不开定时器：时刻一律写成 deliverAfter，落点交给 touchpointPlanner，到点靠管道 flush；
  //  · 均值只从节律引擎画像取（rhythmEngine.getProfile 的 sleep/wake 两维），不在别处重算睡眠；
  //  · Health Connect / 步数属 §10 后续，故**故意不接** stillnessOf：没有静止时长依据时
  //    喝水/久坐整条静默（fail-closed），开关也只在用户对话里明确要过才置为开。
  const healthService = new HealthService({
    // 晚绑定：管道在下方才构造（同 followUpService 惯例）
    submit: (proposal) => proactivePipelineRef.current?.submitProposal(proposal),
    // §3.10「只在有事时」档一句不说；社交日预算由管道的 tier=social 统一管
    governor: proactivityGovernor,
    medicationTasks: () => scheduleTaskService.listAllTasks(),
    // 晚间时刻只问触点计划（§3.4），本模块不另立一套钟
    slotTimes: (actorId, atMs) =>
      touchpointPlanner
        .planOf(actorId, atMs)
        .slots.map((s) => ({ kind: s.kind as string, windowStart: s.windowStart })),
    rhythm: (actorId) => {
      const profile = rhythmEngine?.getProfile(actorId);
      if (!profile) return null;
      return {
        sleep: profile.dimensions.sleep.samples,
        wake: profile.dimensions.wake.samples,
        confidence: rhythmEngine?.rhythmConfidence(actorId) ?? 0,
      };
    },
    // 久坐的时段/阈值来自既有健康节奏档位（与 /api/health/rhythm 同一口径）：
    // 事实库的职业/公司/技术栈/身份类字段
    identityTexts: (actorId) => {
      const clues: string[] = [];
      try {
        for (const f of structuredFactStore?.getActiveFacts(actorId) ?? []) {
          const field = String(f.field ?? "");
          const value = String(f.value ?? "").trim();
          if (value && (field.includes("职业") || field.includes("身份") || field === "公司" || field === "技术栈")) {
            clues.push(`${field}:${value}`);
          }
        }
      } catch {
        /* 记忆系统未启用 → 拿不到身份就按默认档（久坐阈值 60 分钟） */
      }
      return clues;
    },
    butlerName: (actorId) =>
      parseAgentIdentityKv(
        agentMemorySyncService.getSnapshot(actorId, [AGENT_NAME_KV_KEY]).entries[AGENT_NAME_KV_KEY],
      )?.displayName ?? "",
    enabled: isHealthFeatureEnabled,
    path: join(getDataDir(), "proactivity", "health.json"),
  });
  // 闭环回灌（§1.3 唯一反馈通道）：按钮按下 → recordOutcome → proactive.outcome → 今天的账
  healthService.attachOutcomeHook(hookBus);
  // 诊断路由与后续设置页从这里取实例（同 setFollowUpService 惯例）
  setHealthService(healthService);
  healthServiceRef.current = healthService;
  // 简报评估器（2026-12-03）：扫描类发现先攒批、一次评估、合成一条。用 ref 解循环依赖
  // （管道 flush 时回调它，它提交时又要回管道）。outbox 在推送服务处已创建，两者共用。
  const proactivePipeline = new ProactivePipeline({
    dataPath: join(getDataDir(), "proactivity"),
    messageOutbox: proactiveMessageOutbox,
    // 扫描类发现的批量评估挂在既有 30s tick 上（不新增定时器）
    onFlush: (now) => briefingEvaluatorRef.current?.flush(now),
    batchIntake: (p) => {
      if (!briefingEvaluatorRef.current) throw new Error("proactive_batch_not_ready");
      briefingEvaluatorRef.current.intakeProposal(p);
    },
    reviewDiagnostics: () => briefingEvaluatorRef.current?.store.inspect() ?? null,
    validateReviewed: (p) => briefingEvaluatorRef.current?.validateProposal(p) ?? false,
    onReviewReceipt: (p, state) => briefingEvaluatorRef.current?.receipt(p, state),
    // 触点计划（§3.4）：submitProposal 入队前排槽，flush 到点合并投递
    planner: touchpointPlanner,
    // 主动 / 黏人档：Agent 自己的开口（pulse / 批量评审产物）不等触点即时说；
    // 安静/克制/标准照常排槽
    pulseImmediate: (actorId) => {
      const tier = getUserFrequencyTier(actorId);
      return tier === "chatty" || tier === "clingy";
    },
    governor: proactivityGovernor,
    suppression: proactivitySuppressionStore,
    presence: proactivityPresence,
    // 共享发现层（2026-10-19）：所有触发源的唯一收口——write/composeBeforeOpen/noteSpoken
    // 都在管道这一个入口发生（messageWatch / 到点提醒 / 早报 / wellness 等直接调
    // submitProposal 的旁路，从此结构性走共享层，不必各自打补丁）。
    discovery,
    // 对话进行中判定走对话时刻（hub 记录的最近交互）：桌面同步会持续刷新设备活跃，
    // 若用活跃时刻判定，用户在电脑前的每一分钟都像"对话中"，社交提案将被无限顺延
    lastConversationAt: (actorId) => proactivityHub.lastInteractionAtOf(actorId),
    silenceLog: proactivitySilenceLog,
    confirmations: proactivityConfirmations,
    // 离线提醒（2026-11-23 用户定调）：全部走手机系统推送（mobilePush），
    // 不再落站内信——站内信只承载平台/运营 → 用户的消息，提醒文字只进上下文
    // （重连直推）+ 手机系统推送。offlineInbox 通道已彻底移除，禁止复活。
    // 期望效用择时（2026-11-19）：社交提案投递前问一次「此刻时机对不对、他还愿不愿意看」，
    // 把 interruptCost / 反馈后验 p 接进投递链。PROACTIVITY_REACH_GATE=0 一键关。
    ...(process.env.PROACTIVITY_REACH_GATE === "0"
      ? {}
      : {
          reachGate: (p: { actorId: string; kind: string; importance: "low" | "medium" | "high" | "critical" }) => {
            const d = reachDecisionService.decide({
              actorId: p.actorId,
              kind: p.kind,
              importance: p.importance,
              tier: "social",
            });
            return { action: d.action, reason: d.reason };
          },
        }),
    // 分级触达：提案级确认 → Router 挂升级（确认文案已由管道投递）
    onPendingConfirmation: (entry) => {
      void reachRouter
        .route({
          actorId: entry.actorId,
          kind: entry.kind,
          title: `需要确认：${entry.rationale.slice(0, 60)}`,
          summary: entry.rationale,
          urgency: "alert",
          decision: "confirm",
          deadlineAt: entry.expiresAt,
          confirmId: entry.confirmId,
          assumeDelivered: "chat",
          meta: { origin: "pipeline" },
        })
        .catch(() => {});
    },
    // 提案级确认批准动作：日程变动处理 → 后台起草；其余提案 → 助手动态留痕。
    onProposalApproved: (p) => {
      // 消息/邮件日程变动的「让助手处理」确认（2026-10-01）：派后台任务起草
      // 处理建议（改日程的具体改法 / 回复草稿），结果经任务面推回对话。
      // 只起草不外发——对外动作仍需用户自己过目，LLM 只花在用户点头之后。
      if (p.kind === "action.schedule_change" && p.source === "message_watch") {
        const taskId = agentCore.dispatchBackgroundTask(p.actorId, {
          goal:
            `【消息处理】${p.summary}。来源：${p.detail?.["来源"] ?? "消息"}。` +
            `请基于这条消息起草处理建议：若涉及日程变动，给出具体调整方案（改到什么时间/取消/新增）；` +
            `若适合回复，给出一条可直接发送的回复草稿。只起草，不要执行任何发送/修改类外部动作。`,
          source: "message_watch_confirm",
        });
        agentActivityStore.record({
          actorId: p.actorId,
          kind: p.kind,
          title: taskId ? "已开始起草处理建议" : "处理建议起草排队中（通道不可用）",
          summary: p.summary,
          dedupKey: `approved:${p.dedupKey}`,
          status: taskId ? "pending" : "failed",
        });
        return;
      }
      agentActivityStore.record({
        actorId: p.actorId,
        kind: p.kind,
        title: `已确认：${p.title}`,
        summary: p.summary,
        dedupKey: `approved:${p.dedupKey}`,
      });
    },
    delivery: new ProactiveDeliveryService({
      trySend: (actorId, json) => wsConnectionRegistry.trySend(actorId, json),
      // 「通知即界面」：投递时为可决策提案签发带按钮的动作（聊天卡与通知栏共用同一 intent）
      actionIntents: actionIntentService,
      // 定向投递（targetDeviceClass 提案用）：按设备类别投递（手机离线补达场景，
      // 桌面在线不构成对手机的送达也不吃重复通知）
      trySendToDeviceClasses: (actorId, json, deviceClasses) =>
        wsConnectionRegistry.trySendToDeviceClasses(
          actorId,
          json,
          deviceClasses.filter((c): c is "desktop" | "mobile" => c === "desktop" || c === "mobile"),
        ),
      // 多端归属（2026-11-23 §3.7）：两端都在时只在人正在用的那一端弹横幅，
      // 另一端静默落对话流——人在电脑前活跃时手机不再跟着弹一条。
      bannerSurface: (actorId) => proactivityPresence.bannerSurface(actorId),
      ledger: {
        record: (p) =>
          agentActivityStore.record({
            actorId: p.actorId,
            kind: p.kind,
            title: p.title,
            summary: p.summary,
            // status 不传：由 store 按 kind 推导（schedule_change → 已调整，其余 → 已完成）
            detail: p.detail,
            dedupKey: p.dedupKey,
          }),
      },
    }),
    outcomes: outcomesStoreForCalibrator ?? (outcomesStoreForCalibrator = new OutcomeStore(join(getDataDir(), "proactivity", "outcomes.json"))),
    // 无 directText 的提案走 speak 闭环（现有 ProactionCortex 话术——管道唯一 LLM 调用点）
    speak: (p) =>
      proactivityHub.submitIntent({
        actorId: p.actorId,
        kind: "followup",
        importance: p.importance === "critical" ? "high" : p.importance,
        title: p.title,
        summary: p.summary,
        mode: "speak",
        source: "task",
        // 共享发现层共同键随提案转交（2026-10-19 二期）：producer 给的 subject / needsUser
        // 不能在 speak 兜底这一跳丢掉，否则下游开口只能退回启发式推断（于是三源汇聚失效）。
        ...(p.subject ? { subject: p.subject } : {}),
        ...(p.needsUser ? { needsUser: p.needsUser } : {}),
      }),
    exportActors: () => proactivityHub.exportActors(),
    restoreActors: (entries) => proactivityHub.restoreActors(entries),
    // 移动端推送通道（离线必达升级）：两端都不在线时，必达/critical 提案改走手机系统推送
    // （JPUSH_APP_KEY/JPUSH_MASTER_SECRET 或 BARK_URL / MOBILE_PUSH_WEBHOOK_URL 任一配置即启用）
    // 统一推送出口：pushWithChatMirror 在厂商受理成功后补写对话线程 + WAL，
    // 保证「弹了通知的消息在对话里也有同一条」（2026-12-03 用户定调）。
    mobilePush: {
      hasChannel: (actorId: string) => proactivePushService.hasChannel(actorId),
      push: (input: PushInput) => pushWithChatMirror(input),
    },
    // 「通知即界面」：离线推送路径同样签发动作意图（厂商通知带不了按钮，
    // 但点开通知能进 App 处理这个决策——降级路径共用同一套语义）
    actionIntents: actionIntentService,
    // 灰区覆盖（出口统一 2026-12-01）：投递成功 ≠ 手机收到。桌面在线、手机离线
    // 且人不在手机上时，补一次系统推送（与普通回复的镜像行为对齐）。
    isMobileOnline: (actorId) =>
      wsConnectionRegistry.getOnlineDeviceClasses(actorId).includes("mobile"),
    // 冷静期内的新进展 → 「想法」（2026-12-03，对齐 Muse Ideas）：不打扰，但不丢。
    // 落在既有「助手动态 / 代办足迹」台账上，客户端不需要新面板就能看到。
    onIdea: (p, text, topic) => {
      try {
        agentActivityStore.record({
          actorId: p.actorId,
          kind: `idea.${p.kind || "note"}`,
          title: "先记下一个想法",
          summary: String(text).slice(0, 200),
          status: "changed",
          statusLabel: "想法 · 没打扰你",
          // 同一件事每小时最多留一条，避免想法面板被同类进展刷屏
          dedupKey: `idea:${topic.topicId}:${Math.floor(Date.now() / 3_600_000)}`,
        });
      } catch (err) {
        console.log(`[Proactive] 想法落库失败（忽略）kind=${p.kind}: ${err}`);
      }
    },
    // 主动消息留痕（2026-12-03）：说出去的话必须回到 Agent 自己的上下文——
    // 状态板（pulse 复审时知道自己已经说过什么、今天说了几条，避免重复开口）。
    // 模型对话线程 + turn WAL 由对话历史落账管线统一写（history-landing.ts），
    // 这里只负责状态板。此前两条路都没写：客户端本地有气泡，服务端模型却是空白，
    // `/api/chat-data/history` 换设备也回不到。
    onSpoken: (p, text) => {
      try {
        worldBoard.append(
          p.actorId,
          "session",
          "proactiveSpoken",
          { at: Date.now(), text: text.slice(0, 200), kind: p.kind },
          20,
        );
      } catch {
        /* 状态板留痕失败不影响投递 */
      }
    },
    // 升级链已斩断（2026-11-05 定调）：不再给 critical 提案挂 escalate 钩子——
    // 送达 ≠ 被看到 的兜底改由送达确认与重连补投承担，电话仅保留为显式触达级别。
  });
  proactivePipeline.start();
  // 普通事实按用户组批（最长10分钟/最多12项），一次模型调用选题与成稿。
  briefingEvaluatorRef.current = new BriefingEvaluator({
    now: () => Date.now(),
    windowMsOf: (actorId) => proactivityGovernor.mergeWindowMsOf(actorId),
    submit: (p) => proactivePipeline.submitProposal(p),
    review: (prompt, actorId) => completeProactiveReview(prompt, actorId),
    revision: proactiveMemoryRevision,
    // 评审成稿真正投递后写回 intel 墓碑（Muse 范式的说出即结算）。此前批量评审
    // 只把面板条目标成 batched，投递成功不写墓碑→同一事件重来时反复评审反复推送。
    onDelivered: (entryIds, message) => {
      intelService.markReviewedDelivered(entryIds, message);
    },
    eligible: (p) => {
      if (!isProactiveEvidenceAllowed(p) || proactivitySuppressionStore.isSuppressed(p.actorId, p.kind, p.summary).suppressed) return false;
      if (p.source === "pulse_schedule" && p.detail?.taskId) {
        const task = scheduleTaskService.getTask(p.detail.taskId);
        return !!task && task.sessionId === p.actorId && task.status === "active" && task.updatedAt === p.sourceVersion;
      }
      if (p.source === "watch_task") {
        const id = p.evidence.find((e) => e.startsWith("task:"))?.slice(5);
        return !!id && watchTaskStore.list(p.actorId).some((task) => task.id === id && task.active);
      }
      return true;
    },
    context: async (actorId, findings) => {
      const revision = proactiveMemoryRevision(actorId);
      const ctx = readSharedContext(actorId);
      const spoken = (worldBoard.read<Array<{ at?: number; text?: string }>>(actorId, "session", "proactiveSpoken") ?? [])
        .filter((entry) => (entry.at ?? 0) > Date.now() - 86400_000)
        .sort((a, b) => (b.at ?? 0) - (a.at ?? 0)).slice(0, 8);
      const tier = getUserFrequencyTier(actorId);
      return { revision, persona: personaSoulProviderRef.current?.(actorId),
        memories: readProactiveMemories(actorId, findings.map((f) => f.proposal.summary).join(" ")),
        // 档位直接改写评审门槛：拆掉硬闸之后，这是「主动 / 黏人」唯一真正生效的地方。
        frequencyGuide: reviewGuideOf(tier),
        current: { presence: presenceText(ctx), screenFocus: screenFocusText(ctx),
          frequencyPreference: `用户把主动频率偏好设为「${policyOf(tier).label}」`,
          alreadySpoken: spoken.filter((entry) => isProactiveEvidenceAllowed({ actorId, title: "", summary: entry.text ?? "",
            evidence: [], createdAt: entry.at ?? 0, originAt: entry.at ?? 0 }) &&
            !briefingEvaluatorRef.current?.store.blockedText(actorId, entry.text ?? "", entry.at ?? 0)),
          deliveredReminders: reminderDeliveryLedger.recentDeliveredLines(actorId) } };
    },
    resolveTopic: (item) =>
      proactivePipelineRef.current?.ensureTopic(
        item.actorId,
        item.summary,
        item.topicId,
        item.subject,
      ),
    isCooling: (topicId) => (proactivePipelineRef.current?.topicCoolingRemaining(topicId) ?? 0) > 0,
    onIdeaItem: (item) => {
      try {
        // 一件事一个想法：按 topicId / subject 归一，而不是按小时桶——
        // 同一小时里的两件不同的事都应该各自出现在「想法」面板里（Muse 的 Ideas 面）。
        const key = item.topicId ?? item.subject ?? String(item.summary ?? "").slice(0, 60);
        agentActivityStore.record({
          actorId: item.actorId,
          kind: `idea.${item.kind || "note"}`,
          title: "先记下一个想法",
          summary: String(item.summary ?? "").slice(0, 200),
          status: "changed",
          statusLabel: "想法 · 没打扰你",
          dedupKey: `idea:brief:${item.actorId}:${key}`,
        });
      } catch (err) {
        console.log(`[Briefing] 想法落库失败（忽略）: ${err}`);
      }
    },
    path: join(getDataDir(), "proactivity", "briefings.json"),
  });
  const removeProactiveMemoryBarrier = attachProactiveMemoryLifecycle(briefingEvaluatorRef.current.store);

  // ─── 通道 B · 主动闲聊（2026-12-22）───
  // 与通道 A（后台发现评审）区分：这里不依赖任何扫描事实，由统一上下文入口汇总
  // 此刻能感知到的全部信息 → 对话同构的提示词（人格/记忆/最近对话/状态/今天说过的话）→
  // 模型先冒念头再决定说不说 → 统一管道投递（kind=agent_chat，social 层，与其它主动消息
  // 共享仲裁/频控/去重/静默/回执）。同一时刻的扫描事实仍走通道 A，互不挤占额度。
  const agentChatService = new AgentChatService({
    actors: () =>
      proactivityHub
        .exportActors()
        .filter((a) => a.actorId.includes("@") && Date.now() - a.lastInteractionAt < 30 * 24 * 60 * 60_000)
        .map((a) => a.actorId),
    context: async (actorId) => {
      const packet = await proactiveContext.getPacket(actorId);
      const lines = renderContextPromptLines(packet);
      const dayStart = new Date();
      dayStart.setHours(0, 0, 0, 0);
      const spokenToday = (worldBoard.read<Array<{ at?: number; text?: string }>>(actorId, "session", "proactiveSpoken") ?? [])
        .filter((x) => (x.at ?? 0) >= dayStart.getTime())
        .sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
        .slice(0, 6)
        .map((x) => {
          const d = new Date(x.at ?? Date.now());
          const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
          return `${hhmm} ${String(x.text ?? "").replace(/\s+/g, " ").slice(0, 80)}`;
        })
        .filter((line) => line.trim().length > 0);
      const memories = readProactiveMemories(actorId, [lines.join(" "), "近况 心情 关心 约定"].join(" "))
        .slice(0, 5)
        .map((m) => m.text);
      // 统一五档频率：档位 + 评审口径写进提示词（由模型按档位把握开口门槛）；
      // 预算 / 排槽 / 即时开口豁免全部由管道侧 FrequencyGovernor + TouchpointPlanner 统一执行。
      const tier = getUserFrequencyTier(actorId);
      return {
        lines,
        persona: personaSoulProviderRef.current?.(actorId) ?? null,
        memories,
        spokenToday,
        contextVersion: packet.version,
        evidence: packet.evidence,
        frequencyTier: tier,
        frequencyLabel: policyOf(tier).label,
        frequencyGuide: chatGuideOf(tier),
      };
    },
    llmComplete: (prompt, actorId) => completeProactiveReview(prompt, actorId, "agent_chat"),
    submitProposal: (p) => proactivePipeline.submitProposal(p),
    // 与 AgentPulse 同一门控：平台模型未启用时整条通道关闭（纯 BYOK 部署同 pulse 行为）
    enabled: () => process.env.AGENT_CHAT !== "0" && !!externalChat?.isEnabled(),
    // 评估节流 = 该用户五档的合并窗口（安静 2h / 克制 1h / 标准 30min / 主动 15min / 黏人 10min）
    evalGapMsOf: (actorId) => proactivityGovernor.mergeWindowMsOf(actorId),
    statePath: join(proactivityFabricPath, "agent-chat.json"),
  });

  // ─── 想法建议（2026-12-20 起不再进动态页：生成后以主动消息卡片发到主对话）───
  // 同样是「后台扫描信息源 + 最近对话」两路输入，动态熬出给用户的关心建议；
  // 日程 / 目标 / 动态页卡片 / 已主动说过的话都作为「禁止重复清单」喂给模型，
  // 输出落地前再过一遍确定性重合闸——保证不和任何其他页面的内容重合。
  const collectIdeasScan = (actorId: string, sinceMs: number): IdeasScanItem[] => {
    const out: IdeasScanItem[] = [];
    const push = (
      stream: "mail" | "sms" | "shopping" | "call_log" | "device",
      source: string,
      limit: number,
      pick: (payload: Record<string, unknown>, delta: string) => string,
    ) => {
      try {
        for (const signal of sourceStore.queryStream(stream, { actorId, since: sinceMs, limit })) {
          try {
            const payload = (signal.payload ?? {}) as Record<string, unknown>;
            const text = pick(payload, signal.delta ?? "").replace(/\s+/g, " ").trim();
            if (text) out.push({ source, at: signal.at, text: text.slice(0, 180) });
          } catch {
            /* 单条解析失败跳过 */
          }
        }
      } catch {
        /* 单流读取失败不影响其余来源 */
      }
    };
    push("mail", "邮件", 10, (p, delta) => {
      const imp = String(p.importance ?? "");
      if (imp === "otp" || imp === "promotional" || imp === "noise") return "";
      return [p.from, p.subject ?? p.title, p.text].filter((v) => typeof v === "string" && v).join("：");
    });
    push("sms", "短信", 10, (p, delta) => {
      const type = String(p.recordType ?? "");
      if (type !== "record" && type !== "sms_intel") return "";
      if (type === "record" && /^(2|sent|outbox|out)$/i.test(String(p.direction ?? ""))) return "";
      const body = String(p.body ?? p.text ?? "").trim();
      if (!body) return "";
      const from = String(p.address ?? p.from ?? "").trim();
      return from ? `${from}：${body}` : body;
    });
    push("shopping", "购物", 6, (p, delta) => {
      const title = [p.platform, p.title].filter((v) => typeof v === "string" && v).join(" ");
      const text = String(p.text ?? delta ?? "").trim();
      return [title, text].filter(Boolean).join("：");
    });
    push("call_log", "通话", 4, (p, delta) => {
      const text = String(delta || p.text || p.label || "").trim();
      return text;
    });
    push("device", "设备通知", 6, (p, delta) => {
      const text = String(p.text ?? p.title ?? delta ?? "").trim();
      return text;
    });
    const seen = new Set<string>();
    return out
      .sort((a, b) => b.at - a.at)
      .filter((item) => {
        const key = item.text.toLowerCase();
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
      })
      .slice(0, 18);
  };
  const collectIdeasTurns = async (actorId: string, sinceIso: string): Promise<IdeasTurn[]> => {
    try {
      const turns = await readWalTurns(actorId, sinceIso);
      return turns.slice(-16).map((t) => ({
        ts: t.ts,
        userText: (t.userText ?? "").slice(0, 400),
        assistantText: (t.assistantText ?? "").slice(0, 300),
      }));
    } catch {
      return [];
    }
  };
  // 其他页面已有内容（禁止重复清单）：日程 / 在办目标 / 动态页卡片（邮件、短信、
  // 购物）/ 已主动说过的话。读接口只在 TTL 内缓存调用，开销可控。
  const collectIdeasBlockedSurfaces = (actorId: string): IdeasBlockedSurface => {
    const now = Date.now();
    const schedule: string[] = [];
    try {
      for (const t of scheduleTaskService.listAllTasks()) {
        if (t.sessionId !== actorId || t.status !== "active") continue;
        const label = (t.shortTitle || t.title || t.description || "").trim();
        if (label) schedule.push(label.slice(0, 80));
      }
    } catch {
      /* 日程不可读时不拦 */
    }
    const goals: string[] = [];
    try {
      for (const g of goalBoard.list(actorId)) {
        if (g.status !== "watching" && g.status !== "preparing" && g.status !== "ready") continue;
        if (g.title?.trim()) goals.push(g.title.trim().slice(0, 80));
      }
    } catch {
      /* 目标不可读时不拦 */
    }
    const dynamics: string[] = [];
    try {
      const since = now - 3 * 86400_000;
      for (const s of sourceStore.queryStream("mail", { actorId, since, limit: 8 })) {
        const p = (s.payload ?? {}) as Record<string, unknown>;
        const text = [p.subject ?? p.title, p.text].filter((v) => typeof v === "string" && v).join("：");
        if (text) dynamics.push(text.slice(0, 120));
      }
      for (const s of sourceStore.queryStream("sms", { actorId, since, limit: 8 })) {
        const p = (s.payload ?? {}) as Record<string, unknown>;
        if (p.recordType !== "record") continue;
        if (/^(2|sent|outbox|out)$/i.test(String(p.direction ?? ""))) continue;
        const body = String(p.body ?? "").trim();
        if (body) dynamics.push(body.slice(0, 120));
      }
      for (const s of sourceStore.queryStream("shopping", { actorId, since, limit: 6 })) {
        const p = (s.payload ?? {}) as Record<string, unknown>;
        const text = [p.platform, p.title, p.text].filter((v) => typeof v === "string" && v).join("：");
        if (text) dynamics.push(text.slice(0, 120));
      }
    } catch {
      /* 动态页数据不可读时不拦 */
    }
    const spoken: string[] = [];
    try {
      for (const h of intelService.store.recentSpoken(8, actorId)) {
        if (h.message) spoken.push(h.message.slice(0, 120));
      }
      const boardSpoken =
        worldBoard.read<Array<{ at?: number; text?: string }>>(actorId, "session", "proactiveSpoken") ?? [];
      for (const e of boardSpoken) {
        if ((e.at ?? 0) > now - 3 * 86400_000 && e.text) spoken.push(e.text.slice(0, 120));
      }
    } catch {
      /* 已说过的话不可读时不拦 */
    }
    return {
      schedule: schedule.slice(0, 12),
      goals: goals.slice(0, 12),
      dynamics: dynamics.slice(0, 12),
      spoken: Array.from(new Set(spoken)).slice(0, 10),
    };
  };
  const ideasService = new IdeasService({
    dataPath: proactivityFabricPath,
    chat: (actorId) => resolveChatProvider(actorId),
    actors: () => {
      // 周级节奏：看最近一周有交互的账号（原先 48h 会把两天没聊的用户挡在周建议之外）
      const cutoff = Date.now() - 7 * 24 * 60 * 60_000;
      const ids = new Set<string>();
      for (const a of proactivityHub.exportActors()) {
        if (a.actorId && a.lastInteractionAt >= cutoff) ids.add(a.actorId);
      }
      const primary = primaryActor();
      if (primary) ids.add(primary);
      return [...ids];
    },
    collectScan: collectIdeasScan,
    collectTurns: collectIdeasTurns,
    collectMemories: (actorId) => {
      try {
        return readIdeaMemories(actorId);
      } catch {
        return [];
      }
    },
    blockedSurfaces: collectIdeasBlockedSurfaces,
    // 想法卡片回到「动态」页（2026-12-21 用户改回）：不再在主对话里发主动消息 +
    // 想法卡，生成后只推一条 DynamicsUpdated，让在线客户端的动态页静默重拉——
    // 想法卡由 /api/dynamics 的 ideas 区块承载，默认占动态页最顶部的卡片槽。
    onCreated: (actorId, ideas) => {
      if (!ideas.length) return;
      try {
        wsConnectionRegistry.trySend(
          actorId,
          JSON.stringify({
            type: ServerEventType.DynamicsUpdated,
            payload: { source: "ideas", count: ideas.length, at: new Date().toISOString() },
          }),
        );
      } catch {
        /* 推送失败不影响已落盘的想法，动态页打开时会重新拉取 */
      }
    },
    persona: (actorId) => personaSoulProviderRef.current?.(actorId) ?? null,
    enabled: process.env.PROACTIVITY_IDEAS !== "0",
  });
  ideasService.start();

  // 一键派发（2026-12-12 对齐 Muse Ideas 的「让它去办」；2026-12-20 起想法卡在
  // 主对话里也能点）：把一段自由文本直接交给后台 agent 执行。目标页 HTTP 与
  // 主对话想法卡的 card.action（idea.delegate）共用这一份实现。
  //
  // 为什么复用 dispatchBackgroundTask 而不是另起执行链：预算闸（
  // isSessionBudgetExceeded/isDailyBudgetExceeded）、A3 并发闸、TaskHub 台账、
  // 结果回灌对话（appendTaskRecord + WS 推送）、离线推送、「首轮未收尾升级重跑」
  // 全在那条链上——另起一条就等于把这五件事都漏掉一件。
  //
  // 与对话轮的唯一差别是**没有外部轮上下文**：ephemeral 执行 msgs=[] 不读
  // thread，所以这里显式把「这是用户从想法上发起的委托」写进 goal，让执行侧
  // 知道来路、知道该直接办而不是反问「你想让我做什么」。
  const delegateIdeaToBackgroundAgent = (
    actorId: string,
    text: string,
    opts?: { source?: string },
  ): { ok: true; taskId: string; message: string } | { ok: false; error: string } => {
    const goal = [
      text,
      "",
      "[来源] 用户在想法上点了「让它去办」，这是从想法直接委托给你的任务。",
      "直接动手办，能办完就给结果；确实缺关键信息（日期/地址/账号）才简短问一句，不要泛泛反问。",
    ].join("\n");
    const taskId = agentCore.dispatchBackgroundTask(actorId, {
      goal,
      source: opts?.source ?? "idea_delegate",
      // 完整通道起步：这类委托通常要真去查/去办，快速通道的桥工具两跳召回
      // 容易退化成「口头编结果」（2026-09-09 同款结论，路由派发恒为 true）。
      fullChannel: true,
      auditStage: "idea_delegate",
    });
    if (!taskId) {
      return {
        ok: false,
        error: "任务没派出去：额度已用完或后台通道不可用，稍后再试",
      };
    }
    // 这条想法已被用户采用 → 不再作为「待看想法」返回。
    try {
      ideasService.markTargeted(actorId, text);
    } catch {
      /* 标记失败不影响已派发的任务 */
    }
    return {
      ok: true,
      taskId,
      message: "已经接下，办好会告诉你",
    };
  };
  // 明日预览的订阅不再依赖「此刻有设备在线」（2026-11-25 实证：11-23 全天 0 次推送）：
  // 断线不退订，开机再把近 7 天交互过的账号补进订阅表（与 module-factory 的
  // isActiveActor 同一口径，避免把测试 actor 坟场带进来）。到点照常生成 digest，
  // 投递走手机优先 WS / 手机离线完整事件透传，并始终写结构化 WAL 留底；
  // App 没开的晚上不会再整天静默丢失。
  {
    const ACTIVE_WINDOW_MS = 7 * 24 * 60 * 60_000;
    const now = Date.now();
    const subscribed = new Set<string>();
    let activeSeeded = 0;
    for (const a of proactivityHub.exportActors()) {
      if (now - a.lastInteractionAt >= ACTIVE_WINDOW_MS) continue;
      eveningDigestScheduler.subscribe(a.actorId);
      subscribed.add(a.actorId);
      activeSeeded += 1;
    }
    // A registered system-push token is a durable opt-in. It must keep the
    // evening digest subscribed even when the account has been inactive for
    // more than seven days or is absent from known-actors.json.
    let pushSeeded = 0;
    for (const [actorId] of proactivePushService.listAll()) {
      if (!proactivePushService.hasChannel(actorId) || subscribed.has(actorId)) continue;
      eveningDigestScheduler.subscribe(actorId);
      subscribed.add(actorId);
      pushSeeded += 1;
    }
    if (activeSeeded > 0 || pushSeeded > 0) {
      console.log(
        `[EveningDigest] startup subscriptions: active=${activeSeeded}, pushToken=${pushSeeded}`,
      );
    }
  }
  // 通知栏动作执行器（2026-11-13）：把 actionId 接到真实管道能力上——
  // 每个按钮按下去都必须真的改变某个状态，否则就是骗人的按钮。
  // 2026-11-23 通知闭环 M1：领域动作（已取件 / 已处理 / 日程完成 / 推迟）接到台账与日程服务。
  // （今日看板推送链路已于 2026-12-12 随看板三档内容一并删除。）
  registerNotificationActionExecutors(actionIntentService, {
    pipeline: proactivePipeline,
    ledger: billParcelLedger,
    schedule: scheduleTaskService,
    reminderDeliveryLedger,
    // 续费提醒卡的两个按钮（2026-12-13）：继续订阅 / 取消自动续费 → 订阅台账
    subscriptions: subscriptionAuditService,
    // 快递「已取件」（2026-12-13）：同时标记追踪记录（终止扫描、动态页不再提醒）
    tracking: parcelTrackingService,
    // §4.3「回复」闭环（2026-11-29）：通知栏输入框里的一句话落成主会话一个 user
    // turn 并跑一轮 agent，应答再用**同一条通知**原地更新。
    // 落流复用 runChatTurnForActor —— 与 WS chat.user_message 同一个 AgentCore
    // （工具/记忆/人设/落库全同），不再手写第二条写入路径。
    notificationReply: {
      ingestUserTurn: async ({ actorId, text, messageId }) => {
        const turn = await runChatTurnForActor(runtime, actorId, {
          text,
          messageId,
          userId: actorId,
          preferFullPipeline: true,
          // 应答最终落在通知栏正文/气泡上，卡片标记在这一跳按纯文本降级
          capability: "plain",
        });
        return turn.ok
          ? { ok: true as const, reply: turn.finalText }
          : { ok: false as const, message: turn.message };
      },
      pushFollowUp: (input) => proactivePipeline.deliveryService.deliverNotificationReply(input),
    },
  });
  // 晚绑定回填（降价监控命中在管道构造前装配）：到价提案经此进统一管道
  proactivePipelineRef.current = proactivePipeline;

  // ─── 订阅续费提醒（2026-12-13，事件驱动）───
  // 台账 → SensorKernel → 续费汇报器 → 统一管道（评审通道写成对话，按钮由系统保留）。
  // 事件驱动为主、低频兜底，本段不新增任何定时器：
  //   - 台账任何一处写入 → setChangeHandler → kernel.wake() 立即采集（导入时刚好已在
  //     提醒窗口内的续费，当场就提）；
  //   - 账本入账（扣款驱动）→ 订阅台账对账、续费日推进 → 同样经台账写入钩子立即采集；
  //   - 跨零点新进入提醒窗口的那批：传感器卡到每日提醒时刻精确唤醒；
  //   - 注册即采一次（重启自愈）；事件丢了最多晚一个提醒时刻补上。
  // 同一期续费只提醒一次，记录落盘。旧实现（台账服务自带的每小时 setInterval 轮询 +
  // 未送达先记「已提醒」）已删除。
  // 传感器必须在管道之后注册：注册即采，提交出口得先就绪。
  if (!sensorFabricDisabled("SUBSCRIPTION")) {
    const subscriptionSensor = new SubscriptionSensor({
      port: {
        // 主动性资格只给登录账号：游客 inst_ 身份无推送/提醒数据（2026-12-07 定调）
        actorIds: () => {
          const ids = new Set(
            proactivityHub.exportActors().filter((a) => a.actorId.includes("@")).map((a) => a.actorId),
          );
          const primary = primaryActor();
          if (primary) ids.add(primary);
          return [...ids];
        },
        // 采集前先对一次账（兜底）：入账钩子丢了事件、订阅在扣款之后才登记、续费日
        // 已经过期——启动即采和每日到点这两趟都会经过这里自愈。
        listConfirmed: async (actorId) => {
          await subscriptionAuditService.syncFromLedger(actorId);
          return subscriptionAuditService.listSubscriptions(actorId, ["confirmed"]);
        },
      },
      statePath: join(proactivityFabricPath, "sensors", "subscription-renewals.json"),
    });
    const reportSubscriptionRenewal = createSubscriptionRenewalReporter({
      submit: (p) => {
        proactivePipeline.submitProposal(p);
      },
      // 没交到管道（评审通道未就绪等）：撤回「已提醒」，下一次采集重新提
      onDropped: (r) => subscriptionSensor.release(r.actorId, r.subscriptionId, r.nextRenewalDate),
    });
    sensorKernel.register(subscriptionSensor);
    // 信号桥：只认订阅续费信号（其余传感器/feeder 的信号原样放过）
    sensorKernel.onSignal((signal) => {
      reportSubscriptionRenewal(signal);
    });
    // 台账任何一处写入 → 立即采集（同一次导入写 N 条只合并成一次唤醒）
    subscriptionAuditService.setChangeHandler(() => {
      sensorKernel.wake(subscriptionSensor.id);
    });
    console.log(
      `[Bootstrap] 订阅续费提醒已装配（事件驱动：台账变更即采 + 每日到点 + 启动即采；续费日前 ${RENEWAL_AHEAD_DAYS} 天、${RENEWAL_REMIND_HOUR} 点起提醒）`,
    );
  }
  // ─── 快递追踪扫描 + 状态推送（2026-12-13，事件驱动为主 + 低频兜底）───
  // 追踪服务 → SensorKernel → 状态汇报器 → 统一管道（带卡片的 must 层消息）。
  // 本段不新增任何定时器：
  //   - 事件：短信/邮件/通知识别到快递 → onParcelSignal 里 kernel.wake()；
  //     动态页登记与刷新直接查一次；
  //   - 精确定时：nextIntervalMs 卡到最早的 nextScanAt（派送 10 / 待取 30 / 运输 60 分钟）；
  //   - 兜底：没有到期项时最长睡 6 小时（事件丢失后的自愈）。夜间只扫派送中。
  if (!sensorFabricDisabled("PARCEL")) {
    const parcelStatusReporter = new ParcelStatusReporter({
      submit: (p) => {
        proactivePipeline.submitProposal(p);
      },
      tracking: parcelTrackingService,
      providerName: () => parcelTrackingService.providerName,
    });
    const parcelSensor = new ParcelTrackingSensor({
      tracking: parcelTrackingService,
      // 资格口径与其它传感器一致：登录账号 + 主账号
      actorIds: () => {
        const ids = new Set(
          proactivityHub.exportActors().filter((a) => a.actorId.includes("@")).map((a) => a.actorId),
        );
        const primary = primaryActor();
        if (primary) ids.add(primary);
        return [...ids];
      },
    });
    sensorKernel.register(parcelSensor);
    sensorKernel.onSignal((signal) => {
      parcelStatusReporter.handleSignal(signal);
    });
    // 被动短信/通知里推出的状态变化也走同一个汇报器（装配层闭包里引用；
    // 放在 onParcelSignal 的晚绑定容器里，避免这块装配之前的事件丢掉）
    parcelStatusReporterRef.current = parcelStatusReporter;
    console.log(
      `[Bootstrap] 快递追踪已装配（provider=${parcelTrackingService.providerName ?? "off"}` +
        ` enabled=${parcelTrackingService.enabled}；事件驱动扫描 + ` +
        `${Math.round(parcelTrackingService.policy.fallbackMs / 3_600_000)}h 兜底）`,
    );
  }
  // 管道级确认回流：hub 的确认解析入口对 origin=pipeline 条目委托管道（批准回调 + 回执）
  proactivityHub.setPipelineConfirmationResolver((entry, approved) =>
    proactivePipeline.resolveProposalConfirmation(entry, approved),
  );
  // ─── 五层主动性架构接线（L3 仲裁 + L5 直达通道 + 启动）───
  // 直达通道：hub 的 speak/advise（模板直出）→ ArbiterV2 仲裁（连发统计口径
  // 与评估器事件归一）→ 统一管道（deliveryId/outcome/离线挂起继承）
  proactivityHub.setDirectLane((p) => {
    if (proactivePipeline.usesBatchReview && !isEssentialProactive(p)) return proactivePipeline.submitProposal(p);
    // ─── 开口时机（共享发现层收口已下沉到管道）───
    // "发现登记 + 开口前读合成 + 按 verdict 消费"现在统一在 proactivePipeline.submitProposal
    // 这一所有触发源的共同底发生一次（2026-10-19）；这里只负责开口时机：按（可能因重复开口
    // 降档的）等级派生 urgency，交给 ArbiterV2 决定"现在打扰还是等 pause"。
    // previewOpen 无副作用（不登记开口/不读发现），真实合成仍只在下方的 submitProposal 里跑。
    const subject = (p.subject ?? primarySubjectOf(`${p.title} ${p.summary}`) ?? "").trim();
    const graded = discovery.previewOpen(subject, p.importance, p.needsUser === true).importance;
    const urgency =
      graded === "high" || graded === "critical" ? ("alert" as const) : ("normal" as const);
    arbiterV2.admit({
      actorId: p.actorId,
      urgency,
      tier: p.tier,
      label: p.title,
      deliver: () => {
        const decision = proactivePipeline.submitProposal(p);
        proactivityHub.noteInitiative(p.actorId, p.kind, p.title);
        console.log(
          `[ArbiterV2] 直达通道投递 kind=${p.kind} verdict=${decision.verdict} urgency=${urgency}`,
        );
      },
    });
  }, { batchReview: proactivePipeline.usesBatchReview });
  // 映射规则事件 → 仲裁裁决 → 管道投递（决策零 LLM；状态板不再喂任何 LLM 观察流）
  // 统一模块层 · 方案 B 第一步：投递出口接线（原 mappingExecutor.onEvent 整段）
  // 已迁入 proactivity/module-factory.ts 的 attachDeliveryLayer，逐字承载：
  // 目标桥归属判定 → ArbiterV2 仲裁 → 话术/卡片/来电三分支 → 管道投递 → 事件审计。
  proactivityRulesLayer.attachDelivery({
    goalSignalBridge,
    discovery,
    arbiter: arbiterV2,
    pipeline: proactivePipeline,
    speechHub,
    caller: proactiveCaller,
    auditDir: getDataDir,
  });
  mappingExecutor.start();
  arbiterV2.start();
  agentPulseService.start();
  agentChatService.start();

  // 方案 E 回填：统一管道就绪后，偏好变更触发的提案开始进入仲裁链
  proactiveSubmitRef.current = (p) => {
    proactivePipeline.submitProposal(p);
  };
  // 在场感知接线：任一设备连上即刷新在场并立即直推挂起的提醒（电脑不在线→手机一连就弹窗）；
  // 全部设备断开才判离线（提案挂起待重连，不落离线信箱）
  wsConnectionRegistry.onConnectionChange = (actorId, connected) => {
    // 上线只更新在场状态，不再触发 flushDue 补投（2026-11-24 用户拍板）：
    // 提醒是时效性信息，不靠「手机一上线就把待发区旧提案重裁决补进对话流」兜底。
    // 离线提案在 decide 时已走系统推送一次、失败即丢；定时 flushDue（30s）只推进
    // 到点的正常调度（延迟/排槽），与连接事件解耦——重连不再复活几小时前的话术。
    if (connected) {
      proactivityPresence.markConnected(actorId);
    } else {
      proactivityPresence.markDisconnected(actorId);
    }
  };
  // 消息监控触发器：手机入站消息（微信桥/通用消息桥统一汇入 MessageHub）落库后
  // 识别「日程变动」信号（延迟/改期/取消×会议/时间语境，零 LLM 规则）→ 主动提案。
  // 投递成功后由 delivery 层按 action.* 前缀自动落入代办足迹台账。
  // 统一模块层 · 方案 B 第二步（2026-11-19）：树枝注册表 + 入站三监察
  // （断言冲突/盯梢命中/消息行程信号）的装配收口到 proactivity/module-factory.ts
  // 的 createBranchesLayer（逐字迁移）；HTTP 启停配置面与入站分发点留在 bootstrap，
  // 经返回句柄消费。
  const proactivityBranches = createBranchesLayer({
    dataDir: getDataDir,
    chatFor: (actorId) => resolveChatProvider(actorId),
    scheduleAssertionStore,
    watchTaskStore,
    scheduleTasks: scheduleTaskService,
    pipeline: proactivePipeline,
    speechHub,
    // 扫到消息只登记，攒到窗口由简报评估器一次评估（不再一条一扫就推）
    briefingIntake: (p) => { proactivePipeline.submitProposal(p); },
  });
  const branchRegistry = proactivityBranches.branchRegistry;
  const branchCondenser = proactivityBranches.branchCondenser;
  const assertionConflictWatcher = proactivityBranches.assertionConflictWatcher;
  const watchTaskWatcher = proactivityBranches.watchTaskWatcher;
  const messageWatchTrigger = proactivityBranches.messageWatchTrigger;

  inboundHandlers.push((input) => {
    // 消息前端陈列已撤（2026-10-14 定调）：不再每条入站直推 hub.message_arrived
    // 上岛展示——多数为垃圾消息，打扰体验。消息统一在后台扫描消化：
    // messageWatchTrigger 识别高价值信号（日程变动等）→ 主动提案链路按价值
    // 推送；messageFeeder 供传感内核 message 流；finance 静默入账。
    // 统一模块层：三个监察器按序分发收口到 branches.handleInbound。
    proactivityBranches.handleInbound(input);
    // 入站消息 → 传感内核 message 流。
    // payload.text 带正文（截 500 字）：SourceStore 按 payload.text 建实体索引，
    // 消息正文从此参与跨源检索（「提到三亚的所有来源」能命中消息）。
    messageFeeder({
      actorId: input.actorId,
      at: Date.now(),
      fingerprint: `msg:${input.actorId}:${input.platform}:${input.channelId}:${Date.now()}:${input.text.slice(0, 24)}`,
      salience: "low",
      delta: `来自 ${input.participantName || input.senderName || input.title || input.platform} 的新消息`,
      payload: {
        sender: input.participantName || input.senderName || input.title || String(input.platform),
        text: input.text.slice(0, 500),
      },
    });
    // 微信支付服务通知 → 零 LLM 解析 → 静默自动入账（只落库不推送，查询走 finance.* 工具）
    void financeIngestService.handleInboundMessage(input).catch(() => {});
  });
  // 账单/快递识别（2026-11-13）：短信与邮件两条链路共用同一套规则与汇总台账。
  //
  // 此前短信链路**根本没有分类**——所有入站消息一律按 salience=low 的 message 流
  // 丢进总线，于是「短信里的账单/快递自动识别并汇总」从未成立。这里对短信
  // （platform=sms）与手机通知捕捉（platform=generic 等，物流通知多走这条）
  // 统一跑一遍零 LLM 规则；命中则落台账并发 high 信号。
  //
  // 注意排除「验证码」：用户明确「只是验证码不需要」——验证码不占汇报通道，
  // 但仍会被 classifyBillParcel 标成 otpOnly，不落台账。
  inboundHandlers.push((input) => {
    try {
      billParcelIngest.ingest({
        actorId: input.actorId,
        source: input.platform === "sms" ? "sms" : "notification",
        title: input.title,
        text: input.text,
        externalId: input.externalMessageId,
      });
    } catch (e) {
      console.warn(
        `[BillParcel] 消息链路识别失败（忽略）: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
  });
  // 到点提醒手机端不在场 → 直接走手机系统推送（2026-11-24 三条兜底全删）。
  // 推送受理即完成，失败即丢弃：不入队、不重连补投、不重试。
  // 消息本身已在触发点先落库（history-landing 管线），这里只负责「通知外壳」：
  // 没有推送通道（非华为设备未接入 HMS）就不弹窗，聊天记录里仍然有这条提醒。
  onReminderOfflineRedeliver = (taskId, sessionId, title, message, runAt, preReminder, stageId) => {
    void pushReminderDirectly(
      {
        push: (input) => pushWithChatMirror(input),
        hasChannel: (actorId) => proactivePushService.hasChannel(actorId),
      },
      {
        actorId: sessionId,
        taskId,
        runAt,
        title,
        message,
        preReminder,
        stageId,
      },
    )
      .then((ok) => {
        if (ok) {
          // 触达回执（统一回执层）：手机系统推送受理成功也算送达——这是
          // 手机不在场时唯一的到点触达通道，同样要进台账
          reminderDeliveryLedger.recordDelivered({
            actorId: sessionId,
            taskId,
            title: title || "提醒",
            runAt,
            preReminder,
            ...(stageId ? { stageId } : {}),
            channel: "mobile_push",
          });
        }
      })
      .catch((err) =>
        console.warn(`[ReminderPush] 推送失败（已丢弃）taskId=${taskId}: ${err}`),
      );
  };
  console.log(
    "[Bootstrap] 统一主动性管道已装配（提案→仲裁→投递→反馈 + known actor 持久化；日程预告由 AgentPulse 材料 + Prompt 引导 Agent 自行判断）",
  );
  // 任务状态可查询："我还有什么待办" → agent.tasks.list 工具（只读查
  // agent-task-store，确定性状态列表，LLM 只负责措辞）
  registerAgentTasksTools(toolRegistry);
  console.log("[Bootstrap] 管家任务闭环已装配（到点提醒 speak + agent.tasks.list 查询）");

  // ─── Task 19 健康关怀装配（场景E）───
  // 1) health.query 已随 health-fitness 能力模块注册（"这周跑了几次步"类确定性
  //    统计，服务端聚合返回数字，LLM 只负责措辞）
  // 2) 节律提醒由后台调度器承接：喝水/睡觉/运动预设（默认不创建），
  //    开启 → ScheduleTaskService 每日任务 → 到点 reminderHandler → WS 推送 +
  //    proactivity speak（Task 18 已接通）
  // 节律提醒由后台调度器与 calendar 承接，不再暴露独立工具。
  console.log("[Bootstrap] 健康关怀已装配（health.query 统计问答 + 节律提醒模板）");

  // ─── 财务入站邮件记账装配（财务管家 P1）───
  // 服务已在 agentAccountService 旁构造（skill 注册需要）；
  // 这里后置注入 LLM 抽取与入账告知回调。
  // 链路：邮件网关 → POST /finance/ingest/email/inbound → 关键词预过滤 →
  // 单次 LLM 抽取交易 → 去重 → finance-deep 入账 → 轻量告知。
  if (externalChat?.isEnabled()) {
    financeIngestService.setLlmComplete(async (prompt) => {
      let full = "";
      await externalChat!.streamCompletion(
        `finance-ingest-${Date.now()}`,
        { text: prompt },
        (delta: string) => {
          full += delta;
        },
        undefined,
        {
          systemPromptOverride: prompt,
          ephemeralTurn: true,
          disableThinking: true,
          maxThreadMessages: 0,
        },
      );
      return full;
    });
  }
  financeIngestService.setOnIngested((actorId, message) => {
    proactivityHub.submitIntent({
      actorId,
      kind: "life_reminder",
      importance: "low",
      title: "账单邮件已自动记账",
      summary: message,
      mode: "speak",
      source: "finance",
    });
  });

  // ─── 溯源证据作废钩子 ───
  provenance?.setEvidenceVoidedHook(({ ledgerIds, voidToken, reason }) => {
    console.info(`[provenance] 证据作废级联：${ledgerIds.length} 条 ledger 关联作废（${reason}）`);
    void voidToken;
  });

  // ─── P2-16：记忆系统健康快照（调试用；隔离收尾后改为按请求者收口 + 需设备凭据）───
  app.get("/api/memory/health", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    return getMemoryHealthSnapshot(actorId);
  });

  // 待确认收件箱外观：花钱类主动确认（需点确认）+ 主动动作台账（只读），
  // 统一 list/resolve（/api/approvals）。spend 判定用能力目录 risk=spend。
  const approvalInboxService = new ApprovalInboxService({
    proactivityHub,
    activityStore: agentActivityStore,
    featureCatalog,
    // 任务审批接入（2026-09-19 P1-1）：awaiting_approval 任务进收件箱，
    // approve/reject 委托编排器（审批后真续跑，不再「批了不跑」）
    taskStore: getAgentTaskStore(),
    taskOrchestrator: getAgentTaskOrchestrator(),
    reachRouter,
    // 专家子 Agent 待确认工单（2026-12-23 Phase 2）：confirm_required → 收件箱 → 批准续跑
    delegationPlane: {
      listPendingApprovals: (actorId) => agentCore.getDelegationPlane()?.listPendingApprovals(actorId) ?? [],
      resolvePendingApproval: async (actorId, jobId, decision) => {
        const plane = agentCore.getDelegationPlane();
        if (!plane) return { ok: false, detail: "专家委派编排面未装配" };
        return plane.resolvePendingApproval(actorId, jobId, decision);
      },
    },
  });

  // 设备自绑定鉴权周界（**始终挂载**：分级裁决 token / guest / 拒伪造）。
  // ACCESS_AUTH_REQUIRED 只决定「完全无身份的请求」是否放行，不再决定
  // 「自报邮箱能不能冒充账号」——那一条永远拒绝。
  registerAccessAuthHook(app, accessAuthService);

  // 身份不足时 `actorOf()` 抛 ActorResolutionError（路由内部深处取身份、
  // 没有 reply 可用）；在这里统一转成 401/403 JSON，而不是落到默认的 500。
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ActorResolutionError) {
      return reply.code(error.status).send({
        ok: false,
        code: error.code,
        error: error.message,
      });
    }
    throw error;
  });

  // ─── 闹钟/即时提醒（docs/mobile-agent-reminder-alarm-design.md）───
  // 触发主路在客户端本地（Android 精确闹钟 / iOS 本地通知）；服务端负责落库、
  // 跨设备同步（alarm.sync）与到点兜底触发（alarm.trigger）。
  const alarmClockService = new AlarmClockService({
    wsRegistry: wsConnectionRegistry,
    dataDir: join(getDataDir(), "alarm-clock"),
    // 话术里的「触发时刻」必须按用户时区念（服务器可能跑在 UTC）：唯一来源
    // 与 prompt-context-builder 同源 —— actorContext.resolveClock().timezone
    resolveTimezone: (actorId) => {
      try {
        return actorContext.resolveClock(actorId).timezone;
      } catch {
        return undefined;
      }
    },
    // 语音叫醒：建钟时预合成开场白，随 alarm.sync 下发到端侧缓存（到点不依赖联网）；
    // 到点的 alarm.trigger 只作为兜底路复用同一份音频。
    synthesizeSpeech: async (text) => {
      const result = await ttsService.synthesizeMp3Base64(text);
      // 失败原因必须可见：TTS 账户欠费 / 网关不支持 audio/speech 是最常见的
      // 「闹钟响铃但没有语音」根因，静默降级会让问题看起来像链路 bug。
      if (!result.ok) app.log.warn(`[alarm-clock] TTS 合成失败：${result.reason}`);
      return result.ok ? { format: "mp3", base64: result.base64 } : null;
    },
    // Agent 话术统一走 SpeechHub（人格 + 画像浅层 + 单一主动开口指令块，禁 per-kind 提示词）。
    // kind 只作为事实材料标签；fallback 保证 LLM 熔断/超时也永不空口。
    composeWakeScript: async ({ actorId, label, fireAtLocal, fireAtLocalHour, repeatRule }) =>
      speechHub.speak({
        kind: "alarm_wake",
        sessionId: actorId,
        title: "到点叫用户起床",
        facts: {
          闹钟事项: label,
          触发时刻: fireAtLocal, // 已按用户时区本地化（如「11月9日周一 19:45」），禁用 UTC ISO 原串
          重复规则: repeatRule ?? "仅一次",
          场景: "这是闹钟到点时要念给用户听的起床话，不是聊天回复",
        },
        fallback: buildWakeFallback(label, fireAtLocal, fireAtLocalHour),
        tier: "light",
        importance: "high",
        maxChars: 48,
      }),
    log: {
      info: (msg) => app.log.info(`[alarm-clock] ${msg}`),
      warn: (msg) => app.log.warn(`[alarm-clock] ${msg}`),
    },
  });
  alarmClockService.start();
  alarmClockServiceRef = alarmClockService;
  registerAlarmTools(toolRegistry, alarmClockService, phoneBridgeCoordinator);
  registerAlarmRoutes(app, { alarmClockService });
  app.addHook("onClose", async () => alarmClockService.stop());

  registerHttpRoutes(app, {
    pictureKits,
    // 安全面（2026-12-11）：出口能力授权 / 审计 / 凭证元数据
    egressPolicy,
    credentialBroker,
    // 选点卡拖图重推候选（/api/ride/pickup-candidates）直接调滴图
    mcpClientService,
    toolRegistry,
    skillManager,
    featureCatalog,
    recommendationCatalog,
    autonomySettings,
    travelPlanningService,
    shoppingCompareService,
    skillMetadataValidator,
    realFundsWallet,
    paymentService,
    scheduleTaskService,
    importantDateService,
    scheduleIntentService,
    proactivitySuppressionStore,
    proactivePipeline,
    proactivityPhoneBuckets: phoneSignalBuckets,
    proactivityPresence,
    // 简报用户称呼第一事实源（与调度推送路径同源）
    factStore: structuredFactStore ?? undefined,
    proactivePushService,
    // 「通知即界面」：通知栏按钮的执行入口（未装配则该路由不挂载）
    actionIntentService,
    proactivityFabric: {
      sensorHealth: () => sensorKernel.health(),
      // 树枝配置面（2026-10-22 树状架构 Phase 3）：信息源树枝清单/启停/精简预算。
      // 全部读内存+写 branches.json，零 LLM 零副作用；缺配置回落默认。
      branches: () => ({
        branches: branchRegistry.list().map((b) => ({ ...b, ...branchRegistry.getConfig(b.id) })),
        condenser: branchCondenser.stats(),
      }),
      // 盯梢任务面板（2026-10-22 Muse 对齐件）：列表/删除
      watchTasks: (actorId?: string) => ({
        tasks: watchTaskStore.list(actorId),
      }),
      watchTaskRemove: (actorId: string, id: string) => ({ ok: watchTaskStore.remove(actorId, id) }),
      watchTaskSetActive: (actorId: string, id: string, active: boolean) => ({ ok: watchTaskStore.setActive(actorId, id, active) }),
      branchSetConfig: (patch: { id: string; enabled?: boolean; condense?: boolean; dailyBudget?: number }) => {
        branchRegistry.setConfig(patch.id, {
          ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
          ...(patch.condense !== undefined ? { condense: patch.condense } : {}),
          ...(patch.dailyBudget !== undefined ? { dailyBudget: patch.dailyBudget } : {}),
        });
        return {
          ok: true,
          branch: { ...branchRegistry.get(patch.id), ...branchRegistry.getConfig(patch.id) },
        };
      },
      // 目标自驱循环状态（GoalRunner）：无人对话时 goal 是否在后台推进
      goalRunnerStatus: () => goalRunner.status(),
      // 跨源统一采集库健康（2026-10-10）：窗口条数 / 各 stream 计数 / 实体索引规模
      sourceStats: () => sourceStore.stats(),
      // 情报链路（未判断/待开口/最近判断）：状态面板如实展示池内情况与错误
      intel: () => intelService.status(),
      intelReview: (actorId?: string) =>
        intelService.evaluate(actorId ?? primaryActor() ?? "local_user"),
      // 内容源动态接入（2026-12-01 Muse 对齐件）：信号桥统计 + 轮询源清单
      intelSources: () => ({
        bridge: intelBridge.stats(),
        metrics: contentSourceRegistry.metrics(),
        registry: contentSourceRegistry.list(),
      }),
      intelSourcePoll: () => contentSourceRegistry.tick(),
      // 票务邮件规则漏检埋点（2026-10-11）：预筛命中却零产出 → 计数 + 最近样本。
      // 这是"要不要换 LLM 兜底"的决策数据面（当前 total 恒为 0 表示规则没漏）。
      mailTicketMissStats: () => mailScheduleBridge.missStats(),
      // 跨源实体检索（"提到三亚的所有来源"）——汇聚价值的查询面
      sourceFind: (entity, opts) =>
        sourceStore.findByEntity(entity, opts as Parameters<typeof sourceStore.findByEntity>[1]),
      // 节律采样链健康（睡眠/桌面/屏幕条件化传感器是否还在产出观察）
      rhythmHealth: () => rhythmEngine?.health() ?? null,
      // 邮件反应链测试注入（2026-10-01）：模拟邮件走真实 handleIncoming 链，
      // 走的是这个账号自己那个邮箱的引擎；多账号时不带身份不敢猜归属。
      mailTestInject: async (mail) => {
        // 无显式身份时只认邮件账号归属，不再猜"最近交互用户"或塞幽灵账号
        const actorId = mail.actorId ?? mailWatch.defaultActorId();
        if (!actorId) throw new Error("缺少 actorId：无显式身份且本机邮箱账号不唯一");
        const engine = mailWatch.engineOf(actorId);
        if (!engine) throw new Error(`账号 ${actorId} 还没绑定邮箱，模拟邮件无处可投`);
        return engine.handleIncoming({
          actorId,
          from: mail.from,
          to: mailWatch.mailboxOf(actorId)?.user ?? "",
          subject: mail.subject,
          textSnippet: mail.text,
          date: new Date().toISOString(),
          uid: mail.uid,
          ...(mail.source ? { source: mail.source } : {}),
        });
      },
      // 设置页邮箱接入块：只看这一个账号的状态；授权码绑给提交者本人，
      // 加密落盘后重启续效（主密钥缺失时如实回 persisted:false）
      mailWatchStatus: (actorId: string) => mailWatch.statusFor(actorId),
      mailWatchApplyPass: (input) => mailWatch.saveAccount(input),
      // P3 自诊断（2026-10-01）：「主动性为什么没说话」按 actor 分层快照。
      // 不给 actor 时用最近活跃用户（仅单用户装机有意义）。零 LLM 零副作用。
      whySilent: (actorId?: string) => {
        const id = actorId ?? primaryActor();
        if (!id) return { actorId: null, note: "无指定用户且无活跃用户" };
        const nowMs = Date.now();
        const known = proactivityHub
          .exportActors()
          .find((a) => a.actorId === id);
        const board = worldBoard.getBoard(id);
        const events = readNdjsonTail(join(proactivityFabricPath, "events.ndjson"), 200).filter(
          (e) => (e as { actorId?: string }).actorId === id,
        );
        return {
          actorId: id,
          active判定: known
            ? {
                lastInteractionAt: known.lastInteractionAt,
                lastInteractionAtIso: new Date(known.lastInteractionAt).toISOString(),
                isActive7d: nowMs - known.lastInteractionAt < 7 * 24 * 60 * 60_000,
              }
            : { isActive7d: false, note: "不在 known-actors 表（从未对话/已被清板）" },
          boardCurrent: board?.current ?? null,
          presenceOnline: proactivityPresence.isOnline(id),
          recentEvents: events.slice(-5),
          eventCountAll: events.length,
          turnAsidePending: turnAsideQueue.pending(id).length,
          hint:
            events.length === 0
              ? "零事件：查信源（screen/presence/schedule 传感器是否 alive）与规则节流状态"
              : undefined,
        };
      },
      arbiterPreview: () => {
        const actorId = primaryActor() ?? "local_user";
        return {
          snapshot: arbiterV2.snapshot(actorId),
          preview: {
            interrupt: arbiterV2.previewDecision("interrupt", actorId),
            alert: arbiterV2.previewDecision("alert", actorId),
            normal: arbiterV2.previewDecision("normal", actorId),
          },
          parked: arbiterV2.parkedEntries(),
        };
      },
      goalStats: () => goalBoard.stats(),
      // 成本-产出面（2026-10-19）：哪类目标花得多、达成率高 → 反哺模板优先级
      goalCost: (actorId?: string) => buildGoalCostReport({ goalBoard, goalPlanner, actorId: actorId ?? null }),
      // 夜间内省（确定性）：闲置/显著度/partial 验收 → 需要开口的 finding
      goalIntrospect: (actorId: string) => goalIntrospector.actionable(actorId),
      // 在办事项统一视图（2026-10-19）：goal 只读视图，供前端「在办目标」面板
      // 2026-11-07：支持 includeCompleted（手机端「已完成」筛选），缺省口径不变
      goalView: (actorId: string, opts?: { includeCompleted?: boolean }) =>
        buildUnifiedGoalView({
          goalBoard,
          actorId,
          includeCompleted: opts?.includeCompleted === true,
          progressOf: (g) => goalPlanner.progressLine(g),
          // 共享发现层读点：该目标尚未开口的发现条数（与开口闸读同一份台账）
          pendingFindingsOf: (goalId: string) => discovery.findingsFor(goalId).length,
        }),
      // 目标彻底删除（2026-11-07 手机端左滑删除）：归属校验在 remove 内，
      // goals.json 同步落盘；连带把共享发现层里该目标的未消费发现 settle 成
      // dropped，避免留下指向已删目标的悬空发现
      goalRemove: (actorId: string, goalId: string) => {
        const removed = goalBoard.remove(goalId, actorId);
        if (removed) {
          const fps = discovery
            .findingsFor(goalId, { actorId })
            .map((f) => f.fingerprint);
          if (fps.length > 0) discovery.settle(fps, "dropped");
        }
        return removed;
      },

      // ─── 目标页（2026-12-12，对齐 Muse Goals / Ideas）───
      // 详情：步骤骨架 + 达成判据 + 上次汇报。只读，零副作用。
      goalDetail: (actorId: string, goalId: string) => goalPlanner.detailOf(goalId, actorId),
      // 步骤操作：与对话里的 goal.plan.* 工具同一实现（GoalPlanner），页面与对话
      // 改的是同一份数据。差异只在「改完不顺手推进下一步」——推进由用户点
      // 「继续推进」（goal.plan.advance）显式触发，页面才不会有「点跳过反而开始跑下一步」。
      goalStepAction: (
        actorId: string,
        goalId: string,
        action: {
          op: "done" | "skip" | "reopen" | "fail" | "edit" | "replan";
          stepId?: string;
          title?: string;
          note?: string;
          steps?: string[];
        },
      ) => {
        let result: { ok: boolean; error?: string; step?: unknown };
        switch (action.op) {
          case "done":
            result = goalPlanner.setStepStatus(goalId, actorId, action.stepId!, "done", action.note);
            break;
          case "skip":
            result = goalPlanner.setStepStatus(goalId, actorId, action.stepId!, "skipped", action.note);
            break;
          case "reopen":
            result = goalPlanner.setStepStatus(goalId, actorId, action.stepId!, "todo");
            break;
          case "fail":
            result = goalPlanner.setStepStatus(goalId, actorId, action.stepId!, "failed", action.note);
            break;
          case "edit":
            result = goalPlanner.editStepTitle(goalId, actorId, action.stepId!, action.title ?? "");
            break;
          case "replan":
            result = goalPlanner.replanByUser(goalId, actorId, action.steps ?? []);
            break;
          default:
            return { ok: false, error: `不支持的操作：${String(action.op)}` };
        }
        if (!result.ok) return result;
        // 统一回「改完之后的详情」：页面一次请求就能刷新整页，不用再拉一次。
        return { ok: true, detail: goalPlanner.detailOf(goalId, actorId) };
      },
      // 「继续推进」（2026-12-12 目标详情页）：与对话里说「继续」等价。
      // 不带 confirmExternal —— 外部步骤（下单/发送/支付）仍只能在对话里确认后放行。
      goalAdvance: (actorId: string, goalId: string) => {
        const outcome = goalPlanner.advance(goalId, actorId);
        if (!outcome.ok) return { ok: false as const, error: outcome.error };
        switch (outcome.action) {
          case "dispatched":
          case "already_doing":
          case "finished":
          case "awaiting_confirm":
            return { ok: true as const, outcome: outcome.action };
          case "blocked":
            return { ok: true as const, outcome: "blocked", reason: outcome.reason };
          default:
            return { ok: true as const, outcome: "unknown" };
        }
      },
      // 一键派发（与主对话想法卡的 card.action idea.delegate 共用同一实现）
      goalDelegate: (actorId: string, text: string, opts?: { source?: string }) =>
        delegateIdeaToBackgroundAgent(actorId, text, opts),

      // 想法 = 新建议（后台扫描 + 最近对话熬出的关心建议，IdeasService；2026-12-20
      // 起改为主对话主动消息卡片发放，这里仅保留读接口兼容旧端/目标页）+
      // 旧的冷静期想法（装配层 onIdea / onIdeaItem 落的 idea.* 台账）。
      // 合并时统一兜底「不和其他页面重合」：与日程 / 目标 / 动态页卡片 / 已主动
      // 说过的话 / 新建议撞题的旧条目不再露出。
      goalIdeas: (actorId: string, limit = 20) => {
        const fresh = ideasService.list(actorId, limit).map((i) => ({
          id: i.id,
          title: i.text,
          kind: "suggestion",
          createdAt: i.createdAt,
          readAt: null as number | null,
        }));
        const legacy = agentActivityStore
          .list(actorId, 200)
          .filter((a) => a.kind.startsWith("idea."))
          .map((a) => ({
            id: a.id,
            title: a.summary || a.title,
            kind: a.kind.slice("idea.".length) || "note",
            createdAt: a.createdAt,
            readAt: a.readAt ?? null,
          }))
          .filter((item) => {
            try {
              return !ideasService.isCoveredElsewhere(actorId, item.title);
            } catch {
              return true;
            }
          });
        const seen = new Set<string>();
        const items = [...fresh, ...legacy]
          .filter((item) => {
            const key = String(item.title ?? "").replace(/\s+/g, "");
            if (!key || seen.has(key)) return false;
            seen.add(key);
            return true;
          })
          .sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
          .slice(0, limit);
        return { ideas: items, unread: items.filter((i) => i.readAt == null).length };
      },
      calibration: () => costCalibrator.snapshot(),
      evaluatorProbes: () => mappingExecutor.probes(),
      phraseStats: () => speechHub.stats(),
      callStats: () => proactiveCaller.stats(),
      testCall: (actorId) =>
        proactiveCaller.callAndReport({
          actorId,
          kind: "selftest_call",
          importance: "high",
          title: "呼叫链路自检",
          report: "这是呼叫链路自检：我能主动给你打电话、汇报情况，你也可以直接跟我说话。听得到吗？",
          context: "这是一次链路验证来电，用户可能会简单应答或直接挂断。",
        }),
      emitDeviceSignal: (input) => {
        // 每个物理设备 sensorId 一个推送型 feeder（重复注册自动覆盖），信号进
        // 统一内核：去重/落盘/面板计数与内置传感器完全同权。
        // 2026-12-01：stream/delta 可带——内容类流（桥白名单）+ delta 的信号
        // 经信号桥自动进情报面板做 LLM 分诊（第三方内容源统一上行口）。
        let emit = deviceFeeders.get(input.sensorId);
        if (!emit) {
          emit = registerFeeder(sensorKernel, input.sensorId, (input.stream ?? "device") as Parameters<typeof registerFeeder>[2]);
          deviceFeeders.set(input.sensorId, emit);
        }
        const at = input.at ?? Date.now();
        emit({
          actorId: input.actorId,
          at,
          fingerprint: input.fingerprint ?? `device:${input.sensorId}:${input.kind}:${at}`,
          salience: input.salience ?? (input.delta ? "medium" : "low"),
          ...(input.delta ? { delta: input.delta } : {}),
          ...(input.eventKey ? { eventKey: input.eventKey } : {}),
          payload: { kind: input.kind, ...(input.payload ?? {}) },
        });
        return { ok: true };
      },
      selftest: (fire) =>
        fabricSelftest({
          fire,
          pipeline: proactivePipeline,
          primaryActor,
          arbiterV2,
          sensorKernel,
          evaluatorProbes: () => mappingExecutor.probes(),
          calibration: () => costCalibrator.snapshot(),
          phraseStats: () => speechHub.stats(),
          callStats: () => proactiveCaller.stats(),
          goalStats: () => ({
            ready: goalBoard.readyTray().length,
            goals: goalBoard.readyTray().map((g) => ({ title: g.title, status: g.status })),
          }),
        }),
    },
    agentActivityStore,
    auditTrailService,
    inboxService,
    goalBoard,
    infoHubService,
    upstreamSearchService,
    agentRelayService,
    agentPairingService,
    agentAccountService,
    emailRegistrationService,
    emailOtpService,
    emailSmsService,
    betaWhitelistService,
    betaWaitlistService,
    betaInviteService,
    financeIngestService,
    ingestService,
    icsSubscriptionService,
    computeQuotaService,
    agentMemorySyncService,
    weatherService,
    weatherPrefsService,
    locationCoordinator,
    virtualPhoneService,
    ttsService,
    voiceMessageService,
    imageGenerationService,
    fileProcessingService,
    phoneBridgeCoordinator,
    wechatClawBindingService,
    wechatClawBridgeService,
    messageHubService,
    messagePlatformGateway,
    messageBridgeService,
    browserSessionService,
    companionService,
    runtime,
    wsConnectionRegistry,
    eveningDigestService,
    eveningDigestScheduler,
    agentPulseCheck: (opts) => agentPulseService.check(opts),
    lifeSignalHubService,
    marketSignalService,
    userPersonalizationService,
    webhookService,
    notesService,
    externalChat,
    // 服务接入热替换：PUT /api/service-config 保存后装入新 provider（见 service-config.ts）
    externalChatSwapper: (next) => externalChatHost.swap(next),
    actorByokStatus: (actorId) => actorModelBindings.status(actorId),
    // 云端 byok 保存入口：/api/service-config/model-binding 校验通过后写入这份绑定仓
    actorModelBindings,
    moodInferenceService,
    devicePairingService,
    deviceRegistry,
    accessAuthService,
    approvalInboxService,
    attentionStore,
    reachRouter,
    // 「动态」tab 聚合区块（账单快递台账 + 跨源 mail 要事 + §9 月报卡订阅段）
    billParcelLedger,
    // 快递追踪（2026-12-13）：parcels.tracked[] + 「已取件」路由；打开页面时唤醒扫描器
    parcelTrackingService,
    wakeParcelTracking: () => sensorKernel.wake("parcel_tracking"),
    subscriptionAuditService,
    subscriptionMailScanService: subscriptionMailScan,
    subscriptionDeviceScanService: subscriptionDeviceScanRef,
    subscriptionVisionExtract: ingestVisionExtract,
    sourceStore,
    // 想法建议（2026-12-21 起回到动态页顶部卡片槽；/api/dynamics 的 ideas 区块数据源）
    ideasService,
    brainCenter,
    bodyCenter,
    reflexArc,
  });

  // 手机端对话式首启引导（2026-11-09 定稿）：唯一编排点，装配在 WS 层之前。
  // 开场白为确定性文案（注册称呼 + 管家定位 + 直接问 agent 名字）；
  // 名字由服务端确定性落库，不依赖 LLM 自觉调工具（agent.update_identity
  // 默认不在常驻工具集）。
  const onboardingIntroService = new OnboardingIntroService({
    accounts: agentAccountService,
    memorySync: agentMemorySyncService,
    wsRegistry: wsConnectionRegistry,
    now: () => Date.now(),
  });
  setOnboardingHintRuntime(onboardingIntroService);

  registerWebSocketRoute(app, {
    sessionService,
    mcpClientService,
    realFundsWallet,
    auditService,
    wsConnectionRegistry,
    agentPairingService,
    runtime,
    imageGenerationService,
    computeQuotaService,
    agentMemorySyncService,
    unifiedIdempotencyService,
    phoneBridgeCoordinator,
    // 手机本地数据源变化（统一 hook：phone.data.changed，kind 决定同步哪一路）：
    // 服务端只增量同步变化的数据源，完成后广播动态页刷新——替代此前的定时轮询。
    onPhoneDataChanged: (actorId, kind) => {
      void phoneDataService
        .syncKind(actorId, kind)
        .then(() => {
          wsConnectionRegistry.trySend(
            actorId,
            JSON.stringify({
              type: ServerEventType.DynamicsUpdated,
              payload: { source: "phone", at: new Date().toISOString() },
            }),
          );
        })
        .catch(() => {});
    },
    sharedBrowserCoordinator,
    cdpTunnelHub,
    messageHubService,
    locationCoordinator,
    locationIngest,
    actorContext,
    geofenceProvider: (actorId: string) =>
      locationGeofenceService
        .list(actorId)
        .filter((f) => f.enabled)
        .map((f) => ({
          id: f.id,
          name: f.name,
          latitude: f.latitude,
          longitude: f.longitude,
          radiusMeters: f.radiusMeters,
          event: f.event,
        })),
    // 围栏注册回执（client.geofence_report）：落库供 geofence.list 观测端上真实状态
    onGeofenceSyncReport: (actorId: string, report) => {
      locationGeofenceService.recordClientSync(actorId, { ...report });
    },
    virtualPhoneService,
    devicePairingService,
    userPersonalizationService,
    deviceRegistry,
    eveningDigestScheduler,
    accessAuthService,
    phoneCallCoordinator,
    // 卡片内动作通道（card.action）：卡内下单/支付/物流直接执行，不发消息
    shoppingOrderService,
    // 卡内比价续跑（shopping.login.skip / refresh / shopping.compare.resume）
    shoppingCompareService,
    // 卡内收款确认（payment.pay.check）：queryOrder 原地换卡
    paymentService,
    // 卡内叫车（ride.book.prepare / ride.book.confirm）：两阶段确认不出消息
    bookingService,
    // 卡内想法卡「让它去办」（idea.delegate）：直接派后台任务，不发消息、不跑模型
    goalDelegate: delegateIdeaToBackgroundAgent,
    agentAccountService,
    actorModelBindings,
    petReactionChat: externalChat,
    // 手机状态上报（2026-11-23 M1）：通话/勿扰进管道静默闸，解锁在用刷新在场
    onClientPresenceState: (actorId, state) => {
      // §7.2 的 15 分钟聚合桶与实时状态共用这一条链路，按 payload 区分。
      // 桶必须在这里分流出去：notePhoneState 把缺失的 screenOn 当亮屏，
      // 一帧只带 buckets 的包喂进去会把「人不在」误刷成「人在」。
      if (state.buckets) {
        phoneSignalBuckets.append(actorId, state.buckets);
        return;
      }
      proactivityPresence.notePhoneState(actorId, state);
    },
    onboardingIntroService,
  });

  // MCP 工具异步加载，onReady 时已就绪：二次刷新目录（幂等）
  app.addHook("onReady", async () => {
    featureCatalog.build();
  });

  const shutdownModules = new RuntimeLifecycle();
  shutdownModules.add({ name: "proactiveReview", stop: async () => {
    removeProactiveMemoryBarrier();
    await briefingEvaluatorRef.current?.stop();
  } });
  shutdownModules.add({ name: "agentChat", stop: async () => { agentChatService.stop(); } });
  shutdownModules.add({ name: "mood-persistence", stop: async () => { await moodInferenceService.flush(); } });
  shutdownModules.add({ name: "worker-pool", stop: () => workerPool.terminate() });
  shutdownModules.add({ name: "locationHistoryService", stop: async () => { await locationHistoryService?.close(); } });
  shutdownModules.add({ name: "placeSemanticsService", stop: async () => { await placeSemanticsService.close(); } });
  shutdownModules.add({ name: "locationGeofenceService", stop: async () => { await locationGeofenceService.close(); } });
  shutdownModules.add({ name: "voiceDuplexService", stop: async () => { await voiceDuplexService.stopAll(); } });
  shutdownModules.add({ name: "arrivalMonitorService", stop: async () => { await arrivalMonitorService.stop(); } });
  shutdownModules.add({ name: "habitLoopService", stop: async () => { await habitLoopService.stop(); } });
  shutdownModules.add({ name: "contentSourceRegistry", stop: async () => { await contentSourceRegistry.stop(); } });
  shutdownModules.add({ name: "intelService", stop: async () => { await intelService.stop(); } });
  shutdownModules.add({ name: "ideasService", stop: async () => { ideasService.stop(); } });
  shutdownModules.add({ name: "sensorKernel", stop: async () => { await sensorKernel.stop(); } });
  shutdownModules.add({ name: "worldBoard", stop: async () => { await worldBoard.flush(); } });
  shutdownModules.add({ name: "mappingExecutor", stop: async () => { await mappingExecutor.stop(); } });
  shutdownModules.add({ name: "getTaskHub", stop: async () => { await getTaskHub().flushPersistence(); } });
  shutdownModules.add({ name: "proactivePushService", stop: async () => { await proactivePushService.flush(); } });
  shutdownModules.add({ name: "transferWatchService", stop: async () => { await transferWatchService.stop(); } });
  shutdownModules.add({ name: "eveningDigestScheduler", stop: async () => { await eveningDigestScheduler.stop(); } });
  shutdownModules.add({ name: "billManagementService", stop: async () => { await billManagementService.stop(); } });
  shutdownModules.add({ name: "consumptionLedgerListener", stop: async () => { await consumptionLedgerListener.stop(); } });
  shutdownModules.add({ name: "shoppingCompareService", stop: async () => { await shoppingCompareService.stop(); } });
  shutdownModules.add({ name: "interestWatcher", stop: async () => { await interestWatcher.stop(); } });
  shutdownModules.add({ name: "proactivityHub", stop: async () => { await proactivityHub.stop(); } });
  shutdownModules.add({ name: "proactivePipeline", stop: async () => { await proactivePipeline.stop(); } });
  app.addHook("onClose", () => shutdownModules.stop());

  // 阶段1 守卫：schema ↔ 执行器双向漂移检测（全部注册与注入完成后执行一次）。
  // 「有 schema 无执行器」= 模型调用必报未知工具；「有执行器无 schema」= 工具对
  // LLM 永久不可见。默认告警；TOOL_CONTRACT_STRICT=1 时必须向上抛出并阻断启动。
  checkChatToolDriftAtStartup({
    schemas: getBuiltinAgentChatTools(),
    registeredToolNames: toolRegistry.list(),
  });

  return {
    app,
    sessionService,
    scheduleTaskService,
    scheduleIntentService,
    infoHubService,
    realFundsWallet,
    auditService,
    toolRegistry,
    skillManager,
    skillMetadataValidator,
    agentRelayService,
    wsConnectionRegistry,
    agentPairingService,
    agentAccountService,
    emailRegistrationService,
    agentCore,
    runtime,
    computeQuotaService,
    agentMemorySyncService,
    unifiedIdempotencyService,
    weatherService,
    weatherPrefsService,
    ttsService,
    voiceCapabilityService,
    voiceMessageService,
    imageGenerationService,
    fileProcessingService,
    emailSmsService,
    emailOtpService,
    mediaMusicService,
    financeDeepService,
    billManagementService,
    socialOutreachService,
    codeSandboxService,
    virtualPhoneService,
    messageHubService,
    messagePlatformGateway,
    messageBridgeService,
    voiceDialogueService,
    habitLoopService,
    arrivalMonitorService,
    voiceDuplexService,
    bookingOrderStore,
    featureCatalog,
    intelligentReminderService: intelligentReminder.reminderService,
    reminderResponsePersistence: intelligentReminder.userResponsePersistence,
    mcpClientService,
    lifeSignalHubService,
    marketSignalService,
    hookBus,
    webhookService,
    notesService,
    externalChat,
    moodInferenceService,
    transferWatchService,
    deviceRegistry,
    devicePairingService,
    accessAuthService,
    approvalInboxService,
    attentionStore,
    reachRouter,
    reachDecisionService,
    proactiveContext,
    /** 通道 B · 主动闲聊诊断入口（立即巡检一轮；force 绕过冷却） */
    agentChatCheck: (opts) => agentChatService.check(opts),
    brainCenter,
    bodyCenter,
    reflexArc,
  };
}
