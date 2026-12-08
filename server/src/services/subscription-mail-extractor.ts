// 订阅邮件抽取器（零 LLM 确定性规则，2026-12-08）
//
// 为什么需要它：订阅台账此前的来源只有「账本规律检测 / 用户手动添加 / CSV 导入」，
// 用户还得一条条录入。主流做法（Rocket Money 走银行流水，Track-Subs/BeforeItBills
// 走绑定邮箱后定向检索订阅/收据邮件）里，邮箱是最容易覆盖跨国服务商的一条：
// Netflix/Spotify/Adobe 们都会把续费收据发到注册邮箱。
//
// 抽取口径（宁缺毋滥）：
//   1. 必须能识别出「订阅语境」——命中已知服务商，或正文带订阅/续费/收据类词；
//   2. 必须能抽到明确金额（带币种符号/单位），否则不生成记录；
//   3. 营销/优惠邮件（List-Unsubscribe / 促销主题）只有在同时带「收据/已扣款」
//      证据时才收——「限时 5 折订阅」不是一笔已发生的扣款。
//
// 输出保持最小：商户 / 金额 / 周期天数 / 扣款日 / 下次续费日。币种不落字段
// （台账只存数值，与 CSV 导入口径一致），原始币种保留在 note 里由调用方决定。
import { detectPromotionalMail } from "./mail-watch-service.js";

/** 抽取输入：只依赖邮件最稳定的几个字段（与 MailWatchFetchedMail 兼容）。 */
export interface SubscriptionMailLike {
  from: string;
  subject: string;
  textSnippet?: string;
  /** ISO 时间（邮件到达时间 = 扣款日） */
  date?: string;
  /** 原始 RFC822 字节：营销过滤探 List-Unsubscribe 头用 */
  source?: Buffer;
}

export interface SubscriptionMailExtraction {
  /** 商户/服务名（已知服务商优先用规范名） */
  merchant: string;
  /** 每期金额（只存数值） */
  amount: number;
  /** 周期天数：7 周付 / 30 月付 / 90 季付 / 365 年付 */
  periodDays: number;
  /** 扣款日 YYYY-MM-DD（取邮件日期） */
  chargedAt: string;
  /** 下次续费日 YYYY-MM-DD（显式日期优先，否则扣款日 + 周期） */
  nextRenewalDate?: string;
  /** 金额原始币种标记（¥/$/€…），供备注展示 */
  currency?: string;
}

interface KnownService {
  name: string;
  /** 别名（大小写不敏感；英文按词边界匹配，中文按子串） */
  aliases: string[];
  /** 未识别出显式周期时的默认周期（默认月付） */
  periodDays?: number;
}

/**
 * 已知订阅服务目录（数据驱动，新增服务直接加一行）。
 *
 * 只收「续费收据常见、且名字足够独特」的服务：Netflix/Spotify 这类词本身
 * 误判率极低；Google/Microsoft 用带产品名的组合（google one/office 365），
 * 避免把普通企业通知当成订阅。
 */
