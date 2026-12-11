// 凭证保险箱（2026-12-11，对标 Muse「Muse 看不到密码，凭证在宿主侧注入」）。
//
// 目标：Agent 运行时（模型上下文 / 工具入参）只持有**引用**，真实密钥由宿主侧
// 在执行边界注入。模型即使被提示注入，也拿不到可外带的明文。
//
// 存储：AES-256-GCM 加密落盘 data/security/credentials.json；
//   · 主密钥优先取 AGENT_CREDENTIAL_KEY 环境变量（sha256 派生 32B）；
//   · 未配置时生成 data/security/credential.key（0600），重启续用；
//   · 文件丢失 = 所有凭证不可解，必须重新录入（fail-closed，不静默降级明文）。
//
// 引用语法：`$cred:<connector>:<name>`（字符串值精确匹配）。
// 工具入参在通过出口策略后由 ToolRegistry 调 {@link CredentialBroker.resolveRefs}
// 做一次 just-in-time 替换；HTTP 面只暴露元数据，永远不返回明文。

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { readJson, writeJson } from "../kernel/json-store.js";

type StoredCredential = {
  id: string;
  actorId: string;
  connector: string;
  name: string;
  iv: string;
  tag: string;
  ciphertext: string;
  createdAt: number;
  updatedAt: number;
};

type Shape = { version: 1; items: StoredCredential[] };

export type CredentialMetadata = {
  id: string;
  connector: string;
  name: string;
  createdAt: number;
  updatedAt: number;
};

const ALGO = "aes-256-gcm";
/** 引用：整串精确匹配 `$cred:connector:name`（connector/name 不含冒号） */
const CREDENTIAL_REF_RE = /^\$cred:([^:]+):([^:]+)$/;

export class CredentialBroker {
  private readonly file: string;
  private readonly key: Buffer;
  private items: StoredCredential[];
  private readonly nowFn: () => number;

  constructor(opts: { dataDir: string; nowFn?: () => number }) {
    this.file = join(opts.dataDir, "credentials.json");
    this.nowFn = opts.nowFn ?? Date.now;
    this.key = loadKey(opts.dataDir);
    const raw = readJson<Shape>(this.file, { version: 1, items: [] });
    this.items = Array.isArray(raw.items) ? raw.items.filter(isStored) : [];
  }

