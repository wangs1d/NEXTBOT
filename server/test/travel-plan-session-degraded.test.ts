import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 规划会话「降级路径」回归（2026-12-12）。
 *
 * 真机取证：编排器 LLM 不可用时走 fallbackTurn，而旧正则只认「去XX玩/旅游」、
 * 出发地只认「从XX出发」，于是
 *   - 「三亚4天，想挑热门景点」→ 反问「想去哪儿玩？」（目的地丢失）；
 *   - 大交通阶段回「上海」→ 出发地永远为空 → tryTransportCardTurn 直接返回 null
 *     → 飞猪 CLI 一次都没被调用，用户看到的就是「机票/车次查不到」。
 *
 * 这里锁住降级路径的两条确定性解析：目的地句式放宽、出发地支持裸城市名，
 * 保证没有编排器时也能把大交通查询真正发出去。
 */

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "travel-session-degraded-"));
process.env.TRAVEL_PLAN_SESSIONS_DIR = tmpDir;
// 强制降级：给一个必定连不上的编排器端点（连接立即被拒），orchestrateTurn 返回 null。
process.env.EXTERNAL_MODEL_PROVIDER = "zhipu";
process.env.ZHIPU_API_KEY = "test-key";
process.env.ZHIPU_BASE_URL = "http://127.0.0.1:1/v1";

const { registerTravelPlanSessionRoutes, transportPrefOf } = await import(
  "../src/skills/travel-planning/travel-plan-session.js"
);
const { installTestIdentity } = await import("./support/test-identity.js");
const { default: Fastify } = await import("fastify");
import type { PlanningService } from "../src/skills/travel-planning/travel-planning-service.js";

// import 时 .env.local（override:true）会盖掉上面强制的降级端点，本机跑就成了打真
// LLM 的主链路；加载完再钉一次，本机与 CI 一样走降级路径。飞猪同理指向不存在的
// 路径：装了全局 CLI 的机器上，单测不该真的去查价。
process.env.EXTERNAL_MODEL_PROVIDER = "zhipu";
process.env.ZHIPU_API_KEY = "test-key";
process.env.ZHIPU_BASE_URL = "http://127.0.0.1:1/v1";
process.env.FLYAI_BIN = path.join(tmpDir, "definitely-not-exists");

const ACTOR = "probe-actor";

function buildApp() {
  const app = Fastify();
  const service = {
    async buildDestinationGuide(destination: string) {
      // 候选为空 = 没有可勾选景点，走「先按口碑排」的放行分支（不发网络请求）。
      return { destination, view: [], sortNotes: { view: "" } };
    },
    async generateItinerary() {
      throw new Error("降级路径用例不触发生成");
    },
  } as unknown as PlanningService;
  registerTravelPlanSessionRoutes(app, { travelPlanningService: service });
  installTestIdentity(app, ACTOR);
  return app;
}

test("出行方式词表：同时提到高铁和飞机/说「都看看」→ any（否则机票永远不查）", () => {
  // 真机取证：用户答「飞机高铁都看看」，旧词表先命中「高铁」→ 只查火车，
  // 上海→三亚这类没有直达火车的航线会被判成「查不到交通」，机票一次都没查过。
  assert.equal(transportPrefOf("飞机高铁都看看"), "any");
  assert.equal(transportPrefOf("高铁还是飞机，都可以"), "any");
  assert.equal(transportPrefOf("都看看"), "any");
  assert.equal(transportPrefOf("坐高铁吧"), "train");
  assert.equal(transportPrefOf("想坐飞机"), "flight");
  assert.equal(transportPrefOf("随便"), "any");
  assert.equal(transportPrefOf("到了再说"), null);
});

