import "dart:async";
import "dart:convert";
import "dart:io"
    show HttpClient, HttpClientRequest, HttpClientResponse, Platform, WebSocket;
import "dart:typed_data";
import "dart:ui" as ui;

import "package:flutter/material.dart";

import "../../core/config/api_config.dart";
import "../../core/services/digital_human_avatar_api.dart";
import "../../core/services/digital_human_avatar_store.dart";
import "../../core/services/digital_human_state_store.dart";

/// 数字人实时画面：直连本地 avatar-talk-service 的 WebSocket 逐帧推流。
///
/// 协议（与 `avatar-talk-service/static/index.html` 一致，v2）：
/// - 文本帧：JSON 控制消息（`ready` / `state_changed` / `flush` /
///   `avatar_changed` / `error` …）；
/// - 二进制帧：`<uint32 utterance_id LE><uint32 idx LE><uint32 ts LE>`
///   12 字节头 + JPEG；`utterance_id == 0` 或 `ts == 0xFFFF` 为空闲微动帧
///   （呼吸/眨眼），其余为说话同步帧。
///
/// 渲染策略：只画「最新一帧」（解码完上一帧才收下一帧，落后的直接丢弃），
/// 不做音频同步播放——头像是常驻微动画面，不是播放器。
/// barge-in：`flush` 后旧会话号以下的说话帧直接丢弃，防止打断后闪回旧口型。
/// 断线自动重连；10s 收不到任何帧视为连接假死，强制重连。
class DigitalHumanLiveView extends StatefulWidget {
  const DigitalHumanLiveView({
    super.key,
    this.fit = BoxFit.cover,
    this.alignment = Alignment.topCenter,
    this.liveActive,
  });

  /// 测试 / 无服务场景开关：false 时视觉组件直接只用静态兜底图。
  ///
  /// 数字人实时服务暂时只在电脑端上线（2026-11-28）：手机端不连 8765，
  /// 也就不会因为没烤入 DIGITAL_HUMAN_BASE_URL 而在运行期报错。
  static bool globallyEnabled = Platform.isWindows;

  final BoxFit fit;
  final Alignment alignment;

  /// 实时帧是否在画（true=有帧，false=断流/无帧）。宿主据此决定
  /// 是否显示静态兜底层——背景透明化后实时层会透出底下的东西。
  final ValueNotifier<bool>? liveActive;

  @override
  State<DigitalHumanLiveView> createState() => _DigitalHumanLiveViewState();
}

class _DigitalHumanLiveViewState extends State<DigitalHumanLiveView> {
  static const Duration _reconnectDelay = Duration(seconds: 2);
  static const Duration _staleTimeout = Duration(seconds: 10);

  WebSocket? _socket;
  StreamSubscription<dynamic>? _subscription;
  Timer? _reconnectTimer;
  Timer? _staleTimer;
  bool _disposed = false;
  bool _decoding = false;
  bool _maskFetching = false;

  ui.Image? _frame;
  // 人物 alpha 蒙版（背景透明化）：按 mask_rev 增量拉取一次，逐帧 dstIn 合成
  ui.Image? _mask;
  int _maskRev = -1;

  String get _wsUrl {
    final String base = ApiConfig.digitalHumanBase;
    final String wsBase = base
        .replaceFirst("https://", "wss://")
        .replaceFirst("http://", "ws://");
    return "$wsBase/ws";
  }

  @override
  void initState() {
    super.initState();
    _connect();
  }

  @override
  void dispose() {
    _disposed = true;
    _reconnectTimer?.cancel();
    _staleTimer?.cancel();
    _subscription?.cancel();
    try {
      _socket?.close();
    } catch (_) {
      /* 已断开 */
    }
    _frame?.dispose();
    _mask?.dispose();
    super.dispose();
  }

  void _scheduleReconnect() {
    if (_disposed) return;
    _reconnectTimer?.cancel();
    // 断线即作废蒙版版本号：对端可能是重启过的新服务进程（mask_rev 重新
    // 从 1 计数），按「rev 相同就跳过」会把旧蒙版永久留在手上。
    _maskRev = -1;
    _reconnectTimer = Timer(_reconnectDelay, _connect);
  }

