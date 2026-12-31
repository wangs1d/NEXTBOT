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
import "dart:math" as math;
import "dart:typed_data";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter_webrtc/flutter_webrtc.dart";

import "../../core/config/api_config.dart";
import "../../core/services/digital_human_avatar_api.dart";
import "../../core/services/digital_human_avatar_store.dart";
import "../../core/services/digital_human_local_matte.dart";
import "../../core/services/digital_human_service_gate.dart";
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
/// 没有 JPEG 回退：建连失败就保持静态兜底图，并按指数退避重试（2s → 30s），
/// 避免「看起来在用 WebRTC、其实还在偷偷吃 JPEG 带宽」。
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

  /// 平台是否支持实时数字人（测试可关）。
  static bool _platformEnabled = Platform.isWindows || Platform.isAndroid;

  /// 实时数字人总开关：平台支持 **且** 本机确实配置了数字人服务。
  ///
  /// 手机端曾经在没烤入数字人地址时也强行连接（回落到 10.0.2.2:8765），
  /// 服务没开就每 2s 无限重连，白白拖慢整机网络与 UI。没有可用地址时
  /// 直接不建连，保持静态形象即可。
  static bool get globallyEnabled =>
      _platformEnabled && ApiConfig.digitalHumanEnabled;

  static set globallyEnabled(bool value) => _platformEnabled = value;

  @override
  State<DigitalHumanRtcView> createState() => _DigitalHumanRtcViewState();
}