const KNOWN_SERVICES: readonly KnownService[] = [
  { name: "Netflix", aliases: ["netflix", "netflix.com"] },
  { name: "Spotify", aliases: ["spotify", "spotify.com"] },
  { name: "YouTube Premium", aliases: ["youtube premium", "youtube music premium"] },
  { name: "Apple", aliases: ["apple.com", "icloud", "apple music", "apple tv", "apple one"] },
  { name: "Google One", aliases: ["google one", "googleone"] },
  { name: "Adobe", aliases: ["adobe", "adobe.com", "creative cloud"] },
  { name: "Microsoft 365", aliases: ["microsoft 365", "office 365", "microsoft.com"] },
  { name: "ChatGPT Plus", aliases: ["openai", "chatgpt", "chat.openai.com"] },
  { name: "Claude Pro", aliases: ["anthropic", "claude.ai"] },
  { name: "GitHub", aliases: ["github", "github.com"] },
  { name: "Dropbox", aliases: ["dropbox", "dropbox.com"] },
  { name: "Notion", aliases: ["notion.so", "notion labs"] },
  { name: "Canva", aliases: ["canva", "canva.com"] },
  { name: "Grammarly", aliases: ["grammarly", "grammarly.com"] },
  { name: "Zoom", aliases: ["zoom.us", "zoom video"] },
  { name: "Slack", aliases: ["slack.com", "slack technologies"] },
  { name: "Figma", aliases: ["figma", "figma.com"] },
  { name: "1Password", aliases: ["1password", "1password.com"] },
  { name: "Midjourney", aliases: ["midjourney", "midjourney.com"] },
  { name: "Perplexity", aliases: ["perplexity.ai", "perplexity pro"] },
  { name: "爱奇艺", aliases: ["爱奇艺", "iqiyi", "iqiyi.com"] },
  { name: "腾讯视频", aliases: ["腾讯视频", "v.qq.com"] },
  { name: "优酷", aliases: ["优酷", "youku", "youku.com"] },
  { name: "芒果TV", aliases: ["芒果tv", "mgtv", "mgtv.com"] },
  { name: "哔哩哔哩大会员", aliases: ["哔哩哔哩", "bilibili", "大会员", "bilibili.com"] },
  { name: "QQ音乐", aliases: ["qq音乐", "y.qq.com", "qqmusic"] },
  { name: "网易云音乐", aliases: ["网易云音乐", "music.163.com"] },
  { name: "百度网盘", aliases: ["百度网盘", "百度云", "pan.baidu.com"] },
  { name: "阿里云盘", aliases: ["阿里云盘", "aliyundrive", "alipan"] },
  { name: "京东PLUS", aliases: ["京东plus", "京东会员", "plus会员"] },
  { name: "淘宝88VIP", aliases: ["88vip", "淘宝会员", "88会员"] },
  { name: "WPS会员", aliases: ["wps会员", "wps office", "金山办公"] },
  { name: "知乎盐选", aliases: ["知乎盐选", "盐选会员", "zhihu.com"] },
  { name: "微博会员", aliases: ["微博会员", "weibo.com"] },
  { name: "迅雷会员", aliases: ["迅雷会员", "迅雷", "xunlei"] },
];

/**
 * 强订阅语境词（未知服务商时必须命中）：只认「订阅/续费/会员」这类明确的
 * 周期性付费语义。普通「付款/收据/payment」不算——一次性的购物、转账也会有
 * 收据，不能因为一封支付回执就凭空长出一个订阅。
 */
const SUBSCRIPTION_CONTEXT_PATTERN =
  /(订阅|续费|自动续费|会员|包月|包年|季度会员|年度会员|subscription|renewal|membership|recurring)/i;

/** 明确「已发生扣款」的证据：营销邮件必须带它才收。 */
const CHARGE_EVIDENCE_PATTERN =
  /(收据|回执|发票|已扣款|扣款成功|付款成功|支付成功|续费成功|自动续费|续订成功|receipt|invoice|charged|payment\s*(?:received|successful|complete)|renewed|renewal\s*(?:confirmed|successful))/i;

