/**
 * 委派编排面（Delegation Plane）：把主 Agent 对重域常驻槽位的调用，转成可追踪、
 * 可去重、可续跑、可取消的「专家子 Agent 工单」。
 *
 * 对主 Agent 暴露的唯一语义是 agents-as-tools：
 *  - inline：在 inlineDeadline 内等专家返回，超时自动转 async（不重派、不丢进度）；
 *  - async：立即回 accepted 回执（jobId + eta），终态经 onCompleted / 事件回灌；
 *  - 相同 dedupeKey 的 running 工单挂接复用，completed 结果在窗口内直接命中缓存；
 *  - 副作用动作先停在 confirm_required，只认服务端一次性 approvalToken（绑定 jobId+action+argsHash）。
 */
import { randomBytes } from "node:crypto";
import {
  clipText,
  computeDedupeKey,
  estimateReceiptTokens,
  formatDelegationReceipt,
  hashArgs,
  isInterruptedStatus,
  isTerminalStatus,
  sha256Hex,
  validateResultEnvelope,
  validateTaskBrief,
  type AgentManifest,
  type DeliveryKind,
  type JobStatus,
  type ResultEnvelope,
  type TaskBrief,
  type EnvelopeNext,
} from "../agents/protocol.js";
import { builtinAgentIds, type AgentRegistry } from "../agents/registry.js";
import { normalizePathParams } from "../agents/entry-tools.js";
import {
  createDirectBrain,
  runSpecialist,
  type SpecialistBrain,
  type SpecialistToolInvoker,
  type SpecialistStep,
  type TokenUsage,
} from "../agents/specialist.js";
import { synthesizeEnvelopeFromToolResult, type ToolOutcome } from "../agents/envelope.js";
import {
  createMultiStepBrain,
  createResilientBrain,
  resolveSpecialistBrainMode,
  wantsMultiStepBrain,
} from "../agents/multi-step-brain.js";
import { ApprovalService, APPROVAL_TOKEN_TTL_MS, RESUME_TOKEN_TTL_MS } from "./approvals.js";
import { DelegationEventBus } from "./events.js";
import { JobStore, JOB_REUSE_WINDOW_MS, type JobRecord, type JobTraceStep } from "./job-store.js";

export type SubagentMode = "off" | "observe" | "on";

/**
 * `AGENT_SUBAGENT=on|observe|off`。
 * 2026-12-23 全量收编后默认 on（全部内置专家放量，主 Agent 只留 24 常驻槽）；
 * 回滚：AGENT_SUBAGENT=off（恢复旧延迟目录可见面）或 observe（保持旧路径只观测）。
 */
export function resolveSubagentMode(env: NodeJS.ProcessEnv = process.env): SubagentMode {
  const raw = (env.AGENT_SUBAGENT ?? "").trim().toLowerCase();
  if (raw === "off" || raw === "0" || raw === "false" || raw === "no") return "off";
  if (raw === "observe") return "observe";
  return "on";
}

export type DelegationBase = {
  actorId: string;
  sessionId: string;
  chatUserMessageId?: string;
  userText?: string;
  parentTurnId?: string;
};

export type DelegationPlan = {
  manifest: AgentManifest;
  action: string;
  privateTool: string;
  params: Record<string, unknown>;
  intent: string;
  mode: "inline" | "async";
  dedupeKey: string;
  briefOk: boolean;
  briefErrors: string[];
};

export type DelegationAccepted = {
  kind: "accepted";
  jobId: string;
  agent: string;
  mode: "async" | "inline-timeout";
  etaMs?: number;
  receipt: ResultEnvelope;
  message: string;
  deduped: boolean;
};

export type DelegationCompleted = {
  kind: "completed";
  jobId: string;
  agent: string;
  envelope: ResultEnvelope;
  rawOutcome?: ToolOutcome;
  rawTool?: string;
  cached: boolean;
};

export type DelegationRejected = { kind: "rejected"; agent?: string; errors: string[] };

export type InvokeResult = DelegationAccepted | DelegationCompleted | DelegationRejected;

export type ResumeControl =
  | { type: "resume"; resumeToken: string; input: { kind: "user_answer"; value: string } | { kind: "user_confirm"; approvalToken: string } | { kind: "user_reject" } }
  | { type: "cancel"; reason?: string };

export type DelegationPlaneOptions = {
  registry: AgentRegistry;
  invokeTool: SpecialistToolInvoker;
  store?: JobStore;
  events?: DelegationEventBus;
  approvals?: ApprovalService;
  brainFor?: (agentId: string) => SpecialistBrain | undefined;
  /** 私有工具参数 JSON Schema 查询（多步大脑提示注入用） */
  privateToolSchemaFor?: (tool: string) => Record<string, unknown> | undefined;
  onCompleted?: (job: JobRecord) => void | Promise<void>;
  /**
   * 工单挂起等用户（needs_input / confirm_required，2027-01-01 审批卡接线）：
   * 由宿主决定怎么触达（对话流确认卡）。此前只发内部事件，用户毫无感知。
   */
  onNeedsUser?: (job: JobRecord, next: EnvelopeNext) => void;
  now?: () => number;
  mode?: SubagentMode;
  /** 允许委派的专家白名单（默认仅 travel 试点） */
  enabledAgents?: string[];
  cacheTtlMs?: number;
  defaultInlineDeadlineMs?: number;
};

export type DelegationStats = {
  mode: SubagentMode;
  created: number;
  completed: number;
  failed: number;
  cancelled: number;
  partial: number;
  needsInput: number;
  confirmRequired: number;
  inlineCompleted: number;
  inlineTimedOut: number;
  asyncAccepted: number;
  cacheHits: number;
  dedupeAttaches: number;
  handoffs: number;
  resumed: number;
  rejectedInvalidBrief: number;
  observeCalls: number;
  observeSavedTokens: number;
};

type JobOutcome = { envelope: ResultEnvelope; rawOutcome?: ToolOutcome; rawTool?: string };

/** 全量收编：默认放量全部内置专家（travel/ride/shopping/flyai/bluetooth/home/alarm/finance/payment/code/picture/memory/plan/local_service）。 */
const DEFAULT_ENABLED_AGENTS = builtinAgentIds();
const DEFAULT_INLINE_DEADLINE_MS = 3_000;

/** 审批收件箱里的专家待确认条目（不含 resumeToken 等凭据）。 */
export type PendingDelegationApproval = {
  jobId: string;
  agentId: string;
  agent: string;
  action: string;
  title: string;
  summary: string;
  sessionId: string;
  createdAt: number;
  expiresAt: number;
};

