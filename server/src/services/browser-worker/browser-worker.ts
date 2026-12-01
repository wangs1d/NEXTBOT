/**
 * Browser Worker：浏览器子 Agent 的执行循环。
 *
 * 职责边界（与主 Agent 的契约）：
 *   输入：一个目标（goal）+ 约束（步数/时长/通道/禁令）
 *   输出：结构化结论（answer/facts）+ 证据 + 风险事件 + trace
 *
 * 它**不做**的事：不回答用户、不决定要不要上网（那是主 Agent 的判断）、
 * 不写业务数据（下单/支付一律走 gate → 用户确认 → 原业务工具）。
 *
 * 循环质量靠三条硬约束，而不是靠 prompt 祈祷：
 *   1. 有界：maxSteps + deadline，超界返回 partial（带 trace，主 Agent 可换路）；
 *   2. 有校验：每步动作后重新观察，URL/正文/元素表有变化或 expect 命中才算「有进展」，
 *      连续无进展就注入纠正提示，三次即停；
 *   3. 有闸门：任何写动作先过 risk-policy，high 必须拿到用户批准，
 *      没有确认通道（如后台无头任务）就**不执行**并回报 blocked_human——
 *      这是「headless 点支付无人确认」那个断口的修复点。
 */

import type { ToolContext } from "../../tools/tool-registry.js";
import { classifyBrowserAction, matchesForbidden, type BrowserRiskAssessment } from "../browser/risk-policy.js";
import { selectBackend, type BrowserBackend } from "./backend.js";
import { buildWorkerStepPrompt, estimateTokens, expectSatisfied, observationChanged } from "./prompt.js";
import type { BrowserSiteMemory } from "./site-memory.js";
import type {
  BrowserWorkerBrain,
  BrowserWorkerRequest,
  BrowserWorkerResult,
  BrowserWorkerUsage,
  WorkerDecision,
  WorkerObservation,
  WorkerRiskEvent,
  WorkerStep,
} from "./types.js";

export interface BrowserApprovalAsk {
  goal: string;
  step: number;
  url: string;
  target: string;
  risk: BrowserRiskAssessment;
}

export type BrowserApprovalVerdict = "approved" | "denied" | "timeout";

export interface BrowserWorkerDeps {
  backends: BrowserBackend[];
  brain: BrowserWorkerBrain;
  siteMemory?: BrowserSiteMemory;
  audit?: { record(event: Record<string, unknown>): Promise<void> | void };
  /**
   * 高风险动作的确认通道。缺省 = 没有通道，high 一律不执行（headless 后台任务的默认态）。
   */
  requestApproval?: (ask: BrowserApprovalAsk) => Promise<BrowserApprovalVerdict>;
  /** 需要用户本人操作时把指引推给用户（复用聊天推卡）；返回是否推成功。 */
  onHandoff?: (input: {
    ctx: ToolContext;
    sessionId: string;
    instruction: string;
    reason: string;
  }) => Promise<boolean>;
  now?: () => number;
  /** 单步（动作+观察）超时。 */
  stepTimeoutMs?: number;
  logger?: Pick<Console, "warn">;
}

const DEFAULT_MAX_STEPS = 12;
const MAX_STEPS_CAP = 30;
const DEFAULT_DEADLINE_MS = 120_000;
const NO_PROGRESS_LIMIT = 3;

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/** 从决策里取「人类可读的目标」——风险分级与审计都用它，而不是冷冰冰的 selector。 */
function targetLabel(decision: WorkerDecision, observation: WorkerObservation | null): string {
  if (decision.ref && observation) {
    const el = observation.elements.find((e) => e.ref === decision.ref);
    if (el) return el.name;
  }
  return decision.text ?? decision.selector ?? decision.ref ?? "";
}

export class BrowserWorker {
  private readonly now: () => number;

  constructor(private readonly deps: BrowserWorkerDeps) {
    this.now = deps.now ?? Date.now;
  }

