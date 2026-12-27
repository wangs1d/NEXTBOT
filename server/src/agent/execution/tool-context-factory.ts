import type {
  ChatToolExecutionContext,
  ToolExecutedInfo,
  ToolExecuteStartInfo,
} from "../../external-model/types.js";
import type { AgentAccessMode } from "../agent-access-mode.js";
import type { BrainCenter } from "../../brain/index.js";
import type { ClientLocationWire } from "../../types/client-location.js";
import type { KnownLocation, ToolContext, ToolMediaCard, ToolRegistry } from "../../tools/tool-registry.js";
import type { ToolCallGuard } from "../../services/tool-call-guard.js";
import { recordToolUsageForPromotion } from "../../tools/tool-search/tool-promotion.js";
import { recordPreloadExecution } from "../../tools/tool-search/preload-feedback.js";
import { resolveCompositeCall, resolveEffectiveToolName } from "../../external-model/composite-chat-tools.js";
import { isSensitiveTool, stableStringify } from "../../services/tool-call-guard.js";
import { formatDelegationReceipt } from "../../agents/protocol.js";
import { DELEGATION_MODEL_RESULT_KEY } from "../../agents/envelope.js";
import type { DelegationPlane } from "../../delegation/plane.js";

export type ToolExecutionAccess = {
  agentAccessMode?: AgentAccessMode;
  phoneBridgeOnline?: boolean;
  /** 发起本轮的端型：手机端不连云端浏览器，浏览器类取数能力据此让位 */
  deviceClass?: "desktop" | "mobile";
  /** 按需位置：位置类工具（weather.get_local 等）在缺少经纬度时可向客户端请求实时 GPS */
  requestLocation?: (
    reason?: string,
    opts?: { maxAgeMs?: number; maxAccuracyMeters?: number },
  ) => Promise<ClientLocationWire | null>;
  /** 最近已知位置（内存缓存 → 本地位置历史），带 ageMs；实时 GPS 拿不到时的兜底 */
  getLastKnownLocation?: () => KnownLocation | null;
  /** 中途推送媒体卡（购物登录/支付二维码等）：聊天主路径由 WS 层装配 */
  pushMediaCards?: (cards: ToolMediaCard[]) => boolean | void;
  /** Agent 浏览器工作预览帧（agent_browser 无头执行时推页面截图）：聊天主路径装配 */
  pushBrowserPreview?: (frame: {
    sessionId: string;
    action: string;
    url: string;
    imageBase64: string;
    mode: string;
  }) => boolean | void;
};

export type ToolExecutionBase = {
  actorId: string;
  sessionId: string;
  userId?: string;
  chatUserMessageId?: string;
  clientIp?: string;
  clientLocation?: ClientLocationWire;
  userText?: string;
  source: string;
  access?: ToolExecutionAccess;
};

export type ToolContextFactoryDeps = {
  toolRegistry: ToolRegistry;
  getBrainCenter: () => BrainCenter | null;
  /** 敏感工具（金额/不可逆）守卫：持久幂等回放 + 审计落盘（bootstrap 注入，缺省不启用） */
  toolCallGuard?: ToolCallGuard;
  /**
   * 工具级后台配置（2026-12-05）：命中长工具的原始调用直接转后台执行。
   * 返回 taskId 表示已接管；工具循环据此回执 queued，不再内联执行。
   */
  dispatchBackgroundTool?: (input: {
    actorId: string;
    sessionId?: string;
    chatUserMessageId?: string;
    userText?: string;
    toolName: string;
    args: Record<string, unknown>;
  }) => { taskId: string } | null;
  /** 专家子 Agent 委派编排面（AGENT_SUBAGENT=observe|on 时由 agent-core 注入） */
  delegation?: DelegationPlane;
};

export type ToolContextCallbacks = {
  onToolExecuteStart?: (info: ToolExecuteStartInfo) => void;
  onToolExecuted?: (info: ToolExecutedInfo) => void;
  onAgentStatusLine?: (line: string) => void;
};

