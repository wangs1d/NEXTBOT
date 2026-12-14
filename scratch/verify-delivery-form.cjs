const { detectDeliveryForm } = require("/opt/nextbot/server/dist/agent/delivery-form.js");
const { StreamSegmenter } = require("/opt/nextbot/server/dist/agent/stream-segmenter.js");
const cases = {
  "旅游Markdown": "## 成都三日游\n\n### 交通\n兴义南高铁到成都东。\n\n1. 宽窄巷子\n2. 人民公园\n3. 博物馆\n",
  "行情表格": "今日板块：\n| 板块 | 涨跌 |\n|---|---|\n| 半导体 | -8% |",
  "闲聊": "今天天气不错，我们出去走走吧。要不去公园？",
};
for (const [name, text] of Object.entries(cases)) {
  const form = detectDeliveryForm(text);
  const frames = [];
  const seg = new StreamSegmenter((t,_p,m)=>frames.push({t,b:m&&m.bubble}), {bubbleMode:true,pauseMs:0,minSegmentChars:0,interimReplyGapMs:0,segmentationEnabled:true,blockCharTarget:56,maxStreamSegments:24,holdFirstSentence:false,bubbleGapMinMs:0,bubbleGapMaxMs:0,bubbleGapPerCharMs:0});
  (async()=>{
    for (let i=0;i<text.length;i+=5) { seg.feed(text.slice(i,i+5)); await seg.chain; }
    await seg.flushFinal();
    const news = frames.filter(f=>f.b==="new").length;
    console.log(`${name}: form=${form} frames=${frames.length} bubbles(new)=${news} 期望=${form==="document"?1:">=1"}`);
  })();
}
