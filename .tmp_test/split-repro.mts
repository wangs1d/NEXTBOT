import { StreamSegmenter } from "../server/src/agent/stream-segmenter.ts";
import { detectDeliveryForm } from "../server/src/agent/delivery-form.ts";

const variants: Record<string, string> = {
  D_plain_emoji_no_hint: `📰 最新一届\n• **2026 年 G20 迈阿密峰会**：多拉尔举行。\n• **第二十一次领导人峰会**：美国主办。\n• 就是这周的事。\n\n🔍 会场上的动态\n• 场边聊了约 90 秒。`,
  E_bold_no_hint: `**📰 最新一届**\n- **2026 年 G20 迈阿密峰会**：多拉尔举行。\n- **第二十一次领导人峰会**：美国主办。\n- 就是这周的事。\n\n**🔍 会场上的动态**\n- 场边聊了约 90 秒。`,
  F_chat: `今天天气不错呀。要不要出去走走？我刚好下午有空，可以陪你逛一圈。`,
  G_chat_emoji: `😀 今天真开心。晚上一起吃饭吧？`,
};

for (const [k, raw] of Object.entries(variants)) {
  const out: Array<{ text: string; bubble?: string }> = [];
  const seg = new StreamSegmenter(
    (text, _p, meta) => out.push({ text, bubble: meta?.bubble }),
    {
      bubbleMode: true,
      pauseMs: 0,
      interimReplyGapMs: 0,
      segmentationEnabled: true,
      holdFirstSentence: false,
      bubbleGapMinMs: 0,
      bubbleGapMaxMs: 0,
      bubbleGapPerCharMs: 0,
    },
  );
  for (let i = 0; i < raw.length; i += 5) {
    seg.feed(raw.slice(i, i + 5));
    await (seg as unknown as { chain: Promise<void> }).chain;
  }
  await seg.flushFinal();
  console.log(
    k,
    "form=",
    detectDeliveryForm(raw),
    "bubbles=",
    out.filter((o) => o.bubble === "new").length,
    out.map((o) => `${o.bubble}:${o.text.slice(0, 12).replace(/\n/g, "⏎")}`),
  );
}
