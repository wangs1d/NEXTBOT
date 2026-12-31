/**
 * 统一写入网关（MemoryWriteGateway）—— 长期记忆/画像事实进入主库的唯一写入口。
 *
 * 单一事实源原则：
 *   - 关于用户的任何稳定事实（身份字段、偏好、关系、持仓/财务…）只写 memory-primary L1；
 *     画像（profile view）与任何外部快照都是主库的**只读投影**，不再各自维护一份可变副本。
 *   - 写侧与查侧共用 profile-slots 槽位表：写入时给事实标注槽位并保证「同一单值槽位
 *     跨同义谓词只有一个 active current」（如「持仓」与「重仓股」不会并存打架）。
 *   - 自动写入必须带用户原话逐字证据（由 recordFact 校验）；无证据的手动编辑必须显式 manual。
 *
 * 注意：本网关不双写任何旧表。旧 structured_facts 等只作为迁移来源（见 legacy-migration.ts）
 * 与过渡期只读投影。
 */

import type { ApplyFactInput, ApplyFactOutcome, MemoryFact } from "./types.js";
import type { MemoryPrimaryService } from "./service.js";
import { taxonomyTagFor } from "../agentic-memory/field-taxonomy.js";
import { canonicalSlotForPredicate, recognizedProfileSlot } from "./profile-slots.js";
import { admitProfileFactWrite } from "./memory-boards.js";

export interface ProfileOpInput {
  op: "ADD" | "UPDATE" | "DELETE";
  /** 画像文本行，形如「字段：值」 */
  line: string;
  /** 用户原话逐字证据（自动写入必需） */
  quote?: string;
  sourceEventId?: string;
  observedAt?: string;
  confidence?: number;
}

export interface ProfileOpOutcome {
  field: string;
  value?: string;
  op: ProfileOpInput["op"];
  result: "written" | "forgotten" | "skipped" | "rejected";
  reason?: string;
}

/** 单值槽位：同一时刻只允许一条 active current。多值槽位（偏好/爱好/宠物…）可并存。 */
const MULTI_VALUE_SLOTS = new Set(["饮食偏好", "爱好", "兴趣", "宠物", "计划", "消费", "备注", "沟通偏好"]);

export function isMultiValueSlot(slot: string): boolean {
  return MULTI_VALUE_SLOTS.has(slot);
}

