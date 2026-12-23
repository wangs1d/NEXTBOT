/** 一次性、带过期、服务端签发的 resume / approval token（HMAC-SHA256）。 */
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export type ResumeClaims = { kind: "resume"; jobId: string; exp: number };
export type ApprovalClaims = { kind: "approval"; jobId: string; action: string; argsHash: string; exp: number };
export type TokenClaims = ResumeClaims | ApprovalClaims;

export type VerifyExpectation = {
  kind: "resume" | "approval";
  jobId?: string;
  action?: string;
  argsHash?: string;
};

export type VerifyResult =
  | { ok: true; claims: TokenClaims }
  | { ok: false; reason: "malformed" | "bad_signature" | "expired" | "mismatch" };

export const RESUME_TOKEN_TTL_MS = 30 * 60_000;
export const APPROVAL_TOKEN_TTL_MS = 10 * 60_000;

export class ApprovalService {
  private readonly secret: Buffer;
  private readonly now: () => number;

  constructor(opts: { secret?: string; now?: () => number } = {}) {
    this.secret = Buffer.from(opts.secret ?? process.env.AGENT_APPROVAL_SECRET ?? randomBytes(32).toString("hex"), "utf8");
    this.now = opts.now ?? Date.now;
  }

  issueResumeToken(jobId: string, ttlMs: number = RESUME_TOKEN_TTL_MS): string {
    return this.sign({ kind: "resume", jobId, exp: this.now() + ttlMs });
  }

  issueApprovalToken(input: { jobId: string; action: string; argsHash: string; ttlMs?: number }): string {
    return this.sign({
      kind: "approval",
      jobId: input.jobId,
      action: input.action,
      argsHash: input.argsHash,
      exp: this.now() + (input.ttlMs ?? APPROVAL_TOKEN_TTL_MS),
    });
  }

  verify(token: string, expect: VerifyExpectation): VerifyResult {
    const parts = typeof token === "string" ? token.split(".") : [];
    if (parts.length !== 3 || parts[0] !== "v1") return { ok: false, reason: "malformed" };
    const [, payload, sig] = parts as [string, string, string];
    const expectedSig = this.hmac(payload);
    const a = Buffer.from(sig, "hex");
    const b = Buffer.from(expectedSig, "hex");
    if (a.length !== b.length || !timingSafeEqual(a, b)) return { ok: false, reason: "bad_signature" };
    let claims: TokenClaims;
    try {
      claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as TokenClaims;
    } catch {
      return { ok: false, reason: "malformed" };
    }
    if (!claims || claims.kind !== expect.kind) return { ok: false, reason: "mismatch" };
    if (typeof claims.exp !== "number" || claims.exp < this.now()) return { ok: false, reason: "expired" };
    if (expect.jobId && claims.jobId !== expect.jobId) return { ok: false, reason: "mismatch" };
    if (claims.kind === "approval") {
      if (expect.action && claims.action !== expect.action) return { ok: false, reason: "mismatch" };
      if (expect.argsHash && claims.argsHash !== expect.argsHash) return { ok: false, reason: "mismatch" };
    }
    return { ok: true, claims };
  }

  private sign(claims: TokenClaims): string {
    const payload = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
    return `v1.${payload}.${this.hmac(payload)}`;
  }

  private hmac(payload: string): string {
    return createHmac("sha256", this.secret).update(payload).digest("hex");
  }
}