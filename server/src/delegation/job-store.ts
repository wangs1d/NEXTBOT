/**
 * 子 Agent 工单记录与存储（JobRecord / JobStore）。
 *
 * 默认内存实现；给出 filePath 时对终态做 JSONL 追加落盘（best-effort，读回时同 jobId 后者覆盖），
 * 后续可无痛替换为 task-plane 的 SQLite 表（接口不变）。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type { EnvelopeArtifact, EnvelopeCost, JobStatus, ResultEnvelope, TaskBrief } from "../agents/protocol.js";
import { isTerminalStatus } from "../agents/protocol.js";
import type { SpecialistStep } from "../agents/specialist.js";

export const JOB_TTL_RUNNING_MS = 2 * 60 * 60_000;
export const JOB_TTL_INTERRUPTED_MS = 30 * 60_000;
export const JOB_TTL_TERMINAL_MS = 24 * 60 * 60_000;
/** completed 结果按 dedupeKey 直接复用的窗口 */
export const JOB_REUSE_WINDOW_MS = 10 * 60_000;

export type JobTraceStep = { n: number; tool: string; ok: boolean; ms: number; note?: string };

export type JobRecord = {
  jobId: string;
  dedupeKey: string;
  agentId: string;
  manifestVersion: string;
  sessionId: string;
  actorId: string;
  parentTurnId: string;
  parentJobId?: string;
  brief: TaskBrief;
  status: JobStatus;
  mode: "inline" | "async";
  attempt: number;
  action: string;
  /** 单发专家实际要调用的私有工具名（缺省 manifest.tools[0]） */
  privateTool?: string;
  /** resume token 只存哈希（一次性：消费后哈希变更） */
  resumeTokenHash?: string;
  artifacts: EnvelopeArtifact[];
  envelope?: ResultEnvelope;
  trace: JobTraceStep[];
  budgetUsed: EnvelopeCost;
  /** 交给现有后台任务面执行时的 taskId */
  handoffTaskId?: string;
  traceId: string;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
  expiresAt: number;
  /** 原始 UI 卡片/媒体回执（仅内存保留供缓存命中还原 UI 载荷；不落盘、不进模型上下文） */
  uiReceipt?: { tool: string; result: Record<string, unknown> };
  /**
   * 主轮只拿到 accepted 回执（inline 超时转后台 / async 未移交任务面）：
   * 工单终态必须由编排面的 onCompleted 把结果主动交付给用户（文档 + 卡片 + WS/离线）。
   */
  resultPending?: boolean;
  /** 步骤级审批挂起时的待执行步骤 */
  pendingStep?: { tool: string; args: Record<string, unknown>; argsHash: string; reason: string };
  /** 用户已批准放行一次的步骤参数哈希（一次性消费） */
  approvedStepHashes?: string[];
  /** 挂起时已完成的步骤快照（断点续跑不重放） */
  stepsSnapshot?: SpecialistStep[];
};

export class JobStore {
  private readonly jobs = new Map<string, JobRecord>();
  private readonly byDedupe = new Map<string, string>();
  private readonly maxJobs: number;

  constructor(private readonly opts: { filePath?: string; maxJobs?: number } = {}) {
    this.maxJobs = opts.maxJobs ?? 2000;
    if (opts.filePath) this.loadFromDisk(opts.filePath);
  }

  save(job: JobRecord): JobRecord {
    job.updatedAt = Date.now();
    job.expiresAt = job.completedAt
      ? job.completedAt + JOB_TTL_TERMINAL_MS
      : job.status === "input_required" || job.status === "confirm_required"
        ? job.updatedAt + JOB_TTL_INTERRUPTED_MS
        : job.createdAt + JOB_TTL_RUNNING_MS;
    this.jobs.set(job.jobId, job);
    this.byDedupe.set(job.dedupeKey, job.jobId);
    if (isTerminalStatus(job.status)) this.persist(job);
    if (this.jobs.size > this.maxJobs) this.evictOldest();
    return job;
  }

  get(jobId: string): JobRecord | undefined {
    return this.jobs.get(jobId);
  }

  /** 同 dedupeKey 的最新一条（可传 filter）。 */
  findByDedupe(dedupeKey: string, filter?: (job: JobRecord) => boolean): JobRecord | undefined {
    const jobId = this.byDedupe.get(dedupeKey);
    if (!jobId) return undefined;
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    return !filter || filter(job) ? job : undefined;
  }

  listBySession(sessionId: string): JobRecord[] {
    return [...this.jobs.values()].filter((j) => j.sessionId === sessionId).sort((a, b) => a.createdAt - b.createdAt);
  }

  all(): JobRecord[] {
    return [...this.jobs.values()];
  }

  delete(jobId: string): boolean {
    return this.jobs.delete(jobId);
  }

  /** 清理过期记录；返回清理条数。 */
  sweep(now: number = Date.now()): number {
    let removed = 0;
    for (const [id, job] of this.jobs) {
      if (job.expiresAt <= now) {
        this.jobs.delete(id);
        if (this.byDedupe.get(job.dedupeKey) === id) this.byDedupe.delete(job.dedupeKey);
        removed += 1;
      }
    }
    return removed;
  }

  private evictOldest(): void {
    const settled = [...this.jobs.values()].filter((j) => isTerminalStatus(j.status)).sort((a, b) => a.updatedAt - b.updatedAt);
    for (const job of settled.slice(0, Math.max(1, Math.floor(this.maxJobs * 0.1)))) {
      this.jobs.delete(job.jobId);
      if (this.byDedupe.get(job.dedupeKey) === job.jobId) this.byDedupe.delete(job.dedupeKey);
    }
  }

  private persist(job: JobRecord): void {
    const filePath = this.opts.filePath;
    if (!filePath) return;
    try {
      mkdirSync(dirname(filePath), { recursive: true });
      const { uiReceipt: _ui, stepsSnapshot, ...rest } = job;
      const slimSteps = stepsSnapshot?.map(({ result: _r, ...s }) => s);
      const diskJob = { ...rest, ...(slimSteps ? { stepsSnapshot: slimSteps } : {}) };
      appendFileSync(filePath, `${JSON.stringify(diskJob)}\n`, "utf8");
    } catch {
      // 落盘失败不影响内存态执行
    }
  }

  private loadFromDisk(filePath: string): void {
    if (!existsSync(filePath)) return;
    try {
      const lines = readFileSync(filePath, "utf8").split("\n").filter(Boolean);
      for (const line of lines.slice(-this.maxJobs)) {
        const job = JSON.parse(line) as JobRecord;
        if (job?.jobId) {
          this.jobs.set(job.jobId, job);
          this.byDedupe.set(job.dedupeKey, job.jobId);
        }
      }
    } catch {
      // 损坏的历史文件忽略
    }
  }
}