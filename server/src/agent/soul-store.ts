/**
 * 人格正文（soul-store，单一人格出口）。
 *
 * 两层：
 *   - 冻结层 = 仓库文档 agent/SOUL.md（唯一来源，人工编辑，本模块只读不写）。
 *     路径优先级 AGENT_SOUL_PATH → <服务根>/agent/SOUL.md（装机随包）→
 *     <服务根>/../agent/SOUL.md（开发态与云端仓库布局）。
 *   - 演化层 = <数据根>/profile/soul/actors/<actor>/disposition.md，`- 键: 值` 行，
 *     周级反思受控更新；changelog.md 记每次 patch（日期 + 变更 + 首条证据）。
 *     账号隔离（2026-12-13）：一个账号的默契/称呼习惯只进该账号的 prompt；
 *     旧单人部署的全局文件（profile/soul/disposition.md）只作迁移来源，不再被读写。
 *
 * 出口只有一个：buildPersonaPrompt() 产出单个【人格】块，经 memory.persona 注入稳定层。
 * 除此之外不存在第二个人格源——不写 KV，不走 soul 播种，没有程序生成的规则行。
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join, dirname } from "node:path";

import { unifiedLlmClient } from "../external-model/unified-llm.js";
import { bypassChatRequestExtras } from "../external-model/resolve-provider.js";
import { getDataDir } from "../config/data-dir.js";
import { serverRoot } from "../config/paths.js";
import { auditChatCompletion } from "../services/llm-token-audit.js";

const DISPOSITION_FILE = "disposition.md";
const CHANGELOG_FILE = "changelog.md";

const DISPOSITION_SEED = `# 处事层（随互动演化，周级反思受控更新）

- 默契度: 刚认识，还不知道你的雷区在哪
- 玩笑尺度: 正常
- 共同梗: 还没有，处出来说不定就有了`;

const DISPOSITION_HEADER = "# 处事层（随互动演化，周级反思受控更新）";

/** 单人部署的旧全局桶（profile/soul 根目录）；多账号下不再读写，只作迁移来源。 */
function legacySoulDir(): string {
  return join(getDataDir(), "profile", "soul");
}

/** 账号目录名净化：只留文件名安全字符（邮箱里的 @ 保留，便于肉眼辨认）。 */
function soulActorSlug(actorId: string): string {
  return actorId
    .trim()
    .replace(/[^a-zA-Z0-9@._-]/g, "_")
    .slice(0, 120);
}

/**
 * 处事层目录（2026-12-13 账号隔离）：
 * - 带 actorId → profile/soul/actors/<actor>/（该账号独有，身份记忆不得跨账号）
 * - 不带 actorId → 匿名桶 actors/_no_actor/（脚本/单租户兜底，同样不落全局桶）
 *
 * 全局桶 profile/soul 根目录自这次改造后只作迁移来源，任何读写都必须落在
 * 某个账号桶里——省掉 actorId 不再等于「所有人共用一份」。
 */
function soulDir(actorId?: string): string {
  const raw = (actorId ?? "").trim();
  return join(legacySoulDir(), "actors", raw ? soulActorSlug(raw) : "_no_actor");
}

/**
 * 是否允许看到/编辑冻结层（底层 SOUL 文档）。
 * 底层人格由我们设立，只对显式配置的账号（SOUL_DOC_OWNERS，逗号分隔）开放；
 * 普通用户接口不下发 core，也不出现 SOUL 文档入口。
 */
