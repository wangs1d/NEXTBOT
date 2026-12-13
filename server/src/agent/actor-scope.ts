/**
 * 按用户隔离的复合键（2026-12-13 硬性原则落地）。
 *
 * 规范：**所有按用户绑定的数据一律绑定在 User ID 上**（本项目即 actorId：
 * 登录账号 = 小写邮箱，未登录设备 = `inst_…`，由服务端裁决）。
 *
 * 历史问题：去重键、冷却键、提案 id、存储文件名里只放业务 id（单号 / 投稿 id /
 * 订阅 id），于是
 *   1. 两个用户用同一个业务 id 时互相顶掉（一方的记录把另一方的挤掉）；
 *   2. 冷却/去重表命中别人的键（把属于你的提醒当成「已经说过」拦掉）。
 *
 * 修法：凡是「按用户」的复合键，一律经本文件拼装，第一段永远是 actorId。
 * 分隔符选 `|`：业务 id（单号、邮箱、UUID）里不会出现，拆键不会歧义。
 *
 * 注意 actorId 本身可能含 `|`（极端自定义 id），所以**只用于「拼」不用于「拆」**；
 * 确实要拆时用 {@link splitActorScopedKey}，它按第一次出现切。
 */

/** 复合键分隔符（业务 id 与 actorId 里都不会出现的字符） */
export const ACTOR_KEY_SEP = "|";

/**
 * 拼一个按用户隔离的复合键：`actorId|part1|part2…`。
 *
 * @example actorScopedKey("2378709729@qq.com", "SF1234567890", "out_for_delivery")
 *          → "2378709729@qq.com|SF1234567890|out_for_delivery"
 */
export function actorScopedKey(actorId: string, ...parts: Array<string | number>): string {
  const actor = String(actorId ?? "").trim();
  if (!actor) {
    // 空身份拼出的键会变成 "|a|b"，被所有匿名请求共享 —— 那是跨用户串台本身。
    // 调用方应在更早处拒绝无身份写入（isEphemeralActorId），这里直接抛错兜底。
    throw new Error("actorScopedKey: actorId 不能为空（无身份数据禁止落共享桶）");
  }
  const tail = parts
    .map((p) => String(p ?? "").trim())
    .filter((p) => p.length > 0);
  return [actor, ...tail].join(ACTOR_KEY_SEP);
}

/**
 * 判断复合键是否属于该用户（前缀后紧跟分隔符）。
 *
 * 用于「存量键的兼容读取」：旧版没带用户前缀的键**不属于任何人**，一律不认。
 */
export function isActorScopedKey(key: string, actorId: string): boolean {
  const actor = String(actorId ?? "").trim();
  if (!actor) return false;
  return key === actor || key.startsWith(`${actor}${ACTOR_KEY_SEP}`);
}

/**
 * 拆一个按用户隔离的复合键（按第一次出现的分隔符切）。
 * 键里没有分隔符时 actorId 为空串、其余为整串——调用方据此判定「旧格式」。
 */
export function splitActorScopedKey(key: string): { actorId: string; rest: string } {
  const raw = String(key ?? "");
  const at = raw.indexOf(ACTOR_KEY_SEP);
  if (at < 0) return { actorId: "", rest: raw };
  return { actorId: raw.slice(0, at), rest: raw.slice(at + 1) };
}

/**
 * 按用户隔离的「业务去重键」：同一用户在同一个业务 id 上只算一次。
 * {@link actorScopedKey} 的语义别名，让调用点读起来就是「这是去重用的」。
 */
export function actorScopedDedupKey(actorId: string, ...parts: Array<string | number>): string {
  return actorScopedKey(actorId, ...parts);
}
