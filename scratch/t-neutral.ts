import { neutralizeTransportText as n } from "../server/src/skills/travel-planning/travel-ai-plan-structurer.js";
for (const t of [
  "返程。返回酒店取行李，返程。",
  "前往高崎机场，返程。",
  "下午返程。",
  "返程。",
]) console.log(JSON.stringify(t), "=>", JSON.stringify(n(t)));
