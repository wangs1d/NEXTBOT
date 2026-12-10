/**
 * 提醒展示文案的确定性规整：subject 抽取、到点文案生成、回声判定。
 *
 * 被 schedule-intent-service（规则路径解析）与 schedule-task-service
 * （createTask 落库闸口）共用——后者是所有写入方（calendar.create /
 * HTTP 直写）的唯一落库点，模型自己填的
 * shortTitle/reminderMessage 在这里统一过契约（2026-10-21 根修
 * 「的11点03分提醒我吃饭」类原句回声）。
 */

/** 用户对助手的口语称呼（如「五分钟后提醒我睡觉 小弟」的「小弟」）：是称呼不是事项，须从主题中剥离。 */
const VOCATIVE_WORDS =
  "小弟|老弟|大哥|老哥|哥哥|姐姐|哥们|兄弟|老铁|老板|大佬|帅哥|美女|亲爱的|宝贝|师傅|师父|老师|同学";
const LEADING_VOCATIVE_RE = new RegExp(`^(?:${VOCATIVE_WORDS})[\\s，,、；;。：:！!？?]+`);
// 称呼须与事项有空格/标点分隔才剥离：「睡觉 小弟」剥，「打电话给大哥」不剥（大哥是宾语）。
const TRAILING_VOCATIVE_RE = new RegExp(
  `[\\s，,、；;。：:！!？?]+(?:${VOCATIVE_WORDS})[呀啊啦哟哦呗呢吧。！!？?]*$`,
);

const LEADING_PUNCT_RE = /^[，,、；;。．：:！!？?（()）\s]+/;

/** 建钟祈使前缀（「定个闹钟」「设置一个闹钟」）：闹钟只是工具，不是事项本身。 */
const LEADING_ALARM_SETUP_RE =
  /^(?:设定|设置|设|定|上|加|添加|建|创建)\s*(?:一个|个|一|下)?\s*(?:的)?\s*(?:闹钟|起床铃)\s*/;
/** 用钟方式前缀（「用闹钟」「叫闹钟」「让闹钟」）：同样不是事项。 */
const LEADING_ALARM_TOOL_RE = /^(?:用|叫|让|拿)\s*(?:一个|个)?\s*(?:闹钟|起床铃)\s*/;
/** 裸「闹钟」只有后面跟动作时才剥：「提醒我，闹钟」这类事项词不能被清空。 */
const LEADING_ALARM_NOUN_RE = /^(?:一个|个)?\s*(?:闹钟|起床铃)\s*(?=喊|叫|提醒)/;
/** 尾部叫醒指令（「喊醒我」「叫我起床」「叫早」）：是让助手做的动作，不是事项。 */
const TRAILING_WAKE_INSTRUCTION_RE =
  /[\s，,、；;。：:！!？?]*(?:喊醒我|叫醒我|喊我起床|叫我起床|喊我起来|叫我起来|给我叫早|叫早|喊我|叫我)(?:呀|啊|啦|哦|哈|呗|呢|吧)*$/;

/** 相对时间（X 分钟后 / 半小时后）前缀。第二个分支处理「半小时」不带重复
 * 单位词的独立用法；整体锚定句首（原版分支未锚定，会误匹配句中片段）。 */
const RELATIVE_TIME_PREFIX_RE =
  /^(?:(?:半(?:个)?(?:小时|钟头)|\d+\s*秒(?:钟)?|[一二两三四五六七八九十]{1,3}|\d+)\s*(?:个)?(?:分钟|小时|钟头)(?:后|之后|以内)?|半(?:个)?(?:小时|钟头)(?:后|之后)?)\s*/;
/** 绝对时间（今晚8点 / 11点03分 / 明天 09:00）前缀。日期词表与解析端
 * parseHourMinuteFromPrompt 认得的时段词对齐（今晚/明晚/傍晚…此前漏「今晚8点」）。 */
const ABSOLUTE_TIME_PREFIX_RE =
  /^(?:(?:每天|每日|明天|今天|后天|大后天|今晚|明晚|今早|明早|昨夜|昨晚|前天|大前天)\s*)?(?:(?:早上|上午|中午|下午|晚上|夜间|凌晨|半夜|傍晚)\s*)?(?:\d{1,2}[:：]\d{2}|[零一二两三四五六七八九十廿]{1,4}\s*点(?:\s*\d{1,2}\s*分?|半)?|\d{1,2}\s*点(?:\s*\d{1,2}\s*分?|半)?)\s*/;

/** 从用户句中提取提醒事项。时间段/指令词/标点可能交错出现
 * （「帮我明天9点提醒我开会」「提醒我（17:40）去游泳」），单遍定序剥离会漏——
 * 循环剥到不再变化为止（输入是短句，迭代有界）。相对与绝对时间连用时逐段剥净。 */
