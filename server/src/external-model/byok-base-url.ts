/**
 * BYOK baseUrl 的 SSRF 门（从 actor-model-bindings 抽出，供校验器与绑定仓共用）。
 *
 * 仅接受 https 公网地址——拒明文协议、localhost/.local/.internal 主机名、
 * 全部 IPv6 字面量（用户端点几乎不用，逐一判 global unicast 得不偿失）、
 * IPv4 私网/保留/metadata 网段。
 */
export function validateByokBaseUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase();
  if (!host) return null;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return null;
  }
  if (host.includes(":")) return null; // IPv6 字面量（URL.hostname 已去方括号）
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const parts = [ipv4[1], ipv4[2], ipv4[3], ipv4[4]];
    const o = parts.map(Number);
    if (o.some((n) => n > 255)) return null;
    // 前导零拒绝：防「010 解析为八进制 8（私有段）」的解析器分歧型 SSRF
    if (parts.some((s) => s.length > 1 && s.startsWith("0"))) return null;
    const [a, b] = o;
    const privateOrReserved =
      a === 0 || // 0.0.0.0/8
      a === 10 || // 10/8
      a === 127 || // loopback
      (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64/10
      (a === 169 && b === 254) || // link-local / 云 metadata
      (a === 172 && b >= 16 && b <= 31) || // 172.16/12
      (a === 192 && b === 168) || // 192.168/16
      (a === 198 && (b === 18 || b === 19)) || // benchmark 198.18/15
      a >= 224; // multicast + reserved
    if (privateOrReserved) return null;
  }
  return url.toString();
}

/** 单机自配形态（PUT /api/service-config）专用：允许 http 与私网/本机端点（Ollama 等），
 *  只要求是合法的 http(s) 地址——那台机器上写什么都是用户自己的算力，SSRF 不适用。 */
export function normalizeLocalBaseUrl(raw: string): string | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}