export class ToolContextFactory {
  private readonly inflight = new Map<string, Promise<{ ok: boolean; result: Record<string, unknown> }>>();
  private delegation?: DelegationPlane;
  constructor(private readonly deps: ToolContextFactoryDeps) {}
  /** 晚绑定委派编排面（编排面的 invokeTool 依赖本工厂，构造期互相引用） */
  setDelegation(plane: DelegationPlane | undefined): void {
    this.delegation = plane;
  }

  create(base: ToolExecutionBase, callbacks: ToolContextCallbacks = {}): ChatToolExecutionContext {
    return {
      actorId: base.actorId,
      isToolAvailable: async (name) => {
        if (this.deps.getBrainCenter()?.getBodyGateway()?.hasRoute(name)) return true;
        return (await this.deps.toolRegistry.checkCallable(name, this.toToolContext(base))).ok;
      },
      executeTool: (name, args, extras) => this.execute(name, args, base, extras?.signal),
      dispatchBackgroundTool: this.deps.dispatchBackgroundTool
        ? (input) =>
            this.deps.dispatchBackgroundTool!({
              ...input,
              actorId: base.actorId,
              sessionId: base.sessionId,
              ...(base.chatUserMessageId ? { chatUserMessageId: base.chatUserMessageId } : {}),
              ...(base.userText ? { userText: base.userText } : {}),
            })
        : undefined,
      onToolExecuteStart: callbacks.onToolExecuteStart,
      onAgentStatusLine: callbacks.onAgentStatusLine,
      onToolExecuted: callbacks.onToolExecuted,
    };
  }

  async execute(
    name: string,
    args: Record<string, unknown>,
    base: ToolExecutionBase,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; result: Record<string, unknown> }> {
    signal?.throwIfAborted();
    const resolved = resolveCompositeCall(name, args);
    if (resolved && !resolved.ok) return { ok: false, result: { ...resolved } };
    const blocked = this.checkSafety(name, args, base);
    if (blocked) return blocked;
    // Coalesce only sensitive, identical calls within the same actor/session/access context.
    // Persisted replay still belongs to ToolCallGuard; failures are never retained here.
    if (!this.deps.toolCallGuard || !isSensitiveTool(name, args)) return this.executeOnce(name, args, base, signal);
    const key = stableStringify([base.actorId, base.sessionId, base.userId, base.access?.agentAccessMode, base.access?.phoneBridgeOnline, base.userText,
      resolved?.ok ? resolved.capability.effectiveTool : resolveEffectiveToolName(name, args), resolved?.ok ? resolved.input : args]);
    const pending = this.inflight.get(key);
    if (pending) {
      // Sharing execution is not permission to share another entry point's receipt.
      const denied = await this.checkReceiptAccess(name, args, base, signal);
      if (denied) return denied;
      const result = await waitForSharedCall(pending, signal);
      const revoked = this.checkSafety(name, args, base) ?? await this.checkReceiptAccess(name, args, base, signal);
      return revoked ?? structuredClone(result);
    }
    const task = this.executeOnce(name, args, base, signal);
    this.inflight.set(key, task);
    try { return await task; } finally { if (this.inflight.get(key) === task) this.inflight.delete(key); }
  }

