/**
 * 分泡优化「改前 / 改后」效果预览生成器（2026-12-22）
 *
 * 只做预览，不改任何源码：
 *  - 改前：直接跑当前真实源码 StreamSegmenter（bubbleMode），按 4 字一片模拟流式；
 *  - 改后：按方案模拟——① 用户请求命中「整段交付意图」→ 硬锁整泡；
 *          ② chat 段一行 = 一条消息（换行切泡，句末标点不切，冒号引子与下一行同泡）；
 *          ③ structured 段整段一个泡。
 * 输出：scene1.png（拍图翻译）、scene2.png（闲聊不误伤 + 解释类）。
 */
import path from "node:path";
import fs from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, "../..");
const require = createRequire(path.join(repoRoot, "package.json"));
const { chromium } = require("playwright");

const segMod = await import(
  pathToFileURL(path.join(repoRoot, "server/src/agent/stream-segmenter.ts")).href
);
const StreamSegmenter = segMod.StreamSegmenter;

// ── 方案里的「整段交付意图」规则（与方案稿一致；落地时搬进 delivery-form.ts）──
const WHOLE_BUBBLE_INTENT_RULES = [
  /翻译|翻譯|译一下|译成|译为|译出来|中译[英日韩法德俄]|[英日韩法德俄]译中|英译汉|汉译英|\btranslate\b/i,
  /识别.{0,6}(文字|文本|字|内容)|提取.{0,6}(文字|文本|字|内容)|认(一下|识一下)?字|\bocr\b|念一下|朗读|读一下|读出来|写(的|了)(些)?(什么|啥)/i,
  /转写|转录|听写/,
  /润色|改写|重写|缩写|扩写|校对|纠错|改病句|(检查|改一下|看看).{0,6}(语法|错别字|标点|病句)/,
  /总结|概括|归纳|提炼|摘要|划重点/,
  /起草|代写|写(一)?(封|段|篇|条|份)(邮件|文案|通知|消息|祝福|请假|道歉|感谢|朋友圈|报告|总结|简介|介绍)/,
  /解释一下|解释下|讲解|讲一讲|讲讲|细说|(?<![你您])(什么意思|啥意思|什么含义)|怎么理解|什么原理/,
];
function proposedLock(userText) {
  return WHOLE_BUBBLE_INTENT_RULES.some((re) => re.test(userText));
}

/** 改前：真实 StreamSegmenter 行为（当前线上逻辑）。 */
async function runBefore(raw) {
  const frames = [];
  const seg = new StreamSegmenter(
    (text, _phase, meta) => frames.push({ text, bubble: (meta && meta.bubble) || "continue" }),
    {
      bubbleMode: true,
      segmentationEnabled: true,
      holdFirstSentence: false,
      bubbleGapMinMs: 0,
      bubbleGapMaxMs: 0,
      bubbleGapPerCharMs: 0,
      pauseMs: 0,
      interimReplyGapMs: 0,
    },
  );
  for (let i = 0; i < raw.length; i += 4) {
    seg.feed(raw.slice(i, i + 4));
    await seg.chain;
  }
  await seg.flushFinal();
  const bubbles = [];
  for (const f of frames) {
    if (f.bubble === "new" || bubbles.length === 0) bubbles.push(f.text);
    else bubbles[bubbles.length - 1] += f.text;
  }
  return bubbles.map((t) => t.trim()).filter(Boolean);
}

/** 改后：按方案模拟。 */
function runAfter(raw, locked) {
  let text = raw;
  const m = /^\s*\[RENDER_HINT:(\w+)\]\s*\n?/.exec(text);
  const form = m ? m[1] : "structured";
  if (m) text = text.slice(m[0].length);
  text = text.trim();
  if (locked || form !== "chat") return [text];
  // chat 段：一行 = 一条消息；冒号引子行与下一行同泡
  const lines = text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/[：:]$/u.test(line) && i + 1 < lines.length) {
      out.push(`${line}\n${lines[i + 1]}`);
      i += 1;
      continue;
    }
    out.push(line);
  }
  return out;
}

