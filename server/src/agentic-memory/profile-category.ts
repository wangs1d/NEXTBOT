/**
 * 画像分格（读侧派生，统一权威源）：Agent 语义归类 + 统一落位。
 *
 * 背景（2026-12-25）：
 *   1. 之前手机端用关键词表（`家 / 公司 / 别 …`）在前端猜每条画像属于哪个格子，
 *      抽象说法（「钱花在刀刃上」「别人借的钱一定写清」）经常分错，而且每加一种
 *      说法就要补词表。这里把分格收归 Agent 语义判断：每条画像交给当前账号绑定
 *      的模型归到 5 个格子之一，结果按条目内容缓存到账号画像目录的 sidecar
 *      （profile-categories.json），同一内容不再重复计费；模型不可用/调用失败时
 *      只做「字段/分区 → 格子」的结构化降级，不猜文本词。
 *   2. 「最近新学到」与「我了解他的」曾经是两份各自过滤的列表，同一条画像会
 *      在两个地方各出现一次。现在由 assignProfileSlots 在服务端一次性裁决每条
 *      画像的唯一落位（slot）：alias / sprout / profile / archived / suppressed，
 *      前端只按 slot 渲染，不再各自猜 isNew / 是否过期。
 *
 * 约束：分类缓存是派生缓存，丢失可重建；缓存读写失败绝不影响读模型。
 */

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { writeTextAtomic } from "../storage/atomic-text.js";
import { UserProfileStore } from "../services/user-personalization/user-profile-store.js";

/** 画像 5 个格子（与手机端档案格一一对应；「其他」兜底）。 */
export const PROFILE_CATEGORIES = ["居住与位置", "兴趣与习惯", "沟通偏好", "备注与边界", "其他"] as const;
export type ProfileCategory = (typeof PROFILE_CATEGORIES)[number];
const CATEGORY_SET = new Set<string>(PROFILE_CATEGORIES);

/** 每条画像的唯一落位（前端只按它渲染，不再各自判断新旧/过期/称呼）。 */
export type ProfileSlot = "alias" | "sprout" | "profile" | "archived" | "suppressed";

export interface ProfileSlotInput {
  id: string;
  text: string;
  field?: string;
  topic?: string;
  section?: string;
  sectionTitle?: string;
  sourceType: string;
  sensitivity: string;
  pinned: boolean;
  suppressed: boolean;
  isNew: boolean;
  freshness?: string;
  lastConfirmedAt?: string | null;
}

/** 称呼只在封面展示：命中 field/topic/section 标记或以「称呼」开头。 */
export function isAliasProfileItem(
  item: Pick<ProfileSlotInput, "field" | "topic" | "section" | "sectionTitle" | "text">,
): boolean {
  const hay = `${item.field ?? ""} ${item.topic ?? ""} ${item.section ?? ""} ${item.sectionTitle ?? ""}`;
  if (hay.includes("称呼") || hay.toLowerCase().includes("alias")) return true;
  return item.text.trim().startsWith("称呼");
}

/**
 * 统一落位（服务端唯一裁决）：
 *   - alias：称呼（封面用）；
 *   - suppressed：用户「暂不使用」；
 *   - sprout：近 7 天新学到、稳定、未被固定（最多 maxSprout 条，按最近确认时间倒序）；
 *   - archived：动态衰减到 cold/archive 的旧记录；
 *   - profile：其余进档案格。
 * sprout 与 profile 互斥：一条画像只在其中一处出现。
 */
export function assignProfileSlots(
  items: readonly ProfileSlotInput[],
  opts?: { maxSprout?: number },
): Map<string, ProfileSlot> {
  const maxSprout = opts?.maxSprout ?? 12;
  const out = new Map<string, ProfileSlot>();
  const sproutCandidates: ProfileSlotInput[] = [];
  for (const item of items) {
    if (isAliasProfileItem(item)) {
      out.set(item.id, "alias");
      continue;
    }
    if (item.suppressed) {
      out.set(item.id, "suppressed");
      continue;
    }
    const sproutEligible =
      item.isNew &&
      !item.pinned &&
      item.sensitivity === "normal" &&
      item.sourceType === "user_text";
    if (sproutEligible) {
      sproutCandidates.push(item);
      continue;
    }
    if (item.freshness === "cold" || item.freshness === "archive") {
      out.set(item.id, "archived");
      continue;
    }
    out.set(item.id, "profile");
  }
  sproutCandidates.sort((a, b) =>
    String(b.lastConfirmedAt ?? "").localeCompare(String(a.lastConfirmedAt ?? "")),
  );
  for (let i = 0; i < sproutCandidates.length; i++) {
    out.set(sproutCandidates[i]!.id, i < maxSprout ? "sprout" : "profile");
  }
  return out;
}

/* ───────────────────────── Agent 语义归类 ───────────────────────── */