  private async executeOnce(
    name: string, args: Record<string, unknown>, base: ToolExecutionBase, signal?: AbortSignal,
  ): Promise<{ ok: boolean; result: Record<string, unknown> }> {
    // 敏感工具幂等闸：TTL 内同 actor+工具+参数已成功 → 回放结果不重复执行
    // （防跨轮重试/重启恢复后的重复下单/重复转账）；guardNote 让模型如实转告用户
    const guard = this.deps.toolCallGuard;
    const brainCenter = this.deps.getBrainCenter();
    if (guard) {
      const replay = guard.checkReplay(base.actorId, name, args);
      if (replay) {
        const denied = await this.checkReceiptAccess(name, args, base, signal);
        if (denied) return denied;
        console.log(`[ToolCallGuard] 幂等回放 tool=${name} actor=${base.actorId}（未重复执行）`);
        return {
          ok: true,
          result: {
            ...replay.result,
            idempotentReplay: true,
            guardNote: `同参数的「${name}」在 ${guard.ttlMinutes()} 分钟内已成功执行，本次为防重复操作的幂等回放，未再次执行。请如实告知用户。`,
          },
        };
      }
    }

    const bodyGateway = brainCenter?.getBodyGateway();
    if (bodyGateway?.hasRoute(name)) {
      const out = await bodyGateway.execute({
        tool: name,
        args,
        actorId: base.actorId,
        source: base.source,
      });
      guard?.record(base.actorId, name, args, out.ok, out.result);
      return out;
    }

    // 专家子 Agent 委派：命中常驻槽位 → 交编排面（inline / async / observe）；未命中或参数不全走原路径
    const delegated = await this.tryDelegated(name, args, base, signal);
    if (delegated) {
      guard?.record(base.actorId, name, args, delegated.ok, delegated.result);
      recordToolUsageForPromotion(base.actorId, name, delegated.ok);
      recordPreloadExecution(name, delegated.ok);
      return delegated;
    }

    const out = await this.deps.toolRegistry.execute(name, args, this.toToolContext(base, signal));
    guard?.record(base.actorId, name, args, out.ok, out.result);
    recordToolUsageForPromotion(base.actorId, name, out.ok);
    recordPreloadExecution(name, out.ok);
    return out;
  }

