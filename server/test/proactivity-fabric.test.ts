// 主动性架构单测：传感内核 / 状态板+映射规则 / 仲裁 V2 / 模板 / 直达车道。
// 全部零 LLM 断言——LLM 不参与其中任何决策（2026-09-24 架构定稿）。
import assert from "node:assert/strict";
import { test, beforeEach } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { SensorKernel, registerFeeder } from "../src/proactivity/sensors/kernel.js";
import { ScheduleSensor, SCHEDULE_POLL_MS } from "../src/proactivity/sensors/schedule-sensor.js";
import { WorldBoard } from "../src/proactivity/world-board.js";
import { MappingExecutor, type AttentionEvent } from "../src/proactivity/mapping-executor.js";
import { buildBoardRules } from "../src/proactivity/mapping-rules.js";
import { ArbiterV2, interruptCost } from "../src/proactivity/arbiter-v2.js";
import { ProactivityHub } from "../src/proactivity/proactivity-hub.js";
import type { SpeechHub } from "../src/proactivity/speech-express.js";
import { FrequencyGovernor } from "../src/proactivity/frequency-governor.js";
import type { Signal } from "../src/proactivity/sensors/types.js";

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), "fabric-test-"));
}

class MockClock {
  t: number;
  constructor(t = Date.UTC(2026, 8, 14, 8, 0, 0)) {
    this.t = t;
  }
  now(): number {
    return this.t;
  }
  advance(ms: number): void {
    this.t += ms;
  }
  /** 本地时区的今天某时刻 */
  static localAt(h: number, m = 0): number {
    const d = new Date();
    d.setHours(h, m, 0, 0);
    return d.getTime();
  }
}

// ─── L1 传感内核 ───

test("SensorKernel: 指纹去重 + 健康记账 + feeder", () => {
  const kernel = new SensorKernel({ dataPath: tmpDir(), disablePersist: true });
  const emit = registerFeeder(kernel, "test_feeder", "goal");
  const got: Signal[] = [];
  kernel.onSignal((s) => got.push(s));
  const base = { at: 1, fingerprint: "fp1", salience: "low" as const };
  emit({ ...base });
  emit({ ...base }); // 同指纹：去重
  emit({ at: 2, fingerprint: "fp2", salience: "medium" });
  assert.equal(got.length, 2);
  const health = kernel.health();
  assert.equal(health.length, 1);
  assert.equal(health[0].mode, "feeder");
  assert.equal(health[0].emitted, 2);
  assert.equal(health[0].tripped, false);
});

test("SensorKernel: 连续失败熔断 + 半开恢复", async () => {
  const kernel = new SensorKernel({ dataPath: tmpDir(), disablePersist: true });
  let fails = true;
  kernel.register({
    id: "flaky",
    stream: "device",
    pollIntervalMs: 1000,
    collect: () => {
      if (fails) throw new Error("device offline");
      return [];
    },
  });
  await kernel.pollOnce();
  await kernel.pollOnce();
  await kernel.pollOnce();
  const h = kernel.health()[0];
  assert.equal(h.tripped, true);
  assert.equal(h.consecutiveFails, 3);
  fails = false;
  await kernel.pollOnce(); // 冷却期内不重试
  assert.equal(kernel.health()[0].tripped, true);
});

test("ScheduleSensor: 只在当天日程集变化时产出，nextEventMin 可读", () => {
  const clock = new MockClock();
  const task = { title: "牙医复诊", runAt: clock.t + 30 * 60_000, status: "active" };
  const sensor = new ScheduleSensor({
    listTasks: () => [task] as never[],
    nowFn: () => clock.t,
  });
  const first = sensor.collect(0);
  assert.equal(first.length, 1);
  assert.equal(sensor.latest()?.min, 30);
  // 日程状态信号只驱动世界板/临会段，不进情报评审（否则提醒响完会把下一周期
  // 当成新发现再说一遍，见 schedule-sensor 文件头）。
  assert.equal(first[0].payload?.intelSkip, true);
  // 日程没变：不产出
  assert.equal(sensor.collect(0).length, 0);
  // 日程变了：产出
  task.runAt += 3600_000;
  assert.equal(sensor.collect(0).length, 1);
});

