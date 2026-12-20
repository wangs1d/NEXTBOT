import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

/**
 * 全链路 Mock：不连真实飞猪/LLM，只验证会话顺序与调用账。
 *
 * 新路由 ai（2026-12-14 定稿）：用户原话直连一次飞猪 ai-search，Markdown 原文
 * 直接作为对话正文，不追问、不出卡、不查热榜、不补交通/住宿。
 * 旧路由 guide：保持原来的筛选卡流程，旅游卡片只在这条路由上产生。
 */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "travel-plan-chain-mock-"));
// 先让 server 的 .env/.env.local 加载完（它用 override:true 覆盖进程 env，
// 会把 FLYAI_BIN 指回真实 CLI），再覆盖成测试桩，保证全程不出网。
await import("../src/config/load-server-env.js");
process.env.TRAVEL_PLAN_SESSIONS_DIR = tmpDir;
process.env.NEXTBOT_DATA_DIR = path.join(tmpDir, "data");

// ── 编排器桩：固定回一份「不更新任何维度」的合法 JSON ──────────────────
const llmStub = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => {
    raw += chunk;
  });
  req.on("end", () => {
    // 结构化桩（2026-12-19 单链路）：正文由整篇结构化 JSON 渲染，返回一份
    // 与 ai-search 原文 POI 一一对应的合法结构（链接原样、无编造）。
    if (raw.includes("你是旅游行程编辑")) {
      const plan = JSON.stringify({
        title: "三亚 4 天行程",
        days: [],
        attractions: [
          { name: "西岛", url: "https://example.invalid/xidao", summary: "西岛渔村更安静，适合避开人潮" },
          { name: "蜈支洲岛", url: "https://example.invalid/wuzhizhou", summary: "浮潜与水上项目最集中" },
        ],
        lodging: [{ name: "亚龙湾海景酒店", note: "出门即海滩" }],
        tips: [],
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "stub-structure",
          object: "chat.completion",
          created: 0,
          model: "stub",
          choices: [{ index: 0, message: { role: "assistant", content: plan }, finish_reason: "stop" }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      );
      return;
    }
    // 编排器桩：按 system prompt 里的阶段标记回对应的追问话术，验证「复用编排器追问」。
    let say = "好。";
    if (raw.includes("【成稿后·大交通】")) say = "想坐高铁还是飞机？往返还是单程？";
    else if (raw.includes("【成稿后·住宿】")) say = "住宿有什么讲究？档次和位置说一句就行。";
    else if (raw.includes("【成稿后】") && /都要|都帮我|都看看|都查|全要/.test(raw)) say = "想坐高铁还是飞机？往返还是单程？";
    else if (raw.includes("【成稿后】")) say = "交通和住宿要不要我一起看看？";
    const content = JSON.stringify({
      updates: { destination: null, origin: null, days: null, startDate: null, endDate: null },
      answerUpdates: {},
      say,
      ready: true,
      progress: { done: 3, total: 4, summary: "三亚 · 4天" },
      question: null,
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "stub",
        object: "chat.completion",
        created: 0,
        model: "stub",
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  });
});
await new Promise<void>((resolve) => llmStub.listen(0, "127.0.0.1", resolve));
const llmPort = (llmStub.address() as AddressInfo).port;

process.env.NEXTBOT_DATA_DIR = path.join(tmpDir, "data");
process.env.TRAVEL_PLAN_SESSIONS_DIR = tmpDir;
process.env.EXTERNAL_MODEL_PROVIDER = "zhipu";
process.env.ZHIPU_API_KEY = "test-key";
process.env.ZHIPU_BASE_URL = `http://127.0.0.1:${llmPort}/v1`;
// 单链路成稿要一次结构化模型调用：给测试进程注册平台 binding（指向本机 LLM 桩），
// 否则 unifiedLlmClient 解析为 null，成稿按「无可用模型」如实失败。
const { registerPlatformLlmConfig } = await import("../src/external-model/unified-llm.js");
const stubPlatformLlm = () => ({
  apiKey: "test-key",
  baseURL: `http://127.0.0.1:${llmPort}/v1`,
  model: "stub",
});
registerPlatformLlmConfig(stubPlatformLlm);
// ── 飞猪桩：按子命令回可控数据（不连网），并把每次调用写进日志 ─────────────
const stubLog = path.join(tmpDir, "flyai-stub.log");
// 图片地址用「本机拒绝连接」端口：下载必然失败 → 媒体库保留原始外链，
// 卡面 photos 依旧拿得到（只是未本地化），避免测试依赖真实图床。
const IMG = "http://127.0.0.1:1";
const stubJs = path.join(tmpDir, "flyai-stub.js");
const stubBin = path.join(tmpDir, process.platform === "win32" ? "flyai-stub.cmd" : "flyai-stub");
fs.writeFileSync(
  stubJs,
  `const fs = require('fs');\n` +
    `const a = process.argv.slice(2);\n` +
    `if (process.env.FLYAI_STUB_LOG) fs.appendFileSync(process.env.FLYAI_STUB_LOG, a.join(' ') + '\\n');\n` +
    `const has = (f) => a.includes(f);\n` +
    `const send = (items) => console.log(JSON.stringify({status: items.length ? 0 : 1, message: items.length ? 'success' : 'empty', data: {itemList: items}}));\n` +
    `const IMG = process.env.FLYAI_STUB_IMG;\n` +
    `const seg = (from, to, no, dep, arr, c1, c2, seat) => ({depCityName: c1, arrCityName: c2, depStationName: from, arrStationName: to, marketingTransportNo: no, marketingTransportName: '东航', seatClassName: seat || '经济舱', duration: '195', depDateTime: dep, arrDateTime: arr});\n` +
    `const cmd = a[0];\n` +
    `if (cmd === 'search-poi' && has('--keyword')) {\n` +
    `  send([]);\n` +
    `} else if (cmd === 'search-poi') {\n` +
    `  send([\n` +
    `    {name: '蜈支洲岛', listRank: '三亚景点榜第1名', poiLevel: '5', ticketInfo: {price: '144'}, mainPic: IMG + '/hot-1.png', description: '三亚最著名的海岛之一，浮潜与水上项目集中。', latitude: '18.31', longitude: '109.76'},\n` +
    `    {name: '西岛', listRank: '三亚景点榜第2名', ticketInfo: {price: '98'}, mainPic: IMG + '/hot-2.png', description: '西岛渔村与原生态海岸线。', latitude: '18.24', longitude: '109.37'}\n` +
    `  ]);\n` +
    `} else if (cmd === 'ai-search') {\n` +
    `  const md = [\n` +
    `    '## 精选推荐',\n` +
    `    '### 景点',\n` +
    `    '**[西岛](https://example.invalid/xidao)**',\n` +
    `    '- **推荐理由**：西岛渔村更安静，适合想避开人潮的两天',\n` +
    `    '**[蜈支洲岛](https://example.invalid/wuzhizhou)**',\n` +
    `    '- **推荐理由**：浮潜与水上项目最集中',\n` +
    `    '### 酒店',\n` +
    `    '**[亚龙湾海景酒店](https://example.invalid/h1)**',\n` +
    `    '- **推荐理由**：出门即海滩',\n` +
    `    '### 航班',\n` +
    `    '**[MU5137](https://example.invalid/f1)**',\n` +
    `    '- **推荐理由**：上午出发午后到',\n` +
    `    '## 总结',\n` +
    `    '两天玩西岛与蜈支洲岛，住亚龙湾。'\n` +
    `  ].join('\\n');\n` +
    `  console.log(JSON.stringify({status: 0, message: 'success', data: md}));\n` +
    `} else if (cmd === 'search-flight') {\n` +
    `  if (!has('--journey-type')) send([]);\n` +
    `  else send([{\n` +
    `    ticketPrice: '860', jumpUrl: 'https://example.invalid/flight',\n` +
    `    journeys: [\n` +
    `      {totalDuration: '195', segments: [seg('虹桥机场', '凤凰机场', 'MU5137', '2026-12-20 08:05:00', '2026-12-20 11:20:00', '上海', '三亚')]},\n` +
    `      {totalDuration: '200', segments: [seg('凤凰机场', '虹桥机场', 'MU5138', '2026-12-23 19:10:00', '2026-12-23 22:30:00', '三亚', '上海')]}\n` +
    `    ]\n` +
    `  }]);\n` +
    `} else if (cmd === 'search-train') {\n` +
    `  send([{price: '420', jumpUrl: 'https://example.invalid/train', journeys: [\n` +
    `    {totalDuration: '660', segments: [seg('虹桥站', '三亚站', 'G1234', '2026-12-20 07:00:00', '2026-12-20 18:00:00', '上海', '三亚', '二等座')]},\n` +
    `    {totalDuration: '700', segments: [seg('三亚站', '虹桥站', 'G1235', '2026-12-23 09:00:00', '2026-12-23 20:40:00', '三亚', '上海', '二等座')]}\n` +
    `  ]}]);\n` +
    `} else if (cmd === 'search-hotel') {\n` +
    `  send([\n` +
    `    {name: '亚龙湾海景酒店', price: '780', star: '舒适型', rate: '4.6', mainPic: IMG + '/h1.png', address: '亚龙湾路1号', interestsPoi: '近亚龙湾', latitude: '18.22', longitude: '109.63', detailUrl: 'https://example.invalid/h1'},\n` +
    `    {name: '海棠湾亲子度假酒店', price: '640', star: '舒适型', rate: '4.5', mainPic: IMG + '/h2.png', address: '海棠北路2号', interestsPoi: '近海棠湾', latitude: '18.30', longitude: '109.72', detailUrl: 'https://example.invalid/h2'},\n` +
    `    {name: '大东海舒适公寓', price: '420', star: '舒适型', rate: '4.2', mainPic: IMG + '/h3.png', address: '大东海路3号', interestsPoi: '近大东海', latitude: '18.23', longitude: '109.52', detailUrl: 'https://example.invalid/h3'}\n` +
    `  ]);\n` +
    `} else {\n` +
    `  send([]);\n` +
    `}\n`,
);
if (process.platform === "win32") {
  fs.writeFileSync(stubBin, `@echo off\r\n"${process.execPath}" "${stubJs}" %*\r\n`);
} else {
  fs.writeFileSync(stubBin, `#!/bin/sh\n"${process.execPath}" "${stubJs}" "$@"\n`, { mode: 0o755 });
}
process.env.FLYAI_BIN = stubBin;
process.env.FLYAI_STUB_LOG = stubLog;
process.env.FLYAI_STUB_IMG = IMG;

const { registerTravelPlanSessionRoutes } = await import(
  "../src/skills/travel-planning/travel-plan-session.js"
);
const { installTestIdentity } = await import("./support/test-identity.js");
const { default: Fastify } = await import("fastify");
import type { PlanningService as PlanningServiceType } from "../src/skills/travel-planning/travel-planning-service.js";

const ACTOR = "travel-chain-mock";

function flyaiCommands(): string[] {
  if (!fs.existsSync(stubLog)) return [];
  return fs
    .readFileSync(stubLog, "utf8")
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function buildApp() {
  const app = Fastify();
  // 新链路不再走规划引擎生成：只要拿到一次 ai-search + 一次热榜就出卡片。
  const service = {
    async generateItinerary() {
      throw new Error("新链路不触发生成");
    },
  } as unknown as PlanningServiceType;
  registerTravelPlanSessionRoutes(app, { travelPlanningService: service });
  installTestIdentity(app, ACTOR);
  return app;
}

/** 已对齐需求的会话（目的地/天数/出发地都定好），只差出方案。 */
function writeAlignedSession(
  sessionId: string,
  originalMessage: string,
  route?: "ai" | "guide",
  askedDims?: string[],
): void {
  const now = Date.now();
  fs.mkdirSync(path.join(tmpDir, ACTOR), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, ACTOR, `${sessionId}.json`),
    JSON.stringify({
      id: sessionId,
      actorId: ACTOR,
      createdAt: now,
      updatedAt: now,
      originalMessage,
      answers: [],
      history: [{ role: "user", content: originalMessage }],
      ready: false,
      // 轮数封顶：跳过「核心维度先问一轮」的护栏，直接进方案段
      questionTurns: 99,
      draft: null,
      budgetApproved: false,
      destination: "三亚",
      days: 4,
      startDate: "2026-12-20",
      endDate: "2026-12-23",
      origin: "上海",
      originSource: "user",
      guideSent: false,
      ...(route ? { route } : {}),
      ...(askedDims ? { askedDims } : {}),
    }),
    "utf8",
  );
}

test("新路由首句：原话直连一次 ai-search，Markdown 直出 + 编排器追问，不出卡（2026-12-14）", async () => {
  const app = buildApp();
  const sessionId = "ps-ai-chain";
  writeAlignedSession(sessionId, "从上海去三亚玩4天，想浮潜");
  fs.rmSync(stubLog, { force: true });

  const message = "三亚4天，从上海出发，想浮潜";
  const res = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/turn`,
    payload: { message },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { state: string; say: string; cards: Array<{ type: string }> };
  assert.equal(body.state, "ai_ready");
  // 2026-12-19 单链路定稿：原文 → 结构化 → 自有版式渲染（没有第二条渲染路径）。
  assert.ok(body.say.includes("### 必玩景点"), `正文要有自渲染成稿分段，实际：${body.say}`);
  assert.ok(body.say.includes("[西岛]("), "条目名是裸链接（URL 不裸露）");
  assert.ok(!body.say.includes("**[西岛]"), "外层加粗不复存在");
  assert.ok(!body.say.includes("- 推荐理由："), "冗余标签行不再输出");
  assert.ok(body.say.includes("西岛渔村更安静"), "精简短评保留原文内容");
  assert.ok(body.say.includes("### 住宿推荐"), "住宿分段保留");
  assert.ok(!body.say.includes("### 航班"), "首轮不出航班方案");
  assert.ok(!body.say.includes("### 总结"), "总结段不再输出");
  // 追问话术来自编排器（planStageBlock），会话层不写死。
  assert.ok(body.say.includes("交通和住宿要不要我一起看看"), `应带编排器追问，实际：${body.say}`);
  assert.ok(!body.say.includes("【飞猪实时热门】"), `不应有热榜文字转述，实际：${body.say}`);
  assert.equal(body.cards.length, 0, `首句不出任何卡片，实际：${JSON.stringify(body.cards)}`);

  const calls = flyaiCommands();
  assert.equal(calls.filter((c) => c.startsWith("ai-search")).length, 1, `只问一次 ai-search，实际：${calls.join(" | ")}`);
  assert.ok(calls.some((c) => c.includes(message)), `原话要作为 query 直传，实际：${calls.join(" | ")}`);
  assert.ok(!calls.some((c) => c.startsWith("search-poi")), `不查热榜，实际：${calls.join(" | ")}`);
  assert.equal(calls.length, 1, `首句只该一次调用，实际：${calls.join(" | ")}`);

  await app.close();
});

test("新路由完整链路：都要 → 独立交通卡 → 独立住宿卡，全程不出旅游总卡（2026-12-14）", async () => {
  const app = buildApp();
  const sessionId = "ps-ai-full-chain";
  writeAlignedSession(sessionId, "从上海去三亚玩4天，想浮潜");
  fs.rmSync(stubLog, { force: true });

  // ① 首句直出 + 编排器追问
  const r1 = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/turn`,
    payload: { message: "三亚4天，从上海出发，想浮潜" },
  });
  assert.equal(r1.statusCode, 200);
  assert.equal((r1.json() as { state: string }).state, "ai_ready");

  // ② 用户答「都要」→ 编排器追问交通方式，仍不出卡
  const r2 = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/turn`,
    payload: { message: "交通和住宿都帮我看看" },
  });
  assert.equal(r2.statusCode, 200);
  const b2 = r2.json() as { state: string; say: string; cards: Array<{ type: string }> };
  assert.equal(b2.state, "ai_ready");
  assert.ok(b2.say.includes("高铁还是飞机"), `编排器应追问交通方式，实际：${b2.say}`);
  assert.equal(b2.cards.length, 0, "问方式这轮不出卡");

  // ③ 用户答「高铁往返」→ 出独立交通卡（只查火车，不查机票）
  const r3 = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/turn`,
    payload: { message: "高铁，往返" },
  });
  assert.equal(r3.statusCode, 200);
  const b3 = r3.json() as {
    state: string;
    say: string;
    cards: Array<{ type: string; options?: Array<{ mode: string; amount: number }> }>;
  };
  assert.equal(b3.state, "transport_ready");
  const tCard = b3.cards.find((c) => c.type === "transport")!;
  assert.ok(tCard, `应下发独立交通卡，实际：${JSON.stringify(b3.cards)}`);
  assert.equal(tCard.options![0]!.mode, "train", "只查高铁");
  assert.equal(tCard.options![0]!.amount, 420, "用飞猪火车实价");
  assert.equal(b3.cards.filter((c) => c.type === "plan").length, 0, "不出旅游总卡");

  // ④ 点选交通卡 → 追问住宿要求
  const r4 = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/turn`,
    payload: { cardId: "transport_pick", values: ["0"] },
  });
  assert.equal(r4.statusCode, 200);
  const b4 = r4.json() as { state: string; say: string; cards: Array<{ type: string }> };
  assert.ok(b4.say.includes("住宿有什么"), `交通定完应追问住宿要求，实际：${b4.say}`);

  // ⑤ 用户答住宿要求 → 出独立住宿卡
  const r5 = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/turn`,
    payload: { message: "舒适型，靠海，海景房" },
  });
  assert.equal(r5.statusCode, 200);
  const b5 = r5.json() as { state: string; say: string; cards: Array<{ type: string }> };
  assert.equal(b5.state, "hotel_ready");
  assert.ok(b5.cards.find((c) => c.type === "hotel"), `应下发独立住宿卡，实际：${JSON.stringify(b5.cards)}`);
  assert.equal(b5.cards.filter((c) => c.type === "plan").length, 0, "不出旅游总卡");

  // 飞猪调用账：1 次 ai-search + 1 次 search-train + 1 次 search-hotel，无热榜、无逐点补图。
  const calls = flyaiCommands();
  assert.equal(calls.filter((c) => c.startsWith("ai-search")).length, 1, `ai-search 一次，实际：${calls.join(" | ")}`);
  assert.equal(calls.filter((c) => c.startsWith("search-train")).length, 1, `火车一次，实际：${calls.join(" | ")}`);
  assert.equal(calls.filter((c) => c.startsWith("search-hotel")).length, 1, `住宿一次，实际：${calls.join(" | ")}`);
  assert.ok(!calls.some((c) => c.startsWith("search-flight")), "说了高铁就不查机票");
  assert.ok(!calls.some((c) => c.startsWith("search-poi")), "不查热榜");

  await app.close();
});

