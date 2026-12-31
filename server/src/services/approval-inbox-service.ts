/**
 * 待确认收件箱服务（ApprovalInboxService）—— 「Agent 主动了什么 / 想花钱做什么」的统一读/解外观。
 *
 * 产品口径：
 *  - **涉及花钱的主动服务确认**需要用户点确认（approve 执行 / decline 作废）
 *  - **其他主动化消息**也进收件箱，但只是可见性（无需点击）——来自
 *    AgentActivityStore 的主动动作台账（含已执行的代办性质动作）
 *  - 习惯自动化是 Agent 自己的习惯，**不进收件箱**（habit-loop 自身按
 *    authorization 梯度运行，仅失败降权后才回到确认路径）
 *  - **task 来源的 awaiting_approval 已接入**（2026-09-19 P1-1）：此前不接的
 *    理由是 approveTask 只翻状态不续跑（「批了不跑」的假确认）；编排器已
 *    改为审批后用暂存 options 真续跑，接入安全。
 *
 * 只聚合既有挂起态，不新建状态、不重实现动作：resolve 委托
 * hub.resolveConfirmation / orchestrator.approveTask（内部走既有执行路径）。
 */
import type { PendingActionConfirmation, ProactivityHub } from "../proactivity/proactivity-hub.js";
import type { AgentActivity } from "../proactivity/activity-store.js";
import type { AgentTask, AgentTaskStatus } from "./agent-task-types.js";
import type { PendingEgressApproval } from "../security/egress-policy.js";

export type ApprovalSource = "proactivity" | "task" | "delegation" | "egress";

/** 出口策略待确认面（挂起的花钱/不可逆动作，批准后一次性放行并执行） */
export interface EgressApprovalPlaneLike {
  listPending: (actorId: string) => PendingEgressApproval[];
  approvePending: (
    approvalId: string,
    actorId: string,
  ) => { ok: boolean; pending?: PendingEgressApproval; detail?: string };
  denyPending: (approvalId: string, actorId: string) => { ok: boolean; detail?: string };
}

/** 委派编排面（专家子 Agent 待确认工单）的最小面（2026-12-23 Phase 2 审批流接线） */
export interface DelegationPendingApprovalItem {
  jobId: string;
  agentId: string;
  agent: string;
  action: string;
  title: string;
  summary: string;
  sessionId: string;
  createdAt: number;
  expiresAt: number;
}
export type DelegationApprovalPlaneLike = {
  listPendingApprovals: (actorId: string) => DelegationPendingApprovalItem[];
  resolvePendingApproval: (
    actorId: string,
    jobId: string,
    decision: "approve" | "decline",
  ) => Promise<{ ok: boolean; detail?: string }>;
};

/** 收件箱条目（payload 只含可安全展示的小子集：不含工具参数等敏感内容） */
export interface ApprovalInboxItem {
  id: string;
  source: ApprovalSource;
  /** 来源内部的条目类型（proactivity 的 kind） */
  kind: string;
  title: string;
  summary: string;
  actorId: string;
  /** ISO 时间戳 */
  createdAt: string;
  /** ISO 时间戳；来源无过期概念时为 null */
  expiresAt: string | null;
  /**
   * 是否涉及花钱：true 时客户端渲染「批准执行 / 拒绝」按钮；
   * false 时仅展示（无需确认的行动计划）
   */
  spend: boolean;
  payload: Record<string, unknown>;
}

/** 主动动态条目（AgentActivityStore 台账的透出视图，只读） */
export type ApprovalActivityItem = AgentActivity;

export interface ApprovalInboxSnapshot {
  items: ApprovalInboxItem[];
  activity: ApprovalActivityItem[];
}

export interface ApprovalResolveResult {
  ok: boolean;
  detail?: string;
}

