import "package:flutter/painting.dart";

import "auto_composition.dart";
import "auto_frame.dart";

/// The framing rules the camera can coach. Each one is a plain rule a person
/// can be told in one sentence; nothing here needs photography vocabulary.
enum CompositionKind {
  fullBody,
  halfBody,
  thirds,
  center,
  environment,
  closeUp,
  skyRoom,
  symmetry,
  topDown,
  sideBySide,
}

/// One selectable framing: where the subject should sit, what it is called,
/// and why it works. [why] doubles as the after-shot lesson card.
class CompositionCandidate {
  CompositionCandidate({
    required this.kind,
    required this.title,
    required this.rect,
    required this.why,
    required this.moveHint,
  });

  final CompositionKind kind;
  final String title;
  final Rect rect;

  /// One sentence shown on the lesson card after the shot.
  final String why;

  /// The first thing to do when this framing is selected.
  final String moveHint;
}

/// At most three framings that make sense for what is in the frame.
///
/// The rule comes from the market: an app that lists every rule it knows
/// leaves the user reading instead of shooting. Only framings that fit the
/// current scene are offered, and never more than three.
abstract final class CompositionCandidates {
  static const int maxCandidates = 3;

  static List<CompositionCandidate> forScene(
    PhotoScene scene, {
    bool fullBody = false,
    double subjectCenterX = 0.5,
    int peopleCount = 1,
  }) {
    // 合影是另一套规则：两个人并排、居中对称，和单人"半身 / 三分"不是一回事。
    if (peopleCount >= 2 && scene == PhotoScene.portrait) {
      return _group(peopleCount);
    }
    final double side = subjectCenterX < 0.43
        ? 0.34
        : subjectCenterX > 0.57
            ? 0.66
            : 0.66;
    final List<CompositionCandidate> all = switch (scene) {
      PhotoScene.portrait => <CompositionCandidate>[
          if (fullBody)
            CompositionCandidate(
              kind: CompositionKind.fullBody,
              title: "全身 · 保留环境",
              rect: Rect.fromCenter(
                  center: Offset(0.5, 0.49), width: 0.38, height: 0.76),
              why: "人物占画面一半高，头顶和脚下都留了空间，所以不显拥挤。",
              moveHint: "退后一步，把脚拍全",
            )
          else
            CompositionCandidate(
              kind: CompositionKind.halfBody,
              title: "半身 · 突出人物",
              rect: Rect.fromCenter(
                  center: Offset(0.5, 0.49), width: 0.54, height: 0.62),
              why: "半身最容易出片：人够大，背景也还在。",
              moveHint: "靠近一点",
            ),
          CompositionCandidate(
            kind: CompositionKind.thirds,
            title: "三分 · 视线留白",
            rect: Rect.fromCenter(
                center: Offset(side, 0.49), width: 0.40, height: 0.66),
            why: "人物放在三分线上，朝向的一侧留了空间，画面有呼吸感。",
            moveHint: "把人物挪到三分线",
          ),
          CompositionCandidate(
            kind: CompositionKind.environment,
            title: "人小景大",
            rect: Rect.fromCenter(
                center: Offset(0.5, 0.52), width: 0.26, height: 0.46),
            why: "人小、景大，风景成了主角，人是点睛。",
            moveHint: "退远一点，让环境进来",
          ),
        ],
      PhotoScene.food => <CompositionCandidate>[
          CompositionCandidate(
            kind: CompositionKind.topDown,
            title: "俯拍 · 居中",
            rect: Rect.fromCenter(
                center: Offset(0.5, 0.5), width: 0.66, height: 0.50),
            why: "垂直俯拍最干净，盘子居中，桌面就是背景。",
            moveHint: "举高，垂直俯拍",
          ),
          CompositionCandidate(
            kind: CompositionKind.thirds,
            title: "三分 · 特写",
            rect: Rect.fromCenter(
                center: Offset(0.36, 0.48), width: 0.50, height: 0.44),
            why: "主体放在三分点，细节更突出，画面不呆板。",
            moveHint: "靠近一点，挪到三分点",
          ),
          CompositionCandidate(
            kind: CompositionKind.environment,
            title: "带环境",
            rect: Rect.fromCenter(
                center: Offset(0.5, 0.52), width: 0.50, height: 0.40),
            why: "把桌面和周围一起拍进来，更有现场感。",
            moveHint: "退后一点",
          ),
        ],
      PhotoScene.pet => <CompositionCandidate>[
          CompositionCandidate(
            kind: CompositionKind.thirds,
            title: "视线留白",
            rect: Rect.fromCenter(
                center: Offset(0.42, 0.50), width: 0.60, height: 0.56),
            why: "在它看向的一侧留出空间，画面才有故事。",
            moveHint: "蹲低，跟它一样高",
          ),
          CompositionCandidate(
            kind: CompositionKind.center,
            title: "居中 · 主体突出",
            rect: Rect.fromCenter(
                center: Offset(0.5, 0.52), width: 0.50, height: 0.50),
            why: "居中最稳，主体一眼就能看到。",
            moveHint: "把它放到画面中间",
          ),
          CompositionCandidate(
            kind: CompositionKind.environment,
            title: "人小景大",
            rect: Rect.fromCenter(
                center: Offset(0.5, 0.50), width: 0.40, height: 0.40),
            why: "环境交代了它在哪，主体小但清楚。",
            moveHint: "退远一点",
          ),
        ],
      PhotoScene.landscape => <CompositionCandidate>[
          CompositionCandidate(
            kind: CompositionKind.thirds,
            title: "三分地平线",
            rect: Rect.fromLTWH(0.06, 0.14, 0.88, 0.72),
            why: "地平线压在下三分，天空和地面各占其位。",
            moveHint: "把地平线放到下三分",
          ),
          CompositionCandidate(
            kind: CompositionKind.skyRoom,
            title: "天空留白",
            rect: Rect.fromLTWH(0.06, 0.30, 0.88, 0.56),
            why: "天空占大半，画面更开阔。",
            moveHint: "手机往下压一点",
          ),
          CompositionCandidate(
            kind: CompositionKind.symmetry,
            title: "对称",
            rect: Rect.fromCenter(
                center: Offset(0.5, 0.5), width: 0.80, height: 0.66),
            why: "对称构图最安静，适合倒影和建筑。",
            moveHint: "找到中线，两边对齐",
          ),
        ],
      PhotoScene.architecture => <CompositionCandidate>[
          CompositionCandidate(
            kind: CompositionKind.fullBody,
            title: "保留边缘",
            rect: Rect.fromLTWH(0.10, 0.14, 0.80, 0.72),
            why: "建筑完整入镜，边缘不被切掉，才显得大气。",
            moveHint: "退后一点，把楼拍全",
          ),
          CompositionCandidate(
            kind: CompositionKind.symmetry,
            title: "对称居中",
            rect: Rect.fromCenter(
                center: Offset(0.5, 0.48), width: 0.60, height: 0.72),
            why: "中轴对称让建筑更庄重。",
            moveHint: "站到中线上",
          ),
          CompositionCandidate(
            kind: CompositionKind.environment,
            title: "人小景大",
            rect: Rect.fromCenter(
                center: Offset(0.5, 0.46), width: 0.44, height: 0.60),
            why: "让天空和地面一起进来，建筑更有气势。",
            moveHint: "手机放低一点",
          ),
        ],
      PhotoScene.plant => <CompositionCandidate>[
          CompositionCandidate(
            kind: CompositionKind.center,
            title: "简洁背景",
            rect: Rect.fromCenter(
                center: Offset(0.5, 0.50), width: 0.56, height: 0.56),
            why: "背景越简单，花叶越突出。",
            moveHint: "换个角度，让背景干净",
          ),
          CompositionCandidate(
            kind: CompositionKind.closeUp,
            title: "特写",
            rect: Rect.fromCenter(
                center: Offset(0.5, 0.50), width: 0.68, height: 0.62),
            why: "贴近拍，细节和质感都出来了。",
            moveHint: "靠近一点",
          ),
          CompositionCandidate(
            kind: CompositionKind.thirds,
            title: "三分",
            rect: Rect.fromCenter(
                center: Offset(0.36, 0.46), width: 0.46, height: 0.46),
            why: "主体放三分点，留白让画面更透气。",
            moveHint: "挪到三分点",
          ),
        ],
      _ => <CompositionCandidate>[
          CompositionCandidate(
            kind: CompositionKind.center,
            title: "居中",
            rect: Rect.fromCenter(
                center: Offset(0.5, 0.50), width: 0.56, height: 0.56),
            why: "居中最稳，主体一眼就能看到。",
            moveHint: "把主体放到中间",
          ),
          CompositionCandidate(
            kind: CompositionKind.thirds,
            title: "三分",
            rect: Rect.fromCenter(
                center: Offset(0.36, 0.48), width: 0.46, height: 0.46),
            why: "主体放三分点，比居中更有张力。",
            moveHint: "挪到三分点",
          ),
          CompositionCandidate(
            kind: CompositionKind.closeUp,
            title: "特写",
            rect: Rect.fromCenter(
                center: Offset(0.5, 0.50), width: 0.70, height: 0.62),
            why: "贴近主体，细节更抓人。",
            moveHint: "靠近一点",
          ),
        ],
    };
    return all.take(maxCandidates).toList(growable: false);
  }

