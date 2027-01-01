/** 委派编排面装配入口（生产 / 基准 / 测试共用）。 */
import { createDefaultAgentRegistry, type AgentRegistry } from "../agents/registry.js";
import type { SpecialistBrain } from "../agents/specialist.js";
import { JobStore } from "./job-store.js";
import { DelegationPlane, resolveSubagentMode, type DelegationPlaneOptions } from "./plane.js";

export type CreateDelegationPlaneOptions = {
  invokeTool: DelegationPlaneOptions["invokeTool"];
  mode?: DelegationPlaneOptions["mode"];
  enabledAgents?: string[];
  onCompleted?: DelegationPlaneOptions["onCompleted"];
  onNeedsUser?: DelegationPlaneOptions["onNeedsUser"];
  brainFor?: (agentId: string) => SpecialistBrain | undefined;
  privateToolSchemaFor?: (tool: string) => Record<string, unknown> | undefined;
  store?: DelegationPlaneOptions["store"];
  /** 工单落盘路径（不传 store 时生效）：与 task-plane 台账同目录口径，如 data/task-plane/delegation-jobs.json */
  jobStorePath?: string;
  events?: DelegationPlaneOptions["events"];
  approvals?: DelegationPlaneOptions["approvals"];
  registry?: AgentRegistry;
  now?: DelegationPlaneOptions["now"];
  cacheTtlMs?: number;
  defaultInlineDeadlineMs?: number;
};

export function createDelegationPlane(options: CreateDelegationPlaneOptions): DelegationPlane {
  const registry = options.registry ?? createDefaultAgentRegistry();
  return new DelegationPlane({
    registry,
    invokeTool: options.invokeTool,
    mode: options.mode ?? resolveSubagentMode(),
    ...(options.enabledAgents ? { enabledAgents: options.enabledAgents } : {}),
    ...(options.onCompleted ? { onCompleted: options.onCompleted } : {}),
    ...(options.onNeedsUser ? { onNeedsUser: options.onNeedsUser } : {}),
    ...(options.brainFor ? { brainFor: options.brainFor } : {}),
    ...(options.privateToolSchemaFor ? { privateToolSchemaFor: options.privateToolSchemaFor } : {}),
    ...(options.store
      ? { store: options.store }
      : options.jobStorePath
        ? { store: new JobStore({ filePath: options.jobStorePath }) }
        : {}),
    ...(options.events ? { events: options.events } : {}),
    ...(options.approvals ? { approvals: options.approvals } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.cacheTtlMs ? { cacheTtlMs: options.cacheTtlMs } : {}),
    ...(options.defaultInlineDeadlineMs ? { defaultInlineDeadlineMs: options.defaultInlineDeadlineMs } : {}),
  });
}