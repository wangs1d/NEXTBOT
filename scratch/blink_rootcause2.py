"""眨眼带嘴角·根因定位第二轮：冻结全部空闲层，隔离"眼部 kp → 嘴部"传导。

第一轮（blink_rootcause.py）确认：
  - v2 后唇 exp 恒 0（a3 眼掩码挡死眨眼表唇分量）→ exp 路径无罪；
  - 但像素 A-B 差被头姿随机游走污染（两 variant 轨迹独立），kp 记录也被
    后跑的 variant 覆盖。

本轮：表情基/唇姿漂移/扫视/头姿游走/呼吸全部冻结为常量，A=眨眼序列、
B=全睁序列，两者逐帧输入只差眼部 kp。嘴部 kp 或像素出现任何 A-B 差，
只能来自 StitchNetwork（MLP 全 kp 输入）或解码器生成耦合。

用法：
    D:/miniconda3/envs/stable-makeup/python.exe -I scratch/blink_rootcause2.py
"""

import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
ATS = os.path.join(ROOT, "avatar-talk-service")
sys.path.insert(0, ATS)
sys.path.insert(0, os.path.join(ATS, "engine"))
sys.path.insert(0, os.path.join(ATS, "scripts"))
sys.path.insert(0, r"D:\Ditto\repo")

import cv2
import numpy as np

IMG = sys.argv[1] if len(sys.argv) > 1 else r"D:\Ditto\repo\example\image.png"
OUT = os.path.join(ROOT, "scratch")
N_BLINK = 15
N_TAIL = 3
N_FRAMES = N_BLINK + N_TAIL
MX0, MX1, MY0, MY1 = 0.30, 0.70, 0.60, 0.94
LIP_KP = [6, 12, 14, 17, 19, 20]
EYE_KP = [11, 13, 15, 16, 18]


