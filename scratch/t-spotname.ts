import { collectPlanImageNames } from "../server/src/skills/travel-planning/travel-ai-plan-structurer.js";
const md = [
  "- 参观[厦门大学](https://r.feizhu.com/u)（免费，建议 2 小时；营业时间待定，需提前确认预约入校规则）。",
  "- **需提前确认**：入校需预约",
  "- **营业时间待定**",
  "- **鼓浪屿**：万国建筑",
].join("\n");
console.log(JSON.stringify(collectPlanImageNames(md)));
