/**
 * 多步专家大脑（2026-12-23 · 全量收编后 Phase 1）。
 *
 * 问题：全量收编把 99 个工具下沉给 14 个专家后，若专家只有 createDirectBrain
 * 单发（一次私有调用 → 压回执），凡需要多步的动作（picture 先 gallery_query 再
 * process_*、code 先 browser_open 再 browser_read/click、shopping 先 prices 再
 * order_place、memory 先 recall 再 remember）都得回主 Agent 来回多轮——主 Agent
 * 的上下文与轮次成本没真正摊薄。
 *
 * 设计（参考 browser-worker/llm-brain，刻意做小）：
 *  1. **独立小上下文**：只给专家自己的 prompt.md + TaskBrief + 已执行步骤摘要，
 *     不带主对话历史；私有工具清单来自 manifest.tools；
 *  2. **不挂 function-calling**：一步一问一 JSON（tool / final / needs_input），
 *     解析稳定、跨 provider 兼容（不依赖 response_format）；
 *  3. **模型解析走统一接入层**：unifiedLlmClient(actorId)（BYOK 优先 / 平台绑定），
 *     解析不到模型或调用失败 → 由 createResilientBrain 回落单发 direct brain，
 *     生产无模型配置时不阻断；
 *  4. **只对多步有价值的动作启用**（wantsMultiStepBrain）：asyncActions / 新建入口
 *     槽（actionTools）/ resumable 动作；单发即达的轻动作（route/status/create…）
 *     仍走 direct，不额外花一次 LLM 调用。
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { unifiedLlmClient } from "../external-model/unified-llm.js";
import { recordLlmUsage } from "../services/llm-token-audit.js";
import type { AgentManifest, DeliveryKind, EnvelopeArtifact, EnvelopeFact, TaskBrief } from "./protocol.js";
import type { FinalDecision, SpecialistBrain, SpecialistDecision, SpecialistStep } from "./specialist.js";

const HERE = dirname(fileURLToPath(import.meta.url));

export type SpecialistBrainMode = "multi" | "direct";

/** `AGENT_SUBAGENT_BRAIN=direct` → 全部专家单发（回滚）；缺省 multi（按动作智能启用）。 */
export function resolveSpecialistBrainMode(env: NodeJS.ProcessEnv = process.env): SpecialistBrainMode {
  const raw = (env.AGENT_SUBAGENT_BRAIN ?? "").trim().toLowerCase();
  return raw === "direct" || raw === "off" || raw === "0" || raw === "false" ? "direct" : "multi";
}

/** 该动作是否值得多步大脑（缺省 direct 直达，避免单工具动作白烧 LLM 回合；策略来自 manifest 声明，无专家 id 特判）。 */
export function wantsMultiStepBrain(manifest: AgentManifest, brief: TaskBrief): boolean {
  if (manifest.limits.maxToolCalls <= 1) return false;
  if (manifest.multiStepActions?.includes(brief.action)) return true;
  if (manifest.asyncActions?.includes(brief.action)) return true;
  if (manifest.actionTools?.[brief.action]?.execution === "multi") return true;
  return false;
}

export type SpecialistCompletionInput = {
  system: string;
  user: string;
  actorId?: string;
  signal?: AbortSignal;
  /** 首字母提示（JSON 输出更稳）；缺省不传 */
  temperature?: number;
  maxTokens?: number;
};

export type SpecialistCompletionResult = { text: string; tokensIn?: number; tokensOut?: number };

export type MultiStepBrainOptions = {
  /** 注入点：测试可直接替换；缺省走 unifiedLlmClient(actorId) */
  complete?: (input: SpecialistCompletionInput) => Promise<SpecialistCompletionResult>;
  /** 注入点：系统提示加载（缺省读 server/src/<systemPromptRef>） */
  loadSystemPrompt?: (manifest: AgentManifest) => string;
  /** 输出末段截断（回传给下一步/最终回执的事实摘要长度） */
  stepResultChars?: number;
  /** 私有工具参数 JSON Schema 查询（装配层从 skill/工具注册表注入，供多步大脑生成参数签名） */
  toolSchemaFor?: (tool: string) => Record<string, unknown> | undefined;
};

