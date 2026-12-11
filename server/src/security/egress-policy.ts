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
};

export type EgressDecision = {
  action: "allow" | "deny" | "ask";
  reason: string;
  grantId?: string;
};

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
  private dirty = false;

  constructor(
    private readonly paths: { grantsPath?: string; auditPath?: string } = {},
    private readonly nowFn: () => number = Date.now,
  ) {
    this.mode = envMode();
    this.enforceWrites = envEnforceWrites();
    this.deny = denyList();
    if (paths.grantsPath) {
      const raw = readJson<Shape>(paths.grantsPath, { version: 1, grants: [] });
      this.grants = Array.isArray(raw.grants) ? raw.grants.filter(isGrant) : [];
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

    const action: EgressDecision["action"] = this.mode === "audit" ? "allow" : "ask";
    this.recordAudit(req, action, `sensitive_without_grant:${req.risk}`, undefined, now);
    return { action, reason: `sensitive_without_grant:${req.risk}` };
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
