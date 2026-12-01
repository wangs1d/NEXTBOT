// 支付宝 / 微信账单 CSV → 订阅建议（2026-12-01 动态页订阅卡「导入账单」）。
//
// 微信/支付宝不开放 API，唯一官方通道是用户在 App 里导出的账单文件：
//   支付宝：我的账单 → 右上角菜单 → 开具交易流水证明（邮件送达，CSV）
//   微信：我 → 服务 → 钱包 → 账单 → 右上角菜单 → 下载账单（邮件送达，CSV）
// 两者都是 **GBK 编码**、前面带若干行说明文字、列名在「交易时间」那一行。
//
// 这里只做「解析 + 规律检测」，不落库——结果交给确认弹窗，用户勾选后走
// /api/dynamics/subscriptions/import 入库。识别规则与 SubscriptionAuditService
// 同一套口径（同商户归一化 + 金额 ±10% + 标准周期 ±3 天）。
//
// 2 笔扣款（1 个间隔）不足以确认订阅：单独标 tentative=true，确认弹窗里
// 默认不勾——这是「试用期/半截账单」最常见的形状，宁缺毋滥。
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { SubscriptionConfirmInput } from "./subscription-audit-service.js";
import { normalizeMerchant } from "./subscription-audit-service.js";

const require = createRequire(import.meta.url);
type Iconv = {
  decode: (buf: Buffer, encoding: string) => string;
};

let iconvCache: Iconv | null = null;
function iconv(): Iconv {
  if (!iconvCache) iconvCache = require("iconv-lite") as Iconv;
  return iconvCache;
}

/** 与 subscription-audit-service 的 STANDARD_PERIODS 保持一致 */
const PERIODS = [7, 30, 90, 365] as const;
const PERIOD_TOLERANCE_DAYS = 3;
const AMOUNT_TOLERANCE_RATIO = 0.1;
const DAY_MS = 86_400_000;

export type ParsedCsvTransaction = {
  /** 交易时间（ms） */
  date: number;
  merchant: string;
  amount: number;
};

export type CsvSubscriptionSuggestion = SubscriptionConfirmInput & {
  /** true = 只有 2 笔扣款（1 个间隔），周期待用户确认 */
  tentative: boolean;
  /** 检测到的连续扣款笔数（≥2 笔 = 1 个以上间隔） */
  occurrences: number;
};

export type ParsedPaymentCsv = {
  /** 识别出的平台（决定列名/编码细节） */
  platform: "alipay" | "wechat" | "unknown";
  /** 解析出的支出交易条数（供确认弹窗展示「读了 N 笔」） */
  transactions: ParsedCsvTransaction[];
  /** 订阅建议（已按商户去重，按月成本降序） */
  suggestions: CsvSubscriptionSuggestion[];
};

/**
 * base64 的账单文件 → 订阅建议。编码探测：先按 UTF-8 解，
 * 出现乱码替换符（U+FFFD）就回退 GBK——支付宝/微信导出基本是 GBK。
 */
