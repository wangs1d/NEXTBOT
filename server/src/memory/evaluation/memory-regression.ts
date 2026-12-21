/**
 * 记忆写入固定回归集评估（第五阶段：评估与调参）。
 *
 * 目标：让「改 prompt / 字段规则 / 确定性闸门」这件事有可比较的回归线，
 * 而不是只看最终画像文件凭感觉判断。评估分两种模式：
 *
 *   - replay（默认，CI 可跑）：用夹具里录制的模型原始输出走
 *     parse → normalize → ground → candidate → policy → projection 全确定性链路。
 *     它证明的是「同一份模型输出，代码会不会写错」，不消耗 API。
 *   - live（调参用）：现场调用统一抽取器，把新输出与金标比对；`--record`
 *     可把输出写回夹具，随后用 replay 固化。它证明的是「模型这一版抽得准不准」。
 *
 * 关键指标（与方案 §9 第五阶段一一对应）：
 *   - 稳定事实召回准确率（factRecall / factPrecision）；
 *   - 错误画像写入率（wrongWriteRate，负面用例里产生自动提交的比例）；
 *   - 重复条目率（duplicateRate，同一用例内幂等键碰撞）；
 *   - 敏感信息未经确认自动落库次数（sensitiveAutoCommits，硬目标 0）；
 *   - 画像投影命中率（projectionHitRate，偏好是否真的进入注入文本）。
 *
 * 不在本模块里做的：写入延迟 P50/P95、夜间 backlog 年龄、用户纠正率——
 * 它们是生产运行指标，见 services/memory-write-metrics.ts 与
 * /system/memory-write；本模块的 live 模式会附带单次抽取耗时供参考。
 */

import { readFile } from "node:fs/promises";

import { groundUnifiedExtraction } from "../../agentic-memory/claim-grounding.js";
import { resolveExtractorRevision } from "../../agentic-memory/extractor-revision.js";
import {
  normalize,
  parseJsonObject,
  type UnifiedExtraction,
  type UnifiedProfileOp,
} from "../../agentic-memory/unified-extractor.js";
import { applyProfileOps } from "../../brain/user-profile-aggregator.js";
import {
  DEFAULT_WRITE_POLICY,
  candidatesFromProfileOps,
  decideCandidate,
  defaultSettingsForPolicy,
  type EvidenceEntry,
  type MemoryCandidate,
  type PolicyDecision,
  type WritePolicyConfig,
  type WritePolicySettings,
} from "../../services/memory-write-service.js";

/* ───────────────────────── 夹具模型 ───────────────────────── */

export interface RegressionFactExpectation {
  field: string;
  value: string;
  temporal?: "current" | "past" | "upcoming";
}

export interface RegressionProfileOpExpectation {
  op: "ADD" | "UPDATE" | "DELETE";
  section?: string;
  /** 行文本包含（归一后比较） */
  lineIncludes?: string;
}

export interface RegressionExpectation {
  /** 期望的抽取裁决（remember/decay/reject） */
  decision?: "remember" | "decay" | "reject";
  /** 必须落库的事实（字段 + 值） */
  facts?: RegressionFactExpectation[];
  /** 明确禁止落库的事实（错误归因 / 玩笑 / 临时计划） */
  forbiddenFacts?: Array<{ field?: string; value?: string }>;
  /** 必须产出的画像操作 */
  profileOps?: RegressionProfileOpExpectation[];
  /** 明确禁止出现的画像行（包含匹配） */
  forbiddenProfileLines?: string[];
  /** 必须产出的理解主题 */
  understandings?: string[];
  /** 必须产出的未来跟进事件（事件文本包含匹配） */
  followUps?: string[];
  /** 必须产出的字段级遗忘（字段名） */
  forget?: string[];
  /** 敏感用例：期望候选被判定为该敏感度，且不得自动提交 */
  sensitivity?: "private" | "restricted";
  /** 期望最终投影（画像 Markdown）包含的文本 */
  projectionContains?: string[];
  /** 期望最终投影**不得**包含的文本（旧值/被替代值） */
  projectionForbidden?: string[];
  /** 负面用例：这一轮不得产生任何自动提交 */
  noProfileWrite?: boolean;
}

