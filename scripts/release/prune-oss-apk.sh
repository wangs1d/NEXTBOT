#!/usr/bin/env bash
# OSS 安装包保留策略：只保留最近 KEEP 个版本的 APK 与 blockmap（默认 3），更旧的移除；
# 固定别名 NEXTBOT.apk 始终保留（历史上仅版本清单/回滚用，永不参与淘汰）。
# 用法：在 ECS 上执行 KEEP=3 bash prune-oss-apk.sh [--dry-run]
set -euo pipefail
BUCKET="${BUCKET:-oss://nextbot-ws}"
KEEP="${KEEP:-3}"
DRY_RUN="${1:-}"

all_objs="$(ossutil64 ls "$BUCKET/" | awk '{print $NF}' | grep -E '^oss://' || true)"
versioned="$(printf '%s\n' "$all_objs" | grep -E "^${BUCKET}/(NEXTBOT-[0-9]+\.[0-9]+\.[0-9]+\.apk|[0-9]+\.[0-9]+\.[0-9]+-[0-9a-f]+\.blockmap)$" || true)"

if [ -z "$versioned" ]; then
  echo "[prune] 没有版本化安装包对象"
  exit 0
fi

versions="$(printf '%s\n' "$versioned" \
  | sed -E "s#^${BUCKET}/##; s#^NEXTBOT-##; s#\.apk\$##; s#-.*\.blockmap\$##" \
  | sort -uV -r)"
drop="$(printf '%s\n' "$versions" | tail -n +$((KEEP + 1)) || true)"

if [ -z "$drop" ]; then
  echo "[prune] 版本数 $(printf '%s\n' "$versions" | wc -l) ≤ KEEP=$KEEP，无需清理"
  exit 0
fi

for v in $drop; do
  for o in $versioned; do
    case "$o" in
      "$BUCKET/NEXTBOT-$v.apk"|"$BUCKET/$v-"*.blockmap)
        if [ "$DRY_RUN" = "--dry-run" ]; then
          echo "[prune][dry-run] rm $o"
        else
          ossutil64 rm "$o" -f >/dev/null
          echo "[prune] rm $o"
        fi
        ;;
    esac
  done
done
