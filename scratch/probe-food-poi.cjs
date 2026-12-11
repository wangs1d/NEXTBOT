const { execFile } = require("child_process");
const bin = "D:\\cache\\npm-global\\flyai.cmd";
function run(args){return new Promise(r=>{execFile(bin,args,{timeout:30000,maxBuffer:16*1024*1024,shell:true},(e,so)=>{let items=[];try{items=JSON.parse(so).data?.itemList??[]}catch{}; r(items)})})}
(async()=>{
for(const city of ["三亚","大理"]){
 const all=[];
 for(const kw of ["美食街","夜市","小吃","海鲜"]){
  const items=await run(["search-poi","--city-name",city,"--keyword",kw]);
  for(const it of items||[]){
    if(!it.mainPic) continue;
    if(all.some(x=>x.name===it.name)) continue;
    all.push({name:it.name,desc:(it.description||"").slice(0,30),addr:(it.address||"").slice(0,30),pic:String(it.mainPic).slice(0,50)});
  }
 }
 console.log("====",city,all.length); console.log(JSON.stringify(all.slice(0,12),null,1));
}
})();
