# -*- coding: utf-8 -*-
"""分析采集帧：检测眨眼（眼区亮度/差分短脉冲）。"""
import glob
import os
import re

import cv2
import numpy as np

DIR = r"E:/ws-project/NextBot/scratch/probe_long"
files = sorted(glob.glob(os.path.join(DIR, "f*.jpg")))
ts = [float(re.search(r"_([0-9.]+)\.jpg", f).group(1)) for f in files]

# 眼区（渲染帧 512 坐标系）：x 0.30-0.70, y 0.44-0.58
# 对照区（嘴鼻）：x 0.38-0.62, y 0.58-0.72
def band(im, x0, x1, y0, y1):
    h, w = im.shape[:2]
    return im[int(y0*h):int(y1*h), int(x0*w):int(x1*w)]

eye_gray = []
mouth_gray = []
diff_eye = []
prev = None
for f in files:
    im = cv2.imread(f)
    g = cv2.cvtColor(im, cv2.COLOR_BGR2GRAY).astype(np.float32)
    e = band(g, 0.30, 0.70, 0.44, 0.58)
    m = band(g, 0.38, 0.62, 0.58, 0.72)
    eye_gray.append(float(e.mean()))
    mouth_gray.append(float(m.mean()))
    if prev is not None:
        pe = band(prev, 0.30, 0.70, 0.44, 0.58)
        diff_eye.append(float(np.abs(e - pe).mean()))
    else:
        diff_eye.append(0.0)
    prev = g

eye_gray = np.array(eye_gray)
diff_eye = np.array(diff_eye)
n = len(files)
print(f"frames={n}, span={ts[-1]-ts[0]:.1f}s, mean_fps={n/(ts[-1]-ts[0]):.1f}")
print(f"eye_gray mean={eye_gray.mean():.1f} std={eye_gray.std():.1f} min={eye_gray.min():.1f} max={eye_gray.max():.1f}")

# 眨眼检测：眼区亮度相对滑动中位数的偏移脉冲
med = np.median(eye_gray)
dev = eye_gray - med
# 用稳健阈值：MAD
mad = np.median(np.abs(dev - np.median(dev))) * 1.4826 + 1e-3
thr = max(2.5 * mad, 2.0)
hits = np.abs(dev) > thr
# 聚类成事件
events = []
i = 0
while i < n:
    if hits[i]:
        j = i
        while j + 1 < n and (hits[j+1] or (j+2 < n and hits[j+2])):
            j += 1
        dur = ts[j] - ts[i]
        events.append((ts[i], ts[j], float(np.abs(dev[i:j+1]).max())))
        i = j + 1
    else:
        i += 1
print(f"\n眼区亮度脉冲事件（阈值 {thr:.2f} 灰度）: {len(events)} 个")
for a, b, amp in events:
    print(f"  t={a:6.2f}s ~ {b:6.2f}s  时长 {b-a:4.2f}s  峰值 {amp:5.2f}")

# 眼区帧间差分脉冲（眨眼=眼区画面突变）
de_med = np.median(diff_eye)
de_mad = np.median(np.abs(diff_eye - de_med)) * 1.4826 + 1e-3
dthr = de_med + max(4 * de_mad, 1.0)
dhits = diff_eye > dthr
ev2 = []
i = 0
while i < n:
    if dhits[i]:
        j = i
        while j + 1 < n and dhits[j+1]:
            j += 1
        ev2.append((ts[i], ts[j], float(diff_eye[i:j+1].max())))
        i = j + 1
    else:
        i += 1
print(f"\n眼区差分脉冲事件（阈值 {dthr:.2f}）: {len(ev2)} 个")
for a, b, amp in ev2:
    print(f"  t={a:6.2f}s ~ {b:6.2f}s  时长 {b-a:4.2f}s  峰值 {amp:5.2f}")
