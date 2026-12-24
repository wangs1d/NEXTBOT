import { backgroundRuntime } from "../services/background-scheduler.js";
// AgentChatService —— 通道 B · 主动闲聊（2026-12-22）。
//
// 通道 A（BriefingEvaluator）回答「后台扫到了什么，值不值得告诉他」；
// 本通道回答「我自己，此刻想不想跟他说句话」——不需要有任何扫描事实。
//
// 统一性（用户定稿的架构约束）：
//   - 不另起投递管线：输出同样是 ProactiveProposal（kind="agent_chat"，social 层），
//     走同一个 proactivePipeline（去重 / 触点排槽 / 频控 / 择时 / 静默 / 投递 / 回执）；
//   - 与正常对话同构的上下文：上下文来自统一上下文入口（ProactiveContextPacket），
//     由 bootstrap 渲染成提示词行 + 人格 + 长期记忆 + 今天已说过的话 + 用户频率档口径；
//   - 判断同样由模型做：先冒念头（thought），再决定说不说（speak）、说什么（messages）；
//     不想说就沉默。
//
// 时机与频控不在这里另造规则（2026-12-22 用户纠偏「删除判定规则，时机走统一的五档」）：
//   - 什么时候能发、发几条、隔多久 → 全部交给既有统一五档控制：
//     · FrequencyGovernor：socialDaily / dailyTotal / mergeWindowMs 随档位（安静 2 条 / 2h 窗口
//       … 黏人无限 / 10min 窗口）；
//     · TouchpointPlanner：触点排槽（安静档只剩早安/睡前预览槽，其余档有午间/通勤/下班槽）；
//       主动/黏人档由管道层豁免排槽，想到就说（仍在 8–22 点内）；
//     · reviewGuideOf(tier)：档位评审口径写进提示词，由模型按档位自己把握开口门槛。
//   - 服务本身只保留两件基础设施：①「评估节流」= 该档位的合并窗口（档位越高评估越勤，省 token）；
//     ② 回执闸（防幻觉）。不再有独立的时段闸 / 空闲时长 / 冷却 / 未回复收敛 / 每日额度映射。

import { randomUUID } from "node:crypto";

import { policyOf } from "./frequency-policy.js";
import type { EvidenceItem } from "./grounding.js";
import { checkGroundedText, describeGroundingViolation } from "./grounding.js";
import { readJson, writeJson } from "./persist-file.js";
import type { ProactiveProposal } from "./pipeline-types.js";
import type { FrequencyTier } from "./touchpoint-planner.js";

const CHECK_INTERVAL_MS = 10 * 60_000;
const FIRST_DELAY_MS = 4 * 60_000;
const CHAT_TIMEOUT_MS = 30_000;
const MAX_MESSAGES = 3;
const MAX_MESSAGE_CHARS = 60;
const MAX_TOTAL_CHARS = 220;

/** 主动闲聊的上下文（bootstrap 从统一上下文入口组装；测试用替身） */
export type AgentChatContext = {
  /** 统一上下文入口渲染后的提示词行（renderContextPromptLines(packet)） */
  lines: string[];
  /** 人格正文（SOUL.md） */
  persona: string | null;
  /** 按此刻上下文召回的长期记忆 */
  memories: string[];
  /** 今天已经主动说过的话（`HH:mm 正文` 行） */
  spokenToday: string[];
  /** 统一上下文版号（提案 evidence 记录，可归因） */
  contextVersion: string;
  /** 回执证据（统一上下文平铺的 evidence） */
  evidence: EvidenceItem[];
  /** 统一五档频率（用户偏好）：档位、中文名、评审口径——模型据此把握开口门槛 */
  frequencyTier: FrequencyTier;
  frequencyLabel: string;
  frequencyGuide: string;
};

