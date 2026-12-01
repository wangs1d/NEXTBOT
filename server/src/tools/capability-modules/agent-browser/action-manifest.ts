/** Shared schema/dispatcher contract. Session ownership and lifecycle stay in the service. */
export const AGENT_BROWSER_ACTION_MANIFEST = {
  open: { required: ["url"], selector: false },
  click: { required: ["sessionId"], selector: true },
  type: { required: ["sessionId", "text"], selector: true },
  scroll: { required: ["sessionId"], selector: false },
  extract_text: { required: ["sessionId"], selector: false },
  screenshot: { required: ["sessionId"], selector: false },
  wait_for: { required: ["sessionId"], selector: true },
  close: { required: ["sessionId"], selector: false },
  handoff: { required: ["sessionId"], selector: false },
} as const;
export type AgentBrowserAction = keyof typeof AGENT_BROWSER_ACTION_MANIFEST;
export const AGENT_BROWSER_ACTIONS = Object.keys(AGENT_BROWSER_ACTION_MANIFEST) as AgentBrowserAction[];
