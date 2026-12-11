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
    );
    expect(next, isNotNull);
    expect(next!, lessThan(2), reason: "宽出框时应该缩小而不是推近");
  });

  test("小主体一步推到接近目标，而不是每次只挪 0.2 倍", () {
    // 主体只占框的一半高度：目标约 2 倍焦距。旧算法一步只给 0.2，
    // 走三步就被预算锁死，框永远填不满。
    const Rect subject = Rect.fromLTWH(0.40, 0.45, 0.20, 0.20);
    final double? next = AutoFrame.nextZoom(
      scene: PhotoScene.portrait,
      subject: subject,
      frame: frame,
      anchor: anchor,
      current: 1,
      min: 1,
      max: 6,
    );
    expect(next, isNotNull);
    expect(next!, greaterThan(1.5));
    expect(next, lessThanOrEqualTo(3.0));
  });

  test("两到三步内收敛到目标占空比", () {
    const Rect start = Rect.fromLTWH(0.40, 0.45, 0.20, 0.20);
    const Rect target = frame;
    double zoom = 1;
    Rect subject = start;
    int steps = 0;
    while (steps < 5) {
      final double? next = AutoFrame.nextZoom(
        scene: PhotoScene.portrait,
        subject: subject,
        frame: target,
        anchor: anchor,
        current: zoom,
        min: 1,
        max: 6,
      );
      if (next == null) break;
      // 画面里的主体随倍率等比放大。
      final double scale = next / zoom;
      subject = Rect.fromCenter(
        center: subject.center,
        width: subject.width * scale,
        height: subject.height * scale,
      );
      zoom = next;
      steps += 1;
    }
    expect(steps, lessThanOrEqualTo(3));
    final double ratio = AutoFrame.fillRatio(subject, target)!;
    expect((ratio - 1).abs(), lessThanOrEqualTo(AutoFrame.deadbandRatio + 0.001));
    expect(zoom, lessThanOrEqualTo(AutoFrame.maxAutoZoom));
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
      ),
      isNull,
    );
  });

  test("需要的倍率超过数字变焦上限时，停在 3 倍不再空转", () {
    const Rect tiny = Rect.fromLTWH(0.48, 0.60, 0.04, 0.05);
    expect(
      AutoFrame.nextZoom(
        scene: PhotoScene.portrait,
        subject: tiny,
        frame: frame,
        anchor: anchor,
        current: AutoFrame.maxAutoZoom,
        min: 1,
        max: 10,
      ),
      isNull,
    );
  });
}
