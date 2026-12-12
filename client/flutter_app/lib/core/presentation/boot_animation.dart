import "dart:math" as math;
import "dart:typed_data";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter/services.dart";

/// 开场时长（秒）。原型为 2.4s；应用内按用户要求放慢为 3.6s，
/// 各阶段占比与原型完全一致（光扫 54.2%、收匀 35.4%）。
const double _kIntroSec = 3.6;

/// 图标淡出时长（原型 markWrap 的 CSS transition opacity 1.1s）。
const double _kExitSec = 1.1;

/// 品牌图标位图（assets/brand/boot_mark.png）：纯白 + alpha，由
/// make_boot_mark.py 从图标源图提净。启动动画与首启向导共用，全进程只解码一次。
class BrandMarkImage {
  BrandMarkImage._();

  static const String asset = "assets/brand/boot_mark.png";

  /// 图标宽高比（位图 1345 × 930）。
  static const double aspect = 1345 / 930;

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

/// 启动开场动画（沿用原 N 字标的光扫方案，仅把字标换成当前品牌图标）：
/// 太阳光从右向左扫过图标，阴影投影随光移动、由浅到深，高光段沿笔画行进、
/// 扫过即熄，落定后整体收匀为亮白，最后整层淡出进主界面。
class BootAnimation extends StatefulWidget {
  const BootAnimation({super.key, this.onAnimationComplete});

  final VoidCallback? onAnimationComplete;

  @override
  State<BootAnimation> createState() => _BootAnimationState();
}

class _BootAnimationState extends State<BootAnimation>
    with SingleTickerProviderStateMixin {
  late final AnimationController _controller;
  ui.Image? _mark;

  @override
  void initState() {
    super.initState();
    BrandMarkImage.load().then(
      (ui.Image image) {
        if (mounted) {
          setState(() => _mark = image);
        }
      },
      // 位图缺失时保持纯色底直到动画结束，不阻塞启动。
      onError: (Object _) {},
    );
    _controller = AnimationController(
      vsync: this,
      duration:
          Duration(milliseconds: ((_kIntroSec + _kExitSec) * 1000).round()),
    )..forward();
    _controller.addStatusListener((AnimationStatus status) {
      if (status == AnimationStatus.completed) {
        widget.onAnimationComplete?.call();
      }
    });
  }

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return AnimatedBuilder(
      animation: _controller,
      builder: (BuildContext context, _) {
        final double t = _controller.value * (_kIntroSec + _kExitSec);
        final double overlayOpacity = t < _kIntroSec
            ? 1.0
            : math.max(0.0, 1 - (t - _kIntroSec) / _kExitSec);
        return LayoutBuilder(
          builder: (BuildContext context, BoxConstraints constraints) {
            return Opacity(
              opacity: overlayOpacity,
              child: CustomPaint(
                size: constraints.biggest,
                painter: _BootPainter(t: math.min(t, _kIntroSec), image: _mark),
              ),
            );
          },
        );
      },
    );
  }
}

class _BootPainter extends CustomPainter {
  _BootPainter({required this.t, required this.image});

  final double t; // 开场内秒数（≤ _kIntroSec）
  final ui.Image? image;

  /// 纯色干净背景。必须与 Android colors.xml 的 boot_background 同色：系统启动
  /// 画面压住读盘等待期，这层同色才能让开场动画无缝接上、不闪帧。
  static const Color _bg = Color(0xFF161616);

  // ---- 图标位图（1345 × 930 像素）----
  static const double _kAw = 1345, _kAh = 930;

  // ---- 高光骨架（位图像素）。走向与原 N 字标一致：右翼尖入、左翼尖出；
  // 尾迹作为旁支挂在漏斗口处，高光经过时顺带点亮。
  static const List<double> _kSpine = <double>[
    1325, 25, 1001, 104, 851, 189, 751, 177, 669, 200, //
    587, 180, 461, 139, 301, 74, 101, 31, 21, 25,
  ];
  static const List<double> _kTail = <double>[
    672, 215, 678, 420, 684, 640, 690, 800, 683, 854,
  ];

  static const int _kCols = 72, _kRows = 50;
  static const int _kVertexCount = (_kCols + 1) * (_kRows + 1);

  static double _clamp(double v, double lo, double hi) =>
      v < lo ? lo : (v > hi ? hi : v);

  /// 原型签名缓动 cubic-bezier(.22,1,.36,1)（markWrap 淡入/缩放）。
  static double _cssEase(double x) {
    const double x1 = 0.22, y1 = 1.0, x2 = 0.36, y2 = 1.0;
    double bez(double u, double a, double b) =>
        (1 - 3 * b + 3 * a) * u * u * u + (3 * b - 6 * a) * u * u + 3 * a * u;
    double lo = 0, hi = 1;
    for (int i = 0; i < 24; i++) {
      final double mid = (lo + hi) / 2;
      if (bez(mid, x1, x2) < x) {
        lo = mid;
      } else {
        hi = mid;
      }
    }
    return bez((lo + hi) / 2, y1, y2);
  }