export interface ProfileCategoryInput {
  /** 调用方条目标识（查询结果按它回填）。 */
  key: string;
  text: string;
  field?: string;
  /** 分区标题（中文，如「兴趣与习惯」「基本信息」），仅作模型上下文与降级提示。 */
  section?: string;
}

export interface ProfileCategoryLlmClient {
  chat: {
    completions: {
      create(args: {
        model: string;
        temperature: number;
        response_format?: { type: "json_object" };
        messages: Array<{ role: string; content: string }>;
      }): Promise<{ choices?: Array<{ message?: { content?: string | null } }> }>;
    };
  };
}

const CACHE_FILENAME = "profile-categories.json";
const BATCH_SIZE = 40;
const MAX_CLASSIFY_PER_CALL = 80;

let overrideCachePath: string | null = null;

/** 测试注入独立缓存路径；传 null 恢复默认（与画像文件同目录）。 */
export function configureProfileCategoryCache(options: { filePath?: string } | null): void {
  overrideCachePath = options?.filePath ?? null;
}

export function profileCategoryCachePath(actorId: string): string {
  return (
    overrideCachePath ??
    join(dirname(new UserProfileStore().profilePath(actorId)), CACHE_FILENAME)
  );
}

type CacheFile = Record<string, { category: ProfileCategory; at: string }>;

function cacheKeyOf(input: Pick<ProfileCategoryInput, "text" | "field">): string {
  return `${(input.field ?? "").trim()}:${input.text.replace(/\s+/g, "").trim()}`;
}

const CLASSIFIER_SYSTEM = [
  "你是用户画像条目的归类器：把每条画像条目归到下面五个格子中唯一一个。",
  "格子定义：",
  "- 居住与位置：住在哪里、老家/籍贯、工作或上学的地点、常去的地方等地点性信息；",
  "- 兴趣与习惯：爱好、喜欢/讨厌的东西、饮食口味、宠物、日常作息与生活习惯、生活偏好；",
  "- 沟通偏好：希望对方怎么说话、回答风格（简短/详细/直接）、称呼方式、交流习惯；",
  "- 备注与边界：禁忌话题、雷区、不要做的事、原则底线、需要额外留意的注意事项；",
  "- 其他：以上都不属于，或信息不足以判断。",
  "要求：按语义理解真实含义，不要只看字面词；抽象、委婉、比喻、口语化的说法要按它实际在说哪类事来归；",
  "一条只能选一个格子，拿不准就归「其他」。",
  '只输出 JSON：{"items":[{"i":0,"c":"兴趣与习惯"}]}，i 是条目编号，c 必须是上面五个类别名之一。',
].join("\n");

function parseClassifierOutput(
  raw: string,
  batch: readonly ProfileCategoryInput[],
): Map<string, ProfileCategory> {
  const out = new Map<string, ProfileCategory>();
  const cleaned = raw.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return out;
  }
  const items = (parsed as { items?: unknown })?.items;
  if (!Array.isArray(items)) return out;
  for (const row of items) {
    if (!row || typeof row !== "object") continue;
    const r = row as { i?: unknown; index?: unknown; c?: unknown; category?: unknown };
    const idx = Number(r.i ?? r.index);
    const category = String(r.c ?? r.category ?? "").trim();
    if (!Number.isInteger(idx) || idx < 0 || idx >= batch.length) continue;
    if (!CATEGORY_SET.has(category)) continue;
    out.set(batch[idx]!.key, category as ProfileCategory);
  }
  return out;
}

