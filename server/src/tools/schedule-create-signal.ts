/**
 * 创建回执的确定性事实信号（2026-12-02）。
 *
 * 根因定位（为什么此前要靠 schema 描述里的行为约束）：
 *   1. alarmIntent 漏传 → `createLinkedAlarmIfRequested` 返回 null → **静默降级**成
 *      只弹窗的日程提醒。模型看不到"这次没建真闹钟"，自然不会纠正；
 *   2. 时间缺失 → text 路径有 parseForCreate 兜底（matched=false 会引导追问），
 *      但**结构化路径的 runAt 由模型直接给**，服务端无法区分"用户真说了时间"和
 *      "模型猜了一个时间"——猜错就落库，到点弹一个用户没要的提醒。
 *
 * 两者的共同根源都是**回执缺少让模型可行动的事实**，而不是模型不听话。
 * 所以修复方式是给事实、不给指令：
 *   - 服务端只做**确定性检测**（响铃词表、时间词表），检测≠决策——判定权仍在模型
 *     （与 2026-11-23 "废除正则文本匹配" 一致：那时废的是"正则决定建不建"，
 *     这里是"正则只报告、模型决定补不补"）；
 *   - 信号随创建回执返回，模型在同一轮就能自纠（补一次 create({alarmIntent:true})）
 *     或追问，不需要 prompt 咒骂。
 *
 * 误判代价不对称性是设计依据：
 *   - alarm 词表**只报告不决策**：误报的代价是模型看到一行信号（零行为）；
 *     漏报的代价维持现状（弹窗）。不会重蹈 2026-11-23 前的误响铃覆辙。
 *   - 时间词表用于 `timeNotInUserText` 标记：误报代价是模型多问一句；漏报代价是
 *     凭空落一个错误时刻。追问比错闹钟便宜得多。
 */

/** 响铃语义词表（仅用于回执报告，不参与任何决策分支）。 */
const ALARM_WORDS = [
  "闹钟",
  "叫醒",
  "叫我起床",
  "叫我起来",
  "响铃",
  "叫早",
  "起床铃",
  "wake me",
  "alarm",
];

/** 用户原句中的确定性时间表达（覆盖自然口语与 ISO；用于 timeNotInUserText 标记）。 */
const TIME_EXPR_RE = new RegExp(
  [
    "今天|明天|后天|大后天|今晚|明早|昨晚|昨[天晚]|每天|每周|每年|工作日|周末",
    "周[一二三四五六日天]|星期[一二三四五六日天]",
    "\\d{1,2}月\\d{1,2}[日号]?|[一二三四五六八十]+月[一二三四五六七八九十]+[日号]",
    "\\d{1,4}[日号]",
    "\\d{1,2}[点:：]\\d{0,2}|[一二三四五六七八九十]+[点:：]",
    "上午|下午|傍晚|晚上|夜里|凌晨|中午|清晨",
    "半小时后?|\\d+\\s*(分钟|小时|秒)后?|\\d+\\s*min(ute)?s?后?|\\d+\\s*h(our)?s?后?",
    "\\d{4}-\\d{1,2}-\\d{1,2}|\\d{4}/\\d{1,2}/\\d{1,2}|T\\d{2}:\\d{2}",
    "半年后|一个月后|下周|下个月|月底|月初|年底",
  ].join("|"),
  "i",
);

export function detectAlarmWords(text: string | undefined): string[] {
  if (!text) return [];
  const lowered = text.toLowerCase();
  return ALARM_WORDS.filter((word) => lowered.includes(word.toLowerCase()));
}

export function userTextMentionsTime(text: string | undefined): boolean {
  if (!text) return true; // 无原句可查（程序化调用/主动任务）时不得诬告
  return TIME_EXPR_RE.test(text);
}

export type CreateDeliverySignal = {
  /** 用户原句里命中的响铃语义词（空数组 = 原句没有任何闹钟字样） */
  alarmWordsFound: string[];
  /** 本次是否真的建了手机端本地闹钟（false = 到点只弹窗/推送，不响铃） */
  realAlarmCreated: boolean;
  /**
   * 仅结构化路径可能出现：模型给了 runAt，但用户本轮原句里没有任何时间表达——
   * 时间大概率是猜的，应当向用户确认而不是让错误时刻落库。
   */
  timeNotInUserText?: boolean;
};

/**
 * 组装回执信号。只在有信息量时返回（原句无闹钟词且时间来自解析/原句时返回 null，
 * 避免每条创建回执都背着一行无意义的对象）。
 */
export function buildCreateDeliverySignal(input: {
  /** 用户本轮原话（ToolContext.userText；主动任务等场景可能为空） */
  userText?: string;
  /** text 路径解析所用的原文（与 userText 取并集检测） */
  parsedText?: string;
  alarmIntent: boolean;
  realAlarmCreated: boolean;
  /** 结构化路径传 true：runAt 来自模型参数而非原句解析 */
  timeFromModel?: boolean;
}): CreateDeliverySignal | null {
  const alarmWordsFound = detectAlarmWords(input.userText || input.parsedText);
  const timeNotInUserText =
    input.timeFromModel === true && !userTextMentionsTime(input.userText);
  // 猜时间标记独立成立（哪怕没提闹钟）。
  if (timeNotInUserText) {
    return { alarmWordsFound, realAlarmCreated: input.realAlarmCreated, timeNotInUserText };
  }
  // 有信息量的只有"错位"：原句要响铃但没建成真闹钟（含 alarmIntent 传了却被
  // 时间/重复规则挡掉的情况）。闹钟已建 = 回执 summary 已说明，不再重复。
  if (alarmWordsFound.length === 0 || input.realAlarmCreated) return null;
  return { alarmWordsFound, realAlarmCreated: false };
}
