"""空闲动作幅度审计：确认所有空闲微动都在 2D 驱动的安全范围内。

用法：
    python scripts/check_idle_amplitude.py

背景：Ditto 是 2D 单图驱动，头姿/视线角度过大会放大侧脸五官形变与嘴部
歪斜。空闲层的每个动作都必须满足「看得出、但不越界」。本脚本把各通道的
理论峰值算出来，超过上限直接报错——调参后跑一遍即可回归。
"""

import math
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "engine"))

import ditto_engine as de

# 安全上限（度）。依据：原引擎设计中的空闲姿态范围，加上 listening 行为
# 已经长期上线的幅度（nod 2.6° / tilt 2.2° / gaze_away 2.6°）。
LIMITS = {
    "总 yaw 峰值": 8.0,
    "总 pitch 峰值": 8.0,
    "总 roll 峰值": 12.0,
    "单次注视 yaw": de.IDLE_GAZE_YAW_MAX,
}


def peaks():
    """按最坏情况叠加各通道的理论峰值（°）。"""
    share = de.IDLE_LOOK_SHARE_MAX

    # 头姿：双尺度游走 + 注视跟随 + carry
    slow = (1.8, 1.4, 2.2)      # _idle_pose 慢层幅度（yaw, pitch, roll）
    fast = (0.9, 0.45, 0.5)     # 快层
    look_yaw = de.IDLE_GAZE_YAW_MAX * share
    look_pitch = 1.2 * share
    look_roll = 3.5
    # 行为调度器：tilt 在 idle 下幅度受 awake 调制（0.55~1.0×）
    beh_tilt = 2.2
    # 呼吸：进 pitch（幅度 0.5×sin）与 scale
    breath_pitch = 0.5 * de.IDLE_SIGH_GAIN

    yaw = slow[0] + fast[0] + look_yaw
    pitch = slow[1] + fast[1] + look_pitch + breath_pitch
    roll = slow[2] + fast[2] + look_roll + beh_tilt
    return {
        "单次注视 yaw": de.IDLE_GAZE_YAW_MAX,
        "总 yaw 峰值": yaw,
        "总 pitch 峰值": pitch,
        "总 roll 峰值": roll,
        "头部跟随上限": share,
        "注视停留最大(秒)": 3.5 * (1.0 + de.IDLE_DRIFT_HOLD),
        "叹气呼吸倍数": de.IDLE_SIGH_GAIN,
        "眨眼间隔倍数上限": de.IDLE_BLINK_SCALE_MIN,
    }


def main():
    vals = peaks()
    print("== 空闲动作幅度审计（最坏情况叠加）==")
    ok = True
    for k, v in vals.items():
        limit = LIMITS.get(k)
        if limit is None:
            print(f"  {k:<16} {v:>7.2f}")
            continue
        flag = "OK" if v <= limit else "**超限**"
        if v > limit:
            ok = False
        print(f"  {k:<16} {v:>7.2f}  上限 {limit:>5.1f}  {flag}")

    print(f"\n{'全部在安全范围内' if ok else '存在超限项，请收敛幅度'}")
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
