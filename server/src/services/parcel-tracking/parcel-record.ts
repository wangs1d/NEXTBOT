/**
 * 快递追踪记录的数据形状（2026-12-13）。
 *
 * 一份记录 = 一个用户盯着的一个单号。全部字段都持久化在
 * `data/parcel-tracking/<actorId>.json`，读路径一律先核对 `actorId`。
 */
import type { ParcelCarrierCode, ParcelStatus } from "./parcel-status.js";

/** 单个物流节点（快递100 的 data 数组一项，裁剪成我们需要的字段） */
export type ParcelNode = {
  /** 节点时刻：ISO 字符串（快递100 给的是 `2026-12-13 15:04:05`，统一成 ISO） */
  at: string;
  /** 节点原文（快递100 的 context） */
  text: string;
  /** 该节点状态（快递100 的 status，覆盖式状态；可能缺省） */
  status?: ParcelStatus;
  /** 节点所属网点/地区（快递100 的 areaName） */
  area?: string;
  /** 节点经纬度（快递100 的 areaCenter：`lat,lng` 字符串转出来的） */
  lat?: number;
  lng?: number;
};

/** 快递员信息（快递100 的 courierInfo；只在小件派送阶段有） */
export type ParcelCourier = {
  name?: string;
  phone?: string;
  /** 网点名（快递100 的 courierInfo 里可能带） */
  station?: string;
};

/** 柜机 / 驿站信息（从节点文本与被动短信里抽出来） */
export type ParcelLocker = {
  /** 柜机或驿站名，如「丰巢快递柜」「菜鸟驿站」 */
  name?: string;
  /** 地址线索（短信里的「XX小区北门」之类） */
  address?: string;
  /** 免费保管时长（文本推断，如「免费保管 2 天」） */
  freeDays?: number;
  /** 免费保管到期时刻（ISO） */
  freeUntil?: string;
};

/** 最后一次查询的结果摘要（诊断与界面提示用） */
export type ParcelLastQuery = {
  at: string;
  /** 类型化结果：ok / need_phone / no_track / rate_limited / balance_exhausted / error */
  result: string;
  /** 错误码或提示（result != ok 时） */
  message?: string;
};

/** 一条被盯着的运单 */
export type ParcelTrackingRecord = {
  /** 冗余归属：读路径一律按它过滤（2026-12-13 账号隔离） */
  actorId: string;
  /** 单号（小写无空格归一后的键） */
  trackingNo: string;
  /** 用户原样输入的单号（展示用） */
  displayNo: string;
  /** 快递100 承运商代号（空 = 尚未识别，查询时走智能识别） */
  carrierCode: ParcelCarrierCode | null;
  /** 承运商展示名 */
  carrierName: string | null;
  status: ParcelStatus;
  /** 状态最近一次变化的时刻 ms（推送判定「这是不是新变化」按它） */
  statusChangedAt: number;
  /** 已推送过的状态（每个状态只推一次；账号在 dedupKey 里另带） */
  pushedStatuses: ParcelStatus[];
  /** 时间轴（新→旧） */
  nodes: ParcelNode[];
  /** 最新节点坐标（地图卡用；算不出就不填） */
  latestLat?: number;
  latestLng?: number;
  /** 取件码（短信/通知抽出来的；快递100 的轨迹文本里也有，取最近一个） */
  pickupCode?: string | null;
  /** 已取件时刻 ms（用户点「已取件」写入；有值 = 不需要再盯了） */
  pickedUpAt?: number | null;
  locker?: ParcelLocker;
  courier?: ParcelCourier;
  /** 用户登记时补的收/寄件人手机号后四位（顺丰/中通必须） */
  phoneTail?: string | null;
  /** 下次该查的时刻 ms（事件驱动扫描的核心字段） */
  nextScanAt: number;
  /** 当日已查询次数（按本地日期，跨天归零） */
  dailyQueries: number;
  /** 次数所属的本地日期键 YYYY-MM-DD */
  dailyKey: string;
  lastQuery?: ParcelLastQuery;
  /** 状态变了但还没推出去（推送失败时留着重试） */
  pendingPush?: { status: ParcelStatus; at: number } | null;
  createdAt: number;
  updatedAt: number;
  /** 来源：chat = 对话里登记，sms = 短信，notification = 手机通知，email = 邮件 */
  source: "chat" | "sms" | "notification" | "email" | "manual";
  /** 关联的台账条目 id（有则「已取件」时一并划掉台账） */
  ledgerEntryId?: string | null;
};

/** 每个用户的设置 */
export type ParcelTrackingSettings = {
  /** 默认手机号后四位（登记单号时没给就用它） */
  phoneTail?: string | null;
};

/** 一个用户一个文件 */
export type ParcelTrackingState = {
  version: 1;
  actorId: string;
  settings: ParcelTrackingSettings;
  records: ParcelTrackingRecord[];
};

/**
 * 给客户端/HTTP 用的投影（字段精简、时间统一 ISO，单号与坐标原样）。
 * 动态页 `parcels.tracked[]` 与推送卡 `extra.parcel` 共用这一个形状。
 */
export type ParcelTrackedView = {
  trackingNo: string;
  displayNo: string;
  carrierCode: string | null;
  carrierName: string | null;
  status: ParcelStatus;
  statusLabel: string;
  statusChangedAt: string;
  pickupCode: string | null;
  pickedUp: boolean;
  locker: ParcelLocker | null;
  courier: ParcelCourier | null;
  latestLat: number | null;
  latestLng: number | null;
  /** 最新一条节点（一句话，卡面「最新动态」） */
  latestText: string | null;
  /** 最新节点时刻 ISO */
  latestAt: string | null;
  /** 时间轴（新→旧，最多 8 条） */
  timeline: Array<{ at: string; text: string; area?: string }>;
  freeUntil: string | null;
  updatedAt: string;
};