test("降级轮：目的地句式放宽——「三亚4天，想挑热门景点」不再反问目的地", async () => {
  const app = buildApp();
  const res = await app.inject({
    method: "POST",
    url: "/travel/plan-session",
    // 本文件锁的是旧路由 guide 的降级解析；新路由 ai 已改为原话直出、不再追问。
    payload: { message: "三亚4天，想挑热门景点", route: "guide" },
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { ok: boolean; state: string; say: string; sessionId: string };
  assert.equal(body.ok, true);
  assert.ok(!body.say.includes("想去哪儿玩"), `目的地已给出却反问，实际：${body.say}`);
  await app.close();
});

test("卡前文字门槛：缺的核心维度一次性问完，答齐即放行（2026-12-12 用户定稿）", async () => {
  const app = buildApp();
  // 第 1 轮：目的地+天数齐，出发地/同行人/预算没说 → 一条文字把缺的维度问完，不出卡。
  const r1 = await app.inject({
    method: "POST",
    url: "/travel/plan-session",
    payload: { message: "三亚4天，想挑热门景点", route: "guide" },
  });
  const b1 = r1.json() as { state: string; say: string; cards: unknown[]; sessionId: string };
  assert.equal(b1.state, "gathering", `核心维度没问过不准 ready，实际：${b1.state}`);
  assert.ok(b1.say.includes("从哪儿出发"), `应一次性问出发地，实际：${b1.say}`);
  assert.ok(b1.say.includes("几个人去"), `应一次性问同行人，实际：${b1.say}`);
  assert.ok(b1.say.includes("预算大概多少"), `应一次性问预算，实际：${b1.say}`);
  assert.equal(b1.cards.length, 0, "文字规划阶段不出任何卡片");

  // 第 2 轮：一句答齐 → 问过即算，门槛放行，不再追问。
  const r2 = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${b1.sessionId}/turn`,
    payload: { message: "上海，两个人，人均 3000 吧" },
  });
  const b2 = r2.json() as { say: string };
  assert.ok(
    !b2.say.includes("从哪儿出发") && !b2.say.includes("几个人去") && !b2.say.includes("预算大概多少"),
    `核心维度都已问过，不该再追问，实际：${b2.say}`,
  );

  const saved = JSON.parse(
    fs.readFileSync(path.join(tmpDir, ACTOR, `${b1.sessionId}.json`), "utf8"),
  ) as { askedDims?: string[]; origin?: string; destination?: string; days?: number };
  assert.deepEqual(saved.askedDims, ["origin", "party", "budget"], "问过的核心维度要落盘");
  assert.equal(saved.origin, "上海", "一句答齐时出发地要落值");
  assert.equal(saved.destination, "三亚");
  assert.equal(saved.days, 4);
  await app.close();
});

test("行程卡之前推文本版规划：approve 轮 say 带 Markdown 逐日文字（复用聊天链路投影）", async () => {
  const app = buildApp();
  const sessionId = "ps-degraded-story";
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
      route: "guide",
      answers: [],
      history: [{ role: "user", content: "从上海去三亚玩4天" }],
      ready: true,
      questionTurns: 0,
      draft: {
        planId: "plan-story",
        title: "三亚 4 天",
        destination: "三亚",
        startDate: "2026-12-20",
        endDate: "2026-12-23",
        days: [
          {
            label: "第1天",
            date: "2026-12-20",
            stops: "蜈支洲岛旅游风景区、三亚南山文化旅游区",
            items: [
              { time: "09:00", name: "蜈支洲岛旅游风景区", type: "attraction", price: "¥588" },
              { time: "14:30", name: "三亚南山文化旅游区", type: "attraction" },
            ],
          },
        ],
      },
      budget: {
        currency: "CNY",
        total: 0,
        original: 0,
        discount: 0,
        items: [],
        pricingMode: "real",
        warnings: [],
      },
      budgetApproved: false,
      destination: "三亚",
      days: 4,
      origin: "上海",
      guideSent: true,
      guideSelections: { view: ["蜈支洲岛"], stay: [] },
    }),
    "utf8",
  );

  const res = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/approve`,
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as { say: string };
  assert.ok(body.say.includes("Day 1"), `文本版规划要有逐日块，实际：${body.say.slice(0, 200)}`);
  assert.ok(body.say.includes("09:00 蜈支洲岛旅游风景区"), "每站一行（时刻 + 站名）");
  assert.ok(body.say.includes("接着定大交通"), "文本版之后是大交通确认问句");
  assert.ok(body.say.includes("行程卡在上面了"), "先给行程卡，再问交通要求");
  await app.close();
});

test("行程卡落地后：已知方式不再复问，只补缺的「往返/单程」再拉实价", async () => {
  const app = buildApp();
  const sessionId = "ps-degraded-strict-transport";
  const now = Date.now();
  fs.mkdirSync(path.join(tmpDir, ACTOR), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, ACTOR, `${sessionId}.json`),
    JSON.stringify({
      id: sessionId,
      actorId: ACTOR,
      createdAt: now,
      updatedAt: now,
      originalMessage: "从上海去三亚玩4天，坐飞机",
      route: "guide",
      answers: [],
      history: [{ role: "user", content: "从上海去三亚玩4天，坐飞机" }],
      ready: true,
      questionTurns: 0,
      draft: {
        planId: "plan-strict",
        title: "三亚 4 天",
        destination: "三亚",
        startDate: "2026-12-20",
        endDate: "2026-12-23",
        days: [],
      },
      budget: {
        currency: "CNY",
        total: 0,
        original: 0,
        discount: 0,
        items: [],
        pricingMode: "real",
        warnings: [],
      },
      budgetApproved: false,
      destination: "三亚",
      days: 4,
      // 不给 origin：答复轮的 tryTransportCardTurn 会因缺出发地短路返回 null，
      // 单测不触发真实的飞猪 CLI 网络调用；偏好落值与「先问后拉」的时序仍可断言。
      transportPref: "flight",
      guideSent: true,
      guideSelections: { view: ["蜈支洲岛"], stay: [] },
    }),
    "utf8",
  );

  // 生成收尾轮：偏好已知也不许同轮推交通卡，必须先文字确认。
  const res = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/approve`,
  });
  assert.equal(res.statusCode, 200);
  const body = res.json() as {
    state: string;
    say: string;
    cards: Array<{ type: string }>;
  };
  assert.equal(body.state, "generated");
  assert.equal(
    body.cards.filter((c) => c.type === "transport").length,
    0,
    "行程卡收尾轮不许抢跑交通卡",
  );
  assert.ok(!body.say.includes("高铁还是飞机"), `已知方式不该复问，实际：${body.say}`);
  assert.ok(body.say.includes("往返还是单程"), `缺的往返维度要问，实际：${body.say}`);
  assert.ok(body.say.includes("行程卡在上面了"), `先给行程卡、再问要求，实际：${body.say}`);

  // 用户答复后偏好落值（拉实价出卡走 tryTransportCardTurn，需真实数据，不在单测内）。
  const res2 = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/turn`,
    payload: { message: "飞机" },
  });
  assert.equal(res2.statusCode, 200);
  const saved = JSON.parse(
    fs.readFileSync(path.join(tmpDir, ACTOR, `${sessionId}.json`), "utf8"),
  ) as { transportPref?: string; awaitingTransport?: boolean };
  assert.equal(saved.transportPref, "flight", "答复里的出行方式必须落值");
  assert.equal(saved.awaitingTransport, true, "实价卡未下发前保持等待答复状态");
  await app.close();
});

