// 统一出口（OutboundBroker）—— 系统里唯一允许「主动说一句话」的地方。
//
// 为什么需要它（2026-12-03 决策，对齐 Meta Muse 的「一个主聊天 + 消息即历史」）：
//   之前有 5 条出站路径（管道投递 / hub.submitIntent / speakDirect / 任务完成推送 /
//   离线事件镜像），频控规则散在 3 处且各不相同。结果是：管道里写好的间隔闸、
//   内容去重、已发送台账，总有另一条路绕过去——用户 11 分钟收到 3 条、同一件事
//   9 分钟说两遍，都是这么来的。
//
// 这个类把「一次开口」收敛成三步，且只有这三步：
//   gate()          —— 状态判定：这句话说过没有？这件事在冷静期吗？距上一条够久吗？
//   commit()        —— 投递 + 落账：对话线程、WAL、已说过台账、事由账本同一时刻写。
//   markDelivered() —— 离线推送成功时补记（同一套账，只是通道不同）。
//
// 三个不变量（改实现也不能破）：
//   I1 任何模块都不许直接调 trySend / mobilePush / inbox —— 只能进 gate/commit。
//   I2 落账先于「通知」外发：通知栏里出现的每一条，历史里一定翻得到。
//   I3 同 topic 在冷静期内不再主动开口，新进展转「想法」，不丢弃。
import type { FrequencyGovernor } from "./frequency-governor.js";
import type { ProactiveProposal } from "./pipeline-types.js";
import type { SpokenLedger } from "./spoken-ledger.js";
import type { TopicState, TopicStore } from "./topic-store.js";
import { createHash } from "node:crypto";
import { isMaterialAsBody } from "./user-facing-text.js";
import type { MessageOutbox, OutboxChannel } from "./message-outbox.js";

/** 出口判定结果：一条提案此刻该「说」「等」「只记成想法」还是「丢掉」 */
export type GateResult =
  | { action: "send"; topic: TopicState; messageId: string; retry?: boolean }
  | { action: "defer"; until: number; reason: string; topic: TopicState }
  | { action: "idea"; reason: string; topic: TopicState }
  | { action: "drop"; reason: string; topic: TopicState };

export type BrokerCommitResult = {
  /** 真的投递到至少一个在线设备 */
  ok: boolean;
  /** 已被出口消化（重复/想法），调用方不要再重试 */
  landed: boolean;
  reason: string;
  messageId?: string;
  topicId?: string;
  deliveryId?: string;
  /** 在线设备没收到，需要转离线推送 */
  needPush?: boolean;
};

export type OutboundBrokerDeps = {
  governor: FrequencyGovernor;
  topics: TopicStore;
  spoken: SpokenLedger;
  now: () => number;
  /**
   * 消息 outbox（2026-12-11）：先持久化消息行，再通知。未注入 = 回退旧行为
   * （单测/老装配仍可跑，但生产必须注入）。
   */
  outbox?: MessageOutbox;
  /** 投递到在线设备（WS fan-out / 对话气泡）；失败 ok=false */
  deliverWs: (p: ProactiveProposal, text: string) => { ok: boolean; deliveryId?: string };
  /** 该 actor 有没有手机推送通道（决定「没送到」是补推还是直接挂起） */
  hasPushChannel: (actorId: string) => boolean;
  /** 落账：对话线程 + turn WAL（唯一留痕入口，由管道提供） */
  onCommitted: (p: ProactiveProposal, text: string, messageId: string) => void;
  /** 不够格打扰的发现：落「想法 / 动态」，而不是丢 */
  onIdea?: (p: ProactiveProposal, text: string, topic: TopicState) => void;
  /** 用户自己的提醒/闹钟/critical：跳过冷静期与间隔闸（但仍记账、仍去重） */
  isEssential: (p: ProactiveProposal) => boolean;
};

/** 归一化正文：去空白与标点，用于算 messageId（同一句话重试得到同一个 id） */
function normalizeForId(text: string): string {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "")
    .slice(0, 240);
}

export class OutboundBroker {
  constructor(private readonly deps: OutboundBrokerDeps) {}

