// Agent Brain Center — 薄外观层
//
// 2026-12-27 清理后只保留真实被主链路消费的能力：
//  - cognize：每轮给 agent-core 提供情绪向量（其余路由/工具规划/旧召回已移除，
//    主模型原生 tool_calls 自己决策，记忆走 memory-primary）
//  - 主动链：decide / scheduleProactive / interruptProactive（Proaction + Cerebellum）
//  - 安全：checkSafety / checkOutputSafety（LimbicCortex）
//  - 记忆：recall 仅查 memory-primary；remember 走注入的主库写入器
//  - 身体网关 / 运行时内核 / 用户画像聚合器 的注册与读取
import type {
  BrainDecision,
  BrainSignalInput,
  CognitiveInput,
  CognitiveResult,
  EmotionVector,
  MemoryDomainKind,
  MemoryItem,
  MemoryRecallItem,
  MemoryRecallResult,
  SafetyCheckResult,
  UserActivityState,
} from "./types.js";
import type { RuntimeKernel, RuntimeKernelState } from "../agent/runtime-kernel.js";
import { getRuntimeKernel } from "../agent/runtime-kernel.js";
import type { BodyGatewayLike } from "../body/types.js";
import type { AwarenessCortex } from "./awareness-cortex.js";
import type { ProactionCortex } from "./proaction-cortex.js";
import type { LimbicCortex } from "./limbic-cortex.js";
import type { Cerebellum } from "./cerebellum.js";
import type { UserProfileAggregator } from "./user-profile-aggregator.js";

export type BrainMemoryWriter = (actorId: string, item: MemoryItem) => Promise<void> | void;

export class BrainCenter {
  private awareness: AwarenessCortex | null = null;
  private proaction: ProactionCortex | null = null;
  private limbic: LimbicCortex | null = null;
  private cerebellum: Cerebellum | null = null;
  private bodyGateway: BodyGatewayLike | null = null;
  private runtimeKernel: RuntimeKernel | null = null;
  private userProfileAggregator: UserProfileAggregator | null = null;
  private memoryWriter: BrainMemoryWriter | null = null;
  private started = false;

  // ---- 注册 --------------------------------------------------------------

  registerAwareness(c: AwarenessCortex): void {
    this.awareness = c;
    console.log("[BrainCenter] 已注册 AwarenessCortex");
  }

  registerProaction(c: ProactionCortex): void {
    this.proaction = c;
    console.log("[BrainCenter] 已注册 ProactionCortex");
  }

  registerLimbic(c: LimbicCortex): void {
    this.limbic = c;
    console.log("[BrainCenter] 已注册 LimbicCortex");
  }

  registerCerebellum(c: Cerebellum): void {
    this.cerebellum = c;
    console.log("[BrainCenter] 已注册 Cerebellum（小脑/时序协调）");
  }

  registerUserProfileAggregator(aggregator: UserProfileAggregator): void {
    this.userProfileAggregator = aggregator;
    console.log("[BrainCenter] 已注册 UserProfileAggregator（用户画像聚合器）");
  }

  getUserProfileAggregator(): UserProfileAggregator | null {
    return this.userProfileAggregator;
  }

  /** 注入主库记忆写入器（BrainCenter.remember 只写 memory-primary，不再有第二套图库） */
  registerMemoryWriter(writer: BrainMemoryWriter): void {
    this.memoryWriter = writer;
  }

  registerRuntimeKernel(kernel: RuntimeKernel): void {
    this.runtimeKernel = kernel;
    console.log("[BrainCenter] 已注册 RuntimeKernel（常驻内核态，默认共享实例）");
  }

  /**
   * 取当前 actor 的 RuntimeKernel。
   * - 传 actorId：返回 per-actor 实例（无则 lazy-clone 默认 kernel）
   * - 不传 actorId：返回默认共享实例（兼容旧调用）
   */
  getRuntimeKernel(actorId?: string): RuntimeKernel | null {
    if (!this.runtimeKernel) return null;
    if (!actorId) return this.runtimeKernel;
    return getRuntimeKernel(actorId);
  }

  getRuntimeKernelSnapshot(actorId?: string): RuntimeKernelState | null {
    return this.getRuntimeKernel(actorId)?.snapshot() ?? null;
  }

  updateRuntimeKernel(
    patch: Partial<RuntimeKernelState>,
    actorId?: string,
  ): RuntimeKernelState | null {
    return this.getRuntimeKernel(actorId)?.update(patch) ?? null;
  }

  /** 注入 BodyGateway（大脑→身体下行网关）。BODY_CENTER_ENABLED=0 时忽略。 */
  registerBodyGateway(gw: BodyGatewayLike): void {
    if (!this.isBodyCenterEnabled()) {
      console.log("[BrainCenter] BODY_CENTER_ENABLED=0, bodyGateway ignored");
      return;
    }
    this.bodyGateway = gw;
    console.log("[BrainCenter] 已注册 BodyGateway（大脑→身体下行网关）");
  }

