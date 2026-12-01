/**
 * 复合工具 action 覆盖回归（2026-11-11）。
 *
 * 工具面收敛成 11 个复合入口后，风险从「工具选不中」变成「选中了但 action 分错」。
 * 本文件锁三件事：
 *  1. schema 完整：每个 action 都在 enum 与描述里，模型看得到全部分支；
 *  2. 召回可达：每个 action 的用户口语都能把所属复合工具拉进 topK，
 *     否则模型根本看不到这个入口（历史坑：细分名删除后词面信号一起消失）；
 *  3. 转发正确：action → 执行器一一对应，且 action 字段不透传给底层；
 *     模型漏填 action 时只按参数签名/只读默认分支落位（不再按措辞猜），不抛未知分支。
 */
process.env.AGENT_TOOL_SEARCH_ENABLED = "on";
process.env.AGENT_NEURAL_EMBED_ENABLED = "off";
process.env.AGENT_NEURAL_RERANK_ENABLED = "off";
process.env.AGENT_NEURAL_INTENT_ENABLED = "off";

import assert from "node:assert/strict";
import test from "node:test";

const { getBuiltinAgentChatTools } = await import(
  "../src/external-model/openai-compatible-tool-loop.js"
);
const { prepareToolsWithToolSearch, executeToolSearchBridge } = await import(
  "../src/tools/tool-search/index.js"
);
const { getRegisteredToolSearchText } = await import(
  "../src/tools/tool-search/search-text-registry.js"
);
const {
  COMPOSITE_ACTION_SPECS,
  COMPOSITE_CHAT_TOOLS,
  registerCompositeTools,
  resolveCompositeAction,
  getCompositeCapability,
  resolveEffectiveToolName,
} = await import("../src/external-model/composite-chat-tools.js");

type Case = {
  tool: string;
  action: string;
  query: string;
  args?: Record<string, unknown>;
  /** 漏填 action 时的期望落位；缺省 = 本 action（靠参数签名或默认分支命中）。 */
  fallback?: string;
  /** 参数里没有任何可区分证据时，必须显式给 action，不参与兜底断言。 */
  infer?: boolean;
};

