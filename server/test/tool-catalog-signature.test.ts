/**
 * 工具面内容签名（2026-12-01 重写后的契约）。
 *
 * 旧实现：canonicalJson 深拷贝 + 全局排序 + sha256（每轮两次，1000 工具时 MB 级分配）。
 * 新实现：流式双通道哈希，保持内容失效契约：
 *   1. 同集合不同顺序 → 同签名（顺序不参与语义）；
 *   2. 内容（description/parameters/意图元数据）变化 → 签名变化；
 *   3. 同一数组也允许更新 schema/检索旁路；身份不应遮蔽内容变化。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { computeToolsSignature } from "../src/tools/tool-search/catalog-version.js";
import { registerToolSearchText } from "../src/tools/tool-search/search-text-registry.js";
import { registerDisplayParameters } from "../src/tools/tool-search/schema-display-registry.js";
import { setExtraIntentRules } from "../src/tools/tool-search/intent-metadata.js";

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

test("同一数组实例重复调用返回同一内容签名", () => {
  const tools = [tool("a"), tool("b")];
  const first = computeToolsSignature(tools);
  assert.equal(computeToolsSignature(tools), first);
  // 内容相同但新建数组：仍应得到相同签名（按内容而非身份）
  assert.equal(computeToolsSignature([tool("a"), tool("b")]), first);
});

test("同一数组的嵌套 schema、strict 与成员原地更新必须失效", () => {
  const tools = [tool("a")];
  const initial = computeToolsSignature(tools);
  tools[0].function.parameters.properties.q.type = "number";
  const schemaChanged = computeToolsSignature(tools);
  assert.notEqual(schemaChanged, initial);
  Object.assign(tools[0].function, { strict: true });
  const strictChanged = computeToolsSignature(tools);
  assert.notEqual(strictChanged, schemaChanged);
  tools.push(tool("b"));
  assert.notEqual(computeToolsSignature(tools), strictChanged);
});

test("同一工具的检索旁路与展示参数更新必须失效", () => {
  const tools = [tool("a")];
  const initial = computeToolsSignature(tools);
  registerToolSearchText(tools[0], "new retrieval phrase");
  const searchChanged = computeToolsSignature(tools);
  assert.notEqual(searchChanged, initial);
  registerDisplayParameters(tools[0], { type: "object", required: ["q"] });
  assert.notEqual(computeToolsSignature(tools), searchChanged);
});

test("规则热更新不能被同一数组的旧签名遮蔽", () => {
  const tools = [tool("signature-live-rule")];
  const initial = computeToolsSignature(tools);
  try {
    setExtraIntentRules([{ exact: "signature-live-rule", metadata: { aliases: ["updated alias"] } }]);
    assert.notEqual(computeToolsSignature(tools), initial);
  } finally { setExtraIntentRules([]); }
});

test("值类型与非 function 工具完整定义必须参与签名", () => {
  assert.notEqual(
    computeToolsSignature([tool("a", "desc", { n: { const: 1 } })]),
    computeToolsSignature([tool("a", "desc", { n: { const: "#1" } })]),
  );
  const custom = { type: "custom", custom: { name: "custom-a", description: "one" } };
  assert.notEqual(computeToolsSignature([custom as never]), computeToolsSignature([{ ...custom, custom: { ...custom.custom, description: "two" } } as never]));
});

test("contextVersion 参与签名", () => {
  const tools = [tool("a")];
  assert.notEqual(computeToolsSignature(tools, "v1"), computeToolsSignature(tools, "v2"));
});
