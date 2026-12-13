/**
 * 快递卡构建器（2026-12-13）：`cardType = parcel_tracking`。
 *
 * 三个出口共用这一份：
 *   1. 模型工具 parcel.track / parcel.list 的结果卡（对话里的卡）；
 *   2. 主动推送（ProactiveProposal.card → done 帧里的 pushedCards → 手机端卡片）；
 *   3. 动态页「快递/物流」页（直接用同一批字段，不经卡）。
 *
 * 载荷形状（手机端 features/chat/parcel_tracking_card.dart 按它渲染）：
 *   {
 *     cardType: "parcel_tracking",
 *     cardId:   "parcel_<单号>",
 *     title:    "顺丰快递到了",
 *     extra: {
 *       parcels:   [ParcelTrackedView…],   // 每个运单一张卡的完整数据
 *       timeline:  bool,                   // 是否画节点时间轴（推送/工具卡只画首张）
 *       provider:  "fixture" | "kuaidi100" | null,  // fixture 时卡片上标「演示数据」
 *       hint:      "…"                     // 可选：一句提醒（免费保管到期等）
 *     },
 *     actions: [{ id, label, variant, payload: { cardAction: "local.copy…" } }]
 *   }
 *
 * 按钮动作全是**本地卡内动作**（`local.*`），手机端在 sendCardAction 里拦截执行，
 * 不产生消息、不依赖服务端：
 *   local.copy       复制取件码 / 复制运单号（payload.value）
 *   local.navigate   拉起高德导航到柜机（payload.lat/lng/label；无坐标按柜机名搜索）
 *   local.call       拨打快递员电话（payload.phone）
 *   local.parcelPicked 已取件（走服务端 POST /api/dynamics/parcels/picked）
 */
import type { ParcelTrackedView } from "./parcel-record.js";
import { parcelCarrierStyle, PARCEL_STATUS_LABEL } from "./parcel-status.js";
import type { ParcelTrackingRecord } from "./parcel-record.js";

/** 卡片动作（与手机端 local.* 拦截一一对应） */
export type ParcelCardAction = {
  id: string;
  label: string;
  variant: "primary" | "secondary";
  payload: Record<string, unknown> & { cardAction: string };
};

export type ParcelTrackingCard = {
  cardType: "parcel_tracking";
  cardId: string;
  title: string;
  footer?: string;
  items?: Array<{ text: string }>;
  actions?: ParcelCardAction[];
  extra: {
    parcels: Array<
      ParcelTrackedView & {
        /** 承运商色块（简写 + 品牌色），客户端不引图片资源 */
        badge: { short: string; color: string };
      }
    >;
    timeline: boolean;
    provider: string | null;
    hint?: string;
  };
};

/** 高德 App 的 URI（手机端 local.navigate 用；这里只给坐标与名称） */
export function parcelNavigationPayload(view: ParcelTrackedView): {
  lat?: number;
  lng?: number;
  label: string;
} {
  const label = view.locker?.name || view.locker?.address || `${view.carrierName ?? "快递"}取件点`;
  return {
    ...(view.latestLat != null && view.latestLng != null
      ? { lat: view.latestLat, lng: view.latestLng }
      : {}),
    label,
  };
}

/** 一张卡的按钮：待取件给「复制取件码」「导航去取件」；其余给「联系快递员」「查看物流」 */
export function parcelCardActions(view: ParcelTrackedView): ParcelCardAction[] {
  if (view.status === "awaiting_pickup" && !view.pickedUp) {
    const nav = parcelNavigationPayload(view);
    const actions: ParcelCardAction[] = [];
    if (view.pickupCode) {
      actions.push({
        id: "copy_pickup_code",
        label: "复制取件码",
        variant: "primary",
        payload: { cardAction: "local.copy", value: view.pickupCode, label: "取件码" },
      });
    }
    actions.push({
      id: "navigate_pickup",
      label: "导航去取件",
      variant: actions.length === 0 ? "primary" : "secondary",
      payload: { cardAction: "local.navigate", ...nav },
    });
    return actions;
  }
  const actions: ParcelCardAction[] = [];
  if (view.courier?.phone) {
    actions.push({
      id: "call_courier",
      label: "联系快递员",
      variant: "primary",
      payload: {
        cardAction: "local.call",
        phone: view.courier.phone,
        name: view.courier.name ?? "快递员",
      },
    });
  }
  actions.push({
    id: "view_logistics",
    label: "查看物流",
    variant: actions.length === 0 ? "primary" : "secondary",
    payload: { cardAction: "local.navigate", ...parcelNavigationPayload(view), openLogistics: true },
  });
  return actions;
}