function compareNorm(value: string): string {
  return String(value ?? "").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

function charBigrams(s: string): Set<string> {
  const out = new Set<string>();
  if (!s) return out;
  if (s.length <= 2) {
    out.add(s);
    return out;
  }
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
  return out;
}

/** 多值槽位同义改写去重：去空白/标点后完全相同、包含（短句 >=4 字）或 bigram Jaccard >= 0.72。 */
export function isNearDuplicateValue(a: string, b: string): boolean {
  const na = compareNorm(a);
  const nb = compareNorm(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  const shorter = na.length <= nb.length ? na : nb;
  const longer = na.length <= nb.length ? nb : na;
  if (shorter.length >= 4 && longer.includes(shorter)) return true;
  if (shorter.length < 3) return false;
  const sa = charBigrams(na);
  const sb = charBigrams(nb);
  if (sa.size === 0 || sb.size === 0) return false;
  let inter = 0;
  for (const g of sa) if (sb.has(g)) inter += 1;
  const union = sa.size + sb.size - inter;
  return union > 0 && inter / union >= 0.72;
}

function looksLikeAdministrativeAddress(value: string): boolean {
  const v = value.trim();
  if (v.length < 10) return false;
  const hits = (v.match(/省|自治区|市|州|区|县|街道|镇|路|巷|号|苑|小区|花园|公寓|大厦/g) ?? []).length;
  return hits >= 2 && /(省|自治区|市|州)/.test(v) && /(区|县|街道|镇|路|巷|号|苑|小区|花园)/.test(v);
}

/**
 * 防「字段错填」：值形如「公司=贵州省…」时若前缀是另一种规范字段则拒绝；
 * 若前缀就是当前槽位（「爱好：看电影」）则剥掉前缀只存值。
 * 另拦「完整行政地址误归爱好」（居住地址只能进居住地）。
 */
function normalizeFieldAssignmentValue(
  value: string,
  slot: string,
): { value?: string; reject?: boolean } {
  const raw = value.trim();
  if (slot === "爱好" && looksLikeAdministrativeAddress(raw)) return { reject: true };
  const m = /^([\p{L}]{1,8})\s*[=＝:：]\s*(.+)$/u.exec(raw);
  if (!m) return { value: raw };
  const prefixSlot = recognizedProfileSlot(m[1]!);
  if (!prefixSlot) return { value: raw };
  if (prefixSlot !== slot) return { reject: true };
  const rest = m[2]!.trim();
  if (slot === "爱好" && looksLikeAdministrativeAddress(rest)) return { reject: true };
  return { value: rest || raw };
}

export class MemoryWriteGateway {
  constructor(private readonly primary: MemoryPrimaryService) {}

  /**
   * 写一条事实：标注槽位 + 调用主库唯一写入口（证据校验/单值 supersede/墓碑/pinned/向量 outbox 全在主库事务内完成）。
   * 多值槽位（爱好/沟通偏好/备注…）在同一槽位内做近似重复合并：自动抽取命中已有更完整表述时
   * 不新造一条同义事实，而是给旧事实补证据/刷新 observed_at；新表述更完整或人工纠正时把旧同义条退为历史。
   */
  writeFact(actorId: string, input: ApplyFactInput): ApplyFactOutcome {
    const predicate = String(input.predicate ?? "").trim();
    if (!predicate) return { ok: false, reason: "empty" };
    // 记忆板块写入准入（2026-12-31）：自动通道只允许写进画像板块的规范槽位/
    // 白名单字段；整句自由谓词（旧夜间抽取的「用户关注演员…」等）一律拒收，
    // 由调用方降级为情景记忆或丢弃。人工编辑（manual / user-edit）不受限。
    const admission = admitProfileFactWrite({
      predicate,
      manual: input.manual === true,
      sourceRef: input.sourceRef ?? null,
    });
    if (!admission.admit) return { ok: false, reason: "non_profile_board_field" };
    const slot = canonicalSlotForPredicate(predicate);
    const valueCheck = normalizeFieldAssignmentValue(String(input.value ?? ""), slot);
    if (valueCheck.reject) return { ok: false, reason: "field_value_mismatch" };
    const value = valueCheck.value ?? input.value;
    const metadata: Record<string, unknown> = { ...(input.metadata ?? {}), slot };
    const normalizedInput: ApplyFactInput = {
      ...input,
      predicate,
      value,
      category: input.category ?? taxonomyTagFor(predicate),
      metadata,
    };
    const multiCurrent = isMultiValueSlot(slot) && (normalizedInput.temporal ?? "current") === "current";
    const forceOverwrite =
      normalizedInput.sourceRef === "profile-manage:user-edit" ||
      normalizedInput.sourceRef === "manual_edit" ||
      (normalizedInput.metadata as Record<string, unknown> | undefined)?.changeKind === "correction";

    // 多值槽位：若已有更完整的同义事实覆盖本次值，自动写入改为给旧事实补证据，不重复造条。
    let cover: MemoryFact | null = null;
    if (multiCurrent && !forceOverwrite && (normalizedInput.polarity ?? "positive") === "positive") {
      try {
        const newNorm = compareNorm(String(value ?? ""));
        const actives = this.primary.listFacts(actorId, { status: "active", limit: 500 });
        const sameSlot = actives.filter(
          (f) =>
            f.entity === (normalizedInput.entity || "user") &&
            f.temporal === "current" &&
            f.polarity === "positive" &&
            canonicalSlotForPredicate(f.predicate) === slot &&
            isNearDuplicateValue(String(value ?? ""), f.value) &&
            compareNorm(f.value).length >= newNorm.length,
        );
        sameSlot.sort(
          (a, b) => compareNorm(b.value).length - compareNorm(a.value).length || a.id.localeCompare(b.id),
        );
        cover = sameSlot[0] ?? null;
      } catch {
        cover = null;
      }
    }

    const outcome = cover
      ? this.primary.recordFact(actorId, {
          ...normalizedInput,
          predicate: cover.predicate,
          value: cover.value,
          metadata: { ...metadata, dedupedInto: cover.id },
        })
      : this.primary.recordFact(actorId, normalizedInput);
    if (!outcome.ok) return outcome;

    if (multiCurrent && outcome.fact.temporal === "current" && outcome.fact.status === "active") {
      try {
        const newNorm = compareNorm(outcome.fact.value);
        const actives = this.primary.listFacts(actorId, { status: "active", limit: 500 });
        for (const ex of actives) {
          if (ex.id === outcome.fact.id) continue;
          if (ex.entity !== outcome.fact.entity) continue;
          if (ex.temporal !== "current") continue;
          if (ex.polarity !== outcome.fact.polarity) continue;
          if (canonicalSlotForPredicate(ex.predicate) !== slot) continue;
          if (!isNearDuplicateValue(outcome.fact.value, ex.value)) continue;
          if (!forceOverwrite && compareNorm(ex.value).length > newNorm.length) continue;
          if (ex.pinned && !normalizedInput.overridePinned && !normalizedInput.manual) continue;
          this.retireFact(actorId, ex, outcome.fact.id);
          outcome.superseded.push(ex);
        }
      } catch {
        // 同义条清理失败不影响本次写入主路径
      }
    }

    // 单值槽位跨同义谓词唯一化：「名字」与「姓名」同属槽位 姓名，新值生效后旧同义谓词事实退为历史，避免画像页双行打架。
    const normalized = predicate.trim().toLowerCase();
    if (!isMultiValueSlot(slot) && outcome.fact.temporal === "current" && outcome.fact.status === "active") {
      try {
        const actives = this.primary.listFacts(actorId, { status: "active", limit: 500 });
        for (const ex of actives) {
          if (ex.id === outcome.fact.id) continue;
          if (ex.entity !== outcome.fact.entity) continue;
          if (ex.temporal !== "current") continue;
          if (ex.predicate.trim().toLowerCase() === normalized) continue;
          if (canonicalSlotForPredicate(ex.predicate) !== slot) continue;
          if (ex.pinned && !input.overridePinned && !input.manual) continue;
          this.retireFact(actorId, ex, outcome.fact.id);
          outcome.superseded.push(ex);
        }
      } catch {
        // 槽位清理失败不影响本次写入主路径
      }
    }
    return outcome;
  }

  /** 同槽位旧同义事实退为历史（superseded），不删除、可追溯；同时清掉 FTS/向量投影防召回命中旧值。 */
  private retireFact(actorId: string, ex: MemoryFact, supersededBy: string): void {
    const now = new Date().toISOString();
    this.primary.store.updateFact(actorId, ex.id, {
      status: "superseded",
      superseded_by: supersededBy,
      superseded_at: now,
      valid_to: now,
      updated_at: now,
    });
    try {
      this.primary.store.supersedeRelationsByFact(actorId, ex.id, now);
    } catch {
      // ignore projection cleanup failures
    }
    try {
      this.primary.store.deleteFts("fact", ex.id, actorId);
      for (const kind of ["fact", "fact_predicate", "fact_evidence"] as const) {
        this.primary.store.deleteVector(kind, ex.id);
      }
      this.primary.store.db
        .prepare(
          "DELETE FROM memory_vector_outbox WHERE owner_kind IN ('fact','fact_predicate','fact_evidence') AND owner_id = ?",
        )
        .run(ex.id);
    } catch {
      // projection cleanup failures must not break the write path
    }
  }

  /** 显式遗忘一个字段：主库立墓碑并立即从投影移除（查询永远看不到）。 */
  forgetField(actorId: string, field: string, reason = "user_forget"): { forgottenFacts: number; forgottenEpisodes: number } {
    return this.primary.forget(actorId, { predicate: field, reason });
  }

  /**
   * 批量应用画像操作（统一抽取/夜间 T2/手动编辑共用）：全部落到主库 L1。
   * DELETE → 墓碑；ADD/UPDATE 必须带原话引用（自动）或调用方显式 manual 标记。
   */
  applyProfileOps(actorId: string, ops: ProfileOpInput[], opts: { manual?: boolean } = {}): ProfileOpOutcome[] {
    const out: ProfileOpOutcome[] = [];
    for (const op of ops) {
      const line = String(op.line ?? "").trim();
      const m = /^([^：:]{1,24})[：:]\s*(.+)$/.exec(line);
      if (op.op === "DELETE") {
        const field = (m?.[1] ?? line).trim();
        if (!field) {
          out.push({ field: "", op: op.op, result: "skipped", reason: "empty_field" });
          continue;
        }
        const n = this.forgetField(actorId, field, `profile_op_delete:${op.quote ?? ""}`.slice(0, 120));
        out.push({ field, op: op.op, result: "forgotten", ...(n.forgottenFacts === 0 ? { reason: "no_matching_fact" } : {}) });
        continue;
      }
      if (!m) {
        out.push({ field: line.slice(0, 24), op: op.op, result: "skipped", reason: "unparsable_line" });
        continue;
      }
      const field = m[1]!.trim();
      const value = m[2]!.trim();
      if (!field || !value) {
        out.push({ field, op: op.op, result: "skipped", reason: "empty_field_or_value" });
        continue;
      }
      const quote = (op.quote ?? "").trim();
      if (!quote && !opts.manual) {
        out.push({ field, value, op: op.op, result: "rejected", reason: "missing_verbatim_quote" });
        continue;
      }
      const res = this.writeFact(actorId, {
        entity: "user",
        predicate: field,
        value,
        temporal: "current",
        confidence: op.confidence ?? 0.85,
        sourceEventId: op.sourceEventId ?? null,
        sourceRef: "profile_op",
        ...(quote ? { evidence: { quote, eventId: op.sourceEventId ?? null, sourceRole: "user", observedAt: op.observedAt } } : {}),
        manual: opts.manual === true || !quote,
        metadata: { slot: canonicalSlotForPredicate(field), source: "profile_op", op: op.op },
      });
      out.push({
        field,
        value,
        op: op.op,
        result: res.ok ? "written" : "rejected",
        ...(res.ok ? {} : { reason: res.reason }),
      });
    }
    return out;
  }

  /** 人工/记忆中心编辑（无原话证据）：走主库 manual 写入。 */
  writeManualFact(actorId: string, predicate: string, value: string, opts: { pinned?: boolean; confidence?: number } = {}): ApplyFactOutcome {
    return this.writeFact(actorId, {
      entity: "user",
      predicate,
      value,
      temporal: "current",
      confidence: opts.confidence ?? 0.95,
      pinned: opts.pinned,
      manual: true,
      sourceRef: "manual_edit",
      metadata: { source: "manual_edit" },
    });
  }
}

const GATEWAY_CACHE = new WeakMap<MemoryPrimaryService, MemoryWriteGateway>();

export function getMemoryWriteGateway(primary: MemoryPrimaryService): MemoryWriteGateway {
  let g = GATEWAY_CACHE.get(primary);
  if (!g) {
    g = new MemoryWriteGateway(primary);
    GATEWAY_CACHE.set(primary, g);
  }
  return g;
}