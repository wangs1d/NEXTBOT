/**
 * TtsService（Breeze 单通道，2026-12-16 收口）回归：
 *   - 未配置 BREEZE_API_KEY 时能力为 none，不会偷偷回落到旧 MiniMax / 自定义端点；
 *   - 请求打到 /text-to-speech/{voice_id}，音色优先用调用方指定/按 actor 选择；
 *   - 非音频响应必须判错；音质门禁对坏音频拒绝、24kHz 只告警。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { TtsService } from "../src/services/tts-service.js";

const ENV_KEYS = [
  "BREEZE_API_KEY",
  "BREEZE_TTS_ENABLED",
  "BREEZE_TTS_BASE_URL",
  "BREEZE_TTS_VOICE",
  "BREEZE_TTS_MODEL",
  "BREEZE_TTS_OUTPUT_FORMAT",
  "BREEZE_TTS_LANGUAGE",
  "CUSTOM_TTS_API_KEY",
  "CUSTOM_TTS_BASE_URL",
  "CUSTOM_TTS_MODEL",
  "CUSTOM_TTS_VOICE",
  "MINIMAX_API_KEY",
  "OPENAI_API_KEY",
  "OPENAI_TTS_API_KEY",
  "OPENAI_TTS_BASE_URL",
  "SILICONFLOW_API_KEY",
  "SILICONFLOW_TTS_MODEL",
] as const;

function withIsolatedEnv<T>(fn: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const k of ENV_KEYS) saved.set(k, process.env[k]);
  const savedFetch = globalThis.fetch;
  for (const k of ENV_KEYS) delete process.env[k];
  return fn().finally(() => {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    globalThis.fetch = savedFetch;
  });
}

function fakeMp3(frameCount = 60, sampleRate: 44100 | 24000 = 44100): Buffer {
  const mpeg2 = sampleRate === 24000;
  const frameLen = mpeg2 ? 192 : 417;
  const head = Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00", "latin1");
  const frames: Buffer[] = [head];
  let seed = 0x1234_5678;
  for (let f = 0; f < frameCount; f++) {
    const frame = Buffer.alloc(frameLen);
    frame[0] = 0xff;
    frame[1] = mpeg2 ? 0xf3 : 0xfb;
    frame[2] = mpeg2 ? 0x84 : 0x90;
    frame[3] = 0x00;
    for (let i = 4; i < frameLen; i++) {
      seed = (Math.imul(seed, 1_664_525) + 1_013_904_223) >>> 0;
      frame[i] = (seed >>> 16) & 0xff;
    }
    frames.push(frame);
  }
  return Buffer.concat(frames);
}

function brokenMp3(): Buffer {
  return Buffer.concat([Buffer.from("ID3\x03\x00\x00\x00\x00\x00\x00", "latin1"), Buffer.alloc(2048, 0)]);
}

function configureBreeze(): void {
  process.env.BREEZE_API_KEY = "brz_test_key";
  process.env.BREEZE_TTS_BASE_URL = "https://breeze.test.local/v1";
  process.env.BREEZE_TTS_VOICE = "voc_default";
}

test("Breeze 默认请求：44.1kHz mp3 合格音频带 quality 报告", async () => {
  await withIsolatedEnv(async () => {
    configureBreeze();
    let seenUrl = "";
    let seenBody: Record<string, unknown> = {};
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      seenUrl = String(url);
      seenBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      return new Response(fakeMp3(), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    }) as typeof fetch;

    const svc = new TtsService();
    assert.equal(svc.isEnabled(), true);
    assert.equal(svc.getProvider(), "breeze");

    const result = await svc.synthesizeMp3Base64("早上好，该起床啦");
    assert.equal(result.ok, true);
    if (!result.ok) return;
    assert.equal(result.provider, "breeze");
    assert.equal(result.format, "mp3");
    assert.equal(result.quality?.degraded, false);
    assert.equal(result.quality?.score, 100);
    assert.equal(result.quality?.metrics.sampleRate, 44100);

    assert.match(seenUrl, /\/v1\/text-to-speech\/voc_default\?output_format=mp3_44100_128$/);
    assert.equal(seenBody.text, "早上好，该起床啦");
  });
});

test("显式 voiceId 优先于默认音色", async () => {
  await withIsolatedEnv(async () => {
    configureBreeze();
    let seenUrl = "";
    globalThis.fetch = (async (url: string | URL | Request) => {
      seenUrl = String(url);
      return new Response(fakeMp3(), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      });
    }) as typeof fetch;

    const result = await new TtsService().synthesizeMp3Base64("早上好", {
      voiceId: "voc_warm",
    });
    assert.equal(result.ok, true);
    assert.match(seenUrl, /\/text-to-speech\/voc_warm\?/);
  });
});

test("Breeze 返回 JSON 错误：必须判错，绝不把错误文本当音频", async () => {
  await withIsolatedEnv(async () => {
    configureBreeze();
    globalThis.fetch = (async () =>
      new Response('{"detail":"insufficient balance"}', {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })) as typeof fetch;

    const svc = new TtsService();
    const result = await svc.synthesizeMp3Base64("早上好");
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.reason, /返回非音频/);
  });
});

test("音质门禁：24kHz 只降级告警不拒绝，全零占位必须拒绝", async () => {
  await withIsolatedEnv(async () => {
    configureBreeze();
    globalThis.fetch = (async () =>
      new Response(fakeMp3(60, 24000), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      })) as typeof fetch;
    const lowSr = await new TtsService().synthesizeMp3Base64("早上好，该起床啦");
    assert.equal(lowSr.ok, true, "24kHz 不是坏音频，丢掉会让叫醒彻底没声音");
    if (!lowSr.ok) return;
    assert.equal(lowSr.quality?.degraded, true);
    assert.match(lowSr.quality?.warnings.join(" ") ?? "", /采样率偏低/);

    globalThis.fetch = (async () =>
      new Response(brokenMp3(), {
        status: 200,
        headers: { "Content-Type": "audio/mpeg" },
      })) as typeof fetch;
    const broken = await new TtsService().synthesizeMp3Base64("早上好，该起床啦");
    assert.equal(broken.ok, false, "坏音频不能当成 mp3 落盘（到点会播一片静音）");
  });
});

test("未配置 Breeze：旧 MiniMax / 自定义端点 env 不再生效，如实报 none", async () => {
  await withIsolatedEnv(async () => {
    process.env.MINIMAX_API_KEY = "mk-legacy";
    process.env.CUSTOM_TTS_API_KEY = "ck-legacy";
    process.env.CUSTOM_TTS_BASE_URL = "https://old.example.com/v1";
    let called = false;
    globalThis.fetch = (async () => {
      called = true;
      return new Response(fakeMp3(), { status: 200, headers: { "Content-Type": "audio/mpeg" } });
    }) as typeof fetch;

    const svc = new TtsService();
    assert.equal(svc.isEnabled(), false);
    assert.equal(svc.getProvider(), "none");
    const result = await svc.synthesizeMp3Base64("早上好");
    assert.equal(result.ok, false);
    assert.equal(called, false, "不应再偷偷回落到旧通道");
  });
});