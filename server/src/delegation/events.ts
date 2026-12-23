/** 委派编排面事件流（对应 WS `subagent.*` 的未来桥接点；内核只负责发，不关心传输）。 */
import type { EnvelopeArtifact, EnvelopeNext, JobStatus, ResultEnvelope } from "../agents/protocol.js";

export type DelegationEvent =
  | { type: "job.created"; at: number; jobId: string; agent: string; sessionId: string; mode: "inline" | "async" }
  | { type: "job.started"; at: number; jobId: string; agent: string }
  | { type: "job.progress"; at: number; jobId: string; agent: string; step: number; note: string }
  | { type: "job.artifact"; at: number; jobId: string; agent: string; artifact: EnvelopeArtifact }
  | { type: "job.needs_user"; at: number; jobId: string; agent: string; next: EnvelopeNext; resumeToken?: string }
  | {
      type: "job.completed";
      at: number;
      jobId: string;
      agent: string;
      status: JobStatus;
      delivery: ResultEnvelope["delivery"];
      digest: string;
      artifacts: EnvelopeArtifact[];
    }
  | { type: "job.failed"; at: number; jobId: string; agent: string; code: string; message: string }
  | { type: "job.cancelled"; at: number; jobId: string; agent: string; reason?: string }
  | { type: "job.handoff"; at: number; jobId: string; agent: string; taskId: string };

export type DelegationEventListener = (event: DelegationEvent) => void;

export class DelegationEventBus {
  private readonly listeners = new Set<DelegationEventListener>();
  private ring: DelegationEvent[] = [];
  constructor(private readonly maxRing = 200) {}

  on(listener: DelegationEventListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  emit(event: DelegationEvent): void {
    this.ring.push(event);
    if (this.ring.length > this.maxRing) this.ring.splice(0, this.ring.length - this.maxRing);
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 监听器异常不得影响编排主流程
      }
    }
  }

  recent(limit = 50): DelegationEvent[] {
    return this.ring.slice(-Math.max(0, limit));
  }

  clear(): void {
    this.ring = [];
  }
}