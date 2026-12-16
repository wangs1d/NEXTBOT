import { Buffer } from "node:buffer";

import { ActorTtsVoiceStore } from "./actor-tts-voice-store.js";
import { inspectMp3, type VoiceQualityVerdict } from "./alarm-clock/voice-quality.js";

/**
 * 文本转语音服务（Breeze Blue 单通道，2026-12-16 收口）：
 * - 全站统一使用部署方的 Breeze API Key（BREEZE_API_KEY），用户不再配置
 *   MiniMax / 自定义 OpenAI 兼容端点，也不接触任何密钥；
 * - 每个用户（actor）在手机端「服务接入」里选择喜欢的音色，按 actor 隔离存
 *   在 ActorTtsVoiceStore；合成时按 actor 取自己的音色，未选则用 env 默认音色；
 * - 均未配置时仅返回失败结果，由调用方降级为文字。
 */
export interface TtsQualityReport {
  score: number;
  degraded: boolean;
  warnings: string[];
  metrics: Record<string, number>;
}

export type TtsSynthesizeOptions = {
  /** 请求者身份；提供时按该 actor 的已选音色合成 */
  actorId?: string;
  /** 显式指定音色（优先级最高，主要给测试/内部调用用） */
  voiceId?: string;
};

export type BreezeVoiceOption = {
  voiceId: string;
  name: string;
  description: string;
  previewUrl: string;
  gender: string | null;
  languageCode: string | null;
  category: string | null;
};

const DEFAULT_BREEZE_VOICE_ID = "voc_u3nxkd5578wc";
const BREEZE_VOICE_CACHE_TTL_MS = 60_000;

function qualityReport(v: VoiceQualityVerdict): TtsQualityReport {
  return { score: v.score, degraded: v.degraded, warnings: v.warnings, metrics: v.metrics };
}

export class TtsService {
  private breeze: {
    apiKey: string;
    baseUrl: string;
    voiceId: string;
    modelId: string;
    outputFormat: string;
    languageCode: string;
  } | null = null;
  private breezeFingerprint = "";
  private breezeVoicesCache: {
    fingerprint: string;
    expiresAt: number;
    voices: BreezeVoiceOption[];
  } | null = null;

  constructor(
    private readonly actorVoiceStore: ActorTtsVoiceStore = new ActorTtsVoiceStore(),
  ) {}

  /**
   * 按 env 指纹惰性解析配置：密钥/网关变化时重建（运维改 .env 后热生效）。
   */
  private resolveClients(): void {
    // Breeze Blue TTS：HTTP /v1/text-to-speech/{voice_id}，鉴权走 xi-api-key。
    const breezeKey = process.env.BREEZE_API_KEY?.trim() ?? "";
    const breezeEnabled = !["0", "false", "no", "off"].includes(
      (process.env.BREEZE_TTS_ENABLED?.trim() || "1").toLowerCase(),
    );
    const breezeBaseUrl = (
      process.env.BREEZE_TTS_BASE_URL?.trim() || "https://api.breeze.blue/v1"
    ).replace(/\/+$/, "");
    const breezeVoice = process.env.BREEZE_TTS_VOICE?.trim() || DEFAULT_BREEZE_VOICE_ID;
    const breezeModel = process.env.BREEZE_TTS_MODEL?.trim() || "breeze-tts-2";
    // 音质门禁拒绝 <32kHz；Breeze 默认 mp3 是 24kHz，必须显式要求 44.1k。
    const breezeFormat = process.env.BREEZE_TTS_OUTPUT_FORMAT?.trim() || "mp3_44100_128";
    const breezeLanguage = process.env.BREEZE_TTS_LANGUAGE?.trim() || "";
    const breezeFp = [
      breezeKey,
      breezeEnabled,
      breezeBaseUrl,
      breezeVoice,
      breezeModel,
      breezeFormat,
      breezeLanguage,
    ].join("@");
    if (breezeFp !== this.breezeFingerprint) {
      this.breezeFingerprint = breezeFp;
      this.breeze =
        breezeEnabled && breezeKey
          ? {
              apiKey: breezeKey,
              baseUrl: breezeBaseUrl,
              voiceId: breezeVoice,
              modelId: breezeModel,
              outputFormat: breezeFormat,
              languageCode: breezeLanguage,
            }
          : null;
      this.breezeVoicesCache = null;
    }
  }

