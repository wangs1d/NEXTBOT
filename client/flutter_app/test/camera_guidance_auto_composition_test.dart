import "package:flutter/painting.dart";
import "package:flutter_test/flutter_test.dart";
import "package:nextbot/features/camera_guidance/auto_composition.dart";
import "package:nextbot/features/camera_guidance/vision/vision_detection.dart";

void main() {
  test("foreground food wins over a distant background person", () {
    const VisionDetection distant = VisionDetection(
        subjectRect: Rect.fromLTWH(.6, .1, .15, .3),
        scene: PhotoScene.portrait,
        confidence: .8);
    const VisionDetection foreground = VisionDetection(
        subjectRect: Rect.fromLTWH(.2, .3, .6, .5),
        scene: PhotoScene.food,
        confidence: .7);
    expect(
        selectPrimarySubject(<VisionDetection>[distant, foreground],
            previous: distant),
        foreground);
  });
  test("scene labels use word boundaries and real model categories", () {
    expect(PhotoSceneLabels.fromLabel("hot dog"), PhotoScene.food);
    expect(PhotoSceneLabels.fromLabel("golden retriever"), PhotoScene.pet);
    expect(PhotoSceneLabels.fromLabel("mountain tent"), PhotoScene.landscape);
    expect(PhotoSceneLabels.fromLabel("suspension bridge"),
        PhotoScene.architecture);
    expect(PhotoSceneLabels.fromLabel("daisy"), PhotoScene.plant);
    expect(PhotoSceneLabels.fromLabel("hotdog stand"), PhotoScene.unknown);
    expect(PhotoSceneLabels.fromLabel(""), PhotoScene.unknown);
  });

  test("portrait composition stays locked while a person moves", () {
    final AutoComposition composition = AutoComposition();
    final Rect first = composition
        .target(
            PhotoScene.portrait,
            const VisionDetection(
                subjectRect: Rect.fromLTWH(0.1, 0.2, 0.3, 0.5)))
        .rect;
    final Rect second = composition
        .target(
            PhotoScene.portrait,
            const VisionDetection(
                subjectRect: Rect.fromLTWH(0.6, 0.2, 0.3, 0.5)))
        .rect;
    expect(first, second);
    expect(first.center.dx, 0.34);
    composition.reset();
    expect(
        composition
            .target(
                PhotoScene.portrait,
                const VisionDetection(
                    subjectRect: Rect.fromLTWH(0.6, 0.2, 0.3, 0.5)))
            .rect
            .center
            .dx,
        0.66);
  });

  test("zoom converges without crossing limits or making large jumps", () {
    final AutoZoomPolicy policy = AutoZoomPolicy();
    double zoom = 1;
    final DateTime start = DateTime(2026);
    int commands = 0;
    for (int t = 0; t < 15000; t += 160) {
      // A simulated camera: apparent subject size grows with the applied zoom.
      final double? next = policy.evaluate(
          subject: Rect.fromCenter(
              center: const Offset(0.5, 0.5),
              width: .25 * zoom,
              height: .25 * zoom),
          target: const Rect.fromLTWH(.22, .22, .56, .56),
          scene: PhotoScene.object,
          current: zoom,
          min: 1,
          max: 2.5,
          now: start.add(Duration(milliseconds: t)));
      if (next != null) {
        expect((next - zoom).abs(), lessThanOrEqualTo(.075001));
        expect(next, inInclusiveRange(1, 2.5));
        zoom = next;
        commands++;
      }
    }
    expect(commands, greaterThan(5));
    expect(zoom, inInclusiveRange(1.98, 2.3));
  });

  test("zoom ignores off-centre subjects and resets after lost detection", () {
    final AutoZoomPolicy policy = AutoZoomPolicy();
    final DateTime start = DateTime(2026);
    double? evaluate(Rect? subject, int ms) => policy.evaluate(
        subject: subject,
        target: const Rect.fromLTWH(.22, .22, .56, .56),
        scene: PhotoScene.object,
        current: 1,
        min: 1,
        max: 4,
        now: start.add(Duration(milliseconds: ms)));
    const Rect small = Rect.fromLTWH(.4, .4, .2, .2);
    expect(evaluate(small, 0), isNull);
    expect(evaluate(null, 500), isNull);
    expect(evaluate(small, 600), isNull);
    expect(evaluate(const Rect.fromLTWH(.01, .4, .2, .2), 1200), isNull);
    expect(evaluate(small, 1400), isNull);
    expect(evaluate(small, 2000), isNotNull);
  });

  test("landscapes smoothly return to the camera's wide limit", () {
    final AutoZoomPolicy policy = AutoZoomPolicy();
    final DateTime start = DateTime(2026);
    double? at(int ms) => policy.evaluate(
        subject: null,
        target: const Rect.fromLTWH(0, 0, 1, 1),
        scene: PhotoScene.landscape,
        current: 2,
        min: .6,
        max: 5,
        now: start.add(Duration(milliseconds: ms)));
    expect(at(0), isNull);
    expect(at(500), closeTo(1.925, .0001));
  });

  test("zoom uses height as well as width to protect tall subjects", () {
    final AutoZoomPolicy policy = AutoZoomPolicy();
    final DateTime start = DateTime(2026);
    double? at(int ms) => policy.evaluate(
        subject: const Rect.fromLTWH(.35, .05, .3, .9),
        target: const Rect.fromLTWH(.23, .19, .54, .62),
        scene: PhotoScene.portrait,
        current: 2,
        min: 1,
        max: 5,
        now: start.add(Duration(milliseconds: ms)));
    expect(at(0), isNull);
    expect(at(500), lessThan(2));
  });
}
