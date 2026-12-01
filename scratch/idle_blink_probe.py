"""空闲帧实机取证：嘴部跳动是否眨眼锁定？

连 ws://127.0.0.1:8765/ws 抓 ~40s 空闲帧（utt=0 JPEG），逐帧量化：
  - 眼区运动能量（检测眨眼事件）
  - 嘴区运动能量
然后算：眨眼事件邻域 vs 基线的嘴动能量比 + 相关性；眨眼邻域帧存嘴部条带图。

用法（stable-makeup 环境，websockets 在那里面）：
  D:/miniconda3/envs/stable-makeup/python.exe -I scratch/idle_blink_probe.py
输出：
  scratch/idle_probe/ 帧序列
  scratch/idle_probe_strip.png 眨眼邻域嘴部条带
  控制台量化结论
"""

import asyncio
import json
import os
import time

import cv2
import numpy as np
import websockets

URL = "ws://127.0.0.1:8765/ws"
DUR = 40.0
OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                   "scratch", "idle_probe")

# 渲染输出是固定方形容器（512 裁剪框）。眼/嘴区域按比例取。
EX0, EX1, EY0, EY1 = 0.28, 0.72, 0.30, 0.48   # 眼区
MX0, MX1, MY0, MY1 = 0.30, 0.70, 0.60, 0.94   # 嘴区


def region_energy(gray, box):
    x0, x1, y0, y1 = box
    h, w = gray.shape
    c = gray[int(y0 * h):int(y1 * h), int(x0 * w):int(x1 * w)]
    return float(c.astype(np.float32))


def region_diff(a, b, box):
    x0, x1, y0, y1 = box
    h, w = a.shape
    ca = a[int(y0 * h):int(y1 * h), int(x0 * w):int(x1 * w)].astype(np.float32)
    cb = b[int(y0 * h):int(y1 * h), int(x0 * w):int(x1 * w)].astype(np.float32)
    return float(np.abs(ca - cb).mean())


async def capture():
    frames = []  # (arrival, uid, idx, ts, jpeg)
    t0 = time.monotonic()
    async with websockets.connect(URL, max_size=None, open_timeout=10) as ws:
        print(f"[probe] connected, capturing {DUR:.0f}s idle frames ...", flush=True)
        while time.monotonic() - t0 < DUR:
            msg = await asyncio.wait_for(ws.recv(), timeout=10)
            if isinstance(msg, (bytes, bytearray)):
                if len(msg) < 13:
                    continue
                uid = int.from_bytes(msg[0:4], "little")
                idx = int.from_bytes(msg[4:8], "little")
                ts = int.from_bytes(msg[8:12], "little")
                frames.append((time.monotonic() - t0, uid, idx, ts,
                               bytes(msg[12:])))
            # 文本事件忽略
    return frames