  isEnabled(): boolean {
    this.resolveClients();
    return this.breeze !== null;
  }

  /** 当前使用的 TTS 提供商名称（Breeze 单通道）。 */
  getProvider(): string {
    this.resolveClients();
    return this.breeze ? "breeze" : "none";
  }

  /** env 配置的默认音色（用户未选择时的兜底）。 */
  getDefaultBreezeVoiceId(): string {
    this.resolveClients();
    return this.breeze?.voiceId || DEFAULT_BREEZE_VOICE_ID;
  }

  /**
   * 拉取平台账号收藏的 Breeze 音色（即手机端可选的音色列表）。
   * 带 60 秒内存缓存；Breeze 不可用时抛错，由路由层转成 502。
   */
  async listBreezeVoices(options?: { refresh?: boolean }): Promise<BreezeVoiceOption[]> {
    this.resolveClients();
    const cfg = this.breeze;
    if (!cfg) throw new Error("Breeze TTS 未配置（缺少 BREEZE_API_KEY 或已禁用）");
    const fingerprint = `${cfg.apiKey}@${cfg.baseUrl}`;
    const now = Date.now();
    if (
      !options?.refresh &&
      this.breezeVoicesCache &&
      this.breezeVoicesCache.fingerprint === fingerprint &&
      this.breezeVoicesCache.expiresAt > now
    ) {
      return this.breezeVoicesCache.voices;
    }

    const res = await fetch(`${cfg.baseUrl}/voices?favorites_only=true&page_size=100`, {
      method: "GET",
      headers: { "xi-api-key": cfg.apiKey },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`Breeze 音色列表 HTTP ${res.status}: ${detail}`);
    }
    const payload = (await res.json()) as {
      voices?: Array<Record<string, unknown>>;
    };
    const voices: BreezeVoiceOption[] = (payload.voices ?? [])
      .map((raw) => ({
        voiceId: typeof raw.voice_id === "string" ? raw.voice_id.trim() : "",
        name: typeof raw.name === "string" ? raw.name.trim() : "",
        description: typeof raw.description === "string" ? raw.description.trim() : "",
        previewUrl: typeof raw.preview_url === "string" ? raw.preview_url.trim() : "",
        gender: typeof raw.gender === "string" ? raw.gender : null,
        languageCode: typeof raw.language_code === "string" ? raw.language_code : null,
        category:
          typeof raw.primary_category_code === "string" ? raw.primary_category_code : null,
      }))
      .filter((v) => v.voiceId.length > 0);

    this.breezeVoicesCache = {
      fingerprint,
      expiresAt: now + BREEZE_VOICE_CACHE_TTL_MS,
      voices,
    };
    return voices;
  }

  async getActorVoiceId(actorId: string): Promise<string | null> {
    return this.actorVoiceStore.get(actorId);
  }

  async setActorVoiceId(actorId: string, voiceId: string): Promise<void> {
    await this.actorVoiceStore.set(actorId, voiceId);
  }

  async clearActorVoiceId(actorId: string): Promise<void> {
    await this.actorVoiceStore.clear(actorId);
  }

  /**
   * 统一音质门禁：坏音频（错误 JSON / 截断流 / 全零占位 / 时长异常）绝不能
   * 作为「合成成功」落盘，否则叫醒到点只有静音。采样率偏低只告警不拒绝。
   */
  private guardMp3(buf: Buffer, textLength: number, provider: string): VoiceQualityVerdict {
    const v = inspectMp3(buf, textLength);
    if (!v.ok) throw new Error(`音质门禁拒绝 (${provider}): ${v.reasons.join("; ")}`);
    if (v.degraded) {
      console.warn(`[TtsService] ${provider} 音质告警: ${v.warnings.join("; ")}`);
    }
    return v;
  }

