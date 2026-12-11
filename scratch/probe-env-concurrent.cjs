const { execFile } = require("child_process");
const bin = "D:\\cache\\npm-global\\flyai.cmd";
function run(q){return new Promise(r=>{const t=Date.now(); execFile(bin,["keyword-search","--query",q],{timeout:30000,maxBuffer:16*1024*1024,shell:true},(e,so)=>{let j={};try{j=JSON.parse(so)}catch{}; r({q,ms:Date.now()-t,items:j?.data?.itemList??[]})})})}
(async()=>{
 const qs=["三亚海棠湾洲际酒店","海旅君澜三亚湾迎宾馆","三亚亚龙湾天域度假酒店"];
 const t=Date.now();
 const res=await Promise.all(qs.map(run));
 console.log("total",Date.now()-t);
 for(const r of res){ const i=r.items[0]?.info; console.log(r.q, r.ms, r.items.length, i?.title?.slice(0,50), i?.picUrl) }
})();
