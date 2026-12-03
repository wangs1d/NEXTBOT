"""量化回神事件的「可见幅度」：比较回神前后画面中头部的实际位移。

判定标准（像素，按头像尺寸归一）：
  < 8px  ：几乎看不出来（等于没做）
  8-25px ：可察觉
  > 25px ：明显

用法：python scripts/idle_return_visibility.py [事件秒数,逗号分隔]
"""

import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import cv2
import numpy as np

OUT_DIR = os.path.abspath(os.path.join(ROOT, "..", "scratch"))
VIDEO = os.path.join(OUT_DIR, "idle_liveness_new.mp4")


def gray_at(cap, t, fps):
    cap.set(cv2.CAP_PROP_POS_FRAMES, max(0, int(t * fps)))
    ok, img = cap.read()
    if not ok:
        return None
    h, w = img.shape[:2]
    # 只取脸部区域：排除背景与文字
    face = img[int(h * 0.12):int(h * 0.55), int(w * 0.22):int(w * 0.78)]
    return cv2.cvtColor(face, cv2.COLOR_BGR2GRAY)


def shift_px(a, b):
    """用相位相关估计 b 相对 a 的平移（像素）。"""
    a = np.float32(a)
    b = np.float32(b)
    win = cv2.createHanningWindow((a.shape[1], a.shape[0]), cv2.CV_32F)
    (dx, dy), _ = cv2.phaseCorrelate(a, b, win)
    return abs(dx), abs(dy)


def main():
    events = ([float(x) for x in sys.argv[1].split(",")]
              if len(sys.argv) > 1 else [120.1, 190.7, 320.4])
    cap = cv2.VideoCapture(VIDEO)
    if not cap.isOpened():
        raise SystemExit(f"无法打开 {VIDEO}")
    fps = cap.get(cv2.CAP_PROP_FPS) or 25.0
    print(f"{'事件':>8} {'前2s→后2s 位移(px)':>26} {'判定':>10}")
    for ev in events:
        before = gray_at(cap, ev - 2.0, fps)
        after = gray_at(cap, ev + 2.0, fps)
        if before is None or after is None:
            continue
        dx, dy = shift_px(before, after)
        mag = float(np.hypot(dx, dy))
        verdict = "几乎看不出" if mag < 8 else ("可察觉" if mag < 25 else "明显")
        print(f"{ev:>8.1f} {f'{dx:.1f}, {dy:.1f} (合 {mag:.1f})':>26} {verdict:>10}")
    # 对照组：同一段里随机两个时刻（回神之外的常态位移）
    print(f"\n{'对照(非事件)':>10} {'位移(px)':>20}")
    for a, b in [(60.0, 62.0), (80.0, 82.0), (250.0, 252.0)]:
        g1, g2 = gray_at(cap, a, fps), gray_at(cap, b, fps)
        if g1 is None or g2 is None:
            continue
        dx, dy = shift_px(g1, g2)
        print(f"{a:>10.0f} {float(np.hypot(dx, dy)):>20.1f}")
    cap.release()


if __name__ == "__main__":
    main()