  Future<void> _connect() async {
    if (_disposed) return;
    try {
      final WebSocket socket = await WebSocket.connect(_wsUrl);
      if (_disposed) {
        socket.close();
        return;
      }
      _socket = socket;
      _armStaleWatchdog();
      _subscription = socket.listen(
        (dynamic data) {
          if (data is String) {
            _handleJson(data);
          } else if (data is Uint8List) {
            _handleBinary(data);
          } else if (data is List<int>) {
            _handleBinary(Uint8List.fromList(data));
          }
        },
        onError: (Object _) => _scheduleReconnect(),
        onDone: () {
          if (_disposed) return;
          _subscription = null;
          _socket = null;
          _scheduleReconnect();
        },
      );
    } catch (_) {
      // 服务未就绪 / 引擎加载中：静默重试，父组件的静态兜底图继续显示。
      _scheduleReconnect();
    }
  }

  /// 服务端会把「发不出去帧」的连接直接丢弃；本地场景下若 10s 无帧，
  /// 视为连接假死（窗口休眠唤醒、引擎重载等），强制重建。
  void _armStaleWatchdog() {
    _staleTimer?.cancel();
    _staleTimer = Timer(_staleTimeout, () {
      if (_disposed) return;
      _subscription?.cancel();
      _subscription = null;
      try {
        _socket?.close();
      } catch (_) {
        /* ignore */
      }
      _socket = null;
      _scheduleReconnect();
    });
  }

  void _handleJson(String raw) {
    try {
      final Map<String, dynamic> msg =
          jsonDecode(raw) as Map<String, dynamic>;
      final String type = msg["type"] as String? ?? "";
      if (type == "avatar_changed") {
        // 头像热切换：旧帧作废，等下一帧新画面。
        if (mounted) setState(() => _frame = null);
        widget.liveActive?.value = false;
        _maybeFetchMask(msg["mask_rev"]);
        // 头像可能是**别的入口**换的（调试页 8765 / 另一窗口 / 服务端热切换）：
        // 把服务当前这张图收回本地，否则本地静态兜底还是旧脸，且服务重启后
        // DigitalHumanAvatarSync 会用旧图把刚换的形象覆盖回去。
        unawaited(_adoptServerAvatar());
      } else if (type == "ready") {
        _maybeFetchMask(msg["mask_rev"]);
        // 状态快照对齐：重连后直接采用服务端当前状态
        final Object? stateName = msg["state"];
        final Object? stateSeq = msg["state_seq"];
        if (stateName is String) {
          DigitalHumanStateStore.instance.applySnapshot(
            stateName, stateSeq is int ? stateSeq : 0);
        }
      } else if (type == "state_changed") {
        // 服务端 FSM 转移：镜像到全局状态（画面仍由帧流驱动）
        final Object? stateName = msg["state"];
        final Object? stateSeq = msg["seq"];
        if (stateName is String) {
          DigitalHumanStateStore.instance.applyStateChanged(
            stateName, stateSeq is int ? stateSeq : 0);
        }
      } else if (type == "flush") {
        // barge-in：被打断会话号以下的说话帧作废（防打断后闪回旧口型）
        final Object? utt = msg["utterance_id"];
        if (utt is int) {
          DigitalHumanStateStore.instance.applyFlush(utt);
        }
      } else if (type == "error") {
        // 服务空载（后端重启后引擎/头像只在内存里，进程一换就没了）：
        // 交给统一的头像同步器把本地保存的头像补传回去。
        final String message = (msg["message"] ?? "").toString();
        if (message.contains("引擎未就绪")) {
          unawaited(DigitalHumanAvatarSync.ensure());
        }
      }
    } catch (_) {
      /* 非 JSON 控制消息，忽略 */
    }
  }

  void _maybeFetchMask(Object? rev) {
    final int? parsed = rev is int ? rev : int.tryParse("$rev");
    if (parsed == null || parsed == _maskRev) return;
    _maskFetching = true;
    unawaited(_fetchMask(parsed));
  }