test("ScheduleSensor: 定时兜底间隔为 24h 量级，实际唤醒卡到本地零点", () => {
  // 2026-12-10 定稿：日程变更走 setTaskChangeHandler → kernel.wake 立即采集，
  // 定时轮询只兜底唤醒漏掉的场景，间隔必须是 24h 量级而非分钟级。
  const configured = Number(process.env.SCHEDULE_SCAN_INTERVAL_MS);
  const expected = configured > 0 ? configured : 24 * 3600_000;
  assert.equal(SCHEDULE_POLL_MS, expected);
  assert.ok(SCHEDULE_POLL_MS >= 3600_000, "兜底间隔不得短于 1 小时");
  const sensor = new ScheduleSensor({ listTasks: () => [] });
  assert.equal(sensor.pollIntervalMs, expected);

  // 2026-12-11：视野按当天切，跨天必须准点醒来把新的一天纳入。
  // MockClock 默认 08:00 UTC = 16:00 Asia/Shanghai，距本地 24:00 还有 8h。
  const clock = new MockClock();
  const wake = new ScheduleSensor({ listTasks: () => [], nowFn: () => clock.t });
  assert.equal(wake.nextIntervalMs(), Math.min(wake.pollIntervalMs, 8 * 3600_000 + 1000));
});

test("ScheduleSensor: 到点响完后只发无正文清除信号，不再报明天的「1440 分钟」", () => {
  const clock = new MockClock(); // 16:00 Asia/Shanghai
  const swim = { title: "去游泳", runAt: clock.t + 10 * 60_000, status: "active", sessionId: "u@x" };
  const sensor = new ScheduleSensor({ listTasks: () => [swim] as never[], nowFn: () => clock.t });
  const [first] = sensor.collect(0);
  assert.match(first.delta ?? "", /去游泳/);
  assert.equal(sensor.latest("u@x")?.min, 10);

  // 到点响完：调度器把 nextRunAt 推进到明天同一时刻——那属于明天，不进今天视野
  swim.runAt += 24 * 3600_000;
  clock.advance(11 * 60_000);
  const after = sensor.collect(0);
  assert.equal(after.length, 1);
  assert.equal(after[0].delta, undefined, "清除信号不得带任何用户可见正文");
  assert.equal(after[0].payload?.cleared, true);
  assert.equal(after[0].payload?.nextRunAt, null);
  assert.equal(sensor.latest("u@x"), null, "今天已无剩余日程，不得再报明天的 N 分钟");
  // 清除只发一次
  assert.equal(sensor.collect(0).length, 0);
});

test("ScheduleSensor: 冷启动只有明天的日程 → 只发无正文清除信号", () => {
  const clock = new MockClock(); // 16:00 Asia/Shanghai
  const swim = { title: "去游泳", runAt: clock.t + 19 * 3600_000, status: "active", sessionId: "u@x" };
  const sensor = new ScheduleSensor({ listTasks: () => [swim] as never[], nowFn: () => clock.t });
  const out = sensor.collect(0);
  assert.equal(out.length, 1);
  assert.equal(out[0].delta, undefined);
  assert.equal(out[0].payload?.cleared, true);
  assert.equal(sensor.latest("u@x"), null);
});

test("ScheduleSensor: 提前量按人话刻度——小时优先，不出现「854 分钟后」", () => {
  const clock = new MockClock(); // 16:00 Asia/Shanghai
  const task = { title: "牙医复诊", runAt: clock.t + 150 * 60_000, status: "active", sessionId: "u@x" };
  const sensor = new ScheduleSensor({ listTasks: () => [task] as never[], nowFn: () => clock.t });
  const [signal] = sensor.collect(0);
  assert.match(signal.delta ?? "", /2 小时 30 分钟后/);
  assert.doesNotMatch(signal.delta ?? "", /150 分钟/);
});