async function classifyBatch(
  client: ProfileCategoryLlmClient,
  model: string,
  batch: readonly ProfileCategoryInput[],
): Promise<Map<string, ProfileCategory>> {
  const lines = batch
    .map((item, i) => {
      const tags = [item.field ? `[${item.field}]` : "", item.section ? `（${item.section}）` : ""]
        .filter(Boolean)
        .join("");
      return `${i}. ${tags}${item.text}`;
    })
    .join("\n");
  const messages = [
    { role: "system", content: CLASSIFIER_SYSTEM },
    { role: "user", content: `待归类条目：\n${lines}` },
  ];
  let response: { choices?: Array<{ message?: { content?: string | null } }> };
  try {
    response = await client.chat.completions.create({
      model,
      temperature: 0,
      response_format: { type: "json_object" },
      messages,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/400|response_format|json_object/i.test(msg)) {
      response = await client.chat.completions.create({ model, temperature: 0, messages });
    } else {
      throw err;
    }
  }
  const raw = response.choices?.[0]?.message?.content?.trim() ?? "";
  return raw ? parseClassifierOutput(raw, batch) : new Map<string, ProfileCategory>();
}

const SECTION_FALLBACK: Record<string, ProfileCategory> = {
  居住与位置: "居住与位置",
  location: "居住与位置",
  兴趣与习惯: "兴趣与习惯",
  interest: "兴趣与习惯",
  沟通偏好: "沟通偏好",
  communication: "沟通偏好",
  备注: "备注与边界",
  备注与边界: "备注与边界",
  note: "备注与边界",
};

const FIELD_FALLBACK: Record<string, ProfileCategory> = {
  居住地: "居住与位置",
  公司: "居住与位置",
  公司地点: "居住与位置",
  办公地点: "居住与位置",
  学校: "居住与位置",
  毕业院校: "居住与位置",
  专业: "居住与位置",
  爱好: "兴趣与习惯",
  喜好: "兴趣与习惯",
  习惯: "兴趣与习惯",
  出门准备: "兴趣与习惯",
  宠物: "兴趣与习惯",
  宠物昵称: "兴趣与习惯",
  喜欢: "兴趣与习惯",
  不喜欢: "兴趣与习惯",
  忌口: "兴趣与习惯",
  技术栈: "兴趣与习惯",
  沟通偏好: "沟通偏好",
  禁忌话题: "备注与边界",
  备注: "备注与边界",
};

/** 模型不可用时的结构化降级：仅按分区/字段名映射，不猜文本词。 */
export function fallbackProfileCategory(
  input: Pick<ProfileCategoryInput, "field" | "section">,
): ProfileCategory {
  const section = (input.section ?? "").trim();
  if (section && SECTION_FALLBACK[section]) return SECTION_FALLBACK[section]!;
  const field = (input.field ?? "").trim();
  if (field && FIELD_FALLBACK[field]) return FIELD_FALLBACK[field]!;
  return "其他";
}

/**
 * 批量语义归类：命中缓存直接返回；未命中的条目交给账号绑定模型，成功结果
 * 写缓存；模型不可用或调用失败时回落结构化降级。永不抛错。
 */
export async function classifyProfileCategories(
  actorId: string,
  inputs: readonly ProfileCategoryInput[],
  opts?: { client?: ProfileCategoryLlmClient; model?: string; now?: Date },
): Promise<Map<string, ProfileCategory>> {
  const result = new Map<string, ProfileCategory>();
  if (inputs.length === 0) return result;

  const cachePath = profileCategoryCachePath(actorId);
  const cache: CacheFile = {};
  try {
    const parsed = JSON.parse(await readFile(cachePath, "utf8"));
    if (parsed && typeof parsed === "object") {
      for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
        const row = value as { category?: unknown; at?: unknown } | null;
        if (row && typeof row === "object" && CATEGORY_SET.has(String(row.category))) {
          cache[key] = { category: row.category as ProfileCategory, at: String(row.at ?? "") };
        }
      }
    }
  } catch {
    /* 缓存不存在或损坏：按未命中处理 */
  }

  const resolvedByKey = new Map<string, ProfileCategory>();
  const pendingByKey = new Map<string, ProfileCategoryInput>();
  for (const input of inputs) {
    const ck = cacheKeyOf(input);
    const hit = cache[ck];
    if (hit) {
      resolvedByKey.set(ck, hit.category);
      continue;
    }
    if (!pendingByKey.has(ck)) pendingByKey.set(ck, input);
  }

  let llmAdded = false;
  let client: ProfileCategoryLlmClient | undefined = opts?.client;
  let model = opts?.model ?? "";
  const pending = [...pendingByKey.values()].slice(0, MAX_CLASSIFY_PER_CALL);
  if (pending.length > 0) {
    if (!client) {
      try {
        const llm = await import("../external-model/unified-llm.js");
        const resolved = llm.unifiedLlmClient(actorId);
        if (resolved) {
          client = resolved.client as unknown as ProfileCategoryLlmClient;
          model = model || resolved.config.model;
        }
      } catch {
        /* 无可用模型：走结构化降级 */
      }
    }
    if (client) {
      for (let i = 0; i < pending.length; i += BATCH_SIZE) {
        const batch = pending.slice(i, i + BATCH_SIZE);
        try {
          const got = await classifyBatch(client, model, batch);
          const at = (opts?.now ?? new Date()).toISOString();
          for (const item of batch) {
            const ck = cacheKeyOf(item);
            const category = got.get(item.key);
            if (!category) continue;
            resolvedByKey.set(ck, category);
            cache[ck] = { category, at };
            llmAdded = true;
          }
        } catch {
          /* 本批失败：这些条目本次走结构化降级，下次再归 */
        }
      }
    }
  }
  if (llmAdded) {
    try {
      await writeTextAtomic(cachePath, JSON.stringify(cache));
    } catch {
      /* 缓存写失败不影响本次结果 */
    }
  }

  for (const input of inputs) {
    const ck = cacheKeyOf(input);
    result.set(input.key, resolvedByKey.get(ck) ?? fallbackProfileCategory(input));
  }
  return result;
}