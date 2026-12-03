"""看回神事件前后若干秒的帧级状态，确认「回神」在画面上是否真的发生。

用法：python scripts/idle_return_trace.py <事件秒数> [半径秒]
"""

import csv
import os
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CSV_DIR = os.path.abspath(os.path.join(ROOT, "..", "scratch"))


def main():
    at = float(sys.argv[1])
    radius = float(sys.argv[2]) if len(sys.argv) > 2 else 6.0
    path = os.path.join(CSV_DIR, "idle_liveness_new.csv")
    rows = list(csv.DictReader(open(path, encoding="utf-8")))
    print(f"{'t':>7} {'awake':>6} {'saccY':>7} {'saccP':>7} {'yaw':>6} "
          f"{'pitch':>6} {'roll':>6} {'breath':>7} {'beh':<10} cam")
    for r in rows:
        t = float(r["t"])
        if abs(t - at) > radius:
            continue
        print(f"{t:>7.2f} {float(r['awake']):>6.2f} {float(r['sacc_y']):>7.2f} "
              f"{float(r['sacc_p']):>7.2f} {float(r['yaw']):>6.2f} "
              f"{float(r['pitch']):>6.2f} {float(r['roll']):>6.2f} "
              f"{float(r['breath_boost']):>7.3f} {r['beh']:<10} {r['look_cam']}")


if __name__ == "__main__":
    main()
