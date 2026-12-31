import { readActorTranscript } from '/opt/nextbot/server/dist/services/wal-transcript.js';
const a = '2378709729@qq.com';
const side = await readActorTranscript(a, 7, 'side:' + a + ':cf9eba9c9f6f');
console.log('side len', side.length);
const mine = side.filter((t) => t.messageId === 'msg-hemu-1798545565726' || t.clientMessageId === 'msg-hemu-1798545565726');
for (const t of mine) {
  console.log('threadId', t.threadId, 'text', String(t.assistantText).slice(0, 30), 'cards', t.pushedCards?.length, 'hotels', t.pushedCards?.[0]?.extra?.hotelSelect?.hotels?.length, 'lat', t.pushedCards?.[0]?.extra?.hotelSelect?.hotels?.[0]?.latitude, 'selectable', t.pushedCards?.[0]?.extra?.hotelSelect?.selectable);
}
console.log('side order tail', side.slice(-6).map((t) => [t.seq, t.order, t.messageId, String(t.assistantText || t.userText).slice(0, 18)]));
const main = await readActorTranscript(a, 7);
const sm = JSON.stringify(main);
console.log('main has hemu card', sm.includes('travel_hotel_select'), 'main has hemu text', sm.includes('禾木住宿'));
