/**
 * 专家路由评测集（2026-12-23 P1）。
 *
 * 目的：把「典型用户话术 → 应命中哪个常驻槽」锁成可回归基线，覆盖 24 常驻槽中的
 * 业务入口（14 专家 + 基础设施/高频槽）。评测走与主 Agent 选工具同源的工具检索
 * （topToolMatchesForQuery，BM25 + 意图先验），对每个 case：
 *   - 期望槽位出现在 top-1 / top-K；
 *   - 期望 action 在目标 manifest 的 entry.actions 中且 AgentRegistry.resolveCall 可解析。
 *
 * 基线不是天花板：改动入口描述/动作名后跑 `node --import tsx scripts/eval-expert-routing.ts`
 * 对照 docs/expert-routing-eval-2026-12-23.json；允许提升，不允许跌破 test 中的下限。
 */
import type { ChatCompletionTool } from "openai/resources/chat/completions";

import { buildExpertEntryChatTools } from "./entry-tools.js";
import { createDefaultAgentRegistry } from "./registry.js";
import { COMPOSITE_CHAT_TOOLS, COMPOSITE_SPECS } from "../external-model/composite-chat-tools.js";
import { resolveChatToolPlanForStream } from "../external-model/resolve-chat-tools.js";
import { topToolMatchesForQuery } from "../tools/tool-search/index.js";

export type ExpertRoutingCase = {
  query: string;
  /** 期望命中的常驻槽名（24 槽之一） */
  slot: string;
  /** 期望动作（可选；在目标专家 manifest.entry.actions 中） */
  action?: string;
  note?: string;
};

export const EXPERT_ROUTING_CASES: readonly ExpertRoutingCase[] = [
  // 基础设施 / 高频槽
  { query: "北京今天天气怎么样", slot: "web_search", action: "weather" },
  { query: "帮我搜一下刘浩存最近的消息", slot: "web_search", action: "web" },
  { query: "找几张猫的照片", slot: "web_search", action: "images" },
  { query: "今天有什么热搜", slot: "web_search", action: "hot" },
  { query: "读一下这个网页 https://example.com 说了什么", slot: "web_fetch", action: "read" },
  { query: "明天上午九点提醒我开会", slot: "calendar" },
  { query: "我现在在哪个城市", slot: "clock.get_user_location" },
  { query: "用语音跟我说一句晚安", slot: "voice.send_message" },
  { query: "把这个任务放到后台慢慢做，完了告诉我", slot: "background_task" },
  { query: "帮我盯着这件事办好了告诉我", slot: "background_task", action: "start", note: "后台任务真实话术：非显式「后台」关键词" },
  { query: "花点时间研究一下哪个值得买，整理好发我", slot: "background_task", action: "start", note: "后台任务真实话术：长耗时研究类" },
  { query: "你能做什么", slot: "agent", action: "capabilities" },
  { query: "你还记得我之前说过喜欢喝什么吗", slot: "brain.recall" },
  // 出行 / 叫车
  { query: "帮我规划上海到重庆三天游", slot: "travel", action: "plan" },
  { query: "从深圳到成都要开多久", slot: "travel", action: "route" },
  { query: "导航去首都机场T3", slot: "travel.navigate" },
  { query: "帮我叫个车去公司", slot: "ride_hailing", action: "quote" },
  // 购物 / 机酒
  { query: "帮我比价这款耳机哪个平台便宜", slot: "shopping", action: "prices" },
  { query: "帮我盯着这个商品降价提醒我", slot: "shopping", action: "watch_add" },
  { query: "帮我查下周六去三亚的机票", slot: "flyai", action: "search_flight" },
  { query: "找一家杭州西湖附近五百以内的酒店", slot: "flyai", action: "search_hotel" },
  // 设备 / 家居 / 闹钟
  { query: "扫描一下附近的蓝牙设备", slot: "bluetooth", action: "scan" },
  { query: "把客厅的灯打开", slot: "home", action: "control" },
  { query: "帮我定一个明天早上七点的闹钟", slot: "alarm", action: "alarm_create" },
  // 财务 / 支付
  { query: "这个月我花了多少钱", slot: "finance", action: "analyze" },
  { query: "帮我记一笔账，午餐30块", slot: "finance", action: "import" },
  { query: "用支付宝付一下这个订单", slot: "payment", action: "pay" },
  // 代码 / 图片
  { query: "帮我写一段Python脚本计算斐波那契数列", slot: "code", action: "run" },
  { query: "帮我看看图库里去年拍的照片", slot: "picture", action: "gallery" },
  { query: "把这张图片裁剪一下", slot: "picture", action: "process" },
  // 记忆 / 计划 / 本地生活
  { query: "把这条经验记录成一个新技能", slot: "memory", action: "skill_manage" },
  { query: "帮我做个学习计划", slot: "plan", action: "plan_write" },
  { query: "我的长期目标现在进展怎么样", slot: "plan", action: "goal_list" },
  { query: "帮我订今晚七点两人的餐厅座位", slot: "local_service", action: "restaurant_book" },
  { query: "叫个家政上门保洁", slot: "local_service", action: "home_service_book" },
];

/**
 * 评测语料 = 主 Agent 常驻可见面（resolve 输出）+ 缺失专家槽的 manifest 入口 schema 补齐
 * （travel/bluetooth/home 等由 capability module 在 bootstrap 注入，离线脚本里用同一 manifest 生成）。
 */
