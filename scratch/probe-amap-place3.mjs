import fs from "node:fs";
function loadEnv(f){ try{ for(const l of fs.readFileSync(f,"utf8").split(/\r?\n/)){ const m=/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(l); if(!m)continue; const v=m[2].replace(/^["']|["']$/g,"").trim(); if(v&&!process.env[m[1]]) process.env[m[1]]=v; } }catch{} }
loadEnv("../server/.env"); loadEnv("../server/.env.local");
const KEY = process.env.AMAP_WEB_KEY;
const xingyi = "104.897982,25.088195";
async function place(kw, location, offset=10){
  const p = new URLSearchParams({ key: KEY, keywords: kw, offset: String(offset), page: "1", extensions: "base" });
  if(location){ p.set("location", location); p.set("sortrule", "distance"); }
  const j = await (await fetch("https://restapi.amap.com/v3/place/text?"+p)).json();
  console.log("PLACE", JSON.stringify(kw), location?"near":"no-bias", "→ count=", j.count, j.info && j.status!=="1"?j.info:"");
  (j.pois||[]).forEach((x,i)=>console.log(`  ${i+1}.`, x.name, "|", x.location, "|", x.cityname, x.adname));
}
await place("解放碑", null, 8);
await place("解放碑", xingyi, 15);
await place("万峰林", xingyi, 15);
await place("重庆解放碑", xingyi, 10);
