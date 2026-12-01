"""眨眼带嘴角·真语义根因定位（本机官方 stitch，无任何 patch）。

与 diag_blink_mouth.py 的区别：那个脚本 ADDITIVE=1 monkey-patch 了 stitch
成全维叠加（镜像另一台机器的语义），只对那台机器成立。本机 D:\Ditto\repo
是纯官方代码，__call__ 走 v2 + a3 眼部掩码——眨眼表唇分量是死权重。本脚本
在真语义下逐层测量"眨眼锁定"的嘴部位移来自哪一层：

  层1 exp 路径   ：_fix_exp_for_x_d_info_v2 / ctrl_motion 前后的 exp 唇分量
  层2 kp 路径    ：stitch_net(StitchingNetwork MLP) 输入/输出的嘴角 kp
  层3 像素路径   ：解码后嘴部裁剪的逐帧位移

方法：A=钉死眨眼序列（row0..14+睁眼尾），B=全睁序列（row0 恒定），同墙钟
先后各渲 18 帧；两 variant 各自相对自己 frame0 求差再相减，墙钟漂移抵消，
剩下的就是眨眼锁定分量。

用法：
    D:/miniconda3/envs/stable-makeup/python.exe -I scratch/blink_rootcause.py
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

IMG = r"D:\Ditto\repo\example\image.png"
OUT = os.path.join(ROOT, "scratch")
N_BLINK = 15
N_TAIL = 3
N_FRAMES = N_BLINK + N_TAIL
# 嘴部裁剪框（同 diag_blink_mouth.py）
MX0, MX1, MY0, MY1 = 0.30, 0.70, 0.60, 0.94
LIP_KP = [6, 12, 14, 17, 19, 20]
EYE_KP = [11, 13, 15, 16, 18]


def main():
    from ditto_engine import DittoEngine
    import core.atomic_components.motion_stitch as ms

    engine = DittoEngine(IMG, max_dim=1024, steps=50, pose_alpha=1.0,
                         gesture_gain=1.0, use_graph=False, dec_size=64,
                         jpeg_quality=88)

    # ── 安装记录仪 ──────────────────────────────────────────────
    rec = {"v2_in": [], "v2_out": [], "cm_in": [], "cm_out": [],
           "net_in": [], "net_out": []}

    _orig_v2 = ms._fix_exp_for_x_d_info_v2

    def _rec_v2(x_d_info, x_s_info, delta_eye, a1, a2, a3):
        rec["v2_in"].append(np.array(x_d_info["exp"], copy=True))
        out = _orig_v2(x_d_info, x_s_info, delta_eye, a1, a2, a3)
        rec["v2_out"].append(np.array(out["exp"], copy=True))
        return out

    ms._fix_exp_for_x_d_info_v2 = _rec_v2

    _orig_cm = ms.ctrl_motion

    def _rec_cm(x_d_info, **kwargs):
        rec["cm_in"].append(np.array(x_d_info["exp"], copy=True))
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

    # ── 眨眼表健全性 ────────────────────────────────────────────
    arr = np.asarray(engine.stitch.delta_eye_arr, dtype=np.float32)
    eye_dims = [k * 3 + j for k in EYE_KP for j in range(3)]
    lip_dims = [k * 3 + j for k in LIP_KP for j in range(3)]
    print(f"[rc] 表形状 {arr.shape}；眼维度峰值 "
          f"{np.abs(arr[:, eye_dims]).max():.4f}；唇维度峰值 "
          f"{np.abs(arr[:, lip_dims]).max():.6f}", flush=True)

    def run_variant(tag: str, seq):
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
            frames.append(engine.render_idle(time.monotonic() % 1000))
        return frames

    import time

    # A：眨眼序列（峰在 row6/7）；B：全睁
    seq_blink = list(range(N_BLINK)) + [0] * N_TAIL
    seq_open = [0] * N_FRAMES
    fa = run_variant("blink", seq_blink)
    fb = run_variant("open", seq_open)

    def mouth_crop_diffs(frames):
        h, w = frames[0].shape[:2]
        x0, x1, y0, y1 = int(MX0 * w), int(MX1 * w), int(MY0 * h), int(MY1 * h)
        g0 = cv2.cvtColor(frames[0][y0:y1, x0:x1], cv2.COLOR_RGB2GRAY).astype(np.float32)
        return [float(np.abs(cv2.cvtColor(f[y0:y1, x0:x1], cv2.COLOR_RGB2GRAY)
                             .astype(np.float32) - g0).mean()) for f in frames]

    da, db = mouth_crop_diffs(fa), mouth_crop_diffs(fb)
    locked = [a - b for a, b in zip(da, db)]

    def kp_disp(buf_in, buf_out):
        """每帧相对 frame0 的 kp 位移：分别取唇/眼 kp 的最大欧氏距离。"""
        def disp(buf):
            k0 = buf[0].reshape(-1, 3)
            out = []
            for x in buf:
                k = x.reshape(-1, 3)
                d = np.linalg.norm(k - k0, axis=1)
                out.append((float(d[LIP_KP].max()), float(d[EYE_KP].max())))
            return out
        return disp(buf_in), disp(buf_out)

    na_in, na_out = kp_disp(rec["net_in"], rec["net_out"])

    def exp_lip(buf):
        e0 = np.asarray(buf[0]).reshape(-1)
        out = []
        for x in buf:
            e = np.asarray(x).reshape(-1)
            out.append(float(np.abs(e[lip_dims] - e0[lip_dims]).max()))
        return out

    print("\n[rc] row | 像素A  像素B  眨眼锁定 | net入唇kp net出唇kp net入眼kp net出眼kp | v2后唇exp cm后唇exp",
          flush=True)
    for i in range(N_FRAMES):
        print(f"[rc] {i:3d} | {da[i]:6.3f} {db[i]:6.3f} {locked[i]:+7.3f} | "
              f"{na_in[i][0]:8.5f} {na_out[i][0]:8.5f} "
              f"{na_in[i][1]:8.5f} {na_out[i][1]:8.5f} | "
              f"{exp_lip(rec['v2_out'])[i]:.6f} {exp_lip(rec['cm_out'])[i]:.6f}",
              flush=True)

    peak = int(np.argmax(locked))
    print(f"\n[rc] 结论：眨眼锁定像素峰值 row{peak} = {locked[peak]:+.3f} "
          f"(A {da[peak]:.3f} vs B {db[peak]:.3f})", flush=True)
    lip_pre = max(na_in[i][0] for i in range(N_FRAMES))
    lip_post = max(na_out[i][0] for i in range(N_FRAMES))
    eye_post = max(na_out[i][1] for i in range(N_FRAMES))
    print(f"[rc] 唇 kp 最大位移：stitch_net 入口 {lip_pre:.5f} / 出口 {lip_post:.5f}"
          f"（眼 kp 出口 {eye_post:.5f} 作对照）", flush=True)

    # 验收条带：A 的嘴部逐帧（放大 1.5x，标 row 号）
    h, w = fa[0].shape[:2]
    x0, x1, y0, y1 = int(MX0 * w), int(MX1 * w), int(MY0 * h), int(MY1 * h)
    tiles = []
    for i, f in enumerate(fa):
        t = cv2.resize(f[y0:y1, x0:x1], (int((x1 - x0) * 1.5), int((y1 - y0) * 1.5)),
                       interpolation=cv2.INTER_CUBIC)
        cv2.putText(t, f"row{i}", (4, 16), cv2.FONT_HERSHEY_SIMPLEX, 0.45,
                    (255, 255, 0), 1)
        tiles.append(np.concatenate([t, np.zeros((t.shape[0], 2, 3), np.uint8)], 1))
    strip = np.concatenate(tiles, 1)
    label = np.zeros((24, strip.shape[1], 3), np.uint8)
    cv2.putText(label, f"blink-seq mouth   peak locked={max(locked):.3f}", (6, 17),
                cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 1)
    strip = np.concatenate([label, strip], 0)
    path = os.path.join(OUT, "blink_rootcause_strip.png")
    cv2.imwrite(path, cv2.cvtColor(strip, cv2.COLOR_RGB2BGR))
    print(f"[rc] 条带 {path}", flush=True)


if __name__ == "__main__":
    main()
