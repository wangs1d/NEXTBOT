/**
 * 同轮创建类写操作语义去重护栏（2026-12-24 工具绕圈治理）。
 *
 * 背景（真实事故）：用户一句「查闹钟 + 顺便记一条备忘：周五前交报销单」里，
 * 模型把备忘建成日历日程后发现关联闹钟为空，以为「没设上」又回去查闹钟，查到 0 个
 * 就再建日程——把 text 从「周五前交报销单」微调成「周五 12/25 交报销单」再改回来，
 * 严格「工具名+参数JSON」签名抓不到，连建 7 条重复日程。
 *
 * 这里做的是**同一轮内创建型动作的幂等回放**，不是缓存吞写：
 * - 不同轮（新用户消息）重新计数，正常再建一条同名日程不受影响；
 * - 失败/超时/取消绝不回放（真正没创建成功的允许换参数重试）；
 * - 只认创建型工具+创建型 action（calendar.create、memory.remember 等），查询/更新/删除不动；
 * - 回放命中时明确回执 `duplicateOfPreviousCall:true`，让模型拿到第一次的真实 id 继续交付，
 *   而不是再发一次写。
 */

/** 创建型入口：主面工具名（含点号/下划线两种写法）→ 允许的 action 集合（undefined=全 action 都算创建）。 */
const CREATION_ACTIONS: Readonly<Record<string, readonly string[] | undefined>> = {
  calendar: ["create", "batch_create"],
  alarm: ["create", "set", "add"],
  memory: ["remember", "add", "write", "save"],
  goal: ["create"],
  plan: ["plan_write", "write", "create"],
  reminder: ["create", "set"],
  task: ["create", "dispatch"],
};

/** 用于「语义目标」抽取的参数键（按优先级）。 */
const TARGET_TEXT_KEYS = [
  "text", "title", "content", "message", "name", "goal", "intent", "summary",
  "reminder", "event", "task", "item", "note", "body", "label", "description",
] as const;

/** 归一化创建目标文本：去空白/标点/日期时间数字差异/常见填充词，只留语义骨架。 */
export function normalizeCreationTargetText(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\s+/g, "")
    // 去掉各种日期、星期、时间数字表述（同一事项微调时间的重试视为同一目标）
    .replace(/(?:下?周|星期|礼拜)[一二三四五六日天]/g, "")
    .replace(/\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?/g, "")
    .replace(/\d{1,2}[-/月]\d{1,2}日?/g, "")
    .replace(/\d{1,2}[:：点]\d{0,2}分?/g, "")
    .replace(/[今明后昨]天|早上|上午|中午|下午|晚上|凌晨|之前|以前|前|后/g, "")
    .replace(/[，。！？、；：,.!?;:'"「」『』（）()\[\]【】\-—_~～\s]/g, "")
    .trim();
}

/** 解析创建型工具调用，返回语义去重键；非创建型/无法判定目标返回 null（不拦）。 */
export function creationSemanticKey(
  toolName: string,
  args: Record<string, unknown>,
): string | null {
  const canonical = toolName.replace(/_/g, ".").split(".")[0] ?? toolName;
  const actions = CREATION_ACTIONS[canonical];
  if (!actions) return null;
  const action = typeof args.action === "string" ? args.action.trim() : "";
  if (actions && !actions.includes(action)) return null;
  let target = "";
  for (const key of TARGET_TEXT_KEYS) {
    const value = args[key];
    if (typeof value === "string" && value.trim()) {
      target = value.trim();
      break;
    }
  }
  // 找不到可读目标文本时不猜、不拦（避免误伤结构化创建）
  if (!target) return null;
  const normalized = normalizeCreationTargetText(target);
  if (normalized.length < 2) return null;
  return `${canonical}::${action}::${normalized}`;
}

/** 只有真实创建成功才登记；冲突、待确认、失败占位均不能幂等回放成「已创建」。 */
export function isSuccessfulCreationResult(result: Record<string, unknown>): boolean {
  if (result.ok === false || result.success === false) return false;
  if (result.conflict === true || result.needConfirm === true || result.needsConfirmation === true) return false;
  const status = typeof result.status === "string" ? result.status.trim().toLowerCase() : "";
  return !["conflict", "failed", "failure", "error", "cancelled", "canceled", "pending_confirmation", "requires_confirmation"].includes(status);
}

/** 同轮去重账本：trace 生命周期内有效，轮结束即丢弃。 */
export class TurnCreationDedupeLedger {
  private readonly firstSuccessByKey = new Map<string, Record<string, unknown>>();

  /** 执行前检查：命中返回第一次成功的结果（附加重复标记），未命中返回 null。 */
  lookup(key: string): Record<string, unknown> | null {
    const first = this.firstSuccessByKey.get(key);
    if (!first) return null;
    return {
      ...first,
      duplicateOfPreviousCall: true,
      note: "本轮已用相同语义目标成功创建过（返回第一次创建的真实记录，未重复写入）。请直接使用该结果交付，不要换文案再次创建。",
    };
  }

  /** 执行成功后登记（只在 ok=true 时调用）。 */
  recordSuccess(key: string, result: Record<string, unknown>): void {
    if (!this.firstSuccessByKey.has(key)) this.firstSuccessByKey.set(key, result);
  }
}
