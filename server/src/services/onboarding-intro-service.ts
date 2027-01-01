// 手机端对话式首启引导：唯一编排点。
//
// 链路（2026-12-24 定稿）：
//   session.init(mobile) → 一次性闸门 → 确定性开场白一条（不走 LLM）
//     正文：嗨，我是你的私人管家，以后生活里的大小事都可以交给我 😊
//           （空一行）
//           1. 要不要给我起个新名字？
//           2. 我该怎么称呼你？
//           3. 你希望我是什么样的性格？
//           （空一行）
//           先从哪句说起都行；或者直接告诉我，今天想让我帮你做点什么？
//   不再下发取名卡（候选名卡已删除），注册页的名称输入也已删除：
//   用户称呼与 agent 命名统一在第一次建立会话的这条开场白里询问。
//   三个答案都由服务端确定性接线落库（不靠 LLM 自觉调工具）：
//     · 名字 → applyAgentIdentityRename 统一改名管道（账号+KV+prefs+广播）
//     · 称呼 → structured_facts「称呼」字段（画像 / prompt / 人设同源）
//     · 性格 → 用户画像「沟通偏好」事实（性格偏好由画像承载，不进人设文档）
//   三问各自记进度，全部答到（或明确跳过/拒绝）才置 done；中途只补问没答到的。
import { getMemoryComponents } from "../agentic-memory/index.js";
import { applyAgentIdentityRename } from "../tools/agent-identity-tools.js";
import { getUserPreferences } from "../routes/http/user-preferences.js";
import { publishAssistantTurn } from "../agent/assistant-turn-publisher.js";
import type { AgentAccountService } from "./agent-account-service.js";
import type { AgentMemorySyncService } from "./agent-memory-sync-service.js";
import type { WsConnectionRegistry } from "./ws-connection-registry.js";
import {
  AGENT_NAME_KV_KEY,
  parseAgentIdentityKv,
} from "./agent-identity.js";
import {
  buildIntroText,
  explicitAgentName,
  explicitUserAlias,
  extractAgentName,
  extractNumberedOnboardingReplies,
  extractPersonality,
  extractUserAlias,
  isOnboardingSkip,
  onboardingTurnHint,
  readOnboardingState,
  seedOnboardingStage,
  writeOnboardingStage,
  writeOnboardingState,
} from "./onboarding-state.js";

export type OnboardingIntroDeps = {
  accounts: AgentAccountService;
  memorySync: AgentMemorySyncService;
  wsRegistry: WsConnectionRegistry | null;
  now: () => number;
  /** 该账号是否已绑定可用的模型 API Key（BYOK）。未绑定：照常发开场白，但用户发话时不抽任何名字/称呼。 */
  hasModelBinding?: (actorId: string) => boolean;
};

/** 用户明确拒绝起新名字（「先不用」「就这样」等）：放行阶段，不再追问。 */
const DECLINE_NAMING_RE =
  /^(?:不用|不要|不必|不改|先不用|暂时不|暂时不用|算了|就这样|不用改|不需要|先这样)/u;

export class OnboardingIntroService {
  constructor(private readonly deps: OnboardingIntroDeps) {}

