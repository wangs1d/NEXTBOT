"""WebRTC 视频出口（唯一视频下行）。

渲染管线直出原始 RGB 帧（np.ndarray），本模块把「最新一帧」转成
av.VideoFrame 交给 aiortc 的 H.264 编码。全程不做 JPEG 编解码。

设计要点：
- **零图片编码**：渲染链（说话帧 / 空闲池）产出就是 RGB ndarray，这里只做
  等比缩放 + `VideoFrame.from_ndarray`，不再解码 JPEG。
- **真透明**：WebRTC 视频不带 alpha。人物 alpha 由服务端注册时算好并缓存的
  静态蒙版（`/api/avatar/mask`）提供，客户端（Flutter / 浏览器）用它做
  dstIn 抠像；视频本身不合成绿幕，避免 H.264 4:2:0 在轮廓上留绿边。
- **信号**：`POST /api/webrtc/offer` 一次性交换 SDP（非 trickle ICE）。
  局域网直连，host candidate 足够，不需要 STUN/TURN。
"""

from __future__ import annotations

import asyncio
import threading
import time
import traceback
from fractions import Fraction

import av
import cv2
import numpy as np
from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from aiortc.mediastreams import MediaStreamTrack
import aiortc.codecs.h264 as _aiortc_h264

# 视频输出尺寸：渲染帧本身可能很大（960×1280 头像），按原比例缩到长边
# 不超过 720（H.264 level 3.1 的宏块上限内）。不做非等比拉伸——那会把
# 人物压扁；客户端再按容器 cover 裁切。
VIDEO_MAX_SIDE = 720
VIDEO_FPS = 25
# 1.7Mbps：画质与带宽的折中；B 帧关闭、零延迟。
VIDEO_BITRATE = 1_700_000
# 背景填充色（与客户端面板深底同款，RGB）：只在「还没有任何帧」时铺底。
KEY_RGB = (14, 14, 16)

# aiortc 的 H264Encoder 在构造时读取模块级 DEFAULT_BITRATE，改这里即可
# 把整条 PeerConnection 的目标码率抬上去（它还会按 codec 的 bitrate 覆盖）。
try:
    _aiortc_h264.DEFAULT_BITRATE = VIDEO_BITRATE
except Exception:  # noqa: BLE001
    pass


def fit_video_size(width: int, height: int) -> tuple[int, int]:
    """等比缩到长边 ≤ VIDEO_MAX_SIDE，宽高取偶数（H.264 宏块对齐）。"""
    scale = min(1.0, float(VIDEO_MAX_SIDE) / float(max(width, height, 1)))
    tw = max(2, int(round(width * scale / 2.0)) * 2)
    th = max(2, int(round(height * scale / 2.0)) * 2)
    return tw, th


def prepare_video_frame(frame_rgb: np.ndarray,
                        size: tuple[int, int] | None = None) -> np.ndarray:
    """原始 RGB 帧 → 视频输出尺寸的连续 RGB 数组（纯缩放，无编解码）。"""
    h, w = frame_rgb.shape[:2]
    tw, th = size or fit_video_size(w, h)
    if (tw, th) != (w, h):
        frame_rgb = cv2.resize(frame_rgb, (tw, th), interpolation=cv2.INTER_AREA)
    return np.ascontiguousarray(frame_rgb)


class MediaHub:
    """最新一帧的广播点：推帧管线 publish，WebRTC 轨道按需取最新帧。

    只保留「最新」是刻意的：WebRTC 侧掉帧由 RTP 自己处理，队列积压只会
    让口型越来越迟。
    """

    def __init__(self) -> None:
        self._seq = 0
        self._frame: np.ndarray | None = None
        self._key: tuple[int, int, int] | None = None
        self._subscribers = 0
        self._waiters: list[asyncio.Future] = []
        # 视频输出尺寸的帧只准备一次，多个 peer 共享（见 prepared）。
        self._prepared_seq = -1
        self._prepared: np.ndarray | None = None
        self._prep_lock = threading.Lock()

    # ── 供推帧管线调用（事件循环线程）──
    def publish(self, utterance_id: int, idx: int, ts_ms: int,
                frame: np.ndarray) -> None:
        key = (utterance_id, idx, ts_ms)
        if key == self._key:
            return          # 多客户端重复下发同一帧：只记一次
        self._key = key
        self._seq += 1
        self._frame = frame
        if self._waiters:
            for fut in self._waiters:
                if not fut.done():
                    fut.set_result(self._seq)
            self._waiters.clear()

    def latest(self) -> tuple[int, np.ndarray | None]:
        return self._seq, self._frame

    def prepared(self) -> tuple[int, np.ndarray | None]:
        """返回（当前 seq，已缩到视频输出尺寸的 RGB 帧）。

        多个 peer 的轨道共用这一次缩放：同一帧只 resize 一次，
        后续 peer 直接拿缓存；新帧到来时才重算（懒转换，没人看的帧不花 CPU）。
        """
        with self._prep_lock:
            if self._frame is None:
                return self._seq, None
            if self._prepared_seq != self._seq:
                h, w = self._frame.shape[:2]
                self._prepared = prepare_video_frame(
                    self._frame, fit_video_size(w, h))
                self._prepared_seq = self._seq
            return self._prepared_seq, self._prepared

    # ── 供 WebRTC 轨道使用 ──
    def add_subscriber(self) -> None:
        self._subscribers += 1

    def remove_subscriber(self) -> None:
        self._subscribers = max(0, self._subscribers - 1)

    def has_subscribers(self) -> bool:
        return self._subscribers > 0

    async def wait_change(self, last_seq: int, timeout: float) -> int:
        if self._seq != last_seq:
            return self._seq
        fut = asyncio.get_running_loop().create_future()
        self._waiters.append(fut)
        try:
            await asyncio.wait_for(fut, timeout)
        except asyncio.TimeoutError:
            pass
        finally:
            if fut in self._waiters:
                self._waiters.remove(fut)
        return self._seq


