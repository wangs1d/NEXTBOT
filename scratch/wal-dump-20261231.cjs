const fs = require("fs"), path = require("path");
const dir = "/root/.local/share/Nextbot/data/turn-wal/actors/2378709729@qq.com";
const since = "2026-12-30T15:48:54.452Z";
const folded = new Map();
for (const f of fs.readdirSync(dir).filter(f => /^2026-12-3[01]\.jsonl$/.test(f))) {
  for (const line of fs.readFileSync(path.join(dir, f), "utf8").split("\n")) {
    if (!line.trim()) continue;
    let e; try { e = JSON.parse(line); } catch { continue; }
    if (!(e.ts > since)) continue;
    const key = e.messageId || (f + ":" + e.ts);
    const acc = folded.get(key) || { ts: e.ts, userText: "", assistantText: "", profileCandidate: false };
    if (e.userText) acc.userText = e.userText;
    if (e.assistantText) acc.assistantText = e.assistantText;
    if (e.profileCandidate === true) acc.profileCandidate = true;
    folded.set(key, acc);
  }
}
const turns = [...folded.values()].filter(a => a.userText).sort((a, b) => a.ts.localeCompare(b.ts));
for (const t of turns) {
  console.log("---", t.ts, "cand=" + t.profileCandidate);
  console.log("U:", t.userText.slice(0, 160));
  console.log("A:", (t.assistantText || "").slice(0, 160));
}
console.log("total", turns.length);
