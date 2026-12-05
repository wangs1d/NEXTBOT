# -*- coding: utf-8 -*-
"""端到端验证：用户的狗图走真实注册链路（含抠像 + 0.35 重试 + 原图回退）。"""
import sys

sys.path.insert(0, r"E:\ws-project\NextBot\avatar-talk-service")
from engine.ditto_engine import (  # noqa: E402
    _ensure_registrar_module, parse_cfg, CFG_PKL, DATA_ROOT,
    matte_avatar_photo,
)

cls = _ensure_registrar_module()
cfgs = parse_cfg(CFG_PKL, DATA_ROOT)
reg = cls(**cfgs[0])

path = r"E:\ws-project\NextBot\scratch\user_dog.png"
info = reg(path, n_frames=-1, max_dim=-1,
           crop_scale=2.3, crop_vx_ratio=0, crop_vy_ratio=-0.125,
           crop_flag_do_rot=True)
img0 = info["img_rgb_lst"][0]
print(f"[注册成功] 首帧 {img0.shape} is_image={info['is_image_flag']} "
      f"特征维 {info['f_s_lst'][0].shape}")