  getBodyGateway(): BodyGatewayLike | null {
    return this.bodyGateway;
  }

  private isBodyCenterEnabled(): boolean {
    const raw = process.env.BODY_CENTER_ENABLED?.trim().toLowerCase();
    if (raw === "0" || raw === "false" || raw === "off") return false;
    return true;
  }

  // ---- 每轮入口 ----------------------------------------------------------

  /**
   * 每轮认知入口（保留给 agent-core）。去路由化后主模型原生 tool_calls 决策，
   * 这里只产出仍在用的情绪向量；不再做规则路由、工具规划或旧记忆召回。
   */
  async cognize(input: CognitiveInput): Promise<CognitiveResult> {
    const now = new Date().toISOString();
    let emotion: EmotionVector | null = null;
    if (this.limbic && input.text) {
      try {
        emotion = await this.limbic.inferEmotion(input.actorId, { text: input.text });
      } catch {
        emotion = null;
      }
    }
    return {
      actorId: input.actorId,
      route: {
        userMessage: input.text ?? "",
        system: "system1",
        mode: "direct",
        rationale: "native_tool_loop",
        decidedAt: now,
      },
      response: "",
      emotion,
      memoryWrites: [],
      safety: {
        allowed: true,
        severity: "allowed",
        reason: "native_tool_loop",
        checkedAt: now,
      },
      needsToolLoop: true,
      rationale: "native_tool_loop",
      cognizedAt: now,
    };
  }

  routeLight(_userMessage: string): {
    mode: "direct" | "tool_loop";
    confidence: number;
    reason: string;
  } {
    return { mode: "direct", confidence: 1, reason: "native_tool_loop" };
  }

  // ---- 主动链 ------------------------------------------------------------

  async decide(signal: BrainSignalInput): Promise<BrainDecision> {
    if (!this.proaction) {
      return {
        actorId: signal.actorId,
        outcome: "silent",
        valueScore: 0,
        disturbScore: 0,
        rationale: "ProactionCortex 未注册，默认静默",
        decidedAt: new Date().toISOString(),
      };
    }
    return this.proaction.decide(signal);
  }

  /** 小脑调度：ProactionCortex 决策 speak 后，由小脑决定何时执行（busy/sleep → defer） */
  async scheduleProactive(
    decision: BrainDecision,
    signal: BrainSignalInput,
    fire: () => Promise<void>,
  ): Promise<void> {
    if (!this.cerebellum) {
      await fire();
      return;
    }
    await this.cerebellum.schedule(decision, signal, fire);
  }

  /** 小脑打断：用户开口时清空 defer 队列 + 设抑制窗口，避免抢话 */
  interruptProactive(actorId: string): void {
    this.cerebellum?.interrupt(actorId);
  }

  // ---- 觉察 / 安全 -------------------------------------------------------

  /** 用户觉察：返回当前 actor 的活动状态 */
  observe(actorId: string): UserActivityState | null {
    return this.awareness?.observe(actorId) ?? null;
  }

  /** 安全检查：委托 LimbicCortex.checkSafety；缺失时默认放行 */
  checkSafety(
    action: { tool: string; args: Record<string, unknown> },
    ctx?: Record<string, unknown>,
  ): SafetyCheckResult {
    if (!this.limbic) {
      return {
        allowed: true,
        severity: "allowed",
        reason: "LimbicCortex 未注册，默认放行",
        checkedAt: new Date().toISOString(),
      };
    }
    try {
      return this.limbic.checkSafety(action, ctx);
    } catch (err) {
      console.log(`[BrainCenter] checkSafety 调用失败: ${err}`);
      return {
        allowed: true,
        severity: "allowed",
        reason: "LimbicCortex 未注册，默认放行",
        checkedAt: new Date().toISOString(),
      };
    }
  }

  /** 输出安全过滤：检测 LLM 输出中的 API key / 私钥 / 长随机串 / 内部路径并脱敏 */
  checkOutputSafety(
    text: string,
    ctx?: Record<string, unknown>,
  ): { safe: boolean; sanitized: string; reason?: string } {
    if (!this.limbic || typeof this.limbic.checkOutputSafety !== "function") {
      return { safe: true, sanitized: text };
    }
    try {
      return this.limbic.checkOutputSafety(text, ctx);
    } catch (err) {
      console.log(`[BrainCenter] checkOutputSafety 调用失败: ${err}`);
      return { safe: true, sanitized: text };
    }
  }

  // ---- 记忆：只走 memory-primary 主库 -------------------------------------

  /** 记忆写入：只委托注入的主库写入器；未注入时记日志跳过 */
  async remember(actorId: string, item: MemoryItem): Promise<void> {
    if (!this.memoryWriter) {
      console.log("[BrainCenter] remember: 主库写入器未注册，跳过");
      return;
    }
    try {
      await this.memoryWriter(actorId, item);
    } catch (err) {
      console.log(`[BrainCenter] remember 调用失败: ${err}`);
    }
  }

