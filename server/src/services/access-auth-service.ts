/**
 * 设备自绑定鉴权服务（AccessAuthService）—— /api/* 周界鉴权的「身份发放」层。
 *
 * 与 DevicePairingService 的关系：
 *  - DevicePairingService：解决「设备归属」（deviceId ↔ ownerUserId，业务层绑定关系）
 *  - AccessAuthService：解决「请求鉴权」（token ↔ userId，周界准入凭证）
 *
 * 绑定流程（用户驱动，opt-in：仅 ACCESS_AUTH_REQUIRED=1 时强制）：
 *  1. 已绑定设备（或 bootstrap 首台设备）带凭证调 POST /api/auth/pairing-code
 *     → 服务端生成 6 位绑定码（10 分钟有效，一次性）
 *  2. 新设备调 POST /api/auth/bind { code, deviceId, deviceLabel }
 *     → 校验绑定码 → 签发 64 hex 明文 token（仅落 sha256 哈希，绝不存明文）
 *  3. 后续请求带 Authorization: Bearer <token> 或 ?token=<token> 即可通过周界
 *
 * 设计要点：
 *  - token 明文只在 bind 响应里出现一次；持久化仅存 sha256(tokenHash)
 *  - 绑定码内存态（进程重启清空，重新生成即可），同码一次性使用
 *  - verifyToken 更新 lastSeenAt 做防抖落盘（60s 内只标脏一次）
 *  - bootstrap：token 库为空且鉴权开启时，允许免鉴权签发首台设备的绑定码，
 *    并在启动时向控制台打印一枚引导码（wire 在 create-app-services 装配层）
 */
import { getDataDir } from "../config/data-dir.js";
import { accessTokenRefreshGraceMs, accessTokenTtlMs } from "../config/env.js";
import { createHash, randomBytes } from "node:crypto";
import { join } from "path";

import { writeJsonAtomic } from "../storage/atomic-json.js";

/** 单条设备 token 的持久化记录（只有哈希，绝无明文）。 */
export interface AccessTokenRecord {
  tokenId: string;
  /** sha256(明文 token) 的 hex；明文只在签发响应中出现一次 */
  tokenHash: string;
  userId: string;
  deviceId: string;
  deviceLabel: string;
  createdAt: number;
  lastSeenAt: number;
  /**
   * 过期时刻（毫秒）。0 / 缺失 = 永不过期（旧文件兼容 + TTL 关闭时）。
   * 过期后 verifyToken 判无效，但仍在宽限期内可 refresh 换新。
   */
  expiresAt: number;
}

interface AccessTokenFileShape {
  version: 1;
  tokens: AccessTokenRecord[];
}

interface PendingBindingCode {
  userId: string;
  code: string;
  expiresAt: number;
  used: boolean;
}

/** 绑定码 TTL：10 分钟（与 DevicePairingService 配对码一致） */
const BINDING_CODE_TTL_MS = 10 * 60 * 1000;
/** 绑定码字母表（剔除易混淆字符 0/O/I/1/L，与 DevicePairingService 一致） */
const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
const CODE_LENGTH = 6;
/** 明文 token 长度：32 字节随机 → 64 hex 字符（规格要求 48+ hex） */
const TOKEN_BYTES = 32;
/** lastSeenAt 防抖落盘窗口 */
const LAST_SEEN_FLUSH_DEBOUNCE_MS = 60 * 1000;

/**
 * 轮换重叠窗口：旧 token 在换新后仍被认可的时间（毫秒）。
 *
 * 为什么必须有：一次续期同时牵涉 HTTP 请求头、请求体、WS 握手、WebView
 * URL、后台 isolate 等多份副本。旧 hash 一旦「立即」从索引里删掉，任何
 * 晚到几秒的副本都会拿到 401；客户端按 401 判凭据失效就直接回登录页。
 * 60s 重叠足够覆盖在途请求与重连，又不显著拉长泄漏窗口。
 */