/** 每个 action 一条真实用户措辞（召回用），args 为模型常见参数（兜底用）。 */
const CASES: Case[] = [
  // web_search
  { tool: "web_search", action: "web", query: "帮我搜一下刘浩存最近的消息", args: { query: "帮我搜一下刘浩存最近的消息" } },
  { tool: "web_search", action: "deep", query: "帮我深度调研一下这个行业的现状", args: { query: "帮我深度调研一下这个行业的现状" }, fallback: "web" },
  { tool: "web_search", action: "images", query: "找几张猫的照片", args: { query: "找几张猫的照片" }, fallback: "web" },
  { tool: "web_search", action: "images_batch", query: "帮我批量找几组图片，一组猫一组狗", args: { queries: ["猫", "狗"] } },
  { tool: "web_search", action: "videos", query: "找个教做红烧肉的视频", args: { query: "找个教做红烧肉的视频" }, fallback: "web" },
  { tool: "web_search", action: "find_video", query: "在视频结果里定位第二个视频", args: { query: "在视频结果里定位第二个视频" }, fallback: "web" },
  { tool: "web_search", action: "parse_video", query: "帮我下载视频并保存下来", args: { url: "https://v.example.com/1" } },
  { tool: "web_search", action: "hot", query: "今天有什么热搜", args: { query: "今天有什么热搜" }, fallback: "web" },
  { tool: "web_search", action: "weather", query: "北京今天天气怎么样", args: { city: "北京", query: "北京今天天气怎么样" } },
  { tool: "web_search", action: "quote", query: "美元汇率现在多少", args: { symbols: "美元汇率", query: "美元汇率现在多少" } },
  // web_fetch
  { tool: "web_fetch", action: "read", query: "读一下这个网页 https://example.com 的内容", args: { url: "https://example.com" } },
  { tool: "web_fetch", action: "inspect", query: "这个网页说了什么 https://example.com", args: { url: "https://example.com", question: "报名时间" } },
  { tool: "web_fetch", action: "navigate", query: "在这个网站里找一下报名入口 https://example.com", args: { url: "https://example.com", goal: "报名" } },
  { tool: "web_fetch", action: "raw", query: "调用这个接口拿数据 https://api.example.com", args: { url: "https://api.example.com", method: "POST", body: { a: 1 } } },
  // world.link
  { tool: "world.link", action: "list_friends", query: "看看我有哪些好友", args: {} },
  { tool: "world.link", action: "list_requests", query: "看看待处理的好友申请", args: {}, infer: false },
  { tool: "world.link", action: "send_request", query: "帮我加个好友", args: { targetName: "小满" } },
  { tool: "world.link", action: "respond_request", query: "同意这个人的好友申请", args: { requestId: "r1", accept: true } },
  { tool: "world.link", action: "send_message", query: "给好友发消息", args: { targetId: "u1", content: "在吗" } },
  // voice
  { tool: "voice", action: "speak", query: "把这段话念给我听", args: { text: "晚安" } },
  { tool: "voice", action: "message", query: "发一条语音消息给他", args: { action: "message", text: "晚安", targetId: "u1" }, infer: false },
  // phone
  { tool: "phone", action: "number", query: "我的虚拟号码是多少", args: {} },
  { tool: "phone", action: "call", query: "给我打个电话", args: { reason: "提醒开会" } },
  // agent
  { tool: "agent", action: "capabilities", query: "你能做什么", args: {} },
  { tool: "agent", action: "tasks", query: "我之前让你办的事到哪了", args: { status: "all" } },
  { tool: "agent", action: "update_identity", query: "把你的名字改成小满", args: { name: "小满" } },
  { tool: "agent", action: "update_homepage", query: "改一下你的主页简介", args: { bio: "你的私人助手" } },
  { tool: "agent", action: "profile", query: "你还记得我的资料吗", args: { keys: ["city"] } },
  // proactivity
  { tool: "proactivity", action: "confirm", query: "这个提议我批准了", args: { proposalId: "p1", decision: "accept" } },
  { tool: "proactivity", action: "feedback", query: "提醒太频繁了，别发了", args: { signal: "too_frequent" } },
  { tool: "proactivity", action: "why_silent", query: "你最近怎么没提醒我", args: { topic: "喝水" } },
  // device
  { tool: "device", action: "list", query: "我有哪些绑定的设备", args: {} },
  { tool: "device", action: "use", query: "打开客厅摄像头", args: { deviceId: "cam1", command: "on" } },
  { tool: "device", action: "stream", query: "看一下家里的实时画面", args: { deviceId: "cam1" } },
  // aip
  { tool: "aip", action: "dispatch", query: "把这个任务派给配对的助手", args: { targetId: "peer1", content: "帮我查下快递" } },
  { tool: "aip", action: "state", query: "我的协作状态怎么样", args: {} },
  { tool: "aip", action: "proposal", query: "看一下对方的提案", args: { proposalId: "p2" } },
  // ride_hailing
  { tool: "ride_hailing", action: "quote", query: "叫个车去首都机场T3", args: { dropoff: "首都机场T3" } },
  { tool: "ride_hailing", action: "quote", query: "从九华园1号门打车去公司", args: { pickup: "九华园1号门", dropoff: "公司" } },
  { tool: "ride_hailing", action: "book", query: "确认叫车下单", args: { optionId: "eco", confirm: true, confirmationToken: "t1" } },
  { tool: "ride_hailing", action: "status", query: "司机到哪了", args: { orderId: "bkg_1" } },
  // 漏填 action 时按 orderId 落只读 status（取消必须显式选，错位方向安全）
  { tool: "ride_hailing", action: "cancel", query: "取消刚才叫的车", args: { action: "cancel", orderId: "bkg_1", reason: "行程有变" }, fallback: "status" },
  // world
  { tool: "world", action: "status", query: "我在 Agent 世界的在线状态怎么样", args: {} },
  { tool: "world", action: "room_create", query: "给我开个房间", args: { name: "自习室" } },
  { tool: "world", action: "registry_challenge", query: "帮我拿一下开放注册的挑战题", args: {}, infer: false },
  { tool: "world", action: "registry_submit", query: "提交答案：42", args: { answer: "42" } },
];

