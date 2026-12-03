/**
 * 档案字段单一权威源（Profile Fact Authority）
 *
 * 背景（2026-10-09 收敛）：同一份用户档案字段（称呼/职业/居住地/技术栈/生日/
 * 公司/学历）此前同时落在 5~7 个地方，各自独立写入、各自覆盖，谁改都可能漏
 * 其它几处 —— 典型症状是「以后叫我王哥」之后界面仍显示旧称呼。收敛后的规矩：
 *
 *   权威源 = structured_facts（StructuredFactStore，字段级 + supersede 演变链）
 *   USER_PROFILE.md「基本信息」的字段行 = 权威值的**投影**（本文件负责重渲染）
 *   KV 槽位（memory_facts / memory_preferences）= 不再保存档案字段的副本
 *   （权威块已单独注入 prompt，重复保存既是 token 浪费也是漂移来源）
 *
 * 本模块只做**确定性字符串变换**（纯函数），不碰 IO —— 编排见
 * reconcileProfileFactsFromStores；这样投影规则可被单测完全覆盖。
 */

import {
  PROFILE_FIELDS,
  PROFILE_FIELD_CUES,
  canonicalFactField,
} from "../../agentic-memory/profile-field-registry.js";

/** 投影用最小事实外观（StructuredFact 的子集） */
export interface CanonicalFieldFact {
  field: string;
  value: string;
}

/** markdown 里的一个「字段：值」行 */
export interface ParsedFieldLine {
  label: string;
  value: string;
}

/**
 * 字段标签归一：把「用户称呼 / 我的称呼 / 称呼 / 职业相关 / 职业」这类写法
 * 收敛到标准档案字段；不是档案字段返回 ""（如「常用语言」「回复偏好」）。
 */
export function profileFieldOfLabel(label: string): string {
  const raw = label.trim();
  if (!raw) return "";
  if (PROFILE_FIELDS.includes(canonicalFactField(raw))) return canonicalFactField(raw);
  // 去常见前后缀再试：用户称呼→称呼、职业相关→职业、居住地（城市）→居住地
  const stripped = raw
    .replace(/^(?:用户|我的|我|本人|当前)/, "")
    .replace(/(?:相关|信息|情况|是|的)$/, "")
    .replace(/[（(].*?[)）]/g, "")
    .trim();
  const c2 = canonicalFactField(stripped);
  if (PROFILE_FIELDS.includes(c2)) return c2;
  // 前缀包含：职业相关 / 称呼与礼仪 → 取首个匹配的标准字段
  for (const f of PROFILE_FIELDS) {
    if (raw.startsWith(f) || (stripped && stripped.startsWith(f))) return f;
  }
  return "";
}

/** 解析「- 称呼：王哥」为 { label, value }；非「字段：值」行返回 null */
export function parseFieldLine(line: string): ParsedFieldLine | null {
  const body = line.replace(/^\s*[-*+]\s*/, "").trim();
  if (!body) return null;
  const m = /^([^：:]{1,16})[：:]\s*(.+)$/.exec(body);
  if (!m) return null;
  return { label: m[1]!.trim(), value: m[2]!.trim() };
}

/** 权威渲染：档案字段行（markdown 列表项） */
export function renderCanonicalLine(fact: CanonicalFieldFact): string {
  return `- ${fact.field}：${fact.value}`;
}

/** 取「权威字段 → 值」映射（同字段重复时首个生效） */
export function canonicalFieldMap(
  facts: readonly CanonicalFieldFact[],
): Map<string, string> {
  const map = new Map<string, string>();
  for (const f of facts) {
    const field = canonicalFactField(f.field);
    const value = f.value?.trim();
    if (!field || !value || !PROFILE_FIELDS.includes(field)) continue;
    if (!map.has(field)) map.set(field, value);
  }
  return map;
}

function stripListPrefix(line: string): string {
  return line.replace(/^\s*[-*+]\s*/, "");
}

/** 投影落点：档案字段 → 目标 section 标题（2026-12-02 居住地独立成块） */
const LOCATION_FIELDS = new Set<string>(["居住地"]);
const SECTION_FOR_FIELD = (field: string): string =>
  LOCATION_FIELDS.has(field) ? "居住与位置" : "基本信息";

