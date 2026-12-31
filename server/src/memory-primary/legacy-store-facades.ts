/**
 * 旧记忆 API 的主库兼容门面（2026-12-27）。
 *
 * 定位：不是存储，不打开任何 SQLite 文件、不写 USER_PROFILE.md。
 * 生产装配只创建 memory-primary；仍按旧接口调用的模块（画像聚合器、夜间任务、
 * 记忆中心、onboarding 等）通过本门面读写主库唯一权威源：
 *   - PrimaryFactFacade         → memory-primary L1 事实 / L2 情景
 *   - PrimaryUnderstandingFacade → memory-primary 中 category=understanding 的 L1 事实
 *   - life_model 直接下线，实体/关系从主库 L3 投影读取
 *
 * 旧 structured-fact-store / user-understanding-store / life-model-store 文件仅保留
 * 作为历史迁移解析器与旧单元测试夹具，生产启动不再实例化。
 */

import { createHash } from "node:crypto";

import type { MemoryFact, MemoryPrimaryService } from "./index.js";
import { getMemoryWriteGateway } from "./write-gateway.js";
import { canonicalSlotForPredicate } from "./profile-slots.js";
import { admitUnderstandingWrite } from "./memory-boards.js";
import { taxonomyTagFor } from "../agentic-memory/field-taxonomy.js";
import {
  canonicalFactField,
  normalizeFactField,
  tailKindOf,
  type ApplyFactInput as LegacyApplyFactInput,
  type ApplyFactResult,
  type StructuredFact,
  type TailFactKind,
} from "../agentic-memory/structured-fact-store.js";
import type {
  ApplyUnderstandingInput,
  ApplyUnderstandingResult,
  UnderstandingKind,
  UnderstandingNote,
} from "../agentic-memory/user-understanding-store.js";

type AnyRecord = Record<string, any>;

function claimOf(fact: MemoryFact): AnyRecord {
  const meta = (fact.metadata ?? {}) as AnyRecord;
  return (meta.claimMetadata ?? meta.claim ?? {}) as AnyRecord;
}

function memoryToLegacy(primary: MemoryPrimaryService, fact: MemoryFact): StructuredFact {
  const meta = (fact.metadata ?? {}) as AnyRecord;
  const claim = claimOf(fact);
  const evidenceRows = Array.isArray(fact.evidence) && fact.evidence.length > 0
    ? fact.evidence
    : primary.getEvidence(fact.actorId, fact.id);
  const claimEvidence = Array.isArray(claim.evidence) && claim.evidence.length > 0
    ? claim.evidence
    : evidenceRows.map((e) => ({
        quote: e.quote,
        sourceRef: e.sourceRole,
        observedAt: e.observedAt,
      }));
  const metadata: AnyRecord = {
    ...claim,
    pinned: fact.pinned === true || claim.pinned === true,
    suppressed: fact.usagePolicy === "only_when_asked" || claim.suppressed === true,
    epistemicStatus: claim.epistemicStatus ?? fact.epistemic,
    verification: claim.verification ?? "grounded",
    evidence: claimEvidence,
  };
  return {
    metadata: metadata as StructuredFact["metadata"],
    id: fact.id,
    actorId: fact.actorId,
    entity: fact.entity,
    field: fact.predicate,
    value: fact.value,
    category: fact.category || taxonomyTagFor(fact.predicate),
    confidence: fact.confidence ?? null,
    sourceRef: fact.sourceRef ?? null,
    createdAt: fact.createdAt,
    updatedAt: fact.updatedAt,
    temporal: fact.temporal,
    eventTime: typeof meta.eventTime === "string" ? meta.eventTime : null,
    validFrom: fact.validFrom ?? null,
    validTo: fact.validTo ?? null,
    observedAt: fact.observedAt ?? fact.createdAt,
    planState:
      fact.temporal === "upcoming"
        ? meta.planState === "lapsed"
          ? "lapsed"
          : meta.planState === "confirmed"
            ? "confirmed"
            : "pending"
        : null,
    confirmCount: typeof meta.confirmCount === "number" ? meta.confirmCount : 1,
  };
}

