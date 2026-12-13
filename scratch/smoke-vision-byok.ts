/**
 * 冒烟验证（2026-12-13 视觉根修 + 运营方兜底删除）：
 * 绑定（含视觉能力位）→ 统一 chat 出口 → provider 视觉判定 → user 轮注入内容。
 * 不发真实网络请求；绑定仓走内存（MODEL_KEY_SECRET 未设时 vault 关闭）。
 */
import assert from "node:assert/strict";

import { ActorModelBindingStore } from "../server/src/external-model/actor-model-bindings.js";
import { createChatProviderResolver } from "../server/src/external-model/chat-provider-resolver.js";
import { openAiUserContentFromTurn } from "../server/src/external-model/build-user-message-content.js";
import type { ChatUserTurn } from "../server/src/external-model/types.js";

const store = new ActorModelBindingStore();
const binding = {
  baseUrl: "https://api.deepseek.com/v1",
  apiKey: "sk-smoke-test-key-000000000000",
  model: "deepseek-flash",
};

// ① 绑定落仓（带视觉能力实测位 true，模拟校验探针 200 的结论）
assert.equal(store.set("user@test", binding, true), true);

// ② 统一 chat 出口：BYOK-only，有绑定 → 用户自己的 provider
const resolve = createChatProviderResolver({ bindings: () => store });
const provider = resolve("user@test");
assert.ok(provider, "有绑定应取到 provider");
assert.equal((provider as { id?: string }).id, "user-byok");

// ③ 无绑定账号 → null（运营方兜底已删除），agent-core 会吃「配置引导」文案
assert.equal(resolve("stranger@test"), null);
assert.equal(resolve(null), null);

// ④ 视觉判定：实测能力位 true 优先于一切（能力钩子为 protected，运行时直调）
const visionOk = (provider as unknown as { supportsVisionForModel(m: string): boolean }).supportsVisionForModel(
  (binding as { model: string }).model,
);
assert.equal(visionOk, true, "实测位 true → 该模型可以看图");

// ⑤ user 轮注入：照片注入 image_url 喂给模型（这就是「Agent 能看图」的那一步）
const turn: ChatUserTurn = {
  text: "看看这张图",
  visionFrames: [{ sourceKind: "agent_attachment", mimeType: "image/png", dataBase64: "aGVsbG8=" }],
};
const content = openAiUserContentFromTurn(turn, { model: binding.model, visionSupported: true });
assert.ok(Array.isArray(content), "应注入多模态片段");
assert.ok((content as Array<{ type: string }>).some((p) => p.type === "image_url"), "应包含 image_url");

// ⑥ 反向：能力位 false（白名单外或实测拒图）→ 降级文本，不注入
const denied = openAiUserContentFromTurn(turn, { model: binding.model, visionSupported: false });
assert.equal(typeof denied, "string");
assert.ok(!String(denied).includes("image_url"));

// ⑦ 能力位未知（null）→ 回落白名单：deepseek-flash 命中 → 仍可看图
const providerUnknown = (() => {
  store.set("user2@test", binding, null);
  return resolve("user2@test") as unknown as { supportsVisionForModel(m: string): boolean };
})();
assert.equal(providerUnknown.supportsVisionForModel("deepseek-flash"), true);

console.log("✅ 冒烟全部通过：绑定→出口→视觉判定→image_url 注入，全链路可用；无绑定 → null 不再兜底");
