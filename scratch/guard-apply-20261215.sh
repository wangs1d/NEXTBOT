#!/usr/bin/env bash
# 2026-12-15 第二步：补丁上 OSS、清单地址切 CDN 签名域名、重启服务、reload nginx、旧包归档
set -euo pipefail
CFG=/opt/nextbot/server/config/client-manifest.android.json
BK=/opt/nextbot/backup/manual-20261215
mkdir -p "$BK"
cp -a "$CFG" "$BK"/client-manifest.android.json.before-guard
cp -a /opt/nextbot/server/.env "$BK"/env.before-guard
chmod 600 "$BK"/env.before-guard

# 1. 补丁上 OSS（CDN 回源这个桶；桶公共读，APK 直链已被阿里云按 CNAME 规则封禁）
cd /opt/nextbot/downloads
ossutil64 cp 0.2.9-to-0.2.10.patch oss://nextbot-ws/0.2.9-to-0.2.10.patch -f >/dev/null
echo "oss patch: $(ossutil64 stat oss://nextbot-ws/0.2.9-to-0.2.10.patch | grep -E 'Content-Length' | awk '{print $3}') local: $(stat -c %s 0.2.9-to-0.2.10.patch)"

# 2. 清单里的补丁地址切到签名域名（APK 已在 dl.nextbot.top）
sed -i 's|https://login.nextbot.top/downloads/0.2.9-to-0.2.10.patch|https://dl.nextbot.top/0.2.9-to-0.2.10.patch|' "$CFG"
grep -n '"url"' "$CFG"

# 3. 重启 Node（载入新路由 + DOWNLOADS_ORIGIN_TOKEN），再 reload nginx
systemctl restart nextbot
for i in $(seq 1 20); do curl -fsS -o /dev/null http://127.0.0.1:3000/api/client/manifest && break; sleep 1; done
systemctl is-active nextbot
nginx -t && systemctl reload nginx
echo "RELOAD_OK"

# 4. 旧包与历史补丁归档（不再留在下载目录；已由 /downloads 公网关闭兜底）
ARCH=$BK/downloads-archive
mkdir -p "$ARCH"
for f in NEXTBOT-0.2.9.apk 0.2.6-to-0.2.7.patch 0.2.6-to-0.2.9.patch 0.2.7-to-0.2.8.patch 0.2.7-to-0.2.9.patch 0.2.8-to-0.2.9.patch; do
  [ -f "$f" ] && mv "$f" "$ARCH"/ || true
done
ls -la /opt/nextbot/downloads