export const DEFAULT_TOKEN_ROTATION_OVERLAP_MS = 60 * 1000;

/** 可用环境变量覆盖（测试/排障用；0 = 退回旧的「立即作废」语义）。 */
export function tokenRotationOverlapMs(): number {
  const raw = Number(
    process.env.ACCESS_TOKEN_ROTATION_OVERLAP_MS ?? DEFAULT_TOKEN_ROTATION_OVERLAP_MS,
  );
  return Number.isFinite(raw) && raw >= 0 ? raw : DEFAULT_TOKEN_ROTATION_OVERLAP_MS;
}

export class AccessAuthService {
  private readonly tokens = new Map<string, AccessTokenRecord>();
  /** tokenId 索引：tokenHash → tokenId（verify 查找用） */
  private readonly hashIndex = new Map<string, string>();
  /**
   * 轮换重叠索引：旧 tokenHash → { tokenId, expiresAt }。
   * 仅内存态，进程重启即失效（最坏结果是用户被要求重登一次，可接受）。
   */
  private readonly overlapHashes = new Map<string, { tokenId: string; expiresAt: number }>();
  private readonly pendingCodes = new Map<string, PendingBindingCode>();
  private lastSeenDirty = false;
  private lastSeenFlushTimer: NodeJS.Timeout | null = null;

  /**
   * 设备凭据被吊销时的回调（换号登录 / 重复登录 / 主动登出）。
   *
   * 吊销只删凭据表记录，**不会**自动影响已经建立的 WS：那条连接仍以旧
   * actorId 注册着，会继续读写上一个账号的数据直到心跳超时。装配层把这个
   * 回调接到 `WsConnectionRegistry.closeByDevice`，按设备精确踢掉旧连接。
   */
  onDeviceRevoked?: (deviceId: string, userId: string) => void;

  private get persistPath(): string {
    return process.env.ACCESS_TOKENS_FILE ?? join(getDataDir(), "access-tokens.json");
  }

  /** 启动时从 data/access-tokens.json 恢复（文件缺失 = 尚无绑定设备，进入 bootstrap）。 */
  async load(): Promise<void> {
    const path = this.persistPath;
    if (!path) return;
    try {
      const { readFile } = await import("node:fs/promises");
      const raw = await readFile(path, "utf8");
      const data = JSON.parse(raw) as AccessTokenFileShape;
      this.tokens.clear();
      this.hashIndex.clear();
      this.overlapHashes.clear();
      for (const rec of data.tokens ?? []) {
        if (!rec.tokenId || !rec.tokenHash || !rec.userId) continue;
        this.tokens.set(rec.tokenId, rec);
        this.hashIndex.set(rec.tokenHash, rec.tokenId);
      }
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      if (err.code === "ENOENT") return;
      throw e;
    }
  }

  /** 是否已有任何绑定设备（false = bootstrap 模式：允许免鉴权签发首个绑定码）。 */
  hasAnyTokens(): boolean {
    return this.tokens.size > 0;
  }

  /** 彻底忘掉一条凭据：主索引 + 轮换重叠索引一起清，避免吊销后旧 hash 还能用。 */
  private forgetToken(tokenId: string, tokenHash: string): void {
    this.hashIndex.delete(tokenHash);
    this.tokens.delete(tokenId);
    for (const [hash, entry] of this.overlapHashes) {
      if (entry.tokenId === tokenId) this.overlapHashes.delete(hash);
    }
  }

  // ------------------------------------------------------------------ //
  // 绑定码（内存态，一次性）
  // ------------------------------------------------------------------ //