  messageIdOf(p: ProactiveProposal, text: string, topicId: string): string {
    // batch id 是一次评审的追踪 id，不能成为消息身份：模型失败、进程重启或
    // 离线重试都可能创建新的 batch。评审消息必须锚在事实 finding/version 上，
    // 这样同一批事实只对应一个冻结消息，重试只补通知。
    const reviewedEvidence = p.reviewedBatchId && (p.usedFindingIds?.length || p.findingFingerprints?.length)
      ? [
          ...(p.usedFindingIds ?? []).slice().sort(),
          ...(p.findingFingerprints ?? []).slice().sort(),
          p.sourceVersion ?? "",
        ].join("|")
      : "";
    const h = createHash("sha1")
      .update(`${p.actorId}|${topicId}|${p.kind}|${reviewedEvidence || p.dedupKey}|${reviewedEvidence ? "review" : normalizeForId(text)}`)
      .digest("hex")
      .slice(0, 16);
    return `pm_${h}`;
  }

  /** 解析/创建事由（诊断与提案回写都用它） */
  resolveTopic(p: ProactiveProposal, text: string): TopicState {
    return this.deps.topics.resolve({
      actorId: p.actorId,
      text: String(text ?? "").trim() || p.summary,
      explicitTopicId: p.topicId,
      subject: p.subject,
      at: this.deps.now(),
    });
  }

  /**
   * 出口判定（纯判定，不改状态）。
   * 顺序有讲究：先说过的（内容级）→ 再是这件事的冷静期 → 最后才是全局间隔。
   * 前两者是「不该说这件事」，后者是「现在不适合说任何事」，理由链要分得清。
   */
  gate(p: ProactiveProposal, text: string, opts?: { bypassThrottle?: boolean }): GateResult {
    void opts;
    const now = this.deps.now();
    const body = String(text ?? "").trim();
    const topic = this.resolveTopic(p, body);
    const messageId = this.messageIdOf(p, body, topic.topicId);

    // 2026-12-05 用户定调「硬闸全拆，只留去重」：话题冷静期与全局最小间隔
    // 都不再拦消息。唯一保留的是「这句话是不是已经说过」——同 dedupKey /
    // 同 messageId / 正文在说同一件事，三条都指向已说过台账。
    const seen = this.deps.spoken.hasSpoken(p.actorId, messageId, body, now, undefined, topic.topicId);
    if (seen.spoken) {
      // 同一条消息（same_key）已经落库、但还没有任何通道把它通知到用户手里
      // （上一轮 WS 没送到、推送失败）——这不是「说过了别再说」，而是「消息在，
      // 通知还欠着」。放行重发通知，由 commit 只补通知、不重复落账。
      // 已经通知到过的同一条消息，以及同 topic 的别的内容，仍然拦下。
      const ownMessageStillUndelivered = seen.reason === "same_key" && !this.wasDelivered(messageId);
      if (ownMessageStillUndelivered) return { action: "send", topic, messageId, retry: true };
      return { action: "drop", reason: `already_spoken:${seen.reason}`, topic };
    }
    return { action: "send", topic, messageId };
  }

  /** 不够格开口 → 记进事由账本 + 想法面板（不丢、也不再往待发区塞） */
  landAsIdea(p: ProactiveProposal, text: string, topic: TopicState): void {
    this.deps.topics.noteUnspoken(topic.topicId, this.deps.now());
    try {
      this.deps.onIdea?.(p, text, topic);
    } catch (err) {
      console.log(`[OutboundBroker] 想法落库失败（忽略）kind=${p.kind}: ${err}`);
    }
    this.deps.topics.flush();
  }