// ── 三个场景（模型正文）─────────────────────────────────────────────────────
const SCENES = [
  {
    id: "translate",
    image: "scene1.png",
    kicker: "场景 ① · 本次事故复现",
    title: "拍图翻译：译文应当整段一个绿泡",
    userText: "帮我翻译一下这张图",
    userPhoto: true,
    raw:
      "[RENDER_HINT:chat]\n" +
      "这是一张英文会议便签，译文如下：\n" +
      "给团队：\n" +
      "项目周会改到明天上午 10:00，在三楼会议室召开。请带上各自负责模块的进度说明，我们会逐项过一遍。\n" +
      "如果时间上有冲突，请回复这条消息，我来调整。\n" +
      "期待见到大家。\n" +
      "—— 小雨",
    beforeNote: "模型声明 [RENDER_HINT:chat] → 换行逐条切 + 句号逐句切，不限泡数",
    afterNote: "用户请求命中「翻译」→ 服务端硬锁整泡（无视模型声明）",
    beforeBullets: [
      "称呼、正文、落款全被切成一条条碎片",
      "译文要一条条拼着读，上下文断掉",
      "想复制整段译文得长按合并多次",
    ],
    afterBullets: [
      "译文整段落在一个绿泡里，一次读完",
      "长按即可整段复制 / 转发",
      "原文照片在上、完整译文在下，观感干净",
    ],
  },
  {
    id: "chat",
    image: "scene2.png",
    kicker: "场景 ② · 闲聊不误伤",
    title: "纯闲聊：仍按「一行一条」连发，不被误伤",
    userText: "在干嘛呢",
    userPhoto: false,
    raw:
      "[RENDER_HINT:chat]\n" +
      "刚把厨房收拾完，累瘫了。\n" +
      "你呢，今天下班这么早？晚上打算吃点啥？我准备煮个面凑合一下。要不要给你也带一份？",
    beforeNote: "chat 段按句号/问号硬切：一句话里的「想法」也被拆开",
    afterNote: "chat 段一行 = 一个想法 = 一条消息；换行才分条",
    beforeBullets: [
      "同一句话里的两个问句被切成两条",
      "半句「我准备煮个面…」自成一条，节奏被打断",
    ],
    afterBullets: [
      "两个想法 = 两条连发，节奏自然",
      "同一行内多少句都留在同一泡，不拆碎",
    ],
  },
  {
    id: "explain",
    image: "scene2.png",
    kicker: "场景 ③ · 解释类同样整泡",
    title: "概念解释：「什么意思」类请求整段一个泡",
    userText: "qPCR 是什么意思？",
    userPhoto: false,
    raw:
      "[RENDER_HINT:chat]\n" +
      "PCR 就是普通扩增，跑完要跑胶才能看到结果，适合确认有没有。\n" +
      "qPCR 是实时荧光定量，边扩增边测荧光，能直接读出初始模板量，回答的是有多少。\n" +
      "简单说：只想看有没有，用 PCR；想知道有多少，用 qPCR。",
    beforeNote: "模型声明 chat → 按行/句/分号切，解释被拆成多泡",
    afterNote: "用户请求命中「什么意思」→ 服务端硬锁整泡",
    beforeBullets: [
      "一个完整解释被切成几条，还要往上翻",
      "对比关系（普通 PCR vs qPCR）被拆散",
    ],
    afterBullets: [
      "解释整段一个泡，对比一眼看完",
      "锁的是交付粒度，不改变内容与语气",
    ],
  },
];

const results = [];
for (const s of SCENES) {
  const before = await runBefore(s.raw);
  const locked = proposedLock(s.userText);
  const after = runAfter(s.raw, locked);
  results.push({ ...s, before, after, locked });
  console.log(
    `${s.id}: locked=${locked} before=${before.length} 泡 → after=${after.length} 泡\n` +
      `   before: ${JSON.stringify(before)}\n   after:  ${JSON.stringify(after)}`,
  );
}

