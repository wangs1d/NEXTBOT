"""实测 MiniMax T2A v2 流式接口：确认协议帧格式与 TTFA，为数字人流式链路选型。"""
import asyncio
import json
import time
import os
from pathlib import Path

import httpx

env = {}
for p in (r"D:/ws-project/Private-Agent/server/.env", r"D:/ws-project/Private-Agent/server/.env.local"):
    try:
        for line in Path(p).read_text(encoding="utf-8").splitlines():
            line = line.strip()
            if line and not line.startswith("#") and "=" in line:
                k, _, v = line.partition("=")
                env.setdefault(k.strip(), v.strip().strip('"').strip("'"))
    except OSError:
        pass

KEY = os.environ.get("MINIMAX_API_KEY") or env.get("MINIMAX_API_KEY", "")
print("key present:", bool(KEY))


async def main():
    body = {
        "model": "speech-2.5-turbo-preview",
        "text": "你好呀，今天过得怎么样？要不要一起出去走走？",
        "stream": True,
        "voice_setting": {"voice_id": "female-shaonv", "speed": 1.0, "vol": 1.0, "pitch": 0},
        "audio_setting": {"sample_rate": 24000, "bitrate": 128000, "format": "pcm", "channel": 1},
    }
    headers = {"Authorization": f"Bearer {KEY}", "Content-Type": "application/json"}
    t0 = time.monotonic()
    total = bytearray()
    first_audio_ms = None
    chunks = 0
    async with httpx.AsyncClient(timeout=30) as client:
        async with client.stream("POST", "https://api.minimaxi.com/v1/t2a_v2",
                                 headers=headers, json=body) as resp:
            print("HTTP", resp.status_code, resp.headers.get("content-type"))
            buf = bytearray()
            async for raw in resp.aiter_bytes():
                buf += raw
                # 解析 11 字节帧头：4B seq + 4B payload_size + 3B status
                while len(buf) >= 11:
                    size = int.from_bytes(buf[4:8], "little")
                    if len(buf) < 11 + size:
                        break
                    payload = buf[11:11 + size]
                    buf = buf[11 + size:]
                    chunks += 1
                    if payload and first_audio_ms is None:
                        first_audio_ms = (time.monotonic() - t0) * 1000
                    total += payload
    dur_ms = len(total) / 48  # 24k s16le = 48 B/ms
    print(f"chunks={chunks} bytes={len(total)} ttfa={first_audio_ms and round(first_audio_ms)}ms "
          f"dur={round(dur_ms)}ms total={(time.monotonic()-t0)*1000:.0f}ms")
    Path(r"D:/ws-project/Private-Agent/scratch/minimax_stream_probe.pcm").write_bytes(bytes(total))


asyncio.run(main())
