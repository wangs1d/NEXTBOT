/**
 * 专家子 Agent 协议契约（Subagent Orchestration v1 · 单一事实源）。
 *
 * 设计依据：docs/subagent-orchestration-architecture-2026-12-23.md §4。
 * 主 Agent 与专家子 Agent 之间只允许三类消息：TaskBrief（主→子）、
 * ResultEnvelope（子→主）、Control（续跑/取消）。所有专家与编排面共用本文件，
 * 禁止各专家私自定义字段。
 */
import { createHash } from "node:crypto";
import { z } from "zod";

export const AGENT_PROTOCOL_VERSION = "1.0";

export const DeliveryKindSchema = z.enum(["final", "data", "card", "media", "action", "none"]);
export type DeliveryKind = z.infer<typeof DeliveryKindSchema>;

export const JobStatusSchema = z.enum([
  "queued",
  "running",
  "input_required",
  "confirm_required",
  "completed",
  "partial",
  "failed",
  "cancelled",
  "expired",
]);
export type JobStatus = z.infer<typeof JobStatusSchema>;

const TERMINAL = new Set<JobStatus>(["completed", "partial", "failed", "cancelled", "expired"]);
export function isTerminalStatus(status: JobStatus): boolean {
  return TERMINAL.has(status);
}

/** 中断态：不占运行并发，等主 Agent 带回用户输入后 resume。 */
export function isInterruptedStatus(status: JobStatus): boolean {
  return status === "input_required" || status === "confirm_required";
}

// ───────────────────────────── AgentManifest ─────────────────────────────

export type ActionParamSpec = {
  type?: "string" | "number" | "boolean" | "object" | "array";
  enum?: string[];
  description?: string;
};

export type AgentManifest = {
  id: string;
  version: string;
  displayName: string;
  entry: { slot: string; actions: string[] };
  whenToUse: string[];
  whenNotToUse: string[];
  /** 私有工具面（注册表名 allowlist）；主 Agent 不可见，子 Agent 越界调用直接拒绝 */
  tools: string[];
  /**
   * 仅隐藏、不暴露给专家的底层工具（2026-12-24 减面）：
   * 已被复合入口包裹或已从专家面下线的旧原子/skill 工具。仍计入「专家归属」，
   * 保证主 Agent 面不会回流，但既不进专家 prompt/白名单，也不能被子 Agent 调用。
   */
  hiddenTools?: string[];
  skills?: string[];
  systemPromptRef?: string;
  model: { default: string; fast?: string };
  limits: {
    maxTurns: number;
    maxToolCalls: number;
    wallMs: number;
    outputDigestChars: number;
    concurrency: number;
  };
  latency: { p50Ms: number; p95Ms: number; inlineMaxMs: number };
  memory: { read: string[]; write: "none" | "proposal_only" };
  approvals: {
    autonomous: string[];
    needsUserConfirm: string[];
    forbidden: string[];
    /** 步骤级需用户确认的工具或子操作（`tool` 或 `tool:subaction`），多步循环内部触发挂起、不自动执行 */
    needsConfirmTools?: string[];
  };
  resumable: { actions: string[] };
  /** 默认交付形态（成稿类 final / 素材类 data / 卡片类 card） */
  delivery: DeliveryKind;
  /** 这些 action 预计超出 inline 预算，直接走 async（其余按 latency 推导） */
  asyncActions?: string[];
  /** 别的注册名直接映射到本专家某 action（如 travel.navigate → navigate） */
  toolAliases?: Record<string, string>;
  /** 按 action 细化交付形态；缺省用 delivery */
  deliveryByAction?: Record<string, DeliveryKind>;
  /** 必填槽位预检：缺参时编排面不建工单，直接交回原处理器给模型精确的补参错误 */
  requiredParams?: Record<string, string[]>;
  /**
   * 入口动作 → 私有工具路由（2026-12-23 全量收编）：入口工具是本专家新建的复合槽
   * （code/picture/memory/plan/local_service）或需要把复合槽动作转发到自带 action 的
   * 底层工具时使用。缺省（不配）= 私有工具就是入口槽本身（travel/finance/payment… 复合入口）。
   * forwardAction：底层工具自身也带 action 参数时（如 picture.gallery 的 query/add_tag、
   * alarm 的 alarm_create）转发过去的值；入口的 action 是路由键，不传给底层。
   */
  actionTools?: Record<
    string,
    {
      tool: string;
      forwardAction?: string;
      /** 从调用参数里取子操作名转发为底层工具的 action（把同族细分动作合并成一个复合入口动作） */
      subactionFrom?: string;
      /** 允许的子操作清单（入口校验 + 路由评测用） */
      subactions?: string[];
      /** 该入口动作是否使用多步 LLM 大脑；缺省 direct（单工具直达，不额外烧 LLM 回合） */
      execution?: "direct" | "multi";
    }
  >;
  /** 显式声明需要多步 LLM 大脑的非 asyncActions 动作（如复杂编排动作） */
  multiStepActions?: string[];
  /** 允许缓存 completed 结果的只读 action → TTL(ms)；缺省/0 不缓存 completed，写操作永不命中 completed 缓存 */
  cacheableActions?: Record<string, number>;
  /** 声明哪些入口参数是本地文件路径字符串（自动压平 {path}/JSON 字符串包装，替代领域硬编码） */
  pathParams?: string[];
  /** 入口 action 参数 schema 提示（平铺进主工具 properties 提供类型形状，另在描述中保留约束文本） */
  actionParams?: Record<string, Record<string, ActionParamSpec>>;
  /** 多步大脑私有工具参数签名补充（覆盖/补充自动汇总） */
  privateToolHints?: Record<string, string>;
  /** 按子操作细化的异步动作（入口动作合并后仍保留「部分 op 走异步」的能力） */
  asyncSubactions?: Record<string, string[]>;
  /** 入口动作的一句话说明（生成入口工具 schema 的「动作：…」清单；缺省回退动作名） */
  actionDescriptions?: Record<string, string>;
};

