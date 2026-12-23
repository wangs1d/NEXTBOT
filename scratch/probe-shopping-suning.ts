/**
 * 直接调用真实 ShoppingCompareService（匿名平台 suning）取一次真实比价结果，
 * 并用真实 buildToolCard 生成手机端候选卡载荷，落盘供预览渲染。
 *
 * 用法（cwd=server）：node --import tsx ../scratch/probe-shopping-suning.ts
 */
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserSessionService } from "../server/src/services/browser-session-service.js";
import { ShoppingOrderService } from "../server/src/services/shopping-order-service.js";
import { ShoppingCompareService } from "../server/src/services/shopping-compare-service.js";
import { buildToolCard } from "../server/src/services/tool-card-registry.js";

const QUERY = process.argv[2] ?? "小米充电宝10000mAh";
const PLATFORMS = (process.argv[3] ?? "suning").split(",").map((s) => s.trim()).filter(Boolean);
const OUT_DIR = process.argv[4] ?? join(process.cwd(), "../scratch/probe-shopping-mobile/suning-direct");

async function main() {
  const browserSessionService = new BrowserSessionService();
  const shoppingOrderService = new ShoppingOrderService({ browserSessionService });
  const shoppingCompareService = new ShoppingCompareService({
    shoppingOrderService,
    dataDir: mkdtempSync(join(tmpdir(), "pa-probe-shopping-")),
  });
  const ctx = { userId: "probe-shopping-direct", sessionId: "probe-shopping-direct-session" };
  const t0 = Date.now();
  const result = await shoppingCompareService.comparePrices(
    ctx as never,
    QUERY,
    { platforms: PLATFORMS, sort: "price_asc", limit: 5 } as never,
  );
  const elapsedMs = Date.now() - t0;
  const card = buildToolCard("shopping.compare.prices", result as unknown as Record<string, unknown>);
  mkdirSync(OUT_DIR, { recursive: true });
  writeFileSync(join(OUT_DIR, "raw.json"), JSON.stringify(result, null, 2), "utf8");
  writeFileSync(join(OUT_DIR, "card.json"), JSON.stringify(card, null, 2), "utf8");
  console.log(`elapsed=${(elapsedMs / 1000).toFixed(1)}s ok=${(result as any).ok}`);
  console.log("summary:", String((result as any).summary ?? (result as any).error ?? "").slice(0, 800));
  console.log("card:", card ? JSON.stringify(card).slice(0, 1500) : "null");
  process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });