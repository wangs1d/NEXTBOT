const url = "https://router.feizhu.com/multi/webview?url=https%3A%2F%2Frouter.feizhu.com%2Fws%2F2gle8L";
(async()=>{
 try{
  const r = await fetch(url,{headers:{"User-Agent":"Mozilla/5.0 (Windows NT 10.0; Win64; x64)"},redirect:"follow",signal:AbortSignal.timeout(20000)});
  const t = await r.text();
  console.log("status",r.status,"len",t.length,"final",r.url);
  console.log(t.slice(0,2000));
 }catch(e){console.log("ERR",e.message)}
})();
