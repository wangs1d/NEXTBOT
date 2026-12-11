const { execFile } = require("child_process");
const bin = "D:\\cache\\npm-global\\flyai.cmd";
const foodRe = /(餐|宴|美食|火锅|小吃|烧烤|菜|米饭|面|粉|茶|咖啡|甜品|酒吧|夜市|美食街|自助|料理|海鲜|烧腊|早茶|点心|酒馆|餐吧|食堂|私房菜|佳肴|风味)/;
const badRe = /(酒店|民宿|客栈|跟团|一日游|二日游|三日游|多日游|门票|演出|秀|接送|机票|火车|租车|旅拍|温泉|SPA|spa|写真|摄影|游船|观光|导游|线路|旅游|自由行|通票|乐园|景区|博物馆)/;
function run(q){return new Promise(r=>{execFile(bin,["keyword-search","--query",q],{timeout:30000,maxBuffer:16*1024*1024,shell:true},(e,so)=>{let items=[];try{items=JSON.parse(so).data?.itemList?.map(x=>x.info)??[]}catch{}; r(items)})})}
(async()=>{
for(const city of ["三亚","大理","成都"]){
 const all=[];
 for(const q of [`${city}美食`,`${city}餐厅`,`${city}特色小吃`]){
  const items=await run(q);
  for(const it of items||[]){
    const title=String(it.title||"");
    if(!it.picUrl) continue;
    if(!foodRe.test(title)) continue;
    if(badRe.test(title) && !/(餐秀|宫宴|火锅|自助|餐厅|美食)/.test(title)) continue;
    if(all.some(x=>x.title===title)) continue;
    all.push({title:title.slice(0,60),price:it.price,pic:it.picUrl.slice(0,50),url:it.jumpUrl?"Y":""});
  }
 }
 console.log("====",city,all.length);
 console.log(JSON.stringify(all.slice(0,10),null,1));
}
})();
