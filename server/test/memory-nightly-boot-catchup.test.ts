import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { NightlyMemoryTaskService } from "../src/services/nightly-memory-task-service.js";
import { ShortTermMemoryGatewayService } from "../src/services/short-term-memory-gateway.js";

type Internals = {
  getAllActorIds(): string[];
  loadRunState(): void;
  updateNightMode(): void;
  lastProcessedDayByActor: Map<string, string>;
  isNightMode: boolean;
  runNightTasks(actorIds?: string[]): Promise<void>;
};

function fixture(opts: { night?: boolean } = {}) {
  const svc = new NightlyMemoryTaskService({ enabled: true });
  const internals = svc as unknown as Internals;
  const ran: string[][] = [];
  internals.getAllActorIds = () => ["u-boot"];
  internals.loadRunState = () => {};
  internals.updateNightMode = () => {
    internals.isNightMode = opts.night === true;
  };
  internals.isNightMode = opts.night === true;
  internals.lastProcessedDayByActor = new Map();
  internals.runNightTasks = async (ids?: string[]) => {
    ran.push(ids ?? []);
  };
  return { svc, internals, ran };
}

const tick = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));

test("启动补跑：白天启动且当日未处理 → 安排并执行一次", async () => {
  process.env.NIGHT_MEMORY_BOOT_CATCHUP_DELAY_MS = "0";
  const { svc, ran } = fixture();
  try {
    assert.equal(svc.scheduleBootCatchUp("test"), true, "有 due actor 应安排补跑");
    await tick();
    assert.equal(ran.length, 1, "补跑应执行一次");
  } finally {
    svc.stopScheduler();
    delete process.env.NIGHT_MEMORY_BOOT_CATCHUP_DELAY_MS;
  }
});

test("启动补跑：夜间模式不抢跑（由入夜/sleeping 分支接管）", async () => {
  process.env.NIGHT_MEMORY_BOOT_CATCHUP_DELAY_MS = "0";
  const { svc, ran } = fixture({ night: true });
  try {
    assert.equal(svc.scheduleBootCatchUp("test"), false);
    await tick();
    assert.equal(ran.length, 0);
  } finally {
    svc.stopScheduler();
    delete process.env.NIGHT_MEMORY_BOOT_CATCHUP_DELAY_MS;
  }
});

test("启动补跑：当日已处理过 → 不重复跑", async () => {
  process.env.NIGHT_MEMORY_BOOT_CATCHUP_DELAY_MS = "0";
  const { svc, internals, ran } = fixture();
  try {
    internals.lastProcessedDayByActor.set("u-boot", new Date().toISOString().slice(0, 10));
    // 水位线 key 用服务器本地日期，这里按同一口径写入，避免时区差导致误判。
    const local = new Date();
    const localKey = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, "0")}-${String(local.getDate()).padStart(2, "0")}`;
    internals.lastProcessedDayByActor.set("u-boot", localKey);
    assert.equal(svc.scheduleBootCatchUp("test"), false);
    await tick();
    assert.equal(ran.length, 0, "无 due actor 不应补跑");
  } finally {
    svc.stopScheduler();
    delete process.env.NIGHT_MEMORY_BOOT_CATCHUP_DELAY_MS;
  }
});

test("stopScheduler 取消未执行的启动补跑", async () => {
  process.env.NIGHT_MEMORY_BOOT_CATCHUP_DELAY_MS = "40";
  const { svc, ran } = fixture();
  try {
    assert.equal(svc.scheduleBootCatchUp("test"), true);
    svc.stopScheduler();
    await tick(80);
    assert.equal(ran.length, 0, "停止后不应再执行");
  } finally {
    delete process.env.NIGHT_MEMORY_BOOT_CATCHUP_DELAY_MS;
  }
});

test("夜间任务按 actor 隔离失败：A 失败不影响 B，A 达上限后当日隔离不再重跑", async () => {
  type IsolationInternals = {
    getAllActorIds(): string[];
    loadRunState(): void;
    persistRunState(): void;
    cleanupOldStorage(): Promise<void>;
    runNightTasksForActor(actorId: string): Promise<void>;
    getTodayKey(): string;
    lastProcessedDayByActor: Map<string, string>;
    actorAttempts: Map<string, { day: string; attempts: number; nextRetryAt: number }>;
    runNightTasks(actorIds?: string[]): Promise<void>;
  };
  const svc = new NightlyMemoryTaskService({ enabled: true });
  const internals = svc as unknown as IsolationInternals;
  internals.getAllActorIds = () => ["u-ok", "u-bad"];
  internals.loadRunState = () => {};
  internals.persistRunState = () => {};
  internals.cleanupOldStorage = async () => {};
  internals.lastProcessedDayByActor = new Map();
  internals.actorAttempts = new Map();
  const okRuns: string[] = [];
  let badRuns = 0;
  internals.runNightTasksForActor = async (actorId: string) => {
    if (actorId === "u-bad") {
      badRuns += 1;
      throw new Error("simulated poison actor");
    }
    okRuns.push(actorId);
  };

  await internals.runNightTasks();
  const today = internals.getTodayKey();
  assert.deepEqual(okRuns, ["u-ok"], "健康账号应正常完成，不被失败账号拖累");
  assert.equal(internals.lastProcessedDayByActor.get("u-ok"), today);
  assert.equal(badRuns, 1);
  assert.equal(internals.actorAttempts.get("u-bad")?.attempts, 1);
  assert.ok((internals.actorAttempts.get("u-bad")?.nextRetryAt ?? 0) > Date.now(), "失败后应进入退避冷却");

  // 冷却期内再次触发：两个账号都不会重跑
  await internals.runNightTasks();
  assert.equal(badRuns, 1);
  assert.deepEqual(okRuns, ["u-ok"]);

  // 尝试次数达到上限后，即使冷却时间已过也当日隔离
  internals.actorAttempts.set("u-bad", { day: today, attempts: 3, nextRetryAt: 0 });
  await internals.runNightTasks();
  assert.equal(badRuns, 1, "达到上限的账号当日不得再执行");
});

test("悬空问句收口按 actor 隔离：只关闭目标账号的会话", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nightly-stm-scope-"));
  const gateway = new ShortTermMemoryGatewayService(join(dir, "gateway.json"));
  try {
    gateway.reconcileTaskAfterTurn("actor-A", "下周三我要去北京出差", "好的，要我提前帮你订酒店吗？");
    gateway.reconcileTaskAfterTurn("actor-B", "下周三我要去上海出差", "好的，要我提前帮你订机票吗？");
    assert.match(
      gateway.getTaskState("actor-A").conversationMemory?.pendingQuestion?.text ?? "",
      /订酒店/,
    );
    assert.match(
      gateway.getTaskState("actor-B").conversationMemory?.pendingQuestion?.text ?? "",
      /订机票/,
    );

    const closed = gateway.closePendingQuestions(["actor-A"]);
    assert.equal(closed, 1, "只应关闭目标账号的悬空问句");
    assert.equal(gateway.getTaskState("actor-A").conversationMemory?.pendingQuestion ?? null, null);
    assert.match(
      gateway.getTaskState("actor-B").conversationMemory?.pendingQuestion?.text ?? "",
      /订机票/,
      "其他账号的待追问状态不得被清掉",
    );
    await gateway.flush();
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
});
