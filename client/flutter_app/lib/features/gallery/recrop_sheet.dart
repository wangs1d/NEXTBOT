import "dart:math" as math;
import "dart:ui" as ui;

import "package:flutter/foundation.dart";
import "package:flutter/material.dart";
import "package:image/image.dart" as img;

import "../camera_guidance/photo_saver.dart";

/// 裁剪框的四个可拖动角。
enum CropCorner { topLeft, topRight, bottomLeft, bottomRight }

/// 构图比例的纯几何计算（归一化坐标 0..1，原点左上，宽高都相对当前朝向的画面）。
///
/// 旋转 / 镜像后的画面尺寸会互换或翻转，所有比值都按「当前朝向」计算：
/// [imageAspect] 是当前朝向的宽高比，[targetAspect] 是用户选的比例（宽/高）。
abstract final class CropGeometry {
  /// 裁剪框最小边长（归一化），防止拖成零宽细线。
  static const double minSide = 0.08;

  static double _clamp(double v, double lo, double hi) =>
      v < lo ? lo : (v > hi ? hi : v);

  /// 顺时针转 90° 后，旧裁剪框在新画面里的位置。
  static Rect rotateClockwise(Rect r) =>
      Rect.fromLTRB(1 - r.bottom, r.left, 1 - r.top, r.right);

  /// 水平镜像后，旧裁剪框在新画面里的位置。
  static Rect flipHorizontal(Rect r) =>
      Rect.fromLTRB(1 - r.right, r.top, 1 - r.left, r.bottom);

  /// 按选定比例调整裁剪框：保持中心与面积尽量不变，不越出画面。
  /// [targetAspect] 为 null（自由）时原样返回。
  static Rect applyAspect(Rect current, double imageAspect, double? targetAspect) {
    if (targetAspect == null) return current;
    final double normRatio = targetAspect / imageAspect;
    double w = math.sqrt(current.width * current.height * normRatio);
    double h = w / normRatio;
    if (w > 1) {
      w = 1;
      h = w / normRatio;
    }
    if (h > 1) {
      h = 1;
      w = h * normRatio;
    }
    // 比例极端（如 9:16 横图）时保证短边不低于 minSide，再收进画面。
    if (w < minSide) {
      w = minSide;
      h = w / normRatio;
    }
    if (h < minSide) {
      h = minSide;
      w = h * normRatio;
    }
    if (w > 1) {
      w = 1;
      h = w / normRatio;
    }
    if (h > 1) {
      h = 1;
      w = h * normRatio;
    }
    final double cx = current.center.dx;
    final double cy = current.center.dy;
    final double l = _clamp(cx - w / 2, 0, 1 - w);
    final double t = _clamp(cy - h / 2, 0, 1 - h);
    return Rect.fromLTWH(l, t, w, h);
  }

  /// 整体拖动裁剪框（不改变大小，推出画面时贴边）。
  static Rect move(Rect current, Offset delta) {
    final double l = _clamp(current.left + delta.dx, 0, 1 - current.width);
    final double t = _clamp(current.top + delta.dy, 0, 1 - current.height);
    return Rect.fromLTWH(l, t, current.width, current.height);
  }

  static Offset _anchorOf(Rect r, CropCorner corner) {
    switch (corner) {
      case CropCorner.topLeft:
        return r.bottomRight;
      case CropCorner.topRight:
        return r.bottomLeft;
      case CropCorner.bottomLeft:
        return r.topRight;
      case CropCorner.bottomRight:
        return r.topLeft;
    }
  }

  static Rect _fromAnchor(
      double ax, double ay, double w, double h, CropCorner corner) {
    switch (corner) {
      case CropCorner.topLeft:
        return Rect.fromLTRB(ax - w, ay - h, ax, ay);
      case CropCorner.topRight:
        return Rect.fromLTRB(ax, ay - h, ax + w, ay);
      case CropCorner.bottomLeft:
        return Rect.fromLTRB(ax - w, ay, ax, ay + h);
      case CropCorner.bottomRight:
        return Rect.fromLTRB(ax, ay, ax + w, ay + h);
    }
  }

