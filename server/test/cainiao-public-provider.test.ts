/**
 * 菜鸟 H5 免登录查询通道单测（2026-12-31，完全免费、不需要 key）。
 *
 * 用本地假 HTTP 服务器模拟 h5api.m.taobao.com 的 mtop 网关：
 *   - /h5/mtop.taobao.logisticsdetailtracequeryservice.querycpbymailno/1.0/  → 单号识别
 *   - /h5/mtop.taobao.logisticstracedetailservice.queryalltrace/1.0/        → 轨迹查询
 * 锁住：token 握手（TOKEN_EMPTY 后带 cookie 重签重试）、京东物流 tpCode=JD 映射成京东物流、
 * 已签收状态与节点/快递员解析、空轨迹 → no_track、风控 → rate_limited。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import {
  createCainiaoPublicProvider,
  mapCainiaoStatus,
} from "../src/services/parcel-tracking/cainiao-public-provider.js";

type Handler = (req: { url: URL; cookie: string; data: Record<string, unknown> }) => {
  body: unknown;
  setCookie?: string[];
};

async function withMtop(handler: Handler, fn: (baseUrl: string, calls: () => number) => Promise<void>): Promise<void> {
  let count = 0;
  const server: Server = createServer((req, res) => {
    count += 1;
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const data = JSON.parse(url.searchParams.get("data") ?? "{}") as Record<string, unknown>;
    const out = handler({ url, cookie: String(req.headers.cookie ?? ""), data });
    res.writeHead(200, {
      "content-type": "application/json",
      ...(out.setCookie ? { "set-cookie": out.setCookie } : {}),
    });
    res.end(JSON.stringify(out.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`, () => count);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const TRACE_PATH = "/h5/mtop.taobao.logisticstracedetailservice.queryalltrace/1.0/";
const CP_PATH = "/h5/mtop.taobao.logisticsdetailtracequeryservice.querycpbymailno/1.0/";

test("菜鸟免登录：token 握手 + 查询京东物流单号 → 已签收/节点/快递员都对", async () => {
  await withMtop(
    ({ url, cookie }) => {
      if (url.pathname === CP_PATH) {
        return {
          body: { ret: ["SUCCESS::调用成功"], data: { result: [{ tpCode: "JD", tpName: "其他物流" }] } },
        };
      }
      if (url.pathname === TRACE_PATH) {
        // 第一次没有 _m_h5_tk → 网关要求 token（同时下发 cookie）
        if (!/ _m_h5_tk=/.test(` ${cookie}`) && !cookie.includes("_m_h5_tk=")) {
          return {
            body: { ret: ["FAIL_SYS_TOKEN_EMPTY::令牌为空"] },
            setCookie: ["_m_h5_tk=abc123_999; Path=/", "_m_h5_tk_enc=enc999; Path=/"],
          };
        }
        return {
          body: {
            ret: ["SUCCESS::调用成功"],
            data: {
              result: [
                {
                  mailNo: "JDVD11464010330",
                  packageStatus: { status: "已签收", statusCode: "TMS_SIGN", newStatusCode: "SIGN" },
                  cp: { tpCode: "JD", tpName: "其他物流", cpLogUrl: "https://img.alicdn.com/jd-logo.png" },
                  currentAddress: "黔西南州",
                  serviceProvider: { providerName: "李生毅", mobilePhone: "16685501203" },
                  fullTraceDetail: [
                    {
                      time: "2026-12-28 10:06:49",
                      desc: "您的快件已送达至【凯辉超】，快递员：李生毅",
                      status: "SIGN",
                      action: "TMS_SIGN",
                      statusDesc: "已签收",
                      facilityName: "黔西南金州站",
                    },
                    {
                      time: "2026-12-26 15:36:30",
                      desc: "京东快递已收取件",
                      status: "ACCEPT",
                      action: "TMS_ACCEPT",
                      statusDesc: "已揽件",
                    },
                  ],
                },
              ],
            },
          },
        };
      }
      return { body: { ret: ["FAIL_SYS_API_NOT_FOUNDED::接口不存在"] } };
    },
    async (baseUrl, calls) => {
      const provider = createCainiaoPublicProvider({ baseUrl });
      assert.equal(provider.name, "cainiao_public");
      const r = await provider.query({ com: null, num: "JDVD11464010330" });
      assert.equal(r.ok, true);
      if (!r.ok) return;
      assert.equal(r.com, "jd");
      assert.equal(r.status, "delivered");
      assert.equal(r.nodes.length, 2);
      assert.equal(r.nodes[0]!.text.includes("送达"), true);
      assert.equal(r.nodes[0]!.area, "黔西南金州站");
      assert.equal(r.courier?.name, "李生毅");
      assert.equal(r.courier?.phone, "16685501203");
      // 品牌 logo / 当前城市 / 节点中文状态（2026-12-31 接入）
      assert.equal(r.carrierLogo, "https://img.alicdn.com/jd-logo.png");
      assert.equal(r.currentCity, "黔西南州");
      assert.equal(r.nodes[0]!.statusText, "已签收");
      assert.equal(r.nodes[1]!.statusText, "已揽件");
      // 识别 1 次 + 轨迹首次 TOKEN_EMPTY + 带 cookie 重试 1 次
      assert.equal(calls() >= 3, true);
    },
  );
});

test("菜鸟免登录：轨迹为空 → no_track；风控 → rate_limited；无识别 → not_found", async () => {
  await withMtop(
    ({ url }) => {
      if (url.pathname === CP_PATH) return { body: { ret: ["SUCCESS::调用成功"], data: { result: [] } } };
      return {
        body: { ret: ["SUCCESS::调用成功"], data: { result: [{ mailNo: "SF0000000000", fullTraceDetail: [] }] } },
      };
    },
    async (baseUrl) => {
      const provider = createCainiaoPublicProvider({ baseUrl });
      const r = await provider.query({ com: "shunfeng", num: "SF0000000000" });
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.error, "no_track");
      const none = await provider.query({ com: null, num: "3724418005815828" });
      assert.equal(none.ok, false);
      if (!none.ok) assert.equal(none.error, "not_found");
    },
  );

  await withMtop(
    () => ({ body: { ret: ["FAIL_SYS_TRAFFIC_LIMIT::触发限流"] } }),
    async (baseUrl) => {
      const provider = createCainiaoPublicProvider({ baseUrl });
      const r = await provider.query({ com: "jd", num: "JDVD11464010330" });
      assert.equal(r.ok, false);
      if (!r.ok) assert.equal(r.error, "rate_limited");
    },
  );
});

test("菜鸟状态归一：结构化码与中文文案都能映射", () => {
  assert.equal(mapCainiaoStatus({ statusCode: "TMS_SIGN" }), "delivered");
  assert.equal(mapCainiaoStatus({ status: "已签收" }), "delivered");
  assert.equal(mapCainiaoStatus({ status: "派送中" }), "out_for_delivery");
  assert.equal(mapCainiaoStatus({ statusCode: "TMS_ACCEPT" }), "collected");
  assert.equal(mapCainiaoStatus({ status: "运输中" }), "in_transit");
  assert.equal(mapCainiaoStatus({ status: "退回中" }), "returned");
  assert.equal(mapCainiaoStatus({ status: "异常" }), "exception");
  assert.equal(mapCainiaoStatus({ status: "未知状态" }), null);
});
