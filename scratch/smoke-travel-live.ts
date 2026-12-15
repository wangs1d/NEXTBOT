import { readFileSync } from "node:fs";
function loadEnv(file: string) {
  try {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      const v = m[2]!.replace(/^["']|["']$/g, "").trim();
      if (v && !process.env[m[1]!]) process.env[m[1]!] = v;
    }
  } catch { /* ignore */ }
}
loadEnv("../server/.env");
loadEnv("../server/.env.local");

async function main() {
  const { buildNavigationResult } = await import("../server/src/tools/capability-modules/travel/handlers.js");
  const { buildToolCard } = await import("../server/src/services/tool-card-registry.js");
  const nav = await buildNavigationResult(
    { to: "重庆解放碑" },
    { sessionId: "probe-live", actorId: "inst_probe", clientLocation: { latitude: 25.0882, longitude: 104.9064, label: "兴义" } } as never,
  );
  const n = nav as Record<string, unknown>;
  console.log("ok:", n.ok, "| action:", n.action, "| from:", n.from, "| to:", n.to, "| mode:", n.mode);
  console.log("distanceKm:", n.distanceKm, "| durationMin:", n.durationMin, "| durationText:", n.durationText, "| routePoints:", Array.isArray(n.routePoints) ? n.routePoints.length : 0);
  console.log("navPlanId:", n.navPlanId, "| legUrl:", String(n.legUrl).slice(0, 120));
  const card = buildToolCard("travel.navigate", n);
  console.log("card type:", card?.cardType, "| title:", card?.title);
  console.log("travelNav keys:", card?.travelNav ? Object.keys(card.travelNav).join(",") : "(none)");
  console.log("travelNav mode:", card?.travelNav?.mode, "| points:", card?.travelNav?.routePoints?.length, "| navPlanId:", card?.travelNav?.navPlanId);
}
main().catch((e) => { console.error(e); process.exit(1); });