  async run(
    ctx: ToolContext,
    req: BrowserWorkerRequest,
    runOpts?: { requestApproval?: (ask: BrowserApprovalAsk) => Promise<BrowserApprovalVerdict> },
  ): Promise<BrowserWorkerResult> {
    const requestApproval = runOpts?.requestApproval ?? this.deps.requestApproval;
    const startedAt = this.now();
    const maxSteps = clamp(req.maxSteps ?? DEFAULT_MAX_STEPS, 1, MAX_STEPS_CAP);
    const deadlineMs = clamp(req.deadlineMs ?? DEFAULT_DEADLINE_MS, 5_000, 600_000);
    const forbid = (req.forbid ?? []).map((f) => String(f).trim()).filter(Boolean);
    const evidence = req.evidence ?? "final";

    const trace: WorkerStep[] = [];
    const riskEvents: WorkerRiskEvent[] = [];
    const usage: BrowserWorkerUsage = { steps: 0, brainCalls: 0, inputTokens: 0, outputTokens: 0, ms: 0 };

    const finish = (patch: Partial<BrowserWorkerResult> & Pick<BrowserWorkerResult, "ok" | "status">): BrowserWorkerResult => {
      usage.steps = trace.length;
      usage.ms = this.now() - startedAt;
      return { riskEvents, trace, usage, ...patch };
    };

    const backend = selectBackend(this.deps.backends, req.backend ?? "auto", req.actorId);
    if (!backend) {
      return finish({
        ok: false,
        status: "failed",
        reason: req.backend === "shared"
          ? "内置浏览器未连接：请让用户打开客户端内置浏览器后重试"
          : "没有可用的浏览器通道（Playwright 未安装或运行时不可用）",
      });
    }

    let sessionId: string | null = null;
    let observation: WorkerObservation | null = null;
    let correction: string | undefined;

    const openOnce = async (url: string): Promise<string | null> => {
      const opened = await backend.open(ctx, { url, preferred: req.backend ?? "auto" });
      if (!opened.ok) {
        correction = `打开 ${url} 失败：${opened.error ?? "未知原因"}。换个入口或直接搜。`;
        return null;
      }
      return opened.sessionId ?? null;
    };

    if (req.startUrl) {
      sessionId = await openOnce(req.startUrl);
      if (sessionId) observation = await this.safeObserve(backend, ctx, sessionId);
    }

    this.audit({
      category: "browser_task",
      action: "run",
      actorId: req.actorId,
      sessionId: req.sessionId,
      goal: req.goal.slice(0, 200),
      backend: backend.id,
      maxSteps,
      deadlineMs,
      forbid,
      timestamp: startedAt,
    });

    let noProgress = 0;

    for (let step = 1; step <= maxSteps; step += 1) {
      if (req.signal?.aborted) {
        return finish({ ok: false, status: "failed", reason: "任务已取消" });
      }
      if (this.now() - startedAt > deadlineMs) {
        return finish({ ok: false, status: "partial", reason: `超出时长上限（${Math.round(deadlineMs / 1000)}s），已停在当前页面` });
      }
      if (!sessionId && observation) observation = null;

      const siteHint = await this.deps.siteMemory
        ?.hintFor(observation?.url ?? req.startUrl)
        .catch(() => "");

      let decideResult;
      try {
        decideResult = await this.deps.brain.decide({
          goal: req.goal,
          step,
          maxSteps,
          observation,
          history: trace,
          forbid,
          carryOver: req.carryOver,
          siteHint: siteHint || undefined,
          correction,
        });
      } catch (e) {
        return finish({
          ok: false,
          status: "failed",
          reason: `决策失败：${e instanceof Error ? e.message : String(e)}`,
        });
      }
      const decision = decideResult.decision;
      usage.brainCalls += decideResult.usage?.calls ?? 1;
      usage.inputTokens += decideResult.usage?.inputTokens ?? 0;
      usage.outputTokens += decideResult.usage?.outputTokens ?? 0;

      // ── 终止类决策 ─────────────────────────────────────────────────────
      if (decision.action === "finish") {
        if (evidence !== "none" && sessionId) {
          await this.captureEvidence(backend, ctx, sessionId);
        }
        if (observation?.url) await this.deps.siteMemory?.recordResult(observation.url).catch(() => undefined);
        return finish({
          ok: true,
          status: "done",
          answer: decision.answer || decision.reason || "已完成",
          facts: decision.facts,
          artifacts: this.artifactsOf(observation, decision),
          trace,
          riskEvents,
          usage,
        });
      }
      if (decision.action === "fail") {
        return finish({
          ok: false,
          status: trace.some((s) => s.ok) ? "partial" : "failed",
          reason: decision.reason || "Worker 判断无法完成",
          artifacts: this.artifactsOf(observation, decision),
        });
      }
      if (decision.action === "handoff") {
        const instruction = decision.handoff?.instruction ?? "需要你本人完成一步操作后我再继续";
        let pushed = false;
        if (sessionId && this.deps.onHandoff) {
          pushed = await this.deps
            .onHandoff({ ctx, sessionId, instruction, reason: decision.handoff?.reason ?? "choice" })
            .catch(() => false);
        }
        await this.audit({
          category: "browser_task",
          action: "handoff",
          actorId: req.actorId,
          sessionId: req.sessionId,
          reason: decision.handoff?.reason ?? "choice",
          instruction: instruction.slice(0, 120),
          pushed,
          timestamp: this.now(),
        });
        return finish({
          ok: false,
          status: "blocked_human",
          handoff: { reason: decision.handoff?.reason ?? "choice", instruction, pushed },
          artifacts: this.artifactsOf(observation, decision),
          trace,
        });
      }

      // ── 风险闸门（写动作才过）───────────────────────────────────────────
      const label = targetLabel(decision, observation);
      const risk = classifyBrowserAction({
        action: decision.action,
        label,
        text: decision.text,
        selector: decision.selector,
        url: observation?.url,
        submit: decision.submit,
      });
      let approval: WorkerStep["approval"] = "not_needed";
      if (decision.action === "click" || decision.action === "type") {
        const forbidden = matchesForbidden(`${label} ${decision.text ?? ""}`, forbid);
        if (forbidden) {
          approval = "blocked_forbidden";
          riskEvents.push({
            step,
            level: risk.level,
            category: risk.category,
            decision: "blocked_forbidden",
            target: label,
            reason: `命中禁令「${forbidden}」`,
          });
          trace.push({
            index: step,
            observation,
            decision,
            ok: false,
            error: `该动作被禁令拦住（${forbidden}），未执行`,
            risk,
            approval,
            progressed: false,
            ms: 0,
            inputTokens: 0,
            outputTokens: 0,
          });
          correction = `「${label}」属于用户明确禁止的动作，不要重试；换一条不涉及它的路径。`;
          noProgress += 1;
          if (noProgress >= NO_PROGRESS_LIMIT) {
            return finish({ ok: false, status: "partial", reason: "连续撞到禁令，无法在不违反约束的前提下完成" });
          }
          continue;
        }
        if (risk.level === "high") {
          const verdict = requestApproval
            ? await requestApproval({
                goal: req.goal,
                step,
                url: observation?.url ?? "",
                target: label,
                risk,
              }).catch(() => "timeout" as const)
            : "denied";
          if (verdict !== "approved") {
            approval = requestApproval ? verdict : "blocked_no_channel";
            riskEvents.push({
              step,
              level: "high",
              category: risk.category,
              decision: approval === "denied" ? "denied" : approval === "timeout" ? "denied" : "blocked_no_channel",
              target: label,
              reason: risk.reason,
            });
            const why = approval === "blocked_no_channel"
              ? "当前是后台无头执行，没有确认通道"
              : approval === "timeout"
                ? "等待用户确认超时"
                : "用户拒绝了这一步";
            trace.push({
              index: step,
              observation,
              decision,
              ok: false,
              error: `高风险动作未执行：${why}`,
              risk,
              approval,
              progressed: false,
              ms: 0,
              inputTokens: 0,
              outputTokens: 0,
            });
            await this.audit({
              category: "browser_task",
              action: "risk_blocked",
              actorId: req.actorId,
              sessionId: req.sessionId,
              step,
              risk: risk.category,
              verdict: approval,
              target: label.slice(0, 80),
              url: observation?.url ?? "",
              timestamp: this.now(),
            });
            return finish({
              ok: false,
              status: "blocked_human",
              reason: `这一步是高风险动作（${risk.reason ?? risk.category}），没有执行：${why}`,
              handoff: {
                reason: "payment",
                instruction: `需要你确认：要在 ${observation?.url ?? "当前页"} 上「${label}」这一步吗？确认后我再继续。`,
                pushed: false,
              },
              artifacts: this.artifactsOf(observation, decision),
            });
          }
          approval = "approved";
          riskEvents.push({
            step,
            level: "high",
            category: risk.category,
            decision: "confirmed",
            target: label,
            reason: risk.reason,
          });
        }
      }

      // ── 执行 ───────────────────────────────────────────────────────────
      const stepStart = this.now();
      let execResult;
      if (decision.action === "navigate") {
        const url = decision.url ?? "";
        if (!sessionId) {
          sessionId = await openOnce(url);
          execResult = sessionId
            ? { ok: true as const, url }
            : { ok: false as const, error: correction ?? "打开失败", retryable: true };
        } else {
          const opened = await this.withTimeout(backend.open(ctx, { url, preferred: req.backend ?? "auto" }));
          if (opened?.ok && opened.sessionId) sessionId = opened.sessionId;
          execResult = opened?.ok
            ? { ok: true as const, url: opened.url ?? url }
            : { ok: false as const, error: opened?.error ?? "导航失败", retryable: true };
        }
      } else if (sessionId) {
        const res = await this.withTimeout(backend.exec(ctx, sessionId, decision));
        execResult = res ?? { ok: false as const, error: "动作超时，未见回执", retryable: true };
      } else {
        execResult = { ok: false as const, error: "尚未打开任何页面，先 navigate", retryable: true };
      }

      const nextObservation = sessionId ? await this.safeObserve(backend, ctx, sessionId) : null;
      const satisfied = decision.expect && nextObservation ? expectSatisfied(decision.expect, nextObservation) : false;
      const changed = nextObservation ? observationChanged(observation, nextObservation) : false;
      const progressed = execResult.ok && (changed || satisfied || decision.action === "navigate" || decision.action === "read");
      const humanRequired = !execResult.ok ? undefined : (execResult as { humanRequired?: unknown }).humanRequired;

      const prompt = estimateTokens(
        buildWorkerStepPrompt({
          goal: req.goal,
          step,
          maxSteps,
          observation,
          history: trace,
          forbid,
          carryOver: req.carryOver,
          siteHint: siteHint || undefined,
          correction,
        }),
      );
      const stepRecord: WorkerStep = {
        index: step,
        observation,
        decision,
        ok: execResult.ok,
        error: execResult.ok ? undefined : execResult.error,
        url: nextObservation?.url ?? (execResult as { url?: string }).url,
        risk,
        approval,
        progressed,
        ms: this.now() - stepStart,
        inputTokens: decideResult.usage ? 0 : prompt,
        outputTokens: decideResult.usage ? 0 : estimateTokens(JSON.stringify(decision)),
      };
      trace.push(stepRecord);

      // 成功的点击沉淀为站点经验（只记能认出来的元素）。
      if (execResult.ok && decision.action === "click" && observation && decision.ref) {
        const el = observation.elements.find((e) => e.ref === decision.ref);
        if (el?.name) await this.deps.siteMemory?.recordClick(observation.url, el.role, el.name).catch(() => undefined);
      }

      observation = nextObservation ?? observation;

      // ── 校验与自纠错 ───────────────────────────────────────────────────
      if (humanRequired) {
        return finish({
          ok: false,
          status: "blocked_human",
          handoff: {
            reason: "login",
            instruction: "页面停在登录/验证/确认环节，需要你本人完成后我再继续",
            pushed: true,
          },
          artifacts: this.artifactsOf(observation, decision),
          trace,
        });
      }
      if (!execResult.ok) {
        noProgress += 1;
        correction = `上一步 ${decision.action} 失败（${execResult.error ?? "未知"}）。换一个元素或换一条路径，不要原样重试。`;
      } else if (decision.expect && !satisfied) {
        noProgress += 1;
        correction = `动作执行了，但期望的「${decision.expect}」没出现在页面上。确认是否点错元素、是否需要滚动或等待。`;
      } else if (!changed) {
        noProgress += 1;
        correction = "页面没有任何变化：可能点错元素、元素被遮挡，或点击没有生效。换一个 ref，或先滚动/等待。";
      } else {
        noProgress = 0;
        correction = undefined;
      }

      if (noProgress >= NO_PROGRESS_LIMIT) {
        return finish({
          ok: false,
          status: "partial",
          reason: `连续 ${noProgress} 步没有进展，已停在「${observation?.title || observation?.url || "当前页"}」`,
          artifacts: this.artifactsOf(observation, decision),
          trace,
        });
      }
    }

    return finish({
      ok: false,
      status: "partial",
      reason: `达到步数上限（${maxSteps} 步）仍未达成目标`,
      artifacts: this.artifactsOf(observation, null),
      trace,
    });
  }

