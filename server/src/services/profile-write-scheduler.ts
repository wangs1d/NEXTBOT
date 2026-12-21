/**
 * 用户画像写入调度（2026-10-22 三层写入架构，2026-11-13 收敛为两条路径）：
 *
 *   T0（每轮，零 LLM）：turn-wal 全文追加 + 对完整 userText 跑画像抽取 hint
 *       正则，命中即标记 profileCandidate（本模块供标记判据，标记本体在
 *       TurnWalService.append 落盘时写入）。
 *   T1（当轮，零额外调用）：仅 personalFact / 明确「记住」的高信号轮由统一
 *       抽取捎带 profileOps（ingest.ts 的 ingestHighSignal 路径）。
 *   T2（夜间，每 actor 每天最多 1 次 LLM）：本模块 consolidateProfileFromWal
 *       读 turn-wal 自 checkpoint 以来的轮次全文（user 侧 only，候选优先、
 *       预算内非候选补位），一次批量 extractUnified（带当前画像上下文）
 *       产出 profileOps，交调用方注入的落位口
 *       （UserProfileAggregator.applyProfileOpsFromUnified）确定性写入。
 *
 * 完整性保证：画像管线只读 WAL 原文，从不读 recap/压缩视图；checkpoint
 * at-least-once（抽取失败不推进，下晚重试；applyOps 幂等吸收重复）；输入
 * 超预算时分晚处理（checkpoint 只推进到本次实际处理到的位置）。
 *
 * 2026-11-13 移除 PROFILE_WRITE_SCHEDULING=legacy 回滚档：旧档让**低信号轮
 * 也跑一次 extractUnified**，与夜间批构成两套并行的画像写入实现（同一份数据
 * 两个写者，残片上抽画像还是 token 与噪音的主要来源）。画像写入的逃生阀不是
 * 「复活双写」，而是关掉统一写入者本身（见 ingest.ts 的 lowSignalSink 缺失
 * 分支）——那时画像由 T2 批抽取单独承担，与本模块的 checkpoint 重试语义一致。
 */

import { getDataDir, resolveDataPath } from "../config/data-dir.js";
import { readdirSync, readFileSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";

import { isEphemeralActorId, isTestActorId } from "../agent/actor-id.js";
import { getShortTermMemoryConfig, getCalendarDay } from "./short-term-memory-config.js";
import { walActorDirOf } from "./turn-wal-service.js";
import { isProfileExtractionDone } from "../agentic-memory/profile-extraction-status.js";
import { writeJsonAtomic } from "../storage/atomic-json.js";
import type { UnifiedExtraction, UnifiedProfileOp } from "../agentic-memory/unified-extractor.js";
import { UNIFIED_EXTRACTION_BODY_LIMIT } from "../agentic-memory/unified-extractor.js";
import type { EvidenceEntry } from "./memory-write-service.js";

/* ───────────────────────── checkpoint ───────────────────────── */

export interface ProfileExtractCheckpoint {
  /** actorId → 已处理到的最后一条 WAL 条目 ts（ISO） */
  actors: Record<string, string>;
}

function defaultCheckpointFile(): string {
  return (
    process.env.PROFILE_EXTRACT_CHECKPOINT_FILE?.trim() ||
    join(getDataDir(), "profile-extract-checkpoint.json")
  );
}

export async function loadProfileCheckpoint(file = defaultCheckpointFile()): Promise<ProfileExtractCheckpoint> {
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as ProfileExtractCheckpoint;
    if (parsed && typeof parsed.actors === "object" && parsed.actors) return parsed;
  } catch {
    /* 无文件/坏 JSON → 空表（从头扫，靠幂等吸收） */
  }
  return { actors: {} };
}

export async function saveProfileCheckpoint(
  checkpoint: ProfileExtractCheckpoint,
  file = defaultCheckpointFile(),
): Promise<void> {
  await writeJsonAtomic(file, checkpoint);
}

