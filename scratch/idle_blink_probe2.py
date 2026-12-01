"""配准分析：眨眼帧的嘴区能量是全局位移（头动）还是真唇动？

方法：对每对相邻帧，用鼻/脸颊锚区（避开眼和嘴）做相位相关求全局平移，
把前帧平移对齐后再量嘴区差。对比「原始嘴差 vs 配准后嘴差」在眨眼邻域
与基线的差异。若配准后眨眼邻域嘴差塌到基线水平 → 头动假象；仍显著 → 真唇动。

用法：D:/miniconda3/envs/stable-makeup/python.exe -I scratch/idle_blink_probe2.py
"""

import asyncio
import os
import time

import cv2
import numpy as np
import websockets

URL = "ws://127.0.0.1:8765/ws"
DUR = 40.0
EX0, EX1, EY0, EY1 = 0.28, 0.72, 0.30, 0.48
MX0, MX1, MY0, MY1 = 0.30, 0.70, 0.60, 0.94
ANCHOR = (0.36, 0.64, 0.46, 0.62)   # 鼻梁+脸颊带：避开眼与嘴


def crop(img, box):
    x0, x1, y0, y1 = box
    h, w = img.shape
    return img[int(y0 * h):int(y1 * h), int(x0 * w):int(x1 * w)].astype(np.float32)


def diff(a, b):
    return float(np.abs(a - b).mean())


def shift_diff(a, b):
    """相位相关估 b→a 的全局平移，返回 (配准后差, dx, dy)。"""
    (dx, dy), _ = cv2.phaseCorrelate(b, a)
    M = np.float32([[1, 0, dx], [0, 1, dy]])
    wb = cv2.warpAffine(b, M, (b.shape[1], b.shape[0]),
                        flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REPLICATE)
    return diff(a, wb), dx, dy


async def capture():
    frames = []
    t0 = time.monotonic()
    async with websockets.connect(URL, max_size=None, open_timeout=10) as ws:
        print(f"[p2] connected, {DUR:.0f}s ...", flush=True)
        while time.monotonic() - t0 < DUR:
            msg = await asyncio.wait_for(ws.recv(), timeout=10)
            if isinstance(msg, (bytes, bytearray)) and len(msg) >= 13:
                frames.append(bytes(msg[12:]))
    return frames


def main():
    frames = asyncio.run(capture())
    imgs = [im for im in (cv2.imdecode(np.frombuffer(j, np.uint8),
                                        cv2.IMREAD_GRAYSCALE) for j in frames)
            if im is not None]
    n = len(imgs)
    print(f"[p2] {n} frames", flush=True)

    eye, mraw, mreg, shifts = [0.0], [0.0], [0.0], []
    for i in range(1, n):
        a, b = imgs[i], imgs[i - 1]
        eye.append(diff(crop(a, (EX0, EX1, EY0, EY1)),
                        crop(b, (EX0, EX1, EY0, EY1))))
        mraw.append(diff(crop(a, (MX0, MX1, MY0, MY1)),
                         crop(b, (MX0, MX1, MY0, MY1))))
        d, dx, dy = shift_diff(crop(a, ANCHOR), crop(b, ANCHOR))
        shifts.append((dx, dy))
        # 锚区平移对齐整帧后量嘴差（同一平移作用于整帧）
        mb = crop(b, (MX0, MX1, MY0, MY1))
        mb_w = cv2.warpAffine(mb, np.float32([[1, 0, dx], [0, 1, dy]]),
                              (mb.shape[1], mb.shape[0]),
                              flags=cv2.INTER_LINEAR,
                              borderMode=cv2.BORDER_REPLICATE)
        mreg.append(d + diff(crop(a, (MX0, MX1, MY0, MY1)), mb_w))

    eye = np.array(eye, np.float32)
    mraw = np.array(mraw, np.float32)
    mreg = np.array(mreg, np.float32)
    thr = max(float(np.median(eye)) + 3 * float(np.std(eye)),
              float(np.median(eye)) * 4.0, 2.0)
    blink = eye >= thr
    blink[0] = False
    near = np.zeros(n, bool)
    for i in np.where(blink)[0]:
        near[max(0, i - 2):min(n, i + 7)] = True
    near[0] = False

    print(f"[p2] 眨眼帧 {int(blink.sum())} 个", flush=True)
    m1 = mreg[1:] if n > 1 else mreg
    nr1 = near[1:] if n > 1 else near
    bm = float(m1[nr1].mean()) if nr1.any() else 0
    om = float(m1[~nr1].mean()) if (~nr1).any() else 0
    print(f"[p2] 配准后嘴差: 眨眼邻域 {bm:.3f} / 其余 {om:.3f} "
          f"→ {bm / max(om, 1e-6):.2f}x", flush=True)
    mag = np.array([0.0] + [np.hypot(dx, dy) for dx, dy in shifts], np.float32)
    print(f"[p2] 全局位移: 眨眼邻域 {float(mag[near].mean()):.3f}px / "
          f"其余 {float(mag[~near].mean()):.3f}px", flush=True)
    if n > 2:
        corr = float(np.corrcoef(eye[1:], mreg[1:])[0, 1])
        print(f"[p2] 眼动-配准后嘴动相关 {corr:+.3f}", flush=True)


if __name__ == "__main__":
    main()
