/**
 * 快递100 查询客户端（2026-12-13）。官方文档：poll.kuaidi100.com/poll/query.do。
 *
 * 协议要点（已核对）：
 *   - `POST /poll/query.do`，表单 `customer` / `sign` / `param`；
 *   - `sign = MD5(param + key + customer)`，**大写**；
 *   - `param` 是 JSON 字符串：`{com, num, phone, resultv2:"4", needCourierInfo:"true"}`；
 *   - `param.resultv2=4` 拿新接口（更完整的轨迹字段），`needCourierInfo=true` 带派件员信息；
 *   - 不知道是哪家时用智能单号识别 `POST /autonumber/auto`（参数 `num` / `key`）；
 *   - 顺丰（shunfeng）/中通（zhongtong）必须带收/寄件人手机号后四位，否则 `408`。
 *
 * 错误一律映射成**类型化结果**（ParcelQueryResult），不让上层去认数字：
 *   408 → need_phone      需补手机号后四位（界面提示用户补，补完重查）
 *   500 → no_track        暂无轨迹（登记后可能还没有揽收，稍后重试）
 *   504 → rate_limited    查询频率受限（调用方退避，不计入失败次数）
 *   601 → balance_exhausted 余额耗尽（停扫 + 告警，不要每单都打一次）
 *
 * 没有 key / 没开追踪时这里**一次网络请求都不发**（调用方据此直接返回未配置）。
 */
import { createHash } from "node:crypto";

import type { ParcelNode, ParcelCourier } from "./parcel-record.js";
import type { ParcelStatus } from "./parcel-status.js";

/** 查询参数（与服务端 env 拼装一次，避免每个调用点读 env） */
export type Kuaidi100Config = {
  customer: string;
  key: string;
  /** 接口根（测试注入假服务器用） */
  baseUrl?: string;
  /** 单次请求超时（默认 10s） */
  timeoutMs?: number;
};

/** 类型化查询结果 */
export type ParcelQueryResult =
  | {
      ok: true;
      /** 承运商代号 */
      com: string;
      /** 快递100 原始 state（诊断用） */
      state: string;
      /** 统一状态（已映射） */
      status: ParcelStatus;
      /** 原始节点（新→旧，已归一字段） */
      nodes: ParcelNode[];
      courier?: ParcelCourier;
      /** 承运商品牌 logo（只有菜鸟通道会给） */
      carrierLogo?: string;
      /** 包裹当前所在城市（只有菜鸟通道会给，城市级） */
      currentCity?: string;
    }
  | { ok: false; error: "need_phone"; message: string }
  | { ok: false; error: "no_track"; message: string }
  | { ok: false; error: "rate_limited"; message: string }
  | { ok: false; error: "balance_exhausted"; message: string }
  | { ok: false; error: "not_configured"; message: string }
  | { ok: false; error: "not_found"; message: string }
  | { ok: false; error: "network"; message: string };

/** 智能单号识别结果一项 */
export type ParcelAutoNumberCandidate = { com: string; name: string };

type Kuaidi100Node = {
  time?: string;
  context?: string;
  status?: string;
  areaName?: string;
  areaCenter?: string;
  areaCode?: string;
};

type Kuaidi100Response = {
  message?: string;
  state?: string;
  status?: string;
  data?: Kuaidi100Node[] | string;
  courierInfo?: {
    courierName?: string;
    courierPhone?: string;
    courier?: string;
    deliveryMan?: string;
    deliveryManPhone?: string;
    stationName?: string;
  } | null;
};

const DEFAULT_BASE = "https://poll.kuaidi100.com";
/** 失败后的退避（毫秒）：查询频率受限先退 15 分钟，别立刻再撞 */
export const RATE_LIMIT_BACKOFF_MS = 15 * 60_000;

/**
 * 把快递100 的 `state` 映射成统一状态词表。
 *
 * 文档口径：
 *   0 在途 / 1 揽收 / 2 疑难 / 3 签收 / 5 派送中 / 6 退回 /
 *   501 投柜或驿站（=已入柜，对用户而言「我该去取了」）/ 205 柜机超时未取（环节）
 *
 * 注意 205 出现在 `status`（节点状态）里而不是 `state` 里，所以两处都走这里。
 * 对「已签收」的处理：柜机件的快递100 state 有时直接给 3（签收），此时若轨迹里
 * 有「投柜/丰巢/驿站」字样，按**待取件**处理（用户还没去取）——由调用方用
 * `refineDeliveredByPickupHint` 收口，这里只做纯映射。
 */
