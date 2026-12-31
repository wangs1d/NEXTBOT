import { chromium } from "../node_modules/playwright/index.mjs";
const browser = await chromium.launch({ args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"] });
const page = await browser.newPage({ viewport: { width: 900, height: 700 } });
await page.goto("file:///E:/ws-project/NextBot/scratch/test-slides.pdf", { waitUntil: "load" });
await page.waitForTimeout(1200);
await page.screenshot({ path: "scratch/test-pdf-shot.png" });
console.log("title", await page.title(), "body", (await page.locator("body").innerText()).slice(0,200));
await browser.close();
