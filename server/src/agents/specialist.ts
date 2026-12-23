/**
 * 专家子 Agent 运行时：带隔离栅栏的有界循环（allowlist / 限额 / 墙钟 / 无进展熔断）。
 *
 * 大脑（SpecialistBrain）可插拔：
 *  - createDirectBrain：单发专家（把 action 映射成一次私有工具调用，再压成 ResultEnvelope）；
 *  - 后续 LLM 多步大脑复用同一契约与同一循环（不改变编排面）。
 */
import { synthesizeEnvelopeFromToolResult, deliveryFor, type ToolOutcome } from "./envelope.js";
import {
  clipText,
  hashArgs,
  type AgentManifest,
  type DeliveryKind,
  type EnvelopeArtifact,
  type EnvelopeCost,
  type EnvelopeFact,
  type EnvelopeNext,
  type ResultEnvelope,
  type TaskBrief,
} from "./protocol.js";

export const NO_PROGRESS_LIMIT = 3;

export type SpecialistInvokeContext = {
  actorId: string;
  sessionId: string;
  userText?: string;
  chatUserMessageId?: string;
  signal?: AbortSignal;
};

export type SpecialistToolInvoker = (
  tool: string,
  args: Record<string, unknown>,
  ctx: SpecialistInvokeContext,
) => Promise<ToolOutcome>;

export type SpecialistStep = {
  n: number;
  tool: string;
  args: Record<string, unknown>;
  ok: boolean;
  ms: number;
  note?: string;
  /** 原始回执：仅供内存内收尾/直出，不回写主上下文、不持久化 */
  result?: Record<string, unknown>;
};

export type TokenUsage = { tokensIn?: number; tokensOut?: number; llmCalls?: number };

export type PendingToolStep = { tool: string; args: Record<string, unknown>; argsHash: string; reason: string };

export type FinalDecision = {
  kind: "final";
  status?: "completed" | "partial" | "blocked" | "failed" | "cancelled";
  delivery?: DeliveryKind;
  digest: string;
  facts?: EnvelopeFact[];
  artifacts?: EnvelopeArtifact[];
  citations?: string[];
  memoryProposals?: Array<{ scope: string; content: string; confidence: number }>;
  error?: { code: string; message: string; retryable: boolean; hint?: string };
  usage?: TokenUsage;
};

export type SpecialistDecision =
  | { kind: "tool"; tool: string; args?: Record<string, unknown>; note?: string; usage?: TokenUsage }
  | FinalDecision
  | { kind: "needs_input"; question: string; options?: string[]; digest?: string; delivery?: DeliveryKind; usage?: TokenUsage };

export interface SpecialistBrain {
  decide(input: {
    manifest: AgentManifest;
    brief: TaskBrief;
    steps: readonly SpecialistStep[];
    /** 账号（BYOK 模型解析用；多步大脑按它取 unifiedLlmClient） */
    actorId?: string;
    signal?: AbortSignal;
  }): Promise<SpecialistDecision>;
}

export type SpecialistRunResult = {
  envelope: ResultEnvelope;
  steps: SpecialistStep[];
  /** 最后一次私有工具回执（inline 直出用；多步时为最后一步） */
  rawOutcome?: ToolOutcome;
  rawTool?: string;
  /** 步骤级风险审批挂起时的待执行步骤（供编排面持久化并在用户批准后续跑） */
  pendingStep?: PendingToolStep;
};

export type RunSpecialistInput = {
  manifest: AgentManifest;
  brief: TaskBrief;
  brain: SpecialistBrain;
  invokeTool: SpecialistToolInvoker;
  ctx: Omit<SpecialistInvokeContext, "signal">;
  signal?: AbortSignal;
  traceId: string;
  now?: () => number;
  onStep?: (step: SpecialistStep) => void;
  /** 断点续跑时已完成的步骤（不重放，序号继续递增） */
  initialSteps?: SpecialistStep[];
  /** 已通过入口审批的主工具调用放行配额（只放行主工具，循环内额外的危险调用仍需审批） */
  primaryApprovedCalls?: number;
  /** 入口主工具名（限定配额只放行该工具） */
  primaryTool?: string;
  /** 校验并消费一次性步骤批准哈希（由编排面结合服务端 approvalToken 验签维护） */
  isStepApproved?: (stepArgsHash: string) => boolean;
};

