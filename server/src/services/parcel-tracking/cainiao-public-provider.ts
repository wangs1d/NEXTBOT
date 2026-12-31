/**
 * 菜鸟（淘宝）H5 免登录查询通道（2026-12-31）—— 完全免费、不需要任何 key。
 *
 * 背景：快递100 网页公开接口能查顺丰/圆通/申通/中通等，但对京东物流（jd）永远返回
 * 「查无结果」；京东官网自己的查询接口又强制登录。菜鸟裹裹 H5 的 mtop 网关有一组
 * **免登录**的轨迹接口，覆盖面更广（实测京东物流 JDVD… 单号能拿到完整真实轨迹）：
 *
 *   1. 单号识别  mtop.taobao.logisticsDetailTraceQueryService.queryCpByMailNo
 *                入参 { mailNo } → { result: [{ tpCode, tpName }] }（tpCode 如 JD/SF/ZTO）
 *   2. 轨迹查询  mtop.taobao.logisticstracedetailservice.queryalltrace
 *                入参 { mailNo, cpCode, actor: "RECEIVER", ... } → result[0] 里有
 *                packageStatus（整体状态）与 fullTraceDetail（节点数组，含 time/desc/status/action）
 *
 * 协议要点（与开源实现 kuaidi-skill 的免登录部分一致）：
 *   - 网关 https://h5api.m.taobao.com/h5/<api 小写>/<version>/?...
 *   - appKey=12574478 是淘宝 H5 公共 appKey；sign = md5(`${_m_h5_tk_token}&${t}&${appKey}&${data}`)
 *   - 首次请求没有 _m_h5_tk 会返回 FAIL_SYS_TOKEN_EMPTY 并在 Set-Cookie 下发 token，
 *     带上 cookie 用新 token 重签重试即可；
 *   - TRAFFIC_LIMIT / RGV587 等风控 → 映射为 rate_limited，不抛出。
 *
 * 注意：
 *   - tpName 对京东物流给的是「其他物流」，展示名按 tpCode 映射（jd → 京东物流），
 *     映射不到才退回 tpName；绝不猜别家。
 *   - 识别不到承运商 / 轨迹为空 → not_found / no_track（如实告知，不编造）。
 */
import { createHash } from "node:crypto";

import {
  kuaidi100TimeToIso,
  refineDeliveredByPickupHint,
  type ParcelAutoNumberCandidate,
  type ParcelQueryResult,
} from "./kuaidi100-client.js";
import type { ParcelNode, ParcelCourier } from "./parcel-record.js";
import type { ParcelStatus } from "./parcel-status.js";
import type { ParcelTrackingProvider } from "./provider.js";

export type CainiaoPublicConfig = {
  /** 网关根（默认 https://h5api.m.taobao.com；测试注入假服务器用） */
  baseUrl?: string;
  /** 单次请求超时（默认 10s） */
  timeoutMs?: number;
  /** 注入 md5 签名（测试用；默认 node:crypto） */
  sign?: (raw: string) => string;
};

const DEFAULT_HOST = "https://h5api.m.taobao.com";
const APP_KEY = "12574478";
const UA =
  "Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36";
const REFERER = "https://h5.m.taobao.com/";

const API_CP = "mtop.taobao.logisticsDetailTraceQueryService.queryCpByMailNo";
const API_TRACE = "mtop.taobao.logisticstracedetailservice.queryalltrace";

/** 风控/限流标志：命中就映射为 rate_limited，不再盲目重试 */
const RATE_LIMIT_RE = /TRAFFIC_LIMIT|RGV587|FAIL_SYS_ILLEGAL_ACCESS|FAIL_SYS_FLOW_CONTROL|TOO_FREQUENT/i;

type MtopResponse = {
  api?: string;
  ret?: string[];
  data?: unknown;
  [k: string]: unknown;
};

type CpResult = { tpCode?: string; tpName?: string };
type TraceNode = {
  time?: string;
  desc?: string;
  standerdDesc?: string;
  statusDesc?: string;
  status?: string;
  action?: string;
  facilityName?: string;
  facility?: string;
  city?: string;
  [k: string]: unknown;
};
type TracePackage = {
  mailNo?: string;
  packageStatus?: {
    statusCode?: string;
    status?: string;
    newStatusCode?: string;
    newStatusDesc?: string;
    desc?: string;
  };
  cp?: { tpCode?: string; tpName?: string; cpLogUrl?: string };
  /** 包裹当前所在城市（如「黔西南州」） */
  currentAddress?: string;
  serviceProvider?: { providerName?: string; mobilePhone?: string; typeDesc?: string };
  fullTraceDetail?: TraceNode[];
};

