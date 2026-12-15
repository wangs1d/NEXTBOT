/**
 * 手机端行程地图「首帧相机」验证（2026-12-15）
 *
 * 目的：确认进地图后相机不再先落在城市中心/zoom13、再硬切到景点 bbox。
 * 做法：POST 一份杭州 Day1 载荷 → 打开 /travel-map/mobile?mapOnly=1&day=0 →
 *       每 60ms 采样 AMap 相机的 zoom / center，输出轨迹与首末差值。
 *
 * 用法：node scratch/verify-mobile-map-camera.mjs
 */
import { chromium } from "playwright";

const BASE = process.env.MAP_VERIFY_BASE || "http://127.0.0.1:3000";

/** 杭州中心（载荷 center）+ 5 个景点：首帧若按旧逻辑会以 center/zoom13 出图 */
const payload = {
  title: "杭州 3 日慢慢走",
  destination: "杭州",
  dataQuality: "full",
  center: { latitude: 30.2741, longitude: 120.1551 },
  days: [
    {
      label: "Day 1",
      subtitle: "西湖一圈",
      items: [
        { name: "断桥残雪", type: "attraction", time: "09:00", duration: 60, latitude: 30.2593, longitude: 120.1505 },
        { name: "白堤 · 平湖秋月", type: "attraction", time: "10:10", duration: 50, latitude: 30.2536, longitude: 120.1464 },
        { name: "孤山 · 西泠印社", type: "attraction", time: "11:10", duration: 60, latitude: 30.2549, longitude: 120.1405 },
        { name: "曲院风荷", type: "attraction", time: "13:30", duration: 70, latitude: 30.2455, longitude: 120.1320 },
        { name: "雷峰塔", type: "attraction", time: "15:10", duration: 80, latitude: 30.2330, longitude: 120.1470 },
      ],
    },
  ],
};

const post = await fetch(`${BASE}/travel-plans`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(payload),
});
if (!post.ok) throw new Error(`POST /travel-plans ${post.status}`);
const { id } = await post.json();
console.log("payload id:", id);

const url = `${BASE}/travel-map/mobile?id=${id}&mapOnly=1&day=0&v=3`;
const browser = await chromium.launch();
const page = await browser.newPage({
  viewport: { width: 393, height: 852 },
  deviceScaleFactor: 2,
  isMobile: true,
  hasTouch: true,
  userAgent:
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36",
});

// 页面脚本执行前挂采样器：window.MMAP 是顶层 var（= window.MMAP）
await page.addInitScript(() => {
  window.__camLog = [];
  const t0 = Date.now();
  window.__camTimer = setInterval(() => {
    const m = window.MMAP;
    if (!m || typeof m.getZoom !== "function") return;
    try {
      const z = m.getZoom();
      const c = m.getCenter();
      window.__camLog.push({
        t: Date.now() - t0,
        zoom: +Number(z).toFixed(3),
        lng: +Number(c.getLng()).toFixed(6),
        lat: +Number(c.getLat()).toFixed(6),
        state: window.MMAP_STATE || "",
      });
    } catch (e) { /* 建图未完成 */ }
  }, 60);
});

await page.goto(url, { waitUntil: "domcontentloaded" });
await page.waitForTimeout(9000);

const log = await page.evaluate(() => window.__camLog || []);
const state = await page.evaluate(() => ({
  mmapState: window.MMAP_STATE || "",
  hasAMap: !!window.AMap,
  keyReady: !!window.AMAP_KEY_READY,
  camKey: window.camKey || "",
}));
console.log("env:", state);
console.log("samples:", log.length);

const stops = payload.days[0].items;
/** 相机 getCenter() 返回的是 GCJ-02（高德坐标系），期望值要先用页面同款
 *  wgs2gcj 换算，否则会混进 500~1000m 的坐标系偏移。 */
