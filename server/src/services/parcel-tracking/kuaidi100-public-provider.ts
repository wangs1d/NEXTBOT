/**
 * 快递100 网页公开查询通道（2026-12-31）—— 免 key。
 *
 * 背景：收费的 poll API（poll.kuaidi100.com/poll/query.do）要 customer + key 做 MD5 签名，
 * 没配 key 时以前回落到 fixture 演示数据（会编造承运商/轨迹，误导用户）。
 * 实际上快递100 网页端有两个公开接口不需要任何 key：
 *   - 单号识别  GET https://www.kuaidi100.com/autonumber/autoComNum?resultv2=1&text=<单号>
 *                → { auto: [{ comCode, name }] }（认不出时 auto 为空数组，绝不猜）
 *   - 轨迹查询  GET https://www.kuaidi100.com/query?type=<com>&postid=<单号>&temp=<随机>&resultv2=1
 *                → 与 poll 接口同形的 { status, state, message, data: [{time, context, ftime}] }
 *
 * 注意：
 *   - 公开接口对「无轨迹/单号不存在」统一返回 data 里一条 `{context:"查无结果"}`（且 state 可能
 *     仍给 3/ischeck=1），**这不是一条轨迹节点**——必须先拦掉再交给 interpretQueryResponse，
 *     否则会被误判成「已签收」。
 *   - 公开接口可能被限流/弹验证码：统一映射为 rate_limited / network，不抛异常。
 *   - 有 key 时仍优先用官方 poll 通道（稳定），本通道是没 key 时的真实数据来源。
 */
import { interpretQueryResponse, type ParcelAutoNumberCandidate, type ParcelQueryResult } from "./kuaidi100-client.js";
import type { ParcelTrackingProvider } from "./provider.js";

export type Kuaidi100PublicConfig = {
  /** 接口根（默认 https://www.kuaidi100.com；测试注入假服务器用） */
  baseUrl?: string;
  /** 单次请求超时（默认 10s） */
  timeoutMs?: number;
};

const DEFAULT_PUBLIC_BASE = "https://www.kuaidi100.com";
const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36";

/** 「查无结果」这类占位文本：公开接口没有轨迹时拿它充数，不能当节点 */
const NO_RESULT_RE = /(查无结果|无轨迹|暂无轨迹|没有轨迹|暂无数据|查无此单)/;

type PublicNode = { time?: string; context?: string; ftime?: string; status?: string };

type PublicResponse = {
  message?: string;
  nu?: string;
  com?: string;
  status?: string | number;
  state?: string | number;
  ischeck?: string;
  condition?: string;
  data?: PublicNode[] | string;
  courierInfo?: Record<string, unknown> | null;
};

function parseDataArray(data: PublicResponse["data"]): PublicNode[] {
  if (Array.isArray(data)) return data;
  if (typeof data === "string" && data.trim()) {
    try {
      const parsed = JSON.parse(data) as unknown;
      return Array.isArray(parsed) ? (parsed as PublicNode[]) : [];
    } catch {
      return [];
    }
  }
  return [];
}

