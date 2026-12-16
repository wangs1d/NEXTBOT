import type { FastifyInstance } from "fastify";

import { requireActor } from "../../http/request-actor.js";
import type { TtsService } from "../../services/tts-service.js";

export type TtsVoiceRouteDeps = {
  ttsService: TtsService;
};

/**
 * 手机端「设置 → 服务接入 → 语音合成（TTS）」音色选择接口。
 *
 * 平台统一使用自己的 Breeze API Key，用户不需要也不能配置密钥；
 * 只需从平台收藏的 Breeze 音色里选一个并保存。
 *
 * 隔离语义（铁律）：身份只认请求凭据裁决出的 actorId，
 *   - GET 只读取该 actor 自己的已选音色；
 *   - PUT 只写入该 actor 自己的偏好，用户之间互不可见、互不覆盖。
 */
export function registerTtsVoiceRoutes(app: FastifyInstance, deps: TtsVoiceRouteDeps): void {
  app.get("/api/tts/voices", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    let voices;
    try {
      voices = await deps.ttsService.listBreezeVoices();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(502).send({ ok: false, error: `音色列表获取失败：${message}` });
    }
    const stored = await deps.ttsService.getActorVoiceId(actorId);
    const defaultVoiceId = deps.ttsService.getDefaultBreezeVoiceId();
    const has = (id: string | null): id is string =>
      Boolean(id) && voices.some((v) => v.voiceId === id);
    const selectedVoiceId = has(stored)
      ? stored
      : has(defaultVoiceId)
        ? defaultVoiceId
        : voices[0]?.voiceId ?? null;
    return {
      ok: true,
      provider: "breeze",
      configured: deps.ttsService.isEnabled(),
      voices,
      selectedVoiceId,
      defaultVoiceId,
    };
  });

  /**
   * 试听代理：手机端不直连 Breeze CDN（部分网络下拨号无响应/播放器直链兼容差），
   * 统一经本服务转发音频字节，并复用调用方的登录/设备鉴权。
   */
  app.get("/api/tts/voices/:voiceId/preview", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const params = (request.params ?? {}) as { voiceId?: unknown };
    const voiceId = typeof params.voiceId === "string" ? params.voiceId.trim() : "";
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(voiceId)) {
      return reply.code(400).send({ ok: false, error: "voiceId 格式非法" });
    }
    let voices;
    try {
      voices = await deps.ttsService.listBreezeVoices();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(502).send({ ok: false, error: `音色列表获取失败：${message}` });
    }
    const voice = voices.find((v) => v.voiceId === voiceId);
    if (!voice) {
      return reply.code(404).send({ ok: false, error: "音色不存在" });
    }
    if (!voice.previewUrl) {
      return reply.code(404).send({ ok: false, error: "该音色暂无试听音频" });
    }
    try {
      const upstream = await fetch(voice.previewUrl, {
        method: "GET",
        signal: AbortSignal.timeout(20_000),
      });
      if (!upstream.ok) {
        return reply
          .code(502)
          .send({ ok: false, error: `试听音频获取失败（HTTP ${upstream.status}）` });
      }
      const audio = Buffer.from(await upstream.arrayBuffer());
      if (audio.length === 0) {
        return reply.code(502).send({ ok: false, error: "试听音频为空" });
      }
      const contentType = upstream.headers.get("content-type") || "audio/mpeg";
      return reply
        .header("Content-Type", contentType)
        .header("Cache-Control", "private, max-age=86400")
        .send(audio);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(502).send({ ok: false, error: `试听音频获取失败：${message}` });
    }
  });

  app.put("/api/tts/voice", async (request, reply) => {
    const actorId = requireActor(request, reply, { mode: "device" });
    if (!actorId) return;
    const body = (request.body ?? {}) as { voiceId?: unknown; voice_id?: unknown };
    const raw =
      typeof body.voiceId === "string"
        ? body.voiceId
        : typeof body.voice_id === "string"
          ? body.voice_id
          : "";
    const voiceId = raw.trim();
    if (!voiceId) {
      return reply.code(400).send({ ok: false, error: "voiceId 不能为空" });
    }
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(voiceId)) {
      return reply.code(400).send({ ok: false, error: "voiceId 格式非法" });
    }
    let voices;
    try {
      voices = await deps.ttsService.listBreezeVoices();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return reply.code(502).send({ ok: false, error: `音色校验失败：${message}` });
    }
    if (!voices.some((v) => v.voiceId === voiceId)) {
      return reply.code(400).send({ ok: false, error: "所选音色不在可用列表中" });
    }
    await deps.ttsService.setActorVoiceId(actorId, voiceId);
    return { ok: true, selectedVoiceId: voiceId };
  });
}