import { writeFileSync } from "node:fs";
import { discoverFlyai } from "../../server/src/services/booking/quote/flyai-discover.ts";
import { buildToolCard } from "../../server/src/services/tool-card-registry.ts";

const input = {
  scene: "hotel" as const,
  city: "阿勒泰",
  keyword: "禾木",
  checkInDate: "2026-12-30",
  checkOutDate: "2026-12-31",
  limit: 12,
  sort: "no_rank",
};
const r = await discoverFlyai(input);
if (!r.ok) throw new Error(r.error || "flyai failed");
const result = {
  ok: true,
  scene: "hotel",
  sceneLabel: "酒店",
  city: input.city,
  keyword: input.keyword,
  checkInDate: input.checkInDate,
  checkOutDate: input.checkOutDate,
  count: r.items.length,
  items: r.items,
};
const card = buildToolCard("flyai", result);
writeFileSync(new URL("./hemu-result.json", import.meta.url), JSON.stringify(result, null, 2));
writeFileSync(new URL("./hemu-card.json", import.meta.url), JSON.stringify(card, null, 2));
console.log("items", r.items.length, "hotels", card?.extra?.hotelSelect?.hotels?.length);
for (const h of card?.extra?.hotelSelect?.hotels ?? []) {
  console.log(h.categoryLabel, h.name, h.nightly, h.brandName ?? "-", h.decorationTime ?? "-", h.interestsPoi ?? "-");
}
