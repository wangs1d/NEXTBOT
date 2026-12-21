// 临时视觉核对（用完即删）：把新相机图标渲染成位图，打印 ASCII 轮廓并量测
// 对称性 / 外框 / 凸起两侧是否为曲线（相对直线的外凸量）。
import "dart:typed_data";
import "dart:ui" as ui;

import "package:flutter/material.dart";
import "package:flutter_test/flutter_test.dart";

const double kStroke = 2.2;
const double kScale = 8;
const int kPx = 208; // 26 * 8

class NewPainter extends CustomPainter {
  const NewPainter(this.color);
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final Paint stroke = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = kStroke
      ..strokeJoin = StrokeJoin.round
      ..strokeCap = StrokeCap.round
      ..color = color;
    final double w = size.width;
    final double h = size.height;
    final double cx = w / 2;
    final Rect body = Rect.fromLTRB(w * 0.05, h * 0.30, w * 0.95, h * 0.86);
    final double r = w * 0.15;
    final double humpTop = h * 0.14;
    final double humpBaseHalf = w * 0.19;
    final double humpTopHalf = w * 0.08;
    final double humpR = w * 0.06;
    final double humpIn = humpBaseHalf - humpR;
    final double shoulderDy = (body.top - humpR) - humpTop;
    final double shoulderDx = humpIn - humpTopHalf;
    final Path shell = Path()
      ..moveTo(body.left + r, body.top)
      ..lineTo(cx - humpBaseHalf, body.top)
      ..quadraticBezierTo(cx - humpIn, body.top, cx - humpIn, body.top - humpR)
      ..cubicTo(
          cx - humpIn,
          body.top - humpR - shoulderDy * 0.5,
          cx - humpTopHalf - shoulderDx * 0.62,
          humpTop,
          cx - humpTopHalf,
          humpTop)
      ..lineTo(cx + humpTopHalf, humpTop)
      ..cubicTo(
          cx + humpTopHalf + shoulderDx * 0.62,
          humpTop,
          cx + humpIn,
          body.top - humpR - shoulderDy * 0.5,
          cx + humpIn,
          body.top - humpR)
      ..quadraticBezierTo(cx + humpIn, body.top, cx + humpBaseHalf, body.top)
      ..lineTo(body.right - r, body.top)
      ..arcToPoint(Offset(body.right, body.top + r), radius: Radius.circular(r))
      ..lineTo(body.right, body.bottom - r)
      ..arcToPoint(Offset(body.right - r, body.bottom),
          radius: Radius.circular(r))
      ..lineTo(body.left + r, body.bottom)
      ..arcToPoint(Offset(body.left, body.bottom - r),
          radius: Radius.circular(r))
      ..lineTo(body.left, body.top + r)
      ..arcToPoint(Offset(body.left + r, body.top), radius: Radius.circular(r))
      ..close();
    canvas.drawPath(shell, stroke);
    canvas.drawCircle(body.center, w * 0.16, stroke);
  }

  @override
  bool shouldRepaint(covariant CustomPainter oldDelegate) => false;
}

Future<List<int>> _render() async {
  final ui.PictureRecorder rec = ui.PictureRecorder();
  final Canvas canvas = Canvas(rec);
  canvas.drawRect(
    const Rect.fromLTWH(0, 0, 208, 208),
    Paint()..color = const Color(0xFFFFFFFF),
  );
  canvas.save();
  canvas.scale(kScale);
  const NewPainter(Color(0xFF000000)).paint(canvas, const Size(26, 26));
  canvas.restore();
  final ui.Image img = await rec.endRecording().toImage(kPx, kPx);
  final ByteData data =
      (await img.toByteData(format: ui.ImageByteFormat.rawRgba))!;
  return List<int>.generate(kPx * kPx, (int i) => data.getUint8(i * 4));
}

void main() {
  test("相机图标：凸起两侧圆角（ASCII 轮廓 + 几何量测）", () async {
    final List<int> px = await _render();
    bool dark(int x, int y) => px[y * kPx + x] < 240;

    // ASCII：每格 4x8 像素 → 52 列 x 26 行（26px 图标 1 行 = 1px）
    final List<String> art = <String>[];
    for (int row = 0; row < 26; row++) {
      final StringBuffer line = StringBuffer();
      for (int col = 0; col < 52; col++) {
        bool ink = false;
        for (int y = row * 8; y < row * 8 + 8 && !ink; y++) {
          for (int x = col * 4; x < col * 4 + 4; x++) {
            if (dark(x, y)) {
              ink = true;
              break;
            }
          }
        }
        line.write(ink ? "#" : ".");
      }
      art.add(line.toString());
    }
    // ignore: avoid_print
    print("\n${art.join("\n")}");

    // 几何量测（像素坐标，1 单位 = 26px 图标里的 1px）
    final double cxPx = 104;
    double rowDev = 0;
    double minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
    final Map<int, double> leftEdge = <int, double>{};
    for (int y = 0; y < kPx; y++) {
      int lo = -1, hi = -1;
      for (int x = 0; x < kPx; x++) {
        if (dark(x, y)) {
          if (lo < 0) lo = x;
          hi = x;
        }
      }
      if (lo < 0) continue;
      final double dev = ((lo + hi) / 2 - cxPx).abs();
      if (dev > rowDev) rowDev = dev;
      if (lo < minX) minX = lo.toDouble();
      if (hi > maxX) maxX = hi.toDouble();
      if (y < minY) minY = y.toDouble();
      if (y > maxY) maxY = y.toDouble();
      leftEdge[y] = lo.toDouble();
    }
    final double bodyTopPx = 26 * 0.30 * kScale;
    final double humpTopPx = 26 * 0.14 * kScale;

    // 凸起两侧偏离直线的程度：在凸起高度区间内，实测左缘 vs 直线弦
    double maxBow = 0;
    for (int y = (humpTopPx + 2).round(); y < (bodyTopPx - 2).round(); y++) {
      final double t = (y - humpTopPx) / (bodyTopPx - humpTopPx);
      final double chordX = (104 - 26 * 0.08 * kScale) * (1 - t) +
          (104 - 26 * 0.19 * kScale) * t;
      final double? measured = leftEdge[y];
      if (measured == null) continue;
      final double bow = measured - chordX; // >0 表示实测更靠外（外凸）
      if (bow > maxBow) maxBow = bow;
    }

    // ignore: avoid_print
    print("对称: 每行中点最大偏移 ${(rowDev / kScale).toStringAsFixed(2)}px(26px图标)");
    // ignore: avoid_print
    print("外框: L${(minX / kScale).toStringAsFixed(2)} "
        "T${(minY / kScale).toStringAsFixed(2)} "
        "R${(maxX / kScale).toStringAsFixed(2)} "
        "B${(maxY / kScale).toStringAsFixed(2)}");
    // ignore: avoid_print
    print("凸起左缘相对直线的最大外凸 ${(maxBow / kScale).toStringAsFixed(2)}px");

    expect(rowDev / kScale, lessThan(0.5), reason: "左右必须严格对称");
    // 凸起两侧必须是曲线：外凸量要明显大于 0（直线时约为 0）
    expect(maxBow / kScale, greaterThan(0.25),
        reason: "凸起两侧仍像直线——圆角不够");
  });
}