  /// 拖动某个角。[delta] 是归一化位移。
  /// 锁定比例时以对角为锚点等比缩放，并尽量跟随拖动方向更长的那条边。
  static Rect dragCorner(
    Rect start,
    CropCorner corner,
    Offset delta, {
    required double imageAspect,
    double? targetAspect,
  }) {
    final Offset anchor = _anchorOf(start, corner);
    final double ax = anchor.dx;
    final double ay = anchor.dy;
    final bool leftSide =
        corner == CropCorner.topLeft || corner == CropCorner.bottomLeft;
    final bool topSide =
        corner == CropCorner.topLeft || corner == CropCorner.topRight;

    final double startCornerX = leftSide ? start.left : start.right;
    final double startCornerY = topSide ? start.top : start.bottom;
    final double maxW = leftSide ? ax : 1 - ax;
    final double maxH = topSide ? ay : 1 - ay;

    double rawW = (startCornerX + delta.dx - ax).abs();
    double rawH = (startCornerY + delta.dy - ay).abs();
    rawW = _clamp(rawW, minSide, math.max(minSide, maxW));
    rawH = _clamp(rawH, minSide, math.max(minSide, maxH));

    double w = rawW;
    double h = rawH;
    if (targetAspect != null) {
      final double normRatio = targetAspect / imageAspect;
      final double relW = (rawW - start.width).abs() / math.max(start.width, 1e-6);
      final double relH =
          (rawH - start.height).abs() / math.max(start.height, 1e-6);
      if (relW >= relH) {
        w = rawW;
        h = w / normRatio;
      } else {
        h = rawH;
        w = h * normRatio;
      }
      // 等比缩放后超出可用空间：整体缩回锚点一侧。
      final double fit = math.min(
        1.0,
        math.min(maxW / math.max(w, 1e-6), maxH / math.max(h, 1e-6)),
      );
      if (fit < 1.0) {
        w *= fit;
        h *= fit;
      }
    }
    return _fromAnchor(ax, ay, w, h, corner);
  }

  /// 把原图（已按 EXIF 摆正）按当前朝向应用到 [rect] 上，返回像素裁剪框。
  static Rect pixelRect({
    required Rect rect,
    required int width,
    required int height,
  }) {
    final double l = _clamp(rect.left, 0, 1) * width;
    final double t = _clamp(rect.top, 0, 1) * height;
    final double r = _clamp(rect.right, 0, 1) * width;
    final double b = _clamp(rect.bottom, 0, 1) * height;
    final int x = l.round().clamp(0, math.max(0, width - 1));
    final int y = t.round().clamp(0, math.max(0, height - 1));
    final int w = (r - l).round().clamp(1, math.max(1, width - x));
    final int h = (b - t).round().clamp(1, math.max(1, height - y));
    return Rect.fromLTWH(x.toDouble(), y.toDouble(), w.toDouble(), h.toDouble());
  }
}

class _CropRenderRequest {
  const _CropRenderRequest({
    required this.bytes,
    required this.rect,
    required this.quarterTurns,
    required this.flipped,
  });

  final Uint8List bytes;
  final Rect rect;
  final int quarterTurns;
  final bool flipped;
}

Uint8List? _renderCropTask(_CropRenderRequest request) {
  img.Image? source = img.decodeImage(request.bytes);
  if (source == null) return null;
  // 手机拍照带 EXIF 方向：先摆正，裁剪框坐标才对得上预览看到的画面。
  source = img.bakeOrientation(source);
  if (request.flipped) source = img.flipHorizontal(source);
  final int turns = request.quarterTurns % 4;
  if (turns != 0) source = img.copyRotate(source, angle: turns * 90);
  final Rect px = CropGeometry.pixelRect(
    rect: request.rect,
    width: source.width,
    height: source.height,
  );
  final img.Image cropped = img.copyCrop(
    source,
    x: px.left.round(),
    y: px.top.round(),
    width: px.width.round(),
    height: px.height.round(),
  );
  return Uint8List.fromList(img.encodeJpg(cropped, quality: 92));
}

