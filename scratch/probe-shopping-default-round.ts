/**
 * 端到端实测（真实网络 + 真实 Playwright 无头浏览器）：
 * 未登录的新 actor 走缺省轮 comparePrices({}) —— 验证「未登录也先出真实候选价」、
 * 耗时、missingPlatforms（登录平台标 login 待补价）、以及真实 buildToolCard("shopping.compare.prices") 载荷。
 *
 * 用法（cwd=server）：node --import tsx ../scratch/probe-shopping-default-round.ts ["查询词"]
 */
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserSessionService } from "../server/src/services/browser-session-service.js";
import { ShoppingOrderService } from "../server/src/services/shopping-order-service.js";
import { ShoppingCompareService } from "../server/src/services/shopping-compare-service.js";
import { buildToolCard } from "../server/src/services/tool-card-registry.js";

const QUERY = process.argv[2] ?? "小米充电宝10000mAh";
const OUT_DIR = join(process.cwd(), "../scratch/probe-shopping-default-round");

async function main() {
  const browserSessionService = new BrowserSessionService();
  const shoppingOrderService = new ShoppingOrderService({ browserSessionService });
  const shoppingCompareService = new ShoppingCompareService({
    shoppingOrderService,
    dataDir: mkdtempSync(join(tmpdir(), "pa-probe-default-round-")),
  });
  const ctx = { userId: `probe-default-${Date.now()}`, sessionId: `probe-default-${Date.now()}` };
  const t0 = Date.now();
  const result = (await shoppingCompareService.comparePrices(ctx as never, QUERY, {})) as Record<string, unknown>;
  const elapsedMs = Date.now() - t0;
  const card = result.ok
    ? buildToolCard("shopping.compare.prices", result)
    : null;
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, "raw.json"), JSON.stringify(result, null, 2), "utf8");
  writeFileSync(join(OUT_DIR, "card.json"), JSON.stringify(card, null, 2), "utf8");
  console.log(`elapsed=${(elapsedMs / 1000).toFixed(1)}s ok=${result.ok}`);
  console.log("searchedPlatforms:", JSON.stringify(result.searchedPlatforms));
  console.log("missingPlatforms:", JSON.stringify(result.missingPlatforms));
  console.log("groups:", JSON.stringify((result.groups as Array<{ offers: Array<{ platform: string; priceCny: number; title: string; imageUrl?: string }> }> | undefined)?.map((g) => ({
    best: g.offers[0] && { platform: g.offers[0].platform, price: g.offers[0].priceCny, title: String(g.offers[0].title).slice(0, 40), img: g.offers[0].imageUrl?.slice(0, 60) },
    offers: g.offers.map((o) => `${o.platform}:${o.priceCny}`),
  }))));
  console.log("handoff:", result.handoff ? "present" : "none");
  console.log("card summary items:", card ? (card as any).items?.length : card);
  console.log("card extra keys:", card ? Object.keys((card as any).extra ?? {}) : "n/a");
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });