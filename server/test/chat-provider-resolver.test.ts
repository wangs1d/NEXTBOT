// 统一 chat 模型出口（2026-12-08 定调）：归属统一 + 口径人格统一。
//   1. 有可用 BYOK → 用用户的 key（钱是他的额度）
//   2. 有绑定却取不出（主密钥轮换/密文损坏）→ null，绝不回落平台顶上
//   3. 无绑定 / 无 actorId → 回落运营方 provider（仅单机形态；
//      多租户云端 ACCESS_AUTH_REQUIRED=1 时调用方把 fallback gate 成 null → BYOK-only）
// 主动性各模块（情报判定、成稿、开口、浓缩、通话）与用户轮共用这一份实现。
import assert from "node:assert/strict";
import { test } from "node:test";

import { createChatProviderResolver } from "../src/external-model/chat-provider-resolver.js";
import type { ActorModelBindingStore } from "../src/external-model/actor-model-bindings.js";
import type { ExternalChatProvider } from "../src/external-model/types.js";

function fakeProvider(tag: string, enabled = true): ExternalChatProvider {
  return { tag, isEnabled: () => enabled } as unknown as ExternalChatProvider;
}

/** 假绑定仓：只需要 get / hasStoredKey 两个读取口 */
function fakeStore(entries: Record<string, { provider: ExternalChatProvider | null; stored?: boolean }>) {
  return {
    get: (actorId: string) => entries[actorId]?.provider ?? null,
    hasStoredKey: (actorId: string) => Boolean(entries[actorId]?.stored),
  } as unknown as ActorModelBindingStore;
}

test("无 actorId：回落平台 provider", () => {
  const platform = fakeProvider("platform");
  const resolve = createChatProviderResolver({
    bindings: () => fakeStore({}),
    fallback: () => platform,
  });
  assert.equal(resolve(), platform);
  assert.equal(resolve(null), platform);
});

test("有 actorId 但无绑定：回落平台 provider（游客/未配模型的账号）", () => {
  const platform = fakeProvider("platform");
  const resolve = createChatProviderResolver({
    bindings: () => fakeStore({}),
    fallback: () => platform,
  });
  assert.equal(resolve("u1@local"), platform);
});

test("有可用 BYOK：用用户的 provider（后台扫描与主动推送也烧他自己的 key）", () => {
  const platform = fakeProvider("platform");
  const mine = fakeProvider("byok");
  const resolve = createChatProviderResolver({
    bindings: () => fakeStore({ "u1@local": { provider: mine } }),
    fallback: () => platform,
  });
  assert.equal(resolve("u1@local"), mine);
  assert.equal(resolve("u2@local"), platform);
});

test("有绑定但 provider 不可用：返回 null，不回落平台（宁可这轮跑不了）", () => {
  const platform = fakeProvider("platform");
  const dead = fakeProvider("byok", false);
  const resolve = createChatProviderResolver({
    bindings: () => fakeStore({ "u1@local": { provider: dead } }),
    fallback: () => platform,
  });
  assert.equal(resolve("u1@local"), null);
});

test("落盘有 key 但取不出 provider（主密钥轮换/密文损坏）：返回 null，不回落平台", () => {
  const platform = fakeProvider("platform");
  const resolve = createChatProviderResolver({
    bindings: () => fakeStore({ "u1@local": { provider: null, stored: true } }),
    fallback: () => platform,
  });
  assert.equal(resolve("u1@local"), null);
});

test("绑定仓尚未就绪（晚绑定返回 null）：按无绑定处理，回落平台", () => {
  const platform = fakeProvider("platform");
  const resolve = createChatProviderResolver({
    bindings: () => null,
    fallback: () => platform,
  });
  assert.equal(resolve("u1@local"), platform);
});

test("fallback 未启用：返回 null（全模板模式，不抛错）", () => {
  const resolve = createChatProviderResolver({
    bindings: () => fakeStore({}),
    fallback: () => null,
  });
  assert.equal(resolve("u1@local"), null);
});

test("多租户云端口径（2026-12-12）：调用方把 fallback gate 成 null → 无绑定拿不到 provider（BYOK-only）", () => {
  const platform = fakeProvider("platform");
  const mine = fakeProvider("byok");
  // 生产装配（agent-core / create-app-services）：ACCESS_AUTH_REQUIRED=1 时
  // fallback 返回 null——平台 key 只留给搜索引擎等平台侧服务，不烧在用户轮上。
  const strictFallback = () => null;
  const resolve = createChatProviderResolver({
    bindings: () => fakeStore({ "u1@local": { provider: mine } }),
    fallback: strictFallback,
  });
  assert.equal(resolve("u1@local"), mine); // 有 BYOK 照常
  assert.equal(resolve("newbie@local"), null); // 新用户无绑定：引导配置，不用平台 key
  assert.equal(resolve(null), null); // 无 actorId 同样不兜底
});
