// 内容源动态接入层单测（2026-12-01，Muse 对齐件）：
// ① bridgeSensorKernelToIntel：流白名单/显著度/空 delta/无归属过滤 + 每流每小时上限
// ② ContentSourceRegistry：cadence 调度 / 游标推进 / 失败退避 / 环境开关 / 落盘重载
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  DEFAULT_BRIDGE_STREAMS,
  bridgeSensorKernelToIntel,
  ContentSourceRegistry,
} from "../src/proactivity/intel/content-source-registry.js";
import type { IntelIngestInput } from "../src/proactivity/intel/intel-types.js";
import type { Signal } from "../src/proactivity/sensors/types.js";

// ─── 测试工具 ───

class FakeKernel {
  private listeners = new Set<(s: Signal) => void>();
  onSignal(listener: (s: Signal) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  emit(signal: Signal): void {
    for (const l of this.listeners) l(signal);
  }
}

let seq = 0;
function sig(partial: Partial<Signal> = {}): Signal {
  seq += 1;
  return {
    stream: "finance",
    actorId: "u1",
    at: 1_700_000_000_000,
    fingerprint: `fp-${seq}`,
    salience: "medium",
    delta: "招商银行扣款 128 元（美团外卖）",
    ...partial,
  };
}

// ─── ① 信号桥 ───

test("bridge: 白名单外的流/空 delta/无归属/intelSkip 全部过滤并计数（low 显著度不再预筛）", () => {
  const kernel = new FakeKernel();
  const ingested: IntelIngestInput[] = [];
  const bridge = bridgeSensorKernelToIntel(kernel, { ingest: (i) => ingested.push(i) });

  kernel.emit(sig({ stream: "screen" }));      // 状态流，不在白名单
  kernel.emit(sig({ salience: "low" }));       // 2026-12-05 定调：low 也交给评审模型
  kernel.emit(sig({ delta: "  " }));           // 空描述
  kernel.emit(sig({ actorId: undefined }));    // 无归属
  kernel.emit(sig({ payload: { intelSkip: true } })); // 票务/日程类邮件：进库不进情报
  kernel.emit(sig());                          // 有效信号
  const s = bridge.stats();
  assert.equal(ingested.length, 2);
  assert.equal(s.bridged, 2);
  assert.equal(s.skippedStream, 1);
  assert.equal(s.skippedLowSalience, 0);
  assert.equal(s.skippedNoDelta, 1);
  assert.equal(s.skippedNoActor, 1);
  assert.equal(s.skippedIntelSkip, 1, "intelSkip 不占每小时入板额度");
  assert.ok(DEFAULT_BRIDGE_STREAMS.includes("finance"));
  assert.ok(DEFAULT_BRIDGE_STREAMS.includes("mail"), "2026-12-10 邮件统一收编进桥");
});

test("bridge: 入板形状 source=sensor:<stream>，externalId=签名，eventKey/from/title 透传", () => {
  const kernel = new FakeKernel();
  const ingested: IntelIngestInput[] = [];
  bridgeSensorKernelToIntel(kernel, { ingest: (i) => ingested.push(i) });
  kernel.emit(
    sig({
      stream: "file",
      delta: "下载目录新增合同_final.pdf",
      eventKey: "evt-1",
      payload: { title: "新文件", from: "下载监控" },
    }),
  );
  const input = ingested[0];
  assert.equal(input.actorId, "u1");
  assert.equal(input.source, "sensor:file");
  assert.equal(input.title, "新文件");
  assert.equal(input.text, "下载目录新增合同_final.pdf");
  assert.equal(input.from, "下载监控");
  assert.equal(input.eventKey, "evt-1");
  assert.ok(input.externalId!.startsWith("sig:fp-"));
  // 无 payload.title 时取 delta 前 60 字
  const ingested2: IntelIngestInput[] = [];
  const kernel2 = new FakeKernel();
  bridgeSensorKernelToIntel(kernel2, { ingest: (i) => ingested2.push(i) });
  kernel2.emit(sig({ payload: {} }));
  assert.equal(ingested2[0].title, ingested2[0].text.slice(0, 60));
});

test("bridge: 每流每小时上限默认 20，窗口滚过后恢复", () => {
  const kernel = new FakeKernel();
  const ingested: IntelIngestInput[] = [];
  const handle = bridgeSensorKernelToIntel(kernel, { ingest: (i) => ingested.push(i) });
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < 21; i++) {
    kernel.emit(sig({ at: t0 + i * 1000, delta: `扣款 ${i} 元` }));
  }
  assert.equal(ingested.length, 20, "1h 内只入板 20 条");
  assert.equal(handle.stats().capped, 1);
  // 窗口滚过（>1h 后的新信号）恢复入板
  kernel.emit(sig({ at: t0 + 3601_000, delta: "窗口外扣款" }));
  assert.equal(ingested[20].text, "窗口外扣款");
  assert.equal(handle.stats().capped, 1);
  handle.unsubscribe();
  // 退订后不再入板
  kernel.emit(sig({ at: t0 + 7200_000, delta: "退订后" }));
  assert.equal(ingested.length, 21);
});