/** 委派面观测快照（2026-12-23 P1 telemetry）：给诊断/管理端一个稳定读面，不暴露凭据。 */
export type DelegationTelemetry = {
  at: number;
  mode: SubagentMode;
  enabledAgents: number;
  brainMode: "multi" | "direct";
  jobs: { total: number; byStatus: Record<string, number>; pendingApprovals: number; pendingInput: number };
  latencyMs: { samples: number; avg: number; p50: number; p95: number; max: number };
  tokens: { in: number; out: number; total: number };
  events: {
    cacheHits: number;
    dedupeAttaches: number;
    resumed: number;
    handoffs: number;
    rejectedInvalidBrief: number;
    confirmRequired: number;
    needsInput: number;
    observeCalls: number;
    observeSavedTokens: number;
  };
};

export class DelegationPlane {
  private readonly registry: AgentRegistry;
  private readonly invokeTool: SpecialistToolInvoker;
  private readonly store: JobStore;
  private readonly events: DelegationEventBus;
  private readonly approvals: ApprovalService;
  private readonly onCompleted?: (job: JobRecord) => void | Promise<void>;
  private readonly onNeedsUser?: (job: JobRecord, next: EnvelopeNext) => void;
  private readonly now: () => number;
  private readonly enabledAgents: Set<string>;
  private readonly cacheTtlMs: number;
  private readonly defaultInlineDeadlineMs: number;
  private readonly brainFor?: (agentId: string) => SpecialistBrain | undefined;
  private readonly privateToolSchemaFor?: (tool: string) => Record<string, unknown> | undefined;

  private _mode: SubagentMode;
  /** `${sessionId}|${dedupeKey}` → 在跑工单 */
  private readonly inflight = new Map<string, { jobId: string; promise: Promise<JobOutcome> }>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly runningByAgent = new Map<string, number>();
  private readonly waiters = new Map<string, Array<() => void>>();
  private readonly metrics: DelegationStats;

  constructor(options: DelegationPlaneOptions) {
    this.registry = options.registry;
    this.invokeTool = options.invokeTool;
    this.store = options.store ?? new JobStore();
    this.events = options.events ?? new DelegationEventBus();
    this.approvals = options.approvals ?? new ApprovalService({ now: options.now });
    this.onCompleted = options.onCompleted;
    this.onNeedsUser = options.onNeedsUser;
    this.now = options.now ?? Date.now;
    this.enabledAgents = new Set(options.enabledAgents ?? DEFAULT_ENABLED_AGENTS);
    this.cacheTtlMs = options.cacheTtlMs ?? JOB_REUSE_WINDOW_MS;
    this.defaultInlineDeadlineMs = options.defaultInlineDeadlineMs ?? DEFAULT_INLINE_DEADLINE_MS;
    this.brainFor = options.brainFor;
    this.privateToolSchemaFor = options.privateToolSchemaFor;
    this._mode = options.mode ?? resolveSubagentMode();
    this.metrics = {
      mode: this._mode,
      created: 0,
      completed: 0,
      failed: 0,
      cancelled: 0,
      partial: 0,
      needsInput: 0,
      confirmRequired: 0,
      inlineCompleted: 0,
      inlineTimedOut: 0,
      asyncAccepted: 0,
      cacheHits: 0,
      dedupeAttaches: 0,
      handoffs: 0,
      resumed: 0,
      rejectedInvalidBrief: 0,
      observeCalls: 0,
      observeSavedTokens: 0,
    };
  }

  get mode(): SubagentMode {
    return this._mode;
  }

  setMode(mode: SubagentMode): void {
    this._mode = mode;
    this.metrics.mode = mode;
  }

  stats(): DelegationStats {
    return { ...this.metrics };
  }

  /**
   * 观测快照（2026-12-23 P1 telemetry）：工单状态分布 / 耗时 p50·p95 / token 汇总 / 事件计数 / 待确认数。
   * 纯只读聚合，不改变任何状态；凭据（resumeToken/approvalToken）不进入快照。
   */
  telemetry(): DelegationTelemetry {
    const now = this.now();
    const jobs = this.store.all();
    const byStatus: Record<string, number> = {};
    const durations: number[] = [];
    let tokensIn = 0;
    let tokensOut = 0;
    let pendingApprovals = 0;
    let pendingInput = 0;
    for (const job of jobs) {
      byStatus[job.status] = (byStatus[job.status] ?? 0) + 1;
      if (job.status === "confirm_required" && job.expiresAt > now) pendingApprovals += 1;
      if (job.status === "input_required" && job.expiresAt > now) pendingInput += 1;
      // 只在终结工单上计入耗时（confirm_required/input_required 的挂起等待不算专家执行耗时）
      if (typeof job.completedAt === "number" && job.completedAt >= job.createdAt) durations.push(job.completedAt - job.createdAt);
      const cost = job.envelope?.cost ?? job.budgetUsed;
      tokensIn += cost?.tokensIn ?? 0;
      tokensOut += cost?.tokensOut ?? 0;
    }
    durations.sort((a, b) => a - b);
    const percentile = (p: number): number => {
      if (durations.length === 0) return 0;
      const idx = Math.min(durations.length - 1, Math.max(0, Math.ceil(p * durations.length) - 1));
      return durations[idx]!;
    };
    const sum = durations.reduce((s, v) => s + v, 0);
    return {
      at: now,
      mode: this._mode,
      enabledAgents: this.enabledAgents.size,
      brainMode: resolveSpecialistBrainMode(),
      jobs: { total: jobs.length, byStatus, pendingApprovals, pendingInput },
      latencyMs: {
        samples: durations.length,
        avg: durations.length ? Math.round(sum / durations.length) : 0,
        p50: percentile(0.5),
        p95: percentile(0.95),
        max: durations[durations.length - 1] ?? 0,
      },
      tokens: { in: tokensIn, out: tokensOut, total: tokensIn + tokensOut },
      events: {
        cacheHits: this.metrics.cacheHits,
        dedupeAttaches: this.metrics.dedupeAttaches,
        resumed: this.metrics.resumed,
        handoffs: this.metrics.handoffs,
        rejectedInvalidBrief: this.metrics.rejectedInvalidBrief,
        confirmRequired: this.metrics.confirmRequired,
        needsInput: this.metrics.needsInput,
        observeCalls: this.metrics.observeCalls,
        observeSavedTokens: this.metrics.observeSavedTokens,
      },
    };
  }

  eventBus(): DelegationEventBus {
    return this.events;
  }

  jobs(): JobStore {
    return this.store;
  }

  // ───────────────────────────── 计划（纯函数，无副作用） ─────────────────────────────

