import { mkdtempSync, rmSync } from "node:fs"; import { tmpdir } from "node:os"; import { join } from "node:path";
import { ShortTermMemoryGatewayService } from "../server/src/services/short-term-memory-gateway.js";
import { detectRecallCue } from "../server/src/agent/recall-controller.js";
(async () => {
const dir = mkdtempSync(join(tmpdir(), "dbg-")); const gw = new ShortTermMemoryGatewayService(join(dir,"s.json")); await gw.load();
gw.reconcileTaskAfterTurn("s","最近好累啊","辛苦啦，今晚早点休息。");
gw.reconcileTaskAfterTurn("s","今天中午吃什么好","可以吃点清淡的。");
const q="推荐几部最近好看的电影";
console.log("cue", detectRecallCue(q));
console.log(gw.searchEpisodicScored("s", q, 6).map(h=>({u:h.turn.user, rel:h.relevance, bm:h.bm25, score:h.score})));
const q2="之前那家上海酒店叫什么名字？";
gw.reconcileTaskAfterTurn("s","帮我订上海外滩的和平饭店，周六入住，两晚","好的，和平饭店，周六入住两晚。");
console.log("cue2", detectRecallCue(q2));
console.log(gw.searchEpisodicScored("s", q2, 6).map(h=>({u:h.turn.user, rel:h.relevance, bm:h.bm25, score:h.score})));
rmSync(dir,{recursive:true,force:true});
})();