  static double _smooth(double a, double b, double x) {
    final double u = _clamp((x - a) / (b - a), 0, 1);
    return u * u * (3 - 2 * u);
  }

  static Uint16List _buildIndices() {
    final Uint16List list = Uint16List(_kCols * _kRows * 6);
    int i = 0;
    for (int r = 0; r < _kRows; r++) {
      for (int c = 0; c < _kCols; c++) {
        final int a = r * (_kCols + 1) + c;
        final int b = a + 1, d = a + _kCols + 1, e = d + 1;
        if ((r + c).isOdd) {
          list[i++] = a; list[i++] = d; list[i++] = b;
          list[i++] = b; list[i++] = d; list[i++] = e;
        } else {
          list[i++] = a; list[i++] = d; list[i++] = e;
          list[i++] = a; list[i++] = e; list[i++] = b;
        }
      }
    }
    return list;
  }

  /// 每个网格顶点到一条折线的最近点：返回该点的弧长参数（0~1）与距离（位图像素）。
  static ({Float32List u, Float32List d}) _near(List<double> pts) {
    final int n = pts.length ~/ 2;
    final Float64List len = Float64List(n - 1);
    double total = 0;
    for (int i = 0; i < n - 1; i++) {
      total += math.sqrt(math.pow(pts[i * 2 + 2] - pts[i * 2], 2).toDouble() +
          math.pow(pts[i * 2 + 3] - pts[i * 2 + 1], 2).toDouble());
      len[i] = total;
    }
    final Float32List u = Float32List(_kVertexCount);
    final Float32List d = Float32List(_kVertexCount);
    for (int v = 0; v < _kVertexCount; v++) {
      final int col = v % (_kCols + 1), row = v ~/ (_kCols + 1);
      final double ax = col / _kCols * _kAw, ay = row / _kRows * _kAh;
      double bestD = double.infinity, bestU = 0;
      double acc = 0;
      for (int i = 0; i < n - 1; i++) {
        final double x0 = pts[i * 2], y0 = pts[i * 2 + 1];
        final double ex = pts[i * 2 + 2] - x0, ey = pts[i * 2 + 3] - y0;
        final double segLen = math.sqrt(ex * ex + ey * ey);
        final double k = segLen == 0
            ? 0.0
            : _clamp(((ax - x0) * ex + (ay - y0) * ey) / (segLen * segLen), 0, 1);
        final double dx = ax - (x0 + ex * k), dy = ay - (y0 + ey * k);
        final double dist = math.sqrt(dx * dx + dy * dy);
        if (dist < bestD) {
          bestD = dist;
          bestU = (acc + segLen * k) / total;
        }
        acc += segLen;
      }
      u[v] = bestU;
      d[v] = bestD;
    }
    return (u: u, d: d);
  }

  static final Uint16List _kIndices = _buildIndices();
  static final ({Float32List u, Float32List d}) _kNearSpine = _near(_kSpine);
  static final ({Float32List u, Float32List d}) _kNearTail = _near(_kTail);

  // 网格顶点位置 / 纹理坐标只与绘制矩形有关，尺寸变化时重算。
  static Rect? _cachedRect;
  static Float32List? _cachedPos, _cachedTex;
  static ui.Image? _shaderImage;
  static ui.Shader? _shader;

  /// 把图标位图铺成三角网格，顶点色 = 该点的受光明暗：顶点色与纹素相乘，
  /// 等价于旧版画在字面上的明暗渐变与高光段。
  void _drawShaded(Canvas canvas, ui.Image image, Rect rect, double Function(int col, int row) shade) {
    if (_cachedRect != rect || _shaderImage != image) {
      final Float32List pos = Float32List(_kVertexCount * 2);
      final Float32List tex = Float32List(_kVertexCount * 2);
      int i = 0;
      for (int r = 0; r <= _kRows; r++) {
        for (int c = 0; c <= _kCols; c++) {
          pos[i * 2] = rect.left + rect.width * c / _kCols;
          pos[i * 2 + 1] = rect.top + rect.height * r / _kRows;
          tex[i * 2] = image.width * c / _kCols;
          tex[i * 2 + 1] = image.height * r / _kRows;
          i++;
        }
      }
      _cachedRect = rect;
      _cachedPos = pos;
      _cachedTex = tex;
      _shaderImage = image;
      _shader = ui.ImageShader(
        image,
        TileMode.clamp,
        TileMode.clamp,
        Float64List.fromList(<double>[
          1, 0, 0, 0, //
          0, 1, 0, 0, //
          0, 0, 1, 0, //
          0, 0, 0, 1, //
        ]),
        filterQuality: FilterQuality.medium,
      );
    }
    final Int32List col = Int32List(_kVertexCount);
    for (int r = 0, i = 0; r <= _kRows; r++) {
      for (int c = 0; c <= _kCols; c++, i++) {
        final int v = (_clamp(shade(c, r), 0, 1) * 255).round();
        col[i] = 0xFF000000 | (v << 16) | (v << 8) | v;
      }
    }
    canvas.drawVertices(
      ui.Vertices.raw(
        ui.VertexMode.triangles,
        _cachedPos!,
        colors: col,
        textureCoordinates: _cachedTex!,
        indices: _kIndices,
      ),
      BlendMode.modulate,
      Paint()..shader = _shader,
    );
  }