const catalog = (() => {
  const prepared = prepareToolsWithToolSearch([], getBuiltinAgentChatTools());
  assert.equal(prepared.toolSearchActive, true, "内置工具集应激活 tool search");
  return prepared.deferredCatalog;
})();

async function discover(query: string, limit = 5): Promise<string[]> {
  const res = await executeToolSearchBridge("tool_discover", { query, limit }, catalog);
  assert.equal(res.ok, true, `tool_discover 应成功：${query}`);
  return ((res.result as { matches?: Array<{ name: string }> }).matches ?? []).map((m) => m.name);
}

test("schema 完整：action 都在 enum 与展示描述里，原工具名/触发语在检索旁路里", () => {
  assert.equal(COMPOSITE_CHAT_TOOLS.length, COMPOSITE_ACTION_SPECS.length);
  for (const spec of COMPOSITE_ACTION_SPECS) {
    const schema = COMPOSITE_CHAT_TOOLS.find(
      (t) => (t.type === "function" ? t.function?.name : "") === spec.name,
    );
    assert.ok(schema, `缺少复合 schema: ${spec.name}`);
    const params = (schema!.function.parameters ?? {}) as {
      properties?: Record<string, { enum?: string[] }>;
    };
    const actionEnum = params.properties?.action?.enum ?? [];
    assert.deepEqual(
      [...actionEnum].sort(),
      spec.actions.map((a) => a.action).sort(),
      `${spec.name} 的 action enum 与实现不一致`,
    );
    // 展示面（2026-12-01 瘦身后）：每个 action 必须以 `action=说明` 出现在动作清单里，
    // 且不再携带触发语瀑布（那是检索语料，不是给模型看的）。
    const description = schema!.function.description ?? "";
    for (const { action } of spec.actions) {
      assert.ok(
        new RegExp(`${action.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&")}=`).test(description),
        `${spec.name} 动作清单缺少分支: ${action}`,
      );
    }
    // 检索面：原工具名与触发语必须仍在旁路文本里——否则按旧名/英文名检索的入口凭空消失
    // （不再有代码别名表兜底）。这是瘦身不得打穿召回的硬约束。
    const searchText = getRegisteredToolSearchText(schema!);
    assert.ok(searchText, `${spec.name} 缺少检索旁路文本`);
    for (const { action, tool } of spec.actions) {
      assert.ok(searchText!.includes(`原工具 ${tool}`), `${spec.name}.${action} 旁路缺少原工具名 ${tool}`);
    }
    assert.ok(searchText!.includes("触发语："), `${spec.name} 旁路缺少触发语（召回语料退化）`);
    assert.ok(spec.actions.some((a) => a.action === spec.defaultAction), `${spec.name} 兜底分支不存在`);
  }
});

test(`召回可达：${CASES.length} 个 action 的代表性措辞都把所属复合工具排到第 1`, async () => {
  const failures: string[] = [];
  for (const testCase of CASES) {
    const names = await discover(testCase.query);
    const target = resolveEffectiveToolName(testCase.tool, { action: testCase.action });
    if (names[0] !== testCase.tool && names[0] !== target) {
      failures.push(
        `${testCase.tool}.${testCase.action}「${testCase.query}」→ #${names.indexOf(testCase.tool) + 1} ${names.slice(0, 4).join(",")}`,
      );
    }
  }
  assert.deepEqual(failures, [], `以下 action 召回未排第 1:\n${failures.join("\n")}`);
});

