/**
 * 画像写入同一性层（Profile Write Identity，2026-12-02 根修）。
 *
 * 根因：写入决策此前是「自由文本追加」——ADD 只挡精确相同行，同一事实换一个
 * 措辞就是一行新内容（实盘事故：兴趣分区里同一个家的地址以 5 种写法并存）。
 * 逐条写正则拦漏永远追不上语言的自然变化，根修是把写入决策改成「对照库内
 * 已有事实做同一性判定」，与业界同构：
 *
 *   - mem0：ADD 决策前先检索相似既有记忆，由判定决定 ADD/UPDATE/NONE；
 *   - ChatGPT saved memories / Coze 记忆变量：字段单值化，新值 latest-wins；
 *   - Letta block：字段是 schema，落位由 schema 决定而不是模型自由发挥。
 *
 * 三层同一性（全部确定性执行，LLM 只提供原料）：
 *
 *   1. 字段路由（schema 化落位）：带「字段：值」的行，字段经注册表归一后
 *      决定唯一落位 section（居住地→居住与位置、称呼→基本信息……），模型
 *      声明的 section 与之冲突时以注册表为准——位置信息无论怎么声明都进不了
 *      兴趣分区，这是结构性保证而非词表拦截；
 *   2. 字段单行制：同一 section 内同一字段只允许一行，值不同 = 原位替换
 *      （latest-wins），值相同 = 幂等丢弃；
 *   3. 语义同一性：无标签行写入前与画像全部既有行做 embedding 余弦比对
 *      （本地 bge 端点，行向量按文本缓存），≥ 阈值视为同一条事实：
 *      同分区 → 原位替换（UPDATE），跨分区 → 丢弃（该事实已有记录）；
 *      只有库内不存在近似事实才允许新增。
 *
 * 嵌入端点不可用时退化为「归一文本精确去重」并打日志标注降级——宁可少拦
 * 也不误杀，精确重复仍由 compact 的归一去重兜底。
 */

import { canonicalFactField } from "../../agentic-memory/profile-field-registry.js";
import { embedViaLocalEndpoint } from "../../agentic-memory/local-embedding/local-embedding-endpoint.js";
import { cosineSimilarity } from "../../brain/profile-context-recall.js";
import type { ProfileOp, ProfileSectionKey } from "../../brain/user-profile-aggregator.js";
import { parseFieldLine } from "./profile-fact-authority.js";
import { isSameProfileEntity, parseProfileLineEntity } from "./profile-entity-identity.js";
import { recordIdentityDegradation, recordIdentityOutcome } from "./profile-metrics.js";

/** 档案字段 → 唯一落位 section（注册表口径，模型声明的 section 不作数） */
const FIELD_SECTION: Readonly<Record<string, ProfileSectionKey>> = {
  姓名: "basic",
  称呼: "basic",
  年龄: "basic",
  职业: "basic",
  技术栈: "basic",
  生日: "basic",
  公司: "basic",
  学历: "basic",
  居住地: "location",
};

/**
 * 语义同一性阈值（bge-small-zh 余弦：同一条事实的两种措辞经验值 ≥0.85）。
 *
 * 2026-12-02 可配：0.86 是经验值，不同嵌入模型的最优阈值不同。查找顺序：
 *   1. 调用方显式传入（per-actor 调参 / 回放实验）；
 *   2. PROFILE_IDENTITY_MIN_SIM_<actor 归一化>（按用户覆盖，治「有人偏好短句、
 *      有人爱长叙述」导致的阈值漂移）；
 *   3. PROFILE_IDENTITY_MIN_SIM（全局）；
 *   4. 0.86。
 * 非法值一律丢弃回退，不做「猜你想设多少」。
 */
function parseThreshold(raw: string | undefined | null): number | null {
  const n = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(n) && n > 0 && n < 1 ? n : null;
}

function actorEnvKey(actorId: string): string {
  return actorId.trim().toUpperCase().replace(/[^A-Z0-9]+/g, "_");
}

export function identityMinSim(actorId?: string, override?: number): number {
  if (typeof override === "number" && override > 0 && override < 1) return override;
  if (actorId?.trim()) {
    const perActor = parseThreshold(
      process.env[`PROFILE_IDENTITY_MIN_SIM_${actorEnvKey(actorId)}`],
    );
    if (perActor !== null) return perActor;
  }
  return parseThreshold(process.env.PROFILE_IDENTITY_MIN_SIM) ?? 0.86;
}

function sectionBoundsOf(lines: string[], section: ProfileSectionKey): Array<string> {
  const headings: Record<ProfileSectionKey, string> = {
    basic: "## 基本信息",
    location: "## 居住与位置",
    interest: "## 兴趣与习惯",
    communication: "## 沟通偏好",
    note: "## 备注",
  };
  const start = lines.findIndex((l) => l.trim() === headings[section]);
  if (start < 0) return [];
  const out: string[] = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s/.test(lines[i]!.trim())) break;
    const t = lines[i]!.trim();
    if (t.startsWith("- ") && t.length > 2) out.push(t.slice(2).trim());
  }
  return out;
}