/** 币种 + 金额：优先带明确币种符号/单位，避免把日期、期数当成金额。 */
const AMOUNT_PATTERNS: ReadonlyArray<RegExp> = [
  /(?:HK|NT|US)?\$\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/g,
  /(?:¥|￥|RMB|CNY)\s*([0-9][0-9,]*(?:\.[0-9]{1,2})?)/gi,
  /([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*(?:元|RMB|CNY)/gi,
  /([0-9][0-9,]*(?:\.[0-9]{1,2})?)\s*USD/gi,
];

/** 金额前的锚点词：收据里的「总计/实付/charged」比前面列出的单价更可信。 */
const AMOUNT_ANCHOR_PATTERN =
  /(总计|合计|实付|应付|金额|扣款|付款|续费|充值|total|amount|charged|billing|price)/i;

const ANNUAL_PATTERN = /(年付|按年|年度|每年|年费|年卡|包年|12\s*个?月|annual|yearly|per\s*year|\/\s*year)/i;
const QUARTERLY_PATTERN = /(季付|按季|季度|每季|quarterly|\/\s*quarter)/i;
const WEEKLY_PATTERN = /(周付|按周|每周|weekly|\/\s*week)/i;
const MONTHLY_PATTERN = /(月付|按月|每月|monthly|per\s*month|\/\s*month)/i;

/**
 * 显式续费日：renews on 2027-01-05 / 下次续费日期：2027-01-05 /
 * 到期日 2027年1月5日 / next billing date ...
 */
const RENEWAL_DATE_PATTERN =
  /(?:renews?\s*(?:on)?|next\s*(?:billing|payment|renewal)(?:\s*date)?|下次(?:续费|扣款|付款)(?:日|日期)?|续费日|到期(?:日|日期)?)[：:\s]*(\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?)/i;

/** 英文别名按词边界匹配，中文按子串匹配（中文没有 \b 语义）。 */
function aliasPattern(alias: string): string {
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return /^[A-Za-z0-9 .&+_-]+$/.test(alias) ? `\\b${escaped}\\b` : escaped;
}

/** 预编译服务商匹配器（模块加载时一次，扫描时零额外开销）。 */
const SERVICE_MATCHERS: ReadonlyArray<{ service: KnownService; re: RegExp }> = KNOWN_SERVICES.map(
  (service) => ({
    service,
    re: new RegExp(service.aliases.map(aliasPattern).join("|"), "i"),
  }),
);

function matchKnownService(text: string): KnownService | null {
  for (const m of SERVICE_MATCHERS) {
    if (m.re.test(text)) return m.service;
  }
  return null;
}

/** 已知服务商规范名（短信抽取共用；未命中返回 null）。 */
export function matchKnownSubscriptionService(text: string): string | null {
  return matchKnownService(text)?.name ?? null;
}

/** 金额解析：去掉千分位，保留两位；越界（0 或 >10 万）视为噪声。 */
function parseAmount(raw: string): number | null {
  const n = Number(raw.replace(/,/g, ""));
  if (!Number.isFinite(n) || n <= 0 || n > 100_000) return null;
  return Math.round(n * 100) / 100;
}

/**
 * 从正文抽金额：优先「锚点词附近的金额」（总计/实付/charged），
 * 没有锚点时取第一处带币种的金额。找不到返回 null。
 */
function extractAmount(text: string): { amount: number; currency: string } | null {
  const candidates: Array<{ amount: number; index: number; anchored: boolean }> = [];
  for (const re of AMOUNT_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) != null) {
      const amount = parseAmount(m[1] ?? "");
      if (amount == null) continue;
      const before = text.slice(Math.max(0, m.index - 32), m.index);
      candidates.push({ amount, index: m.index, anchored: AMOUNT_ANCHOR_PATTERN.test(before) });
      // 防零宽匹配死循环（正则都要求数字，理论上不会，兜底一下）
      if (m[0].length === 0) re.lastIndex += 1;
    }
  }
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => a.index - b.index);
  const chosen = candidates.find((c) => c.anchored) ?? candidates[0]!;
  const currencyMatch = /[¥￥$]|RMB|CNY|USD/i.exec(
    text.slice(Math.max(0, chosen.index - 8), chosen.index + 20),
  );
  return { amount: chosen.amount, currency: currencyMatch?.[0] ?? "" };
}

/** 金额抽取（短信抽取共用）。 */
export function extractSubscriptionAmount(text: string): { amount: number; currency: string } | null {
  return extractAmount(text);
}

/** 周期识别：显式周期优先，否则用服务商默认（缺省月付）。 */
function detectPeriodDays(text: string, fallback = 30): number {
  if (ANNUAL_PATTERN.test(text)) return 365;
  if (QUARTERLY_PATTERN.test(text)) return 90;
  if (WEEKLY_PATTERN.test(text)) return 7;
  if (MONTHLY_PATTERN.test(text)) return 30;
  return fallback;
}

/** 周期识别（短信抽取共用）。 */
export function detectSubscriptionPeriodDays(text: string, fallback = 30): number {
  return detectPeriodDays(text, fallback);
}

