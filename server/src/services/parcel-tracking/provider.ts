/**
 * 快递数据源抽象（2026-12-13）。
 *
 * 为什么要抽象：不配任何 key 时，界面/推送/扫描全链路也得能跑，且**必须是真实数据**
 * （fabricated 轨迹会误导用户）。追踪服务只认本接口，
 * kuaidi100-client（官方 poll API，要 key）、kuaidi100-public（快递100 网页公开接口，免 key）、
 * cainiao-public（菜鸟 H5 mtop 免登录接口，免 key，覆盖京东物流等）与 fixture（离线演示）都实现它。
 *
 * 选择由 env 决定（见 resolve-provider.ts）：
 *   PARCEL_TRACKING_PROVIDER=auto     有 key 用 kuaidi100（官方 poll）；没 key 用免 key 免费链（菜鸟公开 → 快递100 公开）
 *   PARCEL_TRACKING_PROVIDER=kuaidi100 强制官方 poll（没 key 时查询返回 not_configured）
 *   PARCEL_TRACKING_PROVIDER=public    强制快递100 网页公开接口（免 key）
 *   PARCEL_TRACKING_PROVIDER=cainiao   强制菜鸟 H5 免登录接口（免 key）
 *   PARCEL_TRACKING_PROVIDER=fixture   强制离线演示数据（仅离线验收用，**不再自动回落**）
 *   PARCEL_TRACKING_DISABLED=1        整体关闭（一次网络请求都不发）
 */
import type { ParcelQueryResult } from "./kuaidi100-client.js";
import type { ParcelAutoNumberCandidate } from "./kuaidi100-client.js";

export interface ParcelTrackingProvider {
  /** 数据源名（写进诊断 / 界面角标） */
  readonly name: "kuaidi100" | "kuaidi100_public" | "cainiao_public" | "fixture";
  /** 是否已配置可用（false 时追踪服务不发任何请求，只保留被动台账） */
  isConfigured(): boolean;
  /** 查询单个单号的轨迹 */
  query(input: { com: string | null; num: string; phone?: string | null }): Promise<ParcelQueryResult>;
  /** 不知道承运商时的智能识别（返回空数组 = 认不出） */
  detectCarrier(num: string): Promise<ParcelAutoNumberCandidate[]>;
}
