// 订阅续费提醒（2026-12-13，事件驱动）测试。
//
// 链路：订阅台账 → SubscriptionSensor（SensorKernel）→ 续费汇报器 → 统一管道 → 两个按钮。
// 覆盖：
//   1. 提醒窗口：续费日前 3 天内（含当天）才采；第 4 天 / 已过期 / 未确认的不采
//   2. 同一期只提醒一次：记录落盘，重启（新实例）不重复；改了续费日算新一期
//   3. 事件驱动而非轮询：提醒时刻之前不采、下一次采集精确卡到提醒时刻；
//      窗口内没有新事实时下一次也卡在明天，不会每隔几分钟空转
//   4. 同账号多笔到期错开（一次一笔），不同账号互不影响
//   5. 内核集成：注册即采一次；台账写入 → wake → 立即采到；不 wake 时间流逝不采
//   6. 端到端：传感器 → 内核 → 汇报器 → 管道投递，报文带「继续订阅 / 取消自动续费」
//   7. 评审车道：正文由评审模型写，按钮 / 详情由系统原样保留
//   8. 按钮：继续订阅记正反馈；取消自动续费真的回写台账，回执写明还要用户自己去 App 关
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { ActionIntentService } from "../src/proactivity/action-intent-service.js";
import { ActionIntentStore } from "../src/proactivity/action-intent-store.js";
import { BriefingEvaluator } from "../src/proactivity/briefing-evaluator.js";
import { FrequencyGovernor } from "../src/proactivity/frequency-governor.js";
import { OutcomeStore } from "../src/proactivity/outcome-store.js";
import { PresenceService } from "../src/proactivity/presence-service.js";
import { ProactivePipeline } from "../src/proactivity/proactive-pipeline.js";
import { ProactiveDeliveryService } from "../src/proactivity/delivery-service.js";
import { NOTIFY_ACTION, buildNotifyActions } from "../src/proactivity/notification-actions.js";
import { registerNotificationActionExecutors } from "../src/proactivity/notification-action-executors.js";
import type { ProactiveProposal } from "../src/proactivity/pipeline-types.js";
import { SensorKernel } from "../src/proactivity/sensors/kernel.js";
import type { Signal } from "../src/proactivity/sensors/types.js";
import {
  RENEWAL_STAGGER_MS,
  SubscriptionSensor,
  leadLabel,
  pickDueRenewals,
} from "../src/proactivity/sensors/subscription-sensor.js";
import { quietHourWindow } from "../src/proactivity/quiet-hours.js";
import { FinanceDeepService } from "../src/services/finance-deep-service.js";
import { SubscriptionAuditService, type SubscriptionRecord } from "../src/services/subscription-audit-service.js";
import {
  buildSubscriptionRenewalProposal,
  createSubscriptionRenewalReporter,
  renewalDayEnd,
  renewalOfSignal,
  type SubscriptionRenewalInput,
} from "../src/services/subscription-renewal-reporter.js";

/** 基准时刻：2026-12-10（周四）10:00 本地 */
const BASE = new Date(2026, 11, 10, 10, 0, 0).getTime();
const ACTOR = "king@example.com";
const OTHER = "someone-else@example.com";
const SECRET = "test-secret-for-subscription-renewal-0123456789";
const HOUR = 60 * 60_000;
/** 内核采集是异步的：等条件成立后再让出一整个宏任务，确保本轮 poll 真的收尾 */
const settle = () => new Promise<void>((r) => setTimeout(r, 25));

let seq = 0;
function sub(
  over: Pick<SubscriptionRecord, "merchant" | "amount" | "periodDays"> &
    Partial<SubscriptionRecord>,
): SubscriptionRecord {
  return {
    id: `sub-${++seq}`,
    status: "confirmed",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...over,
  };
}

type Ledger = Map<string, SubscriptionRecord[]>;

type SensorOpts = { at?: number; aheadDays?: number; remindHour?: number; staggerMs?: number };

