"""从对比视频里抽关键帧拼成对照图，便于肉眼验收。

用法：
    python scripts/idle_liveness_frames.py [old|new] [秒数,逗号分隔]

输出：scratch/idle_frames_<mode>.png（横向拼接，带时间标签）
"""

import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)

import cv2
import numpy as np

OUT_DIR = os.path.abspath(os.path.join(ROOT, "..", "scratch"))


def grab(video: str, times, crop_face=True):
    cap = cv2.VideoCapture(video)
    if not cap.isOpened():
        raise SystemExit(f"无法打开 {video}")
    fps = cap.get(cv2.CAP_PROP_FPS) or 25.0
    frames = []
    for t in times:
        cap.set(cv2.CAP_PROP_POS_FRAMES, int(t * fps))
        ok, img = cap.read()
        if not ok:
            continue
        if crop_face:
            h, w = img.shape[:2]
            # 头部区域：上 60%，左右居中 70%
            img = img[int(h * 0.02):int(h * 0.62), int(w * 0.15):int(w * 0.85)]
        img = cv2.resize(img, (360, 360))
        cv2.putText(img, f"{t:.0f}s", (10, 32), cv2.FONT_HERSHEY_SIMPLEX,
                    1.0, (0, 0, 0), 5, cv2.LINE_AA)
        cv2.putText(img, f"{t:.0f}s", (10, 32), cv2.FONT_HERSHEY_SIMPLEX,
                    1.0, (255, 255, 255), 2, cv2.LINE_AA)
        frames.append(img)
    cap.release()
    return frames


def main():
    mode = sys.argv[1] if len(sys.argv) > 1 else "new"
    times = ([float(x) for x in sys.argv[2].split(",")]
             if len(sys.argv) > 2 else [0, 20, 60, 106, 110, 135, 195, 225])
    video = os.path.join(OUT_DIR, f"idle_liveness_{mode}.mp4")
    frames = grab(video, times)
    if not frames:
        raise SystemExit("没有取到帧")
    while len(frames) % 4:
        frames.append(np.zeros_like(frames[0]))
    rows = [np.hstack(frames[i:i + 4]) for i in range(0, len(frames), 4)]
    sheet = np.vstack(rows)
    out = os.path.join(OUT_DIR, f"idle_frames_{mode}.png")
    cv2.imwrite(out, sheet)
    print(out)


if __name__ == "__main__":
    main()
