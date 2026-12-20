import { randomUUID } from "crypto";
import { ServerEventType } from "../protocol.js";
import { getHistoryLanding, type HistoryLandingPort } from "../proactivity/history-landing.js";
import type { TtsService } from "./tts-service.js";
import type { VoiceMessageService } from "./voice-message-service.js";
import type { VoiceDialogueService } from "./voice-dialogue/voice-dialogue-service.js";
import type { ClientPushPort } from "../ports/client-push-port.js";

/**
 * Agent 底层语音能力中枢（TTS + WS 推送 + 能力自描述）。
 *
 * 设计目标：
 *   1. **底层能力**：TTS 是 Agent 的基础能力，与具体业务（电话触达、提醒闹钟、
 *      主动消息、对话式交互等）解耦。业务方只需向本服务请求"合成+推送"。
 *   2. **Agent 自调度**：Agent 对用户说话统一走 `voice.send_message`（语音条）——
 *      合成结果必须由可见、可重播的语音气泡承载；不存在「只出声、不落气泡」的
 *      Agent 播报入口（2026-12-16 用户定调，原 voice.speak 工具已删除）。
 *   3. **单一传输抽象**：所有"对用户说话"的 WS 推送走本服务统一的事件类型，
 *      客户端只需订阅 `agent.voice.*` 事件族即可覆盖所有语音场景。
 *
 * 与既有模块的关系：
 *   - `TtsService`：保留，纯合成（mp3 base64），不感知 WS。
 *   - `VoiceDialogueService`：保留，Provider 注册表（多 TTS/LLM 提供商切换）。
 *   - `VirtualPhoneService`：保留，电话触达专用（带前摇振铃 + 来电 UI）；其 TTS 合成
 *     仍直接调 `TtsService`，但 `agent.proactive_voice` 等非电话场景统一改走本服务。
 */

/** 语音播报模式。 */
export type VoiceSpeakMode =
  /** 即时播报：立即推送音频，客户端后台播放，无 UI 强制（默认）。 */
  | "instant"
  /** 提醒式播报：推送带标题/优先级的事件，客户端可显示通知卡片 + 播放音频。 */
  | "reminder";

/** voice.speak / synthesizeAndPush 的参数。 */
export interface VoiceSpeakParams {
  /** 目标用户 ID（一般等于 actorId）。 */
  toUserId: string;
  /** 要朗读的文字内容。 */
  text: string;
  /** 播报模式，默认 "instant"。 */
  mode?: VoiceSpeakMode;
  /** reminder 模式下的标题（仅 mode="reminder" 生效）。 */
  title?: string;
  /** reminder 模式下的优先级。 */
  priority?: "low" | "medium" | "high" | "urgent";
  /** 关联的会话 ID / traceId，便于客户端做去重与上下文关联。 */
  traceId?: string;
  /**
   * 归属线程键（主会话 = actorId；旁聊 = `side:<actor>:<id>`）。
   * 客户端据此把语音条落回触发它的那条线程：固定落主线程会让「旁聊里
   * 让 Agent 发语音」表现为工具成功但对话里没有语音条（2026-12-16 真机）。
   */
  threadId?: string;
  /** TTS 语音配置（透传给底层 provider，可选）。 */
  voiceId?: string;
  speed?: number;
}

/** 语音播报结果。 */
export interface VoiceSpeakResult {
  ok: boolean;
  /** 本次播报的唯一 ID（用于 stop / 审计）。 */
  voiceId?: string;
  /** 是否成功推送到用户 WS。 */
  pushed?: boolean;
  /** TTS 提供商（minimax / openai / none）。 */
  provider?: string;
  /** 失败原因。 */
  error?: string;
  /** TTS 未启用时的兜底提示。 */
  skippedReason?: string;
}