/** 假台账 + 假时钟的传感器夹具；已提醒记录落在临时目录，build() 用来模拟「重启」 */
function makeSensor(t: TestContext, ledger: Ledger, opts: SensorOpts = {}) {
  const dir = mkdtempSync(join(tmpdir(), "sub-renewal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { t: opts.at ?? BASE };
  const port = {
    actorIds: () => [...ledger.keys()],
    listConfirmed: async (actorId: string) =>
      (ledger.get(actorId) ?? []).filter((r) => r.status === "confirmed"),
  };
  const statePath = join(dir, "subscription-renewals.json");
  const build = () =>
    new SubscriptionSensor({
      port,
      statePath,
      nowFn: () => clock.t,
      ...(opts.aheadDays !== undefined ? { aheadDays: opts.aheadDays } : {}),
      ...(opts.remindHour !== undefined ? { remindHour: opts.remindHour } : {}),
      ...(opts.staggerMs !== undefined ? { staggerMs: opts.staggerMs } : {}),
    });
  return { clock, port, build, sensor: build() };
}

/** 等到条件成立（真实台账读文件不在同一轮微任务里） */
async function until(cond: () => boolean, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("until() 超时");
    await new Promise((r) => setTimeout(r, 10));
  }
}

/** 内核的调度 tick（私有）：测试里替代 5s 定时器，驱动「到点才采 / wake 后立即采」 */
function tickKernel(kernel: SensorKernel): void {
  (kernel as unknown as { tick(): void }).tick();
}

/** 临时跑一段会打日志的路径时静音 console.log（失败分支的日志是预期行为） */
async function quiet<T>(run: () => Promise<T>): Promise<T> {
  const original = console.log;
  console.log = () => {};
  try {
    return await run();
  } finally {
    console.log = original;
  }
}

// ─── 1. 提醒窗口 ─────────────────────────────────────────────

test("窗口：续费日前 3 天内（含当天）才采，越近越先；第 4 天 / 已过期 / 未确认的不采", async (t) => {
  const ledger: Ledger = new Map([
    [ACTOR, [
      sub({ merchant: "爱奇艺 黄金VIP", amount: 25, periodDays: 30, nextRenewalDate: "2026-12-13" }), // 3 天后
      sub({ merchant: "百度网盘 超级会员", amount: 30, periodDays: 30, nextRenewalDate: "2026-12-10" }), // 今天
      sub({ merchant: "芒果TV 会员", amount: 99, periodDays: 365, nextRenewalDate: "2026-12-14" }),   // 4 天后
      sub({ merchant: "过期的", amount: 15, periodDays: 30, nextRenewalDate: "2026-12-09" }),         // 已过期
      sub({ merchant: "没写续费日的", amount: 15, periodDays: 30 }),
      sub({ merchant: "已退订的", amount: 15, periodDays: 30, nextRenewalDate: "2026-12-11", status: "cancelled" }),
    ]],
  ]);
  const h = makeSensor(t, ledger, { staggerMs: 0 });
  const signals = await h.sensor.collect();
  assert.deepEqual(
    signals.map((s) => s.payload?.merchant),
    ["百度网盘 超级会员", "爱奇艺 黄金VIP"],
    "今天扣款的排最前；其余都不在窗口内",
  );

  const [today, ahead] = signals;
  assert.equal(today!.stream, "finance", "订阅是财务事实，与账本同一条流");
  assert.equal(today!.actorId, ACTOR);
  assert.equal(today!.salience, "high", "当天扣款 = high");
  assert.equal(ahead!.salience, "medium");
  assert.equal(today!.payload?.intelSkip, true, "自带开口链路，不进情报判断池（防双投）");
  assert.equal(today!.payload?.daysUntil, 0);
  assert.match(today!.delta ?? "", /^百度网盘 超级会员 将于 12月10日（今天）自动续费 ¥30\.00\/月$/);
  assert.match(ahead!.delta ?? "", /12月13日（3 天后）自动续费 ¥25\.00\/月$/);
  assert.equal(ahead!.fingerprint, "sub_renewal:king@example.com:sub-1:2026-12-13", "指纹锚在「哪一期」");
});

test("leadLabel：今天 / 明天 / 后天 / N 天后", () => {
  assert.equal(leadLabel(0), "今天");
  assert.equal(leadLabel(1), "明天");
  assert.equal(leadLabel(2), "后天");
  assert.equal(leadLabel(3), "3 天后");
});

test("pickDueRenewals：aheadDays 可调，窗口右端含端点", () => {
  const now = new Date(BASE);
  const records = [
    sub({ merchant: "a", amount: 1, periodDays: 30, nextRenewalDate: "2026-12-11" }),
    sub({ merchant: "b", amount: 1, periodDays: 30, nextRenewalDate: "2026-12-12" }),
  ];
  assert.deepEqual(pickDueRenewals(records, now, 0), []);
  assert.deepEqual(pickDueRenewals(records, now, 1).map((d) => d.record.merchant), ["a"]);
  assert.deepEqual(pickDueRenewals(records, now, 2).map((d) => d.record.merchant), ["a", "b"]);
});

// ─── 2. 同一期只提醒一次 ─────────────────────────────────────

test("同一期只采一次；记录落盘，重启（新实例）不重复；改了续费日才算新一期", async (t) => {
  const record = sub({ merchant: "腾讯视频 VIP", amount: 25, periodDays: 30, nextRenewalDate: "2026-12-12" });
  const h = makeSensor(t, new Map([[ACTOR, [record]]]));

  assert.equal((await h.sensor.collect()).length, 1, "第一次采到");
  assert.equal((await h.sensor.collect()).length, 0, "同一期不再采");
  assert.equal((await h.build().collect()).length, 0, "重启后读的是落盘记录，不重复提醒");

  // 用户把续费日改到了窗口内的另一天 → 那是新一期，该重新提醒。但这个账号刚刚才提醒过，
  // 新的一期被同账号错开间隔压后（刚提醒完就连发第二条正是要防的）
  record.nextRenewalDate = "2026-12-13";
  assert.equal((await h.sensor.collect()).length, 0, "间隔内先不提");
  h.clock.t += RENEWAL_STAGGER_MS;
  assert.equal((await h.sensor.collect()).length, 1, "间隔到了重新提醒");
});

test("release：提案没交到管道时撤回「已提醒」，下一次采集重新产出", async (t) => {
  const record = sub({ merchant: "腾讯视频 VIP", amount: 25, periodDays: 30, nextRenewalDate: "2026-12-12" });
  const h = makeSensor(t, new Map([[ACTOR, [record]]]));
  await h.sensor.collect();
  h.sensor.release(ACTOR, record.id, record.nextRenewalDate!);
  assert.equal((await h.sensor.collect()).length, 1, "撤回后重新产出");
  assert.equal((await h.build().collect()).length, 0, "重新产出后同样落盘，重启不重复");
});

// ─── 3. 事件驱动而非轮询 ─────────────────────────────────────

test("提醒时刻之前不采，下一次采集精确卡到提醒时刻（不是每隔几分钟轮询）", async (t) => {
  const record = sub({ merchant: "腾讯视频 VIP", amount: 25, periodDays: 30, nextRenewalDate: "2026-12-11" });
  const h = makeSensor(t, new Map([[ACTOR, [record]]]), {
    at: new Date(2026, 11, 10, 10, 0).getTime(),
    remindHour: 20,
  });

  assert.deepEqual(await h.sensor.collect(), [], "还没到 20 点：不采");
  assert.equal(h.sensor.nextIntervalMs(), 10 * HOUR, "下一次 = 今晚 20 点整");

  h.clock.t = new Date(2026, 11, 10, 20, 0).getTime();
  assert.equal((await h.sensor.collect()).length, 1, "到点即采");
  // 采完没有要等的事：下一次仍卡在明天的提醒时刻，而不是在兜底间隔里反复醒来
  assert.equal(h.sensor.nextIntervalMs(), 24 * HOUR, "下一次 = 明晚 20 点");
});

test("静默时段不采（零点跨入窗口的那批等用户醒了再说）", async (t) => {
  const { start, end } = quietHourWindow();
  const record = sub({ merchant: "腾讯视频 VIP", amount: 25, periodDays: 30, nextRenewalDate: "2026-12-11" });
  const h = makeSensor(t, new Map([[ACTOR, [record]]]), { at: new Date(2026, 11, 10, 23, 30).getTime() });
  const signals = await h.sensor.collect();
  if (start === end) {
    // 部署侧把静默时段关成 0 点差：这条部署口径下 23:30 就该直接采
    assert.equal(signals.length, 1);
    return;
  }
  assert.deepEqual(signals, [], "23:30 在静默期：不采");
  // 下一次 = 明天提醒时刻（默认 9 点，晚于静默结束）
  const next = new Date(h.clock.t + h.sensor.nextIntervalMs());
  assert.equal([next.getDate(), next.getHours()].join(" "), "11 9");
});

// ─── 4. 同账号多笔错开 ────────────────────────────────────────

test("同账号多笔到期一次只提醒一笔、到间隔再提下一笔；不同账号互不影响", async (t) => {
  const ledger: Ledger = new Map([
    [ACTOR, [
      sub({ merchant: "今天到期", amount: 20, periodDays: 30, nextRenewalDate: "2026-12-10" }),
      sub({ merchant: "明天到期", amount: 10, periodDays: 30, nextRenewalDate: "2026-12-11" }),
      sub({ merchant: "后天到期", amount: 30, periodDays: 30, nextRenewalDate: "2026-12-12" }),
    ]],
    [OTHER, [sub({ merchant: "别人的订阅", amount: 50, periodDays: 30, nextRenewalDate: "2026-12-12" })]],
  ]);
  const h = makeSensor(t, ledger);
  const first = await h.sensor.collect();
  assert.deepEqual(
    first.map((s) => [s.actorId, s.payload?.merchant]),
    [[ACTOR, "今天到期"], [OTHER, "别人的订阅"]],
    "每个账号各提醒最急的一笔",
  );
  assert.equal(h.sensor.nextIntervalMs(), RENEWAL_STAGGER_MS, "下一次 = 错开间隔到了");

  h.clock.t += RENEWAL_STAGGER_MS / 2;
  assert.deepEqual(await h.sensor.collect(), [], "间隔没到：不采");
  assert.equal(h.sensor.nextIntervalMs(), RENEWAL_STAGGER_MS / 2, "仍卡在间隔结束的时刻");

  h.clock.t += RENEWAL_STAGGER_MS / 2;
  const second = await h.sensor.collect();
  assert.deepEqual(second.map((s) => s.payload?.merchant), ["明天到期"], "间隔到了才提下一笔");
});

test("staggerMs<=0：同账号到期的一起采", async (t) => {
  const ledger: Ledger = new Map([
    [ACTOR, [
      sub({ merchant: "a", amount: 20, periodDays: 30, nextRenewalDate: "2026-12-11" }),
      sub({ merchant: "b", amount: 10, periodDays: 30, nextRenewalDate: "2026-12-12" }),
    ]],
  ]);
  const h = makeSensor(t, ledger, { staggerMs: 0 });
  assert.equal((await h.sensor.collect()).length, 2);
});

test("单个账号的台账读失败不影响其余账号（不让整个传感器熔断）", async (t) => {
  const h = makeSensor(
    t,
    new Map([[OTHER, [sub({ merchant: "别人的订阅", amount: 50, periodDays: 30, nextRenewalDate: "2026-12-11" })]]]),
  );
  const sensor = new SubscriptionSensor({
    port: {
      actorIds: () => [ACTOR, OTHER],
      listConfirmed: (actorId: string) => {
        if (actorId === ACTOR) return Promise.reject(new Error("ledger corrupted"));
        return h.port.listConfirmed(actorId);
      },
    },
    nowFn: () => h.clock.t,
  });
  const signals = await quiet(() => sensor.collect());
  assert.deepEqual(signals.map((s) => s.actorId), [OTHER], "坏账号跳过，好账号照常提醒");
});

// ─── 5. 内核集成：事件驱动 ────────────────────────────────────

test("内核：注册即采一次；不 wake 时时间流逝不采（无轮询）；台账写入 → wake → 立即采到", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sub-renewal-kernel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger: Ledger = new Map([[ACTOR, []]]);
  const clock = { t: BASE };
  let reads = 0;
  const sensor = new SubscriptionSensor({
    port: {
      actorIds: () => [ACTOR],
      listConfirmed: async (actorId) => {
        reads += 1;
        return ledger.get(actorId) ?? [];
      },
    },
    nowFn: () => clock.t,
  });
  const kernel = new SensorKernel({ dataPath: dir, nowFn: () => clock.t, disablePersist: true });
  const signals: Signal[] = [];
  kernel.onSignal((s) => signals.push(s));
  t.after(() => kernel.stop());

  kernel.register(sensor);
  tickKernel(kernel);
  await until(() => reads === 1);
  await settle();
  assert.equal(signals.length, 0, "启动扫了一次：没有到期订阅");

  // 窗口内时间流逝 + 内核 tick：传感器没被采到（下一次卡在明天提醒时刻）
  clock.t += 5 * 60_000;
  tickKernel(kernel);
  await settle();
  assert.equal(reads, 1, "没到下一个时刻、也没有事件 → 不采");

  // 台账写入事件（生产 = SubscriptionAuditService.setChangeHandler → kernel.wake）
  ledger.get(ACTOR)!.push(sub({ merchant: "爱奇艺 黄金VIP", amount: 25, periodDays: 30, nextRenewalDate: "2026-12-11" }));
  clock.t += 60_000;
  kernel.wake(sensor.id);
  tickKernel(kernel);
  await until(() => signals.length === 1);
  assert.equal(reads, 2);
  assert.equal(signals[0]!.payload?.merchant, "爱奇艺 黄金VIP");
  assert.equal(kernel.health().find((s) => s.sensorId === sensor.id)?.emitted, 1, "健康面板计数");
});

