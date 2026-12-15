#!/bin/bash
# certbot pre-hook: 续期前把 dl.nextbot.top 临时切回 A 记录（HTTP-01 验证需要打到 ECS）
CERT=/etc/letsencrypt/live/dl.nextbot.top/fullchain.pem
if [ -f "$CERT" ]; then
  LEFT=$(( ($(date -d "$(openssl x509 -in "$CERT" -noout -enddate | cut -d= -f2)" +%s) - $(date +%s)) / 86400 ))
  if [ "$LEFT" -gt 32 ]; then
    echo "pre-hook: dl.nextbot.top cert not due (${LEFT}d left), skip DNS switch"
    exit 0
  fi
fi
echo "pre-hook: switching dl.nextbot.top DNS to A record for ACME validation"
node /root/alidns-record.mjs toA || exit 1