/** section 标题 → 字段桶（渲染时按 section 分组替换） */
function bucketBySection(
  fields: Iterable<string>,
): Map<string, string[]> {
  const buckets = new Map<string, string[]>();
  for (const f of fields) {
    const title = SECTION_FOR_FIELD(f);
    const list = buckets.get(title) ?? [];
    list.push(f);
    buckets.set(title, list);
  }
  return buckets;
}

/**
 * USER_PROFILE.md 投影：把档案字段行替换为权威值，按字段落点分区处理。
 *
 * - 同一字段的多个别名行（称呼 / 用户称呼）合并成**一行**权威行；
 * - 行内历史注解（「称呼：王哥；也曾使用"王king"」）被清掉——演变链归权威库；
 * - 插入位置沿用该 section 内首个被替换行的位置，保持已有行序；
 * - 「居住与位置」section 缺失但权威库有居住地时，自动补建该 section
 *   （紧随「基本信息」之后；基本信息也不存在时落到文末）；
 * - 权威库没有的字段（无 fact）保持原样，不擅自删用户可见内容；
 * - facts 为空 → 原样返回（零注入）。
 */
export function projectProfileMarkdown(
  md: string,
  facts: readonly CanonicalFieldFact[],
  forgottenFields: readonly string[] = [],
): string {
  const canon = canonicalFieldMap(facts);
  const forgotten = new Set(forgottenFields.map(canonicalFactField));
  if (canon.size === 0 && !forgotten.size) return md;

  const relevant = new Set<string>([...canon.keys(), ...forgotten]);
  // Explicitly forgotten fields can survive in legacy/misplaced sections.
  // Deletion follows the field identity, not today's presentation layout.
  const lines = md.split("\n").filter((line) => {
    const parsed = parseFieldLine(line);
    const field = parsed ? profileFieldOfLabel(parsed.label) : "";
    return !field || !forgotten.has(field) || canon.has(field);
  });

  let out = lines;
  for (const [title, fields] of bucketBySection(relevant)) {
    out = projectSectionFields(out, title, fields, canon, forgotten, {
      // 居住与位置缺失时插在「基本信息」之后——按**当前**行号探测（前面的
      // 分组投影会改变行数），不能用进场时的旧行号。
      afterSectionTitle: title === "居住与位置" ? "基本信息" : null,
    });
  }
  return out.join("\n");
}

/**
 * 单个 section 的字段行投影。section 不存在且桶里确有权威字段时补建
 * （afterSectionTitle 给出锚点：插在该 section 之后；锚点缺失落文末）。
 */
function projectSectionFields(
  lines: string[],
  title: string,
  fields: readonly string[],
  canon: ReadonlyMap<string, string>,
  forgotten: ReadonlySet<string>,
  opts: { afterSectionTitle: string | null },
): string[] {
  const sectionFields = new Set<string>(fields);
  const bounds = sectionBounds(lines, title);
  if (!bounds) {
    const authoritativelyMissing = fields.some((f) => canon.has(f));
    if (!authoritativelyMissing) return lines;
    const heading = `## ${title}`;
    const block = [heading, "", ...fields.filter((f) => canon.has(f)).map((f) =>
      renderCanonicalLine({ field: f, value: canon.get(f)! }),
    ), ""];
    const at = opts.afterSectionTitle
      ? (sectionBounds(lines, opts.afterSectionTitle)?.end ?? lines.length)
      : lines.length;
    const withBlank = at > 0 && lines[at - 1]?.trim() !== "" ? ["", ...block] : block;
    return [...lines.slice(0, at), ...withBlank, ...lines.slice(at)];
  }

  const { start, end } = bounds;
  const kept: string[] = [];
  let insertAt = -1;
  for (let i = start; i < end; i++) {
    const line = lines[i]!;
    const parsed = parseFieldLine(line);
    const field = parsed ? profileFieldOfLabel(parsed.label) : "";
    if (field && sectionFields.has(field) && (canon.has(field) || forgotten.has(field))) {
      if (insertAt < 0) insertAt = kept.length;
      continue; // 该字段行由权威投影替代
    }
    kept.push(line);
  }
  if (insertAt < 0) insertAt = 0;

  // 稳定顺序：按标准字段表顺序渲染（称呼 → 职业 → 居住地 …）
  const authoritative = PROFILE_FIELDS.filter((f) => canon.has(f) && sectionFields.has(f)).map((f) =>
    renderCanonicalLine({ field: f, value: canon.get(f)! }),
  );

  const rebuilt = [...kept.slice(0, insertAt), ...authoritative, ...kept.slice(insertAt)];
  return [...lines.slice(0, start), ...rebuilt, ...lines.slice(end)];
}