export function buildRoutingEvalCorpus(): ChatCompletionTool[] {
  const registry = createDefaultAgentRegistry();
  const visible = resolveChatToolPlanForStream("评测语料").visibleTools;
  const byName = new Map<string, ChatCompletionTool>();
  for (const tool of visible) {
    if (tool.type === "function" && tool.function.name) byName.set(tool.function.name, tool);
  }
  for (const tool of [...COMPOSITE_CHAT_TOOLS, ...buildExpertEntryChatTools()]) {
    if (tool.type === "function" && tool.function.name && !byName.has(tool.function.name)) byName.set(tool.function.name, tool);
  }
  for (const manifest of registry.list()) {
    const slot = manifest.entry.slot;
    if (byName.has(slot)) continue;
    // travel/bluetooth/home 等由 capability module 在 bootstrap 注入：离线语料用 manifest 的
    // whenToUse 语义（与模块级描述同源）构造等价 schema，保证评测语料不因离线而失真。
    const actionDesc = manifest.entry.actions
      .map((a) => `${a}=${manifest.actionDescriptions?.[a] ?? a}`)
      .join("｜");
    byName.set(slot, {
      type: "function",
      function: {
        name: slot,
        description: `【${manifest.displayName}】${manifest.whenToUse.join("；")}。\n动作：${actionDesc}`,
        parameters: {
          type: "object",
          properties: { action: { type: "string", enum: manifest.entry.actions } },
          required: ["action"],
          additionalProperties: true,
        } as never,
      },
    });
  }
  if (!byName.has("travel.navigate")) {
    byName.set("travel.navigate", {
      type: "function",
      function: {
        name: "travel.navigate",
        description: "导航去某地：下发路线导航卡（travel 的 navigate 动作别名）",
        parameters: { type: "object", properties: {}, additionalProperties: true } as never,
      },
    });
  }
  // 纯基础设施/直连常驻槽（bootstrap 注入，raw 语料里可能缺席）：给最小等价描述
  const directSlots: Array<[string, string]> = [
    ["brain.recall", "长期记忆主召回：回忆用户长期偏好、事实、过往说过的话、之前聊过的内容（query 检索）"],
    ["browser_task", "浏览器委派：让浏览器子 Agent 自主完成网页操作（打开网页、点按钮、填表、查价、下单前确认）"],
  ];
  for (const [name, description] of directSlots) {
    if (byName.has(name)) continue;
    byName.set(name, {
      type: "function",
      function: { name, description, parameters: { type: "object", properties: {}, additionalProperties: true } as never },
    });
  }
  return [...byName.values()];
}

export type ExpertRoutingCaseResult = {
  query: string;
  expectedSlot: string;
  expectedAction?: string;
  top: string[];
  top1Hit: boolean;
  top3Hit: boolean;
  actionValid: boolean;
  pass: boolean;
};

export type ExpertRoutingEvalReport = {
  at: string;
  corpusSize: number;
  total: number;
  top1Hits: number;
  top3Hits: number;
  actionValid: number;
  top1Rate: number;
  top3Rate: number;
  actionValidRate: number;
  cases: ExpertRoutingCaseResult[];
  misses: Array<{ query: string; expected: string; top: string[] }>;
};

export function evaluateExpertRouting(cases: readonly ExpertRoutingCase[] = EXPERT_ROUTING_CASES): ExpertRoutingEvalReport {
  const registry = createDefaultAgentRegistry();
  const corpus = buildRoutingEvalCorpus();
  const results: ExpertRoutingCaseResult[] = [];
  for (const c of cases) {
    const matches = topToolMatchesForQuery(c.query, corpus, 3).map((m) => m.name);
    const top1Hit = matches[0] === c.slot;
    const top3Hit = matches.includes(c.slot);
    let actionValid = true;
    if (c.action) {
      const manifest = registry.get(c.slot);
      if (manifest) {
        actionValid = Boolean(
          manifest.entry.actions.includes(c.action) && registry.resolveCall({ toolName: c.slot, action: c.action }),
        );
      } else {
        // 基础设施/现役复合槽：动作合法性对 COMPOSITE_SPECS 校验，直连槽无 action 概念
        const spec = COMPOSITE_SPECS.find((s) => s.name === c.slot);
        actionValid = spec ? Object.hasOwn(spec.actions, c.action) : false;
      }
    }
    results.push({
      query: c.query,
      expectedSlot: c.slot,
      expectedAction: c.action,
      top: matches,
      top1Hit,
      top3Hit,
      actionValid,
      pass: top3Hit && actionValid,
    });
  }
  const total = results.length;
  const top1Hits = results.filter((r) => r.top1Hit).length;
  const top3Hits = results.filter((r) => r.top3Hit).length;
  const actionValid = results.filter((r) => r.actionValid).length;
  return {
    at: new Date().toISOString(),
    corpusSize: corpus.length,
    total,
    top1Hits,
    top3Hits,
    actionValid,
    top1Rate: total ? top1Hits / total : 0,
    top3Rate: total ? top3Hits / total : 0,
    actionValidRate: total ? actionValid / total : 0,
    cases: results,
    misses: results.filter((r) => !r.top3Hit).map((r) => ({ query: r.query, expected: r.expectedSlot, top: r.top })),
  };
}