"""决定性 A/B：空闲层全开（与实机一致），眨眼是唯一变量。

A：眨眼表正常（在 t=60 帧处排一次普通眨眼）
B：眨眼表全零（不眨眼）
两 variant：同引擎、同随机种子、同钉死时钟（t=i*0.04）、同头姿/表情/唇姿/
微表情库轨迹（这些层不依赖眼状态，随机消费序列一致）。扫视后强排眨眼
(_jump_to_next_blink) 置空，眨眼时刻由脚本钉死。

判读：眨眼窗口内 A-B 嘴区差 ≈0 → 嘴动非眨眼带来（实机为扫视/头动共时）；
显著 >0 → 眨眼增量在组合条件下带动嘴部。

用法：D:/miniconda3/envs/stable-makeup/python.exe -I scratch/idle_blink_ab.py
"""

import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ATS = os.path.join(ROOT, "avatar-talk-service")
sys.path.insert(0, ATS)
sys.path.insert(0, os.path.join(ATS, "engine"))
sys.path.insert(0, r"D:\Ditto\repo")

import cv2
import numpy as np

IMG = r"D:\Ditto\repo\example\image.png"
OUT = os.path.join(ROOT, "scratch")
MX0, MX1, MY0, MY1 = 0.30, 0.70, 0.60, 0.94
EX0, EX1, EY0, EY1 = 0.28, 0.72, 0.30, 0.48
N_PRE = 60      # 眨眼前静置帧
N_BLINK = 10    # 眨眼波形帧（提速后 n_fast=8，取 10 覆盖）
N_POST = 30     # 眨眼后
N_TOTAL = N_PRE + N_BLINK + N_POST


class FakeClock:
    """代理真 time 模块，只劫持 monotonic()（其余 time.* 透传）。"""

    def __init__(self, real):
        self._real = real
        self.t = 1000.0

    def monotonic(self):
        return self.t

    def __getattr__(self, name):
        return getattr(self._real, name)


def main():
    import random
    import time as _time
    import ditto_engine as de

    fake = FakeClock(_time)
    de.time = fake   # render_idle 内 _force_blink_at 检查用 time.monotonic()

    engine = de.DittoEngine(IMG, max_dim=1024, steps=50, pose_alpha=1.0,
                            gesture_gain=1.0, use_graph=False, dec_size=64,
                            jpeg_quality=88)
    n_fast = len(getattr(engine.stitch, "delta_eye_arr", []))
    print(f"[ab] 表长 n_fast={n_fast}", flush=True)

    def run_variant(blink_on: bool):
        random.seed(20260301)
        fake.t = 1000.0
        if blink_on:
            seq = [0] * N_PRE + list(range(min(8, n_fast))) + [0] * (N_BLINK - 8) \
                + [0] * N_POST
        else:
            seq = [0] * N_TOTAL
        engine.stitch.delta_eye_idx_list = seq
        engine._jump_to_next_blink = lambda: None
        engine.reset_stream(keep_pose=False)
        engine.set_listening(False)
        counter = {"i": 0}
        engine._idle_eye_idx = lambda: counter["i"]
        frames = []
        for i in range(N_TOTAL):
            counter["i"] = i
            fake.t = 1000.0 + i * 0.04
            frames.append(engine.render_idle(fake.t))
        return frames

    print("[ab] 渲染 A（有眨眼）...", flush=True)
    fa = run_variant(True)
    print("[ab] 渲染 A2（复现性基线）...", flush=True)
    fa2 = run_variant(True)
    print("[ab] 渲染 B（无眨眼）...", flush=True)
    fb = run_variant(False)

    def mouth_diff(a, b):
        h, w = a.shape[:2]
        ca = a[int(MY0 * h):int(MY1 * h), int(MX0 * w):int(MX1 * w)]
        cb = b[int(MY0 * h):int(MY1 * h), int(MX0 * w):int(MX1 * w)]
        return float(np.abs(ca.astype(np.float32) - cb.astype(np.float32)).mean())

    def eye_diff(a, b):
        h, w = a.shape[:2]
        ca = a[int(EY0 * h):int(EY1 * h), int(EX0 * w):int(EX1 * w)]
        cb = b[int(EY0 * h):int(EY1 * h), int(EX0 * w):int(EX1 * w)]
        return float(np.abs(ca.astype(np.float32) - cb.astype(np.float32)).mean())

    def full_diff(a, b):
        return float(np.abs(a.astype(np.float32) - b.astype(np.float32)).mean())

    md = [mouth_diff(fa[i], fb[i]) for i in range(N_TOTAL)]
    ed = [eye_diff(fa[i], fb[i]) for i in range(N_TOTAL)]
    blink_win = range(N_PRE, N_PRE + N_BLINK)
    pre_win = range(10, N_PRE)
    post_win = range(N_PRE + N_BLINK, N_TOTAL)
    print(f"[ab] 眼差 眨眼窗峰值 {max(ed[i] for i in blink_win):.2f}（应显著）",
          flush=True)
    print(f"[ab] 嘴差 眨眼窗均值 {np.mean([md[i] for i in blink_win]):.4f} "
          f"峰值 {max(md[i] for i in blink_win):.4f} | "
          f"眨眼前均值 {np.mean([md[i] for i in pre_win]):.4f} | "
          f"眨眼后均值 {np.mean([md[i] for i in post_win]):.4f}", flush=True)

    # 复现性：A1 vs A2 逐帧全帧差（应≈0，否则系统非确定，A/B 无效）
    rep = [full_diff(fa[i], fa2[i]) for i in range(N_TOTAL)]
    print(f"[ab] 复现性 A1-A2 全帧差: 均值 {np.mean(rep):.4f} "
          f"峰值 {max(rep):.4f}", flush=True)
    onset = next((i for i, v in enumerate(rep) if v > 0.02), None)
    print(f"[ab] A1-A2 发散起点帧: {onset}（>0.02 阈值）", flush=True)
    print("[ab] A1-A2 逐帧: " + " ".join(f"{i}:{v:.2f}" for i, v in enumerate(rep)),
          flush=True)

    # 发散定位：A-B 全帧差在若干关键时刻的值
    for i in (0, N_PRE - 5, N_PRE, N_PRE + 4, N_PRE + N_BLINK,
              N_PRE + N_BLINK + 5, N_PRE + N_BLINK + 15, N_TOTAL - 1):
        print(f"[ab] frame{i:3d}: 全帧差 {full_diff(fa[i], fb[i]):.4f} "
              f"眼差 {ed[i]:.3f} 嘴差 {md[i]:.4f}", flush=True)

    # 峰值帧 A-B 全帧差异热力图
    pk = int(np.argmax(md))
    heat = np.abs(fa[pk].astype(np.float32) - fb[pk].astype(np.float32)).mean(2)
    hm = np.clip(heat * 8, 0, 255).astype(np.uint8)
    hm = cv2.applyColorMap(hm, cv2.COLORMAP_JET)
    cv2.putText(hm, f"A-B frame{pk} mouth={md[pk]:.4f} eye={ed[pk]:.2f}",
                (6, 22), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 2)
    p = os.path.join(OUT, "idle_blink_ab_diff.png")
    cv2.imwrite(p, hm)
    print(f"[ab] 热力图 {p}", flush=True)


if __name__ == "__main__":
    main()