// ─── 6. 端到端 ───────────────────────────────────────────────

type Wire = { type: string; payload: Record<string, unknown> & { proactive?: Record<string, unknown> } };

test("E2E：导入一笔明天续费的订阅 → 台账钩子唤醒传感器 → 管道投递，报文带两个按钮", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sub-renewal-e2e-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { t: BASE };
  let reads = 0;

  const finance = new FinanceDeepService(dir);
  await finance.load();
  const audit = new SubscriptionAuditService({ financeDeepService: finance, now: () => new Date(clock.t) });
  const submitted: ProactiveProposal[] = [];
  // 生产同款晚绑定：传感器在管道之前构造，提交闭包到调用时才解引用
  let pipeline: ProactivePipeline | null = null;
  const sensor = new SubscriptionSensor({
    port: {
      actorIds: () => [ACTOR],
      listConfirmed: async (actorId) => {
        reads += 1;
        return audit.listSubscriptions(actorId, ["confirmed"]);
      },
    },
    statePath: join(dir, "proactivity", "sensors", "subscription-renewals.json"),
    nowFn: () => clock.t,
  });
  const kernel = new SensorKernel({ dataPath: join(dir, "proactivity"), nowFn: () => clock.t, disablePersist: true });
  kernel.onSignal(createSubscriptionRenewalReporter({
    now: () => clock.t,
    submit: (p) => {
      submitted.push(p);
      pipeline?.submitProposal(p);
    },
    onDropped: (r) => sensor.release(r.actorId, r.subscriptionId, r.nextRenewalDate),
  }));
  kernel.register(sensor);
  // 装配层同款：台账任何一处写入 → 唤醒传感器
  audit.setChangeHandler(() => kernel.wake(sensor.id));

  const presence = new PresenceService();
  presence.markConnected(ACTOR, clock.t - 60_000);
  const delivered: string[] = [];
  pipeline = new ProactivePipeline({
    dataPath: join(dir, "proactivity"),
    governor: new FrequencyGovernor({ ignoreEnv: true, dailyBudget: 100 }),
    suppression: { isSuppressed: () => ({ suppressed: false, reason: "" }) },
    presence,
    delivery: new ProactiveDeliveryService({
      trySend: (_actorId, json) => {
        delivered.push(json);
        return true;
      },
      // 生产同款：投递时为带按钮的提案签发动作意图（聊天卡与通知栏共用）
      actionIntents: makeIntents(),
    }),
    outcomes: new OutcomeStore(join(dir, "outcomes.json")),
    nowFn: () => clock.t,
    historyLanding: { land: () => "landed" },
  });

  try {
    // 用户导入「爱奇艺 黄金VIP，明天续费」→ 不用等任何轮询，当场提醒
    const record = (await audit.confirmSubscription(ACTOR, {
      merchant: "爱奇艺 黄金VIP",
      amount: 25,
      periodDays: 30,
      nextRenewalDate: "2026-12-11",
    }))!;
    tickKernel(kernel);
    await until(() => delivered.length === 1);

    const p = submitted[0]!;
    assert.equal(p.kind, "action.subscription_renewal");
    assert.equal(p.tier, "must", "扣款前要说到位：不排触点");
    assert.equal(p.importance, "high", "明天扣款 = 弹窗级");
    assert.equal(p.dedupKey, `subscription_renewal:${ACTOR}:${record.id}:2026-12-11`, "去重键锚在「哪一期」");
    assert.equal(p.directText, "爱奇艺 黄金VIP 明天（12月11日）会自动续费 ¥25/月，还要续吗？");

    const wire = JSON.parse(delivered[0]!) as Wire;
    assert.equal(wire.type, "chat.assistant_done", "与对话回复同一套事件契约");
    const proactive = wire.payload.proactive!;
    assert.equal(proactive.kind, "action.subscription_renewal");
    assert.equal(proactive.display, "popup");
    const actions = (proactive.actionIntent as { actions: Array<{ actionId: string; label: string }> }).actions;
    assert.deepEqual(
      actions.map((a) => [a.actionId, a.label]),
      [[NOTIFY_ACTION.subscriptionKeep, "继续订阅"], [NOTIFY_ACTION.subscriptionCancel, "取消自动续费"]],
    );

    // 同一期不再提：再唤醒一次，传感器重新读台账，但没有新提案
    const readsBefore = reads;
    clock.t += HOUR;
    kernel.wake(sensor.id);
    tickKernel(kernel);
    await until(() => reads > readsBefore);
    await settle();
    assert.equal(reads, readsBefore + 1, "唤醒后确实重新采了一次");
    assert.equal(submitted.length, 1, "同一期续费只提醒一次");
  } finally {
    kernel.stop();
    await pipeline.stop();
  }
});

