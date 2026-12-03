// 短信有用性判定（2026-12-03 用户定调）。
//
// 背景：短信已经接入，但「全部塞进 Agent 上下文」会把验证码、广告、运营商促销
// 一起喂给模型——既浪费 token，也容易让模型复述验证码/被营销话术带跑。
//
// 两套闸（宽严不同）：
//   - assessSmsUsefulness：**进 prompt** 的严格白名单。判定顺序（不可调换）：
//       1. 先过账单/快递分类器：命中业务（账单/快递/取件码）→ 有用；
//       2. 纯验证码（没有业务上下文）→ 无用；
//       3. 明显广告/营销/运营商促销 → 无用；
//       4. 有真实生活信号（预约/航班/酒店/面试/缴费/到账…）→ 有用；
//       5. 其余一律视为无信息量，不进上下文。
//   - isJunkSms：「动态页短信卡」的黑名单。只挡验证码/广告营销/无内容寒暄，
//     航班、酒店、预约、转账到账、个人消息等全部允许动态捕捉——短信不只有
//     快递取件，其他有用内容也要进来。
//
// 复合内容（「账单验证码 123456，扣款 12.34 元」）保留业务信息，但验证码数字
// 必须脱敏后才能进 prompt——见 redactOtp。
import { classifyBillParcel, type BillParcelMatch } from "./bill-parcel-classifier.js";

export type SmsUsefulness = {
  useful: boolean;
  reason: "bill_parcel" | "otp" | "spam" | "life_signal" | "no_signal";
  match: BillParcelMatch;
};

/** 广告/营销/运营商促销：没有业务上下文时直接挡掉 */
const SPAM_PATTERN =
  /(退订|拒收|回复\s*TD|营销|推广|促销|优惠|折扣|限时|特惠|领取|抽奖|中奖|贷款|办卡|代办|招聘|兼职|刷单|积分兑换|会员日|活动价|广告|点击链接|戳链接|下载APP|流量包|套餐升级|宽带办理)/i;

/**
 * 真实交易/物流动词：用来区分「账单短信」与「顺手提到套餐/流量包的营销短信」。
 * 营销文案常含「流量包/套餐」而被账单分类器误判为话费账单，若既没有金额
 * 也没有这类动词，就按广告挡掉。
 */
const TRANSACTION_PATTERN =
  /(消费|支出|扣款|扣费|已扣|入账|到账|转账|还款|缴费|欠费|账单|出账|应还|发货|配送|派送|签收|取件|快递单号|预约成功|已出票)/;

/** 生活信号：不是账单/快递，但值得 Agent 知道（预约、出行、办事、到账…） */
const LIFE_SIGNAL_PATTERN =
  /(预约|挂号|就诊|体检|复诊|报告|疫苗|航班|机票|高铁|列车|车次|登机|值机|登机口|行李|延误|改签|退票|酒店|民宿|入住|退房|行程|面试|笔试|会议|考试|成绩|录取|报到|缴费|欠费|到期|续费|扣费|还款|账单|出账|应还|到账|转账|收入|支出|退款|报销|工资|奖金|取件|快递|包裹|发货|配送|派送|签收|驿站|快递柜|订单|送达|违章|罚单|停电|停水|燃气|物业|租房|搬家)/;

/** 验证码语义（与分类器同口径，但这里用于脱敏/阻断） */
const OTP_PATTERN =
  /(验证码|校验码|动态码|确认码|安全码|verification\s*code|security\s*code|one[-\s]?time\s*(?:code|password)|\botp\b)/i;

/** 验证码数字脱敏：只替换「验证码」附近的 4-8 位数字，不动金额/单号 */
export function redactOtp(text: string): string {
  return String(text ?? "").replace(
    /((?:验证码|校验码|动态码|确认码|安全码)\D{0,8})\d{4,8}/gi,
    "$1******",
  );
}

/**
 * 营销噪音判定（短信与账单/快递台账共用）。
 *
 * 分类器只看关键词，「办理5G流量包、套餐升级享特惠」会被判成话费账单，
 * 于是广告既进上下文又进动态页账单卡。这里加一道闸：有营销词、且没有金额
 * 也没有真实交易/物流动词时，按广告处理，不进 prompt 也不落台账。
 */
export function isPromotionalNoise(text: string, match?: BillParcelMatch): boolean {
  const body = String(text ?? "");
  if (!SPAM_PATTERN.test(body)) return false;
  const m = match ?? classifyBillParcel({ text: body });
  return m.amount == null && !TRANSACTION_PATTERN.test(body);
}

/**
 * 判定一条短信值不值得进 Agent 上下文。
 * 注意：这里只回答「进不进 prompt」；账单/快递的落台账由 BillParcelIngestService 负责。
 */
export function assessSmsUsefulness(text: string): SmsUsefulness {
  const body = String(text ?? "").trim();
  if (!body) {
    return { useful: false, reason: "no_signal", match: classifyBillParcel({ text: "" }) };
  }
  const match = classifyBillParcel({ text: body });
  // 业务内容优先：哪怕里面夹了验证码，也保留（验证码稍后脱敏）。
  // 但要排除「营销短信顺口提了流量包/套餐」——那种会被账单规则误判，
  // 既无金额也无交易动词时按广告处理。
  if (match.categories.length > 0) {
    if (isPromotionalNoise(body, match)) return { useful: false, reason: "spam", match };
    return { useful: true, reason: "bill_parcel", match };
  }
  if (match.isOtpOnly || OTP_PATTERN.test(body)) {
    return { useful: false, reason: "otp", match };
  }
  if (SPAM_PATTERN.test(body)) return { useful: false, reason: "spam", match };
  if (LIFE_SIGNAL_PATTERN.test(body)) return { useful: true, reason: "life_signal", match };
  return { useful: false, reason: "no_signal", match };
}

/** 无信息量寒暄（"好的/收到/谢谢"）：不算短信要事 */
const GREETING_PATTERN =
  /^(?:(?:好的?|收到|谢谢|多谢|嗯+|行|ok|OK|在吗|你好|早安|晚安)[。！!，,、~\s]*)+$/;

/**
 * 动态捕捉闸（2026-12-03）：垃圾短信挡在外面，其余都允许进「动态」页的短信卡。
 *
 * 与 [assessSmsUsefulness] 的分工：那个是「进 prompt」的严格白名单（只放
 * 账单/快递/生活信号，控制 token 与噪音）；这里回答「要不要被动态捕捉」，
 * 是黑名单——验证码、广告营销、无内容寒暄挡掉，航班/酒店/预约/到账/个人
 * 消息等全部放行。短信不只是快递取件，其他有用内容也该被捕捉到。
 */
export function isJunkSms(text: string): boolean {
  const body = String(text ?? "").trim();
  if (body.length < 2) return true;
  const match = classifyBillParcel({ text: body });
  // 真业务内容（账单/快递）不按垃圾处理；被营销词污染的话费促销除外
  if (match.categories.length > 0 && !isPromotionalNoise(body, match)) return false;
  if (match.isOtpOnly || OTP_PATTERN.test(body)) return true;
  if (SPAM_PATTERN.test(body)) return true;
  if (body.length <= 12 && GREETING_PATTERN.test(body)) return true;
  return false;
}