/** 卡片标题：照设计稿口吻（「顺丰快递到了，已经放进楼下的丰巢快递柜」这类由推送文案负责，卡面只给短标题） */
function titleOf(view: ParcelTrackedView): string {
  const carrier = parcelCarrierStyle(view.carrierCode, view.carrierName).name;
  if (view.pickedUp) return `${carrier} 已取件`;
  switch (view.status) {
    case "awaiting_pickup":
      return `${carrier} 到了，凭取件码取件`;
    case "out_for_delivery":
      return `${carrier} 正在派送`;
    case "delivered":
      return `${carrier} 已签收`;
    case "exception":
      return `${carrier} 有异常`;
    case "returned":
      return `${carrier} 已退回`;
    case "collected":
      return `${carrier} 已揽收`;
    case "in_transit":
      return `${carrier} 运输中`;
    default:
      return `${carrier} 待揽收`;
  }
}

function decorate(view: ParcelTrackedView) {
  const style = parcelCarrierStyle(view.carrierCode, view.carrierName);
  return { ...view, badge: { short: style.short, color: style.color } };
}

export type BuildParcelCardOptions = {
  /** 数据源（fixture 时卡上标「演示数据」，不冒充真实物流） */
  provider?: string | null;
  /** 卡片下方的提醒句（免费保管到期、异常说明等） */
  hint?: string;
  /** 是否画节点时间轴（推送卡只画首张） */
  timeline?: boolean;
};

export function buildParcelTrackingCard(
  record: ParcelTrackingRecord,
  opts: BuildParcelCardOptions & { view?: ParcelTrackedView } = {},
): ParcelTrackingCard {
  const view = opts.view;
  return buildParcelTrackingCardFromView(view ?? recordToView(record), opts);
}

/**
 * 直接用投影造卡（动态页/推送都已有投影，不必再转一次）。
 */
export function buildParcelTrackingCardFromView(
  view: ParcelTrackedView,
  opts: BuildParcelCardOptions = {},
): ParcelTrackingCard {
  const statusHint =
    opts.hint ??
    (view.status === "awaiting_pickup" && view.freeUntil
      ? `免费保管到 ${formatFreeUntil(view.freeUntil)}，记得早点去取`
      : view.status === "exception"
        ? (view.latestText ?? "物流有异常，建议联系快递员确认")
        : undefined);
  return {
    cardType: "parcel_tracking",
    cardId: `parcel_${view.trackingNo}`,
    title: titleOf(view),
    ...(view.latestText ? { items: [{ text: view.latestText }] } : {}),
    ...(statusHint ? { footer: statusHint } : {}),
    actions: parcelCardActions(view),
    extra: {
      parcels: [decorate(view)],
      timeline: opts.timeline === true,
      provider: opts.provider ?? null,
      ...(statusHint ? { hint: statusHint } : {}),
    },
  };
}

/** 多个运单：一张卡承载列表（parcel.list 工具卡），首张可带时间轴 */
export function buildParcelTrackingCards(
  records: readonly ParcelTrackingRecord[],
  opts: BuildParcelCardOptions & { views?: ParcelTrackedView[] } = {},
): ParcelTrackingCard[] {
  const views = opts.views ?? records.map((r) => recordToView(r));
  if (views.length === 0) return [];
  const cards = views.map((v, i) =>
    buildParcelTrackingCardFromView(v, { ...opts, timeline: opts.timeline ?? i === 0 }),
  );
  return cards;
}

/** `2026-12-15T12:00:00.000Z` → `12月15日`（本地） */
function formatFreeUntil(iso: string): string {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  return `${d.getMonth() + 1}月${d.getDate()}日`;
}

/** 服务里的投影函数在 parcel-tracking-service 上；这里做一次轻量复制以避免循环依赖 */
function recordToView(r: ParcelTrackingRecord): ParcelTrackedView {
  const style = parcelCarrierStyle(r.carrierCode, r.carrierName);
  const latest = r.nodes[0];
  const withCoord = r.nodes.find((n) => typeof n.lat === "number" && typeof n.lng === "number");
  return {
    trackingNo: r.trackingNo,
    displayNo: r.displayNo || r.trackingNo,
    carrierCode: r.carrierCode,
    carrierName: r.carrierName ?? style.name,
    status: r.status,
    statusLabel: PARCEL_STATUS_LABEL[r.status],
    statusChangedAt: new Date(r.statusChangedAt).toISOString(),
    pickupCode: r.pickupCode ?? null,
    pickedUp: !!r.pickedUpAt,
    locker: r.locker ?? null,
    courier: r.courier ?? null,
    latestLat: r.latestLat ?? withCoord?.lat ?? null,
    latestLng: r.latestLng ?? withCoord?.lng ?? null,
    latestText: latest?.text ?? null,
    latestAt: latest?.at ?? null,
    timeline: r.nodes.slice(0, 8).map((n) => ({
      at: n.at,
      text: n.text,
      ...(n.area ? { area: n.area } : {}),
    })),
    freeUntil: r.locker?.freeUntil ?? null,
    updatedAt: new Date(r.updatedAt).toISOString(),
  };
}