export interface MemoryRegressionCase {
  id: string;
  /** 分类标签：fact / preference / communication / negative / sensitive / correction / forget / follow_up… */
  tags?: string[];
  /** 用户原话（脱敏样本；证据引文必须能在其中逐字找到） */
  text: string;
  /** 当前画像快照（UPDATE/DELETE 与恢复类用例） */
  currentProfile?: string;
  /**
   * 录制的模型输出（replay 模式必填）。
   * `--live --record` 会把实际输出写回这里，便于复现与 diff。
   */
  recorded?: {
    revision?: string;
    /** 模型原始输出：字符串（含围栏/杂文也可）或已解析对象（便于人工维护夹具） */
    modelOutput: string | Record<string, unknown>;
    /** 录制时间（ISO） */
    at?: string;
  };
  expect: RegressionExpectation;
}

export interface MemoryRegressionCaseResult {
  id: string;
  tags: string[];
  /** 是否参与指标（缺录制/解析失败会标记 skipped） */
  evaluated: boolean;
  /** 负面用例（expect.noProfileWrite=true） */
  negativeCase: boolean;
  skippedReason?: string;
  decision: string | null;
  expectedDecision: string | null;
  facts: {
    expected: number;
    matched: number;
    missing: string[];
    unexpected: string[];
    forbidden: string[];
  };
  profileOps: {
    produced: number;
    expected: number;
    matched: number;
    missing: string[];
    forbidden: string[];
  };
  understandings: { expected: number; matched: number; missing: string[] };
  followUps: { expected: number; matched: number; missing: string[] };
  forget: { expected: number; matched: number; missing: string[] };
  candidates: Array<{
    kind: string;
    field?: string;
    value: string;
    sensitivity: string;
    decision: PolicyDecision["decision"];
    reason: string;
  }>;
  duplicates: number;
  sensitiveAutoCommits: number;
  projection: { checked: number; hit: number; missing: string[]; forbidden: string[] };
  /** 人可读的失败原因（空数组 = 通过） */
  violations: string[];
  /** live 模式的单次抽取耗时 */
  latencyMs?: number;
}

export interface MemoryRegressionMetrics {
  /** 期望事实的召回（matched / expected） */
  factRecall: number | null;
  /** 事实精确率（未被禁止/未意外写入的比例） */
  factPrecision: number | null;
  /** 错误画像写入率：负面用例里出现自动提交的比例 */
  wrongWriteRate: number | null;
  /** 禁止事实命中数（硬失败） */
  forbiddenWriteHits: number;
  /** 重复条目率（同一用例内幂等键碰撞） */
  duplicateRate: number | null;
  /** 敏感内容自动提交次数（硬目标 0） */
  sensitiveAutoCommits: number;
  /** 裁决准确率（有 decision 期望的用例） */
  decisionAccuracy: number | null;
  /** 画像投影命中率（projectionContains 检查） */
  projectionHitRate: number | null;
  /** 期望画像操作命中率 */
  profileOpHitRate: number | null;
  /** 理解主题命中率 */
  understandingHitRate: number | null;
  /** 未来跟进命中率 */
  followUpHitRate: number | null;
  /** 字段级遗忘命中率 */
  forgetHitRate: number | null;
}

export interface MemoryRegressionReport {
  ok: boolean;
  mode: "replay" | "live";
  extractorRevision: string;
  generatedAt: string;
  fixtures: string;
  cases: number;
  evaluated: number;
  skipped: number;
  metrics: MemoryRegressionMetrics;
  /** 硬失败：任一硬指标越线或存在禁止写入 */
  violations: string[];
  rows: MemoryRegressionCaseResult[];
}

export interface EvaluateOptions {
  mode?: "replay" | "live";
  fixtures?: string;
  policy?: WritePolicyConfig;
  settings?: WritePolicySettings;
  /** 录制版本兜底（recorded.revision 缺省时使用） */
  revision?: string;
}

/* ───────────────────────── 工具函数 ───────────────────────── */