export function extractReminderSubject(userText: string): string {
  const normalized = userText.trim();
  let rest = normalized.replace(LEADING_VOCATIVE_RE, "");
  for (let i = 0; i < 6; i += 1) {
    const prev = rest;
    rest = stripLeadingTimeExpression(rest);
    rest = rest.replace(LEADING_PUNCT_RE, "");
    rest = rest.replace(/^(请|帮我|把我)\s*/, "");
    // 闹钟类请求：工具词（定个闹钟/用闹钟/叫闹钟）不是事项，先剥掉，
    // 否则「7点叫闹钟喊醒我」会整句留成短标题，到点/确认卡原样复述用户原话。
    rest = rest.replace(LEADING_ALARM_SETUP_RE, "");
    rest = rest.replace(LEADING_ALARM_TOOL_RE, "");
    rest = rest.replace(LEADING_ALARM_NOUN_RE, "");
    rest = rest.replace(/^(喊我|叫我)\s*/, "");
    rest = rest.replace(/^提醒我\s*/, "");
    rest = rest.replace(/^提醒一下\s*/, "");
    rest = rest.replace(/^提醒\s*/, "");
    if (rest === prev) break;
  }
  // 叫醒指令在句尾（「喊醒我」「叫我起床」）：剥掉后可能只剩空串。
  for (let i = 0; i < 3; i += 1) {
    const prev = rest;
    rest = rest.replace(TRAILING_WAKE_INSTRUCTION_RE, "");
    if (rest === prev) break;
  }
  rest = rest.replace(/\s*提醒我\s*$/, "");
  rest = rest.replace(TRAILING_VOCATIVE_RE, "");
  // 不做文案兜底：剥完没有事项就返回空串，由调用方按「无文案」处理，
  // 绝不把用户原句或「到点提醒」这类程序词当文案。
  return rest.replace(/\s+/g, " ").trim();
}

function stripLeadingTimeExpression(text: string): string {
  let rest = text;
  for (;;) {
    // 括号包裹的时间段（「4分钟后（17:40）提醒我…」剥掉相对段后剩「（17:40）…」）：
    // 时间正则锚定句首，左括号不先剥掉会把它整个挡死，链式剥离在这里断链。
    const unwrapped = rest.replace(/^[（(]\s*/, "");
    const rel = unwrapped.match(RELATIVE_TIME_PREFIX_RE);
    const abs = rel ? null : unwrapped.match(ABSOLUTE_TIME_PREFIX_RE);
    const matched = rel ?? (abs && abs[0] ? abs : null);
    if (!matched) return rest;
    rest = unwrapped.slice(matched[0].length);
    rest = rest.replace(/^[）)]\s*/, "");
    // 结构助词紧跟时间段（「一分钟后的11点03分…」）：不剥会挡住下一段
    // 时间前缀的匹配，链式剥离在这里断链。剥完再继续循环。
    rest = rest.replace(/^的\s*/, "");
  }
}

// ───────────────────── 占位词判定（模型输出契约） ─────────────────────

/**
 * 模型偶尔把「没填」写成字面量占位词而不是留空（`title: "undefined"` 等）。
 * 这类字符串是真值，会整段绕过下游所有 `||` 回退链，最终原样显示给用户；
 * 统一在落库/加载闸口按「缺失」处理，绝不让占位词进展示面。
 */
const PLACEHOLDER_COPY_RE = /^(?:undefined|null|nan|none|nil|n\/a|-{1,2})$/i;

export function isPlaceholderCopy(text: string | undefined): boolean {
  const s = text?.trim() ?? "";
  return !!s && PLACEHOLDER_COPY_RE.test(s);
}

/**
 * 展示文案唯一清洗口：空白与占位词（undefined/null/NaN…）一律视为缺失。
 * 落库、加载、传感器、规则板都走这里——任何读取侧都不该再自己拼 `「${title}」`，
 * 否则空标题会被插值成字面量 undefined 送进主动消息评审。
 */
export function cleanDisplayText(value: string | undefined): string | undefined {
  const s = value?.trim() ?? "";
  return !s || isPlaceholderCopy(s) ? undefined : s;
}

/** 展示名回退链：按给定顺序取第一个可用文案，全脏则返回 undefined（调用方决定跳过）。 */
export function firstDisplayCopy(...values: Array<string | undefined>): string | undefined {
  for (const value of values) {
    const clean = cleanDisplayText(value);
    if (clean) return clean;
  }
  return undefined;
}

// ───────────────────── 回声判定（模型输出契约） ─────────────────────

/**
 * 回声特征一：还带着「提醒我」类指令词（事项里不会出现的话；含叫醒变体）。
 *
 * 不再按时间词判回声（2026-12-05）：真实 Agent 的自然口吻里「7点了，快起来」
 * 本来就该有时间感，一刀切会把好文案杀成空文案；只有用户原句式的指令词
 * （「提醒我」「喊醒我」）才是明确回声。
 */
const ECHO_INSTRUCTION_RE = /提醒我|提醒一下|叫我|喊我|喊醒我|叫醒我/;
/** 回声特征二：以悬空助词/标点开头（「一分钟后的…」被模型掐头的典型残迹）。 */
const ECHO_DANGLING_PREFIX_RE = /^[的了吗呢吧呀啊哦哈，,。．、；;：:！!？?]/;
/** 回声特征三：「到点提醒」是无事项词时的兜底标记，它的任何包装（「该到点提醒啦」）
 * 都是垃圾文案，原样落库会在到点时展示无意义的「到点提醒你」。 */
const ECHO_FALLBACK_RE = /到点提醒/;

/**
 * 是否为「原句回声」型坏文案。命中任一特征即视为解析污染，调用方应放弃该文案。
 * 注意「记得/别忘了」以及自然的时间表述是合法文案，不判回声。
 */
export function isEchoLikeReminderCopy(text: string): boolean {
  if (!text) return false;
  return (
    ECHO_INSTRUCTION_RE.test(text) ||
    ECHO_DANGLING_PREFIX_RE.test(text) ||
    ECHO_FALLBACK_RE.test(text)
  );
}
