// 出口策略网关（2026-12-11，对标 Muse 的 Sentinel：把「能做什么」和「允许做什么」分开）。
//
// 病根：Agent 目前恒以最高权限运行（agent-access-mode.ts 已废弃沙箱），工具调用
// 只看工具名白名单与可用性；唯一的分级 `tool-risk` 只被 hub 的自主执行链消费，
// 对话主路径的写操作/出网/花钱没有统一闸口。随着开始替用户发消息、订票、支付，
// 这是最大的结构性风险。
//
// 本模块不做 VM/网络命名空间（那是 Sentinel 的宿主层），只做**逻辑出口边界**：
//   · 读操作：放行（不打扰）
//   · 可逆写：放行 + 审计（默认），可用 EGRESS_POLICY_ENFORCE_WRITES=1 收紧为询问
//   · 花钱 / 不可逆：必须有有效能力授权（once/session/timed/permanent），否则询问
//   · 自带用户确认流程（tool_enforced/two_phase、支付宝应用内确认）：放行到工具自己
//     的确认卡/两阶段，不在出口层先拦死（2026-12-25）
//   · 拒绝名单（EGRESS_DENY_TOOLS）：一律拒绝
//
// 授权来自用户侧（HTTP /api/security/capabilities），不是模型自签——模型只能发起请求。
// 审计落 data/security/egress-audit.ndjson，回答「它为什么被执行/被拦」。

import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { readJson, writeJson } from "../kernel/json-store.js";
import type { ToolRiskClass } from "../tools/capability-contract.js";

export type EgressMode = "off" | "audit" | "enforce";
export type CapabilityScope = "once" | "session" | "timed" | "permanent";

export type EgressRequest = {
  actorId: string;
  tool: string;
  action?: string;
  target?: string;
  risk: ToolRiskClass;
  sessionId?: string;
  /** 工具本身带用户确认流程（出确认卡/两阶段 token/应用内确认），出口层不再先拦 */
  inToolApproval?: boolean;
  /** 能力元数据要求外部批准（approval=required）：即便 risk 是 write 也需确认 */
  requiresApproval?: boolean;
  /** 本轮用户消息原文：用于识别「同意」确认上一条挂起请求（不是模型自签） */
  userText?: string;
  /** 工具参数（批准卡片自动续跑时使用） */
  args?: Record<string, unknown>;
};

export type EgressDecision = {
  action: "allow" | "deny" | "ask";
  reason: string;
  grantId?: string;
  /** action=ask 时的待确认记录 id（确认卡 / 聊天回复「同意」时使用） */
  approvalId?: string;
};

/** 出口策略挂起的一次待确认（10 分钟有效；批准后只放行一次） */
export type PendingEgressApproval = {
  approvalId: string;
  actorId: string;
  sessionId?: string;
  tool: string;
  action?: string;
  risk: ToolRiskClass;
  target?: string;
  args?: Record<string, unknown>;
  label: string;
  createdAt: number;
  expiresAt: number;
};

export const PENDING_APPROVAL_TTL_MS = 10 * 60_000;

export type CapabilityGrant = {
  grantId: string;
  actorId: string;
  /** 工具名：精确名、族前缀（`alipay.*`）或 `*` */
  tool: string;
  /** 动作名：精确名或 `*`（复合工具用 action 分流） */
  action: string;
  scope: CapabilityScope;
  createdAt: number;
  expiresAt?: number;
  /** once 用 1 次；session/timed 可给次数上限，缺省不限 */
  usesLeft?: number;
  sessionId?: string;
  reason?: string;
};

export type CapabilityGrantInput = {
  actorId: string;
  tool: string;
  action?: string;
  scope?: CapabilityScope;
  ttlMs?: number;
  uses?: number;
  sessionId?: string;
  reason?: string;
};

type Shape = { version: 1; grants: CapabilityGrant[] };
type PendingShape = { version: 1; pending: PendingEgressApproval[] };

const DEFAULT_TTL_MS = 12 * 3600_000;
const MAX_GRANTS = 500;
/** 审计文件超限后只保留最近 1000 行，防止长期运行无限增长 */
const MAX_AUDIT_BYTES = 5 * 1024 * 1024;

/** 外部可感动作（发信/拨号/花钱/删除）——用于 write 档的可选收紧 */
const SENSITIVE_NAME_RE =
  /(send|post|publish|share|email|mail|sms|dial|call|transfer|pay|purchase|order|book|reserve|delete|remove|drop|wipe|revoke|uninstall|shell|exec)/i;

