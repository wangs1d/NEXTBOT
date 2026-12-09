import "auto_composition.dart";
import "composition_candidates.dart";
import "look_presets.dart";

/// How the viewfinder talks to the user.
///
/// [brief] is the default: one short command, no filler. [teach] keeps the
/// command but appends the reason, for the profile that wants to explain the
/// craft while the user shoots.
enum CopyTone { brief, teach }

/// A switchable "photographer personality": the same camera, different
/// defaults.
///
/// A profile is not a skin. It changes real decisions: which framing is offered
/// first, how tight the recommended frame is, which film stock is loaded, and
/// how the coaching is phrased. Two profiles must produce visibly different
/// behaviour on the same scene, otherwise switching is pointless.
class PhotographerProfile {
  const PhotographerProfile({
    required this.id,
    required this.name,
    required this.tagline,
    this.sceneBias = const <PhotoScene, double>{},
    this.compositionBias = const <CompositionKind>[],
    this.zoomBias = 1.0,
    required this.filmId,
    this.copyTone = CopyTone.brief,
  });

  /// Stable id used by persistence and tests.
  final String id;

  /// Short label shown on the chip: "纪实" / "人像".
  final String name;

  /// One sentence shown when the profile is introduced.
  final String tagline;

  /// How strongly this profile cares about each scene, 0..1. Used to decide
  /// whether the profile's own film stock overrides the scene recommendation.
  final Map<PhotoScene, double> sceneBias;

  /// Framings this profile prefers, most preferred first.
  final List<CompositionKind> compositionBias;

  /// Scale applied to the target frame's height. 0.94 leaves more room
  /// (documentary), 1.06 fills the frame more (portrait).
  final double zoomBias;

  /// Default film stock loaded when the profile is selected.
  final String filmId;

  final CopyTone copyTone;

  /// Default stock for this profile.
  FilmLook get film => FilmLooks.byId(filmId);

  /// How much this profile cares about [scene], 0..1.
  double biasFor(PhotoScene scene) => (sceneBias[scene] ?? 0).clamp(0.0, 1.0);

  /// Reorders candidates so the profile's preferred framing comes first.
  ///
  /// The sort is stable: framings the profile does not mention keep their
  /// original relative order, so nothing disappears and no ties flip.
  List<CompositionCandidate> rankCandidates(
    List<CompositionCandidate> candidates,
  ) {
    if (compositionBias.isEmpty || candidates.length < 2) return candidates;
    final List<CompositionCandidate> ranked =
        List<CompositionCandidate>.of(candidates);
    int rankOf(CompositionKind kind) {
      final int index = compositionBias.indexOf(kind);
      return index < 0 ? compositionBias.length : index;
    }

    final Map<CompositionKind, int> original = <CompositionKind, int>{
      for (int i = 0; i < candidates.length; i += 1) candidates[i].kind: i,
    };
    ranked.sort((CompositionCandidate a, CompositionCandidate b) {
      final int byRank = rankOf(a.kind).compareTo(rankOf(b.kind));
      if (byRank != 0) return byRank;
      return (original[a.kind] ?? 0).compareTo(original[b.kind] ?? 0);
    });
    return ranked;
  }

  /// The profile's stock when it cares enough about the scene, otherwise the
  /// scene-aware suggestion.
  FilmLook preferredFilm(PhotoScene scene, {FilmLook? fallback}) {
    if (biasFor(scene) >= 0.25) return film;
    return fallback ?? film;
  }

  /// Rewrites one coaching line for this profile's voice.
  String copy(String text, {String? reason}) {
    if (text.isEmpty) return text;
    switch (copyTone) {
      case CopyTone.brief:
        return _brief(text);
      case CopyTone.teach:
        if (reason == null || reason.isEmpty) return text;
        return "$text，$reason";
    }
  }

  static String _brief(String text) {
    // Chinese coaching lines end in particles that add tone, not meaning. A
    // short command reads faster on a moving viewfinder.
    String trimmed = text.trim();
    trimmed = trimmed.replaceAll(RegExp(r"[，,]\s*$"), "");
    trimmed = trimmed.replaceAll(RegExp(r"[哦呀呢啦吧嘛啊]+$"), "");
    trimmed = trimmed.replaceAll(RegExp(r"[。.]+$"), "");
    return trimmed.isEmpty ? text : trimmed;
  }
}

/// The shelf of built-in profiles.
abstract final class PhotographerProfiles {
  /// Street/documentary: wider frames, faster copy, colour-negative stock.
  static const PhotographerProfile documentary = PhotographerProfile(
    id: "documentary",
    name: "纪实",
    tagline: "抓拍当下，多留一点环境",
    sceneBias: <PhotoScene, double>{
      PhotoScene.portrait: 0.15,
      PhotoScene.landscape: 0.30,
      PhotoScene.architecture: 0.22,
      PhotoScene.food: 0.12,
    },
    compositionBias: <CompositionKind>[
      CompositionKind.thirds,
      CompositionKind.environment,
      CompositionKind.center,
      CompositionKind.halfBody,
    ],
    zoomBias: 0.94,
    filmId: "cc",
    copyTone: CopyTone.brief,
  );

  /// Portrait: tighter frames, skin-first stock, coaching that explains why.
  static const PhotographerProfile portrait = PhotographerProfile(
    id: "portrait",
    name: "人像",
    tagline: "把人拍好，肤色优先",
    sceneBias: <PhotoScene, double>{
      PhotoScene.portrait: 0.42,
      PhotoScene.pet: 0.18,
      PhotoScene.food: 0.06,
    },
    compositionBias: <CompositionKind>[
      CompositionKind.halfBody,
      CompositionKind.closeUp,
      CompositionKind.thirds,
      CompositionKind.center,
    ],
    zoomBias: 1.06,
    filmId: "portra400",
    copyTone: CopyTone.teach,
  );

  static const List<PhotographerProfile> all = <PhotographerProfile>[
    documentary,
    portrait,
  ];

  static PhotographerProfile byId(String? id) {
    for (final PhotographerProfile profile in all) {
      if (profile.id == id) return profile;
    }
    return documentary;
  }
}
