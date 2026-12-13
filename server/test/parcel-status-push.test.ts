/**
 * 快递状态推送 + 卡片通道 单测（2026-12-13）。
 *
 * 覆盖验收点：
 *   - 状态变化的文案（模板，照设计稿口吻，带取件码 / 免费保管）；
 *   - 一个事件只推一次：同一状态不重复出提案，dedupKey 带 actorId（跨用户各推各的）；
 *   - 卡片通道：提案带 card → done 帧 pushedCards 与信封 card 块；历史留痕带同一批卡；
 *   - ESSENTIAL_KINDS：action.parcel_status 属必达层（不进批量评审、不排槽）。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeTestActorId } from "../src/agent/actor-id.js";
import { ParcelTrackingStore } from "../src/services/parcel-tracking/parcel-tracking-store.js";
import { ParcelTrackingService } from "../src/services/parcel-tracking/parcel-tracking-service.js";
import type { ParcelTrackingProvider } from "../src/services/parcel-tracking/provider.js";
import type { ParcelQueryResult } from "../src/services/parcel-tracking/kuaidi100-client.js";
import {
  ParcelStatusReporter,
  buildParcelStatusProposal,
  buildParcelStatusText,
} from "../src/services/parcel-status-reporter.js";
import { ParcelTrackingSensor } from "../src/proactivity/sensors/parcel-tracking-sensor.js";
import { buildAssistantTurnFrames } from "../src/agent/assistant-turn-publisher.js";
import { isEssentialProactive } from "../src/proactivity/frequency-policy.js";
import { HistoryLanding } from "../src/proactivity/history-landing.js";
import type { ProactiveProposal } from "../src/proactivity/pipeline-types.js";
import type { TurnWalEntry } from "../src/services/turn-wal-service.js";
import { DEFAULT_PARCEL_SCAN_POLICY } from "../src/services/parcel-tracking/scan-policy.js";

const ALICE = makeTestActorId("alice");
const BOB = makeTestActorId("bob");
const NOW = new Date(2026, 11, 13, 10, 0, 0).getTime();

function store() {
  const dir = mkdtempSync(join(tmpdir(), "parcel-push-"));
  return {
    store: new ParcelTrackingStore({ dataPath: dir, now: () => NOW }),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function ok(status: ParcelQueryResult extends { ok: true; status: infer S } ? S : never, texts: string[] = []): ParcelQueryResult {
  return {
    ok: true,
    com: "shunfeng",
    state: String(status),
    status,
    nodes: (texts.length ? texts : ["快件已到达"]).map((text, i) => ({
      at: new Date(NOW - i * 60_000).toISOString(),
      text,
      status,
      lat: 30.2712,
      lng: 120.1288,
    })),
  };
}

function provider(results: ParcelQueryResult[]): ParcelTrackingProvider & { calls: number } {
  const p = {
    name: "fixture" as const,
    calls: 0,
    isConfigured: () => true,
    async query() {
      const r = results[Math.min(p.calls, results.length - 1)]!;
      p.calls += 1;
      return r;
    },
    async detectCarrier() {
      return [];
    },
  };
  return p;
}

// ------------------------------------------------------------------ //
// 文案
// ------------------------------------------------------------------ //

test("文案：待取件照设计稿口吻，带取件码与免费保管到期", () => {
  const freeUntil = new Date(NOW + 20 * 3_600_000).toISOString();
  const text = buildParcelStatusText(
    {
      actorId: ALICE,
      previousStatus: "out_for_delivery",
      record: {
        actorId: ALICE,
        trackingNo: "SF1234567890",
        displayNo: "SF1234567890",
        carrierCode: "shunfeng",
        carrierName: "顺丰速运",
        status: "awaiting_pickup",
        statusChangedAt: NOW,
        pushedStatuses: [],
        nodes: [],
        pickupCode: "8-2-3010",
        locker: { name: "丰巢快递柜（西溪谷店）", freeUntil, freeDays: 2 },
        nextScanAt: NOW,
        dailyQueries: 0,
        dailyKey: "",
        createdAt: NOW,
        updatedAt: NOW,
        source: "chat",
      },
    },
    NOW,
  );
  assert.match(text, /^顺丰快递到了，已经放进丰巢快递柜（西溪谷店）。/);
  assert.match(text, /取件码 8-2-3010/);
  assert.match(text, /免费保管到 \d+月\d+日（还有 \d+ 小时）/);
});

test("文案：派送中带快递员，异常如实说，不编造", () => {
  const base = {
    actorId: ALICE,
    trackingNo: "SF1",
    displayNo: "SF1",
    carrierCode: "shunfeng",
    carrierName: "顺丰速运",
    statusChangedAt: NOW,
    pushedStatuses: [],
    nodes: [{ at: new Date(NOW).toISOString(), text: "快件在柜机超时未取", status: "exception" as const }],
    nextScanAt: NOW,
    dailyQueries: 0,
    dailyKey: "",
    createdAt: NOW,
    updatedAt: NOW,
    source: "chat" as const,
    courier: { name: "李师傅", phone: "13800006688" },
  };
  const out = buildParcelStatusText(
    { actorId: ALICE, previousStatus: "out_for_delivery", record: { ...base, status: "out_for_delivery" } },
    NOW,
  );
  assert.match(out, /正在派送，快递员李师傅（13800006688）/);
  const ex = buildParcelStatusText(
    { actorId: ALICE, previousStatus: "awaiting_pickup", record: { ...base, status: "exception" } },
    NOW,
  );
  assert.match(ex, /出了点状况：快件在柜机超时未取/);
  assert.match(ex, /联系快递员 13800006688/);
});

// ------------------------------------------------------------------ //
// 一个事件只推一次 / 账号隔离
// ------------------------------------------------------------------ //

test("推送：同一状态只出一次提案；两个账号同一单号各推各的（dedupKey 带 actorId）", async () => {
  const { store: st, cleanup } = store();
  try {
    let now = NOW;
    // 每个账号：登记时都是运输中；之后扫描把它们推进到待取件
    const p = provider([
      ok("in_transit"),
      ok("in_transit"),
      ok("awaiting_pickup", ["已存入丰巢 取件码 8-2-3010"]),
      ok("awaiting_pickup", ["已存入丰巢 取件码 8-2-3010"]),
    ]);
    const svc = new ParcelTrackingService({ store: st, provider: p, now: () => now, log: () => {} });
    await svc.track(ALICE, { trackingNo: "SF1234567890" });
    await svc.track(BOB, { trackingNo: "SF1234567890" });
    // 两个账号都到扫描时间：一轮扫描得到两条状态变化
    now = NOW + 2 * 60 * 60_000;
    const changes = await svc.scanDue([ALICE, BOB]);
    assert.equal(changes.length, 2, "两个账号各有一条状态变化");

    const submitted: ProactiveProposal[] = [];
    const reporter = new ParcelStatusReporter({
      now: () => now,
      submit: (proposal) => submitted.push(proposal),
      tracking: svc,
    });
    reporter.report(changes);
    assert.equal(submitted.length, 2, "两个账号各推一条");
    assert.notEqual(submitted[0]!.dedupKey, submitted[1]!.dedupKey);
    assert.ok(submitted[0]!.dedupKey.includes(ALICE));
    assert.ok(submitted[1]!.dedupKey.includes(BOB));
    // 键形状：parcel_status:<actorId>|<单号>|<状态>
    assert.equal(submitted[0]!.dedupKey, `parcel_status:${ALICE}|SF1234567890|awaiting_pickup`);

    // 再报一次同一状态：已推送 → 不再开口
    assert.deepEqual(
      svc.get(ALICE, "SF1234567890")?.pushedStatuses,
      ["in_transit", "awaiting_pickup"],
      "推送成功后已推送状态落盘（扫描不再为同一状态产出信号的前提）",
    );
    // 等价的现实场景：下一次扫描（同一状态）产出 0 条变化，所以也不会再推
    const again = await svc.scanDue([ALICE, BOB]);
    reporter.report(again);
    assert.equal(again.length, 0, "下一次扫描同状态不再产出变化");
    assert.equal(submitted.length, 2, "同一个状态只推一次");
  } finally {
    cleanup();
  }
});

test("推送：提案是 must 层必达（ESSENTIAL_KINDS），并带卡片与两个真按钮", async () => {
  const { store: st, cleanup } = store();
  try {
    const svc = new ParcelTrackingService({
      store: st,
      provider: provider([ok("awaiting_pickup", ["已存入丰巢 取件码 8-2-3010", "免费保管2天"])]),
      now: () => NOW,
      log: () => {},
    });
    await svc.track(ALICE, { trackingNo: "SF1234567890" });
    const record = svc.get(ALICE, "SF1234567890")!;
    const proposal = buildParcelStatusProposal(
      { actorId: ALICE, record, previousStatus: "out_for_delivery" },
      NOW,
      { provider: "fixture" },
    );
    assert.equal(proposal.kind, "action.parcel_status");
    assert.equal(proposal.tier, "must");
    assert.ok(isEssentialProactive(proposal), "快递状态属必达层（不进批量评审、不排槽）");
    const card = proposal.card as { cardType: string; extra: { provider: string; parcels: unknown[] } };
    assert.equal(card.cardType, "parcel_tracking");
    assert.equal(card.extra.provider, "fixture", "fixture 数据要在卡上如实标注");
    assert.equal(proposal.notifyOptions?.[0]?.action, "parcel_picked");
    assert.equal(proposal.notifyOptions?.[1]?.action, "snooze");
  } finally {
    cleanup();
  }
});

// ------------------------------------------------------------------ //
// 卡片通道：done 帧 + 历史留痕
// ------------------------------------------------------------------ //

test("卡片通道：提案的卡进 done 帧 pushedCards 与信封 card 块", () => {
  const card = {
    cardType: "parcel_tracking",
    cardId: "parcel_SF1",
    title: "顺丰快递到了",
    extra: { parcels: [], timeline: false, provider: null },
  };
  const built = buildAssistantTurnFrames({
    sessionId: ALICE,
    traceId: "proactive-d_test",
    finalText: "顺丰快递到了，已经放进丰巢。",
    pushedCards: [card],
    proactive: { deliveryId: "d_test", kind: "action.parcel_status" },
  });
  assert.equal(built.frames.length, 1);
  const payload = JSON.parse(built.frames[0]!).payload as Record<string, unknown>;
  assert.deepEqual(payload.pushedCards, [card], "done 帧带 pushedCards");
  const envelope = payload.renderEnvelope as { blocks: Array<{ type: string; card?: unknown }> };
  assert.ok(
    envelope.blocks.some((b) => b.type === "card" && (b as { cardType?: string }).cardType === "parcel_tracking"),
    "信封里编成 card 块（客户端独立卡渲染只认 blocks）",
  );
  // 正文不带卡片 JSON（否则用户会看到标记墙）
  assert.ok(!String(payload.finalText).includes("parcel_tracking"));
});

test("卡片通道：历史留痕带同一批卡（重开 App 卡片还在）", () => {
  const landed: TurnWalEntry[] = [];
  const history = new HistoryLanding({
    appendWal: (entry) => {
      landed.push(entry);
    },
  });
  const card = { cardType: "parcel_tracking", cardId: "parcel_SF1", title: "到了" };
  history.land({
    actorId: ALICE,
    messageId: "pm_test",
    text: "顺丰快递到了",
    source: "spoken",
    thread: false,
    walExtra: { pushedCards: [card] },
  });
  assert.equal(landed.length, 1);
  assert.deepEqual(landed[0]!.pushedCards, [card]);});

// ------------------------------------------------------------------ //
// 传感器：事件驱动 + 精确定时 + 每状态只推一次
// ------------------------------------------------------------------ //

test("传感器：到期才采，nextIntervalMs 卡到最早的 nextScanAt（不是每分钟 tick）", async () => {
  const { store: st, cleanup } = store();
  try {
    let now = NOW;
    // 第一次查：运输中；第二次查：派送中（状态推进 → 该推）
    const p = provider([ok("in_transit", ["已到达转运中心"]), ok("out_for_delivery", ["正在派送"])]);
    const svc = new ParcelTrackingService({ store: st, provider: p, now: () => now, log: () => {} });
    await svc.track(ALICE, { trackingNo: "SF1234567890" });

    const sensor = new ParcelTrackingSensor({ tracking: svc, nowFn: () => now });
    // 登记后刚查过：运输中 60 分钟后才到期
    assert.equal(sensor.nextIntervalMs(), 60 * 60_000, "下一轮卡到 nextScanAt（运输中 60 分钟），不是固定 tick");

    // 未到期：采一次不出信号
    now = NOW + 60_000;
    assert.deepEqual(await sensor.collect(), []);

    // 到期：状态推进到派送中 → 出一条信号
    now = NOW + 61 * 60_000;
    const signals = await sensor.collect();
    assert.equal(signals.length, 1);
    assert.equal(signals[0]!.payload?.kind, "parcel_status");
    assert.equal(signals[0]!.payload?.status, "out_for_delivery");
    assert.equal(signals[0]!.stream, "bill_parcel");
    // 派送中之后卡到 10 分钟
    assert.equal(sensor.nextIntervalMs(), 10 * 60_000);
  } finally {
    cleanup();
  }
});

test("传感器：兜底间隔在没有任何在盯运单时生效（低频自愈，不是主节奏）", async () => {
  const { store: st, cleanup } = store();
  try {
    const svc = new ParcelTrackingService({ store: st, provider: null, now: () => NOW, log: () => {} });
    const sensor = new ParcelTrackingSensor({ tracking: svc, nowFn: () => NOW });
    assert.equal(sensor.nextIntervalMs(), DEFAULT_PARCEL_SCAN_POLICY.fallbackMs);
    assert.deepEqual(await sensor.collect(), []);
  } finally {
    cleanup();
  }
});
