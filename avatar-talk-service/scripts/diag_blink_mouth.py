"""眨眼带嘴角 A/B 验证：同一引擎实例内切换「修复前/修复后」眨眼表各渲一段空闲。

背景：官方眨眼表 delta_eye_arr (15,63) 从真人视频挖帧而来，唇部 kp19/kp20
带 ~0.005 的连带位移。官方 stitch 只把增量用在眼部 5 个关键点（a3 掩码）；
另一台机器的本地 repo 把应用改成了全维叠加（情绪基系统依赖），唇部分量
随之生效 → 每次眨眼嘴角微微上扬。

修复：ditto_engine._install_blink_tables 清零非眼维度。

确定性驱动：节奏表替换为 [0..14,0,0,0]，逐帧钉死眼表位置 → 两 variant
逐相位严格对齐，不受墙钟/渲染速度影响。

用法：
    D:/miniconda3/envs/stable-makeup/python.exe -I scratch/blink_ab_test.py

输出：
    scratch/blink_ab_before_strip.png / blink_ab_after_strip.png（嘴部条带）
    scratch/blink_ab_full_before/after.png（峰值整帧，验证眨眼本身仍在）
    控制台打印逐帧嘴部位移量化。
"""

import os
import sys
import time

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
N_BLINK = 15          # 官方眨眼波形帧数
N_TAIL = 3            # 尾部睁眼帧
# 嘴部裁剪框（渲染输出为固定方形容器，比例裁剪即可）
MX0, MX1, MY0, MY1 = 0.30, 0.70, 0.60, 0.94


