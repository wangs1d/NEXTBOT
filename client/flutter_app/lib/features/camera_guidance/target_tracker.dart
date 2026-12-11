import "dart:math" as math;

import "package:camera/camera.dart";
import "package:flutter/foundation.dart";
import "package:flutter/painting.dart";

/// 一层极小的灰度图，用来和模板做归一化互相关（NCC）。
///
/// 风景里没有"人"可对准，所以主体由用户点出来：点一下塔、亭子或任何想
/// 拍的东西，以点击处为中心取一小块画面当模板，之后每一帧都在上一帧的
/// 位置附近找它。这里只做数学，取图由页面和隔离线程负责。
@immutable
class PatchImage {
  const PatchImage({
    required this.width,
    required this.height,
    required this.gray,
  });

  final int width;
  final int height;
  final List<double> gray;

  double mean() {
    if (gray.isEmpty) return 0;
    double sum = 0;
    for (final double v in gray) {
      sum += v;
    }
    return sum / gray.length;
  }
}

/// 把相机帧转成一小块灰度图，供点选跟踪用。和视觉管线的尺度保持一致
/// （最长边 384px，同一套旋转），这样点击坐标、跟踪坐标、检测坐标都在
/// 同一个归一化空间里。
///
/// 只读 Y 平面/亮度：跟踪只看纹理，不需要颜色。返回空表示这一帧的格式
/// 读不了（平台给了意外的 stride），调用方就跳过这一帧。
PatchImage? grayPatchFromCameraFrame(
  List<Uint8List> planes,
  int width,
  int height, {
  required List<int> rowStrides,
  int rotation = 0,
}) {
  if (width <= 0 || height <= 0 || planes.isEmpty || rowStrides.isEmpty) {
    return null;
  }
  final int bytesPerPixel;
  final int maxValue;
  if (planes.length == 1) {
    // BGRA8888：亮度取 G 通道。
    bytesPerPixel = 4;
    maxValue = 255;
  } else if (planes.length == 3) {
    // YUV420：Y 平面就是亮度，10bit 设备上是 0..1023。
    bytesPerPixel = 1;
    maxValue = planes[0].length > width * height * 2 ? 1023 : 255;
  } else {
    return null;
  }
  final int stride = rowStrides.first;
  if (stride < width * (planes.length == 1 ? 4 : 1)) return null;
  final Uint8List source = planes.first;
  final int step = math.max(1, (math.max(width, height) / 384).ceil());
  final int w = (width / step).ceil();
  final int h = (height / step).ceil();
  final int r = ((rotation % 360) + 360) % 360;
  final bool quarter = r == 90 || r == 270;
  final int outW = quarter ? h : w;
  final int outH = quarter ? w : h;
  final List<double> gray = List<double>.filled(outW * outH, 0);
  final double scale = 1 / maxValue;
  for (int y = 0; y < h; y++) {
    final int row = y * step;
    if (row >= height) break;
    for (int x = 0; x < w; x++) {
      final int column = x * step;
      if (column >= width) break;
      final int index = row * stride + column * bytesPerPixel;
      if (index >= source.length) continue;
      final double value = source[index] * scale;
      int ox;
      int oy;
      switch (r) {
        case 90:
          ox = h - 1 - y;
          oy = x;
        case 180:
          ox = w - 1 - x;
          oy = h - 1 - y;
        case 270:
          ox = y;
          oy = w - 1 - x;
        default:
          ox = x;
          oy = y;
      }
      gray[oy * outW + ox] = value;
    }
  }
  return PatchImage(width: outW, height: outH, gray: gray);
}

/// 兼容 CameraImage 的入口：把平台帧交给 [grayPatchFromCameraFrame]。
///
/// 注意：测试里的假相机帧只有 1x1，这里会返回空，点选跟踪在那种环境下
/// 不工作——它本来就只在真机的风景模式里用。
PatchImage? grayPatchFromCameraImage(CameraImage image) =>
    grayPatchFromCameraFrame(
      image.planes.map((Plane p) => p.bytes).toList(),
      image.width,
      image.height,
      rowStrides: image.planes.map((Plane p) => p.bytesPerRow).toList(),
    );

/// 模板跟踪器：在上一帧的目标位置周围找最像的一小块。
///
/// 只用互相关，不做金字塔和仿射：追踪的是"用户点的那块图案"，它在一两
/// 秒内不会转身，也不需要亚像素精度。搜索在上一帧位置 ±[searchRadius]
/// 之间滑动，步长 [step]。
abstract final class PatchTracker {
  /// 模板边长（像素，源图尺度）。
  static const int templateSize = 32;

  /// 在上一帧位置周围搜索的半径（像素）。
  static const int searchRadius = 24;

  /// 搜索步长。1px 在 384px 的帧上已经远小于屏幕上能看出的差别，
  /// 而 1px 会让搜索量大 4 倍。
  static const int step = 2;

