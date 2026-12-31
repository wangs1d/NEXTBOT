import { chromium } from "playwright";

const OUT = ".tmp_test/landing-dl-shots";
import fs from "node:fs";
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch();
const results = [];

// 场景 A：未预约过的邮箱点击下载 → 弹窗提示暂无资格
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto("https://nextbot.top/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/1-nav-desktop.png`, clip: { x: 0, y: 0, width: 1280, height: 160 } });
  await page.click("#navDownload");
  await page.waitForSelector("#dlModal.open");
  results.push(["open-form-title", await page.textContent("#dlTitle"), "formShown=" + await page.locator("#dlEmailForm.show").count()]);
  await page.screenshot({ path: `${OUT}/2-modal-email.png` });
  await page.fill("#dlEmail", "no-such-beta-user-991@example.com");
  await page.click("#dlSubmit");
  await page.waitForFunction(() => document.getElementById("dlTitle").textContent.includes("暂无") || document.getElementById("dlTitle").textContent.includes("失败"), null, { timeout: 10000 });
  results.push(["none-status", await page.textContent("#dlTitle"), await page.textContent("#dlDesc"), "applyBtn=" + await page.isVisible("#dlApplyBtn")]);
  await page.screenshot({ path: `${OUT}/3-modal-no-qualification.png` });
  await ctx.close();
}

// 场景 B：已通过内测的邮箱点击下载 → 浏览器自动下载 APK（拦截 CDN 只应答小文件避免 244MB）
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const apkRequests = [];
  await page.route(/NEXTBOT-.*\.apk/, async (route) => {
    apkRequests.push(route.request().url());
    await route.fulfill({
      status: 200,
      headers: {
        "content-type": "application/vnd.android.package-archive",
        "content-disposition": "attachment; filename=NEXTBOT-0.2.12.apk",
      },
      body: "fake-apk-bytes",
    });
  });
  let downloadName = null;
  page.on("download", (d) => { downloadName = d.suggestedFilename(); });
  await page.goto("https://nextbot.top/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${OUT}/4-nav-mobile.png`, clip: { x: 0, y: 0, width: 390, height: 140 } });
  await page.click("#navDownload");
  await page.waitForSelector("#dlEmailForm.show");
  await page.fill("#dlEmail", "fly621@139.com");
  await page.click("#dlSubmit");
  await page.waitForFunction(() => document.getElementById("dlTitle").textContent.includes("已通过") || document.getElementById("dlTitle").textContent.includes("失败"), null, { timeout: 10000 });
  await page.waitForTimeout(600);
  results.push(["approved-status", await page.textContent("#dlTitle"), "apkRequests=" + apkRequests.length, "hasAuthKey=" + (apkRequests[0] || "").includes("auth_key="), "downloadName=" + downloadName, "fallbackVisible=" + await page.isVisible("#dlFallback")]);
  await page.screenshot({ path: `${OUT}/5-modal-approved-mobile.png` });
  await ctx.close();
}

await browser.close();
for (const r of results) console.log(JSON.stringify(r));