  /**
   * 为指定用户签发绑定码（TTL 10 分钟，一次性；同一用户同时只保留一个有效码）。
   * 鉴权把关在 HTTP 路由层（bootstrap 免鉴权 / 已绑定须 Bearer token），服务层不重复校验。
   */
  issueBindingCode(userId: string): string {
    if (!userId?.trim()) throw new Error("userId 不能为空");
    this.cleanupExpiredCodes();
    // 同一用户同时只能有一个有效码（避免混乱）；先清理旧的
    for (const [code, pending] of this.pendingCodes) {
      if (pending.userId === userId) this.pendingCodes.delete(code);
    }
    const code = generateBindingCode();
    this.pendingCodes.set(code, {
      userId: userId.trim(),
      code,
      expiresAt: Date.now() + BINDING_CODE_TTL_MS,
      used: false,
    });
    return code;
  }

  /**
   * 消费绑定码：校验（存在 / 未过期 / 未使用）→ 签发设备 token。
   * 成功后码立即作废（一次性）。失败抛错（消息面向用户展示）。
   */
  async consumeBindingCode(
    code: string,
    deviceId: string,
    deviceLabel?: string,
  ): Promise<{ token: string; userId: string; record: AccessTokenRecord }> {
    const normalized = code.trim().toUpperCase();
    if (!deviceId?.trim()) throw new Error("deviceId 不能为空");
    this.cleanupExpiredCodes();
    const pending = this.pendingCodes.get(normalized);
    if (!pending || pending.used) {
      throw new Error("绑定码不存在或已使用");
    }
    if (pending.expiresAt <= Date.now()) {
      this.pendingCodes.delete(normalized);
      throw new Error("绑定码已过期（10 分钟有效），请重新生成");
    }
    pending.used = true;
    this.pendingCodes.delete(normalized);
    const token = generateToken();
    const ttlMs = accessTokenTtlMs();
    const record: AccessTokenRecord = {
      tokenId: `at_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`,
      tokenHash: sha256Hex(token),
      userId: pending.userId,
      deviceId: deviceId.trim(),
      deviceLabel: (deviceLabel ?? "").trim() || deviceId.trim(),
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
      expiresAt: ttlMs > 0 ? Date.now() + ttlMs : 0,
    };
    this.tokens.set(record.tokenId, record);
    this.hashIndex.set(record.tokenHash, record.tokenId);
    await this.persist();
    return { token, userId: record.userId, record };
  }

  /**
   * 为已认证账号直接签发设备 token —— 账号登录/注册成功后调用。
   *
   * 与 [consumeBindingCode] 的区别：不需要 6 位绑定码。邮箱验证码本身
   * 已经证明「这个邮箱是我的」，再叠一层配对码只是历史包袱（配对码是给
   * 「另一台设备接管已有账号」用的，不是登录的必经环节）。
   *
   * 主流做法是认证即发证：登录成功拿到 token，连接与 HTTP 全部以 token
   * 归属为身份权威，客户端不再自报 userId（见 connection.ts 身份钉死）。
   *
   * 同一 deviceId 重复登录：撤销该设备的旧 token 再签发新的，避免每次
   * 登录都往 access-tokens.json 里堆记录（一台手机一天几十条）。
   */
  async issueDeviceToken(
    userId: string,
    deviceId: string,
    deviceLabel?: string,
  ): Promise<{
    token: string;
    tokenId: string;
    userId: string;
    deviceId: string;
    expiresAt: number;
  }> {
    const actor = userId?.trim();
    const device = deviceId?.trim();
    if (!actor) throw new Error("userId 不能为空");
    if (!device) throw new Error("deviceId 不能为空");
    // 撤销同设备旧 token：一台设备只保留最新一枚有效凭据。
    // 不按 userId 过滤——同设备换账号登录时，上一个账号的凭据也必须失效，
    // 否则旧 token 仍能通过校验、把连接绑到已经登出的账号上。
    const revokedUsers: string[] = [];
    for (const [tokenId, rec] of this.tokens) {
      if (rec.deviceId !== device) continue;
      this.forgetToken(tokenId, rec.tokenHash);
      revokedUsers.push(rec.userId);
    }
    const token = generateToken();
    const ttlMs = accessTokenTtlMs();
    const record: AccessTokenRecord = {
      tokenId: `at_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`,
      tokenHash: sha256Hex(token),
      userId: actor,
      deviceId: device,
      deviceLabel: (deviceLabel ?? "").trim() || device,
      createdAt: Date.now(),
      lastSeenAt: Date.now(),
      expiresAt: ttlMs > 0 ? Date.now() + ttlMs : 0,
    };
    this.tokens.set(record.tokenId, record);
    this.hashIndex.set(record.tokenHash, record.tokenId);
    await this.persist();
    // 旧凭据已废，但**只有换号**才需要踢连接。同一账号同一设备重新登录时，
    // 在线连接绑定的 actor 没变，踢掉它只会造成「刚登录就被断线 → 重连 →
    // 再发证 → 再踢」的抖动，实测是登录后几分钟内掉线回登录页的一环。
    const revokedOtherUsers = revokedUsers.filter((u) => u !== actor);
    if (revokedOtherUsers.length > 0) {
      try {
        this.onDeviceRevoked?.(device, revokedOtherUsers[revokedOtherUsers.length - 1] ?? actor);
      } catch {
        /* 踢连接失败不影响发证 */
      }
    }
    return {
      token,
      tokenId: record.tokenId,
      userId: actor,
      deviceId: device,
      expiresAt: record.expiresAt,
    };
  }