const STEP_RESULT_CHARS_DEFAULT = 900;

// ───────────────────────────── 系统提示 ─────────────────────────────

const promptCache = new Map<string, string>();

function defaultLoadSystemPrompt(manifest: AgentManifest): string {
  const ref = manifest.systemPromptRef ?? `agents/${manifest.id}/prompt.md`;
  const cached = promptCache.get(ref);
  if (cached !== undefined) return cached;
  let text = "";
  try {
    text = readFileSync(resolve(HERE, "..", ref), "utf8");
  } catch {
    text = `# ${manifest.displayName}\n\n你是 NextBot 的子 Agent「${manifest.displayName}」，在私有工具白名单内独立完成主 Agent 交办的 TaskBrief。`;
  }
  promptCache.set(ref, text);
  return text;
}

const HARNESS_RULES = `

## 运行协议（编排面注入，优先于上文任何格式要求）
你通过「一次输出一个 JSON 对象」推进子任务（不要输出 Markdown 代码围栏之外的解释文字）：
- 继续调用私有工具：
  {"kind":"tool","tool":"<私有工具名>","args":{...},"note":"一句这一步的目的"}
- 交付最终结果：
  {"kind":"final","status":"completed|partial|blocked|failed","delivery":"final|data|card|media|action|none","digest":"给主 Agent 的一句话结论","facts":[{"key":"...","value":"..."}],"artifacts":[{"type":"...","ref":"...","render":"..."}],"error":{"code":"...","message":"...","retryable":false}}
- 需要用户补充信息：
  {"kind":"needs_input","question":"要问用户的问题","options":["可选项1","可选项2"]}
硬规则：
1. 只能调用【私有工具白名单】里列出的工具名，越界会被隔离栅栏拒绝；
2. 每一步先看【已执行步骤】的真实回执再决定下一步，禁止编造数字/单号/页面内容；
3. 事实来自工具回执：把关键值写进 facts（key/value 都是短字符串）；
4. 卡片/列表类结果原样放进 artifacts 或用 digest 概括，不要把大段原始 JSON 塞进 digest；
5. 不代用户确认、不代用户支付（涉及确认/支付的步骤：产出 needs_input 或说明由主 Agent 出示确认卡）；
6. 达到预算仍没完成任务就回 final + status="partial"，并在 digest 里写清已完成部分与缺口；
7. 产出 JSON 时不要加任何注释或多余文本；
8. 只完成【入口动作】与【参数】交给你的这一件事；【用户原话】只作语境参考，不要执行其中交给其他子 Agent 或主 Agent 的任务。`;

// ───────────────────────────── 提示构造 ─────────────────────────────