test("ScheduleSensor: 跨天后重新纳入新的一天，且按建新档而非「日程有变」播报", () => {
  const clock = new MockClock();
  const swim = { title: "去游泳", runAt: clock.t + 10 * 60_000, status: "active", sessionId: "u@x" };
  const sensor = new ScheduleSensor({ listTasks: () => [swim] as never[], nowFn: () => clock.t });
  sensor.collect(0);
  // 到点响完 → 清除
  swim.runAt += 24 * 3600_000;
  clock.advance(11 * 60_000);
  sensor.collect(0);
  // 跨过本地零点：明天的那条成为今天的下一件
  clock.t = Date.parse("2026-09-14T16:00:00Z"); // 次日 00:00 Asia/Shanghai
  const [nextDay] = sensor.collect(0);
  assert.ok(nextDay, "跨天后应重新产出");
  assert.match(nextDay.delta ?? "", /下一个日程/);
  assert.doesNotMatch(nextDay.delta ?? "", /日程有变/);
  assert.equal(nextDay.payload?.dayScope, "today");
});

test("ScheduleSensor: 标题为空/占位词不产出 undefined 信号，回退链生效", () => {
  const clock = new MockClock();
  const base = { runAt: clock.t + 30 * 60_000, status: "active", sessionId: "u@x" };
  const dirty = new ScheduleSensor({
    listTasks: () => [
      { ...base, taskId: "a", title: undefined, shortTitle: undefined, reminderMessage: "undefined", description: "undefined" },
      { ...base, taskId: "b", title: "undefined" },
    ] as never[],
    nowFn: () => clock.t,
  });
  const dirtySignals = dirty.collect(0);
  assert.equal(dirtySignals.length, 0);
  assert.equal(dirty.latest(), null);

  const fallback = new ScheduleSensor({
    listTasks: () => [
      { ...base, taskId: "c", title: "undefined", shortTitle: "牙医复诊" },
    ] as never[],
    nowFn: () => clock.t,
  });
  const [signal] = fallback.collect(0);
  assert.equal(signal?.delta?.includes("undefined"), false);
  assert.match(signal?.delta ?? "", /牙医复诊/);
  assert.equal((signal?.payload as { nextTitle?: string } | undefined)?.nextTitle, "牙医复诊");
});

// ─── L2 状态板 + 映射规则 ───

function makeExecutor(clock: MockClock, ruleId?: string) {
  const board = new WorldBoard({ nowFn: () => clock.t });
  const executor = new MappingExecutor({
    board,
    rules: buildBoardRules().filter((r) => !ruleId || r.id === ruleId),
    defaultActorId: () => "user-1",
    nowFn: () => clock.t,
    tickIntervalMs: 60_000,
  });
  const events: AttentionEvent[] = [];
  executor.onEvent((e) => events.push(e));
  const feed = (stream: Signal["stream"], payload: Record<string, unknown>): void => {
    board.ingestSignal(
      { stream, at: clock.t, fingerprint: `${stream}:${clock.t}:${JSON.stringify(payload)}`, salience: "low", payload },
      "user-1",
    );
  };
  const tick = () => executor.tickActor("user-1", clock.t);
  return { board, executor, events, feed, tick };
}

// （原 morning_brief 简报规则及其模板渲染测试已随早安卡下线删除，2026-12-02）


test("映射规则: 传感信号入板（桥接映射）——meeting/unread/goal 三场景", async () => {
  const clock = new MockClock(MockClock.localAt(14, 0));
  const board = new WorldBoard({ nowFn: () => clock.t });
  const executor = new MappingExecutor({
    board,
    rules: buildBoardRules(),
    defaultActorId: () => "user-1",
    nowFn: () => clock.t,
  });
  const events: AttentionEvent[] = [];
  executor.onEvent((e) => events.push(e));
  // 走与生产相同的信号→板桥接
  const sig = (stream: Signal["stream"], payload: Record<string, unknown>): Signal => ({
    stream,
    at: clock.t,
    fingerprint: `${stream}:${clock.t}:${Math.random()}`,
    salience: "low",
    payload,
  });
  board.ingestSignal(sig("schedule", { nextRunAt: clock.t + 10 * 60_000, nextTitle: "周会" }), "user-1");
  board.ingestSignal(sig("goal", { goalId: "g1", title: "晨间简报", body: "已备好" }), "user-1");
  await executor.tickActor("user-1", clock.t);
  const kinds = events.map((e) => e.kind);
  // 2026-12-12：meeting_soon 已删除，日程信号仍入板但不产规则事件
  assert.ok(!kinds.includes("meeting_soon"), `不应再有临会硬规则事件: ${kinds}`);
  assert.ok(kinds.includes("goal_ready"), `目标就绪: ${kinds}`);
});

