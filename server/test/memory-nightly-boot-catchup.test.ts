import assert from "node:assert/strict";
import test from "node:test";

import { NightlyMemoryTaskService } from "../src/services/nightly-memory-task-service.js";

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