def analyze(frames):
    os.makedirs(OUT, exist_ok=True)
    imgs, stamps = [], []
    for i, (arr, uid, idx, ts, jpg) in enumerate(frames):
        buf = np.frombuffer(jpg, np.uint8)
        im = cv2.imdecode(buf, cv2.IMREAD_GRAYSCALE)
        if im is None:
            continue
        imgs.append(im)
        stamps.append((arr, uid, idx, ts))
        cv2.imwrite(os.path.join(OUT, f"f{i:04d}_uid{uid}_idx{idx}.jpg"), buf)

    n = len(imgs)
    print(f"[probe] captured {n} frames "
          f"({n / max(DUR, 1e-3):.1f} fps delivered)", flush=True)
    if n < 10:
        print("[probe] 样本不足", flush=True)
        return

    eye = [0.0] + [region_diff(imgs[i - 1], imgs[i], (EX0, EX1, EY0, EY1))
                   for i in range(1, n)]
    mouth = [0.0] + [region_diff(imgs[i - 1], imgs[i], (MX0, MX1, MY0, MY1))
                     for i in range(1, n)]

    # 眨眼事件：眼区能量超过自适应阈值（均值+3σ 或 4×中位数）且与上一事件间隔>0.3s
    arrs = [s[0] for s in stamps]
    base = float(np.median(eye))
    sigma = float(np.std(eye)) or 1e-6
    thr = max(base + 3 * sigma, base * 4.0, 2.0)
    events = []
    for i, e in enumerate(eye):
        if e >= thr and (not events or arrs[i] - events[-1] > 0.3):
            events.append(arrs[i])
    print(f"[probe] 眼区基线 {base:.2f} 阈值 {thr:.2f} → 眨眼事件 {len(events)} 个 "
          f"@ {[round(e, 1) for e in events]}", flush=True)

    # 眨眼邻域嘴动 vs 基线
    blink_m, other_m = [], []
    blink_idx = [i for i, e in enumerate(eye) if e >= thr]
    near = set()
    for i in blink_idx:
        for d in range(-2, 7):
            j = i + d
            if 1 <= j < n:
                near.add(j)
    for i in range(1, n):
        (blink_m if i in near else other_m).append(mouth[i])
    bm = float(np.mean(blink_m)) if blink_m else 0.0
    om = float(np.mean(other_m)) if other_m else 0.0
    print(f"[probe] 嘴动能量：眨眼邻域均值 {bm:.3f} / 其余均值 {om:.3f} "
          f"→ 比值 {bm / max(om, 1e-6):.2f}x", flush=True)
    ev = np.array(eye[1:], np.float32)
    mv = np.array(mouth[1:], np.float32)
    if ev.std() > 1e-6 and mv.std() > 1e-6:
        corr = float(np.corrcoef(ev, mv)[0, 1])
        print(f"[probe] 眼动-嘴动逐帧相关系数 {corr:+.3f}", flush=True)

    # 全局嘴动画像（找嘴跳的时刻）
    peak_m = sorted(range(1, n), key=lambda i: -mouth[i])[:8]
    print(f"[probe] 嘴动 TOP8 帧: "
          f"{[(i, round(mouth[i], 2), round(arrs[i], 1)) for i in peak_m]}",
          flush=True)

    # 最强眨眼的邻域条带（整帧下 1/3 + 标注）
    if blink_idx:
        pk = max(blink_idx, key=lambda i: eye[i])
        tiles = []
        for j in range(max(0, pk - 3), min(n, pk + 7)):
            im = imgs[j]
            h, w = im.shape
            crop = im[int(0.28 * h):int(0.96 * h), int(0.25 * w):int(0.75 * w)]
            t = cv2.resize(crop, (240, int(crop.shape[0] * 240 / crop.shape[1])),
                           interpolation=cv2.INTER_CUBIC)
            cv2.putText(t, f"#{j} e={eye[j]:.0f} m={mouth[j]:.1f}", (4, 14),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.4, (0, 255, 255), 1)
            tiles.append(np.concatenate(
                [t, np.zeros((t.shape[0], 2), np.uint8)], 1))
        strip = np.concatenate(tiles, 1)
        label = np.zeros((26, strip.shape[1]), np.uint8)
        cv2.putText(label, f"blink peak frame#{pk}", (6, 18),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 1)
        strip = np.concatenate([label, strip], 0)
        p = os.path.join(os.path.dirname(OUT), "idle_probe_strip.png")
        cv2.imwrite(p, strip)
        print(f"[probe] 条带 {p}", flush=True)

    # 逐帧序列存盘供细看
    with open(os.path.join(OUT, "series.csv"), "w", encoding="utf-8") as f:
        f.write("i,arrival,idx,eye_diff,mouth_diff\n")
        for i in range(n):
            f.write(f"{i},{arrs[i]:.3f},{stamps[i][2]},"
                    f"{eye[i]:.3f},{mouth[i]:.3f}\n")
    print(f"[probe] 序列 {os.path.join(OUT, 'series.csv')}", flush=True)


def main():
    frames = asyncio.run(capture())
    if not frames:
        print("[probe] 没收到帧", flush=True)
        return
    analyze(frames)


if __name__ == "__main__":
    main()
