// 统一主动性管道类型（架构见 docs/proactivity-architecture.md §4 L1-L5）
// 所有触发源只提交 ProactiveProposal，仲裁/投递/反馈由管道统一承担。

import type { ActionUtilityResult, AuthorizationLevel, RiskDimensions, ValueDimensions } from "./action-utility.js";

export type ProactiveImportance = "critical" | "high" | "medium" | "low";

export type PresenceState = "active" | "idle" | "offline";

/**
 * 「通知即界面」里一条按钮的**语义声明**（2026-11-19 用户拍板"选项按内容动态生成"）。
 *
 * 触发源按本条消息的真实内容声明「放哪两个按钮、按钮写什么」，通知层只渲染、不再
 * 硬编码万能三按钮。`action` 是语义角色（映射到已注册的真执行器，绝不是骗人的按钮），
 * `label` 是随内容生成的动作短语。最多两项 —— 见 MAX_NOTIFY_ACTIONS。
 */
export type ProposalNotifyOption = {
  /**
   * 通用五项（acknowledge/snooze/dismiss/approve/decline）只改主动性管道自身状态；
   * 领域动作（2026-11-23 通知闭环 M1）会真的回写业务：
   *   parcel_picked    → 台账该快递置已取件
   *   bill_settled     → 台账该账单置已处理
   *   schedule_complete→ 日程置完成
   *   schedule_snooze  → 日程推迟 delayMs 后再提醒
   *   subscription_keep   → 这一期续费不再问（只记正反馈，台账不动）
   *   subscription_cancel → 订阅台账置已退订（续费提醒卡的两个按钮，2026-12-13）
   * 领域动作必须带 ref（业务实体 id），否则映射时丢弃该项。
   */
  action:
    | "acknowledge" | "snooze" | "dismiss" | "approve" | "decline"
    | "parcel_picked" | "bill_settled" | "schedule_complete" | "schedule_snooze"
    | "subscription_keep" | "subscription_cancel";
  /** 动作短语 2–5 字，随内容动态生成（禁止「选项1 / 确定」这类无信息文案） */
  label: string;
  /** snooze / schedule_snooze：推迟的间隔 ms，缺省 30 分钟（schedule_snooze 缺省 15 分钟） */
  delayMs?: number;
  /** 领域动作的业务实体 id（台账条目 id / 日程 taskId） */
  ref?: string;
};

/** 效用评估元数据：声明了 utility 的提案在仲裁链最前面过三分支判定（方案 A/B） */
export type ProposalUtilityMeta = {
  risk: RiskDimensions;
  authorization: AuthorizationLevel;
  /** 价值维度缺省时仲裁层按重要度派生（deriveNotifyValue） */
  value?: ValueDimensions;
};