/** Agent 语音能力自描述（供能力清单 / 工具元数据使用）。 */
export interface VoiceCapabilityInfo {
  /** TTS 是否可用（至少一个 provider 已配置）。 */
  ttsEnabled: boolean;
  /** 当前 TTS 提供商（custom / breeze / minimax / siliconflow / none）。 */
  ttsProvider: "custom" | "breeze" | "minimax" | "siliconflow" | "none";
  /** 已注册的语音对话 provider 列表。 */
  availableProviders: string[];
}

export interface VoiceCapabilityDeps {
  ttsService: TtsService;
  voiceDialogueService: VoiceDialogueService;
  wsRegistry: ClientPushPort;
  /** 语音消息落盘服务（可选；未注入时 voice.send_message 工具不可用）。 */
  voiceMessageService?: VoiceMessageService;
  /** 对话历史落账管线（统一出口）；未注入 = 生产唯一实例。语音条必须先落 WAL 再推 WS。 */
  historyLanding?: HistoryLandingPort;
  logger?: {
    info: (msg: string, ...args: unknown[]) => void;
    warn: (msg: string, ...args: unknown[]) => void;
    error: (msg: string, ...args: unknown[]) => void;
  };
}

export class VoiceCapabilityService {
  constructor(private readonly deps: VoiceCapabilityDeps) {}

  /**
   * 纯 TTS 合成（不推送 WS）。
   * 业务方需要音频字节但不需立即对用户播报时使用（如微信桥、电话来电预生成）。
   */
  async synthesize(text: string): Promise<
    | { ok: true; format: "mp3"; base64: string; provider?: string }
    | { ok: false; reason: string }
  > {
    return this.deps.ttsService.synthesizeMp3Base64(text);
  }

  /**
   * 合成 + 推送：Agent "对用户说话" 的统一入口。
   *
   * 推送事件：
   *   - mode="instant"  → `agent.voice.speak`（轻量，客户端后台播放）
   *   - mode="reminder" → `agent.voice.alarm`（带标题/优先级，客户端可显示卡片）
   *
   * TTS 未启用时仍推送事件，但 tts 字段为 null，客户端可用本地 TTS 兜底。
   */
  async speak(params: VoiceSpeakParams): Promise<VoiceSpeakResult> {
    const toUserId = params.toUserId?.trim();
    if (!toUserId) return { ok: false, error: "toUserId 不能为空" };
    const text = params.text?.trim();
    if (!text) return { ok: false, error: "text 不能为空" };

    const mode: VoiceSpeakMode = params.mode === "reminder" ? "reminder" : "instant";
    const voiceId = randomUUID();

    // 合成（失败也继续推送，让客户端用文本兜底）；按目标用户取自己的音色
    const ttsResult = await this.deps.ttsService.synthesizeMp3Base64(text, {
      actorId: toUserId,
      ...(params.voiceId ? { voiceId: params.voiceId } : {}),
    });
    const ttsPayload = ttsResult.ok
      ? { format: ttsResult.format, base64: ttsResult.base64, provider: ttsResult.provider }
      : { format: null, skippedReason: ttsResult.reason };

    const eventPayload: Record<string, unknown> = {
      voiceId,
      toUserId,
      text,
      mode,
      traceId: params.traceId ?? null,
      tts: ttsPayload,
      timestamp: new Date().toISOString(),
      ...(params.threadId ? { threadId: params.threadId } : {}),
    };

    if (mode === "reminder") {
      eventPayload.title = params.title ?? "语音提醒";
      eventPayload.priority = params.priority ?? "medium";
    }

    const eventType =
      mode === "reminder" ? ServerEventType.AgentVoiceAlarm : ServerEventType.AgentVoiceSpeak;

    const pushed = this.deps.wsRegistry.trySend(
      toUserId,
      JSON.stringify({ type: eventType, payload: eventPayload }),
    );

    if (!pushed) {
      this.deps.logger?.warn?.(
        `[VoiceCapability] WS 推送失败（用户离线）：toUserId=${toUserId} mode=${mode}`,
      );
    }

    return {
      ok: true,
      voiceId,
      pushed,
      provider: ttsResult.ok ? ttsResult.provider : undefined,
      skippedReason: ttsResult.ok ? undefined : ttsResult.reason,
    };
  }

