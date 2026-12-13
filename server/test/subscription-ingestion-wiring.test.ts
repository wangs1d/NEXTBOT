// 订阅三条接入链路的**真实接线**验证（2026-12-13）。
//
// 不替身被验证的那一段：财务账本、订阅台账、入账钩子、台账写入钩子、SensorKernel、
// 续费传感器、汇报器都是生产同一份代码，接法与 create-app-services.ts 那一段一致
// （生产装配本身另有 scripts/e2e-subscription-wiring-live.ts 实弹验证）。
//
//   ① 对话添加：真实注册的 finance.confirm_subscription →「每月 N 号扣」由服务端换算
//      → 台账落盘（source=chat）；刚说出口的这一期不重复提醒，下一期起照常
//   ② 扣款驱动：importTransactions（账本唯一写入口）→ 入账钩子 → 台账对账
//      → 回写最近扣款日、续费日推到下一期；幂等、错扣不认、过期顺延（兜底）
//   ③ 截图识别：POST /recognize（真实路由 + 视觉模型替身）→ POST /import
//      （source=screenshot）→ GET 清单；没有视觉模型时如实 503
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import Fastify from "fastify";

import type { ProactiveProposal } from "../src/proactivity/pipeline-types.js";
import { SensorKernel } from "../src/proactivity/sensors/kernel.js";
import { SubscriptionSensor } from "../src/proactivity/sensors/subscription-sensor.js";
import { registerDynamicsRoutes } from "../src/routes/http/dynamics.js";
import { FinanceDeepService, type FinanceTransaction } from "../src/services/finance-deep-service.js";
import {
  SubscriptionAuditService,
  merchantsMatch,
  nextRenewalAfter,
  nextRenewalDateForDay,
  rollForward,
  type SubscriptionRecord,
} from "../src/services/subscription-audit-service.js";
import { createSubscriptionRenewalReporter } from "../src/services/subscription-renewal-reporter.js";
import { ToolRegistry, type ToolContext } from "../src/tools/tool-registry.js";
import { registerFinanceDeepTools } from "../src/tools/capability-modules/finance-deep/index.js";
import { installTestIdentity } from "./support/test-identity.js";

const ACTOR = "king@example.com";
const OTHER = "someone-else@example.com";
/** 本地时间 2026-12-{day} 10:00——提醒时段内、不在静默时段 */
const at = (day: number, hour = 10) => new Date(2026, 11, day, hour).getTime();
/** 2026-12-{day} 09:30 的一笔支出 */
const chargeOn = (day: number, merchant: string, description: string, amount: number): FinanceTransaction => ({
  id: `tx-${day}-${merchant}-${description}`,
  date: new Date(2026, 11, day, 9, 30).toISOString(),
  amount,
  type: "expense",
  merchant,
  description,
});

/** {month} 月 {day} 日 09:30 的一笔支出（month 为 0 起的月份下标；2026 年，或 year=2027） */
const tx = (
  month: number,
  day: number,
  merchant: string,
  description: string,
  amount: number,
  year = 2026,
): FinanceTransaction => ({
  id: `tx-${year}-${month}-${day}-${merchant}`,
  date: new Date(year, month, day, 9, 30).toISOString(),
  amount,
  type: "expense",
  merchant,
  description,
});