// ─── 7. 评审车道 ─────────────────────────────────────────────

test("评审车道：正文由评审模型写，按钮 / 详情 / 必达层由系统原样保留", async (t) => {
  const raw = buildSubscriptionRenewalProposal(
    { actorId: ACTOR, subscriptionId: "sub-9", merchant: "爱奇艺 黄金VIP", amount: 25, periodDays: 30, nextRenewalDate: "2026-12-11", daysUntil: 1 },
    BASE,
  );
  const submitted: ProactiveProposal[] = [];
  const prompts: string[] = [];
  const ev = new BriefingEvaluator({
    now: () => BASE,
    windowMsOf: () => 0, // 生产同款：合并窗口已拆，攒到即评
    revision: () => "mem-v1",
    context: async () => ({ revision: "mem-v1", memories: [], current: {} }),
    review: async (prompt) => {
      prompts.push(prompt);
      const input = JSON.parse(prompt.split("\n").at(-1)!) as {
        findings: Array<{ id: string }>;
      };
      const id = input.findings[0]!.id;
      return JSON.stringify({
        message: "你的爱奇艺黄金VIP明天会自动续费 ¥25，还续吗？",
        usedFindingIds: [id],
        usedMemoryIds: [],
        dispositions: { [id]: "selected" },
        actionFindingId: id,
      });
    },
    submit: (p) => {
      submitted.push(p);
      return { proposal: p, verdict: "delivered", reasonChain: [] };
    },
  });
  t.after(() => ev.stop());

  ev.intakeProposal(raw);
  await ev.flush();

  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /订阅台账：「爱奇艺 黄金VIP」按月自动续费/, "评审拿到的是事实材料");
  assert.ok(!prompts[0]!.includes("还要续吗"), "触发源的现成文案不进评审（正文只认评审成稿）");

  const p = submitted[0]!;
  assert.equal(p.directText, "你的爱奇艺黄金VIP明天会自动续费 ¥25，还续吗？");
  assert.equal(p.kind, "action.subscription_renewal", "动作归属原提案");
  assert.equal(p.tier, "must");
  assert.equal(p.needsUser, true);
  assert.deepEqual(p.notifyOptions, raw.notifyOptions, "按钮原样保留");
  assert.deepEqual(p.detail, raw.detail, "详情原样保留");
});