function isTail(fact: MemoryFact): boolean {
  const meta = (fact.metadata ?? {}) as AnyRecord;
  return Boolean(fact.category?.startsWith("tail:")) || typeof meta.tailKind === "string";
}

function isUnderstanding(fact: MemoryFact): boolean {
  const meta = (fact.metadata ?? {}) as AnyRecord;
  return fact.category === "understanding" || meta.kind === "understanding";
}

function quoteOf(metadata: unknown): string | null {
  const evidence = (metadata as AnyRecord | null | undefined)?.evidence;
  if (!Array.isArray(evidence)) return null;
  for (const item of evidence) {
    const q = typeof item?.quote === "string" ? item.quote.trim() : "";
    if (q) return q;
  }
  return null;
}

function isManualCall(writer: string, sourceRef: string | null | undefined): boolean {
  const ref = sourceRef ?? "";
  if (/user-edit|manual|onboarding/i.test(ref)) return true;
  return /Manual|Route|Onboarding/i.test(writer);
}

function normalizeField(field: string): string {
  return canonicalFactField(field) || normalizeFactField(field);
}

/**
 * StructuredFactStore 兼容门面：所有读写落到 memory-primary。
 * 不实现 SQLite/outbox；projections 为兼容调用方的空实现。
 */
export class PrimaryFactFacade {
  private factObserver: ((fact: StructuredFact | null) => void) | null = null;

  constructor(private readonly primary: MemoryPrimaryService) {}

  private allFacts(actorId: string): MemoryFact[] {
    return this.primary.listFacts(actorId, { status: "all", limit: 5000 });
  }

  private activeFactsRaw(actorId: string): MemoryFact[] {
    return this.primary.listFacts(actorId, { status: "active", limit: 5000 });
  }

  private recordLegacyEvidence(
    actorId: string,
    quote: string,
    sourceRef: string | null,
    observedAt: string | null,
    writer: string,
  ): { quote: string; eventId: string; sourceRole: string; observedAt?: string } {
    const eventKey = [actorId, sourceRef ?? writer, observedAt ?? "", quote].join("\u0001");
    const eventId = `evt:${createHash("sha1").update(eventKey).digest("hex").slice(0, 32)}`;
    const event = this.primary.recordEvent(actorId, {
      eventId,
      speakerRole: "user",
      messageKind: "legacy_import",
      channel: sourceRef ?? writer,
      text: quote,
      eventTime: observedAt ?? undefined,
      observedAt: observedAt ?? undefined,
    });
    return {
      quote,
      eventId: event.id,
      sourceRole: "user",
      ...(observedAt ? { observedAt } : {}),
    };
  }

