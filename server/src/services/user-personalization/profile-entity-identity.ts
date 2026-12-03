/**
 * 画像实体同一性（Profile Entity Identity，2026-12-02）。
 *
 * 与 profile-write-identity 的分工：
 *   - profile-write-identity 回答「两条**自由文本**是不是同一件事」（余弦 / 归一）；
 *   - 本模块回答「两条**有结构化身份**的信息是不是同一个实体」——档案字段
 *     （称呼/居住地…）与地点实体（家/公司/常去地点）。
 *
 * 为什么地点要单开一套判据（用户定调：坐标 + 名称双判据）：
 *   名称归一只能追上措辞变化（「九华苑」↔「九华苑小区」），追不上「同一栋楼
 *   两个门牌」；而坐标是地点的天然主键，且 place-semantics 已有一套成熟的
 *   半径 + 容差口径。两者互补：坐标命中即同一地点，名称命中在**没有坐标**或
 *   **同 kind** 时作为判据。
 *
 * 本模块是纯函数（不碰 IO），同一性规则可被单测完全覆盖。
 */

import { haversineMeters } from "../geo-utils.js";

/** 地点实体的语义角色。home/work 是单值实体；frequent 是多值的。 */
export type PlaceEntityKind = "home" | "work" | "frequent";

/** 一个可参与同一性判定的画像实体 */
export interface ProfileEntityRef {
  /**
   * 实体键：`field:<档案字段>` 或 `place:<kind>`。
   * 同键即同一槽位（档案字段是单值槽位）；地点按 kind 分槽。
   */
  key: string;
  /** 实体值（地点名、档案字段值） */
  value: string;
  /** 坐标（地点类才有；未知则 null） */
  latitude?: number | null;
  longitude?: number | null;
  /** 该地点的半径（米）；缺省用 DEFAULT_PLACE_RADIUS_METERS */
  radiusMeters?: number | null;
}

/** 实体键 → 人读标签（日志/决策说明用；由 key 推导，不另存字段） */
export function entityLabelOf(key: string): string {
  if (key === "place:home") return "家";
  if (key === "place:work") return "公司";
  if (key === "place:frequent") return "常去地点";
  return key.startsWith("field:") ? key.slice("field:".length) : key;
}

/** 地点坐标（名称 → 坐标索引的条目） */
export interface PlaceCoord {
  latitude: number;
  longitude: number;
  radiusMeters?: number;
}

/**
 * 坐标同一性容差：与 place-semantics-service 的 MATCH_MARGIN_METERS 同口径。
 * 刻意内联而非 import：本模块是纯函数层，不该反向依赖服务层（且那边是私有常量）。
 */
const COORD_MARGIN_METERS = 80;
/** 未知半径时的缺省落点半径（家/公司定点，与 geofence 工具建议值一致） */
const DEFAULT_PLACE_RADIUS_METERS = 150;

/** 单值槽位：同 key 只能有一个值（latest-wins） */
export function isSingleValueEntity(key: string): boolean {
  return key.startsWith("field:") || key === "place:home" || key === "place:work";
}

/**
 * 地点名归一：去掉行政区前缀、括号注记与「小区/花园/苑」等通用后缀后再比较。
 *
 * 只做**保守**归一——宁可漏判（多一行重复）也不误判（把两个地点并成一个）。
 * 因此不做编辑距离、不做模糊匹配，只处理确定等价的写法差异。
 */
export function normalizePlaceName(raw: string): string {
  let t = (raw ?? "").trim().toLowerCase();
  if (!t) return "";
  // 括号注记：「九华苑（南门）」→「九华苑」
  t = t.replace(/[（(][^）)]*[）)]/g, "");
  // 行政区前缀：只在**确属行政区**时剥（「贵州省兴义市下五屯九华苑」→「下五屯九华苑」）。
  // 必须带明确的行政后缀，且剥完仍有剩余——否则「九华苑」这类普通名字会被吃掉。
  const stripPrefix = (re: RegExp): void => {
    const next = t.replace(re, "");
    if (next.length >= 2 && next !== t) t = next;
  };
  stripPrefix(/^[\u4e00-\u9fa5]{2,6}?(?:省|自治区|特别行政区)/);
  stripPrefix(/^[\u4e00-\u9fa5]{2,6}?(?:市|自治州|地区)/);
  stripPrefix(/^[\u4e00-\u9fa5]{2,6}?(?:区|县|旗)/);
  stripPrefix(/^[\u4e00-\u9fa5]{2,6}?(?:镇|乡|街道)/);
  // 通用后缀：只去掉「小区」这类**多字**后缀或明确的地块后缀。
  // 刻意不去单字「苑/院」——「九华苑」与「九华苑小区」的公共前缀已经足够判定。
  t = t.replace(/(?:小区|花园|公寓|大厦|大楼|宿舍|家属院)$/, "");
  // 标点与空白
  t = t.replace(/[\s\p{P}\p{S}]+/gu, "");
  return t;
}