const gcj = await page.evaluate(
  (arr) => arr.map(([lng, lat]) => window.wgs2gcj(lng, lat)),
  stops.map((s) => [s.longitude, s.latitude]),
);
const distTo = (cam, [lng, lat]) =>
  Math.hypot((cam.lat - lat) * 111320, (cam.lng - lng) * 111320 * Math.cos((lat * Math.PI) / 180));

if (!log.length) {
  console.log("未采到相机样本（AMap 未建图/WebGL 不可用），无法做首帧对比");
} else {
  console.log("first 4:", log.slice(0, 4));
  console.log("last 2:", log.slice(-2));
  const a = log[0], b = log[log.length - 1];
  const dZoom = Math.abs(b.zoom - a.zoom);
  const dMeters = Math.hypot((b.lat - a.lat) * 111320,
    (b.lng - a.lng) * 111320 * Math.cos((a.lat * Math.PI) / 180));
  const dFirstStop = distTo(a, gcj[0]);
  console.log(`首帧：zoom ${a.zoom} @ ${a.lng},${a.lat}，距第一站 ${Math.round(dFirstStop)}m`);
  console.log(`首帧→末帧：Δzoom ${dZoom.toFixed(3)}，位移 ${Math.round(dMeters)}m`);
  console.log(Math.abs(a.zoom - 15.6) < 0.01 && dFirstStop <= 150 && dZoom < 0.01 && dMeters <= 20
    ? "PASS 进去就是第一站（15.6 级），首帧后再无相机移动"
    : "检查：首帧未落在第一站，或进入后相机仍有位移");

  // ── 交互验证 1：原生侧切站（新 sync）应平滑推到目标站 ──
  await page.evaluate(() => {
    window.__camLog = [];
    window.__travelPanel.sync(0, 3);
  });
  await page.waitForTimeout(2200);   // 高德动画实际约 1s，留足收尾再取末值
  const syncProbe = await page.evaluate(() => {
    const items = window.PLAN.days[window.state.day].stops;
    return {
      last: (window.__camLog || []).slice(-1)[0] || null,
      cur: window.state.cur,
      curName: items[window.state.cur] && items[window.state.cur].name,
      target: window.curMapLoc(items),
      names: items.map((s) => s.name),
      moves: (window.__camLog || []).filter((x, i, arr) => i && (x.zoom !== arr[i - 1].zoom || x.lng !== arr[i - 1].lng)).length,
    };
  });

  // ── 交互验证 2：老客户端路径（showDay + focusStop 两次 render）也落到最终站 ──
  await page.evaluate(() => {
    window.__camLog = [];
    window.__travelPanel.showDay(0);
    window.__travelPanel.focusStop(1);
  });
  await page.waitForTimeout(2200);
  const legacyProbe = await page.evaluate(() => ({
    last: (window.__camLog || []).slice(-1)[0] || null,
    cur: window.state.cur,
  }));

  const dB = syncProbe.last ? distTo(syncProbe.last, gcj[3]) : Infinity;
  const dC = legacyProbe.last ? distTo(legacyProbe.last, gcj[1]) : Infinity;
  console.log("页面站点顺序:", syncProbe.names);
  console.log(`sync(0,3) 目标站=${syncProbe.curName} targetGCJ=${JSON.stringify(gcj[3])}`);
  console.log(`sync(0,3) 相机末值=${JSON.stringify(syncProbe.last)}`);
  console.log(`sync(0,3) → cur=${syncProbe.cur}，末值距第 4 站 ${Math.round(dB)}m，过渡样本 ${syncProbe.moves} 个`);
  console.log(`showDay(0)+focusStop(1) → cur=${legacyProbe.cur}，末值距第 2 站 ${Math.round(dC)}m`);
  console.log(syncProbe.cur === 3 && legacyProbe.cur === 1 && dB <= 150 && dC <= 150
    ? "PASS 切站后相机落到目标站（推移，不硬跳）"
    : "检查：切站后相机未到目标站");
}
await browser.close();
