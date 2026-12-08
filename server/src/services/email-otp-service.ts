import { randomInt } from "crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { getDataDir } from "../config/data-dir.js";
import { writeJsonAtomic } from "../storage/atomic-json.js";

/**
 * 邮箱所有权验证码（OTP）：注册/登录前向用户自报的邮箱发验证码，
 * 证明「这个邮箱真的属于你」——堵住「随便编一个邮箱字符串即可注册登录」的洞。
 *
 * 与 {@link EmailRegistrationService}（系统分配占位邮箱的注册流）不同：
 * 这里的邮箱是用户自己填的外部真实邮箱，验证码通过 {@link EmailSmsService}
 * 的 SMTP 通道发出（OUTBOUND_SMTP_* 凭据齐备才启用）。
 *
 * 存储：签发/校验状态原子落盘到 data/email-otp.json（可用 `EMAIL_OTP_FILE`
 * 覆盖路径），启动时由装配层 `load()` 恢复。此前是纯内存态，服务重启（发版、
 * systemctl restart）会把用户已经收到的验证码一起抹掉——真机 login 随即
 * 被判 OTP_INVALID，看起来像「验证码刚发就过期」（2026-12-08 线上实证：
 * 01:37:55 发码，01:37:58 重启，01:40 登录报验证码失效）。
 *
 * 落盘的是 6 位一次性码与限频时间戳，TTL 10 分钟；data 目录本身是服务端
 * 私有目录，不对外暴露。限频状态同样持久化，否则重启等于给爆破/轰炸清零：
 * - 拿我们的 SMTP 通道当垃圾邮件跳板（对任意邮箱狂发）；
 * - 对同一邮箱验证码爆破（尝试次数封顶）。
 */

export type EmailOtpRecord = {
  code: string;
  /** 过期时间（epoch ms） */
  expiresAt: number;
  /** 已尝试验证次数（含失败；封顶后作废） */
  attempts: number;
  /** 本记录内的发码时间戳（滚动 1 小时限频用） */
  sentAt: number[];
};

/** 重发冷却：同一邮箱两次发码最小间隔 */
const RESEND_COOLDOWN_MS = 60_000;
/** 同一邮箱滚动 1 小时最多发码次数 */
const MAX_SENDS_PER_EMAIL_PER_HOUR = 5;
/** 同一 IP 滚动 1 小时最多触发发码次数（防扫任意邮箱轰炸） */
const MAX_SENDS_PER_IP_PER_HOUR = 20;
/** 验证码有效期 */
const CODE_TTL_MS = 10 * 60_000;
/** 单个验证码最多尝试次数（超过作废，须重新发码） */
const MAX_VERIFY_ATTEMPTS = 5;

export type OtpIssueResult =
  | { ok: true; /** 重发冷却秒数（前端倒计时用） */ resendAfterSeconds: number; ttlMinutes: number }
  | { ok: false; error: string; retryAfterSeconds?: number };

interface EmailOtpFileShape {
  version: 1;
  byEmail: Record<string, EmailOtpRecord>;
  ipSends: Record<string, number[]>;
}

export class EmailOtpService {
  private readonly byEmail = new Map<string, EmailOtpRecord>();
  private readonly ipSends = new Map<string, number[]>();
  /** 串行化落盘：并发写同一文件会互相覆盖，队列保证「最后一次快照」胜出。 */
  private persistChain: Promise<void> = Promise.resolve();

  private get persistPath(): string {
    const override = process.env.EMAIL_OTP_FILE?.trim();
    return override && override.length > 0 ? override : join(getDataDir(), "email-otp.json");
  }

