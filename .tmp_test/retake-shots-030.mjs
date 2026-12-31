import { chromium } from "playwright";
const OUT = ".tmp_test/landing-dl-shots-030";
const browser = await chromium.launch();
{
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage();
  await page.goto("https://nextbot.top/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${OUT}/1-home-desktop.png` });
  await page.screenshot({ path: `${OUT}/2-nav-desktop.png`, clip: { x: 0, y: 0, width: 1280, height: 120 } });
  await page.click("#navDownload");
  await page.waitForSelector("#dlModal.open");
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/3-modal-email.png` });
  await page.fill("#dlEmail", "no-such-beta-user-991@example.com");
  await page.click("#dlSubmit");
  await page.waitForFunction(() => document.getElementById("dlTitle").textContent.includes("暂无"), null, { timeout: 10000 });
  await page.waitForTimeout(600);
  await page.screenshot({ path: `${OUT}/4-modal-no-qualification.png` });
  await ctx.close();
}
{
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  await page.route(/NEXTBOT-.*\.apk/, (route) => route.fulfill({ status: 200, headers: { "content-type": "application/vnd.android.package-archive", "content-disposition": "attachment; filename=NEXTBOT-0.3.0.apk" }, body: "x" }));
  await page.goto("https://nextbot.top/", { waitUntil: "domcontentloaded" });
  await page.waitForTimeout(1200);
  await page.screenshot({ path: `${OUT}/5-home-mobile.png` });
  await page.screenshot({ path: `${OUT}/6-nav-mobile.png`, clip: { x: 0, y: 0, width: 390, height: 110 } });
  await ctx.close();
}
await browser.close();
console.log("ok");
