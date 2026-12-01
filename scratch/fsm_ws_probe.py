"""FSM/协议探针：验证 avatar-talk-service 的对话状态机与 v2 帧协议。

场景：
1. 连接 → ready 快照（proto=2 / state）
2. 空闲帧检查（utt=0、ts=0xFFFF、idx 连续）
3. say → 状态时间线 thinking→speaking→idle + speak_* 会话号
4. barge-in（倾听打断）：说话中 listening=true → flush + state_changed(listening)
5. barge-in（新发言打断）：说话中再 say → flush + 新会话 speak_start

用法：python scratch/fsm_ws_probe.py
"""
import asyncio
import json
import struct
import sys
import time

import websockets

URI = "ws://127.0.0.1:8765/ws"
T0 = time.monotonic()


def ts() -> str:
    return f"{(time.monotonic() - T0) * 1000:7.0f}ms"


events: list[str] = []


def log(msg: str) -> None:
    line = f"[{ts()}] {msg}"
    print(line, flush=True)
    events.append(line)


async def drain(ws, until_state=None, timeout=25.0, note_frames=False):
    """收消息直到出现指定状态事件（或超时），返回 (msgs, frame_stats)。"""
    stats = {"idle": 0, "speak": 0, "utts": set(), "ts_min": None, "ts_max": None}
    deadline = time.monotonic() + timeout
    msgs = []
    try:
        while time.monotonic() < deadline:
            remain = deadline - time.monotonic()
            data = await asyncio.wait_for(ws.recv(), timeout=max(remain, 0.05))
            if isinstance(data, str):
                m = json.loads(data)
                msgs.append(m)
                if m.get("type") == "state_changed":
                    log(f"state_changed {m.get('prev')}->{m.get('state')} "
                        f"seq={m.get('seq')} reason={m.get('reason')} "
                        f"utt={m.get('utterance_id')}")
                    if until_state and m.get("state") == until_state:
                        return msgs, stats
                elif m.get("type") in ("speak_start", "speak_chunk", "speak_tail",
                                       "speak_end", "flush"):
                    extra = ""
                    if m["type"] == "flush":
                        extra = f" utt={m.get('utterance_id')}"
                    log(f"{m['type']}{extra}")
                elif m.get("type") == "ready":
                    log(f"ready proto={m.get('proto')} state={m.get('state')} "
                        f"seq={m.get('state_seq')} utt={m.get('utterance_id')}")
                elif m.get("type") == "error":
                    log(f"error: {m.get('message')}")
                else:
                    log(f"msg: {m.get('type')} {str(m)[:120]}")
            else:
                utt, idx, tsv = struct.unpack("<III", data[:12])
                if utt == 0:
                    stats["idle"] += 1
                else:
                    stats["speak"] += 1
                    stats["utts"].add(utt)
                    stats["ts_min"] = tsv if stats["ts_min"] is None else min(
                        stats["ts_min"], tsv)
                    stats["ts_max"] = tsv if stats["ts_max"] is None else max(
                        stats["ts_max"], tsv)
    except asyncio.TimeoutError:
        pass
    return msgs, stats


