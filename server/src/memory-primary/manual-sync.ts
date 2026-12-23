/**
 * 手动入口 → 事实主库同步（2026-12-23）。
 *
 * 记忆中心/管理端的「导入别的 AI 整理的记忆」「手动改一条记忆」「删一条记忆」过去只动
 * 长期语义索引（native-index.db）。主库上线后它是唯一权威源，这些手动入口必须同步落到
 * 主库 L1，否则会出现「界面里改了/删了，但 Prompt 的主库上下文里还是旧值」的双轨分叉。
 *
 * 手动写入是用户直接确认的输入：recordFact 走 manual=true（免「用户原话逐字」校验，仍保留
 * 证据行可追溯），结构化不了的句子以多值谓词「备注」保存，不互相覆盖。
 */

import type { FactValueArity } from "./types.js";
import type { MemoryPrimaryService } from "./service.js";

export interface ManualFactDraft {
  predicate: string;
  value: string;
  valueArity?: FactValueArity;
  polarity?: "positive" | "negative";
}

const EXPLICIT_PREDICATES = [
  "姓名", "称呼", "年龄", "生日", "职业", "公司", "学历", "居住地", "现居地", "所在城市",
  "家乡", "老家", "籍贯", "婚姻状况", "时区", "语言", "作息", "睡眠习惯", "沟通偏好",
  "手机号", "邮箱", "性别", "身高", "体重", "血型", "星座", "生肖", "毕业院校", "专业",
  "职位", "工作年限", "饮食口味", "饮食偏好", "饮食禁忌", "忌口", "过敏", "宠物", "爱好",
  "兴趣", "喜欢", "不喜欢", "技能", "技术栈", "运动", "电影", "书籍", "计划", "目标",
  "妻子", "丈夫", "配偶", "伴侣", "女儿", "儿子", "父亲", "母亲", "朋友",
];

const PREDICATE_ALT = [...EXPLICIT_PREDICATES]
  .sort((a, b) => b.length - a.length)
  .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");

const EXPLICIT_KV_RE = new RegExp(`(?:^|[，。；;、\\s])?(${PREDICATE_ALT})\\s*[:：是为]\\s*(.{1,60})$`);
const EXPLICIT_KV_LOOSE_RE = new RegExp(`(${PREDICATE_ALT})\\s*[:：]\\s*([^，。；;]{1,60})`);