  /**
   * 会话建立时调用：只对「手机端 + 没取过名」的账号开跑。
   *
   * 2026-12-13 修复（开场白被占位吞掉）：状态改为「送达才算发出」——
   *   · 阶段占位先落 awaiting_agent_name（多端只发一次）；
   *   · 开场白真正推送到移动端后才写 introSentAt；
   *   · 上次没送达（连接早于注册/设备类未就绪）→ 本次连接补发。
   */
  async maybeStart(
    actorId: string,
    deviceClass: string | undefined,
  ): Promise<void> {
    if (deviceClass !== "mobile") return;
    if (!actorId) return;
    const { memorySync, now } = this.deps;
    const state = readOnboardingState(memorySync, actorId);
    if (state?.stage === "done") {
      // 正常完成：不打扰。只有「已完成但没有名字」这种损坏状态才继续往下走，
      // 用一次轻提示补名字，而不是把整套 onboarding 重新演一遍。
      if (this.hasAgentName(actorId)) return;
    }
    // 名字已由本次引导收下（nameDone）：还在收称呼/性格，开场白不重发、也不标完成。
    if (state?.stage === "awaiting_agent_name" && state.nameDone === true) {
      if (state.introSentAt) return;
    } else if (this.hasAgentName(actorId)) {
      // 已经取过名（桌面首启向导 / 老账号 / 外部改名）：只标记完成，绝不在手机端重复打扰。
      // 注意不能拿「有没有用户称呼」当判据——那样会把所有新账号的开场白吞掉。
      await writeOnboardingStage(memorySync, actorId, "done", now);
      return;
    }
    // 开场白已经送达过：不重复发（之后由每轮 hint 轻推没答到的）。
    if (state?.stage === "awaiting_agent_name" && state.introSentAt) return;

    if (!state) {
      // 没状态 → 原子占位（多端同时登录也只有一个连接真正发首条）；
      const started = await seedOnboardingStage(
        memorySync,
        actorId,
        "awaiting_agent_name",
        now,
      );
      if (!started) return;
    } else if (state.stage === "done") {
      // done 但名字缺失：校正回等取名，只补一句提示
      await writeOnboardingState(memorySync, actorId, {
        stage: "awaiting_agent_name",
        at: new Date(now()).toISOString(),
        ...(state.introSentAt ? { introSentAt: state.introSentAt } : {}),
        nameDone: false,
        aliasDone: state.aliasDone,
        personaDone: state.personaDone,
      });
    }
    const messageId = `onboarding-intro-${now()}`;
    const sent = this.pushBubble(
      actorId,
      buildIntroText(),
      messageId,
      "first_meeting_intro",
    );
    // 只有开场白真的送达才记 introSentAt；否则下次连接重发。
    if (sent.delivered) void this.markIntroSent(actorId);
  }

  /** 开场白送达后落一个标记（只写一次；阶段保持 awaiting_agent_name）。 */
  private async markIntroSent(actorId: string): Promise<void> {
    const { memorySync, now } = this.deps;
    try {
      const state = readOnboardingState(memorySync, actorId);
      if (!state || state.stage === "done" || state.introSentAt) return;
      await writeOnboardingState(memorySync, actorId, {
        stage: state.stage,
        at: state.at,
        introSentAt: new Date(now()).toISOString(),
        nameDone: state.nameDone,
        aliasDone: state.aliasDone,
        personaDone: state.personaDone,
      });
    } catch (err) {
      console.log(`[OnboardingIntro] introSentAt 落库失败（下次连接会重发）: ${err}`);
    }
  }

  /** 账号是否已绑定可用的模型 API Key；未注入（测试/旧装配）按已绑定处理。 */
  private hasModelBinding(actorId: string): boolean {
    const check = this.deps.hasModelBinding;
    if (!check) return true;
    try {
      return check(actorId);
    } catch {
      return true;
    }
  }