  // ------------------------------------------------------------------ //
  // 校验 / 管理
  // ------------------------------------------------------------------ //

  /**
   * 校验明文 token：命中且未过期 → { userId, tokenId } 并（防抖）刷新 lastSeenAt；
   * 未命中或已过期 → null。
   */
  verifyToken(token: string): { userId: string; tokenId: string; expiresAt: number } | null {
    // 注意：**不删除**过期记录。宽限期内的 refresh 还要靠这条记录认出
    // 「是哪台设备」，删了就变成「过期即必须重登」。真正的清理在启动时
    // cleanupExpiredTokens() 里做（只清超过宽限期的）。
    const state = this.inspectToken(token, { allowExpired: true });
    if (state.status !== "ok") return null;
    return { userId: state.userId, tokenId: state.tokenId, expiresAt: state.expiresAt };
  }

  /**
   * 清理「过期已超过宽限期」的记录（启动时调用）。
   *
   * 只清这批：留在宽限期内的要能续期，清早了用户就得重登。返回清理条数，
   * 供启动日志确认 token 库规模。
   */
  cleanupExpiredTokens(): number {
    const graceMs = accessTokenRefreshGraceMs();
    const now = Date.now();
    let removed = 0;
    for (const [tokenId, rec] of this.tokens) {
      const expiresAt = rec.expiresAt ?? 0;
      if (expiresAt <= 0) continue;
      if (now - expiresAt <= graceMs) continue;
      this.hashIndex.delete(rec.tokenHash);
      this.tokens.delete(tokenId);
      removed += 1;
    }
    const nowForOverlap = Date.now();
    for (const [hash, entry] of this.overlapHashes) {
      if (entry.expiresAt <= nowForOverlap) this.overlapHashes.delete(hash);
    }
    if (removed > 0) void this.persist();
    return removed;
  }

