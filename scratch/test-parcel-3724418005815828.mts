/**
 * 实测：用单号 3724418005815828 走 parcel.track（shopping 复合入口 action=parcel_track）。
 * 本机未配置快递100 key，数据源回落 fixture（演示轨迹）。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeTestActorId } from "../server/src/agent/actor-id.js";
import { ParcelTrackingStore } from "../server/src/services/parcel-tracking/parcel-tracking-store.js";
import { ParcelTrackingService } from "../server/src/services/parcel-tracking/parcel-tracking-service.js";
import { DEFAULT_PARCEL_SCAN_POLICY } from "../server/src/services/parcel-tracking/scan-policy.js";
import { resolveParcelTrackingProviderFromEnv } from "../server/src/services/parcel-tracking/resolve-provider.js";
import { createParcelTrackHandler } from "../server/src/tools/parcel-tracking-tools.js";
import { buildToolCard } from "../server/src/services/tool-card-registry.js";
import { resolveEffectiveToolName, resolveCompositeCall } from "../server/src/external-model/composite-chat-tools.js";

const TRACKING_NO = "3724418005815828";
const ALICE = makeTestActorId("alice");
const dir = mkdtempSync(join(tmpdir(), "parcel-live-"));

const provider = resolveParcelTrackingProviderFromEnv();
console.log("provider:", provider.name, "configured:", provider.isConfigured());

const store = new ParcelTrackingStore({ dataPath: dir });
const tracking = new ParcelTrackingService({
  store,
  provider,
  policy: DEFAULT_PARCEL_SCAN_POLICY,
  log: (m) => console.log("[parcel]", m),
});

let woke = 0;
const handler = createParcelTrackHandler({ tracking, wake: () => (woke += 1) });

// 模拟模型经 shopping 复合工具调用
const resolved = resolveCompositeCall("shopping", { action: "parcel_track", trackingNo: TRACKING_NO });
console.log("composite call ok:", resolved && resolved.ok, "effective tool:", resolveEffectiveToolName("shopping", { action: "parcel_track" }));
if (!resolved || !resolved.ok) {
  console.error("composite resolve failed:", JSON.stringify(resolved));
  process.exit(1);
}

const result = await handler(resolved.input as Record<string, unknown>, {
  sessionId: "sess-live",
  userId: ALICE,
} as never);

console.log("\n=== parcel.track result ===");
console.log(JSON.stringify(result, null, 2));
console.log("\nwake count:", woke);

const card = buildToolCard("parcel.track", result);
console.log("\n=== tool card ===");
console.log(JSON.stringify(card, null, 2));

const records = tracking.list(ALICE);
console.log("\n=== stored record ===");
console.log(JSON.stringify(records.map((r) => ({ trackingNo: r.trackingNo, status: r.status, source: r.source, nextScanAt: r.nextScanAt, nodes: r.nodes.length })), null, 2));

rmSync(dir, { recursive: true, force: true });
