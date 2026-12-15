import fs from "node:fs";
function loadEnv(f){ try{ for(const l of fs.readFileSync(f,"utf8").split(/\r?\n/)){ const m=/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(l); if(!m)continue; const v=m[2].replace(/^["']|["']$/g,"").trim(); if(v&&!process.env[m[1]]) process.env[m[1]]=v; } }catch{} }
loadEnv("../server/.env"); loadEnv("../server/.env.local");
const KEY = process.env.AMAP_WEB_KEY;
const xingyi = "104.897982,25.088195";
async function place(kw, location, page=1){
  const p = new URLSearchParams({ key: KEY, keywords: kw, offset: "25", page: String(page), extensions: "base" });
  if(location){ p.set("location", location); p.set("sortrule", "distance"); }
  const j = await (await fetch("https://restapi.amap.com/v3/place/text?"+p)).json();
  console.log("PLACE", JSON.stringify(kw), "offset25 → count=", j.count, j.info && j.status!=="1"?j.info:"");
  const hits=(j.pois||[]).filter(x=>x.name===kw || x.name.startsWith(kw) || x.name.includes(kw));
  hits.forEach((x,i)=>{ if(i<12) console.log("  -", x.name, "|", x.location, "|", x.adname, "|", (x.type||"").slice(0,18)); });
}
await place("万峰林", xingyi);
await place("解放碑", xingyi);
await place("街心花园", xingyi);
await place("碧桂园", xingyi);
