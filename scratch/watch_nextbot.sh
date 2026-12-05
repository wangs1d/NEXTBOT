#!/bin/bash
LOG=E:/ws-project/NextBot/scratch/watcher.log
echo "=== watcher start $(date '+%H:%M:%S') ===" >> "$LOG"
prev=""
for i in $(seq 1 600); do
  cur=$(tasklist | grep -i "NEXTBOT" | awk '{print $1":"$2":"$NF}' | tr '\n' ' ')
  ts=$(date '+%H:%M:%S')
  if [ "$cur" != "$prev" ]; then
    echo "[$ts] CHANGE: prev='$prev' now='$cur'" >> "$LOG"
    prev="$cur"
  fi
  if [ -z "$cur" ] && [ -n "$lastalive" ]; then
    echo "[$ts] *** PROCESS GONE ***" >> "$LOG"
  fi
  [ -n "$cur" ] && lastalive=1
  sleep 2
done
echo "=== watcher end $(date '+%H:%M:%S') ===" >> "$LOG"