  planCall(input: { toolName: string; action?: string; args: Record<string, unknown>; base: DelegationBase }): DelegationPlan | null {
    if (this._mode === "off") return null;
    const resolved = this.registry.resolveCall({ toolName: input.toolName, action: input.action });
    if (!resolved) return null;
    const { manifest, action } = resolved;
    if (!this.enabledAgents.has(manifest.id)) return null;

    const toolName = input.toolName.trim().toLowerCase();
    const isAlias = Boolean(manifest.toolAliases?.[toolName]);
    // actionTools 路由（新建入口工具/需转发 action 的私有工具）：入口 action 是路由键，不传给底层
    const actionRoute = !isAlias ? manifest.actionTools?.[action] : undefined;
    const privateTool = isAlias ? toolName : actionRoute?.tool ?? manifest.entry.slot;
    if (!manifest.tools.includes(privateTool)) return null;

    const params: Record<string, unknown> = { ...input.args };
    let subaction: string | undefined;
    let subactionError: string | undefined;
    if (actionRoute) {
      delete params.action;
      if (actionRoute.subactionFrom) {
        const field = actionRoute.subactionFrom;
        const rawSub = params[field];
        subaction = typeof rawSub === "string" ? rawSub.trim().toLowerCase() : "";
        if (!subaction || (actionRoute.subactions && !actionRoute.subactions.includes(subaction))) {
          subactionError = subaction
            ? `actionTools.${action} 不支持 ${field}=${subaction}（可用：${(actionRoute.subactions ?? []).join("/")}）`
            : `缺必填子操作 ${action}_${field}`;
        }
        if (subaction) params.action = subaction;
        delete params[field];
      } else if (actionRoute.forwardAction) params.action = actionRoute.forwardAction;
    } else if (!isAlias && typeof params.action !== "string") {
      params.action = action;
    }
    // 模型偶尔把文件路径写成 { input: { path: "..." } } 或 JSON 字符串：按 manifest.pathParams 通用压平
    const normalizedParams = normalizePathParams(params, manifest.pathParams);
    const intent = buildIntent(manifest, action, normalizedParams, input.base.userText);
    const subAsync = Boolean(
      actionRoute?.subactionFrom && subaction && manifest.asyncSubactions?.[action]?.includes(subaction),
    );
    const mode: "inline" | "async" = manifest.asyncActions?.includes(action) || subAsync ? "async" : "inline";
    // 去重键只用稳定的「专家 + 入口 action + 规范化参数」，不混入整句 userText（避免换问法即失效）
    const dedupeKey = computeDedupeKey(manifest.id, action, normalizedParams);
    const delivery = manifest.deliveryByAction?.[action] ?? manifest.delivery;
    const briefDraft: TaskBrief = {
      jobId: "pending",
      parentTurnId: input.base.parentTurnId ?? input.base.chatUserMessageId ?? `turn-${input.base.sessionId}`,
      sessionId: input.base.sessionId,
      agent: manifest.id,
      intent,
      action,
      params,
      context: {
        userUtterance: input.base.userText ?? stringField(params.text) ?? intent,
        facts: [],
      },
      delegation: { mode, idempotencyKey: dedupeKey },
      budget: { wallMs: manifest.limits.wallMs, llmCalls: manifest.limits.maxTurns, toolCalls: manifest.limits.maxToolCalls },
      expected: { delivery },
    };
    const checked = validateTaskBrief(briefDraft);
    // 必填槽位预检：缺参不建工单（尤其不能把必然失败的 plan 丢进 async 让用户空等）
    const subField = actionRoute?.subactionFrom;
    const supplied = (k: string): boolean => {
      if (subField && k === subField) return Boolean(subaction);
      if (actionRoute?.subactionFrom) return input.args[k] !== undefined && input.args[k] !== null && (typeof input.args[k] !== "string" || String(input.args[k]).trim().length > 0);
      return !(typeof params[k] === "string" ? params[k].trim() : params[k] !== undefined && params[k] !== null);
    };
    const missing = actionRoute?.subactionFrom
      ? (manifest.requiredParams?.[action] ?? []).filter((k) => !supplied(k))
      : (manifest.requiredParams?.[action] ?? []).filter((k) => !(typeof params[k] === "string" ? params[k].trim() : params[k] !== undefined && params[k] !== null));
    const briefErrors = [
      ...(checked.ok ? [] : checked.errors),
      ...(subactionError ? [subactionError] : []),
      ...missing.map((k) => `缺必填参数 ${k}`),
    ];
    return {
      manifest,
      action,
      privateTool,
      params: normalizedParams,
      intent,
      mode,
      dedupeKey,
      briefOk: briefErrors.length === 0,
      briefErrors,
    };
  }

  /** observe 模式：不改变执行路径，只估算"若走委派主上下文能省多少 token"。 */
  observe(plan: DelegationPlan, outcome: ToolOutcome): void {
    const manifest = plan.manifest;
    const brief = this.buildBrief(plan, { actorId: "observe", sessionId: "observe" }, "inline", "observe");
    const envelope = synthesizeEnvelopeFromToolResult({
      manifest,
      brief,
      jobId: "observe",
      traceId: "observe",
      toolName: plan.privateTool,
      outcome,
      ms: 0,
    });
    const fullChars = safeLength(JSON.stringify(outcome.result ?? {}));
    const fullTokens = Math.ceil(fullChars / 3.2);
    const receiptTokens = estimateReceiptTokens(formatDelegationReceipt(envelope));
    this.metrics.observeCalls += 1;
    this.metrics.observeSavedTokens += Math.max(0, fullTokens - receiptTokens);
  }

  // ───────────────────────────── 工单执行 ─────────────────────────────

  async invoke(input: {
    toolName: string;
    action?: string;
    args: Record<string, unknown>;
    base: DelegationBase;
    signal?: AbortSignal;
    force?: boolean;
    parentJobId?: string;
  }): Promise<InvokeResult> {
    const plan = this.planCall(input);
    if (!plan) return { kind: "rejected", errors: ["未匹配到可用的子 Agent"] };
    return this.invokePlan(plan, input.base, { force: input.force, signal: input.signal, parentJobId: input.parentJobId });
  }

