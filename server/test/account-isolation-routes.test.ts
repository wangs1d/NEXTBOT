/**
 * 账号隔离 · 路由级越权矩阵（2026-12-17 收口）。
 *
 * 原则：按用户存储的数据（日程 / 伙伴画像 / 心情 / 钱包 / 站内信 / Body 动作）
 * 一律以**周界裁决出的本人身份**为归属；载荷里的 sessionId / userId / actorId /
 * taskId / targetActorId 不得让请求者碰到别人的数据。
 *
 * 模拟方式：onRequest hook 直接写 `request.accessIdentity`（即周界 hook 的产物），
 * 不经过 token 校验——身份裁决本身由 request-actor.test.ts / access-auth-perimeter.test.ts 覆盖。
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import Fastify from "fastify";

import { registerScheduleRoutes } from "../src/routes/http/schedule.js";
import { registerCompanionRoutes } from "../src/routes/http/companion.js";
import { registerMoodInferenceRoutes } from "../src/routes/http/mood-inferences.js";
import { registerWalletRoutes } from "../src/routes/http/wallet.js";
import { registerInboxRoutes } from "../src/routes/http/inbox.js";
import { registerBodyRoutes } from "../src/routes/http/body.js";
import { registerMultiAgentMonitorRoutes } from "../src/routes/http/multi-agent-monitor.js";
import type { HttpRouteDeps } from "../src/routes/http/types.js";
import {
  resolveOwnedSessionKey,
  sessionKeyBelongsToActor,
} from "../src/http/request-actor.js";
import { ScheduleTaskService } from "../src/services/schedule-task-service.js";
import { CompanionService } from "../src/services/companion-service.js";
import { MoodInferenceService } from "../src/services/mood-inference-service.js";

const ALICE = "alice@example.com";
const BOB = "bob@example.com";
const BOB_DEVICE = "inst_bob_device_0001";

/** 临时日程文件：不碰真实 data 目录 */
function tmpScheduleFile(): string {
  return join(tmpdir(), `nb-isolation-schedule-${randomUUID()}.json`);
}

type Identity = { actorId: string; source: "token" | "guest"; placeholder?: boolean };

/** 构造一个只挂本组路由、身份由测试直接指定的 app（随测试结束关闭）。 */
async function makeApp(t: { after: (fn: () => Promise<void>) => void }, identityHolder: { current: Identity | null }) {
  const app = Fastify();
  app.addHook("onRequest", async (request) => {
    const id = identityHolder.current;
    if (!id) return;
    (request as unknown as { accessIdentity: Identity }).accessIdentity = {
      actorId: id.actorId,
      source: id.source,
      placeholder: id.placeholder ?? false,
    };
  });
  t.after(() => app.close());
  return app;
}

// ─────────────────────── 依赖（真实 service，越权判定在数据访问层） ───────────────────────

/** 真实 ScheduleTaskService（临时持久化文件），不再用桩——测的就是 service 内的归属校验。 */
function makeScheduleDeps() {
  const service = new ScheduleTaskService({ persistPath: tmpScheduleFile() });
  const deps = { scheduleTaskService: service } as unknown as HttpRouteDeps;
  return { deps, service };
}

function makeCompanionDeps() {
  const kvWrites: string[] = [];
  const companionService = new CompanionService();
  const scheduleTaskService = new ScheduleTaskService({ persistPath: tmpScheduleFile() });
  const deps = {
    companionService,
    scheduleTaskService,
    agentMemorySyncService: {
      getSnapshot: (sessionId: string) => ({ revision: 0, entries: {}, sessionId }),
      applyPatch: async (sessionId: string) => {
        kvWrites.push(sessionId);
        return { ok: true, revision: 1 };
      },
    },
    userPersonalizationService: {
      getUnderstandingSnapshot: () => null,
      observeContactOutcome: () => undefined,
    },
  } as unknown as HttpRouteDeps;
  return { deps, companionService, kvWrites };
}

