/**
 * 短期上下文 / 记忆窗口统一配置（2026-12-31）。
 *
 * 此前 MAX_THREAD_MESSAGES / MAX_CONTEXT_TOKENS / AGENT_TRIM_LOW_WATER /
 * AGENT_TAIL_CONTEXT_MODE / STABLE_PROMPT_SESSION_FREEZE 散落在
 * chat-thread-store / prefix-cache / prompt-context-builder 各自解析；窗口文本
 * 去重还硬编码 slice(-24)。本模块是唯一解析入口：每次调用实时读 env（测试可
 * 动态改写），解析失败回落默认值，调用方不得再各自读同名环境变量。
 */

export type ShortTermConfig = {
  /** 线程窗口消息条数硬顶（默认 24） */
  maxMessages: number;
  /** 线程窗口 token 主预算（默认 6000） */
  maxTokens: number;
  /** 触顶裁剪后回退的低水位比例（滞回；默认 0.7，0 关闭） */
  trimLowWaterRatio: number;
  /** 动态尾部注入形态：append=独立 system 消息沉底（默认）/ inline=拼进最新 user */
  tailContextMode: "append" | "inline";
  /** 会话内稳定前缀快照冻结（默认开） */
  stableFreezeEnabled: boolean;
};

function intEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function floatEnv(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  const n = Number.parseFloat(raw);
  if (!Number.isFinite(n) || n < min) return fallback;
  return n > max ? max : n;
}

function boolEnv(name: string, fallback: boolean): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === "0" || raw === "false" || raw === "off" || raw === "no") return false;
  if (raw === "1" || raw === "true" || raw === "on" || raw === "yes") return true;
  return fallback;
}

export function shortTermConfig(): ShortTermConfig {
  const rawTail = (process.env.AGENT_TAIL_CONTEXT_MODE ?? "append").trim().toLowerCase();
  return {
    maxMessages: intEnv("MAX_THREAD_MESSAGES", 24, 4, 200),
    maxTokens: intEnv("MAX_CONTEXT_TOKENS", 6000, 500, 200_000),
    trimLowWaterRatio: floatEnv("AGENT_TRIM_LOW_WATER", 0.7, 0, 1),
    tailContextMode: rawTail === "inline" ? "inline" : "append",
    stableFreezeEnabled: boolEnv("STABLE_PROMPT_SESSION_FREEZE", true),
  };
}