export function isSoulDocOwner(actorId?: string): boolean {
  const who = (actorId ?? "").trim().toLowerCase();
  if (!who) return false;
  return (process.env.SOUL_DOC_OWNERS ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
    .includes(who);
}

/** 允许从旧全局桶继承处事层的账号（迁移用；多账号部署必须显式配置，绝不猜）。 */
function legacySoulOwners(): Set<string> {
  return new Set(
    (process.env.SOUL_LEGACY_OWNER ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

/**
 * 冻结层 SOUL.md 的解析（2026-12-13 账号隔离）：
 *   1) 账号自己的副本 profile/soul/actors/<actor>/SOUL.md（用户改过就只看这一份）
 *   2) 随包模板 server/agent/SOUL.md / 仓库 agent/SOUL.md（只读默认，不含账号数据）
 * 模板只提供出厂人格，不是账号差异源；改过人格的账号才产生自己的副本。
 */
function soulDocTemplatePath(): string | null {
  const candidates = [
    process.env.AGENT_SOUL_PATH?.trim(),
    join(serverRoot(), "agent", "SOUL.md"),
    join(serverRoot(), "..", "agent", "SOUL.md"),
  ].filter((p): p is string => Boolean(p));
  for (const path of candidates) {
    if (existsSync(path)) return path;
  }
  return null;
}

/** 账号自己的冻结层副本路径；缺省 actorId 落匿名桶，绝不动随包模板。 */
function actorSoulDocPath(actorId?: string): string {
  return join(soulDir(actorId), "SOUL.md");
}

/** 真实可读的人格正文：账号副本优先，其次只读模板；都没有返回 null。 */
function resolveSoulDocPath(actorId?: string): string | null {
  const own = actorSoulDocPath(actorId);
  if (own && existsSync(own)) return own;
  return soulDocTemplatePath();
}

/** 首次改写前把模板落成账号自己的副本（已有副本原样保留；缺省 actorId 落匿名桶）。 */
function ensureActorSoulDoc(actorId?: string): string | null {
  const own = actorSoulDocPath(actorId);
  if (existsSync(own)) return own;
  const template = soulDocTemplatePath();
  if (!template) return null;
  try {
    mkdirSync(dirname(own), { recursive: true });
    copyFileSync(template, own);
    return own;
  } catch {
    return null;
  }
}

function ensureSeed(actorId?: string): void {
  const dir = soulDir(actorId);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const dispositionPath = join(dir, DISPOSITION_FILE);
  if (!existsSync(dispositionPath)) {
    // 迁移来源：只有显式登记的旧账号能从全局桶继承，其余一律从种子开始。
    const legacyPath = join(legacySoulDir(), DISPOSITION_FILE);
    const actor = (actorId ?? "").trim();
    if (actor && legacySoulOwners().has(actor) && existsSync(legacyPath)) {
      copyFileSync(legacyPath, dispositionPath);
      const legacyLog = join(legacySoulDir(), CHANGELOG_FILE);
      if (existsSync(legacyLog)) copyFileSync(legacyLog, join(dir, CHANGELOG_FILE));
    } else {
      writeFileSync(dispositionPath, DISPOSITION_SEED, "utf8");
    }
  }
}

/** 处事层条目：`- 键: 值` 行（≤12 字键） */
export type DispositionEntry = { key: string; value: string };

function parseDisposition(raw: string): DispositionEntry[] {
  const out: DispositionEntry[] = [];
  for (const line of raw.split("\n")) {
    const m = line.match(/^- ([^：:]{1,12})[：:]\s*(.+?)\s*$/);
    if (m) out.push({ key: m[1]!.trim(), value: m[2]!.trim() });
  }
  return out;
}

function renderDisposition(entries: DispositionEntry[]): string {
  return entries.map((e) => `- ${e.key}: ${e.value}`).join("\n");
}

/**
 * 读取处事层条目（Agent 专属页「人设」卡用）。
 *
 * 与 buildPersonaPrompt 用同一份文件、同一套解析——**不新增第二个人格源**，
 * 这里只是把演化层原文露出来给人看。
 */
export function readDispositionEntries(actorId?: string): DispositionEntry[] {
  try {
    ensureSeed(actorId);
    return parseDisposition(readFileSync(join(soulDir(actorId), DISPOSITION_FILE), "utf8"));
  } catch {
    return [];
  }
}

/**
 * 人工改写一条处事层默契（App 端人设编辑的唯一写口）。
 *
 * 仍然只写 disposition.md，人格出口仍是 buildPersonaPrompt——人工编辑只是
 * 这条文件的另一个写者（另一个是周级反思），不引入新的人格来源。
 * 写盘后 mtime 变化，personaCache 自动失效。
 *
 * 返回改写后的全量条目；入参不合法返回 null。
 */
export function upsertDispositionEntry(
  key: string,
  value: string,
  actorId?: string,
): DispositionEntry[] | null {
  const k = key.trim();
  const v = value.trim().replace(/\s+/g, " ");
  if (!k || k.length > MAX_KEY_LEN) return null;
  if (!v || v.length > MAX_VALUE_LEN) return null;
  ensureSeed(actorId);
  const entries = readDispositionEntries(actorId);
  const idx = entries.findIndex((e) => e.key === k);
  if (idx >= 0) {
    entries[idx] = { key: k, value: v };
  } else {
    if (entries.length >= MAX_ENTRIES) return null;
    entries.push({ key: k, value: v });
  }
  writeFileSync(
    join(soulDir(actorId), DISPOSITION_FILE),
    `${DISPOSITION_HEADER}\n\n${renderDisposition(entries)}\n`,
    "utf8",
  );
  return entries;
}

/**
 * 删掉一条处事层默契（人设文档里用户自己删掉一行，对应 Muse SOUL「删掉你加的那段」）。
 * 返回删除后的全量条目；key 为空返回 null。
 */
export function removeDispositionEntry(
  key: string,
  actorId?: string,
): DispositionEntry[] | null {
  const k = key.trim();
  if (!k) return null;
  ensureSeed(actorId);
  const entries = readDispositionEntries(actorId);
  const next = entries.filter((e) => e.key !== k);
  if (next.length === entries.length) return entries;
  writeFileSync(
    join(soulDir(actorId), DISPOSITION_FILE),
    `${DISPOSITION_HEADER}\n\n${next.length ? `${renderDisposition(next)}\n` : ""}`,
    "utf8",
  );
  return next;
}

// ── 冻结层（SOUL.md）：给 App 看的分层结构 + 按行改写 ────────────────
//
// 这里**不新增人格源**：读的就是 buildPersonaPrompt 用的同一份文件，只是把
// 它按 `## 段落 / 句子` 摊开给人看。改写也只改正文行、不动标题结构，写完
// mtime 变化，personaCache 自动失效。
//
// 边界：SOUL.md 是随仓库部署的文档。首次改写前留一份 `.bak`，避免手滑之后
// 连原文都找不回来。

export type SoulDocSection = { heading: string; lines: string[] };
export type SoulDoc = { title: string; sections: SoulDocSection[] };

const SOUL_LINE_MAX = 200;

/** SOUL.md → `{title, sections:[{heading, lines}]}`；文件不存在返回 null。 */
export function readSoulDoc(actorId?: string): SoulDoc | null {
  const path = resolveSoulDocPath(actorId);
  if (!path) return null;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return null;
  }
  const doc: SoulDoc = { title: "SOUL", sections: [{ heading: "", lines: [] }] };
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t || t === "---") continue;
    const h1 = /^#\s+(.+)$/.exec(t);
    if (h1) {
      doc.title = h1[1]!.trim();
      continue;
    }
    const h2 = /^##\s+(.+)$/.exec(t);
    if (h2) {
      doc.sections.push({ heading: h2[1]!.trim(), lines: [] });
      continue;
    }
    if (/^#/.test(t)) continue; // ### 及更深：不进 UI
    doc.sections[doc.sections.length - 1]!.lines.push(t);
  }
  doc.sections = doc.sections.filter((s) => s.lines.length > 0);
  return doc;
}

/**
 * 只留在提示词里的段落：`样子` 是 few-shot 示例，不是人设条目。
 * 它们仍原样写在 SOUL.md 里并由 buildPersonaPrompt 注入系统提示词，
 * 但不下发给 App / 网页的人设页，也不在编辑器里展示。
 */
export const SOUL_PROMPT_ONLY_SECTIONS: ReadonlySet<string> = new Set(["样子"]);

/**
 * 给前端展示用的人格文档视图：过滤掉 SOUL_PROMPT_ONLY_SECTIONS。
 *
 * 当前这些段排在文档末尾，前面各段在数组里的下标与 readSoulDoc 原始下标一致，
 * 所以编辑页按 sectionIndex 调 updateSoulDocLine 不会错位。
 */
export function readSoulDocForUi(actorId?: string): SoulDoc | null {
  const doc = readSoulDoc(actorId);
  if (!doc) return null;
  return {
    ...doc,
    sections: doc.sections.filter((s) => !SOUL_PROMPT_ONLY_SECTIONS.has(s.heading.trim())),
  };
}

/**
 * 改写冻结层的一句（按 readSoulDoc 的段落序 / 行序定位）。
 *
 * 只在原文对应行上做替换，标题、空行、其余段落一律原样不动；首次写入前
 * 备份 `<SOUL.md>.bak`（已存在则不覆盖，留住最开始那一版）。
 */
export function updateSoulDocLine(
  sectionIndex: number,
  lineIndex: number,
  text: string,
  actorId?: string,
): boolean {
  const path = ensureActorSoulDoc(actorId);
  if (!path) return false;
  const v = text.trim().replace(/\s+/g, " ");
  if (!v || v.length > SOUL_LINE_MAX) return false;
  if (sectionIndex < 0 || lineIndex < 0) return false;
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    return false;
  }
  const lines = raw.split("\n");
  // 与 readSoulDoc 同一套计数：`## ` 进下一段，其余非空行是本段的一句。
  let si = -1;
  let li = 0;
  let hit = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (!t || t === "---") continue;
    if (/^#{1}\s+/.test(t)) continue;
    if (/^##\s+/.test(t)) {
      si += 1;
      li = 0;
      continue;
    }
    if (/^#/.test(t)) continue;
    if (si < 0) si = 0;
    if (si === sectionIndex && li === lineIndex) {
      hit = i;
      break;
    }
    li += 1;
  }
  if (hit < 0) return false;
  const indent = /^\s*/.exec(lines[hit]!)?.[0] ?? "";
  lines[hit] = `${indent}${v}`;
  try {
    if (!existsSync(`${path}.bak`)) writeFileSync(`${path}.bak`, raw, "utf8");
    writeFileSync(path, lines.join("\n"), "utf8");
    return true;
  } catch {
    return false;
  }
}

/** 文档正文即人格措辞：剥掉 markdown 标题标记，只留句子。 */
function soulProse(raw: string): string {
  return raw
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l && !/^#/.test(l) && !/^---$/.test(l))
    .join("\n");
}

// 演化层进 prompt 的量：块是每轮固定开销，只取最近几条、每条一句。
const PROMPT_DISPOSITION_MAX_ENTRIES = 4;
const PROMPT_DISPOSITION_MAX_VALUE_CHARS = 40;
const CUT_BOUNDARY_RE = /[。！？；：，、\s]/;

/** 在 max 内回退到最后一个标点处截断；截不出一个像样的分句就整条丢掉（宁缺毋半句）。 */
function truncateAtBoundary(value: string, max: number): string {
  if (value.length <= max) return value;
  const window = value.slice(0, max);
  for (let i = window.length - 1; i >= 8; i--) {
    if (!CUT_BOUNDARY_RE.test(window[i]!)) continue;
    let cut = window.slice(0, i + 1).replace(/[，、,：:；;\s]+$/, "");
    // 括号没闭合就退回括号之前：半截括号的残句最容易被模型照着复读
    const open = Math.max(cut.lastIndexOf("（"), cut.lastIndexOf("("));
    if (open >= 0 && !cut.slice(open).includes("）") && !cut.slice(open).includes(")")) {
      cut = cut.slice(0, open).replace(/[，、,：:；;\s]+$/, "");
    }
    return cut.length >= 8 ? cut : "";
  }
  return "";
}

export type PersonaPromptInput = {
  /** 哪个账号的人格（账号隔离：处事层/演化日志一律按 actor 分文件） */
  actorId?: string;
  /** 用户指定的称呼（学到的画像事实），缺省不写称呼行 */
  userAlias?: string;
  /** 名字自我认知行（agent-identity.buildIdentityNameLine），缺省不写 */
  identityLine?: string;
  /** 用户给 agent 起的名字（agent.name 的 displayName），替换正文里的 {{AGENT_NAME}} */
  selfName?: string;
};

/** 冻结层正文里的用户取名占位符；没有用户取名就整句不显示，绝不回落产品名。 */
const SELF_NAME_TOKEN = "{{AGENT_NAME}}";

let personaCache: { key: string; text: string } | null = null;

/**
 * 唯一的【人格】块：名字自我认知 + 冻结层正文 + 称呼行 + 演化层几条默契。
 * 冻结层正文里的 {{AGENT_NAME}} 按用户起的名字替换；用户没起名时含占位符的句子整句不显示（不回落产品名）。
 * 演化层按 actor 分文件（2026-12-13 账号隔离：一个账号的默契/称呼习惯
 * 绝不能被另一个账号的 prompt 读到）。
 * 全空返回空串（零注入）。mtime 为缓存键，文件一动即重算。
 */
export function buildPersonaPrompt(input: PersonaPromptInput = {}): string {
  const actorId = input.actorId?.trim() || undefined;
  const soulPath = resolveSoulDocPath(actorId);
  let soulStamp = 0;
  let dispositionStamp = 0;
  try {
    ensureSeed(actorId);
    if (soulPath) soulStamp = statSync(soulPath).mtimeMs;
    dispositionStamp = statSync(join(soulDir(actorId), DISPOSITION_FILE)).mtimeMs;
  } catch {
    return "";
  }
  const alias = input.userAlias?.trim() ?? "";
  const identityLine = input.identityLine?.trim() ?? "";
  const selfName = input.selfName?.trim() ?? "";
  const cacheKey = `${actorId ?? ""}|${soulStamp}|${dispositionStamp}|${alias}|${identityLine}|${selfName}`;
  if (personaCache?.key === cacheKey) return personaCache.text;

  const sections: string[] = [];
  if (identityLine) sections.push(identityLine);
  if (soulPath) {
    try {
      const rawDoc = readFileSync(soulPath, "utf8");
      const raw = selfName
        ? rawDoc.split(SELF_NAME_TOKEN).join(selfName)
        : rawDoc
            .split("\n")
            .filter((line) => !line.includes(SELF_NAME_TOKEN))
            .join("\n");
      const prose = soulProse(raw);
      if (prose) sections.push(prose);
    } catch {
      /* 文档读失败按无冻结层处理 */
    }
  }
  if (alias) sections.push(`对方是你的用户，称呼「${alias}」。`);
  try {
    const entries = parseDisposition(readFileSync(join(soulDir(actorId), DISPOSITION_FILE), "utf8"))
      .map((e) => ({ key: e.key, value: truncateAtBoundary(e.value, PROMPT_DISPOSITION_MAX_VALUE_CHARS) }))
      .filter((e) => e.value)
      .slice(0, PROMPT_DISPOSITION_MAX_ENTRIES);
    if (entries.length > 0) {
      sections.push(
        `处出来的默契（自然内化，别复述这几行）：\n${renderDisposition(entries)}`,
      );
    }
  } catch {
    /* 演化层读失败只剩冻结层 */
  }

  const text = sections.length > 0 ? `【人格】\n${sections.join("\n\n")}` : "";
  personaCache = { key: cacheKey, text };
  return text;
}

// ── 周级反思 + drift guard ────────────────────────────────────────────

const REFLECTION_INTERVAL_DAYS = 7;
const MAX_UPDATES = 6;
const MAX_REMOVALS = 2;
const MAX_ENTRIES = 12;
const MAX_KEY_LEN = 12;
const MAX_VALUE_LEN = 60;
const MAX_TRANSCRIPT_CHARS = 4000;

function readChangelogLastDate(actorId?: string): string | null {
  try {
    const raw = readFileSync(join(soulDir(actorId), CHANGELOG_FILE), "utf8").trim();
    const last = raw.split("\n").filter(Boolean).pop() ?? "";
    return /^- (\d{4}-\d{2}-\d{2})/.exec(last)?.[1] ?? null;
  } catch {
    return null;
  }
}

function daysSince(dateStr: string, now: Date): number {
  const ts = Date.parse(dateStr);
  if (!Number.isFinite(ts)) return Infinity;
  return (now.getTime() - ts) / 86_400_000;
}

/**
 * 周级反思：transcript（近期对话流水）→ LLM patch → drift guard → 落盘。
 * 门禁不过 / LLM 缺失 / 解析失败一律静默跳过（返回 reason），绝不阻塞夜间任务。
 * 冻结层只读——反思流程永不触碰 SOUL.md。
 */
export async function maybeRunSoulReflection(input: {
  /** 本次反思的账号（账号隔离：只读写该账号自己的处事层与演化日志） */
  actorId?: string;
  transcript: string;
  now?: Date;
}): Promise<{ applied: boolean; reason: string }> {
  const actorId = input.actorId?.trim() || undefined;
  const now = input.now ?? new Date();
  const lastDate = readChangelogLastDate(actorId);
  if (lastDate && daysSince(lastDate, now) < REFLECTION_INTERVAL_DAYS) {
    return { applied: false, reason: "cooldown" };
  }
  // 统一模型调用层：用该账号自己绑定的模型做周级反思（平台不兜底模型）。
  const resolved = unifiedLlmClient(actorId);
  if (!resolved || !input.transcript?.trim()) {
    return { applied: false, reason: "no-llm-or-transcript" };
  }

  ensureSeed(actorId);
  const dir = soulDir(actorId);
  const dispositionRaw = readFileSync(join(dir, DISPOSITION_FILE), "utf8");
  const current = parseDisposition(dispositionRaw);

  const system = [
    "你是 NEXTBOT 的自我梳理（周级反思）。依据本周对话，对「处事层」做渐进演化。",
    "规则：",
    "- 只能改处事层条目（默契度/玩笑尺度/共同梗等），也可新增条目（如 新雷区/最近话题）",
    "- 每条更新必须附对话证据（引用原话片段）；证据不足就别动",
    "- 幅度宁小勿大：一次最多 6 条更新、2 条移除",
    "- 一条值写一个完整短句，别堆细节清单（这些行会进每轮 prompt，长了就是复读机）",
    `只输出 JSON：{"updates":[{"key":"条目名","value":"新值","evidence":"对话原话片段"}],"removals":["条目名"]}`,
    "没有值得改的就输出空数组。",
  ].join("\n");
  const user = [
    "当前处事层：",
    renderDisposition(current),
    "",
    `本周对话（节选）：\n${input.transcript.slice(0, MAX_TRANSCRIPT_CHARS)}`,
  ].join("\n");

  const { client: openai, config: llmConfig } = resolved;
  try {
    const response = await openai.chat.completions.create({
      model: llmConfig.model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      ...bypassChatRequestExtras(),
    });
    auditChatCompletion({
      stage: "soul_store",
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      completion: response,
      model: llmConfig.model,
    });
    const content = response.choices[0]?.message?.content?.trim();
    if (!content) return { applied: false, reason: "empty-response" };
    const patch = JSON.parse(content) as {
      updates?: Array<{ key?: unknown; value?: unknown; evidence?: unknown }>;
      removals?: unknown[];
    };

    // ── drift guard（代码硬门禁，不信任模型）──
    const updates: Array<{ key: string; value: string; evidence: string }> = [];
    for (const u of patch.updates ?? []) {
      if (updates.length >= MAX_UPDATES) break;
      const key = typeof u.key === "string" ? u.key.trim().slice(0, MAX_KEY_LEN) : "";
      const value =
        typeof u.value === "string" ? truncateAtBoundary(u.value.trim(), MAX_VALUE_LEN) : "";
      const evidence = typeof u.evidence === "string" ? u.evidence.trim() : "";
      if (!key || !value || evidence.length < 6) continue;
      updates.push({ key, value, evidence });
    }
    const removals: string[] = [];
    for (const r of patch.removals ?? []) {
      if (removals.length >= MAX_REMOVALS) break;
      if (typeof r === "string" && r.trim()) removals.push(r.trim().slice(0, MAX_KEY_LEN));
    }
    if (updates.length === 0 && removals.length === 0) {
      return { applied: false, reason: "empty-patch" };
    }

    // 应用 patch（键去重：updates 后写覆盖先写；总量超限截断）
    const byKey = new Map(current.map((e) => [e.key, e.value]));
    for (const u of updates) byKey.set(u.key, u.value);
    for (const k of removals) byKey.delete(k);
    const next: DispositionEntry[] = [...byKey]
      .slice(0, MAX_ENTRIES)
      .map(([key, value]) => ({ key, value }));

    writeFileSync(join(dir, DISPOSITION_FILE), `${DISPOSITION_HEADER}\n\n${renderDisposition(next)}\n`, "utf8");

    const day = now.toISOString().slice(0, 10);
    const summary = [
      `更新:${updates.map((u) => u.key).join("、") || "无"}`,
      `移除:${removals.join("、") || "无"}`,
      updates[0] ? `证据:「${updates[0]!.evidence.slice(0, 60)}」` : "",
    ]
      .filter(Boolean)
      .join(" | ");
    const changelogPath = join(dir, CHANGELOG_FILE);
    const prevLog = existsSync(changelogPath) ? readFileSync(changelogPath, "utf8") : "# 演化日志\n";
    writeFileSync(changelogPath, `${prevLog.trimEnd()}\n- ${day} ${summary}\n`, "utf8");
    return { applied: true, reason: `updated=${updates.length} removed=${removals.length}` };
  } catch (err) {
    console.log(`[soul-store] 反思失败（静默跳过）: ${err instanceof Error ? err.message : err}`);
    return { applied: false, reason: "error" };
  }
}
