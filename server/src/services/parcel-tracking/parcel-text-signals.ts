/**
 * 从自由文本里抽快递信号（2026-12-13）。
 *
 * 两个入口共用这一份规则：
 *   1. **被动**：短信 / 邮件 / 手机通知里识别出的快递内容（onParcelSignal），
 *      用来把「已签收」「已入柜」这类后续短信接进追踪，而不是被台账去重丢掉；
 *   2. **查询**：快递100 查回来的节点原文（取件码、柜机名、快递员电话都在 text 里）。
 *
 * 零 LLM，全部确定性规则。抽不准时宁可不填（`undefined`），界面那边有兜底
 * （没取件码就不显示大号码，不知道柜机就不显示柜机名），绝不编造。
 */
import type { ParcelLocker, ParcelCourier } from "./parcel-record.js";
import type { ParcelStatus } from "./parcel-status.js";

/** 从一段文本里抽到的信号 */
export type ParcelTextSignals = {
  status?: ParcelStatus;
  pickupCode?: string;
  locker?: ParcelLocker;
  courier?: ParcelCourier;
  /** 文本里出现了柜机/驿站字样（用于「已签收=已入柜」的判定） */
  pickupHint: boolean;
};

/**
 * 取件码形态（按常见平台排）：
 *   - 丰巢/菜鸟：`8-2-3010`、`1-12-1234`（货架-层-序号，带短横线）
 *   - 驿站：`1582` / `5-1582` / `取件码 12345678`
 *   - 手机尾号自提：「取件码 5**2」
 * 只认「取件码」字样附近的，避免把运单号、金额、时间误当取件码。
 */
const PICKUP_CODE_PATTERNS: RegExp[] = [
  /取件码[^\d]{0,6}([0-9]{1,3}(?:-[0-9]{1,4}){1,2}(?:-[0-9]{1,4})?)/,
  /取件码[^\d]{0,6}([0-9A-Za-z]{4,12})/,
  /提货码[^\d]{0,6}([0-9]{4,10})/,
  /取货码[^\d]{0,6}([0-9]{1,3}(?:-[0-9]{1,4}){1,2})/,
  /凭证码[^\d]{0,6}([0-9]{4,10})/,
  /(?:密码|code)[:：\s]*([0-9]{4,8})/i,
];

/** 柜机/驿站名 */
const LOCKER_NAME_PATTERNS: RegExp[] = [
  /(丰巢[^，。,\s]{0,12}?柜?(?:\([^)]{1,20}\)|（[^）]{1,20}）)?)/,
  /(菜鸟驿站[^，。,\s]{0,12})/,
  /([\u4e00-\u9fa5A-Za-z0-9]{2,16}(?:快递柜|智能柜|自提柜|自提点|代收点|驿站))/,
  /(驿站[^，。,\s]{0,10})/,
];

/** 免费保管时长：`免费保管2天` / `超过24小时将收取保管费` */
const FREE_STORAGE_PATTERNS: RegExp[] = [
  /免费保管\s*([0-9]{1,3})\s*(天|日|小时)/,
  /([0-9]{1,3})\s*(天|小时)内\s*免费/,
  /超过\s*([0-9]{1,3})\s*(天|小时)[^\n]{0,8}保管/,
];

/** 快递员电话（手机号或带区号的座机） */
const PHONE_RE = /(1[3-9]\d{9})/;
const PHONE_MASKED_RE = /(1[3-9]\d)[*＊]{4}(\d{4})/;

/** 快递员姓名：`快递员 李师傅` / `派送员：王明` */
const COURIER_NAME_RE = /(?:快递员|派送员|配送员|投递员)[:：\s]*([\u4e00-\u9fa5]{2,4}(?:师傅)?)/;

/**
 * 状态关键词（顺序即优先级：越具体越先判）。
 * 「已签收」放在「已入柜」之后：柜机件常写成「已签收，已存入丰巢」，
 * 对用户而言该说的是「去取」而不是「已签收」。
 */
const STATUS_RULES: Array<{ status: ParcelStatus; re: RegExp }> = [
  { status: "returned", re: /退回|退件|已退|拒收后退回/ },
  { status: "exception", re: /超时未取|异常|疑难|丢件|破损|无人认领/ },
  { status: "awaiting_pickup", re: /已入柜|存入.{0,6}(柜|驿站)|暂存|待取件|请凭取件码|凭取件码|取件码|代收|驿站|丰巢|快递柜/ },
  { status: "delivered", re: /已签收|签收成功|已送达|投递成功|已代收/ },
  { status: "out_for_delivery", re: /派送中|正在派送|派件中|快递员正在|即将送达/ },
  { status: "collected", re: /已揽收|已收取|揽件|已收件/ },
  { status: "in_transit", re: /运输中|在途|已到达|转运|分拣|发往/ },
];

/** 柜机/驿站字样（任何一条命中都算 pickupHint） */
const PICKUP_HINT_RE = /(丰巢|快递柜|智能柜|驿站|自提柜|代收点|菜鸟驿站|自提点)/;

/** 方括号里的承运商品牌名（短信签名 `【顺丰速运】`）：不是柜机地址 */
const CARRIER_BRACKET_RE = /(顺丰|中通|圆通|韵达|申通|京东|邮政|EMS|极兔|德邦|天天|百世|快递|速运|物流|速递)/i;