/* ───────────────────────── WAL 候选读取 ───────────────────────── */

export interface WalProfileCandidate {
  ts: string;
  userText: string;
  assistantText: string;
  highSignal: boolean;
}

export interface WalTurnEntry extends WalProfileCandidate {
  /** T0 hint 正则命中（高信号恒真）；false=普通闲聊轮（夜间预算补齐用） */
  candidate: boolean;
  /** 消息 id（折叠同一轮的入口行/收尾/定稿 patch 用） */
  messageId?: string;
  /** 事件 id（T1 实时路径完成画像抽取的记账键） */
  eventId?: string;
}

export const MAX_SCAN_DAYS = 60;

/**
 * 读 turn-wal 中该 actor 自 sinceTs（不含）以来的**全部**条目（含非候选）。
 * 按天文件扫描（与 TurnWalService 写入同一天切分口径），ts 升序返回。
 * 天数护栏：只扫最近 MAX_SCAN_DAYS 天，避免 checkpoint 丢失后全量重扫。
 */
export async function readWalTurns(
  actorId: string,
  sinceTs: string,
  opts?: { walDir?: string },
): Promise<WalTurnEntry[]> {
  const cfg = getShortTermMemoryConfig();
  const dir = opts?.walDir ?? resolveDataPath(cfg.walDir);
  // 账号隔离（2026-12-13）：新行在 <walDir>/actors/<actor>/；根目录旧行兼容读
  const actorDir = walActorDirOf(dir, actorId);
  const names = new Set<string>();
  for (const base of [actorDir, dir]) {
    try {
      for (const f of (await readdir(base)).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))) names.add(f);
    } catch {
      /* 该来源无文件 */
    }
  }
  const dayFiles = [...names].sort().slice(-MAX_SCAN_DAYS);

  // 空 checkpoint（首次运行）→ 不设起始天，靠 MAX_SCAN_DAYS 护栏限制扫描窗口
  const startDay = sinceTs ? getCalendarDay(new Date(sinceTs)) : "";
  // 2026-12-20 第二阶段收尾：WAL 是追加式事件日志（入口行 + 收尾 patch 行 + 出口 patch 行），
  // 同一轮按 messageId 可能有多行。旧实现逐行当独立轮次，夜间批会把同一轮喂两遍（入口行
  // 还没有助手正文）。这里按 messageId 折叠成最终版本：后写覆盖非空字段，ts 取最新行
  // （checkpoint 只增不减），空 userText 的定稿 patch 只补 assistantText/标记不改轮次身份。
  const folded = new Map<string, WalTurnEntry & { firstTs: string }>();
  for (const f of dayFiles) {
    const day = f.slice(0, 10);
    if (day < startDay) continue;
    for (const base of [actorDir, dir]) {
      let raw: string;
      try {
        raw = await readFile(join(base, f), "utf8");
      } catch {
        continue;
      }
      let lineNo = 0;
      for (const line of raw.split("\n")) {
        lineNo += 1;
        const t = line.trim();
        if (!t) continue;
        let entry: Record<string, unknown>;
        try {
          entry = JSON.parse(t) as Record<string, unknown>;
        } catch {
          continue;
        }
        if (entry.actorId !== actorId) continue;
        const ts = typeof entry.ts === "string" ? entry.ts : "";
        if (!ts || ts <= sinceTs) continue;
        const userText = typeof entry.userText === "string" ? entry.userText : "";
        const assistantText = typeof entry.assistantText === "string" ? entry.assistantText : "";
        const messageId = typeof entry.messageId === "string" ? entry.messageId.trim() : "";
        const eventId = typeof entry.eventId === "string" && entry.eventId.trim() ? entry.eventId.trim() : undefined;
        // 无 messageId 的旧行/系统行按自身成轮，不与别的行合并
        const key = messageId || `legacy:${f}:${lineNo}`;
        const acc = folded.get(key);
        if (!acc) {
          folded.set(key, {
            ts,
            firstTs: ts,
            userText,
            assistantText,
            highSignal: entry.highSignal === true,
            candidate: entry.profileCandidate === true,
            ...(messageId ? { messageId } : {}),
            ...(eventId ? { eventId } : {}),
          });
          continue;
        }
        if (ts > acc.ts) acc.ts = ts;
        if (userText) acc.userText = userText;
        if (assistantText) acc.assistantText = assistantText;
        if (entry.highSignal === true) acc.highSignal = true;
        if (entry.profileCandidate === true) acc.candidate = true;
        if (eventId) acc.eventId = eventId;
      }
    }
  }
  const out: WalTurnEntry[] = [];
  for (const acc of folded.values()) {
    if (!acc.userText && !acc.assistantText) continue;
    // T1 实时路径已完成画像抽取（且覆盖的就是这段全文）→ 夜间批跳过，只消费未处理/失败 backlog
    if (isProfileExtractionDone(actorId, acc.eventId, acc.userText)) continue;
    const { firstTs: _firstTs, ...turn } = acc;
    out.push(turn);
  }
  out.sort((a, b) => a.ts.localeCompare(b.ts));
  return out;
}

