/**
 * 离线演示数据源（2026-12-13）：**仅** PARCEL_TRACKING_PROVIDER=fixture 显式开启时使用。
 *
 * 2026-12-31 起不再自动回落：没 key 时默认走快递100 网页公开接口（免 key 真实数据），
 * 查不到就如实返回 no_track/not_found，绝不编造承运商/轨迹。本文件只留做离线验收。
 *
 * 行为按单号末尾数字分档，覆盖设计稿要验收的每种卡面：
 *   末位 0/1/2 → 运输中      末位 3/4 → 派送中
 *   末位 5/6   → 待取件（丰巢，带取件码与免费保管到期）
 *   末位 7/8   → 已签收      末位 9 → 异常（柜机超时未取）
 *
 * **每次查询都往前走一步**（节点时间相对「上次查询」推进），所以验收时能真的看到
 * 「事件驱动扫描 → 状态变化 → 主对话推卡」的完整链路，而不是一张静态假数据。
 * 「走一步」的记录靠内存里的一张表（重启后从最早阶段重来，演示够用）。
 *
 * 任何末位都会带上设计稿里的字段：承运商、运单号、最新节点坐标、快递员、柜机。
 * 卡片/推送/动态页都会如实标 `fixture` 来源，不冒充真实物流。
 */
import type { ParcelQueryResult } from "./kuaidi100-client.js";
import type { ParcelTrackingProvider } from "./provider.js";
import type { ParcelStatus } from "./parcel-status.js";
import type { ParcelCourier, ParcelNode } from "./parcel-record.js";

type Stage = { status: ParcelStatus; text: string; area: string; lat: number; lng: number };

/** 一条完整轨迹的走向（运输 → 派送 → 入柜 → 签收），按单号末位截取到某一阶段 */
const JOURNEY: Stage[] = [
  { status: "collected", text: "【深圳】【南山区】顺丰速运 已收取快件", area: "深圳市南山区", lat: 22.5333, lng: 113.9306 },
  { status: "in_transit", text: "【深圳】快件已到达 深圳南山集散点", area: "深圳市南山区", lat: 22.5431, lng: 113.9344 },
  { status: "in_transit", text: "【广州】快件已到达 广州转运中心，准备发往目的地", area: "广州市白云区", lat: 23.1291, lng: 113.2644 },
  { status: "out_for_delivery", text: "【杭州】快件正在派送中，快递员：李师傅，电话 138****6688", area: "杭州市西湖区", lat: 30.2594, lng: 120.1304 },
  { status: "awaiting_pickup", text: "【杭州】快件已投递至 丰巢快递柜（西溪谷商务中心店），取件码 8-2-3010", area: "杭州市西湖区", lat: 30.2712, lng: 120.1288 },
  { status: "delivered", text: "【杭州】快件已签收，签收人：本人", area: "杭州市西湖区", lat: 30.2712, lng: 120.1288 },
];

const COURIER: ParcelCourier = { name: "李师傅", phone: "13800006688", station: "顺丰西湖营业点" };

/** 某单号当前在第几个阶段（内存游标） */
const cursor = new Map<string, number>();

function stageIndexFor(num: string): number {
  const last = Number(num.replace(/\D/g, "").slice(-1));
  if (!Number.isFinite(last)) return 2;
  if (last <= 2) return 2; // 运输中
  if (last <= 4) return 3; // 派送中
  if (last <= 6) return 4; // 待取件
  if (last <= 8) return 5; // 已签收
  return 3; // 异常：停在派送阶段（见下方额外节点）
}

function isoAt(base: number, minutesAgo: number): string {
  return new Date(base - minutesAgo * 60_000).toISOString();
}

/** 造一份轨迹：截止到第 `upto` 阶段（新→旧） */
function buildJourney(num: string, now: number): { status: ParcelStatus; nodes: ParcelNode[]; upto: number } {
  const target = stageIndexFor(num);
  const prev = cursor.get(num) ?? -1;
  // 演示节奏：每次查询往前推一站，到目标阶段为止。登记后立刻查询只看到一站，
  // 后台扫描再推进——这样「事件驱动扫描 → 状态变化 → 主对话推卡」是真的能验收的。
  const upto = Math.min(target, prev + 1);
  cursor.set(num, upto);
  const nodes: ParcelNode[] = [];
  for (let i = upto; i >= 0; i -= 1) {
    const s = JOURNEY[i]!;
    nodes.push({
      at: isoAt(now, (upto - i) * 42 + 8),
      text: s.text,
      status: s.status,
      area: s.area,
      lat: s.lat,
      lng: s.lng,
    });
  }
  const lastDigit = Number(num.replace(/\D/g, "").slice(-1));
  if (lastDigit === 9) {
    // 异常档：柜机超时未取
    nodes.unshift({
      at: isoAt(now, 3),
      text: "【杭州】快件在丰巢快递柜超时未取，请尽快取件或联系快递员",
      status: "exception",
      area: "杭州市西湖区",
      lat: 30.2712,
      lng: 120.1288,
    });
    return { status: "exception", nodes, upto };
  }
  return { status: JOURNEY[upto]!.status, nodes, upto };
}

export type FixtureProviderOptions = { now?: () => number };

export function createFixtureProvider(opts: FixtureProviderOptions = {}): ParcelTrackingProvider {
  const now = opts.now ?? Date.now;
  return {
    name: "fixture",
    isConfigured: () => true,
    async query(input) {
      const num = String(input.num ?? "").trim().toUpperCase();
      if (!num) return { ok: false, error: "not_found", message: "单号为空" };
      const { status, nodes } = buildJourney(num, now());
      return {
        ok: true,
        com: input.com ?? "shunfeng",
        state: status,
        status,
        nodes,
        ...(status === "out_for_delivery" || status === "awaiting_pickup" || status === "exception"
          ? { courier: COURIER }
          : {}),
      };
    },
    async detectCarrier(num) {
      const digits = num.replace(/\D/g, "");
      // 单号形态做一点点「像真的」的区分，其余一律顺丰（演示用）
      if (digits.startsWith("78")) return [{ com: "yuantong", name: "圆通速递" }];
      if (digits.startsWith("43")) return [{ com: "zhongtong", name: "中通快递" }];
      return [{ com: "shunfeng", name: "顺丰速运" }];
    },
  };
}
