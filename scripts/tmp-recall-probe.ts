process.env.PA_DATA_DIR = process.env.PA_DATA_DIR || "/tmp/nextbot-probe";
import { buildDeferredCatalog } from "../server/src/tools/tool-search/catalog.js";
import { executeToolSearchBridge } from "../server/src/tools/tool-search/handlers.js";
import { getToolIntentMetadata } from "../server/src/tools/tool-search/intent-metadata.js";
import { COMPOSITE_CHAT_TOOLS } from "../server/src/external-model/composite-chat-tools.js";
import { SHOPPING_ORDER_CHAT_TOOLS } from "../server/src/tools/capability-modules/shopping-order/chat-tools.js";
const tools = [...COMPOSITE_CHAT_TOOLS, ...SHOPPING_ORDER_CHAT_TOOLS];
const catalog = buildDeferredCatalog(tools as any);
for (const name of ["finance", "shopping.order.search", "shopping.order.place"]) {
  const meta = getToolIntentMetadata(name);
  const qs = [...(meta.aliases ?? []), ...(meta.examples ?? [])].slice(0, 4);
  console.log("\n=== " + name + " === aliases=", (meta.aliases ?? []).length, "examples=", (meta.examples ?? []).length);
  for (const q of (qs.length ? qs : [name.replace(/[._]/g, " ")])) {
    const r = await executeToolSearchBridge("tool_discover", { query: q, limit: 5 }, catalog);
    const names = ((r.result.matches as any[]) ?? []).map((m) => `${m.name}:${m.score.toFixed(3)}`);
    console.log(" q=", JSON.stringify(q), "→", names.join(" | "));
  }
}