def main():
    # ── 镜像另一台机器的 stitch 语义：眨眼增量全维叠加进 exp ──
    if os.environ.get("ADDITIVE", "1") == "1":
        import core.atomic_components.motion_stitch as ms

        def _additive_fix(x_d_info, x_s_info, delta_eye, a1, a2, a3):
            if isinstance(delta_eye, np.ndarray):
                x_d_info["exp"] = x_d_info["exp"] + delta_eye
            return x_d_info

        ms._fix_exp_for_x_d_info_v2 = _additive_fix
        print("[ab] stitch 语义 = 全维叠加（镜像另一台机器）", flush=True)

    from ditto_engine import DittoEngine

    engine = DittoEngine(IMG, max_dim=1024, steps=50, pose_alpha=1.0,
                         gesture_gain=1.0, use_graph=False, dec_size=64,
                         jpeg_quality=88)
    zeroed_ext = engine.stitch.delta_eye_arr.copy()      # 修复后表（引擎已安装）
    eye_dims = [k * 3 + j for k in (11, 13, 15, 16, 18) for j in range(3)]
    non_eye_max = float(np.abs(np.delete(zeroed_ext, eye_dims, axis=1)).max())
    eye_max = float(np.abs(zeroed_ext[:, eye_dims]).max())
    print(f"[ab] 修复后表：眼维度峰值 {eye_max:.4f}，非眼维度峰值 {non_eye_max:.6f}",
          flush=True)

    # 修复前表：按 _install_blink_tables 同样的扩展代码，但不清零非眼维度
    with open(r"D:\Ditto\checkpoints\ditto_cfg\v0.4_hubert_cfg_pytorch.pkl", "rb") as f:
        import pickle
        arr = np.asarray(pickle.load(f)["default_kwargs"]["delta_eye_arr"],
                         dtype=np.float32)
    n_long = 26
    long_wave = np.stack(
        [np.interp(np.linspace(0, 14, n_long), np.arange(15), arr[:, d])
         for d in range(arr.shape[1])], axis=1).astype(np.float32) * np.float32(0.9)
    unzeroed_ext = np.concatenate([arr, long_wave], axis=0).astype(np.float32)

    n_total = N_BLINK + N_TAIL
    seq = list(range(N_BLINK)) + [0] * N_TAIL     # 节奏表：位置 p → 表行 p
    counter = {"i": 0}

    def render_variant(tag: str, table: np.ndarray):
        engine.stitch.delta_eye_arr = table
        engine.stitch.delta_eye_idx_list = list(seq)
        engine.reset_stream(keep_pose=False)
        engine.set_listening(False)
        engine._idle_eye_idx = lambda: counter["i"]   # 逐帧钉死眼表位置
        frames = []
        for i in range(n_total):
            counter["i"] = i
            frames.append(engine.render_idle(time.monotonic() % 1000))
        rows = [seq[i] for i in range(n_total)]

        h, w = frames[0].shape[:2]
        x0, x1, y0, y1 = (int(MX0 * w), int(MX1 * w),
                          int(MY0 * h), int(MY1 * h))
        crops = [f[y0:y1, x0:x1] for f in frames]
        grays = [cv2.cvtColor(c, cv2.COLOR_RGB2GRAY).astype(np.float32)
                 for c in crops]
        diffs = [float(np.abs(g - grays[0]).mean()) for g in grays]

        # 验收图：row0/6/7 的整帧 + 嘴部放大，before/after 并排
        acc_cells = []
        for r in (0, 6, 7):
            full = cv2.resize(frames[r], (w // 2, h // 2),
                              interpolation=cv2.INTER_AREA)
            zm = cv2.resize(crops[r], (w // 2, w // 2),
                            interpolation=cv2.INTER_CUBIC)
            zm = cv2.copyMakeBorder(zm, 0, h // 2 - zm.shape[0], 0, 0,
                                    cv2.BORDER_CONSTANT, value=(0, 0, 0))
            cell = np.concatenate([full, zm], 1)
            cv2.putText(cell, f"{tag} row{r}", (8, 22),
                        cv2.FONT_HERSHEY_SIMPLEX, 0.7, (0, 255, 255), 2)
            acc_cells.append(cell)
        acc = np.concatenate(acc_cells, 0)
        acc_path = os.path.join(OUT, f"blink_ab_acceptance_{tag}.png")
        cv2.imwrite(acc_path, cv2.cvtColor(acc, cv2.COLOR_RGB2BGR))

        # 条带：每帧标注行号
        scale = 1.5
        ch, cw = crops[0].shape[:2]
        cw2, ch2 = int(cw * scale), int(ch * scale)
        tiles = []
        for i, c in enumerate(crops):
            t = cv2.resize(c, (cw2, ch2), interpolation=cv2.INTER_CUBIC)
            tag_txt = f"row{rows[i]}"
            cv2.putText(t, tag_txt, (4, 16), cv2.FONT_HERSHEY_SIMPLEX, 0.45,
                        (255, 255, 0), 1)
            tiles.append(np.concatenate(
                [t, np.zeros((ch2, 2, 3), np.uint8)], 1))
        strip = np.concatenate(tiles, 1)
        label = np.zeros((24, strip.shape[1], 3), np.uint8)
        cv2.putText(label, f"{tag}   peak diff={max(diffs):.3f}", (6, 17),
                    cv2.FONT_HERSHEY_SIMPLEX, 0.55, (255, 255, 255), 1)
        strip = np.concatenate([label, strip], 0)
        strip_path = os.path.join(OUT, f"blink_ab_{tag}_strip.png")
        cv2.imwrite(strip_path, cv2.cvtColor(strip, cv2.COLOR_RGB2BGR))

        peak_i = int(np.argmax(diffs))
        print(f"[ab] {tag}: 逐帧嘴部位移(相对row0) "
              f"{[round(d, 2) for d in diffs]} → 条带 {strip_path}", flush=True)
        print(f"[ab] {tag}: 验收图 {acc_path}", flush=True)
        return diffs

    before = render_variant("before", unzeroed_ext)
    after = render_variant("after", zeroed_ext)
    # 眨眼锁定分量 = 峰值行(row6/7)两 variant 之差（尾部漂移两版共有，相减抵消）
    print(f"[ab] 结论：眨眼峰值(row6/7)嘴部位移 "
          f"before {before[6]:.2f}/{before[7]:.2f} → after {after[6]:.2f}/{after[7]:.2f} "
          f"（眨眼锁定分量降低约 "
          f"{100 * (1 - (after[6] + after[7]) / max(before[6] + before[7], 1e-6)):.0f}%）",
          flush=True)


if __name__ == "__main__":
    main()
