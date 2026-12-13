/**
 * 快递数据源抽象（2026-12-13）。
 *
 * 为什么要抽象：拿不到快递100 的 key 时，界面/推送/扫描全链路都得能跑——否则
 * 「先用 fixture 模式开发与验收界面」就是空话。追踪服务只认本接口，
 * kuaidi100-client（真实）与 fixture（离线演示）都实现它。
 *
 * 选择由 env 决定（见 resolve-provider.ts）：
 *   PARCEL_TRACKING_PROVIDER=auto     有 key 用 kuaidi100，没有就 fixture（默认）
 *   PARCEL_TRACKING_PROVIDER=kuaidi100 强制真实（没 key 时查询返回 not_configured）
 *   PARCEL_TRACKING_PROVIDER=fixture   强制离线演示数据
 *   PARCEL_TRACKING_DISABLED=1        整体关闭（一次网络请求都不发）
 */
import type { ParcelQueryResult } from "./kuaidi100-client.js";
import type { ParcelAutoNumberCandidate } from "./kuaidi100-client.js";

export interface ParcelTrackingProvider {
  /** 数据源名（写进诊断 / 界面角标） */
  readonly name: "kuaidi100" | "fixture";
  /** 是否已配置可用（false 时追踪服务不发任何请求，只保留被动台账） */
  isConfigured(): boolean;
  /** 查询单个单号的轨迹 */
  query(input: { com: string | null; num: string; phone?: string | null }): Promise<ParcelQueryResult>;
  /** 不知道承运商时的智能识别（返回空数组 = 认不出） */
  detectCarrier(num: string): Promise<ParcelAutoNumberCandidate[]>;
}