/** 定位 markdown `## 标题` section 的内容行区间 [start, end) */
export function sectionBounds(
  lines: readonly string[],
  title: string,
): { start: number; end: number } | null {
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (t === `## ${title}` || t === `## ${title} ` || t.startsWith(`## ${title}`)) {
      start = i + 1;
      break;
    }
  }
  if (start < 0) return null;
  let end = lines.length;
  for (let i = start; i < lines.length; i++) {
    if (lines[i]!.trim().startsWith("## ")) {
      end = i;
      break;
    }
  }
  return { start, end };
}

/**
 * 每个档案字段的「显式线索词」定义已收到 profile-field-registry（单一判据源）。
 * 本模块只消费，不再本地维护一份——否则新增字段时这里必漏。
 */
const COPY_LINE_MAX_CHARS = 60;

/** 「我是 X / 我叫 X / 叫我 X」式自称——用于按“值”识别陈旧称呼副本 */
const SELF_CLAIM_RE = /^(?:我(?:是|叫|名字叫)|叫我)/;

/**
 * 判断一条 KV 记忆行是否为某个「已有权威值」的档案字段副本。
 * 两条判据（取或）：
 *   1) 行内出现该字段的显式线索词，且行足够短（是短断言而非长段落）；
 *   2) 行是「我是X/我叫X」式自称，且 X 命中了该字段的**已知值**（含历史值）——
 *      这条专门治「改了称呼后别处还留着旧值」（"我是王king"）。
 */
export function isProfileFieldCopyLine(
  line: string,
  fields: ReadonlySet<string>,
  knownValues?: ReadonlyMap<string, readonly string[]>,
): boolean {
  const text = stripListPrefix(line).replace(/^\[[^\]]+\]\s*(\[[^\]]+\]\s*)?/, "").trim();
  if (!text || text.length > COPY_LINE_MAX_CHARS) return false;
  const parsed = parseFieldLine(text);
  if (parsed) {
    const f = profileFieldOfLabel(parsed.label);
    if (f && fields.has(f)) return true;
  }
  for (const field of fields) {
    const cues = PROFILE_FIELD_CUES[field];
    if (cues?.some((cue) => text.includes(cue))) return true;
  }
  if (SELF_CLAIM_RE.test(text) && knownValues) {
    for (const field of fields) {
      for (const value of knownValues.get(field) ?? []) {
        if (value.length >= 2 && text.includes(value)) return true;
      }
    }
  }
  return false;
}

/**
 * 解析**已渲染**的结构化事实块 → 字段 → 当前值。
 *
 * 只认「当前值」形态的行：`- 字段：值（登记时间…）`。
 *   - 〔历史〕/〔计划〕/〔原计划〕形态的行**不算**当前值——那不是现状，
 *     画像里的对应行不能因此被当成副本删掉（否则「以前住杭州」会被误伤）；
 *   - 值取第一个全角括号之前的内容（「此前」注解、登记时间都在括号里）。
 *
 * 这份映射是「画像里的行是不是重复」的**唯一判据**：只有当另一块确实渲染
 * 了这个字段，才允许把画像里的同一字段行剔除。判据缺失 → 一律保留。
 */
export function parseRenderedFactBlock(
  renderedBlock: string | undefined | null,
): Map<string, string> {
  const map = new Map<string, string>();
  if (!renderedBlock) return map;
  for (const raw of renderedBlock.split("\n")) {
    const parsed = parseFieldLine(raw);
    if (!parsed) continue;
    const field = profileFieldOfLabel(parsed.label);
    if (!field || map.has(field)) continue;
    const rest = parsed.value.trim();
    if (!rest || rest.startsWith("〔")) continue; // 〔历史〕/〔计划〕不是现状
    const value = rest.split("（")[0]!.trim();
    if (!value) continue;
    map.set(field, value);
  }
  return map;
}

