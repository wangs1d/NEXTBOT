"""Ditto 实时数字人服务。

与一期的区别：不再生成整段视频，而是 WebSocket 逐帧推流 + 浏览器实时播放，
实现「边说边动」的实时互动（类 Muse 体验）。

接口：
- GET  /            网页
- WS   /ws          对话（发文本，收音频地址 + 逐帧 JPEG）
- GET  /audio/*     TTS 音频
- GET  /api/health  健康检查（引擎状态）

启动：见 start_all.ps1（必须用 D:\\Ditto\\venv 的 Python）
"""

import asyncio
import base64
import json
import os
import random
import struct
import sys
import threading
import time
import traceback
import uuid
from pathlib import Path

import cv2
import numpy as np
from fastapi import FastAPI, File, HTTPException, UploadFile, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

SERVICE_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(SERVICE_DIR))
sys.path.insert(0, str(SERVICE_DIR / "engine"))

from tts import split_speech_chunks, synth_sentence  # noqa: E402
import tts  # noqa: E402
import websockets  # noqa: E402
from webrtc_out import MediaHub, WebRTCOut  # noqa: E402

STATIC_DIR = SERVICE_DIR / "static"
AUDIO_DIR = SERVICE_DIR / "data" / "tts"
TELEMETRY_PATH = SERVICE_DIR / "data" / "telemetry.jsonl"

MAX_UPLOAD_BYTES = 20 * 1024 * 1024   # 上传图片上限 20MB

# 排查用：设置 DITTO_DUMP_STACKS=1 时每 20 秒打印一次所有线程栈
if os.environ.get("DITTO_DUMP_STACKS"):
    import faulthandler

    faulthandler.dump_traceback_later(20, repeat=True)

def _env_int(name: str, default: int) -> int:
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return default
    try:
        return max(1, int(raw))
    except ValueError:
        return default


def _env_float(name: str, default: float) -> float:
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return default
    try:
        return float(raw)
    except ValueError:
        return default


MOTION_FPS = 25       # 运动时间轴
RENDER_FPS = 25       # 46 档内部特征 + 精确权重折叠，实测平均 37.6ms/P95 38.8ms
IDLE_FPS = 25         # 空闲最低目标；单帧低于 40ms 时按实际速度连续输出
# 25fps 约 2.3s：40/44/48 帧实测均有多句晚帧，58 是同步余量。
# 首句切短后客户端走「首句帧全齐即开播」的 covered 路径，这里的值主要影响
# 中长首句的开口时间；调低换更早开播（有音频停顿风险），用
# AVATAR_PREBUFFER_FRAMES 环境变量试验。
#
# 2026-11-30 实测（用户反馈"回复太慢"）：58 帧 = 2.3s 画面，客户端必须先攒够
# 这么多帧才开口，而本机单帧 108ms，等于「先干等 2.5s 才出声」。降到 26 帧
# （≈1.0s 画面）把开播等待砍掉一半以上；中途帧不足由客户端既有的音频背压
# （AV_LOW_BUFFER_MS=220）兜住，表现为短暂停顿，而不是开口就慢 2.5s。
PREBUFFER_FRAMES = _env_int("AVATAR_PREBUFFER_FRAMES", 26)
# 首句切短的上限字符数：Breeze 合成延迟与文本长度几乎无关（~2.2s 底价），
# 切短首句几乎不亏合成时间，却能让客户端更早凑齐首句帧、提前开播
FIRST_CHUNK_MAX_CHARS = 16
CHUNK_GAP_MS = 0        # 分句连续：不插入额外静音，避免人物定格等下一句
# 收势帧（说完→回空闲的过渡）。每帧都要实渲一次空闲渲染器，本机 108ms/帧：
# 13 帧 = 1.4s 的"说完之后还在渲"的尾巴，短句上比正文本身还长。8 帧（0.32s）
# 已够完成表情/头姿的连续衰减（end_speech 的 _idle_carry 是按时间衰减的）。
TAIL_FRAMES = _env_int("AVATAR_TAIL_FRAMES", 8)

# 流式 TTS（Breeze realtime WS）：音频随合成连续到达，运动逐窗产出、连续推帧。
# 结构性滞后：LMDM 窗口 80 帧（3.2s）凑齐才产第一批运动帧，起播余量靠
# speak_start 报大的 dur_ms 吸收（客户端凑齐该时长的运动帧即开播）。
# AVATAR_TTS_STREAM=0 回退旧的整句合成路径（对比/兜底）。
STREAM_TTS = os.environ.get("AVATAR_TTS_STREAM", "1").strip().lower() \
    not in ("0", "false", "no", "off")
STREAM_START_MARGIN_MS = 1200
STREAM_TURN_MAX_CHARS = 900   # 服务端 turn 上限 1000 字符，留余量

app = FastAPI(title="ditto-avatar")

ENGINE = None
# 无头像的引擎骨架（权重 + HuBERT，服务启动时后台构建）。
# 冷启动 48s 里约 20s 是「与头像无关」的模型加载，旧实现把它串在
# 「客户端上传头像」之后才做；骨架化后这段与客户端等待/上传并行。
SKELETON = None
SKELETON_TASK = None
GPU_LOCK = asyncio.Lock()        # 空闲渲染 / 头像校验 / 热切换 互斥
RELOADING = asyncio.Event()      # 置位期间：暂停空闲推帧、拒绝新语音
SPEECH_LOCK = asyncio.Lock()     # 同一时刻只允许一段语音占用引擎
TALKING_ANY = asyncio.Event()    # 任一连接在说话：空闲推帧让出 GPU
JOBS: dict[str, dict] = {}       # 头像重建任务进度
_reload_busy = False             # 是否有上传/重建正在进行
IDLE_TASK = None                 # 全局空闲推帧任务
IDLE_T0 = time.monotonic()       # 空闲微动时间基准（跨连接连续，头姿相位不跳变）

# WebRTC 视频出口：所有推帧管线把 JPEG 发布到这里，RTP 侧只取最新帧。
# 透明由客户端用 `/api/avatar/mask`（注册时算好并缓存）做 dstIn 抠像，
# 视频本身不做绿幕合成——避免 H.264 4:2:0 在轮廓上留绿边。
MEDIA_HUB = MediaHub()
WEBRTC_OUT = WebRTCOut(MEDIA_HUB)


class ClientConn:
    """单连接媒体出口（MediaSink 接缝）：所有 JSON / 帧下发都走这里。

    以后接 WebRTC 等新传输时，按同样的 send_json / send_frame 表面换实现即可，
    推帧循环（空闲池 / 说话管线）不感知传输。

    失败语义：超时 ≠ 死亡（写可能已完成，只是慢——广播方按返回值摘除慢
    连接即可，说话管线不能因一次超时就放弃整段语音）；只有硬错误
    （连接关闭/重置）才标记 alive=False。
    """

    def __init__(self, ws: WebSocket):
        self.ws = ws
        self.lock = asyncio.Lock()
        self.alive = True
        # WebRTC 客户端仍用 /ws 收 JSON 控制消息，但视频走 RTP：
        # 置 False 后不再参与逐帧 JPEG 广播（否则带宽一个字都没省）。
        self.frames_enabled = True

    async def _send(self, send_coro, timeout: float) -> bool:
        async def _do():
            async with self.lock:
                await send_coro()

        try:
            await asyncio.wait_for(_do(), timeout)
            return True
        except asyncio.TimeoutError:
            return False
        except Exception:  # noqa: BLE001
            self.alive = False
            return False

    async def send_json(self, data: dict, timeout: float = 2.0) -> bool:
        return await self._send(
            lambda: self.ws.send_json(data), timeout)

    async def send_frame(self, header: bytes, jpeg: bytes,
                         timeout: float = 3.0) -> bool:
        return await self._send(
            lambda: self.ws.send_bytes(header + jpeg), timeout)


CLIENTS: dict[WebSocket, ClientConn] = {}  # 在线连接（空闲帧广播 / 头像切换广播）


def _frame_header(utterance_id: int, idx: int, ts_ms: int) -> bytes:
    """二进制帧头 v2：<u32 utterance_id><u32 idx><u32 ts>，共 12 字节。

    utterance_id=0 是空闲帧；ts==0xFFFF 保留为空闲帧标记（与 v1 语义一致）。
    v1 的 6 字节 <u32 idx><u16 ts> 时间戳 65.5s 回绕且无会话号，barge-in
    后客户端无法识别旧语句晚到帧——升级为 32 位时间戳 + 会话号。
    """
    return struct.pack("<III",
                       utterance_id & 0xFFFFFFFF,
                       idx & 0x7FFFFFFF,
                       ts_ms & 0xFFFFFFFF)


IDLE_TS = 0xFFFF          # 空闲帧标记（帧头 ts 字段，v1/v2 语义相同）

# 自适应说话抽帧：本机（4060 Laptop）单帧推理 ~100ms（热节流 ~173ms），
# 撑不起 25fps 播放——帧产出跟不上时客户端长时间静止等帧（比口型低帧率
# 难看得多）。按实测渲染耗时选 stride：音频由客户端背压机制跟着放慢，
# 宁可口型 6~12fps 也要让说话节奏接近实时。
_RENDER_COST_MS = {"v": 90.0}

# LMDM 采样步数。官方开源代码默认 50（audio2motion.py / stream_pipeline_*.py
# 三处），但 **Ditto 论文的实时档就是 10 步**："DiT 采用 10 步而非 50 步去噪
# 且不损失质量"，RTF 0.635 / 首帧 <400ms 的实测均在 10 步（A100+TensorRT）。
# 本机实测一窗耗时：50 步 4.48s / 20 步 1.83s / 16 步 1.47s / 12 步 1.11s /
# 10 步 ≈0.95s。默认取论文实时档 10 步。
# AVATAR_LMDM_STEPS 可覆盖：画质优先试 16/20，离线全量 50。
LMDM_STEPS = _env_int("AVATAR_LMDM_STEPS", 10)
# 每输出一帧运动平摊到的 LMDM 成本（一窗 ~70 定稿帧，实测每步 ~90ms →
# 1.3ms/帧/步）。抽帧 stride 必须把它算进预算，否则只盯渲染耗时会低估
# 总 GPU 占用率，长句仍会周期性断帧。
_MOTION_COST_PER_FRAME_MS = LMDM_STEPS * 1.3


def _note_cost(ms: float):
    _RENDER_COST_MS["v"] = _RENDER_COST_MS["v"] * 0.8 + ms * 0.2


def _speak_every() -> int:
    """按实测单帧渲染耗时选抽帧 stride（说话态）。

    硬约束：every × 帧时长 ≥ 单帧成本，否则帧产出速度永久低于时间戳推进
    速度，客户端只能靠音频背压停下来等帧 —— 表现就是「越说越慢、句尾拖长」。

    旧公式 round(cost / 45) 在 cost=108ms 时给 2（80ms/帧时间戳），实际每帧
    108ms 才产出一张，每帧净落后 28ms；一句 3s 的话累计落后 1s 以上，整段
    播放被拖成 4~6 倍实时。现按 ceil(cost / 帧时长) 取整，宁可口型帧率低
    一点，也要让说话节奏跟上真实时间。
    AVATAR_SPEAK_EVERY_FORCE 可强制指定档位（1~6）做 A/B 对比。
    """
    forced = _env_int("AVATAR_SPEAK_EVERY_FORCE", 0)
    if forced:
        return max(1, min(6, forced))
    frame_ms = 1000.0 / max(RENDER_FPS, 1)
    budget_ms = _RENDER_COST_MS["v"] + _MOTION_COST_PER_FRAME_MS
    # 系数 1.15（而非 1.06）：流式路径还有每窗整段 HuBERT 特征重算
    # （~0.5s/窗）与收势帧的额外 GPU 开销，按 1.06 算出的 stride 实测仍有
    # 净亏空（每 2.8s 窗口暂停一次）。取整后宁可口型 6.25fps 也要无暂停。
    every = int(budget_ms * 1.15 / frame_ms) + 1
    return max(1, min(6, every))