/** 读自 sinceTs 以来的候选条目（T2 主输入；兼容旧导出）。 */
export async function readWalProfileCandidates(
  actorId: string,
  sinceTs: string,
  opts?: { walDir?: string },
): Promise<WalProfileCandidate[]> {
  const turns = await readWalTurns(actorId, sinceTs, opts);
  return turns
    .filter((t) => t.candidate)
    .map(({ ts, userText, assistantText, highSignal }) => ({ ts, userText, assistantText, highSignal }));
}

/** 无候选标记时仍视为「值得跑 topUp」的最小近期轮数。 */
const WAL_ACTIVE_TURN_MIN = 5;

/**
 * 测试/压测身份判定已上收到 `agent/actor-id.ts` 的全局契约（`isTestActorId`）：
 * 显式前缀（`test:` / `probe:` …）+ 存量启发式名单，写入侧同样生效。
 * 这里不再维护第二份正则——名单分叉就是漏判的开始。
 */

/**
 * turn-wal 里近期**值得进画像批抽取**的 actor 列表（同步，供夜间任务枚举用）。
 *
 * 为什么需要它（2026-12-01）：夜间任务原来只从 memorySync.listSessionIds() 与
 * journal 目录枚举 actor，而画像抽取的唯一输入是 turn-wal——枚举口径与数据源口径
 * 不一致。实测 `local_user` 在 WAL 里有轮次、却不在任何枚举源里，于是永远不会
 * 进画像。这里补上 turn-wal 这一源。
 *
 * 纳入条件（requireCandidate=true 时）：
 *   1. 近期轮次里带 profileCandidate / highSignal 标记 → 一定要处理；
 *   2. 否则：近期轮数 ≥ WAL_ACTIVE_TURN_MIN 且身份不像测试/压测 → 也纳入，
 *      让 topUp（候选补齐）兜住「hint 漏标但确实在聊」的真实用户。
 * ephemeral（anonymous / 占位 session）恒排除——它们本来就不许写长期记忆。
 */
