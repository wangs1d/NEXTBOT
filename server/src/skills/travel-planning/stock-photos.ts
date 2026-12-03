/**
 * 图库照片检索（Unsplash / Pexels，共享工具）
 *
 * 2026-12-02 用户定稿：FSQ 实拍图（400x300 小图、质量参差）退役后，长尾 POI
 * （酒店/餐厅/茶歇等 Wikimedia 盖不住的点）的高质量图源改走图库站：
 *   - Pexels：官方 API，需 PEXELS_API_KEY（免费档 200 req/h），质量稳定；
 *   - Unsplash：有 UNSPLASH_ACCESS_KEY 走官方 API；无 key 时走 napi 免 key
 *     通道（站点内部接口，形态与官方 API 相近——必应抓取同样是免 key 通道，
 *     两者连通性风险同量级，napi 实测国内可达）。
 *
 * 查询策略由调用方决定（本模块只管「搜词 → 高清直链」）：图库站收录的是
 * 风格化摄影图而非具体 POI 实拍，所以查询词用「目的地 + 类别词」（如
 * 「马尔代夫 resort」），返回目的地相符的专业摄影图，宁缺毋滥。
 */

const UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36";

/** 高清门槛：低于该宽度的候选直接弃用（图库 API 自带宽高元数据，可零成本过滤） */
const MIN_WIDTH = 1200;

export interface StockPhoto {
  url: string;
  width: number;
  height: number;
  /** 摄影师署名（媒体库落地时可留档；当前仅日志用） */
  by?: string;
}

/** Pexels 响应 → 高清直链（large2x 为 1880px 宽的压缩原图，优先） */
export function parsePexelsResponse(data: unknown, limit = 3): StockPhoto[] {
  const photos = (data as { photos?: Array<Record<string, unknown>> })?.photos ?? [];
  const out: StockPhoto[] = [];
  for (const p of photos) {
    const width = Number(p.width) || 0;
    const height = Number(p.height) || 0;
    if (width > 0 && width < MIN_WIDTH) continue;
    const src = p.src as Record<string, string> | undefined;
    const url = src?.large2x || src?.large || "";
    if (!url || !/^https?:/i.test(url)) continue;
    const photographer = p.photographer as string | undefined;
    out.push({ url, width, height, ...(photographer ? { by: photographer } : {}) });
    if (out.length >= limit) break;
  }
  return out;
}

/** Unsplash 官方/napi 响应 → 高清直链（urls.regular 为 1080px 宽，w 参数可上调） */
export function parseUnsplashResponse(data: unknown, limit = 3): StockPhoto[] {
  const results =
    (data as { results?: Array<Record<string, unknown>> })?.results ??
    (Array.isArray(data) ? (data as Array<Record<string, unknown>>) : []);
  const out: StockPhoto[] = [];
  for (const p of results) {
    const width = Number(p.width) || 0;
    const height = Number(p.height) || 0;
    if (width > 0 && width < MIN_WIDTH) continue;
    const urls = p.urls as Record<string, string> | undefined;
    // regular 是 w=1080 的服务端缩放 URL，把 w 提到 1600 拿更高清版本
    const raw = urls?.regular || urls?.full || "";
    if (!raw || !/^https?:/i.test(raw)) continue;
    const url = raw.replace(/([?&])w=\d+/, "$1w=1600");
    const user = p.user as { name?: string } | undefined;
    out.push({
      url,
      width,
      height,
      ...(user?.name ? { by: user.name } : {}),
    });
    if (out.length >= limit) break;
  }
  return out;
}

async function getJson(url: string, headers: Record<string, string>): Promise<unknown | null> {
  try {
    const res = await fetch(url, {
      headers: { "User-Agent": UA, Accept: "application/json", ...headers },
      signal: AbortSignal.timeout(9000),
    });
    if (!res.ok) return null;
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

/**
 * 图库搜图：Pexels（有 key）优先，Unsplash 兜底（key 或免 key napi）。
 * 返回高清直链（最多 limit 条）；两个源都拿不到就空数组，由调用方走必应兜底。
 */
export async function fetchStockPhotoUrls(query: string, limit = 3): Promise<string[]> {
  const q = query.trim();
  if (!q) return [];
  const pexelsKey = process.env.PEXELS_API_KEY?.trim() || "";
  if (pexelsKey) {
    const data = await getJson(
      `https://api.pexels.com/v1/search?query=${encodeURIComponent(q)}&per_page=8&orientation=landscape`,
      { Authorization: pexelsKey },
    );
    const hits = data ? parsePexelsResponse(data, limit) : [];
    if (hits.length > 0) {
      console.log(`[StockPhotos] Pexels "${q}": ${hits.length} 张`);
      return hits.map((h) => h.url);
    }
  }

  const unsplashKey = process.env.UNSPLASH_ACCESS_KEY?.trim() || "";
  const data = unsplashKey
    ? await getJson(
        `https://api.unsplash.com/search/photos?query=${encodeURIComponent(q)}&per_page=8&orientation=landscape`,
        { Authorization: `Client-ID ${unsplashKey}` },
      )
    : await getJson(
        `https://unsplash.com/napi/search/photos?query=${encodeURIComponent(q)}&per_page=8`,
        {},
      );
  const hits = data ? parseUnsplashResponse(data, limit) : [];
  if (hits.length > 0) {
    console.log(`[StockPhotos] Unsplash"${q}": ${hits.length} 张${unsplashKey ? "" : "（napi）"}`);
  }
  return hits.map((h) => h.url);
}
