"""对比两组的逐帧 CSV，输出「活人感」量化对照。

用法：python scripts/idle_liveness_compare.py
"""

import csv
import os
import statistics

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV_DIR = os.path.abspath(os.path.join(ROOT, "..", "scratch"))


def load(mode):
    path = os.path.join(CSV_DIR, f"idle_liveness_{mode}.csv")
    with open(path, encoding="utf-8") as f:
        return [{k: (float(v) if k not in ("beh",) else v) for k, v in r.items()}
                for r in csv.DictReader(f)]


def blinks(rows):
    n, prev = 0, None
    for r in rows:
        # CSV 没有 eye 列，用 sacc 变化近似不可行——改由 look_cam 跳变之外的
        # 固定节奏不判断；这里只统计 gaze 分布与头姿，眨眼数见 diag 输出。
        prev = r
    return n


def summarize(rows):
    def col(k):
        return [r[k] for r in rows]

    def std(k):
        return statistics.pstdev(col(k))

    awake = col("awake")
    look = col("look_cam")
    # 头姿「活着」的指标：相邻帧位移的累计（活动量）与停顿比例
    moves = []
    for a, b in zip(rows, rows[1:]):
        moves.append(abs(a["roll"] - b["roll"]) + abs(a["yaw"] - b["yaw"])
                     + abs(a["pitch"] - b["pitch"]))
    still_ratio = sum(1 for m in moves if m < 0.01) / max(len(moves), 1)
    # 看向摄像头的持续段：有长短变化才像人（不是等概率抖动）
    segs, cur = [], 0
    for v in look:
        if v > 0.5:
            cur += 1
        elif cur:
            segs.append(cur)
            cur = 0
    if cur:
        segs.append(cur)
    beh = {}
    for r in rows:
        beh[r["beh"]] = beh.get(r["beh"], 0) + 1
    return {
        "awake_mean": round(statistics.mean(awake), 3),
        "awake_range": (round(min(awake), 2), round(max(awake), 2)),
        "look_cam_pct": round(100 * statistics.mean(look), 1),
        "look_segs": len(segs),
        "look_seg_median": round(statistics.median(segs) / 25.0, 1) if segs else 0,
        "look_seg_max": round(max(segs) / 25.0, 1) if segs else 0,
        "roll_std": round(std("roll"), 2),
        "motion_total": round(sum(moves), 1),
        "frozen_pct": round(100 * still_ratio, 1),
        "beh": {k: round(100 * v / len(rows), 1) for k, v in beh.items()},
    }


def main():
    old = summarize(load("old"))
    new = summarize(load("new"))
    keys = ["awake_mean", "awake_range", "look_cam_pct", "look_segs",
            "look_seg_median", "look_seg_max", "roll_std", "motion_total",
            "frozen_pct", "beh"]
    labels = {
        "awake_mean": "平均唤醒度",
        "awake_range": "唤醒度范围",
        "look_cam_pct": "看向镜头 %",
        "look_segs": "看镜头段数",
        "look_seg_median": "单段看镜头中位(秒)",
        "look_seg_max": "单段看镜头最长(秒)",
        "roll_std": "歪头幅度 std(°)",
        "motion_total": "头姿累计位移(°)",
        "frozen_pct": "近乎静止帧 %",
        "beh": "行为分布",
    }
    print(f"{'指标':<22}{'改前':>22}{'改后':>22}")
    print("-" * 66)
    for k in keys:
        print(f"{labels[k]:<22}{str(old[k]):>22}{str(new[k]):>22}")


if __name__ == "__main__":
    main()
