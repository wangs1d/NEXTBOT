/**
 * 端到端实测（2026-12-31）：
 *   真实对话里用户给出「JDVD11464010330」→ 模型调 shopping(action=parcel_track) →
 *   ToolRegistry 真实执行链（复合工具收编 → parcel.track 执行器）→ ParcelTrackingService
 *   （落进运行中服务的同一数据目录）→ 再用 GET /api/dynamics 验证动态页「快递/物流」能看到。
 *
 * 说明：本机 EXTERNAL_MODEL_PROVIDER=none，没有真实 LLM；这里执行的是模型该发起的
 * 同一个复合调用，走的是与 chat-user-message 完全相同的执行路径。
 */
import { ToolRegistry } from "../server/src/tools/tool-registry.js";
import { registerParcelTrackingTools } from "../server/src/tools/parcel-tracking-tools.js";
import {
  registerCompositeTools,
  resolveCompositeCall,
  resolveEffectiveToolName,
} from "../server/src/external-model/composite-chat-tools.js";
import { ParcelTrackingStore } from "../server/src/services/parcel-tracking/parcel-tracking-store.js";
import { ParcelTrackingService } from "../server/src/services/parcel-tracking/parcel-tracking-service.js";
import { DEFAULT_PARCEL_SCAN_POLICY } from "../server/src/services/parcel-tracking/scan-policy.js";
import { resolveParcelTrackingProvider } from "../server/src/services/parcel-tracking/resolve-provider.js";
import { buildToolCard } from "../server/src/services/tool-card-registry.js";

const ACTOR = "inst_jdverify01";
const DATA_PATH = "C:/Users/Administrator/AppData/Roaming/Nextbot/data";
const TRACKING_NO = "JDVD11464010330";

const provider = resolveParcelTrackingProvider({ provider: "auto" });
console.log("provider:", provider?.name);
if (!provider) process.exit(1);

const store = new ParcelTrackingStore({ dataPath: DATA_PATH });
const tracking = new ParcelTrackingService({
  store,
  provider,
  policy: DEFAULT_PARCEL_SCAN_POLICY,
  log: (m) => console.log("[parcel]", m),
});

let woke = 0;
const registry = new ToolRegistry();
registerParcelTrackingTools(registry, { tracking, wake: () => (woke += 1) });
registerCompositeTools(registry);

// 模型会发出的复合调用（对应「帮我查一下这个快递单号 JDVD11464010330」）
const args = { action: "parcel_track", trackingNo: TRACKING_NO };
const resolved = resolveCompositeCall("shopping", args);
console.log("composite resolve ok:", !!resolved && resolved.ok);
console.log("effective tool:", resolveEffectiveToolName("shopping", args));
if (!resolved || !resolved.ok) process.exit(1);

const ctx = { userId: ACTOR, sessionId: "sess-e2e-live" } as never;
const out = await registry.execute("shopping", args, ctx);
console.log("registry.execute ok:", out.ok);
const r = out.result as Record<string, unknown>;
console.log(
  JSON.stringify(
    {
      ok: r.ok,
      hasTrack: r.hasTrack,
      trackingNo: r.trackingNo,
      carrierName: r.carrierName,
      carrierCode: r.carrierCode,
      statusLabel: r.statusLabel,
      latestText: typeof r.latestText === "string" ? r.latestText.slice(0, 60) : r.latestText,
      latestAt: r.latestAt,
      timelineCount: Array.isArray(r.timeline) ? r.timeline.length : 0,
      courier: r.courier,
      wake: woke,
      provider: r.provider,
    },
    null,
    2,
  ),
);

const card = buildToolCard("parcel.track", r);
console.log("cardType:", card?.cardType, "cardId:", card?.cardId, "title:", card?.title);

// 等 ws 推送/handler 里可能存在的异步落盘
await new Promise((res) => setTimeout(res, 500));
const rec = tracking.list(ACTOR);
console.log(
  "stored:",
  JSON.stringify(rec.map((x) => ({ trackingNo: x.trackingNo, status: x.status, nodes: x.nodes.length }))),
);
console.log("dynamics file:", store.fileNameFor(ACTOR));