  /**
   * 发送微信式可重播语音消息：合成 + 落盘 + 推 WS `agent.voice.message` 事件。
   *
   * 与 `speak()` 的区别：
   *   - `speak()`：即时播报，无 UI，客户端后台播放一次性。
   *   - `sendMessage()`：落地为可重播语音消息，客户端渲染为微信式语音气泡，
   *     可多次点击重播，带 mediaUrl / durationMs / transcript。
   *
   * TTS 失败时仍推送事件（tts 字段为 null），客户端可降级为纯文本消息。
   */
  async sendMessage(params: VoiceSpeakParams): Promise<
    | {
        ok: true;
        messageId: string;
        mediaUrl: string;
        durationMs: number;
        transcript: string;
        pushed: boolean;
        provider?: string;
      }
    | { ok: false; error: string }
  > {
    const toUserId = params.toUserId?.trim();
    if (!toUserId) return { ok: false, error: "toUserId 不能为空" };
    const text = params.text?.trim();
    if (!text) return { ok: false, error: "text 不能为空" };

    const voiceMessageService = this.deps.voiceMessageService;
    if (!voiceMessageService) {
      return { ok: false, error: "VoiceMessageService 未注入，voice.send_message 不可用" };
    }

    // 合成 + 落盘
    const stored = await voiceMessageService.composeAndStore(text, toUserId);
    const messageId = randomUUID();
    const traceId = params.traceId ?? null;
    const nowMs = Date.now();
    // 线程归属：显式 threadId > 主会话（actorId）。所有线程（主/旁聊/笔记）共用一份 WAL，
    // 带上线程键才能按线程回放；漏带会把旁聊语音条落到主会话或干脆拉不出来。
    const threadId = params.threadId?.trim() || toUserId;
    const landing = this.deps.historyLanding ?? getHistoryLanding();
    // 统一时间线排序键（2026-12-16）：落 WAL 与 WS 事件共用同一个 order，
    // 实时落屏与历史回填/重启后的排序完全一致。
    const messageOrder = landing.reserveOrder?.(toUserId);

    if (!stored.ok) {
      // TTS 失败：仍推一条带 transcript 的事件，让客户端降级为纯文本消息
      const eventPayload = {
        messageId,
        toUserId,
        text,
        transcript: text,
        mediaUrl: null,
        durationMs: 0,
        traceId,
        timestamp: new Date(nowMs).toISOString(),
        skippedReason: stored.reason,
        ...(typeof messageOrder === "number" ? { order: messageOrder } : {}),
        ...(params.threadId ? { threadId: params.threadId } : {}),
      };
      // 先落库再推送：客户端展示的是文字兜底泡（transcript），WAL 也按文本行留底，
      // 重开/换设备历史回填与当轮形态一致（同一 messageId 幂等去重）。
      try {
        landing.land({
          actorId: toUserId,
          messageId,
          text,
          ts: nowMs,
          source: "voice_message",
          kind: "voice_message",
          threadId,
          ...(traceId ? { turnId: traceId } : {}),
          ...(typeof messageOrder === "number" ? { walExtra: { order: messageOrder } } : {}),
        });
      } catch (err) {
        this.deps.logger?.warn?.(`[VoiceCapability] 语音降级留底失败（忽略）: ${err}`);
      }
      this.deps.wsRegistry.trySend(
        toUserId,
        JSON.stringify({ type: ServerEventType.AgentVoiceMessage, payload: eventPayload }),
      );
      return {
        ok: false,
        error: stored.reason,
      };
    }

    const voiceMessage = {
      messageId,
      mediaUrl: stored.mediaUrl,
      durationMs: stored.durationMs,
      transcript: text,
      provider: stored.provider,
    };
    const eventPayload = {
      messageId,
      toUserId,
      text,
      transcript: text,
      mediaUrl: stored.mediaUrl,
      durationMs: stored.durationMs,
      traceId,
      timestamp: new Date(nowMs).toISOString(),
      provider: stored.provider,
      ...(typeof messageOrder === "number" ? { order: messageOrder } : {}),
      ...(params.threadId ? { threadId: params.threadId } : {}),
    };

    // 先落库、再推送（对齐主流 IM「消息与通知分离」）：语音条写入 WAL 后，重启、
    // 换设备、切线程都能从 /api/chat-data/history 按同一 messageId 回填语音气泡。
    // 正文留空（assistantText=""），语音内容在 voiceMessage 结构化载荷里——避免历史
    // 回放同时冒出一条与语音内容重复的文字气泡。
    try {
      landing.land({
        actorId: toUserId,
        messageId,
        text: "",
        ts: nowMs,
        source: "voice_message",
        kind: "voice_message",
        threadId,
        ...(traceId ? { turnId: traceId } : {}),
        walExtra: {
          voiceMessage,
          ...(typeof messageOrder === "number" ? { order: messageOrder } : {}),
        },
      });
    } catch (err) {
      this.deps.logger?.warn?.(`[VoiceCapability] 语音条留底失败（忽略）: ${err}`);
    }

    const pushed = this.deps.wsRegistry.trySend(
      toUserId,
      JSON.stringify({ type: ServerEventType.AgentVoiceMessage, payload: eventPayload }),
    );

    if (!pushed) {
      this.deps.logger?.warn?.(
        `[VoiceCapability] sendMessage WS 推送失败（用户离线）：toUserId=${toUserId}`,
      );
    }

    return {
      ok: true,
      messageId,
      mediaUrl: stored.mediaUrl,
      durationMs: stored.durationMs,
      transcript: text,
      pushed,
      provider: stored.provider,
    };
  }

