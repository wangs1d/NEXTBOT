// 手机授权源 24h 兜底传感器单测（2026-12-10）：
// ① 对每个在线 actor 的 sms/call_log 各触发一次 syncKind（同一个入口）
// ② 单路失败不影响其余，且 collect 不产信号（数据走 feeder→信号桥，避免双投）
// ③ 默认间隔 24h，env 可覆写；transport=poll 不空转退避
import assert from "node:assert/strict";
import test from "node:test";

import {
  PhoneDataFallbackSensor,
  PHONE_DATA_FALLBACK_POLL_MS,
} from "../src/proactivity/sensors/phone-data-fallback-sensor.js";

test("兜底：对在线 actor 的 sms/call_log 各触发同一 syncKind 入口一次", async () => {
  const calls: Array<[string, string]> = [];
  const sensor = new PhoneDataFallbackSensor({
    onlineActorIds: () => ["a@example.com", "b@example.com"],
    syncKind: async (actorId, kind) => { calls.push([actorId, kind]); },
    pollIntervalMs: 24 * 3600_000,
  });

  const signals = await sensor.collect();

  assert.deepEqual(calls, [
    ["a@example.com", "sms"], ["a@example.com", "call_log"],
    ["b@example.com", "sms"], ["b@example.com", "call_log"],
  ]);
  // 兜底不产 Signal：数据由 syncKind → feeder → 信号桥产出
  assert.equal(signals.length, 0);
});

test("兜底：单路 syncKind 失败不影响其余 actor/源", async () => {
  const calls: string[] = [];
  const sensor = new PhoneDataFallbackSensor({
    onlineActorIds: () => ["a@example.com", "b@example.com"],
    syncKind: async (actorId, kind) => {
      calls.push(`${actorId}:${kind}`);
      if (actorId === "a@example.com" && kind === "sms") throw new Error("bridge offline");
    },
    pollIntervalMs: 1000,
  });

  await sensor.collect();

  assert.deepEqual(calls, [
    "a@example.com:sms", "a@example.com:call_log",
    "b@example.com:sms", "b@example.com:call_log",
  ]);
});

test("兜底：无在线 actor 时零调用、零信号", async () => {
  let n = 0;
  const sensor = new PhoneDataFallbackSensor({
    onlineActorIds: () => [],
    syncKind: async () => { n += 1; },
    pollIntervalMs: 1000,
  });
  assert.equal((await sensor.collect()).length, 0);
  assert.equal(n, 0);
});

test("兜底：默认间隔 24h、transport=poll（固定间隔不空转退避）", () => {
  const sensor = new PhoneDataFallbackSensor({
    onlineActorIds: () => [],
    syncKind: async () => {},
  });
  assert.equal(sensor.pollIntervalMs, PHONE_DATA_FALLBACK_POLL_MS);
  assert.equal(PHONE_DATA_FALLBACK_POLL_MS, 24 * 3600_000);
  assert.equal(sensor.transport, "poll");
  assert.equal(sensor.id, "phone_data_fallback");
});
