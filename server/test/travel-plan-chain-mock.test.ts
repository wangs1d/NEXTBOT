import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

/**
 * 全链路 Mock（2026-12-13 新链路）：不连真实飞猪/LLM，只验证会话顺序与调用账。
 *
 * 断言主链路：
 *   需求对齐 → 1 次 ai-search（Markdown 正文）+ 1 次城市热榜（图/价）
 *   → 旅游卡片（景点段）+ 文字问「要不要交通/酒店」
 *   → 答「高铁往返，酒店舒服点靠海」→ search-train ×1 + search-hotel ×1
 *   → 同一张卡片补齐交通/住宿段 → 定稿。
 *
 * 另断言「不要交通/酒店」这一支：不再产生任何飞猪调用，卡片只有景点段。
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
    void raw;
    const content = JSON.stringify({
      updates: { destination: null, origin: null, days: null, startDate: null, endDate: null },
      answerUpdates: {},
      say: "好。",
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
    }),
    "utf8",
  );
}

test("新链路：一次 ai-search + 一次热榜出卡片，按需补交通/住宿", async () => {
  const app = buildApp();
  const sessionId = "ps-ai-chain";
  writeAlignedSession(sessionId, "从上海去三亚玩4天，想浮潜");
  fs.rmSync(stubLog, { force: true });

  // ① 需求已对齐 → 只调 ai-search + 城市热榜，正文是成稿 Markdown。
  const res1 = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/turn`,
    payload: { message: "三亚4天，从上海出发" },
  });
  assert.equal(res1.statusCode, 200);
  const body1 = res1.json() as {
    state: string;
    say: string;
    cards: Array<{
      type: string;
      views?: Array<{ name: string; intro: string; photos: string[]; price?: number; url?: string }>;
      transport?: unknown;
      stay?: unknown;
    }>;
  };
  assert.equal(body1.state, "ai_ready");
  assert.ok(body1.say.includes("【景点】"), `正文要带 ai-search 的成稿，实际：${body1.say}`);
  assert.ok(body1.say.includes("**[西岛]"), "Markdown 链接原样保留给客户端渲染");
  // 成稿后的引导语来自编排器本轮的话（stub 固定「好。」），不是会话层写死的问法。
  assert.ok(body1.say.trim().endsWith("好。"), `引导语应来自编排器，实际：${body1.say}`);
  assert.ok(
    !body1.say.includes("要就说") && !body1.say.includes("不用就说"),
    `不应出现写死的问答说明，实际：${body1.say}`,
  );
  const plan = body1.cards.find((c) => c.type === "plan");
  assert.ok(plan, `应下发旅游卡片，实际：${JSON.stringify(body1.cards)}`);
  assert.equal(plan!.transport, undefined, "没问过就不查交通");
  assert.equal(plan!.stay, undefined, "没问过就不查住宿");
  const views = plan!.views ?? [];
  assert.equal(views[0]!.name, "西岛", `ai-search 的候选排最前，实际：${JSON.stringify(views.map((v) => v.name))}`);
  assert.ok(views[0]!.intro.includes("西岛渔村更安静"), views[0]!.intro);
  assert.equal(views[0]!.price, 98, "票价取热榜实价");
  assert.equal(views[0]!.photos.length, 1, "主图来自同城热榜");
  assert.ok(views[0]!.url?.includes("xidao"), "保留飞猪落地链接");
  assert.ok(
    views.some((v) => v.name === "蜈支洲岛"),
    `ai-search 点名的第二处也要在卡里，实际：${JSON.stringify(views.map((v) => v.name))}`,
  );

  const first = flyaiCommands();
  assert.equal(first.filter((c) => c.startsWith("ai-search")).length, 1, `只问一次 ai-search，实际：${first.join(" | ")}`);
  assert.equal(
    first.filter((c) => c.startsWith("search-poi")).length,
    1,
    `图/价只查一次城市热榜，实际：${first.join(" | ")}`,
  );
  assert.ok(
    !first.some((c) => c.includes("--keyword")),
    `不做逐点补图，实际：${first.join(" | ")}`,
  );
  assert.equal(first.length, 2, `这一轮只该两次调用，实际：${first.join(" | ")}`);

  // ② 答「高铁往返 + 酒店舒服点靠海」：各查一次，补进同一张卡片。
  const res2 = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/turn`,
    payload: { message: "都查一下吧，高铁往返，酒店要舒服点、靠海" },
  });
  assert.equal(res2.statusCode, 200);
  const body2 = res2.json() as {
    state: string;
    cards: Array<{
      type: string;
      transport?: { label: string; options: Array<Record<string, unknown>> };
      stay?: { label: string; items: Array<Record<string, unknown>> };
    }>;
  };
  assert.equal(body2.state, "plan_ready");
  const plan2 = body2.cards.find((c) => c.type === "plan")!;
  assert.ok(plan2.transport, `应补交通段，实际：${JSON.stringify(body2.cards)}`);
  assert.ok(plan2.transport!.label.includes("往返"), plan2.transport!.label);
  assert.equal(plan2.transport!.options[0]!.amount, 420, "火车实价");
  assert.equal(plan2.transport!.options[0]!.mode, "train");
  assert.ok(plan2.stay, `应补住宿段，实际：${JSON.stringify(body2.cards)}`);
  assert.equal(plan2.stay!.items[0]!.name, "亚龙湾海景酒店", "ai-search 点名的酒店排最前");
  assert.equal(plan2.stay!.items[0]!.amount, 780, "房价用飞猪实价");

  const second = flyaiCommands().slice(first.length);
  assert.equal(second.filter((c) => c.startsWith("search-train")).length, 1, `火车只查一次，实际：${second.join(" | ")}`);
  assert.equal(second.filter((c) => c.startsWith("search-flight")).length, 0, "说了高铁就不查机票");
  assert.equal(second.filter((c) => c.startsWith("search-hotel")).length, 1, `住宿只查一次，实际：${second.join(" | ")}`);
  assert.ok(
    second.some((c) => c.startsWith("search-hotel") && c.includes("--key-words 海景")),
    `住宿要求要进查询，实际：${second.join(" | ")}`,
  );
  assert.equal(second.length, 2, `补交通住宿只该两次调用，实际：${second.join(" | ")}`);

  await app.close();
});

test("新链路：说「不用」就不再产生任何飞猪调用，卡片只有景点段", async () => {
  const app = buildApp();
  const sessionId = "ps-ai-skip";
  writeAlignedSession(sessionId, "从上海去三亚玩3天");
  fs.rmSync(stubLog, { force: true });

  const res1 = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/turn`,
    payload: { message: "三亚3天，从上海出发" },
  });
  assert.equal(res1.statusCode, 200);
  assert.equal((res1.json() as { state: string }).state, "ai_ready");
  const callsAfterPlan = flyaiCommands().length;

  const res2 = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/turn`,
    payload: { message: "不用了，这样就行" },
  });
  assert.equal(res2.statusCode, 200);
  const body2 = res2.json() as {
    state: string;
    cards: Array<{ type: string; transport?: unknown; stay?: unknown; views?: unknown[] }>;
  };
  assert.equal(body2.state, "plan_ready");
  const plan = body2.cards.find((c) => c.type === "plan")!;
  assert.equal(plan.transport, undefined);
  assert.equal(plan.stay, undefined);
  assert.ok((plan.views?.length ?? 0) > 0);
  assert.equal(
    flyaiCommands().length,
    callsAfterPlan,
    `用户说不用就不该再调飞猪，实际：${flyaiCommands().join(" | ")}`,
  );

  await app.close();
});

test("路由切换：route=guide 仍走原来的筛选卡流程，不出旅游卡片", async () => {
  const app = buildApp();
  const sessionId = "ps-guide-route";
  writeAlignedSession(sessionId, "从上海去三亚玩4天", "guide");
  fs.rmSync(stubLog, { force: true });

  const res = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/turn`,
    payload: { message: "三亚4天，从上海出发" },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { state: string; say: string; cards: Array<{ type: string }> };
  assert.equal(body.state, "gathering");
  assert.ok(body.say.includes("可勾选"), `应走原筛选卡分支，实际：${body.say}`);
  assert.equal(
    body.cards.filter((c) => c.type === "plan").length,
    0,
    "guide 路由不该产生旅游卡片",
  );

  await app.close();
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
