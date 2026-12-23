/**
 * 记忆页「我记得的第一次」里程碑派生（读模型，不新增存储）。
 *
 * 数据来源：hm_turns（每轮原始对话，时间升序）。规则全部是确定性的关键词/正则，
 * 不调 LLM；命中第一条即止，按时间升序输出，最多 6 张卡。
 *
 * 输出契约：`{ id, label, date, quote }`
 *   - date：ISO 时间字符串（客户端格式化为 MM.DD）
 *   - quote：对方当时的原话片段（不超过 24 字，不带引号，由客户端拼「」）
 *
 * 敏感内容（健康 / 财务 / 心理等）不进里程碑；无对话轮次时退回长期记忆里
 * 最早的一条，保证新账号/老账号至少有一张「第一次记住的事」。
 */

import { classifySensitiveText } from "../agentic-memory/claim-sensitivity.js";

export interface MilestoneTurn {
  userText: string;
  assistantText?: string;
  createdAt: string;
}

export interface MemoryMilestone {
  id: string;
  label: string;
  date: string;
  quote: string;
}

export interface MilestoneFallback {
  /** 最早一条长期记忆（没有对话轮次时兜底） */
  longTerm?: Array<{ text: string; createdAt?: string | null }>;
}

const MAX_QUOTE_CHARS = 24;

const LAUGH_RE = /哈{2,}|嘿嘿|嘻嘻|笑死|笑出|笑喷|233|😂|🤣|hhh/i;
const PRAISE_RE = /不错|厉害|真棒|很棒|太棒|牛逼|牛啊|太强|优秀|靠谱|聪明|真行|可以啊|不愧|绝了|666|夸夸|为你骄傲/;
const GOODNIGHT_RE = /晚安/;

function clip(text: string, max = MAX_QUOTE_CHARS): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max)}…`;
}

function usable(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("http://") || trimmed.startsWith("https://")) return false;
  return classifySensitiveText(trimmed) === "normal";
}

/** 从时间升序的对话轮次里派生「第一次」里程碑。 */
export function deriveMilestones(
  turns: MilestoneTurn[],
  fallback: MilestoneFallback = {},
): MemoryMilestone[] {
  const out: MemoryMilestone[] = [];
  const seen = new Set<string>();
  const push = (id: string, label: string, date: string, quote: string): void => {
    if (seen.has(id) || !date || !quote) return;
    seen.add(id);
    out.push({ id, label, date, quote: clip(quote) });
  };

  const ordered = [...turns]
    .filter((t) => t && typeof t.createdAt === "string" && t.createdAt.length > 0)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));

  let firstUserTurnIndex = -1;
  for (let i = 0; i < ordered.length; i += 1) {
    const t = ordered[i]!;
    const user = (t.userText ?? "").trim();
    if (!user || !usable(user)) continue;
    if (firstUserTurnIndex < 0) {
      firstUserTurnIndex = i;
      push("first_meet", "第一次见面", t.createdAt, user);
      continue;
    }
    if (!seen.has("first_laugh") && LAUGH_RE.test(user)) {
      push("first_laugh", "第一次逗笑他", t.createdAt, user);
      continue;
    }
    if (!seen.has("first_praise") && PRAISE_RE.test(user)) {
      push("first_praise", "第一次被夸", t.createdAt, user);
      continue;
    }
    if (!seen.has("first_goodnight") && GOODNIGHT_RE.test(user)) {
      push("first_goodnight", "第一次说晚安", t.createdAt, user);
    }
  }

  if (out.length === 0) {
    const earliest = [...(fallback.longTerm ?? [])]
      .filter((m) => m.text?.trim() && m.createdAt && usable(m.text))
      .sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)))[0];
    if (earliest?.createdAt) {
      push("first_memory", "第一次记住的事", earliest.createdAt, earliest.text);
    }
  }

  return out.slice(0, 6);
}