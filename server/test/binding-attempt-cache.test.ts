import test from "node:test";
import assert from "node:assert/strict";

import {
  BindingRejectionCache,
  bindingFingerprint,
} from "../src/external-model/binding-attempt-cache.js";

/** 被拒绑定的短期记忆：只为"重连不再重复探测同一把无效 key"。 */
test("TTL 内命中，过期后失效", () => {
  let clock = 1_000_000;
  const cache = new BindingRejectionCache({ ttlMs: 60_000, now: () => clock });
  cache.set("k", { code: "INVALID_KEY", message: "无效" });
  assert.equal(cache.get("k")?.code, "INVALID_KEY");
  clock += 59_999;
  assert.equal(cache.get("k")?.code, "INVALID_KEY");
  clock += 1;
  assert.equal(cache.get("k"), null);
  assert.equal(cache.size, 0);
});

test("delete 后重新探测", () => {
  const cache = new BindingRejectionCache({ now: () => 1 });
  cache.set("k", { code: "UNREACHABLE", message: "超时" });
  cache.delete("k");
  assert.equal(cache.get("k"), null);
});

test("超出上限按插入顺序淘汰最旧", () => {
  const cache = new BindingRejectionCache({ now: () => 1, maxEntries: 2 });
  cache.set("a", { code: "X", message: "a" });
  cache.set("b", { code: "X", message: "b" });
  cache.set("c", { code: "X", message: "c" });
  assert.equal(cache.get("a"), null);
  assert.equal(cache.get("b")?.message, "b");
  assert.equal(cache.get("c")?.message, "c");
});

test("指纹含 actor/网关/模型/密钥，任一变化即不同；且不暴露明文密钥", () => {
  const base = { baseUrl: "https://api.deepseek.com", apiKey: "sk-secret-key-123456", model: "deepseek-chat" };
  const a = bindingFingerprint("u1", base);
  assert.equal(a, bindingFingerprint("u1", base));
  assert.notEqual(a, bindingFingerprint("u2", base));
  assert.notEqual(a, bindingFingerprint("u1", { ...base, apiKey: "sk-other-key-654321" }));
  assert.notEqual(a, bindingFingerprint("u1", { ...base, model: "deepseek-reasoner" }));
  assert.equal(a.includes("sk-secret"), false);
});