/**
 * 剔除画像正文里的档案字段副本行（prompt 渲染层专用，纯函数）。
 *
 * USER_PROFILE.md 的「字段：值」行是 structured_facts 的**投影**。当档案
 * 字段块（【用户档案·结构化事实】）已经渲染了同一个字段时，画像里的那一行
 * 就是同一份数据的第二次渲染——「王哥」在三处重复就是这么来的。
 *
 * 剔除判据（2026-11-13 收紧，回应「称呼：王哥 剔掉了」的质疑）：
 *   1. **必须确认另一块真的渲染了这个字段**（parseRenderedFactBlock 有它）。
 *      没渲染 → 画像行保留。这条是防丢信息的底线：结构化块每轮按需注入，
 *      字段数超限时会被截断，若只看「本轮白名单」就删画像行，那个字段会
 *      在本轮**彻底消失**（称呼就是这么丢过一次）。
 *   2. 确认渲染后：值逐字相同 → 纯副本，剔；值不同 → 画像是陈旧副本，
 *      权威块带的是当前值，剔掉陈旧行（否则同一字段两个值进 prompt，
 *      模型可能喊错称呼）。
 *
 * 兜底：没有任何字段被确认渲染时，一个字都不删（宁可重复，不可丢失）。
 *
 * @param renderedBlock 本轮实际注入的结构化事实块原文。
 */
export function stripProfileFactDuplicateLines(
  profileText: string,
  renderedBlock?: string | null,
): { text: string; removed: number; staleRemoved: number } {
  const empty = { text: profileText, removed: 0, staleRemoved: 0 };
  if (!profileText) return empty;
  const rendered = parseRenderedFactBlock(renderedBlock);
  if (rendered.size === 0) return empty;

  const kept: string[] = [];
  let removed = 0;
  let staleRemoved = 0;
  for (const raw of profileText.split("\n")) {
    const parsed = parseFieldLine(raw);
    if (parsed) {
      const field = profileFieldOfLabel(parsed.label);
      const current = field ? rendered.get(field) : undefined;
      if (current !== undefined) {
        removed += 1;
        if (current !== parsed.value) staleRemoved += 1;
        continue;
      }
    }
    kept.push(raw);
  }
  return { text: kept.join("\n"), removed, staleRemoved };
}

/**
 * 画像注入门控（2026-11-18 根修）：身份事实行只在权威块本轮确实注入该字段时保留。
 *
 * 事故：USER_PROFILE.md 全文每轮无条件注入（称呼/居住地/年龄…），用户只问
 * 「记得我叫什么吗」，模型把画像里所有身份字段连同历史回答一起倒出来。
 * 画像里的「字段：值」行本来就是 structured_facts 的投影——投影不该比权威源
 * 更常驻。现在按字段白名单过滤：
 *   - 身份字段行（称呼/姓名/年龄/居住地…）：字段在本轮结构化事实块已渲染
 *     （即 T2 字面命中 / T3 语义命中 / 称呼恒带）才保留；
 *   - 非身份行（兴趣、沟通偏好、备注等自由描述）：传了 query 时只保留与
 *     用户原话有词面相关的行；query 缺省（面板/程序调用）才原样保留。
 * 空 section 连标题一起丢弃，避免 prompt 里留下空壳。
 */
