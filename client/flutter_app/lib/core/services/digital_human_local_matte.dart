import "dart:async";
import "dart:io";
import "dart:typed_data";
import "dart:ui" as ui;

import "package:flutter/foundation.dart"
    show ValueListenable, ValueNotifier, debugPrint;
import "package:flutter/services.dart" show rootBundle;
import "package:mediapipe_vision/mediapipe_vision.dart";

import "digital_human_avatar_store.dart";

/// 端上抠图阶段：仅供日志/诊断，不阻塞静态头像上屏。
///
/// - [idle]：没在抠（已经有 cutout，或没有可抠的图）；
/// - [running]：正在抠；
/// - [failed]：抠图失败（模型/推理不可用），静态层退回原图兜底。
enum LocalMattePhase { idle, running, failed }

/// 端上抠图兜底（2026-12-04 用户定调：APK 里暂时打包抠图能力）。
///
/// 背景：抠图原本只有数字人服务一条路（注册时服务端算蒙版、合成 cutout，
/// 客户端经 RTC ready / 上传同步拉回来）。服务没开过的新设备上，静态层只能
/// 显示未抠原图。现在把 MediaPipe Selfie Segmenter 模型（float16，仅
/// ~244KB，随 APK 打包在 `assets/mediapipe/selfie_segmenter.tflite`）带进
/// 客户端：本地没有当前原图的抠图时，端上抠一次并按原图哈希落进同一套
/// 更换历史——服务开不开，静态头像都是抠好图的那张，只是不动。
///
/// 性能（2026-12-05 用户要求「拉快一点」）：
/// - 模型与 [ImageSegmenter] 任务只建一次（[preload] 启动预热），不再每次抠图
///   都重新 load asset / 初始化原生任务；
/// - 解码与 PNG 编码全部走引擎原生实现（`dart:ui`），替代原来纯 Dart 的
///   `package:image` 解码/编码——大图那一步原来是秒级耗时的主因；
/// - 工作分辨率长边保持 1024（画质优先，2026-12-05 用户明确要求不降）；
///   提速靠「登录/系统 splash 期间预算 + 模型预热」，而不是牺牲清晰度；
/// - 静态头像**不等待抠图**：先显示已有 cutout / 原图，抠好后无缝替换，
///   避免「抠图期间头像空白不出来」。
///
/// 优先级：服务端抠图 > 端上抠图。端上抠图落盘时 `maskRev = -1` 标记，
/// 服务端蒙版 rev 恒 >= 0，rev 对不上时既有同步通道（RTC `_syncCutout` /
/// `DigitalHumanAvatarSync._pullCutout`）会自动用服务端抠图覆盖本地版本
/// （服务端版与实时层同构图，衔接零跳变）。
class DigitalHumanLocalMatte {
  DigitalHumanLocalMatte._();

  /// 随 APK 打包的 MediaPipe Selfie Segmenter（人像前景分割）。
  static const String _modelAsset =
      "assets/mediapipe/selfie_segmenter.tflite";

  /// 端上推理用的工作分辨率上限（长边）：1024 保证发丝/边缘抠图质量。
  /// 提速不在这一层牺牲画质，而是靠启动阶段的预热与预算（见类注释）。
  static const int _maxWorkDimension = 1024;

  static Future<void>? _inFlight;
  static Future<void>? _preloadInFlight;

  /// 本轮已端上抠过的原图哈希：同一张图一个会话只抠一次。
  static String? _matteForHash;

  /// 模型字节与原生分割任务：只加载/创建一次，后续复用。
  static Uint8List? _modelBytes;
  static Future<ImageSegmenter>? _segmenterFuture;

  /// 端上抠图阶段（见 [LocalMattePhase]）。
  static final ValueNotifier<LocalMattePhase> _phase =
      ValueNotifier<LocalMattePhase>(LocalMattePhase.idle);

  /// 供静态头像层监听（诊断用）。
  static ValueListenable<LocalMattePhase> get phase => _phase;

  /// 预热：启动时把模型和原生任务先建出来，并用一张小图跑一次推理，
  /// 把 XNNPACK/内存池等一次性初始化也提前完成——首次真实抠图直接出结果。
  ///
  /// 已有当前头像 cutout 的常规启动直接跳过（不建模型，零额外启动耗时）；
  /// 只有确实要抠图时才付预热成本。失败静默，后续真实抠图会再试一次。
  static Future<void> preload() {
    final Future<void>? running = _preloadInFlight;
    if (running != null) return running;
    final Future<void> future = _preload();
    _preloadInFlight = future;
    return future.whenComplete(() => _preloadInFlight = null);
  }

  static Future<void> _preload() async {
    try {
      final DigitalHumanAvatarStore store = DigitalHumanAvatarStore.instance;
      await store.ready;
      if (store.cutoutUpToDate) return;
      final ImageSegmenter task = await _ensureSegmenter();
      final Uint8List warmup = Uint8List.fromList(
        List<int>.filled(64 * 64 * 4, 255),
      );
      await task.segment(VisionImage.fromPixels(
        pixels: warmup,
        width: 64,
        height: 64,
        format: VisionPixelFormat.rgba,
      ));
    } catch (error) {
      debugPrint("[local-matte] 预热失败: $error");
    }
  }

