import type { ChatCompletionTool } from "openai/resources/chat/completions";
import { COMPOSITE_CAPABILITIES, describeAvailableCompositeActions, getAvailableCompositeSearchText } from "../../external-model/composite-chat-tools.js";
import type { CapabilityManifest } from "../capability-contract.js";
import { registerToolSearchText } from "../tool-search/search-text-registry.js";
import { getRegisteredDisplayParameters, registerDisplayParameters } from "../tool-search/schema-display-registry.js";

const BRIDGES = new Set(["tool_discover", "tool_invoke", "tool_request", "obs_recall"]);
const byExposedName = new Map<string, CapabilityManifest[]>();
for (const capability of COMPOSITE_CAPABILITIES) {
  byExposedName.set(capability.exposedTool, [...(byExposedName.get(capability.exposedTool) ?? []), capability]);
}

/** One request-local projection shared by the visible face and the searchable corpus. */
export async function projectToolExposure(
  tools: readonly ChatCompletionTool[], check?: (name: string) => Promise<boolean>,
): Promise<ChatCompletionTool[]> {
  if (!check) return [...tools]; // Compatibility for non-registry executors.
  const availability = new Map<string, boolean>();
  const names = [...new Set(tools.flatMap((tool) => {
    if (tool.type !== "function") return [];
    const name = tool.function.name;
    return [name, ...(byExposedName.get(name) ?? []).map((c) => c.effectiveTool)];
  }))];
  // Bounded checks, no unbounded fan-out as the tool corpus grows.
  for (let offset = 0; offset < names.length; offset += 16) {
    await Promise.all(names.slice(offset, offset + 16).map(async (name) => {
      try { availability.set(name, BRIDGES.has(name) || await check(name)); }
      catch { availability.set(name, false); }
    }));
  }
  return tools.flatMap((tool): ChatCompletionTool[] => {
    if (tool.type !== "function") return [tool];
    const name = tool.function.name;
    if (!availability.get(name)) return [];
    const capabilities = byExposedName.get(name);
    if (!capabilities) return [tool];
    const declaredActions = ((tool.function.parameters?.properties as Record<string, unknown> | undefined)?.action as { enum?: unknown[] } | undefined)?.enum;
    const actions = capabilities.filter((c) => availability.get(c.effectiveTool) && (!declaredActions || declaredActions.includes(c.action))).map((c) => c.action);
    if (!actions.length) return [];
    // Preserve WeakMap-backed retrieval/display metadata when nothing was pruned.
    if (actions.length === capabilities.length) return [tool];
    const parameters = (tool.function.parameters ?? {}) as { properties?: Record<string, unknown> };
    const properties = parameters.properties ?? {};
    const actionSchema = (properties.action ?? {}) as Record<string, unknown>;
    // Do not advertise unavailable branches in the full composite description.
    const description = describeAvailableCompositeActions(name, actions);
    const projected: ChatCompletionTool = { ...tool, function: { ...tool.function, description,
      parameters: { ...parameters, properties: { ...properties, action: { ...actionSchema, enum: actions } } } } };
    registerToolSearchText(projected, getAvailableCompositeSearchText(name, actions));
    const display = getRegisteredDisplayParameters(tool);
    if (display) {
      const displayProperties = (display.properties ?? {}) as Record<string, unknown>;
      registerDisplayParameters(projected, { ...display, properties: { ...displayProperties,
        action: { ...(displayProperties.action as Record<string, unknown> ?? {}), enum: actions } } });
    }
    return [projected];
  });
}
