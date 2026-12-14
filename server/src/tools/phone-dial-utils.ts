/**
 * 拨号号码归一化工具（phone.* LLM 工具族已删除，仅保留给
 * 手机桥接 HTTP 路由与通话协调器使用的纯函数）。
 */

/** 大陆与常见国际紧急号码：永远不允许代拨，误触发一律拒绝 */
const EMERGENCY_NUMBERS = new Set([
  "110",
  "119",
  "120",
  "122",
  "112",
  "114",
  "999",
  "911",
  "000",
]);

/**
 * 拨号号码归一化与安全校验：仅保留数字与 `+`（国际区号前缀），
 * 拒绝紧急号码与明显不合法的长度。返回 null 表示拒绝拨打。
 */
export function normalizeDialNumber(raw: string): string | null {
  const digits = raw.trim().replace(/[^\d+]/g, "");
  const bare = digits.replace(/\+/g, "");
  if (!bare || EMERGENCY_NUMBERS.has(bare)) return null;
  // 5 位下限：短号（如 10086/95588）放行；20 位上限：E.164 最长 15 位 + 冗余
  if (bare.length < 5 || bare.length > 20) return null;
  return digits;
}
