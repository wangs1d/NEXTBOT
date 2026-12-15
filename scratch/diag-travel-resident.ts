/**
 * 临时：验证 travel / travel.navigate 真的进了常驻可见面（真实 builtin 语料）。
 */
import "dotenv/config";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.NEXTBOT_DATA_DIR = process.env.NEXTBOT_DATA_DIR || join(tmpdir(), "pa-diag-travel-resident");

async function main(): Promise<void> {
  const { getBuiltinAgentChatTools } = await import(
    "../server/src/external-model/openai-compatible-tool-loop.js"
  );
  const { buildResidentTools } = await import("../server/src/external-model/tool-exposure-sets.js");

  const all = getBuiltinAgentChatTools();
  const names = all.map((t: any) => (t.type === "function" ? t.function?.name : ""));
  console.log("builtin corpus:", all.length);
  console.log("has travel:", names.includes("travel"), "| has travel.navigate:", names.includes("travel.navigate"));

  const resident = buildResidentTools(all);
  const rNames = resident.map((t: any) => t.function?.name);
  console.log("resident count:", resident.length);
  console.log("resident has travel:", rNames.includes("travel"), "| travel.navigate:", rNames.includes("travel.navigate"));
  console.log("resident:", rNames.join(", "));

  const travelTool = all.find((t: any) => t.function?.name === "travel");
  if (travelTool && travelTool.type === "function") {
    const schema = JSON.stringify(travelTool.function.parameters);
    console.log("travel schema bytes:", schema.length, "desc chars:", travelTool.function.description?.length);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