  private async tryDelegated(
    name: string,
    args: Record<string, unknown>,
    base: ToolExecutionBase,
    signal?: AbortSignal,
  ): Promise<{ ok: boolean; result: Record<string, unknown> } | null> {
    const plane = this.delegation ?? this.deps.delegation;
    if (!plane || plane.mode === "off") return null;
    // 子 Agent 私有执行与后台任务面（避免递归委派）
    if (base.source === "subagent" || base.source === "auto_background_tool") return null;
    const action = typeof args.action === "string" ? args.action : undefined;
    const dBase = {
      actorId: base.actorId,
      sessionId: base.sessionId,
      ...(base.chatUserMessageId ? { chatUserMessageId: base.chatUserMessageId } : {}),
      ...(base.userText ? { userText: base.userText } : {}),
      ...(base.chatUserMessageId ? { parentTurnId: base.chatUserMessageId } : {}),
    };
    const plan = plane.planCall({ toolName: name, action, args, base: dBase });
    if (!plan) return null;

    if (plane.mode === "observe") {
      const out = await this.deps.toolRegistry.execute(name, args, this.toToolContext(base, signal));
      plane.observe(plan, out);
      return out;
    }
    if (!plan.briefOk) {
      // 命中专家但参数不全：直接回精确缺参说明给主模型补参，不回退主面旧工具（避免旧路径报错+2次确定性盲重试）
      const required = plan.manifest.requiredParams?.[plan.action] ?? [];
      const spec = plan.manifest.actionParams?.[plan.action] ?? {};
      const specText = Object.entries(spec).map(([k, v]) => `${k}(${v.type ?? "any"}${required.includes(k) ? "*" : ""})：${v.description ?? ""}`);
      return {
        ok: false,
        result: {
          ok: false,
          needsParams: true,
          error: `调用「${plan.manifest.id}」的 ${plan.action} 参数不完整：${plan.briefErrors.join("；")}`,
          missing: required,
          action: plan.action,
          agent: plan.manifest.id,
          ...(specText.length ? { paramSpec: specText } : {}),
          hint: "请补齐上述参数后重新调用本工具（原样重发相同参数不会成功）",
        },
      };
    }

    // async 预判：移交现有后台任务面（TaskHub + 线程并入 + WS 推送），编排面只留工单台账
    if (plan.mode === "async" && this.deps.dispatchBackgroundTool) {
      const handoff = this.deps.dispatchBackgroundTool({
        actorId: base.actorId,
        sessionId: base.sessionId,
        ...(base.chatUserMessageId ? { chatUserMessageId: base.chatUserMessageId } : {}),
        ...(base.userText ? { userText: base.userText } : {}),
        toolName: name,
        args,
      });
      if (handoff) {
        const { jobId, job } = plane.recordHandoff(plan, dBase, handoff.taskId);
        const envelope = plane.buildAcceptedEnvelope(
          job,
          { action: plan.action, manifest: plan.manifest, etaMs: plan.manifest.latency.p50Ms },
          handoff.taskId,
        );
        return {
          ok: true,
          result: {
            ok: true,
            accepted: true,
            async: true,
            jobId,
            taskId: handoff.taskId,
            agent: plan.manifest.id,
            action: plan.action,
            message: `已交给${plan.manifest.displayName}在后台处理，完成后会自动把结果推给你。`,
            delegation: {
              jobId,
              agent: plan.manifest.id,
              mode: "async",
              handoffTaskId: handoff.taskId,
              receipt: formatDelegationReceipt(envelope),
            },
          },
        };
      }
      // 后台面不可用（无可用模型/预算超限）→ 退回内联专家单发，结果不丢
    }

    const result = await plane.invokePlan(plan, dBase, signal ? { signal } : {});
    if (result.kind === "rejected") return null;
    if (result.kind === "accepted") {
      return {
        ok: true,
        result: {
          ok: true,
          accepted: true,
          async: true,
          timedOut: result.mode === "inline-timeout",
          jobId: result.jobId,
          agent: result.agent,
          action: plan.action,
          message: result.message,
          delegation: {
            jobId: result.jobId,
            agent: result.agent,
            mode: result.mode,
            receipt: formatDelegationReceipt(result.receipt),
          },
        },
      };
    }
    const env = result.envelope;
    const raw = result.rawOutcome;
    // 双通道回执：
    // - DELEGATION_MODEL_RESULT_KEY 是给 LLM 的精简模型信封（tool-loop 识别后只把它写进 messages）；
    // - 返回 result 的其余部分保留完整原始工具字段（供 onToolExecuted / 前端卡片 / 直跑消费，缓存命中与首次同构）。
    const modelEnvelope: Record<string, unknown> = {
      ok: env.status !== "failed" && raw?.ok !== false,
      status: env.status,
      ...(env.delivery && env.delivery !== "data" ? { delivery: env.delivery } : {}),
      digest: env.digest,
      ...(env.facts?.length ? { facts: env.facts } : {}),
      ...(env.artifacts?.length ? { artifacts: env.artifacts } : {}),
      ...(env.next ? { next: env.next } : {}),
      ...(env.error ? { error: env.error.message } : {}),
      ...(result.cached ? { cached: true } : {}),
    };
    const failed = env.status === "failed";
    return {
      ok: raw ? raw.ok && raw.result?.ok !== false : !failed,
      result: {
        ...(raw?.result ?? {}),
        ...(result.cached ? { delegationCached: true } : {}),
        digest: env.digest,
        facts: env.facts,
        delegation: {
          jobId: result.jobId,
          agent: result.agent,
          mode: "inline",
          status: env.status,
          delivery: env.delivery,
          // 真子专家成本标记（2026-12-24 第四轮）：envelope.llmCalls>0 = 该结论由
          // 真子专家 LLM 大脑产出（多步浏览器/复杂代码等）。工具循环据此在收尾波
          // 撤下工具 schema，让主 Agent 只做无工具的自然语言成稿——省掉收尾波
          // 携带全量 25+ 工具 schema 的重型 replan。direct 单发（llmCalls=0）不触发。
          ...(env.cost?.llmCalls ? { specialistLlmCalls: env.cost.llmCalls } : {}),
        },
        [DELEGATION_MODEL_RESULT_KEY]: modelEnvelope,
      },
    };
  }