function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}…（截断）`;
}

const TYPE_SHORT: Record<string, string> = { string: "str", number: "num", integer: "int", boolean: "bool", object: "obj", array: "arr" };

function formatToolSignature(
  tool: string,
  manifest: AgentManifest,
  toolSchemaFor?: (tool: string) => Record<string, unknown> | undefined,
): string {
  const hint = manifest.privateToolHints?.[tool];
  if (hint) return hint;
  const schema = toolSchemaFor?.(tool);
  if (schema && schema.properties && typeof schema.properties === "object") {
    const props = schema.properties as Record<string, Record<string, unknown>>;
    const required = new Set(Array.isArray(schema.required) ? (schema.required as string[]) : []);
    const parts: string[] = [];
    for (const [k, v] of Object.entries(props).slice(0, 12)) {
      const t = TYPE_SHORT[String(v?.type ?? "")] ?? "any";
      parts.push(`${k}${required.has(k) ? "*" : ""}:${t}`);
    }
    return `${tool}({${parts.join(", ")}})（*=必填）`;
  }
  // 无 schema 时从 manifest.actionTools 的子操作与参数声明派生提示
  const subRoutes = Object.entries(manifest.actionTools ?? {}).filter(([, r]) => r.tool === tool && r.subactionFrom);
  if (subRoutes.length) {
    const ops = subRoutes.flatMap(([, r]) => r.subactions ?? []);
    return `${tool}(action=${[...new Set(ops)].join("/")}，其余参数见动作说明)`;
  }
  return tool;
}

function briefToPrompt(
  manifest: AgentManifest,
  brief: TaskBrief,
  steps: readonly SpecialistStep[],
  resultChars: number,
  toolSchemaFor?: (tool: string) => Record<string, unknown> | undefined,
): string {
  const parts: string[] = [];
  parts.push(`【领域】${manifest.displayName}（${manifest.id}）`);
  parts.push(`【主 Agent 交代的意图】${brief.intent}`);
  parts.push(`【入口动作】${brief.action}`);
  parts.push(`【参数】${JSON.stringify(brief.params ?? {})}`);
  parts.push(`【用户原话】${clip(brief.context.userUtterance ?? "", 800)}`);
  if (brief.context.facts?.length) {
    parts.push(`【已知事实】${brief.context.facts.map((f) => `${f.key}=${f.value}`).join("；")}`);
  }
  if (brief.constraints?.forbid?.length) parts.push(`【禁止】${brief.constraints.forbid.join("、")}`);
  if (brief.expected?.delivery) parts.push(`【期望交付】${brief.expected.delivery}`);
  const toolLines = manifest.tools.map((t) => `- ${formatToolSignature(t, manifest, toolSchemaFor)}`);
  parts.push(`【私有工具白名单（含参数签名，*=必填）】\n${toolLines.join("\n")}`);
  const remaining = brief.budget.toolCalls > 0 ? Math.max(0, brief.budget.toolCalls - steps.length) : manifest.limits.maxToolCalls - steps.length;
  parts.push(`【剩余可调用工具次数】${remaining}（工具次数用尽前请输出 kind=final 交付已得结论，不要继续发 tool）`);
  if (steps.length === 0) {
    parts.push("【已执行步骤】（无，第一步）");
  } else {
    const tail = steps.slice(-6).map((s) => {
      let resultText = "";
      try {
        resultText = clip(JSON.stringify(s.result ?? {}), resultChars);
      } catch {
        resultText = "（不可序列化结果）";
      }
      return `#${s.n} ${s.tool} ${JSON.stringify(s.args ?? {})} → ${s.ok ? "ok" : "失败"}：${resultText}`;
    });
    parts.push(`【已执行步骤】\n${tail.join("\n")}`);
  }
  parts.push("请输出下一步决策 JSON：");
  return parts.join("\n");
}

// ───────────────────────────── JSON 解析 ─────────────────────────────

/** 从模型输出里抠出第一个平衡的 JSON 对象文本（容忍 ```json 围栏与前后噪声）。 */
export function extractJsonObject(raw: string): string | null {
  const start = raw.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < raw.length; i += 1) {
    const ch = raw[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      if (inString) escaped = true;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return raw.slice(start, i + 1);
    }
  }
  return null;
}

const VALID_STATUS = new Set(["completed", "partial", "blocked", "failed", "cancelled"]);
const VALID_DELIVERY = new Set(["final", "data", "card", "media", "action", "none"]);

export type ParsedDecision =
  | { ok: true; decision: SpecialistDecision }
  | { ok: false; reason: string };

function asString(x: unknown, max: number): string {
  return typeof x === "string" ? clip(x.trim(), max) : "";
}

/**
 * 把模型输出解析成 SpecialistDecision；越界工具/格式错误返回 ok:false 供上层重试一次。
 */