  /**
   * 开口。顺序：先落账 → 再投递。落账包含 thread / WAL / 已说过台账 / 事由账本，
   * 通知与推送只是这条消息的外壳；无论外壳发不发得出去，消息都已经存在于历史里。
   */
  commit(p: ProactiveProposal, text: string): BrokerCommitResult {
    const body = String(text ?? "").trim();
    // 事实/表达分离的最后一道闸：没有 directText 却把 summary 当正文送进来，
    // 说明上游还在用「内部材料当话术」。宁可不发，也不把系统态素材弹给用户。
    if (isMaterialAsBody(p, body)) {
      return { ok: false, landed: true, reason: "material_not_rendered" };
    }
    const g = this.gate(p, body);
    if (g.action === "drop") {
      return { ok: false, landed: true, reason: g.reason, topicId: g.topic.topicId };
    }
    if (g.action === "idea") {
      this.landAsIdea(p, body, g.topic);
      return { ok: false, landed: true, reason: g.reason, topicId: g.topic.topicId };
    }
    if (g.action === "defer") return { ok: false, landed: false, reason: g.reason, topicId: g.topic.topicId };

    const { messageId, topic } = g;
    // I1：先落消息行，再通知。通道拿到的正文就是这条消息的冻结文本。
    const record = this.deps.outbox?.record({
      messageId,
      actorId: p.actorId,
      topicId: topic.topicId,
      kind: p.kind,
      title: p.title,
      text: body,
      importance: p.importance,
      proposalId: p.proposalId,
      channel: "in_app",
      createdAt: this.deps.now(),
      ...(p.expiresAt !== undefined ? { expiresAt: p.expiresAt } : {}),
    });
    const frozenBody = record?.text ?? body;
    const hasPushChannel = this.deps.hasPushChannel(p.actorId);
    // 先落库，再通知（2026-12-13，对齐主流 IM「消息与通知分离」）：对话线程、
    // WAL、已说过台账、事由账本在投递之前落账。通知（WS 气泡 / 系统弹窗）只是
    // 这条消息的外壳——外壳发不出去，消息本身仍然存在，用户打开 App 就能看到。
    // 同一条消息的重试（上一轮通知失败）不再重复落账，只重发通知。
    if (g.action === "send" && !g.retry) this.markCommitted(p, frozenBody, messageId, topic);
    const sent = this.deps.deliverWs(p, frozenBody);
    if (sent.ok) {
      this.noteDelivered(messageId);
      this.deps.outbox?.markDelivered(messageId, {
        channel: "in_app",
        ...(sent.deliveryId ? { deliveryId: sent.deliveryId } : {}),
      });
    } else {
      // 消息行如实标注：有推送通道 = 等离线推送补通知；没有通道 = 只留历史
      this.deps.outbox?.markAttempt(
        messageId,
        "in_app",
        sent.deliveryId,
        hasPushChannel ? "ws_unavailable" : "no_channel:history_only",
      );
    }
    return {
      ok: sent.ok,
      landed: true,
      reason: sent.ok ? "delivered" : hasPushChannel ? "need_push" : "no_channel",
      messageId,
      topicId: topic.topicId,
      ...(sent.deliveryId ? { deliveryId: sent.deliveryId } : {}),
      needPush: !sent.ok && hasPushChannel,
    };
  }

  /**
   * 给即将走系统推送的提案落消息行（I1）。返回冻结后的正文与身份；
   * 推送通道必须用返回的 text，而不是再从 proposal 拼一次。
   */
  ensureMessage(
    p: ProactiveProposal,
    text: string,
    channel: OutboxChannel,
  ): { messageId: string; topicId: string; text: string } {
    const body = String(text ?? "").trim();
    const topic = this.resolveTopic(p, body);
    const messageId = this.messageIdOf(p, body, topic.topicId);
    const record = this.deps.outbox?.record({
      messageId,
      actorId: p.actorId,
      topicId: topic.topicId,
      kind: p.kind,
      title: p.title,
      text: body,
      importance: p.importance,
      proposalId: p.proposalId,
      channel,
      createdAt: this.deps.now(),
      ...(p.expiresAt !== undefined ? { expiresAt: p.expiresAt } : {}),
    });
    return { messageId, topicId: topic.topicId, text: record?.text ?? body };
  }

  /**
   * 没有任何触达通道时的留痕（2026-12-13，对齐主流 IM「消息与通知分离」）：
   * WS 一台在线设备都没送到、也没有手机推送通道（非华为设备未接入 HMS /
   * token 未注册 / provider 未配置）——通知这个「外壳」发不出去，但消息本身
   * 不能丢。对话线程、WAL、已说过台账、事由账本照常落账，用户下次打开 App
   * 从聊天记录里看到这条。
   *
   * 同 messageId 已记过账（same_key）则不再重复落，保证同一句话只进历史一条。
   */
  landAsHistory(p: ProactiveProposal, text: string): { messageId: string; topicId: string } {
    const body = String(text ?? "").trim();
    const topic = this.resolveTopic(p, body);
    const messageId = this.messageIdOf(p, body, topic.topicId);
    if (isMaterialAsBody(p, body)) return { messageId, topicId: topic.topicId };
    const record = this.deps.outbox?.record({
      messageId,
      actorId: p.actorId,
      topicId: topic.topicId,
      kind: p.kind,
      title: p.title,
      text: body,
      importance: p.importance,
      proposalId: p.proposalId,
      channel: "in_app",
      createdAt: this.deps.now(),
      ...(p.expiresAt !== undefined ? { expiresAt: p.expiresAt } : {}),
    });
    const frozenBody = record?.text ?? body;
    // 消息行如实标注：没有任何通道送达，正文只存在于历史里
    this.deps.outbox?.markAttempt(messageId, "in_app", undefined, "no_channel:history_only");
    const seen = this.deps.spoken.hasSpoken(p.actorId, messageId, frozenBody, this.deps.now(), undefined, topic.topicId);
    if (!(seen.spoken && seen.reason === "same_key")) {
      this.markCommitted(p, frozenBody, messageId, topic);
    }
    return { messageId, topicId: topic.topicId };
  }

