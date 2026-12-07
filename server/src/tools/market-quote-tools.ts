import type { ToolRegistry } from "./tool-registry.js";
import { registerReceiptShaper } from "./receipt-shaping.js";
import * as iconv from "iconv-lite";

/**
 * market.quote —— 股票/指数实时报价（2026-11-06 新增）。
 *
 * 为什么需要专用行情工具：行情类事实走 search_web 拿到的是新闻快照，
 * 无发布日期、新旧混杂（2026-11-06 事故：11·5 大跌被搜成「大涨」，模型把
 * 旧文里的反弹数据当最新收盘）。报价这种「一个数字就是一个事实」的查询，
 * 正路是行情接口直出，搜索只负责「为什么涨跌」。
 *
 * 数据源：腾讯行情 qt.gtimg.cn（免 key、免鉴权，GBK 编码）。
 * 回执纪律：每条报价自带 quoteTime（交易所最近成交时刻），模型必须把
 * 「数据是哪天的」说清楚——这是对 search_web 时代「静默拿旧数据当今天」
 * 的结构性纠正。
 */

/** 常用别名 → 交易所代码。覆盖口语高频标的；长尾直接传代码。 */
const SYMBOL_ALIASES: Record<string, string> = {
  上证指数: "sh000001",
  上证: "sh000001",
  大盘: "sh000001",
  沪指: "sh000001",
  深证成指: "sz399001",
  深成指: "sz399001",
  创业板指: "sz399006",
  创业板: "sz399006",
  沪深300: "sh000300",
  科创50: "sh000688",
  恒生指数: "hkHSI",
  恒指: "hkHSI",
  道琼斯: "usDJI",
  道指: "usDJI",
  纳斯达克: "usIXIC",
  纳指: "usIXIC",
  标普500: "usINX",
  标普: "usINX",
  罗素2000: "usRUT",
  特斯拉: "usTSLA",
  苹果: "usAAPL",
  英伟达: "usNVDA",
  微软: "usMSFT",
  亚马逊: "usAMZN",
  谷歌: "usGOOG",
  Meta: "usMETA",
  // 外汇（2026-11-14 接线审计：复合层 quote 分支宣传「汇率」，执行器却解析不了
  // 汇率词——真实探针里「BTC」直接报错。腾讯接口 wh 前缀全市场可用，补齐口语高频对）
  美元汇率: "whUSDCNY",
  美元人民币: "whUSDCNY",
  欧元汇率: "whEURCNY",
  港币汇率: "whHKDCNY",
  英镑汇率: "whGBPCNY",
  澳元汇率: "whAUDCNY",
  加元汇率: "whCADCNY",
  新加坡元汇率: "whSGDCNY",
  新币汇率: "whSGDCNY",
};

/** 直接代码形态：两位市场前缀 + 4-6 位数字 / 或市场前缀 + 字母代码（usDJI/hkHSI）。 */
const RAW_CODE_RE = /^[a-z]{2}[A-Za-z0-9]{2,6}$/i;

const MARKET_LABELS: Record<string, string> = {
  sh: "A股",
  sz: "A股",
  hk: "港股",
  us: "美股",
  wh: "外汇",
};

function resolveSymbol(raw: string): string | null {
  const s = raw.trim();
  if (!s) return null;
  const alias = SYMBOL_ALIASES[s] ?? SYMBOL_ALIASES[s.toLowerCase()] ?? SYMBOL_ALIASES[s.toUpperCase()];
  if (alias) return alias;
  if (RAW_CODE_RE.test(s)) return s;
  return null;
}

/**
 * 从用户本轮原话确定性提取行情标的（2026-11-21 根治 P2）。
 *
 * 背景：旧实现只读模型填的 symbols，模型漏填/少填（「特斯拉和英伟达」只填一个）
 * 就少查一个标的——用户原话才是权威意图源。服务端自己扫描原话，覆盖模型参数。
 *
 * 只认两类，避免把普通英文词误当代码：
 *   1) 已知别名（上证/纳指/特斯拉/美元汇率…），长词优先匹配；
 *   2) 严格交易所前缀代码（sh/sz/hk/us/wh + 2~6 位字母数字）。
 * 按原话首次出现顺序去重、最多 8 个（与 handler 既有上限一致）。
 * 纯函数、不读时钟、无 IO。
 */
