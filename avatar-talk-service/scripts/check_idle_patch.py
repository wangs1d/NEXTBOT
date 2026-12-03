"""空闲唤醒补丁的自检：导入引擎、检查新常量、桩验证时序（不跑 GPU 推理）。

用法（必须用 D:\\Ditto\\venv 的 Python）：
    python scripts/check_idle_patch.py
"""

import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "engine"))

import ditto_engine as de

KEYS = [
    "IDLE_AWAKE_TAU", "IDLE_AWAKE_HOOK_SEC", "IDLE_AWAKE_FLOOR",
    "IDLE_RETURN_SEC", "IDLE_RETURN_AWAKE", "IDLE_RETURN_HOLD",
    "IDLE_SIGH_SEC", "IDLE_SIGH_GAIN", "IDLE_BUSY_SETTLE_S",
    "IDLE_BLINK_SCALE_MIN",
]


def main():
    print("== 常量 ==")
    for k in KEYS:
        print(f"  {k} = {getattr(de, k)}")

    print("== 行为曲目 ==")
    for state, w in de._BehaviorSched.WEIGHTS.items():
        print(f"  {state}: {w}")

    print("== 眨眼表重排 ==")
    sched = de._BehaviorSched()
    print(f"  _BehaviorSched 可实例化，awake={sched.awake}")

    print("== 方法存在性 ==")
    for name in ("poke_idle", "idle_busy_until", "idle_feel",
                 "_idle_awake_update", "_idle_events", "_rebuild_blink_gaps",
                 "_reset_idle_shared_state"):
        print(f"  {name}: {'OK' if hasattr(de.DittoEngine, name) else 'MISSING'}")


if __name__ == "__main__":
    main()