export function parseSpecialistDecision(raw: string, manifest: AgentManifest, digestMaxChars: number): ParsedDecision {
  const jsonText = extractJsonObject(raw);
  if (!jsonText) return { ok: false, reason: "输出里没有 JSON 对象" };
  let obj: unknown;
  try {
    obj = JSON.parse(jsonText);
  } catch (err) {
    return { ok: false, reason: `JSON 解析失败：${err instanceof Error ? err.message : String(err)}` };
  }
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return { ok: false, reason: "顶层不是对象" };
  const o = obj as Record<string, unknown>;
  const kind = typeof o.kind === "string" ? o.kind.trim().toLowerCase() : "";

  if (kind === "tool") {
    const tool = typeof o.tool === "string" ? o.tool.trim() : "";
    if (!tool) return { ok: false, reason: "kind=tool 但缺少 tool" };
    if (!manifest.tools.includes(tool)) {
      return { ok: false, reason: `工具「${tool}」不在 ${manifest.id} 的私有工具白名单内（允许：${manifest.tools.join(", ")}）` };
    }
    const rawArgs = o.args;
    const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : {};
    const note = asString(o.note, 60);
    return { ok: true, decision: { kind: "tool", tool, args, ...(note ? { note } : {}) } };
  }

  if (kind === "needs_input") {
    const question = asString(o.question, 200);
    if (!question) return { ok: false, reason: "kind=needs_input 但缺少 question" };
    const options = Array.isArray(o.options)
      ? o.options.map((x) => asString(x, 40)).filter(Boolean).slice(0, 5)
      : undefined;
    const digest = asString(o.digest, digestMaxChars);
    const delivery = typeof o.delivery === "string" && VALID_DELIVERY.has(o.delivery) ? (o.delivery as DeliveryKind) : undefined;
    return {
      ok: true,
      decision: {
        kind: "needs_input",
        question,
        ...(options?.length ? { options } : {}),
        ...(digest ? { digest } : {}),
        ...(delivery ? { delivery } : {}),
      },
    };
  }

  if (kind === "final") {
    const statusRaw = typeof o.status === "string" ? o.status.trim().toLowerCase() : "completed";
    const status = (VALID_STATUS.has(statusRaw) ? statusRaw : "completed") as FinalDecision["status"];
    const digest = asString(o.digest, digestMaxChars);
    if (!digest) return { ok: false, reason: "kind=final 但缺少 digest" };
    const delivery = typeof o.delivery === "string" && VALID_DELIVERY.has(o.delivery) ? (o.delivery as DeliveryKind) : undefined;
    const facts: EnvelopeFact[] = Array.isArray(o.facts)
      ? o.facts
          .filter((f): f is Record<string, unknown> => Boolean(f) && typeof f === "object" && !Array.isArray(f))
          .map((f) => ({ key: asString(f.key, 40), value: asString(String(f.value ?? ""), 120) }))
          .filter((f) => f.key)
          .slice(0, 10)
      : [];
    const ARTIFACT_TYPES = new Set(["itinerary", "product_list", "confirm_card", "order_summary", "route", "image", "file"]);
    const artifacts: EnvelopeArtifact[] = Array.isArray(o.artifacts)
      ? o.artifacts
          .filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === "object" && !Array.isArray(a))
          .map((a) => {
            const t = asString(a.type, 24);
            return {
              type: (ARTIFACT_TYPES.has(t) ? t : "file") as EnvelopeArtifact["type"],
              ref: asString(a.ref, 200),
              render: asString(a.render, 400),
            };
          })
          .filter((a) => a.ref)
          .slice(0, 5)
      : [];
    const memoryProposals = Array.isArray(o.memoryProposals)
      ? o.memoryProposals
          .filter((m): m is Record<string, unknown> => Boolean(m) && typeof m === "object" && !Array.isArray(m))
          .map((m) => ({
            scope: asString(m.scope, 40) || "profile",
            content: asString(m.content, 160),
            confidence: typeof m.confidence === "number" ? Math.max(0, Math.min(1, m.confidence)) : 0.6,
          }))
          .filter((m) => m.content)
          .slice(0, 5)
      : [];
    const errRaw = o.error && typeof o.error === "object" && !Array.isArray(o.error) ? (o.error as Record<string, unknown>) : null;
    const error = errRaw
      ? {
          code: asString(errRaw.code, 40) || "SPECIALIST_FAILED",
          message: asString(errRaw.message, 200) || "子 Agent 执行失败",
          retryable: errRaw.retryable === true,
        }
      : undefined;
    const citations = Array.isArray(o.citations)
      ? o.citations.map((c) => asString(c, 300)).filter(Boolean).slice(0, 5)
      : undefined;
    return {
      ok: true,
      decision: {
        kind: "final",
        ...(status ? { status } : {}),
        ...(delivery ? { delivery } : {}),
        digest,
        facts,
        ...(artifacts.length ? { artifacts } : {}),
        ...(citations?.length ? { citations } : {}),
        ...(memoryProposals.length ? { memoryProposals } : {}),
        ...(error ? { error } : {}),
      },
    };
  }

  return { ok: false, reason: `未知 kind「${kind || "(空)"}」，只允许 tool / final / needs_input` };
}

