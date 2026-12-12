import "dart:math" as math;

import "package:flutter/painting.dart";

/// 人像里准星放在哪里（归一化，"可见区域"坐标 y）。放在上三分线附近：
/// 拍人时眼睛就在这条线上，准星摆在这里，人脸永远不用被逼到画面正中；
/// 风景的目标地平线用同一个位置，两套模式的中心是同一个。
const double reticleFramingY = 0.35;

/// 准星锚点在可见区域里的位置（0..1，可见区域左上为原点）。
Offset reticleAnchor(Rect visible) => Offset(
      visible.left + visible.width / 2,
      visible.top + visible.height * reticleFramingY,
    );

/// "对准"的容差，像素。环心离准星这么近就算对准：一个人脸上的两个点，
/// 在 390pt 屏上约 28px 是肉眼能看出"在准星上"的距离。
const double alignmentTolerancePx = 28;

/// 准星该往哪挪，才落到目标环上。DOKA 的"把准星对准她"就是这一条线。
enum CrosshairNudge { none, left, right, up, down, leftUp, leftDown, rightUp, rightDown }

CrosshairNudge nudgeFromPx(Offset from, Offset to, {double tolerance = alignmentTolerancePx}) {
  final double dx = to.dx - from.dx;
  final double dy = to.dy - from.dy;
  if (math.sqrt(dx * dx + dy * dy) <= tolerance) return CrosshairNudge.none;
  final bool left = dx < -tolerance * 0.6;
  final bool right = dx > tolerance * 0.6;
  final bool up = dy < -tolerance * 0.6;
  final bool down = dy > tolerance * 0.6;
  if (left && up) return CrosshairNudge.leftUp;
  if (left && down) return CrosshairNudge.leftDown;
  if (right && up) return CrosshairNudge.rightUp;
  if (right && down) return CrosshairNudge.rightDown;
  if (left) return CrosshairNudge.left;
  if (right) return CrosshairNudge.right;
  if (up) return CrosshairNudge.up;
  if (down) return CrosshairNudge.down;
  return CrosshairNudge.none;
}

/// 把"准星该往哪挪"翻成一句人话：让用户把手机往反方向转。
String nudgeHint(CrosshairNudge nudge, {bool scenery = false}) {
  final String target = scenery ? "它" : "她";
  return switch (nudge) {
    CrosshairNudge.none => scenery ? "准星落在目标上了" : "准星对准$target了",
    CrosshairNudge.left => "把准星对准$target：手机向左转",
    CrosshairNudge.right => "把准星对准$target：手机向右转",
    CrosshairNudge.up => "把准星对准$target：镜头上抬",
    CrosshairNudge.down => "把准星对准$target：镜头放低",
    CrosshairNudge.leftUp => "手机向左转、镜头上抬",
    CrosshairNudge.leftDown => "手机向左转、镜头放低",
    CrosshairNudge.rightUp => "手机向右转、镜头上抬",
    CrosshairNudge.rightDown => "手机向右转、镜头放低",
  };
}