  @override
  void paint(Canvas canvas, Size size) {
    canvas.drawRect(Offset.zero & size, Paint()..color = _bg);
    final ui.Image? image = this.image;
    if (image == null) {
      return;
    }

    // 图标是横向造型，按可用区域的较宽一边取尺寸。
    final double markW =
        math.min(size.width * 0.72, math.min(size.height * 0.46, 420.0));
    final double markH = markW * _kAh / _kAw;
    final Offset c = Offset(size.width / 2, size.height / 2);

    // 原型时间轴（2.4s 基准 → 按总时长等比换算）
    final double tn = t / _kIntroSec;
    final double p1 = _clamp((tn - 0.104) / 0.542, 0, 1); // 光扫
    final double eL = 1 - math.pow(1 - p1, 3).toDouble(); // easeOutCubic
    final double settle = _clamp((tn - 0.646) / 0.354, 0, 1); // 收匀

    // markWrap 淡入（1.1s 签名缓动）+ 缩放 0.97→1
    final double fadeIn = _cssEase(_clamp(t / 1.1, 0, 1));
    final double markScale = 0.97 + 0.03 * fadeIn;

    /* 立体感全部由图标主面的明暗渐变承担：受光面亮、背光面深，
       背景保持绝对干净的纯色，不放任何投影元素。 */
    // 主面（原型 pFace：白→灰渐变，高光位随光右→左，落定后收匀为亮白）。
    // 沿用原型的 32 单位盒：图标横向占满盒中的 x = 8..24。
    final double g = 26 - 34 * eL;
    final double ramp = 32 * (1 - 0.92 * settle);
    final double gray = 0x8F / 255 + (1 - 0x8F / 255) * settle;
    final double faceAlpha = math.min(1.0, 0.22 + t / 0.8) * fadeIn;
    if (faceAlpha <= 0.004) {
      return;
    }

    // 高光扫掠（原型 pSpec：亮段沿笔画行进、扫过即熄）
    final double specAlpha = 0.78 * math.sin(math.pi * p1) * fadeIn;
    final bool sweeping = p1 > 0.05 && p1 < 0.98 && specAlpha > 0.004;
    final double b = 1 - p1;
    final double a = math.max(0.0, b - 0.22);

    final Rect rect = Rect.fromLTWH(c.dx - markW / 2, c.dy - markH / 2, markW, markH);
    final Float32List uS = _kNearSpine.u, dS = _kNearSpine.d;
    final Float32List uT = _kNearTail.u, dT = _kNearTail.d;

    canvas.save();
    canvas.translate(c.dx, c.dy);
    canvas.scale(markScale);
    canvas.translate(-c.dx, -c.dy);
    canvas.saveLayer(rect, Paint()..color = Colors.white.withValues(alpha: faceAlpha));
    _drawShaded(canvas, image, rect, (int col, int row) {
      // 主面明暗：光位左侧亮，向右过渡到灰；落定后整面收匀为亮白。
      final double x = 8 + 16 * col / _kCols;
      double v = 1 - (1 - gray) * _clamp((x - g) / ramp, 0, 1);
      if (sweeping) {
        // 亮段沿笔画行进：落在骨架/尾迹旁、且处于当前 [a, b] 弧长段内的点提亮。
        final int i = row * (_kCols + 1) + col;
        double w = _smooth(a - 0.02, a + 0.02, uS[i]) * (1 - _smooth(b - 0.02, b + 0.02, uS[i]));
        w *= 1 - _smooth(40, 90, dS[i]);
        // 尾迹旁支映射到漏斗口附近（主骨架参数 0.50~0.62）。
        final double uTail = 0.50 + uT[i] * 0.12;
        double wt = _smooth(a - 0.02, a + 0.02, uTail) * (1 - _smooth(b - 0.02, b + 0.02, uTail));
        wt *= 1 - _smooth(40, 90, dT[i]);
        final double lit = math.max(w, wt) * specAlpha / faceAlpha;
        if (lit > v) {
          v = lit;
        }
      }
      return v;
    });
    canvas.restore();
    canvas.restore();
  }

  @override
  bool shouldRepaint(covariant _BootPainter oldDelegate) =>
      oldDelegate.t != t || oldDelegate.image != image;
}
