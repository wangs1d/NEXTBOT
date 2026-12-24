/**
 * 画像写入自动分流闸门（替代「等用户确认」的写入质量控制）。
 *
 * 不设待确认板块，但也不能「抽到什么都往长期画像写」。每条画像操作在落位前
 * 自动分到三类：
 *   - profile：稳定、明确、用户本人自述的信息 → 直接写入画像；
 *   - ephemeral：当下状态/临时安排/情绪 → 只留在对话与事件记忆，不进长期画像；
 *   - uncertain：含糊措辞、低置信、非自述/未接地 → 本次不写，后续提到再说。
 * DELETE 与用户手动编辑永远放行（用户主动操作优先级最高）。
 */
import type { ClaimMetadata } from "../agentic-memory/claim-metadata.js";

export type ProfileWriteDestination = "profile" | "ephemeral" | "uncertain";

export interface ProfileWriteGateInput {
  op: "ADD" | "UPDATE" | "DELETE";
  section: string;
  line?: string;
  match?: string;
  metadata?: ClaimMetadata;
  confidence?: number;
}

export interface ProfileWriteGateDecision {
  destination: ProfileWriteDestination;
  reason: string;
}

/** 用户手动编辑（Memory Center / Profile Manage）的 evidence 标记，永远绕过自动闸门。 */
export function isManualProfileOp(op: Pick<ProfileWriteGateInput, "metadata">): boolean {
  return Boolean(
    op.metadata?.evidence?.some((e) => /^(?:profile-manage|memory-center):user-edit$/.test(e.sourceRef ?? "")),
  );
}

/** 含糊/推测措辞：不是稳定事实，等更明确的表达再写。 */
const HEDGE_RE = /(?:^|[，,。；;！!？?\s])(?:可能|也许|大概|估计|似乎|好像|说不定|或许|应该是|不确定|记不清|记不太清|忘了|不太确定)/;

/** 当下状态/临时情况：只属于事件记忆，不进长期画像。 */
const TRANSIENT_STATE_RE =
  /(?:今天|今晚|今早|刚刚|刚才|此刻|现在|这会儿|最近|这几天|这两天|这周|本周|临时|待会|待会儿|马上|一会儿|等下|明早|明天).{0,16}(?:很?累|好?困|饿|烦|忙|焦虑|难受|生气|无聊|开心|难过|心情|状态|不舒服|感冒|发烧|头疼|加班|值班|在路上|在忙|在吃饭|在公司|在家|躺着|休息|摸鱼|划水)|^(?:正在|在)(?:加班|忙|吃饭|休息|躺着|路上|出差|旅游)/;

/** ADD/UPDATE 必须是「字段：值」硬契约，无字段前缀的整句不进画像。 */
const FIELD_LINE_RE = /^[^：:]{1,14}[：:]\s*\S/;

function stripFieldPrefix(line: string): string {
  return line.replace(/^[^：:]{1,14}[：:]\s*/, "").trim();
}

export function classifyProfileWriteOp(op: ProfileWriteGateInput): ProfileWriteGateDecision {
  if (op.op === "DELETE" || isManualProfileOp(op)) return { destination: "profile", reason: "manual_or_delete" };
  const line = (op.line ?? "").trim();
  const match = (op.match ?? "").trim();
  if (!line) return { destination: "uncertain", reason: "empty_line" };
  if (line.length > 100) return { destination: "uncertain", reason: "too_long_not_a_stable_fact" };
  if (!FIELD_LINE_RE.test(line)) return { destination: "uncertain", reason: "missing_field_prefix" };

  if (op.metadata) {
    if (op.metadata.verification !== "grounded") return { destination: "uncertain", reason: "not_grounded" };
    if (op.metadata.epistemicStatus !== "self_reported") return { destination: "uncertain", reason: "not_self_reported" };
  }
  if (typeof op.confidence === "number" && Number.isFinite(op.confidence) && op.confidence < 0.6) {
    return { destination: "uncertain", reason: "low_confidence" };
  }

  const value = stripFieldPrefix(line);
  const evidenceQuote = op.metadata?.evidence?.[0]?.quote ?? "";
  if (HEDGE_RE.test(value) || HEDGE_RE.test(evidenceQuote)) {
    return { destination: "uncertain", reason: "hedged_wording" };
  }
  if (TRANSIENT_STATE_RE.test(value) || TRANSIENT_STATE_RE.test(line) || TRANSIENT_STATE_RE.test(match)) {
    return { destination: "ephemeral", reason: "transient_state" };
  }
  // 临时行程：明确带「明天/今晚/待会」的计划不进长期画像（事件/跟进另有链路）。
  if (/(?:明天|今晚|待会|待会儿|一会儿|等下|临时)/.test(line)) {
    return { destination: "ephemeral", reason: "temporary_schedule" };
  }
  return { destination: "profile", reason: "stable_user_fact" };
}

export interface ProfileWriteGateResult<T extends ProfileWriteGateInput> {
  accepted: T[];
  ephemeral: Array<{ op: T; reason: string }>;
  uncertain: Array<{ op: T; reason: string }>;
}

/** 批量分流，保持原有顺序。 */
export function filterProfileWriteOps<T extends ProfileWriteGateInput>(ops: readonly T[]): ProfileWriteGateResult<T> {
  const accepted: T[] = [];
  const ephemeral: Array<{ op: T; reason: string }> = [];
  const uncertain: Array<{ op: T; reason: string }> = [];
  for (const op of ops) {
    const decision = classifyProfileWriteOp(op);
    if (decision.destination === "profile") accepted.push(op);
    else if (decision.destination === "ephemeral") ephemeral.push({ op, reason: decision.reason });
    else uncertain.push({ op, reason: decision.reason });
  }
  return { accepted, ephemeral, uncertain };
}