  /**
   * 详细校验结果：区分「不存在」与「已过期」。
   *
   * 分开的意义是错误文案与动作不同——不存在 = 换机登陆/被吊销，只能重新登录；
   * 已过期 = 还能静默续期，客户端应该先 refresh 而不是把用户踢回登录页。
   */
  inspectToken(
    token: string,
    opts: { allowExpired?: boolean } = {},
  ): {
    status: "ok" | "expired" | "not_found";
    userId: string;
    tokenId: string;
    tokenHash: string;
    expiresAt: number;
    deviceId: string;
    deviceLabel: string;
  } {
    const empty = {
      userId: "",
      tokenId: "",
      tokenHash: "",
      expiresAt: 0,
      deviceId: "",
      deviceLabel: "",
    };
    const hash = sha256Hex(token);
    let tokenId = this.hashIndex.get(hash);
    if (!tokenId) {
      // 轮换重叠窗口内仍认旧 token：在途的 HTTP/WS/WebView 副本不会因为
      // 「刚被续期换新」而瞬间变成 401（登录后被踢回登录页的根因之一）。
      const overlap = this.overlapHashes.get(hash);
      if (!overlap || overlap.expiresAt <= Date.now()) {
        if (overlap) this.overlapHashes.delete(hash);
        return { status: "not_found", ...empty };
      }
      tokenId = overlap.tokenId;
    }
    const rec = this.tokens.get(tokenId);
    if (!rec) return { status: "not_found", ...empty };
    const expiresAt = rec.expiresAt ?? 0;
    const base = {
      userId: rec.userId,
      tokenId: rec.tokenId,
      tokenHash: hash,
      expiresAt,
      deviceId: rec.deviceId,
      deviceLabel: rec.deviceLabel,
    };
    if (expiresAt > 0 && Date.now() >= expiresAt) {
      return { status: "expired", ...base };
    }
    rec.lastSeenAt = Date.now();
    this.scheduleLastSeenFlush();
    return { status: "ok", ...base };
  }

  /**
   * 用旧 token 换新 token（滑动续期）。
   *
   * 允许两种输入：仍在有效期内的 token（客户端主动提前续），或过期未超过
   * 宽限期的 token（用户久未打开 App）。超过宽限期才算真的失效，必须重登。
   *
   * 原地轮换而非重新发证（2026-11-30 修复）：
   *  - 只替换这条记录的哈希与过期时刻，tokenId/deviceId/userId 全部保留；
   *  - 旧 token 立即从 hashIndex 移除（不留可用副本，与 issueDeviceToken 同口径）；
   *  - **绝不调用 issueDeviceToken**：那条路会吊销同设备全部旧 token 并触发
   *    onDeviceRevoked 踢掉该设备所有 WS 连接。续期是无感换新，此刻正活着的
   *    连接是用旧 token 建的，一踢就会「credential_revoked → 重连 → 再续期 →
   *    再踢」死循环，最终 401 被客户端判为登录失效而退回登录页。
   *  真正需要踢连接的场景只有两个：换号登录（issueDeviceToken）与主动吊销
   *  （revokeToken）。
   */
  async refreshToken(token: string): Promise<{
    token: string;
    tokenId: string;
    userId: string;
    deviceId: string;
    expiresAt: number;
  } | { error: "NOT_FOUND" | "EXPIRED" }> {
    const state = this.inspectToken(token, { allowExpired: true });
    if (state.status === "not_found") return { error: "NOT_FOUND" };
    if (state.status === "expired") {
      const graceMs = accessTokenRefreshGraceMs();
      // state.expiresAt 已过期：now - expiresAt 超过宽限期就不再认这台设备。
      if (Date.now() - state.expiresAt > graceMs) return { error: "EXPIRED" };
    }
    const record = this.tokens.get(state.tokenId);
    if (!record) return { error: "NOT_FOUND" };
    const fresh = generateToken();
    const freshHash = sha256Hex(fresh);
    // 旧 token（以及本次用来续期的重叠 token）不立即作废，留一段重叠窗口。
    // 并发的 HTTP 重试 / WS 重连 / WebView 副本仍持旧值，立即删索引会让它们
    // 拿到 401，客户端据此清凭据回登录页——这是「登录后没多久又退出」的根因。
    for (const oldHash of new Set([record.tokenHash, state.tokenHash])) {
      if (oldHash === freshHash) continue;
      this.overlapHashes.set(oldHash, {
        tokenId: record.tokenId,
        expiresAt: Date.now() + tokenRotationOverlapMs(),
      });
      this.hashIndex.delete(oldHash);
    }
    this.hashIndex.set(freshHash, record.tokenId);
    record.tokenHash = freshHash;
    record.lastSeenAt = Date.now();
    const ttlMs = accessTokenTtlMs();
    record.expiresAt = ttlMs > 0 ? Date.now() + ttlMs : 0;
    await this.persist();
    return {
      token: fresh,
      tokenId: record.tokenId,
      userId: record.userId,
      deviceId: record.deviceId,
      expiresAt: record.expiresAt,
    };
  }