class _DigitalHumanRtcViewState extends State<DigitalHumanRtcView>
    with WidgetsBindingObserver {
  static const Duration _retryBase = Duration(seconds: 2);
  static const Duration _retryMax = Duration(seconds: 30);
  static const Duration _healthTimeout = Duration(seconds: 2);
  static const Duration _connectTimeout = Duration(seconds: 5);
  static const Duration _offerTimeout = Duration(seconds: 10);

  final RTCVideoRenderer _renderer = RTCVideoRenderer();
  RTCPeerConnection? _pc;
  WebSocket? _control;
  Timer? _retryTimer;
  bool _disposed = false;
  bool _starting = false;
  bool _rendererReady = false;
  bool _live = false;
  bool _foreground = true;
  // 连续失败次数：只在成功连上后归零，用来做指数退避。服务没开时
  // 从 2s 逐步退到 30s，避免每 2s 一次建 WebRTC 连接把手机拖垮。
  int _failures = 0;
  // 人物蒙版：服务端注册时算好并缓存，客户端只在 rev 变化时拉一次。
  // 视频层用 ShaderMask(dstIn) 按这张蒙版抠像——不逐帧重抠、不做色键。
  ui.Image? _mask;
  int _maskRev = -1;
  // 数字人服务按需生命周期闸门（2026-12-29）：本视图在前台时占一个使用名额，
  // 挂载 → 通知后端 ensure 拉起；关闭/退后台 → release 释放 8765 端口。
  bool _gateHeld = false;
  DateTime? _gateAcquiredAt;

  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    // 首帧到达后 renderer 的宽高才会从 0 变成真实尺寸：用这个信号决定
    // 何时真正切到实时层（见 [_syncLiveActive]）。
    _renderer.addListener(_handleRendererChanged);
    _acquireGate();
    unawaited(_start());
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    _renderer.removeListener(_handleRendererChanged);
    _disposed = true;
    _releaseGate();
    _retryTimer?.cancel();
    unawaited(_teardown());
    unawaited(_renderer.dispose());
    _mask?.dispose();
    super.dispose();
  }

  /// 占用数字人服务的使用名额（幂等，按视图实例各持一份）。
  void _acquireGate() {
    if (_gateHeld || !DigitalHumanRtcView.globallyEnabled) return;
    _gateHeld = true;
    _gateAcquiredAt = DateTime.now();
    DigitalHumanServiceGate.acquire();
  }

  /// 释放使用名额；最后一个使用者释放时后端停止服务、释放所有端口。
  void _releaseGate() {
    if (!_gateHeld) return;
    _gateHeld = false;
    _gateAcquiredAt = null;
    DigitalHumanServiceGate.release();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final bool foreground = state == AppLifecycleState.resumed;
    if (_foreground == foreground) return;
    _foreground = foreground;
    if (!foreground) {
      // 退到后台/关闭：不再占用数字人服务，释放端口；也不继续重试。
      _releaseGate();
      _retryTimer?.cancel();
      _retryTimer = null;
      return;
    }
    _acquireGate();
    if (!_live && !_starting) {
      _retryTimer?.cancel();
      _retryTimer = Timer(Duration.zero, () => unawaited(_start()));
    }
  }

  String get _httpBase => ApiConfig.digitalHumanBase;

  String get _wsUrl {
    final String base = _httpBase
        .replaceFirst("https://", "wss://")
        .replaceFirst("http://", "ws://");
    return "$base/ws?media=rtc";
  }

  void _setLive(bool value) {
    if (value) _failures = 0;
    if (_live == value) return;
    _live = value;
    _syncLiveActive();
    if (mounted) setState(() {});
  }

  void _handleRendererChanged() {
    _syncLiveActive();
  }

  /// 只有「连接在、蒙版到位、且视频真的出了第一帧」才算实时层可显示。
  ///
  /// 之前一连上连接就把 `liveActive` 置 true，而蒙版/首帧还没到，外层静态
  /// 兜底图被立刻隐藏 → 圆框里只剩背景（用户看到的「中间一个黑影」），
  /// 等蒙版和图都到位后才突然出现实时形象。现在把切换时机推迟到首帧，
  /// 并配合外层的透明度过渡（见 DigitalHumanAvatarVisual）。
  void _syncLiveActive() {
    if (_disposed) return;
    final bool active = _live &&
        _mask != null &&
        _renderer.value.width > 0 &&
        _renderer.value.height > 0;
    final ValueNotifier<bool>? notifier = widget.liveActive;
    if (notifier != null && notifier.value != active) {
      notifier.value = active;
    }
  }

  Future<void> _start() async {
    if (_disposed || _starting || !_foreground) return;
    if (!ApiConfig.digitalHumanEnabled) return;
    _starting = true;
    bool engineLoading = false;
    bool warmingUp = false;
    if (_gateHeld) {
      // 按需拉起：服务没在跑时后端 ensure 会立即 spawn（隐藏窗口），首次加载
      // 约 15–20s，期间按 quick 短间隔重试探活；本地头像也在服务起来后补推。
      unawaited(DigitalHumanServiceGate.ensure());
      unawaited(DigitalHumanAvatarSync.ensure());
    }
    try {
      // 先探活再建 WebRTC：服务没开时只付一次 HTTP 探测的成本，
      // 不再创建 PeerConnection / ICE 收集。
      final ({bool reachable, bool ready}) probe = await _probeService();
      if (!probe.reachable) {
        final DateTime? acquiredAt = _gateAcquiredAt;
        warmingUp = _gateHeld &&
            acquiredAt != null &&
            DateTime.now().difference(acquiredAt) < const Duration(seconds: 45);
        throw StateError(warmingUp ? "数字人服务启动中" : "数字人服务不可达");
      }
      if (!probe.ready) {
        // 服务在、引擎还在加载：保持 2s 短间隔，别退到 30s 让形象迟到。
        engineLoading = true;
        throw StateError("数字人引擎加载中");
      }
      if (!_rendererReady) {
        await _renderer.initialize();
        _rendererReady = true;
      }
      await _openControl();
      if (_control == null) {
        throw StateError("数字人控制通道未就绪");
      }
      await _openPeer();
      _failures = 0;
    } catch (error) {
      debugPrint("[dh-rtc] 建连失败: $error");
      await _teardown();
      _scheduleRetry(quick: engineLoading || warmingUp);
    } finally {
      _starting = false;
    }
  }

  /// 指数退避：2s → 4s → 8s → 16s → 30s 封顶；连上后由 [_setLive] 归零。
  /// [quick] 用于「服务在、引擎加载中」：保持 2s 短间隔，不计入失败次数。
  void _scheduleRetry({bool quick = false}) {
    if (_disposed || !_foreground) return;
    _retryTimer?.cancel();
    if (quick) {
      _failures = 0;
      _retryTimer = Timer(_retryBase, () => unawaited(_start()));
      return;
    }
    final int shift = math.min(_failures, 4);
    final Duration delay = Duration(
      milliseconds: math.min(
        _retryMax.inMilliseconds,
        _retryBase.inMilliseconds * (1 << shift),
      ),
    );
    _failures = shift + 1;
    _retryTimer = Timer(delay, () => unawaited(_start()));
  }

  /// 探活：reachable = 服务进程在；ready = 引擎已可出帧。
  Future<({bool reachable, bool ready})> _probeService() async {
    final HttpClient client = HttpClient()..connectionTimeout = _healthTimeout;
    try {
      final HttpClientRequest request =
          await client.getUrl(Uri.parse("$_httpBase/api/health"));
      final HttpClientResponse response =
          await request.close().timeout(_healthTimeout);
      final String body = await response.transform(utf8.decoder).join();
      if (response.statusCode != 200) {
        return (reachable: false, ready: false);
      }
      final Object? data = jsonDecode(body);
      final Object? engine = data is Map ? data["engine"] : null;
      return (
        reachable: true,
        ready: engine is Map && engine["ready"] == true,
      );
    } catch (_) {
      return (reachable: false, ready: false);
    } finally {
      client.close(force: true);
    }
  }

  Future<void> _openControl() async {
    final WebSocket socket =
        await WebSocket.connect(_wsUrl).timeout(_connectTimeout);
    if (_disposed) {
      await socket.close();
      return;
    }
    _control = socket;
    socket.listen(_handleJson, onError: (_) {}, onDone: () {
      _control = null;
    });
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
        //
        // 2026-12-05 双端自动同步：先对账服务端当前头像（手机换过或电脑
        // 换过，两端最终都以服务端为准），再拉 cutout / 蒙版——顺序不能
        // 反，否则会用旧头像的抠图去配新原图。
        unawaited(_handleReady(msg["mask_rev"]));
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
    // 旧蒙版只属于旧人：新视频上来之前先丢弃，避免「新人物 × 旧蒙版」的
    // 重影（即使新蒙版这一次没拉到，也宁可回退静态 cutout，不叠错图）。
    _dropMask();
    await _syncCutout(maskRev: _parseRev(maskRev), force: true);
    unawaited(DigitalHumanLocalMatte.ensure());
    if (_disposed) return;
    await _syncMask(maskRev, force: true);
    if (_disposed) return;
    await _teardown();
    _setLive(false);
    _failures = 0;
    unawaited(_start());
  }

  /// WS 载荷里的 mask_rev → int（缺省/非数字返回 null）。
  static int? _parseRev(Object? rev) => rev is int ? rev : int.tryParse("$rev");

  /// 连上控制面后的固定动作：头像对账 → cutout → 蒙版。
  Future<void> _handleReady(Object? maskRev) async {
    final bool adopted = await _syncAvatarFromServer();
    if (_disposed) return;
    await _syncCutout(maskRev: _parseRev(maskRev), force: adopted);
    if (_disposed) return;
    await _syncMask(maskRev, force: adopted);
    // 服务端 cutout 没拉到时，端上抠一份兜底（服务开不开，静态层都有图）。
    unawaited(DigitalHumanLocalMatte.ensure());
  }

  /// 别处换了头像：把服务当前这张图收回本地，避免服务重启后用旧图覆盖回去。
  Future<void> _adoptServerAvatar() async {
    await _syncAvatarFromServer();
  }

  /// 服务端头像对账（2026-12-05 用户定调：手机/电脑双端自动同步）。
  ///
  /// 无论当前本地有没有头像，只要和服务端当前头像不一致就收下来：
  /// - 手机换头像 → 电脑下次连上后跟进；
  /// - 电脑换头像 → 手机下次连上后跟进；
  /// - 上一代头像由 [DigitalHumanAvatarStore.setBytes] 自动归档进本地历史。
  ///
  /// 返回是否真的换了头像。
  Future<bool> _syncAvatarFromServer() async {
    final DigitalHumanAvatarStore store = DigitalHumanAvatarStore.instance;
    await store.ready;
    if (_disposed) return false;
    final Uint8List? bytes = await _fetchServerAvatar();
    if (bytes == null || bytes.isEmpty) return false;
    return store.adoptIfChanged(bytes);
  }

  /// 拉服务端当前头像原图（内存态；服务端不落盘）。
  Future<Uint8List?> _fetchServerAvatar() async {
    try {
      final HttpClient client = HttpClient()
        ..connectionTimeout = const Duration(seconds: 5);
      final HttpClientRequest request =
          await client.getUrl(Uri.parse("$_httpBase/api/avatar"));
      final HttpClientResponse response = await request.close();
      if (_disposed || response.statusCode != 200) {
        client.close();
        return null;
      }
      final BytesBuilder builder = BytesBuilder(copy: false);
      await for (final List<int> chunk in response) {
        builder.add(chunk);
      }
      client.close();
      final Uint8List bytes = builder.takeBytes();
      return bytes.isEmpty ? null : bytes;
    } catch (_) {
      /* 服务不可达 / 无头像 */
      return null;
    }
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
      _syncLiveActive();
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
    final Map<String, dynamic> answer =
        await _postOffer(sdp).timeout(_offerTimeout);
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

  Future<void> _teardown() async {
    final RTCPeerConnection? pc = _pc;
    final WebSocket? control = _control;
    _pc = null;
    _control = null;
    try {
      _renderer.srcObject = null;
    } catch (_) {}
    if (control != null) {
      try {
        await control.close();
      } catch (_) {}
    }
    if (pc != null) {
      try {
        await pc.close();
      } catch (_) {}
    }
  }

  /// 丢弃当前蒙版（换头像时调用）。
  void _dropMask() {
    final ui.Image? previous = _mask;
    if (previous == null) return;
    if (mounted) {
      setState(() => _mask = null);
    } else {
      _mask = null;
    }
    _syncLiveActive();
    previous.dispose();
  }

  @override
  Widget build(BuildContext context) {
    // 蒙版没到位时不渲染视频：WebRTC 视频本身没有 alpha，直接铺上去就是
    // 一整块未抠图的画面（用户看到的「抠图没出来」）。此时交由静态 cutout
    // 兜底，蒙版拉到后自动切回实时层。
    if (!_live || _mask == null) return const SizedBox.expand();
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