export function parsePaymentCsv(
  base64: string,
  filename = "",
): ParsedPaymentCsv {
  const buf = Buffer.from(base64, "base64");
  const utf8 = buf.toString("utf8");
  const garbled =
    (utf8.match(/\uFFFD/g) ?? []).length / Math.max(1, utf8.length / 16);
  const text = garbled > 0.02 ? iconv().decode(buf, "gbk") : utf8;

  const lines = text
    .split(/\r\n|\r|\n/)
    .map((l) => l.replace(/^#+/, "").trim())
    .filter((l) => l.length > 0);
  const headerIndex = lines.findIndex((l) => l.includes("交易时间"));
  if (headerIndex < 0) {
    return { platform: "unknown", transactions: [], suggestions: [] };
  }
  const header = splitCsvLine(lines[headerIndex]!);
  const col = (name: string): number =>
    header.findIndex((h) => h.includes(name));

  const timeIdx = col("交易时间");
  const merchantIdx = col("交易对方");
  const amountIdx = header.findIndex(
    (h) => h.includes("金额") && !h.includes("收"), // 金额(元) / 金额；排除「收/支」
  );
  const typeIdx = col("收/支");
  if (timeIdx < 0 || merchantIdx < 0 || amountIdx < 0) {
    return { platform: "unknown", transactions: [], suggestions: [] };
  }
  const platform: ParsedPaymentCsv["platform"] = lines[headerIndex]!.includes(
    "交易类型",
  )
    ? "wechat"
    : "alipay";

  const transactions: ParsedCsvTransaction[] = [];
  for (const line of lines.slice(headerIndex + 1)) {
    const cells = splitCsvLine(line);
    const date = parseCsvTime(cells[timeIdx] ?? "");
    const merchant = (cells[merchantIdx] ?? "").trim();
    const amount = parseAmount(cells[amountIdx] ?? "");
    if (date == null || !merchant || amount == null) continue;
    // 只看支出：收入/不计收支的转账不构成订阅扣款
    if (typeIdx >= 0) {
      const t = (cells[typeIdx] ?? "").trim();
      if (t && t !== "支出") continue;
    }
    transactions.push({ date, merchant, amount });
  }

  return {
    platform,
    transactions,
    suggestions: suggestFromTransactions(transactions),
  };
}

/** 从交易流里找订阅建议（按商户归一化分组 → 标准周期规律检测） */
export function suggestFromTransactions(
  transactions: ParsedCsvTransaction[],
): CsvSubscriptionSuggestion[] {
  const groups = new Map<
    string,
    { display: string; items: ParsedCsvTransaction[] }
  >();
  for (const t of transactions) {
    const key = normalizeMerchant(t.merchant);
    const group = groups.get(key) ?? { display: t.merchant, items: [] };
    group.items.push(t);
    groups.set(key, group);
  }

  const suggestions: CsvSubscriptionSuggestion[] = [];
  for (const [, group] of groups) {
    const items = [...group.items].sort((a, b) => a.date - b.date);
    // 取金额最稳的一条链：金额众数近似——用第一笔做基准，过滤 ±10% 外的杂笔
    const base = items[0]!.amount;
    const stable = items.filter(
      (i) => Math.abs(i.amount - base) / base <= AMOUNT_TOLERANCE_RATIO,
    );
    if (stable.length < 2) continue;

    // 相邻间隔：逐段算天数
    const intervals: number[] = [];
    let last = stable[0]!.date;
    for (let i = 1; i < stable.length; i += 1) {
      const gap = (stable[i]!.date - last) / DAY_MS;
      last = stable[i]!.date;
      intervals.push(gap);
    }
    // 相邻间隔是否都 ≈ 某个标准周期（±3 天）；对不齐就不是订阅，放弃
    const period = PERIODS.find((candidate) =>
      intervals.every((g) => Math.abs(g - candidate) <= PERIOD_TOLERANCE_DAYS),
    );
    if (period == null) continue;

    const occurrences = stable.length; // 扣款笔数
    const lastItem = stable[stable.length - 1]!;
    suggestions.push({
      merchant: group.display,
      amount: Number(base.toFixed(2)),
      periodDays: period!,
      lastChargedAt: isoDay(lastItem.date),
      // 2 笔（1 个间隔）只能算疑似：确认弹窗默认不勾
      tentative: occurrences < 3,
      occurrences,
    });
  }

  // 月成本高的排前（与管理页列表口径一致）
  return suggestions.sort(
    (a, b) =>
      ((b.amount ?? 0) * 30) / (b.periodDays ?? 1) -
      ((a.amount ?? 0) * 30) / (a.periodDays ?? 1),
  );
}

/** CSV 行切分（值里带引号包裹的逗号，如商户名「A,B 公司」） */
function splitCsvLine(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        quoted = !quoted;
      }
    } else if (ch === "," && !quoted) {
      cells.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur);
  return cells.map((c) => c.trim());
}

/** 「2026-11-25 10:32:07」/「2026/11/25」→ ms；解析失败 null */
function parseCsvTime(raw: string): number | null {
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(raw.trim());
  if (!m) return null;
  return new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
  ).getTime();
}

/** 「¥25.00」「25.00」「1,280.00」→ number；失败 null */
function parseAmount(raw: string): number | null {
  const cleaned = raw.replace(/[¥￥,\s]/g, "");
  const v = Number(cleaned);
  return Number.isFinite(v) ? Math.abs(v) : null;
}

function isoDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** 开发调试：tsx scripts/parse-csv-sample.ts <文件路径> */
if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}`) {
  const file = process.argv[2];
  if (file) {
    const b64 = readFileSync(file).toString("base64");
    const result = parsePaymentCsv(b64, file);
    console.log(`platform=${result.platform} transactions=${result.transactions.length}`);
    for (const s of result.suggestions) {
      console.log(
        `- ${s.merchant} ¥${s.amount}/${s.periodDays}天 x${s.occurrences}${s.tentative ? "（疑似）" : ""}`,
      );
    }
  }
}