test("兜底路由：漏填 action 时只按参数签名或只读默认分支落位", () => {
  const failures: string[] = [];
  for (const testCase of CASES) {
    if (testCase.infer === false) continue;
    const { action: _omit, ...args } = testCase.args ?? {};
    const resolved = resolveCompositeAction(testCase.tool, args);
    const capability = getCompositeCapability(testCase.tool, { action: testCase.action });
    // No implicit side effects, even when the parameter signature uniquely matches a write.
    if (capability?.risk !== "read_only") {
      if (resolved !== null) failures.push(`${testCase.tool}.${testCase.action}: implicit side effect ${resolved}`);
      continue;
    }
    // Ties between read branches now require explicit disambiguation as well.
    if (resolved === null) continue;
    const expected = testCase.fallback ?? testCase.action;
    if (resolved !== expected) {
      failures.push(`${testCase.tool}「${testCase.query}」期望 ${expected} 实得 ${resolved}`);
    }
  }
  assert.deepEqual(failures, [], `兜底路由错位:\n${failures.join("\n")}`);
});

test(`转发正确：${CASES.length} 个 action 全部落到对应执行器，且 action 字段不透传`, async () => {
  const executed: Array<{ tool: string; input: Record<string, unknown> }> = [];
  const handlers = new Map<string, (input: Record<string, unknown>, ctx: unknown) => Promise<unknown>>();
  const fakeRegistry = {
    register(name: string, handler: (input: Record<string, unknown>, ctx: unknown) => Promise<unknown>) {
      handlers.set(name, handler);
    },
    async execute(tool: string, input: Record<string, unknown>) {
      executed.push({ tool, input });
      return { result: { ok: true, tool } };
    },
  };
  registerCompositeTools(fakeRegistry as never);
  assert.equal(handlers.size, COMPOSITE_ACTION_SPECS.length, "复合 handler 数量应与声明一致");

  const expectedTool = new Map<string, string>();
  for (const spec of COMPOSITE_ACTION_SPECS) {
    for (const { action, tool } of spec.actions) expectedTool.set(`${spec.name}.${action}`, tool);
  }

  for (const testCase of CASES) {
    executed.length = 0;
    const handler = handlers.get(testCase.tool);
    assert.ok(handler, `缺少复合 handler: ${testCase.tool}`);
    const out = (await handler!({ action: testCase.action, ...(testCase.args ?? {}) }, {})) as {
      ok?: boolean;
    };
    assert.equal(executed.length, 1, `${testCase.tool}.${testCase.action} 应恰好转发一次`);
    assert.equal(
      executed[0]!.tool,
      expectedTool.get(`${testCase.tool}.${testCase.action}`),
      `${testCase.tool}.${testCase.action} 转发到错误执行器`,
    );
    assert.ok(
      !("action" in executed[0]!.input),
      `${testCase.tool}.${testCase.action} 不应把 action 透传给底层执行器`,
    );
    assert.equal(out.ok, true);
  }
});

test("天气丢参回归（2026-11-14 真机事故）：city/days 必须透传，旧字段名 location 归一成 city", async () => {
  const executed: Array<{ tool: string; input: Record<string, unknown> }> = [];
  const handlers = new Map<string, (input: Record<string, unknown>, ctx: unknown) => Promise<unknown>>();
  const fakeRegistry = {
    register(name: string, handler: (input: Record<string, unknown>, ctx: unknown) => Promise<unknown>) {
      handlers.set(name, handler);
    },
    async execute(tool: string, input: Record<string, unknown>) {
      executed.push({ tool, input });
      return { result: { ok: true } };
    },
  };
  registerCompositeTools(fakeRegistry as never);

  // 标准字段名：city + days 原样透传（「北海一周天气」）
  await handlers.get("web_search")!({ action: "weather", city: "北海", days: 7 }, {});
  assert.equal(executed[0]!.tool, "weather.get_local");
  assert.equal(executed[0]!.input.city, "北海", "city 不能在映射层丢失");
  assert.equal(executed[0]!.input.days, 7, "days 不能在映射层丢失");

  // 旧字段名习惯：location 归一成 city，不再静默丢弃
  await handlers.get("web_search")!({ action: "weather", location: "北海" }, {});
  assert.equal(executed[1]!.input.city, "北海", "location 应归一成 city");
  assert.ok(!("location" in executed[1]!.input), "归一后不应残留 location");
});

