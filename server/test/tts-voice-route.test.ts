import assert from "node:assert/strict";
import test, { after } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import Fastify from "fastify";

import { registerTtsVoiceRoutes } from "../src/routes/http/tts-voices.js";
import { ActorTtsVoiceStore } from "../src/services/actor-tts-voice-store.js";
import { TtsService } from "../src/services/tts-service.js";

const SCRATCH = mkdtempSync(join(tmpdir(), "tts-voice-route-"));

type FetchCall = { url: string; init: RequestInit };

function fakeMp3(frames = 60): Buffer {
  const frameLen = Math.floor((144 * 128_000) / 44_100);
  const chunks: Buffer[] = [];
  for (let i = 0; i < frames; i += 1) {
    const frame = Buffer.alloc(frameLen);
    frame[0] = 0xff;
    frame[1] = 0xfb;
    frame[2] = 0x90;
    frame[3] = 0xc4;
    for (let j = 4; j < frameLen; j += 1) frame[j] = (i * 31 + j * 7) % 251;
    chunks.push(frame);
  }
  return Buffer.concat(chunks);
}

function makeApp(ttsService: TtsService) {
  const app = Fastify();
  app.addHook("preHandler", async (request) => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    const claimed =
      typeof query.userId === "string" ? query.userId.trim() : "";
    (request as unknown as { accessIdentity?: unknown }).accessIdentity = claimed
      ? { actorId: claimed, source: "token", placeholder: false }
      : { actorId: "inst_test-device", source: "guest", placeholder: false };
  });
  registerTtsVoiceRoutes(app, { ttsService });
  return app;
}

const savedEnv = {
  BREEZE_API_KEY: process.env.BREEZE_API_KEY,
  BREEZE_TTS_VOICE: process.env.BREEZE_TTS_VOICE,
  BREEZE_TTS_ENABLED: process.env.BREEZE_TTS_ENABLED,
};
process.env.BREEZE_API_KEY = "brz_test_key";
process.env.BREEZE_TTS_VOICE = "voc_default";
process.env.BREEZE_TTS_ENABLED = "1";