  /// 合影：三个人以内给"并排 / 对称 / 人小景大"，更多人只留前两个——
  /// 一排站不下时"退远一点"比"换个规则"更有用。
  static List<CompositionCandidate> _group(int peopleCount) {
    final FrameOccupancy occupancy = AutoFrame.occupancyForGroup(peopleCount);
    const String note = "三个人以上时，中间的人可以稍微往前站一点";
    return <CompositionCandidate>[
      CompositionCandidate(
        kind: CompositionKind.sideBySide,
        title: "并排 · 都在画面里",
        rect: Rect.fromCenter(
          center: const Offset(0.5, 0.49),
          width: occupancy.width,
          height: occupancy.height,
        ),
        why: peopleCount > 2 ? "所有人都在同一高度并排站，谁也不被挡住。$note" : "两个人并排，肩线齐平，谁也不被对方挡住。",
        moveHint: peopleCount > 2 ? "排成一排，左右留出边" : "让两个人并排站",
      ),
      CompositionCandidate(
        kind: CompositionKind.symmetry,
        title: "对称 · 两人居中",
        rect: Rect.fromCenter(
          center: const Offset(0.5, 0.49),
          width: (occupancy.width - 0.10).clamp(0.30, 0.90).toDouble(),
          height: occupancy.height,
        ),
        why: "两个人分在画面中线两侧，画面最稳。",
        moveHint: "站到画面中线两边",
      ),
      if (peopleCount <= 3)
        CompositionCandidate(
          kind: CompositionKind.environment,
          title: "人小景大",
          rect: Rect.fromCenter(
            center: const Offset(0.5, 0.52),
            width: (occupancy.width - 0.22).clamp(0.30, 0.90).toDouble(),
            height: 0.50,
          ),
          why: "人小、景大，适合旅行合影，背景也交代了在哪。",
          moveHint: "退远一点，让环境进来",
        ),
    ].take(maxCandidates).toList(growable: false);
  }
}
