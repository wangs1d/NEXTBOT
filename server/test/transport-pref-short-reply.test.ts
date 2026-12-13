import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";

/**
 * 行程卡后「高铁还是飞机」这道封闭题的答复不再被原样反问（2026-12-13）。
 *
 * 真实链路取证：用户答「坐高铁」，编排器（LLM）连着两轮没把这一维写进
 * answerUpdates，而主链路只认结构化答复 → 原样反问两遍，第三遍才去查价，
 * 每遍还白跑一次编排 LLM。修复两层：
 *   1. 等待出行方式时，编排器提示词点明这一维怎么记（answerUpdates.transport）；
 *   2. 会话层兜底：整句就是一个方式词的短答直接落值（不做开放文本理解）。
 *
 * 编排器换成可控的本地桩（可以「没记」也可以「记了」），飞猪 CLI 换成只记录
 * 子命令的桩——全程不出网，又能断言「到底发了哪条查询」。
 */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "transport-pref-short-reply-"));
// 会话目录与数据目录在 import 时就定死：必须先于加载设好，别落到真实数据目录
process.env.TRAVEL_PLAN_SESSIONS_DIR = tmpDir;
process.env.NEXTBOT_DATA_DIR = path.join(tmpDir, "data");

// ── 编排器桩：按可变配置回一份合法的编排 JSON，并记下每次请求 ──────────
const orchestrator = {
  calls: [] as Array<{ system: string; user: string }>,
  answerUpdates: {} as Record<string, unknown>,
};
const llmStub = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (chunk) => {
    raw += chunk;
  });
  req.on("end", () => {
    const body = JSON.parse(raw) as { messages: Array<{ role: string; content: string }> };
    orchestrator.calls.push({
      system: body.messages.find((m) => m.role === "system")?.content ?? "",
      user: [...body.messages].reverse().find((m) => m.role === "user")?.content ?? "",
    });
    const content = JSON.stringify({
      updates: { destination: null, origin: null, days: null, startDate: null, endDate: null },
      answerUpdates: orchestrator.answerUpdates,
      say: "好。",
      ready: false,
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
        choices: [
          {
            index: 0,
            message: { role: "assistant", content },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  });
});
await new Promise<void>((resolve) => llmStub.listen(0, "127.0.0.1", resolve));
const llmPort = (llmStub.address() as AddressInfo).port;

const { registerTravelPlanSessionRoutes, transportPrefOfShortReply } = await import(
  "../src/skills/travel-planning/travel-plan-session.js"
);
const { installTestIdentity } = await import("./support/test-identity.js");
const { default: Fastify } = await import("fastify");
import type { PlanningService } from "../src/skills/travel-planning/travel-planning-service.js";

// ── 飞猪桩：只把子命令名追加进日志，回一份空结果 ────────────────────────
const stubLog = path.join(tmpDir, "flyai-stub.log");
if (process.platform === "win32") {
  fs.writeFileSync(
    path.join(tmpDir, "flyai-stub.cmd"),
    '@echo off\r\necho %1>>"%FLYAI_STUB_LOG%"\r\necho {"status":0,"data":{"itemList":[]}}\r\n',
  );
} else {
  fs.writeFileSync(
    path.join(tmpDir, "flyai-stub"),
    "#!/bin/sh\necho \"$1\" >> \"$FLYAI_STUB_LOG\"\necho '{\"status\":0,\"data\":{\"itemList\":[]}}'\n",
    { mode: 0o755 },
  );
}

// .env.local（override:true）在 import 时会盖掉进程里已有的同名变量：
// 加载完再钉回桩，真机与 CI 表现一致。
process.env.NEXTBOT_DATA_DIR = path.join(tmpDir, "data");
process.env.TRAVEL_PLAN_SESSIONS_DIR = tmpDir;
process.env.EXTERNAL_MODEL_PROVIDER = "zhipu";
process.env.ZHIPU_API_KEY = "test-key";
process.env.ZHIPU_BASE_URL = `http://127.0.0.1:${llmPort}/v1`;
process.env.FLYAI_BIN = path.join(tmpDir, process.platform === "win32" ? "flyai-stub.cmd" : "flyai-stub");
process.env.FLYAI_STUB_LOG = stubLog;

const ACTOR = "transport-pref-actor";

function buildApp() {
  const app = Fastify();
  const service = {
    async buildDestinationGuide(destination: string) {
      return { destination, view: [], sortNotes: { view: "" } };
    },
    async generateItinerary() {
      throw new Error("本用例不触发生成");
    },
  } as unknown as PlanningService;
  registerTravelPlanSessionRoutes(app, { travelPlanningService: service });
  installTestIdentity(app, ACTOR);
  return app;
}

/** 行程卡已出、正等着用户答出行方式的会话（不给起始日期：查不到实价时也就不出住宿卡）。 */
function writeSession(id: string) {
  const now = Date.now();
  fs.mkdirSync(path.join(tmpDir, ACTOR), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, ACTOR, `${id}.json`),
    JSON.stringify({
      id,
      actorId: ACTOR,
      createdAt: now,
      updatedAt: now,
      originalMessage: "从上海去三亚玩4天",
      answers: [],
      history: [
        { role: "user", content: "从上海去三亚玩4天" },
        {
          role: "assistant",
          content:
            "接下来定大交通——想坐高铁还是飞机（也可以说「都看看」）？说一句我就去拉实价。",
        },
      ],
      ready: false,
      questionTurns: 0,
      draft: { planId: `plan-${id}`, title: "三亚 4 天", destination: "三亚", days: [] },
      budgetApproved: true,
      destination: "三亚",
      days: 4,
      origin: "上海",
      awaitingTransport: true,
      guideSent: true,
      guideSelections: { view: [], stay: [] },
    }),
    "utf8",
  );
}

function flyaiCommands(): string[] {
  return fs.existsSync(stubLog)
    ? fs
        .readFileSync(stubLog, "utf8")
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean)
    : [];
}

