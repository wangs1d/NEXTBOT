// 主动消息 outbox（2026-12-11，对齐 Muse「消息即历史，通知只是外壳」）。
//
// 不变量：
//   I1 先持久化消息，再通知。任何通道（WS / 手机推送）拿到的正文都来自这条消息行，
//      不允许各通道自己从 proposal 重新拼正文。
//   I2 正文冻结。同一 messageId 重试/补推永远用第一次落库的文本——失败重试不能
//      换一套说法（用户会收到两条措辞不同的同一件事）。
//   I3 通知与历史同源。messageId 是唯一身份；deliveryId 只是这一次通道尝试。
//
// 存储用原子写 JSON（data/proactivity/outbox.json），与仓库其它状态文件同一套策略；
// 单用户量级足够，且不引入新的数据库迁移面。

import { readJson, writeJson } from "../kernel/json-store.js";
import type { ProactiveImportance } from "./pipeline-types.js";

export type OutboxChannel = "in_app" | "mobile_push";
export type OutboxState = "pending" | "delivered" | "failed";

export type OutboxRecord = {
  messageId: string;
  actorId: string;
  topicId: string;
  kind: string;
  title: string;
  /** 冻结的用户可见正文（只来自 directText/title，绝不来自 summary） */
  text: string;
  importance: ProactiveImportance;
  proposalId?: string;
  /** 最近一次尝试的通道 */
  channel: OutboxChannel;
  state: OutboxState;
  attempts: number;
  createdAt: number;
  updatedAt: number;
  deliveredAt?: number;
  expiresAt?: number;
  deliveryId?: string;
  lastError?: string;
};

export type OutboxRecordInput = {
  messageId: string;
  actorId: string;
  topicId: string;
  kind: string;
  title?: string;
  text: string;
  importance: ProactiveImportance;
  proposalId?: string;
  channel: OutboxChannel;
  createdAt?: number;
  expiresAt?: number;
};

type Shape = { version: 1; messages: OutboxRecord[] };

/** 消息行保留期：交付后 7 天（诊断/追溯够用，不把文件撑大） */
const DELIVERED_TTL_MS = 7 * 24 * 3600_000;
/** 未交付消息最长保留 48h（与 ProposalStore 的僵尸清理同口径） */
const PENDING_TTL_MS = 48 * 3600_000;
const MAX_RECORDS = 500;

export class MessageOutbox {
  private records: OutboxRecord[] = [];
  private dirty = false;
  private readonly nowFn: () => number;

  constructor(
    private readonly path?: string,
    opts: { nowFn?: () => number } = {},
  ) {
    this.nowFn = opts.nowFn ?? Date.now;
    if (!path) return;
    const raw = readJson<Shape>(path, { version: 1, messages: [] });
    this.records = Array.isArray(raw.messages) ? raw.messages.filter(isRecord) : [];
    // 启动即裁掉过期项：未交付 48h / 已交付 7 天
    this.trim(this.nowFn());
  }

  /**
   * 落一条消息（幂等）。已存在时**不覆盖正文**——冻结语义是 I2 的全部意义。
   * 返回最终生效的记录（首次落库那一版）。
   */
  record(input: OutboxRecordInput): OutboxRecord {
    const existing = this.get(input.messageId);
    if (existing) {
      existing.updatedAt = this.nowFn();
      this.dirty = true;
      this.flush();
      return existing;
    }
    const now = this.nowFn();
    const record: OutboxRecord = {
      messageId: input.messageId,
      actorId: input.actorId,
      topicId: input.topicId,
      kind: input.kind,
      title: String(input.title ?? ""),
      text: String(input.text ?? "").trim(),
      importance: input.importance,
      ...(input.proposalId ? { proposalId: input.proposalId } : {}),
      channel: input.channel,
      state: "pending",
      attempts: 0,
      createdAt: input.createdAt ?? now,
      updatedAt: now,
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
    };
    this.records.push(record);
    this.trim(now);
    this.dirty = true;
    this.flush();
    return record;
  }

  get(messageId: string): OutboxRecord | undefined {
    return this.records.find((r) => r.messageId === messageId);
  }

  /** 标记某次通道尝试（失败可重试）；不改正文。 */
  markAttempt(messageId: string, channel: OutboxChannel, deliveryId?: string, error?: string): void {
    const r = this.get(messageId);
    if (!r) return;
    r.channel = channel;
    r.attempts += 1;
    r.updatedAt = this.nowFn();
    if (deliveryId) r.deliveryId = deliveryId;
    if (error) r.lastError = error.slice(0, 300);
    if (r.state === "delivered") return;
    r.state = "pending";
    this.dirty = true;
    this.flush();
  }

  markDelivered(messageId: string, opts: { channel?: OutboxChannel; deliveryId?: string; at?: number } = {}): void {
    const r = this.get(messageId);
    if (!r) return;
    const at = opts.at ?? this.nowFn();
    r.state = "delivered";
    r.deliveredAt = at;
    r.updatedAt = at;
    if (opts.channel) r.channel = opts.channel;
    if (opts.deliveryId) r.deliveryId = opts.deliveryId;
    delete r.lastError;
    this.dirty = true;
    this.flush();
  }

  markFailed(messageId: string, error: string): void {
    const r = this.get(messageId);
    if (!r) return;
    r.state = "failed";
    r.lastError = error.slice(0, 300);
    r.updatedAt = this.nowFn();
    this.dirty = true;
    this.flush();
  }

  /** 诊断：最近 N 条（含已交付） */
  snapshot(limit = 50): OutboxRecord[] {
    return [...this.records].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, limit);
  }

  stats(): { total: number; pending: number; delivered: number; failed: number } {
    return {
      total: this.records.length,
      pending: this.records.filter((r) => r.state === "pending").length,
      delivered: this.records.filter((r) => r.state === "delivered").length,
      failed: this.records.filter((r) => r.state === "failed").length,
    };
  }

  flush(): void {
    if (!this.path || !this.dirty) return;
    writeJson(this.path, { version: 1, messages: this.records });
    this.dirty = false;
  }

  private trim(now: number): void {
    this.records = this.records.filter((r) => {
      if (r.state === "delivered") return now - (r.deliveredAt ?? r.updatedAt) <= DELIVERED_TTL_MS;
      return now - r.createdAt <= PENDING_TTL_MS;
    });
    if (this.records.length > MAX_RECORDS) {
      this.records.sort((a, b) => a.updatedAt - b.updatedAt);
      this.records = this.records.slice(this.records.length - MAX_RECORDS);
    }
  }
}

function isRecord(v: unknown): v is OutboxRecord {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.messageId === "string" &&
    typeof o.actorId === "string" &&
    typeof o.text === "string" &&
    typeof o.state === "string"
  );
}