test("状态板: 日程 day-clear 信号撤下 nextEvent，ICS 事件不被误删", () => {
  const board = new WorldBoard();
  const at = Date.now();
  const sig = (payload: Record<string, unknown>): Signal => ({
    stream: "schedule",
    at: at + Math.random(),
    fingerprint: `schedule:${Math.random()}`,
    salience: "low",
    payload,
  });
  board.ingestSignal(sig({ nextRunAt: at + 3600_000, nextTitle: "去游泳", dayScope: "today" }), "u@x");
  assert.equal(board.read<{ title: string }>("u@x", "obligations", "nextEvent")?.title, "去游泳");
  // 当天已无剩余：传感器只发清除信号，板上 nextEvent 必须撤下
  board.ingestSignal(sig({ cleared: true, nextRunAt: null, nextTitle: "", dayScope: "today" }), "u@x");
  assert.equal(board.read("u@x", "obligations", "nextEvent"), undefined);

  // ICS 订阅事件占同一键：清除不得误删，等它自然过期
  board.ingestSignal(sig({ startMs: at + 7200_000, summary: "评审会" }), "u@x");
  assert.equal(board.read<{ source?: string }>("u@x", "obligations", "nextEvent")?.source, "ics");
  board.ingestSignal(sig({ cleared: true }), "u@x");
  assert.equal(board.read<{ title: string }>("u@x", "obligations", "nextEvent")?.title, "评审会");
});

// ─── L3 仲裁 ───

test("仲裁: 挂起项 TTL 过期 → onParkExpire 降级投递（不再静默消失）", () => {
  const clock = new MockClock();
  const expired: Array<{ label: string; urgency: string }> = [];
  const arbiter = new ArbiterV2({
    presence: { getPresence: () => "active", listOnline: () => ["user-1"], lastActivityAt: () => clock.t } as never,
    lastConversationAt: () => clock.t - 10_000, // 一直"对话中"→ 永不 pause
    screenFocus: () => "meeting",
    nextEventMin: () => 5,
    receptivity: () => 0.5,
    primaryActorId: () => "user-1",
    nowFn: () => clock.t,
    onParkExpire: (e) => expired.push({ label: e.label, urgency: e.urgency }),
  });
  const r = arbiter.admit({ actorId: "user-1", urgency: "alert", label: "t-exp", deliver: () => {} });
  assert.equal(r.action, "wait_for_pause");
  assert.equal(arbiter.parkedEntries().length, 1, "先挂起");
  // 推进到 TTL 过期之后（环境始终无 pause 跃迁）
  clock.advance(9 * 60 * 60_000);
  arbiter.forceTick();
  assert.equal(arbiter.parkedEntries().length, 0, "过期出队");
  assert.equal(expired.length, 1, "过期回调触发降级投递");
  assert.equal(expired[0].label, "t-exp");
  assert.equal(expired[0].urgency, "alert");
});

test("仲裁: 未注入 onParkExpire 时保持原静默丢弃语义（回退兼容）", () => {
  const clock = new MockClock();
  const arbiter = new ArbiterV2({
    presence: { getPresence: () => "active", listOnline: () => ["user-1"], lastActivityAt: () => clock.t } as never,
    lastConversationAt: () => clock.t - 10_000,
    screenFocus: () => "meeting",
    nextEventMin: () => 5,
    receptivity: () => 0.5,
    primaryActorId: () => "user-1",
    nowFn: () => clock.t,
  });
  arbiter.admit({ actorId: "user-1", urgency: "alert", label: "t-noop", deliver: () => {} });
  clock.advance(9 * 60 * 60_000);
  arbiter.forceTick();
  assert.equal(arbiter.parkedEntries().length, 0, "过期出队（无回调，行为不变）");
});