// ─── 汇报器 ──────────────────────────────────────────────────

const IQIYI: SubscriptionRenewalInput = {
  actorId: ACTOR, subscriptionId: "sub-1", merchant: "爱奇艺 黄金VIP",
  amount: 25, periodDays: 30, nextRenewalDate: "2026-12-11", daysUntil: 1,
};

test("汇报器：提案锚在「哪一期」；保质期卡在续费日当天结束；明天/今天扣款或单期 ≥¥100 是 high", () => {
  const base: SubscriptionRenewalInput = { ...IQIYI, subscriptionId: "sub-7", merchant: "网易云音乐 黑胶VIP", amount: 15, nextRenewalDate: "2026-12-13", daysUntil: 3 };
  const p = buildSubscriptionRenewalProposal(base, BASE);
  assert.equal(p.dedupKey, `subscription_renewal:${ACTOR}:sub-7:2026-12-13`);
  assert.equal(p.importance, "medium");
  assert.equal(p.title, "网易云音乐 黑胶VIP 3 天后自动续费 ¥15");
  assert.equal(p.directText, "网易云音乐 黑胶VIP 3 天后（12月13日）会自动续费 ¥15/月，还要续吗？");
  assert.equal(
    p.summary,
    "订阅台账：「网易云音乐 黑胶VIP」按月自动续费，每期 ¥15，下次扣款 2026-12-13（3 天后）。到期会自动扣款，扣款前可以取消。",
    "summary 是给评审的事实材料",
  );
  assert.deepEqual(p.detail, { 订阅: "网易云音乐 黑胶VIP", 每期: "¥15/月", 下次扣款: "2026-12-13（3 天后）" });
  assert.equal(p.expiresAt, renewalDayEnd("2026-12-13"));
  const end = new Date(p.expiresAt!);
  assert.equal([end.getDate(), end.getHours(), end.getMinutes()].join(" "), "13 23 59");

  assert.equal(buildSubscriptionRenewalProposal({ ...base, amount: 99.5 }, BASE).importance, "medium", "¥99.5 不到线");
  assert.match(buildSubscriptionRenewalProposal({ ...base, amount: 99.5 }, BASE).directText ?? "", /¥99\.50\/月/, "非整数金额保留两位");
  assert.equal(buildSubscriptionRenewalProposal({ ...base, amount: 100 }, BASE).importance, "high");
  assert.equal(buildSubscriptionRenewalProposal(IQIYI, BASE).importance, "high", "明天扣款");
  assert.equal(renewalDayEnd("not-a-date"), undefined, "坏日期不设保质期");
});

