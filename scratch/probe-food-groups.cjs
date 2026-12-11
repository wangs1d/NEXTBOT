const { execFile } = require("child_process");
const bin = "D:\\cache\\npm-global\\flyai.cmd";
const FOOD_HIT=/(餐|宴|美食|火锅|小吃|烧烤|菜|茶|咖啡|甜品|蛋糕|面包|酒吧|餐吧|海鲜|料理|早茶|点心|夜市|美食街|自助|食堂|酒馆|佳肴|风味)/;
const EXCLUDE=/1晚|2晚|3晚|4晚|5晚|6晚|连住|住宿|含早|双早|大床|标间|双床|跟团|纯玩|日游|导游|接送|机票|火车|租车|旅拍|写真|摄影|游船|观光|门票|乐园|景区|博物馆|自由行|通票|酒店套餐|旅游/;
const STRONG=/自助|餐厅|美食|餐秀|宫宴|火锅|下午茶|宴|海鲜|小吃|烧烤|料理|早茶|点心|酒馆|餐吧|私房菜|佳肴|食堂|风味|菜|蛋糕|甜品/;
const VENUE=/([\u4e00-\u9fa5A-Za-z0-9·]{2,16}(?:酒店|度假酒店|迎宾馆|饭店|餐厅|餐吧|酒馆|食府|酒楼|山庄|度假村|宫宴|餐秀))/g;
function run(q){return new Promise(r=>{execFile(bin,["keyword-search","--query",q],{timeout:30000,maxBuffer:16*1024*1024,shell:true},(e,so)=>{let j={};try{j=JSON.parse(so)}catch{}; r(j?.data?.itemList??[])})})}
(async()=>{
 const all=[];
 for(const q of ["三亚美食","三亚餐厅"]){ const items=await run(q); console.log("QUERY",q,"items",items.length); for(const it of items){const i=it.info||{}; const t=i.title||""; if(!i.picUrl||!t)continue; if(!FOOD_HIT.test(t)||EXCLUDE.test(t)||!STRONG.test(t))continue; const ms=[...t.matchAll(VENUE)].map(m=>m[1]); const v=ms.sort((a,b)=>b.length-a.length)[0]||""; all.push({t:t.slice(0,50),v}); } }
 const groups={}; for(const p of all){ const k=p.v||"(none)"; (groups[k]??=[]).push(p.t); }
 console.log(JSON.stringify(groups,null,1));
})();
