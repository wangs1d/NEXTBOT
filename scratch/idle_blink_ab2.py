"""机理验证 + 修复验证：抽帧采样下眨眼带动中脸形变，kp 钉扎能否消除。

模拟实机 9fps 交付：眨眼 8 行波形只交付 0/3/6 行（每步眼位移 ~3 倍）。
三个 variant（同一引擎，空闲层冻结，时钟钉死）：
  A step   ：交付行 [0,3,6]（现行为）
  B pin    ：交付行 [0,3,6]，但 stitch 输出 kp 的非眼关键点替换为行 0（无眨眼）值
  C open   ：全行 0 参照
量：各 variant 相对 C 的嘴区差 / 脸颊锚区差 / 眼区差。
判读：A 相对 C 的嘴差显著 → 机理成立；B 嘴差塌到 ~0 → 修复有效。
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
MX = (0.30, 0.70, 0.60, 0.94)
EX = (0.28, 0.72, 0.30, 0.48)
ANCH = (0.34, 0.66, 0.42, 0.68)
EYE_KP = [11, 13, 15, 16, 18]
N_TAIL = 6


def region_diff(a, b, box):
    x0, x1, y0, y1 = box
    h, w = a.shape[:2]
    ca = a[int(y0 * h):int(y1 * h), int(x0 * w):int(x1 * w)].astype(np.float32)
    cb = b[int(y0 * h):int(y1 * h), int(x0 * w):int(x1 * w)].astype(np.float32)
    return float(np.abs(ca - cb).mean())


def main():
    import ditto_engine as de
    engine = de.DittoEngine(IMG, max_dim=1024, steps=50, pose_alpha=1.0,
                            gesture_gain=1.0, use_graph=False, dec_size=64,
                            jpeg_quality=88)

    # 冻结全部空闲层（同 rootcause2）
    engine._idle_ensure = lambda t: None
    engine._breath_phase = 0.0
    engine._idle_pose = lambda t: {"delta_yaw": 0.0, "delta_pitch": 0.0,
                                   "delta_roll": 0.0}
    engine._listening_pose = engine._idle_pose
    engine._idle_expr = lambda t: None
    engine._listening_expr = lambda t: None
    engine._lip_posture = lambda t: None
    engine._saccade_exp = lambda: None
    engine._advance_saccade = lambda t: None
    engine._jump_to_next_blink = lambda: None

    n_fast = 8
    # 模拟 9fps 抽帧：25fps 行 0..7 中只交付 0,3,6，再补 2 帧睁眼
    delivered_rows = [0, 3, 6] + [0] * N_TAIL
    schedule = delivered_rows[:]   # lst[p] = row
    zero_lst = [0] * len(schedule)

    # 简化：统一走「手工调 stitch + _render_hi」路径，避免状态差异
    def render_seq(pin: bool):
        engine.reset_stream(keep_pose=False)
        engine.set_listening(False)
        x_s_info = engine.source_info["x_s_info_lst"][0]
        frames = []
        for row in delivered_rows:
            neutral = engine._neutral_motion()
            if pin:
                engine.stitch.delta_eye_idx_list = zero_lst
                engine.stitch.idx = 0
                _, xd_open = engine.stitch(x_s_info, neutral)
                engine.stitch.delta_eye_idx_list = schedule
                engine.stitch.idx = schedule.index(row)
                _, xd_blink = engine.stitch(x_s_info, neutral)
                mixed = xd_blink.copy()
                mo = xd_open.reshape(-1, 3)
                mm = mixed.reshape(-1, 3)
                for k in range(mm.shape[0]):
                    if k not in EYE_KP:
                        mm[k] = mo[k]
                frames.append(engine._render_hi(engine.stitch.x_s,
                                                mixed))
            else:
                engine.stitch.delta_eye_idx_list = schedule
                engine.stitch.idx = schedule.index(row)
                xs, xd = engine.stitch(x_s_info, neutral)
                frames.append(engine._render_hi(xs, xd))
        return frames

    print("[ab2] 渲染 A（现行为：抽帧交付眨眼）...", flush=True)
    fa = render_seq(False)
    print("[ab2] 渲染 B（非眼 kp 钉扎）...", flush=True)
    fb = render_seq(True)
    print("[ab2] 渲染 C（全睁参照）...", flush=True)

    # C：schedule 全 0
    schedule_zero = [0] * len(delivered_rows)
    engine.reset_stream(keep_pose=False)
    engine.set_listening(False)
    x_s_info = engine.source_info["x_s_info_lst"][0]
    fc = []
    for _ in delivered_rows:
        neutral = engine._neutral_motion()
        engine.stitch.delta_eye_idx_list = schedule_zero
        engine.stitch.idx = 0
        xs, xd = engine.stitch(x_s_info, neutral)
        fc.append(engine._render_hi(xs, xd))

    for name, f in (("A 现行为", fa), ("B kp钉扎", fb)):
        md = [region_diff(f[i], fc[i], MX) for i in range(len(f))]
        ed = [region_diff(f[i], fc[i], EX) for i in range(len(f))]
        ad = [region_diff(f[i], fc[i], ANCH) for i in range(len(f))]
        print(f"[ab2] {name}: 嘴差 {['%.2f' % v for v in md]} "
              f"| 锚差 {['%.2f' % v for v in ad]} "
              f"| 眼差 {['%.2f' % v for v in ed]}", flush=True)
        print(f"[ab2] {name}: 眨眼交付段(row0,3,6) 嘴差均值 "
              f"{np.mean(md[:3]):.3f} 峰值 {max(md[:3]):.3f}", flush=True)

    # 对比条带：A/B/C 嘴部
    tiles = []
    for tag, f in (("A", fa), ("B", fb), ("C", fc)):
        for i in range(3):
            im = f[i]
            h, w = im.shape[:2]
            c = im[int(MX[2] * h):int(MX[3] * h), int(MX[0] * w):int(MX[1] * w)]
            t = cv2.resize(c, (260, int(c.shape[0] * 260 / c.shape[1])),
                           interpolation=cv2.INTER_CUBIC)
            cv2.putText(t, f"{tag} step{i}", (4, 16), cv2.FONT_HERSHEY_SIMPLEX,
                        0.45, (0, 255, 255), 1)
            tiles.append(np.concatenate(
                [t, np.zeros((t.shape[0], 2), np.uint8)], 1))
    strip = np.concatenate(tiles, 1)
    p = os.path.join(OUT, "idle_blink_ab2_strip.png")
    cv2.imwrite(p, cv2.cvtColor(strip, cv2.COLOR_RGB2BGR))
    print(f"[ab2] 条带 {p}", flush=True)


if __name__ == "__main__":
    main()
