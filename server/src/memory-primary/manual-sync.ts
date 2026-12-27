/**
 * 手动入口 → 事实主库同步（2026-12-24 统一权威版）。
 *
 * 记忆中心/管理端的「导入别的 AI 整理的记忆」「手动改一条记忆」「删一条记忆」：
 *   - 统一写主库 L0（manual 原始输入事件，带真实 eventId）+ L1 事实（manual=true，逐字证据行非空）；
 *   - 显式「字段：值」只产一条事实，不硬编码 valueArity=single（喜欢等多值字段交给 classifyValueArity）；
 *   - 否定句「不喜欢 X」写成 predicate=喜欢 + polarity=negative，不会污染成「喜欢 X」；
 *   - 编辑/同值重写可解除旧 tombstone（service 对 manual 清除 predicate/payload 墓碑）；
 *   - 删除旧文本只精确匹配解析出的同谓词同值事实（或 sourceEventId 对应 L0 原文完全相同的来源事实），
 *     不再用 `oldText.includes(value)` 误伤其它包含相同子串的事实。
 */

import { createHash } from "node:crypto";
import type { FactPolarity, FactValueArity } from "./types.js";
import type { MemoryPrimaryService } from "./service.js";
import { getMemoryWriteGateway } from "./write-gateway.js";
import { makeEvidence } from "../agentic-memory/claim-metadata.js";

export interface ManualFactDraft {
  predicate: string;
  value: string;
  valueArity?: FactValueArity;
  polarity?: FactPolarity;
}

const EXPLICIT_PREDICATES = [
  "姓名", "称呼", "年龄", "生日", "职业", "公司", "学历", "居住地", "现居地", "所在城市",
  "家乡", "老家", "籍贯", "婚姻状况", "时区", "语言", "作息", "睡眠习惯", "沟通偏好",
  "手机号", "邮箱", "性别", "身高", "体重", "血型", "星座", "生肖", "毕业院校", "专业",
  "职位", "工作年限", "饮食口味", "饮食偏好", "饮食禁忌", "忌口", "过敏", "宠物", "宠物昵称", "爱好",
  "兴趣", "喜欢", "不喜欢", "技能", "技术栈", "运动", "电影", "书籍", "计划", "目标",
  "妻子", "丈夫", "配偶", "伴侣", "女儿", "儿子", "父亲", "母亲", "朋友", "公司地点", "办公地点",
  // 财务资产（敏感类；用户手动录入/导入时同样走主库统一入口）
  "持仓", "重仓", "重仓股", "持仓最重", "仓位", "持股", "股票", "基金", "证券", "投资", "理财",
  "收入", "工资", "薪资", "年薪", "月薪", "总资产", "资产", "存款", "负债", "房贷", "车贷", "贷款",
];

const PREDICATE_ALT = [...EXPLICIT_PREDICATES]
  .sort((a, b) => b.length - a.length)
  .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
  .join("|");

const EXPLICIT_KV_RE = new RegExp(`^(?:${PREDICATE_ALT})\\s*[:：是为]\\s*(.{1,80})$`);
const EXPLICIT_KV_WITH_FIELD_RE = new RegExp(`^(${PREDICATE_ALT})\\s*[:：是为]\\s*(.{1,80})$`);
const GENERIC_KV_RE = /^([^\s，。；;：:]{1,12})\s*[:：]\s*(.{1,100})$/;