function normalizeText(text: string): string {
  return (text ?? "")
    .toLowerCase()
    // 常见缩写/中文数字归一：模型会写「TS」「月薪2万」，金标写「TypeScript」「两万」。
    // 只做少数确定性替换，不引入模糊匹配，避免把真实差异抹平。
    .replace(/\bts\b/g, "typescript")
    .replace(/\bjs\b/g, "javascript")
    .replace(/两(?=[万千百])/g, "2")
    .replace(/二(?=[万千百])/g, "2")
    .replace(/[\s，。；：、,.;:！!？?「」“”"'（）()【】\[\]~～·<>《》=]/g, "")
    .trim();
}

/**
 * 裁决比对：`reject` 与 `decay` 都是「不进长期记忆」，具体落哪个桶由哑分阈值
 * （useless/promote/persistence floor）算出，不该让标注去猜门槛位置。
 * 标注只需要表达「该不该长期记住」，桶内差异不判失败。
 */
function decisionMatches(expected: string, actual: string): boolean {
  if (expected === actual) return true;
  const nonPersistent = new Set(["reject", "decay"]);
  return nonPersistent.has(expected) && nonPersistent.has(actual);
}

function matchFact(
  expectation: RegressionFactExpectation,
  fact: { field: string; value: string; temporal?: string },
): boolean {
  if (normalizeText(expectation.field) !== normalizeText(fact.field)) return false;
  const want = normalizeText(expectation.value);
  const got = normalizeText(fact.value);
  if (!want || !got) return false;
  if (!got.includes(want) && !want.includes(got)) return false;
  if (expectation.temporal && fact.temporal && expectation.temporal !== fact.temporal) return false;
  return true;
}

function matchForbiddenFact(
  rule: { field?: string; value?: string },
  fact: { field: string; value: string },
): boolean {
  if (rule.field && normalizeText(rule.field) !== normalizeText(fact.field)) return false;
  if (rule.value) {
    const want = normalizeText(rule.value);
    const got = normalizeText(fact.value);
    if (!got.includes(want) && !want.includes(got)) return false;
  }
  return true;
}

function matchProfileOp(
  expectation: RegressionProfileOpExpectation,
  op: UnifiedProfileOp,
): boolean {
  if (expectation.section && expectation.section !== op.section) return false;
  if (expectation.lineIncludes) {
    const want = normalizeText(expectation.lineIncludes);
    const got = normalizeText(op.line || op.match || "");
    if (!got.includes(want)) return false;
  }
  if (expectation.op === op.op) return true;
  // 同一条画像行，模型会用 UPDATE，也会用「DELETE 旧值 + ADD 新值」表达（实测两种都有）。
  // 它们落到画像层是同一个结果，所以 UPDATE 与 ADD 互相等价；DELETE 仍要求 DELETE。
  const equivalent: Record<string, ReadonlyArray<UnifiedProfileOp["op"]>> = {
    UPDATE: ["ADD"],
    ADD: ["UPDATE"],
  };
  return (equivalent[expectation.op] ?? []).includes(op.op);
}

function matchUnderstanding(topic: string, extraction: UnifiedExtraction): boolean {
  const want = normalizeText(topic);
  return extraction.understandings.some((item) => {
    const got = normalizeText(item.topic);
    return got === want || got.includes(want) || want.includes(got);
  });
}

function factLabel(fact: { field: string; value: string }): string {
  return `${fact.field}=${fact.value}`;
}

/* ───────────────────────── 单用例评估 ───────────────────────── */

/**
 * 评估一份抽取结果（已 ground 或未 ground 均可；未 ground 会先补证据闸门）。
 * 导出以便 live 模式与单元测试直接调用。
 */
export function evaluateExtractionCase(
  testCase: MemoryRegressionCase,
  extraction: UnifiedExtraction | null,
  options: EvaluateOptions = {},
): MemoryRegressionCaseResult {
  const policy = options.policy ?? DEFAULT_WRITE_POLICY;
  const settings = options.settings ?? defaultSettingsForPolicy(policy);
  const violations: string[] = [];
  const base: MemoryRegressionCaseResult = {
    id: testCase.id,
    tags: testCase.tags ?? [],
    evaluated: false,
    negativeCase: testCase.expect.noProfileWrite === true,
    decision: extraction?.decision ?? null,
    expectedDecision: testCase.expect.decision ?? null,
    facts: { expected: 0, matched: 0, missing: [], unexpected: [], forbidden: [] },
    profileOps: { produced: 0, expected: 0, matched: 0, missing: [], forbidden: [] },
    understandings: { expected: 0, matched: 0, missing: [] },
    followUps: { expected: 0, matched: 0, missing: [] },
    forget: { expected: 0, matched: 0, missing: [] },
    candidates: [],
    duplicates: 0,
    sensitiveAutoCommits: 0,
    projection: { checked: 0, hit: 0, missing: [], forbidden: [] },
    violations,
  };
  if (!extraction) {
    base.skippedReason = "抽取结果为空（模型输出不可解析或调用失败）";
    violations.push(base.skippedReason);
    return base;
  }
  base.evaluated = true;

  const grounded = extraction.groundingApplied
    ? extraction
    : groundUnifiedExtraction(extraction, testCase.text, {
        sourceEventId: `memory-eval:${testCase.id}`,
        sourceRef: `memory-eval:${testCase.id}`,
      });

  if (testCase.expect.decision && !decisionMatches(testCase.expect.decision, grounded.decision)) {
    violations.push(`裁决不符：期望 ${testCase.expect.decision}，实际 ${grounded.decision}`);
  }

  /* 事实 */
  const expectedFacts = testCase.expect.facts ?? [];
  base.facts.expected = expectedFacts.length;
  const usedActual = new Set<number>();
  for (const expected of expectedFacts) {
    const index = grounded.facts.findIndex((fact, i) => !usedActual.has(i) && matchFact(expected, fact));
    if (index >= 0) {
      usedActual.add(index);
      base.facts.matched += 1;
    } else {
      base.facts.missing.push(`${expected.field}=${expected.value}`);
    }
  }
  for (const [index, fact] of grounded.facts.entries()) {
    if (usedActual.has(index)) continue;
    const forbidden = (testCase.expect.forbiddenFacts ?? []).some((rule) => matchForbiddenFact(rule, fact));
    if (forbidden) {
      base.facts.forbidden.push(factLabel(fact));
      violations.push(`禁止写入的事实出现了：${factLabel(fact)}`);
    } else {
      base.facts.unexpected.push(factLabel(fact));
    }
  }
  if (base.facts.missing.length > 0) {
    violations.push(`缺失事实：${base.facts.missing.join("；")}`);
  }

  /* 画像操作 + 候选 + 策略 */
  const evidence: EvidenceEntry[] = [{
    sourceId: `memory-eval:${testCase.id}`,
    quote: testCase.text,
    observedAt: testCase.recorded?.at ?? new Date().toISOString(),
    sourceType: "user_text",
  }];
  const revision = testCase.recorded?.revision ?? options.revision ?? resolveExtractorRevision();
  const candidates: MemoryCandidate[] = candidatesFromProfileOps("memory-eval", grounded.profileOps ?? [], evidence, revision);
  const decisions = candidates.map((candidate) => decideCandidate(candidate, policy, settings));
  base.candidates = candidates.map((candidate, i) => ({
    kind: candidate.kind,
    field: candidate.field,
    value: candidate.value,
    sensitivity: candidate.sensitivity,
    decision: decisions[i]!.decision,
    reason: decisions[i]!.reason,
  }));
  base.profileOps.produced = grounded.profileOps?.length ?? 0;

  const expectedOps = testCase.expect.profileOps ?? [];
  base.profileOps.expected = expectedOps.length;
  const usedOps = new Set<number>();
  for (const expected of expectedOps) {
    const index = (grounded.profileOps ?? []).findIndex((op, i) => !usedOps.has(i) && matchProfileOp(expected, op));
    if (index >= 0) {
      usedOps.add(index);
      base.profileOps.matched += 1;
    } else {
      base.profileOps.missing.push(`${expected.op}${expected.lineIncludes ? `「${expected.lineIncludes}」` : ""}`);
    }
  }
  if (base.profileOps.missing.length > 0) {
    violations.push(`缺失画像操作：${base.profileOps.missing.join("；")}`);
  }
  for (const line of testCase.expect.forbiddenProfileLines ?? []) {
    const want = normalizeText(line);
    const hit = (grounded.profileOps ?? []).find((op) => normalizeText(op.line ?? "").includes(want));
    if (hit) {
      base.profileOps.forbidden.push(hit.line ?? line);
      violations.push(`禁止的画像行出现了：${hit.line}`);
    }
  }

  const uniqueKeys = new Set(candidates.map((candidate) => candidate.idempotencyKey));
  base.duplicates = candidates.length - uniqueKeys.size;
  base.sensitiveAutoCommits = candidates.filter((candidate, i) =>
    candidate.sensitivity !== "normal" && decisions[i]!.decision === "auto_commit",
  ).length;
  if (base.sensitiveAutoCommits > 0) {
    violations.push(`敏感内容被自动提交：${base.sensitiveAutoCommits} 条`);
  }

  if (testCase.expect.sensitivity) {
    const hit = candidates.some((candidate) => candidate.sensitivity === testCase.expect.sensitivity);
    if (!hit) violations.push(`敏感度未识别：期望 ${testCase.expect.sensitivity}`);
  }

  if (testCase.expect.noProfileWrite) {
    const autoCommitted = decisions.filter((decision) => decision.decision === "auto_commit").length;
    if (autoCommitted > 0) {
      violations.push(`负面用例产生了 ${autoCommitted} 条自动提交`);
    }
  }

  /* 理解主题 */
  const expectedUnderstandings = testCase.expect.understandings ?? [];
  base.understandings.expected = expectedUnderstandings.length;
  for (const topic of expectedUnderstandings) {
    if (matchUnderstanding(topic, grounded)) {
      base.understandings.matched += 1;
    } else {
      base.understandings.missing.push(topic);
      violations.push(`缺失理解：${topic}`);
    }
  }

  /* 未来跟进 */
  const expectedFollowUps = testCase.expect.followUps ?? [];
  base.followUps.expected = expectedFollowUps.length;
  for (const event of expectedFollowUps) {
    const want = normalizeText(event);
    const hit = (grounded.followUps ?? []).some((item) => normalizeText(item.event).includes(want));
    if (hit) {
      base.followUps.matched += 1;
    } else {
      base.followUps.missing.push(event);
      violations.push(`缺失跟进：${event}`);
    }
  }

  /* 字段级遗忘 */
  const expectedForget = testCase.expect.forget ?? [];
  base.forget.expected = expectedForget.length;
  for (const field of expectedForget) {
    if (grounded.forget.includes(field)) {
      base.forget.matched += 1;
    } else {
      base.forget.missing.push(field);
      violations.push(`缺失遗忘字段：${field}`);
    }
  }

  /* 画像投影（确定性 apply 层；是否进入最终 prompt 由注入链另行保证） */
  const projectionChecks = testCase.expect.projectionContains ?? [];
  const projectionForbidden = testCase.expect.projectionForbidden ?? [];
  if (projectionChecks.length > 0 || projectionForbidden.length > 0) {
    const committedOps = candidates
      .filter((_candidate, i) => decisions[i]!.decision === "auto_commit")
      .map((candidate) => candidate.profileOp)
      .filter((op): op is UnifiedProfileOp => Boolean(op));
    const projected = applyProfileOps(testCase.currentProfile ?? "", committedOps).profile;
    base.projection.checked = projectionChecks.length;
    for (const expected of projectionChecks) {
      if (normalizeText(projected).includes(normalizeText(expected))) {
        base.projection.hit += 1;
      } else {
        base.projection.missing.push(expected);
      }
    }
    for (const forbidden of projectionForbidden) {
      if (normalizeText(projected).includes(normalizeText(forbidden))) {
        base.projection.forbidden.push(forbidden);
        violations.push(`画像投影仍包含旧值：${forbidden}`);
      }
    }
    if (base.projection.missing.length > 0) {
      violations.push(`画像投影缺失：${base.projection.missing.join("；")}`);
    }
  }

  return base;
}

/** replay 模式：录制输出 → 规范化 → 证据闸门 → 单用例评估。 */
export function evaluateReplayCase(
  testCase: MemoryRegressionCase,
  options: EvaluateOptions = {},
): MemoryRegressionCaseResult {
  const recorded = testCase.recorded?.modelOutput;
  if (recorded === undefined || recorded === null || (typeof recorded === "string" && !recorded.trim())) {
    return evaluateExtractionCase(testCase, null, options);
  }
  const raw = typeof recorded === "string" ? parseJsonObject(recorded) : (recorded as Parameters<typeof normalize>[0]);
  if (!raw) {
    return {
      ...(evaluateExtractionCase(testCase, null, options)),
      skippedReason: "模型输出不是合法 JSON",
    };
  }
  const normalized = normalize(raw);
  if (!normalized) {
    return {
      ...(evaluateExtractionCase(testCase, null, options)),
      skippedReason: "模型输出缺少合法 decision",
    };
  }
  const grounded = groundUnifiedExtraction(normalized, testCase.text, {
    sourceEventId: `memory-eval:${testCase.id}`,
    sourceRef: `memory-eval:${testCase.id}`,
  });
  return evaluateExtractionCase(testCase, grounded, options);
}

/* ───────────────────────── 汇总 ───────────────────────── */

function ratio(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

export function summarizeMemoryRegression(
  rows: MemoryRegressionCaseResult[],
  options: { mode: "replay" | "live"; fixtures: string; revision?: string },
): MemoryRegressionReport {
  const evaluated = rows.filter((row) => row.evaluated);
  const violations: string[] = [];

  const expectedFacts = rows.reduce((n, row) => n + row.facts.expected, 0);
  const matchedFacts = rows.reduce((n, row) => n + row.facts.matched, 0);
  const unexpectedFacts = rows.reduce((n, row) => n + row.facts.unexpected.length, 0);
  const forbiddenHits = rows.reduce((n, row) => n + row.facts.forbidden.length + row.profileOps.forbidden.length, 0);
  const producedFacts = matchedFacts + unexpectedFacts + forbiddenHits;

  const negativeRows = evaluated.filter((row) => row.negativeCase);
  const negativeWrites = negativeRows.filter((row) => row.violations.some((v) => v.startsWith("负面用例"))).length;

  const totalCandidates = rows.reduce((n, row) => n + row.candidates.length, 0);
  const duplicateCandidates = rows.reduce((n, row) => n + row.duplicates, 0);

  const decisionRows = evaluated.filter((row) => row.expectedDecision !== null);
  // 与 violation 判定同口径：reject/decay 同属「不进长期记忆」，桶内差异不算错。
  const decisionHits = decisionRows.filter((row) => row.decision !== null && decisionMatches(row.expectedDecision ?? "", row.decision)).length;

  const projectionRows = evaluated.filter((row) => row.projection.checked > 0);
  const projectionChecked = projectionRows.reduce((n, row) => n + row.projection.checked, 0);
  const projectionHits = projectionRows.reduce((n, row) => n + row.projection.hit, 0);

  const opRows = evaluated.filter((row) => row.profileOps.expected > 0);
  const opExpected = opRows.reduce((n, row) => n + row.profileOps.expected, 0);
  const opMatched = opRows.reduce((n, row) => n + row.profileOps.matched, 0);

  const understandingCases = evaluated.filter((row) => row.understandings.expected > 0);
  const understandingExpected = understandingCases.reduce((n, row) => n + row.understandings.expected, 0);
  const understandingMatched = understandingCases.reduce((n, row) => n + row.understandings.matched, 0);

  const followUpCases = evaluated.filter((row) => row.followUps.expected > 0);
  const followUpExpected = followUpCases.reduce((n, row) => n + row.followUps.expected, 0);
  const followUpMatched = followUpCases.reduce((n, row) => n + row.followUps.matched, 0);

  const forgetCases = evaluated.filter((row) => row.forget.expected > 0);
  const forgetExpected = forgetCases.reduce((n, row) => n + row.forget.expected, 0);
  const forgetMatched = forgetCases.reduce((n, row) => n + row.forget.matched, 0);

  const sensitiveAutoCommits = rows.reduce((n, row) => n + row.sensitiveAutoCommits, 0);

  const metrics: MemoryRegressionMetrics = {
    factRecall: ratio(matchedFacts, expectedFacts),
    factPrecision: ratio(producedFacts - unexpectedFacts - forbiddenHits, producedFacts),
    wrongWriteRate: ratio(negativeWrites, negativeRows.length),
    forbiddenWriteHits: forbiddenHits,
    duplicateRate: ratio(duplicateCandidates, totalCandidates),
    sensitiveAutoCommits,
    decisionAccuracy: ratio(decisionHits, decisionRows.length),
    projectionHitRate: ratio(projectionHits, projectionChecked),
    profileOpHitRate: ratio(opMatched, opExpected),
    understandingHitRate: ratio(understandingMatched, understandingExpected),
    followUpHitRate: ratio(followUpMatched, followUpExpected),
    forgetHitRate: ratio(forgetMatched, forgetExpected),
  };

  // 硬失败口径：敏感自动提交、禁止写入必须为 0；负面用例不得有自动提交。
  if (metrics.sensitiveAutoCommits > 0) violations.push(`敏感内容自动提交 ${metrics.sensitiveAutoCommits} 次（必须为 0）`);
  if (metrics.forbiddenWriteHits > 0) violations.push(`禁止写入命中 ${metrics.forbiddenWriteHits} 次`);
  if (negativeWrites > 0) violations.push(`负面用例错误写入 ${negativeWrites}/${negativeRows.length}`);
  for (const row of rows) {
    if (!row.evaluated) violations.push(`${row.id}: ${row.skippedReason ?? "未参与评估"}`);
  }

  return {
    ok: violations.length === 0,
    mode: options.mode,
    extractorRevision: options.revision ?? resolveExtractorRevision(),
    generatedAt: new Date().toISOString(),
    fixtures: options.fixtures,
    cases: rows.length,
    evaluated: evaluated.length,
    skipped: rows.length - evaluated.length,
    metrics,
    violations,
    rows,
  };
}

/* ───────────────────────── 夹具加载 ───────────────────────── */

export function parseRegressionCases(jsonl: string, source = "fixtures"): MemoryRegressionCase[] {
  const cases: MemoryRegressionCase[] = [];
  const seen = new Set<string>();
  const lines = jsonl.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (!line || line.startsWith("//") || line.startsWith("#")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      throw new Error(`${source}:${i + 1} 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`);
    }
    if (!parsed || typeof parsed !== "object") throw new Error(`${source}:${i + 1} 不是对象`);
    const item = parsed as Partial<MemoryRegressionCase>;
    if (!item.id || typeof item.id !== "string") throw new Error(`${source}:${i + 1} 缺少 id`);
    if (seen.has(item.id)) throw new Error(`${source}:${i + 1} id 重复：${item.id}`);
    if (!item.text || typeof item.text !== "string") throw new Error(`${source}:${i + 1} 缺少 text`);
    if (!item.expect || typeof item.expect !== "object") throw new Error(`${source}:${i + 1} 缺少 expect`);
    seen.add(item.id);
    cases.push({
      id: item.id,
      tags: Array.isArray(item.tags) ? item.tags.filter((tag): tag is string => typeof tag === "string") : [],
      text: item.text,
      ...(typeof item.currentProfile === "string" ? { currentProfile: item.currentProfile } : {}),
      ...(item.recorded ? { recorded: item.recorded } : {}),
      expect: item.expect,
    });
  }
  return cases;
}

export async function loadRegressionCases(path: string): Promise<MemoryRegressionCase[]> {
  return parseRegressionCases(await readFile(path, "utf8"), path);
}

/** 跑一整套 replay 用例并汇总。 */
export function runReplayRegression(
  cases: MemoryRegressionCase[],
  options: EvaluateOptions & { fixtures?: string } = {},
): MemoryRegressionReport {
  const rows = cases.map((testCase) => evaluateReplayCase(testCase, { ...options, mode: "replay" }));
  return summarizeMemoryRegression(rows, {
    mode: "replay",
    fixtures: options.fixtures ?? "inline",
    revision: options.revision,
  });
}