export function mapKuaidi100State(raw: unknown): ParcelStatus | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  // "501" / "205" 这类三位数要先判
  switch (s) {
    case "0":
      return "in_transit";
    case "1":
      return "collected";
    case "2":
      return "exception";
    case "3":
      return "delivered";
    case "5":
      return "out_for_delivery";
    case "6":
      return "returned";
    case "501":
      return "awaiting_pickup";
    case "205":
      // 柜机/驿站超时未取：包裹还在那儿，但对用户是异常信号（可能被退回）
      return "exception";
    default:
      return null;
  }
}

/** 轨迹原文里出现这些字样 → 包裹在柜机/驿站里，用户还没取 */
const PICKUP_HINT_RE = /(丰巢|快递柜|智能柜|驿站|自提柜|代收点|菜鸟驿站|自提点)/;

/**
 * 「已签收」但其实是柜机/驿站代收 → 改成待取件。
 * 快递100 对柜机件常报 state=3（签收），可用户根本没见到包裹；若此时没有「已取件」
 * 标记、轨迹里又有柜机字样，就按待取件处理，别把「该去取了」说成「已经签收」。
 */
export function refineDeliveredByPickupHint(
  status: ParcelStatus,
  texts: readonly string[],
): ParcelStatus {
  if (status !== "delivered") return status;
  return texts.some((t) => PICKUP_HINT_RE.test(t)) ? "awaiting_pickup" : status;
}

/** 快递100 给的时间是 `2026-12-13 15:04:05`（本地时间，无时区）→ ISO */
export function kuaidi100TimeToIso(raw: string | undefined): string | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?/.exec(s);
  if (!m) return null;
  const d = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]),
    Number(m[5]),
    Number(m[6] ?? 0),
  );
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/** `areaCenter`：快递100 给 `"lat,lng"`（个别版本给 `"lng,lat"…` 的情况按纬度范围判） */
export function parseAreaCenter(raw: string | undefined): { lat: number; lng: number } | null {
  const s = String(raw ?? "").trim();
  if (!s) return null;
  const parts = s.split(/[,，\s]+/).map((p) => Number(p));
  if (parts.length < 2) return null;
  const [a, b] = parts as [number, number];
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  // 中国境内纬度 3~54、经度 73~136：第一段落在这个范围就按 lat,lng，否则反过来
  if (a >= -90 && a <= 90 && Math.abs(a) <= 54 && Math.abs(b) > 90) return { lat: a, lng: b };
  if (Math.abs(a) > 90) return { lat: b, lng: a };
  return { lat: a, lng: b };
}

/** MD5（大写）。Node 内置 crypto，不引第三方依赖。 */
export function kuaidi100Sign(param: string, key: string, customer: string): string {
  return createHash("md5").update(`${param}${key}${customer}`, "utf8").digest("hex").toUpperCase();
}

export function isKuaidi100Configured(cfg: Partial<Kuaidi100Config> | null | undefined): cfg is Kuaidi100Config {
  return !!cfg && !!String(cfg.customer ?? "").trim() && !!String(cfg.key ?? "").trim();
}

/**
 * 查询单个运单。任何异常都不会抛到调用方——一律是 `{ok:false}` 的类型化结果。
 */
export async function queryKuaidi100(
  cfg: Kuaidi100Config,
  input: { com: string; num: string; phone?: string | null },
): Promise<ParcelQueryResult> {
  if (!isKuaidi100Configured(cfg)) {
    return { ok: false, error: "not_configured", message: "快递查询未配置（缺 KUAIDI100_CUSTOMER / KUAIDI100_KEY）" };
  }
  const base = (cfg.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, "");
  const param = JSON.stringify({
    com: input.com,
    num: input.num,
    ...(input.phone ? { phone: input.phone } : {}),
    resultv2: "4",
    needCourierInfo: "true",
  });
  const sign = kuaidi100Sign(param, cfg.key, cfg.customer);
  const body = new URLSearchParams({ customer: cfg.customer, sign, param }).toString();
  let res: Response;
  try {
    res = await fetch(`${base}/poll/query.do`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body,
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 10_000),
    });
  } catch (err) {
    return { ok: false, error: "network", message: err instanceof Error ? err.message : String(err) };
  }
  if (!res.ok) {
    return { ok: false, error: "network", message: `HTTP ${res.status}` };
  }
  let json: Kuaidi100Response;
  try {
    json = (await res.json()) as Kuaidi100Response;
  } catch {
    return { ok: false, error: "network", message: "响应不是合法 JSON" };
  }
  return interpretQueryResponse(json);
}

