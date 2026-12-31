/**
 * 按 env 选数据源（2026-12-13，2026-12-31 改）。
 *
 *   PARCEL_TRACKING_DISABLED=1         → 关闭（null，追踪服务不发任何请求）
 *   PARCEL_TRACKING_PROVIDER=fixture   → 离线演示（仅显式指定时才用；**不再自动回落**）
 *   PARCEL_TRACKING_PROVIDER=kuaidi100 → 强制官方 poll API（缺 key 时 isConfigured()=false → not_configured）
 *   PARCEL_TRACKING_PROVIDER=public    → 强制快递100 网页公开接口（免 key）
 *   PARCEL_TRACKING_PROVIDER=cainiao   → 强制菜鸟 H5 免登录接口（免 key，覆盖京东物流）
 *   PARCEL_TRACKING_PROVIDER=auto/缺省 → 有 key 用官方 poll；没 key 用免 key 免费链
 *                                        （菜鸟 H5 免登录 → 失败/查不到时再试快递100 网页公开接口）
 *
 * 2026-12-31 变化：以前 auto 且没 key 会回落到 fixture 演示源——但那会编造承运商/轨迹
 * （用户看到「顺丰速运 已揽收」以为是真物流）。现在没 key 只走**真实**的免 key 公开通道；
 * 查不到就如实返回 no_track / not_found，绝不伪造。fixture 只保留给显式
 * `PARCEL_TRACKING_PROVIDER=fixture` 做离线验收。
 */
import { isKuaidi100Configured, queryKuaidi100, autoDetectCarrier, type Kuaidi100Config } from "./kuaidi100-client.js";
import { createFixtureProvider } from "./fixture-provider.js";
import { createKuaidi100PublicProvider } from "./kuaidi100-public-provider.js";
import { createCainiaoPublicProvider } from "./cainiao-public-provider.js";
import type { ParcelQueryResult } from "./kuaidi100-client.js";
import type { ParcelTrackingProvider } from "./provider.js";

export type ProviderEnv = {
  disabled?: string;
  provider?: string;
  customer?: string;
  key?: string;
  baseUrl?: string;
  /** 网页公开接口根（默认 https://www.kuaidi100.com） */
  publicBaseUrl?: string;
  /** 菜鸟 H5 网关根（默认 https://h5api.m.taobao.com） */
  cainiaoBaseUrl?: string;
  now?: () => number;
};

/** 两条免 key 通道的「错误谁更具体」排序：需要手机号 > 限流 > 余额 > 无轨迹 > 查无此单 > 网络 */
const ERROR_WEIGHT: Record<string, number> = {
  need_phone: 6,
  rate_limited: 5,
  balance_exhausted: 4,
  no_track: 3,
  not_found: 2,
  network: 1,
  not_configured: 0,
  disabled: 0,
};

function moreInformative(a: ParcelQueryResult, b: ParcelQueryResult): ParcelQueryResult {
  if (a.ok) return a;
  if (b.ok) return b;
  return (ERROR_WEIGHT[b.error] ?? 0) > (ERROR_WEIGHT[a.error] ?? 0) ? b : a;
}

/**
 * 免 key 免费链：先菜鸟 H5 免登录（覆盖京东物流等），查不到/认不出再试快递100 网页公开接口。
 * 两个通道都查不到时返回语义更具体的那条错误，不编造。
 */
export function createFreeParcelChainProvider(opts: {
  publicBaseUrl?: string;
  cainiaoBaseUrl?: string;
}): ParcelTrackingProvider {
  const cainiao = createCainiaoPublicProvider(opts.cainiaoBaseUrl ? { baseUrl: opts.cainiaoBaseUrl } : {});
  const kuaidi100Public = createKuaidi100PublicProvider(opts.publicBaseUrl ? { baseUrl: opts.publicBaseUrl } : {});
  return {
    name: "cainiao_public",
    isConfigured: () => true,
    async query(input) {
      const first = await cainiao.query(input);
      if (first.ok) return first;
      // 菜鸟明确需要手机号/被限流：先如实返回，别浪费另一通道的配额
      if (first.error === "need_phone" || first.error === "rate_limited") return first;
      const second = await kuaidi100Public.query(input);
      return moreInformative(first, second);
    },
    async detectCarrier(num) {
      const a = await cainiao.detectCarrier(num);
      if (a.length) return a;
      return kuaidi100Public.detectCarrier(num);
    },
  };
}

