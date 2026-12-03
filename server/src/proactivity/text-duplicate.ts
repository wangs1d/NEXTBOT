// 文本重复判定（主动消息内容级去重，2026-12-03 用户定调）。
//
// 场景：同一条事实被两条不同链路各说一遍（「阿里云备案已交管局审核」在 9 分钟内
// 出现两次，措辞不同）。dedupKey 只能拦「同一件事的同一个指纹」，拦不住
// 「同一件事换个说法再说一遍」——LLM 每次生成的正文天然不同，指纹也不一样。
//
// 这里用两个确定性信号判断「是不是在说同一件事」：
//  1. 最长公共子串 ≥ 8 个汉字：措辞不同但关键短语原样重复（「备案已经交到管局」）；
//  2. 话题词重合 ≥ 2 个（去掉虚词后的实词），避免一句「好的」误判成重复。
// 二者同时成立才算重复——宁漏不误杀：漏了最多多说一句，误杀会让用户漏收消息。
//
// 另提供「合并时去重行」：一次开口拼多条时，重复的句子只留一句。

/** 虚词/口语套话：不承载话题，不能作为「在说同一件事」的证据 */
const STOPWORDS = new Set([
  "大哥", "兄弟", "老哥", "好的", "好吧", "好", "行", "可以", "已经", "现在", "刚才",
  "今天", "明天", "昨天", "这个", "那个", "这样", "那样", "什么", "怎么", "就是",
  "还是", "然后", "所以", "但是", "不过", "因为", "如果", "的话", "一个", "一下",
  "咱们", "咱俩", "我们", "你们", "他们", "自己", "这边", "那边", "这里", "那里",
  "不用", "不要", "不是", "没有", "还有", "另外", "其实", "应该", "需要", "直接",
  "the", "and", "you", "for", "that", "with", "this", "have", "not", "are",
]);

const ZH_WORD_SEGMENTER =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh", { granularity: "word" })
    : undefined;

/** 取「话题词」：中文按词典分词，英文/数字按词；去虚词与单字 */
export function topicTokens(text: string): Set<string> {
  const out = new Set<string>();
  const raw = String(text ?? "").toLowerCase().replace(/https?:\/\/\S+/g, " ");
  if (ZH_WORD_SEGMENTER) {
    for (const seg of ZH_WORD_SEGMENTER.segment(raw)) {
      if (!seg.isWordLike) continue;
      const w = seg.segment.trim();
      if (w.length < 2) continue;
      if (STOPWORDS.has(w)) continue;
      if (/^\d+$/.test(w)) continue;
      out.add(w);
    }
    return out;
  }
  for (const w of raw.match(/[\u4e00-\u9fff]{2,}|[a-z0-9]{2,}/g) ?? []) {
    if (!STOPWORDS.has(w)) out.add(w);
  }
  return out;
}

/** 最长公共子串长度（只比较汉字序列，正文截前 240 字，O(n·m) 可控） */
export function longestCommonCjkRun(a: string, b: string): number {
  const xs = (String(a ?? "").match(/[\u4e00-\u9fff]/g) ?? []).join("").slice(0, 240);
  const ys = (String(b ?? "").match(/[\u4e00-\u9fff]/g) ?? []).join("").slice(0, 240);
  if (!xs || !ys) return 0;
  let prev = new Array<number>(ys.length + 1).fill(0);
  let best = 0;
  for (let i = 1; i <= xs.length; i++) {
    const cur = new Array<number>(ys.length + 1).fill(0);
    const x = xs[i - 1];
    for (let j = 1; j <= ys.length; j++) {
      if (x === ys[j - 1]) {
        cur[j] = (prev[j - 1] ?? 0) + 1;
        if (cur[j]! > best) best = cur[j]!;
      }
    }
    prev = cur;
  }
  return best;
}

const MIN_COMMON_RUN = 8;
const MIN_SHARED_TOPICS = 2;

/**
 * 两条正文是否在说同一件事（重复）。
 * 任一为空 → 不算重复（空正文交给上游的 NOP 判定）。
 */
export function isSameTopicText(a: string, b: string): boolean {
  const ta = String(a ?? "").trim();
  const tb = String(b ?? "").trim();
  if (!ta || !tb) return false;
  // 完全相同 / 一个是另一个的子串：直接算重复（含「同一句加了称呼」）
  if (ta === tb) return true;
  if (ta.length >= 12 && tb.includes(ta)) return true;
  if (tb.length >= 12 && ta.includes(tb)) return true;

  const run = longestCommonCjkRun(ta, tb);
  if (run < MIN_COMMON_RUN) return false;

  const sa = topicTokens(ta);
  const sb = topicTokens(tb);
  let shared = 0;
  for (const t of sa) if (sb.has(t)) shared += 1;
  return shared >= MIN_SHARED_TOPICS;
}

/** 合并多条正文成一条：按行拼接，与已保留行属于同一件事的行丢掉 */
export function mergeDistinctLines(lines: string[]): string {
  const kept: string[] = [];
  for (const raw of lines) {
    const line = String(raw ?? "").trim();
    if (!line) continue;
    if (kept.some((k) => isSameTopicText(k, line))) continue;
    kept.push(line);
  }
  return kept.join("\n");
}
