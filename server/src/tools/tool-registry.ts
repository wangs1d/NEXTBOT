import type { WorldService } from "@nextbot/agent-world";
import { UnifiedErrorCode } from "@nextbot/agent-protocol";
import {
  getToolMetadata as inferToolMetadata,
  type ToolMetadata,
} from "../agent/loop/tool-metadata.js";
import { resolveActorId } from "../agent/actor-id.js";
import {
  isToolAllowedInAccessMode,
  parseAgentAccessMode,
  sandboxDeniedToolMessage,
  type AgentAccessMode,
} from "../agent/agent-access-mode.js";
import type { SkillManager } from "../skills/index.js";

import type { ClientLocationWire } from "../types/client-location.js";
import { recordToolExecution } from "./execution-metrics.js";
import { resolveCompositeCall } from "../external-model/composite-chat-tools.js";
import { shapeReceiptAtOutlet } from "./receipt-shaping.js";
import { classifyToolRisk } from "../services/tool-risk.js";
import type { EgressDecision, EgressRequest } from "../security/egress-policy.js";
import type { CredentialBroker } from "../security/credential-broker.js";

/** 工具执行边界的安全依赖（出口策略 + 凭证代理）；未装配 = 旧行为。 */
export type ToolRegistrySecurity = {
  egress?: { authorize(req: EgressRequest): EgressDecision };
  credentials?: Pick<CredentialBroker, "resolveRefs">;
};

/** 工具执行中途推送给客户端的媒体卡（chat.media_ready cards 项的结构子集）。 */
export type ToolMediaCard = {
  type: "image" | "video";
  title: string;
  thumbnailUrl: string;
  mediaUrl?: string;
  /** 图下说明文字（如「请扫码登录京东」） */
  caption?: string;
  /**
   * 媒体子类型（2026-11-06）：`qr` = 扫码用二维码截图。客户端据此改用
   * 「完整露出」版式（contain + 白底 + 全宽）——二维码被 cover 裁掉一角
   * 用户就得点开大图才能扫，等于白推。
   */
  mediaType?: "image" | "video" | "qr";
  /** 原图像素宽（给客户端算自然宽高比，避免按 3:4 兜底裁剪方图） */
  width?: number;
  /** 原图像素高 */
  height?: number;
};

/** 最近一次已知位置 + 距写入的毫秒龄期。 */
export type KnownLocation = ClientLocationWire & { ageMs: number };

export type ToolContext = {
  sessionId: string;
  /**
   * 连接权威身份（session.init 绑定的 actorId，WS 注册的键）。
   * 与 userId / sessionId 二选一的「请求身份」不同：推 WS 事件必须用它，
   * 否则工具上下文里的 userId 与连接注册键不一致时 trySend 静默失败
   * （语音条「调用成功但没气泡」的根因之一）。由装配层显式注入，缺省回退旧行为。
   */
  actorId?: string;
  /** 稳定用户标识（优先）；与 `sessionId` 二选一由 {@link resolveActorId} 合并 */
  userId?: string;
  /** 触发本轮工具执行的 `chat.user_message.messageId`（发送方主会话），用于审计与中继关联 */
  chatUserMessageId?: string;
  /** 触发本轮的用户请求原文（资料库落盘记录轮次标题用；主动任务等场景可能为空） */
  userText?: string;
  /** 客户端 IP（仅在前端未上报定位时作兜底） */
  clientIp?: string;
  /** 前端 GPS / 浏览器定位（优先于 IP 地理库） */
  clientLocation?: ClientLocationWire;
  /**
   * 发起本轮的端型（session.init 自报 platform 归一）。手机端不连云端浏览器
   * （2026-12-13）：要开页面取数的能力（报价代查等）据此按端让位。
   * 缺省 = 非手机口径（程序化调用 / 自主任务 / 旧客户端）。
   */
  deviceClass?: "desktop" | "mobile";
  /**
   * 按需向客户端请求实时位置（Agent 需要位置时才调用，返回 null 表示不可用/超时）。
   * 由位置类工具（weather.get_local 等）在缺少经纬度时使用。
   *
   * `opts` 用于「当前位置必须准」的场景（问我在哪、离我多远）：
   * 缓存里的旧坐标或低精度 fix 不满足要求时会绕过缓存，现场向客户端拉一次 GPS。
   */
  requestLocation?: (
    reason?: string,
    opts?: { maxAgeMs?: number; maxAccuracyMeters?: number },
  ) => Promise<ClientLocationWire | null>;
  /**
   * 最近一次已知位置（内存缓存 + 本地位置历史落盘样本），带 `ageMs` 标注龄期。
   * 实时 GPS 拿不到时的兜底；调用方必须把 ageMs 如实透出，不得当实时位置用。
   */
  getLastKnownLocation?: () => KnownLocation | null;
  /**
   * 工具执行中途向聊天流推送媒体卡片（如购物登录/支付二维码），
   * 经 chat.media_ready 挂到当前流式回复上。聊天主路径装配；
   * 主动任务等无流式上下文的调用方为空，工具自行降级。
   */
  pushMediaCards?: (cards: ToolMediaCard[]) => boolean | void;
  /**
   * Agent 浏览器工作预览帧（2026-11-12）：agent_browser 在无头浏览器里每执行
   * 一步后把页面截图推给客户端（手机端悬浮窗「Agent 正在控制浏览器」的画面源）。
   * 聊天主路径装配；程序化调用方缺省为空，服务自行降级不推帧。
   * 返回 false 表示通道已失效（回合收口/连接关闭），连续流应立即自停。
   */
  pushBrowserPreview?: (frame: {
    sessionId: string;
    action: string;
    url: string;
    imageBase64: string;
    mode: string;
  }) => boolean | void;
  /** 默认沙箱；`full` 时开放高权限工具 */
  agentAccessMode?: AgentAccessMode;
  /** 手机桥接在线时允许 phone.* */
  phoneBridgeOnline?: boolean;
  /** 单次调用取消信号（工具循环超时即 abort；子进程/HTTP 类 handler 可消费提前退出） */
  signal?: AbortSignal;
};