export function listWalActorIdsSync(opts?: {
  walDir?: string;
  /** 只看最近 N 个天文件（默认 7，够覆盖一个夜间批的窗口） */
  days?: number;
  /** true（默认）= 上述两条件；false = 天文件里出现的全部非 ephemeral actor */
  requireCandidate?: boolean;
}): string[] {
  const cfg = getShortTermMemoryConfig();
  const dir = opts?.walDir ?? resolveDataPath(cfg.walDir);
  const days = Math.max(1, Math.floor(opts?.days ?? 7));
  const requireCandidate = opts?.requireCandidate ?? true;
  // 账号隔离（2026-12-13）：新行在 <walDir>/actors/<actor>/，旧行可能还在根目录
  const actorRoot = join(dir, "actors");
  const rootDays = new Set<string>();
  try {
    for (const f of readdirSync(dir).filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))) rootDays.add(f);
  } catch {
    /* 根目录无文件 */
  }
  const dayFiles = [...rootDays].sort().slice(-days);
  const paths: string[] = dayFiles.map((f) => join(dir, f));
  try {
    for (const ent of readdirSync(actorRoot, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      let actorDays: string[] = [];
      try {
        actorDays = readdirSync(join(actorRoot, ent.name))
          .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
          .sort()
          .slice(-days);
      } catch {
        continue;
      }
      for (const f of actorDays) paths.push(join(actorRoot, ent.name, f));
    }
  } catch {
    /* 尚未迁移到账号目录 */
  }
  const counts = new Map<string, { turns: number; candidates: number }>();
  for (const path of paths) {
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch {
      continue;
    }
    for (const line of raw.split("\n")) {
      const text = line.trim();
      if (!text) continue;
      let entry: Record<string, unknown>;
      try {
        entry = JSON.parse(text) as Record<string, unknown>;
      } catch {
        continue;
      }
      const actorId = typeof entry.actorId === "string" ? entry.actorId.trim() : "";
      if (!actorId || isEphemeralActorId(actorId)) continue;
      const stat = counts.get(actorId) ?? { turns: 0, candidates: 0 };
      stat.turns += 1;
      if (entry.profileCandidate === true || entry.highSignal === true) stat.candidates += 1;
      counts.set(actorId, stat);
    }
  }
  const out: string[] = [];
  for (const [actorId, stat] of counts) {
    if (!requireCandidate) {
      out.push(actorId);
      continue;
    }
    if (stat.candidates > 0) {
      out.push(actorId);
      continue;
    }
    if (stat.turns >= WAL_ACTIVE_TURN_MIN && !isTestActorId(actorId)) out.push(actorId);
  }
  return out;
}

/* ───────────────────────── 夜间批抽取（T2） ───────────────────────── */
// Must not exceed extractUnified's 8000-character body cap.
const TRANSCRIPT_BUDGET_CHARS = UNIFIED_EXTRACTION_BODY_LIMIT;
const PER_TURN_CAP_CHARS = 800;

/**
 * 单次夜间批最多跑几段（每段 ≤ 8000 字符）。
 *
 * 2026-12-01 吞吐修复：原实现每晚每 actor 只处理一段，8000 ÷ (800+前缀) ≈ 10 轮。
 * 用户一天聊 50 轮就要 5 个夜晚才追平一天，而 readWalTurns 的 60 天上限会把
 * 超期积压静默丢弃——「agent 越用越懂你」在高频使用下不成立。
 *
 * 现在默认追平到 5 段（约 50 轮/晚），仍受 TRANSCRIPT_BUDGET_CHARS 与
 * MAX_SCAN_DAYS 护栏约束；用 env 可调，上限 20（约 200 轮/晚，控制单夜 token）。
 */
const MAX_SEGMENTS_DEFAULT = 5;
const MAX_SEGMENTS_CEILING = 20;

export function resolveProfileMaxSegments(): number {
  const raw = Number(process.env.PROFILE_CONSOLIDATE_MAX_SEGMENTS);
  if (!Number.isFinite(raw) || raw <= 0) return MAX_SEGMENTS_DEFAULT;
  return Math.min(Math.floor(raw), MAX_SEGMENTS_CEILING);
}

/**
 * 把按时间升序的轮次切成若干段，每段渲染后不超过预算。
 *
 * 段内必须**连续**：候选优先打包会跳过更早的未处理轮次，checkpoint 一推进就把
 * 那段证据永久甩掉（原实现注释里的同一条约束）。首轮即使超预算也独占一段，
 * 保证前进而不是死循环。
 */
