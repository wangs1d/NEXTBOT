// 后台信息源「hook/事件驱动为主、轮询只做兜底」守卫测试（2026-12-19）。
// 覆盖：
//  1. AdaptivePoll：空转指数退避、有变化归零、事件唤醒立即执行、stop 后停表；
//  2. InterestWatcher：start 后首轮立即跑；兴趣新增（事件）立即唤醒检查，不等 20min 兜底；
//  3. 静态守卫：proactivity/sensors 下除 kernel.ts 外不得自带 setInterval 轮询；
//     核心信源接入模块（interest-watcher / shopping-compare 降价监控 / intel 注册表）
//     必须保留事件唤醒入口与 AdaptivePoll（防以后改回纯轮询）。
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AdaptivePoll } from "../src/services/adaptive-poll.js";
import { InterestWatcher } from "../src/proactivity/interest-watcher.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("AdaptivePoll：空转指数退避、有变化归零、wake 立即执行、stop 停表", async () => {
  let runs = 0;
  let active = false;
  const poll = new AdaptivePoll({
    name: "unit",
    baseIntervalMs: 60_000,
    capMs: 240_000,
    jitterRatio: 0,
    run: async () => {
      runs += 1;
      return active;
    },
  });
  assert.equal(poll.stats().started, false);
  poll.wake(); // 未启动时 no-op，不意外起定时器
  assert.equal(runs, 0);

  poll.start({ immediate: true });
  await sleep(20);
  assert.equal(runs, 1, "immediate 首轮执行");
  assert.equal(poll.currentIntervalMs(), 120_000, "空转退避 ×2");

  active = true;
  poll.wake();
  await sleep(20);
  assert.equal(runs, 2, "wake 立即再跑一轮");
  assert.equal(poll.currentIntervalMs(), 60_000, "有命中/变化立即归零");
  assert.equal(poll.stats().wakeCount, 1);

  poll.stop();
  const after = runs;
  await sleep(80);
  assert.equal(runs, after, "stop 后不再调度");
});

test("InterestWatcher：事件唤醒 —— addInterest 立即触发检查，不等兜底轮询", async () => {
  const dir = mkdtempSync(join(tmpdir(), "iw-wake-"));
  const prev = process.env.INTEREST_WATCH_TICK_MS;
  process.env.INTEREST_WATCH_TICK_MS = "60000"; // 兜底基础 60s（下限）
  let fetches = 0;
  const watcher = new InterestWatcher({
    persistPath: join(dir, "pool.json"),
    fetchHot: async () => {
      fetches += 1;
      return [{ title: "无关热点", platform: "weibo" }];
    },
  });
  try {
    await watcher.addInterest("u1", "王者荣耀", "game"); // 启动前入库：wake no-op，仅建池
    assert.equal(fetches, 0, "未启动时 wake 不起定时器/不发请求");
    watcher.start();
    await sleep(30);
    assert.equal(fetches, 1, "start 立即跑首轮（池里有兴趣才拉热搜）");
    // 新增兴趣 → 事件唤醒，应不等 60s 兜底立即再检查一轮
    await watcher.addInterest("u1", "刘浩存", "person");
    await sleep(60);
    assert.ok(fetches >= 2, `addInterest 应事件唤醒立即检查（实际 fetchHot 次数=${fetches}）`);
  } finally {
    watcher.stop();
    if (prev === undefined) delete process.env.INTEREST_WATCH_TICK_MS;
    else process.env.INTEREST_WATCH_TICK_MS = prev;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("静态守卫：sensors 目录除 kernel 外不得自带 setInterval 轮询", () => {
  const dir = new URL("../src/proactivity/sensors/", import.meta.url);
  const files = readdirSync(dir).filter((f) => f.endsWith(".ts"));
  assert.ok(files.length > 5);
  for (const f of files) {
    if (f === "kernel.ts") continue; // 内核单一调度器（事件 wake + 自适应兜底）
    const src = readFileSync(new URL(f, dir), "utf8");
    assert.equal(
      /\bsetInterval\s*\(/.test(src),
      false,
      `${f} 不得自带 setInterval：传感器只能由 SensorKernel 调度（feeder 推送或 adaptive 兜底）`,
    );
  }
});

test("静态守卫：核心信源接入模块保留「事件唤醒 + 自适应兜底」实现", () => {
  const interest = readFileSync(new URL("../src/proactivity/interest-watcher.ts", import.meta.url), "utf8");
  assert.ok(interest.includes("new AdaptivePoll("), "InterestWatcher 兜底必须走 AdaptivePoll");
  assert.ok(/wake\s*\(/.test(interest), "InterestWatcher 必须提供事件唤醒入口 wake()");
  assert.ok(!interest.includes("backgroundScheduler.schedule"), "不得退回固定间隔 schedule 轮询");

  const shopping = readFileSync(new URL("../src/services/shopping-compare-service.ts", import.meta.url), "utf8");
  assert.ok(shopping.includes("new AdaptivePoll("), "降价监控兜底必须走 AdaptivePoll");
  assert.ok(shopping.includes("wakePriceWatchCheck"), "降价监控必须提供事件唤醒入口");

  const registry = readFileSync(
    new URL("../src/proactivity/intel/content-source-registry.ts", import.meta.url),
    "utf8",
  );
  assert.ok(/notify\s*\(/.test(registry), "内容源注册表必须提供 hook 推送入口 notify()");
  assert.ok(registry.includes("fallbackReason"), "轮询源必须声明 fallbackReason 守卫");
});