function makeInboxDeps() {
  const sent: string[] = [];
  const deps = {
    inboxService: {
      send: async (input: { actorId: string }) => {
        sent.push(input.actorId);
        return { message: { messageId: "m1" }, deliveredLive: false };
      },
      list: async (actorId: string) => [{ actorId, title: "msg" }],
      unreadCount: async (actorId: string) => (actorId === ALICE ? 1 : 99),
      markRead: async (actorId: string) => {
        sent.push(`read:${actorId}`);
        return 1;
      },
    },
  };
  return { deps, sent };
}

test("sessionKeyBelongsToActor：只认本人 / 渠道键 / 结构性键，裸的别人 id 一律不属于", () => {
  assert.equal(sessionKeyBelongsToActor(ALICE, ALICE), true);
  assert.equal(sessionKeyBelongsToActor(`${ALICE}@wechat`, ALICE), true);
  assert.equal(sessionKeyBelongsToActor(`side:${ALICE}:abc`, ALICE), true);
  assert.equal(sessionKeyBelongsToActor(`notes:${ALICE}`, ALICE), true);
  assert.equal(sessionKeyBelongsToActor(BOB, ALICE), false);
  assert.equal(sessionKeyBelongsToActor(BOB_DEVICE, ALICE), false, "未登录设备的 inst id 对别人不属于");
  assert.equal(sessionKeyBelongsToActor(`side:${BOB}:abc`, ALICE), false);
  assert.equal(sessionKeyBelongsToActor("", ALICE), false);
});

test("resolveOwnedSessionKey：没带 → 本人；带了别人的 → null", () => {
  assert.equal(resolveOwnedSessionKey(ALICE, undefined), ALICE);
  assert.equal(resolveOwnedSessionKey(ALICE, ""), ALICE);
  assert.equal(resolveOwnedSessionKey(ALICE, `side:${ALICE}:x`), `side:${ALICE}:x`);
  assert.equal(resolveOwnedSessionKey(ALICE, BOB_DEVICE), null);
});

