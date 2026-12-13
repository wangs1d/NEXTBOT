/**
 * 快递统一状态词表（2026-12-13）。
 *
 * 快递100 的 `state`（0/1/2/3/5/6/501/205…）是它自己的口径，而且同一件事在不同
 * 承运商/接口版本里数字还可能微调。对外（存储、推送、动态页、工具回执）一律只用
 * 下面这八个词——渲染、扫描节奏、推送判定都按这八个词写，映射只发生在入口
 * （kuaidi100-client.ts）与被动文本推断（parcel-text-signals.ts）两处。
 *
 * 另外「已取件」不是一个 state 而是一个**标记**（pickedUpAt）：快递100 永远不知道
 * 用户是几点把柜子里的包裹拿走的，这件事只有用户点「已取件」才知道。
 */

export const PARCEL_STATUSES = [
  /** 已下单/待揽收：只有单号，还没有揽收记录 */
  "pending",
  /** 已揽收 */
  "collected",
  /** 运输中（含到达网点、分拣） */
  "in_transit",
  /** 派送中（快递员在路上） */
  "out_for_delivery",
  /** 已入柜 / 已到驿站，等用户去取 */
  "awaiting_pickup",
  /** 已签收（本人或代收） */
  "delivered",
  /** 退回中 / 已退回 */
  "returned",
  /** 异常（疑难件、柜机超时未取、丢件等） */
  "exception",
] as const;

export type ParcelStatus = (typeof PARCEL_STATUSES)[number];

/** 状态中文名（卡片/通知/动态页共用一套，别再各写各的） */
export const PARCEL_STATUS_LABEL: Record<ParcelStatus, string> = {
  pending: "待揽收",
  collected: "已揽收",
  in_transit: "运输中",
  out_for_delivery: "派送中",
  awaiting_pickup: "待取件",
  delivered: "已签收",
  returned: "退回",
  exception: "异常",
};

/**
 * 状态推进顺序（越大越靠后）。
 *
 * 用途有两个：
 *   1. 防止被动信号把状态往回推——「已签收」的短信之后又来一条缓存里的
 *      「运输中」，不能把已签收改回运输中；
 *   2. 推送判定：只有**推进**或**异常/退回**才值得开口，同状态只是时间戳变了不推。
 *
 * 注意 awaiting_pickup 与 delivered 谁在前取决于用户取没取：快递100 的「已签收」
 * 对柜机件往往就是「已入柜」，所以 awaiting_pickup(4) 与 delivered(5) 之间
 * **允许双向**（见 isParcelStatusRegression），seq 只对「物流进度」这一段生效。
 */
export const PARCEL_STATUS_SEQ: Record<ParcelStatus, number> = {
  pending: 0,
  collected: 1,
  in_transit: 2,
  out_for_delivery: 3,
  awaiting_pickup: 4,
  delivered: 5,
  returned: 6,
  exception: 6,
};

/** 终态：不再扫描、不再推送（退回还要再多说一次，由推送层单独处理） */
export const TERMINAL_PARCEL_STATUSES: readonly ParcelStatus[] = ["delivered", "returned"];

/** 这条运单是否还需要后台盯着（终态 + 已取件后都不用了） */
export function isParcelTrackingDone(input: {
  status: ParcelStatus;
  pickedUpAt?: number | null;
}): boolean {
  if (input.pickedUpAt) return true;
  return TERMINAL_PARCEL_STATUSES.includes(input.status);
}

/**
 * 状态是否「往回走了」（被动信号用）。规则：
 *   - exception / returned 永远接受（它们表达的是异常结果，不看序号）；
 *   - awaiting_pickup ↔ delivered 互转接受（柜机件「已签收=已入柜」，取件后也可能回写）；
 *   - 其余按 seq：新状态序号 ≥ 旧状态序号才接受。
 */
export function isParcelStatusRegression(prev: ParcelStatus, next: ParcelStatus): boolean {
  if (prev === next) return false;
  if (next === "exception" || next === "returned") return false;
  if (prev === "exception" || prev === "returned") return prev === "returned" && next !== "delivered";
  if (
    (prev === "awaiting_pickup" && next === "delivered") ||
    (prev === "delivered" && next === "awaiting_pickup")
  ) {
    return false;
  }
  return PARCEL_STATUS_SEQ[next] < PARCEL_STATUS_SEQ[prev];
}

/** 宽松解析：任意字符串 → ParcelStatus；不认识返回 null（调用方决定兜底） */
export function normalizeParcelStatus(raw: unknown): ParcelStatus | null {
  const s = String(raw ?? "").trim().toLowerCase();
  if (!s) return null;
  return (PARCEL_STATUSES as readonly string[]).includes(s) ? (s as ParcelStatus) : null;
}

/** 承运商代号（快递100 的 `com`）：顺丰/中通等必须补手机号后四位 */
export type ParcelCarrierCode = string;

/** 需要收/寄件人手机号后四位才能查到轨迹的承运商（快递100 规则） */
export const CARRIERS_REQUIRING_PHONE: readonly ParcelCarrierCode[] = ["shunfeng", "zhongtong"];

/**
 * 承运商展示信息：名称 + 中文简写 + 品牌色。
 *
 * 计划要求「承运商用色块 + 简写，不引入图片资源」——色块里的字就是代码里这张表的
 * `short` 字段，客户端只认色值 hex + 两个字，不靠图片也不靠品牌 logo。
 */
export type ParcelCarrierStyle = { name: string; short: string; color: string };

const CARRIER_STYLES: Record<string, ParcelCarrierStyle> = {
  shunfeng: { name: "顺丰速运", short: "顺丰", color: "#1F2B45" },
  zhongtong: { name: "中通快递", short: "中通", color: "#0E5AA7" },
  yuantong: { name: "圆通速递", short: "圆通", color: "#0C4DA2" },
  yunda: { name: "韵达快递", short: "韵达", color: "#E4031B" },
  shentong: { name: "申通快递", short: "申通", color: "#1A63B5" },
  jd: { name: "京东物流", short: "京东", color: "#E1251B" },
  ems: { name: "邮政EMS", short: "EMS", color: "#00724E" },
  youzhengguonei: { name: "邮政快递包裹", short: "邮政", color: "#00694B" },
  debangkuaidi: { name: "德邦快递", short: "德邦", color: "#0B3D91" },
  jtexpress: { name: "极兔速递", short: "极兔", color: "#E60012" },
  tiantian: { name: "天天快递", short: "天天", color: "#F26722" },
  zhulinguanhao: { name: "菜鸟裹裹", short: "菜鸟", color: "#1E7FE0" },
  huitongkuaidi: { name: "百世快递", short: "百世", color: "#8C1FB8" },
};

/**
 * 承运商样式：先按代号查，查不到再按名称模糊匹配；都没有就给一个中性灰块。
 * 名称里带「顺丰」「中通」等字样的（短信里只有名字没有代号）也能命中。
 */
export function parcelCarrierStyle(
  code?: string | null,
  name?: string | null,
): ParcelCarrierStyle {
  const c = String(code ?? "").trim().toLowerCase();
  if (c && CARRIER_STYLES[c]) return CARRIER_STYLES[c]!;
  const n = String(name ?? "").trim();
  if (n) {
    for (const [key, style] of Object.entries(CARRIER_STYLES)) {
      if (style.name.includes(n) || n.includes(style.short) || key === n.toLowerCase()) return style;
    }
  }
  const label = n || "快递";
  return { name: label, short: label.slice(0, 2) || "快递", color: "#5B6472" };
}