export function extractSymbolsFromUserText(userText: string | undefined | null): string[] {
  const t = (userText ?? "").trim();
  if (!t) return [];
  const hits: Array<{ index: number; code: string }> = [];
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  // 1) 别名：长词优先，避免「上证指数」被「上证」抢先截断产生歧义（同码去重后无碍，但顺序更稳）
  const aliases = Object.entries(SYMBOL_ALIASES).sort((a, b) => b[0].length - a[0].length);
  for (const [alias, code] of aliases) {
    const re = new RegExp(escape(alias), "gi");
    let m: RegExpExecArray | null;
    while ((m = re.exec(t)) !== null) {
      hits.push({ index: m.index, code });
    }
  }

  // 2) 严格市场前缀代码（仅 sh/sz/hk/us/wh），排除普通英文单词误判
  // 真实代码第 3 位必为大写字母或数字（sh000001/usAAPL/whUSDCNY），借此排除
  // what/where/use 这类以 wh/us 开头的普通英文单词；全小写裸词一律不当代码。
  const codeRe = /[a-zA-Z]{2}[A-Z0-9][A-Za-z0-9]{1,5}/g;
  let m: RegExpExecArray | null;
  while ((m = codeRe.exec(t)) !== null) {
    const raw = m[0];
    if (/^(sh|sz|hk|us|wh)/i.test(raw) && RAW_CODE_RE.test(raw)) {
      hits.push({ index: m.index, code: raw });
    }
  }

  // 3) 按出现顺序去重（大小写不敏感），最多 8 个
  hits.sort((a, b) => a.index - b.index);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const h of hits) {
    const key = h.code.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(h.code);
    if (out.length >= 8) break;
  }
  return out;
}

/** 解析行情时间戳：A 股 `20261106150003` / 美股港股 `2026-11-05 17:15:59` 或 `2026/11/6 15:00:03`（均为北京时间）。 */
function parseQuoteTime(raw: string | undefined): string | undefined {
  const s = raw?.trim() ?? "";
  if (!s) return undefined;
  const pad = (v: string): string => v.padStart(2, "0");
  let m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(s);
  if (m) {
    return `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}+08:00`;
  }
  m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?/.exec(s);
  if (m) {
    return `${m[1]}-${pad(m[2])}-${pad(m[3])}T${pad(m[4])}:${m[5]}:${(m[6] ?? "00").padStart(2, "0")}+08:00`;
  }
  return undefined;
}

type TencentQuoteLine = {
  code: string;
  name: string;
  price: number;
  prevClose: number;
  change: number;
  changePct: number;
  quoteTime?: string;
};

/** 解析一行 `v_sh000001="1~上证指数~000001~3245.60~..."`。
 *  字段口径（0 起）：1=名称 3=最新价 4=昨收 30=时间 31=涨跌 32=涨跌幅。
 *  涨跌/涨跌幅自算（最新价 vs 昨收），不依赖 31/32——各市场字段布局有差异，
 *  但 3/4 两位全市场稳定，方向性数据必须用最稳的口径。
 *  外汇（wh 前缀，2026-11-14 实测）布局不同：4 位恒为 0，昨收落在 6 位，
 *  时间在 5 位（14 位数字）——4 位无效时取 6 位兜底。 */