  /**
   * 主动语音通知（旧 `agent.proactive_voice` 通道的统一封装）。
   * 供 ProactiveOutboundMessageService 等"非 Agent 直调"场景使用。
   */
  async pushProactiveVoice(
    toUserId: string,
    title: string,
    text: string,
    traceId?: string,
  ): Promise<boolean> {
    const messageId = randomUUID();
    // 先落库再推送：主动语音在手机端也会落成对话气泡，换设备/重启后要能回填。
    const proactiveLanding = this.deps.historyLanding ?? getHistoryLanding();
    const proactiveOrder = proactiveLanding.reserveOrder?.(toUserId);
    try {
      proactiveLanding.land({
        actorId: toUserId,
        messageId,
        text,
        source: "push_delivered",
        kind: "voice_proactive",
        threadId: toUserId,
        ...(typeof proactiveOrder === "number"
          ? { walExtra: { order: proactiveOrder } }
          : {}),
      });
    } catch (err) {
      this.deps.logger?.warn?.(`[VoiceCapability] 主动语音留底失败（忽略）: ${err}`);
    }
    const ttsResult = await this.deps.ttsService.synthesizeMp3Base64(`${title}。${text}`, {
      actorId: toUserId,
    });
    return this.deps.wsRegistry.trySend(
      toUserId,
      JSON.stringify({
        type: "agent.proactive_voice",
        payload: {
          messageId,
          title,
          text,
          traceId: traceId ?? null,
          ...(typeof proactiveOrder === "number" ? { order: proactiveOrder } : {}),
          tts: ttsResult.ok
            ? { format: ttsResult.format, base64: ttsResult.base64, provider: ttsResult.provider }
            : null,
        },
      }),
    );
  }

  /** 能力自描述：供 Agent 能力清单 / HTTP /phone/me 等接口暴露。 */
  getCapabilityInfo(): VoiceCapabilityInfo {
    return {
      ttsEnabled: this.deps.ttsService.isEnabled(),
      ttsProvider: this.deps.ttsService.getProvider() as VoiceCapabilityInfo["ttsProvider"],
      availableProviders: this.deps.voiceDialogueService.getAvailableProviders(),
    };
  }
}
