/**
 * 主动性模块的模型钉位（显式化，2026-12-08）。
 *
 * 默认不钉：所有 chat 调用跟随「该 actor 的 provider 主模型」，与用户轮同源。
 * 钉位只为运维救火而存在（某家端点对某类短任务不兼容时临时降档），因此：
 *   - 只认三个显式键，集中在本文件读取；禁止各模块自己读 env 形成暗门；
 *   - 启动时打一次日志（describeProactivityModelPins）——用户与后台跑两个模型
 *     却无人知晓，正是这次要消灭的那类不统一。
 *
 * 优先级：scope 专用键 > PROACTIVITY_MODEL > 不钉（跟随主模型）。
 */
export type ProactivityModelScope = "phrase" | "condense";

const SCOPE_ENV: Record<ProactivityModelScope, string> = {
  phrase: "PROACTIVITY_PHRASE_MODEL",
  condense: "BRANCH_CONDENSE_MODEL",
};

/** 取某类主动性任务的钉位模型；undefined = 跟随该 actor 的 provider 主模型 */
export function proactivityModelPin(scope: ProactivityModelScope): string | undefined {
  return process.env[SCOPE_ENV[scope]]?.trim() || process.env.PROACTIVITY_MODEL?.trim() || undefined;
}

/** 启动自检一行：钉了哪些、其余跟随主模型 */
export function describeProactivityModelPins(): string {
  const pinned = (Object.keys(SCOPE_ENV) as ProactivityModelScope[])
    .map((scope) => [scope, proactivityModelPin(scope)] as const)
    .filter((entry): entry is readonly [ProactivityModelScope, string] => Boolean(entry[1]));
  if (pinned.length === 0) return "[ModelPins] 主动模块未钉位：全部跟随 actor 主模型";
  return `[ModelPins] 主动模块钉位：${pinned.map(([scope, model]) => `${scope}=${model}`).join(" / ")}；其余跟随 actor 主模型`;
}
