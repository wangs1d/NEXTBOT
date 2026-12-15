import test from "node:test";
import assert from "node:assert/strict";

import {
  decorEquivalentName,
  pickBestAttractionPic,
} from "../src/skills/travel-planning/travel-planning-service.js";

/**
 * 整批取图（2026-12-15 用户定调「一次调用把景点图都拿到」）的核心判据：
 * 从飞猪城市级榜单里按名匹配官图。这里只锁匹配策略——网络与下载在
 * travel-poi-image-source.test.ts 覆盖。
 *
 * 底线：**宁缺不串**。同城景点之间错配（把西湖音乐喷泉的图放到西湖）比没图严重，
 * 12-09 国家博物馆北京/马尔代夫串图就是这类事故。
 */
const hot = [
  { name: "郭庄", mainPic: "https://img.alicdn.com/guozhuang.jpg", latitude: 30.24, longitude: 120.13 },
  { name: "西湖音乐喷泉", mainPic: "https://img.alicdn.com/fountain.jpg" },
  { name: "灵隐寺", mainPic: "https://img.alicdn.com/lingyin.jpg" },
  { name: "故宫博物院", mainPic: "https://img.alicdn.com/gugong.jpg" },
  { name: "无图景点" },
];

test("同名精确命中，并带出坐标", () => {
  const hit = pickBestAttractionPic("郭庄", hot, "杭州");
  assert.equal(hit?.pic, "https://img.alicdn.com/guozhuang.jpg");
  assert.equal(hit?.latitude, 30.24);
});

test("包含关系命中：故宫 → 故宫博物院（同一实体，剥装饰后缀后等价）", () => {
  const hit = pickBestAttractionPic("故宫", hot, "北京");
  assert.equal(hit?.pic, "https://img.alicdn.com/gugong.jpg");
});

test("不串图：西湖不认西湖音乐喷泉（那是另一个地点）", () => {
  assert.equal(pickBestAttractionPic("西湖", hot, "杭州"), null);
});

test("榜单里没有这个景点就返回 null，退给逐点兜底", () => {
  assert.equal(pickBestAttractionPic("凡尔赛宫", hot, "巴黎"), null);
});

test("没有 mainPic 的条目不参与匹配", () => {
  assert.equal(pickBestAttractionPic("无图景点", hot, "杭州"), null);
});

test("装饰词等价：西溪湿地 ↔ 西溪国家湿地公园（严格打分是 0，靠第二趟救回）", () => {
  const list = [{ name: "西溪国家湿地公园", mainPic: "https://img.alicdn.com/xixi.jpg" }];
  assert.equal(pickBestAttractionPic("西溪湿地", list, "杭州")?.pic, "https://img.alicdn.com/xixi.jpg");
  assert.equal(decorEquivalentName("西溪湿地", "西溪国家湿地公园"), true);
});

test("装饰词等价不越界：国家博物馆 ≠ 苏州博物馆（重合度只有 0.5）", () => {
  assert.equal(decorEquivalentName("国家博物馆", "苏州博物馆"), false);
  const list = [{ name: "苏州博物馆", mainPic: "https://img.alicdn.com/szbwg.jpg" }];
  assert.equal(pickBestAttractionPic("国家博物馆", list, "苏州"), null);
});

test("装饰词等价不越界：西湖 ≠ 西湖音乐喷泉 / 灵隐寺 ≠ 灵隐飞来峰", () => {
  assert.equal(decorEquivalentName("西湖", "西湖音乐喷泉"), false);
  assert.equal(decorEquivalentName("灵隐寺", "灵隐飞来峰"), false);
});
