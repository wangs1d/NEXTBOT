"""核对回神提振后的唤醒度曲线：反解 _awake_t0 是否真的给出目标 awake。

只在纯 Python 里复算公式，不加载模型。
"""

import math
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "engine"))

import ditto_engine as de

TAU = de.IDLE_AWAKE_TAU
HOOK = de.IDLE_AWAKE_HOOK_SEC
FLOOR = de.IDLE_AWAKE_FLOOR


def awake_from(now, t0):
    return FLOOR + (1.0 - FLOOR) * math.exp(-max(0.0, now - t0 - HOOK) / TAU)


def t0_for(now, target):
    """与引擎 _idle_events 的返解一致：t0 = now - HOOK - TAU·ln((1-F)/(a-F))。"""
    a = max(FLOOR + 1e-6, min(1.0 - 1e-4, target))
    return now - HOOK - TAU * math.log((1.0 - FLOOR) / (a - FLOOR))


def main():
    now = 1000.0
    print(f"TAU={TAU} HOOK={HOOK} FLOOR={FLOOR}")
    print("\n回神提振到 0.55 之后，唤醒度随时间的走势：")
    t0 = t0_for(now, 0.55)
    print(f"  反解 t0 = now - {now - t0:.1f}s（负数 = 落在过去，正确）")
    for dt in (0, 1, 5, 10, 20, 30, 45, 60):
        a = awake_from(now + dt, t0)
        print(f"  回神后 +{dt:>2}s  awake={a:.3f}  {'再回神可触发' if a <= de.IDLE_RETURN_AWAKE else ''}")
    print(f"\n  回神门限 IDLE_RETURN_AWAKE = {de.IDLE_RETURN_AWAKE}")
    print(f"  达到门限需要约 "
          f"{HOOK + TAU * math.log((1 - FLOOR) / (de.IDLE_RETURN_AWAKE - FLOOR)):.0f}s"
          " (从刚说完算起)")


if __name__ == "__main__":
    main()