  private resolveInputOutcome(
    actorId: string,
    input: LegacyApplyFactInput,
    writer: string,
  ): ApplyFactResult | null {
    const field = normalizeField(input.field);
    const value = String(input.value ?? "").trim();
    if (!actorId || !field || !value) return null;
    const temporal = input.temporal === "past" ? "past" : input.temporal === "upcoming" ? "upcoming" : "current";
    const claim = (input.metadata ?? {}) as AnyRecord;
    const quote = quoteOf(input.metadata);
    const sourceRef = input.sourceRef ?? null;
    const manual = isManualCall(writer, sourceRef);
    const metadata: AnyRecord = {
      ...(claim ?? {}),
      claimMetadata: claim,
      ...(input.eventTime ? { eventTime: input.eventTime } : {}),
      ...(input.category?.startsWith("tail:")
        ? { tailKind: tailKindOf(input.category) ?? input.category.slice(5) }
        : {}),
    };

    let evidence: { quote: string; eventId: string; sourceRole: string; observedAt?: string } | undefined;
    if (quote) {
      evidence = this.recordLegacyEvidence(actorId, quote, sourceRef, input.observedAt ?? input.eventTime ?? null, writer);
    }
    const baseInput: AnyRecord = {
      entity: input.entity || "user",
      predicate: field,
      value,
      temporal,
      validFrom: input.validFrom ?? null,
      validTo: input.validTo ?? null,
      observedAt: input.observedAt ?? input.eventTime ?? undefined,
      confidence: input.confidence ?? (manual ? 0.95 : 0.85),
      epistemic: claim.epistemicStatus === "inferred" ? "inferred"
        : claim.epistemicStatus === "unverified" ? "unconfirmed" : "self_reported",
      usagePolicy: claim.suppressed === true ? "only_when_asked" : "background",
      pinned: claim.pinned === true,
      sourceRef: sourceRef ?? `legacy_facade:${writer}`,
      category: input.category ?? taxonomyTagFor(field),
      metadata,
      ...(evidence ? { evidence } : {}),
    };
    const gateway = getMemoryWriteGateway(this.primary);
    // 只有显式手动写者才允许无原话证据；自动通道缺证据一律拒绝入库（防噪声）。
    let outcome = gateway.writeFact(actorId, { ...(baseInput as any), manual });
    // 自动通道：有原话证据但抽取值与证据原句不完全同形（画像/长尾摘要）时，
    // 用 inferred 语义写入，避免把合法推断误杀成噪声。
    if (!outcome.ok && quote && !manual && outcome.reason === "evidence_not_grounded") {
      outcome = gateway.writeFact(actorId, { ...(baseInput as any), epistemic: "inferred", manual: false });
    }
    if (!outcome.ok) return null;
    const previous = outcome.superseded.map((f) => memoryToLegacy(this.primary, f));
    const changed = outcome.created || outcome.superseded.length > 0;
    const legacy = memoryToLegacy(this.primary, outcome.fact);
    try {
      this.factObserver?.(legacy);
    } catch {
      /* 观察者异常不影响主库写入 */
    }
    if (temporal !== "current") {
      return {
        changed: false,
        fact: legacy,
        previous,
        ignored: temporal === "past" ? "past" : "upcoming",
      };
    }
    return { changed, fact: legacy, previous };
  }

  applyFact(input: LegacyApplyFactInput, writer = "StructuredFactStore"): ApplyFactResult | null {
    try {
      return this.resolveInputOutcome(input.actorId, input, writer);
    } catch (err) {
      console.warn("[primary-fact-facade] applyFact failed:", err instanceof Error ? err.message : err);
      return null;
    }
  }

  getActiveFacts(actorId: string, entity = "user"): StructuredFact[] {
    return this.activeFactsRaw(actorId)
      .filter((f) => f.entity === entity && !isTail(f) && !isUnderstanding(f))
      .map((f) => memoryToLegacy(this.primary, f));
  }

  getRecallFacts(actorId: string, entity = "user"): StructuredFact[] {
    return this.getActiveFacts(actorId, entity);
  }

  getTailFacts(
    actorId: string,
    opts?: { kind?: TailFactKind; entity?: string; limit?: number },
  ): StructuredFact[] {
    let out = this.activeFactsRaw(actorId)
      .filter((f) => f.entity === (opts?.entity ?? "user") && isTail(f))
      .map((f) => memoryToLegacy(this.primary, f));
    if (opts?.kind) {
      out = out.filter((f) => tailKindOf(f.category) === opts.kind || (f.metadata as AnyRecord | undefined)?.tailKind === opts.kind);
    }
    return typeof opts?.limit === "number" ? out.slice(0, opts.limit) : out;
  }

  getActiveFactsByCategory(actorId: string, categories: readonly string[], entity = "user", limit = 40): StructuredFact[] {
    const wanted = new Set(categories);
    return this.activeFactsRaw(actorId)
      .filter((f) => f.entity === entity && f.temporal === "current" && !isTail(f) && wanted.has(f.category || taxonomyTagFor(f.predicate)))
      .slice(0, limit)
      .map((f) => memoryToLegacy(this.primary, f));
  }

  getFact(actorId: string, field: string, entity = "user"): StructuredFact | null {
    const f = normalizeField(field);
    if (!actorId || !f) return null;
    const found = this.activeFactsRaw(actorId)
      .find((x) => x.entity === entity && x.predicate === f && !isTail(x) && !isUnderstanding(x));
    return found ? memoryToLegacy(this.primary, found) : null;
  }

  getActiveFactById(actorId: string, factId: string, _entity = "user"): StructuredFact | null {
    const found = this.activeFactsRaw(actorId).find((f) => f.id === factId);
    return found ? memoryToLegacy(this.primary, found) : null;
  }