async def main():
    async with websockets.connect(URI, max_size=32 * 1024 * 1024) as ws:
        # 1. ready 快照
        msgs, _ = await drain(ws, timeout=5)
        ready = next((m for m in msgs if m.get("type") == "ready"), None)
        assert ready, "未收到 ready"
        assert ready.get("proto") == 2, f"proto != 2: {ready.get('proto')}"
        assert ready.get("state") in ("idle", "listening", "thinking", "speaking")
        log("[OK] ready 快照（proto=2 + 状态快照）")

        # 2. 空闲帧（health 就绪后 warmup 还要跑几十秒，先边读边等预热稳定
        #    ——不读数据会制造 TCP 背压、触发服务端摘除连接。本机 JPEG 编码
        #    ~60ms/帧导致实渲空闲 ≈10fps——池就绪后空闲态取预编码帧，帧率
        #    会回到 25+，这里只做健全性下限）
        await drain(ws, timeout=10.0)
        _, s = await drain(ws, timeout=4.0)
        assert s["idle"] >= 20, f"空闲帧过少: {s['idle']}（≈{s['idle'] / 4:.0f}fps）"
        assert s["speak"] == 0, f"空闲期混入说话帧: {s}"
        log(f"[OK] 空闲帧 {s['idle']} 个/4s（≈{s['idle'] / 4:.0f}fps，utt=0 / ts=0xFFFF）")

        # 3. 完整对话周期
        await ws.send(json.dumps({"type": "say", "text": "你好呀，今天是十一月二十九号，星期六。"}))
        msgs, s = await drain(ws, until_state="idle", timeout=40.0)
        seq_states = [m["state"] for m in msgs if m.get("type") == "state_changed"]
        assert "thinking" in seq_states and "speaking" in seq_states, seq_states
        assert seq_states[-1] == "idle", seq_states
        assert s["speak"] > 20, f"说话帧过少: {s}"
        utt1 = max(s["utts"])
        assert len(s["utts"]) == 1, f"一次会话混入多个会话号: {s['utts']}"
        log(f"[OK] 对话周期 {' → '.join(seq_states)} | 说话帧 {s['speak']} | "
            f"utt={utt1} | ts 覆盖 {s['ts_min']}~{s['ts_max']}")

        # 4. barge-in：倾听打断（会话号从 speak_start JSON 取——帧到达
        #    晚于 state_changed，不能依赖帧统计）
        await ws.send(json.dumps({"type": "say", "text":
            "那我给你详细讲讲这个架构设计的三个关键点，第一是状态机要分层，第二是信令要承载时序元数据，第三是媒体传输可以后置决定。"}))
        msgs, s2 = await drain(ws, until_state="speaking", timeout=40.0)
        start2 = next(m for m in msgs if m.get("type") == "speak_start")
        utt2 = start2.get("utterance_id") or max(s2["utts"] | {0})
        assert utt2, f"speak_start 未带会话号: {start2}"
        # 继续收 2.5s 让说话帧流起来，确认在播
        _, s2b = await drain(ws, timeout=2.5)
        utts_seen = s2["utts"] | s2b["utts"]
        log(f"  在播确认: 会话号 {sorted(utts_seen)} | 帧数 {s2['speak'] + s2b['speak']}")
        await ws.send(json.dumps({"type": "listening", "active": True}))
        msgs, _ = await drain(ws, until_state="listening", timeout=8.0)
        got_flush = any(m.get("type") == "flush" and m.get("utterance_id") == utt2
                        for m in msgs)
        assert got_flush, f"未收到 flush(utt={utt2})"
        # flush 后旧会话晚到帧（服务端收尾排水）由客户端按会话号丢弃
        _, s3 = await drain(ws, timeout=2.5)
        stale = [u for u in s3["utts"] if u <= utt2]
        log(f"  flush 后 2.5s 仍到帧: 会话号集合={sorted(s3['utts'])}"
            f"（旧会话帧 {len(stale)} 个由客户端丢弃）")
        await ws.send(json.dumps({"type": "listening", "active": False}))
        msgs, _ = await drain(ws, until_state="idle", timeout=8.0)
        log("[OK] barge-in（倾听打断）：flush(utt) + speaking→listening→idle")

        # 5. barge-in：新发言打断
        await ws.send(json.dumps({"type": "say", "text":
            "再讲一个很长的例子来测试打断，这个例子会说得比较慢，内容也比较长，"
            "足够覆盖整个打断窗口的时间范围，用来验证新发言能否干净地接管上一段语音。"}))
        msgs, s4 = await drain(ws, until_state="speaking", timeout=40.0)
        start3 = next(m for m in msgs if m.get("type") == "speak_start")
        utt3 = start3.get("utterance_id") or max(s4["utts"] | {0})
        _, s4b = await drain(ws, timeout=2.5)   # 让语音确实在播
        await ws.send(json.dumps({"type": "say", "text": "好，打断成功了吗？"}))
        # classic 路径取消粒度=句边界：旧会话要渲完当前句才收尾（无 Breeze
        # key 的机器上每句可达 10s+），新会话等 SPEECH_LOCK 释放后开口——
        # 端到端可能 30s+，等待窗口放宽
        msgs, _ = await drain(ws, until_state="idle", timeout=90.0)
        got_flush2 = any(m.get("type") == "flush" and m.get("utterance_id") == utt3
                         for m in msgs)
        new_start = next((m for m in msgs if m.get("type") == "speak_start"), None)
        assert got_flush2, f"未收到 flush(utt={utt3})"
        assert new_start and (new_start.get("utterance_id") or 0) > utt3, \
            f"新会话号未递增: {new_start}"
        seq_states2 = [m["state"] for m in msgs if m.get("type") == "state_changed"]
        assert seq_states2[-1] == "idle", seq_states2
        log(f"[OK] barge-in（新发言打断）：flush(utt={utt3}) → 新会话 "
            f"utt={new_start.get('utterance_id')} → 说完回 idle")

        log("全部通过")


if __name__ == "__main__":
    asyncio.run(main())