export const AgentManifestSchema: z.ZodType<AgentManifest, z.ZodTypeDef, unknown> = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]*$/),
  version: z.string().min(1),
  displayName: z.string().min(1),
  entry: z.object({ slot: z.string().min(1), actions: z.array(z.string().min(1)).min(1) }),
  whenToUse: z.array(z.string()).default([]),
  whenNotToUse: z.array(z.string()).default([]),
  tools: z.array(z.string().min(1)).min(1),
  hiddenTools: z.array(z.string().min(1)).optional(),
  skills: z.array(z.string()).optional(),
  systemPromptRef: z.string().optional(),
  model: z.object({ default: z.string().min(1), fast: z.string().min(1).optional() }),
  limits: z.object({
    maxTurns: z.number().int().positive(),
    maxToolCalls: z.number().int().positive(),
    wallMs: z.number().int().positive(),
    outputDigestChars: z.number().int().positive().default(800),
    concurrency: z.number().int().positive().default(1),
  }),
  latency: z.object({
    p50Ms: z.number().nonnegative(),
    p95Ms: z.number().nonnegative(),
    inlineMaxMs: z.number().nonnegative(),
  }),
  memory: z
    .object({
      read: z.array(z.string()).default([]),
      write: z.enum(["none", "proposal_only"]).default("none"),
    })
    .default({ read: [], write: "none" }),
  approvals: z
    .object({
      autonomous: z.array(z.string()).default([]),
      needsUserConfirm: z.array(z.string()).default([]),
      forbidden: z.array(z.string()).default([]),
      needsConfirmTools: z.array(z.string()).optional(),
    })
    .default({ autonomous: [], needsUserConfirm: [], forbidden: [] }),
  resumable: z.object({ actions: z.array(z.string()).default([]) }).default({ actions: [] }),
  delivery: DeliveryKindSchema.default("data"),
  asyncActions: z.array(z.string()).optional(),
  toolAliases: z.record(z.string()).optional(),
  deliveryByAction: z.record(DeliveryKindSchema).optional(),
  requiredParams: z.record(z.array(z.string())).optional(),
  actionTools: z
    .record(
      z.object({
        tool: z.string().min(1),
        forwardAction: z.string().min(1).optional(),
        subactionFrom: z.string().min(1).optional(),
        subactions: z.array(z.string().min(1)).min(1).optional(),
        execution: z.enum(["direct", "multi"]).optional(),
      }),
    )
    .optional(),
  multiStepActions: z.array(z.string()).optional(),
  cacheableActions: z.record(z.number().nonnegative()).optional(),
  pathParams: z.array(z.string()).optional(),
  actionParams: z
    .record(
      z.record(
        z.object({
          type: z.enum(["string", "number", "boolean", "object", "array"]).optional(),
          enum: z.array(z.string()).optional(),
          description: z.string().optional(),
        }),
      ),
    )
    .optional(),
  privateToolHints: z.record(z.string()).optional(),
  asyncSubactions: z.record(z.array(z.string())).optional(),
  actionDescriptions: z.record(z.string()).optional(),
});