  /**
   * 用户消息入站时调用（在 prompt 装配之前）：按当前阶段确定性抽取答案并落库。
   * 抽不到答案就保持阶段不变，由 onboardingTurnHint 让模型自然地再问一句。
   *
   * 未绑定模型 API Key：照常收开场白，但用户发话时一句都不抽（「嗯嗯」「好的」
   * 这类应答词不是名字也不是称呼）；这一轮的回复由主链路吃「模型服务还没配置好，
   * 请到设置→模型绑定 API Key」的绑定引导文案（2026-12-28 定）。
   */
  async onUserText(actorId: string, text: string, deviceClass?: string): Promise<void> {
    const { memorySync, now } = this.deps;
    if (!this.hasModelBinding(actorId)) return;
    const state = readOnboardingState(memorySync, actorId);
    if (!state) {
      // 绑定模型后的第一条消息（此前开场白还没送达成功）：补发开场白，这条不抽。
      if (deviceClass === "mobile") await this.maybeStart(actorId, "mobile");
      return;
    }
    if (state.stage === "done") return;

    if (state.stage === "awaiting_alias") {
      // legacy：改版（2026-11-09）前已开跑的账号仍按旧两步流程走完。
      const alias = extractUserAlias(text);
      if (!alias) return;
      const factStore = getMemoryComponents().factStore;
      if (!factStore) return; // 事实库未装配：保持阶段，下一轮再试
      factStore.applyFact(
        {
          actorId,
          entity: "user",
          field: "称呼",
          value: alias,
          confidence: 1.0,
        },
        "OnboardingIntroService",
      );
      // 用户一句话把称呼和名字都给了：两步并一步，别再追问。
      const both = explicitAgentName(text);
      if (both && (await this.rename(actorId, both))) {
        await writeOnboardingStage(memorySync, actorId, "done", now);
        return;
      }
      await writeOnboardingState(memorySync, actorId, {
        stage: "awaiting_agent_name",
        at: new Date(now()).toISOString(),
        ...(state.introSentAt ? { introSentAt: state.introSentAt } : {}),
        nameDone: false,
        aliasDone: true,
        personaDone: false,
      });
      return;
    }

    // ── 单条开场白阶段：三问分别收，各自记进度 ──
    let nameDone = state.nameDone === true;
    let aliasDone = state.aliasDone === true;
    let personaDone = state.personaDone === true;
    let changed = false;

    const trimmed = text.trim();
    let nameCandidate: string | null = null;
    let aliasCandidate: string | null = null;
    let personalityCandidate: string | null = null;

    const numbered = extractNumberedOnboardingReplies(trimmed);
    if (numbered) {
      // 用户按编号分点回答：每段正文直接归到对应那一问。
      if (numbered[1] !== undefined) {
        if (isOnboardingSkip(numbered[1]) || DECLINE_NAMING_RE.test(numbered[1].trim())) {
          if (!nameDone) {
            nameDone = true;
            changed = true;
          }
        } else {
          nameCandidate =
            explicitAgentName(numbered[1]) ?? extractAgentName(numbered[1], { fromSlot: true });
        }
      }
      if (numbered[2] !== undefined) {
        if (isOnboardingSkip(numbered[2])) {
          if (!aliasDone) {
            aliasDone = true;
            changed = true;
          }
        } else {
          aliasCandidate = extractUserAlias(numbered[2], { fromSlot: true });
        }
      }
      if (numbered[3] !== undefined) {
        if (isOnboardingSkip(numbered[3])) {
          if (!personaDone) {
            personaDone = true;
            changed = true;
          }
        } else {
          personalityCandidate = extractPersonality(numbered[3], { fromSlot: true });
        }
      }
    } else if (isOnboardingSkip(trimmed)) {
      // 「随便 / 都行 / 你定」：剩下的问不再追问，也不瞎写。
      if (!nameDone) {
        nameDone = true;
        changed = true;
      }
      if (!aliasDone) {
        aliasDone = true;
        changed = true;
      }
      if (!personaDone) {
        personaDone = true;
        changed = true;
      }
    } else {
      const explicitAlias = explicitUserAlias(trimmed);
      const personality = extractPersonality(trimmed);
      const explicitName = explicitAgentName(trimmed);
      if (explicitAlias && !aliasDone) aliasCandidate = explicitAlias;
      if (personality && !personaDone) personalityCandidate = personality;

      if (!nameDone) {
        if (explicitName) {
          nameCandidate = explicitName;
        } else if (DECLINE_NAMING_RE.test(trimmed)) {
          nameDone = true;
          changed = true;
          // 整句婉拒（「先不用了，就这样吧」）：没顺带答的其余两问也不再追问。
          if (!explicitAlias && !personality) {
            if (!aliasDone) {
              aliasDone = true;
              changed = true;
            }
            if (!personaDone) {
              personaDone = true;
              changed = true;
            }
          }
        }
        // 2026-12-28 起：普通消息不再做短句兜底（一句「嗯嗯」曾被当成 Agent 名）。
        // 只认显式句式（「叫你X」「叫我X」）与编号分点答复；其余交给模型自然确认。
      }
      // 称呼同理：不再把裸短句兜底成称呼（名字未定时收名字，名字已定后短句也不收）。
    }

    // 称呼 → 结构化事实库「称呼」（与画像/人设/prompt 同源）
    if (aliasCandidate && !aliasDone) {
      if (this.recordUserAlias(actorId, aliasCandidate)) {
        aliasDone = true;
        changed = true;
      }
    }
    // 性格 → 用户画像「沟通偏好」事实（人设文档不再承载记忆/偏好）
    if (personalityCandidate && !personaDone) {
      if (this.recordPersonality(actorId, personalityCandidate)) {
        personaDone = true;
        changed = true;
      }
    }
    // 名字 → 统一改名管道（KV → 账号 → prefs → 广播）
    if (nameCandidate && !nameDone) {
      if (await this.rename(actorId, nameCandidate)) {
        nameDone = true;
        changed = true;
      }
    }

    if (!changed) return;
    const allDone = nameDone && aliasDone && personaDone;
    await writeOnboardingState(memorySync, actorId, {
      stage: allDone ? "done" : "awaiting_agent_name",
      at: new Date(now()).toISOString(),
      ...(state.introSentAt ? { introSentAt: state.introSentAt } : {}),
      nameDone,
      aliasDone,
      personaDone,
    });
  }