/** 一次主动提案：发现"值得主动"的唯一提交格式（提案-仲裁分离，源只举证不投递） */
export type ProactiveProposal = {
  proposalId: string;
  actorId: string;
  kind: string;
  /** must=用户点名要的事（日程/提醒/预警），绕过社交预算；social=主动社交行为 */
  tier: "must" | "social";
  importance: ProactiveImportance;
  /** 指纹去重键（如 schedule_upcoming:{taskId}:{runAt}）：待发区内同键合并 */
  dedupKey: string;
  title: string;
  /**
   * 内部事实材料（给话术层/评审层/诊断看）。
   *
   * **永远不能作为用户可见正文**：正文只认 `directText` 或 `title`，见
   * `proactivity/user-facing-text.ts`。历史上离线推送用 `directText ?? summary`
   * 取正文，导致「相关记忆：…」这类系统态素材原样弹到用户手机（2026-12）。
   */
  summary: string;
  /** 触发证据（诊断接口展示"为什么提案"） */
  evidence: string[];
  /** 现成文案：有值则零 LLM 直投；无值走 speak 闭环（现有 ProactionCortex，唯一 LLM 点） */
  directText?: string;
  createdAt: number;
  /** 最早可发时刻 ms（提前量/择时下界） */
  deliverAfter?: number;
  /** 保质期 ms：过期作废（如会议开始后"提前提醒"提案无意义） */
  expiresAt?: number;
  /**
   * 原定触发时刻 ms（2026-11-12）：到点提醒离线补推时，客户端气泡按此时间
   * 落屏（如实展示"这是几点该响的提醒"），而不是补推到达时刻。
   */
  firedAt?: number;
  /**
   * 同一时段合并的等待标记（2026-12-03）：非紧急提案先压 `mergeWindowMs`，
   * 期间攒到同 actor 的多条就一次说完。带此标记的挂起项才会被合并窗口
   * 提前取走——其他原因的延迟（择时/触达闸）不得被误并。
   */
  mergeHold?: boolean;
  /** 是否允许打断进行中的对话（critical 默认允许） */
  interruptible?: boolean;
  source: string;
  /** Immutable evidence time/identity. Re-scanning must not refresh old facts. */
  originAt?: number;
  sourceKey?: string;
  sourceVersion?: string | number;
  sourceRefs?: string[];
  /** Frozen batch output. Only the batch evaluator sets these fields. */
  reviewedBatchId?: string;
  reviewRevision?: string;
  usedFindingIds?: string[];
  usedMemoryIds?: string[];
  topicReports?: Array<{ topicId: string; summary: string }>;
  /** Original action owner, so approval never executes against an aggregate summary. */
  actionProposal?: ProactiveProposal;
  /**
   * 事由 id（2026-12-03）：这条提案属于「哪件事」。由管道在提交时解析并回写
   * （显式 goalId/taskId → subject → 正文 token 归并），生产者不必手填。
   * 出口据此做「同一件事冷静期内不重复说」，也是「上次说到哪」的索引。
   */
  topicId?: string;
  /**
   * 这条消息覆盖的多个事由（2026-12-03 简报用）：一条「顺手说几件」同时了结
   * 几件事，逐项标记已说，否则下一轮扫描又会把它们各自报一遍。
   */
  topicIds?: string[];
  /**
   * 简报本身就是批处理结果：不再二次压同一时段合并窗口（否则排队两次）。
   * 全局间隔与每日上限仍然生效。
   */
  mergeHoldExempt?: boolean;
  /**
   * 共享发现层共同键（2026-10-19）：本提案"属于哪个主题"（目标=goalId，
   * 其余=主体词）。直达通道据此在开口前读走其它层的同主题发现（预留，不拼正文）。
   */
  subject?: string;
  /** 是否在请用户拍板（是则不参与跨源重复降档） */
  needsUser?: boolean;
  /**
   * 本次开口从共享发现层读走的 finding 指纹（composeBeforeOpen 预留所得）。
   * 随提案持久化：deferred 挂起后真的投递出去（flushDue 重裁决 delivered）才能结算
   * 成消费，被丢弃则释放回总线。管道 decide 依提案最终去向结算，调用方无需关心。
   */
  findingFingerprints?: string[];
  /** 代办结果详情（仅 action.* 提案）：键值对形式（商品/金额/渠道...），
   * 投递成功后随提案落入助手动态台账，客户端详情浮层直接展示 */
  detail?: Record<string, string>;
  /** 效用评估输入（方案 A/B）：缺省不评估，既有提案仲裁行为不变 */
  utility?: ProposalUtilityMeta;
  /** 提案级确认（ask_first）：确认文案投递后登记待确认，批准回调 onProposalApproved */
  confirmAction?: { label: string };
  /**
   * 提案自带的「需要你拍板」按钮（2026-11-19 用户拍板：按内容动态生成，最多两个）。
   * 有值 → 通知层直接渲染这两项；无值 → 通知层按 confirmAction 走通用默认。
   * 每项 action 必须映射到 notification-actions 里已注册的真执行器。
   */
  notifyOptions?: ProposalNotifyOption[];
  /**
   * 提案自带的**结构化卡**（2026-12-13 卡片通道）：手机端在对话里把这张卡渲染在
   * 正文下方，与「通知即界面」的按钮同一个真相源。
   *
   * 此前渲染协议早就支持在 done 帧里附带结构化卡（`buildRenderEnvelope` 的
   * `pushedCards`），只是投递出口没把提案上的卡传下去——带卡片的通知类消息
   * 到了手机端只剩文字。现在 deliver-service → buildAssistantTurnFrames
   * → done.pushedCards 一路透传。形状就是工具卡的那套（必须有 `cardType`）。
   */
  card?: Record<string, unknown>;
  /**
   * 声明「这条没有可拍板的事，别用默认双按钮兜底」（2026-11-23）。
   *
   * 不设这个开关时，`notifyOptions` 为空会回退到「知道了 / 稍后再说」——
   * 对纯告知/闲聊类提案，这是两个按了也不改变任何状态的假按钮（用户实拍：
   * 「还去吗？」配「知道了/稍后再说」）。触发源确认自己给不出真动作时置 true，
   * 通知层就不渲染动作行（通知照发，只是没有按钮）。
   */
  suppressDefaultActions?: boolean;
  /**
   * 定向投递（2026-10-13）：缺省 = 全部在线设备 fan-out（旧行为）；声明为
   * "mobile" 时投递只面向手机端——桌面在线不构成对手机的送达，也不让桌面
   * 收到重复通知（到点提醒的手机离线补达用：挂起待手机重连 / 升级手机推送）。
   */
  targetDeviceClass?: "mobile" | "desktop";
  /**
   * 触点计划落点（2026-11-23 §3.4）：非紧急候选被排进某个 slot 时记下槽位 id，
   * `deliverAfter` 同步推到该槽位的窗口起点。有值 = 这条是「到点合并说」的，
   * 管道 flush 时同槽位的候选合成一次投递；无值 = 走的仍是即时通道。
   */
  slotId?: string;
  /**
   * 「为什么现在告诉我」（§3.10 可解释）：由 reasonChain 翻出的一句人话，
   * 随消息下发客户端做长按详情；管道裁决出 delivered 时写入，别处不要手填。
   */
  why?: string;
  /**
   * 家庭模式字段预留（§11.1，本期不出 UI、不加分支逻辑）：
   * `householdId` 归属家庭空间（默认 null=个人）；`targetActorId` 代他人时的实际
   * 收件人（≠ actorId 即「帮家人设提醒」，只是业务字段，不参与身份裁决）；
   * `scope` 可见范围。投递/记录侧原样透传，读取方现在都不该依赖它们有值。
   */
  householdId?: string | null;
  targetActorId?: string;
  scope?: "private" | "household";
};

