import "dart:async";
import "dart:convert";
import "dart:io"
    show
        ContentType,
        HttpClient,
        HttpClientRequest,
        HttpClientResponse,
        Platform,
        WebSocket;
import "dart:typed_data";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter_webrtc/flutter_webrtc.dart";

import "../../core/config/api_config.dart";
import "../../core/services/digital_human_avatar_store.dart";
import "../../core/services/digital_human_state_store.dart";

/// 数字人实时画面（WebRTC 版）：H.264 视频流替代 `/ws` 逐帧 JPEG。
///
/// 为什么要换：JPEG 一路 960×1280 约 32KB/帧、25fps ≈ 6.4Mbps/客户端，带宽随
/// 在线端线性放大；H.264 帧间压缩后约 1.7Mbps，且服务端不再为每个连接重复
/// 编码 JPEG。
///
/// 真透明：WebRTC 视频轨没有 alpha。服务端用人物蒙版把背景合成成纯绿幕，
/// 这里用色键矩阵抠掉绿色 → 人物之外真正透明（可叠加在任何背景上）。
///
/// 控制面仍走 `/ws?media=rtc`（只收 JSON，不收帧）：拿 ready 快照、蒙版版本、
/// 头像切换与 FSM 状态；断线后 RTC 自己重连。
///
/// 没有 JPEG 回退：建连失败就保持静态兜底图（并每 2s 重试），避免「看起来
/// 在用 WebRTC、其实还在偷偷吃 JPEG 带宽」。
class DigitalHumanRtcView extends StatefulWidget {
  const DigitalHumanRtcView({
    super.key,
    this.fit = BoxFit.cover,
    this.alignment = Alignment.topCenter,
    this.liveActive,
  });

  final BoxFit fit;
  final Alignment alignment;
  final ValueNotifier<bool>? liveActive;

  /// 实时数字人总开关：桌面/手机都接本地 Ditto 服务（同 WiFi 直连）。
  static bool globallyEnabled = Platform.isWindows || Platform.isAndroid;

  @override
  State<DigitalHumanRtcView> createState() => _DigitalHumanRtcViewState();
}

class _DigitalHumanRtcViewState extends State<DigitalHumanRtcView> {
  static const Duration _retryDelay = Duration(seconds: 2);

  final RTCVideoRenderer _renderer = RTCVideoRenderer();
  RTCPeerConnection? _pc;
  WebSocket? _control;
  Timer? _retryTimer;
  bool _disposed = false;
  bool _starting = false;
  bool _rendererReady = false;
  bool _live = false;
  // 人物蒙版：服务端注册时算好并缓存，客户端只在 rev 变化时拉一次。
  // 视频层用 ShaderMask(dstIn) 按这张蒙版抠像——不逐帧重抠、不做色键。
  ui.Image? _mask;
  int _maskRev = -1;

  @override
  void initState() {
    super.initState();
    unawaited(_start());
  }

  @override
  void dispose() {
    _disposed = true;
    _retryTimer?.cancel();
    _teardown();
    unawaited(_renderer.dispose());
    _mask?.dispose();
    super.dispose();
  }

  String get _httpBase => ApiConfig.digitalHumanBase;

  String get _wsUrl {
    final String base = _httpBase
        .replaceFirst("https://", "wss://")
        .replaceFirst("http://", "ws://");
    return "$base/ws?media=rtc";
  }

  void _setLive(bool value) {
    if (_live == value) return;
    _live = value;
    widget.liveActive?.value = value;
    if (mounted) setState(() {});
  }

  Future<void> _start() async {
    if (_disposed || _starting) return;
    _starting = true;
    try {
      if (!_rendererReady) {
        await _renderer.initialize();
        _rendererReady = true;
      }
      await _openControl();
      await _openPeer();
    } catch (error) {
      debugPrint("[dh-rtc] 建连失败，2s 后重试: $error");
      _teardown();
      _scheduleRetry();
    } finally {
      _starting = false;
    }
  }

