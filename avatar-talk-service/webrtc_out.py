"""WebRTC 视频出口（替换 /ws 的逐帧 JPEG 下行）。

为什么需要：
`/ws` 每帧发一张 960×1280 JPEG（约 32KB × 25fps ≈ 6.4Mbps/连接），带宽随
在线客户端线性放大，服务端每帧还要付一次 JPEG 编码。这里把同一批已渲染帧
改走 H.264/WebRTC（约 1.7Mbps，带帧间压缩），并复用 aiortc 的 RTP 打包。

设计要点：
- **不做二次渲染**：帧源就是现有管线产出的 JPEG（空闲池 / 说话帧），本模块
  只做「解码 → 合成幕布 → 编码」，不占 GPU，跑在独立线程。
- **真透明**：WebRTC 视频不带 alpha。服务端用人物蒙版把背景合成成纯绿幕，
  客户端（Flutter）用 ColorFilter 抠像后得到真正的透明人物；浏览器页面
  仍可继续用静态蒙版 dstIn，绿幕只出现在被裁掉的区域。
- **信号**：`POST /api/webrtc/offer` 一次性交换 SDP（非 trickle ICE）。
  局域网直连，host candidate 足够，不需要 STUN/TURN。
"""

from __future__ import annotations

import asyncio
import time
import traceback
from fractions import Fraction

import av
import cv2
import numpy as np
from aiortc import RTCConfiguration, RTCPeerConnection, RTCSessionDescription
from aiortc.mediastreams import MediaStreamTrack
import aiortc.codecs.h264 as _aiortc_h264

# 视频输出尺寸：渲染帧本身是 decoder 的方形裁剪区（512×512），按原比例缩放、
# 长边不超过 720（H.264 level 3.1 的宏块上限内）。不做非等比拉伸——那会把
# 人物压扁，旧 JPEG 通路靠客户端 cover 裁切保比例，这里同样只等比缩放。
VIDEO_MAX_SIDE = 720
VIDEO_FPS = 25
# 1.7Mbps：画质与带宽的折中（原 JPEG 约 6.4Mbps）；B 帧关闭、零延迟。
VIDEO_BITRATE = 1_700_000
# 背景填充色（与客户端面板深底同款，RGB）：只在「还没有任何帧」时铺底。
KEY_RGB = (14, 14, 16)

# aiortc 的 H264Encoder 在构造时读取模块级 DEFAULT_BITRATE，改这里即可
# 把整条 PeerConnection 的目标码率抬上去（它还会按 codec 的 bitrate 覆盖）。
try:
    _aiortc_h264.DEFAULT_BITRATE = VIDEO_BITRATE
except Exception:  # noqa: BLE001
    pass


class MediaHub:
    """最新一帧的广播点：推帧管线 publish，WebRTC 轨道按需取最新帧。

    只保留「最新」是刻意的：WebRTC 侧掉帧由 RTP 自己处理，队列积压只会
    让口型越来越迟；与旧 JPEG 客户端「只追最新」的策略一致。
    """

    def __init__(self) -> None:
        self._seq = 0
        self._jpeg: bytes | None = None
        self._idle = True
        self._key: tuple[int, int, int] | None = None
        self._subscribers = 0
        self._waiters: list[asyncio.Future] = []

    # ── 供推帧管线调用（事件循环线程）──
    def publish(self, utterance_id: int, idx: int, ts_ms: int, jpeg: bytes) -> None:
        key = (utterance_id, idx, ts_ms)
        if key == self._key:
            return          # 多客户端重复下发同一帧：只记一次
        self._key = key
        self._seq += 1
        self._jpeg = jpeg
        self._idle = utterance_id == 0 or ts_ms == 0xFFFF
        if self._waiters:
            for fut in self._waiters:
                if not fut.done():
                    fut.set_result(self._seq)
            self._waiters.clear()

    def latest(self) -> tuple[int, bytes | None]:
        return self._seq, self._jpeg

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
    """把 MediaHub 的最新 JPEG 转成 H.264 可用的 av.VideoFrame，恒定 25fps。

    渲染管线本身约 10fps（单帧 100ms），这里按 25fps 重复最新帧，保持
    RTP 时间轴连续——重复帧被编码器压成极小的 P 帧，几乎不占带宽。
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

    # 在 executor 里跑：解码 + 缩放 + 幕布合成（约 8~12ms）
    def _convert(self, jpeg: bytes) -> av.VideoFrame:
        t0 = time.monotonic()
        arr = np.frombuffer(jpeg, dtype=np.uint8)
        bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
        if bgr is None:
            raise ValueError("bad jpeg")
        h, w = bgr.shape[:2]
        scale = min(1.0, float(VIDEO_MAX_SIDE) / float(max(h, w)))
        tw = max(2, int(round(w * scale / 2.0)) * 2)
        th = max(2, int(round(h * scale / 2.0)) * 2)
        if (tw, th) != (w, h):
            bgr = cv2.resize(bgr, (tw, th), interpolation=cv2.INTER_AREA)

        # 不做任何前景/背景合成：视频只负责「会动的画面」，透明由客户端用
        # 服务端一次算好并缓存的静态蒙版（/api/avatar/mask）做 dstIn 抠像。
        # 早期版本在服务端合成绿幕再让客户端色键，H.264 色度下采样会在人物
        # 边缘留一圈绿边；蒙版路线与旧 JPEG 通路的观感完全一致。
        rgb = cv2.cvtColor(bgr, cv2.COLOR_BGR2RGB)
        frame = av.VideoFrame.from_ndarray(rgb, format="rgb24")
        self._convert_ms += (time.monotonic() - t0) * 1000.0
        self._convert_count += 1
        if self._convert_count % 250 == 0:
            print(f"[webrtc] 单帧转换均 {self._convert_ms / self._convert_count:.1f}ms",
                  flush=True)
            self._convert_ms = 0.0
            self._convert_count = 0
        return frame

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

        seq, jpeg = self._hub.latest()
        if jpeg is not None and seq != self._seq:
            try:
                self._frame = await loop.run_in_executor(None, self._convert, jpeg)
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