async function until(cond: () => boolean, what: string, ms = 3_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`until() 超时：${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

type Rig = ReturnType<typeof makeRig>;

/** 生产装配那一段的确定性复刻：账本 + 台账 + 内核 + 传感器 + 汇报器 + 工具注册 */
function makeRig(t: TestContext, start = at(13)) {
  const dir = mkdtempSync(join(tmpdir(), "sub-wiring-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clock = { t: start };
  const now = () => new Date(clock.t);
  const finance = new FinanceDeepService(dir, now);
  const audit = new SubscriptionAuditService({ financeDeepService: finance, now });
  const proposals: ProactiveProposal[] = [];
  const kernel = new SensorKernel({
    dataPath: join(dir, "proactivity"),
    nowFn: () => clock.t,
    disablePersist: true,
  });
  kernel.onSignal(
    createSubscriptionRenewalReporter({
      now: () => clock.t,
      submit: (p) => {
        proposals.push(p);
      },
    }),
  );
  const sensor = new SubscriptionSensor({
    port: {
      actorIds: () => [ACTOR, OTHER],
      // 采集前先对一次账（兜底）——与装配层同款
      listConfirmed: async (actorId: string) => {
        await audit.syncFromLedger(actorId);
        return audit.listSubscriptions(actorId, ["confirmed"]);
      },
    },
    statePath: join(dir, "proactivity", "sensors", "subscription-renewals.json"),
    nowFn: () => clock.t,
  });
  kernel.register(sensor);
  audit.setChangeHandler(() => {
    kernel.wake(sensor.id);
  });
  finance.setTransactionHandler((actorId) => {
    void audit.syncFromLedger(actorId);
  });
  const registry = new ToolRegistry();
  registerFinanceDeepTools(registry, { financeDeepService: finance, subscriptionAuditService: audit });

  /** 内核的调度 tick（私有）：测试里替代 5s 定时器 */
  const tick = () => (kernel as unknown as { tick(): void }).tick();
  const ctxFor = (actorId: string): ToolContext => ({ sessionId: actorId, userId: actorId });
  const confirm = (input: Record<string, unknown>, actorId = ACTOR) =>
    registry.execute("finance.confirm_subscription", input, ctxFor(actorId));
  const recordOf = async (id: string, actorId = ACTOR) => {
    const all = await audit.listSubscriptions(actorId);
    const hit = all.find((r) => r.id === id);
    assert.ok(hit, `台账里找不到 ${id}`);
    return hit;
  };
  const onDisk = (actorId = ACTOR): SubscriptionRecord[] =>
    JSON.parse(readFileSync(join(dir, actorId, "subscriptions.json"), "utf8"));
  return { dir, clock, now, finance, audit, kernel, proposals, confirm, tick, recordOf, onDisk };
}

/** 起一套已 load 的夹具（多数用例共用） */
async function rig(t: TestContext, start = at(13)): Promise<Rig> {
  const r = makeRig(t, start);
  await r.finance.load();
  return r;
}

// ─── 日期 / 匹配的纯函数 ────────────────────────────────────

test("日期推进：月付按「一个月」加（月末/跨年不漂移），「每月 N 号」含今天、月末取末", () => {
  assert.equal(nextRenewalAfter("2026-01-31", 30), "2026-02-28", "1 月 31 日 → 2 月末");
  assert.equal(nextRenewalAfter("2026-12-31", 30), "2027-01-31", "跨年");
  assert.equal(nextRenewalAfter("2024-02-29", 365), "2025-02-28", "闰日年付 → 次年 2 月末");
  assert.equal(nextRenewalAfter("2026-03-31", 90), "2026-06-30", "季付按三个月");
  assert.equal(nextRenewalAfter("2026-12-13", 7), "2026-12-20", "周付按天");
  assert.equal(nextRenewalAfter("", 30), "", "坏日期");

  const dec13 = new Date(2026, 11, 13, 10);
  assert.equal(nextRenewalDateForDay(16, dec13), "2026-12-16", "本月还没到 → 本月");
  assert.equal(nextRenewalDateForDay(13, dec13), "2026-12-13", "就是今天 → 含今天");
  assert.equal(nextRenewalDateForDay(12, dec13), "2027-01-12", "本月已过 → 下月（跨年）");
  assert.equal(nextRenewalDateForDay(31, new Date(2026, 1, 10)), "2026-02-28", "2 月没有 31 号 → 月末");
  assert.equal(nextRenewalDateForDay(0, dec13), null);
  assert.equal(nextRenewalDateForDay(32, dec13), null);
  assert.equal(nextRenewalDateForDay(2.5, dec13), null);

  assert.equal(rollForward("2026-11-13", 30, dec13), "2026-12-13", "过期一期 → 下一期");
  assert.equal(rollForward("2026-10-13", 30, dec13), "2026-12-13", "过期两期 → 第一个不早于今天");
  assert.equal(rollForward("2026-12-13", 30, dec13), "2026-12-13", "未过期不动");
  assert.equal(rollForward("2026-12-14", 30, dec13), "2026-12-14", "未来不动");
});

test("商户匹配：去掉档位词后同一家认得出，不同家不乱认", () => {
  assert.equal(merchantsMatch("爱奇艺", "爱奇艺 黄金VIP"), true);
  assert.equal(merchantsMatch("B站大会员", "哔哩哔哩"), true, "别名归一");
  assert.equal(merchantsMatch("京东PLUS", "京东"), true);
  assert.equal(merchantsMatch("Netflix", "Netflix International"), true);
  assert.equal(merchantsMatch("爱奇艺", "腾讯视频"), false);
  assert.equal(merchantsMatch("腾讯视频", "腾讯云"), false, "同集团不同业务");
  assert.equal(merchantsMatch("Pro", "Procreate"), false, "只剩档位词 / 标点的不算");
  assert.equal(merchantsMatch("会员", "爱奇艺会员"), false);
});

// ─── ① 对话添加 ────────────────────────────────────────────

test("对话添加：真实注册的工具把「每月 16 号扣」换算成下次扣款日，标 source=chat；刚说的那一期不再提醒", async (t) => {
  const r = await rig(t);
  const res = await r.confirm({ merchant: "爱奇艺", amount: 25, periodDays: 30, renewalDay: 16 });
  assert.equal(res.ok, true, JSON.stringify(res.result));
  const sub = res.result.subscription as SubscriptionRecord;
  assert.equal(sub.source, "chat");
  assert.equal(sub.nextRenewalDate, "2026-12-16", "13 号说「每月 16 号扣」→ 3 天后");
  assert.equal(sub.status, "confirmed");
  assert.match(String(res.result.summary), /下次续费 2026-12-16/);

  // 落盘的是同一份（重启后还在）
  const disk = r.onDisk();
  assert.equal(disk.length, 1);
  assert.equal(disk[0]!.source, "chat");
  assert.equal(disk[0]!.nextRenewalDate, "2026-12-16");

  // 写入钩子唤醒后确实采了，但这一期是用户刚说出口的：不弹「3 天后自动续费，还要续吗」
  r.tick();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(r.proposals.length, 0, "对话里刚登记的当前这一期不重复提醒");
  await r.kernel.pollOnce();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(r.proposals.length, 0, "之后采也不补这一期");
  const state = JSON.parse(readFileSync(join(r.dir, "proactivity", "sensors", "subscription-renewals.json"), "utf8")) as {
    announced: Record<string, number>;
  };
  assert.ok(state.announced[`${ACTOR}|${sub.id}|2026-12-16`] !== undefined, "这一期记成已提醒");
});

test("台账写入钩子 → kernel.wake → 采集 → 带两个按钮的提案（对话里刚说的那一期除外）", async (t) => {
  const r = await rig(t);
  // 走真实路由导入的旧数据（来源不是对话）：续费日两个月前就过了，对账时顺延到 3 天后
  const app = await makeRoutes(r, null, () => ACTOR);
  t.after(() => app.close());
  const imported = await post(app, "/api/dynamics/subscriptions/import", {
    userId: ACTOR,
    source: "csv",
    items: [{ merchant: "百度网盘 超级会员", amount: 30, periodDays: 30, nextRenewalDate: "2026-10-16" }],
  });
  assert.equal(imported.statusCode, 200, imported.body);
  const imp = imported.json() as { records: Array<{ id: string; nextRenewalDate?: string }> };
  const sub = imp.records[0]!;
  assert.equal(sub.nextRenewalDate, "2026-12-16");

  r.tick();
  await until(() => r.proposals.length === 1, "台账写入后的提醒");
  const p = r.proposals[0]!;
  assert.equal(p.kind, "action.subscription_renewal");
  assert.equal(p.actorId, ACTOR);
  assert.match(p.directText ?? "", /百度网盘 超级会员 3 天后（12月16日）/);
  assert.deepEqual(
    p.notifyOptions?.map((o) => o.label),
    ["继续订阅", "取消自动续费"],
  );
  // 按钮回执要用的订阅 id 就是台账里这条
  assert.equal(p.notifyOptions?.[0]?.ref, sub.id);
});

test("对话添加：同一家的不同叫法沿用同一条记录，不重复登记；非法扣款日被拒", async (t) => {
  const r = await rig(t);
  const first = await r.confirm({ merchant: "爱奇艺", amount: 25, periodDays: 30, renewalDay: 20 });
  const sub = first.result.subscription as SubscriptionRecord;
  const again = await r.confirm({ merchant: "爱奇艺 黄金VIP", amount: 25, periodDays: 30 });
  assert.equal(again.ok, true);
  assert.equal((again.result.subscription as SubscriptionRecord).id, sub.id, "同一家 → 同一条");
  assert.equal((await r.audit.listSubscriptions(ACTOR)).length, 1);

  const bad = await r.confirm({ merchant: "芒果TV", amount: 99, periodDays: 365, renewalDay: 32 });
  // 工具约定：校验失败不抛错，以 ok=false 的结果交还给模型
  assert.equal(bad.result.ok, false);
  assert.match(String(bad.result.error), /renewalDay/);
  assert.equal((await r.audit.listSubscriptions(ACTOR)).length, 1, "非法输入没进台账");

  // 账号隔离：另一个账号看不到这个订阅
  assert.equal((await r.audit.listSubscriptions(OTHER)).length, 0);
});

test("对话添加：没说扣款日 → 从账本里这家商户的扣款记录推出最近扣款日和下一期", async (t) => {
  const r = await rig(t);
  // 账本里早有三期扣款（支付宝账单：交易对方是公司全称，品牌在商品说明里）
  await r.finance.importTransactions(ACTOR, [
    tx(9, 3, "北京爱奇艺科技有限公司", "爱奇艺会员-连续包月", 25),
    tx(10, 3, "北京爱奇艺科技有限公司", "爱奇艺会员-连续包月", 25),
    tx(11, 3, "北京爱奇艺科技有限公司", "爱奇艺会员-连续包月", 25),
  ]);
  const res = await r.confirm({ merchant: "爱奇艺", amount: 25, periodDays: 30 });
  const sub = res.result.subscription as SubscriptionRecord;
  assert.equal(sub.lastChargedAt, "2026-12-03");
  assert.equal(sub.nextRenewalDate, "2027-01-03", "最近一期 + 一个月");
});

// ─── ② 扣款驱动 ────────────────────────────────────────────

test("扣款驱动：扣款入账 → 入账钩子 → 台账对账 → 续费日推到下一期并落盘", async (t) => {
  const r = await rig(t);
  const added = await r.confirm({ merchant: "腾讯视频 VIP", amount: 25, periodDays: 30, renewalDay: 20 });
  const sub = added.result.subscription as SubscriptionRecord;
  assert.equal(sub.nextRenewalDate, "2026-12-20");

  // 扣款日当天，这笔自动续费进了账本（微信账单的写法：交易对方是公司全称）
  r.clock.t = at(20);
  await r.finance.importTransactions(ACTOR, [
    chargeOn(20, "深圳市腾讯计算机系统有限公司", "腾讯视频VIP会员-自动续费", 25),
  ]);
  await until(
    () => r.onDisk()[0]?.nextRenewalDate === "2027-01-20",
    "入账钩子把续费日推到下一期",
  );
  const after = await r.recordOf(sub.id);
  assert.equal(after.lastChargedAt, "2026-12-20");
  assert.equal(after.nextRenewalDate, "2027-01-20", "跨年：12 月 20 日 + 一个月");

  // 同一笔反复对账是幂等的；别家同额消费、同家的普通消费都不动它
  const stamped = after.updatedAt;
  r.clock.t = at(21);
  await r.finance.importTransactions(ACTOR, [
    chargeOn(20, "深圳市腾讯计算机系统有限公司", "腾讯视频VIP会员-自动续费", 25),
    chargeOn(21, "美团", "午餐", 25),
    chargeOn(21, "腾讯视频", "单片购买", 25),
  ]);
  await new Promise((resolve) => setTimeout(resolve, 60));
  const same = await r.recordOf(sub.id);
  assert.equal(same.nextRenewalDate, "2027-01-20");
  assert.equal(same.lastChargedAt, "2026-12-20");
  assert.equal(same.updatedAt, stamped, "没有新证据就不改记录");

  // 下一期真的扣了 → 再推一期；涨价的续费（±10% 内）也认
  r.clock.t = new Date(2027, 0, 20, 10).getTime();
  await r.finance.importTransactions(ACTOR, [
    tx(0, 20, "腾讯视频", "腾讯视频VIP会员-自动续费", 26.8, 2027),
  ]);
  await until(() => r.onDisk()[0]?.nextRenewalDate === "2027-02-20", "第二期扣款再推一期");
  const next = await r.recordOf(sub.id);
  assert.equal(next.lastChargedAt, "2027-01-20");
});

test("扣款驱动：重启后新实例接着上一份台账走；别的账号的扣款不会串过来", async (t) => {
  const r = await rig(t);
  const added = await r.confirm({ merchant: "网易云音乐 黑胶VIP", amount: 15, periodDays: 30, nextRenewalDate: "2026-12-18" });
  const sub = added.result.subscription as SubscriptionRecord;

  // 另一个账号有一笔一模一样的扣款：账号隔离，不能推进这个账号的订阅
  r.clock.t = at(18);
  await r.finance.importTransactions(OTHER, [chargeOn(18, "网易云音乐", "黑胶VIP-自动续费", 15)]);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal((await r.recordOf(sub.id)).nextRenewalDate, "2026-12-18");

  await r.finance.importTransactions(ACTOR, [chargeOn(18, "网易云音乐", "黑胶VIP-自动续费", 15)]);
  await until(() => r.onDisk()[0]?.nextRenewalDate === "2027-01-18", "本账号的扣款推进续费日");

  // 「重启」：账本和台账都从盘上重读
  const finance2 = new FinanceDeepService(r.dir);
  await finance2.load();
  const audit2 = new SubscriptionAuditService({ financeDeepService: finance2, now: r.now });
  const reloaded = (await audit2.listSubscriptions(ACTOR))[0]!;
  assert.equal(reloaded.id, sub.id);
  assert.equal(reloaded.nextRenewalDate, "2027-01-18");
  assert.equal(reloaded.lastChargedAt, "2026-12-18");
  assert.equal((await audit2.listSubscriptions(OTHER)).length, 0);
});

test("扣款驱动：记的扣款日不准 / 商户提前扣 → 距上一期已满一个周期就认作新一期", async (t) => {
  const r = await rig(t, at(1));
  // 用户说「每月 10 号扣」，上一期是 11 月 5 日扣的
  const added = await r.confirm({
    merchant: "百度网盘 超级会员",
    amount: 30,
    periodDays: 30,
    nextRenewalDate: "2026-12-10",
    lastChargedAt: "2026-11-05",
  });
  const sub = added.result.subscription as SubscriptionRecord;
  assert.equal(sub.nextRenewalDate, "2026-12-10", "用户给了续费日就以它为准");

  // 12 月 3 日就扣了（比记的早 7 天，距上一期 28 天）：按实际扣款日重排
  r.clock.t = at(4);
  await r.finance.importTransactions(ACTOR, [chargeOn(3, "百度网盘", "超级会员-自动续费", 30)]);
  await until(() => r.onDisk()[0]?.nextRenewalDate === "2027-01-03", "提前扣款：续费日按实际扣款日重排");
  const after = await r.recordOf(sub.id);
  assert.equal(after.lastChargedAt, "2026-12-03");

  // 对照：不知道上一期哪天扣的订阅，续费日之前出现的同额扣款只回写最近扣款日
  const guarded = await r.confirm({ merchant: "京东PLUS", amount: 69, periodDays: 365, nextRenewalDate: "2027-01-20" });
  r.clock.t = at(5);
  await r.finance.importTransactions(ACTOR, [chargeOn(4, "京东", "PLUS 会员相关商品", 69)]);
  await until(() => r.onDisk().find((x) => x.merchant === "京东PLUS")?.lastChargedAt === "2026-12-04", "回写最近扣款日");
  const kept = await r.recordOf((guarded.result.subscription as SubscriptionRecord).id);
  assert.equal(kept.nextRenewalDate, "2027-01-20", "年付不因为续费日之前的一笔同额消费被跳过一整年");
});

test("兜底：续费日已过期、账本里也没有新扣款 → 对账时按周期顺延，提醒不断档", async (t) => {
  const r = await rig(t);
  // 账单导入时留下的三条（真实路由，source=csv）。QQ音乐一个月前就该续费了，但这个
  // 渠道的流水没进账本；订阅仍是已确认状态。
  const app = await makeRoutes(r, null, () => ACTOR);
  t.after(() => app.close());
  const imported = await post(app, "/api/dynamics/subscriptions/import", {
    userId: ACTOR,
    source: "csv",
    items: [
      { merchant: "QQ音乐", amount: 15, periodDays: 30, nextRenewalDate: "2026-11-13", lastChargedAt: "2026-11-13" },
      { merchant: "某周更专栏", amount: 6, periodDays: 7, nextRenewalDate: "2026-12-01" },
      { merchant: "已退订的", amount: 20, periodDays: 30, nextRenewalDate: "2026-11-13" },
    ],
  });
  assert.equal(imported.statusCode, 200, imported.body);
  const ids = new Map(
    ((imported.json() as { records: Array<{ id: string; merchant: string }> }).records).map((x) => [x.merchant, x.id]),
  );
  const idOf = (merchant: string) => {
    const id = ids.get(merchant);
    assert.ok(id, merchant);
    return id;
  };
  await r.audit.updateSubscription(ACTOR, { subscriptionId: idOf("已退订的"), action: "cancel" });
  const doneBefore = (await r.recordOf(idOf("已退订的"))).nextRenewalDate;
  assert.equal(r.proposals.length, 0, "还没采集，不会有提醒");

  // 采集前的对账（启动即采 / 每日到点都走这里）：过期的顺延到今天/未来
  r.tick();
  await until(() => r.proposals.length === 1, "顺延到今天的订阅被提醒");
  const rolled = await r.recordOf(idOf("QQ音乐"));
  assert.equal(rolled.nextRenewalDate, "2026-12-13");
  assert.equal(rolled.lastChargedAt, "2026-11-13", "没有新扣款证据，最近扣款日不动");
  const week = await r.recordOf(idOf("某周更专栏"));
  assert.equal(week.nextRenewalDate, "2026-12-15", "周付顺延两期");
  assert.equal((await r.recordOf(idOf("已退订的"))).nextRenewalDate, doneBefore, "已退订的不动");
  assert.equal(r.proposals[0]!.subject, "QQ音乐");
  assert.match(r.proposals[0]!.directText ?? "", /今天/);

  // 同一账号一次只提醒一笔：第二天那一趟把周更专栏（后天）提出来
  r.clock.t = at(14);
  await r.kernel.pollOnce();
  await until(() => r.proposals.length === 2, "错开后的下一笔");
  assert.equal(r.proposals[1]!.subject, "某周更专栏");

  // 同一期只提醒一次：再采一遍没有新提案
  await r.kernel.pollOnce();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(r.proposals.length, 2, "已提醒过的那一期不重复");
});

test("扣款驱动：提醒按月连续成立——这一期扣了款，下一期进窗口时照样提醒", async (t) => {
  const r = await rig(t);
  // 月付：20 号扣完 → 续费日推到 1 月 20 日（出窗口）
  const monthly = await r.confirm({ merchant: "百度网盘 超级会员", amount: 30, periodDays: 30, renewalDay: 20 });
  const monthId = (monthly.result.subscription as SubscriptionRecord).id;
  assert.equal((await r.recordOf(monthId)).nextRenewalDate, "2026-12-20");
  r.clock.t = at(20);
  await r.finance.importTransactions(ACTOR, [chargeOn(20, "百度网盘", "超级会员-自动续费", 30)]);
  await until(() => r.onDisk().find((x) => x.id === monthId)?.nextRenewalDate === "2027-01-20", "扣款后推到下一期");
  r.tick();
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(r.proposals.length, 0, "续费日已推到下个月，今天不提醒");

  // 下一期进入窗口（1 月 18 日，距 20 号 2 天）：对账无新扣款、续费日也没过期，
  // 传感器按新续费日把它提出来——台账没有这条推进，第二个月的提醒就不会有
  r.clock.t = new Date(2027, 0, 18, 10).getTime();
  await r.kernel.pollOnce();
  await until(() => r.proposals.length === 1, "下一期进入窗口");
  assert.equal(r.proposals[0]!.subject, "百度网盘 超级会员");
  assert.match(r.proposals[0]!.directText ?? "", /后天/);
});

// ─── ③ 截图识别 ────────────────────────────────────────────

/** 视觉模型替身：模拟真实模型「夹带说明文字 + 代码围栏」的输出习惯 */
const FAKE_VISION_OUTPUT = [
  "识别结果如下：",
  "```json",
  JSON.stringify({
    items: [
      { merchant: "爱奇艺 黄金VIP", amount: 25, period: "month", lastChargedAt: "12月3日", autoRenew: true },
      { merchant: "腾讯视频 VIP", amount: 25, period: "month", lastChargedAt: "2026-12-05", nextRenewalDate: "2027-01-05", autoRenew: true },
      { merchant: "芒果TV 会员", amount: 99, period: "year", lastChargedAt: "2026-06-20", autoRenew: true },
      { merchant: "某网盘", autoRenew: true },
      { merchant: "去年已关的会员", amount: 10, period: "month", autoRenew: false },
      { merchant: "周期看不清", amount: 8, period: " fortnightly ", autoRenew: true },
    ],
  }),
  "```",
].join("\n");