/// 按构图参数渲染裁剪结果（先摆正 EXIF → 镜像 → 旋转 → 裁剪）。
/// 只读输入字节，返回新的 JPEG 字节；解码失败返回 null。
Uint8List? renderCropBytes(
  Uint8List bytes, {
  required Rect rect,
  int quarterTurns = 0,
  bool flipped = false,
}) {
  return _renderCropTask(
    _CropRenderRequest(
      bytes: bytes,
      rect: rect,
      quarterTurns: quarterTurns,
      flipped: flipped,
    ),
  );
}

/// 一个构图比例选项。
class _AspectOption {
  const _AspectOption(this.label, this.aspect);
  final String label;
  final double? aspect;
}

const List<_AspectOption> _aspectOptions = <_AspectOption>[
  _AspectOption("自由", null),
  _AspectOption("1:1", 1),
  _AspectOption("3:4", 3 / 4),
  _AspectOption("4:3", 4 / 3),
  _AspectOption("9:16", 9 / 16),
  _AspectOption("16:9", 16 / 9),
];

/// 手动构图编辑器（对齐主流相册的裁剪页）：
/// 拖动四角 / 框内拖动调整取景，底部选比例、旋转 90°、水平镜像，完成后另存副本。
/// 原图只读，不会覆盖系统相册里的原文件。
class RecropSheet extends StatefulWidget {
  const RecropSheet({super.key, required this.bytes});

  final Uint8List bytes;

  /// 全屏编辑页；返回 true 表示已另存副本。
  static Future<bool> show(
    BuildContext context, {
    required Uint8List bytes,
  }) async {
    return await Navigator.of(context).push<bool>(
          MaterialPageRoute<bool>(
            fullscreenDialog: true,
            builder: (_) => RecropSheet(bytes: bytes),
          ),
        ) ??
        false;
  }

  @override
  State<RecropSheet> createState() => _RecropSheetState();
}

enum _DragMode { none, move, topLeft, topRight, bottomLeft, bottomRight }

class _RecropSheetState extends State<RecropSheet> {
  Size? _size;
  bool _failed = false;
  bool _saving = false;

  int _quarterTurns = 0;
  bool _flipped = false;
  double? _targetAspect;
  Rect _rect = const Rect.fromLTRB(0, 0, 1, 1);

  _DragMode _drag = _DragMode.none;
  Rect _dragStart = const Rect.fromLTRB(0, 0, 1, 1);
  Size _previewSize = Size.zero;

  @override
  void initState() {
    super.initState();
    _init();
  }

  Future<void> _init() async {
    try {
      // 只取尺寸（引擎已按 EXIF 摆正），预览与渲染都用同一朝向。
      final ui.Image image = await decodeImageFromList(widget.bytes);
      if (!mounted) {
        image.dispose();
        return;
      }
      setState(() {
        _size = Size(image.width.toDouble(), image.height.toDouble());
      });
      image.dispose();
    } catch (_) {
      if (mounted) setState(() => _failed = true);
    }
  }

  double get _orientedAspect {
    final Size? s = _size;
    if (s == null || s.height == 0) return 1;
    final double a = s.width / s.height;
    return _quarterTurns.isOdd ? 1 / a : a;
  }

  void _selectAspect(_AspectOption option) {
    setState(() {
      _targetAspect = option.aspect;
      _rect = CropGeometry.applyAspect(_rect, _orientedAspect, _targetAspect);
    });
  }

  void _rotate() {
    setState(() {
      _quarterTurns = (_quarterTurns + 1) % 4;
      _rect = CropGeometry.rotateClockwise(_rect);
      if (_targetAspect != null) {
        _rect = CropGeometry.applyAspect(_rect, _orientedAspect, _targetAspect);
      }
    });
  }