/** 画像全部内容行（跨分区）：语义同一性的比对池 */
function allContentLines(md: string): Array<{ section: ProfileSectionKey | null; text: string }> {
  const out: Array<{ section: ProfileSectionKey | null; text: string }> = [];
  const headings: Record<string, ProfileSectionKey> = {
    "## 基本信息": "basic",
    "## 居住与位置": "location",
    "## 兴趣与习惯": "interest",
    "## 沟通偏好": "communication",
    "## 备注": "note",
  };
  let current: ProfileSectionKey | null = null;
  for (const raw of md.replace(/\r\n/g, "\n").split("\n")) {
    const heading = headings[raw.trim()];
    if (heading) {
      current = heading;
      continue;
    }
    if (/^#\s*/.test(raw.trim())) {
      current = null;
      continue;
    }
    const t = raw.trim();
    if (!t.startsWith("- ") || t.length <= 2) continue;
    out.push({ section: current, text: t.slice(2).trim() });
  }
  return out;
}

/** 归一文本：标点/空白剔除后比较（「喜欢X，」与「喜欢X」视为相同） */
function normalizeText(t: string): string {
  return t
    .toLowerCase()
    .replace(/[\s，。！？、,:;|()[\]{}<>“”"'`·-]/g, "")
    .trim();
}

export interface ProfileWriteIdentityResult {
  /** 同一性判定后的操作（ADD 可能被改写为 UPDATE / 丢弃 / 改 section） */
  ops: ProfileOp[];
  /** 每条改写的决策说明（日志用） */
  decisions: string[];
  /** 本轮语义比对是否实际可用（false = 嵌入端点不可用已降级） */
  semanticUsed: boolean;
}

type EmbedFn = (texts: string[]) => Promise<number[][] | null>;

export interface ProfileIdentityOptions {
  /** 按 actor 覆盖语义阈值（回放调参 / 实验用）；缺省按 env 或 0.86 */
  minSim?: number;
  /** 用于 per-actor 阈值查找与指标归因 */
  actorId?: string;
}

/**
 * 写入前同一性判定：对每条 ADD 依次过
 * 「字段路由 → 字段单行制 → 实体同一性 → 语义同一性」，
 * 产出可直接交给 applyProfileOps 的操作序列。UPDATE/DELETE 定位的是既有行，
 * 原样透传。
 *
 * 2026-12-02：实体判据前置到语义之前——地点/档案字段这类有结构化身份的行，
 * 坐标与名称判据又快又准又可解释，没必要再花一次嵌入；只有自由文本才落到余弦。
 */
export async function resolveProfileWriteIdentity(
  currentProfile: string,
  ops: readonly ProfileOp[],
  embed: EmbedFn = embedViaLocalEndpoint,
  options: ProfileIdentityOptions = {},
): Promise<ProfileWriteIdentityResult> {
  const decisions: string[] = [];
  const result: ProfileOp[] = [];
  const minSim = identityMinSim(options.actorId, options.minSim);

  // 语义比对池：本轮已确认会写入的行也要进来（同批多条 ADD 互查）
  const pool: Array<{ section: ProfileSectionKey | null; text: string; vec: number[] | null }> =
    allContentLines(currentProfile).map((l) => ({ ...l, vec: null }));
  const committedTexts = new Set<string>();
  for (const op of ops) {
    if (op.op === "ADD" && op.line?.trim()) committedTexts.add(op.line.trim());
    if (op.op === "UPDATE" && op.line?.trim()) committedTexts.add(op.line.trim());
  }

  // 嵌入一次算完：新行（去重后）+ 池内全部既有行
  let semanticUsed = false;
  const needEmbedTexts = [...committedTexts, ...pool.map((p) => p.text)];
  let vecByText = new Map<string, number[]>();
  if (needEmbedTexts.length > 0 && ops.some((o) => o.op === "ADD")) {
    try {
      const vectors = await embed(needEmbedTexts);
      if (vectors && vectors.length === needEmbedTexts.length) {
        vecByText = new Map(needEmbedTexts.map((t, i) => [t, vectors[i]!]));
        for (const p of pool) p.vec = vecByText.get(p.text) ?? null;
        semanticUsed = true;
      }
    } catch {
      semanticUsed = false;
    }
    if (!semanticUsed) {
      // 静默降级是能力掉档而不自知：记进指标 + 保留日志（2026-12-02）
      recordIdentityDegradation("嵌入端点不可用或返回条数不符");
      console.info("[ProfileIdentity] 嵌入端点不可用，本轮退化为归一文本去重");
    }
  }

  const bestMatch = (
    text: string,
  ): { line: string; section: ProfileSectionKey | null; score: number } | null => {
    const vec = vecByText.get(text);
    if (!vec) return null;
    let best: { line: string; section: ProfileSectionKey | null; score: number } | null = null;
    for (const p of pool) {
      if (!p.vec) continue;
      const score = cosineSimilarity(vec, p.vec);
      if (score >= minSim && (!best || score > best.score)) {
        best = { line: p.text, section: p.section, score };
      }
    }
    return best;
  };

  for (let op of ops) {
    if (op.op !== "ADD" || !op.line?.trim()) {
      result.push(op);
      continue;
    }
    const cleanLine = op.line.trim();

    // ── 1. 字段路由：落位由注册表决定，模型声明的 section 只作参考 ──
    const parsed = parseFieldLine(cleanLine);
    if (parsed) {
      const field = canonicalFactField(parsed.label);
      const home = FIELD_SECTION[field];
      if (home && home !== op.section) {
        decisions.push(
          `字段路由：「${cleanLine}」${op.section}→${home}（${field} 的唯一落位）`,
        );
        op = { ...op, section: home };
      }

      // ── 2. 字段单行制：同一 section 同一字段只留一行，latest-wins ──
      const existing = sectionBoundsOf(currentProfile.split("\n"), op.section).find((l) => {
        const p = parseFieldLine(l);
        return p ? canonicalFactField(p.label) === field : false;
      });
      if (existing) {
        const sameValue =
          normalizeText(existing) === normalizeText(cleanLine) ||
          normalizeText(existing.split(/[；;]/)[0] ?? "") === normalizeText(parsed.value);
        if (sameValue) {
          decisions.push(`幂等丢弃：「${cleanLine}」（${field} 已有相同值）`);
          recordIdentityOutcome("exact_drop");
          continue;
        }
        decisions.push(
          `字段单行制：${field} 原位替换「${existing}」→「${cleanLine}」`,
        );
        result.push({ ...op, op: "UPDATE", line: cleanLine, match: existing });
        continue;
      }
    } else {
      // ── 3. 实体同一性（地点/受管行）：坐标 + 名称判据，先于语义 ──
      // 地点这类有结构化身份的行，名称归一与坐标比余弦更快也更可解释；
      // 命中即「该实体已有记录」——同分区原位替换，跨分区丢弃。
      const incoming = parseProfileLineEntity(cleanLine);
      if (incoming.length > 0) {
        const existingEntities = allContentLines(currentProfile).flatMap((l) =>
          parseProfileLineEntity(l.text).map((e) => ({ entity: e, section: l.section, text: l.text })),
        );
        const hit = existingEntities.find((x) =>
          incoming.some((e) => isSameProfileEntity(e, x.entity)),
        );
        if (hit) {
          if (hit.section === op.section) {
            decisions.push(
              `实体同一：同分区原位替换「${hit.text}」→「${cleanLine}」`,
            );
            recordIdentityOutcome("identity_drop");
            result.push({ ...op, op: "UPDATE", line: cleanLine, match: hit.text });
          } else {
            decisions.push(
              `实体同一：分区 ${hit.section ?? "?"} 已有同一实体「${hit.text}」，丢弃`,
            );
            recordIdentityOutcome("identity_drop");
          }
          continue;
        }
      }

      // ── 4. 语义同一性（无标签行）：先归一精确，再余弦近似 ──
      const norm = normalizeText(cleanLine);
      const exact = pool.find((p) => normalizeText(p.text) === norm);
      if (exact) {
        decisions.push(`幂等丢弃：「${cleanLine}」（与既有行「${exact.text}」归一相同）`);
        recordIdentityOutcome("exact_drop");
        continue;
      }
      if (semanticUsed) {
        const match = bestMatch(cleanLine);
        if (match) {
          // 只有同分区才能原位替换（UPDATE 的定位范围是本分区）；跨分区/无分区
          // 命中说明该事实已有记录 → 直接丢弃，避免落在错误分区或重复追加。
          if (match.section === op.section) {
            decisions.push(
              `语义同一（${match.score.toFixed(2)}）：同分区原位替换「${match.line}」→「${cleanLine}」`,
            );
            recordIdentityOutcome("semantic_update");
            result.push({ ...op, op: "UPDATE", line: cleanLine, match: match.line });
          } else {
            decisions.push(
              `语义同一（${match.score.toFixed(2)}）：分区 ${match.section ?? "?"} 已有记录「${match.line}」，丢弃`,
            );
            recordIdentityOutcome("semantic_drop");
          }
          continue;
        }
      }
    }

    result.push(op);
  }

  return { ops: result, decisions, semanticUsed };
}