function envMode(): EgressMode {
  const raw = String(process.env.EGRESS_POLICY_MODE ?? "").trim().toLowerCase();
  return raw === "off" || raw === "audit" ? raw : "enforce";
}

function envEnforceWrites(): boolean {
  return /^(1|true|yes)$/i.test(String(process.env.EGRESS_POLICY_ENFORCE_WRITES ?? ""));
}

/** 用户对「需要确认」的明确肯定回复（只认整句肯定，避免「可以帮我看看」误判） */
function isAffirmativeText(text: string | undefined): boolean {
  if (!text) return false;
  const t = text.trim();
  if (!t || t.length > 24) return false;
  if (/不|别|取消|拒绝|算了|不要|先别|暂不|等等/.test(t)) return false;
  return /^(我)?(好的?|好吧|行吧?|可以|没问题|嗯+|ok|okay|yes|y|同意|确认|允许|批准|同意执行|确认执行|我同意|我确认|去办吧?|执行吧?|继续吧?|照做|就这么办)([，,、\s]*(请|那就|你)?(执行|继续|去办|处理|支付|付款|下单|取消|操作))*([吧啊呀哈了呢了])?[！!。.，,\s]*$/i.test(
    t,
  );
}

function denyList(): string[] {
  return String(process.env.EGRESS_DENY_TOOLS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * 能力授权 + 出口决策。无状态依赖、可单测；HTTP 路由与工具执行边界共用同一实例。
 */
export class EgressPolicyService {
  private readonly mode: EgressMode;
  private readonly enforceWrites: boolean;
  private readonly deny: string[];
  private grants: CapabilityGrant[] = [];
  private pending: PendingEgressApproval[] = [];
  private dirty = false;
  private pendingDirty = false;

  constructor(
    private readonly paths: {
      grantsPath?: string;
      auditPath?: string;
      /** 挂起确认落盘（重启后确认卡/「同意」仍可命中） */
      pendingPath?: string;
    } = {},
    private readonly nowFn: () => number = Date.now,
    private readonly hooks: {
      /** 新挂起确认生成（bootstrap 接注意力面板/推送） */
      onPendingCreated?: (pending: PendingEgressApproval) => void;
      /** 挂起确认闭合（批准/聊天同意/拒绝/过期），用于同步关闭注意力卡片 */
      onPendingClosed?: (approvalId: string, note: string) => void;
    } = {},
  ) {
    this.mode = envMode();
    this.enforceWrites = envEnforceWrites();
    this.deny = denyList();
    if (paths.grantsPath) {
      const raw = readJson<Shape>(paths.grantsPath, { version: 1, grants: [] });
      this.grants = Array.isArray(raw.grants) ? raw.grants.filter(isGrant) : [];
    }
    if (paths.pendingPath) {
      const raw = readJson<PendingShape>(paths.pendingPath, { version: 1, pending: [] });
      const now = this.nowFn();
      this.pending = Array.isArray(raw.pending)
        ? raw.pending.filter((p) => isPendingApproval(p) && p.expiresAt > now)
        : [];
    }
  }

  getMode(): EgressMode {
    return this.mode;
  }

  /** 判定一次工具调用。纯同步（工具执行边界不能等网络/模型）。 */
  authorize(req: EgressRequest, now = this.nowFn()): EgressDecision {
    if (this.mode === "off") return { action: "allow", reason: "policy_off" };
    if (this.isDenied(req)) {
      this.recordAudit(req, "deny", "deny_list", undefined, now);
      return { action: "deny", reason: "deny_list" };
    }
    const sensitive =
      req.risk === "money" ||
      req.risk === "irreversible" ||
      req.requiresApproval === true ||
      (this.enforceWrites && req.risk === "write" && SENSITIVE_NAME_RE.test(`${req.tool}.${req.action ?? ""}`));

    if (!sensitive) {
      // 只读不写审计（体量太大且无风险）；写入/放行才留痕。
      if (req.risk !== "read_only") this.recordAudit(req, "allow", `risk:${req.risk}`, undefined, now);
      return { action: "allow", reason: `risk:${req.risk}` };
    }

    const grant = this.matchGrant(req, now);
    if (grant) {
      this.consume(grant);
      this.recordAudit(req, "allow", `grant:${grant.grantId}`, grant.grantId, now);
      return { action: "allow", reason: `grant:${grant.grantId}`, grantId: grant.grantId };
    }

    // 工具自带用户确认流程：让调用走到工具自己的确认卡/两阶段，而不是在出口层
    // 直接 TOOL_DENIED（手机端没有 grant 入口，硬拦等于功能不可用）。
    if (req.inToolApproval) {
      this.recordAudit(req, "allow", "in_tool_approval", undefined, now);
      return { action: "allow", reason: "in_tool_approval" };
    }

    // 聊天里用户已回复「同意」：消费对应的挂起确认，本次放行一次。
    // 只匹配同一 actor/session/工具/动作的挂起请求，模型不能凭空自签。
    if (isAffirmativeText(req.userText)) {
      const approved = this.consumePendingForRequest(req, now);
      if (approved) {
        this.recordAudit(req, "allow", `user_confirmed:${approved.approvalId}`, undefined, now);
        this.notifyClosed(approved.approvalId, "用户已在聊天中回复同意");
        return { action: "allow", reason: "user_confirmed", approvalId: approved.approvalId };
      }
    }

    const action: EgressDecision["action"] = this.mode === "audit" ? "allow" : "ask";
    if (action === "ask") {
      const pending = this.registerPending(req, now);
      this.recordAudit(req, action, `sensitive_without_grant:${req.risk}`, undefined, now);
      return { action, reason: `sensitive_without_grant:${req.risk}`, approvalId: pending.approvalId };
    }
    this.recordAudit(req, action, `sensitive_without_grant:${req.risk}`, undefined, now);
    return { action, reason: `sensitive_without_grant:${req.risk}` };
  }

  /** 当前 actor 未过期的挂起确认（确认卡渲染用） */
  listPending(actorId: string, now = this.nowFn()): PendingEgressApproval[] {
    this.prunePending(now);
    return this.pending
      .filter((p) => p.actorId === actorId)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** 确认卡批准：消费挂起并签发一次性能力授权，随后调用可放行一次 */
  approvePending(
    approvalId: string,
    actorId: string,
    now = this.nowFn(),
  ): { ok: boolean; pending?: PendingEgressApproval; grant?: CapabilityGrant; detail?: string } {
    this.prunePending(now);
    const p = this.pending.find((x) => x.approvalId === approvalId);
    if (!p || p.actorId !== actorId) return { ok: false, detail: "确认请求不存在或已过期" };
    this.pending = this.pending.filter((x) => x.approvalId !== approvalId);
    this.pendingDirty = true;
    this.flushPending();
    this.notifyClosed(approvalId, "已批准并执行");
    const grant = this.grant({
      actorId: p.actorId,
      tool: p.tool,
      action: p.action ?? "*",
      scope: "once",
      ...(p.sessionId ? { sessionId: p.sessionId } : {}),
      reason: "approved_via_approval_card",
    });
    this.recordAudit(
      { actorId: p.actorId, tool: p.tool, action: p.action, target: p.target, risk: p.risk },
      "allow",
      "approved_via_approval_card",
      grant.grantId,
      now,
    );
    return { ok: true, pending: p, grant };
  }

  /** 确认卡拒绝：作废挂起，不放行 */
  denyPending(
    approvalId: string,
    actorId: string,
    now = this.nowFn(),
  ): { ok: boolean; detail?: string } {
    this.prunePending(now);
    const p = this.pending.find((x) => x.approvalId === approvalId);
    if (!p || p.actorId !== actorId) return { ok: false, detail: "确认请求不存在或已过期" };
    this.pending = this.pending.filter((x) => x.approvalId !== approvalId);
    this.pendingDirty = true;
    this.flushPending();
    this.notifyClosed(approvalId, "已拒绝");
    this.recordAudit(
      { actorId: p.actorId, tool: p.tool, action: p.action, target: p.target, risk: p.risk },
      "deny",
      "user_declined",
      undefined,
      now,
    );
    return { ok: true, detail: "已拒绝" };
  }

  /** 用户侧授权。scope=once 用一次；session/timed 默认 12h，permanent 无期限。 */
  grant(input: CapabilityGrantInput): CapabilityGrant {
    const scope = input.scope ?? "once";
    const now = this.nowFn();
    const grant: CapabilityGrant = {
      grantId: `cap_${randomUUID()}`,
      actorId: input.actorId,
      tool: String(input.tool ?? "*").trim() || "*",
      action: String(input.action ?? "*").trim() || "*",
      scope,
      createdAt: now,
      ...(scope === "permanent"
        ? {}
        : { expiresAt: now + (Number(input.ttlMs) > 0 ? Number(input.ttlMs) : DEFAULT_TTL_MS) }),
      ...(scope === "once" ? { usesLeft: 1 } : Number(input.uses) > 0 ? { usesLeft: Math.trunc(Number(input.uses)) } : {}),
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      ...(input.reason ? { reason: input.reason.slice(0, 200) } : {}),
    };
    this.grants.push(grant);
    this.trim();
    this.dirty = true;
    this.flush();
    return grant;
  }

  revoke(grantId: string): boolean {
    const before = this.grants.length;
    this.grants = this.grants.filter((g) => g.grantId !== grantId);
    if (this.grants.length === before) return false;
    this.dirty = true;
    this.flush();
    return true;
  }

  list(actorId?: string, now = this.nowFn()): CapabilityGrant[] {
    return this.grants
      .filter((g) => !actorId || g.actorId === actorId)
      .filter((g) => g.expiresAt === undefined || g.expiresAt > now)
      .filter((g) => g.usesLeft === undefined || g.usesLeft > 0)
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  /** 审计最近 N 条（诊断/设置页「它做过什么」）。 */
  recentAudit(limit = 50): Array<Record<string, unknown>> {
    if (!this.paths.auditPath) return [];
    try {
      const lines = readFileSync(this.paths.auditPath, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      return lines
        .slice(-Math.max(1, limit))
        .reverse()
        .flatMap((line) => {
          try {
            return [JSON.parse(line) as Record<string, unknown>];
          } catch {
            return [];
          }
        });
    } catch {
      return [];
    }
  }

  private registerPending(req: EgressRequest, now: number): PendingEgressApproval {
    this.prunePending(now);
    const toolKey = `${req.tool}.${req.action ?? ""}`;
    const existing = this.pending.find(
      (p) =>
        p.actorId === req.actorId &&
        p.tool === req.tool &&
        (p.action ?? "") === (req.action ?? "") &&
        (p.sessionId ?? "") === (req.sessionId ?? ""),
    );
    if (existing) {
      existing.expiresAt = now + PENDING_APPROVAL_TTL_MS;
      existing.risk = req.risk;
      existing.target = req.target;
      existing.args = req.args;
      existing.label = toolKey;
      this.pendingDirty = true;
      this.flushPending();
      return existing;
    }
    const entry: PendingEgressApproval = {
      approvalId: `apr_${randomUUID()}`,
      actorId: req.actorId,
      ...(req.sessionId ? { sessionId: req.sessionId } : {}),
      tool: req.tool,
      ...(req.action ? { action: req.action } : {}),
      risk: req.risk,
      ...(req.target ? { target: req.target } : {}),
      ...(req.args ? { args: req.args } : {}),
      label: toolKey,
      createdAt: now,
      expiresAt: now + PENDING_APPROVAL_TTL_MS,
    };
    this.pending.push(entry);
    this.trimPending(now);
    this.pendingDirty = true;
    this.flushPending();
    try {
      this.hooks.onPendingCreated?.(entry);
    } catch {
      /* 通知失败不影响确认流程 */
    }
    return entry;
  }

  private notifyClosed(approvalId: string, note: string): void {
    try {
      this.hooks.onPendingClosed?.(approvalId, note);
    } catch {
      /* 闭合通知失败不影响主流程 */
    }
  }

  private consumePendingForRequest(req: EgressRequest, now: number): PendingEgressApproval | undefined {
    this.prunePending(now);
    const index = this.pending.findIndex(
      (p) =>
        p.actorId === req.actorId &&
        p.tool === req.tool &&
        (p.action ?? "") === (req.action ?? "") &&
        (!p.sessionId || p.sessionId === req.sessionId),
    );
    if (index < 0) return undefined;
    const [matched] = this.pending.splice(index, 1);
    this.pendingDirty = true;
    this.flushPending();
    return matched;
  }

  private prunePending(now: number): void {
    const expired = this.pending.filter((p) => p.expiresAt <= now);
    if (expired.length === 0) return;
    this.pending = this.pending.filter((p) => p.expiresAt > now);
    this.pendingDirty = true;
    this.flushPending();
    for (const p of expired) this.notifyClosed(p.approvalId, "已过期，未执行");
  }

  private trimPending(now: number): void {
    this.prunePending(now);
    if (this.pending.length <= MAX_GRANTS) return;
    this.pending = this.pending.sort((a, b) => b.createdAt - a.createdAt).slice(0, MAX_GRANTS);
  }

  private flushPending(): void {
    if (!this.paths.pendingPath || !this.pendingDirty) return;
    writeJson(this.paths.pendingPath, { version: 1, pending: this.pending } satisfies PendingShape);
    this.pendingDirty = false;
  }

  private isDenied(req: EgressRequest): boolean {
    const name = `${req.tool}.${req.action ?? ""}`;
    return this.deny.some((p) => p === req.tool || p === name || (p.endsWith(".*") && req.tool.startsWith(p.slice(0, -1))));
  }

  private matchGrant(req: EgressRequest, now: number): CapabilityGrant | undefined {
    return this.grants.find((g) => {
      if (g.actorId !== req.actorId) return false;
      if (g.expiresAt !== undefined && g.expiresAt <= now) return false;
      if (g.usesLeft !== undefined && g.usesLeft <= 0) return false;
      if (!toolMatches(g.tool, req.tool)) return false;
      if (g.action !== "*" && g.action !== (req.action ?? "")) return false;
      if (g.sessionId && g.sessionId !== req.sessionId) return false;
      return true;
    });
  }

  private consume(grant: CapabilityGrant): void {
    if (grant.scope === "once") {
      this.grants = this.grants.filter((g) => g.grantId !== grant.grantId);
    } else if (grant.usesLeft !== undefined) {
      grant.usesLeft -= 1;
      if (grant.usesLeft <= 0) this.grants = this.grants.filter((g) => g.grantId !== grant.grantId);
    }
    this.dirty = true;
    this.flush();
  }

  private recordAudit(
    req: EgressRequest,
    action: string,
    reason: string,
    grantId: string | undefined,
    now: number,
  ): void {
    if (!this.paths.auditPath) return;
    try {
      mkdirSync(dirname(this.paths.auditPath), { recursive: true });
      this.rotateAuditIfNeeded();
      appendFileSync(
        this.paths.auditPath,
        `${JSON.stringify({ at: now, actorId: req.actorId, tool: req.tool, action: req.action, target: req.target, risk: req.risk, decision: action, reason, ...(grantId ? { grantId } : {}) })}\n`,
      );
    } catch {
      /* 审计写失败不影响决策 */
    }
  }

  /** 超过 5MB 只保留最近 1000 行（长期运行不无限增长）。 */
  private rotateAuditIfNeeded(): void {
    const path = this.paths.auditPath;
    if (!path) return;
    try {
      if (statSync(path).size <= MAX_AUDIT_BYTES) return;
      const keep = readFileSync(path, "utf8")
        .split("\n")
        .filter(Boolean)
        .slice(-1000);
      writeFileSync(path, `${keep.join("\n")}\n`, "utf8");
    } catch {
      /* 文件不存在/不可写：跳过轮转 */
    }
  }

  private trim(): void {
    if (this.grants.length <= MAX_GRANTS) return;
    const now = this.nowFn();
    this.grants = this.list(undefined, now).slice(0, MAX_GRANTS);
  }

  private flush(): void {
    if (!this.paths.grantsPath || !this.dirty) return;
    writeJson(this.paths.grantsPath, { version: 1, grants: this.grants });
    this.dirty = false;
  }
}

function toolMatches(pattern: string, tool: string): boolean {
  if (pattern === "*" || pattern === tool) return true;
  if (pattern.endsWith(".*")) return tool.startsWith(pattern.slice(0, -1));
  return false;
}

function isGrant(v: unknown): v is CapabilityGrant {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.grantId === "string" &&
    typeof o.actorId === "string" &&
    typeof o.tool === "string" &&
    typeof o.action === "string" &&
    typeof o.scope === "string"
  );
}

function isPendingApproval(v: unknown): v is PendingEgressApproval {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.approvalId === "string" &&
    typeof o.actorId === "string" &&
    typeof o.tool === "string" &&
    typeof o.risk === "string" &&
    typeof o.createdAt === "number" &&
    typeof o.expiresAt === "number"
  );
}