// ── HTML 渲染 ────────────────────────────────────────────────────────────────
const esc = (s) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const PHOTO_HTML = `
<div class="photo">
  <div class="note">
    <div class="note-line">To the team,</div>
    <div class="note-gap"></div>
    <div class="note-line">The weekly project meeting is moved to <b>10:00 a.m. tomorrow</b> in the 3F meeting room.</div>
    <div class="note-gap"></div>
    <div class="note-line">Please bring progress notes for your module — we'll go through them one by one. If you have a schedule conflict, reply to this message and I'll adjust.</div>
    <div class="note-gap"></div>
    <div class="note-line">Looking forward to seeing you all.</div>
    <div class="note-line note-sign">— Xiaoyu</div>
  </div>
</div>`;

const bubbleHtml = (text, idx, kind) => {
  const body = esc(text).replace(/\n/g, "<br/>");
  if (kind === "user") return `<div class="msg user"><div class="bubble user">${body}</div></div>`;
  return `<div class="msg"><div class="avatar"></div><div class="bubble">${idx != null ? `<span class="idx">泡 ${idx}</span>` : ""}${body}</div></div>`;
};

const columnHtml = (side, bubbles, note, bullets, s) => {
  const isBefore = side === "before";
  const bubbleList = bubbles.map((b, i) => bubbleHtml(b, i + 1)).join("");
  return `
  <div class="col ${isBefore ? "before" : "after"}">
    <div class="col-head">
      <span class="pill ${isBefore ? "bad" : "good"}">${isBefore ? "改前（当前线上）" : "改后（按此方案）"}</span>
      <span class="count">${bubbles.length} 个绿泡</span>
    </div>
    <div class="col-note">${esc(note)}</div>
    <div class="phone">
      <div class="chat">
        <div class="msg user">${
          s.userPhoto ? PHOTO_HTML : ""
        }<div class="bubble user">${esc(s.userText)}</div></div>
        ${bubbleList}
      </div>
    </div>
    <ul class="points ${isBefore ? "bad" : "good"}">
      ${bullets.map((b) => `<li>${esc(b)}</li>`).join("")}
    </ul>
  </div>`;
};

const BASE_CSS = `
:root{
  --bg:#0e1012; --panel:#15181b; --panel2:#1c2126; --line:#2a3037;
  --text:#eceff2; --muted:#98a2ad; --green:#95ec69; --ink:#10240a;
  --red:#ff9a9a; --amber:#ffd27a;
}
*{box-sizing:border-box}
body{margin:0;padding:30px 26px 34px;background:var(--bg);color:var(--text);
  font-family:"Microsoft YaHei UI","Microsoft YaHei","PingFang SC",-apple-system,sans-serif;
  -webkit-font-smoothing:antialiased}
.wrap{width:1400px;margin:0 auto}
.kicker{font-size:13px;color:var(--amber);letter-spacing:.4px;margin-bottom:6px;font-weight:600}
h1{font-size:26px;margin:0 0 8px;letter-spacing:.2px}
.sub{color:var(--muted);font-size:13.5px;margin-bottom:22px}
.sub b{color:#cfd6dd}
.grid{display:grid;grid-template-columns:1fr 1fr;gap:20px}
.col{background:var(--panel);border:1px solid var(--line);border-radius:16px;padding:18px 18px 16px;display:flex;flex-direction:column}
.col.before{border-color:#4a3232}
.col.after{border-color:#2e4a30}
.col-head{display:flex;align-items:center;gap:10px;margin-bottom:6px}
.pill{font-size:12.5px;font-weight:700;padding:3px 11px;border-radius:999px;border:1px solid transparent}
.pill.bad{background:rgba(255,154,154,.1);color:var(--red);border-color:rgba(255,154,154,.35)}
.pill.good{background:rgba(149,236,105,.12);color:var(--green);border-color:rgba(149,236,105,.4)}
.count{margin-left:auto;font-size:13px;font-weight:700;color:#cbd3dc}
.col-note{font-size:12.5px;color:var(--muted);margin-bottom:12px;min-height:18px}
.phone{background:var(--panel2);border:1px solid var(--line);border-radius:14px;padding:16px 14px;flex:1}
.chat{display:flex;flex-direction:column;gap:10px}
.msg{display:flex;align-items:flex-start;gap:9px}
.msg.user{justify-content:flex-end}
.avatar{width:28px;height:28px;border-radius:50%;flex:0 0 28px;margin-top:2px;
  background:radial-gradient(circle at 35% 30%,#fff,#cfd6dd 55%,#9aa3ad);box-shadow:0 0 10px rgba(255,255,255,.25)}
.bubble{max-width:80%;background:var(--green);color:var(--ink);border-radius:4px 12px 12px 12px;
  padding:9px 13px;font-size:14.5px;line-height:1.75;word-break:break-word}
.bubble.user{background:#4d6f96;color:#f2f6fa;border-radius:12px 4px 12px 12px;max-width:78%;white-space:nowrap;flex:0 0 auto}
.bubble .idx{display:inline-block;font-size:10.5px;font-weight:700;color:rgba(16,36,10,.55);
  border:1px solid rgba(16,36,10,.25);border-radius:999px;padding:0 6px;margin-bottom:4px;margin-right:6px;vertical-align:1px}
.photo{background:#f4efe2;border-radius:10px;padding:14px 14px 12px;margin-bottom:8px;color:#2b2b2b;
  box-shadow:0 6px 18px rgba(0,0,0,.35);width:430px;max-width:100%;transform:rotate(-.6deg);align-self:flex-end}
.note{font-family:"Segoe Print","Bradley Hand","Comic Sans MS",cursive;font-size:13.5px;line-height:1.6}
.note-line{white-space:normal}
.note-gap{height:6px}
.note-sign{text-align:right;margin-top:2px}
.points{margin:12px 2px 0;padding-left:18px;font-size:13px;line-height:1.85}
.points.bad{color:#ffb3b3}
.points.good{color:#b9f3a0}
.points li{margin:1px 0}
.foot{margin-top:16px;font-size:12px;color:var(--muted);line-height:1.7}
`;

