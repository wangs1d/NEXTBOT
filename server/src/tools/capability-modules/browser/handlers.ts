import type { ToolContext, ToolHandler, ToolRegistry } from "../../tool-registry.js";
import type { BrowserWorker } from "../../../services/browser-worker/browser-worker.js";
import type { BrowserWorkerRequest, BrowserWorkerResult } from "../../../services/browser-worker/types.js";
import type { BrowserBackendId } from "../../../services/browser-worker/types.js";

/**
 * browser_task 工具 handler：把工具调用翻译成一次 Worker 委派。
 *
 * 这一层很薄是故意的——任何"浏览器怎么点"的逻辑出现在这里，就等于把执行循环
 * 又搬回了主模型侧。这里只做四件事：参数校验、确认门（两阶段）、调用 Worker、
 * 把结果压成主模型能直接用的形状。
 */

export interface BrowserTaskModuleDeps {
  /** 晚绑定：worker 在外部模型 provider 就绪后才构造（装配顺序约束）。 */
  getWorker: () => BrowserWorker | null;
}

const ANSWER_BUDGET = 1_600;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

/** 结果压缩：主模型只需要结论 + 事实 + 为什么失败，不需要完整 trace。 */
function formatForModel(result: BrowserWorkerResult): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ok: result.ok,
    status: result.status,
    steps: result.usage.steps,
    durationMs: result.usage.ms,
  };
  if (result.answer) out.answer = result.answer.slice(0, ANSWER_BUDGET);
  if (result.facts && Object.keys(result.facts).length > 0) out.facts = result.facts;
  if (result.reason) out.reason = result.reason.slice(0, 400);
  if (result.handoff) out.handoff = result.handoff;
  if (result.artifacts?.length) out.artifacts = result.artifacts.slice(0, 5);
  if (result.riskEvents.length > 0) {
    out.riskEvents = result.riskEvents.slice(-4).map((e) => ({
      step: e.step,
      level: e.level,
      category: e.category,
      decision: e.decision,
      target: e.target,
    }));
  }
  // 末几步动作摘要：失败时给主模型判断"换路还是换通道"的依据。
  const tail = result.trace.slice(-3).map((s) => ({
    step: s.index,
    action: s.decision.action,
    target: s.decision.ref ?? s.decision.selector ?? s.decision.url ?? null,
    ok: s.ok,
    progressed: s.progressed,
    ...(s.error ? { error: s.error.slice(0, 120) } : {}),
  }));
  if (tail.length > 0) out.recentSteps = tail;
  out.usage = { workerCalls: result.usage.brainCalls, inputTokens: result.usage.inputTokens, outputTokens: result.usage.outputTokens };
  return out;
}

export function createBrowserTaskHandler(deps: BrowserTaskModuleDeps): ToolHandler {
  return async (input: Record<string, unknown>, context: ToolContext): Promise<Record<string, unknown>> => {
    const worker = deps.getWorker();
    if (!worker) {
      return { ok: false, error: "浏览器子 Agent 未装配（服务尚在启动或当前版本未启用）", retryable: false };
    }

    const goal = typeof input.goal === "string" ? input.goal.trim() : "";
    if (!goal) return { ok: false, error: "缺少 goal（要达成什么，含验收口径）" };
    if (goal.length > 2_000) return { ok: false, error: "goal 过长，请压缩到 2000 字符内" };

    const backendRaw = typeof input.backend === "string" ? input.backend.trim() : "auto";
    const backend: BrowserBackendId =
      backendRaw === "shared" || backendRaw === "headless" ? backendRaw : "auto";

    const forbid = Array.isArray(input.forbid)
      ? input.forbid.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 12)
      : [];

    const actorId = context.actorId ?? context.userId ?? "";
    if (!actorId) return { ok: false, error: "缺少会话身份，无法隔离浏览器会话" };

    const confirmHighRisk = input.confirmHighRisk === true;
    const confirmScope = typeof input.confirmScope === "string" ? input.confirmScope.trim() : "";

    const request: BrowserWorkerRequest = {
      actorId,
      sessionId: context.sessionId,
      goal,
      startUrl: typeof input.startUrl === "string" && input.startUrl.trim() ? input.startUrl.trim() : undefined,
      maxSteps: clampInt(input.maxSteps, 12, 1, 30),
      deadlineMs: clampInt(input.deadlineMs, 120_000, 5_000, 600_000),
      backend,
      forbid,
      evidence: input.evidence === "each_step" || input.evidence === "none" ? input.evidence : "final",
      carryOver: typeof input.carryOver === "string" && input.carryOver.trim() ? input.carryOver.trim() : undefined,
      signal: context.signal,
    };

    // 两阶段确认：只有用户在对话里明确同意后（confirmHighRisk），且目标文字对得上，
    // 才放行高风险动作。后台任务（没有用户在场）永远拿不到 approved —— 这是
    // 「无头点支付无人确认」断口的修复点。
    const result = await worker.run(context, request, {
      requestApproval: async (ask) => {
        if (!confirmHighRisk) return "denied" as const;
        if (confirmScope && !ask.target.includes(confirmScope) && !confirmScope.includes(ask.target)) {
          return "denied" as const;
        }
        return "approved" as const;
      },
    });

    return formatForModel(result);
  };
}

/**
 * 注册 browser_task 到 ToolRegistry。
 *
 * 注意：旧的 `agent_browser` 执行器**仍在注册表里**（Worker 内部经
 * AgentBrowserBackend 使用），只是不再出现在模型工具面上——见
 * capability-modules/index.ts 的 chatTools: [] 与注释。
 */
export function registerBrowserTaskTools(registry: ToolRegistry, deps: BrowserTaskModuleDeps): void {
  registry.register("browser_task", createBrowserTaskHandler(deps));
}