class AvatarFSM:
    """对话状态机（服务端权威）：idle / listening / thinking / speaking。

    客户端只镜像渲染，不做本地推断；每次转移广播带序号的 state_changed，
    重连后客户端按服务端下一条事件纠偏。转移本身不改变画面内容——画面
    仍由帧流驱动，FSM 只负责「现在该渲染哪条管线」与引擎微动模式切换
    （listening/thinking 的表情层由引擎内部平滑混合，见 ditto_engine）。
    """

    STATES = ("idle", "listening", "thinking", "speaking")

    def __init__(self):
        self.state = "idle"
        self.seq = 0
        self.utterance = 0        # 当前说话会话号；barge-in 时递增使旧任务失去状态主权

    async def transition(self, new_state: str, reason: str = "") -> bool:
        if new_state == self.state or new_state not in self.STATES:
            return False
        prev = self.state
        self.state = new_state
        self.seq += 1
        _apply_engine_flags(new_state)
        ev = {"type": "state_changed", "seq": self.seq, "state": new_state,
              "prev": prev, "reason": reason, "utterance_id": self.utterance}
        _telemetry({"src": "server", "kind": "state_changed",
                    "state": new_state, "prev": prev, "reason": reason,
                    "seq": self.seq, "utterance": self.utterance})
        await _broadcast(ev)
        return True

    def owned(self, utt: int) -> bool:
        """该会话号是否仍是当前会话（barge-in 递增后旧任务失去状态主权）。"""
        return self.utterance == utt

    async def transition_owned(self, utt: int, new_state: str, reason: str) -> bool:
        if not self.owned(utt):
            return False
        return await self.transition(new_state, reason)

    def next_utterance(self) -> int:
        self.utterance = (self.utterance + 1) & 0xFFFFFFFF
        return self.utterance


FSM = AvatarFSM()

# 协作式打断事件：barge-in 置位，说话管线在块边界自查并优雅退出。
# 不用 task.cancel()——它会在任意 await 点撕开管线，GPU 锁、引擎流状态、
# TALKING_ANY 的清理顺序全变得不可控；协作停止只慢一个块（≤1s），
# 而客户端靠 flush + utterance_id 丢帧，视觉上是瞬时停住的。
SPEAK_CANCEL = asyncio.Event()
RUNNING_SPEECH: asyncio.Task | None = None   # 当前独占引擎的说话任务（barge-in 目标）
SPEAK_TASKS: dict[WebSocket, asyncio.Task] = {}   # 各连接在途说话任务

# ── 流式接续（say_append / say_done）──
# App 在 LLM 流式输出期间逐句喂给数字人：say(首句, stream:true) 开会话后，
# 后续句子用 say_append 排队接续（不打断、不换会话号），say_done 收尾。
# 音频/帧协议完全复用既有 speak_chunk（offset 背靠背），客户端零改动。
# APPEND_IDLE_TIMEOUT_S 内没有新句子自动收尾，App 崩溃/忘发 say_done 不卡死。
SPEECH_APPEND_Q: asyncio.Queue = asyncio.Queue()
APPEND_IDLE_TIMEOUT_S = _env_float("AVATAR_APPEND_TIMEOUT_S", 4.0)


def _drain_append_queue() -> None:
    """清空接续队列：barge-in / 会话收尾时调用，旧句子不作废成幽灵音频。"""
    while True:
        try:
            SPEECH_APPEND_Q.get_nowait()
        except asyncio.QueueEmpty:
            return


def _apply_engine_flags(state: str):
    """FSM 状态 → 引擎微动模式。listening 优先级最高（用户说话压过一切）。

    speaking 不动 listening 标志：收势尾帧走 render_idle，若用户说完话
    仍处于倾听，尾帧直接是倾听微动，说完无缝衔接。
    """
    if ENGINE is None:
        return
    try:
        if state == "listening":
            ENGINE.set_listening(True)
            ENGINE.set_thinking(False)
        elif state == "thinking":
            ENGINE.set_thinking(True)
        elif state == "idle":
            ENGINE.set_listening(False)
            ENGINE.set_thinking(False)
        elif state == "speaking":
            ENGINE.set_thinking(False)   # 收势/尾帧不再带思考姿态
    except Exception:  # noqa: BLE001
        traceback.print_exc()
    # 回到空闲 = 一次「刚发生完事情」：唤醒度拉满，接下来几十秒是有神的，
    # 再慢慢走神（引擎侧 awake 衰减，见 IDLE_AWAKE_*）。
    if state == "idle":
        _poke_idle("fsm_idle")


# 埋点文件上限可用环境变量覆盖（12-Factor：部署相关边界值走环境配置）
TELEMETRY_MAX_BYTES = int(os.getenv("TELEMETRY_MAX_BYTES", str(8 * 1024 * 1024)))


