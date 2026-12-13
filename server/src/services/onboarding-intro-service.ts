// 手机端对话式首启引导：唯一编排点。
//
// 链路（2026-11-09 定稿）：
//   session.init(mobile) → 一次性闸门 → 确定性开场白两泡（不走 LLM）
//     第一泡：嗨 + 注册时登记的用户名称 + 管家定位（笑脸收尾）
//     第二泡：直接问「你之后想叫我什么呢」，取名卡随第二泡挂载下发
//   用户回名字 → 确定性走 agent.update_identity 统一改名管道（账号+KV+prefs）
//     → 广播 identity_renamed（两端共享）→ 标记 done，此后永不再触发。
//
// 用户称呼在注册时落账号 userAlias（注册表单填的是「Agent 怎么称呼你」，
// 不是 Agent 的名字），开场白时顺带写 structured_facts「称呼」供 prompt 同源；
// 不再在对话里问称呼。Agent 的名字由第二泡的取名一问决定。
//
// 「确保落库」不靠 LLM 自觉调工具：agent.update_identity 默认不在常驻工具集、
// 且 prompt 禁写工具名/场景映射，所以答案由服务端确定性拦截写入。
import { getMemoryComponents } from "../agentic-memory/index.js";
import { applyAgentIdentityRename } from "../tools/agent-identity-tools.js";
import { getUserPreferences } from "../routes/http/user-preferences.js";
import { ServerEventType } from "../protocol.js";
import { publishAssistantTurn } from "../agent/assistant-turn-publisher.js";
import { readdirSync } from "node:fs";
import { resolveDataPath } from "../config/data-dir.js";
import { getShortTermMemoryConfig } from "./short-term-memory-config.js";
import { walActorDirOf } from "./turn-wal-service.js";
import type { AgentAccountService } from "./agent-account-service.js";
import type { AgentMemorySyncService } from "./agent-memory-sync-service.js";
import type { WsConnectionRegistry } from "./ws-connection-registry.js";
import {
  AGENT_NAME_KV_KEY,
  AGENT_NAME_SUGGESTIONS,
  parseAgentIdentityKv,
} from "./agent-identity.js";
import {
  buildIntroBubbles,
  explicitAgentName,
  explicitUserAlias,
  extractAgentName,
  extractUserAlias,
  onboardingTurnHint,
  readOnboardingState,
  readOnboardingStage,
  seedOnboardingStage,
  userAliasOf,
  writeOnboardingStage,
  writeOnboardingState,
} from "./onboarding-state.js";

export type OnboardingIntroDeps = {
  accounts: AgentAccountService;
  memorySync: AgentMemorySyncService;
  wsRegistry: WsConnectionRegistry | null;
  now: () => number;
  /** 两泡间隔（毫秒）；测试可置 0 同步推送。默认 700ms。 */
  secondBubbleDelayMs?: number;
  /**
   * 这个账号是否已经聊过天（2026-12-13）。
   * 用来区分「第一次见面」和「缺个名字的老账号」：只有第一次见面才发完整开场白；
   * 已经有对话历史时，缺失的只是名字，就只轻推一句取名，不把整套 onboarding 再演一遍。
   * 未注入时看 turn WAL 是否已有该账号的落盘轮次。
   */
  hasPriorConversation?: (actorId: string) => boolean | Promise<boolean>;
};

/** 两泡之间的间隔：像真人连发两条消息，不并成一坨。 */
const SECOND_BUBBLE_DELAY_MS = 700;

/** 取名卡抬头（候选名取自 AGENT_NAME_SUGGESTIONS；与第二泡正文同一句式）。 */
const AGENT_NAME_CARD_TITLE = "你想叫我什么呢，之后你也可以修改。";

export class OnboardingIntroService {
  constructor(private readonly deps: OnboardingIntroDeps) {}