export type AgentChatDeps = {
  /** 本轮候选用户（与 AgentPulse 同一活跃口径） */
  actors: () => string[];
  /** 读统一上下文并组装闲聊上下文；null = 跳过 */
  context: (actorId: string) => Promise<AgentChatContext | null> | AgentChatContext | null;
  /** 判断用模型调用（按 actorId 路由，BYOK 优先） */
  llmComplete: (prompt: string, actorId: string) => Promise<string>;
  /** 统一管道提交（ProactivePipeline.submitProposal 的薄包装） */
  submitProposal: (p: ProactiveProposal) => unknown;
  /**
   * 评估节流间隔（ms）：缺省取该用户五档的合并窗口（policyOf(tier).mergeWindowMs）。
   * 仅用于省 token 的巡检节奏，不是对用户的时机判定。
   */
  evalGapMsOf?: (actorId: string) => number;
  nowFn?: () => number;
  statePath?: string;
  /** 开关（缺省读 env AGENT_CHAT !== "0"） */
  enabled?: () => boolean;
};

export type AgentChatCheckResult = {
  actorId: string | null;
  ran: boolean;
  /** disabled / no_actor / in_flight / no_context / eval_cooldown / nop / llm_error / ungrounded / sent */
  reason?: string;
  prompt?: string;
  raw?: string;
  thought?: string;
  messages?: string[];
  finalText?: string;
  submitted?: boolean;
  verdict?: string;
  contextVersion?: string;
};

type AgentChatState = {
  /** 最近一次发起评估的时刻（评估节流；不存任何发送/额度/未回复计数——那些归统一五档管） */
  lastEvalAt?: Record<string, number>;
};

/** 清洗单个气泡：折叠空白、剥包裹引号、NOP 变体置空、限长 */
export function sanitizeChatBubble(raw: string): string {
  let text = String(raw ?? "").replace(/\s+/g, " ").trim();
  text = text.replace(/^["'「『“]+/, "").replace(/["'」』”]+$/, "").trim();
  if (!text) return "";
  if (/^(nop|silence|无|没有|没什么|无事|算了)\s*[。.!！~～]*$/i.test(text)) return "";
  if (text.length > MAX_MESSAGE_CHARS) text = `${text.slice(0, MAX_MESSAGE_CHARS - 1)}…`;
  return text;
}

function capTotalChars(messages: string[]): string[] {
  const out: string[] = [];
  let total = 0;
  for (const m of messages) {
    if (out.length >= MAX_MESSAGES) break;
    if (out.length > 0 && total + m.length + 1 > MAX_TOTAL_CHARS) break;
    out.push(m);
    total += m.length + 1;
  }
  return out.length ? out : messages.slice(0, 1);
}

/** 解析模型输出：JSON {thought,speak,messages[]}；纯文本兜底当一条；NOP/空 = 沉默 */
export function parseAgentChatOutput(raw: string): { thought: string; messages: string[] } {
  let text = (raw ?? "").trim();
  text = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "").trim();
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start >= 0 && end > start) {
    try {
      const obj = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
      const thought = typeof obj.thought === "string" ? obj.thought.trim().slice(0, 120) : "";
      const rawMessages = Array.isArray(obj.messages)
        ? obj.messages
        : typeof obj.text === "string"
          ? [obj.text]
          : [];
      const messages = rawMessages
        .filter((m): m is string => typeof m === "string")
        .map(sanitizeChatBubble)
        .filter(Boolean);
      if (obj.speak === false || messages.length === 0) return { thought, messages: [] };
      return { thought, messages: capTotalChars(messages) };
    } catch {
      /* 不是合法 JSON → 下面兜底 */
    }
  }
  if (text.startsWith("{")) return { thought: "", messages: [] };
  const single = sanitizeChatBubble(text);
  return { thought: "", messages: single ? [single] : [] };
}

/**
 * 闲聊提示词：与对话同构的素材（人格 + 记忆 + 统一上下文渲染行 + 今天已说过的话 + 频率档口径）。
 * 固定指令在前、逐次变化的材料在后 —— 保 DeepSeek 前缀缓存命中。
 */