  /**
   * 记忆召回（brain.recall 工具）：
   * 2026-12-31 统一召回权威源：经 unified-recall（scene=tool）取回，内部走
   * 主库语义内核（BM25+多视图向量+图谱多跳+精排）并统一门控/排序；本方法只做
   * 领域过滤与返回结构映射，不再自行检索/拼接。
   */
  async recall(
    actorId: string,
    query: string,
    opts?: { domain?: MemoryDomainKind; limit?: number },
  ): Promise<MemoryRecallResult> {
    const limit = Math.max(1, Math.min(30, opts?.limit ?? 8));
    const recalledAt = new Date().toISOString();
    const domain = opts?.domain ?? "semantic";
    const items: MemoryRecallItem[] = [];
    try {
      const { factText } = await import("../memory-primary/service.js");
      const { unifiedRecall } = await import("../agent/unified-recall.js");
      if (query.trim()) {
        const result = await unifiedRecall({
          actorId,
          query,
          scene: "tool",
          scope: "primary",
          limit: Math.max(limit, 8),
        });
        for (const hit of result.hits) {
          if (hit.source === "episode" && hit.episode) {
            if (opts?.domain && !(["episodic", "narrative"] as MemoryDomainKind[]).includes(opts.domain)) continue;
            const e = hit.episode;
            items.push({
              content: hit.text || e.summary,
              domain: "episodic" as MemoryDomainKind,
              source: "memory_primary",
              sourceRole: "user",
              importance: e.permanent ? "high" : "low",
              score: hit.relevance,
              timestamp: e.occurredAt,
            });
            continue;
          }
          if (hit.fact) {
            if (opts?.domain && !(["semantic", "relationship", "narrative"] as MemoryDomainKind[]).includes(opts.domain)) continue;
            const f = hit.fact;
            const core = f.status === "superseded" ? `〔历史，非现状〕${factText(f)}` : factText(f);
            items.push({
              content: core,
              domain: "semantic" as MemoryDomainKind,
              source: "memory_primary",
              sourceRole: "user",
              importance: f.pinned || hit.explicit ? "high" : "medium",
              score: hit.relevance,
              timestamp: f.observedAt,
            });
            continue;
          }
          if (hit.reason === "graph_multihop" || hit.source === "fact" || hit.source === "episode") {
            if (opts?.domain && !(["semantic", "relationship"] as MemoryDomainKind[]).includes(opts.domain)) continue;
            items.push({
              content: hit.text,
              domain: "relationship" as MemoryDomainKind,
              source: "memory_primary",
              sourceRole: "user",
              importance: "high",
              score: hit.relevance,
              timestamp: recalledAt,
            });
          }
        }
      }
    } catch (err) {
      console.log(`[BrainCenter] recall 统一召回失败: ${err}`);
    }
    return { actorId, query, items: items.slice(0, limit), domain, mode: "cross_domain", recalledAt };
  }

  /** 健康快照（/brain/health 路由用） */
  getHealth(): Record<string, unknown> {
    return {
      started: this.started,
      limbic: !!this.limbic,
      awareness: !!this.awareness,
      proaction: !!this.proaction,
      cerebellum: !!this.cerebellum,
      bodyGateway: !!this.bodyGateway,
    };
  }

  // ---- 生命周期 ----------------------------------------------------------

  async start(): Promise<void> {
    if (this.started) return;
    await this.startCortex("AwarenessCortex", this.awareness);
    await this.startCortex("ProactionCortex", this.proaction);
    await this.startCortex("LimbicCortex", this.limbic);
    await this.startCortex("Cerebellum", this.cerebellum);
    this.started = true;
    console.log("[BrainCenter] 启动完成");
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    await this.stopCortex("AwarenessCortex", this.awareness);
    await this.stopCortex("ProactionCortex", this.proaction);
    await this.stopCortex("LimbicCortex", this.limbic);
    await this.stopCortex("Cerebellum", this.cerebellum);
    this.started = false;
    console.log("[BrainCenter] 已停止");
  }

  private async startCortex(
    name: string,
    c: { start?(): Promise<void> } | null,
  ): Promise<void> {
    if (!c || typeof c.start !== "function") return;
    try {
      await c.start();
      console.log(`[BrainCenter] ${name} 已启动`);
    } catch (err) {
      console.log(`[BrainCenter] ${name} 启动失败: ${err}`);
    }
  }

  private async stopCortex(
    name: string,
    c: { stop?(): Promise<void> } | null,
  ): Promise<void> {
    if (!c || typeof c.stop !== "function") return;
    try {
      await c.stop();
      console.log(`[BrainCenter] ${name} 已停止`);
    } catch (err) {
      console.log(`[BrainCenter] ${name} 停止失败: ${err}`);
    }
  }
}