  private checkSafety(name: string, args: Record<string, unknown>, base: ToolExecutionBase): { ok: false; result: Record<string, unknown> } | null {
    const brainSafety = this.deps.getBrainCenter()?.checkSafety(
      { tool: name, args },
      { actorId: base.actorId, sessionId: base.sessionId, source: base.source, ...(base.userText ? { userText: base.userText } : {}) },
    );
    if (brainSafety && !brainSafety.allowed) {
      // 聊天通道单一权限权威（2026-12-25）：Brain 静态门只保留绝对拒绝（deny）。
      // require_approval 统一交给出口策略 EgressPolicy 裁决——它知道工具是否自带
      // 确认卡/两阶段（放行）、是否本地可逆写（放行）、是否需要生成确认卡（ask）。
      // 此前 Brain 先把 payment.pay/refund 等静态拦死，导致用户聊天里说「同意」
      // 也永远到不了出口确认流程。后台/子 Agent 通道（非聊天来源）保持原严格闸。
      const chatLike = base.source === "runStandardLlmPath" || base.source === "approval_card";
      if (!(chatLike && brainSafety.severity !== "denied")) {
        this.deps.toolCallGuard?.record(base.actorId, name, args, false, { error: brainSafety.reason, blockedBy: "brain_center" });
        return { ok: false, result: { error: brainSafety.reason, severity: brainSafety.severity, blockedBy: "brain_center" } };
      }
    }
    return null;
  }

  private async checkReceiptAccess(name: string, args: Record<string, unknown>, base: ToolExecutionBase, signal?: AbortSignal): Promise<{ ok: false; result: Record<string, unknown> } | null> {
    const resolved = resolveCompositeCall(name, args);
    for (const target of new Set([name, ...(resolved?.ok ? [resolved.capability.effectiveTool] : [])])) {
      signal?.throwIfAborted();
      if (this.deps.getBrainCenter()?.getBodyGateway()?.hasRoute(target)) continue;
      const callable = await this.deps.toolRegistry.checkCallable(target, this.toToolContext(base, signal));
      if (!callable.ok) return { ok: false, result: { error: callable.reason, errorCode: callable.errorCode } };
    }
    signal?.throwIfAborted();
    return null;
  }

  private toToolContext(base: ToolExecutionBase, signal?: AbortSignal): ToolContext {
    return {
      actorId: base.actorId,
      sessionId: base.sessionId,
      userId: base.userId,
      chatUserMessageId: base.chatUserMessageId,
      userText: base.userText,
      clientIp: base.clientIp,
      clientLocation: base.clientLocation,
      agentAccessMode: base.access?.agentAccessMode,
      phoneBridgeOnline: base.access?.phoneBridgeOnline,
      deviceClass: base.access?.deviceClass,
      // 按需位置：透传 locationCoordinator 的 requestLocation，天气等位置类工具
      // 在缺少经纬度时才能向客户端下发 agent.location_request 请求实时 GPS。
      requestLocation: base.access?.requestLocation,
      getLastKnownLocation: base.access?.getLastKnownLocation,
      // 中途推卡：购物等长工具执行中把二维码等即时呈现给用户（chat.media_ready）
      pushMediaCards: base.access?.pushMediaCards,
      // 浏览器预览帧：agent_browser 无头执行时推页面截图（手机悬浮窗画面源）
      pushBrowserPreview: base.access?.pushBrowserPreview,
      // 单次调用取消信号（工具循环超时即 abort）：子进程/HTTP 类 handler 可消费
      ...(signal ? { signal } : {}),
    };
  }
}

/** Followers can stop waiting without cancelling the owner of a sensitive operation. */
function waitForSharedCall<T>(pending: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return pending;
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
