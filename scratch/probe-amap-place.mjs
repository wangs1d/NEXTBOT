import fs from "node:fs";
function loadEnv(f){ try{ for(const l of fs.readFileSync(f,"utf8").split(/\r?\n/)){ const m=/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(l); if(!m)continue; const v=m[2].replace(/^["']|["']$/g,"").trim(); if(v&&!process.env[m[1]]) process.env[m[1]]=v; } }catch{} }
loadEnv("../server/.env"); loadEnv("../server/.env.local");
const KEY = process.env.AMAP_WEB_KEY;
console.log("key len", (KEY||"").length);
const near = "104.897982,25.088195"; // 兴义 GCJ 附近（粗）
async function geocode(addr, city){
  const p = new URLSearchParams({ key: KEY, address: addr }); if(city) p.set("city", city);
  const j = await (await fetch("https://restapi.amap.com/v3/geocode/geo?"+p)).json();
  const g = j.geocodes?.[0];
  console.log("GEOCODE", JSON.stringify(addr), "city=", city||"-", "→", j.status, g?`${g.location} level=${g.level} addr=${g.formatted_address}`:j.info);
}
async function place(kw, {location, city, citylimit}={}){
  const p = new URLSearchParams({ key: KEY, keywords: kw, offset: "5", page: "1", extensions: "base" });
  if(location){ p.set("location", location); p.set("sortrule", "distance"); }
  if(city){ p.set("city", city); }
  if(citylimit) p.set("citylimit", "true");
  const j = await (await fetch("https://restapi.amap.com/v3/place/text?"+p)).json();
  console.log("PLACE", JSON.stringify(kw), location?`near=${location}`:"no-bias", city?`city=${city}`:"", "→", j.status, "count=", j.count);
  for(const x of (j.pois||[]).slice(0,5)) console.log("   -", x.name, "|", x.location, "|", x.pname, x.cityname, x.adname, "| dist=", x.distance||"-");
}
await geocode("街心花园");
await geocode("街心花园", "兴义");
await place("街心花园");
await place("街心花园", { location: near, city: "兴义" });
await place("街心花园", { location: near, city: "兴义", citylimit: true });
await geocode("重庆");
await place("重庆", { location: near });
await place("兴义", { location: near });
await place("重庆解放碑", { location: near });
await geocode("解放碑");