export function packTurnsIntoSegments(
  turns: readonly WalTurnEntry[],
  renderTurn: (turn: WalTurnEntry) => string,
  budgetChars: number = TRANSCRIPT_BUDGET_CHARS,
): WalTurnEntry[][] {
  const segments: WalTurnEntry[][] = [];
  let current: WalTurnEntry[] = [];
  let used = 0;
  for (const turn of turns) {
    const size = renderTurn(turn).length + 1;
    if (current.length > 0 && used + size > budgetChars) {
      segments.push(current);
      current = [];
      used = 0;
    }
    current.push(turn);
    used += size;
  }
  if (current.length > 0) segments.push(current);
  return segments;
}

export interface ProfileConsolidationStats {
  actorId: string;
  /** WAL 中命中的候选轮数 */
  candidates: number;
  /** 本次实际送入 LLM 的候选轮数（预算截断后） */
  processed: number;
  /** 预算补齐：送入 LLM 的非候选轮数（hint 漏标的第二次机会） */
  topUpProcessed: number;
  /** LLM 产出的 profileOps 条数 */
  opsCount: number;
  /** 同一次抽取的旁路产物条数（理解/事实/纠正/指代/遗忘），已交落位口 */
  sideChannels: number;
  /** 落位是否成功（至少一段走完且无失败） */
  applied: boolean;
  checkpointAdvanced: boolean;
  /** true = 抽取失败（不推进 checkpoint，下晚重试） */
  extractionFailed?: boolean;
  /** 本次实际跑了几段（每段 ≤ TRANSCRIPT_BUDGET_CHARS） */
  segments: number;
  /**
   * 本次处理完之后仍未处理的轮数。>0 说明有积压：
   * 原实现每晚只处理一段（约 10 轮），活跃用户永远追不上且无任何信号。
   */
  backlogTurns: number;
  /** 积压轮次的用户文本字符数 */
  backlogChars: number;
  /** 最早未处理轮次距今天数；0 = 已追平 */
  backlogDays: number;
}

export interface ProfileBatchDeps {
  /** 当前画像全文（注入批量抽取上下文） */
  readProfile: () => Promise<string> | string;
  /** 确定性落位口（生产传 UserProfileAggregator.applyProfileOpsFromUnified） */
  applyOps: (ops: UnifiedProfileOp[]) => Promise<boolean> | boolean;
  /** 已配置统一写入服务时使用；候选先持久化，再由同一写入者裁决/落位。 */
  applyCandidates?: (ops: UnifiedProfileOp[], evidence: EvidenceEntry[]) => Promise<boolean>;
  /**
   * 同一次抽取的旁路产物落位口（理解档案 / 结构化事实 / 纠正 / 指代 / 遗忘）。
   * 缺省不消费——但那次 LLM 已经把结构化理解抽出来了，丢弃等于白付 token。
   */
  applySideChannels?: (extraction: UnifiedExtraction) => void | Promise<void>;
  /** 抽取口（测试注入 fake；生产默认 extractUnified） */
  extractFn?: (
    text: string,
    opts: { profileContext: { currentProfile: string }; actorId: string },
  ) => Promise<UnifiedExtraction | null>;
}

/**
 * 对单个 actor 跑画像批抽取。自 checkpoint 起没有新轮次 → 零 LLM 直接返回。
 *
 * 2026-12-01 改为**分段循环**：一次调用内连续处理多段（默认 5 段），逐段推进
 * checkpoint，处理完再统计积压。checkpoint 语义不变（at-least-once：抽取或落位
 * 失败就不推进，下晚重试；applyOps 幂等吸收重复），但吞吐从「每晚约 10 轮」
 * 提到「每晚约 50 轮」，并把积压暴露成 backlogTurns / backlogChars / backlogDays。
 */