async function render(scenes, outName) {
  const isScene1 = scenes.length === 1;
  const body = isScene1
    ? (() => {
        const s = scenes[0];
        return `
  <div class="kicker">${esc(s.kicker)}</div>
  <h1>${esc(s.title)}</h1>
  <div class="sub">用户发来一张英文便签照片并说「<b>${esc(s.userText)}</b>」　·　同一份译文正文，只改变「怎么分泡」</div>
  <div class="grid">
    ${columnHtml("before", s.before, s.beforeNote, s.beforeBullets, s)}
    ${columnHtml("after", s.after, s.afterNote, s.afterBullets, s)}
  </div>
  <div class="foot">改前由当前真实 <code>StreamSegmenter</code>（bubbleMode）按线上逻辑流式跑出；改后按方案规则模拟（整段交付意图硬锁 + chat 段一行一条 + structured 整段一泡）。</div>`;
      })()
    : scenes
        .map(
          (s) => `
  <section class="scene">
    <div class="kicker">${esc(s.kicker)}</div>
    <h2>${esc(s.title)}</h2>
    <div class="sub">用户：「<b>${esc(s.userText)}</b>」</div>
    <div class="grid">
      ${columnHtml("before", s.before, s.beforeNote, s.beforeBullets, s)}
      ${columnHtml("after", s.after, s.afterNote, s.afterBullets, s)}
    </div>
  </section>`,
        )
        .join("");
  const html = `<!DOCTYPE html><html lang="zh-CN"><head><meta charset="utf-8"/><style>${BASE_CSS}
    ${isScene1 ? "" : ".scene{margin-bottom:26px}.scene h2{font-size:21px;margin:0 0 6px}code{background:#22272c;padding:1px 6px;border-radius:4px;font-size:12px}"}
  </style></head><body><div class="wrap">${body}</div></body></html>`;
  const htmlPath = path.join(__dirname, outName.replace(/\.png$/, ".html"));
  const pngPath = path.join(__dirname, outName);
  fs.writeFileSync(htmlPath, html, "utf8");
  const browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1460, height: 900 },
    deviceScaleFactor: 2,
  });
  await page.goto(pathToFileURL(htmlPath).href, { waitUntil: "networkidle" });
  await page.screenshot({ path: pngPath, fullPage: true });
  await browser.close();
  console.log("written:", pngPath);
}

await render(results.filter((r) => r.id === "translate"), "scene1.png");
await render(results.filter((r) => r.id !== "translate"), "scene2.png");