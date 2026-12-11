import test from "node:test";
import assert from "node:assert/strict";

import { PlanningService, decideDomestic } from "../src/skills/travel-planning/travel-planning-service.js";
import {
  lookupPlaceByLabelDetailed,
  lookupPlaceOpenMeteo,
  resetGazetteerStateForTests,
} from "../src/skills/travel-planning/wikidata-service.js";

/**
 * 海外地名解析兜底（2026-12-11 马尔代夫事故复盘）。
 *
 * 根因：海外/国内判定只依赖 QLever 地名解析；公共端点 429 限流期间回退链
 * 没有任何国家校验，高德把「马尔代夫」解析成河北保定同名地点，整城 POI
 * 检索跑偏。修复两层：
 *   1. QLever 429/网络异常与「查无此地」严格区分，不写 6h 负缓存；
 *   2. QLever 不可用时用 Open-Meteo（GeoNames）做国别闸，明确境外就直接
 *      采用其坐标，不再让高德抢答。
 *
 * 全部离线可跑（外网调用被桩替换）。
 */

const realFetch = globalThis.fetch;

test.afterEach(() => {
  globalThis.fetch = realFetch;
  resetGazetteerStateForTests();
});

function sparqlOk(): Response {
  return new Response(
    JSON.stringify({
      results: {
        bindings: [
          {
            item: { value: "http://www.wikidata.org/entity/Q826" },
            coord: { value: "Point(73.22 3.2)" },
            type: { value: "http://www.wikidata.org/entity/Q6256" },
          },
        ],
      },
    }),
    { status: 200, headers: { "content-type": "application/sparql-results+json" } },
  );
}

test("QLever 429 标记为不可用，且不把限流写成 6h「查无此地」负缓存", async (t) => {
  resetGazetteerStateForTests();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let qleverCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("qlever")) {
      qleverCalls++;
      return new Response("busy", { status: 429 });
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  const first = await lookupPlaceByLabelDetailed("马尔代夫");
  assert.equal(first.hit, null);
  assert.equal(first.unavailable, true, "429 必须标记为服务不可用，而不是地名不存在");

  const second = await lookupPlaceByLabelDetailed("马尔代夫");
  assert.equal(second.unavailable, true);
  assert.equal(qleverCalls, 1, "10 分钟冷却窗口内不再打 QLever");

  // 限流解除后必须重新查询并拿到结果——若 429 被写进负缓存，这里会依然是 null
  t.mock.timers.tick(11 * 60_000);
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("qlever")) return sparqlOk();
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  const third = await lookupPlaceByLabelDetailed("马尔代夫");
  assert.equal(third.hit?.qid, "Q826");
  assert.equal(third.unavailable, false);
});

test("Open-Meteo 解析：优先国家/首都级实体，带国家码与坐标", async () => {
  resetGazetteerStateForTests();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("open-meteo")) {
      return new Response(
        JSON.stringify({
          results: [
            { name: "马尔代夫星空营地", latitude: 38.8, longitude: 114.5, country_code: "CN", feature_code: "HUTS" },
            { name: "马尔代夫", latitude: 3.2, longitude: 73.0, country_code: "MV", feature_code: "PCLI", population: 500_000 },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  const hit = await lookupPlaceOpenMeteo("马尔代夫");
  assert.equal(hit?.countryCode, "MV");
  assert.equal(hit?.featureCode, "PCLI");
  assert.ok(Math.abs((hit?.center.latitude ?? 0) - 3.2) < 0.01);
  assert.ok(Math.abs((hit?.center.longitude ?? 0) - 73.0) < 0.01);
});

test("QLever 限流时 geocode 走 Open-Meteo 国别闸，不再采用高德同名国内坐标", async () => {
  resetGazetteerStateForTests();
  const svc = new PlanningService();
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("qlever")) return new Response("busy", { status: 429 });
    if (url.includes("open-meteo")) {
      return new Response(
        JSON.stringify({
          results: [
            { name: "马尔代夫", latitude: 3.2, longitude: 73.0, country_code: "MV", feature_code: "PCLI" },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    // 高德/Nominatim/Photon 都不该被问到
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  const geo = await (svc as unknown as {
    geocode(q: string): Promise<{ center: { latitude: number; longitude: number }; overseas?: boolean }>;
  }).geocode("马尔代夫");

  assert.ok(Math.abs(geo.center.latitude - 3.2) < 0.5, "应落在马尔代夫纬度");
  assert.ok(Math.abs(geo.center.longitude - 73.0) < 0.5, "应落在马尔代夫经度");
  assert.equal(geo.overseas, true, "解析结论必须携带国别信号，下游不再重复判定");
});

test("地名解析结果进程内缓存：同目的地二次 geocode 不重复打外网", async () => {
  resetGazetteerStateForTests();
  const svc = new PlanningService();
  let qleverCalls = 0;
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.includes("qlever")) {
      qleverCalls++;
      return sparqlOk();
    }
    throw new Error(`unexpected fetch: ${url}`);
  }) as typeof fetch;

  const geo = (svc as unknown as {
    geocode(q: string): Promise<{ overseas?: boolean }>;
  }).geocode.bind(svc);
  const first = await geo("马尔代夫");
  const second = await geo("马尔代夫");
  assert.equal(first.overseas, true);
  assert.equal(second.overseas, true);
  assert.equal(qleverCalls, 1, "第二次应命中解析缓存，不再外呼");
});

test("decideDomestic 优先级：解析结论 > 模型 region > 坐标围栏", () => {
  const malé = { latitude: 4.17, longitude: 73.51 };
  const xiamen = { latitude: 24.48, longitude: 118.08 };
  // 解析明确境外：即使模型说 domestic、坐标落在围栏内也不改判
  assert.equal(decideDomestic({ overseas: true, center: xiamen }, "domestic", xiamen), false);
  // 解析明确境内：模型说 overseas 也不改判
  assert.equal(decideDomestic({ overseas: false, center: malé }, "overseas", malé), true);
  // 解析无国别信号：模型提示生效
  assert.equal(decideDomestic({ center: malé }, "overseas", malé), false);
  assert.equal(decideDomestic({ center: malé }, "domestic", malé), true);
  // 都没有：回落坐标围栏
  assert.equal(decideDomestic(null, undefined, xiamen), true);
  assert.equal(decideDomestic(null, undefined, malé), false);
});