export type ToolHandler = (input: Record<string, unknown>, context: ToolContext) => Promise<Record<string, unknown>>;

/**
 * 工具执行成功通知（Task 16 消费管家：工具执行统一出口的钩子）。
 * 仅在工具执行成功（ok=true 且非缓存命中）后回调一次；装配层据此向
 * HookBus 发布 tool.executed 事件（消费类工具 → 自动入账等下游消费）。
 */
export type ToolExecutedNotifier = (info: {
  /** 注册表内的规范工具名 */
  tool: string;
  /** 原始入参（消费方自行摘取金额/描述等字段） */
  input: Record<string, unknown>;
  /** 工具返回结果（JSON 安全化后） */
  result: Record<string, unknown>;
  /** 稳定用户标识 */
  actorId: string;
  /** 执行完成时刻（ISO 时间戳） */
  timestamp: string;
}) => void;

export type ToolAvailabilityResult =
  | boolean
  | {
      ok: boolean;
      reason?: string;
    };

export type ToolAvailabilityCheck = (
  context: ToolContext,
) => ToolAvailabilityResult | Promise<ToolAvailabilityResult>;

export type ToolRegistrationMetadata = Partial<Omit<ToolMetadata, "name">> & {
  /** Runtime availability gate, similar to external agent check_fn design. */
  checkFn?: ToolAvailabilityCheck;
};

/** LLM/API 工具名（下划线）→ 注册名（点号），兼容历史会话与未走 prepareToolsForChatApi 的路径。 */
const REGISTRY_TOOL_NAME_ALIASES: Record<string, string> = {};

export function resolveRegistryToolName(name: string): string {
  return REGISTRY_TOOL_NAME_ALIASES[name] ?? name;
}

export class ToolRegistry {
  private readonly tools = new Map<string, ToolHandler>();
  private readonly metadata = new Map<string, ToolMetadata & { checkFn?: ToolAvailabilityCheck }>();
  private skillManager?: SkillManager;
  private worldService?: WorldService | null;
  /** 工具执行成功通知器（装配层注入：消费类工具成功 → HookBus tool.executed） */
  private toolExecutedNotifier?: ToolExecutedNotifier;
  /**
   * 安全依赖（2026-12-11）：出口策略 + 凭证代理。未注入 = 完全旧行为，
   * 单测与老装配不受影响；生产装配在 bootstrap 注入。
   */
  private security: ToolRegistrySecurity;

  constructor(security: ToolRegistrySecurity = {}) {
    this.security = security;
  }

