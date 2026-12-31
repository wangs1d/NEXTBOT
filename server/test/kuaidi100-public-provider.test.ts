/**
 * 快递100 网页公开接口通道单测（2026-12-31，免 key）。
 *
 * 用本地假 HTTP 服务器模拟 www.kuaidi100.com 的两个公开接口：
 *   - /autonumber/autoComNum → 单号识别（auto[].comCode）
 *   - /query                → 轨迹查询（与 poll 接口同形响应）
 * 锁住：认不出单号如实 not_found（不猜）、「查无结果」不能当轨迹节点（防误判成已签收）、
 * 验证码 → rate_limited、网络错误 → network、正常轨迹能正确映射状态/节点。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import {
  autoDetectCarrierPublic,
  createKuaidi100PublicProvider,
  queryKuaidi100Public,
} from "../src/services/parcel-tracking/kuaidi100-public-provider.js";

type Routes = Record<string, (url: URL) => { status?: number; body: unknown }>;

async function withServer(routes: Routes, fn: (baseUrl: string) => Promise<void>): Promise<void> {
  const server: Server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const handler = routes[url.pathname];
    if (!handler) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not found" }));
      return;
    }
    const out = handler(url);
    res.writeHead(out.status ?? 200, { "content-type": "application/json" });
    res.end(JSON.stringify(out.body));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test("公开接口：单号识别 + 查询轨迹 → ok，状态/节点/承运商正确", async () => {
  await withServer(
    {
      "/autonumber/autoComNum": (url) => {
        assert.equal(url.searchParams.get("text"), "773123456789012");
        return { body: { auto: [{ comCode: "shentong", name: "申通快递" }], autoDest: [] } };
      },
      "/query": (url) => {
        assert.equal(url.searchParams.get("type"), "shentong");
        assert.equal(url.searchParams.get("postid"), "773123456789012");
        return {
          body: {
            message: "ok",
            nu: "773123456789012",
            com: "shentong",
            status: "200",
            state: "0",
            ischeck: "0",
            data: [
              { time: "2026-12-30 18:00:00", context: "【杭州】快件已到达 杭州转运中心", ftime: "2026-12-30 18:00:00" },
              { time: "2026-12-30 10:00:00", context: "【杭州】申通快递 已收取快件", ftime: "2026-12-30 10:00:00" },
            ],
          },
        };
      },
    },
    async (baseUrl) => {
      const provider = createKuaidi100PublicProvider({ baseUrl });
      assert.equal(provider.name, "kuaidi100_public");
      assert.equal(provider.isConfigured(), true);
      const r = await provider.query({ com: null, num: "773123456789012" });
      assert.equal(r.ok, true);
      if (!r.ok) return;
      assert.equal(r.com, "shentong");
      assert.equal(r.status, "in_transit");
      assert.equal(r.nodes.length, 2);
      assert.equal(r.nodes[0]!.text.includes("杭州转运中心"), true);
    },
  );
});

test("公开接口：data 里只有「查无结果」→ no_track（绝不能当轨迹/已签收）", async () => {
  await withServer(
    {
      "/query": () => ({
        body: {
          message: "ok",
          nu: "3724418005815828",
          com: "shunfeng",
          status: "200",
          state: "3",
          ischeck: "1",
          data: [{ time: "2026-12-13 16:23:49", context: "查无结果", ftime: "2026-12-13 16:23:49" }],
        },
      }),
    },
    async (baseUrl) => {
      const r = await queryKuaidi100Public({ baseUrl }, { com: "shunfeng", num: "3724418005815828" });
      assert.equal(r.ok, false);
      if (r.ok) return;
      assert.equal(r.error, "no_track");
      assert.equal(/查无结果/.test(r.message), true);
    },
  );
});

test("公开接口：识别不出快递公司 → auto 为空 → not_found（不猜公司）", async () => {
  await withServer(
    {
      "/autonumber/autoComNum": () => ({ body: { comCode: "", num: "3724418005815828", auto: [], autoDest: [] } }),
    },
    async (baseUrl) => {
      const candidates = await autoDetectCarrierPublic(baseUrl, "3724418005815828");
      assert.deepEqual(candidates, []);
      const provider = createKuaidi100PublicProvider({ baseUrl });
      const r = await provider.query({ com: null, num: "3724418005815828" });
      assert.equal(r.ok, false);
      if (r.ok) return;
      assert.equal(r.error, "not_found");
    },
  );
});

test("公开接口：验证码/风控 → rate_limited；网络失败 → network", async () => {
  await withServer(
    {
      "/query": () => ({ body: { message: "请完成验证码校验", status: "504", data: [] } }),
    },
    async (baseUrl) => {
      const r = await queryKuaidi100Public({ baseUrl }, { com: "shentong", num: "773123456789012" });
      assert.equal(r.ok, false);
      if (r.ok) return;
      assert.equal(r.error, "rate_limited");
    },
  );
  await withServer(
    {
      "/query": () => ({ status: 502, body: { error: "bad gateway" } }),
    },
    async (baseUrl) => {
      const r = await queryKuaidi100Public({ baseUrl }, { com: "shentong", num: "773123456789012" });
      assert.equal(r.ok, false);
      if (r.ok) return;
      assert.equal(r.error, "network");
    },
  );
});
