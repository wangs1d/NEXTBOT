// 统一 chat 模型出口（2026-12-08 定调：归属统一 + 口径人格统一；
// 2026-12-13 运营方兜底删除：产品定调模型 key 全部用户自配 → BYOK-only）。
//   1. 有可用 BYOK → 用用户的 key（钱是他的额度）
//   2. 有绑定却取不出（主密钥轮换/密文损坏）→ null，绝不顶替
//   3. 无绑定 / 无 actorId / 绑定仓未就绪 → null（轮次吃「模型服务还没配置好」引导文案）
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

test("有可用 BYOK：用用户的 provider（后台扫描与主动推送也烧他自己的 key）", () => {
  const mine = fakeProvider("byok");
  const resolve = createChatProviderResolver({
    bindings: () => fakeStore({ "u1@local": { provider: mine } }),
  });
  assert.equal(resolve("u1@local"), mine);
  assert.equal(resolve("u2@local"), null); // 别的账号没绑定：不借用任何 key
});

test("无 actorId：null（2026-12-13 兜底删除，不存在平台回落）", () => {
  const resolve = createChatProviderResolver({
    bindings: () => fakeStore({ "u1@local": { provider: fakeProvider("byok") } }),
  });
  assert.equal(resolve(), null);
  assert.equal(resolve(null), null);
});

test("有 actorId 但无绑定：null（新用户吃配置引导文案，不烧任何别的 key）", () => {
  const resolve = createChatProviderResolver({
    bindings: () => fakeStore({}),
  });
  assert.equal(resolve("u1@local"), null);
});

test("有绑定但 provider 不可用：返回 null，不顶替（宁可这轮跑不了）", () => {
  const dead = fakeProvider("byok", false);
  const resolve = createChatProviderResolver({
    bindings: () => fakeStore({ "u1@local": { provider: dead } }),
  });
  assert.equal(resolve("u1@local"), null);
});

test("落盘有 key 但取不出 provider（主密钥轮换/密文损坏）：返回 null，不顶替", () => {
  const resolve = createChatProviderResolver({
    bindings: () => fakeStore({ "u1@local": { provider: null, stored: true } }),
  });
  assert.equal(resolve("u1@local"), null);
});

test("绑定仓尚未就绪（晚绑定返回 null）：null（装配完成前不说话）", () => {
  const resolve = createChatProviderResolver({ bindings: () => null });
  assert.equal(resolve("u1@local"), null);
});
