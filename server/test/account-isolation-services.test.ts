/**
 * 账号隔离 · 数据访问层（service / 存储层）归属矩阵（2026-12-18 下沉）。
 *
 * 这些用例**不经过 HTTP**，直接调 service 的 `*ForActor` API：
 * 即使将来有 WS、定时任务、内部工具直调 service，也绕不过归属校验。
 *   - 会话键不属于本人 → SessionOwnershipError（403）
 *   - 资源不存在 / 不属于本人 → ResourceNotFoundError（404，不泄露存在性）
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  ResourceNotFoundError,
  SessionOwnershipError,
  requireOwnedSessionKey,
  resolveOwnedSessionKey,
  sessionKeyBelongsToActor,
} from "../src/security/session-ownership.js";
import {
  ResourceNotFoundError as ReexportedNotFound,
  SessionOwnershipError as ReexportedSessionForbidden,
} from "../src/http/request-actor.js";
import { ScheduleTaskService } from "../src/services/schedule-task-service.js";
import { ScheduleHabitLogService } from "../src/services/schedule-habit-log-service.js";
import { CompanionService } from "../src/services/companion-service.js";
import { MoodInferenceService } from "../src/services/mood-inference-service.js";
import { TravelPlanPayloadStore } from "../src/services/travel-plan-payload-store.js";

const ALICE = "alice@example.com";
const BOB = "bob@example.com";
const BOB_DEVICE = "inst_bob_device_0001";

const isSessionForbidden = (e: unknown) => e instanceof SessionOwnershipError && e.status === 403;
const isNotFound = (e: unknown) => e instanceof ResourceNotFoundError && e.status === 404;

function tmpFile(prefix: string): string {
  return join(tmpdir(), `nb-isolation-${prefix}-${randomUUID()}.json`);
}

test("ownership 模块：单一来源（request-actor 重导出同一类）", () => {
  assert.equal(ReexportedNotFound, ResourceNotFoundError);
  assert.equal(ReexportedSessionForbidden, SessionOwnershipError);

  assert.equal(sessionKeyBelongsToActor(ALICE, ALICE), true);
  assert.equal(sessionKeyBelongsToActor(`${ALICE}@wechat`, ALICE), true);
  assert.equal(sessionKeyBelongsToActor(`side:${ALICE}:abc`, ALICE), true);
  assert.equal(sessionKeyBelongsToActor(`master:${ALICE}:d1`, ALICE), true);
  assert.equal(sessionKeyBelongsToActor(`${BOB}@wechat`, ALICE), false);
  assert.equal(sessionKeyBelongsToActor(BOB, ALICE), false);

  assert.equal(resolveOwnedSessionKey(ALICE, undefined), ALICE);
  assert.equal(resolveOwnedSessionKey(ALICE, `notes:${ALICE}`), `notes:${ALICE}`);
  assert.equal(resolveOwnedSessionKey(ALICE, BOB_DEVICE), null);
  assert.throws(() => requireOwnedSessionKey(ALICE, `side:${BOB}:x`), isSessionForbidden);
  assert.equal(requireOwnedSessionKey(ALICE, `${ALICE}@wechat`), `${ALICE}@wechat`);
});

test("ScheduleTaskService.*ForActor：别人的任务一律 404、别人的会话键一律 403", async () => {
  const svc = new ScheduleTaskService({ persistPath: tmpFile("schedule") });
  const runAt = new Date(Date.now() + 60 * 60 * 1000).toISOString();
  const bobTask = await svc.createTask({
    sessionId: BOB_DEVICE,
    title: "bob",
    description: "bob task",
    kind: "reminder",
    runAt,
    recurrence: "none",
    timezone: "UTC",
  });

  // 读：别人的任务拿不到
  assert.equal(svc.getTaskForActor(ALICE, bobTask.taskId), undefined);
  assert.equal(svc.getTaskForActor(BOB_DEVICE, bobTask.taskId)?.taskId, bobTask.taskId);

  // 写：别人的任务全部抛 404，且原任务不被改动
  await assert.rejects(() => svc.updateTaskForActor(ALICE, bobTask.taskId, { title: "hijack" }), isNotFound);
  await assert.rejects(() => svc.deleteTaskForActor(ALICE, bobTask.taskId), isNotFound);
  await assert.rejects(
    () => svc.skipOccurrenceForActor(ALICE, bobTask.taskId, runAt),
    isNotFound,
  );
  await assert.rejects(
    () => svc.rescheduleOccurrenceForActor(ALICE, bobTask.taskId, runAt, runAt),
    isNotFound,
  );
  await assert.rejects(() => svc.clearOccurrenceExceptionsForActor(ALICE, bobTask.taskId), isNotFound);
  await assert.rejects(() => svc.triggerNowForActor(ALICE, bobTask.taskId), isNotFound);
  await assert.rejects(() => svc.completeTaskForActor(ALICE, bobTask.taskId), isNotFound);
  await assert.rejects(() => svc.snoozeTaskForActor(ALICE, bobTask.taskId, 5), isNotFound);
  assert.throws(() => svc.listRunsForActor(ALICE, bobTask.taskId), isNotFound);
  assert.equal(svc.getTask(bobTask.taskId)?.title, "bob", "Bob 的任务原封不动");

  // 不存在的 taskId 与不属于本人同样 404（不泄露存在性）
  await assert.rejects(() => svc.deleteTaskForActor(ALICE, randomUUID()), isNotFound);

  // 会话键：别人的 → 403
  assert.throws(() => svc.listTaskViewsForActor(ALICE, BOB_DEVICE), isSessionForbidden);
  assert.throws(() => svc.listTasksForActor(ALICE, BOB_DEVICE), isSessionForbidden);
  await assert.rejects(
    () =>
      svc.createTaskForActor(ALICE, {
        sessionId: BOB_DEVICE,
        description: "steal",
        kind: "reminder",
        runAt,
        recurrence: "none",
        timezone: "UTC",
      }),
    isSessionForbidden,
  );

  // 本人：不带会话键 → 落到主会话（actorId 本人）；结构化键属于本人可用
  const own = await svc.createTaskForActor(ALICE, {
    description: "alice default",
    kind: "reminder",
    runAt,
    recurrence: "none",
    timezone: "UTC",
  });
  assert.equal(own.sessionId, ALICE);
  const side = await svc.createTaskForActor(ALICE, {
    sessionId: `side:${ALICE}:s1`,
    description: "alice side",
    kind: "reminder",
    runAt,
    recurrence: "none",
    timezone: "UTC",
  });
  assert.equal(side.sessionId, `side:${ALICE}:s1`);
  assert.deepEqual(
    svc.listTasksForActor(ALICE, undefined).map((t) => t.taskId),
    [own.taskId],
  );
  assert.equal((await svc.updateTaskForActor(ALICE, own.taskId, { title: "mine" })).title, "mine");
});

test("ScheduleHabitLogService.*ForActor：习惯按本人隔离", () => {
  const svc = new ScheduleHabitLogService();
  const bobHabit = svc.createForActor(BOB_DEVICE, BOB_DEVICE, { title: "read", frequency: "daily" });
  assert.equal(bobHabit.sessionId, BOB_DEVICE);

  assert.throws(() => svc.createForActor(ALICE, BOB_DEVICE, { title: "x", frequency: "daily" }), isSessionForbidden);
  assert.throws(() => svc.listForActor(ALICE, BOB_DEVICE), isSessionForbidden);
  assert.throws(() => svc.checkinForActor(ALICE, bobHabit.id), isNotFound);
  assert.throws(() => svc.streakForActor(ALICE, bobHabit.id), isNotFound);
  assert.equal(bobHabit.checkins.length, 0, "Alice 没打上 Bob 的卡");

  const checkin = svc.checkinForActor(BOB_DEVICE, bobHabit.id);
  assert.equal(checkin.streak, 1);
  assert.equal(svc.checkinForActor(BOB_DEVICE, bobHabit.id).streak, 1, "同日重复打卡只记一次");
  assert.equal(svc.listForActor(BOB_DEVICE, BOB_DEVICE).length, 1);
  assert.deepEqual(svc.listForActor(ALICE, ALICE), []);
});

test("CompanionService.*ForActor：画像 / 问候 / 价格关注只认本人会话键", async (t) => {
  const prevFile = process.env.COMPANION_STATE_FILE;
  process.env.COMPANION_STATE_FILE = tmpFile("companion");
  t.after(() => {
    if (prevFile === undefined) delete process.env.COMPANION_STATE_FILE;
    else process.env.COMPANION_STATE_FILE = prevFile;
  });
  const svc = new CompanionService();

  assert.throws(() => svc.getProfileForActor(ALICE, BOB_DEVICE), isSessionForbidden);
  await assert.rejects(
    () => svc.upsertProfileForActor(ALICE, BOB_DEVICE, { preferredTone: "formal" }),
    isSessionForbidden,
  );
  assert.throws(() => svc.getGreetingMessageForActor(ALICE, BOB_DEVICE), isSessionForbidden);
  assert.throws(() => svc.listPriceWatchesForActor(ALICE, BOB_DEVICE), isSessionForbidden);
  await assert.rejects(
    () =>
      svc.addPriceWatchForActor(ALICE, BOB_DEVICE, {
        id: randomUUID(),
        item: "x",
        currentPrice: 1,
        targetPrice: 0.5,
        currency: "CNY",
        createdAt: new Date().toISOString(),
      }),
    isSessionForbidden,
  );
  assert.equal(svc.getProfile(BOB_DEVICE).preferredTone, "warm", "Bob 画像未被写入");
  assert.deepEqual(svc.listPriceWatches(BOB_DEVICE), []);

  // 本人：不带键 = 主会话；结构化键属于本人
  const own = await svc.upsertProfileForActor(ALICE, undefined, { preferredTone: "humor" });
  assert.equal(own.sessionId, ALICE);
  const side = await svc.upsertProfileForActor(ALICE, `side:${ALICE}:s1`, { preferredTone: "formal" });
  assert.equal(side.sessionId, `side:${ALICE}:s1`);
  const watch = await svc.addPriceWatchForActor(ALICE, `side:${ALICE}:s1`, {
    id: randomUUID(),
    item: "keyboard",
    currentPrice: 500,
    targetPrice: 300,
    currency: "CNY",
    createdAt: new Date().toISOString(),
  });
  assert.equal(watch.sessionId, `side:${ALICE}:s1`);
  assert.equal(svc.listPriceWatchesForActor(ALICE, `side:${ALICE}:s1`).length, 1);
  assert.deepEqual(svc.listPriceWatchesForActor(ALICE, ALICE), []);
});

test("MoodInferenceService.*ForActor：心情读取不越界", () => {
  const svc = new MoodInferenceService();
  assert.throws(() => svc.listForActor(ALICE, BOB_DEVICE), isSessionForbidden);
  assert.throws(() => svc.dailyAggregatesForActor(ALICE, BOB_DEVICE), isSessionForbidden);
  assert.throws(() => svc.todayMoodForActor(ALICE, BOB_DEVICE), isSessionForbidden);

  assert.deepEqual(svc.listForActor(ALICE, undefined), []);
  assert.deepEqual(svc.dailyAggregatesForActor(ALICE, ALICE), []);
  assert.equal(svc.todayMoodForActor(ALICE, `${ALICE}@wechat`), null);
});

test("TravelPlanPayloadStore：行程载荷只能被归属者取回", () => {
  const store = new TravelPlanPayloadStore();
  const { id, url } = store.putForActor(ALICE, { plan: "gugong", days: 2 });
  assert.equal(url, `/travel-map?id=${id}`);
  assert.deepEqual(store.getForActor(ALICE, id), { plan: "gugong", days: 2 });
  assert.equal(store.getForActor(BOB, id), undefined, "别人拿到 id 也取不到");
  assert.equal(store.getForActor(ALICE, "nonexistent"), undefined);
});