export function resolveParcelTrackingProvider(env: ProviderEnv): ParcelTrackingProvider | null {
  if ((env.disabled ?? "").trim() === "1") return null;
  const choice = (env.provider ?? "auto").trim().toLowerCase();
  const cfg: Kuaidi100Config = {
    customer: (env.customer ?? "").trim(),
    key: (env.key ?? "").trim(),
    ...(env.baseUrl ? { baseUrl: env.baseUrl } : {}),
  };
  const publicCfg = env.publicBaseUrl ? { baseUrl: env.publicBaseUrl } : {};
  const cainiaoCfg = env.cainiaoBaseUrl ? { baseUrl: env.cainiaoBaseUrl } : {};
  if (choice === "fixture") return createFixtureProvider({ ...(env.now ? { now: env.now } : {}) });
  if (choice === "public" || choice === "kuaidi100_public") return createKuaidi100PublicProvider(publicCfg);
  if (choice === "cainiao" || choice === "cainiao_public") return createCainiaoPublicProvider(cainiaoCfg);
  if (choice === "kuaidi100") {
    // 强制官方 poll：没 key 时保留「未配置」的真实反馈
    return createKuaidi100Provider(cfg);
  }
  // auto / 缺省 / 未知值：有 key 用官方 poll，没 key 用免 key 免费链（真实数据）
  if (isKuaidi100Configured(cfg)) return createKuaidi100Provider(cfg);
  return createFreeParcelChainProvider({
    ...(env.publicBaseUrl ? { publicBaseUrl: env.publicBaseUrl } : {}),
    ...(env.cainiaoBaseUrl ? { cainiaoBaseUrl: env.cainiaoBaseUrl } : {}),
  });
}

export function createKuaidi100Provider(cfg: Kuaidi100Config): ParcelTrackingProvider {
  return {
    name: "kuaidi100",
    isConfigured: () => isKuaidi100Configured(cfg),
    async query(input) {
      if (!input.com) {
        // 不知道是哪家：先智能识别，取第一个候选；认不出如实返回
        const candidates = await autoDetectCarrier(cfg, input.num);
        const first = candidates[0];
        if (!first) return { ok: false, error: "not_found", message: "认不出是哪家快递，请告诉我快递公司" };
        const r = await queryKuaidi100(cfg, { com: first.com, num: input.num, phone: input.phone ?? null });
        return r.ok ? { ...r, com: first.com } : r;
      }
      return queryKuaidi100(cfg, { com: input.com, num: input.num, phone: input.phone ?? null });
    },
    async detectCarrier(num) {
      return autoDetectCarrier(cfg, num);
    },
  };
}

/** 从 process.env 读一份（装配层调用一次即可） */
export function resolveParcelTrackingProviderFromEnv(
  source: NodeJS.ProcessEnv = process.env,
  now?: () => number,
): ParcelTrackingProvider | null {
  return resolveParcelTrackingProvider({
    disabled: source.PARCEL_TRACKING_DISABLED,
    provider: source.PARCEL_TRACKING_PROVIDER,
    customer: source.KUAIDI100_CUSTOMER,
    key: source.KUAIDI100_KEY,
    ...(source.KUAIDI100_BASE_URL ? { baseUrl: source.KUAIDI100_BASE_URL } : {}),
    ...(source.KUAIDI100_PUBLIC_BASE_URL ? { publicBaseUrl: source.KUAIDI100_PUBLIC_BASE_URL } : {}),
    ...(source.CAINIAO_PUBLIC_BASE_URL ? { cainiaoBaseUrl: source.CAINIAO_PUBLIC_BASE_URL } : {}),
    ...(now ? { now } : {}),
  });
}