// ───────────────────────────── 默认模型调用 ─────────────────────────────

async function defaultComplete(input: SpecialistCompletionInput): Promise<SpecialistCompletionResult> {
  const resolved = unifiedLlmClient(input.actorId ?? null);
  if (!resolved) throw new Error("该账号没有可用模型配置（unifiedLlmClient 为 null）");
  const { client, config } = resolved;
  const resp = await client.chat.completions.create(
    {
      model: config.model,
      messages: [
        { role: "system", content: input.system },
        { role: "user", content: input.user },
      ],
      temperature: input.temperature ?? 0.2,
      max_tokens: input.maxTokens ?? 900,
    },
    input.signal ? { signal: input.signal } : undefined,
  );
  const text = resp.choices?.[0]?.message?.content ?? "";
  const usage = resp.usage;
  const textStr = typeof text === "string" ? text : JSON.stringify(text);
  // 纯观测打点：多步大脑真实 token 进入审计文件（便于主+子全链路成本核算）
  recordLlmUsage({
    ...(input.actorId ? { actorId: input.actorId } : {}),
    stage: "subagent_specialist",
    model: config.model,
    inputChars: input.system.length + input.user.length,
    outputChars: textStr.length,
    ...(usage?.prompt_tokens !== undefined ? { apiPromptTokens: usage.prompt_tokens } : {}),
    ...(usage?.completion_tokens !== undefined ? { apiCompletionTokens: usage.completion_tokens } : {}),
  });
  return {
    text: textStr,
    tokensIn: usage?.prompt_tokens,
    tokensOut: usage?.completion_tokens,
  };
}

// ───────────────────────────── 多步大脑 ─────────────────────────────

const FORMAT_NUDGE = "\n\n上次输出未能通过协议校验（原因见上）。请只输出一个符合【运行协议】的 JSON 对象，不要解释、不要代码围栏。";

/**
 * 多步专家大脑：每轮一次 LLM 决策（tool / final / needs_input），由 runSpecialist 的
 * 隔离栅栏/预算/熔断/墙钟兜底。
 */