  void _flip() {
    setState(() {
      _flipped = !_flipped;
      _rect = CropGeometry.flipHorizontal(_rect);
      if (_targetAspect != null) {
        _rect = CropGeometry.applyAspect(_rect, _orientedAspect, _targetAspect);
      }
    });
  }

  void _reset() {
    setState(() {
      _quarterTurns = 0;
      _flipped = false;
      _targetAspect = null;
      _rect = const Rect.fromLTRB(0, 0, 1, 1);
    });
  }

  _DragMode _hitTest(Offset local) {
    final Rect crop = Rect.fromLTRB(
      _rect.left * _previewSize.width,
      _rect.top * _previewSize.height,
      _rect.right * _previewSize.width,
      _rect.bottom * _previewSize.height,
    );
    const double radius = 30;
    final Map<_DragMode, Offset> corners = <_DragMode, Offset>{
      _DragMode.topLeft: crop.topLeft,
      _DragMode.topRight: crop.topRight,
      _DragMode.bottomLeft: crop.bottomLeft,
      _DragMode.bottomRight: crop.bottomRight,
    };
    _DragMode? best;
    double bestDist = radius;
    corners.forEach((_DragMode mode, Offset point) {
      final double d = (local - point).distance;
      if (d <= bestDist) {
        bestDist = d;
        best = mode;
      }
    });
    if (best != null) return best!;
    if (crop.inflate(4).contains(local)) return _DragMode.move;
    return _DragMode.none;
  }

  CropCorner? _cornerOf(_DragMode mode) {
    switch (mode) {
      case _DragMode.topLeft:
        return CropCorner.topLeft;
      case _DragMode.topRight:
        return CropCorner.topRight;
      case _DragMode.bottomLeft:
        return CropCorner.bottomLeft;
      case _DragMode.bottomRight:
        return CropCorner.bottomRight;
      case _DragMode.move:
      case _DragMode.none:
        return null;
    }
  }

  void _onPanStart(DragStartDetails details) {
    _drag = _hitTest(details.localPosition);
    _dragStart = _rect;
  }

  void _onPanUpdate(DragUpdateDetails details) {
    if (_drag == _DragMode.none || _previewSize.width <= 0) return;
    final Offset delta = Offset(
      details.delta.dx / _previewSize.width,
      details.delta.dy / _previewSize.height,
    );
    setState(() {
      if (_drag == _DragMode.move) {
        _rect = CropGeometry.move(_dragStart, delta);
        // move 基于按下时的框 + 累计位移：用 incremental 更跟手，这里把
        // 基准同步推进，避免每帧重复叠加同一段位移。
        _dragStart = _rect;
      } else {
        final CropCorner? corner = _cornerOf(_drag);
        if (corner == null) return;
        _rect = CropGeometry.dragCorner(
          _dragStart,
          corner,
          delta,
          imageAspect: _orientedAspect,
          targetAspect: _targetAspect,
        );
        // 拖角同样以当前结果为下一帧基准（增量拖动）。
        _dragStart = _rect;
      }
    });
  }

  void _onPanEnd(DragEndDetails details) {
    _drag = _DragMode.none;
  }

