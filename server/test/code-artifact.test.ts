import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

import {
  ARTIFACT_CARD_TYPE,
  buildArtifactCard,
  extractCodeArtifactsFromText,
  kindFromFileName,
  loadArtifact,
  loadCodeArtifact,
  materializeCodeArtifact,
  materializeCodePreviewsFromText,
  materializeFileArtifact,
  wrapSvgAsHtml,
} from "../src/services/code-artifact-service.js";

const TREE_CHECK = [
  "画好了大哥，一棵 SVG 圣诞树：",
  "",
  "```html",
  "<!DOCTYPE html>",
  "<html><body>",
  "<!-- 飘雪 -->",
  '<svg width="800" height="1000" viewBox="0 0 800 1000">',
  '  <circle cx="120" cy="200" r="2" fill="#fff"/>',
  "</svg>",
  "</body></html>",
  "```",
].join("\n");

test("extract：识别 html 围栏里的完整作品（含 HTML 注释）", () => {
  const blocks = extractCodeArtifactsFromText(TREE_CHECK);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, "html");
  assert.ok(blocks[0].html.includes("<!-- 飘雪 -->"));
  assert.ok(blocks[0].titleHint.length > 0);
});

test("extract：svg 围栏自动包成独立 HTML 文档", () => {
  const text = "给你画个圆：\n```svg\n<svg viewBox=\"0 0 10 10\"><circle cx=\"5\" cy=\"5\" r=\"4\"/></svg>\n```";
  const blocks = extractCodeArtifactsFromText(text);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].kind, "svg");
  assert.ok(blocks[0].html.startsWith("<!DOCTYPE html>"));
  assert.ok(blocks[0].html.includes("<circle"));
  assert.equal(wrapSvgAsHtml("<svg></svg>").includes("<svg></svg>"), true);
});

test("extract：无围栏裸 SVG / 普通代码块不出作品", () => {
  const raw = extractCodeArtifactsFromText("看看这个：<svg viewBox=\"0 0 10 10\"><rect width=\"10\" height=\"10\"/></svg>");
  assert.equal(raw.length, 1);
  assert.equal(raw[0].kind, "svg");
  assert.equal(extractCodeArtifactsFromText("```python\nprint(1 + 2)\n```").length, 0);
  assert.equal(extractCodeArtifactsFromText("```json\n{\"a\":1}\n```").length, 0);
});

test("materialize：code 作品落盘、可回读、生成统一 artifact 卡片（预览 + 下载）", async () => {
  const res = await materializeCodeArtifact({
    actorId: "u_test@example.com",
    html: "<!DOCTYPE html><html><body><h1>hi</h1></body></html>",
    title: "测试作品",
    skipScreenshot: true,
  });
  assert.equal(res.artifact.title, "测试作品");
  assert.equal(res.card.cardType, ARTIFACT_CARD_TYPE);
  const extra = (res.card.extra as { artifact: Record<string, unknown> }).artifact;
  assert.equal(extra.artifactId, res.artifact.id);
  assert.equal(extra.kind, "html");
  assert.equal(extra.previewUrl, `/api/code-artifacts/${res.artifact.id}/preview`);
  assert.equal(extra.downloadUrl, `/api/code-artifacts/${res.artifact.id}/download`);
  assert.ok(String(extra.fileName).endsWith(".html"));
  assert.equal(res.artifact.screenshotUrl, undefined);

  const loaded = await loadCodeArtifact("u_test@example.com", res.artifact.id);
  assert.ok(loaded);
  assert.ok(loaded!.html.includes("<h1>hi</h1>"));
  // 别的账号读不到
  assert.equal(await loadCodeArtifact("other@example.com", res.artifact.id), null);
  assert.equal(await loadCodeArtifact("u_test@example.com", "../x"), null);

  // 卡片 JSON 可序列化（信封/WAL 用）
  assert.ok(buildArtifactCard(res.artifact).extra);
  assert.ok(JSON.stringify(res.card).includes(ARTIFACT_CARD_TYPE));
});

test("materializeFromText：回复里的圣诞树作品自动成卡（最多 2 张）", async () => {
  const res = await materializeCodePreviewsFromText({
    actorId: "u_test@example.com",
    text: TREE_CHECK,
  });
  assert.equal(res.length, 1);
  assert.equal(res[0].card.cardType, ARTIFACT_CARD_TYPE);
  assert.equal(extractCodeArtifactsFromText(`\`\`\`html\n${TREE_CHECK}\n\`\`\``).length >= 1, true);
});

