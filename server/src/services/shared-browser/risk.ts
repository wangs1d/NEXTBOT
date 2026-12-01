/**
 * shared_browser 动作风险分级（兼容出口，2026-12-01）。
 *
 * 分级逻辑已上提到 `services/browser/risk-policy.ts`——**通道无关**，
 * 让服务端无头通道与内置浏览器通道拿到同一套判定（此前 headless 点「提交」
 * 没有任何确认门）。本文件只保留旧导入路径，避免一次性改满所有调用点。
 */
export {
  classifyBrowserAction,
  classifySharedBrowserInvoke,
  isHighRiskDomain,
  matchesForbidden,
  HIGH_RISK_DOMAINS,
  type BrowserRiskAssessment,
  type BrowserRiskCategory,
  type BrowserRiskLevel,
} from "../browser/risk-policy.js";

/** 旧类型名（coordinator / handlers 仍按这个导入）。 */
export type { BrowserRiskAssessment as SharedBrowserRiskAssessment } from "../browser/risk-policy.js";
