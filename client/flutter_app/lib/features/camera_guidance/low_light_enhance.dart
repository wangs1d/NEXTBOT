import "dart:math" as math;
import "dart:typed_data";

import "package:image/image.dart" as img;

/// 画面偏暗：是否要补强、补多强。快门那一刻冻结，后台处理时不再重算。
class LightingPlan {
  const LightingPlan({required this.needsLift, required this.strength});

  static const LightingPlan none = LightingPlan(needsLift: false, strength: 0);

  final bool needsLift;
  final double strength;

  /// 从这一帧的亮度得出计划：只有平均亮度和脸都偏暗才补强。
  factory LightingPlan.forFrame({double? brightness, double? faceBrightness}) {
    final double b = brightness ?? 0.5;
    if (!LowLightEnhance.needsLift(b, faceBrightness: faceBrightness)) {
      return none;
    }
    return LightingPlan(
      needsLift: true,
      strength: LowLightEnhance.strengthFor(b),
    );
  }
}

/// 暗光补强：一次轻量降噪 + 超分。
///
/// 只在画面偏暗时触发一次（[LightingPlan.needsLift]）。亮部噪点少，超分也
/// 只是插值出来的假细节；暗部卷到 ISO 6400 时，降噪和 2 倍超分才看得出
/// 差别。**默认关闭**：它会增加包体和耗时，先等真机数据出来再决定是否
/// 默认打开（见 [LowLightEnhance.enabledByDefault]）。
///
/// 处理是纯 Dart、在后台 isolate 里跑，不阻塞保存：流水线先按正常路径出片
/// 并入库，补强出的版本作为可选替换（[LowLightResult.replacesSaved]）。
abstract final class LowLightEnhance {
  /// 是否默认对所有用户开启。第 8 项明确要求先看真机数据，所以这里是
  /// false；实验开关（[LowLightSettings.enabled]）可以单独打开。
  static const bool enabledByDefault = false;

  /// 触发补强的平均亮度上限。再亮就不算"偏暗"。
  static const double triggerBrightness = 0.30;

  /// 降噪半径（像素，按 960px 工作宽度算）。
  static const int denoiseRadius = 2;

  /// 超分倍数。2 倍以内是双三次插值 + 锐化的范围，再高就是糊。
  static const int scale = 2;

  static bool needsLift(double brightness, {double? faceBrightness}) {
    final double reference = faceBrightness == null
        ? brightness
        : math.min(brightness, faceBrightness);
    return reference < triggerBrightness;
  }

  /// 补强强度：越暗越强，0..1。
  static double strengthFor(double brightness) =>
      ((triggerBrightness - brightness) / triggerBrightness)
          .clamp(0.0, 1.0)
          .toDouble();

  /// 同步实现（测试与后台任务共用）。任何一步失败都返回 null，调用方保留
  /// 原片。
  static LowLightResult? apply(
    img.Image source, {
    double strength = 0.6,
    int jpegQuality = 90,
  }) {
    try {
      if (source.width < 32 || source.height < 32) return null;
      final double s = strength.clamp(0.0, 1.0);
      // 1) 降噪：只在 960px 的工作图上做，边缘保留的引导滤波。
      final img.Image working = _resizeTo(source, 960);
      final img.Image denoised = _denoise(working, s);
      // 2) 超分：2 倍双三次 + 轻锐化；输出不超过原图的 2 倍。
      final img.Image upscaled = _upscale(denoised, s);
      final img.Image finished = _sharpen(upscaled, s);
      final List<int> encoded = img.encodeJpg(finished, quality: jpegQuality);
      return LowLightResult(
        bytes: Uint8List.fromList(encoded),
        width: finished.width,
        height: finished.height,
        strength: s,
        upscaled: finished.width > source.width,
        replacesSaved: s >= 0.5,
      );
    } catch (_) {
      return null;
    }
  }

  static img.Image _resizeTo(img.Image source, int side) {
    if (source.width <= side && source.height <= side) return source;
    final int w = source.width >= source.height
        ? side
        : (source.width * side / source.height).round();
    final int h = source.width >= source.height
        ? (source.height * side / source.width).round()
        : side;
    return img.copyResize(source,
        width: w, height: h, interpolation: img.Interpolation.average);
  }