test("schedule：sessionId 指向别人 → 403；任务级操作只能动本人的任务", async (t) => {
  const holder = { current: null as Identity | null };
  const app = await makeApp(t, holder);
  const { deps, service } = makeScheduleDeps();
  registerScheduleRoutes(app, deps);

  // 预置：Alice 与 Bob（未登录设备）各一条任务（直接走 service 平台侧创建）
  const runAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const aliceTask = await service.createTask({
    sessionId: ALICE,
    title: "alice",
    description: "alice task",
    kind: "reminder",
    runAt,
    recurrence: "none",
    timezone: "UTC",
  });
  const bobTask = await service.createTask({
    sessionId: BOB_DEVICE,
    title: "bob",
    description: "bob task",
    kind: "reminder",
    runAt,
    recurrence: "none",
    timezone: "UTC",
  });
  const aliceId = aliceTask.taskId;
  const bobId = bobTask.taskId;

  holder.current = { actorId: ALICE, source: "token" };

  // 列表：自报别人的 sessionId → service 判归属 403
  const stolen = await app.inject({ method: "GET", url: `/schedule/tasks?sessionId=${encodeURIComponent(BOB_DEVICE)}` });
  assert.equal(stolen.statusCode, 403, "Alice 不能用 Bob 设备的 sessionId 列日程");

  // 列表：自己的正常
  const own = await app.inject({ method: "GET", url: `/schedule/tasks?sessionId=${encodeURIComponent(ALICE)}` });
  assert.equal(own.statusCode, 200);
  assert.deepEqual(
    (own.json() as { tasks: Array<{ taskId: string }> }).tasks.map((t) => t.taskId),
    [aliceId],
    "只返回本人任务",
  );

  // 任务级：别人的任务 → 404（不泄露存在性）
  for (const r of [
    await app.inject({ method: "PATCH", url: `/schedule/tasks/${bobId}`, payload: { title: "hijack" } }),
    await app.inject({ method: "DELETE", url: `/schedule/tasks/${bobId}` }),
    await app.inject({ method: "POST", url: `/schedule/tasks/${bobId}/occurrences/skip`, payload: { at: "2026-12-18T00:00:00Z" } }),
    await app.inject({ method: "POST", url: `/schedule/tasks/${bobId}/trigger` }),
    await app.inject({ method: "GET", url: `/schedule/runs?taskId=${bobId}` }),
  ]) {
    assert.equal(r.statusCode, 404);
  }
  assert.ok((await service.getTask(bobId)), "Bob 的任务原封不动");
  assert.equal(service.getTask(bobId)?.title, "bob");

  // 任务级：自己的正常
  const ok = await app.inject({ method: "PATCH", url: `/schedule/tasks/${aliceId}`, payload: { title: "mine" } });
  assert.equal(ok.statusCode, 200);
  assert.equal(service.getTask(aliceId)?.title, "mine");

  // 没有身份（周界未裁决）→ 401
  holder.current = null;
  const anon = await app.inject({ method: "GET", url: `/schedule/tasks?sessionId=${encodeURIComponent(ALICE)}` });
  assert.equal(anon.statusCode, 401);

  // 习惯打卡：Bob 自己建；Alice 用 Bob 的 sessionId 建 → 403；打 Bob 的卡 → 404
  holder.current = { actorId: BOB_DEVICE, source: "guest" };
  const mk = await app.inject({ method: "POST", url: "/api/schedule/habit", payload: { title: "read", sessionId: BOB_DEVICE } });
  assert.equal(mk.statusCode, 201);
  const habitId = (mk.json() as { habit: { id: string } }).habit.id;
  holder.current = { actorId: ALICE, source: "token" };
  const stolenHabit = await app.inject({ method: "POST", url: "/api/schedule/habit", payload: { title: "read", sessionId: BOB_DEVICE } });
  assert.equal(stolenHabit.statusCode, 403, "Alice 不能用 Bob 的 sessionId 建习惯");
  const foreign = await app.inject({ method: "POST", url: `/api/schedule/habit/${habitId}/checkin`, payload: { sessionId: BOB_DEVICE } });
  assert.equal(foreign.statusCode, 404, "Alice 带 Bob 的 sessionId 也打不了 Bob 的卡");
});

test("companion：画像 / 行为信号 / 联系反馈只落在本人键上", async (t) => {
  const holder = { current: { actorId: ALICE, source: "token" } as Identity };
  const app = await makeApp(t, holder);
  const prevFile = process.env.COMPANION_STATE_FILE;
  process.env.COMPANION_STATE_FILE = join(tmpdir(), `nb-isolation-companion-${randomUUID()}.json`);
  t.after(() => {
    if (prevFile === undefined) delete process.env.COMPANION_STATE_FILE;
    else process.env.COMPANION_STATE_FILE = prevFile;
  });
  const { deps, companionService, kvWrites } = makeCompanionDeps();
  registerCompanionRoutes(app, deps);

  const stolenProfile = await app.inject({
    method: "GET",
    url: `/companion/profile?sessionId=${encodeURIComponent(BOB_DEVICE)}`,
  });
  assert.equal(stolenProfile.statusCode, 403);

  const stolenPatch = await app.inject({
    method: "PATCH",
    url: "/companion/profile",
    payload: { sessionId: BOB_DEVICE, preferredTone: "formal" },
  });
  assert.equal(stolenPatch.statusCode, 403);
  assert.equal(companionService.getProfile(BOB_DEVICE).preferredTone, "warm", "Bob 的画像没有被写入（仍是默认）");

  const stolenSignal = await app.inject({
    method: "PATCH",
    url: "/companion/insights",
    payload: { sessionId: BOB_DEVICE, shoppingInterest: 5 },
  });
  assert.equal(stolenSignal.statusCode, 403);
  assert.deepEqual(kvWrites, [], "行为信号 KV 没有落到别人的键上");

  const own = await app.inject({
    method: "PATCH",
    url: "/companion/profile",
    payload: { sessionId: ALICE, preferredTone: "formal" },
  });
  assert.equal(own.statusCode, 200);
  assert.equal(companionService.getProfile(ALICE).preferredTone, "formal");

  const insights = await app.inject({ method: "GET", url: `/companion/insights?sessionId=${encodeURIComponent(ALICE)}` });
  assert.equal(insights.statusCode, 200);
});