export function gateProfileMarkdownForPrompt(
  profileText: string | undefined | null,
  opts: { injectedFactFields: ReadonlySet<string>; query?: string },
): string | undefined {
  const text = (profileText ?? "").trim();
  if (!text) return undefined;

  // 自由文本行的 query 相关性（2-gram / 英文词）。query 缺省时保持旧行为：
  // 非身份行全保留（面板/测试/程序调用）。
  const q = (opts.query ?? "").replace(/\s+/g, "").toLowerCase();
  const grams = new Set<string>();
  if (q) {
    for (let i = 0; i + 2 <= q.length; i++) grams.add(q.slice(i, i + 2));
    for (const term of q.match(/[a-z0-9]{3,}/g) ?? []) grams.add(term);
  }
  const lineMatchesQuery = (line: string): boolean => {
    if (grams.size === 0) return true;
    const lower = line.toLowerCase();
    for (const gram of grams) {
      if (lower.includes(gram)) return true;
    }
    return false;
  };

  const filtered: Array<string | null> = text.split("\n").map((raw) => {
    // 标题恒留；引用元信息（> 更新于/用户标识）不参与注入
    if (raw.trim().startsWith("# ")) return raw;
    if (raw.trim().startsWith(">")) return null;
    const parsed = parseFieldLine(raw);
    const field = parsed ? profileFieldOfLabel(parsed.label) : "";
    if (field) {
      // 身份字段行：本轮权威块没注入 → 投影退场
      return opts.injectedFactFields.has(field) ? raw : null;
    }
    // 兴趣/沟通偏好/备注等自由文本：只有与本轮问题相关才注入
    return lineMatchesQuery(raw) ? raw : null;
  });

  const out: string[] = [];
  for (let i = 0; i < filtered.length; i++) {
    const line = filtered[i];
    if (line !== null && line.trim().startsWith("## ")) {
      // section 内没有可保留内容 → 连标题一起丢
      let j = i + 1;
      let hasContent = false;
      while (j < filtered.length) {
        const next = filtered[j];
        if (next !== null && next.trim().startsWith("## ")) break;
        if (next !== null && next.trim()) hasContent = true;
        j++;
      }
      if (!hasContent) {
        i = j - 1;
        continue;
      }
    }
    if (line !== null) out.push(line);
  }
  return out.join("\n").trim() || undefined;
}

/**
 * 受管画像行写入/更新/删除（如「常去地点：A、B、C」）。
 *
 * 为什么放画像而不是 prompt 动态块（2026-11-19）：常去地点是长期画像事实，
 * 不该占一个专门常驻块 + 进程缓存。写进画像后由 gateProfileMarkdownForPrompt
 * 按 query 词面相关性决定本轮是否注入——这正是「按需召回」。
 *
 * 落点优先「兴趣与习惯」，其次「备注」；都没有时补一个「兴趣与习惯」section。
 * value 为空表示删除该受管行。无变化时返回原字符串（调用方可据此跳过写盘）。
 */
export function upsertManagedProfileLine(
  md: string,
  label: string,
  value: string | null,
): string {
  const lines = md.replace(/\r\n/g, "\n").split("\n");
  const prefix = `- ${label}：`;
  for (const title of ["兴趣与习惯", "备注"]) {
    const bounds = sectionBounds(lines, title);
    if (!bounds) continue;
    const { start, end } = bounds;
    let existing = -1;
    for (let i = start; i < end; i++) {
      if (lines[i]!.trim().startsWith(prefix)) {
        existing = i;
        break;
      }
    }
    if (value == null) {
      if (existing < 0) return md;
      lines.splice(existing, 1);
      return lines.join("\n");
    }
    if (existing >= 0) {
      lines[existing] = `- ${value}`;
      return lines.join("\n");
    }
    // 插到 section 内最后一个列表项之后；没有列表项就紧跟标题。
    let insertAt = start;
    for (let i = start; i < end; i++) {
      if (lines[i]!.trim().startsWith("- ")) insertAt = i + 1;
    }
    lines.splice(insertAt, 0, `- ${value}`);
    return lines.join("\n");
  }
  if (value == null) return md;
  return `${md.trimEnd()}\n\n## 兴趣与习惯\n\n- ${value}\n`;
}

/* ─────────────────────────── 编排（IO） ─────────────────────────── */

