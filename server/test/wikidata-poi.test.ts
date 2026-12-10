/**
 * Wikidata 国际 POI 查询契约单测（免 key 源）。
 *
 * 2026-12-10 起 Wikidata 从「仅景点」扩展到酒店/餐厅/咖啡：
 *   - 景点必须保留 sitelinks >= 3 的收录门槛；
 *   - 酒店/餐厅/咖啡不能设该门槛（马尔代夫 40 家酒店里仅 2 家有跨语言链接）；
 *   - 类目 QID 必须正确（hotel=Q27686 / restaurant=Q11707 / cafe=Q30022）；
 *   - 同名重复词条要去重，缺标签的 Q 占位项要丢弃。
 */

import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";

import { searchWikidataPois } from "../src/skills/travel-planning/wikidata-service.js";

const realFetch = globalThis.fetch;

interface Row {
  item: string;
  label: string;
  labelEn?: string;
  coord: string;
  sitelinks?: string;
}

function sparqlResponse(rows: Row[]): Response {
  return new Response(
    JSON.stringify({
      results: {
        bindings: rows.map((r) => ({
          item: { value: `http://www.wikidata.org/entity/${r.item}` },
          itemLabel: { value: r.label },
          itemLabelEn: { value: r.labelEn ?? r.label },
          coord: { value: r.coord },
          sitelinks: { value: r.sitelinks ?? "0" },
        })),
      },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

/** 记录请求 URL 并返回固定结果 */
function stubFetch(rows: Row[]): string[] {
  const queries: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    queries.push(decodeURIComponent(url));
    return sparqlResponse(rows);
  }) as typeof fetch;
  return queries;
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("searchWikidataPois（国际免 key POI 源）", () => {
  it("酒店按 Q27686 检索，且不设 sitelinks 门槛（真实小酒店没有跨语言链接）", async () => {
    const queries = stubFetch([
      { item: "Q1", label: "Ritz-Carlton Maldives", coord: "Point(73.580 4.605)", sitelinks: "0" },
      // 同名重复词条：必须去重
      { item: "Q2", label: "Ritz-Carlton Maldives", coord: "Point(73.581 4.606)", sitelinks: "0" },
      { item: "Q3", label: "Palm Gate", coord: "Point(73.652 4.372)", sitelinks: "0" },
    ]);

    const pois = await searchWikidataPois({ latitude: 4.175, longitude: 73.51 }, "hotel", 50, 12);

    assert.equal(pois.length, 2);
    assert.equal(pois[0]?.type, "hotel");
    assert.deepEqual(pois[0]?.tags, ["hotel"]);
    assert.equal(pois[0]?.id, "wd-Q1");
    assert.equal(queries[0]?.includes("wd:Q27686"), true);
    assert.equal(queries[0]?.includes("?s >= 3"), false);
    assert.equal(queries[0]?.includes("geof:latitude"), true);
  });

  it("景点保留 sitelinks >= 3 的收录门槛", async () => {
    const queries = stubFetch([
      { item: "Q10", label: "National Museum", coord: "Point(73.510 4.177)", sitelinks: "8" },
    ]);

    const pois = await searchWikidataPois({ latitude: 4.175, longitude: 73.51 }, "attraction", 25, 30);

    assert.equal(pois.length, 1);
    assert.equal(pois[0]?.type, "attraction");
    assert.equal(queries[0]?.includes("wd:Q570116"), true);
    assert.equal(queries[0]?.includes("FILTER(?s >= 3)"), true);
  });

  it("餐厅按 Q11707 检索，返回 type=restaurant", async () => {
    const queries = stubFetch([
      { item: "Q20", label: "Saphan Pla", coord: "Point(100.511 13.714)", sitelinks: "2" },
    ]);

    const pois = await searchWikidataPois({ latitude: 13.756, longitude: 100.501 }, "restaurant", 20, 20);

    assert.equal(pois[0]?.type, "restaurant");
    assert.equal(queries[0]?.includes("wd:Q11707"), true);
  });

  it("丢弃 QID 占位标签与非法坐标", async () => {
    stubFetch([
      { item: "Q30", label: "Q30", coord: "Point(73.5 4.1)" },
      { item: "Q31", label: "Broken", coord: "not-a-point" },
    ]);

    const pois = await searchWikidataPois({ latitude: 4.175, longitude: 73.51 }, "cafe", 15, 10);

    assert.equal(pois.length, 0);
  });
});