  void _scheduleRetry() {
    if (_disposed) return;
    _retryTimer?.cancel();
    _retryTimer = Timer(_retryDelay, () => unawaited(_start()));
  }

  Future<void> _openControl() async {
    try {
      final WebSocket socket = await WebSocket.connect(_wsUrl);
      if (_disposed) {
        socket.close();
        return;
      }
      _control = socket;
      socket.listen(_handleJson, onError: (_) {}, onDone: () {
        _control = null;
      });
    } catch (_) {
      /* 控制面由 RTC 建连结果决定是否回退 */
    }
  }

  void _handleJson(dynamic data) {
    if (data is! String) return;
    try {
      final Map<String, dynamic> msg = jsonDecode(data) as Map<String, dynamic>;
      final String type = msg["type"] as String? ?? "";
      if (type == "ready") {
        final Object? stateName = msg["state"];
        final Object? seq = msg["state_seq"];
        if (stateName is String) {
          DigitalHumanStateStore.instance
              .applySnapshot(stateName, seq is int ? seq : 0);
        }
        // 静态兜底图：服务端已把「渲染帧 × 蒙版」抠好，本地没有对应
        // 版本的 cutout 时拉一次落盘。按（原图哈希 + 蒙版 rev）双条件判新：
        // 服务端抠图管线升级重注册时原图不变、rev 变化，也要重拉。
        unawaited(_syncCutout(maskRev: _parseRev(msg["mask_rev"])));
        _syncMask(msg["mask_rev"]);
        // 本机还没有任何本地形象（比如手机第一次用）：把电脑端当前形象收下来，
        // 否则圆形/面板在没有实时帧时没有兜底图，会是一块空白。
        unawaited(_adoptAvatarIfMissing());
      } else if (type == "state_changed") {
        final Object? stateName = msg["state"];
        final Object? seq = msg["seq"];
        if (stateName is String) {
          DigitalHumanStateStore.instance
              .applyStateChanged(stateName, seq is int ? seq : 0);
        }
      } else if (type == "flush") {
        final Object? utt = msg["utterance_id"];
        if (utt is int) DigitalHumanStateStore.instance.applyFlush(utt);
      } else if (type == "avatar_changed") {
        unawaited(_handleAvatarChanged(msg["mask_rev"]));
      }
    } catch (_) {
      /* 非 JSON：忽略 */
    }
  }

  /// 头像热切换完成（2026-12-04 重影修复）。
  ///
  /// 旧实现三个动作并行发车：新蒙版先落地，而旧 RTC 连接的缓冲帧（还是
  /// 旧人的画面）继续上屏 →「新人蒙版 × 旧人视频」叠出重影，且旧连接
  /// 不清理，重影一直持续到缓冲耗尽。改为按序执行：
  /// 1. 先把新形象的静态素材收齐（服务端原图 + cutout + 新蒙版）——
  ///    静态层先换成新形象（cutout 与实时帧同构图，衔接零跳变），蒙版
  ///    也在断流前就位，重连后的第一帧不会被旧蒙版裁剪；
  /// 2. 再把整条 RTC 链路推倒重连——旧引擎渲染的缓存帧随旧连接一起
  ///    丢弃，重连后推上来的直接是新形象首帧，中间由静态层无缝兜底。
  Future<void> _handleAvatarChanged(Object? maskRev) async {
    await _adoptServerAvatar();
    if (_disposed) return;
    await _syncCutout(maskRev: _parseRev(maskRev), force: true);
    if (_disposed) return;
    await _syncMask(maskRev, force: true);
    if (_disposed) return;
    _teardown();
    _setLive(false);
    unawaited(_start());
  }

  /// WS 载荷里的 mask_rev → int（缺省/非数字返回 null）。
  static int? _parseRev(Object? rev) =>
      rev is int ? rev : int.tryParse("$rev");

