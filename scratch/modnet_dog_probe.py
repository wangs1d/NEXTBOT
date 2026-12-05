# -*- coding: utf-8 -*-
"""狗狗头像被哪一环拦住的探针：复刻注册链路的「抠像 → 人脸检测」两步。

用法（服务同款 venv）:
  cd E:/ws-project/NextBot/avatar-talk-service
  D:/Ditto/venv/Scripts/python.exe ../scratch/modnet_dog_probe.py <dog_image>
"""
import sys
import os

SVC = r"E:\ws-project\NextBot\avatar-talk-service"
sys.path.insert(0, SVC)

import cv2  # noqa: E402
import numpy as np  # noqa: E402

from engine.ditto_engine import (  # noqa: E402
    matte_avatar_photo, _matte_modnet_alpha, parse_cfg, CFG_PKL, DATA_ROOT,
)

dog_path = sys.argv[1] if len(sys.argv) > 1 else "dog.jpg"
bgr = cv2.imread(dog_path, cv2.IMREAD_COLOR)
if bgr is None:
    sys.exit(f"读不到图: {dog_path}")
rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
h, w = rgb.shape[:2]
print(f"[原图] {w}x{h}")

# ── 第 1 步：MODNet alpha 统计（人像模型对狗给多少前景权重）──
alpha = _matte_modnet_alpha(np.ascontiguousarray(rgb))
if alpha is None:
    print("[MODNet] 返回 None（会话不可用）→ 抠像被跳过，原图直送检测")
else:
    print(f"[MODNet] alpha>0.5 占比 {float((alpha > 0.5).mean()) * 100:.1f}% | "
          f"alpha>0.35 占比 {float((alpha > 0.35).mean()) * 100:.1f}%")

# ── 第 2 步：完整 matte_avatar_photo（抑制 + 连通域 + despill 换底）──
matted = matte_avatar_photo(rgb)
out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "dog_matted.png")
cv2.imwrite(out, cv2.cvtColor(matted, cv2.COLOR_BGR2RGB))
print(f"[抠像产物] 已存 {out}")

# ── 第 3 步：InsightFace RetinaFace 在原图 vs 抠像图上的检出对比 ──
cfgs = parse_cfg(CFG_PKL, DATA_ROOT)
det_cfg = cfgs[0]["insightface_det_cfg"]
from core.aux_models.insightface_det import InsightFaceDet  # noqa: E402
det = InsightFaceDet(**det_cfg)

for tag, img in (("原图", rgb), ("抠像后", matted)):
    u8 = np.ascontiguousarray(np.clip(img, 0, 255).astype(np.uint8))
    d, _ = det(u8)                                   # 默认阈值 0.5
    d03, _ = det(u8, det_thresh=0.3)                 # 放宽阈值
    msg = f"[检测:{tag}] 阈值0.5 → {len(d)} 框"
    if len(d):
        msg += f"（最高分 {float(d[:, 4].max()):.2f}）"
    msg += f" | 阈值0.3 → {len(d03)} 框"
    if len(d03):
        msg += f"（最高分 {float(d03[:, 4].max()):.2f}）"
    print(msg)
