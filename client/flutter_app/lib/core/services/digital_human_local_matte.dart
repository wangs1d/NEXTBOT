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
/// 优先级：服务端抠图 > 端上抠图（服务开启、实时层需要同构图时）；但
/// 两版**分开落盘**（2026-12-07）：端上高清版存 `-local.png`，服务端 512
/// 渲染帧版存原文件名，同步覆盖不再销毁端上版本——服务没开时静态层显示
/// 高清版，电脑端大面板不再糊。判新按 `hasLocalCutoutForSource`（原图哈希
/// 寻址），同一张原图一生只端上抠一次。
class DigitalHumanLocalMatte {
  DigitalHumanLocalMatte._();

  /// 随 APK 打包的 MediaPipe Selfie Segmenter（人像前景分割）。
  static const String _modelAsset = "assets/mediapipe/selfie_segmenter.tflite";

  /// 端上推理用的工作分辨率上限（长边）：1024 保证发丝/边缘抠图质量。
  /// 提速不在这一层牺牲画质，而是靠启动阶段的预热与预算（见类注释）。
  static const int _maxWorkDimension = 1024;

  /// 蒙版精修参数（2026-12-06「优化抠图 + 拉一下羽化」→ 2026-12-07「羽化再
  /// 拉大一点」→ 2026-12-13「羽化还需要拉一点」，逐次拉宽过渡带）。
  ///
  /// 端上模型只在 256×256 上推理，直接放大到 1024 后边缘是粗锯齿，且发丝
  /// 外侧常混进白底像素（用户看到的「旁边一圈白光」）。这里不换更重的模型
  /// （selfie_multiclass 体积 16MB、同机推理慢 14 倍），而是在高分辨率原图
  /// 上做引导滤波，把蒙版边缘吸附到真实发丝/身体边界，再收紧羽化：
  /// - 引导滤波（guided filter）：窗口半径 14、正则 0.006；
  /// - 羽化双阈值 0.20 / 0.82：过渡带 0.62（历史 0.28 → 0.52 → 0.62）。
  ///   过渡带越宽，白底误检像素越落进低 alpha 区，被下面的雾状抑制压掉；
  /// - 低透明度雾状区抑制（hazeKnee 0.18），去掉白底误检的软尾；
  /// - 最后 1px 收缩，清掉残余白边。
  ///
  /// 注意：改这里面任何参数，必须同步 +1 DigitalHumanAvatarStore 的
  /// _localCutoutRecipe，否则已落盘的 -local 抠图会一直命中，改动不生效。
  static const int _guidedRadius = 14;
  static const double _guidedEps = 0.006;
  static const double _alphaLow = 0.20;
  static const double _alphaHigh = 0.82;
  static const double _hazeKnee = 0.18;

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
      final String? target = store.matteTargetPath;
      if (target == null) return;
      // 本地高清版已存在就跳过（服务端 512 抠图在不在都不影响本判断）。
      if (await store.hasLocalCutoutForSource(target)) return;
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
    // 判新只看「本地高清版」是否已按原图哈希落盘：服务端 512 抠图存在
    // 不再跳过端上抠图——两版分开落盘，服务没开时静态层显示高清版
    // （2026-12-07 用户反馈电脑端大面板上 512 服务端抠图放大后很糊）。
    if (await store.hasLocalCutoutForSource(path)) {
      _settle(LocalMattePhase.idle);
      return;
    }
    if (store.currentPath == path && _matteForHash == hash) {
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
      final int? targetWidth = widthIsLong && longSide > _maxWorkDimension
          ? _maxWorkDimension
          : null;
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
      final ConfidenceMask mask = masks.length == 1 ? masks.first : masks.last;
      final int pixelCount = width * height;
      final Float32List person = _maskAtSize(mask, width, height);
      // 原图亮度做引导：模型分辨率内的蒙版边缘会被吸附到真实轮廓上，
      // 白底残留在半透明边缘处被压掉（详见 [_guidedRadius] 注释）。
      final Float32List guide = Float32List(pixelCount);
      for (int i = 0; i < pixelCount; i++) {
        final int o = i * 4;
        guide[i] =
            (rgba[o] * 0.299 + rgba[o + 1] * 0.587 + rgba[o + 2] * 0.114) /
                255.0;
      }
      final int refineStart = watch.elapsedMilliseconds;
      final Float32List picked = _guidedFilter(
        guide,
        person,
        width,
        height,
        _guidedRadius,
        _guidedEps,
      );
      final Float32List alpha = _tightenAlpha(picked, width, height);
      final int refineMs = watch.elapsedMilliseconds - refineStart;
      // 背景色（去污染用）：原模型判为背景的像素均值；背景太少就跳过
      // despill，避免把真实边缘颜色压暗。
      final Float32List? background = _estimateBackground(rgba, person);

      // alpha 写进通道 + 去背景污染：
      // premultiplied 颜色 = C - B*(1-a)，等价于把白底从半透明边缘里减掉，
      // 边缘不再带一圈浅色描边（C 是原像素，B 是背景色）。
      final double bgR = background?[0] ?? 0.0;
      final double bgG = background?[1] ?? 0.0;
      final double bgB = background?[2] ?? 0.0;
      for (int i = 0; i < pixelCount; i++) {
        final int o = i * 4;
        final double a = alpha[i];
        final int alpha8 = (a * 255.0).round();
        if (alpha8 == 0) {
          rgba[o] = 0;
          rgba[o + 1] = 0;
          rgba[o + 2] = 0;
          rgba[o + 3] = 0;
          continue;
        }
        rgba[o + 3] = alpha8;
        if (alpha8 == 255) continue;
        final double inv = 1.0 - a;
        if (background == null) {
          // 没有可靠背景色：退化为标准 premultiply（不做去污染）。
          rgba[o] = (rgba[o] * a).round();
          rgba[o + 1] = (rgba[o + 1] * a).round();
          rgba[o + 2] = (rgba[o + 2] * a).round();
          continue;
        }
        // 去污染必须在**直线空间**解真前景：F = (C - B·(1-a)) / a，clamp
        // 放在除法之后（与服务端 _cutout_png_bytes 同款公式）。
        // 2026-12-07 修「轮廓黑影」：旧实现在 premultiplied 空间算
        // C - B·(1-a) 并直接钳 0——深色发丝边缘该值为负，钳 0 后 PNG 反预乘
        // 得到 F=0 的纯黑像素，边缘挂一圈黑描边。先除 a 再 clamp 恢复的才是
        // 真前景色，深色边缘不再发黑。
        final double fr =
            ((rgba[o] - bgR * inv) / a).clamp(0.0, 255.0);
        final double fg =
            ((rgba[o + 1] - bgG * inv) / a).clamp(0.0, 255.0);
        final double fb =
            ((rgba[o + 2] - bgB * inv) / a).clamp(0.0, 255.0);
        // decodeImageFromPixels(rgba8888) 按 premultiplied 解释像素：
        // 这里写入 P = F·a，PNG 导出时引擎反预乘回直线 F——任何背景上
        // 合成都还原真前景色，不再有黑描边/亮描边。
        rgba[o] = (fr * a).round().clamp(0, 255);
        rgba[o + 1] = (fg * a).round().clamp(0, 255);
        rgba[o + 2] = (fb * a).round().clamp(0, 255);
      }

      final ui.Image cutout = await _imageFromRgba(rgba, width, height);
      try {
        final ByteData? png =
            await cutout.toByteData(format: ui.ImageByteFormat.png);
        if (png == null) return null;
        debugPrint("[local-matte] ${width}x$height 解码 ${decodeMs}ms / "
            "推理 ${segmentMs}ms / 精修 ${refineMs}ms / "
            "总计 ${watch.elapsedMilliseconds}ms");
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

  /// 掩码对齐到工作分辨率（正常情况下模型输出就是输入尺寸，直接复用）。
  static Float32List _maskAtSize(ConfidenceMask mask, int width, int height) {
    if (mask.width == width && mask.height == height) return mask.confidence;
    final Float32List out = Float32List(width * height);
    final double sx = mask.width / width;
    final double sy = mask.height / height;
    for (int y = 0; y < height; y++) {
      final double fy = ((y + 0.5) * sy - 0.5).clamp(0.0, mask.height - 1.0);
      final int y0 = fy.floor();
      final int y1 = y0 + 1 < mask.height ? y0 + 1 : y0;
      final double wy = fy - y0;
      for (int x = 0; x < width; x++) {
        final double fx = ((x + 0.5) * sx - 0.5).clamp(0.0, mask.width - 1.0);
        final int x0 = fx.floor();
        final int x1 = x0 + 1 < mask.width ? x0 + 1 : x0;
        final double wx = fx - x0;
        final double top = mask.confidence[y0 * mask.width + x0] * (1 - wx) +
            mask.confidence[y0 * mask.width + x1] * wx;
        final double bottom = mask.confidence[y1 * mask.width + x0] * (1 - wx) +
            mask.confidence[y1 * mask.width + x1] * wx;
        out[y * width + x] = top * (1 - wy) + bottom * wy;
      }
    }
    return out;
  }

  /// 引导滤波（He et al.）：用 [guide]（0..1 亮度）修正 [src]（0..1 蒙版），
  /// 让蒙版边缘跟随图像自身的高频边缘（发丝、衣服褶皱），而不是模型放大后
  /// 的粗轮廓。窗口均值用可分离滑动窗口，O(N)。
  static Float32List _guidedFilter(
    Float32List guide,
    Float32List src,
    int width,
    int height,
    int radius,
    double eps,
  ) {
    final int n = width * height;
    final Float32List meanGuide = _boxBlur(guide, width, height, radius);
    final Float32List meanSrc = _boxBlur(src, width, height, radius);
    // 复用两块缓冲：先存 g*g / g*p，算出均值后直接改写成 a / b。
    final Float32List a = Float32List(n);
    final Float32List b = Float32List(n);
    for (int i = 0; i < n; i++) {
      final double g = guide[i];
      a[i] = g * g;
      b[i] = g * src[i];
    }
    final Float32List meanSq = _boxBlur(a, width, height, radius);
    final Float32List meanGs = _boxBlur(b, width, height, radius);
    for (int i = 0; i < n; i++) {
      final double cov = meanGs[i] - meanGuide[i] * meanSrc[i];
      final double variance = meanSq[i] - meanGuide[i] * meanGuide[i];
      final double ai = cov / (variance + eps);
      a[i] = ai;
      b[i] = meanSrc[i] - ai * meanGuide[i];
    }
    final Float32List meanA = _boxBlur(a, width, height, radius);
    final Float32List meanB = _boxBlur(b, width, height, radius);
    final Float32List out = Float32List(n);
    for (int i = 0; i < n; i++) {
      out[i] = meanA[i] * guide[i] + meanB[i];
    }
    return out;
  }

  /// 可分离滑动窗口均值滤波；边缘按最外圈像素夹取。
  static Float32List _boxBlur(
    Float32List src,
    int width,
    int height,
    int radius,
  ) {
    final int window = radius * 2 + 1;
    final double inv = 1.0 / window;
    final Float32List tmp = Float32List(src.length);
    final Float32List out = Float32List(src.length);
    for (int y = 0; y < height; y++) {
      final int row = y * width;
      double sum = 0;
      for (int k = -radius; k <= radius; k++) {
        sum += src[row + (k < 0 ? 0 : (k >= width ? width - 1 : k))];
      }
      for (int x = 0; x < width; x++) {
        tmp[row + x] = sum * inv;
        final int addX = x + radius + 1 < width ? x + radius + 1 : width - 1;
        final int subX = x - radius > 0 ? x - radius : 0;
        sum += src[row + addX] - src[row + subX];
      }
    }
    for (int x = 0; x < width; x++) {
      double sum = 0;
      for (int k = -radius; k <= radius; k++) {
        final int yy = k < 0 ? 0 : (k >= height ? height - 1 : k);
        sum += tmp[yy * width + x];
      }
      for (int y = 0; y < height; y++) {
        out[y * width + x] = sum * inv;
        final int addY = y + radius + 1 < height ? y + radius + 1 : height - 1;
        final int subY = y - radius > 0 ? y - radius : 0;
        sum += tmp[addY * width + x] - tmp[subY * width + x];
      }
    }
    return out;
  }

  /// 收紧羽化：双阈值重映射 → 低透明度抑制 → 1px 收缩。
  static Float32List _tightenAlpha(Float32List src, int width, int height) {
    final Float32List out = Float32List(src.length);
    final double span = _alphaHigh - _alphaLow;
    for (int i = 0; i < src.length; i++) {
      double v = ((src[i] - _alphaLow) / span).clamp(0.0, 1.0);
      // 模型对白底的误检/羽化尾：低 alpha 再压一档，避免一条灰白软边。
      v *= (v / _hazeKnee).clamp(0.0, 1.0);
      out[i] = v;
    }
    return _minFilter(out, width, height, 1);
  }

  /// 3×3 最小值滤波（可分离），等价于单像素收缩，去掉放大后的残余白边。
  static Float32List _minFilter(
    Float32List src,
    int width,
    int height,
    int radius,
  ) {
    final Float32List tmp = Float32List(src.length);
    final Float32List out = Float32List(src.length);
    for (int y = 0; y < height; y++) {
      final int row = y * width;
      for (int x = 0; x < width; x++) {
        double min = src[row + x];
        for (int k = -radius; k <= radius; k++) {
          final int xx = x + k < 0 ? 0 : (x + k >= width ? width - 1 : x + k);
          final double v = src[row + xx];
          if (v < min) min = v;
        }
        tmp[row + x] = min;
      }
    }
    for (int y = 0; y < height; y++) {
      for (int x = 0; x < width; x++) {
        double min = tmp[y * width + x];
        for (int k = -radius; k <= radius; k++) {
          final int yy = y + k < 0 ? 0 : (y + k >= height ? height - 1 : y + k);
          final double v = tmp[yy * width + x];
          if (v < min) min = v;
        }
        out[y * width + x] = min;
      }
    }
    return out;
  }

  /// 背景色估计：模型判为背景（< 0.05）像素的均值。背景占比太低时返回
  /// null，此时跳过去污染（B=0），不强行改边缘颜色。
  static Float32List? _estimateBackground(
    Uint8List rgba,
    Float32List person,
  ) {
    double r = 0;
    double g = 0;
    double b = 0;
    int count = 0;
    for (int i = 0; i < person.length; i++) {
      if (person[i] >= 0.05) continue;
      final int o = i * 4;
      r += rgba[o];
      g += rgba[o + 1];
      b += rgba[o + 2];
      count++;
    }
    if (count < person.length ~/ 100) return null;
    return Float32List.fromList(<double>[r / count, g / count, b / count]);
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