def _telemetry(event: dict):
    """统一埋点：追加一行 JSON 到 data/telemetry.jsonl，并打印便于实时观察。

    超过上限（默认 8MB，TELEMETRY_MAX_BYTES 可调）轮转为 .1（只保留一代）：
    埋点文件原本无限增长，小盘机器会被吃满。
    """
    rec = {"ts": round(time.time(), 3), **event}
    try:
        TELEMETRY_PATH.parent.mkdir(parents=True, exist_ok=True)
        try:
            if TELEMETRY_PATH.stat().st_size > TELEMETRY_MAX_BYTES:
                rotated = TELEMETRY_PATH.with_suffix(".jsonl.1")
                os.replace(TELEMETRY_PATH, rotated)
        except FileNotFoundError:
            pass  # 首次写入前不存在，正常
        with open(TELEMETRY_PATH, "a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
    except Exception as exc:  # noqa: BLE001
        print(f"[telemetry] 写入失败: {exc}", flush=True)
    print(f"[telemetry] {json.dumps(rec, ensure_ascii=False)}", flush=True)


def _pcm_payload(res: dict) -> dict:
    """把一句音频打包成前端可直接喂 WebAudio 的 PCM 负载。

    用裸 PCM 而不是 mp3 文件：浏览器拿到就能建 AudioBuffer 并按绝对时间调度，
    时长与采样数严格一致，多句拼接不会因为各句 mp3 编码延迟而逐句漂移。
    """
    return {
        "format": "pcm",
        "sampleRate": res["sample_rate"],
        "data": base64.b64encode(res["pcm"]).decode("ascii"),
    }


def _split_first_chunk(chunks: list[str], max_chars: int) -> list[str]:
    """把首个分块再切成 ≤max_chars 的小块，让首句尽快凑齐开播。

    客户端在「首句帧全齐」时提前开播（covered 路径，不等 prebuffer），
    首句越短开口越早；Breeze 的合成延迟与文本长度几乎无关（~2.2s 底价），
    切短首句几乎不额外亏合成时间。
    """
    if not chunks or len(chunks[0]) <= max_chars:
        return chunks
    head = chunks[0]
    cut = max(
        head.rfind("，", 0, max_chars),
        head.rfind(",", 0, max_chars),
        head.rfind("、", 0, max_chars),
    )
    if cut < 3:
        cut = max_chars - 1
    first = head[:cut + 1].strip()
    rest = head[cut + 1:].strip()
    if not first:
        return chunks
    return [first] + ([rest] if rest else []) + chunks[1:]


def _decode_image(data: bytes):
    """bytes → RGB ndarray；解析失败返回 None。"""
    arr = np.frombuffer(data, dtype=np.uint8)
    img = cv2.imdecode(arr, cv2.IMREAD_COLOR)   # BGR
    if img is None:
        return None
    return cv2.cvtColor(img, cv2.COLOR_BGR2RGB)


def _face_checks(rgb: np.ndarray):
    """上传前的人脸校验：必须恰好一张清晰正脸。

    复用引擎里已加载的 RetinaFace 检测器（GPU），返回 (ok, message, meta)。
    """
    H, W = rgb.shape[:2]
    if min(H, W) < 320:
        return False, f"图片分辨率太低（{W}x{H}），请上传至少 320px 的照片", {"width": W, "height": H}

    det, kpss = ENGINE.registrar.source2info.insightface_det(rgb)
    meta = {"faces": int(len(det)), "width": W, "height": H}
    if len(det) == 0:
        return False, "没有检测到人脸，请上传清晰的正面照", meta
    if len(det) > 1:
        return False, f"检测到 {len(det)} 张人脸，请上传只有一个人的照片", meta

    x1, y1, x2, y2, score = det[0][:5]
    fw, fh = float(x2 - x1), float(y2 - y1)
    face_ratio = min(fw / W, fh / H)
    meta.update({"score": round(float(score), 3), "face_ratio": round(face_ratio, 3)})

    if score < 0.6:
        return False, "人脸不够清晰（置信度偏低），请换一张更清晰的照片", meta
    if face_ratio < 0.15:
        return False, "人脸太小，请上传半身照或头像照（脸部约占画面高度的 1/5 以上）", meta

    # 正脸判断：鼻子到左右眼的水平距离应大致对称；偏离过多说明是侧脸
    if kpss is not None and len(kpss) == 1:
        le, re, nose = kpss[0][0], kpss[0][1], kpss[0][2]
        dl = float(nose[0] - le[0])
        dr = float(re[0] - nose[0])
        if dl <= 0 or dr <= 0:
            meta["yaw_ratio"] = 0.0
            return False, "检测到侧脸，请上传正对镜头的照片", meta
        yaw_ratio = min(dl, dr) / max(dl, dr)
        meta["yaw_ratio"] = round(yaw_ratio, 3)
        if yaw_ratio < 0.45:
            return False, "检测到侧脸，请上传正对镜头的照片", meta

    # 清晰度：脸部区域的拉普拉斯方差
    fx1, fy1 = max(0, int(x1)), max(0, int(y1))
    fx2, fy2 = min(W, int(x2)), min(H, int(y2))
    if fx2 - fx1 > 8 and fy2 - fy1 > 8:
        face = cv2.cvtColor(rgb[fy1:fy2, fx1:fx2], cv2.COLOR_RGB2GRAY)
        blur = float(cv2.Laplacian(face, cv2.CV_64F).var())
        meta["blur"] = round(blur, 1)
        if blur < 30:
            return False, "照片太模糊，请上传更清晰的正脸照", meta

    return True, "校验通过", meta


def _new_engine(avatar: str | None):
    """引擎构造参数集中在这（_startup 与冷启动上传共用，避免参数漂移）。"""
    from ditto_engine import DittoEngine

    eng = DittoEngine(
        # max_dim 只影响 warp 特征的内容（warp/decoder 的计算分辨率固定
        # 64×64），实测 768/1280/1920 帧耗时完全一致；1920 相比 768 嘴部
        # 清晰度 +66%（Laplacian 65→108，牙缝/唇缘可见），默认拉满。
        # 注册耗时一次性 +1s，带宽 23KB→32KB/帧（25fps ≈ 0.8MB/s）。
        avatar, max_dim=_env_int("AVATAR_MAX_DIM", 1920),
        steps=LMDM_STEPS,
        # pose_alpha：头姿幅度全局系数（LMDM 输出与空闲程序化头姿同乘）。
        # 0.6 时代头部几乎不动；1.0 = 官方自然幅度。Ditto 渲染目标是 2D
        # 单图驱动，大幅度头动会暴露 2D 伪影（侧脸时五官形变、嘴跟着"歪"），
        # 用户实测反馈「说话/静态时动作幅度不能太大」→ 默认收敛到 0.75。
        pose_alpha=_env_float("AVATAR_POSE_ALPHA", 0.75),
        # CUDA Graph 在本机（torch 2.4.1+cu124 / WDDM）捕获会失败并污染 CUDA
        # 上下文（"Offset increment outside graph capture..."），随后的逐帧
        # 回退也兜不住 → 切换头像直接失败。设 NEXTBOT_DH_DISABLE_CUDA_GRAPH=1
        # 走官方逐帧路径（略慢但稳定）；不设或置 0 保持 graph 优化。
        use_graph=os.environ.get("NEXTBOT_DH_DISABLE_CUDA_GRAPH", "").strip().lower()
        not in {"1", "true", "yes", "on"},
        # gesture_gain：说话手势层总增益（头随说话幅度运动，见 ditto_engine
        # 的 GESTURE_* 常量）。0 关闭手势层。2D 单图驱动下大手势放大同样会
        # 拉出 2D 伪影，默认收敛到 0.6（原 1.0；AVATAR_GESTURE_GAIN 可调回）。
        gesture_gain=_env_float("AVATAR_GESTURE_GAIN", 0.6),
        # q82 会把牙缝/唇缘压糊（嘴部特写可见块状），q88 基本无损且编码
        # 耗时相同（JPEG 在独立线程池流水，不占渲染预算）。
        dec_size=64, jpeg_quality=_env_int("AVATAR_JPEG_QUALITY", 88),
    )
    return eng


@app.on_event("startup")
async def _startup():
    global ENGINE, IDLE_TASK, SKELETON_TASK
    # 头像完全内存化（用户要求：磁盘不保存任何头像图片）：服务空载启动，
    # 客户端上传头像后按需建引擎（_reload_avatar_job 的冷启动路径）。
    ENGINE = None
    print("[server] 空载启动，等待上传头像", flush=True)
    AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    IDLE_TASK = asyncio.create_task(_idle_loop())
    print("[server] 空闲渲染来源 = 程序化微动(池/实渲)", flush=True)
    # 与头像无关的冷启动开销（权重加载 + HuBERT 会话）立刻在后台开工：
    # uvicorn 此时已经能回 health，客户端发现服务与骨架构建并行。
    SKELETON_TASK = asyncio.create_task(_warm_skeleton())


def _build_skeleton():
    """构建无头像引擎骨架（GPU_LOCK 内调用，跑在执行器线程）。"""
    t_imp = time.time()
    import ditto_engine  # noqa: F401  首次导入 torch + CUDA 上下文（冷启动大头之一）
    print(f"[server] 引擎模块导入 {time.time() - t_imp:.1f}s", flush=True)
    # 这里只建「渲染链」：registrar 与 HuBERT 都是懒加载，骨架不再为它们付钱。
    return _new_engine(None)


async def _warm_skeleton():
    """后台预热骨架：把 ~20s 的固定开销从「上传后的关键路径」挪到启动期。"""
    global SKELETON
    t0 = time.time()
    loop = asyncio.get_running_loop()
    try:
        async with GPU_LOCK:
            SKELETON = await loop.run_in_executor(None, _build_skeleton)
        _telemetry({"src": "server", "kind": "skeleton_ready", "ok": True,
                    "elapsed_s": round(time.time() - t0, 1)})
    except Exception:  # noqa: BLE001
        # 骨架失败不影响服务：上传时会退回就地构建（与旧路径等价）
        traceback.print_exc()
        _telemetry({"src": "server", "kind": "skeleton_ready", "ok": False,
                    "elapsed_s": round(time.time() - t0, 1)})


async def _deferred_warmup(eng):
    """ready 之后的预热：不挡首帧，失败只记日志。

    HuBERT（1.4GB ONNX）走 ORT 自己的 context，不持 GPU_LOCK，在后台把
    「首次说话还要多等几秒」这笔钱先付掉；渲染链预热仍持锁。
    """
    loop = asyncio.get_running_loop()
    try:
        await loop.run_in_executor(None, eng.prewarm_asr)
    except Exception:  # noqa: BLE001
        traceback.print_exc()
    try:
        async with GPU_LOCK:
            await loop.run_in_executor(None, eng.warmup)
    except Exception:  # noqa: BLE001
        traceback.print_exc()


async def _broadcast(data: dict):
    """并发广播（JSON 控制消息）：坏连接只拖自己的超时，不串行阻塞他人。"""
    targets = [(ws, conn) for ws, conn in list(CLIENTS.items()) if conn is not None]
    if not targets:
        return
    results = await asyncio.gather(*(conn.send_json(data) for _, conn in targets))
    for (ws, _conn), ok in zip(targets, results):
        if not ok:
            CLIENTS.pop(ws, None)


UPLOAD_PENDING: dict[str, bytes] = {}   # job_id → 原图字节（仅存活到本次加载完成）


def _materialize_avatar_temp(data: bytes) -> str:
    """头像字节 → 临时文件（注册器按路径读图）。磁盘只有这一个瞬时文件，
    加载完成后由调用方立即删除，不落任何持久头像。"""
    import tempfile
    tf = tempfile.NamedTemporaryFile(suffix=".png", delete=False)
    try:
        tf.write(data)
        return tf.name
    finally:
        tf.close()


async def _reload_avatar_job(job_id: str):
    """后台热切换头像：独占 GPU → 重建 → 广播。冷启动（引擎未建）时直接建引擎。

    头像完全内存化：原图字节取自 UPLOAD_PENDING，临时文件加载完即删；
    磁盘不保存任何头像图片（用户要求），服务重启后空载、等重新上传。
    """
    global _reload_busy, ENGINE, SKELETON, HANDOFF_JPEG
    job = JOBS[job_id]
    loop = asyncio.get_running_loop()
    cold = ENGINE is None
    prev_bytes = (None if cold
                  else getattr(ENGINE, "avatar_source_bytes", None))
    tmp_path = None
    try:
        raw = UPLOAD_PENDING.pop(job_id, None)
        if not raw:
            raise RuntimeError("上传数据丢失")
        tmp_path = _materialize_avatar_temp(raw)
        if cold:
            job.update(state="rebuilding", progress=40,
                       message="初始化引擎（首次加载头像）…")
            # 空载无语音、无空闲帧渲染，只需 GPU_LOCK（锁序与热路径一致）
            t_build = time.time()
            async with GPU_LOCK:
                # 骨架（权重 + HuBERT）服务启动时已在后台建好：这里只剩
                # 头像注册。骨架还没落地时，等 GPU_LOCK 会自然等到它完成，
                # 不会重复加载一遍模型权重。
                eng = SKELETON
                if eng is None:
                    eng = await loop.run_in_executor(None, _build_skeleton)
                SKELETON = None
                await loop.run_in_executor(None, eng.load_avatar, tmp_path)
                # 只有头像注册成功后才对外发布：其他协程（health / WS ready /
                # 空闲推帧）都以 ENGINE 非空为「可用」判据，提前赋值会让它们
                # 读到没有 avatar_size 的半成品。
                ENGINE = eng
            info = {"elapsed_s": round(time.time() - t_build, 1),
                    "size": ENGINE.avatar_size}
        else:
            job.update(state="waiting", progress=20, message="等待当前语音结束…")
            async with SPEECH_LOCK:          # 等正在进行的语音播完
                async with GPU_LOCK:         # 等空闲帧渲染完
                    job.update(state="rebuilding", progress=40,
                               message="重建引擎（注册人脸 + CUDA Graph）…")
                    info = await loop.run_in_executor(
                        None, ENGINE.load_avatar, tmp_path)

        ENGINE.avatar_source_bytes = raw
        job.update(state="ready", progress=100, message="切换完成", info=info)
        _telemetry({"src": "server", "kind": "avatar_reload", "ok": True,
                    "elapsed_s": info["elapsed_s"], "size": info["size"]})
        await _broadcast({
            "type": "avatar_changed",
            "width": ENGINE.avatar_size[0],
            "height": ENGINE.avatar_size[1],
            "mask_rev": ENGINE.mask_rev,
        })
        _reset_idle_pool()
        # 旧头像的交接帧绝不许淡入新人的画面（换头像重影的来源之一）：
        # HANDOFF_JPEG 若还留着旧人最后一帧，新池烘焙完成后第一次建
        # _PoolPlayer 会拿它做 0.45s 交叉淡化 → 两个人像叠影。这里随池
        # 一起作废，重连后的第一帧就是干净的新人画面。
        HANDOFF_JPEG = None
        if cold:
            # warmup 不再挡 ready：头像与首帧先出去，预热在后台补。
            # 旧实现里这一等 ~20s 全落在用户看空屏的关键路径上。
            asyncio.create_task(_deferred_warmup(ENGINE))
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        # 回滚到旧头像，保证服务仍可用
        prev_tmp = None
        try:
            if prev_bytes:
                prev_tmp = _materialize_avatar_temp(prev_bytes)
                await loop.run_in_executor(None, ENGINE.load_avatar, prev_tmp)
        except Exception:  # noqa: BLE001
            traceback.print_exc()
        finally:
            if prev_tmp:
                try:
                    os.remove(prev_tmp)
                except OSError:
                    pass
        job.update(state="error", progress=100, message=f"切换失败：{exc}", ok=False)
        _telemetry({"src": "server", "kind": "avatar_reload", "ok": False,
                    "message": str(exc)})
    finally:
        if tmp_path:
            try:
                os.remove(tmp_path)
            except OSError:
                pass
        RELOADING.clear()
        _reload_busy = False


def _load_audio_16k(wav_path: str) -> np.ndarray:
    import soundfile as sf

    audio, sr = sf.read(wav_path, dtype="float32")
    if audio.ndim > 1:
        audio = audio.mean(axis=1)
    if sr != 16000:
        import librosa

        audio = librosa.resample(audio, orig_sr=sr, target_sr=16000)
    return audio


def _render_worker(ev_loop, queue, wav_path: str, motion_fps: int, render_fps: int,
                   ts_base_ms: int = 0, idx_base: int = 0, motion_base: int = 0,
                   first: bool = True, last: bool = True,
                   precomputed_motions=None, motion_ready: threading.Event | None = None,
                   every: int = 1):
    """在独立线程里跑引擎：音频 → 运动 → 渲染 → JPEG → 事件循环队列。

    抽帧按「输出帧号」驱动，保证每帧时间戳严格等于 i/render_fps，
    否则会累积系统性偏移，导致口型整体跑偏。

    分句流式：ts_base_ms / idx_base / motion_base 是本句在整段回复时间轴上的起点，
    帧时间戳与帧序号都用全局值，前端才能用一个统一时钟连续取帧。
    first=False 时按上一句显示末帧反算首帧锚点，last=False 时不收势。
    """
    import queue as queue_mod

    t_start = time.monotonic()
    audio = _load_audio_16k(wav_path)
    t_load = time.monotonic() - t_start
    dur = len(audio) / 16000
    n_out = max(1, int(round(dur * render_fps)))
    # 说话手势层能量（classic 路径此前完全没有手势/姿态收敛，裸 LMDM 俯仰
    # ±7° 直出——「说话时头只会往下低」的主因之一）。句尾收零已烧进数组。
    energy = None
    if getattr(ENGINE, "gesture_gain", 0.0) > 0.0:
        try:
            energy = ENGINE.speech_energy(audio, int(round(dur * MOTION_FPS)))
        except Exception:  # noqa: BLE001
            energy = None

    # 输出帧 i → 对应的 25fps 运动帧序号（取整到最近的运动帧）
    plan: dict[int, int] = {}
    for i in range(n_out):
        midx = int(round(i * motion_fps / render_fps))
        plan.setdefault(midx, i)

    first_frame_at = None
    t_first_motion = None
    t_infer = 0.0      # 引擎单帧推理（stitch + warp/decoder）
    t_enc = 0.0        # JPEG 编码
    n_rendered = 0

    failed = True
    motion_stop = threading.Event()
    try:
        # 首句复位；后续分句首帧按上一句实际显示帧反算锚点，避免句界跳变。
        if first:
            # 在渲染线程里复位，避免和全局空闲推帧（另一个线程）同时改 stitch 状态
            ENGINE.reset_stream()
            ENGINE.begin_speech_graft()   # 起始姿态接力：从空闲当前头姿平滑进入
        else:
            ENGINE.continue_speech()
        # 运动生成与 stitch/warp/decoder 用有界队列重叠，避免运动算完才开始渲染。
        motion_q = queue_mod.Queue()
        motion_errors = []
        t_motion = time.monotonic()

        def produce_motions():
            try:
                gen = precomputed_motions
                if gen is None:
                    gen = ENGINE.audio_to_motions(audio, fps=motion_fps)
                for item in gen:
                    while not motion_stop.is_set():
                        try:
                            motion_q.put(item, timeout=0.2)
                            break
                        except queue_mod.Full:
                            continue
            except Exception as exc:  # noqa: BLE001
                motion_errors.append(exc)
            finally:
                while not motion_stop.is_set():
                    try:
                        motion_q.put(None, timeout=0.2)
                        break
                    except queue_mod.Full:
                        continue
                if motion_ready is not None:
                    motion_ready.set()

        producer = threading.Thread(target=produce_motions, daemon=True)
        producer.start()

        from concurrent.futures import ThreadPoolExecutor

        with ThreadPoolExecutor(max_workers=1) as jpeg_pool:
            pending_jpeg = None

            def encode_frame(frame):
                nonlocal t_enc
                t_enc_start = time.monotonic()
                jpeg = ENGINE.encode_jpeg(frame)
                t_enc += time.monotonic() - t_enc_start
                return jpeg

            def emit_frame(frame, out_i):
                nonlocal pending_jpeg
                if pending_jpeg is not None:
                    previous, previous_i = pending_jpeg
                    jpeg = previous.result()
                    ts_ms = ts_base_ms + int(round(previous_i * 1000 / render_fps))
                    asyncio.run_coroutine_threadsafe(
                        queue.put(("frame", idx_base + previous_i, ts_ms, jpeg)), ev_loop
                    )
                pending_jpeg = (jpeg_pool.submit(encode_frame, frame), out_i)

            def flush_jpeg():
                nonlocal pending_jpeg
                if pending_jpeg is not None:
                    future, out_i = pending_jpeg
                    jpeg = future.result()
                    ts_ms = ts_base_ms + int(round(out_i * 1000 / render_fps))
                    asyncio.run_coroutine_threadsafe(
                        queue.put(("frame", idx_base + out_i, ts_ms, jpeg)), ev_loop
                    )
                    pending_jpeg = None

            while True:
                item = motion_q.get()
                if item is None:
                    break
                idx, x_d_info = item
                if t_first_motion is None:
                    t_first_motion = time.monotonic() - t_motion
                out_i = plan.get(idx)
                if out_i is None:
                    continue
                if every > 1 and out_i % every \
                        and not ENGINE.blink_active(motion_base + idx):
                    continue   # 自适应抽帧：跳帧不渲染；眨眼相位帧强制渲染 换播放节奏
                if energy is not None and idx < len(energy):
                    x_d_info["_ges"] = (float(energy[idx]), idx / MOTION_FPS)

                t_r = time.monotonic()
                # 头部/表情全部走 LMDM + 官方 ctrl 通路，不叠加额外的句首/句尾表情淡变
                frame = ENGINE.render_frame(x_d_info, motion_idx=motion_base + idx)
                t_infer += time.monotonic() - t_r
                _note_cost((time.monotonic() - t_r) * 1000)
                n_rendered += 1

                if first_frame_at is None:
                    first_frame_at = time.monotonic() - t_start
                emit_frame(frame, out_i)

            flush_jpeg()

        producer.join(timeout=2.0)
        if motion_errors:
            raise motion_errors[0]

        # ── 收势过渡帧（只在最后一句之后补）──
        # 音频一结束，最后一帧语音画面不能就地冻住等空闲帧，那会明显"卡一下再切走"。
        # 这里用空闲渲染器再补 TAIL_FRAMES 帧，且时间基与全局空闲推帧完全相同
        # （time.monotonic() - IDLE_T0）：表情、头姿、微表情都从说话末尾连续衰减，
        # 客户端按真实时间把这半秒播完再交给空闲，中间没有空档。
        if last:
            ENGINE.end_speech()
            # 通知前端进入收势段；画面继续直接逐帧显示，不做像素叠加。
            asyncio.run_coroutine_threadsafe(queue.put(("marker", "tail")), ev_loop)
            for k in range(TAIL_FRAMES):
                tt = time.monotonic() - IDLE_T0
                frame = ENGINE.render_idle(tt)
                jpeg = ENGINE.encode_jpeg(frame)
                ts_ms = ts_base_ms + int(round((n_out + k) * 1000 / render_fps))
                asyncio.run_coroutine_threadsafe(
                    queue.put(("frame", idx_base + n_out + k, ts_ms, jpeg)), ev_loop
                )

        total = time.monotonic() - t_start
        failed = False
        render_avg = (t_infer + t_enc) / max(n_rendered, 1) * 1000
        print(
            f"[render] 读音频 {t_load:.2f}s | 运动算完 {t_first_motion:.2f}s | 首帧 {first_frame_at:.2f}s "
            f"| {n_rendered} 帧 共 {total:.2f}s | 渲染均 {render_avg:.1f}ms "
            f"(推理 {t_infer / max(n_rendered, 1) * 1000:.1f}"
            f" | 编码 {t_enc / max(n_rendered, 1) * 1000:.1f}) "
            f"| 实时比 {total / max(dur, 0.01):.2f}x",
            flush=True,
        )
        _telemetry({
            "src": "server", "kind": "render_summary",
            "audio_s": round(dur, 3),
            "frames": n_rendered,
            "ts_base_ms": ts_base_ms,
            "first_motion_ms": round(t_first_motion * 1000) if t_first_motion is not None else None,
            "first_frame_ms": round(first_frame_at * 1000) if first_frame_at is not None else None,
            "render_avg_ms": round(render_avg, 1),
            "realtime_ratio": round(total / max(dur, 0.01), 2),
            "motion_fps": motion_fps, "render_fps": render_fps,
            "every": every,
        })
    except Exception as exc:  # noqa: BLE001
        import traceback

        traceback.print_exc()
        asyncio.run_coroutine_threadsafe(queue.put(("error", str(exc))), ev_loop)
    finally:
        motion_stop.set()
        # 只有最后一句（或中途出错）才解除锚点；中间句由 continue_speech 接续。
        if last or failed:
            ENGINE.end_speech()
        asyncio.run_coroutine_threadsafe(queue.put(("end",)), ev_loop)


def _stream_motion_step(stream, pcm24: bytes | None, first: bool = False):
    """executor 内执行：追加音频 → 增量运动，返回 [(idx, x_d_info)]。"""
    if first:
        ENGINE.reset_stream()
        ENGINE.begin_speech_graft()   # 起始姿态接力：从空闲当前头姿平滑进入
    if pcm24:
        s24 = np.frombuffer(pcm24, dtype=np.int16)
        stream.append(tts._resample_int16(s24, 24000, 16000))
    return stream.pop_frames()


def _stream_render_one(x_d_info, idx: int):
    """executor 内执行：单帧渲染 + JPEG 编码。逐帧下发用，不攒批。"""
    t0 = time.monotonic()
    frame = ENGINE.render_frame(x_d_info, motion_idx=idx)
    _note_cost((time.monotonic() - t0) * 1000)
    return idx, ENGINE.encode_jpeg(frame)


def _stream_idle_one(n_out: int):
    """executor 内执行：收势帧一帧（空闲渲染器、全局时间基）。"""
    tt = time.monotonic() - IDLE_T0
    frame = ENGINE.render_idle(tt)
    return n_out, ENGINE.encode_jpeg(frame)


async def _collect_append_batch() -> tuple[list[str], bool]:
    """流式会话 turn 边界收集 say_append 续句：返回 (句子列表, 是否 say_done)。

    第一条用 APPEND_IDLE_TIMEOUT_S 等（App 按 LLM 出句节奏喂，句间有间隔）；
    拿到第一条后续句非阻塞取空成一批，一个 turn 说完一批。哨兵 None
    （say_done）→ finished=True，批内已收集的句子仍要说完再结束。
    """
    batch: list[str] = []
    try:
        item = await asyncio.wait_for(SPEECH_APPEND_Q.get(),
                                      timeout=APPEND_IDLE_TIMEOUT_S)
    except asyncio.TimeoutError:
        return batch, False
    finished = False
    while item is not None:
        batch.extend(split_speech_chunks(item))
        try:
            item = SPEECH_APPEND_Q.get_nowait()
        except asyncio.QueueEmpty:
            return batch, False
    finished = True
    return batch, finished


async def _speak_streaming(conn: "ClientConn", text: str, utt: int,
                           started_at: float, streaming: bool = False):
    """流式链路：Breeze realtime WS 连续出声 → 增量运动 → 连续推帧。

    音频突发（~0.5-1s 一片）随到随下发（客户端按绝对时间轴排队）；
    运动按 LMDM 窗口增量产出并逐帧渲染推送。长回复自动按 900 字符
    分 turn（服务端单 turn 上限 1000 字符），运动状态跨 turn 续算。
    持久连接被服务端断开（空闲超时）时自动重连并整轮重试一次。

    streaming=True：App 流式会话（say 首句 + say_append 续句）。turn.done
    时在 APPEND_IDLE_TIMEOUT_S 窗口内等下一批续句，拿到就新开 turn 接续
    （连接与运动状态全复用），say_done 哨兵或静默超时才真正收尾。

    barge-in：SPEAK_CANCEL 置位后在块边界协作退出（音频块/逐帧边界检查），
    客户端早已收到 flush + 旧会话号作废，晚到帧全部丢弃，视觉瞬时停止。
    """
    loop = asyncio.get_running_loop()
    rt = tts.get_realtime()
    every = _speak_every()          # 本轮抽帧 stride（按最近实测渲染耗时定档）
    sentences = split_speech_chunks(text)

    # 分 turn 分组
    groups: list[list[str]] = []
    cur: list[str] = []
    cur_len = 0
    for s in sentences:
        if cur and cur_len + len(s) > STREAM_TURN_MAX_CHARS:
            groups.append(cur)
            cur, cur_len = [], 0
        cur.append(s)
        cur_len += len(s)
    if cur:
        groups.append(cur)

    stream = None
    offset_ms = 0
    chunk_index = 0
    ttfa_ms = None
    spoke = False
    n_frames = 0
    cancelled = False
    last_tail_jpeg: bytes | None = None
    # 流式音频限速：音频领先已渲染画面的上限（ms），见 audio 分支。
    # 这个值 = 口型相对声音的最大滞后量：pace 放行音频时，音频时钟最多
    # 超前画面这么久。要「确保音画同步」就得把它压在人眼无感范围
    # （口型滞后 ≤ 400ms），代价是 GPU 跟不上时音频频繁小步暂停——
    # 宁可说话慢，绝不对不上。不要调回大值换流畅度。
    pace_lead_ms = _env_int("AVATAR_STREAM_AUDIO_LEAD_MS", 400)
    rendered_frames = 0
    try:
        async with GPU_LOCK:
            TALKING_ANY.set()
            try:
                for attempt in range(2):
                    stream = ENGINE.open_motion_stream()
                    offset_ms = 0
                    chunk_index = 0
                    ttfa_ms = None
                    spoke = False
                    n_frames = 0
                    try:
                        _t0 = time.monotonic()
                        await rt.start_turn()
                        print(f"[stream] turn 开始（含连接）{(time.monotonic() - _t0) * 1000:.0f}ms",
                              flush=True)
                        for s in groups[0]:
                            await rt.say_sentence(s)
                        await rt.end_turn()
                        gi = 1
                        first = True
                        done = False
                        while not done:
                            if SPEAK_CANCEL.is_set() or not conn.alive:
                                cancelled = True
                                break
                            kind, payload = await rt.recv(timeout=40)
                            now_ms = int((time.monotonic() - started_at) * 1000)
                            _telemetry({"src": "server", "kind": "stream_msg",
                                        "msg": kind,
                                        "bytes": len(payload) if kind == "audio" else 0,
                                        "elapsed_ms": now_ms})
                            if kind == "audio":
                                if ttfa_ms is None:
                                    ttfa_ms = now_ms
                                dur = int(round(len(payload) / 48))   # 24k s16le → 48 B/ms
                                if not spoke:
                                    # 首片立即下发（会话初始化必须先于帧到达）：
                                    # 音频先排进客户端时间轴等时钟起播，不会超前
                                    await conn.send_json({
                                        "type": "speak_start", "fps": RENDER_FPS,
                                        "prebuffer": max(8, PREBUFFER_FRAMES // every),
                                        "tts_ms": ttfa_ms, "chunks": len(sentences),
                                        "index": 0, "offset_ms": 0,
                                        "utterance_id": utt,
                                        "every": every,
                                        # 报大的首句时长：客户端凑齐 ~1.2s 运动帧才开播，
                                        # 吸收 LMDM 窗口 3.2s 的结构性滞后
                                        "dur_ms": max(dur, STREAM_START_MARGIN_MS),
                                        "audio": _pcm_payload(
                                            {"pcm": payload, "sample_rate": 24000}),
                                        "stream": True,
                                    })
                                    spoke = True
                                    await FSM.transition_owned(
                                        utt, "speaking", reason="first_audio")
                                # 运动与渲染先行：GPU 不被 pace 的等待空转
                                _tm = time.monotonic()
                                motions = await loop.run_in_executor(
                                    None, _stream_motion_step, stream, payload, first)
                                first = False
                                motion_ms = (time.monotonic() - _tm) * 1000
                                _tr0 = time.monotonic()
                                for idx, x_d_info in motions:
                                    if SPEAK_CANCEL.is_set():
                                        cancelled = True
                                        break
                                    if every > 1 and idx % every \
                                            and not ENGINE.blink_active(idx):
                                        continue   # 抽帧跳帧；眨眼相位帧强制渲染
                                                    #（欠采样会把半闭态拉长到 120ms+）
                                    idx, jpeg = await loop.run_in_executor(
                                        None, _stream_render_one, x_d_info, idx)
                                    if SPEAK_CANCEL.is_set():
                                        cancelled = True
                                        break
                                    n_frames += 1
                                    rendered_frames += 1
                                    _ts = int(round(idx * 1000 / RENDER_FPS))
                                    MEDIA_HUB.publish(utt, idx, _ts, jpeg)
                                    await conn.send_frame(
                                        _frame_header(utt, idx, _ts),
                                        jpeg, 3.0)
                                if cancelled:
                                    break
                                if spoke and chunk_index > 0:
                                    # 音频限速（渲染完再放行）：Breeze 会把整段
                                    # 音频一口气灌到客户端，而运动/渲染每窗突发、
                                    # 持续落后——音频最多领先已渲染画面
                                    # AVATAR_STREAM_AUDIO_LEAD_MS（= 口型最大滞后），
                                    # 帧追不上时音频在服务端排队，音画永远对齐。
                                    allowed_ms = (rendered_frames * every
                                                  * 1000 / RENDER_FPS) + pace_lead_ms
                                    if offset_ms + dur > allowed_ms:
                                        await asyncio.sleep(
                                            (offset_ms + dur - allowed_ms) / 1000)
                                    await conn.send_json({
                                        "type": "speak_chunk", "index": chunk_index,
                                        "offset_ms": offset_ms, "dur_ms": dur,
                                        "utterance_id": utt,
                                        "audio": _pcm_payload(
                                            {"pcm": payload, "sample_rate": 24000}),
                                    })
                                chunk_index += 1
                                offset_ms += dur
                                if SPEAK_CANCEL.is_set():
                                    cancelled = True
                                    break
                                _telemetry({"src": "server", "kind": "stream_step",
                                            "new_frames": len(motions),
                                            "every": every,
                                            "motion_ms": round(motion_ms),
                                            "render_ms": round(
                                                (time.monotonic() - _tr0) * 1000),
                                            "elapsed_ms": now_ms})
                            else:
                                ev = payload
                                etype = ev.get("type")
                                if etype == "turn.done":
                                    if gi < len(groups):
                                        await rt.start_turn()
                                        for s in groups[gi]:
                                            await rt.say_sentence(s)
                                        await rt.end_turn()
                                        gi += 1
                                    elif streaming:
                                        # App 流式会话：等下一批 say_append
                                        batch, finished = await _collect_append_batch()
                                        if batch:
                                            await rt.start_turn()
                                            for s in batch:
                                                await rt.say_sentence(s)
                                            await rt.end_turn()
                                            if finished:
                                                done = True   # say_done 且批已说尽
                                        else:
                                            done = True       # 静默超时收尾
                                    else:
                                        done = True
                                elif etype == "error":
                                    raise RuntimeError(
                                        f"Breeze realtime: {ev.get('message', ev)}")
                                # audio.started / session.expiring 等事件忽略

                        if cancelled:
                            _telemetry({"src": "server", "kind": "speak_cancelled",
                                        "utterance": utt, "frames": n_frames})
                        else:
                            _telemetry({
                                "src": "server", "kind": "speak_start",
                                "tts_provider": "breeze_stream", "ttfa_ms": ttfa_ms,
                                "text_len": len(text), "chunks": len(sentences),
                                "turns": len(groups), "audio_ms": offset_ms,
                                "frames": n_frames,
                            })

                        # 尾窗 pad 帧 + 收势 + 结束（被打断时不收势：客户端已丢帧）
                        if spoke and not cancelled:
                            await conn.send_json({"type": "speak_tail",
                                                  "utterance_id": utt})
                            stream.finish()   # 允许 pad 尾窗：剩余音频的运动帧全部产出
                            motions = await loop.run_in_executor(
                                None, _stream_motion_step, stream, None, False)
                            for idx, x_d_info in motions:
                                if every > 1 and idx % every \
                                        and not ENGINE.blink_active(idx):
                                    continue   # 尾窗同样按档抽帧（曾漏过滤），
                                               # 眨眼相位帧强制渲染
                                idx, jpeg = await loop.run_in_executor(
                                    None, _stream_render_one, x_d_info, idx)
                                MEDIA_HUB.publish(
                                    utt, idx, int(round(idx * 1000 / RENDER_FPS)), jpeg)
                                await conn.send_frame(
                                    _frame_header(
                                        utt, idx,
                                        int(round(idx * 1000 / RENDER_FPS))),
                                    jpeg, 3.0)
                            await loop.run_in_executor(None, ENGINE.end_speech)
                            n_out = (motions[-1][0] + 1) if motions else 0
                            for k in range(TAIL_FRAMES):
                                n_k, jpeg = await loop.run_in_executor(
                                    None, _stream_idle_one, n_out + k)
                                MEDIA_HUB.publish(
                                    utt, n_k, int(round(n_k * 1000 / RENDER_FPS)), jpeg)
                                await conn.send_frame(
                                    _frame_header(
                                        utt, n_k,
                                        int(round(n_k * 1000 / RENDER_FPS))),
                                    jpeg, 3.0)
                                last_tail_jpeg = jpeg
                            # 收势最后一帧交给空闲池做交接淡化（说完→空闲无缝）
                            global HANDOFF_JPEG
                            HANDOFF_JPEG = last_tail_jpeg
                            await conn.send_json({"type": "speak_end",
                                                  "total_ms": offset_ms,
                                                  "utterance_id": utt})
                        elif spoke and cancelled:
                            # 中断收尾：引擎流状态复位（在 GPU_LOCK 内），客户端
                            # 已按 flush 丢帧，这里只补一个幂等的结束信号。
                            await loop.run_in_executor(None, ENGINE.end_speech)
                            await loop.run_in_executor(None, ENGINE.reset_stream)
                            await conn.send_json({"type": "speak_end",
                                                  "total_ms": offset_ms,
                                                  "utterance_id": utt,
                                                  "cancelled": True})
                        break
                    except websockets.exceptions.ConnectionClosed:
                        # 持久连接被服务端断开（空闲超时等）：强制重连整轮重试。
                        # 重试的 speak_start 会让客户端 resetSpeech，时间轴干净重排。
                        await loop.run_in_executor(None, stream.close)
                        stream = None
                        await rt.close()
                        _telemetry({"src": "server", "kind": "stream_error",
                                    "error": f"连接断开，第 {attempt + 1} 次尝试，重连重试"})
                        if attempt == 1:
                            raise
            finally:
                TALKING_ANY.clear()
                if stream is not None:
                    await loop.run_in_executor(None, stream.close)
    except Exception as exc:  # noqa: BLE001
        _telemetry({"src": "server", "kind": "stream_error",
                    "error": f"{type(exc).__name__}: {exc}",
                    "tb": traceback.format_exc()[-1500:]})
        # 异常中断：取消 Breeze 当前 turn，保持持久会话干净可复用
        try:
            await rt.cancel_turn()
        except Exception:  # noqa: BLE001
            pass
        # 客户端必须有结束信号才能释放 UI
        if spoke:
            try:
                await conn.send_json({"type": "speak_end", "total_ms": offset_ms,
                                      "utterance_id": utt})
            except Exception:  # noqa: BLE001
                pass
        raise


# ── 空闲帧预烘焙池 ──────────────────────────────────────────────
# 空闲态的微动（呼吸/眨眼/表情基/扫视）过去每帧都过一次 GPU 推理（~37ms，
# 25fps 时 GPU 常驻 ~94%）。烘焙一段连续空闲帧常驻内存后，空闲态 GPU 归零；
# listening/thinking/说话仍走实时渲染（它们需要状态专属微动）。
# 循环感用「随机片段跳转 + 像素级交叉淡化」消除——与引擎微表情库同款节奏，
# 淡化只在跳转/交接的 0.35~0.7s 内发生（decode+blend+encode ~25ms，纯 CPU）。
#
POOL_SEC = _env_int("AVATAR_IDLE_POOL_SEC", 40)
POOL_TARGET = POOL_SEC * RENDER_FPS if POOL_SEC > 0 else 0
POOL_FADE_MIN_S, POOL_FADE_MAX_S = 0.35, 0.7
HANDOFF_JPEG: bytes | None = None   # 上一状态的最后一帧：交给池播放器淡出衔接


class _IdlePool:
    def __init__(self, jpegs: list[bytes], fps_actual: float):
        self.jpegs = jpegs
        self.n = len(jpegs)
        # 实际采样帧率：编码慢的机器上实渲只有 ~10fps，池必须按采集率
        # 回放才是真实时间速度——按标称 RENDER_FPS 回放会把动作加速
        # n 倍（实测本机 1000 帧采了 99.5s，按 25fps 播 = 2.5x 快进）。
        self.fps = max(6.0, min(30.0, fps_actual))


IDLE_POOL: _IdlePool | None = None
IDLE_POOL_FRAMES: list[bytes] = []   # 攒帧中的池（空闲实渲边播边录，攒满即转正）
IDLE_POOL_T0 = 0.0                   # 攒帧起始时间（算实际采样率用）


def _pool_record(jpeg: bytes):
    """把空闲实渲帧录进池：零额外 GPU 成本（帧本来就要渲染）。

    只在纯 idle 态录（listening/thinking 的状态专属微动不进池），且调用方
    只送凉态帧（渲染 <130ms，热节流期的慢帧不进池，保证池内采样率均匀）。
    攒满 POOL_TARGET 转正为播放池，之后空闲态 GPU 归零；池内容跨空闲
    会话累积——分段采样 + 交叉淡化不关心段间空档。
    """
    global IDLE_POOL, IDLE_POOL_T0
    if POOL_TARGET <= 0 or IDLE_POOL is not None or FSM.state != "idle":
        return
    if not IDLE_POOL_FRAMES:
        IDLE_POOL_T0 = time.monotonic()
    IDLE_POOL_FRAMES.append(jpeg)
    if len(IDLE_POOL_FRAMES) >= POOL_TARGET:
        span = max(1e-3, time.monotonic() - IDLE_POOL_T0)
        fps_actual = len(IDLE_POOL_FRAMES) / span
        IDLE_POOL = _IdlePool(IDLE_POOL_FRAMES, fps_actual)
        _telemetry({"src": "server", "kind": "idle_pool_ready",
                    "frames": len(IDLE_POOL_FRAMES),
                    "capture_fps": round(fps_actual, 2),
                    "sec": round(len(IDLE_POOL_FRAMES) / fps_actual, 1)})
        print(f"[idle] 预烘焙池就绪 {len(IDLE_POOL_FRAMES)} 帧"
              f"（采集 {fps_actual:.1f}fps ≈ {len(IDLE_POOL_FRAMES) / fps_actual:.0f}s 内容），"
              f"按采集率回放，空闲态 GPU 归零", flush=True)


def _blend_jpegs(ja: bytes, jb: bytes, w: float) -> bytes:
    """像素级交叉淡化两张 JPEG（w = 新帧权重）。解码失败回退新帧。"""
    a = cv2.imdecode(np.frombuffer(ja, np.uint8), cv2.IMREAD_COLOR)
    b = cv2.imdecode(np.frombuffer(jb, np.uint8), cv2.IMREAD_COLOR)
    if a is None:
        return jb
    if b is None:
        return ja
    mixed = cv2.addWeighted(a, 1.0 - w, b, w, 0.0)
    q = int(getattr(ENGINE, "jpeg_quality", 88))
    ok, buf = cv2.imencode(".jpg", mixed, [cv2.IMWRITE_JPEG_QUALITY, q])
    return buf.tobytes() if ok else jb


class _PoolPlayer:
    """池播放器：随机片段推进，跳转与交接都做交叉淡化。

    单线程使用（空闲推帧的 executor 内逐 tick 调用 next_jpeg），内部状态
    不加锁。节拍按池的实际采集帧率（pool.fps）——内容里动作的「真实时间」
    是按采集率录的。from 为静态交接帧（handoff）时 from 侧不前进；池内
    跳转时两侧同步前进（与引擎 _idle_bank_frame 的节奏一致）。
    """

    def __init__(self, pool: _IdlePool, handoff: bytes | None = None):
        self.jpegs = pool.jpegs
        self.n = pool.n
        self.fps = pool.fps
        self.cur = random.randrange(self.n)
        self.jump_at = random.uniform(POOL_FADE_MIN_S * 4, 5.5) * self.fps
        self.fade_from: bytes | None = handoff   # 静态交接帧（None=无淡化）
        self.fade_pos = 0.0                      # from 为池内片段时的读位置
        self.fade_static = handoff is not None
        self.fade_i = 0
        self.fade_dur = int(0.45 * self.fps)

    def _start_fade(self, from_static: bool, from_pos: float) -> None:
        self.fade_static = from_static
        self.fade_pos = from_pos
        self.fade_i = 0
        self.fade_dur = int(random.uniform(POOL_FADE_MIN_S, POOL_FADE_MAX_S)
                            * self.fps)
        self.jump_at = random.uniform(2.5, 5.5) * self.fps

    def next_jpeg(self) -> bytes:
        cur_jpeg = self.jpegs[self.cur]
        if self.fade_from is not None:
            # 淡化中：from 侧同步读（静态交接帧则保持同一张），权重缓动
            w = self.fade_i / max(self.fade_dur, 1)
            w = w * w * (3 - 2 * w)
            if self.fade_static:
                from_jpeg = self.fade_from
            else:
                from_jpeg = self.jpegs[int(self.fade_pos) % self.n]
                self.fade_pos += 1.0
            out = _blend_jpegs(from_jpeg, cur_jpeg, w)
            self.fade_i += 1
            if self.fade_i >= self.fade_dur:
                self.fade_from = None
            self._advance()
            return out
        if self.tick_due() or self.cur >= self.n - int(POOL_FADE_MAX_S * self.fps) - 4:
            # 到跳转节拍或临近池尾：淡到新随机片段（池尾跳转避免硬回绕接缝）
            self._start_fade(False, float(self.cur))
        self._advance()
        return cur_jpeg

    def tick_due(self) -> bool:
        return self.jump_at <= 0

    def _advance(self) -> None:
        self.jump_at -= 1
        self.cur = (self.cur + 1) % self.n


def _reset_idle_pool():

    """旧头像的池作废（换头像/重建引擎时调用），由空闲实渲重新录制。"""
    global IDLE_POOL
    IDLE_POOL = None
    IDLE_POOL_FRAMES.clear()


# ── 空闲推帧（程序化微动 + 预烘焙池）──────────────────────────
# 空闲行为的「实时让位」宽限：事件结束后再多渲染这么久再回池。
# 眨眼表在事件里被跳转过（落地补一次眨眼），多留 2s 让那次眨眼完整播完，
# 否则切回池的那一帧会把闭眼到一半的画面裁掉。
IDLE_BUSY_SETTLE_S = 2.0


def _idle_busy() -> bool:
    """空闲行为（回神/叹气）是否还在进行中：是 → 本帧必须实时渲染。

    只读引擎状态，不触碰对话路径；引擎没有这个方法（旧骨架/自定义引擎）
    时按「不忙」处理，退回原有池播放行为。
    """
    eng = ENGINE
    if eng is None:
        return False
    fn = getattr(eng, "idle_busy_until", None)
    if not callable(fn):
        return False
    try:
        return time.monotonic() < float(fn())
    except Exception:  # noqa: BLE001
        return False


async def _idle_loop():
    """全局空闲推帧：只渲染一份并广播给所有连接。

    帧来源按 FSM 状态分流：idle 且池就绪 → 预烘焙池（GPU 零推理）；
    listening/thinking（或池未就绪）或空闲行为进行中 → 引擎实时
    render_idle（引擎按自身 listening/thinking 标志渲染对应微动，切换连续）。
    speaking 期间整条循环让位（TALKING_ANY）。说话结束/状态切回 idle 时用
    HANDOFF_JPEG 或最后一帧实渲做交接淡化，状态之间无跳变。
    """
    loop = asyncio.get_running_loop()
    global HANDOFF_JPEG
    idx = 0
    render_ms = 0.0
    n_log = 0
    t_log = time.monotonic()
    prepared_jpeg = None
    player: _PoolPlayer | None = None
    player_pool: _IdlePool | None = None
    pool_next_t0 = time.monotonic()   # 池播放节拍基准（实渲靠渲染耗时自然限速，池要显式）

    def render_idle_jpeg(tt):
        t0 = time.monotonic()
        frame = ENGINE.render_idle(tt)
        jpeg = ENGINE.encode_jpeg(frame)
        # 边播边录：纯 idle 实渲帧顺手进池，攒满转正后空闲态 GPU 归零。
        # 只收「凉态帧」（渲染 <130ms）：GPU 热节流期的慢帧不进池——池内容
        # 采样率不均匀会让回放忽快忽慢（热期 6fps / 凉期 10fps 混在一池，
        # 按 mean 率回放时热段被加速、凉段被减速）。
        cost = (time.monotonic() - t0) * 1000
        if cost <= 130.0:
            _pool_record(jpeg)
        return jpeg

    def pool_next():
        return player.next_jpeg()

    while True:
        try:
            if ENGINE is None or RELOADING.is_set() or TALKING_ANY.is_set() \
                    or (not CLIENTS and not MEDIA_HUB.has_subscribers()):
                prepared_jpeg = None
                player = None
                player_pool = None
                await asyncio.sleep(0.1)
                continue

            t_frame = time.monotonic()
            async with GPU_LOCK:
                if RELOADING.is_set() or TALKING_ANY.is_set() \
                        or (not CLIENTS and not MEDIA_HUB.has_subscribers()):
                    prepared_jpeg = None
                    continue
                try:
                    # 池播放仅在纯 idle 态；listening/thinking 走实时微动。
                    # 空闲行为进行中（回神/叹气）也必须实时渲染：池是固定内容
                    # 的循环回放，事件驱动的东西放进去就永远看不见。
                    pool = (IDLE_POOL if (FSM.state == "idle" and not _idle_busy())
                            else None)
                    if pool is not None and (player is None or player_pool is not pool):
                        # 状态交接：说话收势帧 → listening/thinking 最后实渲帧 → 池，淡化衔接
                        handoff = HANDOFF_JPEG
                        if handoff is None and player is None:
                            handoff = prepared_jpeg
                        HANDOFF_JPEG = None   # 交接帧只消费一次
                        player = _PoolPlayer(pool, handoff)
                        player_pool = pool
                    elif pool is None:
                        # listening/thinking/池未就绪：实时渲染（含交接帧记忆）
                        player = None
                        player_pool = None

                    if prepared_jpeg is None:
                        if player is not None:
                            prepared_jpeg = await loop.run_in_executor(None, pool_next)
                        else:
                            prepared_jpeg = await loop.run_in_executor(
                                None, render_idle_jpeg, t_frame - IDLE_T0
                            )
                    # 下一帧在发送当前帧时并行准备，隐藏网络与事件循环调度开销。
                    if player is not None:
                        next_jpeg = loop.run_in_executor(None, pool_next)
                    else:
                        next_jpeg = loop.run_in_executor(
                            None, render_idle_jpeg, time.monotonic() - IDLE_T0
                        )
                    header = _frame_header(0, idx, IDLE_TS)
                    # WebRTC 出口：与 WS 广播解耦，即使没有 WS 客户端，
                    # 只要有 WebRTC peer 也照样产出（帧源只此一份）。
                    MEDIA_HUB.publish(0, idx, IDLE_TS, prepared_jpeg)
                    # 并发广播：一个卡死的连接最多拖住自己的 1.5s 超时，
                    # 不能串行拖累其他连接的帧节奏（串行时一个僵尸连接
                    # 会把全局推帧拖到 0.3fps）
                    targets = [(ws, conn) for ws, conn in list(CLIENTS.items())
                               if conn is not None and conn.frames_enabled]
                    if targets:
                        results = await asyncio.gather(
                            *(conn.send_frame(header, prepared_jpeg, 1.5)
                              for _, conn in targets))
                        dropped = False
                        for (ws, _conn), ok in zip(targets, results):
                            if not ok:
                                CLIENTS.pop(ws, None)
                                dropped = True
                                # 摘除的同时主动关连接：让客户端立刻感知断线
                                # 并干净重连（重连即拿 ready 状态快照），而不是
                                # 半死不活地丢尽后续广播（后台节流的读端常见）
                                async def _close_late(w=ws):
                                    try:
                                        await asyncio.wait_for(w.close(), 1.0)
                                    except Exception:  # noqa: BLE001
                                        pass
                                asyncio.ensure_future(_close_late())
                        if dropped:
                            print("[idle] 丢弃无响应的连接", flush=True)
                    if player is not None:
                        # 池播放按采集率节拍（pool.fps）：不渲染就没有自然
                        # 耗时，裸跑会狂发帧白耗带宽；用标称 fps 会加速动作
                        target = pool_next_t0 + 1.0 / player.fps
                        delta = target - time.monotonic()
                        if delta > 0:
                            await asyncio.sleep(delta)
                        pool_next_t0 = time.monotonic()
                    prepared_jpeg = await next_jpeg
                except Exception:  # noqa: BLE001
                    prepared_jpeg = None
                    traceback.print_exc()
                    await asyncio.sleep(0.5)
                    continue
            render_ms += (time.monotonic() - t_frame) * 1000
            n_log += 1

            idx += 1
            if n_log >= 200:
                now = time.monotonic()
                src = "pool" if player is not None else "live"
                print(f"[idle] {n_log / (now - t_log):.1f}fps | 单帧 {render_ms / n_log:.1f}ms "
                      f"| 目标 {IDLE_FPS}fps | 来源 {src} | 状态 {FSM.state}", flush=True)
                render_ms, n_log, t_log = 0.0, 0, now
        except Exception:  # noqa: BLE001
            prepared_jpeg = None
            player = None
            player_pool = None
            # 任何意外都不能让推帧循环退出
            traceback.print_exc()
            await asyncio.sleep(0.3)


def _post_speech_state() -> str:
    """说完/失败后的去向：用户仍在说话（倾听标志在）就留在倾听微动。"""
    return "listening" if (ENGINE is not None and ENGINE.listening) else "idle"


def _poke_idle(reason: str):
    """把空闲唤醒度抬回高位（刚说完 / 被打断 / 用户有动作）。

    只影响之后的纯 idle 微动；对话中的 listening/thinking/speaking 不受影响。
    引擎侧异常不能影响状态机主流程，因此吞掉异常只记日志。
    """
    eng = ENGINE
    fn = getattr(eng, "poke_idle", None) if eng is not None else None
    if not callable(fn):
        return
    try:
        fn(reason)
    except Exception:  # noqa: BLE001
        traceback.print_exc()


async def _barge_in(next_state: str, reason: str):
    """打断当前语音：协作停止 + 旧会话号作废 + flush 广播 + FSM 转移。

    客户端收到 flush 立即停掉旧会话的音频与帧渲染；旧任务在块边界自查
    退出并失去 FSM 主权（utterance 已递增），不会覆盖这里设置的新状态。
    """
    old_utt = FSM.utterance
    running = RUNNING_SPEECH is not None and not RUNNING_SPEECH.done()
    if running:
        SPEAK_CANCEL.set()
        _drain_append_queue()
        await _broadcast({"type": "flush", "utterance_id": old_utt})
        FSM.next_utterance()
    await FSM.transition(next_state, reason=reason)


async def _run_say(conn: "ClientConn", text: str, utt: int, voice: str | None,
                   streaming: bool = False):
    """一次说话会话：独占 SPEECH_LOCK；被 barge-in 时协作退出。

    FSM 的进入（speaking）由管线在首音频时刻上报；「说完」统一在这里收口
    ——只有仍持有会话主权（未被 barge-in 递增）时才转移，旧任务退出不会
    覆盖 barge-in 已设置的新状态。
    """
    global RUNNING_SPEECH
    try:
        async with SPEECH_LOCK:
            if SPEAK_CANCEL.is_set():
                return
            RUNNING_SPEECH = asyncio.current_task()
            try:
                _drain_append_queue()   # 新会话不许继承旧会话的幽灵续句
                started_at = time.monotonic()
                if STREAM_TTS and tts.get_realtime() is not None:
                    await _speak_streaming(conn, text, utt, started_at,
                                           streaming=streaming)
                else:
                    await _speak_classic(conn, text, utt,
                                         voice or "zh-CN-XiaoxiaoNeural",
                                         streaming=streaming)
            finally:
                RUNNING_SPEECH = None
                SPEAK_CANCEL.clear()   # 本会话退出，清掉为它设置的取消信号
    except asyncio.CancelledError:
        raise
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        _drain_append_queue()   # 会话异常终止：旧续句不作废成幽灵音频
        # 异常中断（含客户端断开）：引擎流状态必须复位——正常说完 end_speech
        # 会清 stitch.d0 锚点，异常路径没人清，脏 d0（缺 kp 键）会让之后的
        # 空闲渲染持续 KeyError。在 GPU_LOCK 内复位，与空闲推帧互斥。
        if ENGINE is not None:
            try:
                loop = asyncio.get_running_loop()
                async with GPU_LOCK:
                    await loop.run_in_executor(None, ENGINE.end_speech)
                    await loop.run_in_executor(None, ENGINE.reset_stream)
            except Exception:  # noqa: BLE001
                traceback.print_exc()
        if FSM.owned(utt) and FSM.state in ("thinking", "speaking"):
            await FSM.transition(_post_speech_state(), reason="speak_error")
        try:
            await conn.send_json({"type": "error",
                                  "message": f"语音失败: {exc}",
                                  "utterance_id": utt})
        except Exception:  # noqa: BLE001
            pass
    finally:
        if FSM.owned(utt) and FSM.state in ("thinking", "speaking"):
            await FSM.transition(_post_speech_state(), reason="speak_done")


async def _speak_classic(conn: "ClientConn", text: str, utt: int, voice: str,
                         streaming: bool = False):
    """整句合成链路（AVATAR_TTS_STREAM=0 兜底）：分句合成 → 逐句渲染推帧。

    与流式链路同协议（v2 帧头 + utterance_id + 协作取消），取消检查在
    句边界：当前句继续渲完（客户端按 flush 丢帧），下一句不再起。

    streaming=True：本会话由 App 在 LLM 流式期间逐句 say_append 续句，
    合成任务等 say_done 哨兵或 APPEND_IDLE_TIMEOUT_S 超时才收尾；
    False（调试页/整段文本）句子已给全，排完立即哨兵，行为与旧版一致。
    """
    loop = asyncio.get_running_loop()
    every = _speak_every()          # 本轮抽帧 stride（按最近实测渲染耗时定档）
    sentences = _split_first_chunk(split_speech_chunks(text), FIRST_CHUNK_MAX_CHARS)
    tag = f"{int(time.time() * 1000)}_{uuid.uuid4().hex[:6]}"

    # ① 首句同步合成：合成完立刻开口，不再等整段回复
    try:
        t_tts = time.time()
        first = await synth_sentence(sentences[0], str(AUDIO_DIR), voice, f"{tag}_0")
        tts_ms = int((time.time() - t_tts) * 1000)
    except Exception as exc:  # noqa: BLE001
        await conn.send_json({"type": "error", "message": f"TTS 失败: {exc}",
                              "utterance_id": utt})
        raise

    _telemetry({
        "src": "server", "kind": "speak_start",
        "tts_ms": tts_ms, "text_len": len(text),
        "chunks": len(sentences), "first_dur_ms": first["dur_ms"],
        "tts_provider": first.get("provider", "edge"),
    })
    if not await conn.send_json({
        "type": "speak_start",
        "fps": RENDER_FPS,
        "prebuffer": max(8, PREBUFFER_FRAMES // every),
        "tts_ms": tts_ms,
        "chunks": len(sentences),
        "index": 0,
        "offset_ms": 0,
        "utterance_id": utt,
        "every": every,
        "dur_ms": first["dur_ms"],
        "audio": _pcm_payload(first),
    }):
        raise RuntimeError("客户端断开")

    await FSM.transition_owned(utt, "speaking", reason="first_audio")

    # ② 后续句子：合成完立即下发音频，与首句的渲染/播放并行
    synth_q: asyncio.Queue = asyncio.Queue()

    async def _synth_rest():
        # 逐句合成并按 offset 背靠背下发。句子来源两段：
        # ① 首段文本的剩余句（sentences[1:]，一次性）；
        # ② say_append 排进 SPEECH_APPEND_Q 的续句（仅 streaming 会话）。
        # 非流式会话排完 ① 就放哨兵，行为与旧版完全一致。
        cum = first["dur_ms"] + (CHUNK_GAP_MS if len(sentences) > 1 else 0)
        i = 0
        if not streaming:
            SPEECH_APPEND_Q.put_nowait(None)     # 句子已给全：立即收尾
        pending = list(enumerate(sentences[1:], start=1))
        try:
            while True:
                if pending:
                    i, text_i = pending.pop(0)
                else:
                    try:
                        item = await asyncio.wait_for(
                            SPEECH_APPEND_Q.get(), timeout=APPEND_IDLE_TIMEOUT_S)
                    except asyncio.TimeoutError:
                        break                    # 流式会话静默超时收尾
                    if item is None:             # say_done 哨兵
                        break
                    i += 1
                    text_i = item
                res = await synth_sentence(
                    text_i, str(AUDIO_DIR), voice, f"{tag}_{i}"
                )
                res["offset_ms"] = cum
                await conn.send_json({
                    "type": "speak_chunk",
                    "index": i,
                    "offset_ms": cum,
                    "dur_ms": res["dur_ms"],
                    "utterance_id": utt,
                    "audio": _pcm_payload(res),
                })
                cum += res["dur_ms"] + CHUNK_GAP_MS
                synth_q.put_nowait((i, res))
        except Exception as exc:  # noqa: BLE001
            traceback.print_exc()
            synth_q.put_nowait((-1, exc))
        finally:
            synth_q.put_nowait((0, None))

    synth_task = asyncio.create_task(_synth_rest())

    # ③ 逐句推理（独占 GPU；全局空闲推帧靠 TALKING_ANY 让位）
    TALKING_ANY.set()
    chunk = first
    ci = 0
    ts_base = 0
    idx_base = 0
    precomputed_motions = None
    cancelled = False
    last_jpeg: bytes | None = None

    try:
        # 和空闲推帧共用 GPU_LOCK：空闲帧和说话帧都会 replay 同一条 CUDA Graph，
        # 两个线程同时跑会互相踩状态（偶发卡死）。TALKING_ANY 只是让空闲让位，
        # 仍有「正在渲的这一帧」的竞态，这里用锁彻底串行化。
        async with GPU_LOCK:
            while chunk is not None:
                if SPEAK_CANCEL.is_set() or not conn.alive:
                    cancelled = True
                    break
                # 只有「确认没有下一句」时才做收句淡出和收势帧。
                # 流式会话句数动态增长，不能用初始 len(sentences) 判定；
                # 合成任务只在哨兵/超时后才 done，done 且 synth_q 排空 = 真没了。
                last = synth_task.done() and synth_q.empty()
                q: asyncio.Queue = asyncio.Queue(maxsize=256)
                motion_base = int(round(ts_base * MOTION_FPS / 1000))
                motion_ready = threading.Event()
                task = loop.run_in_executor(
                    None, _render_worker, loop, q, chunk["wav"],
                    MOTION_FPS, RENDER_FPS,
                    ts_base, idx_base, motion_base, ci == 0, last,
                    precomputed_motions, motion_ready, every,
                )

                while True:
                    item = await q.get()
                    if item[0] == "end":
                        break
                    if item[0] == "error":
                        await conn.send_json({"type": "error", "message": item[1],
                                              "utterance_id": utt})
                        break
                    if item[0] == "marker":
                        # 收势段开始，客户端仍直接显示后续模型帧。
                        await conn.send_json({"type": "speak_tail",
                                              "utterance_id": utt})
                        continue

                    _, frame_idx, ts_ms, jpeg = item
                    last_jpeg = jpeg
                    MEDIA_HUB.publish(utt, frame_idx, ts_ms, jpeg)
                    if not cancelled:
                        # 取消后只排水不发帧；客户端按 flush 已丢旧会话
                        if not await conn.send_frame(
                            _frame_header(utt, frame_idx, ts_ms), jpeg, 3.0
                        ):
                            raise RuntimeError("客户端断开，中止本次语音")
                await task

                if cancelled:
                    # 打断收尾：引擎锚点复位（在 GPU_LOCK 内），防止下一句继承脏状态
                    await loop.run_in_executor(None, ENGINE.end_speech)
                    await loop.run_in_executor(None, ENGINE.reset_stream)
                    break

                ts_base += chunk["dur_ms"]
                if not last:
                    ts_base += CHUNK_GAP_MS
                idx_base = int(round(ts_base * RENDER_FPS / 1000))
                if last:
                    break

                try:
                    item = await synth_q.get()
                except Exception as exc:  # noqa: BLE001
                    await conn.send_json({"type": "error",
                                          "message": f"运动预取失败: {exc}",
                                          "utterance_id": utt})
                    break
                if item[0] == -1:
                    await conn.send_json({"type": "error",
                                          "message": f"TTS 失败: {item[1]}",
                                          "utterance_id": utt})
                    break
                if item[1] is None:
                    break
                audio = await loop.run_in_executor(
                    None, _load_audio_16k, item[1]["wav"]
                )
                precomputed_motions = await loop.run_in_executor(
                    None,
                    lambda: list(ENGINE.audio_to_motions(audio, fps=MOTION_FPS)),
                )
                ci, chunk = item
    finally:
        synth_task.cancel()
        TALKING_ANY.clear()

    if not cancelled:
        if last_jpeg is not None:
            # 收势最后一帧交给空闲池做交接淡化（说完→空闲无缝）
            global HANDOFF_JPEG
            HANDOFF_JPEG = last_jpeg
        await conn.send_json({"type": "speak_end", "total_ms": ts_base,
                              "utterance_id": utt})
    else:
        await conn.send_json({"type": "speak_end", "total_ms": ts_base,
                              "utterance_id": utt, "cancelled": True})


@app.websocket("/ws")
async def ws_endpoint(sock: WebSocket):
    await sock.accept()

    if ENGINE is None:
        await sock.send_json({"type": "error", "message": "引擎未就绪"})
        await sock.close()
        return

    await sock.send_json({
        "type": "ready",
        "proto": 2,
        "width": ENGINE.avatar_size[0],
        "height": ENGINE.avatar_size[1],
        "fps": RENDER_FPS,
        "prebuffer": PREBUFFER_FRAMES,
        "mask_rev": ENGINE.mask_rev,
        # 状态快照：重连客户端直接对齐，不等下一条 state_changed
        "state": FSM.state,
        "state_seq": FSM.seq,
        "utterance_id": FSM.utterance,
    })

    conn = ClientConn(sock)
    # ?media=rtc：客户端视频走 WebRTC，本连接只做控制面，不再收逐帧 JPEG。
    conn.frames_enabled = (sock.query_params.get("media") or "") != "rtc"
    CLIENTS[sock] = conn

    try:
        while True:
            raw = await sock.receive_text()
            try:
                msg = json.loads(raw)
                if not isinstance(msg, dict):
                    continue
            except ValueError:
                # 空帧/坏帧不能撕掉整条连接（推帧还要继续）
                continue
            mtype = msg.get("type")

            # 倾听态开关：客户端在用户开始/停止说话时推送。
            # 说话/思考期间收到倾听开启 = barge-in（用户开口打断数字人）。
            if mtype == "listening":
                active = bool(msg.get("active"))
                if ENGINE is not None and not RELOADING.is_set():
                    ENGINE.set_listening(active)
                if active:
                    running = (RUNNING_SPEECH is not None
                               and not RUNNING_SPEECH.done())
                    if FSM.state in ("thinking", "speaking"):
                        await _barge_in("listening", reason="user_speech")
                    elif running and FSM.state == "listening":
                        # 已在倾听：任务在途（上一轮收尾中），无需处理
                        pass
                    elif FSM.state == "idle":
                        await FSM.transition("listening", reason="user_speech")
                elif FSM.state == "listening":
                    await FSM.transition("idle", reason="user_speech_end")
                # thinking/speaking 期间用户关麦：只清引擎倾听标志（上面已调），
                # FSM 不动——说完话由 speak_done 统一转移
                continue

            async def _start_say(text: str, voice, streaming: bool):
                """开启一个新的说话会话（say / 接续不上的 say_append 共用）。"""
                if RELOADING.is_set():
                    await conn.send_json({"type": "error",
                                          "message": "正在切换头像，请稍后再试"})
                    return
                running = RUNNING_SPEECH is not None and not RUNNING_SPEECH.done()
                if running or FSM.state == "speaking":
                    # barge-in：新发言打断在播语音（含 TTS 合成阶段）
                    await _barge_in("thinking", reason="new_say")
                else:
                    FSM.next_utterance()
                    await FSM.transition("thinking", reason="say")
                # 注意：utt 在 transition 的广播 await 期间可能被并发连接再次递增，
                # 极端竞态下两次快发共享同一会话号——最终状态仍正确（最后一个任务胜出）
                task = asyncio.create_task(_run_say(conn, text, FSM.utterance,
                                                    voice, streaming=streaming))
                SPEAK_TASKS[sock] = task

            if mtype == "say":
                text = (msg.get("text") or "").strip()
                if text:
                    # stream:true = App 流式会话首句：本会话期待 say_append 续句
                    await _start_say(text, msg.get("voice"),
                                     bool(msg.get("stream")))
                continue

            if mtype == "say_append":
                # LLM 流式期间的续句：会话还在播就排队接续（同会话号、不打断）；
                # 已经说完（收尾/超时/被打断）则按新流式会话重新开口。
                text = (msg.get("text") or "").strip()
                if not text:
                    continue
                running = RUNNING_SPEECH is not None and not RUNNING_SPEECH.done()
                if running and not SPEAK_CANCEL.is_set():
                    for s in split_speech_chunks(text):
                        SPEECH_APPEND_Q.put_nowait(s)
                else:
                    await _start_say(text, msg.get("voice"), True)
                continue

            if mtype == "say_done":
                # 流式文本结束：哨兵让合成任务正常收尾（做收势、交还空闲）
                SPEECH_APPEND_Q.put_nowait(None)
                continue

            if mtype != "say":
                continue

    except WebSocketDisconnect:
        pass
    except Exception as exc:  # noqa: BLE001
        traceback.print_exc()
        try:
            await conn.send_json({"type": "error", "message": str(exc)})
        except Exception:  # noqa: BLE001
            pass
    finally:
        CLIENTS.pop(sock, None)
        SPEAK_TASKS.pop(sock, None)


@app.get("/api/health")
async def health():
    if ENGINE is None:
        # skeleton.ready=true 表示模型权重/HuBERT 已预热，只等头像上传。
        return {"service": "starting", "engine": None,
                "skeleton": {"ready": SKELETON is not None}}
    return {
        "service": "ok",
        "engine": {
            "ready": True,
            "size": ENGINE.avatar_size,
            "fps": RENDER_FPS,
            "idle_fps": IDLE_FPS,
            "avatar": ENGINE.avatar_path,
        },
    }


@app.post("/api/telemetry")
async def telemetry_ingest(payload: dict):
    """接收前端埋点（真实播放帧率、音画漂移等），落盘 + 打印。

    音画同步看门狗：playback_end 的 drift_max（换帧瞬间偏差）、final_lag_ms
    （收尾瞬间「音频时钟 − 画面帧 ts」= 真实口型滞后）或 late_frames 超阈值
    时打醒目告警——正常应始终 drift ≤ 20ms / lag ≤ 400ms / late = 0，超标
    意味着同步机制被破坏（pace 失效、时间轴锚点错位、帧交付逻辑回退等）。
    """
    payload = dict(payload or {})
    payload.setdefault("src", "client")
    if payload.get("kind") == "playback_end":
        drift_max = payload.get("drift_max_ms")
        lag = payload.get("final_lag_ms")
        late = payload.get("late_frames") or 0
        bad = []
        if isinstance(drift_max, (int, float)) and drift_max > 120:
            bad.append(f"drift_max={drift_max}ms")
        if isinstance(lag, (int, float)) and lag > 500:
            bad.append(f"final_lag={lag}ms")
        if late > 10:
            bad.append(f"late_frames={late}")
        if bad:
            print(f"[sync] ⚠ 音画同步超标（{' | '.join(bad)}）"
                  f" audio_s={payload.get('audio_s')} —— 检查 pace/时间轴锚点",
                  flush=True)
    _telemetry(payload)
    return {"ok": True}


@app.post("/api/webrtc/offer")
async def webrtc_offer(payload: dict):
    """WebRTC 信令：SDP offer → answer（非 trickle，局域网直连）。

    视频出口替代 /ws 的逐帧 JPEG 下行；/ws 仍保留（控制消息 + 兼容回退）。
    """
    if ENGINE is None:
        raise HTTPException(status_code=503, detail="引擎未就绪")
    sdp = payload.get("sdp")
    if not isinstance(sdp, str) or not sdp.strip():
        raise HTTPException(status_code=400, detail="缺少 sdp")
    type_ = payload.get("type") or "offer"
    return await WEBRTC_OUT.handle_offer(sdp, type_)


@app.get("/api/avatar")
async def avatar_image():
    """当前头像原图（内存字节）。头像完全内存化，无头像时 404。"""
    data = (getattr(ENGINE, "avatar_source_bytes", None)
            if ENGINE is not None else None)
    if not data:
        raise HTTPException(status_code=404, detail="avatar unavailable")
    return Response(content=data, media_type="image/png",
                    headers={"Cache-Control": "no-store"})


@app.get("/api/avatar/mask")
async def avatar_mask():
    """人物 alpha 蒙版（RGBA PNG，alpha=羽化人物蒙版，RGB=白）。

    客户端按 ready/avatar_changed 里的 mask_rev 增量拉取一次，
    之后用 BlendMode.dstIn（Flutter）/ canvas destination-in（浏览器）
    给 JPEG 帧流抠背景。蒙版不可用时 404，客户端保持不透明（同旧行为）。
    """
    if ENGINE is None or ENGINE.mask_png is None:
        raise HTTPException(status_code=404, detail="mask unavailable")
    return Response(content=ENGINE.mask_png, media_type="image/png",
                    headers={"Cache-Control": "no-store"})


@app.get("/api/avatar/cutout")
async def avatar_cutout():
    """抠好的静态图（渲染中性帧 × 人物蒙版，PNG 带 alpha）。

    只在该头像注册时算一次、随注册缓存落盘；客户端在 ready / 换头像时
    拉一次并落本地 —— 打开面板不再重复抠图，也不会先闪一张原背景图。
    """
    if ENGINE is None or getattr(ENGINE, "cutout_png", None) is None:
        raise HTTPException(status_code=404, detail="cutout unavailable")
    return Response(content=ENGINE.cutout_png, media_type="image/png",
                    headers={"Cache-Control": "no-store"})


@app.post("/api/avatar")
async def upload_avatar(file: UploadFile = File(...)):
    """上传头像：校验（恰好一张清晰正脸）→ 后台热切换，返回任务号。

    进度用 GET /api/avatar/status/{job_id} 轮询。
    """
    global _reload_busy, IDLE_POOL

    # 2026-12-07 修复 errno 103（Software caused connection abort）：
    # 此前 _reload_busy 的 409 在读请求体之前就 return，uvicorn 会带着
    # 未消费完的 multipart 直接关连接——客户端还在流式上传几 MB 的图片，
    # 收到的不是 409 JSON 而是底层 ECONNABORTED（Flutter 侧表现为
    # ClientException + SocketException errno 103，角标转圈后只看到一坨
    # 裸错误文案）。先把体读完再谈拒绝，客户端能正常拿到 409/400 JSON。
    data = await file.read()
    cold = ENGINE is None          # 空载冷启动：没有现成引擎做预校验
    if _reload_busy:
        return JSONResponse({"ok": False, "message": "正在切换头像，请稍后再试"},
                            status_code=409)

    if not data:
        return JSONResponse({"ok": False, "message": "空文件"}, status_code=400)
    if len(data) > MAX_UPLOAD_BYTES:
        return JSONResponse({"ok": False, "message": "图片太大（上限 20MB）"},
                            status_code=400)

    loop = asyncio.get_running_loop()
    rgb = await loop.run_in_executor(None, _decode_image, data)
    if rgb is None:
        return JSONResponse({"ok": False, "message": "无法解析图片（支持 JPG / PNG / WebP）"},
                            status_code=400)

    _reload_busy = True
    RELOADING.set()
    IDLE_POOL = None        # 旧头像的烘焙池作废，新引擎就绪后重新烘焙
    started = False
    try:
        if cold:
            # 冷启动没有引擎，人脸预校验用的检测器（ENGINE.registrar）也不存在；
            # 跳过预校验，照片质量问题会在后台建引擎任务里以失败形式反馈。
            meta = {}
        else:
            # 校验要用人脸检测器（GPU），与空闲渲染互斥
            async with GPU_LOCK:
                ok, message, meta = await loop.run_in_executor(None, _face_checks, rgb)
            if not ok:
                _telemetry({"src": "server", "kind": "avatar_reject",
                            "message": message, **meta})
                return JSONResponse({"ok": False, "message": message, "meta": meta},
                                    status_code=400)

        # 磁盘不落任何头像文件（用户要求）：原图字节只在内存，
        # 加载时写临时文件、加载完立即删除（见 _reload_avatar_job）。
        job_id = uuid.uuid4().hex[:12]
        JOBS[job_id] = {"state": "queued", "progress": 10,
                        "message": "已接收，准备重建", "ok": True}
        UPLOAD_PENDING[job_id] = data
        if len(JOBS) > 32:                    # 只保留最近的进度记录
            for k in list(JOBS)[:-32]:
                JOBS.pop(k, None)
        asyncio.create_task(_reload_avatar_job(job_id))
        started = True
        return {"ok": True, "job": job_id, "meta": meta}
    finally:
        if not started:        # 校验失败/异常：立即释放占用，由任务自己释放的情况不处理
            RELOADING.clear()
            _reload_busy = False


@app.get("/api/avatar/status/{job_id}")
async def avatar_status(job_id: str):
    job = JOBS.get(job_id)
    if job is None:
        raise HTTPException(status_code=404, detail="任务不存在")
    return {"job": job_id, **job}


@app.get("/")
async def index_page():
    return FileResponse(
        STATIC_DIR / "index.html",
        media_type="text/html",
        headers={
            "Cache-Control": "no-store, max-age=0",
            "Pragma": "no-cache",
            "Expires": "0",
        },
    )


app.mount("/audio", StaticFiles(directory=str(AUDIO_DIR)), name="audio")
app.mount("/", StaticFiles(directory=str(STATIC_DIR), html=True), name="static")


if __name__ == "__main__":
    import uvicorn

    AUDIO_DIR.mkdir(parents=True, exist_ok=True)
    uvicorn.run(
        app,
        host=os.environ.get("AVATAR_HOST", "127.0.0.1"),
        port=int(os.environ.get("AVATAR_PORT", "8765")),
        log_level="info",
    )