test("mood-inferences：三条读取都只认本人 sessionId", async (t) => {
  const holder = { current: { actorId: ALICE, source: "token" } as Identity };
  const app = await makeApp(t, holder);
  const moodInferenceService = new MoodInferenceService();
  registerMoodInferenceRoutes(app, { moodInferenceService });

  for (const url of [
    `/api/mood-inferences?sessionId=${encodeURIComponent(BOB_DEVICE)}`,
    `/api/mood-inferences/daily?sessionId=${encodeURIComponent(BOB_DEVICE)}`,
    `/api/mood-inferences/today?sessionId=${encodeURIComponent(BOB_DEVICE)}`,
  ]) {
    const r = await app.inject({ method: "GET", url });
    assert.equal(r.statusCode, 403, url);
    assert.equal((r.json() as { code?: string }).code, "SESSION_FORBIDDEN");
  }

  const ok = await app.inject({ method: "GET", url: `/api/mood-inferences?sessionId=${encodeURIComponent(ALICE)}` });
  assert.equal(ok.statusCode, 200);
  assert.deepEqual((ok.json() as { ok: boolean; inferences: unknown[] }).inferences, []);
});

test("wallet：账本挂在本人身份上，不再落 default-session 共享桶", async (t) => {
  const holder = { current: { actorId: ALICE, source: "token" } as Identity };
  const app = await makeApp(t, holder);
  const bootstrapped: string[] = [];
  registerWalletRoutes(app, {
    realFundsWallet: {
      bootstrap: (s: string) => (bootstrapped.push(s), { sessionId: s, balance: 0 }),
    },
  } as unknown as HttpRouteDeps);

  // 不带 body、body 带别人的 sessionId，都只能拿到本人的账本
  const r1 = await app.inject({ method: "POST", url: "/wallet/bootstrap" });
  assert.equal(r1.statusCode, 200);
  const r2 = await app.inject({ method: "POST", url: "/wallet/bootstrap", payload: { sessionId: BOB_DEVICE } });
  assert.equal(r2.statusCode, 200);
  assert.deepEqual(bootstrapped, [ALICE, ALICE]);
  assert.equal(bootstrapped.includes("default-session"), false);
});

test("inbox：普通用户不能群发；读取/已读只作用于本人", async (t) => {
  const holder = { current: { actorId: ALICE, source: "token" } as Identity };
  const app = await makeApp(t, holder);
  const { deps, sent } = makeInboxDeps();
  registerInboxRoutes(app, deps);

  const send = await app.inject({
    method: "POST",
    url: "/api/inbox/send",
    payload: { userIds: [BOB], title: "x", body: "y", fromActorId: "system" },
    headers: { "x-requested-with": "test" },
  });
  assert.ok(send.statusCode === 401 || send.statusCode === 503, `普通用户群发必须被拒，实际 ${send.statusCode}`);
  assert.deepEqual(sent, [], "没有任何消息被投递");

  // 自报别人的 userId 读收件箱 → 只读到本人的
  const list = await app.inject({ method: "GET", url: `/api/inbox/messages?userId=${encodeURIComponent(BOB)}` });
  assert.equal(list.statusCode, 200);
  const body = list.json() as { unreadCount: number; messages: Array<{ actorId: string }> };
  assert.equal(body.unreadCount, 1, "是 Alice 的未读数，不是 Bob 的 99");
  assert.equal(body.messages[0]?.actorId, ALICE);

  const read = await app.inject({ method: "POST", url: "/api/inbox/read", payload: { userId: BOB } });
  assert.equal(read.statusCode, 200);
  assert.deepEqual(sent, [`read:${ALICE}`]);
});

