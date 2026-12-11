const { execFile } = require("child_process");
const bin = "D:\\cache\\npm-global\\flyai.cmd";
const FOOD_HIT=/(餐|宴|美食|火锅|小吃|烧烤|菜|茶|咖啡|甜品|酒吧|餐吧|海鲜|料理|早茶|点心|夜市|美食街|自助|食堂|酒馆|佳肴|风味)/;
const EXCLUDE=/1晚|2晚|3晚|4晚|5晚|6晚|连住|住宿|含早|双早|大床|标间|双床|跟团|纯玩|日游|导游|接送|机票|火车|租车|旅拍|写真|摄影|游船|观光|门票|乐园|景区|博物馆|自由行|通票|酒店套餐|旅游/;
function run(args){return new Promise(r=>{execFile(bin,args,{timeout:30000,maxBuffer:16*1024*1024,shell:true},(e,so)=>{let j={};try{j=JSON.parse(so)}catch{}; r(j)})})}
const SUFFIX='(?:酒店|度假酒店|迎宾馆|饭店|餐厅|餐吧|酒馆|食府|酒楼|山庄|度假村|宫宴|餐秀)';
const VENUE_RE=new RegExp('([\\u4e00-\\u9fa5A-Za-z0-9·]{2,14}'+SUFFIX+')','g');
function venueOf(title){const ms=[...title.matchAll(VENUE_RE)].map(m=>m[1]); if(!ms.length)return ''; return ms.sort((a,b)=>b.length-a.length)[0];}
function coreOf(venue){return venue.replace(/(三亚|成都|大理|丽江|上海|北京|广州|深圳|杭州|重庆|西安|厦门|青岛|海南|云南|四川)/g,'').replace(/海棠湾|亚龙湾|三亚湾|大东海|市区|中心|国际|度假|大酒店|酒店|迎宾馆|饭店|餐厅|餐吧|酒馆|食府|酒楼|山庄|度假村|宫宴|餐秀/g,'').slice(-4);}
(async()=>{
 const city="三亚";
 const picks=[];
 for(const q of [`${city}美食`,`${city}餐厅`,`${city}特色小吃`]){
  const j=await run(["keyword-search","--query",q]);
  for(const it of j?.data?.itemList??[]){const i=it.info; if(!i?.picUrl||!i?.title)continue; if(!FOOD_HIT.test(i.title)||EXCLUDE.test(i.title))continue; picks.push({title:i.title,pic:i.picUrl});}
 }
 const uniq=[]; const seen=new Set();
 for(const p of picks){if(seen.has(p.title))continue; seen.add(p.title); uniq.push(p); if(uniq.length>=6)break;}
 for(const p of uniq){
   const v=venueOf(p.title); const core=coreOf(v);
   let pics=[p.pic];
   if(v && core){
     const j=await run(["keyword-search","--query",`${v} 美食`]);
     for(const it of j?.data?.itemList??[]){const i=it.info; const t=i?.title||''; if(!i?.picUrl||!t)continue; if(!FOOD_HIT.test(t)||EXCLUDE.test(t))continue; if(!t.includes(core)&&!t.includes(v))continue; if(!pics.includes(i.picUrl))pics.push(i.picUrl); if(pics.length>=3)break;}
   }
   console.log(JSON.stringify({title:p.title.slice(0,40),venue:v,core,photos:pics.length}));
 }
})();