const originalFetch = globalThis.fetch;
const calls: FetchCall[] = [];
globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
  const call: FetchCall = { url: String(url), init: init ?? {} };
  calls.push(call);
  if (String(url).includes("/voices?")) {
    return new Response(
      JSON.stringify({
        voices: [
          {
            voice_id: "voc_default",
            name: "默认音色",
            description: "默认音色描述",
            preview_url: "https://cdn.example.com/default.mp3",
            gender: "female",
            language_code: "zh",
            primary_category_code: "animation",
          },
          {
            voice_id: "voc_warm",
            name: "邻家暖心",
            description: "亲切自然",
            preview_url: "https://cdn.example.com/warm.mp3",
            gender: "female",
            language_code: "zh",
            primary_category_code: "social-media",
          },
          {
            voice_id: "voc_calm",
            name: "守木匠心",
            description: "低沉温和",
            preview_url: "https://cdn.example.com/calm.mp3",
            gender: "male",
            language_code: "zh",
            primary_category_code: "narration",
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (String(url).startsWith("https://cdn.example.com/")) {
    return new Response(new Uint8Array(fakeMp3(12)), {
      status: 200,
      headers: { "content-type": "audio/mpeg" },
    });
  }
  if (String(url).includes("/text-to-speech/")) {
    return new Response(fakeMp3(), {
      status: 200,
      headers: { "content-type": "audio/mpeg" },
    });
  }
  return new Response("not found", { status: 404 });
}) as typeof fetch;

after(() => {
  globalThis.fetch = originalFetch;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(SCRATCH, { recursive: true, force: true });
});

test("音色列表：返回平台 Breeze 音色（含试听链接）与该 actor 的当前选择", async () => {
  const tts = new TtsService(new ActorTtsVoiceStore(join(SCRATCH, "tts-voices-1.json")));
  const app = makeApp(tts);
  try {
    const res = await app.inject({ method: "GET", url: "/api/tts/voices?userId=a@x.com" });
    assert.equal(res.statusCode, 200);
    const body = res.json();
    assert.equal(body.ok, true);
    assert.equal(body.provider, "breeze");
    assert.equal(body.voices.length, 3);
    assert.equal(body.voices[0].voiceId, "voc_default");
    assert.equal(body.voices[1].previewUrl, "https://cdn.example.com/warm.mp3");
    assert.equal(body.selectedVoiceId, "voc_default");
    const listCall = calls.find((c) => c.url.includes("/voices?"));
    assert.ok(listCall, "应调用 Breeze 音色列表");
    assert.ok(listCall.url.includes("favorites_only=true"));
    assert.equal((listCall.init.headers as Record<string, string>)["xi-api-key"], "brz_test_key");
  } finally {
    await app.close();
  }
});

test("音色选择按 actor 隔离：A 选的 B 看不到，也覆盖不了 A；合成时使用本人音色", async () => {
  const tts = new TtsService(new ActorTtsVoiceStore(join(SCRATCH, "tts-voices-2.json")));
  const app = makeApp(tts);
  try {
    const putA = await app.inject({
      method: "PUT",
      url: "/api/tts/voice?userId=a@x.com",
      payload: { voiceId: "voc_warm" },
    });
    assert.equal(putA.statusCode, 200);
    assert.equal(putA.json().selectedVoiceId, "voc_warm");

    const getA = await app.inject({ method: "GET", url: "/api/tts/voices?userId=a@x.com" });
    const getB = await app.inject({ method: "GET", url: "/api/tts/voices?userId=b@x.com" });
    assert.equal(getA.json().selectedVoiceId, "voc_warm");
    assert.equal(getB.json().selectedVoiceId, "voc_default", "B 不应看到 A 的选择");

    const putB = await app.inject({
      method: "PUT",
      url: "/api/tts/voice?userId=b@x.com",
      payload: { voiceId: "voc_calm" },
    });
    assert.equal(putB.statusCode, 200);

    const getA2 = await app.inject({ method: "GET", url: "/api/tts/voices?userId=a@x.com" });
    assert.equal(getA2.json().selectedVoiceId, "voc_warm", "B 修改不覆盖 A");

    calls.length = 0;
    const synthA = await tts.synthesizeMp3Buffer("你好，这是 A", { actorId: "a@x.com" });
    assert.equal(synthA.ok, true);
    const synthB = await tts.synthesizeMp3Buffer("你好，这是 B", { actorId: "b@x.com" });
    assert.equal(synthB.ok, true);
    const synthGuest = await tts.synthesizeMp3Buffer("你好，陌生人", { actorId: "c@x.com" });
    assert.equal(synthGuest.ok, true);

    const voiceUrls = calls
      .filter((c) => c.url.includes("/text-to-speech/"))
      .map((c) => c.url);
    assert.equal(voiceUrls.length, 3);
    assert.ok(voiceUrls[0].includes("/text-to-speech/voc_warm?"));
    assert.ok(voiceUrls[1].includes("/text-to-speech/voc_calm?"));
    assert.ok(voiceUrls[2].includes("/text-to-speech/voc_default?"), "未选择走默认音色");
  } finally {
    await app.close();
  }
});

test("试听代理：返回音色音频字节，未知音色 404", async () => {
  const tts = new TtsService(new ActorTtsVoiceStore(join(SCRATCH, "tts-voices-4.json")));
  const app = makeApp(tts);
  try {
    const ok = await app.inject({
      method: "GET",
      url: "/api/tts/voices/voc_warm/preview?userId=a@x.com",
    });
    assert.equal(ok.statusCode, 200);
    assert.match(String(ok.headers["content-type"]), /audio\/mpeg/);
    assert.ok(ok.rawPayload.length > 0);

    const missing = await app.inject({
      method: "GET",
      url: "/api/tts/voices/voc_unknown/preview?userId=a@x.com",
    });
    assert.equal(missing.statusCode, 404);
  } finally {
    await app.close();
  }
});

test("非法音色 / 不在收藏列表中的音色被拒绝", async () => {
  const tts = new TtsService(new ActorTtsVoiceStore(join(SCRATCH, "tts-voices-3.json")));
  const app = makeApp(tts);
  try {
    const badFormat = await app.inject({
      method: "PUT",
      url: "/api/tts/voice?userId=a@x.com",
      payload: { voiceId: "../../etc/passwd" },
    });
    assert.equal(badFormat.statusCode, 400);
    const unknown = await app.inject({
      method: "PUT",
      url: "/api/tts/voice?userId=a@x.com",
      payload: { voiceId: "voc_not_in_list" },
    });
    assert.equal(unknown.statusCode, 400);
    assert.match(unknown.json().error, /不在可用列表/);
  } finally {
    await app.close();
  }
});