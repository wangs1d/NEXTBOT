"""空闲「活人感」改造对比：同一头像、同一随机种子，渲染长时段纯 idle。

用法（用 D:\\D:\\Ditto\\venv 的 Python）：
    python scripts/diag_idle_liveness.py <avatar.png> [时秒数]

对比组（--mode）：
  old  ：把唤醒度钉死在 1.0、关掉回神/叹气（等价于改造前的空闲观感）
  new  ：完整新逻辑（唤醒度衰减 + 回神 + 叹气 + 眨眼节奏）

输出：
  scratch/idle_liveness_<mode>.mp4   可直接播放对比
  scratch/idle_liveness_<mode>.csv   逐帧观感指标（供量化对比）

量的是「行为分布」而不是「像不像」：唤醒度曲线、看向镜头的比例、
眨眼率、呼吸幅度、头姿活动量、事件时刻。
"""

import csv
import os
import random
import sys
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "engine"))
sys.path.insert(0, os.path.join(ROOT, "scripts"))

import cv2
import numpy as np

import ditto_engine as de
from diag_head_motion import _ascii_safe_path
from ditto_engine import DittoEngine, MOTION_FPS

OUT_DIR = os.path.abspath(os.path.join(ROOT, "..", "scratch"))
DEFAULT_SEC = 150.0


def run(mode: str, img_arg: str, secs: float, seed: int = 7):
    os.makedirs(OUT_DIR, exist_ok=True)
    img, img_is_tmp = _ascii_safe_path(img_arg)
    engine = DittoEngine(img, max_dim=int(os.environ.get("AVATAR_MAX_DIM") or 1280),
                         steps=50, pose_alpha=1.0, gesture_gain=1.0,
                         use_graph=True, dec_size=64,
                         jpeg_quality=int(os.environ.get("AVATAR_JPEG_QUALITY") or 88))
    if img_is_tmp:
        os.remove(img)

    if mode == "old":
        # 旧观感：唤醒恒满、事件永不触发、眨眼不缩放，且 idle 不走行为曲目
        # （改造前 _pick 对 idle 返回 still / 短静默），这样对比才是「改前 vs 改后」。
        engine._idle_awake_update = lambda t: (setattr(engine, "_awake", 1.0),
                                               setattr(engine._beh, "awake", 1.0))
        engine._idle_events = lambda t: None
        engine._idle_blink_scale = lambda: 1.0
        de._BehaviorSched.WEIGHTS["idle"] = {}

    random.seed(seed)
    n = int(secs * MOTION_FPS)
    out_mp4 = os.path.join(OUT_DIR, f"idle_liveness_{mode}.mp4")
    out_csv = os.path.join(OUT_DIR, f"idle_liveness_{mode}.csv")
    writer = None
    rows = []
    t0 = time.monotonic()
    events = []
    orig_tel = engine._telemetry_idle if hasattr(engine, "_telemetry_idle") else None
    engine._idle_tel = lambda rec: events.append((round(time.monotonic() - t0, 1),
                                                  rec["kind"]))
    engine.set_listening(False)
    engine.set_thinking(False)
    engine.poke_idle("diag_start")

    blinks = 0
    prev_eye = None
    look_cam_frames = 0

    for i in range(n):
        target = t0 + i / MOTION_FPS
        wait = target - time.monotonic()
        if wait > 0:
            time.sleep(wait)
        tt = time.monotonic() - t0
        frame = engine.render_idle(tt)
        if writer is None:
            h, w = frame.shape[:2]
            writer = cv2.VideoWriter(out_mp4, cv2.VideoWriter_fourcc(*"mp4v"),
                                     MOTION_FPS, (w, h))
        writer.write(cv2.cvtColor(frame, cv2.COLOR_RGB2BGR))

        eye = int(engine._eye_current_idx) % max(len(engine.stitch.delta_eye_idx_list), 1)
        ey = engine.stitch.delta_eye_idx_list[eye]
        if prev_eye is not None and ey > 0 and prev_eye == 0:
            blinks += 1
        prev_eye = ey
        sacc = engine._sacc_now
        look_cam = abs(sacc[0]) < 1.0 and abs(sacc[1]) < 1.0
        look_cam_frames += int(look_cam)
        rows.append({
            "t": round(tt, 2),
            "awake": round(engine._awake, 3),
            "blink": int(ey),                # 眨眼表当前行的眼睑幅度（0=睁眼）
            "sacc_y": round(sacc[0], 2),
            "sacc_p": round(sacc[1], 2),
            "pitch": round(engine._idle_pose_now[0], 2) if engine._idle_pose_now else 0,
            "yaw": round(engine._idle_pose_now[1], 2) if engine._idle_pose_now else 0,
            "roll": round(engine._idle_pose_now[2], 2) if engine._idle_pose_now else 0,
            "breath_boost": round(engine._breath_boost, 3),
            "beh": engine._beh.name,
            "look_cam": int(look_cam),
        })

    if writer is not None:
        writer.release()
    with open(out_csv, "w", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=list(rows[0].keys()))
        w.writeheader()
        w.writerows(rows)

    def st(k):
        v = [r[k] for r in rows]
        return float(np.mean(v)), float(np.std(v))

    pitch_m, pitch_s = st("pitch")
    yaw_m, yaw_s = st("yaw")
    roll_m, roll_s = st("roll")
    beh_counts = {}
    for r in rows:
        beh_counts[r["beh"]] = beh_counts.get(r["beh"], 0) + 1
    summary = {
        "mode": mode,
        "sec": round(secs, 1),
        "awake_mean": round(float(np.mean([r["awake"] for r in rows])), 3),
        "awake_end": rows[-1]["awake"],
        "look_cam_pct": round(100.0 * look_cam_frames / max(len(rows), 1), 1),
        "blinks": blinks,
        "blink_per_min": round(blinks / max(secs / 60.0, 1e-6), 1),
        "pitch_std": round(pitch_s, 2),
        "yaw_std": round(yaw_s, 2),
        "roll_std": round(roll_s, 2),
        "beh_share": {k: round(100.0 * v / len(rows), 1) for k, v in beh_counts.items()},
        "events": events,
    }
    import json
    print(json.dumps(summary, ensure_ascii=False), flush=True)
    print(f"[liveness] {mode} → {out_mp4}", flush=True)
    return summary


def main():
    img = sys.argv[1] if len(sys.argv) > 1 else r"D:\Ditto\repo\example\image.png"
    secs = float(sys.argv[2]) if len(sys.argv) > 2 else DEFAULT_SEC
    mode = os.environ.get("LIVENESS_MODE", "new")
    run(mode, img, secs)


if __name__ == "__main__":
    main()
