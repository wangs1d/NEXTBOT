/**
 * 召回线索识别（2026-12-31 从 recall-controller 抽出，供统一召回权威源共用）。
 *
 * 三类确定性线索（零 LLM、零嵌入）：
 *  - explicit_recall：用户明确在回忆（还记得/上次/之前/忘了…）
 *  - anaphora：回指（刚才那个/前面说的/那个方案…）
 *  - entity：短问句的实体弱线索（叫什么/在哪/几点…，高阈值防噪声）
 * 无命中即 null —— 由统一召回决定是否走隐式语义自动召回。
 */

export type RecallCueKind = "explicit_recall" | "anaphora" | "entity";

export type RecallCue = {
  kind: RecallCueKind;
  query: string;
};

const EXPLICIT_RECALL_RE =
  /(还记得|记得吗|记得我|我上次|上次(?:说|提|讲|那|的|吃|买|订|约|去)|之前(?:说|提|讲|定|约|发|吃|买|订|那个|那家|的)|以前(?:说|提|讲)|早先|那天|我说过|我提过|跟你提过|老样子|照旧|按之前|按上次|忘了|记不清|想不起来)/;
const ANAPHORA_RE =
  /(刚才(?:说|提|讲|那个|那家|的)?|刚刚(?:说|提|那个)?|前面(?:说|提|讲)?的?|那个(?:酒店|地方|地址|时间|价格|名字|餐厅|店|人|事|方案|计划|项目|安排|文件)|那家(?:店|酒店|餐厅)?|那位|那件事|按那个|就按那个|同一个)/;
const SUPPRESS_RECALL_RE = /(不用了|别管了|别提了|翻篇|不想再说|忘了吧|算了不提)/;
const MIN_CONTENT_LEN = 2;

/**
 * 线索/回指/疑问尾缀剥离：把「还记得上次那家酒店叫什么来着」压成检索词「酒店」。
 * 注意保留实体词（酒店/方案/和平饭店…），它们是扩展与重排的关键。
 * 2026-12-31 夜加固：连时间/回指指代/疑问填充词（上次/之前/刚才/那个/那只/什么/来着…）
 * 一并剥掉，否则「我上次说想换什么车来着」会带着「上次/说」去匹配旧话题（如「说过」），
 * 让本会话弱命中误挡跨会话回退。剥完仍保留原文兜底（<2 字时回退）。
 */
const CUE_STRIP_RE =
  /(还记得|记得吗|记得我|我上次|上次(?:说|提|讲|问)的?|上次|之前(?:说|提|讲|定|约|发|吃|买|订|问)?的?|之前|以前(?:说|提|讲)?的?|以前|刚才(?:说|提|讲)?的?|刚才|刚刚(?:说|提|讲)?的?|刚刚|前面(?:说|提|讲)?的?|前面|那天|我说过|我提过|跟你提过|说过|提过|老样子|照旧|按之前|按上次|我?忘了|记不清|想不起来|叫什么名字|叫什么来着|叫什么|是什么来着|是什么|做什么|什么|在?哪里|哪儿|哪|几点|多少|怎么样|怎么|为什么|来着|那个|那家|那只|那位|这件事|的事|帮我(?:查|问)?一下|吗|呢|吧|啊|呀|的|了|我|你)/g;

export function buildRecallQuery(userText: string): string {
  const raw = (userText ?? "").replace(/\s+/g, " ").trim();
  const cleaned = raw.replace(CUE_STRIP_RE, " ").replace(/[，。！？、；：,.!?;:]/g, " ").replace(/\s+/g, " ").trim();
  // 至少保留 2 个字符；过短（「酒店」只剩 1 字可查时）退回原文，避免空查询
  return cleaned.length >= 2 ? cleaned : raw;
}

/** 用户本轮明确说「不用了/别管了/翻篇」等 → 整轮抑制召回。 */
export function isRecallSuppressed(userText: string): boolean {
  return SUPPRESS_RECALL_RE.test(userText ?? "");
}

export function detectRecallCue(userText: string): RecallCue | null {
  const text = (userText ?? "").replace(/\s+/g, " ").trim();
  if (text.length < MIN_CONTENT_LEN) return null;
  if (SUPPRESS_RECALL_RE.test(text)) return null;
  if (EXPLICIT_RECALL_RE.test(text)) return { kind: "explicit_recall", query: buildRecallQuery(text) };
  if (ANAPHORA_RE.test(text)) return { kind: "anaphora", query: buildRecallQuery(text) };
  // 实体弱线索：带明确疑问形态的短问句；指令型长句（帮我/请/给我…）不做弱线索
  if (
    text.length <= 30 &&
    /([?？]|是什么|叫什么|在哪|几点|多少|哪个|什么时候|是不是|有没有|怎么样)/.test(text) &&
    !/^(帮我|请|给我|麻烦|能不能)/.test(text)
  ) {
    return { kind: "entity", query: buildRecallQuery(text) };
  }
  return null;
}