  /**
   * 注入工具执行成功通知器（Task 16 消费管家事件源）。
   * 通知器异常静默吞掉——事件发布失败不能影响工具执行主链路。
   */
  setToolExecutedNotifier(fn: ToolExecutedNotifier | undefined): void {
    this.toolExecutedNotifier = fn;
  }

  /** 工具执行成功后通知（fire-and-forget，永不抛出） */
  private notifyToolExecuted(
    registryName: string,
    input: Record<string, unknown>,
    result: Record<string, unknown>,
    context: ToolContext,
  ): void {
    if (!this.toolExecutedNotifier) return;
    // Central wrappers delegate to registry.execute(target), which already emits the event.
    if (resolveCompositeCall(registryName, input)) return;
    try {
      this.toolExecutedNotifier({
        tool: registryName,
        input,
        result,
        actorId: resolveActorId(context),
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      console.log(`[ToolRegistry] tool.executed 通知失败（忽略）tool=${registryName}: ${err}`);
    }
  }

  /**
   * 用于校验社区 Skill 是否已被当前会话购买（个人房 `roomId === sessionId`）。
   */
  setWorldService(service: WorldService | null): void {
    this.worldService = service;
  }

  /**
   * 设置 Skill 管理器（可选）
   */
  setSkillManager(manager: SkillManager): void {
    this.skillManager = manager;
  }

  /**
   * 获取已注入的 SkillManager（可能未注入，返回 undefined）。
   * 用于需要查询 skill schema 的场景（如能力自省带 schema 输出）。
   */
  getSkillManager(): SkillManager | undefined {
    return this.skillManager;
  }

  /**
   * 注册传统工具（代码方式）
   */
  register(name: string, handler: ToolHandler, metadata?: ToolRegistrationMetadata): void {
    this.tools.set(name, handler);
    this.metadata.set(name, this.mergeMetadata(name, metadata));
  }

  list(): string[] {
    const traditionalTools = Array.from(this.tools.keys());
    
    // 如果有 Skill 管理器，合并 Skill 列表
    if (this.skillManager) {
      const skills = this.skillManager.list(true); // 只列出启用的
      const skillNames = skills.map(s => s.name);
      return [...traditionalTools, ...skillNames];
    }
    
    return traditionalTools;
  }

  getMetadata(name: string): ToolMetadata & { checkFn?: ToolAvailabilityCheck } {
    const registryName = resolveRegistryToolName(name);
    return this.metadata.get(registryName) ?? this.mergeMetadata(registryName);
  }

  listMetadata(): Array<ToolMetadata & { checkFn?: ToolAvailabilityCheck }> {
    return this.list().map((name) => this.getMetadata(name));
  }

  /** Read-only projection gate. Execution rechecks this gate; visibility is not authorization. */
  async checkCallable(name: string, context: ToolContext): Promise<{ ok: boolean; reason?: string; errorCode?: string }> {
    const registryName = this.normalizeToolName(resolveRegistryToolName(name));
    const manifest = this.skillManager?.get(registryName);
    if (!manifest && !this.tools.has(registryName)) return { ok: false, errorCode: UnifiedErrorCode.ToolUnknown, reason: `Unknown tool: ${registryName}` };
    if (!isToolAllowedInAccessMode(registryName, parseAgentAccessMode(context.agentAccessMode), { phoneBridgeOnline: context.phoneBridgeOnline })) {
      return { ok: false, errorCode: UnifiedErrorCode.ToolDenied, reason: sandboxDeniedToolMessage(registryName) };
    }
    if (manifest?.enabled === false) return { ok: false, errorCode: UnifiedErrorCode.ToolUnavailable, reason: "Skill disabled" };
    if (manifest?.kind === "community" && this.worldService && !this.worldService.getExisting(resolveActorId(context))?.ownedSkillIds.includes(registryName)) {
      return { ok: false, errorCode: UnifiedErrorCode.ToolDenied, reason: "Community skill not owned" };
    }
    const availability = await this.checkAvailability(registryName, context);
    return { ...availability, ...(!availability.ok ? { errorCode: UnifiedErrorCode.ToolUnavailable } : {}) };
  }

  async execute(
    name: string,
    input: Record<string, unknown>,
    context: ToolContext,
  ): Promise<{ ok: boolean; result: Record<string, unknown> }> {
    // 先别名归一，再 trim + 大小写兜底（LLM 偶尔回传带空格/改写大小写的工具名）
    const registryName = this.normalizeToolName(resolveRegistryToolName(name));
    const accessMode = parseAgentAccessMode(context.agentAccessMode);
    if (!isToolAllowedInAccessMode(registryName, accessMode, {
      phoneBridgeOnline: context.phoneBridgeOnline,
    })) {
      return {
        ok: false,
        result: { error: sandboxDeniedToolMessage(registryName), errorCode: UnifiedErrorCode.ToolDenied },
      };
    }

    const availability = await this.checkAvailability(registryName, context);
    if (!availability.ok) {
      return {
        ok: false,
        result: {
          error: availability.reason ?? `工具当前不可用: ${registryName}`,
          errorCode: UnifiedErrorCode.ToolUnavailable,
        },
      };
    }

    const actorId = resolveActorId(context);
    // 出口策略（Sentinel 式）：花钱/不可逆必须有用户授权；读与常规写放行。
    if (this.security.egress) {
      const action = typeof input.action === "string" ? input.action.trim() : undefined;
      const decision = this.security.egress.authorize({
        actorId,
        tool: registryName,
        ...(action ? { action } : {}),
        ...(typeof input.url === "string" ? { target: input.url } : typeof input.target === "string" ? { target: input.target } : {}),
        risk: classifyToolRisk(registryName, input),
        sessionId: context.sessionId,
      });
      if (decision.action !== "allow") {
        const label = action ? `${registryName}.${action}` : registryName;
        return {
          ok: false,
          result: {
            error:
              decision.action === "ask"
                ? `这个动作需要你确认：${label}。确认后我才会执行；也可以在设置里给它一次性/长期授权。`
                : `安全策略拒绝了该动作：${label}（${decision.reason}）。`,
            errorCode: UnifiedErrorCode.ToolDenied,
            approvalRequired: decision.action === "ask",
            reason: decision.reason,
          },
        };
      }
    }
    // 凭证代理：模型只传 `$cred:connector:name` 引用，真实密钥在边界注入。
    if (this.security.credentials && actorId) {
      input = this.security.credentials.resolveRefs(input, actorId);
    }

    // 优先尝试通过 Skill 管理器执行
    if (this.skillManager) {
      const manifest = this.skillManager.get(registryName);
      if (
        manifest?.kind === "community" &&
        this.worldService &&
        !this.worldService.getOrCreateRoom(actorId, actorId).ownedSkillIds.includes(registryName)
      ) {
        return {
          ok: false,
          result: {
            error: `未拥有该社区技能，无法调用：${registryName}（请在世界商店购买后再试）`,
            errorCode: UnifiedErrorCode.ToolDenied,
          },
        };
      }
      const skillStartedAt = performance.now();
      const skillResult = await this.skillManager.execute(registryName, input, context);
      if (skillResult.ok) {
        const safe = jsonSafeResult(skillResult.result || {});
        // query 驱动回执整形统一出口（2026-12-07）：用户/卡片拿裁剪后的回执，
        // 下游机器消费（notifyToolExecuted → HookBus 入账等）仍拿全量事实。
        const shaped = shapeReceiptAtOutlet(registryName, safe, context.userText);
        const ok = shaped.ok !== false;
        recordToolExecution(registryName, ok, performance.now() - skillStartedAt);
        if (ok) this.notifyToolExecuted(registryName, input, safe, context);
        return { ok, result: shaped };
      }
      // 如果 Skill 不存在，继续尝试传统工具
      if (skillResult.error?.code !== "SKILL_NOT_FOUND") {
        recordToolExecution(registryName, false, performance.now() - skillStartedAt);
        return {
          ok: false,
          result: {
            error: skillResult.error?.message || "Skill 执行失败",
            errorCode: UnifiedErrorCode.ToolExecutionFailed,
          },
        };
      }
    }

    // 回退到传统工具执行
    const tool = this.tools.get(registryName);
    if (!tool) {
      return {
        ok: false,
        result: { error: `未知工具: ${registryName}`, errorCode: UnifiedErrorCode.ToolUnknown },
      };
    }

    // 工具结果缓存整层已拆除（2026-11-22）：键只有 name+input，不含 context.userText /
    // actor，两次真机事故（2026-11-09 图片「再来几张」复用同批图、2026-11-22 天气
    // 「问明天仍回今天+明天」）都源于此。查询新鲜度优先；同轮内同参重复执行由工具循环
    // 的 turnDedupeCache 兜住，服务内新鲜度（如 WeatherService.briefCache）由各自缓存负责。
    const startedAt = performance.now();
    try {
      const result = await tool(input, context);
      const safeResult = jsonSafeResult(result);
      // query 驱动回执整形统一出口（2026-12-07）：同上——用户/卡片裁剪，
      // 下游 hook 全量。
      const shapedResult = shapeReceiptAtOutlet(registryName, safeResult, context.userText);
      const ok = shapedResult.ok !== false;
      recordToolExecution(registryName, ok, performance.now() - startedAt);
      if (ok) this.notifyToolExecuted(registryName, input, safeResult, context);
      return { ok, result: shapedResult };
    } catch (error) {
      recordToolExecution(registryName, false, performance.now() - startedAt);
      const message = error instanceof Error ? error.message : "工具执行失败";
      return { ok: false, result: { error: message, errorCode: UnifiedErrorCode.ToolExecutionFailed } };
    }
  }

  /**
   * 工具名归一化：trim 空格 + 大小写不敏感兜底。
   * 精确匹配优先；未命中时再做一次 O(n) 的小写匹配（仅传统工具与 skill 列表），
   * 避免 LLM 回传带空格/改写大小写的工具名时误报"未知工具"。
   */
  private normalizeToolName(name: string): string {
    const trimmed = name.trim();
    if (!trimmed) return trimmed;
    if (this.tools.has(trimmed)) return trimmed;
    if (this.skillManager?.get(trimmed)) return trimmed;

    const lower = trimmed.toLowerCase();
    for (const key of this.tools.keys()) {
      if (key.toLowerCase() === lower) return key;
    }
    if (this.skillManager) {
      for (const manifest of this.skillManager.list()) {
        if (manifest.name.toLowerCase() === lower) return manifest.name;
      }
    }
    return trimmed;
  }

  private mergeMetadata(
    name: string,
    metadata?: ToolRegistrationMetadata,
  ): ToolMetadata & { checkFn?: ToolAvailabilityCheck } {
    const inferred = inferToolMetadata(name);
    return {
      ...inferred,
      ...metadata,
      name,
      category: metadata?.category ?? inferred.category,
      alternatives: metadata?.alternatives ?? inferred.alternatives,
      requireHonestFailure: metadata?.requireHonestFailure ?? inferred.requireHonestFailure,
    };
  }

  private async checkAvailability(
    name: string,
    context: ToolContext,
  ): Promise<{ ok: boolean; reason?: string }> {
    const checkFn = this.metadata.get(name)?.checkFn;
    if (!checkFn) return { ok: true };
    try {
      const result = await checkFn(context);
      if (typeof result === "boolean") return { ok: result };
      return { ok: result.ok === true, reason: result.reason };
    } catch {
      return { ok: false, reason: "Tool availability check failed" };
    }
  }
}

/**
 * 将工具 handler 返回结果递归转换为 JSON 安全值，防止 wire 层序列化崩溃：
 *  - BigInt → 字符串（保精度）
 *  - NaN / ±Infinity → null
 *  - function / symbol / undefined → 对象内跳过、数组内转 null（由 JSON.stringify 处理）
 *  - Date → ISO 字符串
 *  - 循环引用 → "[Circular]"（防御，正常 handler 不应产生）
 */
function jsonSafeResult(
  result: Record<string, unknown>,
): Record<string, unknown> {
  const seen = new Set<object>();
  return deepJsonSafe(result, seen) as Record<string, unknown>;
}

function deepJsonSafe(value: unknown, seen: Set<object>): unknown {
  if (value === null || value === undefined) return value;
  switch (typeof value) {
    case "bigint":
      return value.toString();
    case "number":
      return Number.isFinite(value) ? value : null;
    case "function":
    case "symbol":
      return undefined;
    case "object": {
      if (seen.has(value)) return "[Circular]";
      if (value instanceof Date) return value.toISOString();
      if (Array.isArray(value)) {
        seen.add(value);
        const out = value.map((item) => deepJsonSafe(item, seen));
        seen.delete(value);
        return out;
      }
      seen.add(value);
      const out: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        const safe = deepJsonSafe(item, seen);
        if (safe !== undefined) out[key] = safe;
      }
      seen.delete(value);
      return out;
    }
    default:
      return value;
  }
}