test("汇报器：只认续费信号；字段残缺的不提交；submit 抛错不抛回内核并撤回「已提醒」", async () => {
  const submitted: ProactiveProposal[] = [];
  const dropped: SubscriptionRenewalInput[] = [];
  let fail = false;
  const handle = createSubscriptionRenewalReporter({
    now: () => BASE,
    submit: (p) => {
      if (fail) throw new Error("proactive_batch_not_ready");
      submitted.push(p);
    },
    onDropped: (r) => dropped.push(r),
  });

  assert.equal(handle({ stream: "finance", at: BASE, fingerprint: "f1", salience: "low", delta: "普通账本条目" }), false, "别的财务信号放过");

  const signal: Signal = {
    stream: "finance", actorId: ACTOR, at: BASE, fingerprint: "sub_renewal:x", salience: "high",
    payload: {
      kind: "subscription_renewal", subscriptionId: "sub-1", merchant: "爱奇艺 黄金VIP",
      amount: 25, periodDays: 30, nextRenewalDate: "2026-12-11", daysUntil: 1,
    },
  };
  assert.deepEqual(renewalOfSignal(signal), IQIYI);
  assert.equal(handle(signal), true);
  assert.equal(handle({ ...signal, payload: { ...signal.payload, amount: "abc" } }), false, "金额坏了不提交");
  assert.equal(handle({ ...signal, payload: { ...signal.payload, subscriptionId: "" } }), false, "没有订阅 id 不提交");
  assert.equal(handle({ ...signal, actorId: undefined }), false, "没有归属账号不提交");
  assert.equal(submitted.length, 1);

  fail = true;
  assert.equal(await quiet(() => Promise.resolve(handle({ ...signal, fingerprint: "sub_renewal:y" }))), false, "提交失败不抛");
  assert.deepEqual(dropped, [IQIYI], "通知传感器撤回，下一次采集重新提");
});

