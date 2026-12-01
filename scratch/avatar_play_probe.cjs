// 浏览器端到端探针：真实打开 avatar 页面 → 发一句话 → 采集客户端遥测
// （playback_start / playback_end 的 drift、late_frames、av_pauses、disp_fps）。
// 这是唯一能验证"声音与口型是否同步、整段是否被拖慢"的路径。
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const TELE = path.resolve(__dirname, '../avatar-talk-service/data/telemetry.jsonl');

async function readTelemetrySince(mark) {
  const txt = fs.readFileSync(TELE, 'utf8');
  const lines = txt.split('\n').filter(Boolean);
  const out = [];
  let seen = 0;
  for (const line of lines) {
    seen += 1;
    if (seen <= mark) continue;
    try {
      const r = JSON.parse(line);
      if (r.src === 'client' && (r.kind === 'playback_start' || r.kind === 'playback_end')) {
        out.push(r);
      }
    } catch (e) { /* 半行 */ }
  }
  return out;
}

async function main() {
  const text = process.argv[2] || '你好呀，今天过得怎么样？';
  const waitMs = Number(process.argv[3] || 20000);
  const mark = fs.readFileSync(TELE, 'utf8').split('\n').filter(Boolean).length;

  const browser = await chromium.launch({
    headless: true,
    args: ['--autoplay-policy=no-user-gesture-required', '--use-fake-ui-for-media-stream'],
  });
  const page = await browser.newPage({ viewport: { width: 480, height: 720 } });
  page.on('console', (m) => {
    const t = m.text();
    if (/error|失败|异常/i.test(t)) console.log('[page]', t.slice(0, 200));
  });

  await page.goto('http://127.0.0.1:8765/', { waitUntil: 'domcontentloaded' });
  // 等 WebSocket ready（状态条由"连接中"变"就绪"）
  await page.waitForFunction(() => {
    const el = document.getElementById('status');
    return el && el.textContent && el.textContent.indexOf('就绪') >= 0;
  }, { timeout: 20000 }).catch(() => console.log('warn: ready 等待超时'));

  const t0 = Date.now();
  await page.fill('#input', text);
  await page.click('#send');
  await page.waitForTimeout(waitMs);
  const endAt = Date.now() - t0;

  const recs = await readTelemetrySince(mark);
  console.log(JSON.stringify({ text, wall_ms: endAt, records: recs }, null, 2));
  await browser.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