export type ManifestValidation = { ok: true; manifest: AgentManifest } | { ok: false; errors: string[] };

/** 校验清单 + 隔离栅栏：私有工具禁止嵌套委派（delegate:*），禁止空工具面。 */
export function validateManifest(raw: unknown): ManifestValidation {
  const parsed = AgentManifestSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, errors: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  }
  const m = parsed.data;
  const errors: string[] = [];
  for (const t of [...m.tools, ...(m.hiddenTools ?? [])]) {
    if (t.startsWith("delegate:") || t.startsWith("subagent:")) {
      errors.push(`tools 不允许嵌套委派入口：${t}`);
    }
  }
  if (m.latency.inlineMaxMs > m.limits.wallMs) errors.push("latency.inlineMaxMs 不得大于 limits.wallMs");
  const overlap = m.approvals.needsUserConfirm.filter((a) => m.approvals.autonomous.includes(a));
  if (overlap.length) errors.push(`approvals: action 同时出现在 autonomous 与 needsUserConfirm：${overlap.join(",")}`);
  const forbiddenOverlap = m.approvals.forbidden.filter((a) => m.approvals.autonomous.includes(a));
  if (forbiddenOverlap.length) errors.push(`approvals: action 同时出现在 autonomous 与 forbidden：${forbiddenOverlap.join(",")}`);
  // 动作路由栅栏：actionTools 的键必须是入口声明过的 action；目标工具必须在私有工具白名单内
  for (const [action, route] of Object.entries(m.actionTools ?? {})) {
    if (!m.entry.actions.includes(action)) errors.push(`actionTools.${action} 不在 entry.actions 中`);
    if (!m.tools.includes(route.tool)) errors.push(`actionTools.${action} 目标工具 ${route.tool} 不在 tools 白名单内`);
  }
  for (const [action, ops] of Object.entries(m.asyncSubactions ?? {})) {
    if (!m.entry.actions.includes(action)) errors.push(`asyncSubactions.${action} 不在 entry.actions 中`);
    const routeSubs = m.actionTools?.[action]?.subactions;
    if (routeSubs) {
      const bad = ops.filter((op) => !routeSubs.includes(op));
      if (bad.length) errors.push(`asyncSubactions.${action} 含未声明的子操作：${bad.join(",")}`);
    }
  }
  for (const [action, ttl] of Object.entries(m.cacheableActions ?? {})) {
    if (!m.entry.actions.includes(action)) errors.push(`cacheableActions.${action} 不在 entry.actions 中`);
    if (m.approvals.needsUserConfirm.includes(action)) errors.push(`cacheableActions.${action} 属于需确认动作，不允许缓存 completed 结果`);
  }
  return errors.length ? { ok: false, errors } : { ok: true, manifest: m };
}

// ───────────────────────────── TaskBrief ─────────────────────────────

export type TaskFact = { key: string; value: string; source: "user" | "memory" | "tool" | "upstream_job" };

export type TaskBrief = {
  jobId: string;
  parentTurnId: string;
  sessionId: string;
  agent: string;
  intent: string;
  action: string;
  params: Record<string, unknown>;
  constraints?: { budget?: string; time?: string; forbid?: string[]; preferences?: string[] };
  context: {
    userUtterance: string;
    facts: TaskFact[];
    attachments?: Array<{ type: string; ref: string }>;
    upstream?: { jobId: string; artifactRefs?: string[]; factsRef?: string };
  };
  delegation: {
    mode: "inline" | "async";
    idempotencyKey: string;
    approvalToken?: string;
    prefetched?: boolean;
  };
  budget: { wallMs: number; llmCalls: number; toolCalls: number };
  expected: { delivery: DeliveryKind; format?: string };
};

export const TaskBriefSchema: z.ZodType<TaskBrief> = z.object({
  jobId: z.string().min(1),
  parentTurnId: z.string().min(1),
  sessionId: z.string().min(1),
  agent: z.string().min(1),
  intent: z.string().min(4),
  action: z.string().min(1),
  params: z.record(z.unknown()),
  constraints: z
    .object({
      budget: z.string().optional(),
      time: z.string().optional(),
      forbid: z.array(z.string()).optional(),
      preferences: z.array(z.string()).optional(),
    })
    .optional(),
  context: z.object({
    userUtterance: z.string(),
    facts: z.array(
      z.object({
        key: z.string(),
        value: z.string(),
        source: z.enum(["user", "memory", "tool", "upstream_job"]),
      }),
    ).max(12),
    attachments: z.array(z.object({ type: z.string(), ref: z.string() })).optional(),
    upstream: z
      .object({ jobId: z.string(), artifactRefs: z.array(z.string()).optional(), factsRef: z.string().optional() })
      .optional(),
  }),
  delegation: z.object({
    mode: z.enum(["inline", "async"]),
    idempotencyKey: z.string().min(8),
    approvalToken: z.string().optional(),
    prefetched: z.boolean().optional(),
  }),
  budget: z.object({
    wallMs: z.number().positive(),
    llmCalls: z.number().int().nonnegative(),
    toolCalls: z.number().int().nonnegative(),
  }),
  expected: z.object({ delivery: DeliveryKindSchema, format: z.string().optional() }),
});