  /// 把服务当前的数字人头像收回本地（本地文件 = 项目里「记住的形象」）。
  ///
  /// 为什么需要：`avatar_changed` 只告诉你「服务换脸了」，不告诉你是谁换的。
  /// 调试页（8765）或另一台窗口换头像时，本地文件还停在旧图：
  /// ① 断流时静态兜底显示旧脸；② 服务重启后 [DigitalHumanAvatarSync] 会拿
  /// 本地旧图覆盖刚换上的形象。收一次服务图就两边一致了。
  Future<void> _adoptServerAvatar() async {
    try {
      final HttpClient client = HttpClient()
        ..connectionTimeout = const Duration(seconds: 5);
      final HttpClientRequest request = await client
          .getUrl(Uri.parse("${ApiConfig.digitalHumanBase}/api/avatar"));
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
      await DigitalHumanAvatarStore.instance.setBytes(bytes);
    } catch (_) {
      /* 服务不可达 / 无头像：保持本地现状 */
    }
  }

  /// 拉一次人物 alpha 蒙版（RGBA PNG，alpha=羽化人物区）。
  /// 404（分割不可用）时保持无蒙版 → 帧按不透明渲染，同旧行为。
  Future<void> _fetchMask(int rev) async {
    try {
      final HttpClient client = HttpClient()
        ..connectionTimeout = const Duration(seconds: 5);
      final HttpClientRequest request = await client
          .getUrl(Uri.parse("${ApiConfig.digitalHumanBase}/api/avatar/mask"));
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
      final ui.Codec codec = await ui.instantiateImageCodec(
        builder.takeBytes(),
        targetWidth: 720,
      );
      final ui.FrameInfo info = await codec.getNextFrame();
      codec.dispose();
      if (_disposed) {
        info.image.dispose();
        return;
      }
      final ui.Image? previous = _mask;
      setState(() {
        _maskRev = rev;
        _mask = info.image;
      });
      previous?.dispose();
    } catch (_) {
      /* 蒙版拉取失败：保持不透明 */
    } finally {
      _maskFetching = false;
    }
  }

  Future<void> _handleBinary(Uint8List bytes) async {
    if (_disposed || bytes.length <= 12) return;
    _armStaleWatchdog();
    // v2 帧头：<u32 utterance_id><u32 idx><u32 ts>。空闲帧（utt==0 或
    // ts==0xFFFF）直接放行；说话帧按 flush 会话号丢旧，防 barge-in 闪回。
    final ByteData header =
        ByteData.sublistView(bytes, 0, 12);
    final int utt = header.getUint32(0, Endian.little);
    final int ts = header.getUint32(8, Endian.little);
    final bool idleFrame = utt == 0 || ts == 0xFFFF;
    if (!idleFrame &&
        DigitalHumanStateStore.instance.shouldDropFrame(utt)) {
      return;
    }
    if (_decoding) return; // 上一帧还没解完：丢帧，只追最新。
    _decoding = true;
    try {
      final Uint8List jpeg = Uint8List.sublistView(bytes, 12);
      final ui.Codec codec =
          await ui.instantiateImageCodec(jpeg, targetWidth: 720);
      final ui.FrameInfo info = await codec.getNextFrame();
      codec.dispose();
      if (_disposed) {
        info.image.dispose();
        return;
      }
      final ui.Image? previous = _frame;
      if (mounted) {
        setState(() => _frame = info.image);
        widget.liveActive?.value = true;
      } else {
        info.image.dispose();
      }
      previous?.dispose();
      // 静态兜底 cutout（2026-12-01）：帧+蒙版齐了且 rev 有更新，就把
      // 「当前渲染帧 × alpha 蒙版」离屏合成为透明 PNG 落盘。面板下次打开时
      // 静态兜底显示它（与实时层同构图、同坐标系），不再先闪一张未抠图的
      // 白底原图。必须留在 _decoding==true 的 try 块内 await：合成期间新帧
      // 被丢弃，保证 info.image 不会中途被下一帧 dispose。
      if (mounted && _mask != null && !_maskFetching) {
        await _buildCutout(info.image);
      }
    } catch (_) {
      /* 坏帧丢弃 */
    } finally {
      _decoding = false;
    }
  }

