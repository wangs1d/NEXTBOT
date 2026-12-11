import "auto_composition.dart";
import "composition_candidates.dart";
import "look_presets.dart";
import "photo_auto_enhance.dart";
import "pose_guidance.dart";

/// How the viewfinder talks to the user.
///
/// [brief] is the default: one short command, no filler. [teach] keeps the
/// command but appends the reason, for the profile that wants to explain the
/// craft while the user shoots.
enum CopyTone { brief, teach }

/// 拍后修图的方向。风景要"通透"（压灰、提对比、干净的蓝），人像要"肤色
/// 柔和"，纪实保持原样。它是人设的一部分：换人设，成片的调子也跟着换。
class RetouchPreset {
  const RetouchPreset({
    required this.id,
    required this.label,
    this.exposure = 1,
    this.contrast = 1,
    this.saturation = 1,
    this.warmth = 0,
    this.clarity = 0,
  });

  final String id;
  final String label;

  /// 在胶卷基础上的增益（1 = 不变）。
  final double exposure;
  final double contrast;
  final double saturation;

  /// 冷暖，-1..1（0.03 大约是 8 个色阶的偏移）。
  final double warmth;

  /// 通透度，0..1：局部对比 + 去灰。0 = 不动。
  final double clarity;

  /// 把这一档修图叠到胶卷算出来的调整值上。
  PhotoAdjustments apply(PhotoAdjustments base) => PhotoAdjustments(
        exposure: (base.exposure * exposure).clamp(0.8, 1.55).toDouble(),
        contrast: (base.contrast * contrast).clamp(0.85, 1.35).toDouble(),
        saturation: (base.saturation * saturation).clamp(0.0, 1.45).toDouble(),
        warmth: (base.warmth + warmth).clamp(-0.10, 0.10).toDouble(),
      );
}

/// 一档修图的库。id 用来持久化，和胶卷的 id 一样。
abstract final class RetouchPresets {
  /// 原样：人设只给胶卷，不额外修。
  static const RetouchPreset none = RetouchPreset(id: "none", label: "原样");

  /// 通透：风景用。压一点高光、加中灰对比，天空更干净。
  static const RetouchPreset clear = RetouchPreset(
    id: "clear",
    label: "通透",
    exposure: 0.99,
    contrast: 1.08,
    saturation: 1.04,
    warmth: -0.012,
    clarity: 0.45,
  );

  /// 肤色柔和：人像用。略提亮，少加对比，保护肤色。
  static const RetouchPreset skinSoft = RetouchPreset(
    id: "skinSoft",
    label: "肤色柔和",
    exposure: 1.04,
    contrast: 1.0,
    saturation: 0.98,
    warmth: 0.015,
    clarity: 0.12,
  );

  /// 纪实：只按胶卷来，不动高光。
  static const RetouchPreset faithful = RetouchPreset(
    id: "faithful",
    label: "原色",
    clarity: 0.18,
  );

  static const List<RetouchPreset> all = <RetouchPreset>[
    clear,
    skinSoft,
    faithful,
    none,
  ];

  static RetouchPreset byId(String? id) {
    for (final RetouchPreset preset in all) {
      if (preset.id == id) return preset;
    }
    return none;
  }
}

/// A switchable "photographer personality": the same camera, different
/// defaults.
///
/// A profile is not a skin. It changes real decisions: which framing is offered
/// first, how tight the recommended frame is, which film stock is loaded, how
/// the saved photo is retouched, which stances are coached, and how the
/// coaching is phrased. Two profiles must produce visibly different behaviour
/// on the same scene, otherwise switching is pointless.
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
    this.retouchId = "none",
    this.poseTemplates = const <PoseTemplateId>[],
    this.wideAngleBias = 0,
  });

  /// Stable id used by persistence and tests.
  final String id;

  /// Short label shown on the chip: "纪实" / "人像" / "风景".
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

  /// 拍后修图的方向（[RetouchPresets] 的 id）。
  final String retouchId;

  /// 这个人设会提示的姿势模板。空表示不限（自由拍摄时按骨架自己猜）。
  final List<PoseTemplateId> poseTemplates;

  /// 广角倾向：≥ 0.5 时风景自动焦段会把镜头往广角端拉（0.5×/1×），
  /// 不够宽时提示"往后退两步"。
  final double wideAngleBias;

  /// Default stock for this profile.
  FilmLook get film => FilmLooks.byId(filmId);

  /// 拍后修图的方向。
  RetouchPreset get retouch => RetouchPresets.byId(retouchId);

  /// 这个人设会不会提示这个姿势。
  bool coachesPose(PoseTemplateId template) =>
      poseTemplates.isEmpty || poseTemplates.contains(template);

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
    retouchId: "faithful",
    poseTemplates: <PoseTemplateId>[
      PoseTemplateId.naturalStanding,
      PoseTemplateId.walking,
    ],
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
    retouchId: "skinSoft",
    poseTemplates: <PoseTemplateId>[
      PoseTemplateId.naturalStanding,
      PoseTemplateId.profile,
      PoseTemplateId.lookingBack,
      PoseTemplateId.chinRest,
      PoseTemplateId.handsOnHips,
      PoseTemplateId.leaningWall,
    ],
  );

  /// 风景：对应 DOKA 里那位"先找地平线"的摄影师。优先三分地平线和对称，
  /// 偏好广角，修图偏通透。
  static const PhotographerProfile landscape = PhotographerProfile(
    id: "landscape",
    name: "风景",
    tagline: "等光、端平、退远一点",
    sceneBias: <PhotoScene, double>{
      PhotoScene.landscape: 0.55,
      PhotoScene.architecture: 0.35,
      PhotoScene.plant: 0.20,
    },
    compositionBias: <CompositionKind>[
      CompositionKind.thirds,
      CompositionKind.symmetry,
      CompositionKind.skyRoom,
      CompositionKind.environment,
    ],
    zoomBias: 0.92,
    filmId: "cc",
    copyTone: CopyTone.teach,
    retouchId: "clear",
    wideAngleBias: 0.7,
    // 风景不指点身体动作：有的是人站在景里，那是人像的事。
    poseTemplates: <PoseTemplateId>[PoseTemplateId.naturalStanding],
  );

  static const List<PhotographerProfile> all = <PhotographerProfile>[
    documentary,
    portrait,
    landscape,
  ];

  static PhotographerProfile byId(String? id) {
    for (final PhotographerProfile profile in all) {
      if (profile.id == id) return profile;
    }
    return documentary;
  }
}
