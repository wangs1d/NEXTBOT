import { Buffer } from "node:buffer";
import { MiniMaxTTSAdapter } from "./voice-dialogue/adapters/minimax-tts-adapter.js";
import { inspectMp3, type VoiceQualityVerdict } from "./alarm-clock/voice-quality.js";

/**
 * 文本转语音服务：
 * - 优先使用用户自定义 OpenAI 兼容语音端点（2026-12-12 服务接入页 TTS「自定义」，
 *   CUSTOM_TTS_API_KEY/BASE_URL/MODEL/VOICE，保存即热生效；用户显式配置的用户意图最高）
 * - 其次 Breeze Blue TTS（2026-11-18 接入；配了 BREEZE_API_KEY 就优先，
 *   失败再按顺序回退，BREEZE_TTS_ENABLED=0 可临时关掉而不删密钥）
 * - 再次 MiniMax TTS（speech-2.5，中文拟真度佳，按字符计费）
 * - 最后硅基流动 CosyVoice2（OpenAI 兼容 /audio/speech，中文；SILICONFLOW_API_KEY
 *   按 .env 配置，旧实现没接线会导致「闹钟响铃却没有 agent 说话」）
 * - 均未配置时仅返回文本供前端本地播报
 * （OpenAI TTS 已随「OpenAI 不再提供接入支持」的产品决策移除，不再作为回退通道）
 */
export interface TtsQualityReport {
  score: number;
  degraded: boolean;
  warnings: string[];
  metrics: Record<string, number>;
}

function qualityReport(v: VoiceQualityVerdict): TtsQualityReport {
  return { score: v.score, degraded: v.degraded, warnings: v.warnings, metrics: v.metrics };
}

export class TtsService {
  private custom: {
    apiKey: string;
    baseUrl: string;
    model: string;
    voice: string;
  } | null = null;
  private customFingerprint = "";
  private minimax: MiniMaxTTSAdapter | null = null;
  private breeze: {
    apiKey: string;
    baseUrl: string;
    voiceId: string;
    modelId: string;
    outputFormat: string;
    languageCode: string;
  } | null = null;
  private breezeFingerprint = "";
  private siliconflow: {
    apiKey: string;
    baseUrl: string;
    model: string;
    voice: string;
    sampleRate: 32000 | 44100;
    gain?: number;
  } | null = null;
  private siliconflowFingerprint = "";
  private minimaxFingerprint = "";