  /// 确保当前自定义头像有一份可用的静态抠图（本地历史或端上现抠）。
  /// 幂等、单飞行；模型/推理失败静默返回，静态层继续走原图/内置兜底。
  static Future<void> ensure() {
    final Future<void>? running = _inFlight;
    if (running != null) return running;
    _settle(LocalMattePhase.running);
    final Future<void> future = _run();
    _inFlight = future;
    return future.whenComplete(() => _inFlight = null);
  }

  static void _settle(LocalMattePhase value) {
    if (_phase.value != value) _phase.value = value;
  }

  static Future<void> _run() async {
    final DigitalHumanAvatarStore store = DigitalHumanAvatarStore.instance;
    await store.ready;
    // 目标头像：当前选中优先；没有当前头像（换机/清数据）时取本地历史里
    // 最近一张原图。绝不使用内置人物图，静态层只展示用户自己的头像。
    final String? path = store.matteTargetPath;
    if (path == null) {
      _settle(LocalMattePhase.idle);
      return;
    }
    // 当前头像已有对应抠图（历史素材或服务端拉回的）：不用再抠。
    if (path == store.currentPath && store.cutoutUpToDate) {
      _settle(LocalMattePhase.idle);
      return;
    }
    final String? hash = await store.hashOfSource(path);
    if (hash == null) {
      _settle(LocalMattePhase.failed);
      return;
    }
    if (store.currentPath == path) {
      if (_matteForHash == hash) {
        _settle(LocalMattePhase.idle);
        return;
      }
    } else if (await store.hasCutoutForSource(path)) {
      // 历史原图已经抠过：直接命中落盘素材。
      _settle(LocalMattePhase.idle);
      return;
    }
    try {
      final Stopwatch watch = Stopwatch()..start();
      // 手机端 1024 长边 + CPU 推理 + PNG 编码在低端机可能超过 5s，超时会被
      // 当成失败 → 静态层退回未抠原图（用户看到的「抠图没出来」）。放宽到
      // 20s 只影响兜底等待，不阻塞头像先上屏（原图过渡后自动替换）。
      final Uint8List? cutout =
          await matteFile(path).timeout(const Duration(seconds: 20));
      if (cutout == null || cutout.isEmpty) {
        debugPrint("[local-matte] 抠图无产物 ${watch.elapsedMilliseconds}ms");
        _settle(LocalMattePhase.failed);
        return;
      }
      _matteForHash = hash;
      // maskRev = -1：标记「端上抠图」，服务端 rev 到位后自动覆盖（见类注释）。
      await store.saveCutoutForSource(path, cutout);
      debugPrint("[local-matte] 抠图完成 ${watch.elapsedMilliseconds}ms "
          "(${cutout.length ~/ 1024}KB)");
      _settle(LocalMattePhase.idle);
    } catch (error) {
      // 模型加载/推理失败：不打断 UI，静态层按既有兜底链显示。
      debugPrint("[local-matte] 抠图失败: $error");
      _settle(LocalMattePhase.failed);
    }
  }

  /// 对一张本地图跑端上人像抠图，返回透明背景 PNG 字节。
  static Future<Uint8List?> matteFile(String path) async {
    final File file = File(path);
    if (!await file.exists()) return null;
    return matteBytes(await file.readAsBytes());
  }

