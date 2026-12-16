#!/usr/bin/env python3
"""回填 2026-12-16 凌晨丢失的 5 条 Agent 语音条到 turn WAL。

背景：服务器部署修复前，voice.send_message 只推 WS 不写 WAL，重装客户端后
历史回填拉不到语音条；音频 mp3 仍留在 data/voice-messages/<actor>/ 下。

操作（2026-12-16.jsonl，actor 2378709729@qq.com）：
  1. 4 条 trace 行（msg-1797354084893306/1797359199742484/1797359236322911/
     1797359288602150）原位改写：正文清空、去 bubbles、加 voiceMessage，
     updatedSeq 推进到 197-200（强制已拉过的客户端增量重拉）。
  2. c0a065d2（02:28 那轮的第二个 mp3，服务端分泡产物）追加独立行 seq=201。
  3. seq-counter.json 的该账号计数器推到 201，随后重启 nextbot 生效。
"""
import json
import os
import shutil
import sys

ACTOR = "2378709729@qq.com"
DATA = "/root/.local/share/Nextbot/data"
WAL_DIR = os.path.join(DATA, "turn-wal")
DAY_FILE = os.path.join(WAL_DIR, "actors", ACTOR, "2026-12-16.jsonl")
COUNTER_FILE = os.path.join(WAL_DIR, "seq-counter.json")
MEDIA_BASE = "/agent/voice/messages/2378709729_qq_com"
THREAD_0101 = "side:2378709729@qq.com:2f45eda8fcf4"
THREAD_0226 = "side:2378709729@qq.com:5ff1c05c14af"

# trace 行 → 语音载荷（uuid / 转写 / 时长 ms）
ROW_EDITS = {
    "msg-1797354084893306": {
        "uuid": "f3c4dab3-e3d2-43b6-96ea-0d0191a50016",
        "durationMs": 9440,
        "transcript": "好嘞，大哥，从现在开始我都用语音跟你说话，不过这会儿都凌晨一点多了，你还没睡呢？",
        "updatedSeq": 197,
    },
    "msg-1797359199742484": {
        "uuid": "b71bf0c2-a966-4f7b-a1c8-5cb3f3ea09e0",
        "durationMs": 7460,
        "transcript": "行，大哥从这会儿起我都用语音跟你聊，听着方便，这都两点半了还没睡。",
        "updatedSeq": 198,
    },
    "msg-1797359236322911": {
        "uuid": "a0cd4a24-bb0f-484e-990a-4eec8e11f16c",
        "durationMs": 9140,
        "transcript": "想啊，大哥这大半夜的还专门来问我一句说吧，是不是睡不着，还是刚打完游戏想起来我了？",
        "updatedSeq": 199,
    },
    "msg-1797359288602150": {
        "uuid": "f7762104-b195-41a9-8b7d-3cfee031433c",
        "durationMs": 11480,
        "transcript": "行，给你讲个短的，从前有座山，山里有座庙，庙里有个老和尚，小和尚，不睡觉，缠着老和尚讲故事。",
        "updatedSeq": 200,
    },
}

# 02:28 轮的第二个语音（服务端分泡），追加独立行
APPEND_ROW = {
    "uuid": "c0a065d2-615d-4079-9110-4ffa0e198b5d",
    "durationMs": 14180,
    "transcript": "老和尚说，从前有座山，山里有座庙，庙里有个老和尚，小和尚听着听着眼皮就打架了，大哥你也该睡了，晚安！",
    "threadId": THREAD_0226,
    "ts": "2026-12-15T18:28:21.291Z",
}
APPEND_SEQ = 201


def voice_payload(edit):
    return {
        "messageId": edit["uuid"],
        "mediaUrl": f"{MEDIA_BASE}/{edit['uuid']}.mp3",
        "durationMs": edit["durationMs"],
        "transcript": edit["transcript"],
        "provider": "breeze",
    }


def main():
    if not os.path.exists(DAY_FILE):
        sys.exit(f"day file missing: {DAY_FILE}")
    backup = DAY_FILE + ".bak-voice-recovery"
    if not os.path.exists(backup):
        shutil.copy2(DAY_FILE, backup)
        print(f"backup -> {backup}")

    with open(DAY_FILE, "r", encoding="utf-8") as f:
        lines = [ln for ln in f.read().splitlines() if ln.strip()]

    edited = 0
    out = []
    for ln in lines:
        try:
            row = json.loads(ln)
        except Exception:
            out.append(ln)
            continue
        mid = row.get("messageId")
        if mid in ROW_EDITS and not row.get("voiceMessage"):
            edit = ROW_EDITS[mid]
            row["assistantText"] = ""
            row.pop("bubbles", None)
            row["voiceMessage"] = voice_payload(edit)
            row["updatedSeq"] = edit["updatedSeq"]
            edited += 1
            print(f"edited {mid} seq={row.get('seq')} -> voice {edit['uuid'][:8]}")
        out.append(json.dumps(row, ensure_ascii=False))

    # 追加 c0a065d2 独立行
    ap = APPEND_ROW
    extra = {
        "ts": ap["ts"],
        "actorId": ACTOR,
        "threadId": ap["threadId"],
        "userText": "",
        "assistantText": "",
        "messageId": ap["uuid"],
        "context": "main",
        "profileCandidate": False,
        "seq": APPEND_SEQ,
        "highSignal": False,
        "planExecuteUsed": False,
        "voiceMessage": voice_payload(ap),
    }
    out.append(json.dumps(extra, ensure_ascii=False))
    print(f"appended {ap['uuid'][:8]} seq={APPEND_SEQ}")

    tmp = DAY_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        f.write("\n".join(out) + "\n")
    os.replace(tmp, DAY_FILE)

    # 计数器推进
    with open(COUNTER_FILE, "r", encoding="utf-8") as f:
        counters = json.load(f)
    counters[ACTOR] = APPEND_SEQ
    tmpc = COUNTER_FILE + ".tmp"
    with open(tmpc, "w", encoding="utf-8") as f:
        json.dump(counters, f)
    os.replace(tmpc, COUNTER_FILE)
    print(f"counter[{ACTOR}] -> {APPEND_SEQ}")
    print(f"DONE edited={edited} expected=4")


if __name__ == "__main__":
    main()