test("文件作品：PDF/PPTX 等任意文件 → 可下载卡片（无预览环境）", async () => {
  const pdfBytes = Buffer.from("%PDF-1.4\n% fake pdf for test\n");
  const res = await materializeFileArtifact({
    actorId: "u_test@example.com",
    fileName: "年度总结.pdf",
    data: pdfBytes,
    title: "年度总结",
  });
  assert.equal(res.card.cardType, ARTIFACT_CARD_TYPE);
  const extra = (res.card.extra as { artifact: Record<string, unknown> }).artifact;
  assert.equal(extra.kind, "pdf");
  assert.equal(extra.fileName, "年度总结.pdf");
  assert.equal(extra.mime, "application/pdf");
  assert.equal(extra.size, pdfBytes.length);
  assert.equal(extra.previewUrl, "");
  assert.equal(extra.downloadUrl, `/api/code-artifacts/${res.artifact.id}/download`);

  const loaded = await loadArtifact("u_test@example.com", res.artifact.id);
  assert.ok(loaded);
  assert.equal(loaded!.html, undefined);
  assert.deepEqual(await readFile(loaded!.filePath), pdfBytes);
  // 文件作品不走 WebView 预览
  assert.equal(await loadCodeArtifact("u_test@example.com", res.artifact.id), null);
  // 跨账号隔离
  assert.equal(await loadArtifact("other@example.com", res.artifact.id), null);
});

test("文件作品：扩展名判定与文件名清洗", async () => {
  assert.equal(kindFromFileName("slide.PPTX"), "pptx");
  assert.equal(kindFromFileName("report.pdf"), "pdf");
  assert.equal(kindFromFileName("diagram.svg"), "svg");
  assert.equal(kindFromFileName("unknown.xyz"), "other");

  const res = await materializeFileArtifact({
    actorId: "u_test@example.com",
    fileName: "../../evil/报告 2026.docx",
    data: Buffer.from("docx-bytes"),
  });
  assert.equal(res.artifact.kind, "docx");
  assert.ok(!String(res.artifact.fileName).includes("/"));
  assert.ok(String(res.artifact.fileName).endsWith(".docx"));
});

test("文档预览截图：深色/浅色两套与主题配色对齐，卡片载荷同时给出", async () => {
  const shots: Buffer[] = [];
  const imageService = {
    async saveImageBuffer(_actor: string, buf: Buffer) {
      shots.push(buf);
      return `/agent/images/theme-${shots.length}.png`;
    },
  };
  const res = await materializeFileArtifact({
    actorId: "u_test@example.com",
    fileName: "主题预览.md",
    data: Buffer.from("# 主题预览\n\n第一行正文", "utf8"),
    title: "主题预览",
    imageService,
  });
  assert.equal(shots.length, 2, "应生成深色与浅色两份预览图");
  assert.notDeepEqual(shots[0], shots[1], "两套主题截图内容应不同");
  assert.equal(res.artifact.screenshotUrl, "/agent/images/theme-1.png");
  assert.equal(res.artifact.screenshotLightUrl, "/agent/images/theme-2.png");
  const extra = (res.card.extra as { artifact: Record<string, unknown> }).artifact;
  assert.equal(extra.screenshotUrl, "/agent/images/theme-1.png");
  assert.equal(extra.screenshotLightUrl, "/agent/images/theme-2.png");
});

test("代码作品截图：统一 16:10 横幅（960×600），卡片不出现竖条", async () => {
  let shot: Buffer | null = null;
  const res = await materializeCodeArtifact({
    actorId: "u_test@example.com",
    html: "<!DOCTYPE html><html><body style='margin:0;height:1400px;background:#222'><h1>竖版长页</h1></body></html>",
    title: "长页作品",
    imageService: {
      async saveImageBuffer(_actor, buf) {
        shot = buf;
        return "/agent/images/code-wide.png";
      },
    },
  });
  assert.ok(shot);
  const png = shot as Buffer;
  assert.equal(png.readUInt32BE(16), 960, "截图宽度应为 960");
  assert.equal(png.readUInt32BE(20), 600, "截图高度应为 600");
  assert.equal(res.artifact.width, 960);
  assert.equal(res.artifact.height, 600);
});
