/**
 * 真实餐馆检索（高德地图）。
 *
 * 飞猪 CLI 只有「美食街/夜市/酒店餐饮商品」，没有单家餐馆 POI；用户要
 * 「真实餐馆推荐」时改用高德真实商户：店名/评分/人均/地址/实拍图都是
 * 平台真实数据，1~3 张图通常是门脸、店内环境和菜品混排。
 *
 * 只在有 AMAP_WEB_KEY 时启用；国外/无 key 时返回空，由上层回退飞猪美食。
 */

import type { FlyaiFoodPick } from "./travel-live-pricing.js";

interface AmapPhoto {
  title?: unknown;
  url?: unknown;
}

interface AmapPoi {
  id?: unknown;
  name?: unknown;
  type?: unknown;
  keytag?: unknown;
  address?: unknown;
  location?: unknown;
  biz_ext?: { rating?: unknown; cost?: unknown };
  photos?: AmapPhoto[];
}

const AMAP_PLACE_TEXT = "https://restapi.amap.com/v3/place/text";
const CACHE_TTL_MS = 30 * 60_000;
const cache = new Map<string, { at: number; value: FlyaiFoodPick[] }>();

function strOf(v: unknown): string {
  if (typeof v === "string") return v.trim();
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return "";
}

function numOf(v: unknown): number | null {
  const s = strOf(v);
  if (!s) return null;
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** AMap 部分图片是 http（Android 可能拦明文），能走 https 的统一升 https。 */
function normalizePhotoUrl(raw: string): string {
  const url = raw.trim();
  if (url.startsWith("//")) return `https:${url}`;
  if (url.startsWith("http://")) return `https://${url.slice(7)}`;
  return url;
}

/** 图片去重键：忽略 ?type=pic 这类查询参数，同一张图只保留一次。 */
function photoKey(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`.toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}

function isUsablePhoto(url: string): boolean {
  if (!/^https?:\/\//i.test(url)) return false;
  // 平台 logo/二维码/默认占位图不算餐厅实拍。
  return !/(logo|avatar|icon|qrcode|qr_code|placeholder|default)[^/]*\.(png|jpe?g|webp)/i.test(url);
}

function firstTypeOf(type: string): string {
  return (type.split("|")[0] ?? "").trim();
}

function cuisineTagOf(poi: AmapPoi): string[] {
  const tags: string[] = [];
  const keytag = strOf(poi.keytag);
  for (const part of keytag.split(/[,，|]/)) {
    const t = part.trim();
    if (t && !tags.includes(t)) tags.push(t);
  }
  if (tags.length === 0) {
    const segs = strOf(poi.type).split(";").map((s) => s.trim()).filter(Boolean);
    const last = segs[segs.length - 1];
    if (last && last !== "餐饮相关") tags.push(last);
  }
  return tags.slice(0, 3);
}

function toPick(poi: AmapPoi): FlyaiFoodPick | null {
  const name = strOf(poi.name);
  if (!name) return null;
  const type = strOf(poi.type);
  // 只认第一类目就是餐饮的 POI：酒店/市场/商场即使带餐饮标签也不要。
  if (!firstTypeOf(type).startsWith("餐饮服务")) return null;
  if (/(酒店|宾馆|民宿|公寓|度假村|食堂)/.test(name)) return null;
  // 美食城/海鲜广场这类「店群」不是单家餐馆；只排除店名以这些词结尾的，
  // 「XX(万达广场店)」这类单店保留。
  if (/(广场|市场|美食城|美食街|夜市)\s*$/u.test(name)) return null;
  const photos: string[] = [];
  const localKeys = new Set<string>();
  for (const p of poi.photos ?? []) {
    const url = normalizePhotoUrl(strOf(p?.url));
    if (!isUsablePhoto(url)) continue;
    const key = photoKey(url);
    if (localKeys.has(key)) continue;
    localKeys.add(key);
    photos.push(url);
    if (photos.length >= 6) break;
  }
  const rating = numOf(poi.biz_ext?.rating);
  const cost = numOf(poi.biz_ext?.cost);
  const address = strOf(poi.address);
  const keytags = cuisineTagOf(poi);
  const loc = strOf(poi.location).split(",").map(Number);
  const lat = Number.isFinite(loc[1]) ? loc[1]! : undefined;
  const lng = Number.isFinite(loc[0]) ? loc[0]! : undefined;
  return {
    name,
    image: photos[0],
    photos,
    price: cost,
    priceNote: cost != null ? `人均 ¥${cost}` : "人均以高德商户页为准",
    ...(rating != null ? { rating } : {}),
    tags: keytags,
    intro: [keytags.join(" · "), address].filter(Boolean).join(" · "),
    ...(address ? { address } : {}),
    ...(lat != null && lng != null ? { latitude: lat, longitude: lng } : {}),
    ...(strOf(poi.id)
      ? { bookingUrl: `https://www.amap.com/place/${strOf(poi.id)}` }
      : {}),
  };
}

/**
 * 城市真实餐馆（高德 place/text，餐饮类目，25 条/页）。
 * 评分、人均、图片都来自高德真实商户；无 key/无结果返回空。
 */
export async function lookupAmapRestaurants(
  city: string,
  limit = 4,
): Promise<FlyaiFoodPick[]> {
  const name = (city ?? "").trim();
  const key = (process.env.AMAP_WEB_KEY ?? "").trim();
  if (!name || !key) return [];
  const cacheKey = `amap-restaurant|${name}|${limit}`;
  const hit = cache.get(cacheKey);
  if (hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.value;
  try {
    const url =
      `${AMAP_PLACE_TEXT}?key=${encodeURIComponent(key)}` +
      `&city=${encodeURIComponent(name)}&types=050000&citylimit=true` +
      `&offset=25&page=1&extensions=all`;
    const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
    if (!res.ok) return [];
    const body = (await res.json()) as {
      status?: string;
      pois?: AmapPoi[];
    };
    if (body.status !== "1" || !Array.isArray(body.pois)) return [];
    const picks = body.pois
      .map(toPick)
      .filter((p): p is FlyaiFoodPick => !!p)
      .map((p) => ({
        ...p,
        // 评分高、有人均、图多的排前面；缺评分的沉底。
        score:
          (p.rating ?? 0) * 10 +
          Math.min(p.photos?.length ?? 0, 3) * 2 +
          (p.price != null ? 1 : 0),
      }))
      .sort((a, b) => (b.score ?? 0) - (a.score ?? 0))
      .slice(0, limit)
      .map(({ score: _score, ...p }) => p);
    cache.set(cacheKey, { at: Date.now(), value: picks });
    return picks;
  } catch {
    return [];
  }
}

/**
 * 行程文字介绍里的餐馆推荐（不再出卡）。
 * 只输出真实店名 + 菜系/评分，控制在 3 家以内，跟行程正文一起展示。
 */
export async function buildRestaurantRecommendationText(
  destination: string,
  limit = 3,
): Promise<string> {
  const city = (destination ?? "").trim();
  if (!city) return "";
  const picks = await lookupAmapRestaurants(city, limit);
  if (picks.length === 0) return "";
  const parts = picks.map((p) => {
    const tag = p.tags?.[0] ?? "";
    const rating = p.rating != null ? `${p.rating.toFixed(1)} 分` : "";
    const meta = [tag, rating].filter(Boolean).join(" ");
    return meta ? `${p.name}（${meta}）` : p.name;
  });
  return `吃的话，这几家本地餐馆可以试试：${parts.join("、")}。`;
}
