import { readFile, writeFile } from "node:fs/promises";
import sharp from "sharp";

const DIR = "E:/ws-project/NextBot/scratch/fixdata";
const CARD_W = 440;
const IMG_H = 200; // 2.2:1
const FOOTER_H = 50;
const CARD_H = IMG_H + FOOTER_H;

const themes = {
  dark: {
    bg: "#101012",
    card: "#1c1c1f",
    border: "#333338",
    ink: "#e6e2ea",
    sub: "#a19ca8",
    pill: "#e6e2ea",
    pillInk: "#1c1c1f",
    label: "#a19ca8",
  },
  light: {
    bg: "#f2f2f4",
    card: "#fafafa",
    border: "#e0e0e5",
    ink: "#1c1c1f",
    sub: "#625d68",
    pill: "#2b2b30",
    pillInk: "#fafafa",
    label: "#625d68",
  },
};

const items = [
  {
    file: "card-shot-wide.webp",
    title: "圣诞树 · 动态画布",
    hint: "点击查看全屏效果",
    pill: "全屏查看",
    lightFile: "card-shot-wide.webp",
  },
  {
    file: "preview-slides.pdf.png",
    title: "季度产品规划.pdf",
    hint: "点击查看全屏效果",
    pill: "看内容",
    lightFile: "preview-theme-light.png",
  },
  {
    file: "preview-slides.pptx.png",
    title: "产品发布幻灯片.pptx",
    hint: "点击查看全屏效果",
    pill: "看内容",
    lightFile: "preview-theme-light.png",
  },
];

async function cardSvg(imgBase64, t, item) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_W}" height="${CARD_H}" viewBox="0 0 ${CARD_W} ${CARD_H}">
  <defs>
    <clipPath id="c"><rect x="0" y="0" width="${CARD_W}" height="${CARD_H}" rx="18" ry="18"/></clipPath>
    <clipPath id="i"><rect x="0" y="0" width="${CARD_W}" height="${IMG_H}"/></clipPath>
  </defs>
  <g clip-path="url(#c)">
    <rect width="${CARD_W}" height="${CARD_H}" fill="${t.card}"/>
    <g clip-path="url(#i)">
      <image href="data:image/png;base64,${imgBase64}" x="0" y="0" width="${CARD_W}" height="${IMG_H}" preserveAspectRatio="xMidYMin slice"/>
    </g>
    <rect x="0" y="0" width="${CARD_W}" height="${CARD_H}" fill="none" stroke="${t.border}" stroke-width="1"/>
    <g transform="translate(${CARD_W - 84}, ${IMG_H - 30})">
      <rect width="74" height="20" rx="10" fill="${t.pill}" fill-opacity="0.82"/>
      <text x="37" y="14" text-anchor="middle" font-family="Microsoft YaHei, sans-serif" font-size="11" font-weight="500" fill="${t.pillInk}">${item.pill}</text>
    </g>
    <text x="12" y="${IMG_H + 23}" font-family="Microsoft YaHei, sans-serif" font-size="13.5" font-weight="600" fill="${t.ink}">${item.title}</text>
    <text x="12" y="${IMG_H + 41}" font-family="Microsoft YaHei, sans-serif" font-size="11.5" fill="${t.sub}">${item.hint}</text>
    <circle cx="${CARD_W - 24}" cy="${IMG_H + 27}" r="15" fill="${t.card}" stroke="${t.border}" stroke-width="1"/>
    <path d="M${CARD_W - 24} ${IMG_H + 20} v10 m-4 -4 l4 4 l4 -4 M${CARD_W - 31} ${IMG_H + 34} h14" stroke="${t.ink}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" fill="none"/>
  </g>
</svg>`;
}

for (const [mode, t] of Object.entries(themes)) {
  const margin = 24;
  const gap = 18;
  const boardW = margin * 2 + CARD_W * 3 + gap * 2;
  const boardH = 96 + CARD_H + margin;
  const layers = [];
  layers.push({
    input: Buffer.from(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${boardW}" height="${boardH}">
        <rect width="${boardW}" height="${boardH}" fill="${t.bg}"/>
        <text x="${margin}" y="38" font-family="Microsoft YaHei, sans-serif" font-size="19" font-weight="600" fill="${t.ink}">作品卡效果 · ${mode === "dark" ? "深色主题" : "浅色主题"}</text>
        <text x="${margin}" y="62" font-family="Microsoft YaHei, sans-serif" font-size="12.5" fill="${t.label}">440×250 矮横幅，与「明日速览」同尺寸口径；画面仅展示内容顶部局部，点开全屏可缩放/拖动/上下滑动</text>
      </svg>`,
    ),
    top: 0,
    left: 0,
  });
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const src = mode === "light" ? it.lightFile : it.file;
    const buf = await readFile(`${DIR}/${src}`);
    const png = await sharp(buf).png().toBuffer();
    const svg = await cardSvg(png.toString("base64"), t, it);
    layers.push({
      input: Buffer.from(await sharp(Buffer.from(svg)).png().toBuffer()),
      top: 82,
      left: margin + i * (CARD_W + gap),
    });
  }
  const out = `${DIR}/preview-card-v7-${mode}.png`;
  await sharp({ create: { width: boardW, height: boardH, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite(layers)
    .png()
    .toFile(out);
  console.log(out, boardW, "x", boardH);
}