  /// 别处换了头像：把服务当前这张图收回本地，避免服务重启后用旧图覆盖回去。
  Future<void> _adoptServerAvatar() async {
    try {
      final HttpClient client = HttpClient()
        ..connectionTimeout = const Duration(seconds: 5);
      final HttpClientRequest request =
          await client.getUrl(Uri.parse("$_httpBase/api/avatar"));
      final HttpClientResponse response = await request.close();
      if (_disposed || response.statusCode != 200) {
        client.close();
        return;
      }
      final BytesBuilder builder = BytesBuilder(copy: false);
      await for (final List<int> chunk in response) {
        builder.add(chunk);
      }
      client.close();
      final Uint8List bytes = builder.takeBytes();
      if (bytes.isNotEmpty) {
        await DigitalHumanAvatarStore.instance.setBytes(bytes);
      }
    } catch (_) {
      /* 服务不可达 / 无头像 */
    }
  }

  /// 本机没有自定义形象时，接管服务端当前形象（手机首次进入即与电脑端一致）。
  Future<void> _adoptAvatarIfMissing() async {
    final DigitalHumanAvatarStore store = DigitalHumanAvatarStore.instance;
    await store.ready;
    if (_disposed || store.sourceHash != null) return;
    await _adoptServerAvatar();
    if (_disposed || store.sourceHash == null) return;
    // 有了原图哈希，才谈得上「这个原图对应的抠图」——顺手把静态层拉下来。
    await _syncCutout(force: true);
  }

  /// 拉服务端「抠好的静态图」并落本地（同一原图只落一次）。
  ///
  /// 之前是客户端收帧后自己用蒙版合成 cutout；换成 WebRTC 后拿不到视频
  /// 像素，改由服务端在注册时算一次（并随注册缓存落盘）。按（原图哈希 +
  /// 蒙版 rev）双条件判新：本地没拉过、原图换图、或服务端抠图管线升级
  /// 重注册（rev 变了、原图没变）都重拉一次。2026-12-04 v3 去黑影版抠图
  /// 就属于第三种——只按哈希判新会永远用旧黑环抠图。
  Future<void> _syncCutout({bool force = false, int? maskRev}) async {
    final DigitalHumanAvatarStore store = DigitalHumanAvatarStore.instance;
    await store.ready;
    // 内置形象本身就是抠好的图，不需要服务端 cutout。
    if (store.sourceHash == null) return;
    final bool revStale = maskRev != null && store.cutoutMaskRev != maskRev;
    if (!force && !revStale && store.cutoutUpToDate) return;
    try {
      final HttpClient client = HttpClient()
        ..connectionTimeout = const Duration(seconds: 5);
      final HttpClientRequest request =
          await client.getUrl(Uri.parse("$_httpBase/api/avatar/cutout"));
      final HttpClientResponse response = await request.close();
      if (_disposed || response.statusCode != 200) {
        client.close();
        return;
      }
      final BytesBuilder builder = BytesBuilder(copy: false);
      await for (final List<int> chunk in response) {
        builder.add(chunk);
      }
      client.close();
      final Uint8List bytes = builder.takeBytes();
      if (bytes.isNotEmpty) {
        await store.setCutoutBytes(bytes, maskRev: maskRev);
      }
    } catch (_) {
      /* 服务不可达 / 无 cutout：静态兜底回落原图 */
    }
  }

