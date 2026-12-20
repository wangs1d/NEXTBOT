#!/usr/bin/env python3
"""Clean 2026-12-18 [voice_send_message] pseudo tool-call pollution from server user data.

Runs on the ECS host. Backs up every modified file first.
"""
import json
import os
import shutil

DATA = "/root/.local/share/Nextbot/data"
BACKUP = "/root/backup-nextbot-voice-fix-20261218-0215"
MARK = "voice_send_message"

TARGETS = [
    "chat-threads.shards/2378709729%40qq.com.json",
    "turn-wal/actors/2378709729@qq.com/2026-12-18.jsonl",
    "journal/2378709729@qq.com/journal-2026-12-18.md",
    "daily-digests.json",
    "short-term-task-stack.json",
]

POLLUTED_USER_TEXTS = (
    "你唱一首歌给我听吧，唱一首等你下课就唱一小段。唱完我就睡觉了。",
    "用语音发送呀。",
    "用语音调发送。",
)

POLLUTED_USER_HINTS = (
    "你唱一首歌给我听吧",
    "用语音发送呀",
    "用语音调发送",
)


def backup(rel: str) -> None:
    src = os.path.join(DATA, rel)
    dst = os.path.join(BACKUP, rel)
    if os.path.exists(src):
        os.makedirs(os.path.dirname(dst), exist_ok=True)
        shutil.copy2(src, dst)


def dump_json(path: str, obj) -> None:
    tmp = path + ".voice-fix.tmp"
    with open(tmp, "w", encoding="utf-8") as f:
        json.dump(obj, f, ensure_ascii=False, indent=2)
        f.write("\n")
    os.replace(tmp, path)


def clean_generic(x):
    """Drop list items / lines / leaves carrying the polluted pseudo call."""
    if isinstance(x, str):
        if MARK not in x:
            return x
        kept = [line for line in x.split("\n") if MARK not in line]
        return "\n".join(kept)
    if isinstance(x, list):
        out = []
        for item in x:
            cleaned = clean_generic(item)
            if cleaned is None:
                continue
            if isinstance(item, str) and MARK in item and not cleaned.strip():
                continue
            out.append(cleaned)
        return out
    if isinstance(x, dict):
        out = {}
        for key, value in x.items():
            cleaned = clean_generic(value)
            if cleaned is None:
                continue
            out[key] = cleaned
        return out
    return x


def clean_thread(path: str) -> tuple[int, int]:
    data = json.load(open(path, encoding="utf-8"))
    msgs = data.get("messages", [])
    before = len(msgs)
    kept = []
    for m in msgs:
        content = str(m.get("content", ""))
        role = m.get("role")
        if role == "assistant" and content.lstrip().startswith("[voice_send_message]"):
            continue
        if role == "user" and content.strip() in POLLUTED_USER_TEXTS:
            continue
        kept.append(m)
    data["messages"] = kept
    dump_json(path, data)
    return before, len(kept)


def clean_wal(path: str) -> tuple[int, int]:
    lines = open(path, encoding="utf-8").read().splitlines()
    kept = [line for line in lines if MARK not in line]
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(kept) + ("\n" if kept else ""))
    return len(lines), len(kept)


def clean_journal(path: str) -> tuple[int, int]:
    lines = open(path, encoding="utf-8").read().splitlines()
    kept = []
    for line in lines:
        if MARK in line:
            continue
        if any(h in line for h in POLLUTED_USER_HINTS) and " U: " in line:
            continue
        kept.append(line)
    with open(path, "w", encoding="utf-8") as f:
        f.write("\n".join(kept) + ("\n" if kept else ""))
    return len(lines), len(kept)


def clean_stack(path: str) -> dict:
    data = json.load(open(path, encoding="utf-8"))
    report = {}
    episodic = data.get("episodic", {})
    for actor, pack in episodic.items():
        turns = pack.get("turns")
        if isinstance(turns, list):
            before = len(turns)
            pack["turns"] = [
                t for t in turns if MARK not in str(t.get("assistant", ""))
            ]
            if len(pack["turns"]) != before:
                report[f"episodic[{actor}].turns"] = (before, len(pack["turns"]))
    sessions = data.get("sessions", {})
    for actor, sess in sessions.items():
        mem = sess.get("conversationMemory") if isinstance(sess, dict) else None
        if isinstance(mem, dict) and isinstance(mem.get("carryForward"), list):
            before = len(mem["carryForward"])
            kept = []
            for item in mem["carryForward"]:
                text = str(item)
                if MARK in text:
                    continue
                if any(h in text for h in POLLUTED_USER_HINTS):
                    continue
                kept.append(item)
            mem["carryForward"] = kept
            if len(kept) != before:
                report[f"sessions[{actor}].carryForward"] = (before, len(kept))
    dump_json(path, data)
    return report


def main() -> None:
    os.makedirs(BACKUP, exist_ok=True)
    for rel in TARGETS:
        backup(rel)

    thread_rel, wal_rel, journal_rel, digest_rel, stack_rel = TARGETS
    print("thread:", clean_thread(os.path.join(DATA, thread_rel)))
    print("wal:", clean_wal(os.path.join(DATA, wal_rel)))
    print("journal:", clean_journal(os.path.join(DATA, journal_rel)))

    digest_path = os.path.join(DATA, digest_rel)
    digest = json.load(open(digest_path, encoding="utf-8"))
    digest_cleaned = clean_generic(digest)
    dump_json(digest_path, digest_cleaned)

    stack_path = os.path.join(DATA, stack_rel)
    print("stack:", clean_stack(stack_path))

    # Verify targeted files no longer contain the polluted marker.
    bad = []
    for rel in TARGETS:
        p = os.path.join(DATA, rel)
        if MARK in open(p, encoding="utf-8", errors="ignore").read():
            bad.append(rel)
    if bad:
        raise SystemExit(f"cleanup incomplete, still polluted: {bad}")
    print("cleanup verified: 0 occurrences in targeted files")


if __name__ == "__main__":
    main()
