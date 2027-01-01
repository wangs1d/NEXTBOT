// 手机端对话式首启引导：账号级状态机 + 纯函数工具集（轻量、无装配依赖）。
//
// 2026-11-09 定稿：手机端用户注册时已登记称呼（账号 displayName），开场白
// 直接问候 + 问 agent 名字（不再问用户称呼）；名字落账号级权威源，桌面端
// 共享同一份数据。legacy awaiting_alias 阶段保留，兼容改版前已开跑的账号。
// 状态存 agent-memory-sync KV（账号级、幂等、重启不丢），吃现成的
// seedIfAbsent / setEntryAndWait，不新增表、不改 prefs 结构。
import { getMemoryComponents } from "../agentic-memory/index.js";
import type { AgentMemorySyncService } from "./agent-memory-sync-service.js";

export const ONBOARDING_STATE_KV_KEY = "onboarding.intro_state";

export type OnboardingStage = "awaiting_alias" | "awaiting_agent_name" | "done";

const VALID_STAGES: ReadonlySet<string> = new Set<OnboardingStage>([
  "awaiting_alias",
  "awaiting_agent_name",
  "done",
]);

type StoredState = {
  stage: OnboardingStage;
  at: string;
  /**
   * 开场白（问候 + 三问）真正送达设备的时刻（2026-12-13）。
   * 只有送达才写：此前状态先落 awaiting 再推送，推送失败（账号还没注册、
   * 设备类未连上）时占位仍在，后来每次 session.init 都被「已有阶段」挡回，
   * 开场白永远不会补发——用户既没被问到名字，首句问候还会被当成名字。
   */
  introSentAt?: string;
  /** 三问各自的作答进度（2026-12-24）：三件都答完才收尾成 done。 */
  nameDone?: boolean;
  aliasDone?: boolean;
  personaDone?: boolean;
};

function boolField(v: unknown): boolean | undefined {
  return typeof v === "boolean" ? v : undefined;
}

