"""Ditto 实时流式数字人引擎。

设计要点：
1. LMDM 扩散按 25fps 生成运动序列（保证口型准确）
2. 运动与渲染都按官方 25fps 时间轴输出，保证口型同步不落后
3. warp 走官方 FP32 + autocast，decoder 走半精度，两者直通 CUDA Graph 输出模型画面
4. 对外暴露推流式接口：喂音频 → 逐帧吐 (帧序号, 时间戳, JPEG)

依赖 D:\\Ditto\\repo 的 core 代码与 D:\\Ditto\\checkpoints 权重。
"""

import hashlib
import json
import math
import os
import pickle
import random
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

REPO_DIR = r"D:\Ditto\repo"
CKPT_DIR = r"D:\Ditto\checkpoints"
if REPO_DIR not in sys.path:
    sys.path.insert(0, REPO_DIR)

import cv2
import numpy as np
import torch
import torch.nn.functional as F
from torch.nn.utils.spectral_norm import remove_spectral_norm

# 权重合计 2.16GB（NVMe）。默认 torch.load 会整块读入 + 反序列化，冷启动要
# 十几秒；mmap=True 让权重按需映射，省掉这部分拷贝（引擎里所有 load 都是
# 只读权重，没有就地修改）。非 zipfile 格式或调用方显式传参时自动回退。
# 权重加载：mmap=True 避免整块读入 + 反序列化。实测（212MB decoder.pth）
# torch.load(mmap=True) 只要 0.2s，瓶颈根本不在磁盘或 pickle 解析，而在
# 随后的 .to(cuda) 显存传输 —— 换 safetensors 零拷贝格式也只省 0.17s/文件，
# 不值得多存一份 570MB 副本（2026-12-01 实测，别再折腾这个方向）。
_TORCH_LOAD_ORIG = torch.load


def _torch_load_mmap(f, *args, **kwargs):  # noqa: ANN001
    kwargs.setdefault("mmap", True)
    try:
        return _TORCH_LOAD_ORIG(f, *args, **kwargs)
    except (RuntimeError, ValueError, TypeError):
        kwargs.pop("mmap", None)
        return _TORCH_LOAD_ORIG(f, *args, **kwargs)


torch.load = _torch_load_mmap

from core.atomic_components.audio2motion import Audio2Motion
from core.atomic_components.cfg import parse_cfg
from core.atomic_components.condition_handler import ConditionHandler
from core.atomic_components.motion_stitch import MotionStitch, bin66_to_degree

# 上传照片的抠像只在内存里做（用户要求：磁盘不保存任何处理后的 PNG）。
# 注册器读图后、人脸检测/特征提取前，把背景替换为中性色——decoder 会
# 忠实重建源图背景，源头替换后所有渲染帧的背景都是中性色，歪头也不露
# 照片背景。原图按用户上传原样落盘，重启/热切换加载时现抠现建。
#
# 注意：avatar_registrar / wav2feat 都在函数里延迟导入。它们会连带拉起
# insightface、mediapipe、onnxruntime（合计 2~4s），而这些只有「注册头像」
# 和「音频→运动」才用得到 —— 放在模块顶层等于每次启动都白付。
AvatarRegistrar = None      # 首次注册时才导入并赋值
Wav2Feat = None
_REGISTRAR_PATCHED = False


def _ensure_registrar_module():
    """首次注册头像时导入注册器并挂接双帧注册（幂等）。

    2026-12-04 双帧分流（根治，无开关无回退）：检测/关键点恒走原图帧
    ——原图是检测器的 native 分布，任意主体（真人/宠物/CG）置信度最大化；
    抠像帧只承担特征提取与渲染源（深色底 + 去污，客户端合成干净）。
    两帧几何逐像素一致（M 只由关键点决定），旧缓存与蒙版链路不受影响。
    """
    global AvatarRegistrar, _REGISTRAR_PATCHED
    if _REGISTRAR_PATCHED:
        return AvatarRegistrar
    from core.atomic_components import avatar_registrar as _mod

    orig_register = _mod.AvatarRegistrar.register

    def _register(self, source_path, n_frames=-1, **kwargs):
        return orig_register(self, source_path, n_frames=n_frames,
                             matte_fn=matte_avatar_photo, **kwargs)

    _mod.AvatarRegistrar.register = _register
    AvatarRegistrar = _mod.AvatarRegistrar
    _REGISTRAR_PATCHED = True
    return AvatarRegistrar
from core.models.decoder import Decoder
from core.models.warp_network import WarpNetwork

DATA_ROOT = os.path.join(CKPT_DIR, "ditto_pytorch")
CFG_PKL = os.path.join(CKPT_DIR, "ditto_cfg", "v0.4_hubert_cfg_pytorch.pkl")
DEV = "cuda"
SAMPLE_RATE = 16000
MOTION_FPS = 25      # 运动/LMDM 时间轴帧率（模型固定）
IDLE_LIP_KP = (6, 12, 14, 17, 19, 20)     # exp 里属于嘴部的关键点
IDLE_BANK_SEC = 0                         # 静音 LMDM 运动库：0=关闭（实测会带来循环感和面部拉扯）
IDLE_EXPR_EMOS = (("happy", 3), ("surprise", 6), ("sad", 5))   # 官方情绪索引
IDLE_EXPR_BASE_EMO = 4                    # 中性
IDLE_EXPR_MAX_DELTA = 0.006              # 限制空闲表情在关键点空间的最大形变量，避免腮部轮廓伸缩

# ── 说话运动增强：放大 LMDM 自身的运动 ──
# 设计原则（2026-11-28 二次返工）：LMDM 是真实说话视频训练的联合模型，
# 头姿/口型/平移/前伸(scale)天然耦合自然。此前在此之上手搓逐轴轨迹
# （yaw 游走、点头弹簧、roll 跟随等固定参数波形）与模型自身节奏打架，
# 观感"硬编码/晃动不自然"，已全部移除。
# 现在只做一件事：音量越大，模型自己的运动（头姿 + 平移 t + 前伸 scale）
# 按同一倍数均匀放大——放大已有自然运动，不发明新运动。
# 能量在产出端挂在 x_d_info 私有键 "_ges"=(energy, motion_time)，私有键
# 必须在进 stitch 前弹出（_mix_s_d_info 按 d0 逐键相对运算会 KeyError）。
# ctrl_motion 里 delta 先加后乘 alpha，base delta_pitch 按 /alpha 预除。
# 2026-11-30 收敛默认并 env 化：Ditto 是 2D 单图驱动，大倍数放大 LMDM 运动
# 会放大 2D 伪影（侧脸五官形变、嘴部"往一边歪"），用户要求整体幅度收敛。
GESTURE_ALPHA_GAIN = float(os.getenv("AVATAR_GESTURE_ALPHA_GAIN", "0.22") or 0.22)
GESTURE_ALPHA_MAX = float(os.getenv("AVATAR_GESTURE_ALPHA_MAX", "1.15") or 1.15)
GESTURE_TAIL_SEC = 0.35      # 句尾收零时长（收势帧回中性不跳变）

# 流式路径首窗提前量：音频 ≥ 这么多运动帧就 pad 开首窗（不必等满 3.2s 窗口）。
# 交付上限会 clamp 到真实帧数，pad 条件不会变成可见帧；窗口太小时口型预测
# 上下文不足，12 帧（0.48s）是"够 HuBERT 出特征 + LMDM 有据可依"的下限。
STREAM_FIRST_WINDOW_MIN_FRAMES = 12
_raw_swf = (os.getenv("AVATAR_STREAM_FIRST_WINDOW_FRAMES") or "").strip()
if _raw_swf:
    try:
        STREAM_FIRST_WINDOW_MIN_FRAMES = max(4, int(_raw_swf))
    except ValueError:
        pass

# ── 空闲/倾听微动增强 ──
# 情绪基的嘴部分量比例：0 = 情绪表情（眉眼颊）不动嘴。旧值 0.15 会让
# happy 基的微笑分量慢速淡入，被用户感知为"眨眼时嘴角上扬"（实测眨眼
# 波形对唇 kp 位移仅 ~0.0003，与眨眼无关）；嘴部动态由中性唇姿漂移承担。
IDLE_LIP_MASK_RATIO = 0.0
IDLE_LIP_POSTURE_MAX = 0.0015   # 中性唇姿微漂移上限（微张/抿嘴，不含微笑方向）
IDLE_CARRY_TAU = 1.2            # 说话→空闲姿态接力衰减时间常数（秒）
IDLE_SACC_MIN_DEG = 2.5         # 微扫视幅度（°等效视线偏移）
IDLE_SACC_MAX_DEG = 13.0        # 注视转移扫视幅度（°）
IDLE_SACC_GAIN = 1.0            # 扫视 exp 注入总增益
IDLE_BREATH_SCALE = 0.004       # 呼吸的 scale 起伏（胸廓/整体轻微起伏）
IDLE_BLINK_LONG_EVERY = (6, 12) # 平均每 6-12 次眨眼掺一次长眨眼（闭眼 ~1s）
# 眨眼基础间隔（帧，25fps）：折算 90~150 帧 = 3.6~6.0s，约 12~16 次/分。
# 真人静息眨眼率约 15~20 次/分，读屏时会降到 10 左右；原先 60~100 帧
# （2.4~4.0s＝≈20 次/分）实测偏快，用户反馈「眨眼太频繁」，故整体放慢。
IDLE_BLINK_GAP_FRAMES = (90, 150)
# 注视转移时补眨眼的概率与最小间隔：真人换注视点常伴随眨眼，但不是每次。
# 原来每次都补，叠加注视转移的高频（1.2~3.5s 一次）把眨眼率顶到 ~25 次/分。
IDLE_LOOK_BLINK_P = 0.18         # 注视转移补眨眼的概率
IDLE_BLINK_MIN_GAP_S = 2.2       # 两次眨眼最短间隔（秒），防止撞在一起

# ── 空闲唤醒模型（2026-12-02）──
# 问题：空闲态此前是「开环」的——无论刚说完、人走开十分钟、还是没人理，
# 画面统计分布完全一样；各通道（呼吸/注视/表情/唇姿/眨眼）各自独立抽随机，
# 像一组并行噪声，而不是「一个人」。
# 做法：一个慢变量 awake ∈ [0,1] 由空闲时长指数衰减，刚说完/刚被打断时
# 被抬起；所有空闲通道从它取参数（幅度/频率/概率），于是通道之间同源，
# 呈现「人在、走神、回神」的阶段变化，而不是均匀噪声。
# 只在 listen/think 都关闭（纯 idle）时推进；listening/thinking 不受影响。
IDLE_AWAKE_TAU = 42.0        # 空闲唤醒衰减时间常数（秒）
IDLE_AWAKE_HOOK_SEC = 8.0    # 说完/被打断后的保持段：这段时间唤醒不衰减
IDLE_AWAKE_FLOOR = 0.18      # 衰减下界：彻底走神也留一点点（全 0 会显得「死」）
# 回神：低唤醒持续够久后，眼睛先回镜头、头再跟上，落地时补一次眨眼。
# 这是「他注意到你了」的唯一主动事件，也是活人感最强的一笔。
IDLE_RETURN_SEC = (30.0, 70.0)   # 进入走神区间后隔多久回神（每次重抽）
# 回神门限：awake 衰减到「明显走神」区间才进入可能回神的状态。
# 按 TAU=42/HOOK=8 的衰减曲线，0.42 ≈ 空闲 60s（正好是人对视的舒服间隔）。
IDLE_RETURN_AWAKE = 0.42
IDLE_RETURN_NEXT_SEC = (70.0, 165.0)   # 两次回神之间的最短间隔（稀疏事件，别显得焦躁）
IDLE_RETURN_HOLD = (2.5, 6.0)    # 回神后「看着镜头」的停留时长（秒），之后重新放空
# 叹气：低唤醒长时间静坐后的自主呼吸事件（纯 scale 层，不走 LMDM）
IDLE_SIGH_SEC = (40.0, 95.0)     # 低唤醒后隔多久叹一次（每次重抽）
IDLE_SIGH_DUR = (1.6, 2.6)       # 单次叹气时长（秒）
IDLE_SIGH_GAIN = 1.9             # 叹气时呼吸 scale 的相对起伏（1.0 = 正常幅度）
# 空闲行为（回神/叹气）结束后，实时渲染再多留一会儿的余量（秒）：
# 让落地眨眼完整播完，不被预烘焙池中途裁掉（池侧读 idle_busy_until）。
IDLE_BUSY_SETTLE_S = 2.0
# 眨眼间隔随唤醒度缩放：走神时眨眼变慢（真人专注/放空都会压低眨眼率）
IDLE_BLINK_SCALE_MIN = 1.55      # awake=0 时眨眼间隔拉长到 1.55×
# ── 幅度硬约束（Ditto 是 2D 单图驱动，大角度会放大侧脸形变与嘴部歪斜）──
# 空闲的所有动作都必须是「微动」：能看出来，但不能大。这几个值是上限，
# 改动前请确认不会让五官超出 source 图能自然形变的范围。
IDLE_GAZE_YAW_MAX = 2.2          # 随机注视的 yaw 上限（°），原设计值，不放宽
IDLE_DRIFT_HOLD = 0.6            # 走神时注视停留时长的额外放大（只拉长、不加大角度）
IDLE_LOOK_SHARE_MAX = 0.70       # 头部跟随视线的比例上限（眼先动、头后跟）

# ── 眨眼唇稳（2026-11-30）──
# 挖帧眨眼表的闭眼关键点几何会经 warp 网络/解码器在整张中脸生成「挤眼笑」：
# 嘴角上扬、脸颊抬高（实测闭眼峰值帧中脸形变 8.5，比眼部变化 5.4 还大；
# exp 层唇分量已清零仍无解——缩幅/合成 y 位移/单 kp 驱动均等比缩小闭眼与
# 笑，闭眼与笑容在解码器里绑死，无关键点级分离解）。空闲 9fps 交付下一次
# 眨眼只采样 ~3 帧，深闭眼帧一停 110~330ms，被感知为「眨眼带嘴角跳动」。
# 修法：深闭眼帧保留眼部，下半脸（鼻翼以下至下巴）合成自上一睁眼帧（羽化），
# 头部移动量在 111ms 内 <1px，接缝不可见。AVATAR_BLINK_LIP_FIX=0 关闭。
BLINK_LIP_FIX_Y0 = 0.56        # 合成区上缘（闭眼睑线 ~0.53 之下、嘴角 ~0.60 之上）
BLINK_LIP_FIX_Y1 = 0.96        # 下缘（含下巴）
BLINK_LIP_FIX_X0 = 0.12
BLINK_LIP_FIX_X1 = 0.88
BLINK_LIP_FIX_FEATHER = 0.015  # 羽化 sigma（占短边比例；带窄防越睑线）
BLINK_LIP_FIX_ROW_THR = 0.004  # 眨眼行幅度阈值（超过视为深闭眼帧；睁眼行 0 恒为 0）



def _log(msg):
    print(f"[ditto] {msg}", flush=True)


class _GraphLMDM:
    """保持官方 LMDM 采样逻辑，只将每步去噪网络固化为 CUDA Graph。"""

    def __init__(self, base, enabled: bool):
        self.base = base
        self.enabled = enabled
        self.sampling_timesteps = None
        self._graph = None
        self._disabled = False
        self._x = self._kp = self._aud = self._time = None
        self._pred = self._start = None

    def __getattr__(self, name):
        return getattr(self.base, name)

    def setup(self, sampling_timesteps):
        if (self.sampling_timesteps == sampling_timesteps
                and (self._graph is not None or not self.enabled or self._disabled)):
            return
        self._graph = None
        self._x = self._kp = self._aud = self._time = None
        self._pred = self._start = None
        self.base.setup(sampling_timesteps)
        self.sampling_timesteps = sampling_timesteps

    @torch.no_grad()
    def _capture(self, kp_cond, aud_cond):
        model = self.base.model
        self._x = torch.zeros(
            (1, self.base.seq_frames, self.base.motion_feat_dim), device=DEV
        )
        self._kp = torch.zeros_like(torch.from_numpy(kp_cond), device=DEV)
        self._aud = torch.zeros_like(torch.from_numpy(aud_cond), device=DEV)
        self._time = torch.zeros((1,), device=DEV, dtype=torch.long)
        self._pred = torch.empty_like(self._x)
        self._start = torch.empty_like(self._x)

        def one_step():
            with torch.autocast(device_type="cuda", dtype=torch.float16):
                pred, start = model.model_predictions(
                    self._x, self._kp, self._aud, self._time
                )
            self._pred.copy_(pred.float())
            self._start.copy_(start.float())

        stream = torch.cuda.Stream()
        stream.wait_stream(torch.cuda.current_stream())
        with torch.cuda.stream(stream):
            for _ in range(3):
                one_step()
        torch.cuda.current_stream().wait_stream(stream)
        torch.cuda.synchronize()

        graph = torch.cuda.CUDAGraph()
        with torch.cuda.graph(graph):
            one_step()
        self._graph = graph
        torch.cuda.synchronize()
        _log(f"LMDM 单步 CUDA Graph 捕获完成（{self.sampling_timesteps} 步）")

    @torch.no_grad()
    def __call__(self, kp_cond, aud_cond, sampling_timesteps):
        if not self.enabled or self._disabled or self.base.model_type != "pytorch":
            return self.base(kp_cond, aud_cond, sampling_timesteps)
        if self.sampling_timesteps != sampling_timesteps:
            self.setup(sampling_timesteps)
        if self._graph is None:
            try:
                self._capture(kp_cond, aud_cond)
            except Exception as exc:  # noqa: BLE001
                self._disabled = True
                _log(f"LMDM CUDA Graph 不可用，回退逐帧: {exc}")
                return self.base(kp_cond, aud_cond, sampling_timesteps)

        model = self.base.model
        self._kp.copy_(torch.from_numpy(kp_cond).to(DEV))
        self._aud.copy_(torch.from_numpy(aud_cond).to(DEV))
        x = torch.randn(
            (1, self.base.seq_frames, self.base.motion_feat_dim), device=DEV
        )
        self._x.copy_(x)

        i = 0
        for _, time_next in model.time_pairs:
            self._time.fill_(int(model.time_cond_list[i].detach().item()))
            self._graph.replay()
            x_start = self._start
            if time_next < 0:
                x = x_start
            else:
                x = (x_start * model.alpha_next_sqrt_list[i]
                     + model.c_list[i] * self._pred
                     + model.sigma_list[i] * model.noise_list[i])
                self._x.copy_(x)
            i += 1
        return x.float().cpu().numpy()

# ── 人物抠像与蒙版（MODNet 真 alpha matting）──
# 二值分割只给硬边界（发丝间隙的原图背景像素无法清理，白边反复复发），
# matting 给逐像素真透明度：发丝半透明、间隙 alpha≈0，白边从机制上消失。
AVATAR_BG_FILL_RGB = (14, 14, 16)   # 背景填充色（RGB），与客户端面板深底同款

_MODNET = None
_MODNET_TRIED = False