class _AvatarVideoTrack(MediaStreamTrack):
    """把 MediaHub 的最新原始帧转成 av.VideoFrame，恒定 25fps。

    渲染管线本身可能低于 25fps（单帧 40~100ms），这里按 25fps 重复最新帧，
    保持 RTP 时间轴连续——重复帧被编码器压成极小的 P 帧，几乎不占带宽。
    """

    kind = "video"

    def __init__(self, hub: MediaHub):
        super().__init__()
        self._hub = hub
        self._frame: av.VideoFrame | None = None
        self._seq = -1
        self._n = 0
        self._t0 = time.monotonic()
        self._convert_ms = 0.0
        self._convert_count = 0

    # 在 executor 里跑：取共享缩放帧 + RGB 直转 VideoFrame
    def _convert(self) -> tuple[int, av.VideoFrame | None]:
        t0 = time.monotonic()
        seq, rgb = self._hub.prepared()
        if rgb is None:
            return seq, None
        frame = av.VideoFrame.from_ndarray(rgb, format="rgb24")
        self._convert_ms += (time.monotonic() - t0) * 1000.0
        self._convert_count += 1
        if self._convert_count % 250 == 0:
            print(f"[webrtc] 单帧转换均 {self._convert_ms / self._convert_count:.1f}ms",
                  flush=True)
            self._convert_ms = 0.0
            self._convert_count = 0
        return seq, frame

    async def recv(self) -> av.VideoFrame:
        loop = asyncio.get_running_loop()
        # 25fps 恒定节拍（pts 即帧序号）。落后时负数 sleep 直接跳过，自动追赶。
        target = self._t0 + self._n / VIDEO_FPS
        delay = target - time.monotonic()
        if delay > 0:
            await asyncio.sleep(delay)
        # 没有新帧就等一小会儿（最多半个帧周期），避免空转和堆积延迟。
        await self._hub.wait_change(self._seq, 0.5 / VIDEO_FPS)
        self._n += 1

        seq, has_frame = self._hub.latest()
        if has_frame is not None and seq != self._seq:
            try:
                seq, frame = await loop.run_in_executor(None, self._convert)
                if frame is not None:
                    self._frame = frame
                    self._seq = seq
            except Exception:  # noqa: BLE001
                traceback.print_exc()
        if self._frame is None:
            # 服务尚未产出任何帧：铺一帧面板底色，保证 RTP 时间轴不断。
            rgb = np.zeros((512, 512, 3), np.uint8)
            rgb[:, :] = KEY_RGB
            self._frame = av.VideoFrame.from_ndarray(rgb, format="rgb24")

        frame = self._frame
        frame.pts = self._n
        frame.time_base = Fraction(1, VIDEO_FPS)
        return frame

    def stop(self) -> None:
        super().stop()
        self._frame = None


class WebRTCOut:
    """WebRTC 出口：一个 HTTP 信令入口 + 多 PeerConnection 管理。"""

    def __init__(self, hub: MediaHub):
        self.hub = hub
        self.peers: dict[int, RTCPeerConnection] = {}
        self._next_id = 0

    async def handle_offer(self, sdp: str, type_: str) -> dict:
        self._next_id += 1
        peer_id = self._next_id
        # 局域网直连：不配 STUN/TURN（公网 NAT 才需要）。
        pc = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        self.peers[peer_id] = pc
        self.hub.add_subscriber()

        @pc.on("connectionstatechange")
        async def _on_state() -> None:
            if pc.connectionState in ("failed", "closed", "disconnected"):
                await self._close(peer_id)

        track = _AvatarVideoTrack(self.hub)
        pc.addTrack(track)

        await pc.setRemoteDescription(RTCSessionDescription(sdp=sdp, type=type_))
        answer = await pc.createAnswer()
        await pc.setLocalDescription(answer)
        # 非 trickle：等 host candidate 收齐再一次性回给客户端。
        deadline = time.monotonic() + 5.0
        while pc.iceGatheringState != "complete" and time.monotonic() < deadline:
            await asyncio.sleep(0.05)
        print(f"[webrtc] peer {peer_id} 已建立，在线 {len(self.peers)}", flush=True)
        return {
            "type": pc.localDescription.type,
            "sdp": pc.localDescription.sdp,
            "peer_id": peer_id,
            "fps": VIDEO_FPS,
        }

    async def _close(self, peer_id: int) -> None:
        pc = self.peers.pop(peer_id, None)
        if pc is None:
            return
        self.hub.remove_subscriber()
        try:
            await pc.close()
        except Exception:  # noqa: BLE001
            pass
        print(f"[webrtc] peer {peer_id} 已断开，在线 {len(self.peers)}", flush=True)

    async def close_all(self) -> None:
        for peer_id in list(self.peers):
            await self._close(peer_id)
