"""端到端时延探针：模拟浏览器客户端，量「发送 → 首声可播」的每一段耗时。

为什么要它：浏览器侧的 playback_start/playback_end 遥测只有真人打开页面才有，
改完参数要验证就得等人工点一次。这个脚本按与 index.html 相同的判据（攒够
prebuffer 帧即开播）打分，纯 WS 客户端，不依赖浏览器与 GPU 显示。

用法（必须用服务同一套环境，websockets 在那里面）：
  D:\\Ditto\\venv\\Scripts\\python.exe scripts/speed_probe.py --text "你好呀" --runs 2

输出每轮：tts_ms（服务端合成首句）、首帧到达、攒够 prebuffer 可开播、整段结束。
"""

import argparse
import asyncio
import json
import time

import websockets


async def one_run(url: str, text: str, stream_sentences=None) -> dict:
    async with websockets.connect(url, max_size=None, open_timeout=10) as ws:
        ready = json.loads(await ws.recv())
        res: dict = {
            "prebuffer": ready.get("prebuffer"),
            "fps": ready.get("fps"),
            "text": text,
        }
        prebuffer = int(ready.get("prebuffer") or 1)

        t_send = time.monotonic()
        if stream_sentences:
            # 流式会话：首句 stream:true 开会话，其余按 ~0.5s 间隔 say_append
            # 模拟 LLM 逐句产出，最后 say_done 收尾。flush/换会话号都算失败。
            await ws.send(json.dumps({"type": "say", "text": text,
                                      "stream": True}))

            async def feeder():
                for s in stream_sentences:
                    await asyncio.sleep(0.5)
                    await ws.send(json.dumps({"type": "say_append", "text": s}))
                await ws.send(json.dumps({"type": "say_done"}))

            feeder_task = asyncio.create_task(feeder())
        else:
            await ws.send(json.dumps({"type": "say", "text": text}))

        frames = 0
        idle_frames = 0
        t_first_frame = None
        t_first_play = None
        t_first_audio = None
        t_end = None
        utt = None

        while True:
            msg = await asyncio.wait_for(ws.recv(), timeout=180)
            now = time.monotonic()
            if isinstance(msg, (bytes, bytearray)):
                # v2 帧头：<u32 utterance_id><u32 idx><u32 ts>；utt=0 是空闲帧，
                # 不能算进 prebuffer（浏览器侧也是直接显示、不进同步队列）。
                uid = int.from_bytes(msg[0:4], "little")
                ts = int.from_bytes(msg[8:12], "little")
                if uid == 0 or ts == 0xFFFF:
                    idle_frames += 1
                    continue
                frames += 1
                if t_first_frame is None:
                    t_first_frame = now
                if t_first_play is None and frames >= prebuffer:
                    t_first_play = now
                continue

            ev = json.loads(msg)
            etype = ev.get("type")
            if etype == "flush":
                # 流式会话被打断 = 失败信号（接续不应触发 barge-in）
                res["flushed"] = ev.get("utterance_id")
            elif etype == "speak_chunk":
                res["chunks"] = res.get("chunks", 0) + 1
            elif etype == "speak_start":
                t_first_audio = now
                res["tts_ms"] = ev.get("tts_ms")
                res["prebuffer"] = ev.get("prebuffer", prebuffer)
                prebuffer = int(res["prebuffer"] or prebuffer)
                res["dur_ms"] = ev.get("dur_ms")
                res["every"] = ev.get("every")
            elif etype == "speak_tail":
                res["tail_at_ms"] = round((now - t_send) * 1000)
            elif etype == "speak_end":
                t_end = now
                res["audio_ms"] = ev.get("total_ms")
                break
            elif etype == "error":
                res["error"] = ev.get("message")
                break

        if stream_sentences:
            feeder_task.cancel()

        def ms(t):
            return round((t - t_send) * 1000) if t else None

        res["first_audio_ms"] = ms(t_first_audio)
        res["first_frame_ms"] = ms(t_first_frame)
        res["playable_ms"] = ms(t_first_play)
        res["end_ms"] = ms(t_end)
        res["frames"] = frames
        res["idle_frames"] = idle_frames
        return res


async def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="ws://127.0.0.1:8765/ws")
    ap.add_argument("--text", default="你好呀，今天过得怎么样？")
    ap.add_argument("--runs", type=int, default=1)
    ap.add_argument("--gap", type=float, default=3.0, help="两轮之间间隔秒数")
    ap.add_argument("--stream", default="",
                    help="流式接续测试：| 分隔的续句列表，"
                         "首句用 --text，续句每 0.5s 一条 say_append")
    args = ap.parse_args()

    stream_sentences = [s for s in args.stream.split("|") if s.strip()] \
        if args.stream else None

    for i in range(args.runs):
        try:
            res = await one_run(args.url, args.text, stream_sentences)
        except Exception as exc:  # noqa: BLE001
            print(json.dumps({"run": i + 1, "error": f"{type(exc).__name__}: {exc}"},
                             ensure_ascii=False), flush=True)
            continue
        res["run"] = i + 1
        print(json.dumps(res, ensure_ascii=False), flush=True)
        if i + 1 < args.runs:
            await asyncio.sleep(args.gap)


if __name__ == "__main__":
    asyncio.run(main())
