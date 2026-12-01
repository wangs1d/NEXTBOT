import type { NarrativeMemoryPort } from "./narrative-memory-port.js";
import type { AgentMemorySyncService } from "./agent-memory-sync-service.js";
import type { DailyJournalService } from "./daily-journal-service.js";

export type MemoryManagerConfig = {
  enabled: boolean;
  consolidationIntervalMs: number;
  maxSummaryChars: number;
  profileUpdateThreshold: number;
  /** 单窗口在线固化阈值：白天 pending queue 积累到该条数时立即触发整理 */
  onlineConsolidationThreshold: number;
  /** 日间在线巩固开关：默认 false，LLM 评分只留夜间 dreaming 一次（env: AGENT_MEMORY_DAY_CONSOLIDATION） */
  dayConsolidationEnabled: boolean;
};

export type MemoryConsolidationResult = {
  entriesMerged: number;
  entriesRemoved: number;
  summaryUpdated: boolean;
  timestamp: string;
  rememberedCount: number;
  fadedCount: number;
};

const DEFAULT_CONFIG: MemoryManagerConfig = {
  enabled: true,
  consolidationIntervalMs: 10 * 60 * 1000,
  maxSummaryChars: 16_000,
  profileUpdateThreshold: 3,
  // 单窗口长会话在线固化：白天 pending queue 积累 ≥15 条立即触发整理
  onlineConsolidationThreshold: 15,
  // 日间在线巩固开关（2026-09-12 token 治理）：默认关闭——LLM 评分
  // 只在夜间 dreaming（consolidateNow 由 nightly-memory-task 触发）执行一次。
  // 置 1 恢复旧的日间在线巩固行为。
  dayConsolidationEnabled: false,
};

function loadConfig(): MemoryManagerConfig {
  const raw = process.env.MEMORY_MANAGER_ENABLED;
  const enabled = raw !== undefined ? !(raw === "0" || raw.toLowerCase() === "false") : true;
  const dayRaw = process.env.AGENT_MEMORY_DAY_CONSOLIDATION?.trim().toLowerCase();
  const dayConsolidationEnabled = dayRaw ? ["1", "true", "yes", "on"].includes(dayRaw) : DEFAULT_CONFIG.dayConsolidationEnabled;
  return {
    ...DEFAULT_CONFIG,
    enabled,
    dayConsolidationEnabled,
    consolidationIntervalMs:
      Number.parseInt(process.env.MEMORY_MANAGER_CONSOLIDATION_INTERVAL_MS ?? "", 10) ||
      DEFAULT_CONFIG.consolidationIntervalMs,
    profileUpdateThreshold:
      Number.parseInt(process.env.MEMORY_MANAGER_PROFILE_THRESHOLD ?? "", 10) ||
      DEFAULT_CONFIG.profileUpdateThreshold,
    onlineConsolidationThreshold:
      Number.parseInt(process.env.MEMORY_MANAGER_ONLINE_CONSOLIDATION_THRESHOLD ?? "", 10) ||
      DEFAULT_CONFIG.onlineConsolidationThreshold,
  };
}

/**
 * 记忆管理器（生命周期门面）。
 *
 * KV 摘要槽（memory_summary / forgotten）已下线：白天只追加 L0 原文与候选，
 * 编译统一由夜间编译（NightlyMemoryTaskService + 编译账本）完成，当前状态由
 * ContextCompiler 从权威库重建。本类仅保留兼容门面，不再创建无效计数器/定时器。
 * 新代码应直接依赖 MemoryConsolidationService 或 NightlyMemoryTaskService。
 */
export class MemoryManagerService {
  constructor(
    _narrativeMemory: NarrativeMemoryPort | null,
    _memorySync: AgentMemorySyncService | null,
    _config?: Partial<MemoryManagerConfig>,
    /** 当日 journal 来源（可注入便于测试）；缺省用全局单例 */
    _journal?: DailyJournalService | null,
  ) {}

  onTurnCompleted(_actorId: string, _sessionId: string | undefined, _userText: string, _assistantText: string): void {}

  async consolidateNow(_actorId: string): Promise<MemoryConsolidationResult> {
    // 摘要槽已下线：白天只追加 L0 原文与候选，整理统一由夜间编译完成。
    return {
      entriesMerged: 0,
      entriesRemoved: 0,
      summaryUpdated: false,
      timestamp: new Date().toISOString(),
      rememberedCount: 0,
      fadedCount: 0,
    };
  }

  async shutdown(): Promise<void> {}

  /** @deprecated 旧摘要槽已下线，无后台任务可触发。 */
  async tryIdleConsolidation(_actorId: string): Promise<boolean> {
    // No-op compilation must not be reported as a successful consolidation.
    return false;
  }
}

let singleton: MemoryManagerService | null = null;

export function getMemoryManagerService(): MemoryManagerService | null {
  return singleton;
}

export function initMemoryManagerService(
  narrativeMemory: NarrativeMemoryPort | null,
  memorySync: AgentMemorySyncService | null,
  config?: Partial<MemoryManagerConfig>,
): MemoryManagerService | null {
  const cfg = loadConfig();
  if (!cfg.enabled) {
    singleton = null;
    return null;
  }
  singleton = new MemoryManagerService(narrativeMemory, memorySync, config);
  return singleton;
}
