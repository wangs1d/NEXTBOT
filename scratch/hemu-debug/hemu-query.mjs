import { discoverFlyai } from "/opt/nextbot/server/dist/services/booking/quote/flyai-discover.js";

const r = await discoverFlyai({
  scene: "hotel",
  city: "阿勒泰",
  keyword: "禾木",
  checkInDate: "2026-12-30",
  checkOutDate: "2026-12-31",
  limit: 12,
  sort: "no_rank",
});
console.log(JSON.stringify(r, null, 2));
