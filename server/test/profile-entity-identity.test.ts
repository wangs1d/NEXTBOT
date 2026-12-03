/**
 * 画像实体同一性测试（2026-12-02 去重根修配套）。
 *
 * 覆盖用户定调的「坐标 + 名称双判据」，以及家/公司被重复写入的原始 bug。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  entityLabelOf,
  isSameProfileEntity,
  mergeProfileEntities,
  normalizePlaceName,
  parsePlaceValueEntities,
  samePlaceByCoord,
  samePlaceByNameWeak,
  type ProfileEntityRef,
} from "../src/services/user-personalization/profile-entity-identity.js";

/** 兴义下五屯一带的坐标 */
const HOME = { latitude: 25.09, longitude: 104.9, radiusMeters: 150 };

test("名称归一：后缀/注记差异视为同一写法", () => {
  assert.equal(normalizePlaceName("九华苑"), normalizePlaceName("九华苑小区"));
  assert.equal(normalizePlaceName("九华苑（南门）"), "九华苑");
  assert.equal(normalizePlaceName("九华苑"), "九华苑", "普通名字不该被前缀正则吃掉");
});

test("实体键 → 人读标签", () => {
  assert.equal(entityLabelOf("place:home"), "家");
  assert.equal(entityLabelOf("place:work"), "公司");
  assert.equal(entityLabelOf("place:frequent"), "常去地点");
  assert.equal(entityLabelOf("field:居住地"), "居住地");
});

test("坐标判据：同点不同名 = 同一地点", () => {
  const home: ProfileEntityRef = { key: "place:home", value: "九华苑", ...HOME };
  const nearby: ProfileEntityRef = {
    key: "place:frequent",
    value: "下五屯小区",
    latitude: 25.0901,
    longitude: 104.9001,
    radiusMeters: 120,
  };
  assert.ok(samePlaceByCoord(home, nearby));
  assert.ok(isSameProfileEntity(home, nearby));
});

test("坐标优先：同名但相距很远 = 两个地点（连锁店/重名小区）", () => {
  const home: ProfileEntityRef = { key: "place:home", value: "九华苑", ...HOME };
  const far: ProfileEntityRef = {
    key: "place:frequent",
    value: "九华苑",
    latitude: 26.5,
    longitude: 106.6,
    radiusMeters: 150,
  };
  assert.ok(!isSameProfileEntity(home, far));
});

test("缺坐标退回名称强判据：跨槽位同名也合并", () => {
  const home: ProfileEntityRef = { key: "place:home", value: "九华苑" };
  const frequent: ProfileEntityRef = { key: "place:frequent", value: "九华苑小区" };
  assert.ok(isSameProfileEntity(home, frequent));
});

test("名称弱判据仅同 kind 且无坐标时生效（不误并「九华苑超市」）", () => {
  const frequent: ProfileEntityRef = { key: "place:frequent", value: "九华苑" };
  const sameKind: ProfileEntityRef = { key: "place:frequent", value: "下五屯九华苑" };
  assert.ok(samePlaceByNameWeak(frequent, sameKind));

  const home: ProfileEntityRef = { key: "place:home", value: "九华苑" };
  const market: ProfileEntityRef = { key: "place:frequent", value: "九华苑超市" };
  assert.ok(!isSameProfileEntity(home, market), "跨 kind 的包含关系不采信");
});

test("解析画像行：家/公司带标签，裸名是常去地点，坐标被带入", () => {
  const parsed = parsePlaceValueEntities(
    "常去地点",
    "家=九华苑、公司=科技园、万峰林",
    new Map([["九华苑", HOME]]),
  );
  assert.deepEqual(
    parsed.map((e) => `${e.key}:${e.value}`),
    ["place:home:九华苑", "place:work:科技园", "place:frequent:万峰林"],
  );
  assert.equal(parsed[0]!.latitude, HOME.latitude);
});

test("原 bug 回归：家同时是高频地点时不被写成两行", () => {
  const existing = parsePlaceValueEntities("常去地点", "家=九华苑");
  const incoming = parsePlaceValueEntities(
    "常去地点",
    "九华苑、万峰林",
    new Map([["九华苑", HOME]]),
  );
  const { merged } = mergeProfileEntities(existing, incoming);
  assert.equal(merged.filter((e) => e.key === "place:home").length, 1);
  assert.ok(merged.some((e) => e.value === "万峰林"), "高频地点仍保留");
});

test("单值槽位 latest-wins：搬家后旧家被替换", () => {
  const { merged, decisions } = mergeProfileEntities(
    parsePlaceValueEntities("常去地点", "家=九华苑"),
    parsePlaceValueEntities("常去地点", "家=新小区"),
  );
  const homes = merged.filter((e) => e.key === "place:home");
  assert.equal(homes.length, 1);
  assert.equal(homes[0]!.value, "新小区");
  assert.ok(decisions.some((d) => d.includes("槽位更新")));
});

test("同一实体不同写法：保留信息更全的名称", () => {
  const { merged } = mergeProfileEntities(
    [{ key: "place:home", value: "九华苑" }],
    [{ key: "place:home", value: "九华苑小区" }],
  );
  assert.equal(merged.length, 1);
  assert.equal(merged[0]!.value, "九华苑小区");
});