export async function consolidateProfileFromWal(
  actorId: string,
  deps: ProfileBatchDeps,
  opts?: { walDir?: string; checkpointFile?: string; untilTs?: string },
): Promise<ProfileConsolidationStats> {
  const checkpointFile = opts?.checkpointFile;
  const checkpoint = await loadProfileCheckpoint(checkpointFile);
  const sinceTs = checkpoint.actors[actorId] ?? "";

  // untilTs 只限制「本轮处理到哪」，不改变积压口径：截断之外的轮次仍算未处理，
  // 必须被看见（否则 untilTs 会变成另一个静默丢数据的口子）。
  const allTurns = await readWalTurns(actorId, sinceTs, { walDir: opts?.walDir });
  const turns = allTurns.filter((turn) => !opts?.untilTs || turn.ts <= opts.untilTs);
  const candidates = turns.filter((t) => t.candidate);
  const stats: ProfileConsolidationStats = {
    actorId,
    candidates: candidates.length,
    processed: 0,
    topUpProcessed: 0,
    opsCount: 0,
    sideChannels: 0,
    applied: false,
    checkpointAdvanced: false,
    segments: 0,
    backlogTurns: 0,
    backlogChars: 0,
    backlogDays: 0,
  };

  const renderTurn = (t: WalProfileCandidate): string =>
    `[${t.ts.slice(5, 16).replace("T", " ")}] 用户: ${t.userText.slice(0, PER_TURN_CAP_CHARS)}`;

  if (turns.length === 0) return stats;

  /** 一次抽取：优先用注入的 extractFn（测试/自定义），否则走统一抽取器并带逐轮证据源。 */
  const extractOnce = async (segment: readonly WalTurnEntry[], text: string) => {
    const currentProfile = (await deps.readProfile()) || "";
    const o = { profileContext: { currentProfile }, actorId };
    if (deps.extractFn) return deps.extractFn(text, o);
    const { extractUnified } = await import("../agentic-memory/unified-extractor.js");
    return extractUnified(text, {
      ...o,
      sources: segment.map((turn) => ({
        id: `wal:${actorId}:${turn.ts}`,
        sourceRef: "turn-wal",
        observedAt: turn.ts,
        text: turn.userText.slice(0, PER_TURN_CAP_CHARS),
        role: "user" as const,
      })),
    });
  };

  const segments = packTurnsIntoSegments(turns, renderTurn);
  const segmentLimit = Math.min(segments.length, resolveProfileMaxSegments());
  let processedTurns = 0;

  for (let i = 0; i < segmentLimit; i++) {
    const segment = segments[i]!;
    const text = segment.map(renderTurn).join("\n");
    let extraction: UnifiedExtraction | null = null;
    try {
      extraction = await extractOnce(segment, text);
    } catch {
      extraction = null;
    }
    if (!extraction) {
      stats.extractionFailed = true;
      break; // 不推进 checkpoint，下晚从头重试这一段
    }

    for (const t of segment) {
      if (t.candidate) stats.processed++;
      else stats.topUpProcessed++;
    }

    const ops = extraction.profileOps ?? [];
    stats.opsCount += ops.length;
    if (ops.length > 0) {
      const evidence: EvidenceEntry[] = segment.map((turn) => ({
        sourceId: `wal:${actorId}:${turn.ts}`,
        quote: turn.userText,
        observedAt: turn.ts,
        sourceType: "user_text" as const,
      }));
      const applied = deps.applyCandidates
        ? await deps.applyCandidates(ops, evidence)
        : await deps.applyOps(ops);
      if (!applied) break; // 候选未持久化或落位失败，不推进
    }

    // 旁路产物落位：理解档案 / 结构化事实 / 纠正 / 指代 / 遗忘都是这一次调用的
    // 产出，走记忆写入钩子的既有落位口（不在这里另写一套 upsert）。
    const sideChannelCount =
      extraction.understandings.length +
      extraction.facts.length +
      extraction.corrections.length +
      (extraction.referents?.length ?? 0) +
      (extraction.followUps?.length ?? 0) +
      (extraction.forget?.length ?? 0);
    stats.sideChannels += sideChannelCount;
    if (sideChannelCount > 0) {
      if (!deps.applySideChannels) break;
      await deps.applySideChannels(extraction); // A failed write must not advance checkpoint.
    }

    // 每段各自落盘：中途崩溃只丢当前段，不必重跑已成功的前几段。
    const lastTs = segment[segment.length - 1]!.ts;
    const next = await loadProfileCheckpoint(checkpointFile);
    next.actors[actorId] = lastTs;
    await saveProfileCheckpoint(next, checkpointFile);
    stats.checkpointAdvanced = true;
    stats.applied = true;
    stats.segments += 1;
    processedTurns += segment.length;
  }

  // 积压 = 本次没轮到处理的轮次（超过 MAX_SEGMENTS 或中途失败剩下的）。
  // 以 allTurns 为基准：turns 是它的时间前缀，processedTurns 索引通用。
  const remaining = allTurns.slice(processedTurns);
  stats.backlogTurns = remaining.length;
  stats.backlogChars = remaining.reduce((sum, turn) => sum + turn.userText.length, 0);
  if (remaining.length > 0) {
    const oldest = Date.parse(remaining[0]!.ts);
    stats.backlogDays = Number.isFinite(oldest)
      ? Math.max(0, Math.floor((Date.now() - oldest) / 86_400_000))
      : 0;
  }
  return stats;
}

