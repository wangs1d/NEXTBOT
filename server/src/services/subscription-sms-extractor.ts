// 订阅短信抽取器（零 LLM，2026-12-08）
//
// 设备直读通道：不依赖邮箱，直接读用户手机里的会员/续费短信（银行扣款、
// 平台续费成功、运营商代扣）。与邮件抽取的差异：
//   1. 发件人是号码，不能拿它当商户名——必须命中已知服务商，否则宁可不生成；
//   2. 必须出现「会员/订阅/续费」语境（一次性消费短信不算订阅）；
//   3. 必须出现已发生扣款的证据（扣款/扣费/代扣/续费成功…），
//      「开通会员享优惠」这类营销短信直接跳过。
import {
  detectSubscriptionPeriodDays,
  extractSubscriptionAmount,
  matchKnownSubscriptionService,
  subscriptionLocalDay,
} from "./subscription-mail-extractor.js";

export interface SubscriptionSmsLike {
  address?: string;
  body: string;
  /** 短信时间（毫秒时间戳，取手机短信库 DATE） */
  atMs?: number;
}

export interface SubscriptionSmsExtraction {
  merchant: string;
  amount: number;
  periodDays: number;
  /** 扣款日 YYYY-MM-DD（取短信日期） */
  chargedAt: string;
  currency?: string;
}

/** 订阅语境：必须有周期付费语义，避免把一次性消费当成订阅。 */
const SUBSCRIPTION_CONTEXT_PATTERN =
  /(订阅|续费|自动续费|会员|包月|包年|vip|subscription|renewal|membership)/i;

/** 已发生扣款的证据（续费/扣款类短信才会带）。 */
const CHARGE_EVIDENCE_PATTERN = /(扣款|扣费|代扣|已扣|扣取|续费成功|续费|支付成功|付款成功|消费|缴费)/i;

/** 营销/开通引导词：带这些词且没有已扣款证据的短信是广告，不是扣款。 */
const OFFER_PATTERN = /(开通|办理|领取|限时|优惠|折扣|立减|首月|体验|返现|红包|抽奖)/i;

/** 退订尾巴（营销短信标配）。 */
const UNSUBSCRIBE_PATTERN = /(退订|拒收|回复\s*[tTnN]\b|unsubscribe)/i;

/** 验证码短信不参与订阅识别。 */
const OTP_PATTERN = /(验证码|校验码|动态码|verification\s*code|\botp\b)/i;

/**
 * 从一条短信里抽取订阅信息。
 * 返回 null 表示不是「已发生的订阅扣款」——调用方据此保持台账干净。
 */
export function extractSubscriptionFromSms(sms: SubscriptionSmsLike): SubscriptionSmsExtraction | null {
  const text = sms.body ?? "";
  if (!text.trim()) return null;
  if (OTP_PATTERN.test(text)) return null;

  // 商户必须来自已知服务商目录（号码/银行名都不能当订阅商户）
  const merchant = matchKnownSubscriptionService(text);
  if (!merchant) return null;

  if (!SUBSCRIPTION_CONTEXT_PATTERN.test(text)) return null;
  if (!CHARGE_EVIDENCE_PATTERN.test(text)) return null;
  if (UNSUBSCRIBE_PATTERN.test(text) || OFFER_PATTERN.test(text)) return null;

  const amountInfo = extractSubscriptionAmount(text);
  if (!amountInfo) return null;

  return {
    merchant,
    amount: amountInfo.amount,
    periodDays: detectSubscriptionPeriodDays(text, 30),
    chargedAt: subscriptionLocalDay(sms.atMs),
    ...(amountInfo.currency ? { currency: amountInfo.currency } : {}),
  };
}