function cleanValue(raw: string): string {
  return raw
    .replace(/^[\s:：]+/, "")
    .replace(/^[“”"'「」『』\s]+|[“”"'「」『』\s。.!！?？]+$/g, "")
    .replace(/[，,；;。]+$/g, "")
    .trim()
    .slice(0, 80);
}

function valueKeyOf(v: string): string {
  return v.trim().toLowerCase().replace(/\s+/g, "");
}

function pushDraft(
  out: ManualFactDraft[],
  seen: Set<string>,
  predicate: string,
  value: string,
  extra: Partial<ManualFactDraft> = {},
): void {
  const v = cleanValue(value);
  const p = predicate.trim();
  if (!p || !v) return;
  const polarity = extra.polarity ?? "positive";
  const k = `${p}:${v.toLowerCase()}:${polarity}`;
  if (seen.has(k)) return;
  seen.add(k);
  out.push({ predicate: p, value: v, ...extra });
}

/** 从手动写下的中文陈述里抽取高置信 (谓词, 值)。纯规则、零 LLM。 */
export function parseManualFactText(text: string): ManualFactDraft[] {
  const raw = String(text ?? "").trim();
  if (!raw) return [];
  const out: ManualFactDraft[] = [];
  const seen = new Set<string>();

  // 多行/分号分隔的多条显式 KV（导入场景）：每行独立精确解析后直接返回
  const segments = raw.split(/[\n；]+/).map((s) => s.trim()).filter(Boolean);
  if (segments.length > 1 && segments.every((seg) => GENERIC_KV_RE.test(seg))) {
    for (const seg of segments) {
      const m = GENERIC_KV_RE.exec(seg)!;
      pushDraft(out, seen, m[1]!, m[2]!, m[1] === "不喜欢" ? { polarity: "negative" } : {});
    }
    if (out.length > 0) return out;
  }

  // 1) 显式「字段：值」/「字段是值」优先：命中即只产这一条，不再叠加自然语言规则造成重复/污染
  const genericKv = GENERIC_KV_RE.exec(raw);
  const namedKv = EXPLICIT_KV_WITH_FIELD_RE.exec(raw);
  const valueOnlyKv = EXPLICIT_KV_RE.exec(raw);
  if (namedKv || genericKv) {
    const m = namedKv ?? genericKv!;
    const pred = m[1]!;
    if (pred === "不喜欢") {
      pushDraft(out, seen, "喜欢", m[2]!, { polarity: "negative" });
    } else {
      pushDraft(out, seen, pred, m[2]!, { ...(pred === "不喜欢" ? { polarity: "negative" as const } : {}) });
    }
    return out;
  }
  if (valueOnlyKv) return out;

  // 2) 常见自然语言句式（互斥/去重，负向词带负向后顾防「不喜欢」误命中「喜欢」）
  let m: RegExpExecArray | null;
  if ((m = /(?:我)?(?:现在)?(?:住在|现居|居住在|定居在|生活在)\s*([^，。；;!！?？]{2,20})/.exec(raw))) {
    pushDraft(out, seen, "居住地", m[1]!);
  }
  if ((m = /(?:我)?(?:名字叫|叫做|名叫|称呼为?|外号)\s*([一-龥A-Za-z0-9_·]{1,16})/.exec(raw))) {
    pushDraft(out, seen, "称呼", m[1]!);
  }
  if ((m = /(?:我)?(?:今年)?(\d{1,3})\s*岁/.exec(raw))) pushDraft(out, seen, "年龄", m[1]!);
  if ((m = /(?:我)?(?:在|于)\s*([一-龥A-Za-z0-9]{2,20})(?:上班|工作)/.exec(raw))) {
    pushDraft(out, seen, "公司", m[1]!);
  }
  if ((m = /(?:我)?(?:不爱吃|不喜欢吃|不吃|讨厌吃|忌口)\s*([^，。；;!！?？]{1,20})/.exec(raw))) {
    pushDraft(out, seen, "不喜欢", m[1]!, { polarity: "negative" });
  }
  if ((m = /(?:我)?(?:爱吃|喜欢吃|最喜欢吃)\s*([^，。；;!！?？]{1,20})/.exec(raw))) {
    pushDraft(out, seen, "饮食偏好", m[1]!);
  }
  if ((m = /(?:^|[，。；;、\s]|我)(?<!不)(?<!没)喜欢(?!吃)\s*([^，。；;!！?？]{1,24})/.exec(raw))) {
    pushDraft(out, seen, "喜欢", m[1]!);
  }
  if ((m = /(?:^|[，。；;、\s]|我)不喜欢(?!吃)\s*([^，。；;!！?？]{1,24})/.exec(raw))) {
    pushDraft(out, seen, "喜欢", m[1]!, { polarity: "negative" });
  }
  if ((m = /爱好是?\s*([^，。；;!！?？]{1,24})/.exec(raw))) {
    pushDraft(out, seen, "爱好", m[1]!);
  }
  if ((m = /(?:我对|对)\s*([^，。；;]{1,12})\s*过敏/.exec(raw))) pushDraft(out, seen, "过敏", m[1]!);
  if ((m = /(?:我)?养了\s*(?:一只|一条|一匹|几只|两条)?\s*([一-龥A-Za-z]{1,12})/.exec(raw))) {
    pushDraft(out, seen, "宠物", m[1]!);
  }
  if ((m = /(?:我)?(?:老婆|妻子|爱人|媳妇|太太)(?:叫|是|名叫)\s*([^\s，。；;]{1,12})/.exec(raw))) {
    pushDraft(out, seen, "妻子", m[1]!);
  }
  if ((m = /(?:我)?(?:女儿)(?:叫|是|名叫)\s*([^\s，。；;]{1,12})/.exec(raw))) {
    pushDraft(out, seen, "女儿", m[1]!);
  }
  if ((m = /(?:我)?(?:儿子)(?:叫|是|名叫)\s*([^\s，。；;]{1,12})/.exec(raw))) {
    pushDraft(out, seen, "儿子", m[1]!);
  }

  // 3) 兜底：结构化不了 → 多值「备注」兜底（保留原文，不互相覆盖）
  if (out.length === 0) pushDraft(out, seen, "备注", raw.slice(0, 120), { valueArity: "multi" });
  return out;
}

export interface ManualSyncResult {
  eventId: string | null;
  written: number;
  rejected: Array<{ predicate: string; reason: string }>;
}

/** 把手动文本写入主库：建真实 manual L0 事件 + 逐字证据行的 L1 事实（manual=true）。 */
export function writeManualFactsToPrimary(
  primary: MemoryPrimaryService | null | undefined,
  actorId: string,
  text: string,
  opts: { sourceRef?: string; pinned?: boolean; extraMetadata?: Record<string, unknown>; observedAt?: string } = {},
): ManualSyncResult {
  const empty: ManualSyncResult = { eventId: null, written: 0, rejected: [] };
  if (!primary || !actorId || !String(text ?? "").trim()) return empty;
  const content = String(text).trim();
  const sourceRef = opts.sourceRef ?? "memory-center:manual";
  const drafts = parseManualFactText(content);

  // 单条 KV 用规范「谓词：值」作 manual L0 原文；自然句用用户输入原文作 L0（证据均逐字可定位）
  const singleKvL0Text = drafts.length === 1 && GENERIC_KV_RE.test(content)
    ? `${drafts[0]!.predicate}：${drafts[0]!.value}`
    : content;
  const l0Key = [actorId, sourceRef, singleKvL0Text].join("\u0001");
  const event = primary.recordEvent(actorId, {
    eventId: `evt:manual:${createHash("sha1").update(l0Key).digest("hex").slice(0, 32)}`,
    speakerRole: "user",
    messageKind: "manual",
    channel: sourceRef,
    text: singleKvL0Text,
    eventTime: opts.observedAt,
    observedAt: opts.observedAt,
  });
  const nowIso = new Date().toISOString();
  const claimEvidence = makeEvidence(
    { id: event.id, text: event.text, sourceRef, observedAt: event.eventTime, role: "user" },
    event.text,
  );
  let written = 0;
  const rejected: Array<{ predicate: string; reason: string }> = [];
  for (const d of drafts) {
    const outcome = getMemoryWriteGateway(primary).writeFact(actorId, {
      predicate: d.predicate,
      value: d.value,
      ...(d.valueArity ? { valueArity: d.valueArity } : {}),
      polarity: d.polarity,
      temporal: "current",
      manual: true,
      clearTombstone: true,
      pinned: opts.pinned === true,
      confidence: 0.98,
      epistemic: "self_reported",
      sourceEventId: event.id,
      sourceRef,
      evidence: { quote: event.text, eventId: event.id, sourceRole: "user", observedAt: event.eventTime },
      metadata: {
        origin: "manual",
        epistemicStatus: "self_reported",
        verification: "grounded",
        userConfirmedAt: nowIso,
        evidence: claimEvidence ? [claimEvidence] : [],
        ...(opts.extraMetadata ?? {}),
      },
    });
    if (outcome.ok) written += 1;
    else rejected.push({ predicate: d.predicate, reason: outcome.reason });
  }
  return { eventId: event.id, written, rejected };
}

/**
 * 手动删除/改写旧记忆时，精确遗忘主库里由这条旧文本承载的事实/情景：
 *   - 旧文本解析出的 (predicate, valueKey, polarity) 与 active 事实完全一致；或
 *   - 该事实的 L0 来源事件原文与 oldText 完全相同（且非 broad includes 匹配）。
 * 同值重写不会被自己立的墓碑拦下（manual 写入会清除对应 predicate/payload 墓碑）。
 */
export function forgetManualDerivedFromPrimary(
  primary: MemoryPrimaryService | null | undefined,
  actorId: string,
  oldText: string,
  reason = "manual_delete",
): { forgottenFacts: number; forgottenEpisodes: number } {
  return forgetManualDerivedFiltered(primary, actorId, oldText, reason, new Set());
}

function forgetManualDerivedFiltered(
  primary: MemoryPrimaryService | null | undefined,
  actorId: string,
  oldText: string,
  reason: string,
  keepKeys: Set<string>,
): { forgottenFacts: number; forgottenEpisodes: number } {
  const totals = { forgottenFacts: 0, forgottenEpisodes: 0 };
  const text = String(oldText ?? "").trim();
  if (!primary || !actorId || text.length < 2) return totals;
  try {
    const drafts = parseManualFactText(text);
    const draftKeys = new Set(drafts.map((d) => `${d.predicate}:${valueKeyOf(d.value)}:${d.polarity ?? "*"}`));
    for (const f of primary.listFacts(actorId, { status: "active", limit: 500 })) {
      const fKey = `${f.predicate}:${f.valueKey}:${f.polarity}`;
      if (keepKeys.has(fKey)) continue;
      const exactDraft = draftKeys.has(`${f.predicate}:${f.valueKey}:*`) ||
        draftKeys.has(`${f.predicate}:${f.valueKey}:${f.polarity}`);
      let exactSource = false;
      if (!exactDraft && f.sourceEventId) {
        const ev = primary.store.getEvent(f.actorId, f.sourceEventId);
        if (ev && ev.text.trim() === text) exactSource = true;
      }
      if (!exactDraft && !exactSource) continue;
      const r = primary.forget(actorId, { factId: f.id, reason });
      totals.forgottenFacts += r.forgottenFacts;
    }
    for (const ep of primary.listEpisodes(actorId, { includeExpired: true })) {
      if (ep.status !== "active") continue;
      const s = ep.summary.trim();
      if (s.length >= 4 && s === text) {
        const r = primary.forget(actorId, { episodeId: ep.id, reason });
        totals.forgottenEpisodes += r.forgottenEpisodes;
      }
    }
  } catch (err) {
    console.warn("[memory-primary] 手动删除同步主库失败:", err instanceof Error ? err.message : err);
  }
  return totals;
}

/**
 * 手动编辑「先写新、验成功后撤旧」原子替换：
 *   - 先写 newText（manual + clearTombstone，允许同值重写与墓碑重学）；
 *   - 若新事实一条都没写进主库，直接返回 ok=false，旧事实完全不动（不丢数据、不先立墓碑自杀）；
 *   - 写成功后只撤掉属于 oldText 且不在 newText 中的旧事实；未变化的值既不重写也不立墓碑。
 */
export function replaceManualFactsInPrimary(
  primary: MemoryPrimaryService | null | undefined,
  actorId: string,
  oldText: string,
  newText: string,
  opts: { sourceRef?: string; pinned?: boolean; extraMetadata?: Record<string, unknown> } = {},
): { ok: boolean; result: ManualSyncResult; forgotten: { forgottenFacts: number; forgottenEpisodes: number } } {
  const result = writeManualFactsToPrimary(primary, actorId, newText, opts);
  const emptyForgotten = { forgottenFacts: 0, forgottenEpisodes: 0 };
  if (result.written === 0) return { ok: false, result, forgotten: emptyForgotten };
  const newDrafts = parseManualFactText(newText);
  const keepKeys = new Set(newDrafts.map((d) => `${d.predicate}:${valueKeyOf(d.value)}:${d.polarity ?? "positive"}`));
  const forgotten = forgetManualDerivedFiltered(primary, actorId, oldText, "manual_edit", keepKeys);
  return { ok: true, result, forgotten };
}