test("降级轮：大交通阶段回「上海，坐高铁」→ 出发地与出行方式都落值", async () => {
  const app = buildApp();
  const sessionId = "ps-degraded-origin";
  const now = Date.now();
  fs.mkdirSync(path.join(tmpDir, ACTOR), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, ACTOR, `${sessionId}.json`),
    JSON.stringify({
      id: sessionId,
      actorId: ACTOR,
      createdAt: now,
      updatedAt: now,
      originalMessage: "帮我规划去三亚玩4天",
      route: "guide",
      answers: [],
      history: [
        { role: "user", content: "帮我规划去三亚玩4天" },
        {
          role: "assistant",
          content:
            "行程已经在上面了，大交通还差一点：从哪座城市出发，还有，想坐高铁还是飞机（也可以说「都看看」）。说一句我就去拉实价。",
        },
      ],
      ready: true,
      questionTurns: 0,
      draft: null,
      budgetApproved: true,
      destination: "三亚",
      days: 4,
      awaitingTransport: true,
      guideSent: true,
    }),
    "utf8",
  );

  const res = await app.inject({
    method: "POST",
    url: `/travel/plan-session/${sessionId}/turn`,
    payload: { message: "上海，坐高铁" },
  });
  assert.equal(res.statusCode, 200);

  const saved = JSON.parse(
    fs.readFileSync(path.join(tmpDir, ACTOR, `${sessionId}.json`), "utf8"),
  ) as { origin?: string; transportPref?: string };
  assert.equal(saved.origin, "上海", "出发地必须落值，否则机票/车次查询永远不会发起");
  assert.equal(saved.transportPref, "train", "出行方式必须落值，否则会一直重复反问");
  await app.close();
});