def _modnet_session():
    """懒加载 MODNet ONNX（一次性）；缺文件/onnxruntime 不可用返回 None。"""
    global _MODNET, _MODNET_TRIED
    if _MODNET_TRIED:
        return _MODNET
    _MODNET_TRIED = True
    try:
        import onnxruntime as ort

        path = os.path.join(
            os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
            "models", "modnet.onnx")
        if not os.path.exists(path):
            _log(f"MODNet 模型缺失，抠像/蒙版停用: {path}")
            return None
        _MODNET = ort.InferenceSession(
            path, providers=["CUDAExecutionProvider", "CPUExecutionProvider"])
        _log("MODNet matting 就绪")
    except Exception as exc:  # noqa: BLE001
        _log(f"MODNet 初始化失败，抠像/蒙版停用: {exc}")
        _MODNET = None
    return _MODNET


def _matte_modnet_alpha(rgb_u8: np.ndarray) -> np.ndarray | None:
    """MODNet 推理：返回原尺寸 [0,1] float alpha；失败返回 None。"""
    sess = _modnet_session()
    if sess is None:
        return None
    h, w = rgb_u8.shape[:2]
    inp = cv2.resize(rgb_u8, (512, 512), interpolation=cv2.INTER_AREA)
    x = (inp.astype(np.float32) / 127.5 - 1.0).transpose(2, 0, 1)[None]
    out = sess.run(None, {sess.get_inputs()[0].name: x})[0]
    alpha = np.clip(np.squeeze(out), 0.0, 1.0)
    if alpha.ndim != 2:
        return None
    return cv2.resize(alpha, (w, h), interpolation=cv2.INTER_LINEAR)


def matte_avatar_photo(rgb: np.ndarray) -> np.ndarray:
    """上传照片预处理：MODNet 真 alpha 抠像 + 背景去污染（despill），
    背景替换为中性填充色。MODNet 不可用/失败时原样返回（绝不挡上传）。

    半透明像素 C = F·α + B0·(1-α)（B0=原图背景色），直接合成会保留
    B0 的亮色成分 → 头发外圈浅色描边。去污染闭式解（无 α 除法，低 alpha
    稳定）：最终 = C + (fill - B0)·(1-α)——背景像素精确变填充色，边缘
    残留的背景色成分被完全扣除，白边/彩边根治。
    """
    try:
        rgb_u8 = np.ascontiguousarray(
            np.clip(rgb, 0, 255).astype(np.uint8)) if rgb.dtype != np.uint8 \
            else np.ascontiguousarray(rgb)
        mod_alpha = _matte_modnet_alpha(rgb_u8)
        if mod_alpha is None:
            _log("MODNet 不可用，跳过抠像，保留原图背景")
            return rgb_u8
        # 全主体适配（2026-12-04）：MODNet 是人像模型，对宠物/CG/罕见主体
        # 没把握时整图 alpha 都偏低——此时低 alpha 抑制与换底会把主体压暗。
        # 主体置信度过低（最高 alpha 都站不上 0.5）直接放弃抠像保留原图，
        # 绝不挡上传、绝不损伤主体。
        if float(mod_alpha.max()) < 0.5:
            _log("主体置信度过低（非典型人像主体），跳过抠像保留原图")
            return rgb_u8
        # 低 alpha 抑制：发丝外围的软光晕密度压低（连续曲线避免分层；
        # alpha>0.35 的实体发丝不受影响）
        a = mod_alpha
        alpha_s = a * (0.45 + 0.55 * np.clip(a / 0.35, 0.0, 1.0))
        alpha_s = cv2.GaussianBlur(alpha_s, (3, 3), 0)
        # 连通域过滤（2026-12-04）：原图背景上的离岛误检块若不清，会带着
        # 原始背景色被烤进引擎源图，渲染帧里就成了抠不掉的黑色浮团
        alpha_s = _keep_main_component(alpha_s)
        # B0 = 确信背景像素（α<0.05）的中位色；不足则退回图像边框采样
        bg_mask = a < 0.05
        if float(bg_mask.sum()) >= 100:
            b0 = np.median(rgb_u8[bg_mask].astype(np.float32), axis=0)
        else:
            border = np.concatenate([
                rgb_u8[:, :4].reshape(-1, 3), rgb_u8[:, -4:].reshape(-1, 3),
                rgb_u8[:4, :].reshape(-1, 3), rgb_u8[-4:, :].reshape(-1, 3)])
            b0 = np.median(border.astype(np.float32), axis=0)
        shift = (np.array(AVATAR_BG_FILL_RGB, dtype=np.float32) - b0)
        decont = rgb_u8.astype(np.float32) \
            + shift[None, None, :] * (1.0 - alpha_s[..., None])
        # 低 alpha 区硬替换为填充色（despill 公式假设纯色背景；对复杂
        # 背景的场景画/渐变底，α≈0 区域直接换底，过渡带平滑混合）
        fill = np.zeros_like(rgb_u8, dtype=np.float32)
        fill[..., 0] = AVATAR_BG_FILL_RGB[0]
        fill[..., 1] = AVATAR_BG_FILL_RGB[1]
        fill[..., 2] = AVATAR_BG_FILL_RGB[2]
        w_keep = np.clip((alpha_s - 0.02) / 0.23, 0.0, 1.0)[..., None]
        out = decont * w_keep + fill * (1.0 - w_keep)
        return np.clip(out, 0, 255).astype(np.uint8)
    except Exception as exc:  # noqa: BLE001
        _log(f"上传照片抠像失败，保留原图: {exc}")
        return rgb if rgb.dtype == np.uint8 else np.clip(rgb, 0, 255
                                                         ).astype(np.uint8)


def _keep_main_component(alpha: np.ndarray, thr: float = 0.5) -> np.ndarray:
    """只保留与最大连通域相连的人物区域，离岛误检清零。

    MODNet 对「深发贴深底」（渲染帧背景是深色填充）有离岛误检：背景上
    浮着与人物不相连的黑团/碎屑，alpha 还不低（实测 p50≈0.6）——直接
    合成就是用户看到的「没抠干净的黑影」。人物主体是图像里最大的
    alpha 连通域，与它不相连的小岛一律清零（发丝都与头部相连，无误伤）。
    """
    binary = (alpha > thr).astype(np.uint8)
    n, labels, stats, _ = cv2.connectedComponentsWithStats(binary, connectivity=8)
    if n <= 2:            # 只有背景 + 一个主体：无需过滤
        return alpha
    largest = 1 + int(np.argmax(stats[1:, cv2.CC_STAT_AREA]))
    out = alpha.copy()
    out[labels != largest] = 0.0
    return out


def _compute_person_masks(rgb: np.ndarray) -> tuple[np.ndarray, np.ndarray | None]:
    """客户端合成蒙版 + 抠图专用真 alpha（一次 MODNet 推理双产出）。

    返回 (live_mask, cutout_alpha)：
    - live_mask：给实时视频做 dstIn 的蒙版，uint8 H×W，255=人物；
    - cutout_alpha：[0,1] 真 alpha（未外扩），供静态抠图无环合成，
      None = MODNet 不可用（cutout 退回 live_mask 合成）。

    2026-12-04 v3 修订（换头像后仍有黑影）：v2 的外扩背景环还带 60%
    alpha——环里像素是渲染帧的深色背景（AVATAR_BG_FILL_RGB），亮底上
    依然显形为灰黑描边。压到 25%（blur 7×7 → 5×5）：静止时几乎不可见，
    头动 1-2px 内仍保真（轻微软过渡），不再出现实心深色带。抠图则彻底
    不用外扩环（静态图不需要头动容差），走真 alpha + 逆 premultiply
    去污（见 _cutout_png_bytes），机制上无环。失败回退全 255（不透明，
    同旧行为）。注册期调用一次，不占帧预算。
    """
    rgb_u8 = np.ascontiguousarray(
        np.clip(rgb, 0, 255).astype(np.uint8)) if rgb.dtype != np.uint8 \
        else np.ascontiguousarray(rgb)
    alpha = _matte_modnet_alpha(rgb_u8)
    if alpha is None:
        return np.full(rgb_u8.shape[:2], 255, dtype=np.uint8), None
    # 连通域过滤：清掉深底上的离岛误检（浮在背景上的黑团），再进外扩羽化
    alpha = _keep_main_component(alpha)
    m = (alpha * 255.0 + 0.5).astype(np.uint8)
    m = cv2.dilate(m, np.ones((3, 3), np.uint8))
    m = cv2.GaussianBlur(m, (5, 5), 0)
    # 外扩背景区（原图 alpha<0.08）alpha 上限 25%：深色环只剩极淡的软边；
    # 人物本体（alpha≥0.08，含发丝）不受影响
    bg_soft = np.clip(alpha / 0.08, 0.0, 1.0)
    m = np.clip(
        m.astype(np.float32) * (0.25 + 0.75 * bg_soft), 0, 255).astype(np.uint8)
    return m, alpha


def _mask_png_bytes(mask: np.ndarray) -> bytes:
    """蒙版编码为 PNG：RGB=白、alpha=蒙版（客户端 dstIn 合成只看 alpha）。"""
    h, w = mask.shape[:2]
    rgba = np.dstack(
        [np.full((h, w), 255, dtype=np.uint8)] * 3 + [mask])
    ok, buf = cv2.imencode(".png", rgba, [cv2.IMWRITE_PNG_COMPRESSION, 6])
    if not ok:
        raise RuntimeError("mask png 编码失败")
    return buf.tobytes()


def _cutout_png_bytes(rgb: np.ndarray, mask: np.ndarray,
                      cutout_alpha: np.ndarray | None = None) -> bytes:
    """渲染中性帧 → 透明 PNG（静态兜底用的「抠好的图」）。

    只在注册/换头像时算一次并随注册缓存落盘：客户端静态层直接显示它，
    打开面板不再重复抠图，也不会先闪一张带原始背景的图。

    2026-12-04 v3：带 cutout_alpha（MODNet 真 alpha，未外扩）时走
    「逆 premultiply 去污」合成——渲染帧边缘像素是 P = F·α + BG·(1-α)
    （BG=深色背景填充），直接乘蒙版会把 (1-α)·BG·α 的深色残留烘进环里
    （「抠图有黑影没抠干净」的直接来源）。这里解出真前景
    F = (P - BG·(1-α)) / α 再按 α 合成：发丝边缘恢复真实颜色，深色环
    机制上消失。α<0.04 的软光晕区整体压到全透明（ramp 平滑无锯齿）。
    cutout_alpha 为 None（旧调用/MODNet 不可用）时退回 mask 直乘。
    """
    rgb_u8 = (np.ascontiguousarray(np.clip(rgb, 0, 255).astype(np.uint8))
              if rgb.dtype != np.uint8
              else np.ascontiguousarray(rgb))
    h, w = rgb_u8.shape[:2]
    if cutout_alpha is not None and \
            cutout_alpha.shape[:2] == rgb_u8.shape[:2]:
        a = np.clip(cutout_alpha.astype(np.float32), 0.0, 1.0)
        bg = np.array(AVATAR_BG_FILL_RGB, dtype=np.float32)
        safe_a = np.clip(a, 1e-3, 1.0)[..., None]
        # P = F·α + BG·(1-α) → F = (P - BG·(1-α)) / α（低 α 噪声放大靠 clamp 兜住）
        fg = (rgb_u8.astype(np.float32) - bg * (1.0 - safe_a)) / safe_a
        fg = np.clip(fg, 0.0, 255.0)
        # 极低 alpha 的软光晕（MODNet 对背景的误检/羽化尾）整体归零
        keep = np.clip((a - 0.04) / 0.08, 0.0, 1.0)
        a_out = (a * keep * 255.0 + 0.5).astype(np.uint8)
        bgr = cv2.cvtColor(fg.astype(np.uint8), cv2.COLOR_RGB2BGR)
        bgra = np.dstack([bgr, a_out])
        ok, buf = cv2.imencode(".png", bgra, [cv2.IMWRITE_PNG_COMPRESSION, 6])
        if not ok:
            raise RuntimeError("cutout png 编码失败")
        return buf.tobytes()
    m = mask
    if m.shape[0] != h or m.shape[1] != w:
        m = cv2.resize(m, (w, h), interpolation=cv2.INTER_LINEAR)
    bgr = cv2.cvtColor(rgb_u8, cv2.COLOR_RGB2BGR)
    bgra = np.dstack([bgr, m])
    ok, buf = cv2.imencode(".png", bgra, [cv2.IMWRITE_PNG_COMPRESSION, 6])
    if not ok:
        raise RuntimeError("cutout png 编码失败")
    return buf.tobytes()


class _BehaviorSched:
    """单通道拟人行为调度器（2026-11-29 设计原则落地）。

    状态机只负责「现在是什么状态」的软监测；状态内的动作由这里按状态
    权重从行为曲目里轮换播放——同类行为不连播、时长随机、允许静默，
    基础层（呼吸/眨眼/微扫视/头姿游走）恒在。目的：无限逼近真人在该
    状态下会做出的动作组合，而不是固定节拍的硬编码模式。

    单通道：同一时刻只有一个主动行为在演，输出经平滑包络后由
    _listening/_thinking 的 pose/expr 层消费。
    """

    # 行为曲目权重（按状态配比；聆听者点头但也会歪头/瞥开/挑眉/微笑/静听；
    # 思考者不点头——以视线漂移、侧倾和静默为主）
    WEIGHTS = {
        "listening": {"nod": .26, "tilt": .16, "gaze_away": .12,
                      "brow": .18, "smile": .10, "still": .18},
        "thinking": {"nod": .00, "tilt": .18, "gaze_away": .32,
                     "brow": .12, "smile": .00, "still": .38},
        # 空闲（2026-12-02）：此前没有 idle 曲目，空闲态完全不经过调度器。
        # 空闲的人不点头、不对着空气笑；以静默 + 侧倾 + 视线漂移为主，
        # 偶有轻微的挑眉/抿嘴（自己想到什么的那种「微表情」）。
        "idle": {"nod": .02, "tilt": .20, "gaze_away": .26,
                 "brow": .10, "smile": .00, "still": .42},
    }

    def __init__(self):
        self.state = "idle"
        self.name = "still"
        self.t0 = 0.0
        self.dur = 0.0
        self.params = {}
        self._last = None
        # 空闲唤醒度（只由引擎在纯 idle 时写入，见 _idle_awake_update）
        self.awake = 1.0

    def _pick(self, t: float, state: str):
        weights = self.WEIGHTS.get(state)
        if not weights:
            self.name = "still"
            self.params = {}
            self.dur = random.uniform(1.0, 2.0)
            self.t0 = t
            return
        names = [n for n, w in weights.items() if w > 0 and n != self._last]
        picks = [weights[n] for n in names]
        name = random.choices(names, weights=picks, k=1)[0]
        self._last = name
        self.name = name
        self.t0 = t
        p = self.params = {}
        if name == "nod":
            p["amp"] = random.uniform(0.9, 2.6)
            p["waves"] = 2 if random.random() < 0.3 else 1
            self.dur = p["waves"] * random.uniform(0.5, 0.8)
        elif name == "tilt":
            p["side"] = random.choice((-1.0, 1.0)) * random.uniform(0.8, 2.2)
            self.dur = random.uniform(2.0, 5.0)
        elif name == "gaze_away":
            p["yaw"] = random.choice((-1.0, 1.0)) * random.uniform(1.2, 2.6)
            p["pitch"] = (random.uniform(-1.6, -0.6)   # 思考者视线偏上
                          if state == "thinking" else random.uniform(-0.5, 0.5))
            self.dur = random.uniform(1.5, 3.5)
        elif name == "brow":
            p["w"] = random.uniform(0.22, 0.42)
            self.dur = random.uniform(1.6, 2.8)
        elif name == "smile":
            p["w"] = random.uniform(0.20, 0.38)
            self.dur = random.uniform(2.0, 3.5)
        else:   # still
            self.dur = random.uniform(1.5, 4.0)
        # 唤醒度调制（2026-12-02）：走神时动作变轻、变少、拖得更长。
        # 只乘幅度/拉长时长，不改变行为语义（点头还是点头，不会变成别的动作）。
        if state == "idle":
            aw = float(getattr(self, "awake", 1.0))
            amp_k = 0.55 + 0.45 * aw
            for k in ("amp", "side", "yaw", "pitch", "w"):
                if k in p:
                    p[k] *= amp_k
            self.dur *= 1.0 + 0.5 * (1.0 - aw)

    def gaze_target(self):
        """gaze_away 行为进行中时返回 (yaw°, pitch°) 注视目标，否则 None。"""
        if self.name == "gaze_away":
            return (self.params["yaw"], self.params["pitch"])
        return None

    def update(self, t: float, state: str) -> None:
        if state != self.state:
            self.state = state
            self._last = None
            self._pick(t, state)
        elif t >= self.t0 + self.dur:
            self._pick(t, state)

    def envelope(self) -> float:
        """行为包络：首尾 0.4s 平滑起落，中段 1。"""
        u_in = min(1.0, max(0.0, (time.monotonic() - self.t0) / 0.4))
        u_out = min(1.0, max(0.0, (self.t0 + self.dur - time.monotonic()) / 0.4))
        a = min(u_in, u_out)
        return a * a * (3 - 2 * a)


def _frame_energy(audio_16k: np.ndarray, total: int, apply_tail: bool = True) -> np.ndarray:
    """25fps 运动帧的音频能量（说话手势层输入）：逐帧 RMS → 快攻慢释包络
    → 按句内 90 分位归一化到 [0,1]。

    offline（整段音频已知）apply_tail=True 直接把句尾收零烧进数组；
    流式（音频陆续到达、句尾未知）传 False，由 emit 端在 finish 后补收零。
    """
    if total <= 0:
        return np.zeros(0, dtype=np.float32)
    win = SAMPLE_RATE // MOTION_FPS          # 640 采样 = 40ms
    audio = np.asarray(audio_16k, dtype=np.float32)
    need = total * win
    if len(audio) >= need:
        frames = audio[:need].reshape(total, win)
    else:
        pad = np.zeros(need - len(audio), dtype=np.float32)
        frames = np.concatenate([audio, pad]).reshape(total, win)
    rms = np.sqrt((frames * frames).mean(axis=1) + 1e-9)
    a_att = 1.0 - math.exp(-1.0 / (0.08 * MOTION_FPS))   # 快攻 ~80ms：跟上音节
    a_rel = 1.0 - math.exp(-1.0 / (0.25 * MOTION_FPS))   # 慢释 ~250ms：不抖
    env = np.empty(total, dtype=np.float32)
    prev = 0.0
    for i, v in enumerate(rms):
        prev += (float(v) - prev) * (a_att if v > prev else a_rel)
        env[i] = prev
    hot = env[env > 1e-4]
    ref = float(np.percentile(hot, 90)) if hot.size else 0.0
    if ref <= 0.0:
        return np.zeros(total, dtype=np.float32)
    e = np.clip(env / ref, 0.0, 1.0)
    if apply_tail:
        tail = int(GESTURE_TAIL_SEC * MOTION_FPS)
        if tail > 0 and total > tail:
            e[total - tail:] *= np.linspace(1.0, 0.0, tail, dtype=np.float32)
    return e


