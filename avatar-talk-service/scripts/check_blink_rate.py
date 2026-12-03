"""眨眼率统计：从逐帧 CSV + 引擎状态估算空闲态真实眨眼频率。

用法：python scripts/check_blink_rate.py

判定基准（真人静息/专注看屏幕）：
  15~20 次/分  正常
  10~15 次/分  偏慢但自然（专注/放空）
  >22 次/分    偏快（用户会觉得「一直在眨」）
  <8 次/分     太慢，显得呆
"""

import csv
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV_DIR = os.path.abspath(os.path.join(ROOT, "..", "scratch"))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "engine"))

import ditto_engine as de


def analyze(mode):
    """从 CSV 统计眨眼次数。

    判定一次眨眼：眨眼表相位非零的「连续段」即一次眨眼（波形结束后回 0）。
    注意不能要求段长 ≥2——CSV 按渲染时刻抽样，快速眨眼可能只被采到 1 帧。
    """
    path = os.path.join(CSV_DIR, f"idle_liveness_{mode}.csv")
    if not os.path.exists(path):
        return None
    rows = list(csv.DictReader(open(path, encoding="utf-8")))
    if "blink" not in rows[0]:
        return None          # 旧版脚本生成的 CSV 没有该列
    # 时长按「帧数 / 运动帧率」算，不用 CSV 的 t 列：t 是墙钟时间，
    # 渲染跟不上 25fps 时会被拉长（实测 240s 内容跑成 400s），
    # 用它算眨眼率会凭空偏低一倍。
    dur = len(rows) / float(de.MOTION_FPS)
    blinks, run = 0, 0
    for r in rows:
        if float(r.get("blink", 0) or 0) > 0:
            run += 1
        else:
            if run:
                blinks += 1
            run = 0
    if run:
        blinks += 1
    return {
        "mode": mode,
        "sec": round(dur, 1),
        "blinks": blinks,
        "per_min": round(blinks / max(dur / 60.0, 1e-6), 1),
    }


def theoretical():
    """绕开 CSV，直接从常量算理论眨眼率（表内空档 + 补眨眼概率）。"""
    lo, hi = de.IDLE_BLINK_GAP_FRAMES
    fps = de.MOTION_FPS
    # 基础表：眨眼率
    base_pm = 60.0 / (((lo + hi) / 2.0) / fps)
    # 补眨眼：注视转移平均每 ~2.6s 一次，按概率补
    gaze_interval = 2.6
    extra_per_min = (60.0 / gaze_interval) * de.IDLE_LOOK_BLINK_P
    # 最小间隔会压掉一部分补眨眼（粗估：补眨眼间隔 2.2s 下最多 27 次/分）
    return {
        "基础眨眼率(次/分)": round(base_pm, 1),
        "补眨眼上界(次/分)": round(extra_per_min, 1),
        "拖慢系数上限": de.IDLE_BLINK_SCALE_MIN,
        "眨眼表空档(帧)": (lo, hi),
        "眨眼表空档(秒)": (round(lo / fps, 1), round(hi / fps, 1)),
    }


def main():
    print("== 理论眨眼节奏 ==")
    for k, v in theoretical().items():
        print(f"  {k:<18} {v}")

    print("\n== 实测（来自对比 CSV）==")
    for mode in ("old", "new"):
        r = analyze(mode)
        if not r:
            print(f"  {mode}: 无数据")
            continue
        pm = r["per_min"]
        if pm > 22:
            verdict = "偏快"
        elif pm < 8:
            verdict = "太慢"
        elif pm < 15:
            verdict = "偏慢但自然"
        else:
            verdict = "正常"
        print(f"  {mode:<4} {r['blinks']:>4} 次 / {r['sec']:>6}s = "
              f"{pm:>5.1f} 次/分   {verdict}")


if __name__ == "__main__":
    main()