/** 便于测试注入的最小面（与 ProactivityHub 的确认两方法同形） */
export type ApprovalHubLike = Pick<ProactivityHub, "listPendingConfirmations" | "resolveConfirmation">;
/** 与 AgentActivityStore 的读取面同形 */
export type ApprovalActivityStoreLike = {
  list: (actorId?: string, limit?: number) => AgentActivity[];
};
/** 与 FeatureCatalog 的分类面同形（risk=spend 判定） */
export type ApprovalCatalogLike = {
  classify: (name: string) => { cls: { risk: string } } | null;
};
/** 与 AgentTaskStore 的查询面同形（awaiting_approval 任务拉取） */
export type ApprovalTaskStoreLike = {
  list: (filter?: { actorId?: string; status?: AgentTaskStatus }) => AgentTask[];
};
/** 与编排器的审批面同形（审批后真续跑） */
export type ApprovalTaskOrchestratorLike = {
  approveTask: (taskId: string, approvedBy: string) => boolean;
  rejectTask: (taskId: string, rejectedBy: string) => boolean;
};

/** 兜底花钱判定：目录不可用时按工具名关键词 */
const SPEND_TOOL_RE = /(^|\.)(book|pay|order|purchase)$|booking\.travel-pay|alipay|wechat_pay|ride_hailing|meituan|restaurant\.book|home_service\.book|shopping/i;
/** 文案兜底：理由里出现金额或花钱动词（pipeline 提案级 steps 为空时的主要信号） */
const SPEND_TEXT_RE = /(¥|￥|\d+\s*元)|购买|下单|支付|付款|代付|充值|买票|订票|点外卖|购物|代订/;

export class ApprovalInboxService {
  constructor(
    private readonly deps: {
      proactivityHub?: ApprovalHubLike | null;
      activityStore?: ApprovalActivityStoreLike | null;
      featureCatalog?: ApprovalCatalogLike | null;
      /** 任务审批接入（2026-09-19 P1-1）：awaiting_approval 任务 + 审批动作 */
      taskStore?: ApprovalTaskStoreLike | null;
      taskOrchestrator?: ApprovalTaskOrchestratorLike | null;
      /** 主动动态拉取条数上限 */
      activityLimit?: number;
      /** 分级触达路由（resolve 时同步闭合关联注意力记录） */
      reachRouter?: { resolveByConfirmId: (confirmId: string, note?: string) => unknown } | null;
      /** 专家子 Agent 待确认工单（confirm_required；批准/拒绝 → 面内签发 token + 续跑） */
      delegationPlane?: DelegationApprovalPlaneLike | null;
      /** 出口策略待确认面（聊天里被 ask 的花钱/不可逆动作） */
      egressPlane?: EgressApprovalPlaneLike | null;
      /** 出口确认卡批准后的续跑执行器（批准即执行一次，返回结果摘要） */
      egressExecutor?: (
        actorId: string,
        pending: PendingEgressApproval,
      ) => Promise<{ ok: boolean; detail?: string }>;
    } = {},
  ) {}