function parseQuoteLine(code: string, fields: string[]): TencentQuoteLine | null {
  const name = fields[1]?.trim() ?? "";
  const price = Number(fields[3]);
  const prevPrimary = Number(fields[4]);
  const prevFallback = Number(fields[6]);
  const prevClose =
    Number.isFinite(prevPrimary) && prevPrimary > 0
      ? prevPrimary
      : Number.isFinite(prevFallback) && prevFallback > 0
        ? prevFallback
        : NaN;
  if (!name || !Number.isFinite(price) || price <= 0 || !Number.isFinite(prevClose) || prevClose <= 0) {
    return null;
  }
  const change = price - prevClose;
  const changePct = (change / prevClose) * 100;
  return {
    code,
    name,
    price,
    prevClose,
    change,
    changePct,
    quoteTime: parseQuoteTime(fields[30]) ?? parseQuoteTime(fields[5]),
  };
}

function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/**
 * 行情字段维度解析（2026-12-07，与天气 parseWeatherQueryScope 同构）：问什么维度给什么维度。
 *
 * 背景：标的粒度已由 extractSymbolsFromUserText 按 query 驱动，但字段粒度仍是全量——
 * 问「特斯拉现在多少钱」回执也带 prevClose/change/changePct，「回执是事实来源」契约下
 * 模型照单全收。服务端从原话解析维度，回执只放问到的字段：
 * - price：多少钱/多少点/现价/报价/汇率 → 只留 price（quoteTime 必留，防旧数据纪律）；
 * - change：涨/跌/涨幅 → 留 price+change+changePct+prevClose（涨跌以现价为锚）；
 * - 两者都点到或都解析不出（「大盘怎么样」概览）→ null/全量，不裁。
 * 纯函数、不读时钟。
 */
export interface QuoteQueryScope {
  aspects: { price: boolean; change: boolean };
}

export function parseQuoteQueryScope(userText: string | undefined | null): QuoteQueryScope | null {
  const t = (userText ?? "").replace(/\s+/g, "");
  if (!t) return null;
  const aspects = { price: false, change: false };
  if (/多少钱|多少点|什么价|现价|价格|报价|汇率|点位|多少元|多少美|多少港|几块/.test(t)) aspects.price = true;
  if (/涨|跌|涨幅|跌幅|红还是绿|红了吗|绿了|表现(如何|怎么样|怎样)?/.test(t)) aspects.change = true;
  if (!aspects.price && !aspects.change) return null;
  if (aspects.price && aspects.change) return null; // 双维度=概览级提问，走全量
  return { aspects };
}

