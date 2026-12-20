import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/services.dart";

/// 品牌图标位图（assets/brand/boot_mark.png）：纯白 + alpha，由
/// make_boot_mark.py 从图标源图提净。首启向导使用，全进程只解码一次。
class BrandMarkImage {
  BrandMarkImage._();

  static const String asset = "assets/brand/boot_mark.png";

  /// 图标宽高比（位图 1782 × 1046，由 brand-src/icon.png 生成）。
  static const double aspect = 1782 / 1046;

  static Future<ui.Image>? _loading;

  static Future<ui.Image> load() {
    return _loading ??= () async {
      try {
        final ByteData data = await rootBundle.load(asset);
        final ui.Codec codec =
            await ui.instantiateImageCodec(data.buffer.asUint8List());
        return (await codec.getNextFrame()).image;
      } catch (_) {
        // 加载失败不缓存失败态，下次调用重试。
        _loading = null;
        rethrow;
      }
    }();
  }
}

/// 静态品牌图标：按宽度等比绘制，[opacity] 控制整体亮度。
class BrandMark extends StatelessWidget {
  const BrandMark({super.key, required this.width, this.opacity = 1});

  final double width;
  final double opacity;

  @override
  Widget build(BuildContext context) {
    return SizedBox(
      width: width,
      height: width / BrandMarkImage.aspect,
      child: FutureBuilder<ui.Image>(
        future: BrandMarkImage.load(),
        builder: (BuildContext context, AsyncSnapshot<ui.Image> snapshot) {
          final ui.Image? image = snapshot.data;
          if (image == null) {
            return const SizedBox.shrink();
          }
          return CustomPaint(
            size: Size(width, width / BrandMarkImage.aspect),
            painter: _BrandMarkPainter(image: image, opacity: opacity),
          );
        },
      ),
    );
  }
}

class _BrandMarkPainter extends CustomPainter {
  _BrandMarkPainter({required this.image, required this.opacity});

  final ui.Image image;
  final double opacity;

  @override
  void paint(Canvas canvas, Size size) {
    if (opacity <= 0) {
      return;
    }
    canvas.drawImageRect(
      image,
      Rect.fromLTWH(0, 0, image.width.toDouble(), image.height.toDouble()),
      Offset.zero & size,
      Paint()
        ..filterQuality = FilterQuality.medium
        ..colorFilter = ui.ColorFilter.mode(
          Color.fromRGBO(255, 255, 255, opacity.clamp(0, 1)),
          BlendMode.modulate,
        ),
    );
  }

  @override
  bool shouldRepaint(covariant _BrandMarkPainter oldDelegate) =>
      oldDelegate.opacity != opacity || oldDelegate.image != image;
}

/// 启动过渡（2026-12-16 起取消图标/光扫动效）：冷启动只压一层纯黑，
/// 不绘制任何图标，短暂停留后淡出进主界面。
///
/// 启动过渡（2026-12-16 起取消图标/光扫动效）：冷启动只压一层纯黑，
/// 不绘制任何图标；[ready] 置真前一直保持不透明（预加载遮罩），
/// 之后淡出进目标页（登录/注册页或主界面）。
///
/// 底色必须与 Android colors.xml 的 boot_background（#FF000000）同色：
/// 系统启动画面 → Flutter 首帧黑层 → 目标页全程纯黑，无图标层、无白闪。
class BootAnimation extends StatefulWidget {
  const BootAnimation({
    super.key,
    this.ready = true,
    this.onAnimationComplete,
  });

  /// 预加载/初始化是否已落地：false 时黑层持续保持不透明，不开始淡出。
  final bool ready;

  final VoidCallback? onAnimationComplete;

  @override
  State<BootAnimation> createState() => _BootAnimationState();
}

class _BootAnimationState extends State<BootAnimation>
    with TickerProviderStateMixin {
  /// 黑层最短停留时长（2026-12-16：0.5s → 0.9s → 0.8s；首次登录与冷启动
  /// 共用同一时长，用户要求统一为 0.8s）。
  static const Duration _kHold = Duration(milliseconds: 800);

  /// 黑层淡出时长。
  static const Duration _kFade = Duration(milliseconds: 300);

  late final AnimationController _hold;
  late final AnimationController _fade;
  bool _fadeStarted = false;

  @override
  void initState() {
    super.initState();
    _hold = AnimationController(vsync: this, duration: _kHold)
      ..addStatusListener((AnimationStatus status) {
        if (status == AnimationStatus.completed) {
          _maybeStartFade();
        }
      })
      ..forward();
    _fade = AnimationController(vsync: this, duration: _kFade)
      ..addStatusListener((AnimationStatus status) {
        if (status == AnimationStatus.completed) {
          widget.onAnimationComplete?.call();
        }
      });
  }

  @override
  void didUpdateWidget(covariant BootAnimation oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.ready) {
      _maybeStartFade();
    }
  }

  /// 最短停留已到 且 外层预加载已放行 → 开始淡出（只触发一次）。
  void _maybeStartFade() {
    if (_fadeStarted || !mounted || !widget.ready || !_hold.isCompleted) {
      return;
    }
    _fadeStarted = true;
    _fade.forward();
  }

  @override
  void dispose() {
    _hold.dispose();
    _fade.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: _fade,
      builder: (BuildContext context, _) {
        final double opacity = (1 - _fade.value).clamp(0.0, 1.0);
        return ColoredBox(
          color: Colors.black.withValues(alpha: opacity),
          child: const SizedBox.expand(),
        );
      },
    );
  }
}