  /// 拉一次人物蒙版（服务端注册时算好并持久化，rev 相同就不重复拉）。
  Future<void> _syncMask(Object? rev, {bool force = false}) async {
    final int? parsed = rev is int ? rev : int.tryParse("$rev");
    if (parsed == null) return;
    if (!force && parsed == _maskRev) return;
    try {
      final HttpClient client = HttpClient()
        ..connectionTimeout = const Duration(seconds: 5);
      final HttpClientRequest request =
          await client.getUrl(Uri.parse("$_httpBase/api/avatar/mask"));
      final HttpClientResponse response = await request.close();
      if (_disposed || response.statusCode != 200) {
        client.close();
        return;
      }
      final BytesBuilder builder = BytesBuilder(copy: false);
      await for (final List<int> chunk in response) {
        builder.add(chunk);
      }
      client.close();
      final Uint8List bytes = builder.takeBytes();
      if (bytes.isEmpty) return;
      final ui.Codec codec = await ui.instantiateImageCodec(bytes);
      final ui.FrameInfo info = await codec.getNextFrame();
      codec.dispose();
      if (_disposed) {
        info.image.dispose();
        return;
      }
      final ui.Image? previous = _mask;
      if (mounted) {
        setState(() {
          _mask = info.image;
          _maskRev = parsed;
        });
      }
      previous?.dispose();
    } catch (_) {
      /* 蒙版不可用：视频按不透明渲染（同旧行为） */
    }
  }

  Future<void> _openPeer() async {
    final RTCPeerConnection pc = await createPeerConnection(<String, dynamic>{
      "iceServers": <Map<String, dynamic>>[],
      "sdpSemantics": "unified-plan",
    });
    if (_disposed) {
      await pc.close();
      return;
    }
    _pc = pc;

    pc.onConnectionState = (RTCPeerConnectionState state) {
      debugPrint("[dh-rtc] 连接状态 $state");
      if (state == RTCPeerConnectionState.RTCPeerConnectionStateConnected) {
        _setLive(true);
      } else if (state == RTCPeerConnectionState.RTCPeerConnectionStateFailed ||
          state == RTCPeerConnectionState.RTCPeerConnectionStateDisconnected ||
          state == RTCPeerConnectionState.RTCPeerConnectionStateClosed) {
        _setLive(false);
        if (state != RTCPeerConnectionState.RTCPeerConnectionStateClosed) {
          _scheduleRetry();
        }
      }
    };

    pc.onTrack = (RTCTrackEvent event) {
      if (event.streams.isNotEmpty) {
        _renderer.srcObject = event.streams.first;
        _setLive(true);
      }
    };

    await pc.addTransceiver(
      kind: RTCRtpMediaType.RTCRtpMediaTypeVideo,
      init: RTCRtpTransceiverInit(
        direction: TransceiverDirection.RecvOnly,
      ),
    );

    final RTCSessionDescription offer = await pc.createOffer();
    await pc.setLocalDescription(offer);

    // 非 trickle：等候选收齐再一次性 POST 给服务端（局域网 host candidate）。
    final Completer<void> gathered = Completer<void>();
    pc.onIceGatheringState = (RTCIceGatheringState state) {
      if (state == RTCIceGatheringState.RTCIceGatheringStateComplete &&
          !gathered.isCompleted) {
        gathered.complete();
      }
    };
    await gathered.future.timeout(
      const Duration(seconds: 3),
      onTimeout: () {},
    );

    final RTCSessionDescription? local = await pc.getLocalDescription();
    final String? sdp = local?.sdp;
    if (sdp == null || sdp.isEmpty) {
      throw StateError("本地 SDP 为空");
    }
    final Map<String, dynamic> answer = await _postOffer(sdp);
    await pc.setRemoteDescription(RTCSessionDescription(
      answer["sdp"] as String?,
      answer["type"] as String? ?? "answer",
    ));
  }

  Future<Map<String, dynamic>> _postOffer(String sdp) async {
    final HttpClient client = HttpClient()
      ..connectionTimeout = const Duration(seconds: 8);
    try {
      final HttpClientRequest request =
          await client.postUrl(Uri.parse("$_httpBase/api/webrtc/offer"));
      request.headers.contentType = ContentType.json;
      request.write(jsonEncode(<String, dynamic>{
        "sdp": sdp,
        "type": "offer",
      }));
      final HttpClientResponse response = await request.close();
      final String body = await response.transform(utf8.decoder).join();
      if (response.statusCode != 200) {
        throw StateError("信令失败 ${response.statusCode}: $body");
      }
      return jsonDecode(body) as Map<String, dynamic>;
    } finally {
      client.close();
    }
  }