export function createMultiStepBrain(options: MultiStepBrainOptions = {}): SpecialistBrain {
  const complete = options.complete ?? defaultComplete;
  const loadPrompt = options.loadSystemPrompt ?? defaultLoadSystemPrompt;
  const resultChars = options.stepResultChars ?? STEP_RESULT_CHARS_DEFAULT;
  const toolSchemaFor = options.toolSchemaFor;

  return {
    async decide({ manifest, brief, steps, signal, actorId }) {
      const system = `${loadPrompt(manifest)}${HARNESS_RULES}`;
      const baseUser = briefToPrompt(manifest, brief, steps, resultChars, toolSchemaFor);
      let user = baseUser;
      let tokensIn = 0;
      let tokensOut = 0;
      let llmCallsMade = 0;
      let lastReason = "";

      for (let attempt = 1; attempt <= 2; attempt += 1) {
        llmCallsMade += 1;
        const out = await complete({ system, user, ...(actorId ? { actorId } : {}), ...(signal ? { signal } : {}) });
        tokensIn += out.tokensIn ?? 0;
        tokensOut += out.tokensOut ?? 0;
        const parsed = parseSpecialistDecision(out.text, manifest, manifest.limits.outputDigestChars);
        if (parsed.ok) {
          // 每次 decide 只返回本次增量 usage，由 runSpecialist 统一逐轮累加（避免跨 job/非 final 漏账）
          return { ...parsed.decision, usage: { tokensIn, tokensOut, llmCalls: llmCallsMade } };
        }
        lastReason = parsed.reason;
        user = `${baseUser}\n\n【上次输出校验失败】${parsed.reason}${FORMAT_NUDGE}`;
      }

      return {
        kind: "final",
        status: "failed",
        delivery: "data",
        digest: clip(`子 Agent 决策输出无法解析：${lastReason}`, manifest.limits.outputDigestChars),
        error: { code: "BRAIN_FORMAT", message: clip(lastReason, 200), retryable: true },
        usage: { tokensIn, tokensOut, llmCalls: llmCallsMade },
      } satisfies FinalDecision;
    },
  };
}

// ───────────────────────────── 回落包装 ─────────────────────────────

/**
 * 韧性包装：优先走 primary（多步大脑）；若 primary 在首步就抛错（如账号未配置模型、
 * 网络失败），回落 fallback（单发 direct brain），保证生产无模型配置时不阻断。
 * 已经跑出步骤后再抛错则照常上抛（交给 runSpecialist 记 failed，不重放副作用）。
 */
export function createResilientBrain(primary: SpecialistBrain, fallback: SpecialistBrain): SpecialistBrain {
  // 已回落的工单记住回落事实：后续回合继续用 fallback，避免主/备大脑交替。
  const fellBack = new Set<string>();
  const decideFallback = async (input: Parameters<SpecialistBrain["decide"]>[0]): Promise<SpecialistDecision> => {
    const d = await fallback.decide(input);
    if (d.kind === "final") {
      return { ...d, facts: [...(d.facts ?? []), { key: "brainFallback", value: "direct" }] };
    }
    return d;
  };
  return {
    async decide(input): Promise<SpecialistDecision> {
      const key = input.brief.jobId;
      if (fellBack.has(key)) return decideFallback(input);
      if (input.steps.length > 0) return primary.decide(input);
      let res: SpecialistDecision;
      try {
        res = await primary.decide(input);
      } catch {
        fellBack.add(key);
        if (fellBack.size > 512) {
          const oldest = fellBack.values().next().value;
          if (oldest !== undefined) fellBack.delete(oldest);
        }
        return decideFallback(input);
      }
      // 首步模型输出无法解析成协议 JSON 时不把工单判死：回落到单发直达，保证真实工具仍被调用
      if (res.kind === "final" && res.status === "failed" && res.error?.code === "BRAIN_FORMAT") {
        console.info(`[SpecialistBrain] 首步输出无法解析为协议 JSON，回落单发直达 job=${key} reason=${res.error.message ?? ""}`);
        fellBack.add(key);
        if (fellBack.size > 512) {
          const oldest = fellBack.values().next().value;
          if (oldest !== undefined) fellBack.delete(oldest);
        }
        const fallbackDecision = await decideFallback(input);
        if (fallbackDecision.kind === "final" && res.usage) {
          return {
            ...fallbackDecision,
            usage: {
              tokensIn: (res.usage.tokensIn ?? 0) + (fallbackDecision.usage?.tokensIn ?? 0),
              tokensOut: (res.usage.tokensOut ?? 0) + (fallbackDecision.usage?.tokensOut ?? 0),
              llmCalls: (res.usage.llmCalls ?? 1) + (fallbackDecision.usage?.llmCalls ?? 0),
            },
          };
        }
        return fallbackDecision;
      }
      return res;
    },
  };
}

export type { SpecialistBrain, SpecialistStep };