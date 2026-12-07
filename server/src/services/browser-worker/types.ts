/**
 * 浏览器子 Agent（Browser Worker）的公共类型。
 *
 * 设计原则（对齐 Meta Muse「大模型动态规划 + 专用浏览器 Agent 执行」）：
 *   - 主 Agent 只给**目标**（goal）与验收口径，不接触 ref / selector / 页面快照；
 *   - Worker 自己闭环 perceive → decide → act → verify，有界步数、独立预算；
 *   - 回给主 Agent 的是**结构化结论 + 证据 + 风险事件**，不是十几个动作回执。
 *
 * 这样做的直接收益：主模型上下文不再被页面噪声污染，浏览器任务从
 * 「N 步 × 每步一次主模型往返」变成「1 次委派 + 1 次验收」。
 */

import type { BrowserRiskAssessment } from "../browser/risk-policy.js";

/** 执行通道。auto = 内置浏览器优先、不可用回退无头。 */
export type BrowserBackendId = "auto" | "shared" | "headless";

/** Worker 能发起的动作集（比对外工具面窄，且不含任意脚本执行）。 */
export type BrowserWorkerAction =
  | "navigate"
  | "click"
  | "type"
  | "scroll"
  | "read"
  | "wait"
  | "screenshot"
  | "handoff"
  | "finish"
  | "fail";

/** 页面上一个可交互元素（观察结果的最小单元，ref 用于下一步定位）。 */
export interface WorkerElement {
  ref: string;
  role: string;
  name: string;
}

/** 一次「观察」：Worker 的感知输入，已压缩到预算内。 */
export interface WorkerObservation {
  url: string;
  title: string;
  /** 正文（已截断），用于理解页面语义。 */
  text: string;
  elements: WorkerElement[];
  /** 正文是否被截断（下一轮可 read 更多或依赖元素表）。 */
  truncated: boolean;
  /** 相对上一步是否有变化（URL/正文/元素表任一不同）。 */
  changed: boolean;
}

/** Worker 的单步决策（由 brain 产出，落成执行动作）。 */
export interface WorkerDecision {
  action: BrowserWorkerAction;
  /** 这一步为什么这么做（写进 trace 与审计，是排障的唯一线索）。 */
  reason: string;
  /** action=navigate 的目标 URL。 */
  url?: string;
  /** click/type/wait 的定位：优先 ref，其次 selector，最后按可见文本。 */
  ref?: string;
  selector?: string;
  text?: string;
  /** type 时是否回车提交。 */
  submit?: boolean;
  /** 期望结果（校验用）：出现在页面正文或元素名里即视为成功。 */
  expect?: string;
  /** action=finish：面向目标的结论。 */
  answer?: string;
  /** action=finish：结构化事实（价格/单号/时间等）。 */
  facts?: Record<string, unknown>;
  /** action=handoff：为什么必须用户本人上。 */
  handoff?: {
    reason: "login" | "captcha" | "payment" | "choice";
    instruction: string;
  };
}

/** 单步执行记录（trace 也是回给主 Agent 的证据链的骨架）。 */
export interface WorkerStep {
  index: number;
  observation: WorkerObservation | null;
  decision: WorkerDecision;
  ok: boolean;
  error?: string;
  /** 动作后的页面 URL（跳转后）。 */
  url?: string;
  risk?: BrowserRiskAssessment;
  approval?: "not_needed" | "approved" | "denied" | "timeout" | "blocked_forbidden" | "blocked_no_channel";
  /** 本步是否产生了可观测进展（URL/正文/元素表变化或 expect 命中）。 */
  progressed: boolean;
  ms: number;
  inputTokens: number;
  outputTokens: number;
}

/** 风险事件（主 Agent 与审计都消费：哪一步、拦了什么、用户怎么答）。 */
export interface WorkerRiskEvent {
  step: number;
  level: "low" | "high";
  category: string;
  decision: "auto" | "confirmed" | "denied" | "blocked_forbidden" | "blocked_no_channel";
  target: string;
  reason?: string;
}

export interface BrowserWorkerRequest {
  /** 谁发起的（会话隔离 / 审计 / 站点记忆都按它分）。 */
  actorId: string;
  /** 聊天或任务会话 id（handoff 卡片、审计关联用）。 */
  sessionId: string;
  /** 目标（含验收口径），Worker 的全部推理围绕它。 */
  goal: string;
  /** 已知入口；缺省由 Worker 自己找（首步 navigate 由 brain 决定）。 */
  startUrl?: string;
  maxSteps?: number;
  deadlineMs?: number;
  backend?: BrowserBackendId;
  /** 声明式禁令（如 ["提交订单","支付"]）：命中直接拒绝，不问用户。 */
  forbid?: string[];
  /** 证据粒度：none=不落证据；final=结束时截图一张；each_step=每步截图（成本高）。 */
  evidence?: "none" | "final" | "each_step";
  /** 主 Agent 已确认的上下文（偏好/参数），避免 Worker 重复追问。 */
  carryOver?: string;
  signal?: AbortSignal;
}

export interface BrowserWorkerUsage {
  steps: number;
  /** Worker 自己的 LLM 调用次数（不含主 Agent）。 */
  brainCalls: number;
  inputTokens: number;
  outputTokens: number;
  ms: number;
}

export interface BrowserWorkerResult {
  ok: boolean;
  status: "done" | "blocked_human" | "partial" | "failed";
  /** 面向目标的结论，主 Agent 可直接引用（不必再拼装）。 */
  answer?: string;
  facts?: Record<string, unknown>;
  /** 证据引用（截图文件名 / 关键正文 / 落地 URL）。 */
  artifacts?: Array<{ kind: "screenshot" | "text" | "url"; ref: string }>;
  handoff?: { reason: string; instruction: string; pushed: boolean };
  riskEvents: WorkerRiskEvent[];
  trace: WorkerStep[];
  usage: BrowserWorkerUsage;
  /** 未达成目标时的原因（主 Agent 据此决定换路/换通道/请用户上）。 */
  reason?: string;
}

/** 决策脑的单次产出：决策 + 这一步花掉的 LLM 用量（脚本化脑可不填）。 */
export interface BrowserWorkerDecisionResult {
  decision: WorkerDecision;
  usage?: { calls: number; inputTokens: number; outputTokens: number };
}

/** 决策脑：把「目标 + 观察 + 历史」变成「下一步动作」。 */
export interface BrowserWorkerBrain {
  decide(input: {
    /** 谁的任务谁付钱：决策脑按 actorId 取 provider（BYOK 优先），与用户轮同一出口 */
    actorId?: string;
    goal: string;
    step: number;
    maxSteps: number;
    observation: WorkerObservation | null;
    history: WorkerStep[];
    forbid: string[];
    carryOver?: string;
    siteHint?: string;
    /** 上一步的失败/无进展提示（自纠错的关键输入）。 */
    correction?: string;
  }): Promise<BrowserWorkerDecisionResult>;
}
