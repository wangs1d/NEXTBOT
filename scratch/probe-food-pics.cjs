const { execFile } = require("child_process");
const bin = "D:\\cache\\npm-global\\flyai.cmd";
function run(args){return new Promise(r=>{execFile(bin,args,{timeout:30000,maxBuffer:16*1024*1024,shell:true},(e,so)=>{let j={};try{j=JSON.parse(so)}catch{}; r(j)})})}
(async()=>{
for(const city of ["三亚","成都"]){
  console.log("==== CITY",city);
  const kws=["美食街","夜市","小吃","海鲜","餐厅"];
  const seen=new Set();
  for(const kw of kws){
    const j=await run(["search-poi","--city-name",city,"--keyword",kw]);
    for(const it of j?.data?.itemList??[]){
      if(!it.mainPic||seen.has(it.name))continue; seen.add(it.name);
      const rel=await run(["search-poi","--city-name",city,"--keyword",it.name]);
      const pics=new Set();
      for(const x of rel?.data?.itemList??[]){ if(x.mainPic) pics.add(x.mainPic); }
      console.log(JSON.stringify({kw,name:it.name,pics:pics.size,desc:(it.description||"").slice(0,50),addr:(it.address||"").slice(0,40)}));
    }
  }
}
})();