  /// 离线合成透明 cutout：帧在上、蒙版以 dstIn 写入 alpha（与
  /// [_MatteFramePainter] 同一套合成语义），编码 PNG 落本地 store。
  ///
  /// 只抠一次（2026-12-01 用户定调）：store 按原图内容哈希判定 up-to-date，
  /// 原图没变（含 App/服务重启、蒙版 rev 重排）就命中已落盘文件，不再合成。
  /// 失败静默：下一帧会再触发，不影响实时渲染。
  Future<void> _buildCutout(ui.Image frame) async {
    final ui.Image? mask = _mask;
    final DigitalHumanAvatarStore store = DigitalHumanAvatarStore.instance;
    if (mask == null || _disposed) return;
    // 没换过头像：内置形象本就是抠图，无需合成。
    if (store.sourceHash == null) return;
    // 抠过一次且原图没变：直接命中持久化的 cutout，永不重抠。
    if (store.cutoutUpToDate) return;
    try {
      final ui.PictureRecorder recorder = ui.PictureRecorder();
      final Canvas canvas = Canvas(recorder);
      final ui.Rect rect = ui.Rect.fromLTWH(
        0, 0, frame.width.toDouble(), frame.height.toDouble(),
      );
      canvas.saveLayer(null, Paint());
      canvas.drawImageRect(frame, rect, rect, Paint());
      final ui.Rect maskRect = ui.Rect.fromLTWH(
        0, 0, mask.width.toDouble(), mask.height.toDouble(),
      );
      canvas.drawImageRect(
        mask,
        maskRect,
        rect,
        Paint()..blendMode = BlendMode.dstIn,
      );
      canvas.restore();
      final ui.Picture picture = recorder.endRecording();
      final ui.Image cutout = await picture.toImage(frame.width, frame.height);
      picture.dispose();
      final ByteData? png =
          await cutout.toByteData(format: ui.ImageByteFormat.png);
      cutout.dispose();
      if (png != null && !_disposed) {
        await store.setCutoutBytes(png.buffer.asUint8List());
      }
    } catch (_) {
      /* 服务切换中/图已失效：下一帧再试 */
    }
  }

  @override
  Widget build(BuildContext context) {
    final ui.Image? frame = _frame;
    if (frame == null) return const SizedBox.expand();
    return CustomPaint(
      // 与 RawImage 同尺寸语义：无约束时按图片固有尺寸占位
      size: Size(frame.width.toDouble(), frame.height.toDouble()),
      painter: _MatteFramePainter(
        frame: frame,
        mask: _mask,
        fit: widget.fit,
        alignment: widget.alignment,
      ),
    );
  }
}

/// 帧绘制 + 人物蒙版合成：saveLayer 后帧在上、蒙版以 dstIn 写入 alpha，
/// 人物边缘外全部透明（蒙版为空时等于不透明直绘，同旧行为）。
/// 源图背景已在服务端内存抠像时替换为中性色，蒙版位移容差带
/// 露出的也是同色，与面板底融为一体。
class _MatteFramePainter extends CustomPainter {
  _MatteFramePainter({
    required this.frame,
    required this.mask,
    required this.fit,
    required this.alignment,
  });

  final ui.Image frame;
  final ui.Image? mask;
  final BoxFit fit;
  final Alignment alignment;

  @override
  void paint(Canvas canvas, Size size) {
    final ui.Rect src = ui.Rect.fromLTWH(
      0, 0, frame.width.toDouble(), frame.height.toDouble(),
    );
    final ui.Rect dst = alignment.inscribe(
      applyBoxFit(fit, src.size, size).destination,
      Offset.zero & size,
    );
    final Paint imagePaint = Paint()
      ..filterQuality = FilterQuality.medium;
    canvas.saveLayer(null, Paint());
    canvas.drawImageRect(frame, src, dst, imagePaint);
    final ui.Image? mask = this.mask;
    if (mask != null) {
      final ui.Rect maskSrc = ui.Rect.fromLTWH(
        0, 0, mask.width.toDouble(), mask.height.toDouble(),
      );
      canvas.drawImageRect(
        mask,
        maskSrc,
        dst,
        Paint()
          ..blendMode = BlendMode.dstIn
          ..filterQuality = FilterQuality.medium,
      );
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(covariant _MatteFramePainter oldDelegate) {
    return oldDelegate.frame != frame || oldDelegate.mask != mask;
  }
}