async function makeRoutes(rig: Rig, vision: ((...a: string[]) => Promise<string>) | null, currentActor: () => string) {
  const app = Fastify();
  registerDynamicsRoutes(app, {
    billParcelLedger: null,
    sourceStore: null,
    subscriptionAudit: rig.audit,
    subscriptionVisionExtract: vision,
  });
  installTestIdentity(app, currentActor, "token");
  await app.ready();
  return app;
}

const post = (app: InstanceType<typeof Fastify>, url: string, payload: unknown) =>
  app.inject({ method: "POST", url, payload: payload as Record<string, unknown> });

test("截图识别：POST /recognize 归一模型输出 → 确认后 POST /import 入库（source=screenshot）→ GET 清单", async (t) => {
  const r = await rig(t);
  const calls: Array<{ mime: string; prompt: string; b64: string }> = [];
  const vision = async (b64: string, mime: string, prompt: string) => {
    calls.push({ mime, prompt, b64 });
    return FAKE_VISION_OUTPUT;
  };
  const app = await makeRoutes(r, vision, () => ACTOR);
  t.after(() => app.close());

  const recognized = await post(app, "/api/dynamics/subscriptions/recognize", {
    userId: ACTOR,
    base64: "aW1hZ2UtYnl0ZXM=",
    filename: "IMG_20261213.jpg",
  });
  assert.equal(recognized.statusCode, 200, recognized.body);
  const body = recognized.json() as { ok: boolean; count: number; items: Array<Record<string, unknown>> };
  assert.equal(body.ok, true);
  assert.equal(body.count, 6);

  // 视觉模型确实被以真实参数调用：图片类型按扩展名补全、提示词带今天的日期
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.mime, "image/jpeg");
  assert.equal(calls[0]!.b64, "aW1hZ2UtYnl0ZXM=");
  assert.match(calls[0]!.prompt, /今天是 2026-12-13/);

  const byName = new Map(body.items.map((item) => [item.merchant as string, item]));
  const iqiyi = byName.get("爱奇艺 黄金VIP")!;
  assert.equal(iqiyi.amount, 25);
  assert.equal(iqiyi.periodDays, 30);
  assert.equal(iqiyi.lastChargedAt, "2026-12-03", "「12月3日」已扣 → 补全为最近的过去日期");
  assert.equal(iqiyi.autoRenew, true);
  const mango = byName.get("芒果TV 会员")!;
  assert.equal(mango.periodDays, 365);
  assert.equal(mango.lastChargedAt, "2026-06-20");
  assert.equal(mango.nextRenewalDate, undefined, "没给下次扣款日就不编");
  assert.equal(byName.get("腾讯视频 VIP")!.nextRenewalDate, "2027-01-05");
  const noAmount = byName.get("某网盘")!;
  assert.equal(noAmount.amount, undefined, "截图里没写金额：留给用户补，不猜");
  assert.equal(noAmount.periodDays, undefined);
  assert.equal(byName.get("去年已关的会员")!.autoRenew, false);
  assert.equal(byName.get("周期看不清")!.periodDays, undefined, "不认识的周期不硬转");

  // 识别只出清单，不落库
  assert.equal((await r.audit.listSubscriptions(ACTOR)).length, 0);

  // 用户在确认弹层里核对：已关闭的那个不勾，没写金额/周期的补上再导入
  const imported = await post(app, "/api/dynamics/subscriptions/import", {
    userId: ACTOR,
    source: "screenshot",
    items: [
      iqiyi,
      mango,
      { ...noAmount, amount: 18, periodDays: 30 },
      { ...byName.get("去年已关的会员")! },
    ],
  });
  assert.equal(imported.statusCode, 200, imported.body);
  const imp = imported.json() as { imported: number; skipped: number; batchId: string };
  assert.equal(imp.imported, 4);
  assert.equal(imp.skipped, 0);
  assert.match(imp.batchId, /^screenshot-/);

  const list = await app.inject({
    method: "GET",
    url: "/api/dynamics/subscriptions?userId=" + encodeURIComponent(ACTOR),
  });
  const subs = (list.json() as { subscriptions: { count: number; items: Array<Record<string, unknown>> } }).subscriptions;
  assert.equal(subs.count, 4);
  const listed = new Map(subs.items.map((item) => [item.merchant as string, item]));
  for (const item of subs.items) assert.equal(item.source, "screenshot");
  assert.equal(listed.get("爱奇艺 黄金VIP")!.nextRenewalDate, "2027-01-03", "12 月 3 日 + 一个月");
  assert.equal(listed.get("芒果TV 会员")!.nextRenewalDate, "2027-06-20", "年付 + 12 个月");
  // 截图里既没写扣款日也没写下次的：不编日期，等第一笔扣款进账本再排
  assert.equal(listed.get("某网盘")!.nextRenewalDate, null);
});

