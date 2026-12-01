/**
 * 自适应目录的图世界缓存边界（2026-12-01）。
 *
 * 背景：`graphServiceCache` 以 catalog 签名为键且**无淘汰**。签名随「延迟目录结构」
 * 变化（不同会话可见面不同 → 不同签名），每个新签名都会建一份完整内存图
 * （O(n) upsert + 灌边）。会话一多，RSS 单调上涨且不回落。
 *
 * 这里锁定：多种目录结构反复检索后，缓存条目数不超过上限，且构建次数可观测。
 */
import assert from "node:assert/strict";
import test from "node:test";

import { buildDeferredCatalog } from "../src/tools/tool-search/catalog.js";
import { adaptiveGraphCacheStats, adaptiveSearchDeferredTools } from "../src/tools/tool-search/adaptive-catalog.js";

function tool(name: string, description: string) {
  return {
    type: "function" as const,
    function: {
      name,
      description,
      parameters: { type: "object", properties: { q: { type: "string" } } },
    },
  };
}

test("多种目录结构反复检索时，图世界缓存有界", async () => {
  const fingerprints = 12;
  for (let i = 0; i < fingerprints; i += 1) {
    const catalog = buildDeferredCatalog([
      tool(`t${i}_open`, `第 ${i} 组：打开网页并读取正文`),
      tool(`t${i}_close`, `第 ${i} 组：关闭浏览器会话`),
    ]);
    // 低置信 query 才会触发图扩展（高置信走纯词面/意图路径，不建图）。
    await adaptiveSearchDeferredTools(catalog, "嗯", 2);
  }

  const stats = adaptiveGraphCacheStats();
  assert.ok(stats.max > 0, "上限必须显式配置");
  assert.equal(
    stats.entries,
    stats.max,
    `结构数 ${fingerprints} > 上限 ${stats.max}：缓存应被填满且不再增长（实际 ${stats.entries}）`,
  );
  assert.ok(stats.built >= fingerprints, `应至少构建 ${fingerprints} 次（实际 ${stats.built}）`);
  assert.ok(stats.evicted > 0, "超出上限后应发生淘汰");
});
