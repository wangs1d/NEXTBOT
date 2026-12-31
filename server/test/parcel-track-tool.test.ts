/**
 * parcel.track 工具单测（2026-12-31）：
 *   用户给出快递单号 → Agent 查到轨迹 + 落进 ParcelTrackingService（与动态页同一份存储）
 *   → wake() 唤醒后台传感器纳入定时监测；并产出一张 parcel_tracking 工具卡。
 * 全部离线：数据源用 fixture / 假对象，临时目录存储，不打外网。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeTestActorId } from "../src/agent/actor-id.js";
import { ParcelTrackingStore } from "../src/services/parcel-tracking/parcel-tracking-store.js";
import { ParcelTrackingService } from "../src/services/parcel-tracking/parcel-tracking-service.js";
import { DEFAULT_PARCEL_SCAN_POLICY } from "../src/services/parcel-tracking/scan-policy.js";
import { createFixtureProvider } from "../src/services/parcel-tracking/fixture-provider.js";
import type { ParcelTrackingProvider } from "../src/services/parcel-tracking/provider.js";
import type { ParcelQueryResult } from "../src/services/parcel-tracking/kuaidi100-client.js";
import { createParcelTrackHandler } from "../src/tools/parcel-tracking-tools.js";
import { buildToolCard } from "../src/services/tool-card-registry.js";
import {
  COMPOSITE_ABSORBED_TOOL_NAMES,
  resolveEffectiveToolName,
} from "../src/external-model/composite-chat-tools.js";
import type { ToolContext } from "../src/tools/tool-registry.js";

const ALICE = makeTestActorId("alice");
const BASE_AT = new Date(2026, 11, 31, 10, 0, 0).getTime();
const NOW = () => BASE_AT;

function ctx(userId: string = ALICE): ToolContext {
  return { sessionId: `sess-${userId}`, userId } as ToolContext;
}

function setup(provider: ParcelTrackingProvider) {
  const dir = mkdtempSync(join(tmpdir(), "parcel-tool-"));
  const store = new ParcelTrackingStore({ dataPath: dir, now: NOW });
  const tracking = new ParcelTrackingService({
    store,
    provider,
    now: NOW,
    policy: DEFAULT_PARCEL_SCAN_POLICY,
    log: () => {},
  });
  return { tracking, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("shopping 复合工具收编 parcel.track：action=parcel_track 归一到真实执行器名，并归属 shopping 子 Agent", async () => {
  assert.equal(COMPOSITE_ABSORBED_TOOL_NAMES.has("parcel.track"), true);
  assert.equal(
    resolveEffectiveToolName("shopping", { action: "parcel_track", trackingNo: "SF1234567890" }),
    "parcel.track",
  );
  // 不再挂在 finance 下
  assert.notEqual(
    resolveEffectiveToolName("finance", { action: "parcel_track", trackingNo: "SF1234567890" }),
    "parcel.track",
  );
  // 子 Agent 私有工具面：subagentSlotForPrivateTool 指向 shopping
  const { subagentSlotForPrivateTool, SHOPPING_MANIFEST } = await import("../src/agents/registry.js");
  assert.equal(subagentSlotForPrivateTool("parcel.track"), "shopping");
  assert.equal(SHOPPING_MANIFEST.tools.includes("parcel.track"), true);
  assert.equal(SHOPPING_MANIFEST.entry.actions.includes("parcel_track"), true);
});

test("parcel.track：fixture 数据源查到轨迹 → 写进追踪服务 + wake 唤醒后台 + 产出快递卡", async () => {
  const { tracking, cleanup } = setup(createFixtureProvider({ now: NOW }));
  try {
    let woke = 0;
    const handler = createParcelTrackHandler({ tracking, wake: () => (woke += 1) });
    const result = await handler({ trackingNo: "SF1234567890" }, ctx());

    assert.equal(result.ok, true);
    assert.equal(result.hasTrack, true);
    assert.equal(result.trackingNo, "SF1234567890");
    assert.equal((result.parcel as Record<string, unknown>).trackingNo, "SF1234567890");
    assert.equal(result.provider, "fixture");
    assert.equal(woke, 1, "登记后必须 wake 后台传感器");

    // 与动态页/后台监测同一份存储
    const records = tracking.list(ALICE);
    assert.equal(records.length, 1);
    assert.equal(records[0]!.source, "chat");
    assert.equal(records[0]!.trackingNo, "SF1234567890");
    // 后台扫描器能看到它（到期字段已就绪）
    assert.equal(typeof records[0]!.nextScanAt, "number");

    // 工具卡：与主动推送/动态页同一套 parcel_tracking 卡面
    const card = buildToolCard("parcel.track", result);
    assert.ok(card, "应产出快递卡");
    assert.equal(card!.cardType, "parcel_tracking");
    assert.equal(card!.cardId, "parcel_SF1234567890");
    assert.equal(card!.items.length > 0, true);
    const parcels = (card!.extra as { parcels: Array<Record<string, unknown>> }).parcels;
    assert.equal(parcels.length, 1);
    assert.equal(parcels[0]!.trackingNo, "SF1234567890");
    assert.ok(parcels[0]!.badge, "卡片带承运商角标");
  } finally {
    cleanup();
  }
});

test("parcel.track：缺单号 → invalid_tracking_no，不碰存储", async () => {
  const { tracking, cleanup } = setup(createFixtureProvider({ now: NOW }));
  try {
    const handler = createParcelTrackHandler({ tracking });
    const result = await handler({}, ctx());
    assert.equal(result.ok, false);
    assert.equal(result.error, "invalid_tracking_no");
    assert.equal(tracking.list(ALICE).length, 0);
  } finally {
    cleanup();
  }
});

test("parcel.track：need_phone → 回执 needsPhoneTail 提示要后四位；补 tail 再查带末四位", async () => {
  const calls: Array<{ num: string; phone: string | null | undefined }> = [];
  const provider: ParcelTrackingProvider = {
    name: "fake",
    isConfigured: () => true,
    async query(input) {
      calls.push({ num: input.num, phone: input.phone });
      if (!input.phone) {
        return { ok: false, error: "need_phone", message: "需要手机号后四位" } as ParcelQueryResult;
      }
      return {
        ok: true,
        com: "shunfeng",
        state: "in_transit",
        status: "in_transit",
        nodes: [{ at: new Date(BASE_AT).toISOString(), text: "已揽收", status: "in_transit" }],
      } as ParcelQueryResult;
    },
    async detectCarrier() {
      return [];
    },
  };
  const { tracking, cleanup } = setup(provider);
  try {
    let woke = 0;
    const handler = createParcelTrackHandler({ tracking, wake: () => (woke += 1) });

    const first = await handler({ trackingNo: "SF1234567890" }, ctx());
    assert.equal(first.ok, false);
    assert.equal(first.error, "need_phone");
    assert.equal(first.needsPhoneTail, true);
    assert.equal(woke, 1, "失败也已登记，仍要唤醒监测");

    const second = await handler({ trackingNo: "SF1234567890", phoneTail: "13800001234" }, ctx());
    assert.equal(second.ok, true);
    assert.equal(second.hasTrack, true);
    assert.equal(calls.at(-1)!.phone, "1234", "手机号只取后四位");
    assert.equal(woke, 2);
  } finally {
    cleanup();
  }
});

test("parcel.track：no_track（还没揽收）→ 已登记算成功，如实 hasTrack=false", async () => {
  const provider: ParcelTrackingProvider = {
    name: "fake",
    isConfigured: () => true,
    async query() {
      return { ok: false, error: "no_track", message: "暂无轨迹" } as ParcelQueryResult;
    },
    async detectCarrier() {
      return [];
    },
  };
  const { tracking, cleanup } = setup(provider);
  try {
    let woke = 0;
    const handler = createParcelTrackHandler({ tracking, wake: () => (woke += 1) });
    const result = await handler({ trackingNo: "YT1234567890" }, ctx());
    assert.equal(result.ok, true);
    assert.equal(result.hasTrack, false);
    assert.equal(result.timeline instanceof Array, true);
    assert.equal(tracking.list(ALICE).length, 1, "单号已落库，后台继续盯着");
    assert.equal(woke, 1);

    const card = buildToolCard("parcel.track", result);
    assert.ok(card, "暂无轨迹也给一张兜底卡");
    assert.equal(card!.cardType, "parcel_tracking");
  } finally {
    cleanup();
  }
});

test("parcel.track：旁聊线程里调用 → 记录落在账号桶（不是 side: 线程桶），动态页才读得到", async () => {
  const { tracking, cleanup } = setup(createFixtureProvider({ now: NOW }));
  try {
    const handler = createParcelTrackHandler({ tracking, wake: () => {} });
    const sideKey = `side:${ALICE}:b6e5416d2e44`;
    // 模拟旁聊：连接权威 actorId 是账号本身；sessionId / userId 可能是旁聊线程键
    const sideCtx = { actorId: ALICE, sessionId: sideKey, userId: sideKey } as ToolContext;
    const result = await handler({ trackingNo: "SF1234567890" }, sideCtx);

    assert.equal(result.ok, true);
    assert.equal(tracking.list(ALICE).length, 1, "账号桶里有记录（动态页 /api/dynamics 读的就是这个）");
    assert.equal(tracking.list(sideKey).length, 0, "不能写进 side: 线程桶");
    assert.equal(tracking.list(ALICE)[0]!.actorId, ALICE);
  } finally {
    cleanup();
  }
});

test("parcel.track：子 Agent 委派上下文（仅 actorId + side: sessionId，无 userId）→ 仍落账号桶", async () => {
  const { tracking, cleanup } = setup(createFixtureProvider({ now: NOW }));
  try {
    const handler = createParcelTrackHandler({ tracking, wake: () => {} });
    const sideKey = `side:${ALICE}:b6e5416d2e44`;
    // 委派面 ToolExecutionBase 只带 actorId + sessionId（无 userId），复现同一事故路径
    const delegatedCtx = { actorId: ALICE, sessionId: sideKey } as ToolContext;
    const result = await handler({ trackingNo: "JDVD11464010330" }, delegatedCtx);
    assert.equal(result.ok, true);
    assert.equal(tracking.list(ALICE).length, 1, "账号桶里有记录");
    assert.equal(tracking.list(sideKey).length, 0, "不写进 side: 桶");
  } finally {
    cleanup();
  }
});
