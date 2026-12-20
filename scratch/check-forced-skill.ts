import { compositeInvocationForAbsorbedTool, COMPOSITE_ABSORBED_TOOL_NAMES } from "../server/src/external-model/composite-chat-tools.js";
console.log("plan-itinerary:", compositeInvocationForAbsorbedTool("travel.plan-itinerary"));
console.log("absorbed:", COMPOSITE_ABSORBED_TOOL_NAMES.has("travel.plan-itinerary"));
console.log("sample:", [...COMPOSITE_ABSORBED_TOOL_NAMES].slice(0, 14).join(", "));
console.log("self travel:", compositeInvocationForAbsorbedTool("travel"));
