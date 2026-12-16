#!/usr/bin/env bash
# 2026-12-15 安装包出口收口：nginx 关闭公网 /downloads、清单接口拦脚本 UA + 限频
set -euo pipefail
TS=$(date +%Y%m%d-%H%M%S)
BK=/root/nginx-backup-$TS
mkdir -p "$BK" /etc/nginx/snippets
cp -a /etc/nginx/sites-enabled/nextbot.conf /etc/nginx/sites-enabled/nextbot-api.conf "$BK"/
[ -f /etc/nginx/conf.d/nextbot-guard.conf ] && cp -a /etc/nginx/conf.d/nextbot-guard.conf "$BK"/ || true

TOKEN=$(grep -E '^DOWNLOADS_ORIGIN_TOKEN=' /opt/nextbot/server/.env 2>/dev/null | cut -d= -f2- || true)
if [ -z "${TOKEN:-}" ]; then
  TOKEN=$(openssl rand -hex 24)
  printf '\n# 2026-12-15 /downloads 回源口令：nginx 回环放行时注入，Node 侧核对\nDOWNLOADS_ORIGIN_TOKEN=%s\n' "$TOKEN" >> /opt/nextbot/server/.env
  echo "token: generated"
else
  echo "token: reuse"
fi

cat > /etc/nginx/conf.d/nextbot-guard.conf <<'NGX'
# NEXTBOT 安装包出口收口（2026-12-15）
# 脚本 UA 判定：curl/wget/python 等一律视为脚本；清单接口对其直接 403。
# 真机客户端 UA 为 Dart/x.y (dart:io)，不在表内。
map $http_user_agent $nb_script_ua {
    default      0;
    ""            1;
    ~*curl        1;
    ~*wget        1;
    ~*python      1;
    ~*libwww      1;
    ~*scrapy      1;
    ~*powershell  1;
    ~*go-http     1;
    ~*java/       1;
    ~*aria2       1;
    ~*okhttp      1;
    ~*httpclient  1;
    ~*axios       1;
    ~*node-fetch  1;
}
# 清单接口单 IP 限频（真机启动/推送时才请求，5r/s 足够）
limit_req_zone $binary_remote_addr zone=nb_manifest:10m rate=5r/s;
NGX

cat > /etc/nginx/snippets/nextbot-download-guard.conf <<NGX
# NEXTBOT 安装包出口收口（2026-12-15）——各 server 块 include。
# /downloads/ 不再对公网开放：公网下载统一走 CDN 签名域名 dl.nextbot.top
# （清单接口只向已登录账号下发签名地址）。此处仅放行回环并注入回源口令，
# Node 侧 downloads 路由会再核一次，防止本片段被回滚后裸链重新公开。
location ^~ /downloads/ {
    allow 127.0.0.1;
    deny all;
    access_log off;
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Downloads-Origin-Token "${TOKEN}";
}
# 清单接口：脚本 UA / 空 UA 直接 403，再按 IP 限频
location = /api/client/manifest {
    if (\$nb_script_ua) { return 403; }
    limit_req zone=nb_manifest burst=20 nodelay;
    limit_req_status 429;
    proxy_pass http://127.0.0.1:3000;
    proxy_http_version 1.1;
    proxy_set_header Host \$host;
    proxy_set_header X-Real-IP \$remote_addr;
    proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto \$scheme;
}
NGX
chmod 640 /etc/nginx/snippets/nextbot-download-guard.conf

for f in /etc/nginx/sites-enabled/nextbot.conf /etc/nginx/sites-enabled/nextbot-api.conf; do
  if ! grep -q "nextbot-download-guard.conf" "$f"; then
    sed -i 's|^\(\s*\)client_max_body_size 20m;|&\n\1# 安装包出口收口（/downloads 仅回环、清单接口拦脚本 UA + 限频）\n\1include /etc/nginx/snippets/nextbot-download-guard.conf;|' "$f"
  fi
done
echo "include count: $(grep -c nextbot-download-guard.conf /etc/nginx/sites-enabled/nextbot.conf /etc/nginx/sites-enabled/nextbot-api.conf)"
nginx -t
echo "NGX_OK"
