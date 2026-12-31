import { readActorTranscript } from "/opt/nextbot/server/dist/services/wal-transcript.js";
import { readActorTranscriptMarks } from "/opt/nextbot/server/dist/services/wal-transcript.js";
import { existsSync, statSync } from "node:fs";

const actorId = "2378709729@qq.com";
const oldId = "msg-1798553495275294";
const newId = "msg-1798553495275300";

const turns = await readActorTranscript(actorId);
const oldT = turns.find((t) => t.clientMessageId === oldId);
const newT = turns.find((t) => t.clientMessageId === newId);
console.log("totalTurns", turns.length);
console.log("oldTurnPresent", Boolean(oldT));
console.log(
  "newTurn",
  newT
    ? JSON.stringify({
        seq: newT.seq,
        updatedSeq: newT.updatedSeq,
        order: newT.order,
        replyOrder: newT.replyOrder,
        replyTs: newT.replyTs,
        userText: newT.userText,
        assistantText: newT.assistantText,
        bubbles: newT.bubbles?.length ?? 0,
        pushedCards: (newT.pushedCards ?? []).map((c) => ({
          cardType: c.cardType,
          title: c.title,
          extra: c.extra,
        })),
      })
    : null,
);
const marks = await readActorTranscriptMarks(actorId);
console.log("marks", JSON.stringify(marks));

const index = turns.findIndex((t) => t.clientMessageId === newId);
const around = turns.slice(Math.max(0, index - 1), index + 2).map((t) => ({
  id: t.clientMessageId,
  seq: t.seq,
  order: t.order,
  replyOrder: t.replyOrder,
  user: t.userText.slice(0, 24),
  assistant: t.assistantText.slice(0, 30),
}));
console.log("around", JSON.stringify(around, null, 1));

const dir = `/root/.local/share/Nextbot/data/code-artifacts/2378709729@qq.com/art-my8uytim-dbc39237b23c`;
console.log("artifactDir", existsSync(`${dir}/index.html`), existsSync(`${dir}/meta.json`), existsSync(`${dir}/index.html`) ? statSync(`${dir}/index.html`).size : 0);
const shot = "/root/.local/share/Nextbot/data/images/2378709729_qq_com/1798557954144-88a9700c.webp";
console.log("screenshot", existsSync(shot), existsSync(shot) ? statSync(shot).size : 0);
