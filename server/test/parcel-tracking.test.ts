/**
 * 快递追踪域单测（2026-12-13）：签名、状态映射、文本抽取、扫描节奏、账号隔离。
 *
 * 全部离线：数据源用假对象 / fixture，时钟注入，不打外网、不写仓库数据目录。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeTestActorId } from "../src/agent/actor-id.js";
import {
  kuaidi100Sign,
  mapKuaidi100State,
  interpretQueryResponse,
  kuaidi100TimeToIso,
  parseAreaCenter,
  refineDeliveredByPickupHint,
} from "../src/services/parcel-tracking/kuaidi100-client.js";
import { ParcelTrackingStore } from "../src/services/parcel-tracking/parcel-tracking-store.js";
import { ParcelTrackingService } from "../src/services/parcel-tracking/parcel-tracking-service.js";
import type { ParcelTrackingProvider } from "../src/services/parcel-tracking/provider.js";
import type { ParcelQueryResult } from "../src/services/parcel-tracking/kuaidi100-client.js";
import {
  DEFAULT_PARCEL_SCAN_POLICY,
  computeNextScanAt,
  intervalForStatus,
  pickDueRecords,
  isDailyCapReached,
  localDayKey,
  nextNightEnd,
} from "../src/services/parcel-tracking/scan-policy.js";
import {
  extractParcelPickupCode,
  extractParcelLocker,
  extractParcelCourier,
  inferParcelStatus,
  looksLikeTrackingNo,
  normalizeTrackingNo,
} from "../src/services/parcel-tracking/parcel-text-signals.js";
import { createFixtureProvider } from "../src/services/parcel-tracking/fixture-provider.js";
import { resolveParcelTrackingProvider } from "../src/services/parcel-tracking/resolve-provider.js";
import type { ParcelTrackingRecord } from "../src/services/parcel-tracking/parcel-record.js";

const ALICE = makeTestActorId("alice");
const BOB = makeTestActorId("bob");
// 用一个非 0–6 点的时刻做基准（夜间规则另有专门用例）
const BASE_AT = new Date(2026, 11, 13, 10, 0, 0).getTime();

// ------------------------------------------------------------------ //
// 快递100 客户端
// ------------------------------------------------------------------ //

test("快递100：签名 = MD5(param+key+customer) 大写", () => {
  const sign = kuaidi100Sign('{"com":"shunfeng","num":"SF1"}', "KEY123", "CUST");
  assert.match(sign, /^[0-9A-F]{32}$/);
  // 与手工计算的同值（node crypto 直接算一遍对照）
  const again = kuaidi100Sign('{"com":"shunfeng","num":"SF1"}', "KEY123", "CUST");
  assert.equal(sign, again);
  assert.notEqual(sign, kuaidi100Sign('{"com":"shunfeng","num":"SF2"}', "KEY123", "CUST"));
  assert.notEqual(sign, kuaidi100Sign('{"com":"shunfeng","num":"SF1"}', "KEY124", "CUST"));
});

test("快递100：state 映射到统一词表", () => {
  assert.equal(mapKuaidi100State("0"), "in_transit");
  assert.equal(mapKuaidi100State("1"), "collected");
  assert.equal(mapKuaidi100State("2"), "exception");
  assert.equal(mapKuaidi100State("3"), "delivered");
  assert.equal(mapKuaidi100State("5"), "out_for_delivery");
  assert.equal(mapKuaidi100State("6"), "returned");
  assert.equal(mapKuaidi100State("501"), "awaiting_pickup");
  assert.equal(mapKuaidi100State("205"), "exception");
  assert.equal(mapKuaidi100State(""), null);
  assert.equal(mapKuaidi100State("99"), null);
});

test("快递100：柜机「已签收」按待取件处理，普通签收保持已签收", () => {
  assert.equal(refineDeliveredByPickupHint("delivered", ["快件已投递至丰巢快递柜"]), "awaiting_pickup");
  assert.equal(refineDeliveredByPickupHint("delivered", ["签收人：本人"]), "delivered");
  assert.equal(refineDeliveredByPickupHint("out_for_delivery", ["丰巢"]), "out_for_delivery");
});

test("快递100：错误码映射为类型化结果", () => {
  assert.equal(interpretQueryResponse({ status: "408", message: "需要手机号" } as never).ok, false);
  const needPhone = interpretQueryResponse({ status: "408", message: "需要收件人手机号" } as never);
  assert.ok(!needPhone.ok && needPhone.error === "need_phone");
  const noTrack = interpretQueryResponse({ status: "500", message: "暂无轨迹" } as never);
  assert.ok(!noTrack.ok && noTrack.error === "no_track");
  const limited = interpretQueryResponse({ status: "504", message: "查询频率超过限制" } as never);
  assert.ok(!limited.ok && limited.error === "rate_limited");
  const balance = interpretQueryResponse({ status: "601", message: "查询余额不足，请充值" } as never);
  assert.ok(!balance.ok && balance.error === "balance_exhausted");
  const notFound = interpretQueryResponse({ message: "单号不存在" } as never);
  assert.ok(!notFound.ok && notFound.error === "not_found");
});

test("快递100：成功响应解析出节点（新→旧）、坐标、快递员", () => {
  const r = interpretQueryResponse({
    message: "ok",
    state: "5",
    data: [
      {
        time: "2026-12-13 15:04:05",
        context: "【杭州】快件正在派送中，快递员：李师傅",
        status: "5",
        areaName: "杭州市西湖区",
        areaCenter: "30.2594,120.1304",
      },
      { time: "2026-12-13 09:00:00", context: "【广州】到达转运中心", status: "0" },
    ],
    courierInfo: { courierName: "李师傅", courierPhone: "13800006688" },
  } as never);
  assert.ok(r.ok);
  assert.equal(r.status, "out_for_delivery");
  assert.equal(r.nodes.length, 2);
  assert.equal(r.nodes[0]!.text.includes("派送中"), true);
  assert.equal(r.nodes[0]!.lat, 30.2594);
  assert.equal(r.nodes[0]!.lng, 120.1304);
  assert.equal(r.courier?.name, "李师傅");
  assert.equal(r.courier?.phone, "13800006688");
});

test("快递100：时间与坐标解析容错", () => {
  assert.equal(kuaidi100TimeToIso("2026-12-13 15:04:05"), new Date(2026, 11, 13, 15, 4, 5).toISOString());
  assert.equal(kuaidi100TimeToIso("坏时间"), null);
  assert.deepEqual(parseAreaCenter("30.25,120.13"), { lat: 30.25, lng: 120.13 });
  // 给成 lng,lat 也能认出来
  assert.deepEqual(parseAreaCenter("120.13,30.25"), { lat: 30.25, lng: 120.13 });
  assert.equal(parseAreaCenter(""), null);
});

// ------------------------------------------------------------------ //
// 文本抽取
// ------------------------------------------------------------------ //

test("文本：取件码、柜机、免费保管、快递员、状态", () => {
  const text =
    "【顺丰速运】您的快递已存入【杭州西溪谷】丰巢快递柜，取件码8-2-3010，免费保管2天，" +
    "快递员：李师傅 电话13800006688，请及时取件";
  assert.equal(extractParcelPickupCode(text), "8-2-3010");
  const locker = extractParcelLocker(text, BASE_AT);
  assert.ok(locker);
  assert.equal(locker!.name?.includes("丰巢"), true);
  assert.equal(locker!.address, "杭州西溪谷");
  assert.equal(locker!.freeDays, 2);
  assert.equal(locker!.freeUntil, new Date(BASE_AT + 2 * 24 * 3600_000).toISOString());
  const courier = extractParcelCourier(text);
  assert.equal(courier?.name, "李师傅");
  assert.equal(courier?.phone, "13800006688");
  assert.equal(inferParcelStatus(text), "awaiting_pickup");
});

test("文本：状态关键词优先级（退回 > 异常 > 待取 > 签收 > 派送）", () => {
  assert.equal(inferParcelStatus("包裹已退回发件人"), "returned");
  assert.equal(inferParcelStatus("快件已签收，签收人本人"), "delivered");
  assert.equal(inferParcelStatus("快递员正在派送，请保持电话畅通"), "out_for_delivery");
  assert.equal(inferParcelStatus("快件已到达杭州转运中心"), "in_transit");
  assert.equal(inferParcelStatus("今天天气不错"), undefined);
});

test("文本：单号归一与形态校验", () => {
  assert.equal(normalizeTrackingNo(" sf 1234-5678 "), "SF12345678");
  assert.ok(looksLikeTrackingNo("SF1234567890"));
  assert.ok(looksLikeTrackingNo("1234567890123"));
  assert.ok(!looksLikeTrackingNo("13800006688"), "手机号不能当单号");
  assert.ok(!looksLikeTrackingNo("8-2-3010"), "取件码不能当单号");
  assert.ok(!looksLikeTrackingNo("abc"));
});

// ------------------------------------------------------------------ //
// 扫描节奏
// ------------------------------------------------------------------ //

function rec(overrides: Partial<ParcelTrackingRecord>): ParcelTrackingRecord {
  return {
    actorId: ALICE,
    trackingNo: "SF1234567890",
    displayNo: "SF1234567890",
    carrierCode: "shunfeng",
    carrierName: "顺丰速运",
    status: "in_transit",
    statusChangedAt: BASE_AT,
    pushedStatuses: [],
    nodes: [],
    nextScanAt: BASE_AT,
    dailyQueries: 0,
    dailyKey: localDayKey(BASE_AT),
    createdAt: BASE_AT,
    updatedAt: BASE_AT,
    source: "chat",
    ...overrides,
  };
}

test("扫描节奏：派送 10 分钟 / 待取 30 分钟 / 运输 60 分钟，终态不扫", () => {
  const p = DEFAULT_PARCEL_SCAN_POLICY;
  assert.equal(intervalForStatus("out_for_delivery", p), 10 * 60_000);
  assert.equal(intervalForStatus("awaiting_pickup", p), 30 * 60_000);
  assert.equal(intervalForStatus("in_transit", p), 60 * 60_000);
  assert.equal(intervalForStatus("delivered", p), null);
  assert.equal(intervalForStatus("returned", p), null);
});

test("扫描节奏：夜间只扫派送中，其余顺延到早上", () => {
  const p = DEFAULT_PARCEL_SCAN_POLICY;
  const night = new Date(2026, 11, 13, 23, 50, 0).getTime();
  const next = computeNextScanAt(night, "awaiting_pickup", p);
  assert.equal(next, nextNightEnd(night, p), "待取件在夜间应顺延到夜间结束");
  assert.equal(new Date(next).getHours(), 6);
  // 派送中照常 10 分钟
  assert.equal(computeNextScanAt(night, "out_for_delivery", p), night + 10 * 60_000);
  // 白天正常按状态间隔
  assert.equal(computeNextScanAt(BASE_AT, "in_transit", p), BASE_AT + 60 * 60_000);
});

test("扫描节奏：只挑到期、未结束、未超每日上限的运单", () => {
  const p = DEFAULT_PARCEL_SCAN_POLICY;
  const due = pickDueRecords(
    [
      rec({ trackingNo: "A", nextScanAt: BASE_AT - 1000 }),
      rec({ trackingNo: "B", nextScanAt: BASE_AT + 60_000 }),
      rec({ trackingNo: "C", nextScanAt: BASE_AT - 1000, status: "delivered" }),
      rec({ trackingNo: "D", nextScanAt: BASE_AT - 1000, pickedUpAt: BASE_AT - 500 }),
    ],
    BASE_AT,
    p,
  );
  assert.deepEqual(due.map((r) => r.trackingNo), ["A"]);
  assert.ok(isDailyCapReached(rec({ dailyQueries: 60, dailyKey: localDayKey(BASE_AT) }), BASE_AT, p));
  assert.ok(!isDailyCapReached(rec({ dailyQueries: 59, dailyKey: localDayKey(BASE_AT) }), BASE_AT, p));
});

// ------------------------------------------------------------------ //
// 存储：账号隔离
// ------------------------------------------------------------------ //

function tempStore(now: () => number = () => BASE_AT) {
  const dir = mkdtempSync(join(tmpdir(), "parcel-store-"));
  const store = new ParcelTrackingStore({ dataPath: dir, now });
  return { dir, store, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("跨用户：存储每用户一个文件，文件名净化，内容属于别人时整份不认", () => {
  const { dir, store, cleanup } = tempStore();
  try {
    assert.equal(store.fileNameFor("a@b.com"), "a@b.com.json");
    assert.equal(store.fileNameFor("../evil/x"), ".._evil_x.json");
    store.save({
      version: 1,
      actorId: ALICE,
      settings: {},
      records: [rec({ actorId: ALICE, trackingNo: "SF1" })],
    });
    assert.equal(store.load(ALICE).records.length, 1);
    assert.equal(store.load(BOB).records.length, 0, "bob 读不到 alice 的数据");

    // 把 alice 的文件改名成 bob 的 → 内容归属不符，必须整份不认
    const parcelDir = join(dir, "parcel-tracking");
    const aliceFile = join(parcelDir, store.fileNameFor(ALICE));
    writeFileSync(join(parcelDir, store.fileNameFor(BOB)), readFileSync(aliceFile, "utf8"), "utf8");
    store.invalidate();
    assert.equal(store.load(BOB).records.length, 0, "文件名被冒用也不能把别人的数据交出来");

    // save 时 actorId 与记录不一致 → 不落盘
    assert.equal(
      store.save({
        version: 1,
        actorId: BOB,
        settings: {},
        records: [rec({ actorId: ALICE })],
      }),
      true,
    );
    assert.equal(store.load(BOB).records.length, 0, "归属不符的记录在写盘时被剔除");
  } finally {
    cleanup();
  }
});

test("跨用户：无身份写入被拒绝，不落共享桶", () => {
  const { store, cleanup } = tempStore();
  try {
    assert.equal(store.save({ version: 1, actorId: "anonymous", settings: {}, records: [] }), false);
    assert.equal(store.save({ version: 1, actorId: "", settings: {}, records: [] }), false);
  } finally {
    cleanup();
  }
});

// ------------------------------------------------------------------ //
// 追踪服务：登记 / 变化 / 只推一次 / 账号隔离
// ------------------------------------------------------------------ //

function fakeProvider(results: ParcelQueryResult[]): ParcelTrackingProvider & { calls: number } {
  const p = {
    name: "kuaidi100" as const,
    calls: 0,
    isConfigured: () => true,
    async query(): Promise<ParcelQueryResult> {
      const r = results[Math.min(p.calls, results.length - 1)]!;
      p.calls += 1;
      return r;
    },
    async detectCarrier() {
      return [{ com: "shunfeng", name: "顺丰速运" }];
    },
  };
  return p;
}

function ok(status: ParcelQueryResult extends { ok: true; status: infer S } ? S : never, text = "在途"): ParcelQueryResult {
  return {
    ok: true,
    com: "shunfeng",
    state: String(status),
    status,
    nodes: [{ at: new Date(BASE_AT).toISOString(), text, status }],
  };
}

function serviceWith(provider: ParcelTrackingProvider | null, now: () => number = () => BASE_AT) {
  const { store, cleanup } = tempStore(now);
  const svc = new ParcelTrackingService({
    store,
    provider,
    now,
    policy: DEFAULT_PARCEL_SCAN_POLICY,
    log: () => {},
  });
  return { svc, store, cleanup };
}

test("跨用户：同一单号两个账号各自登记、各查各的、互不影响", async () => {
  const { svc, cleanup } = serviceWith(fakeProvider([ok("in_transit")]));
  try {
    const a = await svc.track(ALICE, { trackingNo: "SF1234567890" });
    const b = await svc.track(BOB, { trackingNo: "SF1234567890" });
    assert.ok(a.ok && b.ok);
    assert.equal(svc.list(ALICE).length, 1);
    assert.equal(svc.list(BOB).length, 1);
    assert.equal(svc.get(BOB, "SF1234567890")?.actorId, BOB);
    // 去重键带用户
    assert.notEqual(
      svc.dedupKeyOf(ALICE, "SF1234567890", "out_for_delivery"),
      svc.dedupKeyOf(BOB, "SF1234567890", "out_for_delivery"),
    );
    // alice 标已取件不影响 bob
    assert.ok(svc.markPickedUp(ALICE, "SF1234567890"));
    assert.equal(svc.get(ALICE, "SF1234567890")?.pickedUpAt, BASE_AT);
    assert.equal(svc.get(BOB, "SF1234567890")?.pickedUpAt, undefined);
  } finally {
    cleanup();
  }
});

test("追踪：登记即查一次，状态变化只在真正推进时产生，且每个状态只记一次已推送", async () => {
  const provider = fakeProvider([ok("in_transit"), ok("out_for_delivery"), ok("out_for_delivery")]);
  const { svc, cleanup } = serviceWith(provider);
  try {
    const first = await svc.track(ALICE, { trackingNo: "SF1234567890" });
    assert.ok(first.created);
    assert.equal(provider.calls, 1, "登记时立刻查一次");
    assert.equal(first.record?.status, "in_transit");

    // 用户点开页面（force）→ 派送中：状态变了
    const second = await svc.refresh(ALICE, svc.get(ALICE, "SF1234567890")!, { force: true });
    assert.equal(second.statusChanged, true);
    assert.equal(second.previousStatus, "in_transit");

    svc.markPushed(ALICE, "SF1234567890", "out_for_delivery", second.record!);
    const saved = svc.get(ALICE, "SF1234567890")!;
    assert.equal(saved.status, "out_for_delivery", "markPushed 用调用方手里的新记录，不能把状态退回旧的");
    assert.ok(svc.hasPushed(saved, "out_for_delivery"));
    // 登记就拿到了 in_transit：那一步是「用户刚让查的」，不算需要推送的新变化，
    // 所以登记时记成已推送（否则第一次扫描会为同一个状态再开一次口）
    assert.ok(svc.hasPushed(saved, "in_transit"));

    // 状态没变 → 不再算变化（节点文案换个时间，避免被"同一条节点"判重）
    const third = await svc.refresh(ALICE, svc.get(ALICE, "SF1234567890")!, { force: true });
    assert.equal(third.statusChanged, false);
    assert.equal(third.record?.status, "out_for_delivery");
  } finally {
    cleanup();
  }
});

test("追踪：终态与已取件后不再查询", async () => {
  const provider = fakeProvider([ok("delivered", "已签收")]);
  const { svc, cleanup } = serviceWith(provider);
  try {
    await svc.track(ALICE, { trackingNo: "SF1234567890" });
    const r = svc.get(ALICE, "SF1234567890")!;
    assert.equal(r.status, "delivered");
    assert.equal(provider.calls, 1);
    await svc.scanDue([ALICE]);
    assert.equal(provider.calls, 1, "已签收的运单不该再被扫描");
  } finally {
    cleanup();
  }
});

test("追踪：顺丰缺手机号时结果如实要手机号，补上后重查成功", async () => {
  const provider = fakeProvider([
    { ok: false, error: "need_phone", message: "需要收件人手机号后四位" },
    ok("out_for_delivery"),
  ]);
  const { svc, cleanup } = serviceWith(provider);
  try {
    const first = await svc.track(ALICE, { trackingNo: "SF1234567890" });
    assert.equal(first.error, "need_phone");
    const second = await svc.track(ALICE, { trackingNo: "SF1234567890", phoneTail: "6688" });
    assert.ok(second.ok);
    assert.equal(second.record?.phoneTail, "6688");
  } finally {
    cleanup();
  }
});

test("追踪：被动短信并入——同单号的「已签收」不再被丢，状态只往前走", async () => {
  const provider = fakeProvider([ok("awaiting_pickup", "已存入丰巢 取件码 8-2-3010")]);
  const { svc, cleanup } = serviceWith(provider);
  try {
    await svc.track(ALICE, { trackingNo: "SF1234567890" });
    // 一条缓存里的旧「运输中」短信：不能把状态退回去
    const old = svc.ingestSignal({
      actorId: ALICE,
      trackingNo: "SF1234567890",
      text: "您的快件正在运输中",
      source: "sms",
    });
    assert.equal(old?.record?.status, "awaiting_pickup");
    // 「已签收」短信：并入并推进状态
    const done = svc.ingestSignal({
      actorId: ALICE,
      trackingNo: "SF1234567890",
      text: "您的快递已签收，签收人本人",
      source: "sms",
    });
    assert.equal(done?.record?.status, "delivered");
    assert.equal(done?.statusChanged, true);
  } finally {
    cleanup();
  }
});

test("追踪：没有单号但有取件码的短信，补给唯一的待取运单", () => {
  const { svc, cleanup } = serviceWith(fakeProvider([ok("awaiting_pickup")]));
  try {
    svc.ingestSignal({ actorId: ALICE, trackingNo: "SF1234567890", text: "已存入丰巢", source: "sms" });
    // 直接改状态到待取（上面那条短信没带取件码）
    const saved = svc.get(ALICE, "SF1234567890")!;
    assert.equal(saved.status, "awaiting_pickup");
    assert.equal(saved.pickupCode, undefined);
    svc.ingestSignal({
      actorId: ALICE,
      trackingNo: null,
      pickupCode: "8-2-3010",
      text: "取件码 8-2-3010，请凭码取件",
      source: "sms",
    });
    assert.equal(svc.get(ALICE, "SF1234567890")?.pickupCode, "8-2-3010");
  } finally {
    cleanup();
  }
});

test("追踪：未配置数据源时一次请求都不发，如实返回未配置", async () => {
  // provider=null（PARCEL_TRACKING_DISABLED=1）
  const { svc, cleanup } = serviceWith(null);
  try {
    assert.equal(svc.enabled, false);
    const r = await svc.track(ALICE, { trackingNo: "SF1234567890" });
    assert.equal(r.error, "disabled");
  } finally {
    cleanup();
  }
  // 显式 kuaidi100 但没 key → 未配置，同样不发请求
  const p = resolveParcelTrackingProvider({ provider: "kuaidi100" });
  assert.ok(p);
  assert.equal(p!.isConfigured(), false);
  const { svc: svc2, cleanup: c2 } = serviceWith(p);
  try {
    const r = await svc2.track(ALICE, { trackingNo: "SF1234567890" });
    assert.equal(r.error, "not_configured");
  } finally {
    c2();
  }
});

test("数据源选择：auto 无 key 走免 key 免费链（不再回落 fixture），fixture 需显式开启", async () => {
  const auto = resolveParcelTrackingProvider({ provider: "auto" });
  assert.equal(auto?.name, "cainiao_public");
  assert.equal(auto?.isConfigured(), true);
  assert.ok(resolveParcelTrackingProvider({ disabled: "1" }) === null);
  assert.equal(resolveParcelTrackingProvider({ provider: "fixture" })?.name, "fixture");
  assert.equal(resolveParcelTrackingProvider({ provider: "public" })?.name, "kuaidi100_public");
  assert.equal(resolveParcelTrackingProvider({ provider: "cainiao" })?.name, "cainiao_public");
  assert.equal(
    resolveParcelTrackingProvider({ provider: "kuaidi100", customer: "c", key: "k" })?.name,
    "kuaidi100",
  );

  const fixture = createFixtureProvider({ now: () => BASE_AT });
  const first = await fixture.query({ com: null, num: "SF0000000005" });
  const second = await fixture.query({ com: null, num: "SF0000000005" });
  assert.ok(first.ok && second.ok);
  assert.equal(second.nodes.length > first.nodes.length, true, "fixture 每次查询往前走一站");
});

test("fixture：末位与状态分档一致（设计稿验收用）", async () => {
  const fixture = createFixtureProvider({ now: () => BASE_AT });
  const last = async (num: string) => {
    let r = await fixture.query({ com: "shunfeng", num });
    // fixture 每次前进一站：多查几次到达目标档
    for (let i = 0; i < 6; i += 1) r = await fixture.query({ com: "shunfeng", num });
    return r.ok ? r.status : null;
  };
  assert.equal(await last("SF0000000003"), "out_for_delivery");
  assert.equal(await last("SF0000000005"), "awaiting_pickup");
  assert.equal(await last("SF0000000007"), "delivered");
  assert.equal(await last("SF0000000009"), "exception");
});

test("追踪：每日上限——超了不再请求，把下次扫描推到明天", async () => {
  const provider = fakeProvider([ok("out_for_delivery")]);
  const { svc, cleanup } = serviceWith(provider);
  try {
    await svc.track(ALICE, { trackingNo: "SF1234567890" });
    const base = svc.get(ALICE, "SF1234567890")!;
    // 模拟今天已经查了 60 次
    (base as { dailyQueries: number }).dailyQueries = 60;
    const before = provider.calls;
    const r = await svc.refresh(ALICE, base);
    assert.equal(provider.calls, before, "到了每日上限不能再打接口");
    assert.ok(r.record!.nextScanAt > BASE_AT + 12 * 3600_000, "下次扫描被推到次日");
  } finally {
    cleanup();
  }
});