  /// 引导滤波降噪：以亮度自己做引导，推出的平滑结果只在"平坦区域"生效，
  /// 头发丝、眼镜框这些高对比边保留下来（否则脸会像蜡）。
  static img.Image _denoise(img.Image image, double strength) {
    final int w = image.width;
    final int h = image.height;
    final Float32List luma = Float32List(w * h);
    int i = 0;
    for (final img.Pixel pixel in image) {
      luma[i] = (0.299 * pixel.r + 0.587 * pixel.g + 0.114 * pixel.b) / 255;
      i += 1;
    }
    final Float32List smoothLuma =
        _boxBlur(_boxBlur(luma, w, h, denoiseRadius), w, h, denoiseRadius);
    final List<Float32List> channels = <Float32List>[
      for (int c = 0; c < 3; c += 1) Float32List(w * h),
    ];
    i = 0;
    for (final img.Pixel pixel in image) {
      channels[0][i] = pixel.r / 255;
      channels[1][i] = pixel.g / 255;
      channels[2][i] = pixel.b / 255;
      i += 1;
    }
    final List<Float32List> blurred = <Float32List>[
      for (final Float32List channel in channels)
        _boxBlur(_boxBlur(channel, w, h, denoiseRadius), w, h, denoiseRadius),
    ];
    final double mix = 0.55 + 0.35 * strength;
    i = 0;
    for (final img.Pixel pixel in image) {
      // 亮度差异越大，越可能是真实边缘：噪声越少地参与平均。
      final double edge = (luma[i] - smoothLuma[i]).abs();
      final double keep = (edge * 14).clamp(0.0, 1.0);
      final double amount = mix * (1 - keep);
      for (int c = 0; c < 3; c += 1) {
        final double value =
            channels[c][i] + (blurred[c][i] - channels[c][i]) * amount;
        final int rounded = (value * 255).round().clamp(0, 255);
        if (c == 0) {
          pixel.r = rounded;
        } else if (c == 1) {
          pixel.g = rounded;
        } else {
          pixel.b = rounded;
        }
      }
      i += 1;
    }
    return image;
  }

  static img.Image _upscale(img.Image image, double strength) {
    return img.copyResize(
      image,
      width: image.width * scale,
      height: image.height * scale,
      interpolation: img.Interpolation.cubic,
    );
  }

  /// 轻锐化：只提中频边缘，避免把刚降掉的噪点又拉回来。
  static img.Image _sharpen(img.Image image, double strength) {
    final double amount = 0.25 * strength;
    if (amount <= 0) return image;
    final img.Image soft = img.gaussianBlur(img.Image.from(image), radius: 1);
    final int w = image.width;
    for (int y = 0; y < image.height; y += 1) {
      for (int x = 0; x < w; x += 1) {
        final img.Pixel a = image.getPixel(x, y);
        final img.Pixel b = soft.getPixel(x, y);
        a
          ..r = (a.r + (a.r - b.r) * amount).round().clamp(0, 255)
          ..g = (a.g + (a.g - b.g) * amount).round().clamp(0, 255)
          ..b = (a.b + (a.b - b.b) * amount).round().clamp(0, 255);
      }
    }
    return image;
  }

  static Float32List _boxBlur(Float32List source, int w, int h, int radius) {
    final Float32List out = Float32List(source.length);
    final int span = radius * 2 + 1;
    for (int y = 0; y < h; y += 1) {
      final int row = y * w;
      double sum = 0;
      for (int x = -radius; x <= radius; x += 1) {
        sum += source[row + x.clamp(0, w - 1)];
      }
      for (int x = 0; x < w; x += 1) {
        out[row + x] = sum / span;
        sum += source[row + (x + radius + 1).clamp(0, w - 1)] -
            source[row + (x - radius).clamp(0, w - 1)];
      }
    }
    for (int x = 0; x < w; x += 1) {
      double sum = 0;
      for (int y = -radius; y <= radius; y += 1) {
        sum += out[y.clamp(0, h - 1) * w + x];
      }
      for (int y = 0; y < h; y += 1) {
        final double value = sum / span;
        sum += out[(y + radius + 1).clamp(0, h - 1) * w + x] -
            out[(y - radius).clamp(0, h - 1) * w + x];
        out[y * w + x] = value;
      }
    }
    return out;
  }
}

class LowLightResult {
  const LowLightResult({
    required this.bytes,
    required this.width,
    required this.height,
    required this.strength,
    required this.upscaled,
    required this.replacesSaved,
  });

  final Uint8List bytes;
  final int width;
  final int height;
  final double strength;
  final bool upscaled;

  /// 是否强到值得替换已经入库的那一张。弱补强只作为额外存档，不替换——
  /// 用户已经在相册里看到的那张不该在背后被换掉。
  final bool replacesSaved;
}

/// 快门那一刻冻结的补强计划。
class LowLightSettings {
  const LowLightSettings({
    required this.enabled,
    this.allowReplaceSaved = false,
  });

  /// 默认关闭，等真机数据。
  static const LowLightSettings off =
      LowLightSettings(enabled: LowLightEnhance.enabledByDefault);

  final bool enabled;

  /// 补强够强时是否替换已保存的那张。默认 false：只多存一份。
  final bool allowReplaceSaved;
}
