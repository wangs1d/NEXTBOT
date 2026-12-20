/**
 * 工具描述调优回归（2026-12-19）：模型自选工具前提下，靠描述边界减少绕路。
 *
 * 约束：
 *  1) 只写描述/提示，不做硬路由；模型仍可自由选择任何工具。
 *  2) 展示面会按首句瘦身（COMPOSITE 走 slimDescription ≤100 字，域预载走
 *     firstSentence ≤120 字），所以关键边界必须落在**首句**里，否则模型看不到。
 */
import assert from "node:assert/strict";
import test from "node:test";

const { COMPOSITE_CHAT_TOOLS } = await import("../src/external-model/composite-chat-tools.js");
const { TRAVEL_CHAT_TOOLS } = await import("../src/tools/capability-modules/travel/chat-tools.js");
const { TRAVEL_BOOKING_CHAT_TOOLS } = await import(
  "../src/tools/capability-modules/travel-booking/chat-tools.js"
);
const { firstSentence } = await import("../src/tools/tool-search/schema-slim.js");
const { finalizeChatSystemPrompt } = await import("../src/agent/prompt-builder.js");

function descOf(tools: Array<{ type: string; function?: { name?: string; description?: string } }>, name: string) {
  const hit = tools.find((t) => t.type === "function" && t.function?.name === name);
  assert.ok(hit?.function?.description, `找不到工具 ${name}`);
  return hit!.function!.description!;
}

test("travel 复合工具：首句直接给出 plan 一步到位与无需前置调研", () => {
  const d = descOf(TRAVEL_CHAT_TOOLS, "travel");
  const head = firstSentence(d, 120);
  assert.ok(head.includes("action=plan"), `首句应点名 action=plan：${head}`);
  assert.ok(/无需先搜索比价|不要先.*搜索|别并行搜/.test(head), `首句应说明无需前置调研：${head}`);
  assert.ok(/别先追问|不要先追问/.test(head), `首句应写明缺口信息也先调用：${head}`);
  assert.ok(head.includes("text 传用户原话"), `首句应写明 text 传用户原话：${head}`);
  assert.ok(head.includes("别并行搜"), `首句应写明不要并行搜索比价：${head}`);
  assert.ok(head.length <= 120, `首句不能超域预载 120 字截断：${head.length}`);
  assert.ok(d.includes("不要先调用搜索或比价工具凑素材"), "action 参数表里的 plan 也要写明");
});

test("事实可靠性不再无例外地要求先问清（一站式工具按原话直接调用）", () => {
  const sys = finalizeChatSystemPrompt("base", { suppressRuntimeSuffixes: true });
  assert.ok(sys.includes("先问清再办"), "关键信息缺失先问清的通用规则仍保留");
  assert.ok(
    /先问清再办[^。]*一站式工具[^。]*除外/.test(sys),
    "应为例外的一站式工具（整段行程规划）留出直接调用口子",
  );
});

test("web_search / agent 展示面首句带边界，不再诱导前置试探", () => {
  const web = descOf(COMPOSITE_CHAT_TOOLS, "web_search");
  const webHead = web.split("\n")[0]!;
  assert.ok(webHead.includes("travel(action=plan)"), `web_search 首句应指向 travel(plan)：${webHead}`);
  assert.ok(webHead.length <= 100, `首句不要超瘦身上限：${webHead.length}`);
  const agent = descOf(COMPOSITE_CHAT_TOOLS, "agent");
  assert.ok(agent.includes("办事前不要先用本工具试探"), `agent 描述应限制办事前试探：${agent}`);
  assert.ok(agent.includes("capabilities=仅问你会什么/能否办X时查"), `capabilities 分支应限定为能力咨询：${agent}`);
});

test("travel_booking.search 首句限定仅查票/比价，规划走 travel(plan)", () => {
  const d = descOf(TRAVEL_BOOKING_CHAT_TOOLS, "travel_booking.search");
  const head = firstSentence(d, 120);
  assert.ok(head.includes("travel(action=plan)"), `首句应指向 travel(plan)：${head}`);
  assert.ok(head.length <= 120, `首句不能超过域预载 120 字截断：${head.length}`);
});