  void _teardown() {
    try {
      _pc?.close();
    } catch (_) {}
    _pc = null;
    try {
      _control?.close();
    } catch (_) {}
    _control = null;
    try {
      _renderer.srcObject = null;
    } catch (_) {}
  }

  @override
  Widget build(BuildContext context) {
    if (!_live) return const SizedBox.expand();
    return _MatteVideo(
      renderer: _renderer,
      mask: _mask,
      fit: widget.fit,
      alignment: widget.alignment,
    );
  }
}

/// 视频铺排 + 蒙版抠像（与旧 JPEG 通路同一套 dstIn 语义）。
///
/// 铺排必须复刻 `BoxFit.cover` + `Alignment.topCenter`（旧 JPEG 层的行为）：
/// RTCVideoView 只支持 contain/cover 且居中，直接用它会把人物头顶裁掉。
///
/// 抠像不用色键：WebRTC 视频不带 alpha，但服务端注册时已经把人物蒙版
/// 算好并持久化（`/api/avatar/mask`），这里用 `ShaderMask(dstIn)` 把蒙版
/// 作为 alpha 乘到视频上——跟旧帧流的 `destination-in` 完全一致，
/// 背景彻底消失、边缘不会像绿幕那样留色边，也不需要逐帧重抠。
class _MatteVideo extends StatelessWidget {
  const _MatteVideo({
    required this.renderer,
    required this.mask,
    required this.fit,
    required this.alignment,
  });

  final RTCVideoRenderer renderer;
  final ui.Image? mask;
  final BoxFit fit;
  final Alignment alignment;

  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder<RTCVideoValue>(
      valueListenable: renderer,
      builder: (BuildContext context, RTCVideoValue value, _) {
        final double vw = value.width.toDouble();
        final double vh = value.height.toDouble();
        if (vw <= 0 || vh <= 0) return const SizedBox.expand();
        return LayoutBuilder(
          builder: (BuildContext context, BoxConstraints constraints) {
            final double cw = constraints.maxWidth;
            final double ch = constraints.maxHeight;
            final bool cover = fit == BoxFit.cover;
            final double sx = cw / vw;
            final double sy = ch / vh;
            final double scale =
                cover ? (sx > sy ? sx : sy) : (sx < sy ? sx : sy);
            final double w = vw * scale;
            final double h = vh * scale;
            final double left = (cw - w) / 2;
            double top = 0;
            if (alignment == Alignment.center) {
              top = (ch - h) / 2;
            } else if (alignment == Alignment.bottomCenter) {
              top = ch - h;
            }
            Widget video = RTCVideoView(
              renderer,
              objectFit: RTCVideoViewObjectFit.RTCVideoViewObjectFitContain,
              mirror: false,
              filterQuality: FilterQuality.medium,
            );
            final ui.Image? m = mask;
            if (m != null) {
              video = ShaderMask(
                blendMode: BlendMode.dstIn,
                shaderCallback: (Rect bounds) => ImageShader(
                  m,
                  TileMode.clamp,
                  TileMode.clamp,
                  Matrix4.diagonal3Values(
                    bounds.width / m.width,
                    bounds.height / m.height,
                    1,
                  ).storage,
                  filterQuality: FilterQuality.medium,
                ),
                child: video,
              );
            }
            return ClipRect(
              child: Stack(
                clipBehavior: Clip.hardEdge,
                children: <Widget>[
                  Positioned(
                    left: left,
                    top: top,
                    width: w,
                    height: h,
                    child: video,
                  ),
                ],
              ),
            );
          },
        );
      },
    );
  }
}