  /**
   * 启动时恢复签发状态（装配层在 new 之后调用一次）。
   * 文件缺失 = 全新部署；解析失败只告警并继续空载，不阻断启动。
   */
  async load(): Promise<void> {
    try {
      const raw = await readFile(this.persistPath, "utf8");
      const data = JSON.parse(raw) as EmailOtpFileShape;
      for (const [email, rec] of Object.entries(data.byEmail ?? {})) {
        if (!rec || typeof rec.code !== "string" || typeof rec.expiresAt !== "number") continue;
        this.byEmail.set(EmailOtpService.normalize(email), {
          code: rec.code,
          expiresAt: rec.expiresAt,
          attempts: Number.isFinite(rec.attempts) ? rec.attempts : 0,
          sentAt: Array.isArray(rec.sentAt) ? rec.sentAt.filter((t) => typeof t === "number") : [],
        });
      }
      for (const [ip, stamps] of Object.entries(data.ipSends ?? {})) {
        if (Array.isArray(stamps)) this.ipSends.set(ip, stamps.filter((t) => typeof t === "number"));
      }
      // 启动即清理过期码/过期限频窗口（顺带把清理结果写回）。
      this.prune();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "ENOENT") return;
      console.warn("[email-otp] 恢复验证码状态失败（按空载继续）:", e);
    }
  }

  /** 把当前状态排进落盘队列；失败只告警——发码/校验不能因磁盘问题被阻断。 */
  private persist(): void {
    const snapshot: EmailOtpFileShape = {
      version: 1,
      byEmail: Object.fromEntries(this.byEmail),
      ipSends: Object.fromEntries(this.ipSends),
    };
    // 路径与快照都在入队时固定：队列里的回调晚些执行时，环境已可能变化
    // （测试切 EMAIL_OTP_FILE），现场取值会写到错误的文件。
    const path = this.persistPath;
    this.persistChain = this.persistChain
      .then(() => writeJsonAtomic(path, snapshot))
      .catch((e) => {
        console.warn("[email-otp] 落盘验证码状态失败:", e);
      });
  }

  /** 邮箱归一：与账号主键同一套小写规则。 */
  static normalize(email: string): string {
    return email.trim().toLowerCase();
  }

  private prune(): void {
    const now = Date.now();
    let changed = false;
    for (const [k, rec] of this.byEmail) {
      if (now > rec.expiresAt) {
        this.byEmail.delete(k);
        changed = true;
      }
    }
    for (const [k, stamps] of this.ipSends) {
      const alive = stamps.filter((t) => now - t < 3_600_000);
      if (alive.length === 0) {
        this.ipSends.delete(k);
        changed = true;
      } else if (alive.length !== stamps.length) {
        this.ipSends.set(k, alive);
        changed = true;
      }
    }
    if (changed) this.persist();
  }

  /**
   * 签发验证码并交付（deliver 由调用方注入：路由层负责真正发邮件，
   * 便于测试注入假通道）。限频不通过时返回 ok:false。
   *
   * `background: true` 时本方法在校验/记冷却后立即返回，投递在后台进行。
   * 投递失败会回滚本次冷却（用户可立刻重发），并通过 `onDeliverError`
   * 交给调用方记日志——HTTP 请求不再被外部 SMTP 的抖动拖住。
   */
  async issue(
    rawEmail: string,
    opts: {
      ip?: string;
      deliver: (email: string, code: string) => Promise<void>;
      /** true = 不等待投递结果（路由发码用）；false/缺省 = 等待（单测与既有调用） */
      background?: boolean;
      /** 后台投递失败回调（记录底层错误；不影响已返回的响应） */
      onDeliverError?: (e: unknown) => void;
    },
  ): Promise<OtpIssueResult> {
    this.prune();
    const email = EmailOtpService.normalize(rawEmail);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return { ok: false, error: "请输入有效的邮箱地址" };
    }
    const now = Date.now();

    const rec = this.byEmail.get(email);
    if (rec && rec.sentAt.length > 0) {
      const sinceLast = now - rec.sentAt[rec.sentAt.length - 1];
      if (sinceLast < RESEND_COOLDOWN_MS) {
        return {
          ok: false,
          error: "验证码发送过于频繁，请稍后再试",
          retryAfterSeconds: Math.ceil((RESEND_COOLDOWN_MS - sinceLast) / 1000),
        };
      }
      const hourAgo = now - 3_600_000;
      if (rec.sentAt.filter((t) => t >= hourAgo).length >= MAX_SENDS_PER_EMAIL_PER_HOUR) {
        return { ok: false, error: "该邮箱发码次数已达上限，请 1 小时后再试" };
      }
    }

    if (opts.ip) {
      const stamps = this.ipSends.get(opts.ip) ?? [];
      const hourAgo = now - 3_600_000;
      if (stamps.filter((t) => t >= hourAgo).length >= MAX_SENDS_PER_IP_PER_HOUR) {
        return { ok: false, error: "操作过于频繁，请 1 小时后再试" };
      }
    }

    const code = randomInt(0, 1_000_000).toString().padStart(6, "0");
    // 重新发码沿用记录累加 sentAt（滚动限频），过期记录已被 prune 重建
    const next: EmailOtpRecord = rec ?? { code: "", expiresAt: 0, attempts: 0, sentAt: [] };
    next.code = code;
    next.expiresAt = now + CODE_TTL_MS;
    next.attempts = 0;
    next.sentAt = [...next.sentAt.filter((t) => t >= now - 3_600_000), now];
    this.byEmail.set(email, next);

    if (opts.ip) {
      this.ipSends.set(opts.ip, [...(this.ipSends.get(opts.ip) ?? []), now]);
    }
    // 先把码落盘再投递：进程在发信后、响应前重启时，用户收到的码仍然有效。
    this.persist();

    // 投递失败时回滚本次冷却：否则用户看到「发送失败」后重试会被 429 拦住，
    // 或后台投递失败但客户端已收到 200、60 秒内无法重发。
    const rollbackCooldown = (): void => {
      const current = this.byEmail.get(email);
      if (current && current.code === code) {
        current.sentAt = current.sentAt.filter((t) => t !== now);
        if (current.sentAt.length === 0) this.byEmail.delete(email);
      }
      if (opts.ip) {
        const stamps = this.ipSends.get(opts.ip);
        if (stamps) {
          const remain = stamps.filter((t) => t !== now);
          if (remain.length === 0) this.ipSends.delete(opts.ip);
          else this.ipSends.set(opts.ip, remain);
        }
      }
      this.persist();
    };
    const delivery = Promise.resolve().then(() => opts.deliver(email, code));
    if (opts.background) {
      void delivery.catch((e) => {
        rollbackCooldown();
        opts.onDeliverError?.(e);
      });
    } else {
      try {
        await delivery;
      } catch (e) {
        rollbackCooldown();
        throw e;
      }
    }

    return {
      ok: true,
      resendAfterSeconds: Math.ceil(RESEND_COOLDOWN_MS / 1000),
      ttlMinutes: Math.ceil(CODE_TTL_MS / 60_000),
    };
  }

  /**
   * 校验验证码。`consume` 为 true 时验证通过即作废（一次性）；
   * 为 false 用于「先探后用」——通过后由调用方在闸门全过时再 consume。
   * 尝试次数封顶：连错 5 次作废该码，须重新发码。
   */
  verify(rawEmail: string, code: string, opts: { consume?: boolean } = {}): boolean {
    this.prune();
    const email = EmailOtpService.normalize(rawEmail);
    const rec = this.byEmail.get(email);
    if (!rec) return false;
    let ok = false;
    if (Date.now() > rec.expiresAt) {
      this.byEmail.delete(email);
    } else if (rec.attempts >= MAX_VERIFY_ATTEMPTS) {
      this.byEmail.delete(email);
    } else {
      rec.attempts += 1;
      ok = rec.code === code.trim();
      if (!ok) {
        if (rec.attempts >= MAX_VERIFY_ATTEMPTS) this.byEmail.delete(email);
      } else if (opts.consume) {
        this.byEmail.delete(email);
      }
    }
    // 尝试次数/作废都要落盘：重启后不能把「已用掉或已封顶」的码复活。
    this.persist();
    return ok;
  }

  /** 验证通过后作废（一次性语义；配合 verify({consume:false}) 使用）。 */
  consume(rawEmail: string): void {
    this.byEmail.delete(EmailOtpService.normalize(rawEmail));
    this.persist();
  }

  /** 测试钩子：直读当前码（仅供单测/探针，生产路由不暴露）。 */
  peekCodeForTest(rawEmail: string): string | undefined {
    return this.byEmail.get(EmailOtpService.normalize(rawEmail))?.code;
  }
}