  Future<void> _save() async {
    if (_saving) return;
    setState(() => _saving = true);
    final ScaffoldMessengerState messenger = ScaffoldMessenger.of(context);
    final NavigatorState navigator = Navigator.of(context);
    final Uint8List? bytes = await compute(
      _renderCropTask,
      _CropRenderRequest(
        bytes: widget.bytes,
        rect: _rect,
        quarterTurns: _quarterTurns,
        flipped: _flipped,
      ),
    );
    if (!mounted) return;
    if (bytes == null) {
      setState(() => _saving = false);
      messenger.showSnackBar(
        const SnackBar(content: Text("这张图无法裁剪")),
      );
      return;
    }
    final PhotoSaveResult result = await PhotoSaver().save(bytes);
    if (!mounted) return;
    setState(() => _saving = false);
    if (!result.isSaved) {
      messenger.showSnackBar(
        SnackBar(content: Text(result.message ?? "保存失败，请稍后重试")),
      );
      return;
    }
    messenger.showSnackBar(
      const SnackBar(content: Text("已另存副本，原图未修改")),
    );
    navigator.pop(true);
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      backgroundColor: Colors.black,
      body: SafeArea(
        child: Column(
          children: <Widget>[
            _buildTopBar(),
            Expanded(child: _buildPreview()),
            if (_size != null) ...<Widget>[
              _buildAspectBar(),
              _buildTools(),
            ],
          ],
        ),
      ),
    );
  }

  Widget _buildTopBar() {
    return SizedBox(
      height: 48,
      child: Row(
        children: <Widget>[
          TextButton(
            onPressed: _saving ? null : () => Navigator.of(context).pop(false),
            child: const Text(
              "取消",
              style: TextStyle(color: Colors.white70, fontSize: 15),
            ),
          ),
          const Expanded(
            child: Text(
              "构图",
              textAlign: TextAlign.center,
              style: TextStyle(
                color: Colors.white,
                fontSize: 16,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
          TextButton(
            onPressed: (_saving || _size == null) ? null : _save,
            child: Text(
              _saving ? "保存中…" : "完成",
              style: TextStyle(
                color: _saving || _size == null
                    ? Colors.white38
                    : const Color(0xFF56E39F),
                fontSize: 15,
                fontWeight: FontWeight.w700,
              ),
            ),
          ),
        ],
      ),
    );
  }

  Widget _buildPreview() {
    if (_failed) {
      return const Center(
        child: Text(
          "这张图无法裁剪",
          style: TextStyle(color: Colors.white70),
        ),
      );
    }
    if (_size == null) {
      return const Center(child: CircularProgressIndicator());
    }
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 16, vertical: 12),
      child: LayoutBuilder(
        builder: (BuildContext context, BoxConstraints constraints) {
          final double aspect = _orientedAspect;
          double w = constraints.maxWidth;
          double h = w / aspect;
          if (h > constraints.maxHeight) {
            h = constraints.maxHeight;
            w = h * aspect;
          }
          _previewSize = Size(w, h);
          return Center(
            child: SizedBox(
              width: w,
              height: h,
              child: GestureDetector(
                behavior: HitTestBehavior.opaque,
                onPanStart: _onPanStart,
                onPanUpdate: _onPanUpdate,
                onPanEnd: _onPanEnd,
                child: Stack(
                  fit: StackFit.expand,
                  children: <Widget>[
                    ClipRect(
                      child: RotatedBox(
                        quarterTurns: _quarterTurns,
                        child: Transform(
                          alignment: Alignment.center,
                          transform: Matrix4.diagonal3Values(
                            _flipped ? -1 : 1,
                            1,
                            1,
                          ),
                          child: Image.memory(
                            widget.bytes,
                            fit: BoxFit.fill,
                            gaplessPlayback: true,
                            filterQuality: FilterQuality.medium,
                          ),
                        ),
                      ),
                    ),
                    CustomPaint(
                      painter: _CropOverlayPainter(rect: _rect),
                    ),
                  ],
                ),
              ),
            ),
          );
        },
      ),
    );
  }

  Widget _buildAspectBar() {
    return SizedBox(
      height: 44,
      child: ListView(
        scrollDirection: Axis.horizontal,
        padding: const EdgeInsets.symmetric(horizontal: 12),
        children: <Widget>[
          for (final _AspectOption option in _aspectOptions)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 4, vertical: 6),
              child: GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTap: () => _selectAspect(option),
                child: Container(
                  alignment: Alignment.center,
                  padding: const EdgeInsets.symmetric(horizontal: 14),
                  decoration: BoxDecoration(
                    color: _targetAspect == option.aspect
                        ? const Color(0xFF56E39F)
                        : const Color(0xFF1C1C1E),
                    borderRadius: BorderRadius.circular(16),
                  ),
                  child: Text(
                    option.label,
                    style: TextStyle(
                      color: _targetAspect == option.aspect
                          ? Colors.black
                          : Colors.white70,
                      fontSize: 12.5,
                      fontWeight: FontWeight.w600,
                    ),
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }

  Widget _buildTools() {
    Widget tool(IconData icon, String label, VoidCallback onTap) {
      return GestureDetector(
        behavior: HitTestBehavior.opaque,
        onTap: _saving ? null : onTap,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 22, vertical: 6),
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: <Widget>[
              Icon(icon, color: Colors.white, size: 22),
              const SizedBox(height: 4),
              Text(
                label,
                style: const TextStyle(color: Colors.white70, fontSize: 11.5),
              ),
            ],
          ),
        ),
      );
    }

    return Padding(
      padding: const EdgeInsets.only(top: 4, bottom: 8),
      child: Row(
        mainAxisAlignment: MainAxisAlignment.center,
        children: <Widget>[
          tool(Icons.rotate_right_rounded, "旋转", _rotate),
          tool(Icons.flip_rounded, "镜像", _flip),
          tool(Icons.restore_rounded, "还原", _reset),
        ],
      ),
    );
  }
}

class _CropOverlayPainter extends CustomPainter {
  const _CropOverlayPainter({required this.rect});

  final Rect rect;

  @override
  void paint(Canvas canvas, Size size) {
    final Rect crop = Rect.fromLTRB(
      rect.left * size.width,
      rect.top * size.height,
      rect.right * size.width,
      rect.bottom * size.height,
    );
    // 裁剪框外压暗：与主流相册一致的取景聚焦效果。
    final Path outside = Path.combine(
      PathOperation.difference,
      Path()..addRect(Offset.zero & size),
      Path()..addRect(crop),
    );
    canvas.drawPath(outside, Paint()..color = Colors.black.withValues(alpha: 0.58));

    // 三分参考线。
    final Paint grid = Paint()
      ..color = Colors.white.withValues(alpha: 0.32)
      ..strokeWidth = 0.8;
    for (int i = 1; i <= 2; i++) {
      final double dx = crop.left + crop.width * i / 3;
      final double dy = crop.top + crop.height * i / 3;
      canvas.drawLine(Offset(dx, crop.top), Offset(dx, crop.bottom), grid);
      canvas.drawLine(Offset(crop.left, dy), Offset(crop.right, dy), grid);
    }

    // 边框 + 四角加粗手柄。
    final Paint border = Paint()
      ..color = Colors.white
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.4;
    canvas.drawRect(crop, border);
    final Paint handle = Paint()
      ..color = Colors.white
      ..style = PaintingStyle.stroke
      ..strokeWidth = 3.4
      ..strokeCap = StrokeCap.round;
    final double len = math.min(22, math.min(crop.width, crop.height) / 3);
    // 左上
    canvas.drawLine(crop.topLeft, crop.topLeft + Offset(len, 0), handle);
    canvas.drawLine(crop.topLeft, crop.topLeft + Offset(0, len), handle);
    // 右上
    canvas.drawLine(crop.topRight, crop.topRight + Offset(-len, 0), handle);
    canvas.drawLine(crop.topRight, crop.topRight + Offset(0, len), handle);
    // 左下
    canvas.drawLine(crop.bottomLeft, crop.bottomLeft + Offset(len, 0), handle);
    canvas.drawLine(crop.bottomLeft, crop.bottomLeft + Offset(0, -len), handle);
    // 右下
    canvas.drawLine(crop.bottomRight, crop.bottomRight + Offset(-len, 0), handle);
    canvas.drawLine(crop.bottomRight, crop.bottomRight + Offset(0, -len), handle);
  }

  @override
  bool shouldRepaint(covariant _CropOverlayPainter oldDelegate) =>
      oldDelegate.rect != rect;
}