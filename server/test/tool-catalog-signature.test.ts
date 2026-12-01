/**
 * 工具面内容签名（2026-12-01 重写后的契约）。
 *
 * 旧实现：canonicalJson 深拷贝 + 全局排序 + sha256（每轮两次，1000 工具时 MB 级分配）。
 * 新实现：流式双通道哈希 + 数组身份 memo，保持三条既有契约：
 *   1. 同集合不同顺序 → 同签名（顺序不参与语义）；
 *   2. 内容（description/parameters/意图元数据）变化 → 签名变化；
 *   3. 同一数组实例重复调用零成本（memo）。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { computeToolsSignature } from "../src/tools/tool-search/catalog-version.js";

function tool(name: string, description = `${name} desc`, extraProps: Record<string, unknown> = {}) {
  return {
    type: "function" as const,
    function: {
      name,
      description,
      parameters: { type: "object", properties: { q: { type: "string" }, ...extraProps } },
    },
  };
}

test("同集合不同顺序签名相同", () => {
  const a = tool("a");
  const b = tool("b");
  assert.equal(computeToolsSignature([a, b]), computeToolsSignature([b, a]));
});

test("内容变化必然改变签名", () => {
  const base = computeToolsSignature([tool("a", "a desc")]);
  assert.notEqual(base, computeToolsSignature([tool("a", "a desc v2")]));
  assert.notEqual(base, computeToolsSignature([tool("a", "a desc", { extra: { type: "number" } })]));
  // 参数名不变、类型变化也要能区分（旧实现也覆盖，防止瘦身误伤）
  assert.notEqual(
    computeToolsSignature([tool("a", "a desc", { extra: { type: "number" } })]),
    computeToolsSignature([tool("a", "a desc", { extra: { type: "string" } })]),
  );
});

test("多一个工具签名必然变化", () => {
  assert.notEqual(computeToolsSignature([tool("a")]), computeToolsSignature([tool("a"), tool("b")]));
});

test("同一数组实例重复调用返回同一签名（身份 memo）", () => {
  const tools = [tool("a"), tool("b")];
  const first = computeToolsSignature(tools);
  assert.equal(computeToolsSignature(tools), first);
  // 内容相同但新建数组：仍应得到相同签名（按内容而非身份）
  assert.equal(computeToolsSignature([tool("a"), tool("b")]), first);
});

test("contextVersion 参与签名", () => {
  const tools = [tool("a")];
  assert.notEqual(computeToolsSignature(tools, "v1"), computeToolsSignature(tools, "v2"));
});