  /**
   * Breeze Blue：xi-api-key 鉴权 + /v1/text-to-speech/{voice_id}。
   * 非音频响应（key 无效 / 额度用尽时会回 JSON）必须显式判错。
   */
  private async synthesizeWithBreeze(text: string, voiceId: string): Promise<Buffer> {
    const cfg = this.breeze!;
    const url =
      `${cfg.baseUrl}/text-to-speech/${encodeURIComponent(voiceId)}` +
      `?output_format=${encodeURIComponent(cfg.outputFormat)}`;
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "xi-api-key": cfg.apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text,
        model_id: cfg.modelId,
        ...(cfg.languageCode ? { language_code: cfg.languageCode } : {}),
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`Breeze TTS HTTP ${res.status}: ${detail}`);
    }
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("audio") && !contentType.includes("octet-stream")) {
      const detail = (await res.text().catch(() => "")).slice(0, 300);
      throw new Error(`Breeze TTS 返回非音频 (${contentType}): ${detail}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 128) throw new Error(`Breeze TTS 音频过短 (${buf.length} bytes)`);
    return buf;
  }

  /**
   * 生成为 mp3 的 base64；未配置密钥或失败时 ok=false，语音通话仍可以仅靠 transcript。
   */
  async synthesizeMp3Base64(
    text: string,
    options?: TtsSynthesizeOptions,
  ): Promise<
    | { ok: true; format: "mp3"; base64: string; provider?: string; quality?: TtsQualityReport }
    | { ok: false; reason: string }
  > {
    const result = await this.synthesizeMp3Buffer(text, options);
    if (!result.ok) return result;
    return {
      ok: true,
      format: "mp3",
      base64: result.buffer.toString("base64"),
      provider: result.provider,
      quality: result.quality,
    };
  }

  /**
   * 生成为 mp3 的 Buffer（用于落地为可重播语音消息文件）。
   * 与 `synthesizeMp3Base64` 同源，但不做 base64 编码，便于直接写盘。
   */
  async synthesizeMp3Buffer(
    text: string,
    options?: TtsSynthesizeOptions,
  ): Promise<
    | { ok: true; format: "mp3"; buffer: Buffer; provider?: string; quality?: TtsQualityReport }
    | { ok: false; reason: string }
  > {
    const trimmed = text.trim();
    if (!trimmed) return { ok: false, reason: "empty text" };
    const clipped = trimmed.length > 450 ? `${trimmed.slice(0, 447)}…` : trimmed;
    this.resolveClients();
    if (!this.breeze) {
      return { ok: false, reason: "未配置 Breeze TTS（BREEZE_API_KEY）" };
    }

    // 音色优先级：显式 voiceId > 该 actor 自己的选择 > env 默认音色
    let voiceId = options?.voiceId?.trim() ?? "";
    if (!voiceId && options?.actorId?.trim()) {
      voiceId = (await this.actorVoiceStore.get(options.actorId.trim())) ?? "";
    }
    if (!voiceId) voiceId = this.breeze.voiceId;

    try {
      const buffer = await this.synthesizeWithBreeze(clipped, voiceId);
      const quality = this.guardMp3(buffer, clipped.length, "breeze");
      console.log(
        `[TtsService] 使用 Breeze TTS 合成成功 (${buffer.length} bytes, voice=${voiceId}, quality=${quality.score})`,
      );
      return {
        ok: true,
        format: "mp3",
        buffer,
        provider: "breeze",
        quality: qualityReport(quality),
      };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      console.warn(`[TtsService] Breeze TTS 合成失败: ${msg}`);
      return { ok: false, reason: msg };
    }
  }
}