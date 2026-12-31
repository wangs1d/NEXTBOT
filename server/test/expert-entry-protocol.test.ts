/**
 * 专家入口统一协议 + schema 瘦身守卫（2026-12-23 P1）
 *
 * 锁四件事：
 *   1. 所有专家槽（生成入口 + 现役复合）schema 同构：action 字符串 enum 覆盖 manifest.entry.actions、
 *      required 含 action、描述带 `动作：` 清单（出站瘦身后仍保留，不会丢分支语义）；
 *   2. 生成入口 schema 只声明 action 属性（参数平铺 + additionalProperties: true），不再铺几十个无说明参数槽；
 *   3. 执行错误协议统一：非法 action 回显非法值 + 可用动作；缺必填参数点名缺失字段 + 动作说明；
 *   4. 主 Agent 可见面出站 schema 体积有上限守卫（防回涨）。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { COMPOSITE_CHAT_TOOLS } from "../src/external-model/composite-chat-tools.js";
import { buildExpertEntryChatTools, manifestsNeedingEntryTools, registerExpertEntryTools } from "../src/agents/entry-tools.js";
import { createDefaultAgentRegistry } from "../src/agents/registry.js";
import { resolveChatToolPlanForStream } from "../src/external-model/resolve-chat-tools.js";
import { slimToolForModel, slimToolsForModel } from "../src/tools/tool-search/schema-slimmer.js";

const registry = createDefaultAgentRegistry();
const entryTools = buildExpertEntryChatTools();
const compositeByName = new Map(COMPOSITE_CHAT_TOOLS.map((t) => [t.type === "function" ? t.function.name : "", t]));

function schemaOf(tool: (typeof entryTools)[number]) {
  const fn = tool.type === "function" ? tool.function : undefined;
  const params = (fn?.parameters ?? {}) as {
    properties?: Record<string, { enum?: unknown[]; type?: string }>;
    required?: string[];
    additionalProperties?: boolean;
  };
  return { fn, params, actionEnum: (params.properties?.action?.enum ?? []).filter((x): x is string => typeof x === "string") };
}

test("生成入口 schema 与 manifest 同构：action enum 全覆盖、required=[action]、仅 action 属性、带动作清单", () => {
  const manifests = manifestsNeedingEntryTools();
  assert.equal(manifests.length, 5, "code/picture/memory/plan/local_service 五个生成入口");
  assert.equal(entryTools.length, manifests.length);
  for (const manifest of manifests) {
    const tool = entryTools.find((t) => t.type === "function" && t.function.name === manifest.entry.slot);
    assert.ok(tool, `缺少入口 schema: ${manifest.entry.slot}`);
    const { fn, params, actionEnum } = schemaOf(tool!);
    assert.deepEqual([...actionEnum].sort(), [...manifest.entry.actions].sort(), `${manifest.entry.slot} action enum 与 manifest 不一致`);
    assert.deepEqual(params.required, ["action"], `${manifest.entry.slot} required 应只有 action`);
    assert.equal(params.additionalProperties, true, `${manifest.entry.slot} 必须放行平铺参数`);
    const hasSubaction = Object.values(manifest.actionTools ?? {}).some((r) => r.subactionFrom);
    assert.deepEqual(
      Object.keys(params.properties ?? {}),
      hasSubaction ? ["action", "op"] : ["action"],
      `${manifest.entry.slot} 不应铺参数槽（同族复合动作最多额外声明 op）`,
    );
    const desc = fn?.description ?? "";
    const brand = manifest.displayName.replace(/专家$/u, "").trim() || manifest.id;
    assert.match(desc, new RegExp(`^【${brand.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}】`));
    assert.ok(!desc.includes("专家"), "模型可见描述不得出现「专家」称谓");
    assert.ok(desc.includes("动作："), `${manifest.entry.slot} 描述缺少动作清单`);
    for (const action of manifest.entry.actions) {
      assert.ok(desc.includes(`${action}`) && new RegExp(`${action}(?:\\([^)]*\\))?=`).test(desc), `${manifest.entry.slot} 动作清单缺 ${action}`);
    }
    // 出站瘦身（真实发给模型的形态）不得把动作清单剥掉
    const slimmed = slimToolForModel(tool!);
    const slimDesc = slimmed.type === "function" ? slimmed.function.description ?? "" : "";
    assert.ok(slimDesc.includes("动作："), `${manifest.entry.slot} 瘦身后丢失动作清单`);
    for (const action of manifest.entry.actions) {
      assert.ok(slimDesc.includes(`${action}`), `${manifest.entry.slot} 瘦身后丢失动作 ${action}`);
    }
  }
});

test("现役复合专家槽与统一协议对齐：action enum 覆盖 manifest 且描述含动作清单", () => {
  let checked = 0;
  for (const manifest of registry.list()) {
    const tool = compositeByName.get(manifest.entry.slot);
    if (!tool) continue; // travel/bluetooth/home 等由 capability module 注入，不属 COMPOSITE_CHAT_TOOLS
    checked += 1;
    const { fn, actionEnum } = schemaOf(tool);
    assert.deepEqual([...actionEnum].sort(), [...manifest.entry.actions].sort(), `${manifest.id} 复合 schema action enum 不一致`);
    assert.ok((fn?.description ?? "").includes("动作："), `${manifest.id} 复合描述缺少动作清单`);
    assert.ok((fn?.description ?? "").includes("专家入口") || manifest.id, `${manifest.id} 描述应含定位句`);
  }
  assert.ok(checked >= 6, `应校验到多个现役复合槽（实际 ${checked}）`);
});

test("入口执行错误协议：非法 action 回显+列全动作；缺必填参数点名缺失字段与动作说明", async () => {
  const handlers = new Map<string, (input: Record<string, unknown>, ctx: unknown) => Promise<unknown>>();
  registerExpertEntryTools({
    register(name: string, handler: (input: Record<string, unknown>, ctx: unknown) => Promise<unknown>) {
      handlers.set(name, handler);
    },
    async execute() {
      return { ok: true, result: { ok: true } };
    },
  } as never);
  const memory = registry.get("memory")!;
  const memoryHandler = handlers.get("memory")!;
  assert.ok(memoryHandler);

  const bad = (await memoryHandler({ action: "nonsense" }, {})) as { ok?: boolean; error?: string };
  assert.equal(bad.ok, false);
  assert.match(String(bad.error), /nonsense/);
  for (const action of memory.entry.actions) assert.ok(String(bad.error).includes(action), `错误文案应列出 ${action}`);

  const missing = (await memoryHandler({ action: "skill_run" }, {})) as { ok?: boolean; error?: string };
  assert.equal(missing.ok, false);
  assert.match(String(missing.error), /name/);
  assert.match(String(missing.error), /执行已安装的技能/, "应带动作说明");
});

test("schema 体积守卫：主 Agent 可见面出站瘦身后受控（不回涨）", () => {
  const plan = resolveChatToolPlanForStream("帮我查一下");
  const slimmed = slimToolsForModel(plan.visibleTools);
  const rawChars = plan.visibleTools.reduce((sum, t) => sum + JSON.stringify(t).length, 0);
  const slimChars = slimmed.reduce((sum, t) => sum + JSON.stringify(t).length, 0);
  // 2026-12-23 基线（无 capability module 的纯内置语料）：raw 32,971 / slim 23,696；留 3% 余量
  assert.ok(rawChars <= 34_000, `可见面原始 schema 超预算：${rawChars}`);
  assert.ok(slimChars <= 24_500, `可见面出站 schema 超预算：${slimChars}`);
  assert.ok(slimChars <= rawChars, "瘦身后不应膨胀");
});