  /** 从 Authorization: Bearer 头或 ?token= 提取明文 token（供 hook / WS 复用）。 */
  static extractToken(source: { authorization?: string | undefined; queryToken?: string | undefined }): string | null {
    const auth = source.authorization?.trim() ?? "";
    if (auth.toLowerCase().startsWith("bearer ")) {
      const t = auth.slice(7).trim();
      if (t) return t;
    }
    const q = source.queryToken?.trim() ?? "";
    return q || null;
  }

  /** 吊销 token（只能吊自己的：调用方先校验归属）。返回是否成功。 */
  async revokeToken(tokenId: string, userId?: string): Promise<boolean> {
    const rec = this.tokens.get(tokenId);
    if (!rec) return false;
    if (userId !== undefined && rec.userId !== userId) return false;
    this.forgetToken(tokenId, rec.tokenHash);
    await this.persist();
    try {
      this.onDeviceRevoked?.(rec.deviceId, rec.userId);
    } catch {
      /* 踢连接失败不影响吊销结果 */
    }
    return true;
  }

  /** 列出某用户的全部设备 token（不含哈希等敏感字段）。 */
  listTokens(userId: string): Array<
    Pick<
      AccessTokenRecord,
      "tokenId" | "userId" | "deviceId" | "deviceLabel" | "createdAt" | "lastSeenAt" | "expiresAt"
    >
  > {
    return [...this.tokens.values()]
      .filter((t) => t.userId === userId)
      .map(({ tokenId, userId: u, deviceId, deviceLabel, createdAt, lastSeenAt, expiresAt }) => ({
        tokenId,
        userId: u,
        deviceId,
        deviceLabel,
        createdAt,
        lastSeenAt,
        expiresAt: expiresAt ?? 0,
      }));
  }

  // ------------------------------------------------------------------ //
  // 持久化（writeJsonAtomic：崩溃安全；lastSeenAt 防抖）
  // ------------------------------------------------------------------ //

  async persist(): Promise<void> {
    const path = this.persistPath;
    if (!path) return;
    await writeJsonAtomic(path, {
      version: 1,
      tokens: [...this.tokens.values()],
    } satisfies AccessTokenFileShape);
    this.lastSeenDirty = false;
  }

  private scheduleLastSeenFlush(): void {
    this.lastSeenDirty = true;
    if (this.lastSeenFlushTimer) return;
    this.lastSeenFlushTimer = setTimeout(() => {
      this.lastSeenFlushTimer = null;
      if (!this.lastSeenDirty) return;
      this.persist().catch((err) => {
        console.warn("[access-auth] lastSeenAt 落盘失败（忽略）:", err);
      });
    }, LAST_SEEN_FLUSH_DEBOUNCE_MS);
    this.lastSeenFlushTimer.unref?.();
  }

  private cleanupExpiredCodes(): void {
    const now = Date.now();
    for (const [code, pending] of this.pendingCodes) {
      if (pending.expiresAt <= now || pending.used) this.pendingCodes.delete(code);
    }
  }
}

function sha256Hex(input: string): string {
  return createHash("sha256").update(input, "utf8").digest("hex");
}

function generateToken(): string {
  return randomBytes(TOKEN_BYTES).toString("hex");
}

function generateBindingCode(): string {
  const bytes = randomBytes(CODE_LENGTH);
  let out = "";
  for (let i = 0; i < CODE_LENGTH; i++) {
    out += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
  }
  return out;
}
