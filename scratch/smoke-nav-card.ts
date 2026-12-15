process.env.AMAP_WEB_KEY = process.env.AMAP_WEB_KEY || "test-key";

async function main(): Promise<void> {
  const { buildToolCard } = await import(
    "../server/src/services/tool-card-registry.js"
  );
  const { buildNavigationResult } = await import(
    "../server/src/tools/capability-modules/travel/handlers.js"
  );

  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: unknown) => {
    const url = new URL(String(input));
    const body = url.pathname.endsWith("/v3/geocode/geo")
      ? { status: "1", geocodes: [{ location: "106.551556,29.563009" }] }
      : {
          status: "1",
          route: {
            paths: [
              { distance: "612300", duration: "27000", steps: [{ polyline: "106.656,26.583;106.551,29.563" }] },
            ],
          },
        };
    return { ok: true, json: async () => body } as Response;
  }) as typeof fetch;

  const nav = await buildNavigationResult(
    { to: "重庆" },
    {
      sessionId: "s",
      clientLocation: { latitude: 25.0887, longitude: 104.8955, label: "兴义" },
    } as never,
  );
  globalThis.fetch = realFetch;

  const cardA = buildToolCard("travel.navigate", nav as Record<string, unknown>);
  const cardB = buildToolCard("travel", nav as Record<string, unknown>);
  const cardC = buildToolCard("travel", { ok: true, action: "route", to: "重庆", distanceKm: 612 });
  console.log("navigate card:\n", JSON.stringify(cardA, null, 1));
  console.log("\ncomposite(navigate):", Boolean(cardB), " composite(route action):", cardC);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
