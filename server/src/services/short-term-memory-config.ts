/**
 * 短期记忆配置：canonical turn WAL + 会话工作状态 + 夜间巩固时区。
 * 近期原文由线程窗口提供，不再配置第二份按日摘要。
 */

function envTruthy(raw: string | undefined, defaultOn = true): boolean {
  const v = raw?.trim().toLowerCase();
  if (!v) return defaultOn;
  if (v === "0" || v === "off" || v === "false" || v === "no") return false;
  return v === "1" || v === "true" || v === "yes" || v === "on";
}

export type ShortTermMemoryConfig = {
  mode: "enhanced" | "legacy";
  walEnabled: boolean;
  walDir: string;
  /** 夜间巩固与周期任务共用的用户时区。 */
  memoryTimezone: string;
  deferTurnArchive: boolean;
};

export function getShortTermMemoryConfig(): ShortTermMemoryConfig {
  const modeRaw = process.env.AGENT_SHORT_TERM_MEMORY?.trim().toLowerCase();
  const mode: "enhanced" | "legacy" = modeRaw === "legacy" ? "legacy" : "enhanced";

  return {
    mode,
    walEnabled: envTruthy(process.env.AGENT_TURN_WAL_ENABLED, mode === "enhanced"),
    walDir: process.env.AGENT_TURN_WAL_DIR?.trim() || "turn-wal",
    memoryTimezone: process.env.AGENT_MEMORY_TIMEZONE?.trim() || "Asia/Shanghai",
    deferTurnArchive: envTruthy(process.env.AGENT_DEFER_TURN_ARCHIVE, mode === "enhanced"),
  };
}

/** 按配置时区返回 YYYY-MM-DD */
export function getCalendarDay(date = new Date(), tz?: string): string {
  const zone = tz ?? getShortTermMemoryConfig().memoryTimezone;
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: zone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
}
