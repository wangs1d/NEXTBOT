import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

import { buildHotelSelectCard } from "../server/src/skills/travel-planning/travel-hotel-select.js";

function loadEnvFile(file: string): void {
  try {
    for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!m) continue;
      const key = m[1]!;
      const value = m[2]!.replace(/^["']|["']$/g, "").trim();
      if (value && !process.env[key]) process.env[key] = value;
    }
  } catch {
    // ignore
  }
}

loadEnvFile("server/.env.local");
loadEnvFile("server/.env");

const outDir = "scratch/evidence";
mkdirSync(outDir, { recursive: true });

const plan = {
  planId: "evidence-plan",
  destination: "三亚",
  startDate: "2026-12-20",
  endDate: "2026-12-24",
  budgetTier: "mid",
  days: [
    {
      date: "2026-12-20",
      items: [
        { type: "attraction", name: "蜈支洲岛旅游风景区" },
        { type: "attraction", name: "亚特兰蒂斯水世界" },
      ],
    },
    { date: "2026-12-21", items: [] },
    { date: "2026-12-22", items: [] },
    { date: "2026-12-23", items: [] },
  ],
} as const;

async function download(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/122 Safari/537.36",
        Referer: "https://www.fliggy.com/",
      },
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return null;
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length < 1024) return null;
    const hash = createHash("sha1").update(url).digest("hex").slice(0, 16);
    const type = res.headers.get("content-type") ?? "";
    const ext = /png/i.test(type)
      ? "png"
      : /webp/i.test(type)
        ? "webp"
        : "jpg";
    const file = join(outDir, `${hash}.${ext}`);
    writeFileSync(file, buf);
    return file;
  } catch (err) {
    console.error("download failed", url, err);
    return null;
  }
}

async function collectImages(payload: Record<string, unknown> | null): Promise<Record<string, string>> {
  const map: Record<string, string> = {};
  if (!payload) return map;
  const urls = new Set<string>();
  const visit = (v: unknown): void => {
    if (typeof v === "string" && /^https?:\/\//.test(v)) urls.add(v);
    else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === "object") {
      for (const value of Object.values(v as Record<string, unknown>)) visit(value);
    }
  };
  visit(payload);
  for (const url of urls) {
    const local = await download(url);
    if (local) map[url] = local;
  }
  return map;
}

const hotel = await buildHotelSelectCard({ plan: plan as never, timeoutMs: 25000 });
writeFileSync("scratch/evidence/hotel-card-payload.json", JSON.stringify(hotel, null, 2));
const hotelImages = await collectImages(hotel);
writeFileSync(
  "scratch/evidence/hotel-card-images.json",
  JSON.stringify(hotelImages, null, 2),
);
console.log("hotel:", hotel ? (hotel.items as unknown[]).length : 0, "images:", Object.keys(hotelImages).length);
