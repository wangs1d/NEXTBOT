/**
 * 模型调用失败时的兜底文案（已绑定 Key 但调用不可用）。
 *
 * 约定：只说「原因 + 这会儿回不了你」两段，不附带操作指引；
 * 仅按错误类型区分口径，未识别时给通用一句。
 */
export function buildLlmUnavailableFallback(err: unknown): string {
  const e = (err ?? {}) as {
    status?: unknown;
    code?: unknown;
    type?: unknown;
    name?: unknown;
    message?: unknown;
    error?: { code?: unknown; type?: unknown; message?: unknown };
  };
  const status =
    typeof e.status === "number"
      ? e.status
      : typeof (e as { response?: { status?: unknown } }).response?.status === "number"
        ? (e as { response: { status: number } }).response.status
        : 0;
  const code = String(e.code ?? e.error?.code ?? e.error?.type ?? e.type ?? "");
  const raw = [e.name, e.message, e.error?.message, code].filter(Boolean).join(" ");
  const text = raw.toLowerCase();
  const has = (re: RegExp) => re.test(text);

  // 余额不足（OpenRouter 402 insufficient credits / 各家 insufficient balance）
  if (
    status === 402 ||
    has(/insufficient[_\s-]?(balance|credit)|余额不足|credit balance is too low|payment required|欠费/)
  ) {
    return "我的模型账户余额不够了，这会儿回不了你。";
  }
  // 额度用完（OpenAI insufficient_quota / 各家配额耗尽）
  if (has(/insufficient[_\s-]?quota|exceeded your current quota|quota exhausted|额度用完|billing hard limit/)) {
    return "我的模型额度用完了，这会儿回不了你。";
  }
  // 被限流（429 非额度类）
  if (status === 429 || has(/rate[_\s-]?limit|too many requests/)) {
    return "模型那边忙不过来了，这会儿回不了你。";
  }
  // 鉴权：401 细分「没带上/为空」与「失效或填错」
  if (status === 401) {
    if (has(/missing auth|missing authentication|no auth|未配置|empty/)) {
      return "我的模型 Key 好像没保存上，这会儿回不了你。";
    }
    return "我的模型 Key 好像失效了，这会儿回不了你。";
  }
  // 无权限/被拒
  if (status === 403 || has(/forbidden|permission denied/)) {
    return "我的模型 Key 被拒了，这会儿回不了你。";
  }
  // 模型名不对/模型不可用
  if (status === 404 || has(/model.*not.*found|no such model|model_not_found|does not exist/)) {
    return "我当前配的模型用不了，这会儿回不了你。";
  }
  // 服务端故障
  if (status >= 500) {
    return "模型服务那边暂时出故障了，这会儿回不了你。";
  }
  // 超时/网络
  if (
    has(/timeout|timed out|etimedout|econnreset|enotfound|eai_again|fetch failed|socket|network|econnrefused/)
  ) {
    return "我这边连不上模型服务，这会儿回不了你。";
  }
  return "我这边出了点状况，这会儿回不了你。";
}