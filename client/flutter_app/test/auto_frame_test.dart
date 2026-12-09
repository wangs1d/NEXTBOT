import "package:flutter/painting.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/auto_composition.dart";
import "package:nextbot/features/camera_guidance/auto_frame.dart";

void main() {
  const Rect frame = Rect.fromLTWH(0.23, 0.308, 0.54, 0.62);
  const Offset anchor = Offset(0.5, 0.618);

  test("双维度：高度够、宽度不够时仍会缩小", () {
    // Height fits the frame, but the subject is far wider than it: the worst
    // dimension drives the lens, otherwise a wide subject gets cropped.
    const Rect subject = Rect.fromLTWH(0.15, 0.32, 0.70, 0.60);
    final double? next = AutoFrame.nextZoom(
      scene: PhotoScene.portrait,
      subject: subject,
      frame: frame,
      anchor: anchor,
      current: 2,
      min: 1,
      max: 6,
      coarse: true,
    );
    expect(next, isNotNull);
    expect(next!, lessThan(2), reason: "宽出框时应该缩小而不是推近");
  });

  test("小主体按步长推近，不超过粗调上限", () {
    const Rect subject = Rect.fromLTWH(0.40, 0.45, 0.20, 0.20);
    final double? next = AutoFrame.nextZoom(
      scene: PhotoScene.portrait,
      subject: subject,
      frame: frame,
      anchor: anchor,
      current: 1,
      min: 1,
      max: 6,
      coarse: true,
    );
    expect(next, isNotNull);
    expect(next! - 1, lessThanOrEqualTo(0.2001));
    expect(next, lessThanOrEqualTo(3.0));
  });

  test("主体偏出锚点 0.30 时不再追焦", () {
    const Rect far = Rect.fromLTWH(0.0, 0.0, 0.20, 0.20);
    final double? next = AutoFrame.nextZoom(
      scene: PhotoScene.portrait,
      subject: far,
      frame: frame,
      anchor: anchor,
      current: 1,
      min: 1,
      max: 6,
      coarse: true,
    );
    expect(next, isNull);
  });

  test("接近目标占空比时进入死区，不再发命令", () {
    const Rect subject = Rect.fromLTWH(0.23, 0.308, 0.54, 0.62);
    expect(
      AutoFrame.nextZoom(
        scene: PhotoScene.portrait,
        subject: subject,
        frame: subject,
        anchor: anchor,
        current: 1,
        min: 1,
        max: 6,
        coarse: true,
      ),
      isNull,
    );
  });
}
