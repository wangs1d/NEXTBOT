import "dart:async";
import "dart:io";
import "dart:typed_data";

import "package:flutter/services.dart" show rootBundle;
import "package:image/image.dart" as img;
import "package:mediapipe_vision/mediapipe_vision.dart";

import "digital_human_avatar_store.dart";

/// 端上抠图兜底（2026-12-04 用户定调：APK 里暂时打包抠图能力）。
///
/// 背景：抠图原本只有数字人服务一条路（注册时服务端算蒙版、合成 cutout，
/// 客户端经 RTC ready / 上传同步拉回来）。服务没开过的新设备上，静态层只能
/// 显示未抠原图。现在把 MediaPipe Selfie Segmenter 模型（float16，仅
/// ~244KB，随 APK 打包在 `assets/mediapipe/selfie_segmenter.tflite`）带进
/// 客户端：本地没有当前原图的抠图时，端上抠一次并按原图哈希落进同一套
/// 更换历史——服务开不开，静态头像都是抠好图的那张，只是不动。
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

  /// 端上推理用的工作分辨率上限（长边）：人像抠图足够清晰，又控制
  /// 解码/推理/编码的内存峰值在低端机可承受范围。
  static const int _maxWorkDimension = 1024;

  static Future<void>? _inFlight;

  /// 本轮已端上抠过的原图哈希：同一张图一个会话只抠一次。
  static String? _matteForHash;

  /// 确保当前自定义头像有一份可用的静态抠图（本地历史或端上现抠）。
  /// 幂等、单飞行；模型/推理失败静默返回，静态层继续走原图/内置兜底。
  static Future<void> ensure() {
    final Future<void>? running = _inFlight;
    if (running != null) return running;
    final Future<void> future = _run();
    _inFlight = future;
    return future.whenComplete(() => _inFlight = null);
  }

  static Future<void> _run() async {
    final DigitalHumanAvatarStore store = DigitalHumanAvatarStore.instance;
    await store.ready;
    // 目标头像：当前选中优先；没有当前头像（换机/清数据）时取本地历史里
    // 最近一张原图。绝不使用内置人物图，静态层只展示用户自己的头像。
    final String? path = store.matteTargetPath;
    if (path == null) return;
    // 当前头像已有对应抠图（历史素材或服务端拉回的）：不用再抠。
    if (path == store.currentPath && store.cutoutUpToDate) return;
    final String? hash = await store.hashOfSource(path);
    if (hash == null) return;
    if (store.currentPath == path) {
      if (_matteForHash == hash) return;
    } else if (await store.hasCutoutForSource(path)) {
      // 历史原图已经抠过：直接命中落盘素材。
      return;
    }
    try {
      final Uint8List? cutout = await matteFile(path);
      if (cutout == null || cutout.isEmpty) return;
      _matteForHash = hash;
      // maskRev = -1：标记「端上抠图」，服务端 rev 到位后自动覆盖（见类注释）。
      await store.saveCutoutForSource(path, cutout);
    } catch (_) {
      // 模型加载/推理失败：不打断 UI，静态层按既有兜底链显示。
    }
  }

  /// 对一张本地图跑端上人像抠图，返回透明背景 PNG 字节。
  ///
  /// 流程：image 包解码（含 EXIF）→ 长边缩到 [_maxWorkDimension] →
  /// MediaPipe Selfie Segmenter 出前景置信度掩码 → 掩码写进 RGBA alpha →
  /// PNG 编码。掩码分辨率即输入图分辨率（MediaPipe 会把模型 256×256 的
  /// 原始输出重采样回输入尺寸），逐像素一一对应。
  static Future<Uint8List?> matteFile(String path) async {
    final ByteData modelData =
        await rootBundle.load(_modelAsset);
    final Uint8List modelBytes = modelData.buffer.asUint8List();

    final File file = File(path);
    if (!await file.exists()) return null;
    final img.Image? decoded =
        img.decodeImage(await file.readAsBytes());
    if (decoded == null) return null;

    // 大图缩到工作分辨率：省内存、省推理时间，静态展示尺寸足够。
    final int longSide = decoded.width > decoded.height
        ? decoded.width
        : decoded.height;
    final img.Image work = longSide > _maxWorkDimension
        ? img.copyResize(
            decoded,
            width: (decoded.width * _maxWorkDimension / longSide).round(),
            height: (decoded.height * _maxWorkDimension / longSide).round(),
          )
        : decoded;
    if (work.width <= 0 || work.height <= 0) return null;

    final Uint8List rgba = work.getBytes(order: img.ChannelOrder.rgba);
    final ImageSegmenter task = await ImageSegmenter.create(
      ImageSegmenterOptions(
        modelBytes: modelBytes,
        outputConfidenceMasks: true,
        delegate: Delegate.cpu,
      ),
    );
    Float32List confidence;
    try {
      final ImageSegmenterResult result = await task.segment(VisionImage
          .fromPixels(
        pixels: rgba,
        width: work.width,
        height: work.height,
        format: VisionPixelFormat.rgba,
      ));
      final List<ConfidenceMask>? masks = result.confidenceMasks;
      if (masks == null || masks.isEmpty) return null;
      // selfie_segmenter 单通道 = 人像前景置信度；万一模型元数据带
      // background/person 两通道，取最后一通道（person）。
      confidence = (masks.length == 1 ? masks.first : masks.last).confidence;
    } finally {
      await task.dispose();
    }

    // 掩码 × 原图 → alpha。不做线性映射：低置信度背景（狗坐的白色毛毯、
    // 白底上的雾状区域）会以半透明残留（2026-12-04 真实素材实测左下角
    // 一片 0.3-0.6 灰雾）。双阈值重映射：< 0.5 全透明、> 0.8 全不透明，
    // 中间平滑过渡保留毛发边缘的柔和感——主体置信度接近 1 不受影响。
    const double low = 0.5;
    const double high = 0.8;
    final int pixelCount = work.width * work.height;
    final Uint8List modified = Uint8List.fromList(rgba);
    for (int i = 0; i < pixelCount; i++) {
      final double c =
          ((confidence[i] - low) / (high - low)).clamp(0.0, 1.0);
      modified[i * 4 + 3] = (c * 255).round();
    }
    final img.Image cutout = img.Image.fromBytes(
      width: work.width,
      height: work.height,
      bytes: modified.buffer,
      numChannels: 4,
      order: img.ChannelOrder.rgba,
    );
    return img.encodePng(cutout);
  }
}
