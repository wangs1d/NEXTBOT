// 统一主动性管道（ProactivePipeline）—— docs/proactivity-architecture.md 的 L1→L5 落地。
// 唯一入口 submitProposal：去重 → 仲裁（纯规则零 LLM）→ 投递（在线 WS / 离线 MessageHub）
// → 结果反馈（outcome 回灌自适应冷却）。周期 flush 推进延迟提案并落盘。
// 与 ProactivityHub 分工：本管道承接确定性提案源（日程/提醒/预警等 must 层）；
// legacy 出站路径（ProactiveOutboundMessageService）已收敛为提案源（2026-09-05），
// hub 快路径（对话/问候/兴趣等 social 层）仍走 LifeSignalHub→ProactionCortex 直发
// （分段拟人节奏），投递层已统一到 DeliveryService。
import { backgroundRuntime } from "../services/background-scheduler.js";
import { arbitrate, DELIVERY_RETRY_MS, IN_CONVERSATION_WINDOW_MS, type ArbiterContext } from "./arbiter.js";
import { isEssentialProactive } from "./frequency-policy.js";
import type { ProactiveDeliveryService } from "./delivery-service.js";
import { readJson, writeJson } from "./persist-file.js";
import type { ArbitrationDecision, ProactiveImportance, ProactiveOutcome, ProactiveProposal, ProposalVerdict } from "./pipeline-types.js";
import { normalizeSurface, OutcomeStore } from "./outcome-store.js";
import type { PresenceService } from "./presence-service.js";
import { ProposalStore } from "./proposal-store.js";
import { SilenceLog } from "./silence-log.js";
import { SpokenLedger } from "./spoken-ledger.js";
import { mergeDistinctLines } from "./text-duplicate.js";
import { resolveUserFacingText, isMaterialAsBody } from "./user-facing-text.js";
import type { MessageOutbox } from "./message-outbox.js";
import { TopicStore } from "./topic-store.js";
import { OutboundBroker } from "./outbound-broker.js";
import { CONFIRMATION_TTL_MS, type PendingConfirmation, PendingConfirmationStore } from "./pending-confirmation-store.js";
import { topicKeyOfProposal } from "./topic-dismiss-tracker.js";
import { primarySubjectOf, type DiscoveryLayer, type OpenedBody } from "./discovery-layer.js";
import { registerIntentForProposal } from "./notification-actions.js";
import { explainTiming } from "./explain.js";
import type { TouchpointPlan, TouchpointPlanner } from "./touchpoint-planner.js";
import { emitHook } from "../services/hooks/index.js";
import { getTurnWalService, type TurnWalEntry } from "../services/turn-wal-service.js";

export type ProactivePipelineDeps = {
  /** 数据目录（默认 data/proactivity）：proposals.json / frequency.json / known-actors.json */
  dataPath: string;
  governor: import("./frequency-governor.js").FrequencyGovernor;
  suppression: {
    isSuppressed(actorId: string, kind: string, text?: string): { suppressed: boolean; reason: string };
  };
  presence: PresenceService;
  /**
   * 最近一次"对话"时刻（对话驱动，非设备活跃）：判定「对话进行中」用。
   * 未注入时退回 presence.lastActivityAt（设备活跃驱动，桌面同步频繁刷新时
   * 会把"用户在电脑前"误判成"对话中"，导致社交提案被 90s 一轮无限顺延）。
   */
  lastConversationAt?: (actorId: string) => number | null;
  delivery: ProactiveDeliveryService;
  outcomes: OutcomeStore;
  /** 无 directText 提案的 speak 兜底（装配层接线 hub.submitIntent；直达通道
   *  常开时渲染模板零 LLM，仅 PROACTIVITY_DIRECT_LANE=0 回退 ProactionCortex 闭环才花 LLM） */
  speak?: (p: ProactiveProposal) => void;
  flushIntervalMs?: number;
  /** known actor 持久化（重启恢复主动性资格，hub 状态的存取薄包装） */
  exportActors?: () => Array<{ actorId: string; lastInteractionAt: number }>;
  restoreActors?: (entries: Array<{ actorId: string; lastInteractionAt: number }>) => void;
  /** 可注入时钟（测试确定性；默认 Date.now） */
  nowFn?: () => number;
  /**
   * 移动端推送通道（离线唯一提醒出口，2026-11-23 定调）：两端都不在线时，
   * **所有 tier** 的提案一律改走手机系统推送（App 被杀也能收到）。未注入 =
   * 通道禁用，离线一律挂起待重连（重连后直推进对话流），不再落站内信。
   */
  mobilePush?: import("./mobile-push-service.js").MobilePushChannel;
  /**
   * 离线推送成功后的对话留底（2026-11-25 用户拍板）：把推送正文落成主会话
   * 轮次（userText 空 + assistantText），打开 App 拉历史时对话里能看到同一条。
   * 未注入 = 写 turn WAL；测试注入捕获器，避免动真实数据目录。
   */
  transcriptAppend?: (entry: TurnWalEntry) => Promise<void> | void;
  /**
   * 对话历史落账端口（2026-12-13「消息与通知分离」）：主动消息的留痕从
   * 「只写 WAL」改为经 [historyLanding] 统一落账（模型对话线程 + WAL，幂等）。
   * 未注入 = 回退到 transcriptAppend / TurnWalService 的旧写法（单测/老装配）。
   * 结构按最小面取 `{ land }`，生产注入 `getHistoryLanding()` 的同一实例。
   */
  historyLanding?: {
    land(input: {
      actorId: string;
      messageId: string;
      text: string;
      source: "spoken";
      ts?: number;
      kind?: string;
      thread?: boolean;
      walExtra?: Partial<TurnWalEntry>;
    }): unknown;
  } | null;
  /**
   * 动作意图服务（2026-11-13「通知即界面」）：离线推送路径也要签发动作意图——
   * 厂商通道渲染不出按钮，但点开通知能进 App 处理这个决策。
   */
  actionIntents?: import("./action-intent-service.js").ActionIntentService | null;
  /**
   * 沉默日志（方案 B）：verdict=silenced 的效用评估留痕，支持
   * 「你上周为什么没提醒我 XX」反问检索。未注入时管道内建一份
   * （与 hub 共享同一实例由装配层注入，这里只兜底）。
   */
  silenceLog?: SilenceLog;
  /**
   * 挂起确认存储（与 hub 共享同一实例）：ask_first 且带 confirmAction 的提案
   * 投递确认文案后在此登记，批准经 hub resolver 回流到 onProposalApproved。
   */
  confirmations?: PendingConfirmationStore;
  /** 提案级确认的批准动作（装配层定义：如承诺代催的落地行为 + 助手动态留痕） */
  onProposalApproved?: (p: ProactiveProposal) => void;
  /**
   * 消息 outbox（2026-12-11）：先持久化消息行，再通知。生产必须注入；
   * 未注入 = 单测/老装配回退旧行为（不改变语义，只是少了持久化保证）。
   */
  messageOutbox?: MessageOutbox;
  /** 分级触达钩子：提案级 ask_first 登记后回调（装配层经 ReachRouter 投递+升级） */
  onPendingConfirmation?: (entry: PendingConfirmation) => void;
  /**
   * critical 提案升级钩子（已闲置，2026-11-05 升级链斩断：装配层不再注入）。
   * 保留可选接口位仅作兼容，当前无任何调用方注入；电话仅保留为
   * intelligent-reminder 的显式 initialLevel。
   */
  escalate?: (p: ProactiveProposal, deliveryId: string) => void;
  /**
   * 共享发现层（2026-10-19）：本管道是**所有**触发源的共同底（文档自述"任何触发源只调这
   * 一个方法"），所以"发现怎么汇总、开口前读什么"的唯一收口放在这里——write 登记本次发现
   * → composeBeforeOpen 读合成（同 subject 未消费的他人发现 + 实体命中上下文）→ noteSpoken
   * 按 verdict 决定是否消费。未注入 = 退化为原行为（既有单测不受影响）。
   */
  discovery?: DiscoveryLayer;
  /**
   * 社交提案的期望效用择时（ReachDecisionService.decide 的薄包装，2026-11-19）：
   * 让「用户是不是正忙、这类消息他还愿不愿意看」进入投递前的最后一道判断，
   * 而不只是靠静默/对话中/离线三个粗维度。
   *
   * 只在 verdict=delivered 且 tier=social 时调用；返回 null = 放行。
   * drop 转 silenced（留痕可解释），defer/batch 转 deferred（等 pause 再投）。
   * 装配层用 PROACTIVITY_REACH_GATE=0 一键关。
   */
  reachGate?: (p: ProactiveProposal) => {
    action: "send_now" | "defer" | "batch" | "drop";
    reason: string;
  } | null;
  /**
   * 每日触点计划（2026-11-23 §3.4）：非紧急候选先排槽，到点合并说。
   *
   * 未注入 = 完全维持旧的即时通道行为（老装配/测试可单独跑）。注入后本字段是
   * **唯一的排槽点**：不能同时让某个触发源自己算「几点发」，否则同一个 slot 里
   * 会出现两套时刻口径，合并也就无从谈起。
   */
  planner?: TouchpointPlanner | null;
  /**
   * 「多聊点」档判据（§3.10）：为真时 AgentPulse 不等触点即时开口。
   * 未注入 = 全员按正常档排槽（不改变现有行为）。
   */
  pulseImmediate?: (actorId: string) => boolean;
  /**
   * 手机此刻是否有一条在线 WS 连接（出口统一 2026-12-01）：桌面在线、手机离线
   * 的灰区里，投递成功 ≠ 手机收到——据此决定要不要补系统推送。
   * 未注入 = 视为手机在线（维持旧行为，不补推）。
   */
  isMobileOnline?: (actorId: string) => boolean;
  /**
   * 一条主动消息真正说出去之后的留痕（2026-12-03）：
   * 把正文写回 Agent 的对话线程与状态板——否则模型完全不知道自己说过什么，
   * 用户追问「你刚才说啥」时只能反问「要不要我去看看」，决策时也会重复开口。
   * 只记录实际送达的正文（含离线推送成功路径），补推/重试不重复记。
   */
  onSpoken?: (p: ProactiveProposal, text: string) => void;
  /**
   * 不够格打扰的发现（2026-12-03，对齐 Muse 的 Ideas）：事由冷静期内又有新进展时，
   * 不再发消息、也不丢弃，落到「想法 / 动态」面（装配层接助手动态台账）。
   * 未注入 = 只记进事由账本（诊断可见），不额外落库。
   */
  onIdea?: (p: ProactiveProposal, text: string, topic: import("./topic-store.js").TopicState) => void;
  /**
   * 每轮 flush 的旁路钩子（2026-12-03）：扫描类发现的批量评估挂在这里，
   * 复用管道既有的 30s tick，不新增定时器。
   */
  onFlush?: (now: number) => void | Promise<void>;
  /** Ordinary sources enqueue evidence before discovery, prose generation or slot merging. */
  batchIntake?: (p: ProactiveProposal) => void;
  validateReviewed?: (p: ProactiveProposal) => boolean;
  onReviewReceipt?: (p: ProactiveProposal, state: "delivered" | "dropped") => void;
  reviewDiagnostics?: () => unknown;
};