  getPastFacts(actorId: string, field?: string, entity = "user"): StructuredFact[] {
    const f = field ? normalizeField(field) : "";
    return this.activeFactsRaw(actorId)
      .filter((x) => x.entity === entity && x.temporal === "past" && (!f || x.predicate === f))
      .map((x) => memoryToLegacy(this.primary, x))
      .sort((a, b) => String(b.observedAt).localeCompare(String(a.observedAt)));
  }

  getPlannedFacts(actorId: string, entity = "user"): StructuredFact[] {
    return this.activeFactsRaw(actorId)
      .filter((f) => f.entity === entity && f.temporal === "upcoming")
      .map((f) => memoryToLegacy(this.primary, f));
  }

  getFactsAsOf(actorId: string, asOf: string, opts?: { field?: string; entity?: string }): StructuredFact[] {
    const day = String(asOf ?? "").slice(0, 10);
    if (!day) return [];
    const ent = opts?.entity ?? "user";
    const field = opts?.field ? normalizeField(opts.field) : "";
    const candidates = this.allFacts(actorId).filter((f) =>
      f.entity === ent && f.temporal !== "upcoming" && f.status !== "forgotten" && (!field || f.predicate === field));
    const best = new Map<string, MemoryFact>();
    for (const f of candidates) {
      const from = (f.validFrom ?? (f.observedAt ?? f.createdAt).slice(0, 10)).slice(0, 10);
      const to = (f.validTo ?? "9999-12-31").slice(0, 10);
      if (!(from <= day && day <= to)) continue;
      const prev = best.get(f.predicate);
      if (!prev || from > (prev.validFrom ?? prev.observedAt).slice(0, 10) || (f.status === "active" && prev.status !== "active")) {
        best.set(f.predicate, f);
      }
    }
    return [...best.values()].map((f) => memoryToLegacy(this.primary, f)).sort((a, b) => a.field.localeCompare(b.field));
  }

  getKnownFactsAsOf(actorId: string, asOf: string, opts?: { field?: string; entity?: string }): StructuredFact[] {
    const day = String(asOf ?? "").slice(0, 10);
    if (!day) return [];
    const ent = opts?.entity ?? "user";
    const field = opts?.field ? normalizeField(opts.field) : "";
    const best = new Map<string, MemoryFact>();
    for (const f of this.allFacts(actorId)) {
      if (f.entity !== ent || (field && f.predicate !== field)) continue;
      if (f.status !== "active" && f.status !== "superseded") continue;
      const known = (f.observedAt ?? f.createdAt).slice(0, 10);
      if (known > day) continue;
      const closed = f.supersededBy ? (f.updatedAt ?? "").slice(0, 10) : "";
      if (closed && closed <= day) continue;
      const prev = best.get(f.predicate);
      if (!prev || known > (prev.observedAt ?? prev.createdAt).slice(0, 10)) best.set(f.predicate, f);
    }
    return [...best.values()].map((f) => memoryToLegacy(this.primary, f)).sort((a, b) => a.field.localeCompare(b.field));
  }

  getAllValuesForField(actorId: string, field: string, entity = "user"): string[] {
    const f = normalizeField(field);
    return [...new Set(this.allFacts(actorId)
      .filter((x) => x.entity === entity && x.predicate === f)
      .map((x) => x.value))];
  }

  matchFieldsInText(actorId: string, text: string, entity = "user"): StructuredFact[] {
    const q = String(text ?? "");
    return this.getActiveFacts(actorId, entity).filter((f) =>
      q.includes(f.field) || f.field.includes(q) || (f.value.length >= 2 && q.includes(f.value)));
  }

  matchFactsInText(actorId: string, text: string, entity = "user"): StructuredFact[] {
    return this.matchFieldsInText(actorId, text, entity);
  }

  matchTailFactsInText(actorId: string, text: string, entity = "user", limit = 3): StructuredFact[] {
    const q = String(text ?? "");
    return this.getTailFacts(actorId, { entity })
      .filter((f) => f.value.length >= 2 && (q.includes(f.value) || q.includes(f.field)))
      .slice(0, limit);
  }

