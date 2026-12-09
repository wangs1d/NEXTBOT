/**
 * GCJ-02 生效范围判定（唯一口径）
 *
 * 背景：GCJ-02「火星坐标」只在中国大陆（含港澳）生效；境外地图数据（OSM /
 * Wikidata / Foursquare）都是 WGS-84。行业里常见的做法是用一个大矩形
 * （lon 72~137.8 / lat 0.83~55.8）判断，但这个矩形把马尔代夫、斯里兰卡、
 * 新加坡、泰国、日韩、印尼、菲律宾等一大片境外地区也圈了进来：
 *   - 境外 POI 一旦被误做 GCJ→WGS「纠偏」，会平白偏移 300~500 米；
 *   - 路由/茶歇/天气会误走高德，而高德在境外基本不可用。
 *
 * 这里保留矩形作为外边界（与中国领土不冲突），再排除明确不属于 GCJ 区的
 * 国家/地区包围盒。排除盒都不与任何中国领土相交，因此不会把国内点误判成境外。
 * 蒙古、中亚、南亚等与中国接壤且包围盒会重叠的区域不做排除——保持保守，
 * 宁可在这些低频目的地沿用旧行为，也不能把中国境内点误判成境外（那会引入
 * 500 米级偏移，比不转换更糟）。
 */

/** [latMin, latMax, lonMin, lonMax]，均不与任何中国领土相交 */
const NON_GCJ_ZONE_BOXES: ReadonlyArray<readonly [number, number, number, number]> = [
  [-0.7, 7.5, 72.4, 74.0], // 马尔代夫
  [5.8, 10.0, 79.5, 82.0], // 斯里兰卡
  [-11.5, 6.5, 94.5, 141.5], // 印度尼西亚
  [0.5, 7.5, 99.5, 119.5], // 马来西亚 / 文莱
  [1.0, 1.6, 103.5, 104.2], // 新加坡
  [4.5, 21.3, 116.0, 127.0], // 菲律宾
  // 日本拆成三块，避免大盒子把中国东北（lon 122~135 / lat 41~53）圈进去：
  [24.0, 27.5, 122.9, 131.0], // 冲绳/与那国（台湾以东海域，不含中国陆地）
  [27.5, 41.0, 129.0, 142.0], // 九州/四国/本州南部
  [41.0, 45.8, 139.0, 146.0], // 北海道/本州北部
  [33.0, 38.8, 124.3, 130.0], // 韩国
  [5.5, 20.6, 97.2, 105.7], // 泰国
  [10.3, 14.8, 102.3, 107.7], // 柬埔寨
  [20.5, 26.6, 88.0, 92.7], // 孟加拉国
];

/** 是否处于 GCJ-02 生效范围（即需要使用火星坐标的国内区域） */
export function isInChinaGcjZone(latitude: number, longitude: number): boolean {
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return false;
  if (longitude < 72.004 || longitude > 137.8347 || latitude < 0.8293 || latitude > 55.8271) {
    return false;
  }
  for (const [latMin, latMax, lonMin, lonMax] of NON_GCJ_ZONE_BOXES) {
    if (latitude >= latMin && latitude <= latMax && longitude >= lonMin && longitude <= lonMax) {
      return false;
    }
  }
  return true;
}