def main():
    from ditto_engine import DittoEngine
    import core.atomic_components.motion_stitch as ms

    engine = DittoEngine(IMG, max_dim=1024, steps=50, pose_alpha=1.0,
                         gesture_gain=1.0, use_graph=False, dec_size=64,
                         jpeg_quality=88)

    rec = {"net_in": [], "net_out": [], "cm_out": []}

    _orig_cm = ms.ctrl_motion

    def _rec_cm(x_d_info, **kwargs):
        out = _orig_cm(x_d_info, **kwargs)
        rec["cm_out"].append(np.array(out["exp"], copy=True))
        return out

    ms.ctrl_motion = _rec_cm

    class _NetProxy:
        def __init__(self, inner):
            self.inner = inner

        def __call__(self, kp_source, kp_driving):
            rec["net_in"].append(np.array(kp_driving, copy=True))
            pred = self.inner(kp_source, kp_driving)
            rec["net_out"].append(np.array(pred, copy=True))
            return pred

    engine.stitch.stitch_net = _NetProxy(engine.stitch.stitch_net)

    # ── 掩码可视化：钉成眨眼行强制触发校准，存掩码叠加图 ───────
    engine.stitch.delta_eye_idx_list = [0, 7, 7]
    engine.reset_stream(keep_pose=False)
    engine.set_listening(False)
    engine._idle_eye_idx = lambda: 1
    f_probe = engine.render_idle(0.0)
    mh, mw = f_probe.shape[:2]
    print(f"[rc2] 探针帧 {mw}x{mh} 掩码={'就绪' if engine._blink_mouth_mask is not None else '未构建'}",
          flush=True)
    if engine._blink_mouth_mask is not None:
        overlay = (f_probe * (1.0 - engine._blink_mouth_mask * 0.55)).astype(np.uint8)
        cv2.imwrite(os.path.join(OUT, "blink_mask_overlay.png"),
                    cv2.cvtColor(overlay, cv2.COLOR_RGB2BGR))
        print("[rc2] 掩码叠加图 scratch/blink_mask_overlay.png", flush=True)

    # ── 冻结全部空闲层：只留中性运动 + 眨眼表 ──────────────────
    engine._idle_ensure = lambda t: None          # 呼吸/调度不再推进
    engine._breath_phase = 0.0
    engine._idle_pose = lambda t: {"delta_yaw": 0.0, "delta_pitch": 0.0,
                                   "delta_roll": 0.0}
    engine._listening_pose = engine._idle_pose
    engine._idle_expr = lambda t: None            # 表情基关
    engine._listening_expr = lambda t: None
    engine._lip_posture = lambda t: None          # 唇姿漂移关
    engine._saccade_exp = lambda: None            # 扫视关
    engine._advance_saccade = lambda t: None

    def run_variant(seq):
        for buf in rec.values():
            buf.clear()
        counter = {"i": 0}
        engine.stitch.delta_eye_idx_list = list(seq)
        engine.reset_stream(keep_pose=False)
        engine.set_listening(False)
        engine._idle_eye_idx = lambda: counter["i"]
        frames = []
        for i in range(len(seq)):
            counter["i"] = i
            frames.append(engine.render_idle(i * 0.04))   # 固定时钟，轨迹可复现
        return frames, {k: [np.array(x, copy=True) for x in v]
                        for k, v in rec.items()}

    seq_blink = list(range(N_BLINK)) + [0] * N_TAIL
    seq_open = [0] * N_FRAMES
    fa, ra = run_variant(seq_blink)
    fb, rb = run_variant(seq_open)

    def mouth_diffs(frames):
        h, w = frames[0].shape[:2]
        x0, x1, y0, y1 = int(MX0 * w), int(MX1 * w), int(MY0 * h), int(MY1 * h)
        g0 = cv2.cvtColor(frames[0][y0:y1, x0:x1], cv2.COLOR_RGB2GRAY).astype(np.float32)
        return [float(np.abs(cv2.cvtColor(f[y0:y1, x0:x1], cv2.COLOR_RGB2GRAY)
                             .astype(np.float32) - g0).mean()) for f in frames]

    def face_diffs(frames):
        g0 = cv2.cvtColor(frames[0], cv2.COLOR_RGB2GRAY).astype(np.float32)
        return [float(np.abs(cv2.cvtColor(f, cv2.COLOR_RGB2GRAY)
                             .astype(np.float32) - g0).mean()) for f in frames]

    def kp_row_diff(buf_a, buf_b):
        """A、B 同 row 的 kp 差（二者只应差眼部）。返回 (唇kp, 眼kp) 最大欧氏距。"""
        out = []
        for xa, xb in zip(buf_a, buf_b):
            ka = np.asarray(xa).reshape(-1, 3)
            kb = np.asarray(xb).reshape(-1, 3)
            d = np.linalg.norm(ka - kb, axis=1)
            out.append((float(d[LIP_KP].max()), float(d[EYE_KP].max())))
        return out

    da, db = mouth_diffs(fa), mouth_diffs(fb)
    fa_face, fb_face = face_diffs(fa), face_diffs(fb)
    din = kp_row_diff(ra["net_in"], rb["net_in"])
    dout = kp_row_diff(ra["net_out"], rb["net_out"])

    print("\n[rc2] row | 嘴像素A  嘴像素B  A-B差 | 全脸A-B差 | net入唇差 net入眼差 | net出唇差 net出眼差",
          flush=True)
    for i in range(N_FRAMES):
        print(f"[rc2] {i:3d} | {da[i]:6.3f} {db[i]:6.3f} {da[i]-db[i]:+7.3f} | "
              f"{fa_face[i]-fb_face[i]:+7.3f} | "
              f"{din[i][0]:8.5f} {din[i][1]:8.5f} | "
              f"{dout[i][0]:8.5f} {dout[i][1]:8.5f}", flush=True)

    pk = int(np.argmax([da[i] - db[i] for i in range(N_FRAMES)]))
    lip_in = max(din[i][0] for i in range(N_FRAMES))
    lip_out = max(dout[i][0] for i in range(N_FRAMES))
    eye_out = max(dout[i][1] for i in range(N_FRAMES))
    print(f"\n[rc2] 结论：嘴像素 A-B 峰值差 row{pk} = {da[pk]-db[pk]:+.3f}", flush=True)
    print(f"[rc2] 唇 kp A-B 最大差：stitch_net 入口 {lip_in:.5f} / 出口 {lip_out:.5f}"
          f"（眼 kp 出口 {eye_out:.5f} 对照）", flush=True)
    print(f"[rc2] 判读：入唇差≈0 且出唇差显著 → StitchNetwork 耦合；"
          f"入唇差也显著 → exp/ctrl 路径；kp 全 0 但像素差 → 解码器生成耦合", flush=True)

    # 可视化：峰值行 A/B 嘴部放大对比 + A-B 差异热力图（整帧）
    try:
        np.save(os.path.join(OUT, "blink_rc2_frames.npy"),
                np.stack(fa + fb, 0))
        h, w = fa[0].shape[:2]
        x0, x1, y0, y1 = int(MX0 * w), int(MX1 * w), int(MY0 * h), int(MY1 * h)
        ca = fa[pk][y0:y1, x0:x1]
        cb = fb[pk][y0:y1, x0:x1]
        s = 2.0
        ta = cv2.resize(ca, (int((x1 - x0) * s), int((y1 - y0) * s)),
                        interpolation=cv2.INTER_CUBIC)
        tb = cv2.resize(cb, ta.shape[1::-1], interpolation=cv2.INTER_CUBIC)
        cv2.putText(ta, f"row{pk} blink", (6, 22), cv2.FONT_HERSHEY_SIMPLEX,
                    0.6, (255, 255, 0), 2)
        cv2.putText(tb, f"row{pk} open ", (6, 22), cv2.FONT_HERSHEY_SIMPLEX,
                    0.6, (0, 255, 255), 2)
        diff = np.abs(fa[pk].astype(np.float32) - fb[pk].astype(np.float32)).mean(2)
        heat = np.clip(diff * 8, 0, 255).astype(np.uint8)
        heat = cv2.applyColorMap(heat, cv2.COLORMAP_JET)
        cv2.putText(heat, f"A-B diff x8  max={diff.max():.0f}", (6, 22),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.6, (255, 255, 255), 2)
        full = cv2.resize(fa[pk], (w // 2, h // 2), interpolation=cv2.INTER_AREA)
        panel = np.concatenate([full,
                                cv2.resize(heat, (w // 2, h // 2),
                                           interpolation=cv2.INTER_AREA)], 1)
        top = np.concatenate([ta, tb], 1)
        tw = ta.shape[1] * 2
        top = cv2.resize(top, (w, top.shape[0] * w // tw), interpolation=cv2.INTER_AREA)
        panel = np.concatenate([panel, top], 0)
        path = os.path.join(OUT, "blink_rootcause2_peak.png")
        cv2.imwrite(path, cv2.cvtColor(panel, cv2.COLOR_RGB2BGR))
        print(f"[rc2] 峰值行对比+热力图 {path}", flush=True)
    except Exception as exc:  # noqa: BLE001
        import traceback
        traceback.print_exc()
        print(f"[rc2] 可视化失败: {exc}", flush=True)


if __name__ == "__main__":
    main()