  /**
   * 收件箱快照：待确认条目（含 spend 标记，新在前）+ 最近主动动态（台账已按时间倒序）。
   */
  async list(actorId: string): Promise<ApprovalInboxSnapshot> {
    const items: ApprovalInboxItem[] = [];
    const hub = this.deps.proactivityHub;
    if (hub) {
      for (const entry of hub.listPendingConfirmations(actorId)) {
        items.push(
          toItemFromProactivity(entry, (name) => isSpendTool(name, this.deps.featureCatalog)),
        );
      }
    }
    // 任务面挂起审批（2026-09-19 P1-1）：goal 命中花钱文案即 spend
    const task = this.deps.taskStore;
    if (task) {
      for (const t of task.list({ actorId, status: "awaiting_approval" })) {
        items.push(toItemFromAgentTask(t));
      }
    }
    // 专家子 Agent 挂起确认（2026-12-23）：confirm_required 工单进收件箱，批准后真续跑
    const delegation = this.deps.delegationPlane;
    if (delegation) {
      for (const p of delegation.listPendingApprovals(actorId)) {
        items.push({
          id: p.jobId,
          source: "delegation",
          kind: "delegation_confirm",
          title: `需要确认：${p.summary.slice(0, 60)}`,
          summary: p.summary,
          actorId,
          createdAt: new Date(p.createdAt).toISOString(),
          expiresAt: new Date(p.expiresAt).toISOString(),
          spend: true,
          payload: { jobId: p.jobId, agentId: p.agentId, agent: p.agent, action: p.action },
        });
      }
    }
    // 出口策略挂起确认（2026-12-25）：聊天里被 ask 的花钱/不可逆动作 → 手机/桌面
    // 确认卡（批准执行 / 拒绝），批准后一次性放行并续跑该工具。
    const egress = this.deps.egressPlane;
    if (egress) {
      for (const p of egress.listPending(actorId)) {
        items.push({
          id: p.approvalId,
          source: "egress",
          kind: "egress_approval",
          title: `需要确认：${p.label}`,
          summary: `动作 ${p.label}（${riskLabel(p.risk)}）需要你确认后执行，仅本次有效。`,
          actorId,
          createdAt: new Date(p.createdAt).toISOString(),
          expiresAt: new Date(p.expiresAt).toISOString(),
          spend: true,
          payload: { tool: p.tool, action: p.action ?? null, risk: p.risk, label: p.label },
        });
      }
    }
    items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
    const activity = this.deps.activityStore?.list(actorId, this.deps.activityLimit ?? 20) ?? [];
    return { items, activity };
  }

  /**
   * 解析一条待确认（仅 spend 条目需要调用）：委托既有执行路径。
   * @param source proactivity（主动性确认）| task（编排任务审批，2026-09-19 接入）
   * @param id proactivity 的 confirmId 或任务 id
   * @param decision approve 执行 / decline 作废
   */
  async resolve(
    actorId: string,
    source: ApprovalSource,
    id: string,
    decision: "approve" | "decline",
  ): Promise<ApprovalResolveResult> {
    if (source === "task") {
      const orchestrator = this.deps.taskOrchestrator;
      if (!orchestrator) return { ok: false, detail: "任务审批通道未装配" };
      const task = this.deps.taskStore?.list({ actorId, status: "awaiting_approval" })
        .find((t) => t.id === id);
      if (!task) return { ok: false, detail: "任务不存在或不在等待审批状态" };
      const ok = decision === "approve"
        ? orchestrator.approveTask(id, actorId)
        : orchestrator.rejectTask(id, actorId);
      if (!ok) return { ok: false, detail: "审批失败（任务状态已变化或续跑上下文丢失）" };
      return {
        ok: true,
        detail: decision === "approve" ? "已批准，任务继续执行" : "已拒绝，任务已终止",
      };
    }
    if (source === "delegation") {
      const plane = this.deps.delegationPlane;
      if (!plane) return { ok: false, detail: "子 Agent 委派未启用" };
      const result = await plane.resolvePendingApproval(actorId, id, decision);
      return result.ok ? { ok: true, detail: result.detail } : { ok: false, detail: result.detail ?? "确认解析失败" };
    }
    const egressIdMatch =
      source === "egress" ||
      (source === "proactivity" &&
        !!this.deps.egressPlane?.listPending(actorId).some((p) => p.approvalId === id));
    if (egressIdMatch) {
      const plane = this.deps.egressPlane;
      if (!plane) return { ok: false, detail: "出口确认通道未装配" };
      if (decision === "decline") {
        const denied = plane.denyPending(id, actorId);
        this.deps.reachRouter?.resolveByConfirmId(id, "已拒绝");
        return denied.ok ? { ok: true, detail: "已拒绝，该动作不会执行" } : { ok: false, detail: denied.detail ?? "确认已失效" };
      }
      const approved = plane.approvePending(id, actorId);
      if (!approved.ok || !approved.pending) {
        return { ok: false, detail: approved.detail ?? "确认请求不存在或已过期" };
      }
      let detail = "已批准（本次有效），可继续执行";
      if (this.deps.egressExecutor) {
        try {
          const out = await this.deps.egressExecutor(actorId, approved.pending);
          detail = out.ok
            ? `已批准并执行${out.detail ? `：${out.detail}` : ""}`
            : `已批准，但执行未成功：${out.detail ?? "执行失败"}`;
        } catch (err) {
          detail = `已批准，但执行异常：${err instanceof Error ? err.message : String(err)}`;
        }
      }
      this.deps.reachRouter?.resolveByConfirmId(id, detail);
      return { ok: true, detail };
    }
    if (source !== "proactivity") {
      return { ok: false, detail: `未知来源：${source}` };
    }
    const hub = this.deps.proactivityHub;
    if (!hub) return { ok: false, detail: "主动性确认源未装配" };
    const approved = decision === "approve";
    const result = await hub.resolveConfirmation(actorId, approved, id);
    if (!result.ok) return { ok: false, detail: result.error ?? "确认解析失败" };
    const detail = !approved
      ? "已拒绝（该行动计划已作废）"
      : result.executed
        ? "已按确认执行"
        : "已确认但未执行（安全门拦截或执行失败）";
    // 同步闭合注意力记录（ReachRouter 的升级链看到 resolve 即停）
    this.deps.reachRouter?.resolveByConfirmId(id, detail);
    return { ok: true, detail };
  }
}

