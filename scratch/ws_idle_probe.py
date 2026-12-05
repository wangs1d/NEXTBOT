# -*- coding: utf-8 -*-
"""WS 空闲帧采集探针：连接 avatar-talk-service，抓取空闲 JPEG 帧。

用法:
  python ws_idle_probe.py <秒数> <输出目录>
帧格式: 12字节头(<u32 utt><u32 idx><u32 ts>) + JPEG
"""
import asyncio
import json
import os
import struct
import sys
import time

import websockets

URI = "ws://127.0.0.1:8765/ws"


async def main(duration: float, outdir: str):
    os.makedirs(outdir, exist_ok=True)
    frames = []
    t0 = time.monotonic()
    async with websockets.connect(URI, max_size=32 * 1024 * 1024) as ws:
        ready = json.loads(await ws.recv())
        print("ready:", {k: ready[k] for k in ("type", "state", "fps")})
        while time.monotonic() - t0 < duration:
            try:
                msg = await asyncio.wait_for(ws.recv(), timeout=5.0)
            except asyncio.TimeoutError:
                break
            if isinstance(msg, bytes):
                ts = time.monotonic() - t0
                frames.append((ts, msg))
            else:
                print("text:", msg[:120])
    print(f"collected {len(frames)} frames in {time.monotonic()-t0:.1f}s")
    for i, (ts, blob) in enumerate(frames):
        with open(os.path.join(outdir, f"f{i:05d}_{ts:.3f}.jpg"), "wb") as f:
            f.write(blob[12:])
    # 保存时间戳列表
    with open(os.path.join(outdir, "timestamps.txt"), "w") as f:
        for ts, _ in frames:
            f.write(f"{ts:.3f}\n")


if __name__ == "__main__":
    dur = float(sys.argv[1]) if len(sys.argv) > 1 else 10.0
    out = sys.argv[2] if len(sys.argv) > 2 else "probe_frames"
    asyncio.run(main(dur, out))