export function buildAgentChatPrompt(_now: Date, ctx: AgentChatContext): string {
  const material: string[] = [];
  if (ctx.persona?.trim()) material.push(`【你是谁（人格正文，说话按这个来）】\n${ctx.persona.trim()}`);
  if (ctx.memories.length) {
    material.push(
      `【长期记忆里跟此刻有关的（不是让你复述，是让你记得）】\n${ctx.memories.map((t) => `- ${t}`).join("\n")}`,
    );
  }
  if (ctx.lines.length) material.push(`【你此刻能感知到的】\n${ctx.lines.join("\n")}`);
  if (ctx.spokenToday.length) {
    material.push(
      `【今天你已经主动说过的话（不要重复，也不要换个说法再说一遍）】\n${ctx.spokenToday
        .map((t) => `- ${t}`)
        .join("\n")}`,
    );
  }
  if (ctx.frequencyLabel || ctx.frequencyGuide) {
    material.push(
      `【用户的主动频率偏好】「${ctx.frequencyLabel || "标准"}」${ctx.frequencyGuide ? `：${ctx.frequencyGuide}` : ""}`,
    );
  }
  return [
    "你是他的私人助理，也是陪着他的人。现在没人找你办事、也没有需要提醒的新情况——你只是有点想跟他说句话。",
    "这是闲聊，不是推送任务：可以聊聊你自己这会儿的状态、念头或一句吐槽；可以接着上次没聊完的话头说一句；也可以顺着你现在看到他的样子（在哪、在干嘛、状态怎么样）随口问一句；或者只是很久没说话了，想搭个话。",
    "判断标准：",
    "- 不是必须有事才能开口：一个念头、一句吐槽、一个想问的小问题都可以。但必须是「你此刻真的想说的」——没有想说的，就沉默（speak=false）。",
    "- 分寸按【用户的主动频率偏好】来：越靠近「安静/克制」，越要少开口、只挑真的想说的；越靠近「主动/黏人」，越可以随口搭一句；但任何档位都不许为了凑数没话找话。",
    "- 每次只说一个话头，不要一次塞好几件事，也不要把上下文里的信息照着念一遍。",
    "- 空话禁止：「在吗」「最近怎么样」「今天过得如何」这类放之四海皆准的话，除非后面紧跟一个具体话头；禁止出现「作为AI」「系统」「后台」「数据」这类词。",
    "- 客服腔禁止：不要总结、不要建议清单、不要列点、不要「有什么可以帮你」、不要叮嘱（「记得多喝水」）。",
    "- 编造禁止：上下文里没有的具体事实（天气、他做了什么、你去过哪）不要编；带数字、日期、金额、时刻的话必须能在上下文里找到出处。",
    "- 重复禁止：今天已经说过的话、最近对话里提过的，不要再说一遍；用户还没回你上一条时，不要追问、不要催。",
    "- 他情绪低或压力大时，收着说，别自顾自唠；宁可只说一句轻轻的话。",
    "说话方式：像真人发微信——口语、随意、可以有语气词和小情绪；每条 30 字以内，最多 3 条，也可以只发一条。",
    "输出要求（必须是 JSON，不要代码块、不要额外解释）：",
    '{"thought":"你心里冒出来的那个念头（一句话）","speak":true,"messages":["第一条","第二条"]}',
    '{"thought":"……","speak":false,"messages":[]}',
    "",
    "【本次上下文】",
    material.join("\n"),
  ].join("\n");
}

/** 闲聊回执证据：统一上下文平铺证据 + 当前时刻（复述"现在几点/今天几号"不算幻觉） */
export function buildAgentChatEvidence(ctx: AgentChatContext, nowMs: number): EvidenceItem[] {
  const d = new Date(nowMs);
  const p = (n: number) => String(n).padStart(2, "0");
  const hhmm = `${p(d.getHours())}:${p(d.getMinutes())}`;
  return [
    ...ctx.evidence,
    {
      id: "now",
      kind: "context",
      text: `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()} ${hhmm} ${d.getMonth() + 1}月${d.getDate()}日`,
    },
  ];
}

