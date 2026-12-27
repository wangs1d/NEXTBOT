import { createHash } from "node:crypto";

import { getDailyJournalService } from "./daily-journal-service.js";
import { getTurnWalService } from "./turn-wal-service.js";

/** 跨端同步记录（按天全量或增量上送）。 */
export type ChatSyncRecord = {
  actorId: string;
  day: string;
  messages: Array<{
    role: "user" | "assistant" | "system";
    text: string;
    messageId: string;
    timestamp: string;
  }>;
  clientTimestamp: string;
  serverReceivedAt: string;
};

export type ChatSyncConfig = {
  enabled: boolean;
  maxMessagesPerSync: number;
  retentionDays: number;
  autoSyncIntervalMs: number;
};

const DEFAULT_CONFIG: ChatSyncConfig = {
  enabled: true,
  maxMessagesPerSync: 500,
  retentionDays: 30,
  autoSyncIntervalMs: 5 * 60_000,
};

type CanonicalSyncedTurn = {
  actorId: string;
  messageId: string;
  timestamp: number;
  userText: string;
  assistantText: string;
};

function messageIdentity(
  actorId: string,
  message: ChatSyncRecord["messages"][number],
  index: number,
): string {
  if (message.messageId?.trim()) return message.messageId.trim();
  const digest = createHash("sha1")
    .update(`${actorId}|${message.role}|${message.text}|${message.timestamp}|${index}`)
    .digest("hex")
    .slice(0, 20);
  return `client-sync-${digest}`;
}

/** 将客户端消息流归并成真实对话轮次，禁止把 user/assistant 拆成两条独立记忆。 */
export function chatSyncRecordsToTurns(
  actorId: string,
  messages: ChatSyncRecord["messages"],
  fallbackTimestamp?: string,
): CanonicalSyncedTurn[] {
  const turns: CanonicalSyncedTurn[] = [];
  const fallbackMs = Date.parse(fallbackTimestamp ?? "") || Date.now();
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index];
    if (message.role !== "user" && message.role !== "assistant") continue;
    const isUser = message.role === "user";
    const next = messages[index + 1];
    const paired = isUser && next?.role === "assistant" ? next : undefined;
    const timestamp = Date.parse(message.timestamp) || fallbackMs;
    turns.push({
      actorId,
      messageId: messageIdentity(actorId, message, index),
      timestamp,
      userText: isUser ? message.text.trim() : "",
      assistantText: paired ? paired.text.trim() : isUser ? "" : message.text.trim(),
    });
    if (paired) index += 1;
  }
  return turns;
}

/** 跨端同步只写 canonical turn WAL + journal，不再生成第三份 daily digest。 */
export class DailyChatSyncService {
  private readonly config: ChatSyncConfig;
  private readonly pendingSyncs = new Map<string, ChatSyncRecord>();

  constructor(config?: Partial<ChatSyncConfig>) {
    this.config = { ...DEFAULT_CONFIG, ...config };
  }

  receiveClientChatSync(record: ChatSyncRecord): {
    success: boolean;
    messageCount: number;
    processed: boolean;
  } {
    if (!this.config.enabled) return { success: false, messageCount: 0, processed: false };
    const key = `${record.actorId}::${record.day}`;
    const existing = this.pendingSyncs.get(key);
    if (existing && existing.messages.length >= record.messages.length) {
      return { success: true, messageCount: existing.messages.length, processed: false };
    }

    record.serverReceivedAt = new Date().toISOString();
    this.pendingSyncs.set(key, record);
    this.processSyncToMemorySystems(record).catch((err) => {
      console.error(`[DailyChatSync] Process failed for ${key}:`, err);
    });
    return { success: true, messageCount: record.messages.length, processed: true };
  }

  async processSyncToMemorySystems(record: ChatSyncRecord): Promise<void> {
    for (const turn of chatSyncRecordsToTurns(record.actorId, record.messages, record.clientTimestamp)) {
      if (!turn.userText && !turn.assistantText) continue;
      await getTurnWalService().appendOrUpdateAssistant({
        actorId: turn.actorId,
        ts: new Date(turn.timestamp).toISOString(),
        userText: turn.userText,
        assistantText: turn.assistantText,
        messageId: turn.messageId,
        threadId: turn.actorId,
      });
      // journal 是夜间巩固的既有原始日志投影；整轮内容去重，避免全量回放重复计数。
      getDailyJournalService()?.appendTurn(
        turn.actorId,
        turn.actorId,
        turn.userText,
        turn.assistantText,
      );
    }
  }

  getSyncStatus(actorId?: string): {
    totalPendingSyncs: number;
    totalMessages: number;
    actorStats?: Array<{ actorId: string; day: string; messageCount: number; receivedAt: string }>;
  } {
    const actorStats = [...this.pendingSyncs.values()].map((record) => ({
      actorId: record.actorId,
      day: record.day,
      messageCount: record.messages.length,
      receivedAt: record.serverReceivedAt,
    }));
    const filtered = actorId ? actorStats.filter((stat) => stat.actorId === actorId) : actorStats;
    return {
      totalPendingSyncs: filtered.length,
      totalMessages: filtered.reduce((sum, stat) => sum + stat.messageCount, 0),
      actorStats: filtered,
    };
  }

  cleanupOldRecords(): number {
    const cutoffDate = new Date();
    cutoffDate.setDate(cutoffDate.getDate() - this.config.retentionDays);
    let removed = 0;
    for (const [key, record] of this.pendingSyncs.entries()) {
      if (new Date(record.serverReceivedAt) < cutoffDate) {
        this.pendingSyncs.delete(key);
        removed += 1;
      }
    }
    return removed;
  }
}

let singleton: DailyChatSyncService | null = null;

export function getDailyChatSyncService(): DailyChatSyncService {
  if (!singleton) singleton = new DailyChatSyncService();
  return singleton;
}

export function initDailyChatSyncService(
  config?: Partial<ChatSyncConfig>,
): DailyChatSyncService | null {
  const cfg = { ...DEFAULT_CONFIG, ...config };
  if (!cfg.enabled) {
    singleton = null;
    return null;
  }
  singleton = new DailyChatSyncService(config);
  return singleton;
}