/** 读完整引导状态（阶段 + 开场白送达时间）；缺失/损坏返回 null。 */
export function readOnboardingState(
  sync: AgentMemorySyncService,
  actorId: string,
): StoredState | null {
  try {
    const raw = sync.getSnapshot(actorId, [ONBOARDING_STATE_KV_KEY]).entries[
      ONBOARDING_STATE_KV_KEY
    ];
    if (typeof raw !== "string" || !raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredState>;
    if (!parsed?.stage || !VALID_STAGES.has(parsed.stage)) return null;
    return {
      stage: parsed.stage as OnboardingStage,
      at: typeof parsed.at === "string" ? parsed.at : "",
      ...(typeof parsed.introSentAt === "string" ? { introSentAt: parsed.introSentAt } : {}),
      ...(boolField(parsed.nameDone) !== undefined ? { nameDone: boolField(parsed.nameDone) } : {}),
      ...(boolField(parsed.aliasDone) !== undefined ? { aliasDone: boolField(parsed.aliasDone) } : {}),
      ...(boolField(parsed.personaDone) !== undefined ? { personaDone: boolField(parsed.personaDone) } : {}),
    };
  } catch {
    return null;
  }
}

/** 读引导阶段；KV 缺失/损坏视为「从未开始」。 */
export function readOnboardingStage(
  sync: AgentMemorySyncService,
  actorId: string,
): OnboardingStage | null {
  return readOnboardingState(sync, actorId)?.stage ?? null;
}

/** 写引导阶段（now 注入，禁 Date.now()/无参 new Date()）。 */
export async function writeOnboardingStage(
  sync: AgentMemorySyncService,
  actorId: string,
  stage: OnboardingStage,
  now: () => number,
): Promise<void> {
  const prev = readOnboardingState(sync, actorId);
  const value: StoredState = {
    stage,
    at: new Date(now()).toISOString(),
    ...(prev?.introSentAt ? { introSentAt: prev.introSentAt } : {}),
    ...(prev?.nameDone !== undefined ? { nameDone: prev.nameDone } : {}),
    ...(prev?.aliasDone !== undefined ? { aliasDone: prev.aliasDone } : {}),
    ...(prev?.personaDone !== undefined ? { personaDone: prev.personaDone } : {}),
  };
  await sync.setEntryAndWait(actorId, ONBOARDING_STATE_KV_KEY, JSON.stringify(value));
}

/** 写完整引导状态（保留 introSentAt 与三问作答进度）。 */
export async function writeOnboardingState(
  sync: AgentMemorySyncService,
  actorId: string,
  state: {
    stage: OnboardingStage;
    at?: string;
    introSentAt?: string;
    nameDone?: boolean;
    aliasDone?: boolean;
    personaDone?: boolean;
  },
): Promise<void> {
  const value: StoredState = {
    stage: state.stage,
    at: state.at ?? new Date().toISOString(),
    ...(state.introSentAt ? { introSentAt: state.introSentAt } : {}),
    ...(state.nameDone !== undefined ? { nameDone: state.nameDone } : {}),
    ...(state.aliasDone !== undefined ? { aliasDone: state.aliasDone } : {}),
    ...(state.personaDone !== undefined ? { personaDone: state.personaDone } : {}),
  };
  await sync.setEntryAndWait(actorId, ONBOARDING_STATE_KV_KEY, JSON.stringify(value));
}

/** 幂等开跑：仅当该账号从未写过状态才落 awaiting_alias，天然防多端重复发。 */
export async function seedOnboardingStage(
  sync: AgentMemorySyncService,
  actorId: string,
  stage: OnboardingStage,
  now: () => number,
): Promise<boolean> {
  const value: StoredState = { stage, at: new Date(now()).toISOString() };
  return sync.seedIfAbsent(actorId, ONBOARDING_STATE_KV_KEY, JSON.stringify(value));
}

/** 用户称呼（structured_facts「称呼」字段，与首启向导同源）。 */
export function userAliasOf(actorId: string): string | undefined {
  try {
    return (
      getMemoryComponents().factStore?.getFact(actorId, "称呼")?.value?.trim() ||
      undefined
    );
  } catch {
    return undefined;
  }
}

/**
 * 开场白文案（2026-12-24 定稿：确定性强模板，不走 LLM 生成）。
 * 2027-01-01 用户拍板：去掉「私人管家」定位——身份不以"管家/服务"自居，
 * 开场只做问候 + 三问；能力介绍只留给用户主动问。
 * 结构：问候 → 空一行列三问（起新名字 / 怎么称呼用户 / 希望的性格）
 * → 空一行同字号收尾语（行动邀约）。字号统一，无分割线、无小字。取名卡已删除。
 */
export const ONBOARDING_GREETING =
  "嗨，我在呢 😊 以后生活里的大小事都可以交给我";

export const ONBOARDING_QUESTIONS: readonly string[] = [
  "1. 要不要给我起个新名字？",
  "2. 我该怎么称呼你？",
  "3. 你希望我是什么样的性格？",
];

/** 三问下方的收尾语（与正文同字号、空一行）：行动邀约，不逼用户按序号答题。 */
export const ONBOARDING_CLOSING =
  "先从哪句说起都行；或者直接告诉我，今天想让我帮你做点什么？";

export function buildIntroText(): string {
  return [
    ONBOARDING_GREETING,
    "",
    ...ONBOARDING_QUESTIONS,
    "",
    ONBOARDING_CLOSING,
  ].join("\n");
}

const QUOTE_RE = /[「」『』"'`]/gu;
const TAIL_PARTICLE_RE =
  /(?:就行了|就好|就行|就好了|好了|可以了|即可|吧|呗|啦|嘛|呀|啊|哦|呢)$/u;
const NON_NAME_RE =
  /(?:帮我|提醒|几点|明天|今天|什么|怎么|吗|谢谢|不用|不了|起床|开会|上班|下班|吃饭|睡觉|天气|查一下|买|订|发|打|去|几点|号|点|周|月|日)/u;
/**
 * 纯确认/应答词黑名单（2026-12-28「嗯嗯」事故）：用户在引导里随手回的
 * 「嗯嗯 / 好的 / 收到」之类应答词不是名字，也不是称呼（编号槽位里也不收）。
 */
const CONFIRM_ONLY_RE =
  /^(?:嗯+|恩+|哦+|噢+|喔+|呃+|额+|啊+|哈+|嘿+|呵+|好|好的|好滴|好吧|好呀|行|行吧|行啊|可以|没问题|ok|okay|收到|知道了?|明白了?|懂了|了解|谢谢(?:你|啦)?|辛苦了?|没事|对|是|是的|嗯呢|嗯哼)[啊呀吗呢吧哦哈嗯~～！!。，,.?？\s]*$/iu;

function cleanName(raw: string, maxLen: number): string | null {
  let value = raw
    .replace(QUOTE_RE, "")
    .replace(/^[\s，,、：:]+|[，,。！!？?；;、\s]+$/gu, "")
    .trim();
  for (let i = 0; i < 3; i++) {
    const next = value.replace(TAIL_PARTICLE_RE, "").trim();
    if (next === value) break;
    value = next;
  }
  if (!value || value.length > maxLen) return null;
  if (NON_NAME_RE.test(value)) return null;
  if (CONFIRM_ONLY_RE.test(value)) return null;
  return value;
}

const NAME_CHARS = "[^\\s，,。！!？?；;、：:（）()]+";
/**
 * 问候/招呼语黑名单（2026-12-13）：短句兜底曾把首句「你好」当成人名，
 * 新账号的 Agent 因此被改名成「你好」。问候语永远不是名字（不论给用户还是给 Agent）。
 */
const GREETING_RE =
  /^(?:你|您)?(?:好|好啊|您好|哈喽|哈啰|嗨|喂|hello|hi|hey|在吗|在么|在不在|有人吗|在|早上好|早安|中午好|下午好|晚上好|晚安|早|yo)[啊呀吗呢吧哦哈~！!。，,.?？]*$/iu;
const ALIAS_RE = new RegExp(
  `(?:叫我|称呼我|喊我|我叫|我是|我的名字(?:叫|是)|名字(?:叫|是))\\s*(?:叫|是|为)?\\s*(${NAME_CHARS})`,
  "u",
);
/** 带标签的称呼答复：「称呼：阿哲」「昵称是阿哲」。 */
const ALIAS_LABEL_RE = new RegExp(
  `^(?:称呼|昵称|小名|外号)\\s*(?:是|为|叫|：|:)\\s*(${NAME_CHARS})`,
  "u",
);
const AGENT_NAME_RE = new RegExp(
  `(?:就叫你|叫你|喊你|你就叫|你叫|给你取名|给我取名|给你起名|给你取个名|你的名字(?:叫|是)|名字(?:叫|是))\\s*(?:叫|为|做|是)?\\s*(${NAME_CHARS})`,
  "u",
);

/** 去掉铺在句首的序号（「1. 」「2、」「3：」）。 */
function stripSlotNumber(text: string): string {
  return text.trim().replace(/^[123]\s*[.、:：)）]\s*/u, "").trim();
}

/** 从用户回复里抽「怎么称呼用户」；只认显式句式（「叫我X」「称呼：X」）或编号槽位答复。 */
export function extractUserAlias(
  text: string,
  opts: { fromSlot?: boolean } = {},
): string | null {
  const trimmed = stripSlotNumber(text);
  const m = ALIAS_RE.exec(trimmed) ?? ALIAS_LABEL_RE.exec(trimmed);
  if (m?.[1]) {
    const value = cleanName(m[1], 12);
    if (value) return value;
  }
  // 只有分点编号答复（「2. 阿哲」）这种显式语境才接受裸短名；
  // 普通消息一律不做短句兜底（2026-12-28 起：用户回一句「嗯嗯」曾被兜底成称呼）。
  if (opts.fromSlot === true) {
    if (trimmed.length <= 12 && !/[。！？!?；;，,、\n]/.test(trimmed) && !GREETING_RE.test(trimmed)) {
      return cleanName(trimmed, 12);
    }
  }
  return null;
}

/** 从用户回复里抽「给我取的名字」；只认显式命名句式（「叫你X」）或编号槽位答复。 */
export function extractAgentName(
  text: string,
  opts: { fromSlot?: boolean } = {},
): string | null {
  const trimmed = stripSlotNumber(text);
  // 「我的名字叫X」是用户自我介绍，不是给 Agent 取名（AGENT_NAME_RE 的「名字叫」会误伤）。
  if (/我的?名字(?:叫|是)/.test(trimmed)) return null;
  const m = AGENT_NAME_RE.exec(trimmed);
  if (m?.[1]) {
    const value = cleanName(m[1], 24);
    if (value) return value;
  }
  // 只有分点编号答复（「1. 小来包」）才接受裸短名；普通消息不做短句兜底
  // （2026-12-28 起：一句「嗯嗯」曾被兜底成 Agent 名，账号显示名也跟着被改掉）。
  if (opts.fromSlot === true && trimmed.length <= 12 && !/[。！？!?；;，,、\n]/.test(trimmed)) {
    // 「叫我X」是明确的自我称呼句式，绝不能当短名字兜底成 agent 名。
    if (ALIAS_RE.test(trimmed) || ALIAS_LABEL_RE.test(trimmed)) return null;
    // 问候语（你好 / 嗨 / 在吗 / hi）也不是名字：2026-12-13 新账号首句
    // 「你好」被兜底成 Agent 名，从此叫「你好」。
    if (GREETING_RE.test(trimmed)) return null;
    return cleanName(trimmed, 24);
  }
  return null;
}

// ── 性格答复（第三问）──────────────────────────────────────────────
// 只认「在聊性格」的短句：带性格/人设标签、带明确诉求句式 + 性格词，或
// 短句本身含性格描述词。抽不到就保持未答，由 hint 让模型自然补问。

const PERSONALITY_WORD_RE =
  /温柔|幽默|风趣|高冷|毒舌|体贴|暖心|活泼|开朗|外向|内向|安静|稳重|成熟|靠谱|认真|直接|简洁|犀利|真诚|有趣|搞笑|可爱|元气|治愈|随和|耐心|细心|乐观|理性|感性|冷静|傲娇|慵懒|话少|话痨|随性|自然|阳光|热情|沉稳|细腻|大方|率真|腹黑|沙雕|俏皮|软萌|知心|暖男|霸道|神秘|文艺|严谨|高效|干练|不要太|别太|像朋友|朋友一样|姐姐|哥哥|大姐姐|小助理|管家样|别像机器|像真人/u;

const SKIP_REPLY_RE =
  /^(?:随便|都行|你定|你决定|看着办|没要求|没有要求|无所谓|不用|算了|跳过|先不用|先不|别那么麻烦|都可以|没什么要求)[。！!？?~～吧了呢啊\s]*$/u;

/** 用户是否在「跳过/随便」这一问（不写库，也不追问）。 */
export function isOnboardingSkip(text: string): boolean {
  return SKIP_REPLY_RE.test(stripSlotNumber(text));
}

/** 去掉编号/标签后清洗性格答复。 */
function cleanPersonality(raw: string): string | null {
  let v = stripSlotNumber(raw)
    .replace(/^[「『"'`]+|[」』"'`]+$/gu, "")
    .replace(/^[：:，,、\s]+/u, "")
    .replace(/[，,。！!？?；;\s]+$/gu, "")
    .trim();
  for (let i = 0; i < 2; i++) {
    const next = v.replace(/(?:就行了|就好|就行|好了|吧|呗|啦|哦|呢)$/u, "").trim();
    if (next === v) break;
    v = next;
  }
  if (!v || v.length > 60) return null;
  return v;
}

/**
 * 抽「希望我是什么样的性格」。
 * fromSlot=true 表示用户用了编号/明确分点回答，整段正文直接当性格（仅挡掉反问句）。
 */
export function extractPersonality(
  text: string,
  opts: { fromSlot?: boolean } = {},
): string | null {
  const raw = stripSlotNumber(text).replace(/\s+/g, " ").trim();
  if (!raw) return null;
  // 复读问句（「你希望我是什么样的性格？」）或反问，一律不算答案。
  if (/什么样的性格|什么性格|性格怎么样|你希望我/.test(raw) && /[？?]|呢|吗/.test(raw)) {
    return null;
  }
  const fromSlot = opts.fromSlot === true;
  if (fromSlot) {
    if (/[？?]\s*$/.test(raw) && !PERSONALITY_WORD_RE.test(raw)) return null;
    return cleanPersonality(raw);
  }
  // 显式标签：「性格：温柔」「人设是幽默毒舌」
  const label = /^(?:我的)?(?:性格|人设|风格)\s*(?:是|为|要|：|:)?\s*(.{2,60})$/u.exec(raw);
  if (label?.[1]) {
    const cleaned = cleanPersonality(label[1]);
    if (cleaned) return cleaned;
  }
  // 诉求句式：「希望你温柔一点」「想让你高冷些」「你可以更活泼一点」
  const ask =
    /(?:希望你|想让你|要你|让你|你最好|你可以|你要|你(?:就)?(?:是|变得?|更))\s*(?:是|成为|成为一?个|变得?|更|做个?)?\s*([^，。；;！!\n]{2,50})/u.exec(
      raw,
    );
  if (ask?.[1] && PERSONALITY_WORD_RE.test(ask[1])) {
    const cleaned = cleanPersonality(ask[1]);
    if (cleaned) return cleaned;
  }
  // 短句兜底：「温柔幽默一点」「像朋友一样，随意点」
  if (raw.length <= 30 && PERSONALITY_WORD_RE.test(raw)) {
    const cleaned = cleanPersonality(raw);
    if (cleaned) return cleaned;
  }
  return null;
}

export type NumberedOnboardingReplies = {
  1?: string;
  2?: string;
  3?: string;
};

/**
 * 解析带序号的分点答复（「1. 小满\n2. 阿哲\n3. 温柔一点」也支持单行内
 * 「1. 小满 2. 阿哲 3. 温柔」）。没有序号返回 null。
 */
export function extractNumberedOnboardingReplies(
  text: string,
): NumberedOnboardingReplies | null {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  const out: NumberedOnboardingReplies = {};
  const marker = /(?:^|\s)([123])\s*[.、:：)）]\s*/gu;
  const hits: Array<{ slot: 1 | 2 | 3; start: number; markerStart: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = marker.exec(normalized))) {
    hits.push({
      slot: Number(m[1]) as 1 | 2 | 3,
      markerStart: m.index,
      start: m.index + m[0].length,
    });
  }
  if (hits.length === 0) return null;
  for (let i = 0; i < hits.length; i++) {
    const cur = hits[i]!;
    const nextStart = i + 1 < hits.length ? hits[i + 1]!.markerStart : normalized.length;
    const body = normalized.slice(cur.start, nextStart).trim();
    if (body) out[cur.slot] = body;
  }
  return Object.keys(out).length > 0 ? out : null;
}

/** 是否在一句话里同时给了两个答案（明确命名句式才算，短名字兜底不算）。 */
export function explicitAgentName(text: string): string | null {
  const m = AGENT_NAME_RE.exec(text.trim());
  return m?.[1] ? cleanName(m[1], 24) : null;
}

/** 明确的自我称呼句式（「叫我X」才算；短字符串兜底不算，防误收任务句）。 */
export function explicitUserAlias(text: string): string | null {
  const m = ALIAS_RE.exec(text.trim());
  return m?.[1] ? cleanName(m[1], 12) : null;
}

/** 每轮主对话的引导意图（只给状态与意图，不教措辞、不写工具名）。
 *
 * 2027-01-01 用户拍板：引导只在「初始对话」窗口内生效——开场白送达超过
 * ONBOARDING_HINT_TTL_MS（或缺送达时间）后不再每轮硬塞，此后一律正常聊天，
 * 避免老账号永远顶着「初次见面」的框架说话（管家自我介绍复发的源头之一）。
 */
export const ONBOARDING_HINT_TTL_MS = 48 * 60 * 60 * 1000;

export function onboardingTurnHint(
  sync: AgentMemorySyncService,
  actorId: string,
  now: () => number = Date.now,
): string | undefined {
  const state = readOnboardingState(sync, actorId);
  const stage = state?.stage ?? null;
  if (!stage || stage === "done") return undefined;
  const sentAtMs = Date.parse(state?.introSentAt || state?.at || "");
  if (!Number.isFinite(sentAtMs) || now() - sentAtMs > ONBOARDING_HINT_TTL_MS) {
    return undefined;
  }
  if (stage === "awaiting_alias") {
    return [
      "【初次见面·引导中】你已经主动做过自我介绍并问了用户怎么称呼。",
      "用户这句还没给出称呼：先照常回应用户要办的事，别重新自我介绍，",
      "再顺带自然地补一句问称呼就好。",
    ].join("");
  }
  const missing: string[] = [];
  if (!state?.nameDone) missing.push("要不要给你起新名字");
  if (!state?.aliasDone) missing.push("该怎么称呼用户");
  if (!state?.personaDone) missing.push("希望你的性格怎么样");
  const alias = userAliasOf(actorId);
  return [
    "【初次见面·引导中】你已经做过开场白，并问了用户三件事：要不要给你起新名字、该怎么称呼用户、希望你的性格怎么样。",
    alias ? `用户名称是「${alias}」。` : "",
    missing.length > 0 ? `用户还没答到的：${missing.join("、")}。` : "",
    "用户这句还没答全的话，先照常回应用户要办的事，再自然地把没答到的补问一句；不要自己给自己取名，也不要再介绍能力。",
  ].join("");
}

/** 供 prompt-context-builder 读取的运行时钩子（轻量接口，避免反向依赖装配层）。 */
export interface OnboardingHintRuntime {
  hintForTurn(actorId: string): string | undefined;
}

let runtime: OnboardingHintRuntime | null = null;

export function setOnboardingHintRuntime(value: OnboardingHintRuntime | null): void {
  runtime = value;
}

export function peekOnboardingHintRuntime(): OnboardingHintRuntime | null {
  return runtime;
}