export type ProposalVerdict =
  | "delivered"
  | "deferred"
  | "merged"
  | "suppressed"
  | "silenced"
  | "throttled"
  | "expired"
  | "dropped";

/** 一次触达的生命周期结果（delivered 为初始态，由客户端回传更新） */
export type ProactiveOutcome =
  | "delivered"
  | "viewed"
  | "accepted"
  | "dismissed"
  | "snoozed"
  | "ignored"
  | "replied";

/**
 * 触达通道：
 *  - in_app：两端在线 WS fan-out 直推
 *  - mobile_push：两端离线时所有 tier 一律走手机系统推送（2026-11-23 放宽）
 *  - history：两端离线且没有推送通道（非华为设备未接入 HMS）时没有通知外壳，
 *    消息只写进对话线程/WAL，用户打开 App 从聊天记录里看到（2026-12-13）
 *  （offline_inbox 站内信兜底已彻底删除：站内信职责是后台/运营→用户的平台
 *    消息/更新通知，不承载聊天式提醒）
 */
export type DeliveryChannel = "in_app" | "mobile_push" | "history";

/** 仲裁结果（决策链可解释：verdict + 每步原因） */
export type ArbitrationDecision = {
  proposal: ProactiveProposal;
  verdict: ProposalVerdict;
  reasonChain: string[];
  deliverAfter?: number;
  /** 效用评估结果（声明了 utility 的提案附带；silenced 判定的留痕数据源） */
  utility?: ActionUtilityResult;
};
