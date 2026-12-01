"""放大看：嘴动 TOP 帧与它前一帧的嘴部 6x 放大对比（prev / 配准后 / 差异热区）。"""

import os

import cv2
import numpy as np

PROBE = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
                     "scratch", "idle_probe")
OUT = os.path.dirname(PROBE)
MX0, MX1, MY0, MY1 = 0.30, 0.70, 0.60, 0.94
ANCHOR = (0.36, 0.64, 0.46, 0.62)


def main():
    files = sorted(f for f in os.listdir(PROBE) if f.endswith(".jpg"))
    imgs = []
    for f in files:
        im = cv2.imread(os.path.join(PROBE, f), cv2.IMREAD_GRAYSCALE)
        if im is not None:
            imgs.append(im)
    print(f"[zoom] {len(imgs)} frames")
    if len(imgs) < 5:
        return

    def mouth(im):
        h, w = im.shape
        c = im[int(MY0 * h):int(MY1 * h), int(MX0 * w):int(MX1 * w)]
        return cv2.resize(c, (420, int(c.shape[0] * 420 / c.shape[1])),
                          interpolation=cv2.INTER_CUBIC)

    def anchor_arr(im):
        h, w = im.shape
        return cv2.resize(im[int(ANCHOR[2] * h):int(ANCHOR[3] * h),
                             int(ANCHOR[0] * w):int(ANCHOR[1] * w)],
                          (128, 64)).astype(np.float32)

    def m_diff(a, b):
        return float(np.abs(a.astype(np.float32) - b.astype(np.float32)).mean())

    diffs = [m_diff(mouth(imgs[i]), mouth(imgs[i - 1]))
             for i in range(1, len(imgs))]
    order = np.argsort(diffs)[::-1][:6]
    panels = []
    for k in order:
        i = int(k) + 1
        a, b = imgs[i - 1], imgs[i]
        (dx, dy), _ = cv2.phaseCorrelate(anchor_arr(b), anchor_arr(a))
        M = np.float32([[1, 0, dx], [0, 1, dy]])
        h, w = b.shape
        bw = cv2.warpAffine(b, M, (w, h), flags=cv2.INTER_LINEAR,
                            borderMode=cv2.BORDER_REPLICATE)
        ma, mb = mouth(a), mouth(bw)
        heat = np.clip(np.abs(mb.astype(np.float32) - ma.astype(np.float32)) * 6,
                       0, 255).astype(np.uint8)
        heat = cv2.applyColorMap(heat, cv2.COLORMAP_JET)
        heat = cv2.cvtColor(heat, cv2.COLOR_BGR2GRAY)
        for t, lab in ((ma, "prev"), (mb, "cur(reg)"), (heat, "diff x6")):
            cv2.putText(t, f"#{i} {lab}", (6, 20), cv2.FONT_HERSHEY_SIMPLEX,
                        0.55, (255, 255, 255), 1)
        row = np.concatenate([ma, mb, heat], 1)
        cv2.putText(row, f"frame#{i} raw_mouth_diff={diffs[int(k)]:.2f}",
                    (6, row.shape[0] - 8), cv2.FONT_HERSHEY_SIMPLEX,
                    0.6, (255, 255, 255), 1)
        panels.append(np.concatenate(
            [row, np.full((3, row.shape[1]), 40, np.uint8)], 0))
    if panels:
        allp = np.concatenate(panels, 0)
        p = os.path.join(OUT, "idle_mouth_zoom.png")
        cv2.imwrite(p, allp)
        print(f"[zoom] {p}  ({len(panels)} 组：左=前一帧嘴 中=当前帧(配准) 右=差异热区)")


if __name__ == "__main__":
    main()