  /** 推送失败：记一次通道尝试（正文保持冻结，重试不换说法）。 */
  notePushAttempt(p: ProactiveProposal, text: string, deliveryId: string, error: string): void {
    const topic = this.resolveTopic(p, String(text ?? "").trim());
    const messageId = this.messageIdOf(p, String(text ?? "").trim(), topic.topicId);
    this.deps.outbox?.markAttempt(messageId, "mobile_push", deliveryId, error);
  }

  /** 离线推送成功后的补记（与 commit 同一套账；已记过则只补通道侧事实） */
  markDelivered(p: ProactiveProposal, text: string): { messageId: string; topicId: string } {
    const body = String(text ?? "").trim();
    const topic = this.resolveTopic(p, body);
    const messageId = this.messageIdOf(p, body, topic.topicId);
    if (isMaterialAsBody(p, body)) return { messageId, topicId: topic.topicId };
    const record = this.deps.outbox?.record({
      messageId,
      actorId: p.actorId,
      topicId: topic.topicId,
      kind: p.kind,
      title: p.title,
      text: body,
      importance: p.importance,
      proposalId: p.proposalId,
      channel: "mobile_push",
      createdAt: this.deps.now(),
      ...(p.expiresAt !== undefined ? { expiresAt: p.expiresAt } : {}),
    });
    const frozenBody = record?.text ?? body;
    this.noteDelivered(messageId);
    this.deps.outbox?.markDelivered(messageId, { channel: "mobile_push" });
    const seen = this.deps.spoken.hasSpoken(p.actorId, messageId, frozenBody, this.deps.now(), undefined, topic.topicId);
    if (!(seen.spoken && seen.reason === "same_key")) {
      this.markCommitted(p, frozenBody, messageId, topic);
    }
    return { messageId, topicId: topic.topicId };
  }

  /** 本进程内已经送达过的消息（任一通道收到即算）；与消息行状态一起判断「是否还需要补通知」。 */
  private readonly deliveredMessageIds = new Set<string>();

  private noteDelivered(messageId: string): void {
    this.deliveredMessageIds.add(messageId);
    if (this.deliveredMessageIds.size > 2_000) {
      const oldest = this.deliveredMessageIds.values().next().value;
      if (oldest !== undefined) this.deliveredMessageIds.delete(oldest);
    }
  }

  private wasDelivered(messageId: string): boolean {
    return (
      this.deliveredMessageIds.has(messageId) ||
      this.deps.outbox?.get(messageId)?.state === "delivered"
    );
  }

  private markCommitted(p: ProactiveProposal, body: string, messageId: string, topic: TopicState): void {
    const at = this.deps.now();
    try {
      this.deps.spoken.record({ actorId: p.actorId, key: messageId, text: body, at, topicId: topic.topicId });
      this.deps.spoken.flush();
    } catch (err) {
      console.log(`[OutboundBroker] 已说过台账写入失败（忽略）kind=${p.kind}: ${err}`);
    }
    try {
      this.deps.topics.recordSpoken({ topicId: topic.topicId, messageId, text: body, at });
      // 一份简报覆盖的每件事都要各自了结，否则下一轮扫描又各报一遍
      for (const id of p.topicIds ?? []) {
        if (id === topic.topicId) continue;
        if (this.deps.topics.get(id)?.actorId !== p.actorId) continue;
        const summary = p.topicReports?.find((r) => r.topicId === id)?.summary ?? body;
        this.deps.topics.recordSpoken({ topicId: id, messageId, text: summary, at });
      }
      this.deps.topics.flush();
    } catch (err) {
      console.log(`[OutboundBroker] 事由账本写入失败（忽略）kind=${p.kind}: ${err}`);
    }
    try {
      this.deps.onCommitted(p, body, messageId);
    } catch (err) {
      console.log(`[OutboundBroker] 历史留痕失败（忽略）kind=${p.kind}: ${err}`);
    }
  }
}