test("仲裁: 设备离线 → 不 park，直接直通管道（重连补投由管道 arbitrate 承担）", () => {
  // 离线成本恒满分 → 必然 wait_for_pause；原行为 park 8h 后过期重投、
  // 管道还是判 offline → 退避放弃（真实数据 digest_beat 连续 4 次丢弃）。
  // 直通语义：deliver 被立即调用、不进挂起队列，挂起/补投交给管道。
  const clock = new MockClock();
  const delivered: string[] = [];
  const arbiter = new ArbiterV2({
    presence: { getPresence: () => "offline", listOnline: () => [], lastActivityAt: () => null } as never,
    lastConversationAt: () => null,
    screenFocus: () => null,
    nextEventMin: () => null,
    receptivity: () => 0.5,
    primaryActorId: () => "user-1",
    nowFn: () => clock.t,
  });
  const r = arbiter.admit({
    actorId: "user-1",
    urgency: "normal",
    label: "t-offline",
    deliver: () => delivered.push("t-offline"),
  });
  assert.equal(r.action, "wait_for_pause");
  assert.equal(r.reason, "offline_passthrough_pipeline");
  assert.equal(delivered.length, 1, "离线直通：deliver 已被调用（进管道挂起待重连）");
  assert.equal(arbiter.parkedEntries().length, 0, "不进 park 队列");
  // alert 档离线同样直通（must/interrupt 本来就直投，不在此断言范围）
  const r2 = arbiter.admit({
    actorId: "user-1",
    urgency: "alert",
    label: "t-offline-alert",
    deliver: () => delivered.push("t-offline-alert"),
  });
  assert.equal(r2.reason, "offline_passthrough_pipeline");
  assert.equal(delivered.length, 2);
});

test("仲裁: parkCostCeil 可放宽稳定高成本死区（默认 4.5 饿死 → 放宽后放行）", () => {
  // 稳定态成本 5（terminal 3 + 低接受度 2）：>4.5 饿死、≤6 放行，
  // 复现「用户一直在写代码/用终端 → 挂起项饿到 8h TTL」的死区
  const makeArb = (ceil: number) => {
    const clock = new MockClock();
    const delivered: string[] = [];
    let focus = "meeting"; // 挂起时 snapshot 的 prev 基线
    const a = new ArbiterV2({
      presence: { getPresence: () => "active", listOnline: () => ["user-1"], lastActivityAt: () => null } as never,
      lastConversationAt: () => null,
      screenFocus: () => focus,
      nextEventMin: () => null,
      receptivity: () => 0, // 低接受度 → +2，把稳定态成本抬到 5
      primaryActorId: () => "user-1",
      nowFn: () => clock.t,
      parkCostCeil: () => ceil,
    });
    a.admit({ actorId: "user-1", urgency: "normal", label: "t-ceil", deliver: () => delivered.push("x") });
    assert.equal(a.parkedEntries().length, 1, `ceil=${ceil} 先挂起`);
    focus = "terminal"; // 稳定高成本：无 meeting 散场跃迁、不在对话中
    clock.advance(50 * 60_000); // 超过 45min 稳态兜底窗口
    a.forceTick();
    return delivered;
  };
  assert.equal(makeArb(4.5).length, 0, "默认阈值下稳定高成本饿死（复现 26 条 wait_for_pause 静默作废）");
  assert.equal(makeArb(6).length, 1, "放宽阈值后兜底放行积压消息");
});

function baseSnapshot(over: Partial<Parameters<typeof interruptCost>[0]> = {}) {
  return {
    now: new Date(MockClock.localAt(15, 0)),
    presence: "active" as const,
    inConversation: false,
    screenFocus: null,
    nextEventMin: null,
    quietHours: false,
    receptivity: 0.5,
    recentBurst: 0,
    ...over,
  };
}

