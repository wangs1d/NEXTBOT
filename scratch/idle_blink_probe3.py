"""空闲帧实机取证（v3，单脚本全内存）：嘴部跳动是否眨眼锁定 + 嘴部放大对比。"""

import asyncio
import os
import time

import cv2
import numpy as np
import websockets

URL = "ws://127.0.0.1:8765/ws"
DUR = 40.0
OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                   "scratch")
EX = (0.28, 0.72, 0.30, 0.48)   # 眼区
MX = (0.30, 0.70, 0.60, 0.94)   # 嘴区
ANCHOR = (0.36, 0.64, 0.46, 0.62)


def cropf(img, box):
    x0, x1, y0, y1 = box
    h, w = img.shape
    return img[int(y0 * h):int(y1 * h), int(x0 * w):int(x1 * w)].astype(np.float32)


def diff(a, b):
    return float(np.abs(a - b).mean())


async def capture():
    frames, t0 = [], time.monotonic()
    async with websockets.connect(URL, max_size=None, open_timeout=10) as ws:
        print(f"[v3] connected, {DUR:.0f}s ...", flush=True)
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
    print(f"[v3] {n} frames ({n / DUR:.1f} fps)", flush=True)

    def mouthz(im):
        h, w = im.shape
        c = im[int(MX[2] * h):int(MX[3] * h), int(MX[0] * w):int(MX[1] * w)]
        return cv2.resize(c, (420, int(c.shape[0] * 420 / c.shape[1])),
                          interpolation=cv2.INTER_CUBIC)

    def anch(im):
        h, w = im.shape
        return cv2.resize(im[int(ANCHOR[2] * h):int(ANCHOR[3] * h),
                             int(ANCHOR[0] * w):int(ANCHOR[1] * w)],
                          (128, 64)).astype(np.float32)

    eye, mraw, mreg = [0.0], [0.0], [0.0]
    for i in range(1, n):
        a, b = imgs[i], imgs[i - 1]
        eye.append(diff(cropf(a, EX), cropf(b, EX)))
        mraw.append(diff(cropf(a, MX), cropf(b, MX)))
        (dx, dy), _ = cv2.phaseCorrelate(anch(b), anch(a))
        M = np.float32([[1, 0, dx], [0, 1, dy]])
        h, w = b.shape
        bw = cv2.warpAffine(b, M, (w, h), flags=cv2.INTER_LINEAR,
                            borderMode=cv2.BORDER_REPLICATE)
        mreg.append(diff(cropf(a, MX), cropf(bw, MX)))

    eye, mraw, mreg = map(lambda v: np.array(v, np.float32), (eye, mraw, mreg))
    thr = max(float(np.median(eye)) + 3 * float(np.std(eye)),
              float(np.median(eye)) * 4.0, 2.0)
    blink = (eye >= thr)
    blink[0] = False
    near = np.zeros(n, bool)
    for i in np.where(blink)[0]:
        near[max(0, i - 2):min(n, i + 7)] = True
    near[0] = False

    print(f"[v3] 眨眼帧 {int(blink.sum())} 个", flush=True)
    m1, nr1 = mreg[1:], near[1:]
    print(f"[v3] 原始嘴差: 眨眼邻域 {float(mraw[near][1:].mean() if near[1:].any() else 0):.3f}"
          f" / 其余 {float(mraw[1:][~nr1].mean()):.3f}", flush=True)
    bm = float(m1[nr1].mean()) if nr1.any() else 0.0
    om = float(m1[~nr1].mean()) if (~nr1).any() else 0.0
    print(f"[v3] 配准后嘴差: 眨眼邻域 {bm:.3f} / 其余 {om:.3f} → {bm / max(om, 1e-6):.2f}x",
          flush=True)
    corr = float(np.corrcoef(eye[1:], mreg[1:])[0, 1])
    print(f"[v3] 眼动-配准后嘴动相关 {corr:+.3f}", flush=True)

    # TOP6 嘴动帧的放大对比
    diffs = mraw[1:]
    order = np.argsort(diffs)[::-1][:6]
    panels = []
    for k in order:
        i = int(k) + 1
        a, b = imgs[i - 1], imgs[i]
        (dx, dy), _ = cv2.phaseCorrelate(anch(b), anch(a))
        M = np.float32([[1, 0, dx], [0, 1, dy]])
        h, w = b.shape
        bw = cv2.warpAffine(b, M, (w, h), flags=cv2.INTER_LINEAR,
                            borderMode=cv2.BORDER_REPLICATE)
        ma, mb = mouthz(a), mouthz(bw)
        heat = np.clip(np.abs(mb.astype(np.float32) - ma.astype(np.float32)) * 6,
                       0, 255).astype(np.uint8)
        heat = cv2.applyColorMap(heat, cv2.COLORMAP_JET)
        heat = cv2.cvtColor(heat, cv2.COLOR_BGR2GRAY)
        for t, lab in ((ma, "prev"), (mb, "cur(reg)"), (heat, "diff x6")):
            cv2.putText(t, f"#{i} {lab}", (6, 20), cv2.FONT_HERSHEY_SIMPLEX,
                        0.55, (255, 255, 255), 1)
        row = np.concatenate([ma, mb, heat], 1)
        cv2.putText(row, f"frame#{i} mouth_diff={diffs[int(k)]:.2f} "
                         f"eye_diff={eye[i]:.1f} blink={bool(blink[i])}",
                    (6, row.shape[0] - 8), cv2.FONT_HERSHEY_SIMPLEX, 0.6,
                    (255, 255, 255), 1)
        panels.append(np.concatenate(
            [row, np.full((3, row.shape[1]), 40, np.uint8)], 0))
    if panels:
        p = os.path.join(OUT, "idle_mouth_zoom.png")
        cv2.imwrite(p, np.concatenate(panels, 0))
        print(f"[v3] 放大对比 {p}", flush=True)

    # 最强眨眼邻域整帧条带
    idx_b = np.where(blink)[0]
    if len(idx_b):
        pk = int(idx_b[np.argmax(eye[idx_b])])
        tiles = []
        for j in range(max(0, pk - 3), min(n, pk + 7)):
            im = imgs[j]
            h, w = im.shape
            c = im[int(0.28 * h):int(0.96 * h), int(0.25 * w):int(0.75 * w)]
            t = cv2.resize(c, (240, int(c.shape[0] * 240 / c.shape[1])),
                           interpolation=cv2.INTER_CUBIC)
            cv2.putText(t, f"#{j} e={eye[j]:.0f} m={mraw[j]:.1f}", (4, 14),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.4, (0, 255, 255), 1)
            tiles.append(np.concatenate(
                [t, np.zeros((t.shape[0], 2), np.uint8)], 1))
        strip = np.concatenate(tiles, 1)
        lab = np.zeros((26, strip.shape[1]), np.uint8)
        cv2.putText(lab, f"blink peak #{pk}", (6, 18), cv2.FONT_HERSHEY_SIMPLEX,
                    0.55, (255, 255, 255), 1)
        p = os.path.join(OUT, "idle_probe_strip.png")
        cv2.imwrite(p, np.concatenate([lab, strip], 0))
        print(f"[v3] 条带 {p}", flush=True)


if __name__ == "__main__":
    main()