  /// 低于这个相关系数就是跟丢了。
  static const double minScore = 0.55;

  /// 从 [frame] 里以 [center]（像素）为中心取模板。
  static PatchImage? extract(
    PatchImage frame,
    Offset center, {
    int size = templateSize,
  }) {
    final int half = size ~/ 2;
    final int x0 = (center.dx.round() - half)
        .clamp(0, math.max(0, frame.width - size));
    final int y0 = (center.dy.round() - half)
        .clamp(0, math.max(0, frame.height - size));
    if (frame.width < size || frame.height < size) return null;
    final List<double> out = List<double>.filled(size * size, 0);
    for (int y = 0; y < size; y++) {
      final int row = (y0 + y) * frame.width + x0;
      for (int x = 0; x < size; x++) {
        out[y * size + x] = frame.gray[row + x];
      }
    }
    return PatchImage(width: size, height: size, gray: out);
  }

  /// 在 [frame] 里找模板，返回模板中心的像素坐标和相关系数。
  static ({Offset center, double score})? search(
    PatchImage frame,
    PatchImage template, {
    required Offset last,
    int radius = searchRadius,
    int stride = step,
  }) {
    final int size = template.width;
    if (template.height != size || size <= 0) return null;
    if (frame.width < size || frame.height < size) return null;
    final double tMean = template.mean();
    double tVar = 0;
    for (final double v in template.gray) {
      tVar += (v - tMean) * (v - tMean);
    }
    if (tVar < 1e-6) return null;
    final double tNorm = math.sqrt(tVar);

    Offset? bestCenter;
    double bestScore = -1;
    final int minX = 0;
    final int maxX = frame.width - size;
    final int minY = 0;
    final int maxY = frame.height - size;
    final int cx = last.dx.round();
    final int cy = last.dy.round();
    for (int dy = -radius; dy <= radius; dy += stride) {
      for (int dx = -radius; dx <= radius; dx += stride) {
        final int x0 = cx + dx - size ~/ 2;
        final int y0 = cy + dy - size ~/ 2;
        if (x0 < minX || y0 < minY || x0 > maxX || y0 > maxY) continue;
        double sum = 0;
        for (int y = 0; y < size; y++) {
          final int row = (y0 + y) * frame.width + x0;
          for (int x = 0; x < size; x++) {
            sum += frame.gray[row + x];
          }
        }
        final double mean = sum / (size * size);
        double cross = 0;
        double variance = 0;
        for (int y = 0; y < size; y++) {
          final int row = (y0 + y) * frame.width + x0;
          final int trow = y * size;
          for (int x = 0; x < size; x++) {
            final double d = frame.gray[row + x] - mean;
            cross += d * (template.gray[trow + x] - tMean);
            variance += d * d;
          }
        }
        if (variance < 1e-6) continue;
        final double score = cross / (math.sqrt(variance) * tNorm);
        if (score > bestScore) {
          bestScore = score;
          bestCenter = Offset(x0 + size / 2, y0 + size / 2);
        }
      }
    }
    if (bestCenter == null) return null;
    return (center: bestCenter, score: bestScore);
  }
}

/// 跟踪状态：模板、模板所在的那一帧，以及目标现在在哪。
///
/// 模板每 [refreshEvery] 帧才重取一次：每帧重取的话，模板会跟着用户的手
/// 慢慢漂走，最后锁在旁边的空地上。
class TargetTracker {
  TargetTracker({this.searchRadius = PatchTracker.searchRadius});

  final int searchRadius;

  PatchImage? _template;
  Offset? _center;
  int _frames = 0;
  bool _lost = false;

  bool get hasTarget => _template != null && _center != null;
  bool get lost => _lost;
  Offset? get center => _center;

  /// 每多少帧换一次模板。
  static const int refreshEvery = 8;

  void clear() {
    _template = null;
    _center = null;
    _frames = 0;
    _lost = false;
  }

  /// 用户点了 [point]（像素坐标）：直接取模板，下一帧就能跟。
  void pick(PatchImage frame, Offset point) {
    final PatchImage? template = PatchTracker.extract(frame, point);
    if (template == null) {
      clear();
      return;
    }
    _template = template;
    _center = point;
    _frames = 0;
    _lost = false;
  }

  /// 喂一帧。返回目标现在的位置；跟丢时返回空并把 [lost] 置位。
  Offset? update(PatchImage frame) {
    if (_template == null || _center == null) return null;
    final ({Offset center, double score})? result = PatchTracker.search(
      frame,
      _template!,
      last: _center!,
      radius: searchRadius,
    );
    if (result == null || result.score < PatchTracker.minScore) {
      _lost = true;
      _center = null;
      return null;
    }
    _lost = false;
    _center = result.center;
    _frames += 1;
    if (_frames >= refreshEvery) {
      final PatchImage? refreshed = PatchTracker.extract(frame, result.center);
      if (refreshed != null) _template = refreshed;
      _frames = 0;
    }
    return _center;
  }
}
