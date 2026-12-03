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

/** 出口判定结果：一条提案此刻该「说」「等」「只记成想法」还是「丢掉」 */
export type GateResult =
  | { action: "send"; topic: TopicState; messageId: string }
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
    const h = createHash("sha1")
      .update(`${p.actorId}|${topicId}|${normalizeForId(text)}`)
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
    const now = this.deps.now();
    const body = String(text ?? "").trim();
    const topic = this.resolveTopic(p, body);
    const messageId = this.messageIdOf(p, body, topic.topicId);
    const essential = this.deps.isEssential(p) || opts?.bypassThrottle === true;
    // 简报是把一批事由合成的一条消息，它自己的容器事由不参与冷静期
    // （否则当天第二条简报会被自己拦掉）；被覆盖的事由在 markCommitted 里逐项记账。
    const coolingExempt = p.kind === "briefing";

    // 1) 已经说过：同 dedupKey / 同 messageId / 正文在说同一件事（跨重启）
    const seen = this.deps.spoken.hasSpoken(p.actorId, messageId, body, now, undefined, topic.topicId);
    if (seen.spoken) {
      return { action: "drop", reason: `already_spoken:${seen.reason}`, topic };
    }
    if (!essential && !coolingExempt) {
      // 2) 这件事的冷静期：默认 7 天内只主动提一次（用户追问走聊天回复，不在此列）
      const cooling = this.deps.topics.coolingRemaining(topic.topicId, now);
      if (cooling > 0) {
        return { action: "idea", reason: `topic_cooling:${Math.ceil(cooling / 3_600_000)}h`, topic };
      }
      // 3) 全局最小间隔：上一条自发消息还没过合并窗口
      const gap = this.deps.governor.agentGapRemainingMs(p.actorId, new Date(now));
      if (gap > 0) {
        return { action: "defer", until: now + gap, reason: `agent_gap:${Math.ceil(gap / 60_000)}m`, topic };
      }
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
   * 开口。顺序：先确认有通道（否则挂起，不留幽灵历史）→ 投递 → 落账。
   * 落账包含 thread / WAL / 已说过台账 / 事由账本；通知与推送只是这条消息的外壳。
   */
  commit(p: ProactiveProposal, text: string): BrokerCommitResult {
    const body = String(text ?? "").trim();
    const g = this.gate(p, body);
    if (g.action === "drop") return { ok: false, landed: true, reason: g.reason, topicId: g.topic.topicId };
    if (g.action === "idea") {
      this.landAsIdea(p, body, g.topic);
      return { ok: false, landed: true, reason: g.reason, topicId: g.topic.topicId };
    }
    if (g.action === "defer") return { ok: false, landed: false, reason: g.reason, topicId: g.topic.topicId };

    const { messageId, topic } = g;
    const sent = this.deps.deliverWs(p, body);
    if (!sent.ok && !this.deps.hasPushChannel(p.actorId)) {
      // 没有任何通道：不落幽灵历史（否则用户回来看到一条自己从没被通知过的消息）
      return { ok: false, landed: false, reason: "no_channel", messageId, topicId: topic.topicId };
    }
    this.markCommitted(p, body, messageId, topic);
    return {
      ok: sent.ok,
      landed: true,
      reason: sent.ok ? "delivered" : "need_push",
      messageId,
      topicId: topic.topicId,
      ...(sent.deliveryId ? { deliveryId: sent.deliveryId } : {}),
      needPush: !sent.ok,
    };
  }

  /** 离线推送成功后的补记（与 commit 同一套账；已记过则只补通道侧事实） */
  markDelivered(p: ProactiveProposal, text: string): { messageId: string; topicId: string } {
    const body = String(text ?? "").trim();
    const topic = this.resolveTopic(p, body);
    const messageId = this.messageIdOf(p, body, topic.topicId);
    const seen = this.deps.spoken.hasSpoken(p.actorId, messageId, body, this.deps.now(), undefined, topic.topicId);
    if (!(seen.spoken && seen.reason === "same_key")) {
      this.markCommitted(p, body, messageId, topic);
    }
    return { messageId, topicId: topic.topicId };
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
        this.deps.topics.recordSpoken({ topicId: id, messageId, text: body, at });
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