/** tpCode → 我们系统内统一承运商代号（与快递100 的 com 对齐，卡片配色/名称表按它查） */
const CP_CODE_MAP: Record<string, { com: string; name: string }> = {
  JD: { com: "jd", name: "京东物流" },
  SF: { com: "shunfeng", name: "顺丰速运" },
  ZTO: { com: "zhongtong", name: "中通快递" },
  YTO: { com: "yuantong", name: "圆通速递" },
  STO: { com: "shentong", name: "申通快递" },
  YD: { com: "yunda", name: "韵达快递" },
  EMS: { com: "ems", name: "邮政EMS" },
  YZPY: { com: "youzhengguonei", name: "邮政快递包裹" },
  JTSD: { com: "jtexpress", name: "极兔速递" },
  DBL: { com: "debangkuaidi", name: "德邦快递" },
  DOP: { com: "debangkuaidi", name: "德邦快递" },
  HTKY: { com: "huitongkuaidi", name: "百世快递" },
  TTKDEX: { com: "tiantian", name: "天天快递" },
};

function mapCp(codeRaw: string | undefined, nameRaw?: string): { com: string; name: string } {
  const code = String(codeRaw ?? "").trim();
  const mapped = CP_CODE_MAP[code.toUpperCase()];
  if (mapped) return mapped;
  const name = String(nameRaw ?? "").trim();
  return { com: code.toLowerCase(), name: name || code || "快递" };
}

/** 状态归一：优先看 packageStatus 的结构化码，再看中文文案 */
export function mapCainiaoStatus(input: {
  statusCode?: string;
  status?: string;
  newStatusCode?: string;
  newStatusDesc?: string;
}): ParcelStatus | null {
  const codes = `${input.statusCode ?? ""} ${input.newStatusCode ?? ""}`.toUpperCase();
  if (/TMS_SIGN|::SIGN|SIGNED/.test(codes) || /已签收|签收/.test(input.status ?? "")) return "delivered";
  if (/DELIVERING|TMS_DELIVER/.test(codes) || /派送|派件/.test(input.status ?? "")) return "out_for_delivery";
  if (/RETURN|REJECT/.test(codes) || /退回|拒收/.test(input.status ?? "")) return "returned";
  if (/EXCEPTION|LOST/.test(codes) || /异常|疑难|丢件/.test(input.status ?? "")) return "exception";
  if (/TMS_ACCEPT|ACCEPT/.test(codes) || /已揽收|已揽件|已收取/.test(input.status ?? "")) return "collected";
  if (/PICKUP|CABINET|STATION_PROXY|待取件/.test(codes) || /待取件|待取|已入柜|已代收/.test(input.status ?? "")) {
    return "awaiting_pickup";
  }
  if (/TRANSPORT|STATION_IN|STATION_OUT|TRANSIT/.test(codes) || /运输中|中转|发往|离开|到达/.test(input.status ?? "")) {
    return "in_transit";
  }
  if (/待揽收|已下单|待发货/.test(input.status ?? "")) return "pending";
  return null;
}

/** 单个节点的状态（菜鸟节点 status 是 SIGN / ACCEPT / DELIVERING 这类码） */
function mapNodeStatus(n: TraceNode): ParcelStatus | undefined {
  const raw = `${n.status ?? ""} ${n.action ?? ""}`.toUpperCase();
  if (/SIGN/.test(raw)) return "delivered";
  if (/DELIVERING|TMS_DELIVER/.test(raw)) return "out_for_delivery";
  if (/ACCEPT/.test(raw)) return "collected";
  if (/RETURN|REJECT/.test(raw)) return "returned";
  if (/EXCEPTION|LOST/.test(raw)) return "exception";
  if (/STATION_IN|STATION_OUT|TRANSPORT|TRANSIT/.test(raw)) return "in_transit";
  return undefined;
}