/** 从文本推断状态（抽不准返回 undefined，绝不猜） */
export function inferParcelStatus(text: string): ParcelStatus | undefined {
  const t = String(text ?? "");
  if (!t.trim()) return undefined;
  for (const rule of STATUS_RULES) {
    if (rule.re.test(t)) return rule.status;
  }
  return undefined;
}

/** 抽取件码 */
export function extractParcelPickupCode(text: string): string | undefined {
  const t = String(text ?? "");
  for (const re of PICKUP_CODE_PATTERNS) {
    const m = re.exec(t);
    const code = m?.[1]?.trim();
    // 过滤掉把运单号尾巴当取件码的情况：13 位以上连续数字不是取件码
    if (code && !/^\d{13,}$/.test(code)) return code;
  }
  return undefined;
}

/** 抽柜机 / 驿站信息（名称、地址线索、免费保管时长 → 到期时刻） */
export function extractParcelLocker(text: string, now: number): ParcelLocker | undefined {
  const t = String(text ?? "");
  if (!PICKUP_HINT_RE.test(t)) return undefined;
  const locker: ParcelLocker = {};
  for (const re of LOCKER_NAME_PATTERNS) {
    const m = re.exec(t);
    const name = m?.[1]?.trim();
    if (name) {
      locker.name = name;
      break;
    }
  }
  if (!locker.name) locker.name = "快递柜";
  // 地址线索：柜机名前面/后面紧跟的方括号内容 `【杭州西溪谷】丰巢` / `丰巢(西溪谷店)`。
  // 取全部方括号再挑：短信开头常是 `【顺丰速运】` 这种品牌前缀，不能当地址。
  const brackets = [...t.matchAll(/【([^】]{2,24})】/g)].map((m) => m[1]!.trim());
  const address = brackets.find((b) => !CARRIER_BRACKET_RE.test(b));
  if (address) locker.address = address;
  // 「丰巢(西溪谷店)」这种括号店名，没找到方括号地址时用
  if (!locker.address) {
    const shop = /[（(]([^）)]{2,20}(?:店|中心|小区))[）)]/.exec(t)?.[1]?.trim();
    if (shop) locker.address = shop;
  }
  for (const re of FREE_STORAGE_PATTERNS) {
    const m = re.exec(t);
    if (!m) continue;
    const n = Number(m[1]);
    if (!Number.isFinite(n) || n <= 0) continue;
    const unit = m[2];
    const ms = unit === "小时" ? n * 60 * 60_000 : n * 24 * 60 * 60_000;
    locker.freeDays = unit === "小时" ? Math.max(1, Math.round(n / 24)) : n;
    locker.freeUntil = new Date(now + ms).toISOString();
    break;
  }
  return locker;
}

/** 抽快递员（姓名 / 电话；手机号可能被打码） */
export function extractParcelCourier(text: string): ParcelCourier | undefined {
  const t = String(text ?? "");
  const name = COURIER_NAME_RE.exec(t)?.[1]?.trim();
  const phone =
    PHONE_RE.exec(t)?.[1] ??
    (() => {
      const m = PHONE_MASKED_RE.exec(t);
      return m ? `${m[1]}****${m[2]}` : undefined;
    })();
  if (!name && !phone) return undefined;
  return { ...(name ? { name } : {}), ...(phone ? { phone } : {}) };
}

/** 一次抽齐（被动入口与查询入口共用） */
export function extractParcelTextSignals(text: string, now: number): ParcelTextSignals {
  const t = String(text ?? "");
  const pickupHint = PICKUP_HINT_RE.test(t);
  const status = inferParcelStatus(t);
  const pickupCode = extractParcelPickupCode(t);
  const locker = extractParcelLocker(t, now);
  const courier = extractParcelCourier(t);
  return {
    ...(status ? { status } : {}),
    ...(pickupCode ? { pickupCode } : {}),
    ...(locker ? { locker } : {}),
    ...(courier ? { courier } : {}),
    pickupHint,
  };
}

/**
 * 单号归一：去空格、短横线、大写（快递100 的单号输入习惯）。
 * 保留字母数字——「SF1234567890」「1234567890123」都原样。
 */
export function normalizeTrackingNo(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .toUpperCase()
    .replace(/[\s\-_]/g, "");
}

/** 单号形态校验：6~40 位字母数字，且至少 6 位数字（快递单号几乎都满足；手机号/取件码会被挡） */
export function looksLikeTrackingNo(raw: unknown): boolean {
  const s = normalizeTrackingNo(raw);
  if (!/^[A-Z0-9]{6,40}$/.test(s)) return false;
  const digits = s.replace(/\D/g, "").length;
  if (digits < 6) return false;
  // 纯 11 位手机号不是单号
  if (/^1[3-9]\d{9}$/.test(s)) return false;
  // 取件码形态：短横线分组的「货架-层-序号」（8-2-3010 / 1-12-1234）——
  // 归一后拼成一串数字，很容易被误当成单号
  if (/^\d{1,3}(-\d{1,4}){1,2}$/.test(String(raw ?? "").trim())) return false;
  return true;
}