test("路由切换：route=guide 仍走原来的筛选卡流程，不出旅游卡片", async () => {
  // 本用例只验 guide 路由的降级筛选卡分支（编排器不可用的老路径）：
  // 临时撤掉平台 binding，避免 ai 单链路用的模型桩把编排器也「修好」。
  registerPlatformLlmConfig(() => null);
  const app = buildApp();
  const sessionId = "ps-guide-route";
  // 核心维度已问过，跳过文字门槛，直接进入 guide 的筛选卡分支。
  writeAlignedSession(sessionId, "从上海去三亚玩4天", "guide", ["origin", "party", "budget"]);
  fs.rmSync(stubLog, { force: true });

  const res = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/turn`,
    payload: { message: "三亚4天，从上海出发" },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { state: string; say: string; cards: Array<{ type: string }> };
  // guide 路由走原筛选卡分支：本 mock 没提供候选，故落到「按口碑排序」文案；
  // 关键是不该出现 ai 路由的自渲染成稿（【景点】）。
  assert.ok(body.say.includes("口碑排序"), `应走原筛选卡分支，实际：${body.say}`);
  assert.ok(!body.say.includes("【景点】"), "guide 路由不该出 ai 自渲染成稿");
  assert.equal(
    body.cards.filter((c) => c.type === "plan").length,
    0,
    "guide 路由不该产生旅游卡片",
  );

  await app.close();
  registerPlatformLlmConfig(stubPlatformLlm);
});

test.after(() => {
  llmStub.closeAllConnections();
  llmStub.close();
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Windows 下句柄未松开时留给系统清理
  }
});
