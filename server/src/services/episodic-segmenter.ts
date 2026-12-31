/**
 * 情景记忆事件切段（2026-12-31 短期记忆终稿 P1）。
 *
 * 纯确定性、零 LLM：把 ephemeral 的逐轮流水按「时间间隔 / 话题切换 / 显式收束」
 * 切成事件段（episode），每段只产一个抽取式 gist + 关键词 + 原文轮次指针。
 * gist 永远只做检索索引，绝不作为事实注入；注入的永远是原话。
 */

export type SegmentableTurn = {
  idx: number;
  user: string;
  assistant: string;
  ts: number;
};

export type EpisodicEpisodeSegment = {
  /** 稳定 id：ep-<startIdx>-<endIdx> */
  id: string;
  /** 起止轮次（EpisodicTurn.idx，全局单调） */
  startIdx: number;
  endIdx: number;
  startedAt: number;
  endedAt: number;
  /** 抽取式索引句（首句，≤60 字），仅供检索展示，不是事实 */
  gist: string;
  /** 事件关键词（供检索命中解释） */
  keywords: string[];
  /** 段内轮次 idx 列表（原文指针） */
  turnIdxs: number[];
};

const GAP_BOUNDARY_MS = 6 * 60 * 60 * 1000;
/** 短间隔内的自然话题漂移不切段；超过 45 分钟且词汇完全脱节才视为新事件。 */
const DRIFT_BOUNDARY_MS = 45 * 60 * 1000;
const TOPIC_SHIFT_SIMILARITY = 0.06;
const TOPIC_RESET_RE = /(?:换个话题|说点别的|先不说这个|另外一件事|聊点别的|问个别的|不提这个了|下一件事|新的话题)/;
const GIST_MAX_CHARS = 60;
const MAX_KEYWORDS = 5;

const CONTINUITY_RE =
  /^(?:然后|接着|继续|还有|另外|对了|顺便|哦对|提醒一下|补一句|所以|那|这个|那个|对|好|好的|嗯|行|可以|是的|以及|并|但|不过|再)/;
const STOP_GRAMS = new Set([
  "我们", "你们", "他们", "这个", "那个", "什么", "怎么", "可以", "就是", "不是",
  "然后", "还是", "一个", "没有", "自己", "现在", "时候", "知道", "觉得", "一下",
  "帮我", "请问", "如果", "因为", "所以", "但是", "或者", "已经", "可能", "应该",
]);

function norm(text: string): string {
  return (text ?? "").replace(/\s+/g, " ").trim();
}

function zhBigrams(text: string): Set<string> {
  const s = norm(text);
  const out = new Set<string>();
  for (let i = 0; i < s.length - 1; i++) {
    const g = s.slice(i, i + 2);
    if (/^[\u4e00-\u9fff]{2}$/.test(g) && !STOP_GRAMS.has(g)) out.add(g);
  }
  return out;
}

function similarity(a: string, b: string): number {
  const A = zhBigrams(a);
  const B = zhBigrams(b);
  if (A.size === 0 || B.size === 0) {
    // 纯英文/短句退化到词集合重叠
    const at = new Set(norm(a).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 1));
    const bt = new Set(norm(b).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length > 1));
    if (at.size === 0 || bt.size === 0) return 0;
    let hit = 0;
    for (const t of bt) if (at.has(t)) hit++;
    return hit / Math.min(at.size, bt.size);
  }
  let hit = 0;
  for (const g of A) if (B.has(g)) hit++;
  return hit / Math.min(A.size, B.size);
}

function isContinuity(text: string): boolean {
  const s = norm(text);
  if (!s) return true;
  if (s.length <= 4) return true;
  return CONTINUITY_RE.test(s);
}

function firstSentence(text: string, max = GIST_MAX_CHARS): string {
  const s = norm(text);
  if (!s) return "";
  const m = s.match(/^[^。！？!?；;\n]+[。！？!?；;]?/);
  const sentence = (m?.[0] ?? s).trim();
  return sentence.length > max ? sentence.slice(0, max) : sentence;
}

function extractKeywords(turnTexts: string[]): string[] {
  const counts = new Map<string, number>();
  for (const text of turnTexts) {
    const grams = zhBigrams(text);
    for (const g of grams) counts.set(g, (counts.get(g) ?? 0) + 1);
    for (const tok of norm(text).toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
      if (tok.length >= 3 && !/^\d+$/.test(tok)) counts.set(tok, (counts.get(tok) ?? 0) + 1);
    }
  }
  // 频次高的优先；同频按出现顺序（Map 保序）
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([k]) => k)
    .filter((k, i, arr) => !arr.slice(0, i).some((prev) => prev.includes(k)))
    .slice(0, MAX_KEYWORDS);
}

/**
 * 把按时间排序的轮次流水切成事件段。确定性、幂等：相同输入恒得相同切分。
 */
export function segmentEpisodes(turns: SegmentableTurn[]): EpisodicEpisodeSegment[] {
  const segments: EpisodicEpisodeSegment[] = [];
  const sorted = turns.filter((t) => t && typeof t.idx === "number").slice().sort((a, b) => a.idx - b.idx);
  let bucket: SegmentableTurn[] = [];

  const flush = (): void => {
    if (bucket.length === 0) return;
    const first = bucket[0]!;
    const last = bucket[bucket.length - 1]!;
    segments.push({
      id: `ep-${first.idx}-${last.idx}`,
      startIdx: first.idx,
      endIdx: last.idx,
      startedAt: first.ts,
      endedAt: last.ts,
      gist: firstSentence(first.user || first.assistant || ""),
      keywords: extractKeywords(bucket.flatMap((t) => [t.user, t.assistant])),
      turnIdxs: bucket.map((t) => t.idx),
    });
    bucket = [];
  };

  for (const turn of sorted) {
    const prev = bucket[bucket.length - 1];
    if (prev) {
      const gap = Math.max(0, turn.ts - prev.ts);
      const userText = norm(turn.user);
      const prevUser = norm(prev.user);
      const topicShifted =
        gap <= GAP_BOUNDARY_MS &&
        gap >= DRIFT_BOUNDARY_MS &&
        userText.length >= 8 &&
        !isContinuity(userText) &&
        similarity(prevUser, userText) < TOPIC_SHIFT_SIMILARITY;
      const explicitReset = TOPIC_RESET_RE.test(userText);
      if (gap > GAP_BOUNDARY_MS || topicShifted || explicitReset) flush();
    }
    bucket.push(turn);
  }
  flush();
  return segments;
}
