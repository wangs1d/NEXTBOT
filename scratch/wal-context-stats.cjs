const fs = require("fs");
const path = require("path");
const dir = "/root/.local/share/Nextbot/data/turn-wal/actors/2378709729@qq.com";
const since = "2026-12-30T15:48:54.452Z";
const folded = new Map();
const files = fs.readdirSync(dir).filter((f) => /^2026-12-3[01]\.jsonl$/.test(f));
for (const f of files) {
  let ln = 0;
  for (const line of fs.readFileSync(path.join(dir, f), "utf8").split("\n")) {
    ln += 1;
    if (!line.trim()) continue;
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (!(e.ts > since)) continue;
    const key = e.messageId || `legacy:${f}:${ln}`;
    const acc = folded.get(key) || { userText: "", assistantText: "", cand: false };
    if (e.userText) acc.userText = e.userText;
    if (e.assistantText) acc.assistantText = e.assistantText;
    if (e.profileCandidate === true) acc.cand = true;
    folded.set(key, acc);
  }
}
const role = /扮演|假装|角色扮演|cosplay|当我(的)?(老婆|老公|女朋友|男朋友|女友|男友)/i;
let turns = 0, withA = 0, cand = 0, roleCand = 0;
const samples = [];
for (const [, a] of folded) {
  if (!a.userText) continue;
  turns += 1;
  if (a.assistantText.trim().length > 1) withA += 1;
  if (a.cand) {
    cand += 1;
    if (role.test(a.userText)) { roleCand += 1; samples.push({ u: a.userText.slice(0, 60), a: a.assistantText.slice(0, 80) }); }
  }
}
console.log(JSON.stringify({ files, turns, withAssistantReply: withA, profileCandidateTurns: cand, roleplayCandidatesBeforeFix: roleCand, samples }, null, 1));