// ─── 8. 按钮 ─────────────────────────────────────────────────

const makeIntents = () => new ActionIntentService({ store: new ActionIntentStore(), secret: SECRET });

/** 登记一条带这些动作的意图，返回 actionId → token */
function issue(svc: ActionIntentService, actorId: string, p: ProactiveProposal): Map<string, string> {
  const intent = svc.register({
    actorId,
    kind: p.kind,
    title: p.title,
    body: String(p.directText ?? p.title),
    actions: buildNotifyActions(p),
    deliveryId: "d1",
  });
  return new Map(svc.renderForClient(intent).actions.map((a) => [a.actionId, a.token]));
}

function stubPipeline(outcomes: Array<[string, string]> = []) {
  return {
    recordOutcome: (id: string, o: "accepted" | "dismissed" | "snoozed") => {
      outcomes.push([id, o]);
      return true;
    },
    requeueProposal: () => true,
    resolveConfirmationByKind: () => ({ ok: true, message: "" }),
  };
}

test("按钮映射：带 ref 出两个按钮且都指向这条订阅；缺 ref 的订阅选项被丢弃，回退默认双按钮", () => {
  const raw = buildSubscriptionRenewalProposal(IQIYI, BASE);
  // 汇报器给的选项必须始终带 ref：没有 ref 的订阅选项映射时会被丢掉
  assert.deepEqual(raw.notifyOptions?.map((o) => o.ref), [IQIYI.subscriptionId, IQIYI.subscriptionId]);
  const withRef = buildNotifyActions(raw);
  assert.deepEqual(withRef.map((a) => [a.actionId, a.label]), [
    [NOTIFY_ACTION.subscriptionKeep, "继续订阅"],
    [NOTIFY_ACTION.subscriptionCancel, "取消自动续费"],
  ]);
  assert.ok(withRef.every((a) => a.payload?.ref === IQIYI.subscriptionId), "两个按钮都指向这一条订阅");

  // 缺 ref：两项都被映射丢弃（不放按了没用的按钮），走既有的默认回退
  const noRef = buildNotifyActions({
    ...raw,
    notifyOptions: [
      { action: "subscription_keep", label: "继续订阅" },
      { action: "subscription_cancel", label: "取消自动续费" },
    ],
  });
  assert.deepEqual(noRef.map((a) => a.actionId), [NOTIFY_ACTION.acknowledge, NOTIFY_ACTION.snooze]);
});