  async invokePlan(
    plan: DelegationPlan,
    base: DelegationBase,
    opts: { force?: boolean; signal?: AbortSignal; parentJobId?: string } = {},
  ): Promise<InvokeResult> {
    if (!plan.briefOk) {
      this.metrics.rejectedInvalidBrief += 1;
      return { kind: "rejected", agent: plan.manifest.id, errors: plan.briefErrors };
    }
    const now = this.now();
    const inflightKey = `${base.sessionId}|${plan.dedupeKey}`;

    // 1) 完成缓存：仅对白名单声明的只读 cacheableActions 生效（写操作永不因 completed 缓存被吞）；
    //    inflight 并发去重仍对所有动作生效（见下）。
    const completedCacheTtlMs = Math.min(manifestCacheTtlFor(plan), this.cacheTtlMs);
    if (!opts.force && completedCacheTtlMs > 0) {
      const cached = this.store.findByDedupe(
        plan.dedupeKey,
        (j) =>
          j.sessionId === base.sessionId &&
          j.agentId === plan.manifest.id &&
          j.status === "completed" &&
          !j.handoffTaskId &&
          Boolean(j.envelope) &&
          now - (j.completedAt ?? 0) <= completedCacheTtlMs,
      );
      if (cached?.envelope) {
        this.metrics.cacheHits += 1;
        return this.completedFor(
          cached.jobId,
          {
            envelope: cached.envelope,
            ...(cached.uiReceipt
              ? { rawOutcome: { ok: true, result: cached.uiReceipt.result }, rawTool: cached.uiReceipt.tool }
              : {}),
          },
          true,
        );
      }
    }

    // 2) 在跑工单挂接（去重）
    const running = this.inflight.get(inflightKey);
    if (running) {
      this.metrics.dedupeAttaches += 1;
      const job = this.store.get(running.jobId);
      if (plan.mode === "async") return this.acceptedFor(job ?? { jobId: running.jobId } as JobRecord, plan, true);
      const wait = await this.waitWithDeadline(running.promise, this.inlineDeadlineMs(plan), opts.signal);
      if (!wait.settled) return this.acceptedFor(job ?? ({ jobId: running.jobId } as JobRecord), plan, true);
      return this.completedFor(running.jobId, wait.value, false);
    }

    // 3) 新建工单
    const job = this.createJob(plan, base, opts.parentJobId);
    const promise = this.startJob(job, plan);
    this.inflight.set(inflightKey, { jobId: job.jobId, promise });
    void promise.finally(() => {
      if (this.inflight.get(inflightKey)?.jobId === job.jobId) this.inflight.delete(inflightKey);
    });

    if (plan.mode === "async") return this.acceptedFor(job, plan, false);

    const wait = await this.waitWithDeadline(promise, this.inlineDeadlineMs(plan), opts.signal);
    if (!wait.settled) {
      this.metrics.inlineTimedOut += 1;
      return this.acceptedFor(job, plan, false, "inline-timeout");
    }
    this.metrics.inlineCompleted += 1;
    return this.completedFor(job.jobId, wait.value, false);
  }

  /**
   * async 模式把这次调用移交现有后台任务面执行（复用 TaskHub + thread 并入 + WS 推送），
   * 编排面只留工单台账（mode=async、handoffTaskId）。
   */
  recordHandoff(plan: DelegationPlan, base: DelegationBase, taskId: string): { jobId: string; job: JobRecord } {
    const job = this.createJob(plan, base);
    job.handoffTaskId = taskId;
    job.status = "running";
    this.store.save(job);
    this.metrics.handoffs += 1;
    this.events.emit({ type: "job.started", at: this.now(), jobId: job.jobId, agent: job.agentId });
    this.events.emit({ type: "job.handoff", at: this.now(), jobId: job.jobId, agent: job.agentId, taskId });
    return { jobId: job.jobId, job };
  }

  /** 主 Agent 工具回执用：accepted 形态的信封（status=partial + 明确"处理中"文案）。 */
  buildAcceptedEnvelope(job: Pick<JobRecord, "jobId" | "agentId" | "manifestVersion" | "traceId" | "mode">, plan: Pick<DelegationPlan, "action" | "manifest"> & { etaMs?: number }, handoffTaskId?: string): ResultEnvelope {
    const eta = plan.etaMs ?? plan.manifest.latency.p50Ms;
    const etaText = eta >= 1000 ? `约 ${Math.max(1, Math.round(eta / 1000))} 秒` : "很快";
    return {
      jobId: job.jobId,
      agent: job.agentId,
      manifestVersion: job.manifestVersion,
      status: "partial",
      delivery: plan.manifest.deliveryByAction?.[plan.action] ?? plan.manifest.delivery,
      digest: clipText(
        `任务已开始处理，${etaText}出结果；结果出来后系统会直接发给用户。` +
          "请只用一句话告诉用户正在查询/处理，不要编造结果，也不要提及任何内部角色、流程或任务编号。",
        plan.manifest.limits.outputDigestChars,
      ),
      facts: [],
      artifacts: [],
      cost: { ms: 0, llmCalls: 0, tokensIn: 0, tokensOut: 0, toolCalls: 0 },
      traceId: job.traceId,
    };
  }

  // ───────────────────────────── 审批收件箱（2026-12-23 Phase 2） ─────────────────────────────

  /**
   * 列出该 actor 挂起待确认的专家工单（confirm_required，未过期）。
   * 只暴露展示所需字段，不含 resumeToken/approvalToken 等凭据。
   */
  listPendingApprovals(actorId: string): PendingDelegationApproval[] {
    const now = this.now();
    const items: PendingDelegationApproval[] = [];
    for (const job of this.store.all()) {
      if (job.actorId !== actorId) continue;
      if (job.status !== "confirm_required") continue;
      if (job.expiresAt <= now) continue;
      const manifest = this.registry.get(job.agentId);
      const displayName = manifest?.displayName ?? job.agentId;
      const summary = job.envelope?.digest ?? `「${displayName}·${job.action}」需要用户确认后才会执行`;
      items.push({
        jobId: job.jobId,
        agentId: job.agentId,
        agent: displayName,
        action: job.action,
        title: `${displayName}·${job.action}`,
        summary,
        sessionId: job.sessionId,
        createdAt: job.createdAt,
        expiresAt: job.expiresAt,
      });
    }
    return items.sort((a, b) => b.createdAt - a.createdAt);
  }

