import fs from "node:fs";
function loadEnv(f){ try{ for(const l of fs.readFileSync(f,"utf8").split(/\r?\n/)){ const m=/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(l); if(!m)continue; const v=m[2].replace(/^["']|["']$/g,"").trim(); if(v&&!process.env[m[1]]) process.env[m[1]]=v; } }catch{} }
loadEnv("../server/.env"); loadEnv("../server/.env.local");
const KEY = process.env.AMAP_WEB_KEY;
const xingyi = "104.897982,25.088195";
async function place(kw, location){
  const p = new URLSearchParams({ key: KEY, keywords: kw, offset: "5", page: "1", extensions: "base" });
  if(location){ p.set("location", location); p.set("sortrule", "distance"); }
  const j = await (await fetch("https://restapi.amap.com/v3/place/text?"+p)).json();
  console.log("PLACE", JSON.stringify(kw), location?`near=${location}`:"no-bias", "→ count=", j.count);
  for(const x of (j.pois||[]).slice(0,4)) console.log("   -", x.name, "|", x.location, "|", x.pname, x.cityname, x.adname, "| type=", (x.type||"").slice(0,20));
}
async function geocode(addr, city){
  const p = new URLSearchParams({ key: KEY, address: addr }); if(city) p.set("city", city);
  const j = await (await fetch("https://restapi.amap.com/v3/geocode/geo?"+p)).json();
  const g = j.geocodes?.[0];
  console.log("GEOCODE", JSON.stringify(addr), "→", g?`${g.location} level=${g.level} addr=${g.formatted_address}`:j.info);
}
await place("解放碑", xingyi);
await place("解放碑", "106.577,29.563"); // 重庆渝中附近
await geocode("解放碑", "重庆");
await place("万峰林", xingyi);
await place("碧桂园", xingyi);
await geocode("兴义");
await geocode("兴义市");
await geocode("黔西南");
await place("兴义市", xingyi);
await geocode("贵州省兴义市");
await geocode("重庆解放碑");
await geocode("重庆市渝中区解放碑");
await place("街心花园", "106.551787,29.562680"); // 用户在重庆问街心花园?
