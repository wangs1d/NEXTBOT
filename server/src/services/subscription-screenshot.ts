// 订阅截图识别（2026-12-13）——把「自动续费 / 免密支付」页面的截图变成待确认的订阅清单。
//
// 主流做法：用户在支付宝「免密支付/自动扣款」、微信「自动续费」、Apple「订阅」或某个
// App 的会员页截一张图 → 视觉模型抽取 → 用户在确认弹层里勾选 → 入库（source=screenshot）。
// 识别只出「待确认」清单，不直接写台账：模型看图可能看错，最后一道确认留给人。
//
// 这里的职责边界：
//   - 提示词负责「看懂图」；本模块负责「别信错」——输出按严格 JSON 解析，逐字段校验、
//     归一（周期 → periodDays、日期补全年份、未来的扣款日回退一年），坏字段丢弃而不报错；
//   - 不碰账本、不碰台账（入库走 /api/dynamics/subscriptions/import，与 CSV 同一个入口）。

/** 识别出的一条订阅（待确认；amount/periodDays 缺省 = 截图里没写，由用户补） */
export interface RecognizedSubscription {
  /** 商户/服务名（保留截图原文） */
  merchant: string;
  /** 每期金额；截图里没有就缺省 */
  amount?: number;
  /** 周期天数（7/30/90/365…）；截图里没有就缺省 */
  periodDays?: number;
  /** 最近一次扣款日 YYYY-MM-DD */
  lastChargedAt?: string;
  /** 下次扣款/续费日 YYYY-MM-DD */
  nextRenewalDate?: string;
  /** 截图里该项是否仍在自动续费（已关闭/已过期为 false，照样列出，默认不勾） */
  autoRenew: boolean;
}

export type SubscriptionVisionExtract = (
  imageBase64: string,
  mimeType: string,
  prompt: string,
  /** 截图所属账号：视觉模型按账号绑定解析 */
  actorId?: string,
) => Promise<string>;

/** 截图大小上限（base64 长度）：手机长截图压到 5MB 以内足够看清 */
export const SCREENSHOT_MAX_BASE64 = 8_000_000;

const PERIOD_DAYS: Record<string, number> = {
  week: 7,
  monthly: 30,
  month: 30,
  quarter: 90,
  quarterly: 90,
  year: 365,
  yearly: 365,
  annual: 365,
};

function isoDay(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function toIsoDay(year: number, month: number, day: number): string | undefined {
  if (month < 1 || month > 12 || day < 1 || day > 31) return undefined;
  const d = new Date(year, month - 1, day);
  // 2 月 30 日这类会被 Date 自动进位成别的日子，不当成合法日期
  if (d.getMonth() !== month - 1 || d.getDate() !== day) return undefined;
  return isoDay(d);
}

/**
 * 把「12-03」「12月3日」这类没写年份的日期补全年份：
 * past=true 取最近的一个不晚于今天（已扣款），false 取最近的一个不早于今天（下次扣款）
 */
function completeYear(raw: string, today: Date, past: boolean): string | undefined {
  const s = String(raw ?? "").trim();
  const full = /^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/.exec(s);
  if (full) return toIsoDay(Number(full[1]), Number(full[2]), Number(full[3]));
  const partial = /^(\d{1,2})[-/.月](\d{1,2})日?$/.exec(s);
  if (!partial) return undefined;
  const m = Number(partial[1]);
  const d = Number(partial[2]);
  const todayIso = isoDay(today);
  const year = today.getFullYear();
  for (const y of past ? [year, year - 1] : [year, year + 1]) {
    const day = toIsoDay(y, m, d);
    if (day && (past ? day <= todayIso : day >= todayIso)) return day;
  }
  return undefined;
}

/**
 * 从模型输出里取出 items 数组：优先整体 JSON.parse；模型偶尔会截断或夹带说明文字，
 * 这时退一步只抠 `"items":[...]` 这一段再解析一次。都不行返回 null。
 */
export function parseScreenshotItems(text: string): unknown[] | null {
  const raw = String(text ?? "").trim().replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/, "");
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  const tryParse = (s: string): unknown => {
    try {
      return JSON.parse(s);
    } catch {
      return undefined;
    }
  };
  let parsed = tryParse(raw.slice(start, end + 1));
  if ((parsed === undefined || !Array.isArray((parsed as { items?: unknown })?.items)) && start > 0) {
    parsed = tryParse(raw.slice(start));
  }
  const items = (parsed as { items?: unknown } | undefined)?.items;
  return Array.isArray(items) ? items : null;
}

