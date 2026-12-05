# -*- coding: utf-8 -*-
"""A/B：12-03 版抠像（无连通域过滤）vs 现在版抠像，对 RetinaFace 检测的影响。"""
import sys

sys.path.insert(0, r"E:\ws-project\NextBot\avatar-talk-service")
import cv2  # noqa: E402
import numpy as np  # noqa: E402
import engine.ditto_engine as de  # noqa: E402

rgb = cv2.cvtColor(
    cv2.imread(r"E:\ws-project\NextBot\scratch\probe_dog.jpg"),
    cv2.COLOR_BGR2RGB)

m_now = de.matte_avatar_photo(rgb)
orig_keep = de._keep_main_component
de._keep_main_component = lambda a, thr=0.5: a   # 模拟 12-03：关掉连通域过滤
m_1203 = de.matte_avatar_photo(rgb)
de._keep_main_component = orig_keep
diff = np.abs(m_now.astype(int) - m_1203.astype(int))
print(f"[AB] 现在版 vs 12-03版 抠像产物最大差 {diff.max()} 平均差 {diff.mean():.3f}")

cfgs = de.parse_cfg(de.CFG_PKL, de.DATA_ROOT)
from core.aux_models.insightface_det import InsightFaceDet  # noqa: E402
det = InsightFaceDet(**cfgs[0]["insightface_det_cfg"])

for tag, img in (("原图", rgb), ("12-03抠像", m_1203), ("现在抠像", m_now)):
    u8 = np.ascontiguousarray(np.clip(img, 0, 255).astype(np.uint8))
    d01, _ = det(u8, det_thresh=0.10)   # 极低阈值，看真实得分
    score = float(d01[:, 4].max()) if len(d01) else 0.0
    d05, _ = det(u8, det_thresh=0.50)
    print(f"[检测:{tag}] 真实最高得分 {score:.3f} | 0.5阈值 {len(d05)} 框")
