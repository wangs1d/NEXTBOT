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
  const { resolveAmapPlace } = await import("../server/src/services/route-duration-service.js");
  const near = { latitude: 25.0887, longitude: 104.8955 }; // 兴义
  const cases: Array<[string, { near?: typeof near; city?: string }]> = [
    ["街心花园", { near, city: "兴义" }],
    ["重庆", { near, city: "兴义" }],
    ["兴义", { near, city: "兴义" }],
    ["重庆解放碑", { near, city: "兴义" }],
    ["解放碑", { near, city: "兴义" }],
    ["碧桂园", { near, city: "兴义" }],
    ["万峰林", { near, city: "兴义" }],
    ["街心花园", {}],
  ];
  for (const [q, opts] of cases) {
    const r = await resolveAmapPlace(q, opts);
    console.log(
      `${q.padEnd(8)} near=${opts.near ? "兴义" : "-"} →`,
      r ? `${r.name} | ${r.source} | ${r.latitude.toFixed(5)},${r.longitude.toFixed(5)} | ${r.distanceKm ?? "-"}km | ${r.address ?? ""}` : "null",
    );
  }
}
main().catch((e) => { console.error(e); process.exit(1); });