  /**
   * 按 env 指纹惰性解析客户端：密钥/网关变化时重建（服务接入页保存密钥后
   * PUT /api/service-config 写 env 即热生效，无需重启——与 mutable-chat-provider
   * 的主对话热替换同一时序语义）。
   */
  private resolveClients(): void {
    // Breeze Blue TTS：HTTP /v1/text-to-speech/{voice_id}，鉴权走 xi-api-key。
    // 密钥/音色/开关任一变化都重建配置，和下面几家保持同一热生效语义。
    const breezeKey = process.env.BREEZE_API_KEY?.trim() ?? "";
    const breezeEnabled = !["0", "false", "no", "off"].includes(
      (process.env.BREEZE_TTS_ENABLED?.trim() || "1").toLowerCase(),
    );
    const breezeBaseUrl = (
      process.env.BREEZE_TTS_BASE_URL?.trim() || "https://api.breeze.blue/v1"
    ).replace(/\/+$/, "");
    const breezeVoice = process.env.BREEZE_TTS_VOICE?.trim() || "voc_u3nxkd5578wc";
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
      this.breeze = breezeEnabled && breezeKey
        ? {
            apiKey: breezeKey,
            baseUrl: breezeBaseUrl,
            voiceId: breezeVoice,
            modelId: breezeModel,
            outputFormat: breezeFormat,
            languageCode: breezeLanguage,
          }
        : null;
    }
    // 自定义 OpenAI 兼容语音端点（服务接入页 TTS「自定义」保存后写 CUSTOM_TTS_*，
    // 与其它家同一热生效语义：指纹变化即重建）。baseUrl 缺失视为配置不完整，不启用。
    const customKey = process.env.CUSTOM_TTS_API_KEY?.trim() ?? "";
    const customBaseUrl = (
      process.env.CUSTOM_TTS_BASE_URL?.trim() || ""
    ).replace(/\/+$/, "");
    const customModel = process.env.CUSTOM_TTS_MODEL?.trim() || "tts-1";
    const customVoice = process.env.CUSTOM_TTS_VOICE?.trim() || "alloy";
    const customFp = `${customKey}@${customBaseUrl}@${customModel}@${customVoice}`;
    if (customFp !== this.customFingerprint) {
      this.customFingerprint = customFp;
      this.custom =
        customKey && customBaseUrl
          ? { apiKey: customKey, baseUrl: customBaseUrl, model: customModel, voice: customVoice }
          : null;
    }
    // MiniMax TTS（speech-2.5）
    const minimaxKey = process.env.MINIMAX_API_KEY?.trim() ?? "";
    if (minimaxKey !== this.minimaxFingerprint) {
      this.minimaxFingerprint = minimaxKey;
      this.minimax = new MiniMaxTTSAdapter();
    }
    // 硅基流动 TTS：.env 里 SILICONFLOW_API_KEY / SILICONFLOW_TTS_MODEL 已配置，
    // 但旧实现只读 MiniMax + OpenAI，整条中文语音通道被跳过。voice 需用
    // "<model>:<speaker>" 形式；只给短名时按当前模型补齐前缀。
    //
    // 音色/音质（2026-11-09 用户反馈「声音有点沙哑」后逐音色实测）：
    // anna 峰值仅 0.18（其它音色 0.47~0.96）、静音段底噪最高、频谱质心最低，
    // 为听清而推大音量就把声码器颗粒感全暴露 → 主观发闷发沙。diana 电平健康、
    // 底噪最低、质心最高。再把 mp3 采样率从默认 24kHz 提到 44.1kHz——mp3 端点
    // 只接受 32000/44100（实测 48000 报 20015），24kHz 本身就偏闷。
    const sfKey = process.env.SILICONFLOW_API_KEY?.trim() ?? "";
    const sfBaseUrl = (
      process.env.SILICONFLOW_TTS_BASE_URL?.trim() || "https://api.siliconflow.cn/v1"
    ).replace(/\/+$/, "");
    const sfModel =
      process.env.SILICONFLOW_TTS_MODEL?.trim() || "FunAudioLLM/CosyVoice2-0.5B";
    const sfVoiceRaw = process.env.SILICONFLOW_TTS_VOICE?.trim() || "diana";
    const sfVoice = sfVoiceRaw.includes(":") ? sfVoiceRaw : `${sfModel}:${sfVoiceRaw}`;
    const sfSampleRate: 32000 | 44100 =
      process.env.SILICONFLOW_TTS_SAMPLE_RATE?.trim() === "32000" ? 32000 : 44100;
    const sfGainRaw = process.env.SILICONFLOW_TTS_GAIN?.trim() ?? "";
    const sfGainNum = Number(sfGainRaw);
    const sfGain =
      sfGainRaw && Number.isFinite(sfGainNum)
        ? Math.max(-10, Math.min(10, sfGainNum))
        : undefined;
    const sfFp = `${sfKey}@${sfBaseUrl}@${sfModel}@${sfVoice}@${sfSampleRate}@${sfGain ?? ""}`;
    if (sfFp !== this.siliconflowFingerprint) {
      this.siliconflowFingerprint = sfFp;
      this.siliconflow = sfKey
        ? {
            apiKey: sfKey,
            baseUrl: sfBaseUrl,
            model: sfModel,
            voice: sfVoice,
            sampleRate: sfSampleRate,
            gain: sfGain,
          }
        : null;
    }
  }

  isEnabled(): boolean {
    this.resolveClients();
    return (
      this.custom !== null ||
      this.breeze !== null ||
      this.minimax?.isEnabled() ||
      this.siliconflow !== null
    );
  }

  /**
   * 获取当前使用的 TTS 提供商名称
   */
  getProvider(): string {
    this.resolveClients();
    if (this.custom) return "custom";
    if (this.breeze) return "breeze";
    if (this.minimax?.isEnabled()) return "minimax";
    if (this.siliconflow) return "siliconflow";
    return "none";
  }

  /**
   * 统一音质门禁：坏音频（错误 JSON / 截断流 / 全零占位 / 时长异常）绝不能
   * 作为「合成成功」落盘，否则叫醒到点只有静音。采样率偏低只告警不拒绝——
   * 网关固定 24kHz 时「音质略差」仍好过「完全没有声音」。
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
   * 非音频响应（key 无效 / 额度用尽时会回 JSON）必须显式判错，否则错误文本
   * 会被音质门禁当成音频拒绝后一路回退，却看不到根因。
   */
  private async synthesizeWithBreeze(text: string): Promise<Buffer> {
    const cfg = this.breeze!;
    const url =
      `${cfg.baseUrl}/text-to-speech/${encodeURIComponent(cfg.voiceId)}` +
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
   * OpenAI 兼容 /audio/speech 端点统一通道：硅基流动 CosyVoice2 与用户自定义
   * 网关共用。走 fetch 而非 OpenAI SDK：SDK 的 voice 被窄化成固定枚举，而
   * CosyVoice2 等端点的 voice 是 "<model>:<speaker>" 自定义串。sample_rate/gain
   * 是硅基流动扩展参数，自定义端点不带（OpenAI 风格端点对未知参数会 400）。
   * 返回非音频（余额不足/模型下架时会回 JSON）必须显式判错，否则会把错误
   * 文本当 mp3 缓存进 voiceClips，到点播出来是一片静音。
   */
  private async fetchOpenAiCompatSpeech(
    cfg: {
      apiKey: string;
      baseUrl: string;
      model: string;
      voice: string;
      sampleRate?: 32000 | 44100;
      gain?: number;
    },
    text: string,
    provider: string,
  ): Promise<Buffer> {
    const res = await fetch(`${cfg.baseUrl}/audio/speech`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: cfg.model,
        input: text,
        voice: cfg.voice,
        response_format: "mp3",
        ...(cfg.sampleRate !== undefined ? { sample_rate: cfg.sampleRate } : {}),
        ...(cfg.gain !== undefined ? { gain: cfg.gain } : {}),
        stream: false,
      }),
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) {
      const detail = (await res.text().catch(() => "")).slice(0, 200);
      throw new Error(`${provider} TTS HTTP ${res.status}: ${detail}`);
    }
    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("audio") && !contentType.includes("octet-stream")) {
      const detail = (await res.text().catch(() => "")).slice(0, 200);
      throw new Error(`${provider} TTS 返回非音频 (${contentType}): ${detail}`);
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 128) throw new Error(`${provider} TTS 音频过短 (${buf.length} bytes)`);
    return buf;
  }

  private synthesizeWithSiliconFlow(text: string): Promise<Buffer> {
    return this.fetchOpenAiCompatSpeech(this.siliconflow!, text, "SiliconFlow");
  }

  /**
   * 生成为 mp3 的 base64；未配置密钥或失败时 ok=false，语音通话仍可以仅靠 transcript。
   * 优先自定义端点（若配置），随后 Breeze / MiniMax / 硅基流动依次回退
   */
  async synthesizeMp3Base64(text: string): Promise<
    | { ok: true; format: "mp3"; base64: string; provider?: string; quality?: TtsQualityReport }
    | { ok: false; reason: string }
  > {
    const result = await this.synthesizeMp3Buffer(text);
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
  async synthesizeMp3Buffer(text: string): Promise<
    | { ok: true; format: "mp3"; buffer: Buffer; provider?: string; quality?: TtsQualityReport }
    | { ok: false, reason: string }
  > {
    const trimmed = text.trim();
    if (!trimmed) return { ok: false, reason: "empty text" };
    const clipped = trimmed.length > 450 ? `${trimmed.slice(0, 447)}…` : trimmed;
    this.resolveClients();

    // 1. 用户自定义 OpenAI 兼容端点（服务接入页显式配置，用户意图优先）
    if (this.custom) {
      try {
        const buffer = await this.fetchOpenAiCompatSpeech(this.custom, clipped, "Custom");
        const quality = this.guardMp3(buffer, clipped.length, "custom");
        console.log(`[TtsService] 使用自定义端点 TTS 合成成功 (${buffer.length} bytes, quality=${quality.score})`);
        return { ok: true, format: "mp3", buffer, provider: "custom", quality: qualityReport(quality) };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.warn(`[TtsService] 自定义端点 TTS 失败，回退到 Breeze: ${msg}`);
      }
    }

    // 2. Breeze Blue（部署方 env 直配；失败按既有顺序回退）
    if (this.breeze) {
      try {
        const buffer = await this.synthesizeWithBreeze(clipped);
        const quality = this.guardMp3(buffer, clipped.length, "breeze");
        console.log(
          `[TtsService] 使用 Breeze TTS 合成成功 (${buffer.length} bytes, quality=${quality.score})`,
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
        console.warn(`[TtsService] Breeze TTS 失败，回退到 MiniMax: ${msg}`);
      }
    }

    // 3. 尝试 MiniMax TTS（speech-2.5，中文拟真度最佳）
    if (this.minimax?.isEnabled()) {
      try {
        const result = await this.minimax.synthesize(clipped);
        const buffer = Buffer.from(result.data);
        const quality = this.guardMp3(buffer, clipped.length, "minimax");
        console.log(`[TtsService] 使用 MiniMax TTS 合成成功 (${buffer.length} bytes)`);
        return { ok: true, format: "mp3", buffer, provider: "minimax", quality: qualityReport(quality) };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.warn(`[TtsService] MiniMax TTS 失败，回退到硅基流动: ${msg}`);
      }
    }

    // 4. 硅基流动 CosyVoice2（中文）——OpenAI 兼容语音端点，部署方
    // SILICONFLOW_API_KEY 配好即可出真实中文语音。
    if (this.siliconflow) {
      try {
        const buffer = await this.synthesizeWithSiliconFlow(clipped);
        const quality = this.guardMp3(buffer, clipped.length, "siliconflow");
        console.log(`[TtsService] 使用 SiliconFlow TTS 合成成功 (${buffer.length} bytes, quality=${quality.score})`);
        return { ok: true, format: "mp3", buffer, provider: "siliconflow", quality: qualityReport(quality) };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        console.warn(`[TtsService] SiliconFlow TTS 失败，无更多回退: ${msg}`);
      }
    }

    return {
      ok: false,
      reason:
        "未配置任何可用 TTS 服务（CUSTOM_TTS_API_KEY / BREEZE_API_KEY / MINIMAX_API_KEY / SILICONFLOW_API_KEY）",
    };
  }
}
