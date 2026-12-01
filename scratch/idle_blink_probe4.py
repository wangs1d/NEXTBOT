"""v4：仿射配准（ECC）判别眨眼帧嘴差 = 头动（旋转/缩放）还是真唇动。

若仿射配准后眨眼邻域嘴差塌回基线 → 是与眨眼同相位的头动（扫视-眨眼绑定的
时间耦合），不是嘴唇自身在动；若仍显著高于基线 → 真唇部形变。
另：眼动-嘴动互相关随滞后（提前/落后几帧）扫描，看嘴动相对眨眼的时序。
"""

import asyncio
import os
import time

import cv2
import numpy as np
import websockets

URL = "ws://127.0.0.1:8765/ws"
DUR = 45.0
OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                   "scratch")
EX = (0.28, 0.72, 0.30, 0.48)
MX = (0.30, 0.70, 0.60, 0.94)
ANCHOR = (0.36, 0.64, 0.42, 0.66)   # 鼻+双颊，避开眼和嘴


def cropf(img, box):
    x0, x1, y0, y1 = box
    h, w = img.shape
    return img[int(y0 * h):int(y1 * h), int(x0 * w):int(x1 * w)].astype(np.float32)


def diff(a, b):
    return float(np.abs(a - b).mean())


async def capture():
    frames, t0 = [], time.monotonic()
    async with websockets.connect(URL, max_size=None, open_timeout=10) as ws:
        print(f"[v4] connected, {DUR:.0f}s ...", flush=True)
        while time.monotonic() - t0 < DUR:
            msg = await asyncio.wait_for(ws.recv(), timeout=10)
            if isinstance(msg, (bytes, bytearray)) and len(msg) > 500:
                frames.append(bytes(msg[12:]))
    return frames


def main():
    frames = asyncio.run(capture())
    imgs = [im for im in (cv2.imdecode(np.frombuffer(j, np.uint8),
                                        cv2.IMREAD_GRAYSCALE) for j in frames)
            if im is not None and im.ndim == 2 and min(im.shape) > 50]
    n = len(imgs)
    print(f"[v4] {n} frames ({n / DUR:.1f} fps)", flush=True)

    eye, mraw, maff = [0.0], [0.0], [0.0]
    for i in range(1, n):
        a, b = imgs[i], imgs[i - 1]
        h, w = a.shape
        eye.append(diff(cropf(a, EX), cropf(b, EX)))
        mraw.append(diff(cropf(a, MX), cropf(b, MX)))
        ca = cropf(a, ANCHOR)
        cb = cropf(b, ANCHOR)
        try:
            warp = np.eye(2, 3, dtype=np.float32)
            cv2.findTransformECC(cb, ca, warp, cv2.MOTION_AFFINE,
                                 (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT,
                                  60, 1e-5), None, None)
            bw = cv2.warpAffine(b, warp, (w, h), flags=cv2.INTER_LINEAR,
                                borderMode=cv2.BORDER_REPLICATE)
            maff.append(diff(cropf(a, MX), cropf(bw, MX)))
        except cv2.error:
            maff.append(mraw[-1])

    eye, mraw, maff = map(lambda v: np.array(v, np.float32), (eye, mraw, maff))
    thr = max(float(np.median(eye)) + 3 * float(np.std(eye)),
              float(np.median(eye)) * 4.0, 2.0)
    blink = (eye >= thr)
    blink[0] = False
    near = np.zeros(n, bool)
    for i in np.where(blink)[0]:
        near[max(0, i - 2):min(n, i + 7)] = True
    near[0] = False
    nr1 = near[1:]

    print(f"[v4] 眨眼帧 {int(blink.sum())} 个", flush=True)
    for name, m in (("平移配准", mreg if False else None),):
        pass
    bm = float(maff[1:][nr1].mean()) if nr1.any() else 0
    om = float(maff[1:][~nr1].mean()) if (~nr1).any() else 0
    print(f"[v4] 仿射配准后嘴差: 眨眼邻域 {bm:.3f} / 其余 {om:.3f} "
          f"→ {bm / max(om, 1e-6):.2f}x", flush=True)
    rm = float(mraw[1:][nr1].mean()) if nr1.any() else 0
    ro = float(mraw[1:][~nr1].mean()) if (~nr1).any() else 0
    print(f"[v4] 原始嘴差:      眨眼邻域 {rm:.3f} / 其余 {ro:.3f} "
          f"→ {rm / max(ro, 1e-6):.2f}x", flush=True)

    # 滞后扫描：嘴动相对眼动提前/落后 k 帧（-3..+6）
    if nr1.any() and (~nr1).any():
        e1, m1 = eye[1:], maff[1:]
        print("[v4] 滞后扫描（k=嘴动相对眼动的帧偏移，邻域均值/其余均值）:",
              flush=True)
        for lag in (-3, -2, -1, 0, 1, 2, 3, 4, 5, 6):
            nz = np.zeros(n - 1, bool)
            for i in np.where(blink)[0]:
                j = i + lag
                if 1 <= j < n:
                    nz[max(0, j - 1 - (1 if lag == 0 else 0)):
                       min(n - 1, j + 6)] = True
            nz &= ~np.zeros(n - 1, bool)
            a_ = float(m1[nz].mean()) if nz.any() else 0.0
            b_ = float(m1[~nz].mean()) if (~nz).any() else 0.0
            print(f"[v4] lag={lag:+d}: {a_:.3f} / {b_:.3f} "
                  f"= {a_ / max(b_, 1e-6):.2f}x", flush=True)


if __name__ == "__main__":
    main()