  renderTailRecallBlock(actorId: string, text: string, entity = "user"): string | undefined {
    const hits = this.matchTailFactsInText(actorId, text, entity);
    if (hits.length === 0) return undefined;
    return hits.map((f) => `- ${f.field}：${f.value}`).join("\n");
  }

  getHistoryFor(actorId: string, factId: string, limit = 2, _entity = "user"): StructuredFact[] {
    const target = this.allFacts(actorId).find((f) => f.id === factId);
    if (!target) return [];
    return this.allFacts(actorId)
      .filter((f) => f.predicate === target.predicate && f.id !== target.id && f.status === "superseded")
      .slice(0, limit)
      .map((f) => memoryToLegacy(this.primary, f));
  }

  getRevision(actorId: string): string {
    const all = this.allFacts(actorId);
    const latest = all.reduce((max, f) => (f.updatedAt > max ? f.updatedAt : max), "");
    const episodes = this.primary.listEpisodes(actorId, { includeExpired: true });
    const epLatest = episodes.reduce((max, e) => (e.updatedAt > max ? e.updatedAt : max), "");
    return `${all.length}:${episodes.length}:${latest}:${epLatest}`;
  }

  updateFactMetadata(
    actorId: string,
    factId: string,
    patch: Record<string, unknown>,
  ): StructuredFact | null {
    const target = this.allFacts(actorId).find((f) => f.id === factId);
    if (!target) return null;
    const meta = { ...((target.metadata ?? {}) as AnyRecord), ...patch };
    if (patch.pinned !== undefined) {
      this.primary.pinFact(actorId, factId, patch.pinned === true);
    }
    if (patch.suppressed !== undefined) {
      this.primary.setUsagePolicy(actorId, factId, patch.suppressed === true ? "only_when_asked" : "background");
    }
    this.primary.store.updateFact(actorId, factId, {
      metadata_json: JSON.stringify(meta),
      updated_at: new Date().toISOString(),
    });
    const updated = this.primary.listFacts(actorId, { status: "all", limit: 5000 }).find((f) => f.id === factId);
    return updated ? memoryToLegacy(this.primary, updated) : null;
  }

  clearFact(actorId: string, field: string): number | null {
    const f = normalizeField(field);
    if (!f) return null;
    return this.primary.forget(actorId, { predicate: f, reason: "legacy_fact_clear" }).forgottenFacts;
  }

  clearMatching(actorId: string, keyword: string): number {
    const kw = String(keyword ?? "").trim().toLowerCase();
    if (!kw) return 0;
    let count = 0;
    for (const f of this.activeFactsRaw(actorId)) {
      if (!`${f.predicate} ${f.value}`.toLowerCase().includes(kw)) continue;
      count += this.primary.forget(actorId, { factId: f.id, reason: "legacy_clear_matching" }).forgottenFacts;
    }
    return count;
  }

  deleteFactsByEntity(actorId: string, entity: string): number {
    let count = 0;
    for (const f of this.activeFactsRaw(actorId)) {
      if (f.entity !== entity) continue;
      count += this.primary.forget(actorId, { factId: f.id, reason: "entity_forget" }).forgottenFacts;
    }
    return count;
  }

  factsForSources(actorId: string, sourceRefs: string[]): StructuredFact[] {
    const refs = new Set(sourceRefs);
    return this.activeFactsRaw(actorId)
      .filter((f) => f.sourceRef && refs.has(f.sourceRef))
      .map((f) => memoryToLegacy(this.primary, f));
  }

  forgetSources(actorId: string, sourceRefs: string[]): number {
    let count = 0;
    for (const ref of sourceRefs) {
      try {
        count += this.primary.forgetBySourceRef(actorId, ref, { reason: "source_forget" }).forgottenFacts;
      } catch {
        /* empty ref */
      }
    }
    return count;
  }

