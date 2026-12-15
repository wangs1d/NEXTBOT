/**
 * POI 配图 URL 过滤器（共享）：
 *   - 历史取图链路（Wikimedia/必应，均已下线）的文件名黑名单；
 *   - 图库水印站 host 黑名单（2026-10-15 建立，2026-12-02 从
 *     travel-planning-service.ts 抽出共享——此前 backfill 用的 bing-photos.ts
 *     没挂这层过滤，实测「京都 金阁寺」返回摄图网 699pic 水印图）。
 */

// ===== 文件名黑名单：排除地图、图标、标记等非实拍图 =====
export const WIKI_BLOCKED_PATTERNS = [
  /map/i, /icon/i, /logo/i, /flag/i, /\bpin\b/i, /marker/i, /symbol/i,
  /svg$/i, /sign/i, /coat[_-]?of[_-]?arms/i, /pictogram/i, /emblem/i,
  /blank[_-]?flag/i, /no[_-]?image/i, /placeholder/i, /locator/i,
];

// ===== 图库水印站 =====
// 摄图网等图库的 CDN 预览图都烙着站标水印（699pic 实证：贵阳封面中幅
// 「摄图网 699pic.com」水印），做封面/POI 实拍图版权与观感双输；当前主模型
// MiniMax-M3 无视觉能力，rankCoverWithVlm 终审闸结构性缺席，host 级黑名单
// 是仅存的画质过滤（与 WIKI_BLOCKED_PATTERNS 文件名黑名单同族）。
export const STOCK_WATERMARK_HOST_SUFFIXES = [
  '699pic.com',      // 摄图网（贵阳封面实测水印）
  'shetu66.com',     // 摄图网图床（马尔代夫封面试选池实测水印图来源）
  'nipic.com',       // 我图网
  'vcg.com',         // 视觉中国
  'gettyimages.com', // Getty
  'ibaotu.com',      // 包图网
  '51yuansu.com',    // 觅元素
  'gaoding.com',     // 稿定设计
  '818ps.com',       // 稿定旗下
  'photophoto.cn',   // 图行天下
  'quanjing.com',    // 全景网
  '58pic.com',       // 千图网
  '16pic.com',       // 六图网
  'tukuppt.com',     // 熊猫办公
  '51miz.com',       // 觅知网
  'ooopic.com',      // 我图网
  '90sheji.com',     // 90设计
  'zhituad.com',     // 智图网
] as const;

export function isStockWatermarkHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return STOCK_WATERMARK_HOST_SUFFIXES.some(
      (s) => host === s || host.endsWith(`.${s}`),
    );
  } catch {
    return false;
  }
}

/** 两条链路通用的 URL 净化：脏文件名 + 水印站，一次过滤到位 */
export function isCleanImageUrl(url: string): boolean {
  const tail = url.split('/').pop() ?? '';
  if (WIKI_BLOCKED_PATTERNS.some((p) => p.test(tail))) return false;
  if (isStockWatermarkHost(url)) return false;
  return true;
}
