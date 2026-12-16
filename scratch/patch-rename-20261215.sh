#!/usr/bin/env bash
# 2026-12-15 补丁对象换随机名：文件名不再可猜，只有登录用户从清单拿到真实地址
# 差值能力不变；桶保持 public-read（CDN 回源依赖），私有化待 RAM 授权打通后再做
set -uo pipefail
B=oss://nextbot-ws
OLD=0.2.9-to-0.2.10.patch
SUF=$(openssl rand -hex 4)
NEW="0.2.9-to-0.2.10-${SUF}.patch"
CFG=/opt/nextbot/server/config/client-manifest.android.json

echo "== 1. 复制为新名 =="
ossutil64 cp "$B/$OLD" "$B/$NEW" -f >/dev/null && echo "$NEW"
echo "== 2. 校验大小一致 =="
S1=$(ossutil64 stat "$B/$OLD" | grep -i content-length | awk '{print $3}')
S2=$(ossutil64 stat "$B/$NEW" | grep -i content-length | awk '{print $3}')
echo "old=$S1 new=$S2"
[ "$S1" = "$S2" ] || { echo "!! size mismatch, abort"; ossutil64 rm "$B/$NEW" -f >/dev/null; exit 1; }

echo "== 3. 清单切到新地址 =="
cp -a "$CFG" "/opt/nextbot/backup/manual-20261215/client-manifest.android.json.before-rename"
sed -i "s|https://dl.nextbot.top/$OLD|https://dl.nextbot.top/$NEW|" "$CFG"
grep -n '"url"' "$CFG"

K=$(grep -E "^CDN_URL_AUTH_KEY1=" /opt/nextbot/server/.env | cut -d= -f2-)
sign() { ts=$(date +%s); rand=$(head -c8 /dev/urandom | od -An -tx1 | tr -d " \n"); h=$(printf "%s-%s-%s-0-%s" "$1" "$ts" "$rand" "$K" | md5sum | cut -d" " -f1); echo "https://dl.nextbot.top$1?auth_key=$ts-$rand-0-$h"; }
echo "== 4. 新地址可下（Range） =="
curl -sS -o /dev/null -w "new signed -> %{http_code} %{size_download}B\n" -r 0-1048575 "$(sign /$NEW)"

echo "== 5. 删除旧名对象 =="
ossutil64 rm "$B/$OLD" -f >/dev/null && echo "removed $OLD"
ossutil64 ls "$B" | grep -E "patch|apk"