/**
 * 默认落位口（生产）：懒建 UserProfileAggregator 并复用其唯一写入路径。
 * 与 bootstrap 的聚合器实例分离——夜间低并发窗口，双方都过 store.write 的
 * 净噪器与写后校验，串台风险可忽略。
 */
let defaultConsolidator: ((actorId: string) => Promise<ProfileConsolidationStats>) | null = null;

export function getDefaultProfileConsolidator(): (
  actorId: string,
) => Promise<ProfileConsolidationStats> {
  if (!defaultConsolidator) {
    defaultConsolidator = async (actorId) => {
      const { createUserProfileAggregator } = await import("../brain/user-profile-aggregator.js");
      const { getAgenticMemoryRuntime } = await import("../agentic-memory/index.js");
      const agg = createUserProfileAggregator();
      const ingest = getAgenticMemoryRuntime()?.ingest ?? null;
      return consolidateProfileFromWal(actorId, {
        readProfile: () => agg.readProfile(actorId),
        applyOps: (ops) => agg.applyProfileOpsFromUnified(actorId, ops),
        applyCandidates: async (ops, evidence) => {
          const { getMemoryWriteService } = await import("./memory-write-service.js");
          const writer = getMemoryWriteService();
          if (!writer) return agg.applyProfileOpsFromUnified(actorId, ops);
          const candidates = writer.convertFromProfileOps(actorId, ops, evidence);
          await writer.submitCandidates(candidates);
          // 候选已持久化，即使策略要求确认也可以推进 WAL checkpoint；
          // pending candidate 会继续留在 inbox，等待用户动作。
          await writer.processCandidateQueue(actorId);
          return true;
        },
        applySideChannels: async (extraction) => {
          await ingest?.publishUnifiedSideChannels({
            actorId,
            sourceId: "profile:nightly_batch",
            highSignal: false,
            corrections: extraction.corrections.length > 0 ? extraction.corrections : undefined,
            understandings:
              extraction.understandings.length > 0 ? extraction.understandings : undefined,
            facts: extraction.facts.length > 0 ? extraction.facts : undefined,
            forget: extraction.forget.length > 0 ? extraction.forget : undefined,
            referents:
              extraction.referents && extraction.referents.length > 0
                ? extraction.referents
                : undefined,
            followUps:
              extraction.followUps && extraction.followUps.length > 0
                ? extraction.followUps
                : undefined,
          });
        },
      });
    };
  }
  return defaultConsolidator;
}