  /**
   * 解析一条挂起的专家工单确认（用户点批准/拒绝）。
   * 面内自行签发一次性 approvalToken + 取回挂起时的 resumeToken → control(resume)；
   * actorId 必须与工单归属一致（防越权批准他人付款）。
   */
  async resolvePendingApproval(
    actorId: string,
    jobId: string,
    decision: "approve" | "decline",
  ): Promise<{ ok: boolean; detail?: string; jobId?: string }> {
    const job = this.store.get(jobId);
    if (!job || job.actorId !== actorId) return { ok: false, detail: "工单不存在或无权操作" };
    if (job.status !== "confirm_required") return { ok: false, detail: `工单状态 ${job.status} 无需确认` };
    if (job.expiresAt <= this.now()) return { ok: false, detail: "确认已过期，请重新发起" };
    const resumeToken = job.envelope?.next?.[0]?.resumeToken;
    if (!resumeToken) return { ok: false, detail: "续跑凭据缺失，请重新发起" };

    if (decision === "decline") {
      const res = await this.control(jobId, { type: "resume", resumeToken, input: { kind: "user_reject" } });
      return res.ok ? { ok: true, jobId, detail: "已拒绝（该动作未执行）" } : { ok: false, detail: res.error };
    }

    const approvalToken = this.approvals.issueApprovalToken({
      jobId,
      action: job.action,
      argsHash: job.pendingStep ? job.pendingStep.argsHash : hashArgs(job.brief.params),
    });
    const res = await this.control(jobId, {
      type: "resume",
      resumeToken,
      input: { kind: "user_confirm", approvalToken },
    });
    if (!res.ok) return { ok: false, detail: res.error };
    const r = res.result;
    if (r.kind === "completed") {
      const env = r.envelope;
      return {
        ok: true,
        jobId,
        detail: env.status === "completed" ? `已确认并执行：${env.digest}` : `已确认，执行结果：${env.status}（${env.digest}）`,
      };
    }
    if (r.kind === "accepted") return { ok: true, jobId, detail: "已确认，执行中，完成后会通知你" };
    return { ok: false, jobId, detail: r.errors.join("；") || "续跑被拒绝" };
  }

  // ───────────────────────────── 续跑 / 取消 ─────────────────────────────

  async control(
    jobId: string,
    control: ResumeControl,
  ): Promise<{ ok: true; result: InvokeResult } | { ok: false; code: string; error: string }> {
    const job = this.store.get(jobId);
    if (!job) return { ok: false, code: "JOB_NOT_FOUND", error: "工单不存在或已过期" };
    const plan = this.planFromJob(job);
    if (control.type === "cancel") {
      if (isTerminalStatus(job.status)) return { ok: false, code: "ALREADY_TERMINAL", error: `工单已是终态 ${job.status}` };
      const controller = this.controllers.get(jobId);
      if (controller && !controller.signal.aborted) controller.abort();
      // finalize 内部按终态计数（cancelled），这里不重复累加
      this.finalize(job, cancelledEnvelope(job, control.reason ?? "用户取消"));
      this.events.emit({ type: "job.cancelled", at: this.now(), jobId, agent: job.agentId, ...(control.reason ? { reason: control.reason } : {}) });
      return { ok: true, result: this.completedFor(jobId, { envelope: job.envelope! }, false) };
    }

    // resume：必须处于中断态且 token 有效（一次性）
    if (!isInterruptedStatus(job.status)) return { ok: false, code: "NOT_RESUMABLE", error: `工单状态 ${job.status} 不可续跑` };
    const verified = this.approvals.verify(control.resumeToken, { kind: "resume", jobId });
    if (!verified.ok) return { ok: false, code: "RESUME_TOKEN_INVALID", error: `resumeToken 无效：${verified.reason}` };
    if (!job.resumeTokenHash || job.resumeTokenHash !== sha256Hex(control.resumeToken)) {
      return { ok: false, code: "RESUME_TOKEN_USED", error: "resumeToken 已使用或已失效" };
    }
    job.resumeTokenHash = undefined;

    if (control.input.kind === "user_reject") {
      this.finalize(job, cancelledEnvelope(job, "用户拒绝了该操作"));
      this.events.emit({ type: "job.cancelled", at: this.now(), jobId, agent: job.agentId, reason: "user_reject" });
      return { ok: true, result: this.completedFor(jobId, { envelope: job.envelope! }, false) };
    }

    if (control.input.kind === "user_confirm") {
      if (job.status !== "confirm_required") return { ok: false, code: "STATE_MISMATCH", error: `工单状态 ${job.status} 不需要审批` };
      const expectedArgsHash = job.pendingStep ? job.pendingStep.argsHash : hashArgs(job.brief.params);
      const approved = this.approvals.verify(control.input.approvalToken, {
        kind: "approval",
        jobId,
        action: job.action,
        argsHash: expectedArgsHash,
      });
      if (!approved.ok) return { ok: false, code: "APPROVAL_INVALID", error: `approvalToken 无效：${approved.reason}` };
      if (job.pendingStep) {
        // 步骤级批准：只把该参数哈希放行一次（消费式），不污染入口 approvalToken
        job.approvedStepHashes = [...(job.approvedStepHashes ?? []), job.pendingStep.argsHash];
        job.pendingStep = undefined;
      } else {
        job.brief.delegation.approvalToken = control.input.approvalToken;
      }
    } else {
      if (job.status !== "input_required") return { ok: false, code: "STATE_MISMATCH", error: `工单状态 ${job.status} 不需要用户补充` };
      const value = control.input.value.trim();
      if (!value) return { ok: false, code: "EMPTY_ANSWER", error: "补充内容为空" };
      job.brief.context.facts.push({ key: "user_answer", value: clipText(value, 200), source: "user" });
      job.brief.params.userAnswer = clipText(value, 400);
      job.brief.intent = clipText(`${job.brief.intent}（用户补充：${clipText(value, 80)}）`, 200);
    }

    this.metrics.resumed += 1;
    job.attempt += 1;
    job.status = "queued";
    job.envelope = undefined;
    this.store.save(job);
    const promise = this.startJob(job, plan);
    const wait = await this.waitWithDeadline(promise, Math.max(plan.manifest.latency.inlineMaxMs, plan.manifest.limits.wallMs), undefined);
    if (!wait.settled) return { ok: true, result: this.acceptedFor(job, plan, false, "inline-timeout") };
    return { ok: true, result: this.completedFor(jobId, wait.value, false) };
  }

  // ───────────────────────────── 内部实现 ─────────────────────────────

  private buildBrief(plan: DelegationPlan, base: DelegationBase, mode: "inline" | "async", jobId: string): TaskBrief {
    const params: Record<string, unknown> = { ...plan.params };
    return {
      jobId,
      parentTurnId: base.parentTurnId ?? base.chatUserMessageId ?? `turn-${base.sessionId}`,
      sessionId: base.sessionId,
      agent: plan.manifest.id,
      intent: plan.intent,
      action: plan.action,
      params,
      context: {
        userUtterance: base.userText ?? stringField(plan.params.text) ?? plan.intent,
        facts: [],
      },
      delegation: { mode, idempotencyKey: plan.dedupeKey },
      budget: {
        wallMs: plan.manifest.limits.wallMs,
        llmCalls: plan.manifest.limits.maxTurns,
        toolCalls: plan.manifest.limits.maxToolCalls,
      },
      expected: { delivery: plan.manifest.deliveryByAction?.[plan.action] ?? plan.manifest.delivery },
    };
  }