/** 时间串/毫秒 → 本地日期 YYYY-MM-DD；坏值用今天。 */
function localDay(input: string | number | undefined, nowMs = Date.now()): string {
  let t = nowMs;
  if (typeof input === "number") t = input;
  else if (typeof input === "string" && input) {
    const parsed = Date.parse(input);
    if (Number.isFinite(parsed)) t = parsed;
  }
  const d = new Date(t);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

/** 本地日期 YYYY-MM-DD（短信抽取共用；入参为毫秒时间戳）。 */
export function subscriptionLocalDay(input: string | number | undefined): string {
  return localDay(input);
}

/**
 * 订阅扣款账单的跨渠道去重键：同一笔扣款可能既有邮件收据又有银行/平台短信，
 * 两边按「账号 + 商户 + 日期 + 金额」收敛成同一个台账 id，不重复记账。
 */
export function subscriptionChargeKey(
  actorId: string,
  merchant: string,
  chargedAt: string,
  amount: number,
): string {
  return `subcharge:${actorId}:${merchant.trim().toLowerCase()}:${chargedAt}:${amount.toFixed(2)}`;
}

/** `YYYY-MM-DD` / `YYYY/M/D` / `YYYY年M月D日` → `YYYY-MM-DD`；非法返回 null。 */
function normalizeDay(raw: string): string | null {
  const m = /(\d{4})[-/年](\d{1,2})[-/月](\d{1,2})/.exec(raw);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const date = new Date(y, mo - 1, d);
  if (date.getFullYear() !== y || date.getMonth() !== mo - 1 || date.getDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** 扣款日 + 周期 → 下次续费日。 */
function addDays(day: string, days: number): string | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  d.setDate(d.getDate() + days);
  return localDay(d.toISOString());
}

/** 从 "Name <a@b>" 提取显示名（与 mail-watch-service 同规则，避免跨模块耦合不引入）。 */
function displayNameOf(from: string): string {
  const m = (from ?? "").match(/^\s*"?([^"<]*?)"?\s*</);
  return m?.[1]?.trim() ?? "";
}

/** 发件人地址的域名标签（无显示名时的兜底商户名）。 */
function domainLabelOf(from: string): string {
  const addr = /<([^>]+)>/.exec(from ?? "")?.[1] ?? from ?? "";
  const domain = addr.split("@")[1]?.split(".").filter(Boolean) ?? [];
  const main = domain.length >= 2 ? domain[domain.length - 2]! : domain[0] ?? "";
  if (!main) return "";
  return main
    .replace(/[-_]+/g, " ")
    .replace(/\b\w/g, (c) => c.toUpperCase());
}

/**
 * 从一封邮件里抽取订阅信息。
 *
 * 返回 null 表示「不该生成订阅」：无订阅语境、无金额、或只是营销推广。
 * 调用方（扫描服务/实时汇入）据此保持台账干净。
 */
export function extractSubscriptionFromMail(
  mail: SubscriptionMailLike,
): SubscriptionMailExtraction | null {
  const subject = mail.subject ?? "";
  const snippet = mail.textSnippet ?? "";
  const text = `${subject}\n${snippet}`;
  const haystack = `${mail.from ?? ""}\n${text}`;

  const known = matchKnownService(haystack);
  if (!known && !SUBSCRIPTION_CONTEXT_PATTERN.test(haystack)) return null;

  // 营销邮件不是扣款：只有带「收据/已扣款」证据才继续
  const promo = detectPromotionalMail({ from: mail.from, subject, textSnippet: snippet, source: mail.source });
  if (promo.promotional && !CHARGE_EVIDENCE_PATTERN.test(haystack)) return null;

  const amountInfo = extractAmount(text);
  if (!amountInfo) return null;

  const merchant =
    known?.name || displayNameOf(mail.from).replace(/["']/g, "").trim() || domainLabelOf(mail.from);
  if (!merchant) return null;

  const chargedAt = localDay(mail.date);
  const periodDays = detectPeriodDays(text, known?.periodDays ?? 30);

  // 显式续费日优先；早于扣款日的视为无关日期，回落到「扣款日 + 周期」
  const explicitMatch = RENEWAL_DATE_PATTERN.exec(text);
  const explicit = explicitMatch?.[1] ? normalizeDay(explicitMatch[1]) : null;
  const computed = addDays(chargedAt, periodDays);
  const nextRenewalDate =
    explicit && explicit >= chargedAt ? explicit : computed ?? undefined;

  return {
    merchant,
    amount: amountInfo.amount,
    periodDays,
    chargedAt,
    ...(nextRenewalDate ? { nextRenewalDate } : {}),
    ...(amountInfo.currency ? { currency: amountInfo.currency } : {}),
  };
}
