/**
 * 浏览器动作风险分级 —— **通道无关**（2026-12-01 从 shared-browser/risk.ts 上提）。
 *
 * 背景：原分级只作用于「内置浏览器」通道（shared_browser.* 的 click/type），
 * 服务端无头通道（agent_browser）点「提交订单/确认支付」**没有任何确认门**，
 * 只留一条动作级审计。同一个动作走不同通道得到不同信任等级，是不可接受的断口。
 *
 * 现在所有浏览器执行（browser_task / agent_browser / shared_browser.*）共用本分级：
 *   - 只读动作永不设门（navigate/read/scroll/screenshot/wait）
 *   - click / type 命中提交、支付、下单、删除等文案 → high
 *   - 高风险域（电商/票务/支付/银行）上的 click / 回车提交 → high
 *   - 其余 → low
 *
 * 判定偏保守（宁多勿漏）：误拦的成本只是一次点击确认，漏拦的成本是钱。
 */

export type BrowserRiskLevel = "low" | "high";

/** 高风险动作的语义类别（写进审计，便于事后按类别统计误拦率）。 */
export type BrowserRiskCategory = "payment" | "submit" | "destructive" | "account" | "high_risk_site" | "none";

export interface BrowserRiskAssessment {
  level: BrowserRiskLevel;
  category: BrowserRiskCategory;
  /** high 时的原因（展示在确认条/确认卡上）。 */
  reason?: string;
  /** 目标摘要（点击文本 / 选择器 / 输入内容前缀，展示与审计用）。 */
  targetSummary?: string;
}

/** 电商/票务/支付/银行：登录态 + 资金高相关，任何点击都值得确认。 */
export const HIGH_RISK_DOMAINS: readonly string[] = [
  "taobao.com", "tmall.com", "jd.com", "pinduoduo.com", "yangkeduo.com",
  "meituan.com", "dianping.com", "douyin.com", "kuaishou.com",
  "damai.cn", "damai.com", "ctrip.com", "trip.com", "qunar.com",
  "12306.cn", "alipay.com", "tenpay.com", "pay.weixin.qq.com",
  "ebay.com", "amazon.com", "booking.com", "airbnb.com",
  "icbc.com.cn", "ccb.com", "boc.cn", "abchina.com", "cmbchina.com",
];

const PAYMENT_KEYWORDS: readonly string[] = [
  "支付", "付款", "确认支付", "去支付", "立即支付", "扫码支付", "免密支付",
  "pay now", "confirm payment", "place order", "checkout",
];

const SUBMIT_KEYWORDS: readonly string[] = [
  "提交订单", "确认订单", "结算", "下单", "立即购买", "马上抢", "立即预订",
  "提交", "确认", "报名", "预约", "submit", "confirm order", "book now",
];

const DESTRUCTIVE_KEYWORDS: readonly string[] = [
  "删除", "注销", "解绑", "退款", "取消订单", "撤销", "清空", "退订",
  "delete", "remove", "cancel order", "refund", "unbind", "deactivate",
];

const ACCOUNT_KEYWORDS: readonly string[] = [
  "修改密码", "重置密码", "更换手机", "实名认证", "授权", "绑定银行卡", "开通",
  "change password", "reset password", "authorize", "bind card",
];

/** 高风险域判定（子域匹配，避免 `taobao.com.evil.cn` 误判——按 host 后缀判）。 */
export function isHighRiskDomain(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  let host = "";
  try {
    host = new URL(rawUrl).hostname.toLowerCase();
  } catch {
    host = String(rawUrl).toLowerCase();
  }
  return HIGH_RISK_DOMAINS.some((d) => host === d || host.endsWith(`.${d}`));
}

function matchKeyword(target: string, keywords: readonly string[]): string | null {
  const lower = target.toLowerCase();
  for (const k of keywords) {
    if (lower.includes(k.toLowerCase())) return k;
  }
  return null;
}

/**
 * 分级：给定动作 + 目标描述（点击文本/元素名/选择器/输入内容）+ 当前页面 URL。
 *
 * `label` 是 worker 侧的元素可读名（aria name），比 selector 更能表达意图；
 * 传了 label 就优先按 label 判，selector 只作兜底摘要。
 */
export function classifyBrowserAction(input: {
  action: string;
  label?: string;
  text?: string;
  selector?: string;
  url?: string;
  /** type 动作是否回车提交。 */
  submit?: boolean;
}): BrowserRiskAssessment {
  const action = String(input.action ?? "").toLowerCase();
  // 只读动作永不设门。
  if (action !== "click" && action !== "type" && action !== "submit") {
    return { level: "low", category: "none" };
  }

  const target = String(
    input.label ?? input.text ?? input.selector ?? "",
  ).slice(0, 80);
  const url = input.url ?? "";
  const domainHigh = isHighRiskDomain(url);

  const pay = matchKeyword(target, PAYMENT_KEYWORDS);
  if (pay) {
    return { level: "high", category: "payment", reason: `目标命中支付类文案「${pay}」`, targetSummary: target };
  }
  const submit = matchKeyword(target, SUBMIT_KEYWORDS);
  if (submit) {
    return { level: "high", category: "submit", reason: `目标命中提交/下单类文案「${submit}」`, targetSummary: target };
  }
  const destructive = matchKeyword(target, DESTRUCTIVE_KEYWORDS);
  if (destructive) {
    return { level: "high", category: "destructive", reason: `目标命中删除/退订类文案「${destructive}」`, targetSummary: target };
  }
  const account = matchKeyword(target, ACCOUNT_KEYWORDS);
  if (account) {
    return { level: "high", category: "account", reason: `目标命中账号安全类文案「${account}」`, targetSummary: target };
  }
  if (domainHigh && action === "click") {
    return { level: "high", category: "high_risk_site", reason: "高风险站点（电商/票务/支付/银行）上的点击", targetSummary: target };
  }
  if (domainHigh && (input.submit === true || action === "submit")) {
    return { level: "high", category: "high_risk_site", reason: "高风险站点上的回车提交", targetSummary: target };
  }
  return { level: "low", category: "none" };
}

/**
 * `forbid` 声明式禁令（worker 的 constraints.forbid）：命中即**不需要问用户**，
 * 直接拒绝——用户已经明确说过"这步别做"，再去问一次是打扰。
 */
export function matchesForbidden(
  target: string,
  forbid: readonly string[] | undefined,
): string | null {
  if (!forbid || forbid.length === 0) return null;
  const lower = String(target ?? "").toLowerCase();
  for (const rule of forbid) {
    const key = String(rule ?? "").trim().toLowerCase();
    if (!key) continue;
    if (lower.includes(key)) return rule;
  }
  return null;
}

/**
 * 兼容入口：shared_browser.* 的旧调用点（handlers.ts 仍按这个签名分级）。
 * 语义与 {@link classifyBrowserAction} 一致，只是参数取自旧的 invoke 结构。
 */
export function classifySharedBrowserInvoke(
  action: string,
  params: Record<string, unknown>,
  context: { url?: string } = {},
): BrowserRiskAssessment {
  return classifyBrowserAction({
    action,
    label: typeof params.text === "string" ? params.text : undefined,
    selector: typeof params.selector === "string" ? params.selector : undefined,
    text: typeof params.text === "string" ? params.text : undefined,
    url: context.url,
    submit: params.submit === true,
  });
}
