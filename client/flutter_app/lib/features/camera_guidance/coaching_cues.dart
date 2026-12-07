import "auto_composition.dart";

/// What the cue is about. These are the six things a photographer actually
/// says out loud to the person in front of the lens.
enum CueCategory {
  eyes,
  expression,
  head,
  hands,
  body,
  motion,
}

extension CueCategoryLabel on CueCategory {
  String get label => switch (this) {
        CueCategory.eyes => "眼神",
        CueCategory.expression => "表情",
        CueCategory.head => "头和脸",
        CueCategory.hands => "手",
        CueCategory.body => "身体",
        CueCategory.motion => "动起来",
      };
}

/// One thing to say. [selfieText] is the version for the person holding the
/// phone, phrased as a reminder to themselves.
class CoachingCue {
  const CoachingCue({
    required this.category,
    required this.text,
    required this.selfieText,
  });

  final CueCategory category;
  final String text;
  final String selfieText;

  String forSelfie(bool selfie) => selfie ? selfieText : text;
}

/// Short lines the photographer can say out loud, so nobody stands frozen in
/// front of the camera. Every line is a small, doable action.
abstract final class CoachingCues {
  static const List<CoachingCue> all = <CoachingCue>[
    CoachingCue(
      category: CueCategory.eyes,
      text: "眼睛看远处，别看镜头",
      selfieText: "眼睛看镜头上方一点，眼睛更有神",
    ),
    CoachingCue(
      category: CueCategory.eyes,
      text: "看我这边，然后看回远处",
      selfieText: "先看屏幕，再抬头看远处",
    ),
    CoachingCue(
      category: CueCategory.expression,
      text: "笑一下，不用露齿",
      selfieText: "嘴角放松，微微笑一下",
    ),
    CoachingCue(
      category: CueCategory.expression,
      text: "深呼吸，肩膀放下来",
      selfieText: "深呼吸，肩膀放下来",
    ),
    CoachingCue(
      category: CueCategory.head,
      text: "头往我这边歪一点",
      selfieText: "头微微歪一点",
    ),
    CoachingCue(
      category: CueCategory.head,
      text: "下巴收一点，往前探一点",
      selfieText: "下巴收一点，往前探一点",
    ),
    CoachingCue(
      category: CueCategory.hands,
      text: "手扶一下帽檐",
      selfieText: "手扶一下头发",
    ),
    CoachingCue(
      category: CueCategory.hands,
      text: "一只手插兜，另一只手自然垂着",
      selfieText: "一只手插兜，另一只手自然垂着",
    ),
    CoachingCue(
      category: CueCategory.hands,
      text: "手里拿点东西，咖啡或者手机",
      selfieText: "手里拿点东西，咖啡或者手机",
    ),
    CoachingCue(
      category: CueCategory.body,
      text: "身体侧一点，脸还是朝我",
      selfieText: "身体侧一点，脸还是朝镜头",
    ),
    CoachingCue(
      category: CueCategory.body,
      text: "重心放在后脚上，腿会显长",
      selfieText: "重心放在后脚上，腿会显长",
    ),
    CoachingCue(
      category: CueCategory.motion,
      text: "朝我走两步，我喊停就停",
      selfieText: "往前走两步，停下来再拍",
    ),
    CoachingCue(
      category: CueCategory.motion,
      text: "转身回个头",
      selfieText: "转身回个头",
    ),
  ];

  /// Cues that make sense for what is in the frame. Scenery and objects have
  /// nothing to say to a subject, so they get none.
  static List<CoachingCue> forScene(PhotoScene scene) {
    return switch (scene) {
      PhotoScene.portrait || PhotoScene.pet => all,
      _ => const <CoachingCue>[],
    };
  }
}
