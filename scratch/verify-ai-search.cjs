const m = require("/opt/nextbot/server/dist/skills/travel-planning/travel-live-pricing.js");
const t0 = Date.now();
m.lookupAiTravelAdvice("帮我规划成都游玩三天，从贵州兴义出发，3天").then((p) => {
  console.log("elapsed=" + (Date.now() - t0) + "ms");
  console.log("gotPlan=" + !!p + " mdLen=" + (p && p.markdown ? p.markdown.length : 0));
  if (p && p.markdown) console.log("head=" + p.markdown.slice(0, 70).replace(/\n/g, " "));
}).catch((e) => console.log("ERR " + e));
