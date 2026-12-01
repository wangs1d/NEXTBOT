"""验证 Breeze key：①HTTP 句级合成；②realtime WS 流式（session.ready + TTFA）。"""
import asyncio
import json
import os
import time

import httpx
import websockets

BASE = "https://api.breeze.blue/v1"
VOICE = "voc_u3nxkd5578wc"
KEY = ""
from pathlib import Path
for p in ("D:/ws-project/Private-Agent/server/.env", "D:/ws-project/Private-Agent/server/.env.local"):
    for line in Path(p).read_text(encoding="utf-8").splitlines():
        if line.strip().startswith("BREEZE_API_KEY="):
            KEY = line.split("=", 1)[1].strip()


async def test_http():
    t0 = time.monotonic()
    async with httpx.AsyncClient(timeout=15) as c:
        r = await c.post(
            f"{BASE}/text-to-speech/{VOICE}?output_format=pcm_16000",
            headers={"xi-api-key": KEY, "Content-Type": "application/json"},
            json={"text": "你好呀", "model_id": "breeze-tts-2"},
        )
    ms = (time.monotonic() - t0) * 1000
    ctype = r.headers.get("content-type", "")
    print(f"[http] status={r.status_code} ctype={ctype} bytes={len(r.content)} {ms:.0f}ms")
    if r.status_code != 200 or "audio" not in ctype:
        print("[http] body:", r.text[:300])


async def test_ws():
    t0 = time.monotonic()
    uri = (f"wss://api.breeze.blue/v1/text-to-speech/{VOICE}/stream-input"
           f"?model_id=breeze-tts-2&inactivity_timeout_seconds=180")
    ws = await websockets.connect(uri, additional_headers={"xi-api-key": KEY},
                                  open_timeout=15, max_size=None)
    ready_ms = None
    while True:
        ev = json.loads(await asyncio.wait_for(ws.recv(), timeout=15))
        if ev.get("type") == "session.ready":
            ready_ms = (time.monotonic() - t0) * 1000
            break
        if ev.get("type") == "error":
            print("[ws] session error:", ev)
            await ws.close()
            return
    print(f"[ws] session.ready {ready_ms:.0f}ms")

    await ws.send(json.dumps({"type": "turn.start", "turn_id": "t1"}))
    await ws.send(json.dumps({"type": "text.append", "text": "你好呀，今天过得怎么样？"}))
    await ws.send(json.dumps({"type": "text.flush"}))
    await ws.send(json.dumps({"type": "turn.end"}))
    ttfa = None
    total = bytearray()
    done = False
    while not done:
        msg = await asyncio.wait_for(ws.recv(), timeout=30)
        if isinstance(msg, (bytes, bytearray)):
            if ttfa is None:
                ttfa = (time.monotonic() - t0) * 1000
            total += msg
            continue
        ev = json.loads(msg)
        t = ev.get("type")
        if t in ("turn.done", "turn.complete", "turn.finished"):
            done = True
        elif t == "error":
            print("[ws] turn error:", ev)
            break
    print(f"[ws] ttfa={ttfa and round(ttfa)}ms audio={len(total)}B "
          f"dur={len(total)/96:.0f}ms(24k) total={(time.monotonic()-t0)*1000:.0f}ms")
    await ws.close()


asyncio.run(test_http())
asyncio.run(test_ws())