# ── 头像注册产物缓存 ────────────────────────────────────────────────────
# 抠像（MODNet）+ 人脸检测/特征（insightface + motion/appearance extractor）
# 与空闲表情基、人物蒙版，只取决于「原图字节 + 引擎参数」，跟进程生命周期
# 无关。服务每次重启后客户端上传的还是同一张图，整段重跑（实测 ~8.4s）
# 没有意义。这里按原图内容哈希落盘，命中即跳过整段注册。
#
# 隐私边界：缓存是头像的衍生物（含抠像后的 RGB 与蒙版），仅存在本机
#   avatar-talk-service/data/avatar-cache/；换头像时自动清理旧文件；
#   AVATAR_CACHE=0 可彻底关闭（回到每次现算）。
AVATAR_CACHE_ENABLED = (os.environ.get("AVATAR_CACHE") or "1").strip().lower() \
    not in ("0", "false", "no", "off")
AVATAR_CACHE_DIR = os.path.join(
    os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "data", "avatar-cache")
# 注册算法 / 表情基 / 蒙版逻辑一改就 +1，旧缓存自动作废，避免读到过期产物。
# v2（2026-12-04）：人物蒙版收紧羽化（修手机端黑影，见 _compute_person_masks）
# v3（2026-12-04）：换头像后仍有黑影——外扩环 alpha 60%→25%、抠图改走
#   真 alpha + 逆 premultiply 去污（见 _compute_person_masks/_cutout_png_bytes）
# v4（2026-12-04）：MODNet 离岛误检（深发贴深底浮黑团）——抠像与蒙版均加
#   最大连通域过滤（见 _keep_main_component）
AVATAR_CACHE_VERSION = 4


def _avatar_cache_key(avatar_path: str, params: dict) -> str | None:
    """原图内容 + 引擎参数的哈希。同一张图无论上传多少次都命中同一个 key。"""
    if not AVATAR_CACHE_ENABLED:
        return None
    try:
        h = hashlib.sha256()
        with open(avatar_path, "rb") as f:
            for chunk in iter(lambda: f.read(1 << 20), b""):
                h.update(chunk)
        h.update(json.dumps(params, sort_keys=True, default=str).encode("utf-8"))
        h.update(f"v{AVATAR_CACHE_VERSION}".encode("ascii"))
        return h.hexdigest()[:32]
    except Exception:  # noqa: BLE001
        return None


def _avatar_cache_load(key: str | None) -> dict | None:
    if not key:
        return None
    path = os.path.join(AVATAR_CACHE_DIR, f"{key}.pkl")
    try:
        if not os.path.exists(path):
            return None
        with open(path, "rb") as f:
            data = pickle.load(f)
        if not isinstance(data, dict) or data.get("version") != AVATAR_CACHE_VERSION:
            return None
        return data
    except Exception as exc:  # noqa: BLE001
        # 缓存损坏/版本不符/依赖变更：静默回退到完整注册，绝不影响可用性
        _log(f"头像缓存不可用，改走完整注册: {exc}")
        return None


def _avatar_cache_save(key: str | None, payload: dict) -> None:
    if not key:
        return
    try:
        os.makedirs(AVATAR_CACHE_DIR, exist_ok=True)
        path = os.path.join(AVATAR_CACHE_DIR, f"{key}.pkl")
        tmp = f"{path}.tmp"
        with open(tmp, "wb") as f:
            pickle.dump({**payload, "version": AVATAR_CACHE_VERSION},
                        f, protocol=pickle.HIGHEST_PROTOCOL)
        os.replace(tmp, path)
        # 单头像场景：只留最新一份，换头像后旧缓存立即作废（隐私 + 省空间）
        for name in os.listdir(AVATAR_CACHE_DIR):
            if name.endswith(".pkl") and name != os.path.basename(path):
                try:
                    os.remove(os.path.join(AVATAR_CACHE_DIR, name))
                except OSError:
                    pass
        _log(f"头像注册缓存已保存 {os.path.basename(path)} "
             f"({os.path.getsize(path) / 1e6:.1f}MB)")
    except Exception as exc:  # noqa: BLE001
        _log(f"头像缓存写入失败（不影响本次加载）: {exc}")