/** 把快递100 的响应翻成类型化结果（单测直接喂假响应，不走网络） */
export function interpretQueryResponse(json: Kuaidi100Response): ParcelQueryResult {
  const status = String(json.status ?? "").trim();
  const message = String(json.message ?? "").trim() || "查询失败";
  // 状态字段与 message 双判：有的版本只在 status 里给码，有的只给 message 文案
  if (status === "408" || message === "408" || /手机号/.test(message)) {
    return { ok: false, error: "need_phone", message: message || "需要收/寄件人手机号后四位" };
  }
  if (status === "500" || message === "500" || /无轨迹|暂无轨迹|没有轨迹/.test(message)) {
    return { ok: false, error: "no_track", message: message || "暂无轨迹" };
  }
  if (status === "504" || message === "504" || /频率|限流|超过.*(次|频率)/.test(message)) {
    return { ok: false, error: "rate_limited", message: message || "查询频率受限" };
  }
  if (status === "601" || message === "601" || /余额|充值/.test(message)) {
    return { ok: false, error: "balance_exhausted", message: message || "查询余额已耗尽" };
  }
  // 单号不存在 / 已删除
  if (/不存在|已删除/.test(message)) {
    return { ok: false, error: "not_found", message };
  }
  if (status && status !== "200" && !["0", "1", "2", "3", "5", "6", "501"].includes(status)) {
    return { ok: false, error: "network", message: `快递100 返回 ${status}：${message}` };
  }

  const rawNodes: Kuaidi100Node[] = Array.isArray(json.data)
    ? json.data
    : typeof json.data === "string"
      ? (() => {
          try {
            const parsed = JSON.parse(json.data) as unknown;
            return Array.isArray(parsed) ? (parsed as Kuaidi100Node[]) : [];
          } catch {
            return [];
          }
        })()
      : [];
  const nodes: ParcelNode[] = [];
  for (const n of rawNodes) {
    const at = kuaidi100TimeToIso(n.time);
    const text = String(n.context ?? "").trim();
    if (!at || !text) continue;
    const center = parseAreaCenter(n.areaCenter);
    const nodeStatus = mapKuaidi100State(n.status);
    nodes.push({
      at,
      text,
      ...(nodeStatus ? { status: nodeStatus } : {}),
      ...(n.areaName ? { area: String(n.areaName).trim() } : {}),
      ...(center ? { lat: center.lat, lng: center.lng } : {}),
    });
  }
  // 新→旧（快递100 一般已经这么给，防御性再排一次）
  nodes.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));

  const topStatus = mapKuaidi100State(json.state) ?? nodes[0]?.status ?? "in_transit";
  const refined = refineDeliveredByPickupHint(
    topStatus,
    nodes.slice(0, 3).map((n) => n.text),
  );

  const info = json.courierInfo;
  const courierName = String(info?.courierName ?? info?.courier ?? info?.deliveryMan ?? "").trim();
  const courierPhone = String(info?.courierPhone ?? info?.deliveryManPhone ?? "").trim();
  const station = String(info?.stationName ?? "").trim();
  const courier =
    courierName || courierPhone || station
      ? {
          ...(courierName ? { name: courierName } : {}),
          ...(courierPhone ? { phone: courierPhone } : {}),
          ...(station ? { station } : {}),
        }
      : undefined;

  return {
    ok: true,
    com: "",
    state: String(json.state ?? ""),
    status: nodes.length === 0 ? "pending" : refined,
    nodes,
    ...(courier ? { courier } : {}),
  };
}

/**
 * 智能单号识别：`POST /autonumber/auto`，参数 `num` + `key`。
 * 返回候选承运商（可能多个）；失败一律空数组（调用方按「认不出」处理，绝不猜）。
 */
export async function autoDetectCarrier(
  cfg: Kuaidi100Config,
  num: string,
): Promise<ParcelAutoNumberCandidate[]> {
  if (!isKuaidi100Configured(cfg)) return [];
  const base = (cfg.baseUrl ?? DEFAULT_BASE).replace(/\/+$/, "");
  try {
    const res = await fetch(`${base}/autonumber/auto`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ num, key: cfg.key }).toString(),
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 10_000),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as unknown;
    if (!Array.isArray(json)) return [];
    return json
      .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
      .map((x) => ({
        com: String(x.com ?? "").trim(),
        name: String(x.name ?? "").trim(),
      }))
      .filter((x) => x.com.length > 0);
  } catch {
    return [];
  }
}
