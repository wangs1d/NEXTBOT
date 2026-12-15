import test from "node:test";
import assert from "node:assert/strict";

import {
  parseBingImageHtml,
  pickBingImages,
  titleMentionsPlace,
  upgradeOtaThumbUrl,
} from "../src/skills/travel-planning/travel-bing-images.js";

/**
 * 境外配图兜底：必应图片页解析 + 过滤（2026-12-15）。
 *
 * 背景：阿里云 ECS 到 Wikimedia 完全不通，Wikimedia 链路已删；飞猪官图只收录
 * 有商品在售的景点（凡尔赛宫 / 巴士底狱 0 收录）。境外只剩必应网页图搜一条路。
 * 必应结果是全网转载，必须靠三道闸把「水印图 / 缩略图 / 不是这个地点」挡掉。
 */
test("解析必应结果：m 属性里的 JSON 带 HTML 实体转义也能还原", () => {
  const payload = {
    murl: "https://n.sinaimg.cn/travel/versailles.jpg",
    turl: "https://tse1.mm.bing.net/th?id=OIP.x",
    t: "凡尔赛宫全景 - 新浪旅游",
    w: 1600,
    h: 1067,
  };
  const attr = JSON.stringify(payload).replace(/"/g, "&quot;");
  const html = `<a class="iusc" m="${attr}"><img src="x"></a>`;
  const items = parseBingImageHtml(html, 10);
  assert.equal(items.length, 1);
  assert.equal(items[0]?.murl, payload.murl);
  assert.equal(items[0]?.width, 1600);
  assert.equal(items[0]?.height, 1067);
  assert.equal(items[0]?.title, payload.t);
});

test("解析必应结果：按上限截断、同图去重、无 murl 的条目丢弃", () => {
  const mk = (murl: string) =>
    `<a m="${JSON.stringify({ murl, t: "凡尔赛宫", w: 1200, h: 900 }).replace(/"/g, "&quot;")}"></a>`;
  const html = [
    mk("https://a.com/1.jpg"),
    mk("https://a.com/1.jpg"),
    mk("https://a.com/2.jpg"),
    `<a m="${JSON.stringify({ t: "无图" }).replace(/"/g, "&quot;")}"></a>`,
    mk("https://a.com/3.jpg"),
  ].join("");
  const items = parseBingImageHtml(html, 2);
  assert.equal(items.length, 2, "去重后按 limit 截断");
  assert.equal(items[0]?.murl, "https://a.com/1.jpg");
  assert.equal(items[1]?.murl, "https://a.com/2.jpg");
});

test("过滤：水印图库域名一律不要（699pic / nipic / vcg 等）", () => {
  const items = [
    { murl: "https://img95.699pic.com/photo/x.jpg", title: "凡尔赛宫", width: 2000, height: 1300 },
    { murl: "https://img.zcool.nipic.com/y.jpg", title: "凡尔赛宫", width: 2000, height: 1300 },
    { murl: "https://n.sinaimg.cn/travel/ok.jpg", title: "凡尔赛宫", width: 1600, height: 1000 },
  ];
  const picked = pickBingImages("凡尔赛宫", items, 3);
  assert.deepEqual(picked, ["https://n.sinaimg.cn/travel/ok.jpg"]);
});

test("过滤：缩略图/图标尺寸不要，无尺寸字段的放行", () => {
  const items = [
    { murl: "https://a.com/small.jpg", title: "凡尔赛宫", width: 200, height: 150 },
    { murl: "https://a.com/nosize.jpg", title: "凡尔赛宫", width: 0, height: 0 },
    { murl: "https://a.com/big.jpg", title: "凡尔赛宫", width: 1200, height: 800 },
  ];
  assert.deepEqual(pickBingImages("凡尔赛宫", items, 3), [
    "https://a.com/nosize.jpg",
    "https://a.com/big.jpg",
  ]);
});

test("过滤：标题跟景点名对不上的不要（防串图）", () => {
  const items = [
    { murl: "https://a.com/eiffel.jpg", title: "埃菲尔铁塔夜景", width: 1600, height: 1000 },
    { murl: "https://a.com/versailles.jpg", title: "凡尔赛宫镜厅", width: 1600, height: 1000 },
  ];
  assert.deepEqual(pickBingImages("凡尔赛宫", items, 2), ["https://a.com/versailles.jpg"]);
});

test("过滤：有效候选不足 limit 时返回实际的张数，不凑数", () => {
  const items = [
    { murl: "https://a.com/ok.jpg", title: "巴士底狱广场", width: 1400, height: 900 },
    { murl: "https://a.com/no.jpg", title: "凯旋门", width: 1400, height: 900 },
  ];
  assert.deepEqual(pickBingImages("巴士底狱", items, 3), ["https://a.com/ok.jpg"]);
});

test("标题相关性用包含判定：整句描述的标题也算命中（打分会被长度摊薄成 0）", () => {
  assert.equal(titleMentionsPlace("凡尔赛宫", "法国凡尔赛宫【9】外景、正门、大理石庭院，北翼配殿-皇家"), true);
  assert.equal(titleMentionsPlace("凡尔赛宫", "巴黎凡尔赛宫_价格_海外门票价格_优惠预订_同程旅游"), true);
  assert.equal(titleMentionsPlace("凡尔赛宫", "埃菲尔铁塔夜景"), false);
  assert.equal(titleMentionsPlace("巴士底狱", "攻占巴士底狱 - 搜狗百科"), true);
});

test("历史画作/史料图过滤：攻占巴士底狱题材的大油画不要（那是画不是现状）", () => {
  const items = [
    { murl: "https://a.com/painting.jpg", title: "攻占巴士底狱 - 世界名画", width: 1200, height: 900 },
    { murl: "https://a.com/engraving.jpg", title: "巴士底狱 版画 1789", width: 1200, height: 900 },
    { murl: "https://a.com/photo.jpg", title: "巴士底广场 现状实拍", width: 1200, height: 900 },
  ];
  assert.deepEqual(pickBingImages("巴士底狱", items, 2), []);
  assert.deepEqual(pickBingImages("巴士底广场", items, 2), ["https://a.com/photo.jpg"]);
});

test("历史画作过滤不误伤：正常实拍标题里的「油画展/美术作品」只按地名相关性判", () => {
  assert.deepEqual(
    pickBingImages(
      "凡尔赛宫",
      [{ murl: "https://a.com/ok.jpg", title: "凡尔赛宫镜厅实拍", width: 1600, height: 1000 }],
      1,
    ),
    ["https://a.com/ok.jpg"],
  );
});

test("OTA 图床优先：有携程/去哪儿实拍就不先用百科图册", () => {
  const items = [
    { murl: "https://p1.ssl.qhimg.com/atlas.jpg", title: "凡尔赛宫图册_360百科", width: 1200, height: 900 },
    { murl: "https://youimg1.c-ctrip.com/target/a.jpg", title: "凡尔赛宫游玩攻略", width: 1200, height: 900 },
  ];
  const picked = pickBingImages("凡尔赛宫", items, 1);
  assert.deepEqual(picked, ["https://youimg1.c-ctrip.com/target/a.jpg"]);
});

test("去哪儿缩略图还原原图（_r_WxHxQ_hash 后缀去掉是 2048×1536 原图）", () => {
  const thumb =
    "https://img1.qunarzz.com/travel/poi/201211/15/7502515fc3c784f9ddb12cfb.jpg_r_640x480x70_95c8";
  assert.equal(
    upgradeOtaThumbUrl(thumb),
    "https://img1.qunarzz.com/travel/poi/201211/15/7502515fc3c784f9ddb12cfb.jpg",
  );
  // 线上真实形态：后缀末尾还带 .jpg
  assert.equal(
    upgradeOtaThumbUrl(
      "https://img1.qunarzz.com/travel/poi/201211/15/7502515fc3c784f9ddb12cfb.jpg_r_640x480x70_95c8499d.jpg",
    ),
    "https://img1.qunarzz.com/travel/poi/201211/15/7502515fc3c784f9ddb12cfb.jpg",
  );
  // 携程等没有尺寸后缀的 URL 原样保留
  const ctrip = "https://youimg1.c-ctrip.com/target/100v090000003p893B835.jpg";
  assert.equal(upgradeOtaThumbUrl(ctrip), ctrip);
});

test("还原后的 URL 参与去重：同一张图的缩略图与原图只留一份", () => {
  const base = "https://img1.qunarzz.com/travel/poi/a.jpg";
  const items = [
    { murl: `${base}_r_640x480x70_95c8`, title: "圣心堂", width: 0, height: 0 },
    { murl: `${base}_r_1280x960x90_ab12`, title: "圣心堂", width: 0, height: 0 },
  ];
  assert.deepEqual(pickBingImages("圣心堂", items, 2), [base]);
});