class DittoEngine:
    def __init__(
        self,
        avatar_path: str | None = None,
        max_dim: int = 1920,
        steps: int = 50,
        pose_alpha: float = 1.0,
        gesture_gain: float = 1.0,
        smooth_k: int = 1,
        emo=4,               # 中性为底；实际使用官方 cfg 的情绪序列
        use_graph: bool = True,
        jpeg_quality: int = 82,
        dec_size: int = 64,
    ):
        torch.backends.cudnn.benchmark = True

        t0 = time.time()
        (
            avatar_registrar_cfg,
            condition_handler_cfg,
            lmdm_cfg,
            stitch_network_cfg,
            warp_network_cfg,
            decoder_cfg,
            wav2feat_cfg,
            default_kwargs,
        ) = parse_cfg(CFG_PKL, DATA_ROOT)
        self.default_kwargs = default_kwargs
        _t_cfg = time.time()
        _log(f"[骨架] 配置解析 {_t_cfg - t0:.1f}s")

        # 关键：registrar(检测+特征，9s) 只有「首次注册/换头像」才用得到，
        # 头像缓存命中时完全不需要 —— 启动时压根不装它（懒加载）。
        # 也不做多线程并行构造：torch.load 反序列化持 GIL，实测 11.8s 比
        # 串行 6.5s 还慢。启动关键路径 = 渲染链 + HuBERT，约 6.5s。
        # 显式初始化 CUDA 上下文，避免首次渲染时才付这笔钱。
        t_par = time.time()
        t_cuda = time.time()
        torch.zeros(1, device=DEV)
        _log(f"[骨架] CUDA 上下文 {time.time() - t_cuda:.1f}s")
        self._registrar_cfg = avatar_registrar_cfg
        self._registrar = None
        self._registrar_future = None
        self.cond_handler = ConditionHandler(**condition_handler_cfg)
        self.a2m = Audio2Motion(lmdm_cfg)
        self.stitch = MotionStitch(stitch_network_cfg)
        self.warp = WarpNetwork(**warp_network_cfg)
        self.decoder = Decoder(**decoder_cfg)
        # HuBERT（1.4GB ONNX）按需加载：空闲/倾听/思考渲染完全不需要它，
        # 只有「音频→运动」才用。启动关键路径因此再省 4~6s。
        self._wav2feat = None
        self._wav2feat_cfg = wav2feat_cfg
        self._wav2feat_lock = threading.Lock()
        self.decoder.model.to(memory_format=torch.channels_last)
        _log(f"[骨架] 关键网络就绪 {time.time() - t_par:.1f}s"
             f"（registrar / HuBERT 均懒加载）")
        _t_net = time.time()
        _log(f"[骨架] 六个网络构造 {_t_net - _t_cfg:.1f}s（累计 {_t_net - t0:.1f}s）")

        self.jpeg_quality = jpeg_quality
        self.dec_size = dec_size
        self.dtype = torch.float32
        self.decoder_dtype = torch.float16
        self.ch_info = default_kwargs.get("ch_info")
        # 头像相关参数留存：热切换时复用，避免重建整个 Engine
        self.max_dim = max_dim
        self.steps = steps
        self.pose_alpha = pose_alpha
        self.gesture_gain = float(gesture_gain)
        self.smooth_k = smooth_k
        # 说话/空闲共用的常量头姿基准（官方 delta_pitch=2），两边必须一致
        self.base_ctrl = {}
        self.emo = emo
        self.use_graph = use_graph
        self.a2m.lmdm = _GraphLMDM(self.a2m.lmdm, enabled=use_graph)
        self.avatar_path = None
        self.source_info = None
        self._graph = None
        self._st_xs = None
        self._st_xd = None
        self._st_out = None
        self.xs_t = None
        self._last_motion = None
        self._speech_continuation_pending = False
        self._last_motion_at = 0.0
        # 官方 cfg 里的 600 帧自然情绪序列游标：跨句连续推进，表情不会每句重来
        self._emo_cursor = 0

        # 空闲微动调度状态（全部按全局时间 t 推进）
        self._idle_last_t = None
        # 头姿两层随机游走：慢层负责整体姿势漂移，快层负责无意识的小调整
        self._pose_slow_now = [0.0, 0.0, 0.0]
        self._pose_slow_from = [0.0, 0.0, 0.0]
        self._pose_slow_to = [0.0, 0.0, 0.0]
        self._pose_slow_t0 = 0.0
        self._pose_slow_dur = 1.0
        self._pose_slow_next = 0.0
        self._pose_fast_now = [0.0, 0.0, 0.0]
        self._pose_fast_from = [0.0, 0.0, 0.0]
        self._pose_fast_to = [0.0, 0.0, 0.0]
        self._pose_fast_t0 = 0.0
        self._pose_fast_dur = 1.0
        self._pose_fast_next = 0.0
        # 呼吸：相位累积，周期和幅度缓慢漂移，避免固定节拍
        self._breath_phase = 0.0
        self._breath_period = 5.2
        self._breath_amp = 0.45
        self._breath_reseed = 0.0
        # 注视转移只驱动头部
        self._look_head_now = [0.0, 0.0, 0.0]
        self._look_head_from = [0.0, 0.0, 0.0]
        self._look_head_to = [0.0, 0.0, 0.0]
        self._look_head_t0 = 0.0
        self._look_head_dur = 0.6
        self._look_next = 0.0
        # 每个人偏好某一侧（约 65%），避免左右对称的机械感
        self._look_side_bias = random.choice((-1.0, 1.0))
        # 眼球扫视：眼睛先动、头后跟（真实注视转移的眼-头时序）
        self._sacc_now = [0.0, 0.0]      # 当前视线偏移（°等效 yaw/pitch）
        self._sacc_from = [0.0, 0.0]
        self._sacc_to = [0.0, 0.0]
        self._sacc_t0 = -1.0
        self._sacc_dur = 0.1
        self._sacc_next = 0.0
        self._force_blink_at = None      # 扫视后强排一次眨眼的时间点
        self._last_blink_at = 0.0        # 上一次眨眼的墙钟时刻（限制补眨眼的最小间隔）
        # 眨眼唇稳状态（见 BLINK_LIP_FIX_* 常量注释）
        self._blink_lip_fix = (os.getenv("AVATAR_BLINK_LIP_FIX") or "1") != "0"
        self._idle_prev_open = None      # 上一睁眼空闲帧（合成源，uint8 RGB）
        self._lip_fix_mask_cache = None  # 羽化掩码缓存（按帧尺寸）
        self._blink_lip_fix_logged = False
        # ── 空闲唤醒模型（见 IDLE_AWAKE_* 常量注释）──
        self._awake = 1.0                # 当前唤醒度 0..1
        self._awake_t0 = None            # 本次「高唤醒」起算时刻（monotonic）
        self._awake_t_min = None         # 上一次推进时传入的 t（None=首次；检测时间轴跳变）
        self._return_not_before = 0.0    # 回神冷却截止（不早于此时刻再次回神）
        self._return_at = 0.0            # 下一次回神的最早时刻（到点后随机退避触发）
        self._return_until = 0.0         # 本次回神的「看着镜头」保持到此刻
        self._sigh_not_before = 0.0
        self._sigh_at = 0.0              # 下一次叹气的最早时刻
        self._sigh_t0 = None             # 当前叹气起始时刻（None=没在叹气）
        self._sigh_dur = 2.0
        self._breath_boost = 1.0         # 当前呼吸 scale 倍数（叹气时放大）
        self._idle_feel_cache = None
        self._blink_gap_max = 0          # 眨眼表当前最大空档（帧），重排时用
        # 中性唇姿微漂移：微张/抿嘴（不含微笑方向，微笑由说话负责）
        self._lip_part_vec = None        # 唇部"张合方向"单位向量（来自 surprise 唇部差）
        self._lip_p = 0.0
        self._lip_p_from = 0.0
        self._lip_p_to = 0.0
        self._lip_p_t0 = 0.0
        self._lip_p_dur = 2.0
        self._lip_p_next = 0.0
        # 说话→空闲姿态接力：从上一句实际显示姿态出发衰减回中性
        self._idle_carry = None          # [yaw, pitch, roll]（°）
        self._idle_carry_t0 = 0.0
        # 静音 LMDM 生成的微表情库（IDLE_BANK_SEC=0 时不生成）
        self._idle_bank = None
        self._idle_bank_pose = None
        self._idle_bank_n = 0
        self._bank_from = 0.0
        self._bank_to = 0.0
        self._bank_t0 = 0.0
        self._bank_dur = 0.5
        self._bank_next = 0.0
        # 空闲表情基：由静音 LMDM 的不同情绪条件差出来，运行时随机混合
        self._expr_basis = None
        self._expr_w = {}
        self._expr_from = {}
        self._expr_to = {}
        self._expr_t0 = 0.0
        self._expr_dur = 1.0
        self._expr_next = 0.0

        # 倾听态：用户说话时由 WS 控制（set_listening），说话期间随空闲循环停摆
        self.listening = False
        # 倾听点头：0.5~0.8s 一次「下去-回来」的小幅 pitch，sin 半波保证首尾归零
        self._nod_now = 0.0
        self._nod_to = 0.0
        self._nod_t0 = 0.0
        self._nod_dur = 0.6
        self._nod_next = 0.0
        self._nod_half = 1              # 1=单点头，2=双点头（backchannel 多样性）
        # 倾听用户能量钩子（0~1；客户端暂未下发时为 None，节拍纯随机）
        self._listen_energy = None
        # 倾听侧倾：偶尔的小幅度 roll，缓慢收放
        self._tilt_now = 0.0
        self._tilt_from = 0.0
        self._tilt_to = 0.0
        self._tilt_t0 = 0.0
        self._tilt_dur = 1.2
        self._tilt_next = 0.0
        # 倾听表情：挑眉（关注）+ 淡笑为底，缓慢波动；结构与空闲表情层同构
        self._lis_expr_w = {}
        self._lis_expr_from = {}
        self._lis_expr_to = {}
        self._lis_expr_t0 = 0.0
        self._lis_expr_dur = 1.0
        self._lis_expr_next = 0.0

        # 思考态：由 FSM 控制（set_thinking）。眼神上飘（远眺斟酌）+ 缓慢侧倾，
        # 不点头（点头是倾听的语义）；微动幅度比倾听更收敛——思考态持续较久。
        # delta_pitch 正方向 = 低头（与倾听点头同号），上飘取负。
        self.thinking = False
        self._think_pitch_now = 0.0
        self._think_pitch_from = 0.0
        self._think_pitch_to = 0.0
        self._think_pitch_t0 = 0.0
        self._think_pitch_dur = 2.0
        self._think_pitch_next = 0.0
        self._think_tilt_now = 0.0
        self._think_tilt_from = 0.0
        self._think_tilt_to = 0.0
        self._think_tilt_t0 = 0.0
        self._think_tilt_dur = 2.5
        self._think_tilt_next = 0.0
        # 思考表情：接近中性为主 + 偶发轻挑眉，节奏比倾听更慢
        self._think_expr_w = {}
        self._think_expr_from = {}
        self._think_expr_to = {}
        self._think_expr_t0 = 0.0
        self._think_expr_dur = 2.0
        self._think_expr_next = 0.0

        # 拟人行为调度器（状态机软监测 → 行为曲目动态轮换）：2026-11-29
        # 设计原则——状态内动作必须动态拟人，不允许固定节拍的硬编码模式。
        # 程序化行为调度器：非语音三态的姿态/表情/扫视/呼吸由它主导。
        self._beh = _BehaviorSched()


        # 官方眨眼序列定义在 25fps 运动轴上；渲染也必须按运动时间取样，
        # 不能按 render 调用次数推进，否则眨眼会被拉长甚至看不出来。
        self._eye_anchor_idx = 0
        self._eye_anchor_at = time.monotonic()
        self._eye_current_idx = 0
        self._speech_eye_anchor = 0

        # 人物 alpha 蒙版（背景透明化）：load_avatar 时分割一次，
        # /api/avatar/mask 下发给客户端做 dstIn 合成；mask_rev 供增量拉取。
        # 静态蒙版 + 轻外扩容差：源图背景已在内存抠像时替换为中性色，
        # 头动时蒙版带住的只是同色像素，与面板底融为一体。
        self.person_mask = None
        self.mask_png = None
        self.mask_rev = 0
        # 抠好的静态图（渲染中性帧 × 蒙版）：注册时算一次、随注册缓存落盘，
        # 客户端静态层直接显示它，打开面板不再重抠、也不闪原背景图。
        self.cutout_png = None

        # 与官方输出平均差低于 0.01/255，用于守住实时帧率。
        # 先触发官方 SpectralNorm 前向钩子生成归一化权重，再静态折叠。
        with torch.no_grad(), torch.autocast(device_type="cuda", dtype=torch.float16):
            self.decoder.model(torch.zeros((1, 256, 64, 64), device=DEV))
        for module in self.decoder.model.modules():
            if hasattr(module, "weight_orig"):
                weight = module.weight.detach().clone()
                remove_spectral_norm(module)
                module.weight.data.copy_(weight)
        self.decoder.model.half()
        _log(f"[骨架] decoder 半精度+谱归一化折叠完成（累计 {time.time() - t0:.1f}s）")
        self.avatar_ready = False
        if avatar_path:
            self.load_avatar(avatar_path)
            _log(f"引擎就绪 {time.time() - t0:.1f}s，头像 {self.avatar_size[0]}x{self.avatar_size[1]}")
        else:
            # 骨架模式：只加载权重/建模，不碰头像。服务启动时后台跑这段，
            # 与客户端「发现服务 + 上传头像」并行，冷启动关键路径只留注册。
            _log(f"引擎骨架就绪 {time.time() - t0:.1f}s（未加载头像，等上传）")

    @property
    def wav2feat(self):
        """HuBERT 特征提取器（1.4GB ONNX），按需加载、线程安全。

        它是「音频 → 运动」的唯一入口：说话、表情基生成、手势能量才会用到；
        空闲微动/眨眼/倾听/思考全是程序化 + 渲染链，完全不需要它。因此不
        放在启动关键路径上——首次真正需要时（或 ready 后台预热）再装。
        """
        obj = self._wav2feat
        if obj is not None:
            return obj
        with self._wav2feat_lock:
            if self._wav2feat is None:
                _t = time.time()
                from core.atomic_components.wav2feat import Wav2Feat as _Wav2Feat
                self._wav2feat = _Wav2Feat(**self._wav2feat_cfg)
                _log(f"HuBERT 加载完成 {time.time() - _t:.1f}s（懒加载）")
            return self._wav2feat

    @property
    def registrar(self):
        """人脸注册器（检测 + 关键点 + 特征），懒加载、永不为 None。

        头像注册缓存命中时引擎不预建它（省启动 ~9s），所以任何调用方都
        必须走这个属性取用 —— 直接持有 None 再访问 source2info 会让请求
        500（2026-12-05 换头像人脸预校验踩过）。
        """
        return self._ensure_registrar()

    def _ensure_registrar(self):
        """按需拿人脸注册器（检测 + 3 landmark + 2 extractor，约 9s）。

        头像缓存命中时永远不会走到这里——这正是启动关键路径能砍掉 9s 的原因。
        只有首次注册（新装/换头像）才付这笔钱，且会写缓存，下次不再付。
        """
        if self._registrar is not None:
            return self._registrar
        fut = self._registrar_future
        if fut is None:
            cls = _ensure_registrar_module()
            fut = ThreadPoolExecutor(max_workers=1).submit(
                cls, **self._registrar_cfg)
            self._registrar_future = fut
        self._registrar = fut.result()
        return self._registrar

    def load_avatar(self, avatar_path: str) -> dict:
        """加载 / 热切换头像：重新注册人脸并重建 CUDA Graph，模型权重复用。

        调用前需独占 GPU（主服务通过 GPU_LOCK 保证）。
        注册阶段全部先算到局部变量，成功后才切换内部状态，
        因此注册失败时旧头像仍可继续使用（由调用方决定是否回滚）。
        """
        t0 = time.time()
        # 先释放旧的图与中间张量，避免和本轮注册争显存
        self._graph = None
        self._st_xs = self._st_xd = self._st_out = None
        self.xs_t = None

        crop_args = {
            "max_dim": self.max_dim,
            "crop_scale": self.default_kwargs.get("crop_scale", 2.3),
            "crop_vx_ratio": self.default_kwargs.get("crop_vx_ratio", 0),
            "crop_vy_ratio": self.default_kwargs.get("crop_vy_ratio", -0.125),
            "crop_flag_do_rot": self.default_kwargs.get("crop_flag_do_rot", True),
        }
        # 缓存 key 覆盖所有影响注册/表情基/蒙版结果的参数
        cache_key = _avatar_cache_key(avatar_path, {
            **crop_args,
            "steps": self.steps,
            "pose_alpha": self.pose_alpha,
            "emo": self.emo,
            "emos": [list(x) for x in IDLE_EXPR_EMOS],
            "dec_size": self.dec_size,
        })
        cached = _avatar_cache_load(cache_key)

        if cached and cached.get("source_info") is not None:
            source_info = cached["source_info"]
            _log(f"头像注册缓存命中，跳过抠像/人脸检测/特征 "
                 f"({time.time() - t0:.2f}s)")
        else:
            t_reg = time.time()
            source_info = self._ensure_registrar()(
                avatar_path, n_frames=-1, **crop_args,
            )
            _log(f"头像注册完成（抠像+检测+特征）{time.time() - t_reg:.1f}s")
        frame0 = source_info["img_rgb_lst"][0]
        h0, w0 = frame0.shape[:2]
        f_s = torch.from_numpy(source_info["f_s_lst"][0]).to(DEV).to(self.dtype)

        # ── 注册成功，开始切换 ──
        self.source_info = source_info
        self.avatar_path = avatar_path
        self.avatar_size = (w0, h0)
        self.f_s = f_s

        # 中性表情基底 + 头姿幅度
        self.cond_handler.setup(source_info, emo=self.emo, ch_info=self.ch_info)
        self._setup_a2m()
        # 说话/空闲共用的常量头姿基准（两边必须一致，见 render_idle 的
        # base_ctrl 叠加）。2026-11-29 回归官方默认：官方仓库 ctrl_info 默认
        # 为空、demo 裸跑 LMDM 姿态，此前的 +2° 低头基准是我们自己加的——
        # 实测说话时 LMDM 俯仰摆幅本就 -5°~+7° 且略偏低头，再叠 +2° 就是
        # 「头只会往下低」。基准归 0，摆幅另在说话 ctrl 里单独收敛。
        _ctrl = self.default_kwargs.get("overall_ctrl_info") or {}
        self.base_ctrl = {
            "delta_pitch": float(_ctrl.get("delta_pitch", 0)),
            "delta_yaw": float(_ctrl.get("delta_yaw", 0)),
            "delta_roll": float(_ctrl.get("delta_roll", 0)),
        }
        self.stitch.setup(
            N_d=-1, use_d_keys=None, relative_d=True,
            # 单图输入沿用官方默认，并使用 cfg 自带的眨眼序列与随机睁眼间隔。
            drive_eye=None,
            delta_eye_arr=self.default_kwargs.get("delta_eye_arr"),
            delta_eye_open_n=self.default_kwargs.get("delta_eye_open_n", 0),
            # 官方 cfg 默认 fade_in/fade_out=None，因此不注入 fade_alpha。
            fade_out_keys=self.default_kwargs.get("fade_out_keys", ("exp",)),
            fade_type=self.default_kwargs.get("fade_type", ""),
            flag_stitching=self.default_kwargs.get("flag_stitching", True),
            is_image_flag=source_info["is_image_flag"],
            x_s_info=source_info["x_s_info_lst"][0], d0=None, ch_info=self.ch_info,
            overall_ctrl_info={
                **self.base_ctrl,
                "alpha_pitch": self.pose_alpha, "alpha_yaw": self.pose_alpha,
                "alpha_roll": self.pose_alpha,
            },
        )
        # 眨眼多样化：在官方波形表上扩展长眨眼并重排节奏表（说话/空闲共用）
        try:
            self._install_blink_tables()
        except Exception as exc:  # noqa: BLE001
            _log(f"眨眼多样化表安装失败，沿用官方节奏: {exc}")

        if self.use_graph:
            try:
                self._capture_graph()
            except Exception as exc:  # noqa: BLE001
                _log(f"CUDA Graph 不可用，回退逐帧: {exc}")

        # 静音跑一遍扩散，取其中的微表情作为空闲运动库；失败则退回纯程序化微动
        self._build_idle_bank()
        # 表情基：只用静音 + 不同情绪条件，提取眉眼颊方向的差向量。
        # 纯头像属性（~2.7s 的扩散），随注册产物一起缓存。
        if cached and cached.get("expr_basis") is not None:
            self._expr_basis = cached["expr_basis"]
            self._lip_part_vec = cached.get("lip_part_vec")
            _log(f"空闲表情基复用缓存 {list(self._expr_basis)}")
        else:
            self._build_expr_basis()

        # 人物分割蒙版（背景透明化）：渲染管线就绪后渲一帧中性帧做分割。
        # 关键：渲染输出是 decoder 的固定方形裁剪区（512×512），不是整张源图，
        # 所以蒙版必须对「渲染出的中性帧」分割——天然与所有帧同坐标系。
        # 失败时置 None → /api/avatar/mask 404 → 客户端保持不透明（同旧行为）。
        probe = None
        cutout_dirty = False
        if cached and cached.get("person_mask") is not None:
            self.person_mask = cached["person_mask"]
            self.mask_png = cached.get("mask_png")
            self.cutout_png = cached.get("cutout_png")
            self.mask_rev += 1
            _log(f"人物蒙版复用缓存 rev={self.mask_rev} "
                 f"person%={100 * float((self.person_mask > 127).mean()):.1f}")
        else:
            try:
                probe = self.render_frame(self._neutral_motion())
                self.person_mask, cutout_alpha = _compute_person_masks(probe)
                self.mask_png = _mask_png_bytes(self.person_mask)
                self.cutout_png = _cutout_png_bytes(
                    probe, self.person_mask, cutout_alpha)
                self.mask_rev += 1
                cutout_dirty = True
                _log(f"人物蒙版已更新 rev={self.mask_rev} "
                     f"person%={100 * float((self.person_mask > 127).mean()):.1f}")
            except Exception as exc:  # noqa: BLE001
                self.person_mask = None
                self.mask_png = None
                self.cutout_png = None
                _log(f"人物蒙版计算失败，背景保持不透明: {exc}")

        # 旧缓存（2026-12-03 之前注册的）没有 cutout：补渲一帧中性帧合成一次，
        # 之后写回缓存 —— 抠图只在「换头像/首次注册」时发生一次，绝不逐次重抠。
        if self.cutout_png is None and self.person_mask is not None:
            try:
                if probe is None:
                    probe = self.render_frame(self._neutral_motion())
                self.cutout_png = _cutout_png_bytes(probe, self.person_mask)
                cutout_dirty = True
                _log("抠图静态层已补算（旧版缓存没有 cutout）")
            except Exception as exc:  # noqa: BLE001
                _log(f"抠图静态层计算失败，静态兜底回落原图: {exc}")

        if not cached or cutout_dirty:
            # 首次注册 / 补算 cutout：把整包产物落盘，下次服务重启直接命中
            _avatar_cache_save(cache_key, {
                "source_info": source_info,
                "expr_basis": self._expr_basis,
                "lip_part_vec": self._lip_part_vec,
                "person_mask": self.person_mask,
                "mask_png": self.mask_png,
                "cutout_png": self.cutout_png,
            })

        self._last_motion = None
        self.reset_stream(keep_pose=False)
        self.avatar_ready = True
        elapsed = time.time() - t0
        _log(f"头像已加载 {avatar_path} ({w0}x{h0}) {elapsed:.1f}s")
        return {"elapsed_s": round(elapsed, 2), "size": [w0, h0]}

    # ── 图捕获 ──
    def _install_blink_tables(self):
        """眨眼多样化 + 提速：官方波形 15 帧（0.6s）本身就是慢镜头——真人
        一次眨眼全程 ~0.25-0.35s；扩展的长眨眼 26 帧（1.04s）更是拖沓，
        用户实测反馈「眨眼感觉有点慢」。这里把两条波形按 AVATAR_BLINK_SPEED
        （默认 0.53）重采样提速：普通眨眼 ~0.32s、长眨眼 ~0.55s，幅度不变。
        说话/空闲共用同一套表；抽帧档输出下眨眼相位帧由渲染层强制渲染
        （见 blink_active），不会因欠采样而拖长半闭状态。"""
        arr = np.asarray(self.stitch.delta_eye_arr, dtype=np.float32)   # (15, 63)
        # 官方眨眼表从真人视频挖帧而来，带着眼轮匝肌的连带动作：嘴角
        # kp19/kp20 位移 ~0.005、眉/下颌 kp0/kp2 ~0.005-0.007（闭眼峰值，
        # 量级为眼睑位移的 1/3，肉眼可辨）。官方 stitch 只把这些增量用在
        # 眼部 5 个关键点上，唇部分量本来是死权重；本引擎渲染链把眨眼
        # 增量按全维叠加进 exp，它们就真的驱动嘴角 → 每次眨眼嘴角微微
        # 上扬（曾误判为情绪基微笑淡入，修 IDLE_LIP_MASK_RATIO 无效）。
        # 这里清零全部非眼维度——眨眼只动眼睑，与官方语义对齐。
        eye_kps = (11, 13, 15, 16, 18)
        non_eye = [k * 3 + j for k in range(arr.shape[1] // 3)
                   if k not in eye_kps for j in range(3)]
        arr = arr.copy()
        arr[:, non_eye] = np.float32(0.0)
        n_long = 26
        # 提速重采样：普通 15→8 帧（0.32s）、长眨眼 26→14 帧（0.56s）。
        # AVATAR_BLINK_SPEED 是相对官方波形的时长倍率（1.0=官方慢镜头）。
        speed_raw = (os.getenv("AVATAR_BLINK_SPEED") or "").strip()
        try:
            blink_speed = max(0.25, min(1.0, float(speed_raw))) if speed_raw else 0.53
        except ValueError:
            blink_speed = 0.53
        n_fast = max(6, int(round(15 * blink_speed)))
        n_long = max(10, int(round(n_long * blink_speed)))
        # np.interp 产出 float64——必须 cast 回 float32，否则眨眼增量把
        # stitch 的关键点矩阵污染成 Double，官方 Float 权重直接报 dtype 错
        fast_wave = np.stack(
            [np.interp(np.linspace(0, 14, n_fast), np.arange(15), arr[:, d])
             for d in range(arr.shape[1])], axis=1).astype(np.float32)
        long_wave = np.stack(
            [np.interp(np.linspace(0, 14, n_long), np.arange(15), arr[:, d])
             for d in range(arr.shape[1])], axis=1).astype(np.float32) * np.float32(0.9)
        ext = np.concatenate([fast_wave, long_wave], axis=0).astype(np.float32)
        normal = list(range(0, n_fast))
        long_run = list(range(n_fast, n_fast + n_long))
        n = 3000
        lst: list[int] = []
        gaps: list[int] = []          # 每次眨眼前的空档（帧），供唤醒度重排复用
        long_every = random.randint(*IDLE_BLINK_LONG_EVERY)
        count = 0
        while len(lst) < n:
            gap = random.randint(*IDLE_BLINK_GAP_FRAMES)
            gaps.append(gap)
            lst.extend([0] * gap)
            count += 1
            lst.extend(long_run if count % long_every == 0 else normal)
            if count % long_every == 0:
                long_every = random.randint(*IDLE_BLINK_LONG_EVERY)
        self.stitch.delta_eye_arr = ext
        self.stitch.delta_eye_idx_list = lst[:n]
        self.stitch.delta_eye_idx_list_orig = lst[:n]   # 唤醒度重排的基准（原表）
        self._blink_gaps = gaps
        self._blink_gap_max = max(gaps) if gaps else IDLE_BLINK_GAP_FRAMES[1]
        _log(f"眨眼多样化表就绪（长眨眼比例 1/{long_every}±，总帧 {n}）")

    def _setup_a2m(self):
        """按官方 cfg 初始化 LMDM 条件（fix_kp_cond / 输出裁剪 / 平滑）。

        之前 reset_stream(keep_pose=False) 里只传了 overlap_v2 等三个参数，
        Audio2Motion 会退回自己的默认 fix_kp_cond=0（不重置表情条件），
        于是每个窗口沿用上一窗口预测的表情，逐窗累积 → 说久了脸会"被拉"。
        而且没传 v_min_max_for_clip，LMDM 输出不做官方裁剪，异常值直接把脸拉变形。
        统一走这一份完整参数，避免任何一处漏传。
        """
        dk = self.default_kwargs
        self.a2m.setup(
            self.cond_handler.x_s_info_0,
            overlap_v2=dk.get("overlap_v2", 10),
            fix_kp_cond=dk.get("fix_kp_cond", 0),
            fix_kp_cond_dim=dk.get("fix_kp_cond_dim", None),
            sampling_timesteps=self.steps,
            online_mode=bool(dk.get("online_mode", False)),
            v_min_max_for_clip=dk.get("v_min_max_for_clip"),
            smo_k_d=dk.get("smo_k_d", 3),
        )

    def _warp_features(self, xs_t, xd_t):
        """与官方 WarpingNetwork.forward 等价。"""
        model = self.warp.model
        feature_3d = self.f_s.expand(xs_t.shape[0], -1, -1, -1, -1)
        dense_motion = model.dense_motion_network(feature_3d, xd_t, xs_t)
        deformation = dense_motion["deformation"]
        out = model.deform_input(feature_3d, deformation)
        bs, c, d, h, w = out.shape
        out = out.view(bs, c * d, h, w)
        out = model.third(out)
        out = model.fourth(out)
        if model.flag_use_occlusion_map and dense_motion.get("occlusion_map") is not None:
            out = out * dense_motion["occlusion_map"]
        return out

    @torch.no_grad()
    def _forward_gpu(self, xs_t, xd_t):
        # warp -> decoder 全尺寸直通（dec_size=64 时跳过插值）
        with torch.autocast(device_type="cuda", dtype=torch.float16):
            f_3d = self._warp_features(xs_t, xd_t)
        if self.dec_size != f_3d.shape[-1]:
            f_3d = F.interpolate(
                f_3d, size=(self.dec_size, self.dec_size),
                mode="bilinear", align_corners=False,
            )
        decoder_input = f_3d.to(self.decoder_dtype).contiguous(
            memory_format=torch.channels_last
        )
        render = self.decoder.model(decoder_input)
        return (render.clamp(0, 1) * 255.0).to(torch.uint8)

    def _capture_graph(self):
        neutral = self._neutral_motion()
        xs, xd = self.stitch(self.source_info["x_s_info_lst"][0], neutral)
        self.xs_t = torch.from_numpy(xs).to(DEV, dtype=self.dtype)
        probe_xd = torch.from_numpy(xd).to(DEV, dtype=self.dtype)

        self._st_xs = torch.zeros_like(self.xs_t)
        self._st_xd = torch.zeros_like(probe_xd)

        prev_bench = torch.backends.cudnn.benchmark
        torch.backends.cudnn.benchmark = True
        s = torch.cuda.Stream()
        s.wait_stream(torch.cuda.current_stream())
        with torch.cuda.stream(s):
            for _ in range(5):
                self._forward_gpu(self._st_xs, self._st_xd)
        torch.cuda.current_stream().wait_stream(s)
        torch.cuda.synchronize()

        torch.backends.cudnn.benchmark = False
        self._graph = torch.cuda.CUDAGraph()
        with torch.cuda.graph(self._graph):
            self._st_out = self._forward_gpu(self._st_xs, self._st_xd)
        torch.backends.cudnn.benchmark = prev_bench
        _log("CUDA Graph 捕获完成")

    # LMDM(cvt_fmt) 输出的运动字段；_neutral_motion 必须用同一套 key，
    # 否则 stitch 里按 d0 做相对运算时会 KeyError（曾导致说完话后空闲帧全部抛异常、画面冻结）
    MOTION_KEYS = ("scale", "pitch", "yaw", "roll", "t", "exp", "kp")

    def _neutral_motion(self):
        import copy as _copy

        src = self.cond_handler.x_s_info_0
        xd = {k: _copy.deepcopy(src[k]) for k in self.MOTION_KEYS if k in src}
        for k in ("pitch", "yaw", "roll"):
            if k in xd:
                xd[k] = np.zeros_like(xd[k])
        return xd

    # ── 单帧渲染 ──
    @torch.no_grad()
    def render_frame(self, x_d_info, motion_idx: int | None = None, **ctrl_kwargs) -> np.ndarray:
        """渲染一帧。

        motion_idx: 该帧在 25fps 运动时间轴上的全局序号，用于同步官方眨眼序列。
        """
        # 说话手势层输入由产出端挂在私有键 "_ges"=(energy, motion_time) 上，
        # 必须在进 stitch 前弹出——stitch 的 _mix_s_d_info 会按 d0 对逐键做
        # 相对运算，私有键会 KeyError（同 MOTION_KEYS 的教训）。
        ges = x_d_info.pop("_ges", None)
        if self._speech_continuation_pending:
            neutral = self._neutral_motion()
            previous = self._last_motion
            d0 = {k: np.array(v, copy=True) for k, v in x_d_info.items()}
            if previous is not None:
                for k in ("exp", "pitch", "yaw", "roll", "t"):
                    if k in d0 and k in neutral and k in previous:
                        d0[k] = x_d_info[k] + neutral[k] - previous[k]
            self.stitch.d0 = d0
            self.stitch.fade_dst = None
            self._speech_continuation_pending = False

        # 说话运动增强：能量 → 同一倍数放大 LMDM 自身的运动（官方 ctrl 通路
        # 放大头姿；相对平移 t 与前伸 scale 按句首锚点 d0 同倍数放大）。
        if ges is not None and motion_idx is not None and self.gesture_gain > 0.0:
            e, tm = ges
            mult = self._gesture_mult(e)
            ctrl_kwargs = {**self._speech_gesture_ctrl(e, tm), **ctrl_kwargs}
            d0 = self.stitch.d0
            if d0 is not None:
                for key in ("t", "scale"):
                    if key in d0 and key in x_d_info:
                        t0 = d0[key]
                        x_d_info[key] = t0 + (x_d_info[key] - t0) * mult

        # 记下「这一帧实际显示的运动」：stitch 内部算的是 src + (pred - d0)，
        # 所以这里反推出「以中性为 d0 时应传入的 v」= pred - d0 + neutral。
        # 下一句首帧用这个量反算 d0，才能延续上一句实际显示的表情和位置。
        src = self.source_info["x_s_info_lst"][0]
        neutral = self._neutral_motion()
        d0 = self.stitch.d0

        # 说话平移漂移抑制（2026-11-29 用户反馈「说话时整个头只会向下低」）：
        # 实测长句 LMDM 的 t 相对句首单向缓漂（233 帧句 t1 累计 -0.093，短句
        # 几乎为 0），慢到不像动作、像整个人往下沉。对 t 做逐帧直流滤除：
        # 维护 τ=2s 的慢速 EMA 基线并从相对量里减掉——慢漂移被持续抵消，
        # 口型/前伸相关的快动态基本不受影响。d0 为 None（句首）时重置基线。
        if d0 is not None and "t" in x_d_info and "t" in d0:
            rel_t = (np.asarray(x_d_info["t"], dtype=np.float32)
                     - np.asarray(d0["t"], dtype=np.float32))
            now = time.monotonic()
            dt = now - getattr(self, "_t_ema_at", now)
            alpha = 1.0 - math.exp(-max(dt, 0.0) / 2.0)
            ema = getattr(self, "_t_ema", None)
            ema = rel_t.copy() if ema is None else ema + (rel_t - ema) * alpha
            self._t_ema = ema
            self._t_ema_at = now
            x_d_info["t"] = np.asarray(d0["t"], dtype=np.float32) + rel_t - ema
        else:
            self._t_ema = None

        last = {}
        for k in ("exp", "pitch", "yaw", "roll", "t"):
            if k not in x_d_info or k not in src:
                continue
            if d0 is not None and k in d0:
                last[k] = x_d_info[k] - d0[k] + neutral[k]
            else:
                # 本句第一帧：d0 会被 stitch 设成这一帧，显示结果等于源图
                last[k] = np.array(neutral[k], copy=True)
        self._last_motion = last
        self._last_motion_at = time.monotonic()

        # ── TEMP DEBUG（低头问题定位 v4）：ctrl 前的原始姿态轨迹（bin66→度）──
        # 注意 stitch 的 ctrl 不回写调用方 dict，post-ctrl 读到的还是 bin——
        # 实际显示值 = 这里的 raw 相对量 × alpha_pitch（ctrl 数学确定），
        # v3 的 post-ctrl 统计因此作废。
        if motion_idx is not None:
            st = getattr(self, "_pose_stats", None)
            if st is None:
                st = self._pose_stats = {
                    "pitch": [], "yaw": [], "roll": [],
                    "t0": [], "t1": [], "t2": [], "n": 0,
                }
            try:
                st["n"] += 1
                for k in ("pitch", "yaw", "roll"):
                    arr = np.asarray(x_d_info[k])
                    base = np.asarray(d0[k])
                    deg = (float(bin66_to_degree(arr).reshape(-1)[0])
                           if arr.ndim > 1 and arr.shape[-1] == 66
                           else float(arr.reshape(-1)[0]))
                    deg0 = (float(bin66_to_degree(base).reshape(-1)[0])
                            if base.ndim > 1 and base.shape[-1] == 66
                            else float(base.reshape(-1)[0]))
                    st[k].append(deg - deg0)
                tv = np.asarray(x_d_info["t"], dtype=np.float32).reshape(-1)
                dv = np.asarray(d0["t"], dtype=np.float32).reshape(-1)
                for i in range(min(3, len(tv))):
                    st[f"t{i}"].append(float(tv[i] - dv[i]))
            except Exception:
                pass

        if motion_idx is not None:
            self._eye_current_idx = self._speech_eye_anchor + int(motion_idx)
        else:
            self._eye_current_idx += 1
        return self._render_motion(x_d_info, ctrl_kwargs)

    def _idle_eye_idx(self) -> int:
        return self._eye_anchor_idx + int(
            max(0.0, time.monotonic() - self._eye_anchor_at) * MOTION_FPS
        )

    def blink_active(self, motion_idx: int) -> bool:
        """给定说话运动帧号，判断该帧是否落在眨眼相位（眼睑增量 > 0）。

        渲染层抽帧（every>1）会跳过 ~2/3 的运动帧，眨眼波形只有 8 帧
        （0.32s），被跳帧打断后眼睑会在半闭状态停留 120-160ms——用户
        感知为「眨眼慢/怪」。渲染循环用它强制渲染眨眼相位帧，其余帧照常
        按档抽帧（眨眼只占 ~19% 运动帧，GPU 增量可承受）。
        """
        lst = getattr(self.stitch, "delta_eye_idx_list", None)
        if not lst:
            return False
        eye_idx = self._speech_eye_anchor + int(motion_idx)
        return lst[eye_idx % len(lst)] > 0

    def _sync_eye_clock(self):
        eye_idx_list = getattr(self.stitch, "delta_eye_idx_list", None)
        if eye_idx_list is not None:
            self.stitch.idx = int(self._eye_current_idx) % len(eye_idx_list)

    def _render_motion(self, x_d_info, ctrl_kwargs: dict) -> np.ndarray:
        """stitch + warp/decoder，无副作用（不改 _last_motion / 状态）。"""
        self._sync_eye_clock()
        xs, xd = self.stitch(
            self.source_info["x_s_info_lst"][0], x_d_info, **ctrl_kwargs
        )
        return self._render_hi(xs, xd)

    def _gesture_mult(self, e: float) -> float:
        """音量 → 运动放大倍数（对 LMDM 自身头姿/平移/前伸均匀放大）。

        gesture_gain<=0 返回 0（调用方据此跳过整层）；否则上限封顶防大角度变形。
        """
        if self.gesture_gain <= 0.0:
            return 0.0
        return min(1.0 + GESTURE_ALPHA_GAIN * e, GESTURE_ALPHA_MAX) * self.gesture_gain

    def begin_speech_graft(self):
        """说话起始姿态接力：把空闲层当前头姿作为 ctrl 增量衰减嫁接进
        说话前几帧（~0.5s 线性收零），消除「开口瞬间头跳回源图姿态」。

        姿态接力此前只有 speech→idle 方向（end_speech 的 _idle_carry），
        idle→speech 是断的——首帧 d0 锚到自己、显示回源图姿态。
        """
        pose = getattr(self, "_idle_pose_now", None)
        if pose:
            self._graft = (float(pose[0]), float(pose[1]), float(pose[2]))
            self._graft_total = 12          # ~0.5s @25fps
            self._graft_left = self._graft_total
        else:
            self._graft = None
        # 空闲唤醒只属于空闲：说话路径共用眨眼表与呼吸相位，这里复位，
        # 保证 listening/thinking/speaking 的观感与改造前完全一致。
        self._reset_idle_shared_state()

    def _reset_idle_shared_state(self):
        """把与说话共用的空闲调制复原（眨眼表缩放到 1.0、醒着、不叹气）。

        只改「空闲调制」这一层：眨眼波形、呼吸相位、姿态接力都不动。
        """
        if abs(getattr(self, "_blink_scale", 1.0) - 1.0) >= 0.06:
            self._blink_scale = 1.0
            self._rebuild_blink_gaps(1.0)
        self._awake = 1.0
        self._beh.awake = 1.0
        self._sigh_t0 = None
        self._breath_boost = 1.0

    def _speech_gesture_ctrl(self, e: float, tm: float) -> dict:
        """说话运动增强（走官方 ctrl_motion 通路）：只放大 LMDM 自身的头动。

        e ∈ [0,1] 是本帧音频能量。不再注入任何手搓轨迹——此前逐轴叠加
        的游走/弹簧波形与模型自身节奏打架（观感硬编码、晃动不自然），
        已整体移除；现在音量越大，模型自己的运动放大越多。

        2026-11-29 用户反馈「说话时头只会往下低」：实测 LMDM 俯仰摆幅
        -5°~+10° 且偏低头方向，俯仰通道单独收敛到 0.45×（±4° 左右），
        yaw/roll 保持完整放大——点头幅度降下来，转头和口型不受影响。
        起始嫁接增量叠加在 delta 上（ctrl 数学：shown = (bin+delta)×alpha）。
        """
        actl = max(1e-3, self.pose_alpha * self._gesture_mult(e))
        p_alpha = max(1e-3, actl * 0.45)
        gp = gy = gr = 0.0
        graft = getattr(self, "_graft", None)
        if graft and self._graft_left > 0:
            k = self._graft_left / max(self._graft_total, 1)
            gp, gy, gr = graft[0] * k, graft[1] * k, graft[2] * k
            self._graft_left -= 1
            if self._graft_left <= 0:
                self._graft = None
        return {
            "delta_pitch": (self.base_ctrl.get("delta_pitch", 0.0) + gp) / p_alpha,
            "delta_yaw": gy / actl,
            "delta_roll": gr / actl,
            "alpha_pitch": p_alpha,
            "alpha_yaw": actl,
            "alpha_roll": actl,
        }

    # ── 空闲唤醒：慢变量 + 回神 + 叹气 ──
    def poke_idle(self, reason: str = "speech_end"):
        """把空闲唤醒度抬回高位（刚说完 / 刚被打断 / 用户刚有动作时调用）。

        只影响之后的纯 idle 渲染，不触碰 listening/thinking/speaking 的任何
        路径——它只是给「一个人的注意力」重新充电。
        """
        now = time.monotonic()
        # 保持段内重复调用（连续 say_append 句间）只续期，不重抽事件节奏
        in_hook = self._awake_t0 is not None and \
            now - self._awake_t0 <= IDLE_AWAKE_HOOK_SEC + 1.0
        self._awake = 1.0
        self._awake_t0 = now
        if in_hook:
            return
        self._return_not_before = now + random.uniform(*IDLE_RETURN_NEXT_SEC)
        self._sigh_not_before = now + random.uniform(*IDLE_SIGH_SEC)
        self._sigh_t0 = None
        self._idle_feel_cache = (now, reason)

    def idle_busy_until(self) -> float:
        """空闲行为活跃到的时刻（monotonic）：推帧侧据此让预烘焙池让位。

        返回 0 表示空闲行为已经安静下来、可以回池（GPU 归零）。窗口 =
        当前行为结束 + 余量，保证「眼先动、头后跟、落地眨眼」整段都走实时
        渲染，不被池里的固定画面切断。
        """
        now = time.monotonic()
        until = 0.0
        if self._sigh_t0 is not None:
            until = max(until, self._sigh_t0 + self._sigh_dur)
        if self._return_until > until and now < self._return_until:
            until = self._return_until
        if self._force_blink_at is not None and now < self._force_blink_at:
            until = max(until, self._force_blink_at)
        if until <= 0.0:
            return 0.0
        return until + IDLE_BUSY_SETTLE_S

    @staticmethod
    def _smoothstep(u: float) -> float:
        u = min(1.0, max(0.0, u))
        return u * u * (3 - 2 * u)

    def idle_feel(self) -> dict:
        """当前空闲观感参数（对外只读快照，供埋点/调试页显示）。"""
        return {
            "awake": round(self._awake, 3),
            "sighing": self._sigh_t0 is not None,
            "breath_boost": round(self._breath_boost, 2),
            "beh": self._beh.name if not (self.listening or self.thinking) else None,
        }

    def _idle_awake_update(self, t: float):
        """推进唤醒度（只在纯 idle：非 listening / 非 thinking 时调用）。

        两次空闲之间 t 可能跳变（跨过一段说话/没客户端），此时不补算，
        直接按「刚说完」起算——与 _idle_ensure 的重置口径一致。
        """
        now = time.monotonic()
        # t 跳变 = 中间跨过了一段说话/没客户端：这是「刚刚安静下来」，
        # 不补算这段衰减（与 _idle_ensure 的重置口径一致）。
        # 不依赖 _idle_last_t（那是 _idle_ensure 的时钟），避免两个函数互相耦合。
        if self._awake_t0 is None or self._awake_t_min is None \
                or t < self._awake_t_min or t - self._awake_t_min > 1.0:
            self._awake_t0 = now
        self._awake_t_min = t
        hook = IDLE_AWAKE_HOOK_SEC
        secs = max(0.0, now - self._awake_t0 - hook)
        aw = math.exp(-secs / IDLE_AWAKE_TAU)
        self._awake = IDLE_AWAKE_FLOOR + (1.0 - IDLE_AWAKE_FLOOR) * aw
        self._beh.awake = self._awake

    def _idle_events(self, t: float):
        """回神与叹气：两个非周期的自主事件（都由唤醒度门控）。

        回神 = 眼睛先回镜头、头随后跟上、落地补一次眨眼（复用既有
        _start_saccade / _look_head_* 延时 / _force_blink_at 机制）。
        叹气 = 呼吸 scale 的一次单独起伏，不走 LMDM、不进说话路径。
        """
        now = time.monotonic()
        low = self._awake <= IDLE_RETURN_AWAKE
        # 状态化的「回神包络」：每次回神在 _return_until 之前保持「看着镜头」，
        # 期间暂停随机注视转移（否则回不到位就被下一次 look 覆盖）。
        returning = now < self._return_until

        # ── 回神 ──
        # _return_at 是「最早可回神时刻」，0 表示还没排期（进入走神区间时再抽）
        if self._return_at <= 0.0 and low:
            self._return_at = now + random.uniform(*IDLE_RETURN_SEC)
        if low and not returning and self._return_at > 0.0 \
                and now >= self._return_at and now >= self._return_not_before:
            self._return_at = 0.0
            # 冷却：两次回神之间至少隔 IDLE_RETURN_NEXT_SEC（比单次排期长得多，
            # genome 上「回神」应是稀疏事件——否则人物显得焦躁、一直在瞄人）
            self._return_not_before = now + random.uniform(*IDLE_RETURN_NEXT_SEC)
            self._look_head_from = list(self._look_head_now)
            self._look_head_to = [0.0, 0.0, 0.0]      # 三个轴都回中：看着镜头
            self._look_head_t0 = t + random.uniform(0.18, 0.34)   # 眼先动，头后跟
            # 回神是「主动转向镜头」：眼先跳、头随后回到中位。只是把已有
            # 偏移平滑拉回 0（不会超出原始姿态），但时长仍要比随机注视慢，
            # 避免出现「急转头」——2D 驱动下转得越快，形变越容易被看到。
            self._look_head_dur = random.uniform(0.6, 0.9)
            self._start_saccade([0.0, 0.0], t, random.uniform(0.06, 0.10))
            self._force_blink_at = now + random.uniform(0.18, 0.34)
            # 看到镜头后停留一段再重新放空（凝视时长每次重抽）
            self._return_until = (self._look_head_t0 + self._look_head_dur
                                  + random.uniform(*IDLE_RETURN_HOLD))
            self._look_next = self._return_until + random.uniform(2.0, 5.0)
            # 回神窗口内不抽新的微扫视；窗口结束后恢复（而不是永久推后）
            self._sacc_next = self._return_until + random.uniform(0.3, 1.2)
            # 回神是一次注意力事件：唤醒度抬到 0.55（不必回到刚说完那么高）。
            # 反解 _awake_t0，让下一帧的衰减公式正好给出这个 awake：
            #   awake = FLOOR + (1-FLOOR)·exp(-(now - t0 - HOOK)/TAU)
            #   ⇒ now - t0 - HOOK = TAU·ln((1-FLOOR)/(awake-FLOOR))
            #   ⇒ t0 = now - HOOK - TAU·ln((1-FLOOR)/(awake-FLOOR))
            # awake ∈ (FLOOR, 1) ⇒ ln 为正 ⇒ t0 落在过去。
            # 不改 _awake_t0 的话，下一帧公式会立刻把这次提振衰减掉。
            self._awake = min(1.0, max(self._awake, 0.55))
            self._beh.awake = self._awake
            r = min(1.0 - 1e-4, max(1e-4, self._awake))
            self._awake_t0 = now - IDLE_AWAKE_HOOK_SEC \
                - IDLE_AWAKE_TAU * math.log(
                    (1.0 - IDLE_AWAKE_FLOOR) / max(1e-6, r - IDLE_AWAKE_FLOOR))
            self._telemetry_idle("return_camera")

        # ── 叹气 ──
        if self._sigh_t0 is not None:
            u = (now - self._sigh_t0) / max(self._sigh_dur, 1e-3)
            if u >= 1.0:
                self._sigh_t0 = None
                self._breath_boost = 1.0
            else:
                # 单峰包络：吸气抬升 → 呼气回落（r 曲线不等于正弦节拍）
                k = math.sin(math.pi * u)
                self._breath_boost = 1.0 + (IDLE_SIGH_GAIN - 1.0) * (k ** 0.7)
        elif low:
            if self._sigh_at <= 0.0:
                self._sigh_at = now + random.uniform(*IDLE_SIGH_SEC)
            if now >= self._sigh_at and now >= self._sigh_not_before:
                self._sigh_t0 = now
                self._sigh_dur = random.uniform(*IDLE_SIGH_DUR)
                self._sigh_not_before = now + random.uniform(*IDLE_SIGH_SEC)
                self._sigh_at = 0.0
                self._telemetry_idle("sigh")

    def _telemetry_idle(self, kind: str):
        """空闲事件埋点：只在事件发生时报一次（不逐帧刷屏）。"""
        try:
            import json as _json

            rec = {"src": "server", "kind": f"idle_{kind}",
                   "awake": round(self._awake, 3),
                   "idle_s": round(time.monotonic() - (self._awake_t0 or 0), 1)}
            print(f"[idle-behavior] {_json.dumps(rec, ensure_ascii=False)}", flush=True)
            tel = getattr(self, "_idle_tel", None)
            if callable(tel):
                tel(rec)
        except Exception:  # noqa: BLE001
            pass

    def _maybe_force_blink(self):
        """注视转移时「可能」补一次眨眼（真人换注视点常伴随眨眼，但不是每次）。

        原先每次注视转移都强制补眨眼，而注视转移每 1.2~3.5s 就发生一次，
        结果眨眼率被顶到 ~25 次/分（用户反馈「太频繁」）。现在：
          1. 只按 IDLE_LOOK_BLINK_P 的概率补；
          2. 距离上次眨眼不足 IDLE_BLINK_MIN_GAP_S 时不补，避免两个眨眼撞在一起。
        说话路径不调用这里（它有自己基于运动帧号的眨眼相位）。
        """
        now = time.monotonic()
        if now - self._last_blink_at < IDLE_BLINK_MIN_GAP_S:
            return
        if random.random() >= IDLE_LOOK_BLINK_P:
            return
        self._force_blink_at = now + random.uniform(0.15, 0.30)

    def _idle_blink_scale(self) -> float:
        """眨眼间隔倍率：唤醒越低间隔越长（走神/放空时眨眼率下降）。"""
        return 1.0 + (IDLE_BLINK_SCALE_MIN - 1.0) * (1.0 - self._awake)

    def _rebuild_blink_gaps(self, scale: float):
        """按 scale 重排眨眼表的空档（保留原波形，只拉伸间隔）。

        走神时把空档拉长，唤醒恢复时还原到 1.0 —— 同一张表、同一套波形，
        只是整体节奏变了。表整体等比缩放，_speech_eye_anchor 的相对语义不变；
        说话路径不调用本方法（见 begin_speech_graft 的复位）。

        切分口径：表是「空档 + 波形」重复铺成的，这里单遍扫描成段——
        每段 = 前导零（空档）+ 非零波形（长眨眼波形以 0 开头，靠
        「前面的 0 是否已开始算波形」区分空档与波形首帧）。
        末尾未闭合的空档会被丢掉：它只是「下一次眨眼还没写出来」的填充，
        任何波形都不跨边界读取，丢掉不影响下一次眨眼的时序。
        """
        gaps = getattr(self, "_blink_gaps", None)
        lst = getattr(self.stitch, "delta_eye_idx_list_orig", None)
        if not gaps or not lst or abs(scale - 1.0) < 1e-6:
            if lst and abs(scale - 1.0) < 1e-6:
                self.stitch.delta_eye_idx_list = lst   # 还原到原表（说话/回池用）
            return
        segments: list[tuple[int, list[int]]] = []   # (空档长度, 波形)
        i, n = 0, len(lst)
        in_wave = False
        gap = 0
        wave: list[int] = []
        while i < n:
            v = lst[i]
            if not in_wave:
                if v > 0:
                    in_wave = True
                    wave = [v]
                else:
                    gap += 1
            else:
                if v > 0:
                    wave.append(v)
                else:
                    segments.append((gap, wave))
                    gap, wave, in_wave = 1, [], False
            i += 1
        if in_wave and wave:
            segments.append((gap, wave))
        if not segments:
            return
        out: list[int] = []
        max_gap = 0
        for gap_len, wave in segments:
            g = max(1, int(round(gap_len * scale)))
            max_gap = max(max_gap, g)
            out.extend([0] * g)
            out.extend(wave)
        if out:
            self.stitch.delta_eye_idx_list = out
            self._blink_gap_max = max_gap

    # ── 空闲微动调度 ──
    def _idle_ensure(self, t: float):
        """初始化/重置空闲调度状态。

        t 是全局连续时间（秒）。跨过一次说话或长时间没有客户端时，t 会跳变，
        这时重新起调度，避免把过期的一串动作一次性补出来。
        """
        last = self._idle_last_t
        if last is None or t < last or t - last > 1.0:
            self._pose_slow_now = [0.0, 0.0, 0.0]
            self._pose_slow_from = [0.0, 0.0, 0.0]
            self._pose_slow_to = [0.0, 0.0, 0.0]
            self._pose_slow_t0 = t
            self._pose_slow_dur = 3.0
            self._pose_slow_next = t + random.uniform(1.0, 4.0)
            self._pose_fast_now = [0.0, 0.0, 0.0]
            self._pose_fast_from = [0.0, 0.0, 0.0]
            self._pose_fast_to = [0.0, 0.0, 0.0]
            self._pose_fast_t0 = t
            self._pose_fast_dur = 1.5
            self._pose_fast_next = t + random.uniform(0.5, 2.0)
            self._breath_phase = 0.0    # 从 0 振幅起步：收句接手的第一帧不会突然多出半个呼吸幅度
            self._breath_period = random.uniform(4.8, 5.8)
            self._breath_amp = random.uniform(0.30, 0.50)
            self._breath_reseed = t + random.uniform(10.0, 20.0)
            self._look_head_now = [0.0, 0.0, 0.0]
            self._look_head_from = [0.0, 0.0, 0.0]
            self._look_head_to = [0.0, 0.0, 0.0]
            self._look_head_t0 = t
            self._look_head_dur = 0.6
            self._look_next = t + random.uniform(2.0, 5.0)
            self._expr_w = {k: 0.0 for k in (self._expr_basis or {})}
            self._expr_from = dict(self._expr_w)
            self._expr_to = dict(self._expr_w)
            self._expr_t0 = t
            self._expr_dur = 1.0
            self._expr_next = t + random.uniform(2.0, 5.0)
            # 倾听调度一并重置（_nod_next=0 会让下一次渲染重新抽节拍）
            self._nod_now = 0.0
            self._nod_next = 0.0
            self._nod_half = 1
            self._tilt_now = 0.0
            self._tilt_from = 0.0
            self._tilt_next = 0.0
            # 扫视与唇姿漂移一并重置（姿态接力 _idle_carry 不在这里清：
            # 它由 end_speech 设置、按自身时间常数衰减，跨过这个 reset）
            self._sacc_now = [0.0, 0.0]
            self._sacc_from = [0.0, 0.0]
            self._sacc_to = [0.0, 0.0]
            self._sacc_t0 = -1.0
            self._sacc_next = 0.0
            self._force_blink_at = None
            self._lip_p = 0.0
            self._lip_p_from = 0.0
            self._lip_p_to = 0.0
            self._lip_p_next = 0.0
            self._lis_expr_w = {k: 0.0 for k in (self._expr_basis or {})}
            self._lis_expr_from = dict(self._lis_expr_w)
            self._lis_expr_to = dict(self._lis_expr_w)
            self._lis_expr_t0 = t
            self._lis_expr_dur = 1.0
            self._lis_expr_next = 0.0
        else:
            # 呼吸周期缓慢漂移：给周期本身加一点随机，长时间听不出节拍
            dt = t - last
            self._breath_phase += 2.0 * math.pi * dt / self._breath_period
            if t >= self._breath_reseed:
                self._breath_period = random.uniform(4.6, 6.4)
                self._breath_amp = random.uniform(0.28, 0.52)
                self._breath_reseed = t + random.uniform(10.0, 22.0)
        self._idle_last_t = t

    def _idle_pose(self, t: float) -> dict:
        """双时间尺度的头姿随机游走，不靠固定正弦。

        慢层负责整体姿势漂移（几秒到十几秒换一次目标），快层负责无意识的
        小调整；两层叠加后没有可辨认的周期。呼吸用相位累积，周期本身也在
        缓慢变化，不会像节拍器一样每 5 秒点一次头。
        """
        if t >= self._pose_slow_next:
            self._pose_slow_from = list(self._pose_slow_now)
            self._pose_slow_to = [
                random.uniform(-1.8, 1.8),      # yaw：模型对 yaw 敏感，保持小幅度但不再贴死
                random.uniform(-1.4, 1.4),      # pitch
                random.uniform(-2.2, 2.2),      # roll：歪头承担主要的姿态变化
            ]
            self._pose_slow_t0 = t
            self._pose_slow_dur = random.uniform(2.0, 4.0)
            self._pose_slow_next = t + self._pose_slow_dur + random.uniform(1.2, 5.0)
        a = min(1.0, max(0.0, (t - self._pose_slow_t0) / self._pose_slow_dur))
        a = a * a * (3 - 2 * a)
        self._pose_slow_now = [f + (n - f) * a
                               for f, n in zip(self._pose_slow_from, self._pose_slow_to)]

        if t >= self._pose_fast_next:
            self._pose_fast_from = list(self._pose_fast_now)
            self._pose_fast_to = [
                random.uniform(-0.90, 0.90),
                random.uniform(-0.45, 0.45),
                random.uniform(-0.50, 0.50),
            ]
            self._pose_fast_t0 = t
            self._pose_fast_dur = random.uniform(1.0, 2.0)
            self._pose_fast_next = t + self._pose_fast_dur + random.uniform(0.5, 2.0)
        a = min(1.0, max(0.0, (t - self._pose_fast_t0) / self._pose_fast_dur))
        a = a * a * (3 - 2 * a)
        self._pose_fast_now = [f + (n - f) * a
                               for f, n in zip(self._pose_fast_from, self._pose_fast_to)]

        breath = self._breath_amp * math.sin(self._breath_phase)

        # 说话→空闲姿态接力：从上一句实际显示姿态出发指数衰减回中性，
        # 消除句界跳变（旧实现空闲层直接归零重抽，收势帧会把头"拽回"中性）。
        carry = [0.0, 0.0, 0.0]
        if self._idle_carry is not None:
            k = math.exp(-max(0.0, time.monotonic() - self._idle_carry_t0) / IDLE_CARRY_TAU)
            if k < 0.05:
                self._idle_carry = None
            else:
                carry = [c * k for c in self._idle_carry]

        # 回神锁定：回神事件触发的「看着镜头」窗口内，微扫视与随机注视转移
        # 都不许把视线拽走（否则回神只维持一两帧就被下一个行为覆盖，
        # 视觉上等于没有）。窗口结束后自动解除，进入下一轮放空。
        returning = (not (self.listening or self.thinking)) \
            and time.monotonic() < self._return_until

        # 眼球扫视：真实注视转移是眼睛 ~100ms 先跳到位、头随后跟上。
        # 大扫视（伴随 look 转移）与微扫视（闲时眼球乱动）共用一套状态，
        # 视线目标一直保持到下一次转移。
        if t >= self._sacc_next and not returning:
            micro = random.uniform(IDLE_SACC_MIN_DEG,
                                   IDLE_SACC_MIN_DEG * 1.8) \
                * (0.6 if self.listening else (1.2 if self.thinking else 1.0))
            if random.random() < 0.5:
                to = [random.uniform(-micro, micro),
                      random.uniform(-micro * 0.6, micro * 0.6)]
            else:
                to = [0.0, 0.0]
            self._start_saccade(to, t, random.uniform(0.05, 0.10))
            # 2026-11-29 用户反馈眼球动得太频繁：间隔拉长
            self._sacc_next = t + random.uniform(2.5, 6.0)

        # 随机注视转移只体现在头部。
        # 刚说完话的几秒更倾向看回镜头，空闲越久越容易看向别处。
        # 倾听/思考态的注视由行为调度器驱动：gaze_away 行为时瞥向侧方
        # （思考偏上），行为结束滑回镜头方向——真人听/想时的视线节奏。
        gaze = self._beh.gaze_target() if (self.listening or self.thinking) else None
        if gaze is not None:
            if getattr(self, "_beh_gaze_applied", None) != self._beh.t0:
                self._beh_gaze_applied = self._beh.t0
                self._look_head_from = list(self._look_head_now)
                self._look_head_to = [gaze[0] * 0.6, gaze[1] * 0.6, 0.0]
                self._look_head_t0 = t + 0.05
                self._look_head_dur = 0.5
                self._look_next = self._look_head_t0 + self._look_head_dur + 1.0
                self._start_saccade(
                    [max(-IDLE_SACC_MAX_DEG, min(IDLE_SACC_MAX_DEG, gaze[0] * 6.0)),
                     max(-IDLE_SACC_MAX_DEG * 0.7,
                         min(IDLE_SACC_MAX_DEG * 0.7, gaze[1] * 6.0))],
                    t, random.uniform(0.06, 0.12))
        elif self.listening and t >= self._look_next:
            self._look_head_from = list(self._look_head_now)
            self._look_head_to = [0.0, 0.0, 0.0]
            self._look_head_t0 = t
            self._look_head_dur = 0.6
            self._look_next = t + self._look_head_dur + random.uniform(2.0, 4.0)
        elif returning and t >= self._look_next:
            # 回神窗口：头保持在镜头方向（由回神事件设为 0），不抽新的随机
            # 注视目标；窗口结束后自动落回下面的随机注视分支。
            self._look_next = self._return_until + 0.1
        elif (not self.listening) and t >= self._look_next:
            idle_secs = max(0.0, time.monotonic() - self._last_motion_at)
            p_camera = 0.30 + 0.35 * math.exp(-idle_secs / 6.0)
            if self.thinking and not self.listening:
                p_camera *= 0.4   # 思考时更少看镜头：目光偏向侧方远眺
            if not self.thinking:
                # 唤醒度：走神时更少看镜头、更愿意看向侧方（与回神事件互补）
                p_camera *= 0.55 + 0.45 * self._awake
            self._look_head_from = list(self._look_head_now)
            # 走神强度只影响「频率与时长」，绝不放大角度：
            # Ditto 2D 单图驱动，角度一大侧脸形变/嘴部歪斜就露馅。
            drift = 1.0 - self._awake          # 0=清醒, 1=彻底走神
            if random.random() > p_camera:
                side = self._look_side_bias if random.random() < 0.65 else -self._look_side_bias
                to_y = side * random.uniform(1.0, IDLE_GAZE_YAW_MAX)
                to_p = random.uniform(-1.2, 1.2)   # 俯仰对称：避免"总在低头看"的偏置
                roll = -side * random.uniform(2.0, 3.5)
                # 走神时看得更「久」：目光停在别处不来回扫（1.2~3.5s → 最多 5s）
                hold = random.uniform(1.2, 3.5) * (1.0 + IDLE_DRIFT_HOLD * drift)
                # 大扫视：眼睛先跳到注视方向（满幅），头延迟跟随（share 部分）
                self._start_saccade(
                    [max(-IDLE_SACC_MAX_DEG, min(IDLE_SACC_MAX_DEG, to_y * 6.0)),
                     max(-IDLE_SACC_MAX_DEG * 0.7,
                         min(IDLE_SACC_MAX_DEG * 0.7, to_p * 6.0))],
                    t, random.uniform(0.06, 0.12))
                self._maybe_force_blink()
            else:
                to_y = to_p = 0.0
                roll = 0.0
                hold = random.uniform(0.8, 2.5)
                self._start_saccade([0.0, 0.0], t, random.uniform(0.06, 0.12))
                self._maybe_force_blink()
            amp = max(abs(to_y), abs(to_p))
            # 头部只跟随视线的一部分（眼先动、头后跟）。上限保持原设计，
            # 不随唤醒度放大——2D 驱动下头转得越多，侧脸伪影越明显。
            share = random.uniform(0.45, IDLE_LOOK_SHARE_MAX)
            self._look_head_to = [to_y * share, to_p * share, roll]
            self._look_head_t0 = t + random.uniform(0.12, 0.28)   # 眼先动，头后跟
            self._look_head_dur = 0.45 + 0.05 * amp
            self._look_next = self._look_head_t0 + self._look_head_dur + hold

        if t < self._look_head_t0:
            self._look_head_now = list(self._look_head_from)
        else:
            u = min(1.0, (t - self._look_head_t0) / self._look_head_dur)
            a = u * u * (3 - 2 * u)
            self._look_head_now = [f + (n - f) * a
                                   for f, n in zip(self._look_head_from, self._look_head_to)]

        sy, sp, sr = self._pose_slow_now
        fy, fp, fr = self._pose_fast_now
        return {
            "delta_yaw": sy + fy + self._look_head_now[0] + carry[0],
            "delta_pitch": sp + fp + breath + self._look_head_now[1] + carry[1],
            "delta_roll": sr + fr + self._look_head_now[2] + carry[2],
        }

    def _start_saccade(self, to_deg, t: float, dur: float):
        """发起一次眼球扫视（°等效视线偏移），眼睛先于头部移动。"""
        self._sacc_from = list(self._sacc_now)
        self._sacc_to = [max(-20.0, min(20.0, to_deg[0])),
                         max(-14.0, min(14.0, to_deg[1]))]
        self._sacc_t0 = t
        self._sacc_dur = max(0.05, dur)

    def _saccade_exp(self) -> np.ndarray | None:
        """当前视线偏移 → exp 眼区增量（kp11/15 的 x/y，同官方 _fix_gaze 系数）。"""
        dy, dp = self._sacc_now
        if abs(dy) < 0.05 and abs(dp) < 0.05:
            return None
        v = np.zeros((21, 3), dtype=np.float32)
        dx = dy * 0.26
        dyp = dp * 0.28
        v[11][0] += dx * 0.0007 * IDLE_SACC_GAIN
        v[15][0] += dx * 0.001 * IDLE_SACC_GAIN
        v[11][1] += dyp * -0.001 * IDLE_SACC_GAIN
        v[15][1] += dyp * -0.001 * IDLE_SACC_GAIN
        return v.reshape(1, 63)

    def _advance_saccade(self, t: float):
        u = min(1.0, max(0.0, (t - self._sacc_t0) / max(self._sacc_dur, 1e-3))) \
            if self._sacc_t0 >= 0 else 1.0
        a = u * u * (3 - 2 * u)
        self._sacc_now = [f + (n - f) * a
                          for f, n in zip(self._sacc_from, self._sacc_to)]

    def _lip_posture(self, t: float) -> np.ndarray | None:
        """中性唇姿微漂移：微张/抿嘴的慢随机游走（不产生微笑方向）。

        2026-11-29 用户反馈「收尾习惯性抿嘴」：抿嘴深度从 -0.6 收到 -0.3、
        游走放慢——说话收口接上空闲时不再明显地压唇。
        """
        vec = self._lip_part_vec
        if vec is None:
            return None
        if t >= self._lip_p_next:
            self._lip_p_from = self._lip_p
            if random.random() < 0.5:
                self._lip_p_to = random.uniform(0.0, 0.8)      # 微张
            else:
                self._lip_p_to = random.uniform(-0.3, 0.0)     # 轻抿（减浅）
            self._lip_p_t0 = t
            self._lip_p_dur = random.uniform(1.6, 3.2)
            self._lip_p_next = t + self._lip_p_dur + random.uniform(2.0, 6.0)
        u = min(1.0, max(0.0, (t - self._lip_p_t0) / max(self._lip_p_dur, 1e-3)))
        a = u * u * (3 - 2 * u)
        self._lip_p = self._lip_p_from + (self._lip_p_to - self._lip_p_from) * a
        # 唤醒度：走神时唇部更松（微张），紧张/刚说完时更接近中性
        amp = 1.0 if (self.listening or self.thinking) \
            else (0.7 + 0.6 * (1.0 - self._awake))
        return vec.reshape(1, 63) * (self._lip_p * IDLE_LIP_POSTURE_MAX * amp)

    def relax_lips_after_speech(self):
        """说话结束：唇姿回到中性并放慢游走（收口不接抿嘴）。

        LMDM 句尾自身的收口帧改不了（模型行为），但空闲层不再雪上加霜。
        """
        t = time.monotonic()
        self._lip_p_from = self._lip_p
        self._lip_p_to = 0.0
        self._lip_p_t0 = t
        self._lip_p_dur = 1.4
        self._lip_p_next = t + self._lip_p_dur + random.uniform(2.5, 6.0)

    def _jump_to_next_blink(self):
        """把眨眼时钟跳到下一次眨眼起点前 ~120ms（扫视后常伴随眨眼）。"""
        lst = getattr(self.stitch, "delta_eye_idx_list", None)
        if not lst:
            return
        cur = int(self._eye_current_idx)
        for i in range(cur + 2, min(cur + 200, len(lst))):
            if lst[i] > 0 and lst[i - 1] == 0:
                self._eye_anchor_idx = max(0, i - 2)
                self._eye_anchor_at = time.monotonic()
                self._eye_current_idx = self._eye_anchor_idx
                return

    def _build_expr_basis(self):
        """用静音 + 不同情绪条件各跑一窗 LMDM，提取「表情方向」向量。

        取情绪窗口相对中性窗口的 exp 差异，只保留眉眼颊等区域（嘴部分量
        清零，嘴部动态由中性唇姿漂移承担），再夹紧幅度。空闲时按随机权重
        混合这些方向，表情是连续变化的，不是一段固定视频循环。
        """
        self._expr_basis = None
        if not getattr(self.cond_handler, "use_emo", False):
            return
        t0 = time.monotonic()
        dk = self.default_kwargs
        try:
            silence = np.zeros(int(80 / MOTION_FPS * SAMPLE_RATE), dtype=np.float32)
            feat = self.wav2feat.wav2feat(silence)
            if len(feat) < 80:
                return
            feat = feat[:80]

            means = {}
            for name, emo in list(IDLE_EXPR_EMOS) + [("neutral", IDLE_EXPR_BASE_EMO)]:
                # 每段都从源姿态重新起，避免上一段的表情/姿态残留
                self.a2m.setup(
                    self.cond_handler.x_s_info_0,
                    overlap_v2=dk.get("overlap_v2", 10),
                    fix_kp_cond=dk.get("fix_kp_cond", 0),
                    fix_kp_cond_dim=dk.get("fix_kp_cond_dim", None),
                    sampling_timesteps=min(int(self.steps), 6),
                    online_mode=False,
                    v_min_max_for_clip=dk.get("v_min_max_for_clip"),
                    smo_k_d=dk.get("smo_k_d", 3),
                )
                cond = self.cond_handler(feat, 0, emo=emo)[None]
                res = self.a2m(cond, None)
                xds = self.a2m.cvt_fmt(res)
                means[name] = np.mean(
                    [np.asarray(x["exp"], dtype=np.float32).reshape(-1) for x in xds[20:70]], 0
                )

            base = means.pop("neutral")
            # 情绪表情只管眉眼颊：嘴部分量清零——happy 基的微笑分量慢速淡入
            # 曾被感知为"眨眼时嘴角上扬"（实测眨眼波形对唇 kp 位移仅 ~0.0003，
            # 与眨眼无关）；嘴部动态由 _lip_posture 的中性漂移承担。
            mask = np.ones(63, dtype=np.float32)
            mask[[k * 3 + i for k in IDLE_LIP_KP for i in range(3)]] = IDLE_LIP_MASK_RATIO
            lip_only = np.zeros(63, dtype=np.float32)
            lip_only[[k * 3 + i for k in IDLE_LIP_KP for i in range(3)]] = 1.0
            # 唇部"张合方向"取 surprise（张嘴）的唇部分量并单位化，供中性唇姿漂移
            self._lip_part_vec = None
            if "surprise" in means:
                part = (means["surprise"] - base) * lip_only
                peak = float(np.abs(part).max())
                if peak > 1e-5:
                    self._lip_part_vec = (part / peak).astype(np.float32)
            basis = {}
            for name, exp in means.items():
                v = np.clip(exp - base, -0.02, 0.02) * mask
                if float(np.abs(v).max()) > 1e-4:
                    basis[name] = v.astype(np.float32)
            self._expr_basis = basis or None
            _log(f"空闲表情基 {list(basis)} {time.monotonic() - t0:.1f}s")
        except Exception as exc:  # noqa: BLE001
            _log(f"空闲表情基生成失败，空闲不叠加表情: {exc}")
            self._expr_basis = None
        finally:
            self._setup_a2m()

    def _idle_expr(self, t: float):
        """随机混合表情基，返回 exp 增量。

        每 2.5~8.7s 随机换一个目标（70% 带表情、30% 回中性），过渡 0.9~2.2s。
        目标、时长、权重每次都重新抽，不会形成固定序列。
        """
        basis = self._expr_basis
        if not basis:
            return None
        if self._expr_next <= 0.0:
            self._expr_w = {k: 0.0 for k in basis}
            self._expr_from = dict(self._expr_w)
            self._expr_to = dict(self._expr_w)
            self._expr_t0 = t
            self._expr_dur = 1.0
            self._expr_next = t + random.uniform(3.0, 7.0)

        if t >= self._expr_next:
            self._expr_from = dict(self._expr_w)
            to = {k: 0.0 for k in basis}
            if random.random() > 0.20:          # 80% 的时候带一点表情
                names = list(basis)
                if len(names) >= 2 and random.random() < 0.20:
                    picks = random.sample(names, 2)
                else:
                    picks = [random.choice(names)]
                for name in picks:
                    to[name] = random.uniform(0.45, 1.0)
            self._expr_to = to
            self._expr_t0 = t
            # 2026-11-29 用户反馈表情切换太快：过渡放缓、间隔拉长
            self._expr_dur = random.uniform(1.0, 2.2)
            self._expr_next = t + self._expr_dur + random.uniform(2.5, 7.0)

        a = min(1.0, max(0.0, (t - self._expr_t0) / self._expr_dur))
        a = a * a * (3 - 2 * a)
        self._expr_w = {
            k: self._expr_from.get(k, 0.0) * (1 - a) + self._expr_to.get(k, 0.0) * a
            for k in basis
        }
        delta = np.zeros(63, dtype=np.float32)
        for name, w in self._expr_w.items():
            if w > 0.0:
                delta += basis[name] * w
        # 唤醒度：走神时表情更淡（人放空时脸上是「平」的，不是持续有情绪）
        if not (self.listening or self.thinking):
            delta *= 0.55 + 0.45 * self._awake
        peak = float(np.abs(delta).max())
        if peak > IDLE_EXPR_MAX_DELTA:
            delta *= IDLE_EXPR_MAX_DELTA / peak
        return delta[None]

    def _listening_pose(self, t: float) -> dict:
        """倾听态头姿：复用空闲的双尺度游走与呼吸（切换连续），叠加行为
        调度器当前的主动行为（点头/侧倾——由 _BehaviorSched 按曲目轮换，
        不再是固定节拍的点头生成器）。

        注视转移由调度器的 gaze_away 行为驱动（瞥开再回来看镜头），
        见 _idle_pose 的 listening 分支。幅度刻意保守——单图 2D warp
        大角度会变形。
        """
        pose = self._idle_pose(t)
        beh = self._beh

        if beh.name == "nod":
            u = min(1.0, max(0.0, (t - beh.t0) / max(beh.dur, 1e-3)))
            pose["delta_pitch"] = pose.get("delta_pitch", 0.0) + \
                beh.params["amp"] * abs(math.sin(u * math.pi * beh.params["waves"])) * beh.envelope()
        elif beh.name == "tilt":
            u = min(1.0, max(0.0, (t - beh.t0) / max(beh.dur, 1e-3)))
            a = u * u * (3 - 2 * u)
            pose["delta_roll"] = pose.get("delta_roll", 0.0) + \
                beh.params["side"] * a * beh.envelope()

        return pose

    def _listening_expr(self, t: float):
        """倾听态表情：由行为调度器驱动（挑眉=关注、淡笑），非固定节拍。"""
        basis = self._expr_basis
        if not basis:
            return None
        beh = self._beh
        target_w = 0.0
        name = "surprise"
        if beh.name == "brow" and "surprise" in basis:
            target_w = beh.params["w"] * beh.envelope()
        elif beh.name == "smile" and "happy" in basis:
            target_w = beh.params["w"] * beh.envelope()
            name = "happy"
        cur = self._lis_expr_w.get(name, 0.0)
        new = cur + (target_w - cur) * 0.15   # 一阶平滑，避免表情跳变
        self._lis_expr_w = {name: new}
        delta = basis[name] * new if new > 0.0 else np.zeros(63, dtype=np.float32)
        peak = float(np.abs(delta).max())
        if peak > IDLE_EXPR_MAX_DELTA:
            delta *= IDLE_EXPR_MAX_DELTA / peak
        return delta[None]

    def set_listening(self, active: bool) -> None:
        """切换倾听态。非 GPU 操作，可随时调用。

        说话期间空闲循环停摆，倾听状态自然挂起；speak_end 后若仍是 listening
        则回到注视镜头的倾听微动。行为曲目由调度器在状态变化时重新抽选。
        """
        active = bool(active)
        self.listening = active

    def set_thinking(self, active: bool) -> None:
        """切换思考态。非 GPU 操作，可随时调用。

        与倾听并存时倾听优先（render_idle 分支顺序：用户开口打断思考时
        关注表情立即接管）。行为曲目由调度器在状态变化时重新抽选。
        """
        active = bool(active)
        self.thinking = active

    def speech_energy(self, audio_16k: np.ndarray, n_frames: int) -> np.ndarray:
        """说话手势层能量序列 [n_frames]（0~1）。

        classic 路径（整段音频已知）挂 _ges 用：与流式路径共用同一包络
        定义（快攻慢释 + 90 分位归一），句尾收零走 apply_tail=True 直接
        烧进数组，与 offline 口径一致。
        """
        return _frame_energy(audio_16k.astype(np.float32), n_frames,
                             apply_tail=True)

    def _thinking_pose(self, t: float) -> dict:
        """思考态头姿：复用空闲的双尺度游走与呼吸（切换连续），行为由
        调度器驱动（视线漂移走 look 层、侧倾走 tilt 行为、大量静默）——
        思考的人不点头，动作是间歇性的慢漂移，不是固定节拍。

        幅度刻意保守——单图 2D warp 大角度会变形，且思考态持续较久。
        """
        pose = self._idle_pose(t)
        beh = self._beh

        if beh.name == "tilt":
            u = min(1.0, max(0.0, (t - beh.t0) / max(beh.dur, 1e-3)))
            a = u * u * (3 - 2 * u)
            pose["delta_roll"] = pose.get("delta_roll", 0.0) + \
                beh.params["side"] * a * beh.envelope()

        return pose

    def _thinking_expr(self, t: float):
        """思考态表情：由行为调度器驱动（低频轻挑眉=斟酌），其余时间中性。"""
        basis = self._expr_basis
        if not basis:
            return None
        beh = self._beh
        target_w = 0.0
        if beh.name == "brow" and "surprise" in basis:
            target_w = beh.params["w"] * beh.envelope() * 0.8
        cur = self._lis_expr_w.get("surprise", 0.0)
        new = cur + (target_w - cur) * 0.15
        self._lis_expr_w = {"surprise": new}
        delta = basis["surprise"] * new if new > 0.0 else np.zeros(63, dtype=np.float32)
        peak = float(np.abs(delta).max())
        if peak > IDLE_EXPR_MAX_DELTA:
            delta *= IDLE_EXPR_MAX_DELTA / peak
        return delta[None]

    def _build_idle_bank(self):
        """用静音跑一遍官方 LMDM，把其中的微表情收进空闲运动库。

        只取非嘴部的表情增量（眉眼颊的细微信号），嘴部保留 35%。
        取样时按随机片段交叉淡化（见 _idle_bank_frame），不做固定循环。
        """
        self._idle_bank = None
        self._idle_bank_pose = None
        self._idle_bank_n = 0
        if IDLE_BANK_SEC <= 0:
            return
        t0 = time.monotonic()
        try:
            silence = np.zeros(int(IDLE_BANK_SEC * SAMPLE_RATE), dtype=np.float32)
            # 运动库只是取静音时的微表情，用低步数就够；否则冷启动要多花 20 多秒
            _saved_steps = self.a2m.sampling_timesteps
            self.a2m.sampling_timesteps = min(int(_saved_steps), 6)
            try:
                motions = [xd for _, xd in self.audio_to_motions(silence, fps=MOTION_FPS)]
            finally:
                self.a2m.sampling_timesteps = _saved_steps
            if len(motions) < 8:
                raise RuntimeError(f"静音运动帧过少: {len(motions)}")

            exp0 = np.asarray(motions[0]["exp"], dtype=np.float32).reshape(-1)
            exps = np.stack(
                [np.asarray(m["exp"], dtype=np.float32).reshape(-1) - exp0 for m in motions], 0
            )
            pose = np.stack(
                [self._pose_degrees(motions, k) for k in ("yaw", "pitch", "roll")], 1
            )
            pose = pose - pose[0]

            mask = np.ones(63, dtype=np.float32)
            mask[[k * 3 + i for k in IDLE_LIP_KP for i in range(3)]] = 0.35
            self._idle_bank = (exps * mask[None, :]).astype(np.float32)
            self._idle_bank_pose = pose.astype(np.float32)
            self._idle_bank_n = len(motions)
            self._bank_from = 0.0
            self._bank_to = 0.0
            self._bank_next = 0.0
            _log(f"空闲运动库 {len(motions)} 帧（随机片段取样）"
                 f" {time.monotonic() - t0:.1f}s")
        except Exception as exc:  # noqa: BLE001
            _log(f"空闲运动库生成失败，退回纯程序化微动: {exc}")
            self._idle_bank = None
            self._idle_bank_pose = None
            self._idle_bank_n = 0
        finally:
            # 生成过程推进了 LMDM 的 kp_cond/clip_idx，必须复位，否则影响下一句语音
            self.reset_stream(keep_pose=False)

    @staticmethod
    def _pose_degrees(motions, key: str) -> np.ndarray:
        arr = np.concatenate(
            [np.asarray(m[key], dtype=np.float32).reshape(1, -1) for m in motions], 0
        )
        return bin66_to_degree(arr).reshape(-1)

    def _bank_sample(self, pos: float):
        """在微表情库的连续位置上插值取样。"""
        n = self._idle_bank_n
        pos = pos % n
        i0 = int(pos) % n
        i1 = (i0 + 1) % n
        w = pos - int(pos)
        exp = self._idle_bank[i0] * (1 - w) + self._idle_bank[i1] * w
        pose = self._idle_bank_pose[i0] * (1 - w) + self._idle_bank_pose[i1] * w
        return pose, exp

    def _idle_bank_frame(self, t: float):
        """从微表情库里随机取片段，返回 (pose_delta, exp_delta)。

        以前是「按时间戳取模、固定 12s 循环一遍」，时间一长就能看出重复。
        现在每隔 2.5~5.5s 随机跳到另一段，跳转用 0.35~0.7s 交叉淡化，
        两段都继续按 25fps 前进，没有倒带或跳帧的痕迹。
        """
        if self._idle_bank_n < 8:
            return None, None

        if self._bank_next <= 0.0:
            self._bank_t0 = t
            self._bank_next = t + random.uniform(2.5, 5.5)
        if t >= self._bank_next:
            # 旧段在跳转时刻的相位，作为交叉淡化的起点
            self._bank_from = self._bank_to + (t - self._bank_t0) * MOTION_FPS
            self._bank_to = float(random.randrange(self._idle_bank_n))
            self._bank_t0 = t
            self._bank_dur = random.uniform(0.35, 0.7)
            self._bank_next = t + random.uniform(2.5, 5.5)

        dt = t - self._bank_t0
        pos_new = self._bank_to + dt * MOTION_FPS
        pose_new, exp_new = self._bank_sample(pos_new)
        if dt < self._bank_dur:
            pos_old = self._bank_from + dt * MOTION_FPS
            pose_old, exp_old = self._bank_sample(pos_old)
            a = dt / self._bank_dur
            a = a * a * (3 - 2 * a)
            return (pose_old * (1 - a) + pose_new * a,
                    exp_old * (1 - a) + exp_new * a)
        return pose_new, exp_new

    def _lip_fix_mask(self, shape) -> np.ndarray:
        """下半脸羽化掩码（0~1, (H,W,1)），按帧尺寸缓存。"""
        if self._lip_fix_mask_cache is not None and \
                self._lip_fix_mask_cache.shape[:2] == tuple(shape):
            return self._lip_fix_mask_cache
        h, w = int(shape[0]), int(shape[1])
        m = np.zeros((h, w), dtype=np.float32)
        m[int(BLINK_LIP_FIX_Y0 * h):int(BLINK_LIP_FIX_Y1 * h),
          int(BLINK_LIP_FIX_X0 * w):int(BLINK_LIP_FIX_X1 * w)] = 1.0
        m = cv2.GaussianBlur(m, (0, 0), min(h, w) * BLINK_LIP_FIX_FEATHER)
        self._lip_fix_mask_cache = m[:, :, None]
        return self._lip_fix_mask_cache

    def _blink_lip_stabilize(self, frame: np.ndarray, blink_deep: bool) -> np.ndarray:
        """深闭眼帧：下半脸合成自上一睁眼帧（羽化），消除解码器「挤眼笑」。

        眼部（合成区上缘之上）保留当前帧的闭眼；非眨眼帧原样返回并更新
        合成源。合成源只取睁眼帧，眨眼连续帧不会互相污染。
        """
        if not self._blink_lip_fix:
            return frame
        if not blink_deep or self._idle_prev_open is None or \
                self._idle_prev_open.shape != frame.shape:
            if not blink_deep:
                self._idle_prev_open = frame
            return frame
        m = self._lip_fix_mask(frame.shape[:2])
        out = frame.astype(np.float32) * (1.0 - m) + \
            self._idle_prev_open.astype(np.float32) * m
        if not self._blink_lip_fix_logged:
            self._blink_lip_fix_logged = True
            _log("眨眼唇稳已启用：深闭眼帧下半脸合成自上一睁眼帧"
                 "（AVATAR_BLINK_LIP_FIX=0 可关）")
        return np.clip(out, 0, 255).astype(np.uint8)

    def render_idle(self, t: float) -> np.ndarray:
        """空闲态自然微动：双尺度头姿 + 模型原生表情，与说话共用渲染管线。

        listening 时切到倾听微动（注视镜头 + 点头/侧倾 + 关注表情）；
        thinking 时切到思考微动（眼神上飘 + 缓慢侧倾 + 近中性表情）。
        底层的双尺度游走与呼吸共用，状态切换只叠加各自的增量层，不跳变。
        """
        self._idle_ensure(t)

        # 行为调度器：状态机软监测 → 行为曲目轮换（每帧推进一次）
        self._beh.update(t, "listening" if self.listening
                         else ("thinking" if self.thinking else "idle"))

        # 纯 idle：推进唤醒度并跑回神/叹气两个自主事件；listening/thinking
        # 保持唤醒满格、不触发空闲事件（对话中的观感完全不变）
        if self.listening or self.thinking:
            self._awake = 1.0
            self._beh.awake = 1.0
            self._breath_boost = 1.0
        else:
            self._idle_awake_update(t)
            self._idle_events(t)

        # 眨眼节奏随唤醒度（只在变化够大时重排表，避免每帧重建）
        want_scale = self._idle_blink_scale() if not (self.listening or self.thinking) else 1.0
        cur_scale = getattr(self, "_blink_scale", 1.0)
        if abs(want_scale - cur_scale) >= 0.06:
            self._blink_scale = want_scale
            self._rebuild_blink_gaps(want_scale)

        if self.listening:
            pose = self._listening_pose(t)
        elif self.thinking:
            pose = self._thinking_pose(t)
        else:
            pose = self._idle_pose(t)
        # 补齐与说话相同的常量头姿。stitch 里显式 kwargs 会覆盖 overall_ctrl_info，
        # 不补的话空闲是 0°、说话是 +2°，一切换整张脸就会上下错开。
        for _k, _v in self.base_ctrl.items():
            pose[_k] = pose.get(_k, 0.0) + _v

        # 记录空闲层当前头姿（ctrl 度数口径）：说话起始嫁接用
        # （begin_speech_graft → _speech_gesture_ctrl 衰减注入），
        # 消除「开口瞬间头跳回源图姿态」的断点。
        self._idle_pose_now = (
            pose.get("delta_pitch", 0.0),
            pose.get("delta_yaw", 0.0),
            pose.get("delta_roll", 0.0),
        )

        # delta_exp 三层叠加：情绪基（眉眼颊，不动嘴）+ 中性唇姿漂移 + 眼球扫视
        delta_exp = np.zeros((1, 63), dtype=np.float32)
        if self.listening:
            expr = self._listening_expr(t)
        elif self.thinking:
            expr = self._thinking_expr(t)
        else:
            expr = self._idle_expr(t)
        if expr is not None:
            delta_exp = delta_exp + expr
        extra = self._lip_posture(t)
        if extra is not None:
            delta_exp = delta_exp + extra
        self._advance_saccade(t)
        sacc = self._saccade_exp()
        if sacc is not None:
            delta_exp = delta_exp + sacc

        # 扫视后强排眨眼：把眨眼时钟跳到下一次眨眼起点前 ~120ms
        if self._force_blink_at is not None and time.monotonic() >= self._force_blink_at:
            self._force_blink_at = None
            self._jump_to_next_blink()
            self._last_blink_at = time.monotonic()

        # 空闲帧的相对基准必须是「中性运动」：d0 若还留着上一句首帧，
        # 整段空闲都会带着一个常量偏移（脸一直歪着/僵着），直到下一句才被覆盖。
        if self.stitch.d0 is None:
            self.stitch.d0 = self._neutral_motion()

        neutral = self._neutral_motion()
        # 呼吸进 scale：胸廓/整体轻微起伏（与说话端"前伸后缩"同通道）
        # _breath_boost：叹气时的一次性放大（纯空闲事件，说话路径不经过这里）
        neutral["scale"] = neutral["scale"] + IDLE_BREATH_SCALE \
            * math.sin(self._breath_phase) * self._breath_boost

        x_s_info = self.source_info["x_s_info_lst"][0]
        self._eye_current_idx = self._idle_eye_idx()
        self._sync_eye_clock()
        # 深闭眼检测：当前眨眼表行幅度超阈值（睁眼行 0 恒为 0，天然分离）
        blink_deep = False
        lst = getattr(self.stitch, "delta_eye_idx_list", None)
        darr = getattr(self.stitch, "delta_eye_arr", None)
        if lst is not None and darr is not None and len(lst):
            row = darr[int(lst[int(self._eye_current_idx) % len(lst)])]
            blink_deep = bool(np.abs(row).max() > BLINK_LIP_FIX_ROW_THR)
            if blink_deep:
                # 同理记录自然眨眼的时刻：补眨眼的最小间隔对所有眨眼生效
                self._last_blink_at = time.monotonic()
        xs, xd = self.stitch(x_s_info, neutral,
                             delta_exp=delta_exp, **pose)
        frame = self._render_hi(xs, xd)
        return self._blink_lip_stabilize(frame, blink_deep)

    def _render_hi(self, xs, xd) -> np.ndarray:
        """模型输出直通（CUDA Graph），不合成任何原图像素。"""
        xs_t = torch.from_numpy(xs).to(DEV, dtype=self.dtype)
        xd_t = torch.from_numpy(xd).to(DEV, dtype=self.dtype)
        with torch.no_grad():
            if self._graph is not None:
                self._st_xs.copy_(xs_t)
                self._st_xd.copy_(xd_t)
                self._graph.replay()
                out = self._st_out
            else:
                out = self._forward_gpu(xs_t, xd_t)
        return out.permute(0, 2, 3, 1)[0].cpu().numpy()

    def encode_jpeg(self, frame_rgb: np.ndarray) -> bytes:
        ok, buf = cv2.imencode(
            ".jpg", cv2.cvtColor(frame_rgb, cv2.COLOR_RGB2BGR),
            [cv2.IMWRITE_JPEG_QUALITY, self.jpeg_quality],
        )
        if not ok:
            raise RuntimeError("JPEG 编码失败")
        return buf.tobytes()

    def end_speech(self):
        """一句说完：解除本句的表情锚点，空闲帧从中性重新起算。"""
        self._eye_anchor_idx = self._eye_current_idx
        self._eye_anchor_at = time.monotonic()
        self.stitch.d0 = None
        self.stitch.fade_dst = None
        self._speech_continuation_pending = False
        self.relax_lips_after_speech()
        # TEMP DEBUG：打印本句姿态轨迹统计（低头问题定位）
        st = getattr(self, "_pose_stats", None)
        if st is not None and st.get("n"):
            import statistics as _stat

            def _s(key):
                v = st[key]
                if not v:
                    return "n/a"
                return (f"mean { _stat.fmean(v):+.3f} min {min(v):+.3f} "
                        f"max {max(v):+.3f}")
            print(f"[pose] n={st['n']} pitch相对句首: {_s('pitch')} | "
                  f"yaw: {_s('yaw')} | roll: {_s('roll')} | "
                  f"显示俯仰=raw×{self.pose_alpha * 0.45:.2f}~×{(self.pose_alpha * 0.45 * 1.35):.2f}",
                  flush=True)
            print(f"[pose] t平移相对句首: t0 {_s('t0')} | t1 {_s('t1')} | "
                  f"t2 {_s('t2')}", flush=True)
            self._pose_stats = None
        # 姿态接力：把本句实际显示的头姿（bin66→度 + base 偏移）作为空闲层
        # 的出发点，空闲/收势帧按 IDLE_CARRY_TAU 指数衰减回中性——消除句界
        # "头被一帧拽回中性"的跳变。能量在句尾已收零，alpha≈pose_alpha，
        # 这里按 (bin66度 + base) 近似即可。
        self._idle_carry = None
        last = self._last_motion
        if last:
            try:
                self._idle_carry = [
                    float(bin66_to_degree(
                        np.asarray(last[k], dtype=np.float32).reshape(1, -1)
                    ).reshape(-1)[0]) + float(self.base_ctrl.get(f"delta_{k}", 0.0))
                    for k in ("yaw", "pitch", "roll")
                ]
                self._idle_carry_t0 = time.monotonic()
            except Exception:  # noqa: BLE001
                self._idle_carry = None

    def set_listening_energy(self, level) -> None:
        """接收用户侧语音能量（0~1），调制倾听点头节拍。

        客户端暂未下发（当前只有 listening 布尔），下发后点头概率/幅度
        会跟随"用户说到重点"——无需改引擎结构。
        """
        if level is None:
            self._listen_energy = None
        else:
            self._listen_energy = max(0.0, min(1.0, float(level)))

    def continue_speech(self):
        """下一句首帧到达时，按上一句实际显示帧反算相对锚点。"""
        self._speech_continuation_pending = True
        self.stitch.fade_dst = None

    def reset_stream(self, keep_pose: bool = True):
        """新一句开始前的复位。

        keep_pose=True：保留 LMDM 的 kp_cond（上一句末尾的姿态条件），让多轮对话的运动更连续。
        但 stitch 的 d0 / fade_dst 必须**每句重置**：它们定义的是「相对本句首帧的偏移」，
        沿用上一句会给整句的 exp / pitch / yaw / roll 加一个常量偏移，
        表现为脸一直被拉着、口型固定在某个形状（官方 online 管线同样在每段开头重设 d0）。
        换头像等需要彻底复位时传 keep_pose=False。
        """
        if not keep_pose:
            self._setup_a2m()
        self._speech_eye_anchor = self._idle_eye_idx()
        self._eye_current_idx = self._speech_eye_anchor
        self.stitch.d0 = None
        self.stitch.fade_dst = None
        self._speech_continuation_pending = False

    # ── 音频 → 运动帧（流式）──
    def audio_to_motions(self, audio_16k: np.ndarray, fps: int = 25):
        """按官方 offline 对齐方式输出 25fps 运动帧。

        特征从音频第 0 帧开始，窗口步长 = valid_clip_len；每个窗口算完即吐出
        已定稿帧，既保持口型对齐，也让首帧无需等待整句运动全部生成。
        """
        seq = self.a2m.seq_frames
        valid = self.a2m.valid_clip_len
        overlap = self.a2m.overlap_v2

        total = int(np.ceil(len(audio_16k) / SAMPLE_RATE * fps))
        if total <= 0:
            return
        # 说话手势层输入：整段音频已知，句尾收零直接烧进能量数组
        ges_energy = _frame_energy(audio_16k, total)
        t_feat = time.monotonic()
        feat = self.wav2feat.wav2feat(audio_16k.astype(np.float32))
        feat_ms = (time.monotonic() - t_feat) * 1000
        if len(feat) < total:
            feat = np.concatenate([feat, np.stack([feat[-1]] * (total - len(feat)), 0)], 0)
        else:
            feat = feat[:total]

        emo_base = self.default_kwargs.get("emo")
        if (isinstance(emo_base, np.ndarray) and emo_base.ndim == 2
                and emo_base.shape[1] == 8 and len(emo_base) > 0):
            n_emo = len(emo_base)
            pos = self._emo_cursor % n_emo
            emo_seq = emo_base[(np.arange(total) + pos) % n_emo].astype(np.float32)
            self._emo_cursor = (pos + total) % n_emo
        else:
            emo_seq = np.zeros((total, 8), dtype=np.float32)
            emo_seq[:, 4] = 1.0
        cond_all = self.cond_handler(feat, 0, emo=emo_seq)

        res = None
        idx = 0
        emitted = 0
        n_windows = 0
        t_lmdm = 0.0

        while idx < total:
            aud = cond_all[idx:idx + seq]
            if len(aud) < seq:
                aud = np.concatenate([aud, np.stack([aud[-1]] * (seq - len(aud)), 0)], 0)

            t_w = time.monotonic()
            res = self.a2m(aud[None], res)
            t_lmdm += time.monotonic() - t_w
            n_windows += 1
            idx += valid

            final_end = (seq - overlap) if n_windows == 1 else (res.shape[1] - valid)
            final_end = min(final_end, total)
            if final_end > emitted:
                for x_d_info in self.a2m.cvt_fmt(res[:, emitted:final_end]):
                    x_d_info["_ges"] = (float(ges_energy[emitted]), emitted / fps)
                    yield emitted, x_d_info
                    emitted += 1

        if emitted < total:
            for x_d_info in self.a2m.cvt_fmt(res[:, emitted:total]):
                x_d_info["_ges"] = (float(ges_energy[emitted]), emitted / fps)
                yield emitted, x_d_info
                emitted += 1

        _log(f"特征 {feat_ms:.0f}ms | LMDM {n_windows} 窗 {t_lmdm * 1000:.0f}ms "
             f"({total} 帧)")

    # ── 流式运动 ──
    def open_motion_stream(self) -> "MotionStream":
        """开一条回复的增量运动流：append 音频 → pop 已定稿运动帧。

        与 audio_to_motions 同一套官方窗口对齐（seq=80/stride=70），但音频
        可以随 TTS 流陆续到达，每凑够一个窗口就产出一批定稿帧，不用等整段。
        实现在模块级的 MotionStream（见文件末尾）。
        """
        return MotionStream(self)

    # ── 预热 ──
    def prewarm_asr(self) -> None:
        """预热 HuBERT（与头像无关）：ONNX 会话初始化 + 跑 1s 静音。

        冷启动时首次 `wav2feat` 要建会话并 warm GPU（数秒级），但这一步
        不需要头像 → 服务启动的骨架阶段就能做掉，不必等上传后再串行付。
        幂等：已热过再调基本零成本。
        """
        t0 = time.time()
        self.wav2feat.wav2feat(np.zeros(SAMPLE_RATE, dtype=np.float32))
        torch.cuda.synchronize()
        _log(f"HuBERT 预热完成 {time.time() - t0:.1f}s")

    def warmup(self):
        # 1) HuBERT 特征提取：首次调用要初始化 ONNX 会话并预热 GPU，不预热会多花 2-3 秒
        self.prewarm_asr()
        # 2) 渲染链
        self.render_frame(self._neutral_motion())
        # 3) 空闲路径
        self.render_idle(0.0)
        # 4) LMDM 扩散（走一次完整窗口）
        dummy_feat = np.zeros((self.a2m.seq_frames, 1024), dtype=np.float32)
        cond = self.cond_handler(dummy_feat, 0)[None]
        self.a2m(cond, None)
        torch.cuda.synchronize()
        self.reset_stream()
        _log("预热完成")


class MotionStream:
    """一条回复的增量运动生成会话（LMDM 状态跨窗口续算）。

    复用 audio_to_motions 的官方窗口对齐（seq=80 / stride=valid=70）：
    第 k 个窗口消费 cond[70k : 70k+80]，产出定稿帧至 min(70k+70, total)。
    与 offline 的差别只在音频可以随 TTS 流陆续到达，每凑够一个窗口的
    条件帧就产出一批定稿帧，不用等整段合成完。

    特征按「当前累计音频」整段重算：HuBERT 是双向上下文，新到的音频会微调
    早先帧的特征，但已 emit 的运动帧不会重算，只影响未定稿的尾部——与
    offline 路径的口型对齐口径一致（特征都从音频第 0 帧起算）。
    """

    def __init__(self, engine: "DittoEngine"):
        self._eng = engine
        self._audio = np.zeros(0, dtype=np.float32)
        self._res = None
        self._n_windows = 0
        self._emitted = 0
        self._window_end = 0      # 当前窗定稿上限（固定，不随开窗时刻 total clamp）
        self._closed = False
        self._finished = False
        self._emo_pos = engine._emo_cursor
        self.gen_ms = 0.0        # 最近一窗 LMDM 耗时（服务层遥测用）

    def append(self, pcm_16k: np.ndarray) -> None:
        """追加 16kHz int16 音频块。"""
        self._audio = np.concatenate(
            [self._audio, pcm_16k.astype(np.float32) / 32768.0])

    def finish(self) -> None:
        """音频流结束：允许 pad 尾窗，把剩余帧全部产出（与 offline 末窗一致）。"""
        self._finished = True

    def _total_frames(self) -> int:
        return int(np.ceil(len(self._audio) / SAMPLE_RATE * MOTION_FPS))

    def _attach_ges(self, x_d_info, energy, total: int, tail_frames: int) -> None:
        """挂说话手势层输入 (energy, motion_time)；音频结束后句尾收零。"""
        k = self._emitted
        if energy is None or k >= len(energy):
            return
        e = float(energy[k])
        if self._finished and total > tail_frames:
            rem = total - 1 - k
            if rem < tail_frames:
                e *= max(0.0, rem / max(tail_frames - 1, 1))
        x_d_info["_ges"] = (e, k / MOTION_FPS)

    def pop_frames(self):
        """产出已定稿的运动帧 [(idx, x_d_info)]；无可产出时返回 []。

        必须在 GPU 串行的线程里调用（与 offline 的 render worker 同约束）。

        交付模型（与 offline audio_to_motions 对齐）：第 k 窗的定稿上限
        `_window_end`（首窗 = seq-overlap，后续窗 = res 末尾 - valid）是
        **固定值**，不随开窗时刻的音频量 clamp——首窗提前 pad 开窗后，
        音频是陆续到达的，每次 pop 先把 [emitted : min(window_end, total)]
        的定稿帧补交付，凑够条件再开下一窗。曾经把 final_end clamp 在
        开窗时刻的 total 上，导致首窗只交付 12 帧、剩余定稿帧永远不出，
        全部挤到 finish 后的尾窗无抽帧全量输出。
        """
        eng = self._eng
        seq = eng.a2m.seq_frames
        valid = eng.a2m.valid_clip_len
        overlap = eng.a2m.overlap_v2

        out = []
        # 说话手势层输入：按当前累计音频算能量（本调用内音频不变，句尾未知
        # 时不收零，finish 后由 _attach_ges 补收零）
        total0 = self._total_frames()
        energy = (_frame_energy(self._audio.astype(np.float32), total0, apply_tail=False)
                  if total0 > 0 else None)
        tail_frames = int(GESTURE_TAIL_SEC * MOTION_FPS)
        while True:
            total = self._total_frames()

            # ① 补交付：当前窗已定稿（<_window_end）且音频已覆盖（<total）的帧
            if self._res is not None:
                cap = min(self._window_end, total)
                if self._emitted < cap:
                    for x_d_info in eng.a2m.cvt_fmt(
                            self._res[:, self._emitted:cap]):
                        self._attach_ges(x_d_info, energy, total, tail_frames)
                        out.append((self._emitted, x_d_info))
                        self._emitted += 1

            # ② 开下一窗的判断
            idx = self._n_windows * valid
            if self._finished:
                if self._emitted >= total or idx >= total:
                    break        # 全部交付完毕；或窗口起点已越过音频末尾 → 走循环外交付
            elif total < idx + seq:
                # 真实音频不足以支撑下一个完整窗口。唯一例外：**首窗提前
                # pad 开窗**（STREAM_FIRST_WINDOW_MIN_FRAMES，默认 12 帧
                # = 0.48s 音频）。pad 段只落进窗口尾部条件里，交付上限
                # clamp 到真实帧数——没有这个提前量，短句（<3.2s 音频）
                # 必须等 finish() 才能出第一帧，Breeze 实时流反而更慢。
                if not (self._n_windows == 0
                        and total >= STREAM_FIRST_WINDOW_MIN_FRAMES):
                    break

            # ③ 特征整段重算 + 补齐到运动帧数，开窗
            feat = eng.wav2feat.wav2feat(self._audio.astype(np.float32))
            if len(feat) == 0:
                break
            if len(feat) < total:
                feat = np.concatenate(
                    [feat, np.stack([feat[-1]] * (total - len(feat)), 0)], 0)
            else:
                feat = feat[:total]

            emo_base = eng.default_kwargs.get("emo")
            if (isinstance(emo_base, np.ndarray) and emo_base.ndim == 2
                    and emo_base.shape[1] == 8 and len(emo_base) > 0):
                n_emo = len(emo_base)
                pos = self._emo_pos % n_emo
                emo_seq = emo_base[(np.arange(total) + pos) % n_emo].astype(np.float32)
                cond_all = eng.cond_handler(feat, 0, emo=emo_seq)
            else:
                emo_seq = np.zeros((total, 8), dtype=np.float32)
                emo_seq[:, 4] = 1.0
                cond_all = eng.cond_handler(feat, 0, emo=emo_seq)

            aud = cond_all[idx:idx + seq]
            if len(aud) < seq:
                aud = np.concatenate(
                    [aud, np.stack([aud[-1]] * (seq - len(aud)), 0)], 0)
            _t_gen = time.monotonic()
            self._res = eng.a2m(aud[None], self._res)
            self.gen_ms = (time.monotonic() - _t_gen) * 1000
            self._n_windows += 1
            self._window_end = (seq - overlap) if self._n_windows == 1 \
                else (self._res.shape[1] - valid)

            # ④ 下一个窗口条件不够，且当前窗再无可交付帧 → 本轮结束
            # （首窗提前时 window_end > total，等更多音频由 ① 补交付）
            if not self._finished and total < self._n_windows * valid + seq:
                if self._emitted >= min(self._window_end, total):
                    break

        # finished 后的余帧：最后一个窗口（起点 < total）的 cond 已 pad 到
        # seq，res 覆盖范围 ≥ total，直接交付 [emitted:total]，不再多开窗口
        # ——与 offline audio_to_motions 的收尾完全一致。
        if self._finished and self._res is not None:
            total = self._total_frames()
            if self._emitted < total:
                for x_d_info in eng.a2m.cvt_fmt(self._res[:, self._emitted:total]):
                    self._attach_ges(x_d_info, energy, total, tail_frames)
                    out.append((self._emitted, x_d_info))
                    self._emitted += 1
        return out

    def close(self) -> None:
        """回复结束：把本条回复消耗的情绪序列游标写回引擎（跨回复连续）。幂等。"""
        if self._closed:
            return
        self._closed = True
        eng = self._eng
        emo_base = eng.default_kwargs.get("emo")
        if isinstance(emo_base, np.ndarray) and emo_base.ndim == 2 \
                and emo_base.shape[1] == 8 and len(emo_base) > 0:
            eng._emo_cursor = (self._emo_pos + self._emitted) % len(emo_base)