/** 正反馈 outcome 集合（自适应冷却的方向判定） */
const POSITIVE = new Set<ProactiveOutcome>(["accepted", "replied", "snoozed"]);

/** reachGate 判「时机不对」后的重判间隔（等用户从专注里出来，不急着立刻再问） */
const REACH_GATE_RETRY_MS = 20 * 60_000;
/** 同一提案最多被 reachGate 延后几次（防「永远等时机」把消息饿死） */
const REACH_MAX_DEFERS = 4;

/** 手机通话中 / 勿扰时非必达提案的重判间隔（2026-11-23 M1） */
const PHONE_QUIET_RETRY_MS = 10 * 60_000;

/** 未回复自动结算窗口：social 消息发出后这么久没有任何对话，按「忽略」记负样本 */
const UNANSWERED_WINDOW_MS = 6 * 60 * 60_000;
/** 自动结算扫描间隔（避免每 30s flush 都遍历一遍 outcomes） */
const UNANSWERED_SWEEP_MS = 30 * 60_000;

/** 同触点合并时的排序权重：重要的先说（critical 排最前） */
const IMPORTANCE_RANK: Record<ProactiveImportance, number> = {
  critical: 0, high: 1, medium: 2, low: 3,
};

/** 裁决后已彻底离开待发区的去向（不再重试）：槽位据此把候选退回/标记已说 */
const VERDICTS_OUT_OF_QUEUE: ReadonlySet<ProposalVerdict> = new Set<ProposalVerdict>([
  "delivered", "suppressed", "silenced", "expired", "dropped", "merged",
]);

/**
 * 离线推送失败的有界重试（2026-11-25 用户拍板）：一次失败就丢会把大量主动消息
 * 吞掉——推送偶尔 5xx/超时并不代表内容过期。失败留在待发区按退避重试，
 * 总时限按内容时效封顶（提案自带 expiresAt 优先），过了就如实丢并留痕。
 */
const PUSH_RETRY_BACKOFF_MS = [60_000, 3 * 60_000, 10 * 60_000, 30 * 60_000];
const PUSH_RETRY_MAX_ATTEMPTS = 8;
/** 无 expiresAt 时的重试总时限：必达类 6h、社交类 2h（内容时效是消息价值的一部分） */
const PUSH_RETRY_WINDOW_MUST_MS = 6 * 60 * 60_000;
const PUSH_RETRY_WINDOW_SOCIAL_MS = 2 * 60 * 60_000;
/** 华为 token 失效：重试同一个死 token 没有意义，直接丢，等客户端重注册 */
const PUSH_DEAD_TOKEN_HINT = "80300002";

/**
 * 同触点多条候选 → 一条正文（§3.4 步骤 2）。
 *
 * 正文取各条已渲染好的话术（directText 优先，退回 summary）逐行拼接：合并是
 * 「一次开口说完几件事」，不是「让 LLM 把几件事改写成一段」——前者零成本，
 * 且不会把提醒的原文改写成不像提醒的话。按钮/详情跟随主提案（一次开口只承载
 * 一组拍板项，MAX_NOTIFY_ACTIONS 本来也只放得下两个）。
 */
function mergeIntoSlotText(
  host: ProactiveProposal,
  rest: ProactiveProposal[],
): ProactiveProposal {
  // 合并只拼**用户可见正文**（directText/title），绝不把内部材料 summary 拼进来
  const bodyOf = (p: ProactiveProposal): string => resolveUserFacingText(p);
  // 同一件事被两条链路各说一遍时，合并后仍会重复同一句——按内容去掉重复行
  const lines = mergeDistinctLines([host, ...rest].map(bodyOf)) || resolveUserFacingText(host);
  const fingerprints = [...new Set([host, ...rest].flatMap((p) => p.findingFingerprints ?? []))];
  const summary = lines;
  return {
    ...host,
    summary,
    // 只要任意一条有现成正文，合并后就走直投；否则保留 speak 兜底（同一开口仍只一次）
    ...(host.directText !== undefined || rest.some((p) => p.directText !== undefined)
      ? { directText: summary }
      : {}),
    evidence: [...host.evidence, ...rest.flatMap((p) => p.evidence)],
    findingFingerprints: fingerprints.length > 0 ? fingerprints : undefined,
  };
}

export class ProactivePipeline {
  private readonly store: ProposalStore;
  private readonly silenceLog: SilenceLog;
  /** 说出去的话台账（内容去重 + 已发送标记，见 spoken-ledger.ts） */
  private readonly spoken: SpokenLedger;
  /** 事由账本（一件事只有一条线：冷静期/上次说到哪/攒下的进展，见 topic-store.ts） */
  private readonly topics: TopicStore;
  /** 统一出口（唯一允许说一句话的地方，见 outbound-broker.ts） */
  private readonly broker: OutboundBroker;
  private flushScheduled = false;
  private stopping = false;
  private readonly flushIntervalMs: number;
  private pushSeq = 0;
  private readonly pushesInFlight = new Set<string>();
  private readonly pushTasks = new Set<Promise<void>>();
  /** dedupKey → 被 reachGate 延后的次数（防「永远等时机」饿死消息） */
  private readonly reachDefers = new Map<string, number>();
  /**
   * dedupKey → 离线推送已失败次数（有界重试账本，2026-11-25）。
   * 进程内即可：即使重启清零，总时限仍由 createdAt + 窗口兜底，不会无限重试。
   */
  private readonly pushRetries = new Map<string, number>();
  /** 上次未回复结算扫描时刻（UNANSWERED_SWEEP_MS 节流） */
  private lastUnansweredSweepAt = 0;

  constructor(private readonly deps: ProactivePipelineDeps) {
    this.store = new ProposalStore(`${deps.dataPath}/proposals.json`);
    this.silenceLog = deps.silenceLog ?? new SilenceLog(`${deps.dataPath}/silence-log.json`);
    this.spoken = new SpokenLedger(`${deps.dataPath}/spoken.json`);
    this.topics = new TopicStore(`${deps.dataPath}/topics.json`);
    // 出口：所有投递/落账都从这里走。deliverWs 复用既有 DeliveryService（动作意图、
    // 横幅归属端、多端 fan-out 都在里面），broker 只负责「该不该说 / 说完怎么记账」。
    this.broker = new OutboundBroker({
      governor: deps.governor,
      topics: this.topics,
      spoken: this.spoken,
      outbox: deps.messageOutbox,
      now: () => deps.nowFn?.() ?? Date.now(),
      deliverWs: (p, text) => {
        const result = deps.delivery.deliver(p, text as OpenedBody, p.title);
        return result.ok ? { ok: true, deliveryId: result.deliveryId } : { ok: false };
      },
      hasPushChannel: (actorId) => deps.mobilePush?.hasChannel(actorId) === true,
      onCommitted: (p, text, messageId) => this.recordSpoken(p, text, messageId),
      onIdea: (p, text, topic) => deps.onIdea?.(p, text, topic),
      isEssential: (p) => isEssentialProactive(p),
    });
    this.flushIntervalMs = deps.flushIntervalMs ?? 30_000;
    // 重启恢复：频控状态（预算/冷却）+ 已知 actor —— 否则重启后 agent 永不主动
    const govSnapshot = readJson<import("./frequency-governor.js").GovernorSnapshot | null>(
      `${deps.dataPath}/frequency.json`,
      null,
    );
    if (govSnapshot) this.deps.governor.restore(govSnapshot);
    const actors = readJson<Array<{ actorId: string; lastInteractionAt: number }>>(
      `${deps.dataPath}/known-actors.json`,
      [],
    );
    if (actors.length) this.deps.restoreActors?.(actors);
  }

  /**
   * 投递出口（2026-11-29 §4.3）：通知栏回复的应答要复用同一个出站三件套
   * （WS 直投 / 落流补发 / 横幅归属），但**不能**走 submitProposal→仲裁——
   * 那会把给用户回话当成一次主动打扰而被频控闸掉。装配层经此取用。
   */
  get deliveryService(): ProactiveDeliveryService {
    return this.deps.delivery;
  }

  get usesBatchReview(): boolean { return !!this.deps.batchIntake; }

  private shouldBatch(p: ProactiveProposal): boolean {
    return !!this.deps.batchIntake && !p.reviewedBatchId && !isEssentialProactive(p) &&
      // 想法（2026-12-20）：IdeasService 自己按不定随机间隔+每日上限决定何时冒出一条，
      // 生成后直接走主动消息卡片（speakDirect），不再进简报批审——批审会把它压成
      // 「建议/静默」，用户要的是隔段时间在主界面收到一张想法卡。
      !["confirm-flow", "topic_dismiss", "notification_reply", "ideas"].includes(p.source) &&
      // 通道 B 主动闲聊（2026-12-22）：模型已在统一上下文上做完「想不想说」的判断，
      // 直接进管道走排槽/频控/仲裁，不再当成扫描事实丢进简报批审。
      p.kind !== "agent_chat";
  }