function cleanValue(raw: string): string {
  return raw
    .replace(/^[“”"'「」『』\s]+|[“”"'「」『』\s。.!！?？]+$/g, "")
    .replace(/[，,；;。]+$/g, "")
    .trim()
    .slice(0, 80);
}

/** 从一句手动写下的中文陈述里抽取尽可能多的 (谓词, 值)。纯规则、零 LLM。 */
export function parseManualFactText(text: string): ManualFactDraft[] {
  const raw = String(text ?? "").trim();
  if (!raw) return [];
  const out: ManualFactDraft[] = [];
  const seen = new Set<string>();
  const push = (predicate: string, value: string, extra: Partial<ManualFactDraft> = {}) => {
    const v = cleanValue(value);
    if (!v || v.length < 1) return;
    const k = `${predicate}:${v.toLowerCase()}`;
    if (seen.has(k)) return;
    seen.add(k);
    out.push({ predicate, value: v, ...extra });
  };

  // 1) 显式「字段：值」/「字段是值」
  const kv = EXPLICIT_KV_RE.exec(raw) ?? EXPLICIT_KV_LOOSE_RE.exec(raw);
  if (kv) push(kv[1]!, kv[2]!, { valueArity: "single" });

  // 2) 常见自然语言句式（只认高置信模式，拿不准就交给下面的备注兜底）
  let m: RegExpExecArray | null;
  if ((m = /(?:我)?(?:现在)?(?:住在|现居|居住在|定居在|生活在)([\u4e00-\u9fa5A-Za-z0-9]{2,20})/.exec(raw))) {
    push("居住地", m[1]!, { valueArity: "single" });
  }
  if ((m = /(?:我)?(?:名字叫|叫做|名叫|叫|称呼为?|外号)([\u4e00-\u9fa5A-Za-z0-9_·]{1,16})/.exec(raw))) {
    push("称呼", m[1]!, { valueArity: "single" });
  }
  if ((m = /(?:我)?(?:今年)?(\d{1,3})\s*岁/.exec(raw))) push("年龄", m[1]!, { valueArity: "single" });
  if ((m = /(?:我)?(?:在|于)([\u4e00-\u9fa5A-Za-z0-9]{2,20})(?:上班|工作)/.exec(raw))) {
    push("公司", m[1]!, { valueArity: "single" });
  }
  if ((m = /(?:我)?(?:不爱吃|不喜欢吃|不吃|讨厌吃|忌口)\s*([^，。；;!！?？]{1,20})/.exec(raw))) {
    push("不喜欢", m[1]!, { valueArity: "multi", polarity: "negative" });
  }
  if ((m = /(?:我)?(?:爱吃|喜欢吃|最喜欢吃|喜欢吃的是)\s*([^，。；;!！?？]{1,20})/.exec(raw))) {
    push("饮食偏好", m[1]!, { valueArity: "multi" });
  }
  if ((m = /(?:我)?(?:喜欢(?!吃)|爱好是?|兴趣是?|平时喜欢)\s*([^，。；;!！?？]{1,24})/.exec(raw))) {
    push("喜欢", m[1]!, { valueArity: "multi" });
  }
  if ((m = /(?:我对|对)([^，。；;]{1,12})过敏/.exec(raw))) push("过敏", m[1]!, { valueArity: "multi" });
  if ((m = /(?:我)?养了\s*(?:一只|一条|一匹|几只|两条)?\s*([\u4e00-\u9fa5A-Za-z]{1,12})/.exec(raw))) {
    push("宠物", m[1]!, { valueArity: "multi" });
  }
  if ((m = /(?:我)?(?:老婆|妻子|爱人|媳妇|太太)(?:叫|是|名叫)\s*([^\s，。；;]{1,12})/.exec(raw))) {
    push("妻子", m[1]!, { valueArity: "single" });
  }
  if ((m = /(?:我)?(?:女儿)(?:叫|是|名叫)\s*([^\s，。；;]{1,12})/.exec(raw))) {
    push("女儿", m[1]!, { valueArity: "single" });
  }
  if ((m = /(?:我)?(?:儿子)(?:叫|是|名叫)\s*([^\s，。；;]{1,12})/.exec(raw))) {
    push("儿子", m[1]!, { valueArity: "single" });
  }

  // 3) 兜底：结构化不了 → 多值「备注」（保留原文，不互相覆盖）
  if (out.length === 0) push("备注", raw.slice(0, 120), { valueArity: "multi" });
  return out;
}

export interface ManualSyncResult {
  eventId: string | null;
  written: number;
  rejected: Array<{ predicate: string; reason: string }>;
}

/** 把手动文本写入主库：记 L0 证据事件 + 按规则落 L1 事实（manual=true）。 */
export function writeManualFactsToPrimary(
  primary: MemoryPrimaryService | null | undefined,
  actorId: string,
  text: string,
  opts: { sourceRef?: string; pinned?: boolean; extraMetadata?: Record<string, unknown> } = {},
): ManualSyncResult {
  const empty: ManualSyncResult = { eventId: null, written: 0, rejected: [] };
  if (!primary || !actorId || !String(text ?? "").trim()) return empty;
  const content = String(text).trim();
  const sourceRef = opts.sourceRef ?? "memory-center:manual";
  const event = primary.recordEvent(actorId, {
    speakerRole: "user",
    messageKind: "manual",
    channel: sourceRef,
    text: content,
  });
  const drafts = parseManualFactText(content);
  let written = 0;
  const rejected: Array<{ predicate: string; reason: string }> = [];
  for (const d of drafts) {
    const outcome = primary.recordFact(actorId, {
      predicate: d.predicate,
      value: d.value,
      valueArity: d.valueArity,
      polarity: d.polarity,
      temporal: "current",
      manual: true,
      pinned: opts.pinned === true,
      confidence: 0.95,
      epistemic: "self_reported",
      sourceEventId: event.id,
      sourceRef,
      evidence: { quote: content, eventId: event.id, sourceRole: "manual" },
      metadata: { origin: "manual", ...(opts.extraMetadata ?? {}) },
    });
    if (outcome.ok) written += 1;
    else rejected.push({ predicate: d.predicate, reason: outcome.reason });
  }
  return { eventId: event.id, written, rejected };
}

/**
 * 手动删除/改写一条旧记忆时，把主库里「由这条旧文本承载」的事实/情景一起遗忘：
 * 只命中 value 逐字出现在旧文本里的活跃事实（宁少勿多），以及 summary 被旧文本包含的情景。
 */
export function forgetManualDerivedFromPrimary(
  primary: MemoryPrimaryService | null | undefined,
  actorId: string,
  oldText: string,
  reason = "manual_delete",
): { forgottenFacts: number; forgottenEpisodes: number } {
  const totals = { forgottenFacts: 0, forgottenEpisodes: 0 };
  const text = String(oldText ?? "").trim();
  if (!primary || !actorId || text.length < 2) return totals;
  try {
    for (const f of primary.listFacts(actorId, { status: "active", limit: 500 })) {
      const v = f.value.trim();
      if (v.length < 2) continue;
      if (!text.includes(v)) continue;
      const r = primary.forget(actorId, { factId: f.id, reason });
      totals.forgottenFacts += r.forgottenFacts;
    }
    for (const ep of primary.listEpisodes(actorId, { includeExpired: true })) {
      if (ep.status !== "active") continue;
      const s = ep.summary.trim();
      if (s.length < 4) continue;
      if (s === text || text.includes(s)) {
        const r = primary.forget(actorId, { episodeId: ep.id, reason });
        totals.forgottenEpisodes += r.forgottenEpisodes;
      }
    }
  } catch (err) {
    console.warn("[memory-primary] 手动删除同步主库失败（忽略）:", err instanceof Error ? err.message : err);
  }
  return totals;
}