test("仲裁: 打断成本公式 —— 会议/对话叠加（深夜加权已移除）", () => {
  assert.equal(interruptCost(baseSnapshot()), 1); // receptivity 0.5 → +1
  assert.ok(interruptCost(baseSnapshot({ screenFocus: "meeting" })) >= 5);
  assert.ok(interruptCost(baseSnapshot({ inConversation: true, screenFocus: "coding" })) >= 7);
  assert.equal(interruptCost(baseSnapshot({ presence: "offline" })), 10);
  // 禁音时段已移除：深夜不额外加权，成本与白天同口径
  assert.equal(interruptCost(baseSnapshot({ quietHours: true })), 1);
});

test("仲裁: 低成本直投 / 高成本挂起 / pause 后放行", () => {
  const clock = new MockClock();
  const delivered: string[] = [];
  const arbiter = new ArbiterV2({
    presence: { getPresence: () => "active", listOnline: () => ["user-1"], lastActivityAt: () => null } as never,
    lastConversationAt: () => null,
    screenFocus: () => null,
    nextEventMin: () => null,
    receptivity: () => 0.9,
    primaryActorId: () => "user-1",
    nowFn: () => clock.t,
  });
  // 空闲 + 高接受度 → 立即投递
  let r = arbiter.admit({ actorId: "user-1", urgency: "normal", label: "t1", deliver: () => delivered.push("t1") });
  assert.equal(r.action, "deliver_now");
  // 屏幕会议 + 对话中 → 挂起
  const deps = {
    presence: { getPresence: () => "active", listOnline: () => ["user-1"], lastActivityAt: () => clock.t } as never,
    lastConversationAt: (): number | null => clock.t - 10_000, // 对话中
    screenFocus: (): string => "meeting",
    nextEventMin: (): number | null => 5,
    receptivity: () => 0.5,
    primaryActorId: () => "user-1",
    nowFn: () => clock.t,
  };
  const busy = new ArbiterV2(deps as never);
  r = busy.admit({ actorId: "user-1", urgency: "alert", label: "t2", deliver: () => delivered.push("t2") });
  assert.equal(r.action, "wait_for_pause");
  assert.equal(delivered.length, 1);
  // 用户从会议中走出来（会议散场 + 无临近日程）→ pause 检测放行队首
  deps.screenFocus = () => "idle";
  deps.nextEventMin = () => null;
  clock.advance(31_000);
  busy.forceTick();
  assert.equal(delivered.length, 2);
  assert.equal(busy.parkedEntries().length, 0);
});

// ─── 直达车道（hub → 管道，全程零 LLM）────

test("映射规则状态持久化: 去重指纹跨实例恢复（重启不重发回归）", async () => {
  // 2026-12-12：meeting_soon 已删除，改用 goal_ready 验证 executor 通用去重落盘能力。
  const clock = new MockClock(MockClock.localAt(10, 0));
  const dir = tmpDir();
  const mk = () => {
    const board = new WorldBoard({ dataPath: dir, nowFn: () => clock.t });
    board.ingestSignal(
      { stream: "goal", at: clock.t, fingerprint: "g1", salience: "high", payload: { goalId: "g1", title: "晨间简报", body: "已备好" } },
      "user-1",
    );
    const executor = new MappingExecutor({
      board,
      rules: buildBoardRules().filter((r) => r.id === "goal_ready"),
      defaultActorId: () => "user-1",
      dataPath: dir,
      nowFn: () => clock.t,
    });
    return { board, executor };
  };
  // 实例 1：触发一次 goal_ready，stop 强制落盘
  const first = mk();
  const got1: AttentionEvent[] = [];
  first.executor.onEvent((e) => got1.push(e));
  await first.executor.tickActor("user-1", clock.t);
  assert.equal(got1.length, 1);
  first.executor.stop(); // 强制落盘（去重指纹 + 规则状态）
  // 实例 2：同数据目录恢复 → 同 dedupKey 同日不得重发
  const second = mk();
  const got2: AttentionEvent[] = [];
  second.executor.onEvent((e) => got2.push(e));
  await second.executor.tickActor("user-1", clock.t);
  assert.equal(got2.length, 0, "恢复的去重指纹必须拦住同日同键重发");
  rmSync(dir, { recursive: true, force: true });
});