  /**
   * 会话建立时调用：只对「手机端 + 没取过名」的账号开跑。
   *
   * 2026-12-13 修复（开场白被占位吞掉）：状态改为「送达才算发出」——
   *   · 阶段占位先落 awaiting_agent_name（多端只发一次）；
   *   · 开场白真正推送到移动端后才写 introSentAt；
   *   · 上次没送达（连接早于注册/设备类未就绪）→ 本次连接补发。
   * 此前只要 KV 里有阶段就直接 return，一次推送失败就永远不再问名字。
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
    // 已经取过名（桌面首启向导 / 老账号）：只标记完成，绝不在手机端重复打扰。
    // 注意不能拿「有没有用户称呼」当判据——手机注册本身就登记了称呼，
    // 那样会把所有新账号的取名一问直接吞掉。
    if (this.hasAgentName(actorId)) {
      await writeOnboardingStage(memorySync, actorId, "done", now);
      return;
    }
    // 取名一问已经送达过：不重复发（之后由每轮 hint 轻推）。
    if (state?.stage === "awaiting_agent_name" && state.introSentAt) return;

    // 2026-12-13：不再用「整套 onboarding」兜底缺名字的账号。
    // 只有真正第一次见面（还没聊过）才发完整开场白；已经有对话历史的账号，
    // 缺的只是名字，就只推一句取名 + 取名卡，避免把旧对话硬生生重启成首启。
    const firstMeeting = !(await this.hasPriorConversation(actorId));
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
      await writeOnboardingStage(memorySync, actorId, "awaiting_agent_name", now);
    }
    // 注册时登记的用户称呼 → structured_facts「称呼」（prompt 同源）。
    const userName = this.userNameOf(actorId);
    if (userName) {
      try {
        getMemoryComponents().factStore?.applyFact(
          {
            actorId,
            entity: "user",
            field: "称呼",
            value: userName,
            confidence: 1.0,
          },
          "OnboardingIntroService",
        );
      } catch {
        /* 事实库未装配不阻塞开场白 */
      }
    }
    const [greeting, askName] = buildIntroBubbles(userName);
    // 第一次见面：先问候再问名（两泡 + 卡）。老账号缺名字：只问名（一泡 + 卡）。
    if (firstMeeting) {
      this.pushBubble(actorId, greeting);
    }
    const secondMessageId = `onboarding-intro-${now()}`;
    const sendSecond = () => {
      const second = this.pushBubble(
        actorId,
        askName,
        secondMessageId,
        firstMeeting ? "first_meeting_intro" : "onboarding_name_prompt",
      );
      // 取名卡挂在第二泡下方：先泡后卡，WS 同连接保序，客户端按 messageId 挂载。
      if (second.delivered) this.pushNameCard(actorId, second.messageId);
      // 只有「取名一问」真的送达才记 introSentAt；否则下次连接重发。
      if (second.delivered) void this.markIntroSent(actorId);
    };
    const delay = this.deps.secondBubbleDelayMs ?? SECOND_BUBBLE_DELAY_MS;
    if (delay <= 0) {
      sendSecond();
    } else {
      const timer = setTimeout(sendSecond, delay);
      timer.unref?.();
    }
  }

  /** 该账号是否已经聊过天：优先用注入实现，默认看 turn WAL 账号目录是否已有轮次。 */
  private async hasPriorConversation(actorId: string): Promise<boolean> {
    if (this.deps.hasPriorConversation) {
      return Boolean(await this.deps.hasPriorConversation(actorId));
    }
    try {
      const dir = walActorDirOf(resolveDataPath(getShortTermMemoryConfig().walDir), actorId);
      return readdirSync(dir).some((f) => f.endsWith(".jsonl"));
    } catch {
      return false;
    }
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
      });
    } catch (err) {
      console.log(`[OnboardingIntro] introSentAt 落库失败（下次连接会重发）: ${err}`);
    }
  }

  /**
   * 用户消息入站时调用（在 prompt 装配之前）：按当前阶段确定性抽取答案并落库。
   * 抽不到答案就保持阶段不变，由 onboardingTurnHint 让模型自然地再问一句。
   */
  async onUserText(actorId: string, text: string): Promise<void> {
    const { memorySync, now } = this.deps;
    const stage = readOnboardingStage(memorySync, actorId);
    if (!stage || stage === "done") return;

    if (stage === "awaiting_alias") {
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
      await writeOnboardingStage(memorySync, actorId, "awaiting_agent_name", now);
      return;
    }

    const name = extractAgentName(text);
    if (!name) {
      // 新流程用户称呼注册时已登记；这里只认「叫我X」这类明确自我称呼句式，
      // 落 structured_facts 但不推进阶段（仍在等用户给 agent 取名）。
      const alias = explicitUserAlias(text);
      if (!alias) return;
      try {
        getMemoryComponents().factStore?.applyFact(
          {
            actorId,
            entity: "user",
            field: "称呼",
            value: alias,
            confidence: 1.0,
          },
          "OnboardingIntroService",
        );
      } catch {
        /* 事实库未装配不阻塞 */
      }
      return;
    }
    if (!(await this.rename(actorId, name))) return;
    await writeOnboardingStage(memorySync, actorId, "done", now);
  }

  /** 主对话每轮的引导意图（只给状态与意图，措辞归人格 prompt）。 */
  hintForTurn(actorId: string): string | undefined {
    return onboardingTurnHint(this.deps.memorySync, actorId);
  }

  /**
   * 取名卡（2026-11-08）：在「等用户给 agent 取名」阶段给出三个候选名。
   * 开场白阶段卡随第二泡直接下发（见 maybeStart）；这里供主对话轮在用户
   * 尚未取名时补挂到回复气泡下方（含开场白帧丢失的重连场景）。
   */
  nameChoiceCardFor(
    actorId: string,
  ): { title: string; choices: string[] } | null {
    if (readOnboardingStage(this.deps.memorySync, actorId) !== "awaiting_agent_name") {
      return null;
    }
    return {
      title: AGENT_NAME_CARD_TITLE,
      choices: AGENT_NAME_SUGGESTIONS.slice(0, 3).map((s) => s.displayName),
    };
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

  /** 注册时登记的用户称呼：账号 userAlias 优先，退 structured_facts「称呼」。 */
  private userNameOf(actorId: string): string | undefined {
    try {
      const account = this.deps.accounts.getByActorId(actorId);
      const alias = account?.userAlias?.trim();
      if (alias) return alias;
    } catch {
      /* 账号读不到继续看事实库 */
    }
    return userAliasOf(actorId);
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

  /** 定向手机推一条普通文本气泡；messageId 供客户端落历史并挂取名卡。
   *  delivered=false 表示这台设备当前没收到（未连接/非手机端），调用方
   *  据此决定是否记「开场白已送达」。 */
  private pushBubble(
    actorId: string,
    text: string,
    messageId?: string,
    kind: "first_meeting_intro" | "onboarding_name_prompt" = "first_meeting_intro",
  ): { messageId: string; delivered: boolean } {
    // 与对话回复同一个出口（2026-11-25）：done 帧；deliveryId 留空 = 不参与 outcome。
    const traceId = messageId?.startsWith("assistant-")
      ? messageId.slice("assistant-".length)
      : `onboarding-${Date.now()}`;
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

  /** 取名卡事件（onboarding.name_choices）：客户端按 messageId 挂到对应气泡下。 */
  private pushNameCard(actorId: string, messageId: string): void {
    const payload = {
      messageId,
      title: AGENT_NAME_CARD_TITLE,
      choices: AGENT_NAME_SUGGESTIONS.slice(0, 3).map((s) => s.displayName),
    };
    try {
      this.deps.wsRegistry?.trySendToDeviceClasses(
        actorId,
        JSON.stringify({ type: ServerEventType.OnboardingNameChoices, payload }),
        ["mobile"],
      );
    } catch (err) {
      console.log(`[OnboardingIntro] 取名卡推送失败: ${err}`);
    }
  }
}
