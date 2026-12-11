import { readFileSync } from "node:fs";

function envValue(file: string, key: string): string {
  try {
    const text = readFileSync(file, "utf8");
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (m && m[1] === key) return m[2].replace(/^["']|["']$/g, "").trim();
    }
  } catch {
    // ignore
  }
  return "";
}

const key = process.env.AMAP_WEB_KEY?.trim() || envValue("server/.env.local", "AMAP_WEB_KEY") || envValue("server/.env", "AMAP_WEB_KEY");
if (!key) {
  console.log("no AMAP key");
  process.exit(0);
}
const url =
  `https://restapi.amap.com/v3/place/text?key=${encodeURIComponent(key)}` +
  `&city=${encodeURIComponent("三亚")}&types=050000&citylimit=true&offset=25&page=1&extensions=all`;
const res = await fetch(url, { signal: AbortSignal.timeout(12000) });
const body = (await res.json()) as {
  status?: string;
  info?: string;
  pois?: Array<{
    name?: string;
    type?: string;
    keytag?: string;
    address?: string;
    location?: string;
    biz_ext?: { rating?: string; cost?: string };
    photos?: Array<{ title?: string; url?: string }>;
  }>;
};
console.log("status", body.status, body.info, "count", body.pois?.length ?? 0);
for (const poi of (body.pois ?? []).slice(0, 12)) {
  console.log(
    JSON.stringify({
      name: poi.name,
      type: poi.type,
      keytag: poi.keytag,
      rating: poi.biz_ext?.rating,
      cost: poi.biz_ext?.cost,
      photos: (poi.photos ?? []).length,
      firstPhoto: poi.photos?.[0]?.url,
      address: poi.address,
    }),
  );
}
