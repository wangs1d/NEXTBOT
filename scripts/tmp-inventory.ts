import { getBuiltinAgentChatTools } from "../server/src/external-model/openai-compatible-tool-loop.js";
import { COMPOSITE_CHAT_TOOLS } from "../server/src/external-model/composite-chat-tools.js";
const builtin = getBuiltinAgentChatTools();
const names = new Set([...COMPOSITE_CHAT_TOOLS, ...builtin].map((t: any) => t.function?.name));
console.log(JSON.stringify({ builtin: builtin.length, composite: COMPOSITE_CHAT_TOOLS.length, union: names.size, sample: [...names].slice(0, 15) }, null, 1));
