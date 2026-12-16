#!/usr/bin/env bash
# 2026-12-15 把 nextbot-ws 桶设为私有：切断 OSS 公网直链（补丁可被绕过 CDN 直拉）
# CDN 侧 oss_auth（私有 Bucket 回源）已配置，改完立即双路验证，失败自动回滚
set -uo pipefail
B=oss://nextbot-ws

echo "== 0. 准备一个未缓存的新对象，用于验证真实回源 =="
echo "private-guard-$(date +%s)" > /tmp/priv-test.txt
ossutil64 cp /tmp/priv-test.txt $B/priv-test.txt -f >/dev/null && echo uploaded

K=$(grep -E "^CDN_URL_AUTH_KEY1=" /opt/nextbot/server/.env | cut -d= -f2-)
sign() { ts=$(date +%s); rand=$(head -c8 /dev/urandom | od -An -tx1 | tr -d " \n"); h=$(printf "%s-%s-%s-0-%s" "$1" "$ts" "$rand" "$K" | md5sum | cut -d" " -f1); echo "https://dl.nextbot.top$1?auth_key=$ts-$rand-0-$h"; }

echo "== 1. 改私有 =="
ossutil64 set-acl --bucket $B private 2>&1 | tail -n 2
ossutil64 stat $B 2>/dev/null | grep -i '^ACL'

echo "== 2. 验证 CDN 回源（新对象，必回源） =="
sleep 20
C1=$(curl -sS -o /dev/null -w "%{http_code}" "$(sign /priv-test.txt)")
echo "cdn signed new-object -> $C1"

if [ "$C1" != "200" ]; then
  echo "!! CDN 无法回源私有桶，回滚为 public-read"
  ossutil64 set-acl --bucket $B public-read >/dev/null 2>&1 && echo "rolled back -> public-read"
  ossutil64 rm $B/priv-test.txt -f >/dev/null 2>&1
  exit 1
fi

echo "== 3. 验证直链已断 =="
for f in /priv-test.txt /0.2.9-to-0.2.10.patch /NEXTBOT.apk; do
  code=$(curl -sS -o /dev/null -w "%{http_code}" -r 0-1023 "https://nextbot-ws.oss-cn-hangzhou.aliyuncs.com$f")
  echo "oss direct $f -> $code"
done

echo "== 4. 验证线上包仍可下（签名 + 缓存回源） =="
curl -sS -o /dev/null -w "apk signed -> %{http_code} %{size_download}B\n" -r 0-1048575 "$(sign /NEXTBOT.apk)"
curl -sS -o /dev/null -w "patch signed -> %{http_code} %{size_download}B\n" -r 0-1048575 "$(sign /0.2.9-to-0.2.10.patch)"
echo "== 5. 清理测试对象 =="
ossutil64 rm $B/priv-test.txt -f >/dev/null 2>&1 && echo cleaned