const STEP_APPROVAL_TTL_MS = 10 * 60_000;
const SUBACTION_CONFIRM_RE = /^(delete|remove|drop|purge|destroy|format)$/i;
const TOOL_CONFIRM_RE = /(^|\.)(delete|remove|drop|purge|format)$/i;

/**
 * 步骤级风险判定：多步循环内部不能只看入口 action，必须看本次调用的 tool 与底层 action 子操作。
 * 返回需要确认时挂起，由服务端 approvalToken（绑定 jobId+action+argsHash）验签后才放行。
 */
export function assessToolStepRisk(
  manifest: AgentManifest,
  tool: string,
  args: Record<string, unknown>,
): { needConfirm: boolean; reason?: string } {
  const sub = typeof args.action === "string" ? args.action.trim() : "";
  const configured = manifest.approvals.needsConfirmTools ?? [];
  if (configured.includes(tool) || (sub && configured.includes(`${tool}:${sub}`))) {
    return { needConfirm: true, reason: `工具 ${tool}${sub ? `(${sub})` : ""} 属于专家声明的需确认操作` };
  }
  if (sub && SUBACTION_CONFIRM_RE.test(sub)) {
    return { needConfirm: true, reason: `子操作 ${sub} 会删除/不可逆修改数据（${tool}）` };
  }
  if (!sub && TOOL_CONFIRM_RE.test(tool)) {
    return { needConfirm: true, reason: `工具 ${tool} 属于不可逆删除/修改操作` };
  }
  return { needConfirm: false };
}