async function mtopCall(
  base: string,
  api: string,
  data: Record<string, unknown>,
  cookies: Map<string, string>,
  timeoutMs: number,
  signFn: (raw: string) => string,
  attempts = 4,
): Promise<MtopResponse> {
  const ds = JSON.stringify(data);
  let lastRet = "";
  for (let i = 0; i < attempts; i++) {
    const t = String(Date.now());
    const token = (cookies.get("_m_h5_tk") ?? "").split("_")[0] ?? "";
    const sign = signFn(`${token}&${t}&${APP_KEY}&${ds}`);
    const qs = new URLSearchParams({
      jsv: "2.7.4",
      appKey: APP_KEY,
      t,
      sign,
      api,
      v: "1.0",
      type: "originaljson",
      dataType: "json",
      data: ds,
    });
    const url = `${base}/h5/${api.toLowerCase()}/1.0/?${qs.toString()}`;
    const cookieHeader = [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
    const res = await fetch(url, {
      headers: {
        "user-agent": UA,
        referer: REFERER,
        accept: "application/json, text/plain, */*",
        ...(cookieHeader ? { cookie: cookieHeader } : {}),
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const setCookies = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : [];
    for (const raw of setCookies) {
      const first = raw.split(";")[0] ?? "";
      const eq = first.indexOf("=");
      if (eq > 0) cookies.set(first.slice(0, eq).trim(), first.slice(eq + 1).trim());
    }
    let json: MtopResponse;
    try {
      json = (await res.json()) as MtopResponse;
    } catch {
      // 非 JSON（网关错误页）：重试一次再由上层按网络错误处理
      lastRet = "NON_JSON";
      continue;
    }
    const ret = String(json.ret?.[0] ?? "");
    lastRet = ret;
    if (/TOKEN_EMPTY|TOKEN_EXPIRED|TOKEN_EXOIRED|ILLEGAL_ACCESS/i.test(ret)) continue;
    return json;
  }
  return { ret: [lastRet || "RETRY_EXHAUSTED"] };
}

/** 单号识别：tpCode → 统一代号 + 展示名 */
export async function detectCarrierCainiao(
  cfg: CainiaoPublicConfig,
  num: string,
  cookies = new Map<string, string>(),
): Promise<ParcelAutoNumberCandidate[]> {
  const base = (cfg.baseUrl ?? DEFAULT_HOST).replace(/\/+$/, "");
  const signFn = cfg.sign ?? ((raw: string) => createHash("md5").update(raw).digest("hex"));
  const timeoutMs = cfg.timeoutMs ?? 10_000;
  try {
    const json = await mtopCall(base, API_CP, { mailNo: num }, cookies, timeoutMs, signFn);
    if (!/SUCCESS/i.test(String(json.ret?.[0] ?? ""))) return [];
    const list = ((json.data as { result?: CpResult[] } | undefined)?.result ?? []) as CpResult[];
    const out: ParcelAutoNumberCandidate[] = [];
    for (const item of list) {
      const code = String(item?.tpCode ?? "").trim();
      if (!code) continue;
      const mapped = mapCp(code, item?.tpName);
      if (!out.some((x) => x.com === mapped.com)) out.push(mapped);
    }
    return out;
  } catch {
    return [];
  }
}

export async function queryCainiaoPublic(
  cfg: CainiaoPublicConfig,
  input: { com: string; num: string },
  cookies = new Map<string, string>(),
): Promise<ParcelQueryResult> {
  const base = (cfg.baseUrl ?? DEFAULT_HOST).replace(/\/+$/, "");
  const signFn = cfg.sign ?? ((raw: string) => createHash("md5").update(raw).digest("hex"));
  const timeoutMs = cfg.timeoutMs ?? 10_000;
  let cpCode = String(input.com ?? "").trim();
  const cpMapped = mapCp(cpCode);
  // 我们系统内的小写代号（jd/sf…）→ 菜鸟 tpCode（JD/SF…）：反查映射表
  const reverse = Object.entries(CP_CODE_MAP).find(([, v]) => v.com === cpMapped.com.toLowerCase());
  if (reverse) cpCode = reverse[0];

  let trace: MtopResponse;
  try {
    trace = await mtopCall(
      base,
      API_TRACE,
      {
        mailNo: input.num,
        cpCode,
        actor: "RECEIVER",
        isShowAllDetail: true,
        isShowExceptionDetail: true,
        isShowExpressMan: true,
        isShowConsignDetail: true,
        isShowDeliveryProgress: true,
        isShowStationProxyOrder: true,
        isShowServiceProvider: true,
        isStandard: true,
        isUnique: true,
        ignoreInvalidNode: true,
      },
      cookies,
      timeoutMs,
      signFn,
    );
  } catch (err) {
    return { ok: false, error: "network", message: err instanceof Error ? err.message : String(err) };
  }

  const ret = String(trace.ret?.[0] ?? "");
  if (!/SUCCESS/i.test(ret)) {
    if (RATE_LIMIT_RE.test(ret)) {
      return { ok: false, error: "rate_limited", message: "菜鸟查询通道限流，稍后再查" };
    }
    if (/TOKEN|RETRY_EXHAUSTED|NON_JSON/.test(ret)) {
      return { ok: false, error: "network", message: `菜鸟网关认证失败（${ret || "无返回"}）` };
    }
    return { ok: false, error: "not_found", message: `菜鸟查不到该单号（${ret || "无返回"}）` };
  }

  const result = ((trace.data as { result?: TracePackage[] } | undefined)?.result ?? []) as TracePackage[];
  const pkg = result[0];
  if (!pkg) return { ok: false, error: "no_track", message: "查无轨迹（可能单号有误或尚未揽收）" };

  const rawNodes = Array.isArray(pkg.fullTraceDetail) ? pkg.fullTraceDetail : [];
  const nodes: ParcelNode[] = [];
  for (const n of rawNodes) {
    const at = kuaidi100TimeToIso(n.time);
    const text = String(n.desc ?? n.standerdDesc ?? n.statusDesc ?? "").trim();
    if (!at || !text) continue;
    const st = mapNodeStatus(n);
    const area = String(n.facilityName ?? n.facility ?? n.city ?? "").trim();
    const statusText = String(n.statusDesc ?? "").trim();
    nodes.push({
      at,
      text,
      ...(st ? { status: st } : {}),
      ...(area ? { area } : {}),
      ...(statusText ? { statusText } : {}),
    });
  }
  nodes.sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
  if (nodes.length === 0) {
    return { ok: false, error: "no_track", message: "查无轨迹（可能单号有误或尚未揽收）" };
  }

  const ps = pkg.packageStatus ?? {};
  const topStatus =
    mapCainiaoStatus({
      statusCode: ps.statusCode,
      status: ps.status,
      newStatusCode: ps.newStatusCode,
      newStatusDesc: ps.newStatusDesc,
    }) ??
    nodes[0]?.status ??
    "in_transit";
  const status = refineDeliveredByPickupHint(
    topStatus,
    nodes.slice(0, 3).map((x) => x.text),
  );

  const sp = pkg.serviceProvider;
  const courier: ParcelCourier | undefined =
    sp && (sp.providerName || sp.mobilePhone)
      ? { ...(sp.providerName ? { name: String(sp.providerName) } : {}), ...(sp.mobilePhone ? { phone: String(sp.mobilePhone) } : {}) }
      : undefined;

  const com = mapCp(pkg.cp?.tpCode ?? cpCode, pkg.cp?.tpName).com;
  const carrierLogo = String(pkg.cp?.cpLogUrl ?? "").trim();
  const currentCity = String(pkg.currentAddress ?? "").trim();
  return {
    ok: true,
    com,
    state: String(ps.statusCode ?? ""),
    status,
    nodes,
    ...(courier ? { courier } : {}),
    ...(carrierLogo ? { carrierLogo } : {}),
    ...(currentCity ? { currentCity } : {}),
  };
}

export function createCainiaoPublicProvider(cfg: CainiaoPublicConfig = {}): ParcelTrackingProvider {
  const norm: CainiaoPublicConfig = { ...cfg, baseUrl: (cfg.baseUrl ?? DEFAULT_HOST).replace(/\/+$/, "") };
  return {
    name: "cainiao_public",
    isConfigured: () => true,
    async query(input) {
      const cookies = new Map<string, string>();
      let com = String(input.com ?? "").trim();
      if (!com) {
        const candidates = await detectCarrierCainiao(norm, input.num, cookies);
        const first = candidates[0];
        if (!first) {
          return { ok: false, error: "not_found", message: "认不出是哪家快递（请告诉我快递公司），或这不是快递运单号" };
        }
        com = first.com;
      }
      const r = await queryCainiaoPublic(norm, { com, num: input.num }, cookies);
      return r.ok ? { ...r, com: r.com || com } : r;
    },
    async detectCarrier(num) {
      return detectCarrierCainiao(norm, num);
    },
  };
}