test("截图识别：没有视觉模型时如实 503；模型失败/看不懂时 422 带原因；账号隔离", async (t) => {
  const r = await rig(t);
  const app = await makeRoutes(r, null, () => ACTOR);
  t.after(() => app.close());
  const noVision = await post(app, "/api/dynamics/subscriptions/recognize", { base64: "aGk=" });
  assert.equal(noVision.statusCode, 503);
  assert.equal((noVision.json() as { code?: string }).code, "vision_model_unavailable");

  const app2 = await makeRoutes(r, async () => {
    throw new Error("视觉模型返回 502：upstream");
  }, () => ACTOR);
  t.after(() => app2.close());
  const failed = await post(app2, "/api/dynamics/subscriptions/recognize", { base64: "aGk=" });
  assert.equal(failed.statusCode, 422);
  assert.match(String((failed.json() as { error: string }).error), /视觉模型返回 502/);

  const app3 = await makeRoutes(r, async () => "这张图是一只猫。", () => ACTOR);
  t.after(() => app3.close());
  // 有视觉模型但没传图：请求本身不合法，不会去调模型
  const missing = await post(app3, "/api/dynamics/subscriptions/recognize", {});
  assert.equal(missing.statusCode, 400);
  const garbage = await post(app3, "/api/dynamics/subscriptions/recognize", { base64: "aGk=" });
  assert.equal(garbage.statusCode, 422);
  assert.match(String((garbage.json() as { error: string }).error), /没看懂/);

  // 账号隔离：另一个账号的清单不受影响
  const appOther = await makeRoutes(r, null, () => OTHER);
  t.after(() => appOther.close());
  const otherList = await appOther.inject({
    method: "GET",
    url: "/api/dynamics/subscriptions?userId=" + encodeURIComponent(OTHER),
  });
  assert.equal((otherList.json() as { subscriptions: { count: number } }).subscriptions.count, 0);
});
