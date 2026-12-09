/**
 * GCJ-02 生效范围单测。
 *
 * 真实事故口径：旧的「大矩形」把马尔代夫/斯里兰卡/新马泰/日韩/印尼/菲律宾
 * 也算进 GCJ 区，导致：
 *   - 境外 POI 被误做 GCJ→WGS 纠偏，平白偏移 300~500m；
 *   - 境外路线/茶歇误走高德（高德境外基本不可用）。
 * 同时必须保证国内点不会被误判成境外（否则少转一次，偏移 500m）。
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isInChinaGcjZone } from "../src/services/china-gcj-zone.js";
import { isInChinaRoute } from "../src/services/route-duration-service.js";
import { gcj02ToWgs84 } from "../src/skills/travel-planning/coord-transform.js";
import { wgs84ToGcj02 } from "../src/services/reverse-geocode-service.js";

describe("isInChinaGcjZone（GCJ 生效范围）", () => {
  it("国内（含港澳、海南、东北、台湾）判定为 true", () => {
    const domestic: Array<[number, number, string]> = [
      [31.23, 121.47, "上海"],
      [39.9, 116.4, "北京"],
      [18.25, 109.5, "三亚"],
      [45.8, 126.5, "哈尔滨"],
      [43.8, 87.6, "乌鲁木齐"],
      [29.65, 91.1, "拉萨"],
      [22.3, 114.17, "香港"],
      [22.19, 113.54, "澳门"],
      [25.03, 121.56, "台北"],
    ];
    for (const [lat, lon, label] of domestic) {
      assert.equal(isInChinaGcjZone(lat, lon), true, `${label} 应属于 GCJ 区`);
    }
  });

  it("马尔代夫等境外目的地判定为 false（旧大矩形会误判为 true）", () => {
    const overseas: Array<[number, number, string]> = [
      [4.175, 73.51, "马尔代夫"],
      [6.9271, 79.8612, "斯里兰卡科伦坡"],
      [1.3521, 103.8198, "新加坡"],
      [13.7563, 100.5018, "泰国曼谷"],
      [37.5665, 126.978, "韩国首尔"],
      [35.6762, 139.6503, "日本东京"],
      [-6.2088, 106.8456, "印尼雅加达"],
      [14.5995, 120.9842, "菲律宾马尼拉"],
      [3.139, 101.6869, "马来西亚吉隆坡"],
      [11.5564, 104.9282, "柬埔寨金边"],
      [23.8103, 90.4125, "孟加拉达卡"],
    ];
    for (const [lat, lon, label] of overseas) {
      assert.equal(isInChinaGcjZone(lat, lon), false, `${label} 不应被当成 GCJ 区`);
    }
  });

  it("路线判定与坐标转换共用同一口径", () => {
    assert.equal(isInChinaRoute(4.175, 73.51), false);
    assert.equal(isInChinaRoute(31.23, 121.47), true);
  });

  it("境外坐标转换必须是恒等（不能被纠偏 300~500m）", () => {
    const lat = 4.175;
    const lon = 73.51;
    const back = gcj02ToWgs84(lat, lon);
    const fwd = wgs84ToGcj02(lat, lon);
    assert.ok(Math.abs(back.latitude - lat) < 1e-9);
    assert.ok(Math.abs(back.longitude - lon) < 1e-9);
    assert.ok(Math.abs(fwd.latitude - lat) < 1e-9);
    assert.ok(Math.abs(fwd.longitude - lon) < 1e-9);
  });
});