  /** 主对话每轮的引导意图（只给状态与意图，措辞归人格 prompt）。 */
  hintForTurn(actorId: string): string | undefined {
    return onboardingTurnHint(this.deps.memorySync, actorId, this.deps.now);
  }

  private recordUserAlias(actorId: string, alias: string): boolean {
    try {
      const applied = getMemoryComponents().factStore?.applyFact(
        {
          actorId,
          entity: "user",
          field: "称呼",
          value: alias,
          confidence: 1.0,
        },
        "OnboardingIntroService",
      );
      return Boolean(applied);
    } catch {
      return false; // 事实库未装配不阻塞，保持未答由 hint 补问
    }
  }

  /** 写进用户画像「沟通偏好」（性格偏好是用户偏好，归画像不归人设）。 */
  private recordPersonality(actorId: string, value: string): boolean {
    try {
      const applied = getMemoryComponents().factStore?.applyFact(
        {
          actorId,
          entity: "user",
          field: "沟通偏好",
          value: `性格偏好：${value}`,
          confidence: 1.0,
        },
        "OnboardingIntroService",
      );
      return Boolean(applied);
    } catch (err) {
      console.log(`[OnboardingIntro] 性格偏好写入画像失败（保持未答）: ${err}`);
      return false;
    }
  }

  /** 走统一改名管道：KV → 账号 → prefs → 叙事线 → WS 广播，一处不落就整体失败。 */
  private async rename(actorId: string, name: string): Promise<boolean> {
    try {
      await applyAgentIdentityRename(
        {
          accounts: this.deps.accounts,
          memorySync: this.deps.memorySync,
          wsRegistry: this.deps.wsRegistry,
        },
        actorId,
        {
          displayName: name,
          origin: "user",
          reason: "用户第一次见面时给我取的名字",
        },
      );
      return true;
    } catch (err) {
      console.log(`[OnboardingIntro] 改名落库失败（保持引导阶段）: ${err}`);
      return false;
    }
  }

  /** 账号级：KV 名字档案（权威）或 prefs 显示名（老数据）任一有值即视为已取名。 */
  private hasAgentName(actorId: string): boolean {
    try {
      const raw = this.deps.memorySync.getSnapshot(actorId, [AGENT_NAME_KV_KEY])
        .entries[AGENT_NAME_KV_KEY];
      if (parseAgentIdentityKv(raw)?.displayName?.trim()) return true;
    } catch {
      /* KV 读取失败继续看 prefs */
    }
    try {
      return Boolean(getUserPreferences(actorId).agentProfile?.displayName?.trim());
    } catch {
      return false;
    }
  }

  /** 定向手机推一条普通文本气泡；messageId 供客户端落历史。
   *  delivered=false 表示这台设备当前没收到（未连接/非手机端），调用方
   *  据此决定是否记「开场白已送达」。 */
  private pushBubble(
    actorId: string,
    text: string,
    messageId?: string,
    kind: "first_meeting_intro" | "onboarding_name_prompt" = "first_meeting_intro",
  ): { messageId: string; delivered: boolean } {
    // 与对话回复同一个出口（2026-11-25）：done 帧；deliveryId 留空 = 不参与 outcome。
    // traceId 直接用固定前缀 onboarding-intro-…，出站 messageId 为
    // assistant-onboarding-intro-…，客户端按此前缀给开场白套专用排版。
    const traceId = messageId ?? `onboarding-intro-${Date.now()}`;
    let delivered = false;
    try {
      const { messageId: id } = publishAssistantTurn(
        (json) => {
          const ok = this.deps.wsRegistry?.trySendToDeviceClasses(actorId, json, ["mobile"]) ?? false;
          if (ok) delivered = true;
          return ok;
        },
        {
          sessionId: actorId,
          traceId,
          finalText: text,
          proactive: { deliveryId: "", title: "", kind },
        },
      );
      return { messageId: id, delivered };
    } catch (err) {
      console.log(`[OnboardingIntro] 开场白推送失败: ${err}`);
      return { messageId: `assistant-${traceId}`, delivered: false };
    }
  }
}