/** 两侧都有可用坐标才成立 */
function bothHaveCoord(a: ProfileEntityRef, b: ProfileEntityRef): boolean {
  return (
    typeof a.latitude === "number" &&
    typeof a.longitude === "number" &&
    Number.isFinite(a.latitude) &&
    Number.isFinite(a.longitude) &&
    typeof b.latitude === "number" &&
    typeof b.longitude === "number" &&
    Number.isFinite(b.latitude) &&
    Number.isFinite(b.longitude)
  );
}

/**
 * 坐标判据：落在彼此半径 + 容差内即同一地点。
 * 任一侧缺坐标返回 false（判不了 ≠ 不同）。
 */
export function samePlaceByCoord(a: ProfileEntityRef, b: ProfileEntityRef): boolean {
  if (!bothHaveCoord(a, b)) return false;
  const radius = Math.max(
    a.radiusMeters ?? DEFAULT_PLACE_RADIUS_METERS,
    b.radiusMeters ?? DEFAULT_PLACE_RADIUS_METERS,
  );
  const distance = haversineMeters(
    { latitude: a.latitude as number, longitude: a.longitude as number },
    { latitude: b.latitude as number, longitude: b.longitude as number },
  );
  return distance <= radius + COORD_MARGIN_METERS;
}

/**
 * 名称判据（强）：归一后相等。
 *
 * 强命中不看 kind——「家=九华苑」与「常去地点=九华苑」是同一个地点，只是
 * 被记在了两个槽位，这正是要合并的重复。
 */
export function samePlaceByNameStrong(a: ProfileEntityRef, b: ProfileEntityRef): boolean {
  const na = normalizePlaceName(a.value);
  const nb = normalizePlaceName(b.value);
  return na.length >= 2 && na === nb;
}

/**
 * 名称判据（弱）：一侧包含另一侧（「下五屯九华苑」⊃「九华苑」）。
 *
 * **仅在没有坐标时**、且**同 kind** 才采信。理由：包含关系在名称上是常见
 * 的升降级写法（门牌 → 路名），但跨 kind 时「家在九华苑」与「常去地点=九华苑
 * 超市」会被误并成一条——宁可多留一行，不可并错一个地点。
 */
export function samePlaceByNameWeak(a: ProfileEntityRef, b: ProfileEntityRef): boolean {
  if (a.key !== b.key) return false;
  const anyCoord = bothHaveCoord(a, b) || a.latitude != null || b.latitude != null;
  if (anyCoord) return false;
  const na = normalizePlaceName(a.value);
  const nb = normalizePlaceName(b.value);
  if (na.length < 2 || nb.length < 2) return false;
  return na.includes(nb) || nb.includes(na);
}

/**
 * 两个实体是否指向同一个东西。
 *
 * 判定顺序体现「坐标优先、名称兜底」：
 *   1. 两侧都有坐标 → **只看坐标**。近则同一，远则不同（即使同名——
 *      同名不同址是真实存在的，如连锁店、重名小区）。
 *   2. 只有一侧有坐标或缺坐标 → 名称强命中；
 *   3. 仍未命中 → 名称弱命中（仅同 kind、无坐标）。
 */
export function isSameProfileEntity(a: ProfileEntityRef, b: ProfileEntityRef): boolean {
  if (bothHaveCoord(a, b)) return samePlaceByCoord(a, b);
  if (samePlaceByNameStrong(a, b)) return true;
  return samePlaceByNameWeak(a, b);
}

/* ─────────────────────── 从画像行抽取实体 ─────────────────────── */

/**
 * 画像里的地点受管行：`常去地点：家=九华苑、万峰林` / `家：九华苑`。
 * 三种点位标签共用同一解析，供读取侧与写入侧比对。
 */
const PLACE_LINE_RE = /^(家|公司|常去地点)\s*[：:]\s*(.+)$/;

/**
 * 从一个地点受管行解析出实体列表；不是地点行返回空数组。
 *
 * 同一性判定的**唯一解析入口**——写入侧（user-personalization-service）与
 * 身份层（profile-write-identity）都用它，避免两处正则各写一遍后漂移。
 */