/** 单个工具是否涉及花钱：优先目录 risk=spend，目录不可用时正则兜底 */
function isSpendTool(toolName: string, catalog?: ApprovalCatalogLike | null): boolean {
  const feature = catalog?.classify(toolName);
  if (feature) return feature.cls.risk === "spend";
  return SPEND_TOOL_RE.test(toolName);
}

/**
 * 整条确认是否涉及花钱（ReachRouter 路由与收件箱 spend 标记共用）：
 * 任一步骤工具命中目录 spend 风险，或理由文案带花钱信号（pipeline 提案级
 * steps 为空时的主要信号）。
 */
export function isSpendConfirmation(
  entry: { steps: Array<{ tool: string }>; rationale: string },
  catalog?: ApprovalCatalogLike | null,
): boolean {
  return (
    entry.steps.some((s) => isSpendTool(s.tool, catalog)) ||
    SPEND_TEXT_RE.test(entry.rationale)
  );
}

function riskLabel(risk: string): string {
  switch (risk) {
    case "money":
      return "涉及资金";
    case "irreversible":
      return "不可逆动作";
    case "read_only":
      return "只读";
    default:
      return "写操作";
  }
}

function toItemFromAgentTask(t: AgentTask): ApprovalInboxItem {
  const spend = SPEND_TEXT_RE.test(t.goal);
  return {
    id: t.id,
    source: "task",
    kind: "task_approval",
    title: spend
      ? `需要确认：${t.goal.slice(0, 60)}`
      : `任务等待审批：${t.goal.slice(0, 60)}`,
    summary: t.goal,
    actorId: t.actorId,
    createdAt: t.createdAt,
    expiresAt: null,
    spend,
    payload: { taskId: t.id, status: t.status },
  };
}

function toItemFromProactivity(
  entry: PendingActionConfirmation,
  isSpendToolFn: (tool: string) => boolean,
): ApprovalInboxItem {
  const tools = entry.steps.map((s) => s.tool);
  const spend =
    tools.some(isSpendToolFn) || SPEND_TEXT_RE.test(entry.rationale);
  return {
    id: entry.confirmId,
    source: "proactivity",
    kind: entry.kind,
    title: spend
      ? `需要确认：${entry.rationale.slice(0, 60)}`
      : `主动行动：${entry.rationale.slice(0, 60)}`,
    summary: entry.rationale,
    actorId: entry.actorId,
    createdAt: new Date(entry.createdAt).toISOString(),
    expiresAt: new Date(entry.expiresAt).toISOString(),
    spend,
    payload: {
      origin: entry.origin,
      stepCount: entry.steps.length,
      steps: tools,
    },
  };
}
