import { chromium } from "playwright";
import fs from "node:fs";
const OUT = ".tmp_test/landing-dl-shots-030";
fs.mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch();
const results = [];
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto("https://nextbot.top/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${OUT}/1-home-desktop.png` });
  await page.screenshot({ path: `${OUT}/2-nav-desktop.png`, clip: { x: 0, y: 0, width: 1280, height: 150 } });
  await page.click("#navDownload");
  await page.waitForSelector("#dlModal.open");
  await page.screenshot({ path: `${OUT}/3-modal-email.png` });
  await page.fill("#dlEmail", "no-such-beta-user-991@example.com");
  await page.click("#dlSubmit");
  await page.waitForFunction(() => document.getElementById("dlTitle").textContent.includes("暂无"), null, { timeout: 10000 });
  await page.screenshot({ path: `${OUT}/4-modal-no-qualification.png` });
  results.push(["none:", await page.textContent("#dlTitle")]);
  await ctx.close();
}
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, acceptDownloads: true });
  const page = await ctx.newPage();
  const apkRequests = [];
  await page.route(/NEXTBOT-.*\.apk/, async (route) => {
    apkRequests.push(route.request().url());
    await route.fulfill({ status: 200, headers: { "content-type": "application/vnd.android.package-archive", "content-disposition": "attachment; filename=NEXTBOT-0.3.0.apk" }, body: "fake-apk-bytes" });
  });
  let downloadName = null;
  page.on("download", (d) => { downloadName = d.suggestedFilename(); });
  await page.goto("https://nextbot.top/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(900);
  await page.screenshot({ path: `${OUT}/5-home-mobile.png` });
  await page.screenshot({ path: `${OUT}/6-nav-mobile.png`, clip: { x: 0, y: 0, width: 390, height: 130 } });
  await page.click("#navDownload");
  await page.waitForSelector("#dlEmailForm.show");
  await page.fill("#dlEmail", "fly621@139.com");
  await page.click("#dlSubmit");
  await page.waitForFunction(() => document.getElementById("dlTitle").textContent.includes("已通过"), null, { timeout: 10000 });
  await page.waitForTimeout(700);
  await page.screenshot({ path: `${OUT}/7-modal-approved-mobile.png` });
  results.push(["approved:", await page.textContent("#dlTitle"), "req=" + apkRequests.length, "is030=" + (apkRequests[0] || "").includes("NEXTBOT-0.3.0.apk"), "authKey=" + (apkRequests[0] || "").includes("auth_key="), "download=" + downloadName]);
  await ctx.close();
}
await browser.close();
for (const r of results) console.log(JSON.stringify(r));