export function parseProfileLineEntity(
  line: string,
  coords?: ReadonlyMap<string, PlaceCoord>,
): ProfileEntityRef[] {
  const body = line.replace(/^\s*[-*+]\s*/, "").trim();
  const m = PLACE_LINE_RE.exec(body);
  if (!m) return [];
  return parsePlaceValueEntities(m[1] as string, m[2] as string, coords);
}

/** 地点类受管行的点位标签 → 实体 kind */
const PLACE_LABEL_KIND: Readonly<Record<string, PlaceEntityKind>> = {
  家: "home",
  公司: "work",
  常去地点: "frequent",
};

/**
 * 把一个地点类受管行的**值**切成若干实体。
 *
 * 画像里的写法（见 buildFrequentPlacesValue / syncPlacesToProfile）：
 *   `家=九华苑、公司=科技园、万峰林、下五屯`
 *   `九华苑、科技园`（纯地点名列表）
 * 返回值按出现顺序排列，同一次调用内的重复（归一后）就地合并。
 */
export function parsePlaceValueEntities(
  label: string,
  value: string,
  coords?: ReadonlyMap<string, PlaceCoord>,
): ProfileEntityRef[] {
  const defaultKind = PLACE_LABEL_KIND[label.trim()];
  if (!defaultKind) return [];
  const out: ProfileEntityRef[] = [];
  for (const piece of (value ?? "").split(/[、,，；;]/)) {
    const raw = piece.trim();
    if (!raw) continue;
    // 「家=九华苑」/「公司：科技园」形式：等号左侧是 kind 覆盖
    const m = /^(家|公司)\s*[=:：]\s*(.+)$/.exec(raw);
    const kind = m ? PLACE_LABEL_KIND[m[1] as string] as PlaceEntityKind : defaultKind;
    const name = (m ? m[2] as string : raw).trim();
    if (!name) continue;
    const coord = coords?.get(name);
    const entity: ProfileEntityRef = {
      key: `place:${kind}`,
      value: name,
      latitude: coord?.latitude ?? null,
      longitude: coord?.longitude ?? null,
      radiusMeters: coord?.radiusMeters ?? null,
    };
    // 同一次解析内的重复（归一后）就地合并——「九华苑、九华苑小区」只留一个
    if (out.some((e) => isSameProfileEntity(e, entity))) continue;
    out.push(entity);
  }
  return out;
}

/**
 * 合并实体列表：把 `incoming` 并进 `existing`，返回合并后的列表与决策说明。
 *
 * 单值槽位（档案字段 / 家 / 公司）：新值 latest-wins，同值幂等丢弃；
 * 多值槽位（常去地点）：去重后保留全部。
 *
 * **这不决定最终写不写盘**——调用方拿 merged 与 existing 比较即可。
 */
export function mergeProfileEntities(
  existing: readonly ProfileEntityRef[],
  incoming: readonly ProfileEntityRef[],
): { merged: ProfileEntityRef[]; decisions: string[] } {
  const decisions: string[] = [];
  const merged: ProfileEntityRef[] = [...existing];

  for (const next of incoming) {
    const hitIdx = merged.findIndex((cur) => isSameProfileEntity(cur, next));
    if (hitIdx < 0) {
      // 单值槽位：同 key 不同实体 = 该槽位已换人 → 移除旧值（latest-wins）
      if (isSingleValueEntity(next.key)) {
        const stale = merged.findIndex((cur) => cur.key === next.key);
        if (stale >= 0) {
          decisions.push(
            `${entityLabelOf(next.key)} 槽位更新：「${merged[stale]!.value}」→「${next.value}」`,
          );
          merged.splice(stale, 1);
        }
      }
      merged.push(next);
      continue;
    }
    const cur = merged[hitIdx]!;
    if (cur.value === next.value) continue;
    // 同一实体、不同写法：保留信息更全的那个（更长的名称），并补齐坐标
    const keepNext = next.value.length > cur.value.length;
    merged[hitIdx] = {
      ...(keepNext ? next : cur),
      key: next.key,
      latitude: cur.latitude ?? next.latitude ?? null,
      longitude: cur.longitude ?? next.longitude ?? null,
      radiusMeters: cur.radiusMeters ?? next.radiusMeters ?? null,
    };
    decisions.push(
      `同一实体合并：「${cur.value}」≈「${next.value}」→「${merged[hitIdx]!.value}」`,
    );
  }

  return { merged, decisions };
}