test("封闭题短答：口头语 + 一个方式词 + 语气尾巴才落值", () => {
  assert.equal(transportPrefOfShortReply("坐高铁"), "train");
  assert.equal(transportPrefOfShortReply("高铁"), "train");
  assert.equal(transportPrefOfShortReply("那就坐高铁吧"), "train");
  assert.equal(transportPrefOfShortReply("还是乘动车。"), "train");
  assert.equal(transportPrefOfShortReply("坐飞机"), "flight");
  assert.equal(transportPrefOfShortReply("我想坐飞机去"), "flight");
  assert.equal(transportPrefOfShortReply("都看看"), "any");
  assert.equal(transportPrefOfShortReply("都可以啦"), "any");
  assert.equal(transportPrefOfShortReply("随便"), "any");
});

test("封闭题短答：含否定 / 带别的信息 / 反问句式一律不认，留给编排器", () => {
  const notClosed = [
    "不坐高铁",
    "别坐飞机",
    "没有偏好",
    "坐高铁，另外帮我改成5天",
    "帮我规划去厦门，坐高铁",
    "高铁还是飞机",
    "高铁和飞机",
    "到了再说",
    "",
  ];
  for (const text of notClosed) {
    assert.equal(transportPrefOfShortReply(text), null, `「${text}」不该被当成封闭题答复`);
  }
});

