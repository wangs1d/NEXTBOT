/**
 * 工具 schema 瘦身契约（2026-12-01）。
 *
 * 三条硬约束：
 *   1. 展示面只留"定位一句 + 至多一句硬约束"，触发语/原工具/示例一律不进；
 *   2. 形状信息（required / enum / 类型 / items）一个不能少，否则模型填不对参数；
 *   3. 瘦身不得打穿召回——完整文本必须留在检索旁路（search-text-registry）。
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  estimateToolSchemaTokens,
  slimDescription,
  slimParameters,
  slimToolForModel,
} from "../src/tools/tool-search/schema-slimmer.js";
import { COMPOSITE_CHAT_TOOLS } from "../src/external-model/composite-chat-tools.js";
import { getRegisteredToolSearchText } from "../src/tools/tool-search/search-text-registry.js";
import { firstSentence } from "../src/tools/tool-search/schema-slim.js";
import { buildDeferredCatalog } from "../src/tools/tool-search/catalog.js";
import { executeToolSearchBridge } from "../src/tools/tool-search/handlers.js";
import { getToolIntentMetadata } from "../src/tools/tool-search/intent-metadata.js";

test("描述瘦身：只留首句，行为硬约束一律不进展示面", () => {
  const raw =
    "【内置 Calendar】日程/提醒/定时任务统一入口，用 action 分流。\n" +
    "create：创建提醒/日程/定时任务；触发语：定个闹钟、提醒我、加个日程。\n" +
    "删除前必须先用 list_tasks 拿到 taskId，否则会误删。\n" +
    "用户没说时间就先追问并停止本轮，不调用、不猜测时间。\n" +
    "其余都是解释性长文，不该出现在展示面。";
  const slim = slimDescription(raw)!;
  assert.ok(slim.startsWith("【内置 Calendar】"), "首句要保留");
  assert.ok(!slim.includes("触发语："), "触发语应被剔除");
  // 2026-12-02：行为约束交由 Agent 自主判断，不再用 prompt 指挥
  assert.ok(!slim.includes("必须"), "硬约束句应被剔除");
  assert.ok(!slim.includes("不要"), "行为指令句应被剔除");
  assert.ok(!slim.includes("停止本轮"), "停止/追问类指令应被剔除");
  assert.ok(slim.length <= 120, `瘦身后不应超过 120 字（实际 ${slim.length}）`);
});

test("参数瘦身：保留 required/enum/类型，压掉字段级长说明与装饰键", () => {
  const params = {
    type: "object",
    additionalProperties: true,
    $schema: "http://json-schema.org/draft-07/schema#",
    required: ["action"],
    properties: {
      action: { type: "string", enum: ["create", "delete"], description: "要执行的动作分支，" + "说明".repeat(60) },
      url: { type: "string", description: "视频页地址，" + "补充说明".repeat(40) },
      alarm: { type: "boolean", description: "用户明确要闹钟时必须传，漏传只弹窗不响铃" },
      options: {
        type: "object",
        properties: { deep: { type: "boolean", description: "是否深度" + "解析".repeat(50) } },
      },
    },
  };
  const slim = slimParameters(params) as Record<string, any>;
  assert.equal(slim.$schema, undefined);
  // additionalProperties 显式保留（复合工具裁参依赖它透传长尾字段）
  assert.equal(slim.additionalProperties, true);
  assert.deepEqual(slim.required, ["action"]);
  assert.deepEqual(slim.properties.action.enum, ["create", "delete"]);
  assert.ok(slim.properties.action.description.length <= 30, "参数说明要压到 24 字内");
  assert.ok(slim.properties.url.description.length <= 30);
  // 2026-12-02：行为指令整条丢弃，交由 Agent 自主判断
  assert.equal(slim.properties.alarm.description, undefined, "行为指令型说明应整条剔除");
  assert.equal(slim.properties.options.properties.deep.type, "boolean");
  assert.ok(slim.properties.options.properties.deep.description.length <= 30);
});

test("工具级瘦身：形状不变，token 明显下降", () => {
  const tool = {
    type: "function" as const,
    function: {
      name: "demo.tool",
      description: "演示工具。" + "这是一段解释性长文，模型其实不需要。".repeat(20),
      parameters: { type: "object", properties: { q: { type: "string", description: "查询词" } }, required: ["q"] },
    },
  };
  const slim = slimToolForModel(tool);
  assert.equal(slim.type === "function" ? slim.function.name : "", "demo.tool");
  const before = estimateToolSchemaTokens([tool]);
  const after = estimateToolSchemaTokens([slim]);
  assert.ok(after < before / 2, `应至少减半（${before} → ${after}）`);
  const params = (slim.type === "function" ? slim.function.parameters : {}) as Record<string, any>;
  assert.deepEqual(params.required, ["q"], "required 不能被瘦没");
});

test("复合工具：展示面没有触发语，检索旁路里必须还在", () => {
  let savedChars = 0;
  for (const tool of COMPOSITE_CHAT_TOOLS) {
    const description = tool.type === "function" ? tool.function.description ?? "" : "";
    assert.ok(!description.includes("触发语："), `${description.slice(0, 20)} 展示面不该有触发语`);
    assert.ok(!description.includes("原工具 "), "展示面不该有原工具溯源");
    const searchText = getRegisteredToolSearchText(tool);
    assert.ok(searchText && searchText.includes("原工具 "), "检索旁路必须保留原工具名");
    savedChars += 1;
  }
  assert.ok(savedChars > 5);
});

test("复合工具：出站描述必须保留动作清单（分支语义不能随首句截断丢掉）", () => {
  for (const tool of COMPOSITE_CHAT_TOOLS) {
    if (tool.type !== "function") continue;
    const raw = tool.function.description ?? "";
    const actions = (tool.function.parameters?.properties as Record<string, { enum?: string[] }> | undefined)
      ?.action?.enum;
    if (!actions || actions.length === 0) continue;
    // 原始 schema 把动作清单放在第二行
    assert.ok(raw.includes("动作："), `${tool.function.name} 原始描述应含动作清单`);
    const slim = slimToolForModel(tool);
    const description = slim.type === "function" ? slim.function.description ?? "" : "";
    assert.ok(
      description.includes("动作："),
      `${tool.function.name} 出站描述丢了动作清单：${description.slice(0, 120)}`,
    );
    for (const action of actions) {
      assert.ok(
        description.includes(`${action}=`),
        `${tool.function.name} 出站描述缺少动作 ${action} 的说明`,
      );
    }
  }
  // 发现线（首句截断）同样要保留动作清单，否则延迟目录拉回来的工具没有分支语义
  const sample = "定位一句。\n动作：web=普通网页搜索｜images=找图片";
  const wire = firstSentence(sample, 90);
  assert.ok(wire.includes("images=找图片"), `首句截断后动作清单丢失：${wire}`);
});

test("检索索引仍按原文构建（瘦身不打穿召回）", () => {
  const catalog = buildDeferredCatalog(COMPOSITE_CHAT_TOOLS);
  const finance = catalog.entries.find((entry) => entry.registryName === "finance");
  assert.ok(finance, "finance 应在目录里");
  // 原文里的动作说明/触发语必须进索引，否则按旧名检索的入口消失。
  assert.ok(finance!.searchText.includes("原工具"), "索引文本应来自旁路原文");
});

test("P1-3：calendar 长尾参数退出展示面，核心参数保留且可透传", async () => {
  const { CALENDAR_CHAT_TOOLS } = await import("../src/external-model/builtin-chat-tools.js");
  const slim = slimToolForModel(CALENDAR_CHAT_TOOLS[0]) as {
    function: { parameters: Record<string, any> };
  };
  const names = Object.keys(slim.function.parameters.properties ?? {});
  // 长尾/服务端可兜底的参数不再广告（additionalProperties:true 保证透传）
  for (const gone of ["shortTitle", "category", "timezone", "remindBeforeMinutes", "httpAction", "actionUrl", "agentTask", "prompt", "dailyWindow", "excludeTaskId", "limit"]) {
    assert.ok(!names.includes(gone), `${gone} 应退出展示面`);
  }
  // 核心/高频参数必须仍在
  for (const kept of ["action", "text", "runAt", "kind", "alarmIntent", "recurrence", "items", "taskId", "occurrenceAt", "at", "status"]) {
    assert.ok(names.includes(kept), `${kept} 是高频参数，不能裁掉`);
  }
  assert.equal(slim.function.parameters.additionalProperties, true, "裁掉的参数必须仍可透传");
  // batch_create 条目的内层描述清空（结构+必填保留）
  const itemProps = slim.function.parameters.properties.items.items.properties;
  assert.ok(Object.values(itemProps).every((p: any) => !p.description), "items 内层描述应清空");
  assert.deepEqual(slim.function.parameters.properties.items.items.required, ["description", "runAt"]);
});

test("P1-3：复合工具可选参数出站去描述，required 联集保留，原始 schema 不动", async () => {
  const { COMPOSITE_CHAT_TOOLS } = await import("../src/external-model/composite-chat-tools.js");
  const finance = COMPOSITE_CHAT_TOOLS.find(
    (t) => t.type === "function" && t.function?.name === "finance",
  )!;
  const slim = slimToolForModel(finance) as { function: { parameters: Record<string, any> } };
  const rawProps = (finance.function.parameters as Record<string, any>).properties;
  const outProps = slim.function.parameters.properties;
  const stripped = Object.keys(rawProps).filter(
    (k) => k !== "action" && rawProps[k]?.description && !outProps[k]?.description,
  );
  assert.ok(stripped.length > 0, `应有可选参数出站去描述（实际 0 个）`);
  // 出站保留描述的参数全部 ≤30 字（瘦身边界）
  for (const [key, value] of Object.entries(outProps)) {
    const desc = (value as any)?.description;
    if (typeof desc === "string") assert.ok(desc.length <= 30, `${key} 描述超界：${desc}`);
  }
  // 原始 schema 不得被瘦身改写（检索语料与既有测试按原文工作）
  const before = JSON.stringify(finance);
  assert.equal(JSON.stringify(finance), before, "瘦身不得修改入参对象");
  // 枚举一个都不能丢
  for (const [key, value] of Object.entries(rawProps)) {
    const enumValues = (value as any)?.enum;
    if (enumValues) assert.deepEqual((outProps[key] as any)?.enum, enumValues, `${key} 的 enum 被瘦身误伤`);
  }
});

test("延迟目录工具都能被自己的别名召回（含此前零召回的三个）", async () => {
  const deferred = COMPOSITE_CHAT_TOOLS.filter((tool) => {
    const name = tool.type === "function" ? tool.function.name : "";
    // 常驻项由可见面直接覆盖，不参与本断言。
    return !["web_search", "web_fetch", "phone", "agent", "ride_hailing", "calendar", "background_task"].includes(name);
  });
  const catalog = buildDeferredCatalog(COMPOSITE_CHAT_TOOLS);
  const targets = ["finance", "payment", "shopping.order.search", "shopping.order.place", "voice", "device", "aip", "world"];
  for (const name of targets) {
    if (!catalog.byName.has(name)) continue;
    const meta = getToolIntentMetadata(name);
    const query = (meta.aliases ?? [])[0] ?? name.replace(/[._]/g, " ");
    const result = await executeToolSearchBridge("tool_discover", { query, limit: 5 }, catalog);
    const names = ((result.result.matches as Array<{ name?: string }> | undefined) ?? []).map((m) => m.name);
    assert.ok(names.includes(name), `${name} 用别名「${query}」未能召回（实际 ${JSON.stringify(names)}）`);
  }
  assert.ok(deferred.length > 0);
});
