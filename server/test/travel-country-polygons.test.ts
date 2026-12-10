/**
 * 国家多边形边界判定（2026-12-10）
 *
 * 锁三件事：
 *   1. 国内点落在 CN/TW/HK/MO 多边形内 → true；
 *   2. 境外点（含近邻国）→ false，马尔代夫/巴黎不再被引擎误判；
 *   3. 边界地带以真实多边形为准：二连浩特（境内）true、扎门乌德（蒙古，一线之隔）false。
 *
 * 运行：npx tsx --test test/travel-country-polygons.test.ts
 */

import test from "node:test";
import assert from "node:assert/strict";
import { isDomesticCoordinate, resetCountryPolygonsForTest } from "../src/services/country-polygons.js";

test("国内点判为 true（含港澳台）", () => {
  resetCountryPolygonsForTest();
  const points: Array<[string, number, number]> = [
    ["上海", 31.2304, 121.4737],
    ["泸沽湖", 27.7, 100.78],
    ["满洲里", 49.6, 117.43],
    ["喀什", 39.47, 75.99],
    ["漠河", 52.97, 122.53],
    ["三亚", 18.25, 109.51],
    ["台北", 25.03, 121.56],
    ["香港", 22.32, 114.17],
    ["澳门", 22.19, 113.53],
  ];
  for (const [name, lat, lon] of points) {
    assert.equal(isDomesticCoordinate(lat, lon), true, `${name} 应判为国内`);
  }
});

test("境外点判为 false", () => {
  resetCountryPolygonsForTest();
  const points: Array<[string, number, number]> = [
    ["马尔代夫马累", 4.175, 73.509],
    ["巴黎", 48.857, 2.352],
    ["新加坡", 1.35, 103.82],
    ["河内", 21.03, 105.85],
    ["乌兰巴托", 47.92, 106.92],
    ["冲绳", 26.21, 127.68],
    ["海参崴", 43.12, 131.89],
  ];
  for (const [name, lat, lon] of points) {
    assert.equal(isDomesticCoordinate(lat, lon), false, `${name} 应判为国外`);
  }
});

test("边界地带按真实多边形区分（二连浩特 vs 扎门乌德）", () => {
  resetCountryPolygonsForTest();
  assert.equal(isDomesticCoordinate(43.65, 111.98), true, "二连浩特应在国内");
  assert.equal(isDomesticCoordinate(43.72, 111.9), false, "扎门乌德（蒙古）应在国外");
});

test("非法坐标返回 null 交由调用方兜底", () => {
  resetCountryPolygonsForTest();
  assert.equal(isDomesticCoordinate(Number.NaN, 121.47), null);
  assert.equal(isDomesticCoordinate(31.23, Number.POSITIVE_INFINITY), null);
});