  private async safeObserve(
    backend: BrowserBackend,
    ctx: ToolContext,
    sessionId: string,
  ): Promise<WorkerObservation | null> {
    try {
      return await this.withTimeout(backend.observe(ctx, sessionId));
    } catch {
      return null;
    }
  }

  private async withTimeout<T>(promise: Promise<T>): Promise<T | null> {
    const timeoutMs = this.deps.stepTimeoutMs ?? 45_000;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async captureEvidence(backend: BrowserBackend, ctx: ToolContext, sessionId: string): Promise<void> {
    const res = await this.withTimeout(backend.exec(ctx, sessionId, { action: "screenshot", reason: "留证" }));
    const base64 = typeof res?.raw?.imageBase64 === "string" ? res.raw.imageBase64 : "";
    if (base64 && ctx.pushBrowserPreview) {
      ctx.pushBrowserPreview({
        sessionId,
        action: "finish",
        url: String(res?.url ?? ""),
        imageBase64: base64,
        mode: backend.id,
      });
    }
  }

  private artifactsOf(
    observation: WorkerObservation | null,
    decision: WorkerDecision | null,
  ): Array<{ kind: "screenshot" | "text" | "url"; ref: string }> {
    const out: Array<{ kind: "screenshot" | "text" | "url"; ref: string }> = [];
    if (observation?.url) out.push({ kind: "url", ref: observation.url });
    const summary = decision?.answer?.slice(0, 200) || observation?.text.slice(0, 200);
    if (summary) out.push({ kind: "text", ref: summary });
    return out;
  }

  private audit(event: Record<string, unknown>): void {
    try {
      void this.deps.audit?.record(event);
    } catch {
      /* 审计失败不影响任务 */
    }
  }
}