// ─── 直达车道（hub → SpeechHub light 话术 → 管道）────

test("直达车道: hub.submitIntent → SpeechHub light 话术 → 管道（统一 LLM 话术）", async () => {
  const delivered: Array<{ kind: string; text: string; hasDeliveryId: boolean }> = [];
  const phrased: Array<{ kind: string; title: string; summary: string }> = [];
  const hub = new ProactivityHub({
    publishSignal: () => assert.fail("直达车道开启时 speak 不应再走 LifeSignal 路径"),
    executeTool: async () => ({ ok: true, result: {} }),
    // 测试确定性：禁用静默时段（否则 23-7 点 importance<high 全被频控拦截）
    frequencyGovernor: new FrequencyGovernor({ ignoreEnv: true }),
    // 统一话术层（2026-10-27 模板删除）：stub speechHub 返回 LLM 话术
    speechHub: {
      speak: async (req) => {
        phrased.push({ kind: req.kind, title: req.title ?? "", summary: req.summary ?? "" });
        return "刘浩存有新动态啦，新电影刚开机。";
      },
    } as unknown as SpeechHub,
  });
  hub.setDirectLane((p) => {
    assert.ok(p.directText && p.directText.length > 0, "提案带 LLM 话术");
    // 模拟管道投递（真实 ProactiveDeliveryService 的 payload 契约）
    delivered.push({ kind: p.kind, text: p.directText ?? "", hasDeliveryId: true });
  });
  hub.submitIntent({
    actorId: "user-1",
    kind: "interest_alert",
    importance: "medium",
    title: "你关注的「刘浩存」有新动态",
    summary: "热搜：新电影开机",
    mode: "speak",
    source: "interest_watch",
    templateData: { name: "刘浩存", excerpt: "新电影开机" },
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(delivered.length, 1);
  assert.ok(delivered[0].text.includes("刘浩存"));
  assert.equal(phrased.length, 1);
  assert.ok(phrased[0].title.includes("刘浩存"), "信号素材（title）必须进话术层");
  assert.equal(hub.isDirectLaneEnabled(), true);
});

test("直达车道: 话术层返回空 → 沉默留痕（绝不吐系统态原句）", async () => {
  const hub = new ProactivityHub({
    publishSignal: () => assert.fail("话术为空时应沉默，而不是回退 LifeSignal"),
    executeTool: async () => ({ ok: true, result: {} }),
    frequencyGovernor: new FrequencyGovernor({ ignoreEnv: true }),
    speechHub: { speak: async () => "" } as unknown as SpeechHub,
  });
  let delivered = 0;
  hub.setDirectLane(() => {
    delivered++;
  });
  hub.submitIntent({
    actorId: "user-1",
    kind: "life_reminder",
    importance: "medium",
    title: "[内部通报] 定时任务 08:00 错过",
    summary: "提醒任务错过，待补发确认",
    mode: "speak",
    source: "lifecycle",
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(delivered, 0, "空话术不得投递");
});

test("直达车道关闭时回退 LifeSignal 路径（向后兼容）", async () => {
  process.env.PROACTIVITY_DIRECT_LANE = "0";
  let published = 0;
  const hub = new ProactivityHub({
    publishSignal: () => {
      published += 1;
    },
    executeTool: async () => ({ ok: true, result: {} }),
    frequencyGovernor: new FrequencyGovernor({ ignoreEnv: true }),
  });
  hub.submitIntent({
    actorId: "user-1",
    kind: "interest_share",
    importance: "low",
    title: "t",
    summary: "s",
    mode: "speak",
    source: "profile",
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(published, 1);
  delete process.env.PROACTIVITY_DIRECT_LANE;
});
