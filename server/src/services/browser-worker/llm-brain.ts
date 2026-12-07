/**
 * Worker 的 LLM 决策脑。
 *
 * 三个刻意选择：
 *  1. **不挂工具**：一步一问一 JSON，比让它自己跑 function calling 循环更可控，
 *     也避免和主 Agent 的工具面互相污染（Worker 只有 10 个动作，没有 registry）。
 *  2. **不背主对话**：ephemeralTurn + maxThreadMessages=2，历史只在 prompt 里带 3 步，
 *     这是浏览器长任务不"跑着跑着忘了目标"的物理原因。
 *  3. **模型可降档**：默认走 MINI 档（config/model-routing），主 Agent 用强模型验收结论。
 */

import { randomUUID } from "node:crypto";

import { buildModelOverrideOpts } from "../../config/model-routing.js";
import { TaskTier } from "../../config/model-routing.js";
import type { ExternalChatProvider } from "../../external-model/types.js";
import { BROWSER_WORKER_SYSTEM_PROMPT, buildWorkerStepPrompt, estimateTokens, parseWorkerDecision } from "./prompt.js";
import type { BrowserWorkerBrain, BrowserWorkerDecisionResult, WorkerObservation, WorkerStep } from "./types.js";

export interface LlmBrowserBrainOptions {
  /** chat provider 解析（按 actorId：BYOK 优先、无绑定回落平台） */
  provider: (actorId?: string) => ExternalChatProvider | null;
  /** 覆盖模型名（缺省按 MINI 档路由）。 */
  modelOverride?: string;
  /** 注入点：测试可替换 provider 调用。 */
  complete?: (input: { system: string; user: string; sessionId: string }) => Promise<string>;
}

/** 解析失败时的重试提示（只提醒格式，不重复业务内容，省 token）。 */
const RETRY_NUDGE = "\n\n上次输出不是合法 JSON。请只输出一个 JSON 对象，不要任何解释或代码围栏。";

export function createLlmBrowserBrain(options: LlmBrowserBrainOptions): BrowserWorkerBrain {
  const { provider } = options;
  const modelOverride = options.modelOverride ?? buildModelOverrideOpts(TaskTier.MINI).modelOverride;

  /** 单步决策调用：注入点优先（测试），否则走该 actor 的 provider */
  async function runComplete(
    chat: ExternalChatProvider | null,
    system: string,
    user: string,
    sessionId: string,
  ): Promise<string> {
    if (options.complete) return options.complete({ system, user, sessionId });
    if (!chat?.isEnabled()) throw new Error("模型服务未启用（该账号的 provider 不可用）");
    let text = "";
    await chat.streamCompletion(
      sessionId,
      { text: user },
      (delta) => {
        text += delta;
      },
      undefined,
      {
        systemPromptOverride: system,
        ephemeralTurn: true,
        maxThreadMessages: 2,
        auditStage: "browser_worker",
        ...(modelOverride ? { modelOverride } : {}),
      },
    );
    return text;
  }

  return {
    async decide(input: {
      actorId?: string;
      goal: string;
      step: number;
      maxSteps: number;
      observation: WorkerObservation | null;
      history: WorkerStep[];
      forbid: string[];
      carryOver?: string;
      siteHint?: string;
      correction?: string;
    }): Promise<BrowserWorkerDecisionResult> {
      const user = buildWorkerStepPrompt(input);
      const brainChat = provider(input.actorId);
      const sessionId = `browser-worker:${randomUUID()}`;
      const usage = { calls: 0, inputTokens: 0, outputTokens: 0 };

      const attempt = async (promptText: string): Promise<{ decision: ReturnType<typeof parseWorkerDecision>; raw: string }> => {
        usage.calls += 1;
        usage.inputTokens += estimateTokens(promptText) + estimateTokens(BROWSER_WORKER_SYSTEM_PROMPT);
        const raw = await runComplete(brainChat, BROWSER_WORKER_SYSTEM_PROMPT, promptText, sessionId);
        usage.outputTokens += estimateTokens(raw);
        return { decision: parseWorkerDecision(raw), raw };
      };

      const first = await attempt(user);
      if (first.decision) return { decision: first.decision, usage };

      // 一次格式重试：浏览器任务的失败成本远高于一次额外调用。
      const second = await attempt(user + RETRY_NUDGE);
      if (second.decision) return { decision: second.decision, usage };

      return {
        decision: {
          action: "fail",
          reason: `决策输出无法解析为动作 JSON（片段：${second.raw.slice(0, 120)}）`,
        },
        usage,
      };
    },
  };
}
