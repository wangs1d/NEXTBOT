import "dart:ui";

import "package:flutter_test/flutter_test.dart";

import "package:nextbot/features/camera_guidance/auto_composition.dart";
import "package:nextbot/features/camera_guidance/composition_templates.dart";

void main() {
  group("构图模板", () {
    test("每个场景都有自动模板与候选列表，且候选不含自动", () {
      for (final PhotoScene scene in PhotoScene.values) {
        expect(
          CompositionTemplates.forScene(scene),
          isNotEmpty,
          reason: "$scene 没有模板候选",
        );
        expect(
          CompositionTemplates.forScene(scene)
              .contains(CompositionTemplate.auto),
          isFalse,
        );
        expect(
          CompositionTemplates.forScene(scene)
              .contains(CompositionTemplates.autoFor(scene)),
          isTrue,
          reason: "$scene 的自动模板不在候选里",
        );
      }
    });

    test("建筑自动给对称，美食自动给黄金分割", () {
      expect(CompositionTemplates.autoFor(PhotoScene.architecture),
          CompositionTemplate.symmetry);
      expect(CompositionTemplates.autoFor(PhotoScene.food),
          CompositionTemplate.goldenRatio);
    });

    test("全部模板都能画在画布上且不抛异常", () {
      final PictureRecorder recorder = PictureRecorder();
      final Canvas canvas = Canvas(recorder);
      const Size size = Size(390, 844);
      for (final CompositionTemplate template in CompositionTemplate.values) {
        CompositionTemplates.draw(canvas, size, template);
      }
      recorder.endRecording();
    });

    test("小画布上画螺旋也不抛异常", () {
      final PictureRecorder recorder = PictureRecorder();
      final Canvas canvas = Canvas(recorder);
      for (final CompositionTemplate template in CompositionTemplate.values) {
        CompositionTemplates.draw(canvas, const Size(120, 200), template);
      }
      recorder.endRecording();
    });
  });
}