export function registerMarketQuoteTools(registry: ToolRegistry): void {
  // query 驱动回执整形统一层（2026-12-07）：handler 恒出全量字段，出口按原话裁维度。
  registerReceiptShaper("market.quote", {
    parseScope: parseQuoteQueryScope,
    shape: shapeQuoteReceipt,
  });
  registry.register("market.quote", async (input, context) => {
    // 权威意图源 = 用户原话（2026-11-21 根治 P2）：服务端自己扫描原话里的标的，
    // 覆盖模型漏填/少填的 symbols；原话里没有任何标的时才退回模型参数。
    const fromText = extractSymbolsFromUserText(context?.userText);
    const rawList =
      fromText.length > 0
        ? fromText
        : Array.isArray(input.symbols)
          ? input.symbols.map((s) => String(s))
          : String(input.symbols ?? "")
              .split(/[,，\s]+/)
              .filter(Boolean);
    const seen = new Set<string>();
    const codes: Array<{ code: string; source: string }> = [];
    const unresolved: string[] = [];
    for (const raw of rawList) {
      if (codes.length >= 8) break;
      const code = resolveSymbol(raw);
      if (!code) {
        unresolved.push(raw);
        continue;
      }
      const key = code.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      codes.push({ code, source: raw });
    }

    if (codes.length === 0) {
      return {
        ok: false,
        error:
          "没有可识别的标的代码。支持常见别名（上证指数/纳指/道指/特斯拉/美元汇率等）或交易所代码（sh000001/usIXIC/hk00700/whUSDCNY），请核对后重试。",
        unresolved,
      };
    }

    const url = `https://qt.gtimg.cn/q=${codes.map((c) => c.code).join(",")}`;
    let text: string;
    try {
      const res = await fetch(url, {
        signal: AbortSignal.timeout(8000),
        headers: { "User-Agent": "Mozilla/5.0 (Nextbot market.quote)" },
      });
      if (!res.ok) {
        return { ok: false, error: `行情接口 HTTP ${res.status}` };
      }
      // 腾讯行情是 GBK 编码，必须显式解码，否则中文名全是乱码
      text = iconv.decode(Buffer.from(await res.arrayBuffer()), "gbk");
    } catch (err) {
      return { ok: false, error: `行情接口请求失败：${err instanceof Error ? err.message : String(err)}` };
    }

    const quotes: Array<Record<string, unknown>> = [];
    const missing: string[] = [];
    for (const { code, source } of codes) {
      const m = new RegExp(`v_${code.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}="([^"]*)"`).exec(text);
      const fields = m?.[1]?.split("~") ?? [];
      const parsed = parseQuoteLine(code, fields);
      if (!parsed) {
        missing.push(source);
        continue;
      }
      const prefix = code.slice(0, 2).toLowerCase();
      quotes.push({
        query: source,
        symbol: code,
        name: parsed.name,
        market: MARKET_LABELS[prefix] ?? "未知",
        price: round2(parsed.price),
        prevClose: round2(parsed.prevClose),
        change: round2(parsed.change),
        changePct: `${parsed.changePct >= 0 ? "+" : ""}${round2(parsed.changePct)}%`,
        quoteTime: parsed.quoteTime,
      });
    }

    if (quotes.length === 0) {
      return {
        ok: false,
        error: "行情接口没有返回任何有效报价（标的代码可能不存在）。",
        missing,
      };
    }

    // 字段维度裁剪已收口到统一层（2026-12-07 receipt-shaping）：handler 恒构造
    // 全量字段回执，出口按 parseQuoteQueryScope 的解析结果裁剪（见 shapeQuoteReceipt）。

    return {
      ok: true,
      quotes,
      ...(missing.length > 0 ? { missing } : {}),
      // 查询范围来源标注（2026-11-21）：标的优先取用户原话，模型参数仅兜底；
      // 回执如实透出，便于排查「少查标的」并防止模型把兜底结果说成用户点名的。
      symbolsFromUserText: fromText.length > 0,
      quoteCount: quotes.length,
      note: "price 是交易所最近成交快照。quoteTime 是该报价的时间：不是今天就是最近收盘，回复中必须说明数据是哪天的；报价只回答「多少」，涨跌原因仍需 search_web。",
    };
  });
}

/**
 * 行情回执字段裁剪（统一层 shaper，2026-12-07）：问价只给价，问涨跌才带涨跌字段。
 * quoteTime 任何裁剪下都保留——「数据是哪天的」是回执纪律，不是可选信息。
 * 输出与旧 handler 内联分支逐字段一致（迁移不改行为）。
 */
function shapeQuoteReceipt(
  result: Record<string, unknown>,
  scope: { aspects: { price: boolean; change: boolean } },
  userText: string | undefined | null,
): Record<string, unknown> {
  const quotes = Array.isArray(result.quotes) ? (result.quotes as Array<Record<string, unknown>>) : [];
  const shapeOne = (q: Record<string, unknown>): Record<string, unknown> => {
    if (scope.aspects.price && !scope.aspects.change) {
      return {
        query: q.query,
        symbol: q.symbol,
        name: q.name,
        market: q.market,
        price: q.price,
        quoteTime: q.quoteTime,
      };
    }
    // change：涨跌以现价为锚，price/prevClose/change/changePct 一起给。
    return {
      query: q.query,
      symbol: q.symbol,
      name: q.name,
      market: q.market,
      price: q.price,
      prevClose: q.prevClose,
      change: q.change,
      changePct: q.changePct,
      quoteTime: q.quoteTime,
    };
  };
  const queryScope = scope.aspects.price ? "price" : "change";
  console.log(`[market.quote] 字段裁剪=${queryScope}（原话：${userText ?? "-"}）`);
  return { ...result, quotes: quotes.map(shapeOne), queryScope };
}