test("bridge: ingest 抛错计入 failed，不影响后续信号", () => {
  const kernel = new FakeKernel();
  let n = 0;
  const handle = bridgeSensorKernelToIntel(kernel, {
    ingest: () => {
      n += 1;
      if (n === 1) throw new Error("boom");
    },
  });
  kernel.emit(sig({ delta: "第一条" }));
  kernel.emit(sig({ delta: "第二条" }));
  const s = handle.stats();
  assert.equal(s.failed, 1);
  assert.equal(s.bridged, 1);
});

// ─── ② 轮询注册表 ───

test("registry: cadence 到期才拉取，条目强制回填 actorId/source，游标推进", async () => {
  const dir = mkdtempSync(join(tmpdir(), "csr-"));
  try {
    let now = 1_000_000;
    const ingested: IntelIngestInput[] = [];
    let polls = 0;
    const reg = new ContentSourceRegistry({
      dataPath: dir,
      nowFn: () => now,
      ingest: (i) => ingested.push(i),
      actors: () => ["u1"],
    });
    reg.registerSource({
      id: "rss",
      label: "订阅源",
      cadenceMs: 10 * 60_000,
      fallbackReason: "测试：上游无推送能力",
      poll: () => {
        polls += 1;
        return [{ title: "标题", text: "正文" }];
      },
    });
    // 第一次 tick：到期（lastRunAt=0）→ 拉取
    await reg.tick();
    assert.equal(polls, 1);
    assert.equal(ingested.length, 1);
    assert.equal(ingested[0].actorId, "u1");
    assert.equal(ingested[0].source, "custom:rss");
    // cadence 内再 tick：不拉
    await reg.tick();
    assert.equal(polls, 1);
    // 超过 cadence：再拉
    now += 11 * 60_000;
    await reg.tick();
    assert.equal(polls, 2);
    reg.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registry: poll 失败 → since 不推进（下轮重拉）、lastError 记录、错误视同空轮按退避间隔重试", async () => {
  const dir = mkdtempSync(join(tmpdir(), "csr-err-"));
  try {
    let now = 1_000_000;
    let fail = true;
    const reg = new ContentSourceRegistry({
      dataPath: dir,
      nowFn: () => now,
      ingest: () => {},
      actors: () => ["u1"],
    });
    reg.registerSource({
      id: "rss",
      label: "订阅源",
      cadenceMs: 60_000,
      fallbackReason: "测试：上游无推送能力",
      poll: () => {
        if (fail) throw new Error("network down");
        return [{ title: "t", text: "x" }];
      },
    });
    await reg.tick();
    let status = reg.list()[0];
    assert.equal(status.cursors[0].lastError, "network down");
    // cadence 内不重试
    now += 30_000;
    await reg.tick();
    status = reg.list()[0];
    assert.equal(status.cursors[0].lastRunAt, 1_000_000);
    // 超过退避间隔（错误空轮后 effective=120s）恢复：since 从 0 起重拉成功
    fail = false;
    now += 121_000;
    await reg.tick();
    status = reg.list()[0];
    assert.equal(status.cursors[0].lastError, undefined);
    assert.equal(status.cursors[0].ingested, 1);
    assert.equal(status.cursors[0].since, now);
    reg.stop();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registry: INTEL_SOURCE_<ID>=0 环境开关停用源；游标落盘可重载", async () => {
  const dir = mkdtempSync(join(tmpdir(), "csr-env-"));
  const prevEnv = process.env["INTEL_SOURCE_WEATHER"];
  process.env["INTEL_SOURCE_WEATHER"] = "0";
  try {
    let now = 1_000_000;
    const reg = new ContentSourceRegistry({
      dataPath: dir,
      nowFn: () => now,
      ingest: () => {},
      actors: () => ["u1"],
    });
    reg.registerSource({
      id: "weather",
      label: "天气",
      cadenceMs: 60_000,
      fallbackReason: "测试：上游无推送能力",
      poll: () => [{ title: "t", text: "x" }],
    });
    reg.registerSource({
      id: "rss",
      label: "订阅",
      cadenceMs: 60_000,
      fallbackReason: "测试：上游无推送能力",
      poll: () => [{ title: "t2", text: "x2" }],
    });
    await reg.tick();
    const status = reg.list();
    assert.equal(status.find((s) => s.id === "weather")!.enabled, false);
    assert.equal(status.find((s) => s.id === "rss")!.enabled, true);
    assert.ok(status.find((s) => s.id === "rss")!.cursors[0].ingested >= 1);
    reg.stop();
    // 落盘重载：新实例继承游标（lastRunAt 推进，cadence 内不再拉）
    let polls = 0;
    const reg2 = new ContentSourceRegistry({
      dataPath: dir,
      nowFn: () => now,
      ingest: () => {
        polls += 1;
      },
      actors: () => ["u1"],
    });
    reg2.registerSource({
      id: "rss",
      label: "订阅",
      cadenceMs: 60_000,
      fallbackReason: "测试：上游无推送能力",
      poll: () => [{ title: "t2", text: "x2" }],
    });
    await reg2.tick();
    assert.equal(polls, 0, "游标继承：cadence 内不重拉");
    reg2.stop();
    assert.ok(readFileSync(join(dir, "content-sources.json"), "utf8").includes("rss"));
  } finally {
    if (prevEnv === undefined) delete process.env["INTEL_SOURCE_WEATHER"];
    else process.env["INTEL_SOURCE_WEATHER"] = prevEnv;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── ③ hook 优先守卫 + 事件推送入口（2026-12-19）───

test("registry: hook 优先守卫 —— 纯轮询源无 fallbackReason 且无 probe 时拒绝注册", () => {
  const reg = new ContentSourceRegistry({ ingest: () => {}, actors: () => ["u1"] });
  assert.throws(
    () => reg.registerSource({ id: "bare", label: "裸轮询", cadenceMs: 60_000, poll: () => [] }),
    /fallbackReason|probe/,
  );
  // 有 probe（条件预检）即可合法注册为轮询兜底源
  reg.registerSource({
    id: "conditional",
    label: "条件轮询",
    cadenceMs: 60_000,
    poll: () => [],
    probe: async () => false,
  });
  assert.equal(reg.list()[0].transport, "poll");
});

test("registry: hook 推送入口 notify 即时入板、重置退避、推进游标并计数", async () => {
  const ingested: IntelIngestInput[] = [];
  let now = 1_000_000;
  const reg = new ContentSourceRegistry({ nowFn: () => now, ingest: (i) => ingested.push(i), actors: () => ["u1"] });
  reg.registerSource({ id: "webhook_cal", label: "日历 Webhook", transport: "hook" });
  assert.equal(reg.list()[0].transport, "hook");
  // hook 型源不进轮询巡检
  assert.equal(await reg.tick(), 0);
  // 推送即时入板，不等轮询
  const n = reg.notify("webhook_cal", [
    { actorId: "u1", title: "新日程", text: "明天 10 点开会", externalId: "evt-1" },
  ]);
  assert.equal(n, 1);
  assert.equal(ingested.length, 1);
  assert.equal(ingested[0].source, "custom:webhook_cal");
  const st = reg.list()[0];
  assert.equal(st.pushCount, 1);
  assert.equal(st.pollCount, 0);
  assert.equal(st.cursors[0].lastRunAt, now);
  assert.equal(st.cursors[0].ingested, 1);
  assert.ok(!st.cursors[0].emptyStreak, "事件到达后退避归零");
  // 未注册源 / 缺 actorId 不误入板
  assert.equal(reg.notify("nope", [{ actorId: "u1", title: "x", text: "y" }]), 0);
  assert.equal(reg.notify("webhook_cal", [{ actorId: "", title: "x", text: "y" }]), 0);
});
