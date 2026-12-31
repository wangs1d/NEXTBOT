import { readFile } from "node:fs/promises";
import { materializeCodeArtifact } from "./dist/services/code-artifact-service.js";
import { ImageGenerationService } from "./dist/services/image-generation-service.js";
import {
  deleteActorTranscriptTurns,
  readActorTranscript,
} from "./dist/services/wal-transcript.js";
import { getTurnWalService } from "./dist/services/turn-wal-service.js";

const actorId = "2378709729@qq.com";
const oldMessageId = "msg-1798553495275294";
const newMessageId = "msg-1798553495275300";

const before = await readActorTranscript(actorId);
if (before.some((t) => t.clientMessageId === newMessageId)) {
  console.log("ALREADY_APPLIED");
  process.exit(0);
}

const html = await readFile(
  "/root/.local/share/Nextbot/data/sandbox/2378709729_qq_com/default/tree.html",
  "utf8",
);

const imageService = new ImageGenerationService();
const { artifact, card } = await materializeCodeArtifact({
  actorId,
  html,
  title: "圣诞树",
  origin: "workspace",
  fileName: "tree.html",
  imageService,
});
console.log("artifact", artifact.id, artifact.kind, artifact.width + "x" + artifact.height, artifact.screenshotUrl || "(no screenshot)");
console.log("card", JSON.stringify(card));

await deleteActorTranscriptTurns(actorId, [oldMessageId]);

const text =
  "画好了大哥，圣诞树在这张卡片里——点「查看真实效果」就能直接看它跑起来，也能看截图、下载源文件。";

await getTurnWalService().append({
  ts: "2026-12-29T14:11:36.023Z",
  actorId,
  threadId: actorId,
  context: "main",
  userText: "那你现在能写一个。帮我画一个圣诞树嘛？用代码，然后给我看。",
  assistantText: text,
  messageId: newMessageId,
  order: 1798553496023,
  replyTs: 1798553515361,
  replyOrder: 1798553515362,
  pushedCards: [card],
  planExecuteUsed: true,
  profileCandidate: false,
  highSignal: false,
});

const after = await readActorTranscript(actorId);
const hits = after.filter(
  (t) => t.clientMessageId === oldMessageId || t.clientMessageId === newMessageId,
);
console.log("turns", after.length, "hitCount", hits.length);
for (const t of hits) {
  console.log(
    "HIT",
    JSON.stringify({
      id: t.clientMessageId,
      seq: t.seq,
      updatedSeq: t.updatedSeq,
      order: t.order,
      replyOrder: t.replyOrder,
      replyTs: t.replyTs,
      text: t.assistantText.slice(0, 80),
      bubbles: t.bubbles?.length ?? 0,
      pushedCards: t.pushedCards?.length ?? 0,
    }),
  );
}
