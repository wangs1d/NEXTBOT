/**
 * 地点解析与落位校验单测（纯函数）。
 *
 * 覆盖真实事故口径：
 *   - 「外滩附近」不能把「附近」当地名；
 *   - 同名村庄/交通枢纽不能抢走地标（惠州外滩村、上海虹桥站）；
 *   - 同名景点跨城（杭州西湖 vs 惠州西湖）靠城市一致性择优；
 *   - 跨城返回的 POI 必须被城市/距离校验挡在缓存之外。
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  cityNamesCompatible,
  isLandmarkPoiType,
  normalizePlaceQuery,
  pickBestPlaceCandidate,
  validatePoiPlacement,
} from "../src/skills/travel-planning/place-resolver.js";

describe("normalizePlaceQuery", () => {
  it("剥离范围后缀，保留地名本体", () => {
    assert.equal(normalizePlaceQuery("外滩附近"), "外滩");
    assert.equal(normalizePlaceQuery("西湖周边"), "西湖");
    assert.equal(normalizePlaceQuery(" 外滩 一带 "), "外滩");
  });

  it("不误伤本身以这些字结尾的地名", () => {
    assert.equal(normalizePlaceQuery("上海外滩"), "上海外滩");
    assert.equal(normalizePlaceQuery("成都"), "成都");
  });
});

describe("cityNamesCompatible", () => {
  it("行政后缀差异视为同城", () => {
    assert.equal(cityNamesCompatible("上海市", "上海"), true);
    assert.equal(cityNamesCompatible("大理白族自治州", "大理"), true);
  });

  it("不同城市判为不一致", () => {
    assert.equal(cityNamesCompatible("深圳市", "上海市"), false);
  });

  it("信息缺失不误判", () => {
    assert.equal(cityNamesCompatible(undefined, "上海市"), true);
    assert.equal(cityNamesCompatible("", ""), true);
  });
});

describe("isLandmarkPoiType", () => {
  it("只认风景名胜/旅游景点/博物馆", () => {
    assert.equal(isLandmarkPoiType("风景名胜;公园广场;公园"), true);
    assert.equal(isLandmarkPoiType("科教文化服务;博物馆"), true);
    assert.equal(isLandmarkPoiType("地名地址信息;村庄"), false);
    assert.equal(isLandmarkPoiType("交通设施服务;火车站"), false);
  });
});

describe("pickBestPlaceCandidate", () => {
  it("同名村庄不能抢走风景名胜地标", () => {
    const picked = pickBestPlaceCandidate("外滩", [
      { name: "外滩", type: "地名地址信息;村庄", cityname: "惠州市" },
      { name: "外滩", type: "风景名胜;公园广场", cityname: "上海市" },
      { name: "外滩源", type: "风景名胜", cityname: "上海市" },
    ]);
    assert.ok(picked);
    assert.equal(picked.candidate.cityname, "上海市");
    assert.equal(picked.candidate.type, "风景名胜;公园广场");
  });

  it("同名景点跨城时按预期城市择优", () => {
    const candidates = [
      { name: "西湖", type: "风景名胜;湖泊", cityname: "惠州市" },
      { name: "西湖", type: "风景名胜;湖泊", cityname: "杭州市" },
    ];
    const picked = pickBestPlaceCandidate("西湖", candidates, { expectedCity: "杭州市" });
    assert.ok(picked);
    assert.equal(picked.candidate.cityname, "杭州市");
  });

  it("交通枢纽不与地标同权", () => {
    const picked = pickBestPlaceCandidate("上海虹桥", [
      { name: "上海虹桥站", type: "交通设施服务;火车站", cityname: "上海市" },
      { name: "上海虹桥", type: "风景名胜", cityname: "上海市" },
    ]);
    assert.ok(picked);
    assert.equal(picked.candidate.type, "风景名胜");
  });

  it("名称对不上一律淘汰", () => {
    const picked = pickBestPlaceCandidate("外滩", [
      { name: "丽江古城", type: "风景名胜", cityname: "丽江市" },
    ]);
    assert.equal(picked, null);
  });
});

describe("validatePoiPlacement", () => {
  const shanghai = { latitude: 31.23, longitude: 121.47 };

  it("城市不一致判脏", () => {
    const v = validatePoiPlacement(
      { name: "丽江某酒店", city: "丽江市", latitude: 26.87, longitude: 100.23 },
      { city: "上海市" },
    );
    assert.equal(v.ok, false);
    assert.match(v.reason ?? "", /city-mismatch/);
  });

  it("距中心过远判脏（city 参数失效返回全国结果）", () => {
    const v = validatePoiPlacement(
      { name: "丽江古城", latitude: 26.87, longitude: 100.23 },
      { center: shanghai, maxDistanceKm: 200 },
    );
    assert.equal(v.ok, false);
    assert.match(v.reason ?? "", /out-of-range/);
  });

  it("同城正常 POI 放行", () => {
    const v = validatePoiPlacement(
      { name: "外滩", city: "上海市", latitude: 31.24, longitude: 121.49 },
      { city: "上海市", center: shanghai, maxDistanceKm: 200 },
    );
    assert.equal(v.ok, true);
  });

  it("缺城市/坐标信息时放行，不误杀真实数据", () => {
    assert.equal(validatePoiPlacement({ name: "某景点", latitude: 31.2, longitude: 121.5 }, {}).ok, true);
    assert.equal(
      validatePoiPlacement({ name: "某景点", latitude: 31.2, longitude: 121.5 }, { city: "上海市" }).ok,
      true,
    );
  });
});
