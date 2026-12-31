/**
 * 记忆信号规则统一出口（P1-1）。
 *
 * 此前「会话状态槽」（STM gateway）与「当日日志派生」（daily-journal）各持一份
 * fact/prefer/commit 正则，已经出现漂移：`我叫X` / `我在X工作` 在 journal 记为
 * fact，但 STM 的会话事实槽不记。规则散落意味着同一句话在不同层有不同判定，
 * 下游（夜间固化 / 召回）拿到的标签也不一致。
 *
 * 本模块是这些规则的唯一源头：新增/调整句式只改这里。
 * 注意：STM 的「助手未来承诺」判定（带疑问排除）语义更严格，服务的是会话
 * 挂起栈而不是日志标签，保留在 STM 内部，不复用这里的宽松版本。
 */

/** 用户事实陈述（身份/职业/居住/计划等确定性信息） */
export const USER_FACT_RE =
  /我是|我在做|我最近在|我的项目|我正在|我计划|我住在|我需要|我叫|我在.*工作/i;

/** 用户偏好陈述（喜好/讨厌/习惯/禁忌/纪念日） */
export const USER_PREFERENCE_RE =
  /喜欢|讨厌|偏好|习惯|不要|别|禁忌|过敏|忌口|不能吃|不吃|生日|纪念日|remember|prefer/i;

/** 助手承诺话术（日志层宽松标签：入库后按低一档重要性正常淡出） */
const ASSISTANT_COMMITMENT_RE =
  /我会|我将|已经帮你|已为你|稍后|接下来|我帮你|i will|i'll/i;

export type MemorySentenceRole = "fact" | "prefer" | "commit";

/**
 * 瞬时状态判定（2026-12-31 短期记忆终稿 L3）：
 * 「好饿 / 在开会 / 在忙 / 手机没电了 / 困了」这类只对当下有效的状态，
 * 绝不能沉淀成长期事实或常驻画像条目——它们只属于当前窗口（随窗口滑出即忘）。
 * 返回命中的瞬时类别与建议 TTL；未命中返回 null。
 */
const TRANSIENT_PATTERNS: Array<{ kind: string; ttlMinutes: number; re: RegExp }> = [
  {
    kind: "physiological",
    ttlMinutes: 30,
    re: /(好饿|饿了|饿死|好困|困了|好累|累死|好渴|口渴|肚子疼|头疼|不舒服|想睡|睡不着)/,
  },
  {
    kind: "activity_now",
    ttlMinutes: 60,
    re: /(在开会|正在开会|开会中|在忙|忙着|在上班|正在工作|在路上|在通勤|在排队|在吃饭|在洗澡|在开车|刚下班|刚起床|准备睡|等会儿?再?说)/,
  },
  {
    kind: "mood_now",
    ttlMinutes: 120,
    re: /(好烦|烦死|心情不好|好开心|气死|难过|郁闷|好无聊|焦虑)/,
  },
  {
    kind: "device_now",
    ttlMinutes: 30,
    re: /(手机没电|没电了|没网|断网了|信号不好|电量不足|正在充电)/,
  },
];

/** 同句出现持久事实标记时不得按瞬时状态丢弃（如「我在开会，但我对花生过敏」）。 */
const DURABLE_MARKER_RE =
  /(过敏|忌口|禁忌|不吃|不能吃|我叫|我的名字|我住在|我家在|我在.{1,12}工作|我的(?:项目|工作|职业|生日|老婆|老公|孩子|宠物)|生日|纪念日|喜欢|讨厌|偏好|习惯|每次|一直|从来不|以后都|记住)/;

export function classifyTransientState(
  text: string,
): { kind: string; ttlMinutes: number } | null {
  const s = (text ?? "").trim();
  if (!s) return null;
  if (DURABLE_MARKER_RE.test(s)) return null;
  for (const p of TRANSIENT_PATTERNS) {
    if (p.re.test(s)) return { kind: p.kind, ttlMinutes: p.ttlMinutes };
  }
  return null;
}

/**
 * 单句记忆角色判定（journal 派生行 / STM 事实台账共用）。
 * 顺序有意为之：事实优先于偏好（「我住在杭州」同时命中「在」类偏好词时以事实为准）。
 * 瞬时状态（好饿/在开会）不落任何记忆角色——只留在原话窗口。
 */
export function classifyMemorySentence(
  sentence: string,
  speaker: "user" | "assistant",
): MemorySentenceRole | null {
  if (!sentence) return null;
  if (speaker === "user") {
    if (classifyTransientState(sentence)) return null;
    if (USER_FACT_RE.test(sentence)) return "fact";
    if (USER_PREFERENCE_RE.test(sentence)) return "prefer";
    return null;
  }
  return ASSISTANT_COMMITMENT_RE.test(sentence) ? "commit" : null;
}
