import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * 机票/火车票「只有出发地+目的地」的兜底（2026-12-11 事故修）：
 * 无班次号时不再报「缺少 code（航班号）」，而是按城市/日期实查班次；
 * 查不到时如实说没票源，而不是把内部参数校验扔给用户转述。
 */

process.env.NEXTBOT_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "travel-ticket-fallback-test-"),
);

const { TravelTicketProvider } = await import(
  "../src/services/booking/providers/travel-ticket-provider.js"
);

test("无 code、有 from/to：返回无票源说明而不是「缺少 code」", async () => {
  const provider = new TravelTicketProvider();
  const res = await provider.search(
    { params: { type: "flight", from: "徐州", to: "长沙", departTime: "2026-12-20" } } as never,
    {} as never,
  );
  if (!res.ok) {
    assert.match(res.error ?? "", /未查到徐州→长沙/);
    assert.doesNotMatch(res.error ?? "", /缺少 code/);
  } else {
    // 本机装了 FlyAI 时会有真实班次：只要求不再拿参数校验错误当结果
    assert.ok((res.options?.length ?? 0) > 0);
  }
});

test("无 code 且无 from/to：报缺什么，且指引两种可用输入", async () => {
  const provider = new TravelTicketProvider();
  const res = await provider.search(
    { params: { type: "train" } } as never,
    {} as never,
  );
  assert.equal(res.ok, false);
  assert.match(res.error ?? "", /缺少 from\/to/);
});
