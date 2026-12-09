import "dart:io";
import "dart:typed_data";

import "package:crypto/crypto.dart";
import "package:flutter/painting.dart";
import "package:flutter_test/flutter_test.dart";
import "package:image/image.dart" as img;

import "package:nextbot/features/gallery/grading_sheet.dart";
import "package:nextbot/features/gallery/recrop_sheet.dart";

void main() {
  group("recrop planner", () {
    test("offers three honest crops that stay inside the frame", () {
      final List<CropCandidate> candidates = RecropPlanner.plan(
        width: 1200,
        height: 1600,
        subject: const Rect.fromLTWH(0.36, 0.25, 0.28, 0.50),
      );
      expect(candidates.length, 3);
      expect(
        candidates.map((CropCandidate c) => c.aspect).toSet().length,
        3,
      );
      for (final CropCandidate candidate in candidates) {
        expect(candidate.rect.left, greaterThanOrEqualTo(-0.001));
        expect(candidate.rect.top, greaterThanOrEqualTo(-0.001));
        expect(candidate.rect.right, lessThanOrEqualTo(1.001));
        expect(candidate.rect.bottom, lessThanOrEqualTo(1.001));
        expect(candidate.score, inInclusiveRange(0.0, 1.0));
      }
      // The close-up keeps the whole subject.
      final Rect subject = const Rect.fromLTWH(0.36, 0.25, 0.28, 0.50);
      final Rect close = candidates.first.rect;
      expect(close.contains(subject.topLeft), isTrue);
      expect(close.contains(subject.bottomRight), isTrue);
    });

    test("rendering never mutates the source and keeps the aspect", () {
      final img.Image source = img.Image(width: 400, height: 500);
      img.fill(source, color: img.ColorRgb8(90, 120, 140));
      final Uint8List original = Uint8List.fromList(img.encodePng(source));
      final String before = md5.convert(original).toString();

      final CropCandidate close = RecropPlanner.plan(
        width: source.width,
        height: source.height,
      ).first;
      final Uint8List? rendered =
          RecropPlanner.render(original, close);
      expect(rendered, isNotNull);
      final img.Image cropped = img.decodeImage(rendered!)!;
      expect(
        cropped.width / cropped.height,
        closeTo(close.aspect, 0.03),
      );
      // The original bytes are untouched; the crop is a new file.
      expect(md5.convert(original).toString(), before);
      expect(rendered, isNot(equals(original)));
    });
  });

  group("seven axis grade", () {
    test("serializes and restores identity", () {
      final SevenAxisGrade empty = SevenAxisGrade();
      expect(empty.isIdentity, isTrue);
      expect(
        SevenAxisGrade.fromJson(empty.toJson()).isIdentity,
        isTrue,
      );

      final SevenAxisGrade grade = empty
          .withValue(GradeAxis.exposure, 0.4)
          .withValue(GradeAxis.temperature, -0.3);
      final SevenAxisGrade decoded = SevenAxisGrade.fromJson(grade.toJson());
      expect(decoded.valueFor(GradeAxis.exposure), closeTo(0.4, 1e-4));
      expect(decoded.valueFor(GradeAxis.temperature), closeTo(-0.3, 1e-4));
      expect(decoded.isIdentity, isFalse);
    });

    test("lifting shadows brightens the dark half only", () {
      final img.Image source = img.Image(width: 8, height: 2);
      for (int x = 0; x < 8; x += 1) {
        source.setPixelRgb(x, 0, 20, 20, 20);
        source.setPixelRgb(x, 1, 230, 230, 230);
      }
      final SevenAxisGrade grade =
          SevenAxisGrade().withValue(GradeAxis.shadows, 0.6);
      final img.Image graded = grade.apply(source);
      expect(graded.getPixel(0, 0).r, greaterThan(20));
      expect(graded.getPixel(0, 1).r, closeTo(230, 6));
    });

    test("sidecar round trip can restore the original", () async {
      final Directory dir =
          await Directory.systemTemp.createTemp("nextbot_grade_test");
      addTearDown(() async {
        if (await dir.exists()) await dir.delete(recursive: true);
      });
      final GradeSidecarStore store =
          GradeSidecarStore(directory: () async => dir);
      expect(await store.load("photo/a"), isNull);

      final SevenAxisGrade grade =
          SevenAxisGrade().withValue(GradeAxis.contrast, 0.5);
      await store.save("photo/a", grade);
      final SevenAxisGrade? loaded = await store.load("photo/a");
      expect(loaded, isNotNull);
      expect(loaded!.valueFor(GradeAxis.contrast), closeTo(0.5, 1e-4));

      await store.delete("photo/a");
      expect(await store.load("photo/a"), isNull);
    });
  });
}