  confirmPlan(
    actorId: string,
    field: string,
    opts: { became: "current" | "past"; evidenceRef: string; at?: string; confidence?: number },
  ): ApplyFactResult | null {
    const f = normalizeField(field);
    const plan = this.getPlannedFacts(actorId).filter((p) => p.field === f);
    const target = plan[plan.length - 1];
    if (!target || !opts.evidenceRef?.trim()) return null;
    const outcome = getMemoryWriteGateway(this.primary).writeFact(actorId, {
      entity: "user",
      predicate: target.field,
      value: target.value,
      temporal: opts.became,
      confidence: opts.confidence ?? 0.95,
      sourceRef: opts.evidenceRef.trim(),
      observedAt: opts.at ?? undefined,
      manual: true,
      metadata: {
        ...((target.metadata ?? {}) as AnyRecord),
        planState: "confirmed",
        confirmedFromPlanId: target.id,
      },
    });
    if (outcome.ok) {
      this.primary.store.updateFact(actorId, target.id, {
        status: "superseded",
        superseded_by: outcome.fact.id,
        superseded_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
    }
    if (!outcome.ok) return null;
    const legacy = memoryToLegacy(this.primary, outcome.fact);
    return { changed: true, fact: legacy, previous: [target] };
  }

  sweepUpcomingPlans(actorId: string, at: string | Date): number {
    const iso = typeof at === "string" ? at : at.toISOString();
    const today = iso.slice(0, 10);
    let changed = 0;
    for (const f of this.getPlannedFacts(actorId)) {
      if (!f.validFrom || f.validFrom >= today) continue;
      const raw = this.allFacts(actorId).find((x) => x.id === f.id);
      const meta = { ...((raw?.metadata ?? {}) as AnyRecord), planState: "lapsed" };
      this.primary.store.updateFact(actorId, f.id, {
        metadata_json: JSON.stringify(meta),
        updated_at: new Date().toISOString(),
      });
      changed += 1;
    }
    return changed;
  }

  isProjectionCurrent(_fact: StructuredFact): boolean { return true; }
  setFactObserver(observer: (fact: StructuredFact | null) => void): void {
    this.factObserver = observer;
  }
  purgeActor(_actorId: string): number { return 0; /* 由 primary.purgeActor 统一清空 */ }
  close(): void { /* 门面不持有连接 */ }
  stats(actorId?: string): { total: number; active: number; superseded: number } {
    const facts = actorId ? this.allFacts(actorId) : [];
    return {
      total: facts.length,
      active: facts.filter((f) => f.status === "active").length,
      superseded: facts.filter((f) => f.status === "superseded").length,
    };
  }

  readonly projections = {
    pauseActor: (_actorId: string) => {},
    resumeActor: (_actorId: string) => {},
    drain: async (_handler: (entry: { id: string; payload: { fact: StructuredFact } }) => Promise<void> | void) => {},
  };
}

function understandingToNote(fact: MemoryFact): UnderstandingNote {
  const meta = (fact.metadata ?? {}) as AnyRecord;
  const kind = String(meta.understandingKind ?? meta.kind ?? "other") as UnderstandingKind;
  return {
    metadata: claimOf(fact) as UnderstandingNote["metadata"],
    id: fact.id,
    actorId: fact.actorId,
    topic: typeof meta.topic === "string" ? meta.topic : fact.predicate.replace(/^理解[·:：]/, ""),
    note: fact.value,
    kind,
    sourceRef: fact.sourceRef ?? null,
    confidence: fact.confidence ?? null,
    createdAt: fact.createdAt,
    lastConfirmedAt: fact.updatedAt ?? fact.createdAt,
  };
}

/** UserUnderstandingStore 兼容门面：理解档案 = 主库 category=understanding 的 L1 事实。 */
export class PrimaryUnderstandingFacade {
  constructor(private readonly primary: MemoryPrimaryService) {}

  private facts(actorId: string, status: "active" | "all" = "active"): MemoryFact[] {
    return this.primary.listFacts(actorId, { status, limit: 5000 }).filter(isUnderstanding);
  }

  applyUnderstanding(input: ApplyUnderstandingInput): ApplyUnderstandingResult | null {
    const topic = String(input.topic ?? "").trim();
    const note = String(input.note ?? "").trim();
    if (!topic || !note) return null;
    // 理解板块写入准入（2026-12-31）：自动通道只收高置信、可长期复用的
    // literal/preference/correction；玩笑/粉丝/比喻/临时情绪不落理解档案。
    const admission = admitUnderstandingWrite({
      kind: input.kind,
      confidence: typeof input.confidence === "number" ? input.confidence : null,
      sourceRef: input.sourceRef ?? null,
    });
    if (!admission.admit) return null;
    const quote = quoteOf(input.metadata);
    const existing = this.facts(input.actorId).filter((f) => understandingToNote(f).topic === topic);
    const same = existing.find((f) => f.value.trim() === note);
    if (same) {
      this.primary.store.updateFact(input.actorId, same.id, {
        observed_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        confidence: Math.max(same.confidence ?? 0, input.confidence ?? 0.85),
      });
      return { changed: false, note: understandingToNote(same), previous: [] };
    }
    const sourceRef = input.sourceRef ?? "understanding_facade";
    const manual = /user-edit|manual/i.test(sourceRef);
    if (!quote && !manual) return null;
    let evidence: { quote: string; eventId: string; sourceRole: string } | undefined;
    if (quote) {
      const eventKey = [input.actorId, sourceRef, quote].join("\u0001");
      const eventId = `evt:${createHash("sha1").update(eventKey).digest("hex").slice(0, 32)}`;
      const event = this.primary.recordEvent(input.actorId, {
        eventId,
        speakerRole: "user",
        messageKind: "legacy_import",
        channel: sourceRef,
        text: quote,
      });
      evidence = { quote, eventId: event.id, sourceRole: "user" };
    }
    const outcome = getMemoryWriteGateway(this.primary).writeFact(input.actorId, {
      entity: "user",
      predicate: `理解·${topic}`,
      value: note,
      polarity: "positive",
      valueArity: "single",
      temporal: "current",
      confidence: input.confidence ?? 0.85,
      epistemic: "inferred",
      sourceRef,
      manual,
      ...(evidence ? { evidence } : {}),
      metadata: {
        ...((input.metadata ?? {}) as unknown as AnyRecord),
        claimMetadata: input.metadata ?? null,
        kind: "understanding",
        understandingKind: input.kind ?? "other",
        topic,
      },
    });
    if (!outcome.ok) return null;
    return {
      changed: true,
      note: understandingToNote(outcome.fact),
      previous: outcome.superseded.map(understandingToNote),
    };
  }

  getActiveUnderstandings(actorId: string, limit = 200): UnderstandingNote[] {
    return this.facts(actorId)
      .slice(0, limit)
      .map(understandingToNote);
  }

  getRevision(actorId: string): string {
    const all = this.facts(actorId, "all");
    return `${all.length}:${all.reduce((m, f) => (f.updatedAt > m ? f.updatedAt : m), "")}`;
  }

  matchTopicsInText(actorId: string, text: string): UnderstandingNote[] {
    const q = String(text ?? "");
    return this.getActiveUnderstandings(actorId).filter((n) =>
      (n.topic.length >= 1 && q.includes(n.topic)) || (n.note.length >= 2 && q.includes(n.note)));
  }

  getHistoryFor(actorId: string, noteId: string, limit = 2): UnderstandingNote[] {
    const all = this.facts(actorId, "all");
    const target = all.find((f) => f.id === noteId);
    if (!target) return [];
    return all.filter((f) => f.predicate === target.predicate && f.id !== noteId && f.status !== "active").slice(0, limit).map(understandingToNote);
  }

  getChangeLog(actorId: string, opts?: { limit?: number }): Array<{
    id: string; topic: string; note: string; successorNote: string | null;
    supersededAt: string; supersededBy: string;
  }> {
    const all = this.facts(actorId, "all");
    const byId = new Map(all.map((f) => [f.id, f]));
    return all
      .filter((f) => f.status === "superseded" || f.status === "forgotten")
      .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
      .slice(0, opts?.limit ?? 20)
      .map((f) => {
        const n = understandingToNote(f);
        const succ = f.supersededBy ? byId.get(f.supersededBy) : null;
        return {
          id: f.id,
          topic: n.topic,
          note: n.note,
          successorNote: succ ? succ.value : null,
          supersededAt: f.updatedAt ?? f.createdAt,
          supersededBy: f.status === "forgotten" ? "forget" : (f.supersededBy ?? ""),
        };
      });
  }

  forgetById(actorId: string, id: string): boolean {
    return this.primary.forget(actorId, { factId: id, reason: "understanding_forget" }).forgottenFacts > 0;
  }

  clearMatching(actorId: string, keyword: string): number {
    const kw = String(keyword ?? "").trim().toLowerCase();
    if (!kw) return 0;
    let count = 0;
    for (const f of this.facts(actorId)) {
      if (!`${f.predicate} ${f.value}`.toLowerCase().includes(kw)) continue;
      count += this.primary.forget(actorId, { factId: f.id, reason: "understanding_clear" }).forgottenFacts;
    }
    return count;
  }

  forgetSources(actorId: string, sourceRefs: string[]): number {
    const refs = new Set(sourceRefs);
    let count = 0;
    for (const f of this.facts(actorId)) {
      if (!f.sourceRef || !refs.has(f.sourceRef)) continue;
      count += this.primary.forget(actorId, { factId: f.id, reason: "understanding_source_forget" }).forgottenFacts;
    }
    return count;
  }

  purgeActor(_actorId: string): number { return 0; /* 由 primary.purgeActor 统一清空 */ }

  stats(): { active: number; superseded: number; total: number } {
    let active = 0;
    let superseded = 0;
    for (const actorId of this.primary.store.listActorIds()) {
      const all = this.facts(actorId, "all");
      active += all.filter((f) => f.status === "active").length;
      superseded += all.filter((f) => f.status === "superseded").length;
    }
    return { active, superseded, total: active + superseded };
  }
}

export function createPrimaryFactFacade(primary: MemoryPrimaryService): PrimaryFactFacade {
  return new PrimaryFactFacade(primary);
}

export function createPrimaryUnderstandingFacade(primary: MemoryPrimaryService): PrimaryUnderstandingFacade {
  return new PrimaryUnderstandingFacade(primary);
}

/**
 * 生活模型只读视图：实体/关系直接投影自 memory-primary 的 L3 表（不再有独立 life_model 库）。
 * 返回形状兼容旧 /api/memory/life 与 profile-overview 的展示字段。
 */
export function listPrimaryLifeGraph(primary: MemoryPrimaryService, actorId: string): {
  entities: Array<{
    id: string; kind: string; name: string; canonicalName: string; aliases: string[];
    sensitivity: string; lastSeenAt: string | null; confidence: number;
  }>;
  relations: Array<{
    id: string; kind: string; subKind: string; from: string; to: string;
    intimacy: number | null; sentiment: string | null; status: string;
    sensitivity: string; updatedAt: string;
  }>;
} {
  const rawEntities = primary.store.listEntities(actorId);
  const aliases = primary.store.listEntityAliases(actorId);
  const aliasByKey = new Map<string, string[]>();
  for (const row of aliases) {
    const list = aliasByKey.get(row.entityKey) ?? [];
    if (!list.includes(row.alias)) list.push(row.alias);
    aliasByKey.set(row.entityKey, list);
  }
  const nameByKey = new Map(rawEntities.map((e) => [e.entityKey, e.name]));
  const entities = rawEntities
    .filter((e) => e.kind !== "self" && e.entityKey !== "self")
    .map((e) => ({
      id: `ent:${actorId}:${e.entityKey}`,
      kind: e.kind,
      name: e.name,
      canonicalName: e.name,
      aliases: aliasByKey.get(e.entityKey) ?? [],
      sensitivity: "normal",
      lastSeenAt: null,
      confidence: 1,
    }));
  const relations = primary.store.listActiveRelations(actorId)
    .filter((r) => r.predicate !== "self_agent")
    .map((r) => ({
      id: r.id,
      kind: r.predicate,
      subKind: r.predicate,
      from: nameByKey.get(r.fromEntity) ?? r.fromEntity,
      to: nameByKey.get(r.toEntity) ?? r.toEntity,
      intimacy: null,
      sentiment: null,
      status: r.status,
      sensitivity: "normal",
      updatedAt: r.updatedAt ?? "",
    }));
  return { entities, relations };
}