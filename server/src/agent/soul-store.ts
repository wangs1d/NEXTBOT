/**
 * 人格正文（soul-store，单一人格出口）。
 *
 * 只有一层：冻结层 = 仓库文档 agent/SOUL.md（唯一来源，人工编辑，本模块只读不写）。
 *   - 路径优先级 AGENT_SOUL_PATH → <服务根>/agent/SOUL.md（装机随包）→
 *     <服务根>/../agent/SOUL.md（开发态与云端仓库布局）。
 *   - 账号可改时复制到 <数据根>/profile/soul/actors/<actor>/SOUL.md（按账号隔离）。
 *
 * 2026-12-31 拍板：人格块里不再有任何「处事层 / 从记忆动态演化出来的设定」。
 * 记忆、画像、理解都属于记忆板块，不得改写人设；称呼归用户画像，人设块只保留
 * 名字自我认知 + SOUL.md 正文 + 称呼行。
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

import { getDataDir } from "../config/data-dir.js";
import { serverRoot } from "../config/paths.js";

/** 旧单人部署的全局桶（profile/soul 根目录）只作目录祖基，多账号下一律落到 actors/<actor>/。 */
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
 * 账号人格目录：
 * - 带 actorId → profile/soul/actors/<actor>/（该账号独有，身份/人格不得跨账号）
 * - 不带 actorId → 匿名桶 actors/_no_actor/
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

/**
 * 冻结层 SOUL.md 的解析：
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

export type PersonaPromptInput = {
  /** 哪个账号的人格（账号隔离：SOUL 副本一律按 actor 分目录） */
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
 * 唯一的【人格】块：名字自我认知 + 冻结层正文 + 称呼行。
 * 冻结层正文里的 {{AGENT_NAME}} 按用户起的名字替换；用户没起名时含占位符的句子整句不显示（不回落产品名）。
 * 全空返回空串（零注入）。mtime 为缓存键，文件一动即重算。
 */
export function buildPersonaPrompt(input: PersonaPromptInput = {}): string {
  const actorId = input.actorId?.trim() || undefined;
  const soulPath = resolveSoulDocPath(actorId);
  let soulStamp = 0;
  try {
    if (soulPath) soulStamp = statSync(soulPath).mtimeMs;
  } catch {
    return "";
  }
  const alias = input.userAlias?.trim() ?? "";
  const identityLine = input.identityLine?.trim() ?? "";
  const selfName = input.selfName?.trim() ?? "";
  const cacheKey = `${actorId ?? ""}|${soulStamp}|${alias}|${identityLine}|${selfName}`;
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

  const text = sections.length > 0 ? `【人格】\n${sections.join("\n\n")}` : "";
  personaCache = { key: cacheKey, text };
  return text;
}