  /// 对一张图片字节跑人像抠图，返回透明背景 PNG 字节。
  ///
  /// 全链路走引擎原生实现：`ImageDescriptor.encoded`（读尺寸 + 按长边降采样）
  /// → MediaPipe Selfie Segmenter 出前景置信度掩码 → 掩码写进 alpha →
  /// `decodeImageFromPixels` + `toByteData(png)` 原生编码 PNG。
  static Future<Uint8List?> matteBytes(Uint8List source) async {
    ui.ImageDescriptor? descriptor;
    ui.Codec? codec;
    ui.Image? decoded;
    final Stopwatch watch = Stopwatch()..start();
    try {
      final ui.ImmutableBuffer buffer =
          await ui.ImmutableBuffer.fromUint8List(source);
      descriptor = await ui.ImageDescriptor.encoded(buffer);
      final int originWidth = descriptor.width;
      final int originHeight = descriptor.height;
      if (originWidth <= 0 || originHeight <= 0) return null;

      // 只指定长边目标，另一轴由引擎按比例缩放（避免自己算舍入导致变形）。
      final bool widthIsLong = originWidth >= originHeight;
      final int longSide = widthIsLong ? originWidth : originHeight;
      final int? targetWidth =
          widthIsLong && longSide > _maxWorkDimension ? _maxWorkDimension : null;
      final int? targetHeight = !widthIsLong && longSide > _maxWorkDimension
          ? _maxWorkDimension
          : null;
      codec = await descriptor.instantiateCodec(
        targetWidth: targetWidth,
        targetHeight: targetHeight,
      );
      final ui.FrameInfo frame = await codec.getNextFrame();
      decoded = frame.image;
      final int width = decoded.width;
      final int height = decoded.height;
      if (width <= 0 || height <= 0) return null;
      final int decodeMs = watch.elapsedMilliseconds;

      // 直通 alpha 取样：后面要按掩码改写 alpha，premultiplied 不能直接用。
      final ByteData? straightData =
          await decoded.toByteData(format: ui.ImageByteFormat.rawStraightRgba);
      if (straightData == null) return null;
      final Uint8List rgba = Uint8List.fromList(straightData.buffer
          .asUint8List(straightData.offsetInBytes, straightData.lengthInBytes));

      final ImageSegmenter task = await _ensureSegmenter();
      final ImageSegmenterResult result = await task.segment(
        VisionImage.fromPixels(
          pixels: rgba,
          width: width,
          height: height,
          format: VisionPixelFormat.rgba,
        ),
      );
      final List<ConfidenceMask>? masks = result.confidenceMasks;
      if (masks == null || masks.isEmpty) {
        debugPrint("[local-matte] 无置信度掩码");
        return null;
      }
      final int segmentMs = watch.elapsedMilliseconds - decodeMs;
      // selfie_segmenter 单通道 = 人像前景置信度；万一模型元数据带
      // background/person 两通道，取最后一通道（person）。
      final Float32List confidence =
          (masks.length == 1 ? masks.first : masks.last).confidence;

      // 掩码 × 原图 → alpha。不做线性映射：低置信度背景（狗坐的白色毛毯、
      // 白底上的雾状区域）会以半透明残留（2026-12-04 真实素材实测左下角
      // 一片 0.3-0.6 灰雾）。双阈值重映射：< 0.5 全透明、> 0.8 全不透明，
      // 中间平滑过渡保留毛发边缘的柔和感——主体置信度接近 1 不受影响。
      const double low = 0.5;
      const double high = 0.8;
      final int pixelCount = width * height;
      for (int i = 0; i < pixelCount; i++) {
        final double c =
            ((confidence[i] - low) / (high - low)).clamp(0.0, 1.0);
        final int alpha = (c * 255).round();
        rgba[i * 4 + 3] = alpha;
        // decodeImageFromPixels(rgba8888) 要 premultiplied：这里顺手乘上，
        // 避免半透明发丝边缘在合成时偏亮。
        if (alpha != 255) {
          rgba[i * 4] = (rgba[i * 4] * alpha + 127) ~/ 255;
          rgba[i * 4 + 1] = (rgba[i * 4 + 1] * alpha + 127) ~/ 255;
          rgba[i * 4 + 2] = (rgba[i * 4 + 2] * alpha + 127) ~/ 255;
        }
      }

      final ui.Image cutout = await _imageFromRgba(rgba, width, height);
      try {
        final ByteData? png =
            await cutout.toByteData(format: ui.ImageByteFormat.png);
        if (png == null) return null;
        debugPrint("[local-matte] ${width}x$height 解码 ${decodeMs}ms / "
            "推理 ${segmentMs}ms / 总计 ${watch.elapsedMilliseconds}ms");
        return Uint8List.fromList(
          png.buffer.asUint8List(png.offsetInBytes, png.lengthInBytes),
        );
      } finally {
        cutout.dispose();
      }
    } catch (error) {
      debugPrint("[local-matte] 处理异常: $error");
      return null;
    } finally {
      decoded?.dispose();
      codec?.dispose();
      descriptor?.dispose();
    }
  }

  static Future<ui.Image> _imageFromRgba(
    Uint8List pixels,
    int width,
    int height,
  ) {
    final Completer<ui.Image> completer = Completer<ui.Image>();
    ui.decodeImageFromPixels(
      pixels,
      width,
      height,
      ui.PixelFormat.rgba8888,
      completer.complete,
      rowBytes: width * 4,
    );
    return completer.future;
  }

  static Future<ImageSegmenter> _ensureSegmenter() async {
    final Future<ImageSegmenter>? existing = _segmenterFuture;
    if (existing != null) return existing;
    final Future<ImageSegmenter> created = _createSegmenter();
    _segmenterFuture = created;
    try {
      return await created;
    } catch (_) {
      // 创建失败不能让后续重试一直拿到失败的 Future。
      if (identical(_segmenterFuture, created)) _segmenterFuture = null;
      rethrow;
    }
  }

  static Future<ImageSegmenter> _createSegmenter() async {
    final Uint8List modelBytes = await _loadModel();
    return ImageSegmenter.create(
      ImageSegmenterOptions(
        modelBytes: modelBytes,
        outputConfidenceMasks: true,
        delegate: Delegate.cpu,
      ),
    );
  }

  static Future<Uint8List> _loadModel() async {
    final Uint8List? cached = _modelBytes;
    if (cached != null) return cached;
    final ByteData data = await rootBundle.load(_modelAsset);
    return _modelBytes = data.buffer.asUint8List();
  }
}