/** 逐字段校验 + 归一；没有商户名的条目丢弃（支付宝「自动扣款」列表常常只有名字，照样保留） */
export function normalizeRecognizedItem(
  raw: unknown,
  today: Date,
): RecognizedSubscription | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const merchant = String(r.merchant ?? r.name ?? "").trim().slice(0, 48);
  if (!merchant) return null;

  const amount = Number(r.amount);
  const periodRaw = String(r.period ?? r.cycle ?? "").trim().toLowerCase();
  let periodDays = Number(r.periodDays);
  if (!Number.isFinite(periodDays)) periodDays = PERIOD_DAYS[periodRaw] ?? NaN;
  if (periodRaw === "day" && !(periodDays >= 1)) periodDays = NaN;
  if (!(periodDays >= 1 && periodDays <= 366)) periodDays = NaN;

  const lastChargedAt = completeYear(String(r.lastChargedAt ?? ""), today, true);
  let nextRenewalDate = completeYear(String(r.nextRenewalDate ?? ""), today, false);
  // 模型把「下次扣款」写成了已经过去的日期：按最近扣款日 + 周期推一期，推不出就丢弃
  if (nextRenewalDate && nextRenewalDate < isoDay(today)) {
    if (lastChargedAt && periodDays >= 1) {
      const base = new Date(`${lastChargedAt}T00:00:00`);
      let next = isoDay(new Date(base.getFullYear(), base.getMonth(), base.getDate() + periodDays));
      for (let i = 0; i < 400 && next < isoDay(today); i += 1) {
        const cur = new Date(`${next}T00:00:00`);
        next = isoDay(new Date(cur.getFullYear(), cur.getMonth(), cur.getDate() + periodDays));
      }
      nextRenewalDate = next;
    } else {
      nextRenewalDate = undefined;
    }
  }
  // 同理：扣款日不可能是未来（年份推错了就回退一年）
  let chargedAt = lastChargedAt;
  if (chargedAt && chargedAt > isoDay(today)) {
    const base = new Date(`${chargedAt}T00:00:00`);
    chargedAt = isoDay(new Date(base.getFullYear() - 1, base.getMonth(), base.getDate()));
  }

  return {
    merchant,
    ...(Number.isFinite(amount) && amount > 0 ? { amount: Number(amount.toFixed(2)) } : {}),
    ...(periodDays >= 1 ? { periodDays: Math.round(periodDays) } : {}),
    ...(chargedAt ? { lastChargedAt: chargedAt } : {}),
    ...(nextRenewalDate ? { nextRenewalDate } : {}),
    autoRenew: r.autoRenew !== false && r.enabled !== false,
  };
}

/** 给视觉模型的提示词（今天是几号必须给：截图里的日期常常不带年份） */
export function buildScreenshotPrompt(today: Date): string {
  return [
    "你是订阅管理助手。这是一张手机截图，可能来自支付宝「免密支付/自动扣款」、微信「自动续费」、",
    "Apple「订阅」，或某个 App 的会员/订阅管理页。请找出截图里所有自动续费类订阅项，严格输出 JSON，不要输出任何其它文字。",
    "",
    `今天是 ${isoDay(today)}。`,
    "",
    '输出格式：{"items":[{"merchant":"爱奇艺 黄金VIP","amount":25,"period":"month","lastChargedAt":"2026-12-03","nextRenewalDate":"2027-01-03","autoRenew":true}]}',
    "",
    "规则：",
    "1. merchant 用截图里的原始名称（服务名 + 档位，如「百度网盘 超级会员」），不要翻译、不要改写。",
    "2. amount 是每期金额（人民币元，数字）。截图里没写金额就省略 amount，不要猜。",
    "3. period 只能是 week / month / quarter / year / day 之一，对应连续包周 / 包月 / 包季 / 包年 / 按天；没写就省略。",
    "4. lastChargedAt 是最近一次扣款日，nextRenewalDate 是下次扣款/到期日，都用 YYYY-MM-DD。",
    "   截图里只有「12月3日」这种不带年份的日期时：写着「已扣」的按最近的过去日期补全年份；",
    "   写着「下次」「到期」「将扣款」的按最近的未来日期补全年份。推不出就省略，不要编。",
    "5. autoRenew：该项显示生效中 / 已开启 / 连续包月 → true；显示已关闭 / 已过期 / 已退订 → false（仍然列出）。",
    "6. 顶部合计（如「本月实际扣款 ¥95」）、状态栏时间、页面标题、按钮文字都不是订阅，不要列。",
    "7. 截图里没有订阅项时输出 {\"items\":[]}。",
  ].join("\n");
}

/**
 * 识别一张截图里的订阅。只负责「看图 + 归一」，不落库。
 * 视觉模型调用失败会原样抛出，由路由层转成用户可读的错误。
 */
export async function recognizeSubscriptionsFromScreenshot(args: {
  imageBase64: string;
  mimeType: string;
  visionExtract: SubscriptionVisionExtract;
  /** 截图所属账号（透传给视觉通道） */
  actorId?: string;
  now?: Date;
}): Promise<{ items: RecognizedSubscription[]; raw: string }> {
  const today = args.now ?? new Date();
  const todayMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate());
  const raw = await args.visionExtract(
    args.imageBase64,
    args.mimeType,
    buildScreenshotPrompt(todayMidnight),
    args.actorId,
  );
  const parsed = parseScreenshotItems(raw);
  if (!parsed) throw new Error("没看懂这张截图，换一张「自动续费 / 免密支付」页面的截图试试");
  const items: RecognizedSubscription[] = [];
  for (const entry of parsed) {
    const item = normalizeRecognizedItem(entry, todayMidnight);
    if (item) items.push(item);
  }
  return { items, raw };
}