test("编排器没记这一维：答「坐高铁」直接查火车，不再原样反问", async () => {
  const app = buildApp();
  orchestrator.answerUpdates = {};
  orchestrator.calls.length = 0;
  fs.rmSync(stubLog, { force: true });
  writeSession("ps-closed-train");

  const res = await app.inject({
    method: "POST",
    url: "/travel/plan-session/ps-closed-train/turn",
    payload: { message: "坐高铁" },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { state: string; say: string };

  // 修复前这里回的是「大交通还差一点：想坐高铁还是飞机」——把用户刚说的话再问一遍
  assert.ok(!body.say.includes("高铁还是飞机"), `不该原样反问，实际：${body.say}`);
  assert.ok(body.say.includes("没查到合适的高铁/火车"), `应已去查价，实际：${body.say}`);
  // 查不到交通不挡路：接着进入住宿阶段，先问住宿要求（2026-12-13 定稿）。
  assert.ok(body.say.includes("住宿有什么要求"), `应接着问住宿要求，实际：${body.say}`);
  assert.deepEqual(flyaiCommands(), ["search-train"], "只发火车查询，机票不白查");
  assert.equal(orchestrator.calls.length, 1, "编排器照常先过一轮，不跳过大脑");
  assert.ok(
    orchestrator.calls[0]!.system.includes("【待答问题】"),
    "等待出行方式时要告诉编排器这一维怎么记",
  );

  const saved = JSON.parse(
    fs.readFileSync(path.join(tmpDir, ACTOR, "ps-closed-train.json"), "utf8"),
  ) as { transportPref?: string; awaitingTransport?: boolean };
  assert.equal(saved.transportPref, "train", "偏好要落盘");
  assert.equal(saved.awaitingTransport, false, "已经查过价，不再等答复");
  await app.close();
});

test("编排器记了就以它为准：答「都看看」→ 机票和火车都查", async () => {
  const app = buildApp();
  orchestrator.answerUpdates = { transport: { question: "大交通", answer: "都看看" } };
  orchestrator.calls.length = 0;
  fs.rmSync(stubLog, { force: true });
  writeSession("ps-orch-any");

  const res = await app.inject({
    method: "POST",
    url: "/travel/plan-session/ps-orch-any/turn",
    payload: { message: "机票高铁价格差不多就行" },
  });
  assert.equal(res.statusCode, 200);
  assert.ok(
    orchestrator.calls[0]!.system.includes("【待答问题】"),
    "提示词里的待答问题块要随会话状态下发",
  );
  // 直飞查不到（桩回空）时会按既有设计补查枢纽转机航段，所以机票查询不止一条
  const commands = [...new Set(flyaiCommands())].sort();
  assert.deepEqual(commands, ["search-flight", "search-train"]);
  await app.close();
});

test("不是封闭题答复（带了别的需求）：仍交给编排器，不擅自查价", async () => {
  const app = buildApp();
  orchestrator.answerUpdates = {};
  orchestrator.calls.length = 0;
  fs.rmSync(stubLog, { force: true });
  writeSession("ps-open-reply");

  const res = await app.inject({
    method: "POST",
    url: "/travel/plan-session/ps-open-reply/turn",
    payload: { message: "坐高铁，另外帮我改成5天" },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { say: string };
  assert.ok(body.say.includes("高铁还是飞机"), `开放答复轮不到会话层猜，实际：${body.say}`);
  assert.deepEqual(flyaiCommands(), [], "没拿到明确偏好不发任何查询");
  await app.close();
});

test("筛选卡勾完：先放行出行程卡，不在行程卡之前拦人问交通/住宿", async () => {
  const app = buildApp();
  const sessionId = "ps-guide-card-first";
  const now = Date.now();
  fs.mkdirSync(path.join(tmpDir, ACTOR), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, ACTOR, `${sessionId}.json`),
    JSON.stringify({
      id: sessionId,
      actorId: ACTOR,
      createdAt: now,
      updatedAt: now,
      originalMessage: "从上海去三亚玩4天",
      answers: [],
      history: [{ role: "user", content: "从上海去三亚玩4天" }],
      ready: true,
      questionTurns: 0,
      draft: null,
      budgetApproved: false,
      destination: "三亚",
      days: 4,
      startDate: "2026-12-20",
      endDate: "2026-12-23",
      origin: "上海",
      originSource: "user",
      guideSent: true,
      guide: {
        destination: "三亚",
        cats: [
          {
            key: "view",
            label: "必玩",
            sortNote: "按热度",
            items: [{ name: "蜈支洲岛", intro: "", photos: [], metrics: [], picked: false }],
          },
        ],
      },
    }),
    "utf8",
  );
  fs.rmSync(stubLog, { force: true });

  // 提交筛选卡勾选：直接放行生成（客户端随即调 generate 出行程卡），
  // 交通/住宿的追问是行程卡之后新增的卡片，不许在这里先把用户拦下来。
  const res = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/guide`,
    payload: { view: ["蜈支洲岛"] },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { state: string; say: string };
  assert.equal(body.state, "ready", "勾完筛选卡应直接放行出行程卡");
  assert.ok(!body.say.includes("高铁还是飞机"), `行程卡之前不该先问交通，实际：${body.say}`);
  assert.ok(!body.say.includes("住宿有什么要求"), `行程卡之前不该先问住宿，实际：${body.say}`);
  assert.deepEqual(flyaiCommands(), [], "放行生成这一步不查任何实价");

  const saved = JSON.parse(
    fs.readFileSync(path.join(tmpDir, ACTOR, `${sessionId}.json`), "utf8"),
  ) as { awaitingTransport?: boolean; awaitingHotelPref?: boolean };
  assert.equal(saved.awaitingTransport, false);
  assert.equal(saved.awaitingHotelPref, undefined, "还不到住宿阶段");
});

test.after(() => {
  llmStub.closeAllConnections();
  llmStub.close();
  // 临时目录清理尽力而为：Windows 下刚写过的文件句柄可能还没松开
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    /* 留在系统临时目录里无妨 */
  }
});
