/**
 * parcel-item-label 提取规则测试（2026-12-31）。
 *
 * 核心口径：只认明确的商品指称（《xxx》/「商品：xxx」/「您购买的xxx」/「宝贝：xxx」），
 * 模板话术（您的包裹已到驿站…）一律不冒充商品名——宁可不显示。
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  extractItemLabelFromSources,
  extractItemLabelFromText,
} from "../src/services/parcel-tracking/parcel-item-label.js";

test("《书名号》里的商品名直接提取", () => {
  assert.equal(extractItemLabelFromText("您的包裹《三体（全集）》已发出，运单号 SF123")?.label, "三体（全集）");
});

test("「商品：xxx」提取（冒号不吃进名字）", () => {
  assert.equal(extractItemLabelFromText("【淘宝】您购买的商品：无线蓝牙键盘 已发货")?.label, "无线蓝牙键盘");
});

test("「您购买的xxx」提取：尾随模板词截断", () => {
  assert.equal(extractItemLabelFromText("您购买的颈椎按摩仪已由顺丰揽收")?.label, "颈椎按摩仪");
});

test("模板话术不冒充商品名：驿站/取件码/签收通知一律 null", () => {
  assert.equal(extractItemLabelFromText("【菜鸟】您的包裹已到菜鸟驿站，取件码 8-2-3010，请及时领取"), null);
  assert.equal(extractItemLabelFromText("您的快件已签收，感谢使用顺丰速运"), null);
});

test("纯数字/英文片段不算商品名（可能是订单号）", () => {
  assert.equal(extractItemLabelFromText("商品：202612310001 已发货"), null);
});

test("过短片段丢弃；超长片段截到 30 字以内", () => {
  assert.equal(extractItemLabelFromText("商品：笔"), null);
  const long = extractItemLabelFromText(`商品：${"按摩".repeat(20)}仪`);
  assert.ok(long && long.label.length <= 30);
});

test("extractItemLabelFromSources：只认正文含该单号的文本", () => {
  const texts = [
    "您的包裹已到驿站（运单号 SF1234567890）", // 含单号但没有商品字样 → 不命中
    "【京东】订单包含《机械键盘》已发出，运单号 SF1234567890", // 命中
  ];
  assert.equal(extractItemLabelFromSources(texts, "sf1234567890"), "机械键盘");
});

test("extractItemLabelFromSources：没有一条命中就 null（绝不编造）", () => {
  assert.equal(
    extractItemLabelFromSources(["您的包裹已签收 JDVD123456"], "JDVD123456"),
    null,
  );
  assert.equal(extractItemLabelFromSources(["随便什么"], "SF123"), null);
});
