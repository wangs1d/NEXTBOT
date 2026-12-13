/**
 * 按 env 选数据源（2026-12-13）。
 *
 *   PARCEL_TRACKING_DISABLED=1         → 关闭（null，追踪服务不发任何请求）
 *   PARCEL_TRACKING_PROVIDER=fixture   → 离线演示
 *   PARCEL_TRACKING_PROVIDER=kuaidi100 → 强制真实（缺 key 时 isConfigured()=false）
 *   PARCEL_TRACKING_PROVIDER=auto/缺省 → 有 key 用 kuaidi100，否则 fixture
 *
 * 没 key 时默认回落 fixture 是刻意的：拿不到 key 也能验收两张设计稿；
 * 卡片与推送都会带上 `fixture` 标记，不会让用户以为那是真实物流。
 */
import { isKuaidi100Configured, queryKuaidi100, autoDetectCarrier, type Kuaidi100Config } from "./kuaidi100-client.js";
import { createFixtureProvider } from "./fixture-provider.js";
import type { ParcelTrackingProvider } from "./provider.js";

export type ProviderEnv = {
  disabled?: string;
  provider?: string;
  customer?: string;
  key?: string;
  baseUrl?: string;
  now?: () => number;
};

export function resolveParcelTrackingProvider(env: ProviderEnv): ParcelTrackingProvider | null {
  if ((env.disabled ?? "").trim() === "1") return null;
  const choice = (env.provider ?? "auto").trim().toLowerCase();
  const cfg: Kuaidi100Config = {
    customer: (env.customer ?? "").trim(),
    key: (env.key ?? "").trim(),
    ...(env.baseUrl ? { baseUrl: env.baseUrl } : {}),
  };
  if (choice === "fixture") return createFixtureProvider({ ...(env.now ? { now: env.now } : {}) });
  if (choice === "kuaidi100" || choice === "auto" || choice === "") {
    if (isKuaidi100Configured(cfg)) return createKuaidi100Provider(cfg);
    // auto 且没 key → 演示数据；显式要求 kuaidi100 却没 key → 保留「未配置」的真实反馈
    return choice === "kuaidi100" ? createKuaidi100Provider(cfg) : createFixtureProvider({ ...(env.now ? { now: env.now } : {}) });
  }
  return createFixtureProvider({ ...(env.now ? { now: env.now } : {}) });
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
    ...(now ? { now } : {}),
  });
}