test("body：targetActorId 对普通用户无效，动作归属恒为本人", async (t) => {
  const holder = { current: { actorId: ALICE, source: "token" } as Identity };
  const app = await makeApp(t, holder);
  const acted: Array<string | undefined> = [];
  registerBodyRoutes(app, {
    bodyCenter: {
      act: async (action: { actorId?: string }) => {
        acted.push(action.actorId);
        return { ok: true };
      },
    },
  } as unknown as HttpRouteDeps);

  const r = await app.inject({
    method: "POST",
    url: "/body/act",
    payload: { tool: "x", targetActorId: BOB },
  });
  assert.equal(r.statusCode, 200);
  assert.deepEqual(acted, [ALICE], "不能以 Bob 的身份注入动作");
});

test("async-center：列表只看本人；动作不能动别人的 agent_task", async (t) => {
  const holder = { current: { actorId: ALICE, source: "token" } as Identity };
  const app = await makeApp(t, holder);
  const service = new ScheduleTaskService({ persistPath: tmpScheduleFile() });
  registerMultiAgentMonitorRoutes(app, { runtime: {} as never, scheduleTaskService: service });

  const runAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const mkAgentTask = (sessionId: string, prompt: string) =>
    service.createTask({
      sessionId,
      title: prompt,
      description: prompt,
      kind: "agent_task",
      runAt,
      recurrence: "none",
      timezone: "UTC",
      agentTask: { prompt },
    });
  const aliceTask = await mkAgentTask(ALICE, "alice agent task");
  const bobTask = await mkAgentTask(BOB_DEVICE, "bob agent task");

  // 列表：别人的 sessionId → 403
  const stolen = await app.inject({
    method: "GET",
    url: `/api/agent/async-center?sessionId=${encodeURIComponent(BOB_DEVICE)}`,
  });
  assert.equal(stolen.statusCode, 403);

  // 列表：本人只看到自己的 agent_task
  const own = await app.inject({
    method: "GET",
    url: `/api/agent/async-center?sessionId=${encodeURIComponent(ALICE)}`,
  });
  assert.equal(own.statusCode, 200);
  const items = (
    own.json() as { channels: { scheduledAgentTasks: { items: Array<{ taskId: string }> } } }
  ).channels.scheduledAgentTasks.items;
  assert.deepEqual(items.map((i) => i.taskId), [aliceTask.taskId]);

  // 动作：带别人的 sessionId → 403；带自己的 sessionId 但 targetId 是别人的任务 → 404
  const crossSession = await app.inject({
    method: "POST",
    url: "/api/agent/async-center/actions",
    payload: { sessionId: BOB_DEVICE, channel: "scheduled_agent_task", action: "delete", targetId: bobTask.taskId },
  });
  assert.equal(crossSession.statusCode, 403);
  const crossTask = await app.inject({
    method: "POST",
    url: "/api/agent/async-center/actions",
    payload: { sessionId: ALICE, channel: "scheduled_agent_task", action: "delete", targetId: bobTask.taskId },
  });
  assert.equal(crossTask.statusCode, 404);
  assert.ok(service.getTask(bobTask.taskId), "Bob 的任务没被删");

  // 动作：本人的任务可以暂停
  const ownPause = await app.inject({
    method: "POST",
    url: "/api/agent/async-center/actions",
    payload: { sessionId: ALICE, channel: "scheduled_agent_task", action: "pause", targetId: aliceTask.taskId },
  });
  assert.equal(ownPause.statusCode, 200);
  assert.equal(service.getTask(aliceTask.taskId)?.status, "paused");
});