/** 空泛目标：子 Agent 无法独立开工，必须回主 Agent 补槽位而不是硬跑。 */
const VAGUE_INTENTS = new Set(["帮我看看", "处理一下", "看看", "处理", "帮我处理", "搞定", "随便", "帮我", "看一下", "弄一下"]);

export type BriefValidation = { ok: true; brief: TaskBrief } | { ok: false; errors: string[] };

export function validateTaskBrief(raw: unknown): BriefValidation {
  const parsed = TaskBriefSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, errors: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  }
  const brief = parsed.data;
  const errors: string[] = [];
  if (VAGUE_INTENTS.has(brief.intent.trim())) errors.push("intent 过于空泛，需给出自包含目标");
  if (Object.keys(brief.params).length === 0) errors.push("params 不能为空（至少给出 action / 核心槽位）");
  return errors.length ? { ok: false, errors } : { ok: true, brief };
}

// ───────────────────────────── ResultEnvelope ─────────────────────────────

export type EnvelopeFact = { key: string; value: string; source?: string; confidence?: number };

export type EnvelopeArtifact = {
  type: "itinerary" | "product_list" | "confirm_card" | "order_summary" | "route" | "image" | "file";
  ref: string;
  render: string;
};

export type EnvelopeNext = {
  kind: "ask_user" | "confirm";
  question?: string;
  options?: string[];
  confirm?: { action: string; title: string; amount?: string; target?: string; argsHash: string; expiresAt: string };
  resumeToken?: string;
};

export type EnvelopeCost = { ms: number; llmCalls: number; tokensIn: number; tokensOut: number; toolCalls: number };

export type ResultEnvelope = {
  jobId: string;
  agent: string;
  manifestVersion: string;
  status: "completed" | "partial" | "needs_input" | "needs_confirm" | "blocked" | "failed" | "cancelled";
  delivery: DeliveryKind;
  digest: string;
  facts: EnvelopeFact[];
  artifacts: EnvelopeArtifact[];
  citations?: string[];
  next?: EnvelopeNext[];
  error?: { code: string; message: string; retryable: boolean; hint?: string };
  memoryProposals?: Array<{ scope: string; content: string; confidence: number }>;
  cost: EnvelopeCost;
  traceId: string;
};

export const ResultEnvelopeSchema: z.ZodType<ResultEnvelope> = z.object({
  jobId: z.string().min(1),
  agent: z.string().min(1),
  manifestVersion: z.string().min(1),
  status: z.enum(["completed", "partial", "needs_input", "needs_confirm", "blocked", "failed", "cancelled"]),
  delivery: DeliveryKindSchema,
  digest: z.string(),
  facts: z.array(
    z.object({
      key: z.string(),
      value: z.string(),
      source: z.string().optional(),
      confidence: z.number().optional(),
    }),
  ),
  artifacts: z.array(
    z.object({
      type: z.enum(["itinerary", "product_list", "confirm_card", "order_summary", "route", "image", "file"]),
      ref: z.string(),
      render: z.string(),
    }),
  ),
  citations: z.array(z.string()).optional(),
  next: z
    .array(
      z.object({
        kind: z.enum(["ask_user", "confirm"]),
        question: z.string().optional(),
        options: z.array(z.string()).optional(),
        confirm: z
          .object({
            action: z.string(),
            title: z.string(),
            amount: z.string().optional(),
            target: z.string().optional(),
            argsHash: z.string(),
            expiresAt: z.string(),
          })
          .optional(),
        resumeToken: z.string().optional(),
      }),
    )
    .optional(),
  error: z
    .object({ code: z.string(), message: z.string(), retryable: z.boolean(), hint: z.string().optional() })
    .optional(),
  memoryProposals: z.array(z.object({ scope: z.string(), content: z.string(), confidence: z.number() })).optional(),
  cost: z.object({
    ms: z.number().nonnegative(),
    llmCalls: z.number().nonnegative(),
    tokensIn: z.number().nonnegative(),
    tokensOut: z.number().nonnegative(),
    toolCalls: z.number().nonnegative(),
  }),
  traceId: z.string().min(1),
});

