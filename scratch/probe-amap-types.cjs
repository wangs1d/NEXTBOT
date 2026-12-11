const { readFileSync } = require("fs");
function env(file,key){try{for(const l of readFileSync(file,"utf8").split(/\r?\n/)){const m=/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(l);if(m&&m[1]===key)return m[2].replace(/^["']|["']$/g,"").trim();}}catch{}return"";}
const key=process.env.AMAP_WEB_KEY||env("server/.env.local","AMAP_WEB_KEY")||env("server/.env","AMAP_WEB_KEY");
(async()=>{const url=`https://restapi.amap.com/v3/place/text?key=${encodeURIComponent(key)}&city=${encodeURIComponent("三亚")}&types=050000&citylimit=true&offset=25&page=1&extensions=all`;const r=await fetch(url);const b=await r.json();for(const p of (b.pois||[]).slice(0,10)){console.log(JSON.stringify({name:p.name,type:p.type,keytag:p.keytag,rating:p.biz_ext?.rating,photos:(p.photos||[]).length}))}})();