  put(actorId: string, connector: string, name: string, value: string): CredentialMetadata {
    const cleanConnector = normalizePart(connector);
    const cleanName = normalizePart(name);
    const secret = String(value ?? "");
    if (!cleanConnector || !cleanName || !secret) throw new Error("connector/name/value required");
    const iv = randomBytes(12);
    const cipher = createCipheriv(ALGO, this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(secret, "utf8"), cipher.final()]);
    const tag = cipher.getAuthTag();
    const now = this.nowFn();
    const existing = this.items.find(
      (c) => c.actorId === actorId && c.connector === cleanConnector && c.name === cleanName,
    );
    if (existing) {
      existing.iv = iv.toString("base64");
      existing.tag = tag.toString("base64");
      existing.ciphertext = ciphertext.toString("base64");
      existing.updatedAt = now;
      this.flush();
      return toMeta(existing);
    }
    const item: StoredCredential = {
      id: `cred_${randomBytes(8).toString("hex")}`,
      actorId,
      connector: cleanConnector,
      name: cleanName,
      iv: iv.toString("base64"),
      tag: tag.toString("base64"),
      ciphertext: ciphertext.toString("base64"),
      createdAt: now,
      updatedAt: now,
    };
    this.items.push(item);
    this.flush();
    return toMeta(item);
  }

  list(actorId: string): CredentialMetadata[] {
    return this.items
      .filter((c) => c.actorId === actorId)
      .map(toMeta)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  delete(actorId: string, connector: string, name: string): boolean {
    const before = this.items.length;
    this.items = this.items.filter(
      (c) => !(c.actorId === actorId && c.connector === connector && c.name === name),
    );
    if (this.items.length === before) return false;
    this.flush();
    return true;
  }

  /** 宿主侧读取明文。**禁止**暴露到 HTTP / 模型上下文。 */
  reveal(actorId: string, connector: string, name: string): string | null {
    const item = this.find(actorId, connector, name);
    if (!item) return null;
    try {
      const decipher = createDecipheriv(ALGO, this.key, Buffer.from(item.iv, "base64"));
      decipher.setAuthTag(Buffer.from(item.tag, "base64"));
      return Buffer.concat([
        decipher.update(Buffer.from(item.ciphertext, "base64")),
        decipher.final(),
      ]).toString("utf8");
    } catch {
      // 主密钥变化/文件损坏：视为不存在，绝不返回明文或静默降级
      return null;
    }
  }

  /**
   * 把工具入参里的 `$cred:connector:name` 引用替换成明文（深拷贝，不改原对象）。
   * 只在出口策略放行之后调用；拿不到凭证时保留引用，让工具如实失败。
   */
  resolveRefs<T>(input: T, actorId: string): T {
    return resolveValue(input, (ref) => {
      const m = CREDENTIAL_REF_RE.exec(ref);
      if (!m) return undefined;
      return this.reveal(actorId, m[1]!, m[2]!) ?? undefined;
    }) as T;
  }

  private find(actorId: string, connector: string, name: string): StoredCredential | undefined {
    return this.items.find(
      (c) => c.actorId === actorId && c.connector === connector && c.name === name,
    );
  }

  private flush(): void {
    writeJson(this.file, { version: 1, items: this.items } satisfies Shape);
  }
}

function normalizePart(v: string): string {
  return String(v ?? "").trim().slice(0, 80);
}

function toMeta(c: StoredCredential): CredentialMetadata {
  return {
    id: c.id,
    connector: c.connector,
    name: c.name,
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
  };
}

function isStored(v: unknown): v is StoredCredential {
  if (!v || typeof v !== "object") return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.id === "string" &&
    typeof o.actorId === "string" &&
    typeof o.connector === "string" &&
    typeof o.name === "string" &&
    typeof o.iv === "string" &&
    typeof o.tag === "string" &&
    typeof o.ciphertext === "string"
  );
}

function resolveValue(value: unknown, resolve: (ref: string) => string | undefined): unknown {
  if (typeof value === "string") {
    const hit = resolve(value);
    return hit === undefined ? value : hit;
  }
  if (Array.isArray(value)) return value.map((v) => resolveValue(v, resolve));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = resolveValue(v, resolve);
    }
    return out;
  }
  return value;
}

/** 主密钥：env 优先，否则读/生成 0600 keyfile。 */
function loadKey(dataDir: string): Buffer {
  const fromEnv = String(process.env.AGENT_CREDENTIAL_KEY ?? "").trim();
  if (fromEnv) return createHash("sha256").update(fromEnv).digest();
  const keyPath = join(dataDir, "credential.key");
  try {
    if (existsSync(keyPath)) {
      const raw = readFileSync(keyPath, "utf8").trim();
      const buf = Buffer.from(raw, "base64");
      if (buf.length === 32) return buf;
      // 文件存在但内容不合法：不覆盖（覆盖会让已有凭证永久不可解），fail-closed
      throw new Error("credential.key exists but is not a valid 32-byte key");
    }
    mkdirSync(dirname(keyPath), { recursive: true });
    const generated = randomBytes(32);
    writeFileSync(keyPath, generated.toString("base64"), { encoding: "utf8", mode: 0o600 });
    try {
      chmodSync(keyPath, 0o600);
    } catch {
      /* Windows 上 chmod 语义有限，失败不阻断 */
    }
    return generated;
  } catch (err) {
    throw new Error(`credential master key unavailable: ${String(err)}`);
  }
}