export type EnvelopeValidation = { ok: true; envelope: ResultEnvelope } | { ok: false; errors: string[] };

/** 受信校验：脏数据不得流入主上下文。 */
export function validateResultEnvelope(raw: unknown): EnvelopeValidation {
  const parsed = ResultEnvelopeSchema.safeParse(raw);
  if (!parsed.success) {
    return { ok: false, errors: parsed.error.issues.map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`) };
  }
  const env = parsed.data;
  const errors: string[] = [];
  if (!env.digest.trim() && (env.status === "completed" || env.status === "partial")) {
    errors.push("digest 不能为空");
  }
  return errors.length ? { ok: false, errors } : { ok: true, envelope: env };
}

// ───────────────────────────── 工具函数 ─────────────────────────────

/** 按 Unicode 码点截断，保留完整字符。 */
export function clipText(text: string, maxChars: number): string {
  const clean = text.replace(/\r\n/g, "\n").trim();
  const chars = Array.from(clean);
  if (chars.length <= maxChars) return clean;
  if (maxChars <= 1) return chars.slice(0, Math.max(0, maxChars)).join("");
  return chars.slice(0, maxChars - 1).join("") + "…";
}

/** 稳定 JSON：对象键递归排序；丢弃易变字段，保证 dedupeKey 可复现。 */
export function canonicalizeJson(value: unknown, dropKeys: ReadonlySet<string> = VOLATILE_KEYS): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalizeJson(v, dropKeys)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([k, v]) => !dropKeys.has(k) && v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalizeJson(v, dropKeys)}`).join(",")}}`;
}

const VOLATILE_KEYS: ReadonlySet<string> = new Set(["jobId", "force", "resumeToken", "approvalToken", "idempotencyKey"]);

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** dedupeKey = sha256(agentId | normalized intent | canonical params)[:24] */
export function computeDedupeKey(agentId: string, intent: string, params: Record<string, unknown>): string {
  const normalizedIntent = intent.trim().replace(/\s+/g, " ").toLowerCase();
  return sha256Hex(`${agentId}|${normalizedIntent}|${canonicalizeJson(params)}`).slice(0, 24);
}

/** 审批 token 绑定的参数指纹：参数被改过即失效。 */
export function hashArgs(args: Record<string, unknown>): string {
  return sha256Hex(canonicalizeJson(args)).slice(0, 32);
}

/**
 * 主上下文回执（≤ digest + facts），子 Agent 成稿/原始数据不进主上下文。
 *
 * 2026-12-29 文案去内部化：旧版 `[子任务回执] jobId=…｜agent=…｜status=…` 的
 * 方括号/等号/工单编号形态会被模型当成引用编号复述进用户可见正文（线上实测
 * 回出 `[1] 酒店结果已经交给机酒专家去查了…`）。这里改成自然语言的「结果说明」：
 * 无方括号前缀、无工单/角色英文键，模型没有可照抄的内部壳；同时明确不要提任何
 * 内部角色/流程。
 */
export function formatDelegationReceipt(envelope: ResultEnvelope): string {
  const statusLabel: Record<string, string> = {
    completed: "已完成",
    partial: "部分完成",
    failed: "未完成",
    cancelled: "已取消",
    needs_input: "待补充信息",
    needs_confirm: "待确认",
  };
  const deliveryLabel =
    envelope.delivery === "card" ? "卡片" : envelope.delivery === "final" ? "正文" : "数据";
  const lines = [`查询结果：${statusLabel[envelope.status] ?? envelope.status}（以${deliveryLabel}形式交付）`];
  if (envelope.digest) lines.push(`摘要：${envelope.digest}`);
  if (envelope.facts.length) {
    lines.push(`要点：${envelope.facts.map((f) => `${f.key}=${f.value}${f.source ? `(${f.source})` : ""}`).join("；")}`);
  }
  if (envelope.error) lines.push(`失败原因：${envelope.error.message}`);
  if (envelope.delivery === "final" || envelope.delivery === "card") {
    lines.push("说明：成稿/卡片会由系统直接展示给用户，你不需要改写正文，也不要复述原始数据；不要向用户提及任何内部角色或流程。");
  }
  return lines.join("\n");
}

/** 估算主上下文注入 token 数（项目既有口径：字符数/3.2，见 estimateToolTokens）。 */
export function estimateReceiptTokens(receipt: string): number {
  return Math.ceil(receipt.length / 3.2);
}