export async function runSpecialist(input: RunSpecialistInput): Promise<SpecialistRunResult> {
  const { manifest, brief, brain, invokeTool, ctx, signal, traceId } = input;
  const now = input.now ?? Date.now;
  const t0 = now();
  const wallBudget = Math.max(1, Math.min(manifest.limits.wallMs, brief.budget.wallMs));
  const maxTurns = Math.max(1, Math.min(manifest.limits.maxTurns, brief.budget.llmCalls > 0 ? brief.budget.llmCalls : manifest.limits.maxTurns));
  const maxToolCalls = Math.max(1, Math.min(manifest.limits.maxToolCalls, brief.budget.toolCalls > 0 ? brief.budget.toolCalls : manifest.limits.maxToolCalls));

  const steps: SpecialistStep[] = [...(input.initialSteps ?? [])];
  let llmCalls = 0;
  let tokensIn = 0;
  let tokensOut = 0;
  let primaryQuota = Math.max(0, input.primaryApprovedCalls ?? 0);
  const lastInitial = steps.length > 0 ? steps[steps.length - 1]! : undefined;
  let lastRaw: ToolOutcome | undefined = lastInitial ? { ok: lastInitial.ok, result: lastInitial.result ?? {} } : undefined;
  let lastRawTool: string | undefined = lastInitial?.tool;
  const loopTurnLimit = Math.max(maxTurns, maxToolCalls + 1);

  const cost = (): EnvelopeCost => ({ ms: Math.max(0, now() - t0), llmCalls, tokensIn, tokensOut, toolCalls: steps.length });

  const finish = (decision: FinalDecision): SpecialistRunResult => {
    const status = decision.status ?? "completed";
    const envelope: ResultEnvelope = {
      jobId: brief.jobId,
      agent: manifest.id,
      manifestVersion: manifest.version,
      status,
      delivery: decision.delivery ?? deliveryFor(manifest, brief.action),
      digest: clipText(decision.digest ?? "", manifest.limits.outputDigestChars),
      facts: (decision.facts ?? []).slice(0, 10).map((f) => ({ ...f, value: clipText(String(f.value ?? ""), 120) })),
      artifacts: decision.artifacts ?? [],
      ...(decision.citations?.length ? { citations: decision.citations.slice(0, 5) } : {}),
      ...(decision.memoryProposals?.length ? { memoryProposals: decision.memoryProposals.slice(0, 5) } : {}),
      ...(decision.error ? { error: decision.error } : {}),
      cost: cost(),
      traceId,
    };
    return { envelope, steps, ...(lastRaw ? { rawOutcome: lastRaw, rawTool: lastRawTool } : {}) };
  };

  const partial = (reason: string): SpecialistRunResult => {
    const progressed = steps.length
      ? `已执行 ${steps.length} 步（${steps.map((s) => s.tool).join(" → ")}）`
      : "尚未执行任何工具";
    return finish({ kind: "final", status: "partial", delivery: "data", digest: `${reason}。${progressed}，可在下一轮带上已有进度续跑。` });
  };

  let noProgress = 0;
  let lastSignature = "";

  for (let turn = 1; turn <= loopTurnLimit; turn += 1) {
    if (signal?.aborted) {
      return finish({ kind: "final", status: "cancelled", delivery: "none", digest: "子任务已取消。" });
    }
    if (now() - t0 > wallBudget) return partial(`子任务超过墙钟预算 ${wallBudget}ms`);

    let decision: SpecialistDecision;
    try {
      decision = await brain.decide({ manifest, brief, steps: steps.slice(), actorId: ctx.actorId, ...(signal ? { signal } : {}) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return finish({
        kind: "final",
        status: "failed",
        delivery: "data",
        digest: clipText(`子任务执行异常：${message}`, manifest.limits.outputDigestChars),
        error: { code: "BRAIN_ERROR", message: clipText(message, 200), retryable: true },
      });
    }
    // 逐轮真实 usage 入账：partial / needs_input / failed 等非 final 退出也不再漏记 token
    tokensIn += decision.usage?.tokensIn ?? 0;
    tokensOut += decision.usage?.tokensOut ?? 0;
    llmCalls += decision.usage?.llmCalls ?? 1;
    if (decision.kind === "final") {
      return finish(decision);
    }
    if (decision.kind === "needs_input") {
      const envelope: ResultEnvelope = {
        jobId: brief.jobId,
        agent: manifest.id,
        manifestVersion: manifest.version,
        status: "needs_input",
        delivery: decision.delivery ?? "card",
        digest: clipText(decision.digest ?? decision.question, manifest.limits.outputDigestChars),
        facts: [],
        artifacts: [],
        next: [{ kind: "ask_user", question: decision.question, ...(decision.options?.length ? { options: decision.options } : {}) } satisfies EnvelopeNext],
        cost: cost(),
        traceId,
      };
      return { envelope, steps, ...(lastRaw ? { rawOutcome: lastRaw, rawTool: lastRawTool } : {}) };
    }

    // ── 工具步：先过隔离栅栏，再看预算 ──
    const tool = String(decision.tool ?? "").trim();
    if (!manifest.tools.includes(tool)) {
      return finish({
        kind: "final",
        status: "failed",
        delivery: "data",
        digest: `子 Agent 越界调用未授权工具「${tool}」，已拒绝。`,
        error: { code: "TOOL_NOT_ALLOWED", message: `tool ${tool} 不在 ${manifest.id} 清单内`, retryable: false },
      });
    }
    if (steps.length >= maxToolCalls) return partial(`子任务达到工具调用上限 ${maxToolCalls}`);
    if (now() - t0 > wallBudget) return partial(`子任务超过墙钟预算 ${wallBudget}ms`);

    // ── 步骤级风险审批闸：不看模型自填的 confirmed 布尔值，只认服务端验签后的一次性批准哈希或入口主调用配额 ──
    const stepArgs: Record<string, unknown> = decision.args ?? {};
    const risk = assessToolStepRisk(manifest, tool, stepArgs);
    if (risk.needConfirm) {
      const stepHash = hashArgs({ tool, args: stepArgs });
      const approvedOnce = input.isStepApproved ? input.isStepApproved(stepHash) : false;
      const approvedByPrimary = !approvedOnce && primaryQuota > 0 && (!input.primaryTool || tool === input.primaryTool);
      if (approvedByPrimary) primaryQuota -= 1;
      if (!approvedOnce && !approvedByPrimary) {
        const reason = risk.reason ?? "该步骤需要用户确认";
        const envelope: ResultEnvelope = {
          jobId: brief.jobId,
          agent: manifest.id,
          manifestVersion: manifest.version,
          status: "needs_confirm",
          delivery: "card",
          digest: clipText(`即将执行 ${tool}${stepArgs.action ? `(${String(stepArgs.action)})` : ""}：${reason}，请用户确认后继续。`, manifest.limits.outputDigestChars),
          facts: [{ key: "pendingTool", value: tool, source: "delegation" }],
          artifacts: [],
          next: [
            {
              kind: "confirm",
              confirm: {
                action: brief.action,
                title: `确认执行 ${tool}`,
                argsHash: stepHash,
                expiresAt: new Date(now() + STEP_APPROVAL_TTL_MS).toISOString(),
              },
            },
          ],
          cost: cost(),
          traceId,
        };
        return {
          envelope,
          steps,
          pendingStep: { tool, args: stepArgs, argsHash: stepHash, reason },
          ...(lastRaw ? { rawOutcome: lastRaw, rawTool: lastRawTool } : {}),
        };
      }
    }

    const stepStart = now();
    let outcome: ToolOutcome;
    try {
      outcome = await invokeTool(tool, stepArgs, { ...ctx, ...(signal ? { signal } : {}) });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      outcome = { ok: false, result: { ok: false, error: message } };
    }
    const step: SpecialistStep = {
      n: steps.length + 1,
      tool,
      args: stepArgs,
      ok: outcome.ok && outcome.result?.ok !== false,
      ms: Math.max(0, now() - stepStart),
      ...(decision.note ? { note: decision.note } : {}),
      result: outcome.result,
    };
    steps.push(step);
    lastRaw = outcome;
    lastRawTool = tool;
    input.onStep?.(step);

    let signature = "";
    try {
      signature = `${step.ok ? 1 : 0}:${JSON.stringify(outcome.result ?? {}).slice(0, 2048)}`;
    } catch {
      signature = `${step.ok ? 1 : 0}:${step.n}`;
    }
    if (signature === lastSignature) noProgress += 1;
    else {
      noProgress = 0;
      lastSignature = signature;
    }
    if (noProgress >= NO_PROGRESS_LIMIT) return partial(`子任务连续 ${NO_PROGRESS_LIMIT} 步无新进展`);
  }

  return partial(`子任务达到轮次上限 ${loopTurnLimit}`);
}

// ───────────────────────────── 内置大脑：单发专家 ─────────────────────────────

export type DirectBrainOptions = {
  /** 把 brief 映射成一次私有工具调用；缺省 tools[0] + brief.params */
  toolFor?: (manifest: AgentManifest, brief: TaskBrief) => string;
  now?: () => number;
};

/**
 * 单发大脑：第一轮调用私有工具，第二轮把回执压成 ResultEnvelope 交付。
 * 用于私有能力已经是"一步即达"的专家（travel/ride/shopping/flyai 现役复合入口）。
 */
export function createDirectBrain(options: DirectBrainOptions = {}): SpecialistBrain {
  const now = options.now ?? Date.now;
  return {
    async decide({ manifest, brief, steps }) {
      if (steps.length === 0) {
        return {
          kind: "tool",
          tool: options.toolFor ? options.toolFor(manifest, brief) : manifest.tools[0]!,
          args: { ...brief.params },
          note: clipText(brief.intent, 60),
          usage: { tokensIn: 0, tokensOut: 0, llmCalls: 0 },
        };
      }
      const last = steps[steps.length - 1]!;
      const outcome: ToolOutcome = { ok: last.ok, result: last.result ?? {} };
      const envelope = synthesizeEnvelopeFromToolResult({
        manifest,
        brief,
        jobId: brief.jobId,
        traceId: brief.jobId,
        toolName: last.tool,
        outcome,
        ms: steps.reduce((sum, s) => sum + s.ms, 0),
      });
      if (envelope.status === "failed") {
        return {
          kind: "final",
          status: "failed",
          delivery: "data",
          digest: envelope.digest,
          ...(envelope.error ? { error: envelope.error } : {}),
          usage: { tokensIn: 0, tokensOut: 0, llmCalls: 0 },
        };
      }
      return {
        kind: "final",
        status: "completed",
        delivery: envelope.delivery,
        digest: envelope.digest,
        facts: envelope.facts,
        artifacts: envelope.artifacts,
        usage: { tokensIn: 0, tokensOut: 0, llmCalls: 0 },
        ...(envelope.citations ? { citations: envelope.citations } : {}),
      };
    },
  };
}

/** 用例/基准：直接返回给定结果的桩大脑（不调工具）。 */
export function createScriptedBrain(script: SpecialistDecision[], delayMs = 0): SpecialistBrain {
  let i = 0;
  return {
    async decide({ signal }) {
      if (delayMs > 0) await abortableSleep(delayMs, signal);
      const next = script[Math.min(i, script.length - 1)];
      i += 1;
      if (!next) throw new Error("scripted brain exhausted");
      return next;
    },
  };
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}