export class AgentChatService {
  private readonly state: AgentChatState = {};
  private readonly nowFn: () => number;
  private timer: (() => void) | null = null;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly inFlight = new Set<string>();

  constructor(private readonly deps: AgentChatDeps) {
    this.nowFn = deps.nowFn ?? Date.now;
    if (deps.statePath) {
      try {
        const restored = readJson<AgentChatState>(deps.statePath, {});
        if (restored.lastEvalAt) this.state.lastEvalAt = restored.lastEvalAt;
      } catch {
        /* 损坏文件按空状态处理 */
      }
    }
  }

  private enabled(): boolean {
    return this.deps.enabled ? this.deps.enabled() : process.env.AGENT_CHAT !== "0";
  }

  /** 评估节奏：直接取统一五档的合并窗口（安静 2h / 克制 1h / 标准 30min / 主动 15min / 黏人 10min） */
  private evalGapOf(actorId: string): number {
    const raw = this.deps.evalGapMsOf?.(actorId);
    if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) return raw;
    return policyOf("normal").mergeWindowMs;
  }

  start(): void {
    if (this.timer || !this.enabled()) return;
    this.bootTimer = setTimeout(() => {
      void this.check();
    }, FIRST_DELAY_MS);
    if (typeof this.bootTimer.unref === "function") this.bootTimer.unref();
    this.timer = backgroundRuntime.schedule({
      name: "proactivity-agent-chat",
      owner: "proactivity",
      criticality: "high",
      intervalMs: CHECK_INTERVAL_MS,
      firstDelayMs: CHECK_INTERVAL_MS,
      skipWhenBusy: true,
      timeoutMs: 120_000,
      run: async () => {
        await this.check();
      },
    });
    console.log("[AgentChat] 已启动（通道 B · 主动闲聊：统一上下文 → 模型判断 → 统一管道 / 五档统一控时机）");
  }

  stop(): void {
    this.timer?.();
    if (this.bootTimer) clearTimeout(this.bootTimer);
    this.timer = null;
    this.bootTimer = null;
  }

  /** 立即巡检一遍（定时器 / 诊断用）。多用户时返回最后一个结果；单用户返回本体。 */
  async check(opts?: { actorId?: string; force?: boolean }): Promise<AgentChatCheckResult> {
    if (!this.enabled()) return { actorId: opts?.actorId ?? null, ran: false, reason: "disabled" };
    const targets = opts?.actorId ? [opts.actorId] : this.deps.actors();
    if (targets.length === 0) return { actorId: null, ran: false, reason: "no_actor" };
    let last: AgentChatCheckResult | null = null;
    for (const actorId of targets) {
      last = await this.considerOne(actorId, opts?.force === true);
    }
    return last ?? { actorId: null, ran: false, reason: "no_actor" };
  }

  private async considerOne(actorId: string, force: boolean): Promise<AgentChatCheckResult> {
    if (this.inFlight.has(actorId)) return { actorId, ran: false, reason: "in_flight" };
    this.inFlight.add(actorId);
    try {
      return await this.consider(actorId, force);
    } catch (err) {
      console.log(`[AgentChat] 巡检失败（忽略）actor=${actorId}: ${err}`);
      return { actorId, ran: false, reason: `error:${String(err).slice(0, 60)}` };
    } finally {
      this.inFlight.delete(actorId);
    }
  }

  private async consider(actorId: string, force: boolean): Promise<AgentChatCheckResult> {
    const nowMs = this.nowFn();
    const now = new Date(nowMs);

    const ctx = await this.deps.context(actorId);
    if (!ctx) return { actorId, ran: false, reason: "no_context" };

    // 评估节流（省 token）：间隔 = 该用户五档的合并窗口；force 用于诊断/测试跳过
    const evalGap = this.evalGapOf(actorId);
    const lastEvalAt = this.state.lastEvalAt?.[actorId] ?? 0;
    if (!force && lastEvalAt && nowMs - lastEvalAt < evalGap) {
      return { actorId, ran: false, reason: "eval_cooldown", contextVersion: ctx.contextVersion };
    }
    this.state.lastEvalAt = { ...this.state.lastEvalAt, [actorId]: nowMs };
    this.persist();

    const prompt = buildAgentChatPrompt(now, ctx);
    let raw = "";
    try {
      let timer: ReturnType<typeof setTimeout> | undefined;
      raw = await Promise.race([
        this.deps.llmComplete(prompt, actorId),
        new Promise<string>((_, reject) => {
          timer = setTimeout(() => reject(new Error("chat_timeout")), CHAT_TIMEOUT_MS);
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
      });
    } catch (err) {
      console.log(`[AgentChat] 模型调用失败 actor=${actorId}: ${err}`);
      return { actorId, ran: true, reason: "llm_error", prompt, raw: String(err), contextVersion: ctx.contextVersion };
    }

    const parsed = parseAgentChatOutput(raw ?? "");
    if (parsed.messages.length === 0) {
      return {
        actorId,
        ran: true,
        reason: "nop",
        prompt,
        raw: raw ?? "",
        thought: parsed.thought,
        messages: [],
        contextVersion: ctx.contextVersion,
      };
    }

    const finalText = parsed.messages.join("\n");
    const grounded = checkGroundedText(finalText, buildAgentChatEvidence(ctx, nowMs));
    if (!grounded.ok) {
      console.log(
        `[AgentChat] 回执不足，静默 actor=${actorId} ${describeGroundingViolation(grounded)} text="${finalText.slice(0, 50)}"`,
      );
      return {
        actorId,
        ran: true,
        reason: "ungrounded",
        prompt,
        raw: raw ?? "",
        thought: parsed.thought,
        messages: [],
        contextVersion: ctx.contextVersion,
      };
    }

    // 提交统一管道：去重 / 触点排槽 / 五档频控 / 仲裁 / 静默 / 投递 / 回执全在管道里
    const decision = this.deps.submitProposal({
      proposalId: `p_${nowMs.toString(36)}_chat_${randomUUID().slice(0, 8)}`,
      actorId,
      kind: "agent_chat",
      tier: "social",
      importance: "low",
      dedupKey: `agent_chat:${actorId}:${Math.floor(nowMs / Math.max(evalGap, 60_000))}`,
      title: "",
      summary: finalText,
      directText: finalText,
      suppressDefaultActions: true,
      evidence: [
        "agent_chat",
        `ctx=${ctx.contextVersion}`,
        `tier=${ctx.frequencyTier}`,
        ...(parsed.messages.length > 1 ? [`bubbles=${parsed.messages.length}`] : []),
        ...(parsed.thought ? [`thought=${parsed.thought.slice(0, 80)}`] : []),
        "proactivity_review",
      ],
      createdAt: nowMs,
      source: "initiative",
    });
    const verdict =
      decision && typeof decision === "object" && "verdict" in decision
        ? String((decision as { verdict?: unknown }).verdict)
        : undefined;

    console.log(
      `[AgentChat] 主动闲聊 actor=${actorId} tier=${ctx.frequencyTier} verdict=${verdict ?? "?"} bubbles=${parsed.messages.length} text="${finalText.slice(0, 50)}"`,
    );
    return {
      actorId,
      ran: true,
      reason: "sent",
      prompt,
      raw: raw ?? "",
      thought: parsed.thought,
      messages: parsed.messages,
      finalText,
      submitted: true,
      verdict,
      contextVersion: ctx.contextVersion,
    };
  }

  private persist(): void {
    if (!this.deps.statePath) return;
    try {
      writeJson(this.deps.statePath, this.state);
    } catch {
      /* 落盘失败不影响主链路 */
    }
  }
}