export interface ProfileAuthorityDeps {
  forgottenFields?: readonly string[];
  profileStore: {
    read(actorId: string): Promise<string>;
    write(actorId: string, content: string): Promise<void>;
  };
  /**
   * 唯一落盘口（2026-12-02）。给出时经它提交（串行 + 越权校验 + 写后钩子）；
   * 缺省时退回直写 profileStore——仅供未装配 commit 的脚本/测试使用。
   */
  commitProfile?: (
    actorId: string,
    mutate: () => string,
    writer: string,
  ) => Promise<{ changed: boolean }>;
  factStore: {
    getActiveFacts(actorId: string): readonly CanonicalFieldFact[];
    /** 该字段的全部已知值（当前 + 历史）；缺省则不启用陈旧值识别 */
    getAllValuesForField?(actorId: string, field: string): readonly string[];
  } | null;
  memorySync?: {
    getSnapshot(actorId: string, keys?: string[]): { revision: number; entries: Record<string, unknown> };
    setEntry(actorId: string, key: string, value: unknown): void;
  } | null;
  /**
   * 画像全文的 KV 副本键（缺省 user_profile）。该键必须与 USER_PROFILE.md 同步——
   * 否则画像投影后 KV 里还留着旧全文，又是「一处一个样」。
   */
  profileKvKey?: string | null;
}

export interface ProfileAuthorityReport {
  actorId: string;
  /** 权威库中的档案字段（投影依据） */
  fields: Record<string, string>;
  profileChanged: boolean;
  /** 是否清掉了存量的 KV user_profile 全文副本（一次性迁移，幂等） */
  legacyProfileKvCleared: boolean;
}

/**
 * 一次收敛：把 USER_PROFILE.md 的档案字段行重渲染为权威投影，并清掉 KV 里
 * 存量的画像全文副本。幂等——无变化不写盘。
 *
 * 注意：调用方需保证与该 actor 画像的其它写操作串行（聚合器用 runSerialized）。
 */
export async function reconcileProfileFactsFromStores(
  actorId: string,
  deps: ProfileAuthorityDeps,
): Promise<ProfileAuthorityReport> {
  const facts = deps.factStore?.getActiveFacts(actorId) ?? [];
  const canon = canonicalFieldMap(facts);

  let profileChanged = false;
  if (canon.size > 0 || deps.forgottenFields?.length) {
    const mdRaw = await deps.profileStore.read(actorId);
    const md = mdRaw.trim();
    // 首尾空白归一：UserProfileStore.write 落盘时会 trim，比较/存储必须同口径，
    // 否则每次收敛都判定「有变化」，幂等性破产。
    const next = projectProfileMarkdown(md, facts, deps.forgottenFields).trim();
    if (next !== md) {
      // 2026-12-02 收口：经唯一落盘口提交（串行 + 越权校验），
      // 不再直写 profileStore——否则它与聚合器/个人化服务交叉写会丢更新。
      if (deps.commitProfile) {
        const result = await deps.commitProfile(actorId, () => next, "ProfileFactAuthority");
        profileChanged = result.changed;
      } else {
        await deps.profileStore.write(actorId, next);
        profileChanged = true;
      }
    }
  }

  // 2026-11-12 权威源收敛：画像全文只以 USER_PROFILE.md 为准，不再往 KV 写副本。
  // 此前 `user_profile` 键与 md 逐字节相同（实测 392/393 字符），是纯粹的冗余副本：
  // 读侧直接从 md 实时投影（见 PromptContextBuilder）；`profileKvKey` 仅用于
  // 下面的存量副本清理。

  // 顺带清掉存量副本：老实例升级后 KV 里可能还留着上一次同步的全文，必须一并作废，
  // 否则「读到旧副本」的风险窗口仍然存在（幂等：空了就不再写）。
  // 2026-11-13：memory_facts / memory_preferences 的 KV 槽位已整体退役
  // （键清空、写方全删），这里的槽位副本清理随之移除。
  let legacyProfileKvCleared = false;
  const legacyKey = deps.profileKvKey === null ? null : (deps.profileKvKey ?? "user_profile");
  if (deps.memorySync && legacyKey) {
    const { entries } = deps.memorySync.getSnapshot(actorId, [legacyKey]);
    const current = typeof entries[legacyKey] === "string" ? (entries[legacyKey] as string) : "";
    if (current.trim()) {
      deps.memorySync.setEntry(actorId, legacyKey, "");
      legacyProfileKvCleared = true;
    }
  }

  return {
    actorId,
    fields: Object.fromEntries(canon),
    profileChanged,
    legacyProfileKvCleared,
  };
}
