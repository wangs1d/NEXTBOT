/**
 * 站点经验测试：只记「点得通的元素名」、有界、落盘可复用、坏文件不炸。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BrowserSiteMemory } from "../src/services/browser-worker/site-memory.js";

/**
 * Windows 上 rm 会与挂起的原子写撞出 ENOTEMPTY（tmp 文件刚 rename 进来）。
 * 先等落盘链跑完，再带重试删——这是测试卫生，不是产品问题。
 */
async function cleanup(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}

test("记录成功点击 → 提示里出现元素名，重复点击去重靠前", async () => {
  const dir = await mkdtemp(join(tmpdir(), "site-memory-"));
  const mem = new BrowserSiteMemory(join(dir, "m.json"));
  try {
    assert.equal(await mem.hintFor("https://www.example.com/a"), "");
    await mem.recordClick("https://www.example.com/a", "button", "我的订单");
    await mem.recordClick("https://www.example.com/a", "button", "客服");
    await mem.recordClick("https://www.example.com/a", "button", "我的订单");
    const hint = await mem.hintFor("https://www.example.com/b");
    assert.match(hint, /我的订单/);
    // 重复点击后被提到最前
    assert.ok(hint.indexOf("我的订单") < hint.indexOf("客服"), hint);
  } finally {
    await cleanup(dir);
  }
});

test("落盘后新实例可读（同站点复用）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "site-memory-"));
  const file = join(dir, "m.json");
  try {
    const a = new BrowserSiteMemory(file);
    await a.recordClick("https://shop.example.com/item/1", "link", "加入购物车");
    await a.flush();
    const b = new BrowserSiteMemory(file);
    assert.match(await b.hintFor("https://shop.example.com/item/2"), /加入购物车/);
  } finally {
    await cleanup(dir);
  }
});

test("非法 URL / 空名不写脏数据", async () => {
  const dir = await mkdtemp(join(tmpdir(), "site-memory-"));
  try {
    const mem = new BrowserSiteMemory(join(dir, "m.json"));
    await mem.recordClick("not a url", "button", "x");
    await mem.recordClick("https://example.com/a", "button", "   ");
    assert.equal(await mem.hintFor("not a url"), "");
  } finally {
    await cleanup(dir);
  }
});

test("坏文件降级为空经验，不影响任务", async () => {
  const dir = await mkdtemp(join(tmpdir(), "site-memory-"));
  const file = join(dir, "m.json");
  try {
    await writeFile(file, "{ 这不是 json", "utf8");
    const mem = new BrowserSiteMemory(file);
    assert.equal(await mem.hintFor("https://example.com/a"), "");
    await mem.recordClick("https://example.com/a", "button", "确定");
    assert.match(await mem.hintFor("https://example.com/a"), /确定/);
  } finally {
    await cleanup(dir);
  }
});

test("每个站点最多 6 条经验（有界）", async () => {
  const dir = await mkdtemp(join(tmpdir(), "site-memory-"));
  try {
    const mem = new BrowserSiteMemory(join(dir, "m.json"));
    for (let i = 0; i < 12; i += 1) {
      await mem.recordClick("https://example.com/a", "button", `按钮${i}`);
    }
    const hint = await mem.hintFor("https://example.com/a");
    const count = (hint.match(/按钮/g) ?? []).length;
    assert.ok(count <= 6, `经验条数应收敛到 6，实际 ${count}`);
    assert.match(hint, /按钮11/, "最近使用的保留");
  } finally {
    await cleanup(dir);
  }
});