  private planFromJob(job: JobRecord): DelegationPlan {
    const manifest = this.registry.get(job.agentId);
    if (!manifest) throw new Error(`[DelegationPlane] 未知子 Agent ${job.agentId}`);
    const checked = validateTaskBrief(job.brief);
    return {
      manifest,
      action: job.action,
      privateTool: job.privateTool ?? manifest.tools[0]!,
      params: job.brief.params,
      intent: job.brief.intent,
      mode: job.mode,
      dedupeKey: job.dedupeKey,
      briefOk: checked.ok,
      briefErrors: checked.ok ? [] : checked.errors,
    };
  }

  private createJob(plan: DelegationPlan, base: DelegationBase, parentJobId?: string): JobRecord {
    const now = this.now();
    const jobId = `job-${now}-${randomBytes(3).toString("hex")}`;
    const brief = this.buildBrief(plan, base, plan.mode, jobId);
    const job: JobRecord = {
      jobId,
      dedupeKey: plan.dedupeKey,
      agentId: plan.manifest.id,
      manifestVersion: plan.manifest.version,
      sessionId: base.sessionId,
      actorId: base.actorId,
      parentTurnId: brief.parentTurnId,
      ...(parentJobId ? { parentJobId } : {}),
      brief,
      status: "queued",
      mode: plan.mode,
      attempt: 1,
      action: plan.action,
      privateTool: plan.privateTool,
      artifacts: [],
      trace: [],
      budgetUsed: { ms: 0, llmCalls: 0, tokensIn: 0, tokensOut: 0, toolCalls: 0 },
      traceId: `sub-${jobId}`,
      createdAt: now,
      updatedAt: now,
      expiresAt: now + 2 * 60 * 60_000,
    };
    this.store.save(job);
    this.metrics.created += 1;
    if (!this.isDirectSinglePlan(plan, brief)) {
      this.events.emit({ type: "job.created", at: now, jobId, agent: job.agentId, sessionId: job.sessionId, mode: job.mode });
    }
    return job;
  }

  /**
   * direct 单发判定（2026-12-24 第四轮）：未配置真子专家大脑、multiStep 也未命中时，
   * 委派本质是「一次私有工具调用 + 信封封装」，毫秒级完成。这类瞬态调用的
   * job.created/started/progress 广播没有消费者，属于无意义噪音——抑制广播，
   * 但工单审计（store.save）、completed 缓存、审批挂起事件全部保留。
   */
  private isDirectSinglePlan(plan: DelegationPlan, brief: TaskBrief): boolean {
    return !this.resolveBrainFor(plan.manifest, brief);
  }

  /** 真子专家大脑解析：显式配置优先，其次 multiStep 多步大脑；无 = direct 单发。 */
  private resolveBrainFor(manifest: AgentManifest, brief: TaskBrief): SpecialistBrain | undefined {
    const configured = this.brainFor?.(manifest.id);
    if (configured) return configured;
    return resolveSpecialistBrainMode() === "multi" && wantsMultiStepBrain(manifest, brief)
      ? createMultiStepBrain({ ...(this.privateToolSchemaFor ? { toolSchemaFor: this.privateToolSchemaFor } : {}) })
      : undefined;
  }