/** 公开接口的单号识别（免 key）。失败一律空数组（调用方按「认不出」处理，绝不猜）。 */
export async function autoDetectCarrierPublic(
  baseUrl: string | undefined,
  num: string,
  timeoutMs: number = 10_000,
): Promise<ParcelAutoNumberCandidate[]> {
  const base = (baseUrl ?? DEFAULT_PUBLIC_BASE).replace(/\/+$/, "");
  try {
    const url = `${base}/autonumber/autoComNum?resultv2=1&text=${encodeURIComponent(num)}`;
    const res = await fetch(url, {
      headers: { "user-agent": UA, referer: `${base}/`, accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    const json = (await res.json()) as unknown;
    const auto = (json as { auto?: unknown })?.auto;
    if (!Array.isArray(auto)) return [];
    return auto
      .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
      .map((x) => ({
        com: String(x.comCode ?? "").trim(),
        name: String(x.name ?? "").trim(),
      }))
      .filter((x) => x.com.length > 0);
  } catch {
    return [];
  }
}

/** 公开接口的单号查询（免 key） */
export async function queryKuaidi100Public(
  cfg: Kuaidi100PublicConfig,
  input: { com: string; num: string; phone?: string | null },
): Promise<ParcelQueryResult> {
  const base = (cfg.baseUrl ?? DEFAULT_PUBLIC_BASE).replace(/\/+$/, "");
  const qs = new URLSearchParams({
    type: input.com,
    postid: input.num,
    temp: String(Math.random()),
    resultv2: "1",
  });
  if (input.phone) qs.set("phone", input.phone);
  let res: Response;
  try {
    res = await fetch(`${base}/query?${qs.toString()}`, {
      headers: { "user-agent": UA, referer: `${base}/`, accept: "application/json" },
      signal: AbortSignal.timeout(cfg.timeoutMs ?? 10_000),
    });
  } catch (err) {
    return { ok: false, error: "network", message: err instanceof Error ? err.message : String(err) };
  }
  if (!res.ok) {
    return { ok: false, error: "network", message: `HTTP ${res.status}` };
  }
  let json: PublicResponse;
  try {
    json = (await res.json()) as PublicResponse;
  } catch {
    return { ok: false, error: "network", message: "响应不是合法 JSON" };
  }

  const message = String(json.message ?? "").trim();
  // 公开通道特有的拦截：验证码/风控 ↔ 映射为限流，别当网络故障反复重试
  if (/验证码|captcha|验证/i.test(message)) {
    return { ok: false, error: "rate_limited", message: "快递100 要求验证码校验，稍后再查" };
  }
  // 「查无结果」占位（没有轨迹 / 单号查不到）：返回 no_track，保留记录让后台继续盯
  const dataArr = parseDataArray(json.data);
  const hasNoResultPlaceholder =
    dataArr.length === 0 ||
    dataArr.every((n) => NO_RESULT_RE.test(String(n?.context ?? "")));
  if (hasNoResultPlaceholder && String(json.status ?? "") !== "408") {
    // 先让通用解释器处理明显的 408/504/601 等状态码
    const generic = interpretQueryResponse(json as Parameters<typeof interpretQueryResponse>[0]);
    if (!generic.ok) return generic;
    return { ok: false, error: "no_track", message: "查无结果（可能单号有误、尚未揽收或单号不是快递运单号）" };
  }

  const result = interpretQueryResponse(json as Parameters<typeof interpretQueryResponse>[0]);
  return result.ok ? { ...result, com: input.com } : result;
}

export function createKuaidi100PublicProvider(cfg: Kuaidi100PublicConfig = {}): ParcelTrackingProvider {
  const base = (cfg.baseUrl ?? DEFAULT_PUBLIC_BASE).replace(/\/+$/, "");
  const normCfg: Kuaidi100PublicConfig = { ...cfg, baseUrl: base };
  return {
    name: "kuaidi100_public",
    isConfigured: () => true,
    async query(input) {
      const com = String(input.com ?? "").trim();
      if (!com) {
        const candidates = await autoDetectCarrierPublic(base, input.num, cfg.timeoutMs);
        const first = candidates[0];
        if (!first) {
          return { ok: false, error: "not_found", message: "认不出是哪家快递（请告诉我快递公司），或这不是快递运单号" };
        }
        const r = await queryKuaidi100Public(normCfg, { com: first.com, num: input.num, phone: input.phone ?? null });
        return r.ok ? { ...r, com: first.com } : r;
      }
      return queryKuaidi100Public(normCfg, { com, num: input.num, phone: input.phone ?? null });
    },
    async detectCarrier(num) {
      return autoDetectCarrierPublic(base, num, cfg.timeoutMs);
    },
  };
}