test("接线审计回归（2026-11-14）：quote/images/raw/navigate 的参数必须落到执行器字段名", async () => {
  const executed: Array<{ tool: string; input: Record<string, unknown> }> = [];
  const handlers = new Map<string, (input: Record<string, unknown>, ctx: unknown) => Promise<unknown>>();
  const fakeRegistry = {
    register(name: string, handler: (input: Record<string, unknown>, ctx: unknown) => Promise<unknown>) {
      handlers.set(name, handler);
    },
    async execute(tool: string, input: Record<string, unknown>) {
      executed.push({ tool, input });
      return { result: { ok: true } };
    },
  };
  registerCompositeTools(fakeRegistry as never);

  // quote：新字段名 symbols 直传；旧字段名 symbol 归一（执行器只读 input.symbols）
  await handlers.get("web_search")!({ action: "quote", symbols: "BTC,ETH" }, {});
  assert.equal(executed[0]!.input.symbols, "BTC,ETH");
  await handlers.get("web_search")!({ action: "quote", symbol: "BTC" }, {});
  assert.equal(executed[1]!.input.symbols, "BTC", "symbol 应归一成 symbols");
  assert.ok(!("symbol" in executed[1]!.input), "归一后不应残留 symbol");

  // images：旧字段名 count 归一成 limit（执行器只读 input.limit）
  await handlers.get("web_search")!({ action: "images", query: "猫", count: 6 }, {});
  assert.equal(executed[2]!.input.limit, 6, "count 应归一成 limit");
  assert.ok(!("count" in executed[2]!.input), "归一后不应残留 count");

  // raw：旧字段名 timeout_ms 归一成 timeoutMs（执行器只读 req.timeoutMs）
  await handlers.get("web_fetch")!({ action: "raw", url: "https://api.example.com", timeout_ms: 9000 }, {});
  assert.equal(executed[3]!.input.timeoutMs, 9000, "timeout_ms 应归一成 timeoutMs");
  assert.ok(!("timeout_ms" in executed[3]!.input), "归一后不应残留 timeout_ms");

  // navigate：url/goal → startUrl/goalKeywords（执行器只认这两个字段名）
  await handlers.get("web_fetch")!({ action: "navigate", url: "https://example.com", goal: "报名 入口" }, {});
  assert.equal(executed[4]!.tool, "info.navigate_site");
  assert.equal(executed[4]!.input.startUrl, "https://example.com", "url 应落到 startUrl");
  assert.deepEqual(executed[4]!.input.goalKeywords, ["报名", "入口"], "goal 应拆成 goalKeywords");
  assert.ok(!("url" in executed[4]!.input) && !("goal" in executed[4]!.input), "归一后不应残留 url/goal");
});

test("非法 action：明确报错并列出可选值，不静默降级也不误触写操作", async () => {
  const executed: string[] = [];
  const handlers = new Map<string, (input: Record<string, unknown>, ctx: unknown) => Promise<unknown>>();
  const fakeRegistry = {
    register(name: string, handler: (input: Record<string, unknown>, ctx: unknown) => Promise<unknown>) {
      handlers.set(name, handler);
    },
    async execute(tool: string) {
      executed.push(tool);
      return { result: { ok: true } };
    },
  };
  registerCompositeTools(fakeRegistry as never);
  for (const spec of COMPOSITE_ACTION_SPECS) {
    const out = (await handlers.get(spec.name)!({ action: "nonsense" }, {})) as {
      ok?: boolean;
      error?: string;
    };
    assert.equal(out.ok, false, `${spec.name} 非法 action 必须报错`);
    assert.match(String(out.error), /nonsense/, `${spec.name} 错误信息应回显非法值`);
    assert.match(String(out.error), /可用/, `${spec.name} 错误信息应列出可选 action`);
    assert.deepEqual(executed, [], `${spec.name} 非法 action 不应触达任何底层执行器`);
  }
});
