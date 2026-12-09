import "package:flutter_test/flutter_test.dart";

import "package:nextbot/features/camera_guidance/auto_composition.dart";
import "package:nextbot/features/camera_guidance/auto_frame.dart";
import "package:nextbot/features/camera_guidance/composition_candidates.dart";
import "package:nextbot/features/camera_guidance/photographer_profile.dart";

void main() {
  group("photographer profile", () {
    test("switching profiles changes order, stock and voice", () {
      expect(PhotographerProfiles.all.length, greaterThanOrEqualTo(2));
      final List<CompositionCandidate> candidates =
          CompositionCandidates.forScene(PhotoScene.portrait);

      final List<CompositionKind> documentary = PhotographerProfiles.documentary
          .rankCandidates(candidates)
          .map((CompositionCandidate c) => c.kind)
          .toList();
      final List<CompositionKind> portrait = PhotographerProfiles.portrait
          .rankCandidates(candidates)
          .map((CompositionCandidate c) => c.kind)
          .toList();

      expect(documentary, isNot(equals(portrait)));
      expect(documentary.first, CompositionKind.thirds);
      expect(portrait.first, CompositionKind.halfBody);
      // Every candidate survives the reorder; nothing is dropped.
      expect(documentary.toSet(), equals(portrait.toSet()));

      expect(
        PhotographerProfiles.documentary.film.id,
        isNot(PhotographerProfiles.portrait.film.id),
      );

      const String line = "靠近一点，让人更大";
      expect(
        PhotographerProfiles.documentary.copy(line),
        isNot(PhotographerProfiles.portrait.copy(line, reason: "半身最容易出片")),
      );
      expect(
        PhotographerProfiles.portrait.copy(line, reason: "半身最容易出片"),
        contains("半身最容易出片"),
      );
    });

    test("zoom bias scales the target frame height", () {
      final FrameOccupancy base =
          AutoFrame.occupancyFor(PhotoScene.portrait);
      final FrameOccupancy tight = AutoFrame.occupancyFor(
        PhotoScene.portrait,
        heightScale: PhotographerProfiles.portrait.zoomBias,
      );
      final FrameOccupancy loose = AutoFrame.occupancyFor(
        PhotoScene.portrait,
        heightScale: PhotographerProfiles.documentary.zoomBias,
      );
      expect(tight.height, greaterThan(base.height));
      expect(loose.height, lessThan(base.height));
    });

    test("brief copy drops trailing particles", () {
      const PhotographerProfile brief = PhotographerProfile(
        id: "b",
        name: "b",
        tagline: "b",
        filmId: "natural",
        copyTone: CopyTone.brief,
      );
      expect(brief.copy("靠近一点吧"), "靠近一点");
      expect(brief.copy("把地平线放到下三分。"), "把地平线放到下三分");
      expect(brief.copy("保持住哦"), "保持住");
    });

    test("a scene the profile cares about loads its own stock", () {
      final look = PhotographerProfiles.portrait.preferredFilm(
        PhotoScene.portrait,
        fallback: PhotographerProfiles.documentary.film,
      );
      expect(look.id, PhotographerProfiles.portrait.filmId);

      // A scene the profile does not care about keeps the scene suggestion.
      final fallback = PhotographerProfiles.documentary.film;
      expect(
        PhotographerProfiles.portrait
            .preferredFilm(PhotoScene.landscape, fallback: fallback)
            .id,
        fallback.id,
      );
    });

    test("unknown ids fall back to the documentary profile", () {
      expect(PhotographerProfiles.byId("missing").id, "documentary");
      expect(PhotographerProfiles.byId(null).id, "documentary");
    });
  });
}