  start(): void {
    this.stopping = false;
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    backgroundRuntime.schedule({
      name: "proactive-pipeline-flush",
      owner: "proactivity",
      criticality: "high",
      intervalMs: this.flushIntervalMs,
      jitterRatio: 0,
      skipWhenBusy: false,
      timeoutMs: 30_000,
      run: () => {
        try {
          this.flushDue();
          this.persist();
        } catch (err) {
          console.log(`[ProactivePipeline] flush 失败（忽略）: ${err}`);
        }
      },
    });
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.flushScheduled) {
      backgroundRuntime.cancel("proactive-pipeline-flush");
      this.flushScheduled = false;
    }
    // Persist pending work for restart; shutdown must not start a fresh model call.
    await Promise.allSettled([...this.pushTasks]);
    this.persist();
  }

  /** 统一入口：任何触发源只调这一个方法（fire-and-forget，绝不阻塞调用方） */
  submitProposal(p: ProactiveProposal): ArbitrationDecision {
    const now = this.deps.nowFn?.() ?? Date.now();
    if (this.shouldBatch(p)) {
      this.deps.batchIntake!(p);
      return { proposal: p, verdict: "deferred", reasonChain: ["batch_review_pending"] };
    }
    // Durable handoff may be replayed after a crash. Do not overwrite a pending
    // proposal or interpret an existing queue entry as delivered.
    if (p.reviewedBatchId && this.store.listPending().some((x) => x.dedupKey === p.dedupKey)) {
      return { proposal: p, verdict: "deferred", reasonChain: ["review_already_queued"] };
    }
    // ─── 共享发现层收口（2026-10-19）───
    // 所有触发源（邮件/日历/目标/承诺/提醒/早报/承诺代催…）都汇到这一个方法，所以"发现
    // 怎么汇总、开口前读什么"只在这里发生一次：先把本次发现登记进总线，再读合成（同
    // subject 可读的他人发现 + 实体命中上下文），零 LLM 拼进正文；重复开口的等级降一档。
    // 读走的发现在开口瞬间就被**预留**（第二个出口读不到，杜绝各说一遍），但预留≠消费：
    // decide 依提案最终去向结算——delivered 才转消费，deferred 维持预留（等真投递），
    // 被去重/抑制/丢弃则释放回总线。这是"之后的信息都走共享层"的结构性保证，而不是让
    // N 个生产者各自打补丁。
    let proposal = p;
    if (this.deps.discovery && !p.reviewedBatchId) {
      const subject = (p.subject ?? primarySubjectOf(`${p.title} ${p.summary}`) ?? "").trim();
      if (p.directText !== undefined) {
        // 唯一开口入口：登记本次发现 + 读合成（读走即预留），返回 branded 正文与结算句柄。
        // handle.body 是 OpenedBody，投递出口只认它——管道是唯一被授权把正文说出去的地方。
        const handle = this.deps.discovery.openMouth({
          subject,
          actorId: p.actorId,
          source: p.source,
          content: p.summary,
          body: p.directText,
          importance: p.importance,
          needsUser: p.needsUser === true,
        });
        proposal = {
          ...p,
          directText: handle.body,
          importance: handle.importance,
          // 读走的 finding 随提案带上：decide 依最终去向结算（消费/维持预留/释放）
          ...(handle.fingerprints.length ? { findingFingerprints: [...handle.fingerprints] } : {}),
        };
      } else {
        // 无 directText 的提案走 hub 的 speak 闭环（LLM 话术），本次不在管道读合成——
        // 发现留在总线上，由那句真正带正文的开口合并带走；这里只按重复状态调等级。
        this.deps.discovery.write({ subject, actorId: p.actorId, source: p.source, content: p.summary });
        const preview = this.deps.discovery.previewOpen(subject, p.importance, p.needsUser === true);
        proposal = { ...p, importance: preview.importance };
      }
    }
    // ─── 事由归并（2026-12-03）───
    // 在入队前给提案钉上「这件事」的身份：显式 id（goal/task）→ subject → 正文 token。
    // 出口的冷静期判定、诊断面板、「上次说到哪」都以它为准。
    try {
      const topic = this.topics.resolve({
        actorId: proposal.actorId,
        text: String(proposal.directText ?? proposal.summary ?? proposal.title ?? ""),
        explicitTopicId: proposal.topicId,
        subject: proposal.subject,
        at: now,
      });
      proposal = { ...proposal, topicId: topic.topicId };
    } catch (err) {
      console.log(`[ProactivePipeline] 事由归并失败（忽略）kind=${p.kind}: ${err}`);
    }
    // ─── 触点排槽（2026-11-23 §3.4）───
    // 排槽发生在入队之前：slot 的时刻靠 deliverAfter 表达，到点由既有 30s flush 触发，
    // 计划层因此不需要任何自己的定时器（文档硬约束：不新增轮询器）。
    proposal = this.applySlotPlan(proposal, now);
    if (this.store.wasDeliveredRecently(proposal.dedupKey, now) || !this.store.enqueue(proposal)) {
      // 被去重丢弃 / 入队失败：用户没看到这条，读走的发现释放回总线（信息不蒸发）
      if (this.deps.discovery && proposal.findingFingerprints?.length) {
        this.deps.discovery.settle(proposal.findingFingerprints, "dropped");
      }
      // 槽位里也不留它：排槽登记过的候选要退回去，否则容量与「这个 slot 到底有没有
      // 东西」都会算错（空槽本该 skipped，却被幽灵候选顶成待投递）
      if (proposal.slotId) this.deps.planner?.releaseCandidate(proposal.dedupKey);
      const merged: ArbitrationDecision = {
        proposal,
        verdict: "merged",
        reasonChain: [`dedup:${proposal.dedupKey}`],
      };
      this.store.logDecision(merged);
      return merged;
    }
    // decide 内部按提案最终去向结算预留（delivered=消费 / pending=维持预留 / dropped=释放）
    this.store.flush();
    if (this.stopping) return { proposal, verdict: "deferred", reasonChain: ["shutdown_pending"] };
    const result = this.decide(proposal);
    this.store.flush();
    return result;
  }

  /**
   * 排槽（§3.4 步骤 1）。
   *
   * 排槽只决定「落到哪个触点」，**不再决定要不要等合并窗口**：此前这里在
   * 「planner 已装配但没有槽位」时直接 return，导致同一时段合并窗口（2026-12-03）
   * 在线上完全失效——用户实拍 11 分钟收到 3 条主动消息，每条都是「到点即发」。
   * 现在顺序是：先排槽拿到落点，再对**所有非必达提案**压合并窗口；
   * 槽位时刻晚于窗口就按槽位走，两者取更晚的那个。
   */
  private applySlotPlan(p: ProactiveProposal, now: number): ProactiveProposal {
    if (p.reviewedBatchId) return p;
    const planner = this.deps.planner;
    let planned = p;
    /** 计划层异常 = 回退到改造前的即时语义（不额外压合并窗口，别让异常改变体感） */
    let plannerFailed = false;
    if (planner && !p.slotId) {
      try {
        // §3.10「主动 / 黏人」档：想到就说，不等触点（其余档照常排槽）。
        // 批量评审上线后，pulse 只把材料递进评审、不再产出 agent_pulse 提案——
        // 如果只认 agent_pulse，这两档就彻底失效；评审产出的消息（reviewedBatchId）
        // 同样是「Agent 自己的开口」，必须一起豁免排槽。
        // 即时开口仍只在 8-22 点：文档保留的唯一时段约束，不能让「主动」档
        // 把半夜扫到的材料直接弹到用户脸上。
        const hour = new Date(now).getHours();
        // 通道 B 主动闲聊同属「Agent 自己的开口」，同样按档位决定是否豁免排槽。
        const chattyPulse = this.deps.pulseImmediate?.(p.actorId) === true
          && hour >= 8 && hour < 22
          && (p.kind === "agent_pulse" || p.kind === "agent_chat" || p.reviewedBatchId !== undefined);
        const at = planner.assign(
          p.actorId,
          p,
          now,
          chattyPulse ? { immediate: true, reason: "tier_chatty_pulse" } : undefined,
        );
        if (at.kind === "slot") {
          // 槽位太近（已经开窗，或就在合并窗口之内）：不占槽，走下面的同一时段合并。
          // 占槽会让每条候选各自按自己的 deliverAfter 到点单独弹出去——正是
          // 「11 分钟三条」的形态；这类候选必须进同一个合并批次。
          const hold = now + this.deps.governor.mergeWindowMsOf(p.actorId);
          if (at.slot.windowStart <= hold && !isEssentialProactive(p)) {
            planner.releaseCandidate(p.dedupKey);
          } else {
            planned = {
              ...p,
              slotId: at.slot.slotId,
              deliverAfter: Math.max(p.deliverAfter ?? 0, at.slot.windowStart),
            };
          }
        }
      } catch (err) {
        plannerFailed = true;
        console.log(`[ProactivePipeline] 排槽异常（按即时通道放行）kind=${p.kind}: ${err}`);
      }
    }
    // 未装配计划层的装配（老装配/单测）维持改造前的即时语义：没有排槽就没有
    // 「几点说」的依据，硬压窗口只会让消息凭空迟到。
    if (!planner || plannerFailed) return planned;
    // 槽位今天已经说过（sent/merged）：不再往这个槽里塞候选——它到点会被当成
    // 独立一条推出去，正是用户实拍「11 分钟三条」的形态。这类候选改走下面的
    // 同一时段合并窗口，与其它待发项攒成一条。
    if (planned.slotId) {
      const slot = planner.slotOf(planned.slotId);
      if (slot && slot.status !== "sent" && slot.status !== "merged") return planned;
      planner.releaseCandidate(planned.dedupKey);
      planned = { ...planned, slotId: undefined };
    }
    // 同一时段合并的等待阶段（2026-12-03）：非紧急提案先压一个窗口，期间同 actor
    // 攒到多条就一次说完。用户自己的提醒/闹钟与 critical 不压；已带 firedAt 的
    // 补推按原时刻落屏；保质期等不到窗口结束也不压（否则等于变相丢弃）。
    if (isEssentialProactive(planned) || planned.firedAt !== undefined) return planned;
    // 简报本身就是一批已经攒过的结果，不再二次排队（但仍受全局间隔与每日上限约束）
    if (planned.mergeHoldExempt === true) return planned;
    const window = this.deps.governor.mergeWindowMsOf(planned.actorId);
    if (window <= 0) return planned;
    const holdUntil = now + window;
    if (planned.expiresAt !== undefined && planned.expiresAt <= holdUntil) return planned;
    // 已有更晚的落点（触点槽）就保留它；窗口只负责「不早于此刻 + 窗口」
    return {
      ...planned,
      mergeHold: true,
      deliverAfter: Math.max(planned.deliverAfter ?? 0, holdUntil),
    };
  }

  /** 推进到期延迟提案（deferred/offline 挂起的在在场变化后重仲裁；at 可注入推进时钟） */
  flushDue(now = Date.now()): void {
    if (this.stopping) return;
    // 批量评估（扫描类发现）：先让简报评估器把攒下的一批判完、可能提交一条简报，
    // 再走下面的待发区推进——同一 tick 内简报就能被正常裁决。
    try {
      void Promise.resolve(this.deps.onFlush?.(now)).catch((err) => console.warn(`[ProactivePipeline] async flush: ${err}`));
    } catch (err) {
      console.log(`[ProactivePipeline] onFlush 钩子失败（忽略）: ${err}`);
    }
    // 运行期僵尸清理（2026-11-12）：启动清理只覆盖重启，长驻进程内 defer-forever
    // 的挂起提案靠这里每轮兜底（48h 超龄 + 无 firedAt 才丢，补推提案豁免）。
    this.store.pruneStale(now);
    // 未回复结算（2026-11-19）：social 消息发出后长期无声 → 记「忽略」负样本，
    // 让 noteOutcome 的自适应冷却真的学到「这类话他不看」。忽略是主要负样本。
    this.sweepUnanswered(now);
    // 槽位生命周期推进（§3.4）：到点开槽，窗口走完还空着就 skipped——
    // 空槽是合法结果，不是需要补的欠账。
    try {
      this.deps.planner?.sweep(now);
    } catch { /* 计划层异常不阻断投递 */ }
    const bySlot = new Map<string, ProactiveProposal[]>();
    const immediate: ProactiveProposal[] = [];
    const pending = this.store.listPending();
    for (const p of pending) {
      // Upgrade legacy queued prose as evidence, preserving original timestamps.
      if (this.shouldBatch(p)) {
        this.deps.batchIntake!(p);
        this.store.take(p.dedupKey);
        if (p.slotId) this.deps.planner?.releaseCandidate(p.dedupKey);
        continue;
      }
      if ((p.deliverAfter ?? 0) > now) continue;
      if (!p.slotId) {
        immediate.push(p);
        continue;
      }
      const list = bySlot.get(p.slotId) ?? [];
      list.push(p);
      bySlot.set(p.slotId, list);
    }
    this.flushImmediate(immediate, pending, now);
    // 同触点候选一次说完（§3.4 步骤 2）：攒了几条就一次开口，而不是连着弹三条
    // 通知——「合并成一条」是触点计划这个特性的存在理由。
    for (const [slotId, group] of bySlot) this.flushSlot(slotId, group, now);
  }

  /**
   * 即时通道的一次 flush（2026-12-03 同一时段合并）。
   *
   * 分两层：
   *  1. 到点即发的（用户提醒/闹钟、critical）逐条走，不等待、不合并；
   *  2. Agent 自发消息：把同 actor「正在合并窗口里等着」的兄弟也一起取出来，
   *     多条拼成一条正文再走一次裁决——离线积压后的七八条会变成一条。
   *
   * 合并只拼接现成话术，不叫 LLM 重写；按钮/详情跟随主提案（一次开口只承载
   * 一组拍板项）。
   */
  private flushImmediate(
    due: ProactiveProposal[],
    pending: ProactiveProposal[],
    now: number,
  ): void {
    if (due.length === 0) return;
    const byActor = new Map<string, ProactiveProposal[]>();
    for (const p of due) {
      const list = byActor.get(p.actorId) ?? [];
      list.push(p);
      byActor.set(p.actorId, list);
    }
    const heldRegular = pending.filter(
      (p) => !p.slotId && p.mergeHold === true && !isEssentialProactive(p) && !p.reviewedBatchId && !this.shouldBatch(p),
    );
    for (const [actorId, group] of byActor) {
      // 用户点名要的触达：逐条即时，和其他消息不合并
      for (const p of group) if (isEssentialProactive(p) || p.reviewedBatchId) this.decide(p, now);
      const regular = group.filter((p) => !isEssentialProactive(p) && !p.reviewedBatchId);
      if (regular.length === 0) continue;
      const window = this.deps.governor.mergeWindowMsOf(actorId);
      // 同一等待窗口内的兄弟（还没到点也算）：它们本来就在等合并，一起取走
      const siblings = heldRegular.filter(
        (p) =>
          p.actorId === actorId &&
          !regular.some((x) => x.dedupKey === p.dedupKey) &&
          (p.deliverAfter ?? 0) <= now + window,
      );
      const all = [...regular, ...siblings];
      if (all.length === 1) {
        this.decide(all[0]!, now);
        continue;
      }
      const sorted = [...all].sort(
        (a, b) =>
          (IMPORTANCE_RANK[a.importance] ?? 9) - (IMPORTANCE_RANK[b.importance] ?? 9) ||
          a.createdAt - b.createdAt,
      );
      const host = sorted[0]!;
      const rest = sorted.slice(1);
      for (const r of rest) {
        this.store.take(r.dedupKey);
        this.store.markDelivered(r.dedupKey, now);
        this.store.logDecision({
          proposal: r,
          verdict: "merged",
          reasonChain: [`burst_merge:${all.length} → ${host.dedupKey}`],
        });
      }
      const merged = mergeIntoSlotText(host, rest);
      // 合并后已到点：清掉等待标记，按一条投递（总量只记一条）
      this.decide({ ...merged, deliverAfter: undefined, mergeHold: undefined }, now);
    }
  }

  /**
   * 一个触点槽到点：单条走正常裁决链，多条拼成一条正文再走。
   * 合并只拼接现成话术、不叫 LLM 重写——素材本来就是写好的话，且每次开口仍只
   * 过一次 speak/render，条数增多不会把成本线性拉起来（PRD §14 风险表）。
   */
  private flushSlot(slotId: string, group: ProactiveProposal[], now: number): void {
    const planner = this.deps.planner;
    planner?.markOpen(slotId, now);
    const host = [...group].sort(
      (a, b) =>
        (IMPORTANCE_RANK[a.importance] ?? 9) - (IMPORTANCE_RANK[b.importance] ?? 9) ||
        a.createdAt - b.createdAt,
    );
    const first = host[0];
    if (!first) return;
    // 槽的触发条件还没成立（早安 = 当天首次解锁，§3.4）：本轮不说，候选原地留着，
    // 下一轮 flush 再看——不新增定时器，也不因为"到点了"就硬播。
    if (!this.slotTriggerFired(slotId, first.actorId, now)) return;
    const rest = host.slice(1);
    if (rest.length === 0) {
      this.settleSlot(slotId, first, this.decide(first, now), now);
      return;
    }
    // 被合并的候选先出队并记指纹：内容随正文一起说了，但 dedupKey 不是 host 的，
    // 不取出来下一轮 flush 会把它们当未投递再各弹一次。
    for (const r of rest) {
      this.store.take(r.dedupKey);
      this.store.markDelivered(r.dedupKey, now);
      this.store.logDecision({
        proposal: r,
        verdict: "merged",
        reasonChain: [`slot:${slotId} 同触点合并 → ${first.dedupKey}`],
      });
    }
    const merged = mergeIntoSlotText(first, rest);
    this.settleSlot(slotId, merged, this.decide(merged, now), now);
  }

  /**
   * 槽的触发条件是否成立。目前只有 `first_unlock`（早安）需要判：
   * 手机状态拿得到却还没解锁 → 不播；从来没有手机状态（纯桌面用户、状态过期）→
   * 不拦，否则早安对这部分用户永远消失（§3.4 改的是时机，不是取消播报）。
   */
  private slotTriggerFired(slotId: string, actorId: string, now: number): boolean {
    const slot = this.deps.planner?.slotOf(slotId);
    if (!slot || slot.trigger !== "first_unlock") return true;
    const presence = this.deps.presence;
    if (!presence.hasPhoneSignal(actorId, now)) return true;
    return presence.firstUnlockToday(actorId, now) !== null;
  }

  /**
   * 槽位去向跟随裁决结果：只有真发出去了才算这个触点用过（sent）；被用户规则
   * 丢掉就退回候选（不谎报已说）；被仲裁挂起/限流则原样留在槽里，下一轮再试。
   */
  private settleSlot(slotId: string, p: ProactiveProposal, d: ArbitrationDecision, now: number): void {
    const planner = this.deps.planner;
    if (d.verdict === "delivered") planner?.markSent(slotId, now);
    else if (VERDICTS_OUT_OF_QUEUE.has(d.verdict)) planner?.releaseCandidate(p.dedupKey);
  }

  /**
   * 未回复自动结算：delivered 的 social 提案，超过窗口仍没有任何对话 → ignored；
   * 期间用户说过话 → replied（宽松判定：主动消息通常就是引子，用户接着说话即算接住）。
   *
   * 只处理 tier=social：must 是用户点名要的事，处理完没回话不该被当成忽略。
   * 这是客户端没上报反馈时唯一的学习信号，否则 agent 永远不知道自己烦不烦人。
   */
  sweepUnanswered(now = Date.now()): number {
    if (now - this.lastUnansweredSweepAt < UNANSWERED_SWEEP_MS) return 0;
    this.lastUnansweredSweepAt = now;
    let settled = 0;
    for (const r of this.deps.outcomes.recent(200)) {
      if (r.outcome !== "delivered") continue;
      if (r.tier !== "social") continue;
      if (now - r.at < UNANSWERED_WINDOW_MS) continue;
      const lastConv = this.deps.lastConversationAt?.(r.actorId) ?? null;
      const replied = lastConv !== null && lastConv > r.at;
      this.deps.outcomes.record({ ...r, outcome: replied ? "replied" : "ignored", at: now });
      this.deps.governor.noteOutcome(r.kind, replied);
      settled += 1;
      console.log(
        `[ProactivePipeline] 未回复结算 kind=${r.kind} actor=${r.actorId} → ${replied ? "replied" : "ignored"}`,
      );
    }
    return settled;
  }

  /** 客户端回传触达结果 → 落库 + 自适应冷却（负反馈即时惩罚；接受率>0.6 回升） */
  /**
   * 记录一次触达结果。meta.surface 标明用户是在哪个面上做的决定
   * （notification / chat / widget / dynamics / desktop / action_intent），只进 hook 载荷做归因，
   * 不影响频控语义。
   */
  recordOutcome(
    deliveryId: string,
    outcome: ProactiveOutcome,
    meta?: { surface?: string; ref?: string },
  ): boolean {
    const prev = this.deps.outcomes.findByDeliveryId(deliveryId);
    if (!prev) return false;
    // 与投递/裁决同一时钟：测试注入的时间轴要贯穿到回执，否则「今天吃的药」
    // 会被记到真实墙上日期的另一本账里。
    const at = this.deps.nowFn?.() ?? Date.now();
    const surface = normalizeSurface(meta?.surface);
    this.deps.outcomes.record({
      ...prev,
      outcome,
      at,
      // 面归因（§4.6/§12.2 漏斗）只认第一次表态来自哪个面，后续补记不覆盖；
      // latencyMs = 送达→表态，§12.1 客户端事件同名口径
      ...(surface && !prev.surface ? { surface } : {}),
      ...(prev.createdAt ? { latencyMs: Math.max(0, at - prev.createdAt) } : {}),
    });
    // 统一回灌出口（2026-11-23 M1）：落库即发 hook，下游 subscribeType("proactive.outcome") 接入。
    // emitHook 内部不抛、订阅者异步执行，不会拖慢或打断这里的频控更新。
    emitHook(
      "proactive.outcome",
      {
        deliveryId,
        kind: prev.kind,
        outcome,
        channel: prev.channel,
        ...(prev.tier ? { tier: prev.tier } : {}),
        ...(prev.topic ? { topic: prev.topic } : {}),
        ...(meta?.surface ? { surface: meta.surface } : {}),
        ...(meta?.ref ? { ref: meta.ref } : {}),
        at,
      },
      { actorId: prev.actorId, source: "proactive-pipeline" },
    );
    // 事由级回灌（2026-12-03）：同一件事被忽略两次 → 该事由冷静期翻倍；被回应 → 回归默认。
    // 比 kind 级更准：用户烦的往往是「这件事又来烦我」，不是「这类话都别说了」。
    if (prev.topic) {
      const positive = POSITIVE.has(outcome) || outcome === "viewed";
      try {
        this.topics.noteOutcome(prev.topic, positive && outcome !== "viewed", at);
        this.topics.flush();
      } catch {
        /* 事由回灌失败不影响频控主链路 */
      }
    }
    // viewed = 应用内已展示（impression），非用户决策：不算负反馈，
    // 也不进接受率分母（outcome-store.acceptanceRate 排除），避免污染学习信号
    if (!POSITIVE.has(outcome) && outcome !== "delivered" && outcome !== "viewed") {
      this.deps.governor.noteOutcome(prev.kind, false);
    }
    const rate = this.deps.outcomes.acceptanceRate(prev.kind);
    if (rate !== null && rate > 0.6) this.deps.governor.noteOutcome(prev.kind, true);
    return true;
  }

  /**
   * 事由解析（公开给批量评估器）：把一段正文归到「这件事」上，返回 topicId。
   * 简报评估器用它给每条扫描发现钉身份，才能做到「同一件事说过就不再进简报」。
   */
  ensureTopic(actorId: string, text: string, explicitTopicId?: string, subject?: string): string {
    return this.topics.resolve({
      actorId,
      text,
      explicitTopicId,
      subject,
      at: this.deps.nowFn?.() ?? Date.now(),
    }).topicId;
  }

  /** 这件事还在冷静期吗（ms，0=可以说） */
  topicCoolingRemaining(topicId: string): number {
    return this.topics.coolingRemaining(topicId, this.deps.nowFn?.() ?? Date.now());
  }

  /** 反馈端点用：按 deliveryId 取投递记录（actorId/kind），供话题静音等关联动作 */
  describeDelivery(deliveryId: string): ReturnType<OutcomeStore["findByDeliveryId"]> {
    return this.deps.outcomes.findByDeliveryId(deliveryId);
  }

  /** 显式用户反馈（不经投递记录，如简报卡片上的按钮）：直接回灌频控自适应冷却 */
  noteKindFeedback(kind: string, positive: boolean): void {
    this.deps.governor.noteOutcome(kind, positive);
  }

  /** 诊断快照（GET /api/proactivity/diagnostics）："为什么发/没发"全程可解释 */
  diagnostics() {
    return {
      pending: this.store.listPending(),
      recentDecisions: this.store.recentDecisions(30),
      recentOutcomes: this.deps.outcomes.recent(20),
      budget: this.deps.governor.usageSnapshot(),
      presence: {
        onlineCount: this.deps.presence.listOnline().length,
        online: this.deps.presence.listOnline(),
      },
      offlinePush: { enabled: !!this.deps.mobilePush },
      // 沉默决策留痕（方案 B）：最近效用评估后主动选择不动作的提案
      recentSilences: this.silenceLog.recent(10),
      // 触点计划（§3.4）：今天给谁排了哪几个触点、各自攒了什么、有没有说出去
      touchpoints: this.touchpointSnapshot(),
      // 事由账本（2026-12-03）：每件事上次什么时候说的、冷静期到哪天、攒了几条没说
      topics: this.topics.snapshot().slice(-60),
      batchReview: this.deps.reviewDiagnostics?.() ?? null,
      // 消息 outbox（2026-12-11）：最近落库的消息行 + 状态，排查「通知里的正文哪来的」
      outbox: this.deps.messageOutbox
        ? { stats: this.deps.messageOutbox.stats(), recent: this.deps.messageOutbox.snapshot(30) }
        : null,
    };
  }

  /**
   * 触点计划诊断快照（§3.4 验收第 4 条）：范围取「在线 ∪ 已知用户」前 20 人——
   * 诊断接口不是数据导出，看得清比列得全重要。未装配 planner 时为空数组。
   */
  private touchpointSnapshot(): Array<{ actorId: string; plan: TouchpointPlan; dropped: string | null }> {
    const planner = this.deps.planner;
    if (!planner) return [];
    const ids = new Set<string>([
      ...this.deps.presence.listOnline(),
      ...(this.deps.exportActors?.().map((a) => a.actorId) ?? []),
    ]);
    return [...ids].slice(0, 20).map((actorId) => ({ actorId, ...planner.snapshot(actorId) }));
  }

  /** 沉默决策检索（支持「你上周为什么没提醒我 XX」反问） */
  searchSilences(opts: Parameters<SilenceLog["search"]>[0]) {
    return this.silenceLog.search(opts);
  }

  /**
   * 某人的触点计划（§3.4 验收「计划本身看得见」）：今天几个触点、各自几点、
   * 依据是什么、攒了哪几条、说没说出去，外加「为什么有条没排进去」。
   */
  planSnapshot(actorId: string): { plan: TouchpointPlan; dropped: string | null } | null {
    return this.deps.planner?.snapshot(actorId) ?? null;
  }

  /**
   * 漏斗视图数据源（2026-11-23 §12.2）：把三段既有留痕按窗口切给聚合层。
   * 裁决与结果是环形缓冲，窗口拉大不等于数据变全——聚合层会在响应里标注口径边界。
   */
  funnelWindow(days = 7, now = Date.now()) {
    const fromMs = now - days * 24 * 60 * 60_000;
    return {
      decisions: this.store
        .recentDecisions(200)
        .filter((d) => (d.proposal?.createdAt ?? 0) >= fromMs),
      outcomes: this.deps.outcomes
        .recent(2000)
        .filter((o) => (o.createdAt ?? o.at) >= fromMs),
      silences: this.silenceLog.recent(500).filter((s) => s.at >= fromMs),
    };
  }

  /**
   * 离线送达：两端都不在线（或 WS 投递竞态失败）时，手机系统推送是主出口。
   *
   * 2026-11-25 用户拍板改为**有界重试**：一次推送失败不代表内容过期（厂商接口
   * 偶发 5xx/超时很常见），此前「失败即丢」把大量主动消息吞掉了。现在失败留在
   * 待发区按退避重试，总时限按内容时效封顶（提案自带 expiresAt 优先；没有则
   * 必达 6h / 社交 2h），到点仍未送达才如实丢弃并留痕。token 失效不重试。
   */
  private attemptOfflinePush(p: ProactiveProposal): void {
    const clock = () => this.deps.nowFn?.() ?? Date.now();
    if (p.reviewedBatchId && this.deps.validateReviewed?.(p) === false) {
      this.store.take(p.dedupKey);
      this.deps.onReviewReceipt?.(p, "dropped");
      return;
    }
    if (this.pushesInFlight.has(p.dedupKey)) return;
    const push = this.deps.mobilePush;
    // 推送正文只取用户可见文本（directText/title），绝不回退到内部材料 summary。
    const resolvedText = resolveUserFacingText(p);
    if (!resolvedText) {
      this.store.take(p.dedupKey);
      console.log(`[ProactivePipeline] 无用户可见正文，放弃离线推送 kind=${p.kind} actor=${p.actorId}`);
      return;
    }

    if (push && push.hasChannel(p.actorId)) {
      this.pushesInFlight.add(p.dedupKey);
      // Outbox：先把消息行落库（正文冻结），推送只读这条消息的文本。
      const persisted = this.broker.ensureMessage(p, resolvedText, "mobile_push");
      const pushText = persisted.text;
      const deliveryId = p.reviewedBatchId ? `d_${p.reviewedBatchId}` : `dp_${clock().toString(36)}_${(this.pushSeq++).toString(36)}`;
      // 「通知即界面」：离线推送同样签发动作意图。厂商通道渲染不出按钮（系统模板），
      // 但通知里带上 intentId → 点开进 App 能直接处理这个决策（降级路径同一套语义）。
      let intentId = "";
      let actionIntent = null;
      const intentService = this.deps.actionIntents;
      if (intentService) {
        try {
          const intent = registerIntentForProposal(intentService, p, {
            title: p.title,
            body: pushText,
            deliveryId,
          });
          if (intent) {
            intentId = intent.intentId;
            // 点开通知只回对话界面（2026-12-03）：动作视图就是通知栏那一批，
            // 不再额外签发「打开对话」出口（底部半屏页已删除）。
            actionIntent = intentService.renderForClient(intent);
          }
        } catch (err) {
          console.log(`[ProactivePipeline] 离线推送动作意图签发失败（忽略）kind=${p.kind}: ${err}`);
        }
      }
      const task = push
        .push({
          actorId: p.actorId,
          // 华为通道强制 title 非空（80100003 Illegal payload）
          title: p.title?.trim() || "提醒",
          body: pushText,
          importance: p.importance,
          kind: p.kind,
          deliveryId,
          // 透传写穿的本地消息 id：同一件事重试多次也只落一条
          stableKey: p.dedupKey,
          // 本管道已在下方自行写回对话线程/WAL，统一推送出口不再重复留痕
          skipChatMirror: true,
          ...(intentId ? { intentId } : {}),
          ...(actionIntent ? { actionIntent } : {}),
        })
        .then((result) => {
          if (!result.ok) {
            this.broker.notePushAttempt(p, pushText, deliveryId, String(result.reason ?? ""));
            this.handlePushFailure(p, deliveryId, String(result.reason ?? ""), persisted.messageId);
            return;
          }
          // 送达：这时才出队消费（失败要留在待发区重试）
          this.store.take(p.dedupKey);
          this.pushRetries.delete(p.dedupKey);
          this.store.markDelivered(p.dedupKey, clock());
          // 手机推送真的送达 → 读走的发现此刻结算成消费（否则会随预留到期释放、被再合并一遍）
          if (this.deps.discovery && p.findingFingerprints?.length) {
            this.deps.discovery.settle(p.findingFingerprints, "delivered");
          }
          // 推送成功 = 用户真的收到了这条：走统一出口补记（同一 messageId，不重复落历史）
          this.broker.markDelivered(p, pushText);
          this.deps.onReviewReceipt?.(p, "delivered");
          this.store.flush();
          if (!isEssentialProactive(p)) {
            this.deps.governor.recordAgentMessage(p.actorId, new Date(this.deps.nowFn?.() ?? Date.now()));
          }
          this.deps.outcomes.record({
            deliveryId,
            actorId: p.actorId,
            kind: p.kind,
            channel: "mobile_push",
            outcome: "delivered",
            at: clock(),
            createdAt: clock(),
            tier: p.tier,
            ...(topicKeyOfProposal(p) ? { topic: topicKeyOfProposal(p) } : {}),
          });
          console.log(`[ProactivePipeline] 离线推送已送达 kind=${p.kind} provider=${result.provider} actor=${p.actorId}`);
        })
        .catch((err) => {
          // 通道抛异常与「返回失败」同待遇：可重试，别静默吞掉
          this.handlePushFailure(p, deliveryId, String(err), persisted.messageId);
        }).finally(() => { this.pushesInFlight.delete(p.dedupKey); this.store.flush(); });
      this.trackPush(task);
      return;
    }

    // 无推送通道（没有注册 token / 未配置 provider）：重试也不会变好。
    // 站内信不承载聊天式提醒（只做平台/运营消息）。
    if (p.reviewedBatchId) {
      this.store.reschedule(p.dedupKey, clock() + DELIVERY_RETRY_MS);
      this.store.flush();
      return;
    }
    // 2026-12-19 修：通知外壳发不出去 ≠ 消息丢掉（对齐主流 IM「消息与通知分离」）。
    // 此前这里直接 take() 出队丢弃，用户下次打开 App 聊天记录里什么都没有。
    // 统一出口 landAsHistory：线程 / WAL / 已说过台账 / 事由账本照常落账，只不发通知。
    try {
      this.broker.landAsHistory(p, resolvedText);
    } catch (err) {
      console.log(`[ProactivePipeline] 无通道留痕失败（忽略）kind=${p.kind}: ${err}`);
    }
    this.store.take(p.dedupKey);
    this.pushRetries.delete(p.dedupKey);
    console.log(
      `[ProactivePipeline] 离线且无推送通道（只落历史，不弹窗）kind=${p.kind} actor=${p.actorId}`,
    );
  }

  /**
   * 推送失败后的去向：能重试就退避重排，过了内容时效才丢。
   * token 失效（80300002）重试同一个死 token 没有意义——直接丢，客户端重注册后
   * 新提案会走新 token。
   */
  private handlePushFailure(
    p: ProactiveProposal,
    deliveryId: string,
    reason: string,
    messageId?: string,
  ): void {
    const now = this.deps.nowFn?.() ?? Date.now();
    const attempts = (this.pushRetries.get(p.dedupKey) ?? 0) + 1;
    this.pushRetries.set(p.dedupKey, attempts);

    const windowMs =
      p.tier === "must" || p.importance === "high" || p.importance === "critical"
        ? PUSH_RETRY_WINDOW_MUST_MS
        : PUSH_RETRY_WINDOW_SOCIAL_MS;
    const deadline = Math.min(p.expiresAt ?? Number.POSITIVE_INFINITY, p.createdAt + windowMs);
    const backoff =
      PUSH_RETRY_BACKOFF_MS[
        Math.min(attempts - 1, PUSH_RETRY_BACKOFF_MS.length - 1)
      ] ?? PUSH_RETRY_BACKOFF_MS[PUSH_RETRY_BACKOFF_MS.length - 1]!;
    const tokenDead = reason.includes(PUSH_DEAD_TOKEN_HINT);
    const canRetry =
      !tokenDead && attempts < PUSH_RETRY_MAX_ATTEMPTS && now + backoff <= deadline;

    if (canRetry) {
      this.store.reschedule(p.dedupKey, now + backoff);
      console.log(
        `[ProactivePipeline] 离线推送失败，${Math.round(backoff / 60_000)} 分钟后重试` +
          `（第 ${attempts} 次，最晚 ${new Date(deadline).toLocaleString("zh-CN")}）` +
          `kind=${p.kind} reason=${reason}`,
      );
      return;
    }

    // 超出重试窗口 / token 失效 / 次数用尽：如实丢弃并留痕（不制造"还在补"的假象）
    if (messageId) this.deps.messageOutbox?.markFailed(messageId, reason || "push_failed");
    this.deps.onReviewReceipt?.(p, "dropped");
    this.store.take(p.dedupKey);
    this.pushRetries.delete(p.dedupKey);
    this.deps.outcomes.record({
      deliveryId,
      actorId: p.actorId,
      kind: p.kind,
      channel: "mobile_push",
      outcome: "ignored",
      at: now,
      createdAt: now,
      tier: p.tier,
      ...(topicKeyOfProposal(p) ? { topic: topicKeyOfProposal(p) } : {}),
    });
    if (this.deps.discovery && p.findingFingerprints?.length) {
      this.deps.discovery.settle(p.findingFingerprints, "dropped");
    }
    const why = tokenDead
      ? "push token 失效，等客户端重注册"
      : attempts >= PUSH_RETRY_MAX_ATTEMPTS
        ? "重试次数用尽"
        : "超出内容时效";
    console.log(
      `[ProactivePipeline] 离线推送最终失败（丢弃：${why}）kind=${p.kind} attempts=${attempts} reason=${reason}`,
    );
  }

  private trackPush(task: Promise<void>): void {
    this.pushTasks.add(task);
    void task.finally(() => this.pushTasks.delete(task)).catch((err) => console.warn(`[ProactivePipeline] push settlement: ${err}`));
  }

  /**
   * 提案级 ask_first 登记：ask_first 分支 + 提案声明 confirmAction（如承诺代催
   * 「发送前会先经你确认」）时，确认文案投递后在共享存储登记待确认——
   * 用户回复「可以」经 hub resolver 回流 resolveProposalConfirmation。
   * 普通通知类 ask_first 提案不登记（投递即完成，无后续动作可批准）。
   */
  private registerProposalConfirmationIfNeeded(p: ProactiveProposal, decision: ArbitrationDecision): void {
    if (!this.deps.confirmations) return;
    if (decision.utility?.branch !== "ask_first" || !p.confirmAction) return;
    this.deps.confirmations.register({
      actorId: p.actorId,
      kind: p.kind,
      steps: [],
      rationale: p.title,
      createdAt: this.deps.nowFn?.() ?? Date.now(),
      expiresAt: (this.deps.nowFn?.() ?? Date.now()) + CONFIRMATION_TTL_MS,
      origin: "pipeline",
      proposal: p,
    });
    console.log(`[ProactivePipeline] 提案级待确认已登记 kind=${p.kind} label=${p.confirmAction.label}`);
    const registered = this.deps.confirmations.list(p.actorId).slice(-1)[0];
    if (registered) this.deps.onPendingConfirmation?.(registered);
  }

  /**
   * 提案级确认推进（hub resolver 委托入口；条目已由 hub 从共享存储取出）：
   * 批准 → onProposalApproved 落地动作 + speak 回执；拒绝静默关闭。
   */
  resolveProposalConfirmation(entry: PendingConfirmation, approved: boolean): { executed: boolean } {
    if (!approved) return { executed: false };
    const proposal =
      entry.proposal ??
      ({
        proposalId: `confirm_${entry.confirmId}`,
        actorId: entry.actorId,
        kind: entry.kind,
        tier: "must",
        importance: "medium",
        dedupKey: `confirm:${entry.confirmId}`,
        title: entry.rationale,
        summary: entry.rationale,
        evidence: [],
        createdAt: entry.createdAt,
        source: "confirm-flow",
      } as ProactiveProposal);
    try {
      this.deps.onProposalApproved?.(proposal.actionProposal ?? proposal);
    } catch (err) {
      console.log(`[ProactivePipeline] 提案批准回调失败（忽略）kind=${proposal.kind}: ${err}`);
    }
    // 回执：经 speak 兜底通道告知用户「已按确认推进」
    this.deps.speak?.({
      ...proposal,
      title: `已确认：${entry.rationale.slice(0, 40)}`,
      summary: "好的，已按你的确认推进。",
      directText: undefined,
      dedupKey: `confirm_ack:${entry.confirmId}`,
    });
    return { executed: true };
  }

  /**
   * 通知栏动作（2026-11-13「通知即界面」）：把一条**已投递**的提案重新入队，
   * 推迟到 deliverAfter 再重投一次（用户点「稍后再说」）。
   *
   * 为什么不走 submitProposal：那条路有 24h 已投递指纹去重，会把这次明确的
   * 「推迟」判成重复投递直接丢弃——用户点了「稍后再说」却再也没被提醒，
   * 是最伤信任的一种失灵。这里直接入队，绕开指纹判定。
   */
  requeueProposal(proposal: ProactiveProposal, deliverAfter: number): boolean {
    const now = this.deps.nowFn?.() ?? Date.now();
    const next: ProactiveProposal = {
      ...proposal,
      createdAt: now,
      deliverAfter,
    };
    const ok = this.store.enqueue(next);
    this.store.flush();
    return ok;
  }

  /**
   * 通知栏动作（2026-11-13）：推进一条待确认（ask_first 提案的批准/拒绝）。
   * 与用户在对话里回「可以」走的是同一条路（hub resolver → resolveProposalConfirmation），
   * 所以两条路径的语义、审计、失败处理完全一致。
   */
  resolveConfirmationByKind(
    actorId: string,
    kind: string,
    approved: boolean,
  ): { ok: boolean; message: string } {
    const store = this.deps.confirmations;
    if (!store) return { ok: false, message: "确认存储未装配" };
    const entry = store
      .list(actorId)
      .filter((e) => e.origin === "pipeline" && e.kind === kind)
      .slice(-1)[0];
    if (!entry) {
      return { ok: false, message: "这条确认已经不在了（可能已经处理过）" };
    }
    store.take(entry.confirmId);
    if (!approved) {
      // 拒绝：静默关掉 + 一句回执（不回执的话用户不知道点没点上）
      this.deps.speak?.({
        proposalId: `confirm_decline_${entry.confirmId}`,
        actorId,
        kind: entry.kind,
        tier: "must",
        importance: "medium",
        dedupKey: `confirm_decline:${entry.confirmId}`,
        title: "好，先不做",
        summary: "好的，这事先不做了。",
        evidence: [],
        createdAt: this.deps.nowFn?.() ?? Date.now(),
        source: "confirm-flow",
      });
      return { ok: true, message: "好，这事先不做了" };
    }
    const res = this.resolveProposalConfirmation(entry, true);
    return res.executed
      ? { ok: true, message: "好，已按你的确认推进" }
      : { ok: false, message: "这项暂时推进不了" };
  }

  /**
   * 必达直投通道（出口统一 2026-12-01）：已由上游决策「必须说」的内容
   * （brain speak 闭环、确认回执等）不再各自直连 WS——统一从管道出：
   * 与仲裁通道同一套 delivery 契约（done+bubbles / outcome 记账 / 动作意图），
   * 但**不走仲裁、去重、频控**（调用方已持决策权，这里只负责「说出去 + 推到位」）。
   *
   * 触达保障：
   *  - 全端都不在线 → 走离线推送主路径（attemptOfflinePush，含退避重试与对话留底）；
   *  - 桌面收到、手机离线且人不在手机上（phone_away/无信号）→ 补一次系统推送
   *    （fire-and-forget，不进待发区——内容已送达桌面，重试重投会造成双泡）。
   *
   * 返回 delivered = 是否至少送达了一台在线设备（推送不算在线送达）。
   */
  speakDirect(p: ProactiveProposal): { delivered: boolean; pushed: boolean } {
    if (this.shouldBatch(p)) {
      this.submitProposal(p);
      return { delivered: false, pushed: false };
    }
    // 必达直投通道也吃同一套出口判定（2026-12-03）：话术型主动联系（brain_speak /
    // 目标播报等）此前完全绕过频控——每来一个信号就一条。现在与管道共用 broker：
    // 重复内容直接不说；这件事在冷静期转「想法」；距上一条不够久则入队等窗口。
    // 用户自己的提醒/闹钟/critical 在 gate 内部豁免。
    const body = resolveUserFacingText(p);
    const g = this.broker.gate(p, body || p.title);
    if (g.action === "drop") {
      console.log(
        `[ProactivePipeline] 直投通道拦下重复内容（${g.reason}）kind=${p.kind} actor=${p.actorId}`,
      );
      return { delivered: false, pushed: false };
    }
    if (g.action === "idea") {
      this.broker.landAsIdea({ ...p, topicId: g.topic.topicId }, body, g.topic);
      console.log(
        `[ProactivePipeline] 直投通道转想法（${g.reason}）kind=${p.kind} actor=${p.actorId}`,
      );
      return { delivered: false, pushed: false };
    }
    if (g.action === "defer") {
      this.store.enqueue({ ...p, topicId: g.topic.topicId, mergeHold: true, deliverAfter: g.until });
      this.store.flush();
      console.log(
        `[ProactivePipeline] 直投通道缓发（${g.reason}）kind=${p.kind} actor=${p.actorId}`,
      );
      return { delivered: false, pushed: false };
    }
    p = { ...p, topicId: g.topic.topicId };
    const delivered = this.dispatch(p);
    const mobileOnline = this.deps.isMobileOnline?.(p.actorId) ?? true;
    if (delivered && mobileOnline) return { delivered, pushed: false };
    // 判定口径（2026-12-03 修正）：手机是否在线只看**WS 连接**，不再看手机状态档。
    // 手机状态（phone_active/recent）是客户端上报的、最长 30 分钟才过期；App 被杀
    // 或断网时它可能还停在 phone_active，旧逻辑据此跳过推送 → 桌面收到了、手机
    // 实际什么都没收到。WS 都断了，推送就是唯一出口，必须发。
    if (delivered) {
      // 灰区：桌面收到了，手机没收到 → 一次性补推（不重试，不进队列）
      this.coverMobilePush(p, "gray_zone");
      return { delivered, pushed: true };
    }
    // 全端离线：走完整离线推送路径（含重试 + 对话留底）
    this.attemptOfflinePush(p);
    return { delivered, pushed: true };
  }

  /**
   * 灰区一次性补推（桌面已收到、手机离线）：与 attemptOfflinePush 的区别是
   * **不碰待发区**——失败记日志即丢（与 task-completion-push 同一口径），重试
   * 会在下次仲裁时把已送达桌面的正文重投一遍。对话线程/WAL 留痕已由 dispatch
   * 成功时的 recordSpoken 完成，补推不再重复写（同一句话不落两条）。
   */
  private coverMobilePush(p: ProactiveProposal, why: string): void {
    // Called before the terminal delivery receipt; recheck the evidence before
    // starting a second-device notification.
    if (p.reviewedBatchId && p.reviewRevision && this.deps.validateReviewed?.(p) === false) return;
    const push = this.deps.mobilePush;
    if (!push || !push.hasChannel(p.actorId)) return;
    const pushText = resolveUserFacingText(p);
    if (!pushText) return;
    // 灰区补推同样先落消息行：通知正文来自冻结消息，而不是重新拼 proposal
    const persisted = this.broker.ensureMessage(p, pushText, "mobile_push");
    const body = persisted.text;
    const clock = () => this.deps.nowFn?.() ?? Date.now();
    const deliveryId = p.reviewedBatchId ? `d_${p.reviewedBatchId}` : `dc_${clock().toString(36)}_${(this.pushSeq++).toString(36)}`;
    const task = push
      .push({
        actorId: p.actorId,
        title: p.title?.trim() || "提醒",
        body,
        importance: p.importance,
        kind: p.kind,
        deliveryId,
        // 幂等键与离线必达、评审通道统一为提案身份（2026-12-10）：此前加 cover:
        // 前缀会让同一提案经「桌面收到→灰区补推」与「全端离线→必达推送」各算一个
        // 键、各推一次，就是用户看到的两个一模一样弹窗。同一件事只准推一次。
        stableKey: p.dedupKey,
        // 灰区补推：正文已在 dispatch 时写回对话线程（WAL 由本方法下方补写）
        skipChatMirror: true,
      })
      .then((result) => {
        if (!result.ok) {
          console.log(
            `[ProactivePipeline] 灰区补推失败（不重试）kind=${p.kind} why=${why} reason=${result.reason ?? ""}`,
          );
          return;
        }
        // 正文已在 dispatch 成功时由 recordSpoken 写回线程 + WAL；补推只是同一句话
        // 的第二次触达，不再重复留痕（否则聊天记录/上下文各多一条）。
        console.log(
          `[ProactivePipeline] 灰区补推已送达 kind=${p.kind} provider=${result.provider} actor=${p.actorId}`,
        );
      })
      .catch((err) => {
        console.log(`[ProactivePipeline] 灰区补推异常（不重试）kind=${p.kind}: ${err}`);
      });
    this.trackPush(task);
  }

  /** 仲裁并执行（提案已在待发区内；delivered 出队投递，deferred 更新时刻，其余出队） */
  private decide(p: ProactiveProposal, at?: number): ArbitrationDecision {
    const now = at ?? this.deps.nowFn?.() ?? Date.now();
    if (p.reviewedBatchId && ((p.expiresAt ?? Infinity) <= now || this.deps.validateReviewed?.(p) === false)) {
      this.store.take(p.dedupKey);
      this.deps.onReviewReceipt?.(p, "dropped");
      const decision: ArbitrationDecision = { proposal: p, verdict: "expired", reasonChain: ["review_evidence_invalidated"] };
      this.store.logDecision(decision);
      return decision;
    }
    // ─── 出口统一判定（2026-12-03，见 outbound-broker.ts）───
    // 已说过 / 这件事在冷静期 / 距上一条不够久 —— 三道闸只在 broker.gate 里实现一次，
    // 管道、直投通道、离线补推共用同一套语义。此前这三段逻辑散在本方法与 speakDirect
    // 两处，任何一条新链路都会漏掉其中一段。
    const body = resolveUserFacingText(p);
    const bypassGate = p.source === "topic_dismiss";
    const g = this.broker.gate(p, body || p.title, { bypassThrottle: bypassGate });
    if (g.action === "drop") {
      const decision: ArbitrationDecision = {
        proposal: { ...p, topicId: g.topic.topicId },
        verdict: "merged",
        reasonChain: [g.reason],
      };
      this.store.take(p.dedupKey);
      this.store.markDelivered(p.dedupKey, now);
      this.store.logDecision(decision);
      this.deps.onReviewReceipt?.(p, "dropped");
      if (this.deps.discovery && p.findingFingerprints?.length) {
        this.deps.discovery.settle(p.findingFingerprints, "dropped");
      }
      console.log(
        `[ProactivePipeline] 内容已说过，本次不再发送 kind=${p.kind} actor=${p.actorId} reason=${g.reason}`,
      );
      return decision;
    }
    if (g.action === "idea") {
      // 冷静期内又有新进展：不发消息、不丢弃——落「想法」面，等用户自己翻到
      this.broker.landAsIdea({ ...p, topicId: g.topic.topicId }, body || p.title, g.topic);
      const decision: ArbitrationDecision = {
        proposal: { ...p, topicId: g.topic.topicId },
        verdict: "merged",
        reasonChain: [g.reason],
      };
      this.store.take(p.dedupKey);
      this.store.markDelivered(p.dedupKey, now);
      this.store.logDecision(decision);
      this.deps.onReviewReceipt?.(p, "dropped");
      if (this.deps.discovery && p.findingFingerprints?.length) {
        this.deps.discovery.settle(p.findingFingerprints, "dropped");
      }
      console.log(
        `[ProactivePipeline] 这件事在冷静期，转想法 kind=${p.kind} actor=${p.actorId} topic=${g.topic.topicId}`,
      );
      return decision;
    }
    if (g.action === "defer") {
      const decision: ArbitrationDecision = {
        proposal: { ...p, topicId: g.topic.topicId },
        verdict: "deferred",
        reasonChain: [g.reason],
        deliverAfter: g.until,
      };
      this.store.reschedule(p.dedupKey, g.until);
      this.store.logDecision(decision);
      return decision;
    }
    if (g.action === "send") p = { ...p, topicId: g.topic.topicId };
    const decision = this.applyPhoneQuiet(
      p,
      this.applyReachGate(p, arbitrate(p, this.buildContext(p, at)), at),
      at,
    );
    this.store.logDecision(decision);
    // 提案最终去向 → 共享发现层预留结算：delivered=消费 / pending=维持预留（等真投递）/ dropped=释放
    let disposition: "delivered" | "pending" | "dropped" = "dropped";
    switch (decision.verdict) {
      case "delivered": {
        // 可解释（§3.10）：把这条消息真正经过的那道闸翻成一句人话，随正文下发
        p.why = explainTiming(p, decision.reasonChain);
        if (this.dispatch(p)) {
          this.store.take(p.dedupKey);
          this.store.markDelivered(p.dedupKey, this.deps.nowFn?.() ?? Date.now());
          this.registerProposalConfirmationIfNeeded(p, decision);
          disposition = "delivered";
          // 灰区覆盖（出口统一 2026-12-01）：投递成功 ≠ 手机收到。桌面收到、
          // 手机 WS 不在线时补一次系统推送——手机状态档可能滞后 30 分钟，不能拿它
          // 当「手机能收到」的证据（2026-12-03 修正，见 speakDirect 注释）。
          const mobileOnline = this.deps.isMobileOnline?.(p.actorId) ?? true;
          if (!mobileOnline) this.coverMobilePush(p, "decided_delivered");
        } else {
          // 竞态：仲裁时设备在线、发送时已全部掉线 → 保留待发区稍后重试（重连即达）
          this.store.reschedule(p.dedupKey, (this.deps.nowFn?.() ?? Date.now()) + DELIVERY_RETRY_MS);
          this.attemptOfflinePush(p);
          disposition = "pending";
        }
        break;
      }
      case "deferred": {
        const now = this.deps.nowFn?.() ?? Date.now();
        if (decision.reasonChain.includes("offline_wait_reconnect")) {
          // 时效信息不靠「等手机上线再补」兜底（2026-11-24 用户拍板）：离线这一刻
          // 就交给系统推送。2026-11-25 起推送失败会在内容时效内退避重试（见
          // handlePushFailure），不再一次失败就吞掉。
          this.attemptOfflinePush(p);
          disposition = "pending";
        } else if (decision.deliverAfter !== undefined) {
          // 非离线原因的延迟（通话中 / 勿扰 / 排槽窗口）仍按点重裁决——
          // 这是「挑合适时机说」的正常调度，不是「等人上线补旧账」的兜底。
          disposition = "pending";
          this.store.reschedule(p.dedupKey, decision.deliverAfter);
        }
        break;
      }
      case "silenced":
        // 效用评估后主动选择不动作（区别于 suppressed 的负反馈抑制）：出队 + 沉默日志留痕
        this.store.take(p.dedupKey);
        this.silenceLog.record({
          at: this.deps.nowFn?.() ?? Date.now(),
          actorId: p.actorId,
          kind: p.kind,
          title: p.title,
          dedupKey: p.dedupKey,
          source: p.source,
          scope: "proposal",
          netUtility: decision.utility?.netUtility ?? 0,
          riskScore: decision.utility?.riskScore ?? 0,
          valueScore: decision.utility?.valueScore ?? 0,
          reason: decision.utility?.reason ?? decision.reasonChain.join(";"),
        });
        break;
      default:
        this.store.take(p.dedupKey); // expired / suppressed / throttled：出队（原因已留痕）
        break;
    }
    if (this.deps.discovery && p.findingFingerprints?.length) {
      this.deps.discovery.settle(p.findingFingerprints, disposition);
    }
    if (p.reviewedBatchId && disposition === "delivered") this.deps.onReviewReceipt?.(p, "delivered");
    else if (p.reviewedBatchId && !["deferred", "delivered"].includes(decision.verdict)) this.deps.onReviewReceipt?.(p, "dropped");
    // Arbitration grants permission; a failed transport is still pending. The
    // batch owner must never interpret that grant as an actual delivery receipt.
    if (decision.verdict === "delivered" && disposition === "pending") {
      return { ...decision, verdict: "deferred", reasonChain: [...decision.reasonChain, "transport_pending"] };
    }
    return decision;
  }

  /**
   * 手机静默闸（2026-11-23 M1）：手机上报通话中 / 系统勿扰时，非必达提案延后重判。
   *
   * 放在 reachGate 之后：前面的闸都放行了，最后看一眼「人此刻是不是在打电话 / 开了勿扰」。
   * must 层与 critical 不受影响（日程到点、闹钟类必须到）；系统勿扰本身对这些也有自己的放行规则。
   * 不设次数上限：通话/勿扰结束即放行，长时间勿扰由提案自身 expiresAt 兜底。
   */
  private applyPhoneQuiet(
    p: ProactiveProposal,
    decision: ArbitrationDecision,
    at?: number,
  ): ArbitrationDecision {
    if (decision.verdict !== "delivered") return decision;
    if (p.tier === "must" || p.importance === "critical") return decision;
    const now = at ?? this.deps.nowFn?.() ?? Date.now();
    // 测试与旧装配可能注入只有 getPresence 的精简 presence：没有该能力 = 不设闸
    const quiet = (this.deps.presence as Partial<PresenceService>).phoneQuietReason;
    const reason = typeof quiet === "function" ? quiet.call(this.deps.presence, p.actorId, now) : null;
    if (!reason) return decision;
    return {
      proposal: p,
      verdict: "deferred",
      reasonChain: [...decision.reasonChain, `phone_quiet:${reason}`],
      deliverAfter: now + PHONE_QUIET_RETRY_MS,
    };
  }

  /**
   * 社交提案的最后一道路径判断（2026-11-19）：把期望效用决策接进管道。
   *
   * 为什么放在仲裁之后：arbiter 管的是「硬约束」（静默/离线/对话中/频控），
   * 这里管「软分寸」——用户此刻多忙、这类消息他还愿不愿意看。
   * 两者是乘法关系，不是替代关系。
   *
   * 防饿死：同一提案最多被延后 REACH_MAX_DEFERS 次，之后强制放行——
   * 「一直觉得时机不对」最后变成「永远不说」是比打扰更糟的失灵。
   */
  private applyReachGate(
    p: ProactiveProposal,
    decision: ArbitrationDecision,
    at?: number,
  ): ArbitrationDecision {
    if (decision.verdict !== "delivered") return decision;
    if (p.tier !== "social") return decision;
    // 元反馈类不能过这道闸：它是「少提这类？」的收口，被抑制掉用户就没法表达不满了
    if (p.source === "topic_dismiss") return decision;
    if (!this.deps.reachGate) return decision;

    let gate: { action: "send_now" | "defer" | "batch" | "drop"; reason: string } | null = null;
    try {
      gate = this.deps.reachGate(p);
    } catch (err) {
      // 决策层异常绝不能吞掉消息：回退到「仲裁怎么说就怎么做」
      console.log(`[ProactivePipeline] reachGate 异常（放行）kind=${p.kind}: ${err}`);
      return decision;
    }
    if (!gate || gate.action === "send_now") {
      this.reachDefers.delete(p.dedupKey);
      return decision;
    }

    const defers = this.reachDefers.get(p.dedupKey) ?? 0;
    if (defers >= REACH_MAX_DEFERS) {
      this.reachDefers.delete(p.dedupKey);
      return {
        ...decision,
        reasonChain: [...decision.reasonChain, `reach_gate:forced_send(已延后${defers}次)`],
      };
    }
    this.reachDefers.set(p.dedupKey, defers + 1);
    const now = at ?? this.deps.nowFn?.() ?? Date.now();
    const chain = [...decision.reasonChain, `reach_gate:${gate.action}:${gate.reason}`];

    if (gate.action === "drop") {
      return { proposal: p, verdict: "silenced", reasonChain: chain };
    }
    // defer / batch：管道层没有聚合出口，batch 一律按「等会儿再说」处理
    return {
      proposal: p,
      verdict: "deferred",
      reasonChain: chain,
      deliverAfter: now + REACH_GATE_RETRY_MS,
    };
  }

  /**
   * 执行投递：directText 直推全部在线设备（电脑端 + 手机端 fan-out）；无 directText 走
   * speak 兜底（装配层 → hub 直达通道模板直投，零 LLM）。投递失败（两端都不在线）
   * 返回 false，由 decide 改判重试——预算计数与 outcome 都只在真正送达后记录。
   */
  /**
   * 主动消息留痕（2026-12-03）：只在「正文确实说出去」之后调用一次。
   * 投递失败/重试/灰区补推都不该重复记（补推是同一句话的第二次触达）。
   */
  private recordSpoken(p: ProactiveProposal, text: string | undefined, messageId?: string): void {
    const body = String(text ?? "").trim();
    // 纯卡片主动消息（没有正文、只有结构化卡）同样要留痕，不能直接 return 丢掉（2026-12-19）。
    if (!body && !p.card) return;
    // 状态板（pulse 复审素材）；模型对话线程与 WAL 由对话历史落账管线统一写。
    if (body) {
      try {
        this.deps.onSpoken?.(p, body);
      } catch (err) {
        // 留痕失败不影响投递主链路（下一轮模型看不到这句话，但用户已经收到了）
        console.log(`[ProactivePipeline] 主动消息留痕失败（忽略）kind=${p.kind}: ${err}`);
      }
    }
    // 用户定调——只要这条主动消息真的说出去或留了下来（WS 气泡 / 系统弹窗 /
    // 无推送通道时的纯历史），聊天记录里就必须能翻到。同一 messageId 只落一条。
    // 指定了落账端口就走统一管线；未注入（单测/老装配）回退到直接写 WAL。
    if (this.deps.historyLanding) {
      this.deps.historyLanding.land({
        actorId: p.actorId,
        messageId: messageId ?? `proactive-${p.proposalId}`,
        text: body,
        ts: this.deps.nowFn?.() ?? Date.now(),
        source: "spoken",
        kind: p.kind,
        thread: true,
        // 卡片通道（2026-12-13）：提案带的卡随 WAL 行落盘（pushedCards），
        // 重开 App / 换设备按历史回填时卡片还在，而不是只剩一句正文。
        ...(p.card ? { walExtra: { pushedCards: [p.card] } } : {}),
      });
      return;
    }
    // WAL 聊天记录（客户端换设备 / 重装后 ?full=1 反解）
    try {
      const append =
        this.deps.transcriptAppend ??
        ((entry: TurnWalEntry) => getTurnWalService().append(entry));
      void Promise.resolve(
        append({
          ts: new Date(this.deps.nowFn?.() ?? Date.now()).toISOString(),
          actorId: p.actorId,
          userText: "",
          assistantText: body,
          messageId: messageId ?? `proactive-${p.proposalId}`,
          context: "main",
          // 卡片通道（2026-12-13）：同上，卡片随 WAL 行落盘。
          ...(p.card ? { pushedCards: [p.card] } : {}),
        }),
      ).catch((err) => {
        console.log(`[ProactivePipeline] 主动消息 WAL 留痕失败（忽略）kind=${p.kind}: ${err}`);
      });
    } catch (err) {
      console.log(`[ProactivePipeline] 主动消息 WAL 留痕异常（忽略）kind=${p.kind}: ${err}`);
    }
  }

  private dispatch(p: ProactiveProposal): boolean {
    if (p.directText) {
      // 唯一出站点（2026-12-03）：正文在 submitProposal 里已过 openMouth 闸，这里交给
      // broker —— 它做「已说过 / 冷静期 / 间隔」的最终判定、落四本账（thread / WAL /
      // 已说过 / 事由），然后才把气泡投出去。管道因此不再自己写台账。
      const committed = this.broker.commit(p, String(p.directText));
      if (!committed.ok) {
        // landed 且不需要补推 = 已被消化（重复内容 / 转想法），不是失败，别重试也别补推；
        // 需要补推（在线设备一个都没收到）则交给 decide 走离线推送升级。
        if (committed.landed && !committed.needPush) return true;
        return false;
      }
      const result = { ok: true, deliveryId: committed.deliveryId ?? "" };
      this.deps.outcomes.record({
        deliveryId: result.deliveryId,
        actorId: p.actorId,
        kind: p.kind,
        channel: "in_app",
        outcome: "delivered",
        // 用注入时钟：未回复结算按 now-r.at 算年龄，混用真实时间会让窗口判定失效
        at: this.deps.nowFn?.() ?? Date.now(),
        createdAt: this.deps.nowFn?.() ?? Date.now(),
        tier: p.tier,
        // 触点槽类别（§4.6 slotKind）：slotId 形如 tp:<actor>:<date>:<kind>，取末段
        ...(p.slotId ? { slotKind: p.slotId.split(":").pop() } : {}),
        ...(p.topicId ?? topicKeyOfProposal(p) ? { topic: p.topicId ?? topicKeyOfProposal(p) } : {}),
      });
      // 冷却记账与裁决同键：跟进类按这件事（dedupKey）记，不同事件互不占冷却
      if (p.tier === "social") this.deps.governor.record(p.actorId, p.kind, undefined, "social", p.dedupKey);
      // 每日总量计数（2026-12-03）：只算 Agent 自发消息；用户自己的提醒/闹钟不计。
      // 同一时段合并后只投递一次，因此也只计一条。时钟与裁决同源（注入时钟贯穿，
      // 否则单测/回放里「上一条什么时候说的」会和 now 差出真实时间）。
      if (!isEssentialProactive(p)) {
        this.deps.governor.recordAgentMessage(p.actorId, new Date(this.deps.nowFn?.() ?? Date.now()));
      }
      // critical 提案挂起升级链（送达 ≠ 被看到；fire-and-forget 不影响投递主链路）
      if (p.importance === "critical" && this.deps.escalate) {
        try {
          this.deps.escalate(p, result.deliveryId);
        } catch (err) {
          console.log(`[ProactivePipeline] 升级钩子失败（忽略）kind=${p.kind}: ${err}`);
        }
      }
      // 留痕（thread/WAL/台账）已由 broker.commit 完成，这里不再重复写
      return true;
    }
    this.deps.speak?.(p);
    if (p.tier === "social") this.deps.governor.record(p.actorId, p.kind, undefined, undefined, p.dedupKey);
    return true;
  }

  private buildContext(p: ProactiveProposal, at?: number): ArbiterContext {
    const now = at ?? this.deps.nowFn?.() ?? Date.now();
    const presence = this.deps.presence.getPresence(p.actorId, now);
    // 对话进行中：注入了对话时刻依赖就用它（null=从未对话，绝不算对话中）；
    // 未注入才退回设备活跃时刻（对话 ≠ 设备活跃——桌面同步会持续刷新活跃）
    const last = this.deps.lastConversationAt
      ? this.deps.lastConversationAt(p.actorId)
      : this.deps.presence.lastActivityAt(p.actorId);
    // 用户点名要的触达（提醒/闹钟/临会/critical）豁免每日总量闸
    const essential = isEssentialProactive(p);
    return {
      now,
      presence,
      essential,
      inConversation: presence === "active" && last !== null && now - last <= IN_CONVERSATION_WINDOW_MS,
      agentCanTrigger: (importance) =>
        this.deps.governor.canDeliverAgentMessage(p.actorId, importance, { essential, now: new Date(now) }),
      isSuppressed: (actorId, kind, text) => this.deps.suppression.isSuppressed(actorId, kind, text),
      // 用户活跃（在设备前）时告知频控：静默时段的低打扰消息不算惊扰（见 arbitrate）
      // tier=social：走社交类独立日预算（不和事务类抢额度，见 FrequencyGovernor）
      // identity=dedupKey：跟进类大类的冷却按「这件事」计（§3.5 限制是同一事件最多
      // 跟进 1 次，不是同一类话一天一次）——B 事件的跟进不该被 A 事件的冷却吞掉，
      // 跨事件的合并与顺延归 §3.4 的触点容量管
      socialCanTrigger: (actorId, kind, importance) =>
        this.deps.governor.canTrigger(actorId, kind, importance, undefined, {
          awake: presence === "active",
          tier: "social",
          identity: p.dedupKey,
        }),
    };
  }

  private persist(): void {
    this.store.flush();
    this.deps.outcomes.flush();
    this.spoken.flush();
    this.topics.flush();
    writeJson(`${this.deps.dataPath}/frequency.json`, this.deps.governor.snapshot());
    const actors = this.deps.exportActors?.();
    if (actors?.length) writeJson(`${this.deps.dataPath}/known-actors.json`, actors);
  }
}

export { IN_CONVERSATION_WINDOW_MS };