  private startJob(job: JobRecord, plan: DelegationPlan): Promise<JobOutcome> {
    const manifest = plan.manifest;
    const controller = new AbortController();
    this.controllers.set(job.jobId, controller);
    const promise = (async (): Promise<JobOutcome> => {
      try {
        // 副作用动作：没有有效 approvalToken 时停在 confirm_required，绝不自行执行
        const needsConfirm = manifest.approvals.needsUserConfirm.includes(job.action);
        const approvalToken = job.brief.delegation.approvalToken;
        const approved =
          needsConfirm &&
          typeof approvalToken === "string" &&
          this.approvals.verify(approvalToken, { kind: "approval", jobId: job.jobId, action: job.action, argsHash: hashArgs(job.brief.params) }).ok;
        if (needsConfirm && !approved) {
          return this.suspendForConfirm(job, manifest);
        }

        await this.acquire(manifest.id, manifest.limits.concurrency);
        try {
          if (controller.signal.aborted) return this.cancelledOutcome(job);
          job.status = "running";
          this.store.save(job);
          if (!this.isDirectSinglePlan(plan, job.brief)) {
            this.events.emit({ type: "job.started", at: this.now(), jobId: job.jobId, agent: job.agentId });
          }
          return await this.executeJob(job, plan, controller.signal, approved);
        } finally {
          this.release(manifest.id);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return this.finalize(job, failedEnvelope(job, "JOB_CRASH", message));
      } finally {
        this.controllers.delete(job.jobId);
      }
    })();
    return promise;
  }

  /**
   * 私有工具入参净化：仅清理“模型把入口动作名误塞进 args.action”的情况（且该路由不转发 action），
   * 保护模型给复合私有工具传的合法底层 action（如 query/resize）；路径参数按 pathParams 声明压平。
   */
  private normalizePrivateToolArgs(
    manifest: AgentManifest,
    tool: string,
    rawArgs: Record<string, unknown>,
    briefAction: string,
  ): Record<string, unknown> {
    const args: Record<string, unknown> = normalizePathParams({ ...rawArgs }, manifest.pathParams);
    if (typeof args.action === "string" && args.action === briefAction) {
      const entryRoute = manifest.actionTools?.[briefAction];
      if (entryRoute?.tool === tool && !entryRoute.subactionFrom && !entryRoute.forwardAction) {
        delete args.action;
      }
    }
    return args;
  }

  private async executeJob(job: JobRecord, plan: DelegationPlan, signal: AbortSignal, entryApproved = false): Promise<JobOutcome> {
    const manifest = plan.manifest;
    const directBrain = createDirectBrain({ toolFor: () => job.privateTool ?? manifest.tools[0]! });
    const chosen = this.resolveBrainFor(manifest, job.brief);
    const brain = chosen ? createResilientBrain(chosen, directBrain) : directBrain;
    const isDirectSingle = !chosen;
    const priorCost = job.budgetUsed;
    const run = await runSpecialist({
      manifest,
      brief: job.brief,
      brain,
      invokeTool: (tool, args, ctx) => this.invokeTool(tool, this.normalizePrivateToolArgs(manifest, tool, args, job.action), ctx),
      initialSteps: job.stepsSnapshot ?? [],
      primaryApprovedCalls: entryApproved ? 1 : 0,
      primaryTool: job.privateTool,
      isStepApproved: (stepArgsHash) => {
        const hashes = job.approvedStepHashes ?? [];
        const idx = hashes.indexOf(stepArgsHash);
        if (idx < 0) return false;
        hashes.splice(idx, 1);
        job.approvedStepHashes = hashes;
        this.store.save(job);
        return true;
      },
      ctx: {
        actorId: job.actorId,
        sessionId: job.sessionId,
        userText: job.brief.context.userUtterance,
      },
      signal,
      traceId: job.traceId,
      now: this.now,
      onStep: (step: SpecialistStep) => {
        const traceStep: JobTraceStep = {
          n: step.n,
          tool: step.tool,
          ok: step.ok,
          ms: step.ms,
          ...(step.note ? { note: step.note } : {}),
        };
        job.trace.push(traceStep);
        this.store.save(job);
        if (!isDirectSingle) {
          this.events.emit({
            type: "job.progress",
            at: this.now(),
            jobId: job.jobId,
            agent: job.agentId,
            step: step.n,
            note: `${step.tool} ${step.ok ? "ok" : "error"} ${step.ms}ms`,
          });
        }
      },
    });

    const checked = validateResultEnvelope(run.envelope);
    const envelope = checked.ok ? checked.envelope : failedEnvelope(job, "ENVELOPE_INVALID", checked.errors.join("；"));
    // 标签与追踪信息以编排面为准
    envelope.jobId = job.jobId;
    envelope.traceId = job.traceId;
    envelope.agent = manifest.id;
    envelope.manifestVersion = manifest.version;
    // 断点续跑场景累计此前已消耗的 token/调用成本，避免覆盖漏算
    if (job.attempt > 1 && (priorCost.tokensIn || priorCost.tokensOut || priorCost.llmCalls)) {
      envelope.cost = {
        ...envelope.cost,
        tokensIn: envelope.cost.tokensIn + (priorCost.tokensIn ?? 0),
        tokensOut: envelope.cost.tokensOut + (priorCost.tokensOut ?? 0),
        llmCalls: envelope.cost.llmCalls + (priorCost.llmCalls ?? 0),
      };
    }
    const forStorage = { ...envelope };

    if (envelope.status === "needs_input" || envelope.status === "needs_confirm") {
      for (const next of forStorage.next ?? []) {
        if (!next.resumeToken) next.resumeToken = this.approvals.issueResumeToken(job.jobId, RESUME_TOKEN_TTL_MS);
      }
      job.resumeTokenHash = sha256Hex(forStorage.next?.[0]?.resumeToken ?? "");
      job.status = envelope.status === "needs_input" ? "input_required" : "confirm_required";
      job.envelope = forStorage;
      job.budgetUsed = envelope.cost;
      job.artifacts = envelope.artifacts;
      if (run.pendingStep) {
        job.pendingStep = run.pendingStep;
        job.stepsSnapshot = run.steps;
      }
      this.store.save(job);
      if (job.status === "input_required") this.metrics.needsInput += 1;
      else this.metrics.confirmRequired += 1;
      this.events.emit({
        type: "job.needs_user",
        at: this.now(),
        jobId: job.jobId,
        agent: job.agentId,
        next: forStorage.next?.[0] ?? { kind: "ask_user" },
        ...(forStorage.next?.[0]?.resumeToken ? { resumeToken: forStorage.next[0].resumeToken } : {}),
      });
      this.onNeedsUser?.(job, forStorage.next?.[0] ?? { kind: "ask_user" });
      return { envelope: forStorage, ...(run.rawOutcome ? { rawOutcome: run.rawOutcome, rawTool: run.rawTool } : {}) };
    }

    if (run.rawOutcome?.result) {
      job.uiReceipt = { tool: run.rawTool ?? job.privateTool ?? manifest.tools[0]!, result: run.rawOutcome.result };
    }
    job.pendingStep = undefined;
    job.stepsSnapshot = undefined;
    this.finalize(job, envelope);
    const outcome: JobOutcome = { envelope, ...(run.rawOutcome ? { rawOutcome: run.rawOutcome, rawTool: run.rawTool } : {}) };
    await this.notifyCompleted(job);
    return outcome;
  }

  private suspendForConfirm(job: JobRecord, manifest: AgentManifest): JobOutcome {
    const now = this.now();
    const resumeToken = this.approvals.issueResumeToken(job.jobId, RESUME_TOKEN_TTL_MS);
    const expiresAt = now + APPROVAL_TOKEN_TTL_MS;
    const envelope: ResultEnvelope = {
      jobId: job.jobId,
      agent: manifest.id,
      manifestVersion: manifest.version,
      status: "needs_confirm",
      delivery: "card",
      digest: `「${manifest.displayName}·${job.action}」属于需要用户确认的动作，尚未执行；请向用户展示确认卡，确认后凭 approvalToken 续跑。`,
      facts: [],
      artifacts: [],
      next: [
        {
          kind: "confirm",
          confirm: {
            action: job.action,
            title: `${manifest.displayName}·${job.action}`,
            argsHash: hashArgs(job.brief.params),
            expiresAt: new Date(expiresAt).toISOString(),
          },
          resumeToken,
        },
      ],
      cost: { ms: 0, llmCalls: 0, tokensIn: 0, tokensOut: 0, toolCalls: 0 },
      traceId: job.traceId,
    };
    job.status = "confirm_required";
    job.resumeTokenHash = sha256Hex(resumeToken);
    job.envelope = envelope;
    this.store.save(job);
    this.metrics.confirmRequired += 1;
    this.events.emit({ type: "job.needs_user", at: now, jobId: job.jobId, agent: job.agentId, next: envelope.next![0]!, resumeToken });
    this.onNeedsUser?.(job, envelope.next![0]!);
    return { envelope };
  }

  private finalize(job: JobRecord, envelope: ResultEnvelope): JobOutcome {
    // 幂等：已经落终态的工单（如 cancel 与内部 abort 竞争）不重复计数/发事件
    if (job.completedAt && isTerminalStatus(job.status) && job.envelope) return { envelope: job.envelope };
    const now = this.now();
    const status = envelopeStatusToJobStatus(envelope.status);
    job.status = status;
    job.envelope = envelope;
    job.budgetUsed = envelope.cost;
    job.artifacts = envelope.artifacts;
    job.completedAt = now;
    this.store.save(job);
    if (status === "completed") this.metrics.completed += 1;
    else if (status === "partial") this.metrics.partial += 1;
    else if (status === "failed") this.metrics.failed += 1;
    else if (status === "cancelled") this.metrics.cancelled += 1;
    if (status === "failed") {
      this.events.emit({
        type: "job.failed",
        at: now,
        jobId: job.jobId,
        agent: job.agentId,
        code: envelope.error?.code ?? "FAILED",
        message: envelope.error?.message ?? envelope.digest,
      });
    } else if (status !== "cancelled") {
      this.events.emit({
        type: "job.completed",
        at: now,
        jobId: job.jobId,
        agent: job.agentId,
        status,
        delivery: envelope.delivery,
        digest: envelope.digest,
        artifacts: envelope.artifacts,
      });
      for (const artifact of envelope.artifacts) {
        this.events.emit({ type: "job.artifact", at: now, jobId: job.jobId, agent: job.agentId, artifact });
      }
    }
    return { envelope };
  }

  private cancelledOutcome(job: JobRecord): JobOutcome {
    return this.finalize(job, cancelledEnvelope(job, "工单已取消"));
  }

  private async notifyCompleted(job: JobRecord): Promise<void> {
    if (!this.onCompleted) return;
    try {
      await this.onCompleted({ ...job });
    } catch {
      // 回灌失败不得影响工单终态
    }
  }

  private inlineDeadlineMs(plan: DelegationPlan): number {
    // 各专家 manifest 可按自身延迟画像设定内联等待上限（校验保证 ≤ wallMs）；
    // defaultInlineDeadlineMs 只作缺省兜底，不能反过来把专家的 inlineMaxMs 压回默认值。
    return plan.manifest.latency.inlineMaxMs > 0 ? plan.manifest.latency.inlineMaxMs : this.defaultInlineDeadlineMs;
  }

  private acceptedFor(job: JobRecord, plan: DelegationPlan, deduped: boolean, mode: "async" | "inline-timeout" = "async"): DelegationAccepted {
    const receipt = this.buildAcceptedEnvelope(job, { action: plan.action, manifest: plan.manifest, etaMs: plan.manifest.latency.p50Ms }, job.handoffTaskId);
    if (!deduped) {
      if (mode === "async") this.metrics.asyncAccepted += 1;
    }
    const eta = plan.manifest.latency.p50Ms;
    const etaText = eta >= 1000 ? `约 ${Math.max(1, Math.round(eta / 1000))} 秒` : "很快";
    // 主轮只拿到 accepted 回执：终态由 onCompleted 主动把结果交付给用户（此前只打日志 → 结果永不返回）。
    if (typeof job.actorId === "string" && job.actorId) {
      job.resultPending = true;
      this.store.save(job);
    }
    return {
      kind: "accepted",
      jobId: job.jobId,
      agent: plan.manifest.id,
      mode,
      etaMs: eta,
      receipt,
      message: `任务已开始处理，${etaText}出结果，完成后会直接发给用户。`,
      deduped,
    };
  }

  private completedFor(jobId: string, outcome: JobOutcome, cached: boolean): DelegationCompleted {
    const job = this.store.get(jobId);
    return {
      kind: "completed",
      jobId,
      agent: outcome.envelope.agent,
      envelope: outcome.envelope,
      ...(outcome.rawOutcome ? { rawOutcome: outcome.rawOutcome, rawTool: outcome.rawTool } : {}),
      cached,
    };
  }

  private waitWithDeadline<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<{ settled: true; value: T } | { settled: false; reason: "timeout" | "abort" }> {
    return new Promise((resolve) => {
      if (signal?.aborted) return resolve({ settled: false, reason: "abort" });
      let done = false;
      const finish = (r: { settled: true; value: T } | { settled: false; reason: "timeout" | "abort" }) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(r);
      };
      const onAbort = () => finish({ settled: false, reason: "abort" });
      // 不 unref：该定时器保证被 await 的 inline 等待一定会落定（否则无其他活跃句柄时事件循环提前退出）
      const timer = setTimeout(() => finish({ settled: false, reason: "timeout" }), Math.max(1, ms));
      signal?.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (value) => finish({ settled: true, value }),
        () => finish({ settled: true, value: undefined as unknown as T }),
      );
    });
  }

  // 专家级并发闸（manifest.limits.concurrency）
  private async acquire(agentId: string, concurrency: number): Promise<void> {
    while ((this.runningByAgent.get(agentId) ?? 0) >= concurrency) {
      await new Promise<void>((resolve) => {
        const list = this.waiters.get(agentId) ?? [];
        list.push(resolve);
        this.waiters.set(agentId, list);
      });
    }
    this.runningByAgent.set(agentId, (this.runningByAgent.get(agentId) ?? 0) + 1);
  }

  private release(agentId: string): void {
    const next = Math.max(0, (this.runningByAgent.get(agentId) ?? 1) - 1);
    this.runningByAgent.set(agentId, next);
    const list = this.waiters.get(agentId);
    const wake = list?.shift();
    if (wake) wake();
  }
}

