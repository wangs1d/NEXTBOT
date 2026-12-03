"""空闲事件节奏看板：不用 GPU，纯逻辑跑 N 分钟，统计回神/叹气分布。

用法：
    python scripts/idle_rhythm_report.py [分钟=30] [轮数=200]

用途：调 IDLE_RETURN_* / IDLE_SIGH_* 参数时看「事件密度」，避免出现
「一直在瞄人」（太密）或「十分钟像静止」（太稀）两种极端。
"""

import math
import os
import random
import statistics
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, ROOT)
sys.path.insert(0, os.path.join(ROOT, "engine"))

import ditto_engine as de


class _Clock:
    def __init__(self, t=1000.0):
        self.t = t

    def monotonic(self):
        return self.t


class _Beh:
    def __init__(self):
        self.awake = 1.0
        self.name = "still"


class _Stitch:
    def __init__(self):
        self.delta_eye_idx_list = [0] * 50
        self.delta_eye_idx_list_orig = [0] * 50


class _Rig:
    """只带空闲逻辑所需属性的最小对象（借用引擎真实方法）。"""

    poke_idle = de.DittoEngine.poke_idle
    _idle_awake_update = de.DittoEngine._idle_awake_update
    _idle_events = de.DittoEngine._idle_events
    _start_saccade = de.DittoEngine._start_saccade
    idle_busy_until = de.DittoEngine.idle_busy_until

    def __init__(self, clock):
        self._clock = clock
        self._awake = 1.0
        self._awake_t0 = None
        self._awake_t_min = None
        self._return_not_before = 0.0
        self._return_at = 0.0
        self._return_until = 0.0
        self._sigh_not_before = 0.0
        self._sigh_at = 0.0
        self._sigh_t0 = None
        self._sigh_dur = 2.0
        self._breath_boost = 1.0
        self._force_blink_at = None
        self._look_head_t0 = 0.0
        self._look_head_dur = 0.5
        self._look_head_to = [0.0, 0.0, 0.0]
        self._look_head_now = [0.0, 0.0, 0.0]
        self._look_head_from = [0.0, 0.0, 0.0]
        self._look_next = 0.0
        self._sacc_now = [0.0, 0.0]
        self._sacc_from = [0.0, 0.0]
        self._sacc_to = [0.0, 0.0]
        self._sacc_t0 = 0.0
        self._sacc_dur = 0.1
        self.listening = False
        self.thinking = False
        self._beh = _Beh()
        self.stitch = _Stitch()
        self.events = []

    def _telemetry_idle(self, kind):
        self.events.append((round(self._clock.t - 1000.0), kind))


def simulate(minutes: float, seed: int):
    clock = _Clock()
    rig = _Rig(clock)
    # 引擎方法内部用模块级 time.monotonic，这里临时替换成虚拟时钟
    orig = de.time
    de.time = clock
    try:
        rig.poke_idle("start")
        n = int(minutes * 60)
        for s in range(n):
            clock.t = 1000.0 + s
            rig._idle_awake_update(float(s))
            rig._idle_events(float(s))
    finally:
        de.time = orig
    return rig


def main():
    minutes = float(sys.argv[1]) if len(sys.argv) > 1 else 30.0
    rounds = int(sys.argv[2]) if len(sys.argv) > 2 else 200
    ret_gaps, sigh_gaps, ret_counts = [], [], []
    for seed in range(rounds):
        random.seed(seed)
        rig = simulate(minutes, seed)
        rets = [t for t, k in rig.events if k == "return_camera"]
        sighs = [t for t, k in rig.events if k == "sigh"]
        ret_counts.append(len(rets))
        ret_gaps += [b - a for a, b in zip(rets, rets[1:])]
        sigh_gaps += [b - a for a, b in zip(sighs, sighs[1:])]

    def stat(name, gaps):
        if not gaps:
            print(f"  {name}: 样本不足")
            return
        print(f"  {name}: 间隔中位数 {statistics.median(gaps):.0f}s "
              f"| P10 {sorted(gaps)[len(gaps)//10]:.0f}s "
              f"| P90 {sorted(gaps)[int(len(gaps)*0.9)]:.0f}s")

    print(f"== 空闲 {minutes:.0f} 分钟 × {rounds} 轮（每次从「刚说完」起算）==")
    print(f"  回神次数 中位数 {statistics.median(ret_counts):.0f} 次 "
          f"| 平均 {statistics.mean(ret_counts):.1f} 次 "
          f"| 折合每 5 分钟 {statistics.mean(ret_counts)/minutes*5:.1f} 次")
    stat("回神间隔", ret_gaps)
    stat("叹气间隔", sigh_gaps)
    print(f"  参数：RETURN_SEC={de.IDLE_RETURN_SEC} RETURN_AWAKE={de.IDLE_RETURN_AWAKE} "
          f"RETURN_NEXT={de.IDLE_RETURN_NEXT_SEC}")
    print(f"        SIGH_SEC={de.IDLE_SIGH_SEC} SIGH_DUR={de.IDLE_SIGH_DUR} "
          f"TAU={de.IDLE_AWAKE_TAU} HOOK={de.IDLE_AWAKE_HOOK_SEC}")


if __name__ == "__main__":
    main()
