/**
 * 把端到端实测日志里的 FINAL TEXT 渲染成手机气泡样式的 HTML 预览（只用于肉眼验收版式）。
 * 用法：node scratch/render-plan-preview.mjs <log> <out.html>
 */
import fs from "node:fs";

const [, , logPath, outPath] = process.argv;
const log = fs.readFileSync(logPath, "utf8");
const m = log.match(/=== FINAL TEXT ===\n([\s\S]*?)\n=== EVENT TYPES ===/);
if (!m) {
  console.error("no FINAL TEXT in log");
  process.exit(1);
}
const md = m[1].trim();

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function inline(s) {
  let h = esc(s);
  h = h.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (_m, alt, url) => `<img alt="${alt}" src="${url}">`);
  h = h.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, t, u) => `<a href="${u}">${t}</a>`);
  h = h.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  return h;
}

const out = [];
let i = 0;
const lines = md.split("\n");
while (i < lines.length) {
  const line = lines[i].trim();
  if (!line) {
    i++;
    continue;
  }
  if (line.startsWith("|")) {
    const rows = [];
    while (i < lines.length && lines[i].trim().startsWith("|")) {
      rows.push(lines[i].trim().split("|").slice(1, -1).map((c) => c.trim()));
      i++;
    }
    const body = rows.filter((r) => !r.every((c) => /^-+$/.test(c)));
    out.push("<table>");
    body.forEach((r, idx) => {
      const tag = idx === 0 ? "th" : "td";
      out.push(`<tr>${r.map((c) => `<${tag}>${inline(c)}</${tag}>`).join("")}</tr>`);
    });
    out.push("</table>");
    continue;
  }
  if (line.startsWith("#### ")) {
    out.push(`<h3>${inline(line.slice(5))}</h3>`);
  } else if (line.startsWith("### ")) {
    out.push(`<h2>${inline(line.slice(4))}</h2>`);
  } else if (line.startsWith("## ")) {
    out.push(`<h1>${inline(line.slice(3))}</h1>`);
  } else if (line.startsWith("- ")) {
    out.push(`<div class="hotel">${inline(line.slice(2))}</div>`);
  } else if (/^!\[/.test(line)) {
    out.push(`<figure>${inline(line)}</figure>`);
  } else if (/^\[/.test(line) || line.startsWith("http")) {
    out.push(`<p>${inline(line)}</p>`);
  } else {
    out.push(`<p class="blurb">${inline(line)}</p>`);
  }
  i++;
}

const html = `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>行程成稿预览</title>
<style>
  :root { color-scheme: light dark; }
  body { margin: 0; background: #f3f4f6; font: 15px/1.6 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif; color: #1f2937; }
  .phone { max-width: 420px; margin: 24px auto; background: #fff; border-radius: 16px; padding: 14px 16px 20px; box-shadow: 0 6px 24px rgba(0,0,0,.12); }
  h1 { font-size: 19px; margin: 6px 0 12px; }
  h2 { font-size: 16px; margin: 18px 0 8px; padding-left: 8px; border-left: 3px solid #f59e0b; }
  h3 { font-size: 15px; margin: 14px 0 4px; }
  h3 a { color: #111827; text-decoration: none; }
  .blurb { margin: 0 0 6px; color: #4b5563; font-size: 14px; }
  figure { margin: 0 0 14px; }
  figure img { width: 220px; max-width: 100%; height: 150px; object-fit: cover; border-radius: 8px; display: block; background: #e5e7eb; }
  .hotel { margin: 0 0 6px; font-size: 14px; }
  table { border-collapse: collapse; width: 100%; margin: 8px 0 14px; font-size: 13px; }
  th, td { border: 1px solid #e5e7eb; padding: 5px 6px; text-align: left; vertical-align: top; }
  th { background: #f9fafb; }
  p { margin: 0 0 8px; }
</style>
<div class="phone">${out.join("\n")}</div>
`;
fs.writeFileSync(outPath, html, "utf8");
console.log("wrote", outPath, html.length, "chars");