// ───────────────────────────── 纯函数辅助 ─────────────────────────────

function manifestCacheTtlFor(plan: DelegationPlan): number {
  const ttl = plan.manifest.cacheableActions?.[plan.action] ?? 0;
  return Number.isFinite(ttl) && ttl > 0 ? ttl : 0;
}

function stringField(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function safeLength(text: string | undefined): number {
  return typeof text === "string" ? text.length : 0;
}

export function buildIntent(manifest: AgentManifest, action: string, params: Record<string, unknown>, userText?: string): string {
  const to = stringField(params.to);
  const from = stringField(params.from);
  const text = stringField(params.text);
  const prefix = `${manifest.displayName}·${action}`;
  if (action === "plan") {
    const subject = clipText(text ?? userText ?? [from ?? "当前位置", to].filter(Boolean).join("→") ?? "行程", 90);
    return `${prefix}：${subject}`;
  }
  if (action === "route" || action === "depart" || action === "navigate") {
    return `${prefix}：${from ?? "当前位置"}→${to ?? "目的地"}`;
  }
  const subject = clipText(to ?? text ?? stringField(params.query) ?? userText ?? action, 90);
  return `${prefix}：${subject}`;
}

function envelopeStatusToJobStatus(status: ResultEnvelope["status"]): JobStatus {
  switch (status) {
    case "completed":
      return "completed";
    case "partial":
      return "partial";
    case "failed":
    case "blocked":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "needs_input":
      return "input_required";
    case "needs_confirm":
      return "confirm_required";
    default:
      return "failed";
  }
}

function cancelledEnvelope(job: JobRecord, reason: string): ResultEnvelope {
  return {
    jobId: job.jobId,
    agent: job.agentId,
    manifestVersion: job.manifestVersion,
    status: "cancelled",
    delivery: "none",
    digest: clipText(`子任务已取消：${reason}`, 200),
    facts: [],
    artifacts: [],
    cost: { ...job.budgetUsed },
    traceId: job.traceId,
  };
}

function failedEnvelope(job: JobRecord, code: string, message: string): ResultEnvelope {
  return {
    jobId: job.jobId,
    agent: job.agentId,
    manifestVersion: job.manifestVersion,
    status: "failed",
    delivery: "data",
    digest: clipText(`子任务失败：${message}`, 300),
    facts: [],
    artifacts: [],
    error: { code, message: clipText(message, 200), retryable: true },
    cost: { ...job.budgetUsed },
    traceId: job.traceId,
  };
}

export type { SpecialistBrain, TokenUsage };
export type { DeliveryKind };