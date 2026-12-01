"""v5：修好的 ECC 仿射配准——判别眨眼帧嘴差 = 头动（旋转/缩放）还是真唇动。

对每对相邻帧：鼻颊锚区（避开眼嘴）估计仿射变换，整帧应用后量嘴区差。
同时量锚区自身残差作为对照。若仿射后眨眼邻域嘴差 → 基线，则嘴动=头动耦合。
"""

import asyncio
import os
import time

import cv2
import numpy as np
import websockets

URL = "ws://127.0.0.1:8765/ws"
DUR = 45.0
EX = (0.28, 0.72, 0.30, 0.48)
MX = (0.30, 0.70, 0.60, 0.94)
ANCHOR = (0.34, 0.66, 0.42, 0.68)


def cropf(img, box):
    x0, x1, y0, y1 = box
    h, w = img.shape
    return img[int(y0 * h):int(y1 * h), int(x0 * w):int(x1 * w)].astype(np.float32)


def diff(a, b):
    return float(np.abs(a - b).mean())


def ecc_affine(a, b):
    """b→a 的仿射估计；输入做轻度平滑。失败返回 None。"""
    ka = cv2.GaussianBlur(a, (5, 5), 0)
    kb = cv2.GaussianBlur(b, (5, 5), 0)
    warp = np.eye(2, 3, dtype=np.float32)
    try:
        cc, warp = cv2.findTransformECC(
            kb, ka, warp, cv2.MOTION_AFFINE,
            (cv2.TERM_CRITERIA_EPS | cv2.TERM_CRITERIA_COUNT, 100, 1e-6))
        return warp
    except cv2.error as exc:
        return None


async def capture():
    frames, t0 = [], time.monotonic()
    async with websockets.connect(URL, max_size=None, open_timeout=10) as ws:
        print(f"[v5] connected, {DUR:.0f}s ...", flush=True)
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
    print(f"[v5] {n} frames ({n / DUR:.1f} fps)", flush=True)

    eye, mraw, maff, ares, fails = [0.0], [0.0], [0.0], [0.0], 0
    for i in range(1, n):
        a, b = imgs[i], imgs[i - 1]
        h, w = a.shape
        eye.append(diff(cropf(a, EX), cropf(b, EX)))
        mraw.append(diff(cropf(a, MX), cropf(b, MX)))
        ca, cb = cropf(a, ANCHOR), cropf(b, ANCHOR)
        wmat = ecc_affine(ca, cb)
        if wmat is None:
            fails += 1
            maff.append(mraw[-1])
            ares.append(diff(ca, cb))
        else:
            bw = cv2.warpAffine(b, wmat, (w, h), flags=cv2.INTER_LINEAR,
                                borderMode=cv2.BORDER_REPLICATE)
            maff.append(diff(cropf(a, MX), cropf(bw, MX)))
            aw = cv2.warpAffine(b, wmat, (w, h), flags=cv2.INTER_LINEAR,
                                borderMode=cv2.BORDER_REPLICATE)
            ares.append(diff(cropf(a, ANCHOR), cropf(aw, ANCHOR)))

    eye, mraw, maff, ares = map(lambda v: np.array(v, np.float32),
                                (eye, mraw, maff, ares))
    thr = max(float(np.median(eye)) + 3 * float(np.std(eye)),
              float(np.median(eye)) * 4.0, 2.0)
    blink = (eye >= thr)
    blink[0] = False
    near = np.zeros(n, bool)
    for i in np.where(blink)[0]:
        near[max(0, i - 2):min(n, i + 7)] = True
    near[0] = False
    nr1 = near[1:]

    print(f"[v5] 眨眼帧 {int(blink.sum())} | ECC 失败 {fails}/{n - 1}", flush=True)
    for name, m in (("原始嘴差", mraw), ("仿射配准后嘴差", maff),
                    ("锚区残差(对照)", ares)):
        bm = float(m[1:][nr1].mean()) if nr1.any() else 0
        om = float(m[1:][~nr1].mean()) if (~nr1).any() else 0
        print(f"[v5] {name}: 眨眼邻域 {bm:.3f} / 其余 {om:.3f} "
              f"→ {bm / max(om, 1e-6):.2f}x", flush=True)


if __name__ == "__main__":
    main()