test("按钮执行：继续订阅 → 记正反馈、台账不动；取消自动续费 → 台账真的置为已退订", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sub-renewal-actions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const finance = new FinanceDeepService(dir);
  await finance.load();
  const audit = new SubscriptionAuditService({ financeDeepService: finance });
  const keep = (await audit.confirmSubscription(ACTOR, {
    merchant: "爱奇艺 黄金VIP", amount: 25, periodDays: 30, nextRenewalDate: "2026-12-11",
  }))!;
  const cancel = (await audit.confirmSubscription(ACTOR, {
    merchant: "网易云音乐 黑胶VIP", amount: 15, periodDays: 30, nextRenewalDate: "2026-12-12",
  }))!;

  const svc = makeIntents();
  const outcomes: Array<[string, string]> = [];
  registerNotificationActionExecutors(svc, { pipeline: stubPipeline(outcomes), ledger: null, schedule: null, subscriptions: audit });

  // 继续订阅
  const keepTokens = issue(svc, ACTOR, buildSubscriptionRenewalProposal({ ...IQIYI, subscriptionId: keep.id }, BASE));
  const kept = await svc.execute(keepTokens.get(NOTIFY_ACTION.subscriptionKeep)!);
  assert.ok(kept.ok);
  assert.equal(kept.result.message, "好，爱奇艺 黄金VIP 照常续费");
  assert.deepEqual(outcomes, [["d1", "accepted"]], "记一次正反馈");
  assert.equal((await audit.findConfirmed(ACTOR, keep.id))?.id, keep.id, "台账不动");

  // 取消自动续费
  const cancelTokens = issue(
    svc,
    ACTOR,
    buildSubscriptionRenewalProposal(
      { ...IQIYI, subscriptionId: cancel.id, merchant: cancel.merchant, amount: 15, nextRenewalDate: "2026-12-12", daysUntil: 2 },
      BASE,
    ),
  );
  const cancelled = await svc.execute(cancelTokens.get(NOTIFY_ACTION.subscriptionCancel)!);
  assert.ok(cancelled.ok);
  assert.equal(
    cancelled.result.message,
    "「网易云音乐 黑胶VIP」已从订阅清单划掉。自动续费还要你在 App 里关一下：打开 App → 我的 → 会员中心 → 自动续费管理 → 关闭自动续费",
    "回执必须说清楚哪一步还要用户自己做",
  );
  assert.equal(await audit.findConfirmed(ACTOR, cancel.id), null, "台账里不再是已确认");
  const [record] = await audit.listSubscriptions(ACTOR, ["cancelled"]);
  assert.equal(record?.id, cancel.id);
  assert.equal(record?.cancellation?.method, "guide");
  assert.equal(record?.cancellation?.reason, "续费提醒上点了「取消自动续费」");
});

test("按钮执行：装了自动执行器就真的去关，回执如实说「已帮你关掉」", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sub-renewal-actions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const finance = new FinanceDeepService(dir);
  await finance.load();
  const audit = new SubscriptionAuditService({
    financeDeepService: finance,
    executeCancellation: async () => ({ ok: true, detail: "已在官网关闭自动续费" }),
  });
  const record = (await audit.confirmSubscription(ACTOR, {
    merchant: "爱奇艺 黄金VIP", amount: 25, periodDays: 30, nextRenewalDate: "2026-12-11",
  }))!;
  const svc = makeIntents();
  registerNotificationActionExecutors(svc, { pipeline: stubPipeline(), ledger: null, schedule: null, subscriptions: audit });
  const tokens = issue(svc, ACTOR, buildSubscriptionRenewalProposal({ ...IQIYI, subscriptionId: record.id }, BASE));
  const res = await svc.execute(tokens.get(NOTIFY_ACTION.subscriptionCancel)!);
  assert.ok(res.ok);
  assert.equal(res.result.message, "已帮你关掉「爱奇艺 黄金VIP」的自动续费");
});

test("按钮执行：台账未装配 / 别的账号的 id → 如实失败，不假装成功", async (t) => {
  const bare = makeIntents();
  registerNotificationActionExecutors(bare, { pipeline: null, ledger: null, schedule: null });
  const bareTokens = issue(bare, ACTOR, buildSubscriptionRenewalProposal(IQIYI, BASE));
  assert.equal((await bare.execute(bareTokens.get(NOTIFY_ACTION.subscriptionKeep)!)).ok, false, "台账未装配：如实失败");
  assert.equal((await bare.execute(bareTokens.get(NOTIFY_ACTION.subscriptionCancel)!)).ok, false, "台账未装配：如实失败");

  const dir = mkdtempSync(join(tmpdir(), "sub-renewal-actions-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const finance = new FinanceDeepService(dir);
  await finance.load();
  const audit = new SubscriptionAuditService({ financeDeepService: finance });
  const mine = (await audit.confirmSubscription(ACTOR, {
    merchant: "爱奇艺 黄金VIP", amount: 25, periodDays: 30, nextRenewalDate: "2026-12-11",
  }))!;
  const svc = makeIntents();
  registerNotificationActionExecutors(svc, { pipeline: stubPipeline(), ledger: null, schedule: null, subscriptions: audit });
  // 别人的订阅 id：意图归属是另一个账号，在他的台账里查不到这条 → 划不掉 ACTOR 的订阅
  const foreign = issue(
    svc,
    OTHER,
    buildSubscriptionRenewalProposal({ ...IQIYI, actorId: OTHER, subscriptionId: mine.id }, BASE),
  );
  const res = await svc.execute(foreign.get(NOTIFY_ACTION.subscriptionCancel)!);
  assert.equal(res.ok, false);
  assert.ok(await audit.findConfirmed(ACTOR, mine.id), "别人的按钮划不掉这条订阅");
});
