import "dart:math" as math;

import "package:flutter/painting.dart";

/// 一张画面的审美打分，四个维度各 0..100：
///
/// * [subject] 主体：够不够大、头脚有没有被切掉；
/// * [composition] 构图：有没有压在三分点/三分线上，或者居中对称；
/// * [completeness] 完整度：主体有没有贴边、被取景面裁掉；
/// * [aesthetics] 美感：亮度是否在中间调、色彩有没有层次。
///
/// 这是规则打分器，不是"这张照片美不美"的判断：每一项都对应一件用户能
/// 改进的具体事情，所以它可以用来给候选构图排序、给连拍择优、在风景里
/// 说出"往上或往下一点"。第二步的学习型模型也是拿它当标注器。
class AestheticScore {
  const AestheticScore({
    required this.subject,
    required this.composition,
    required this.completeness,
    required this.aesthetics,
  });

  /// 没有主体时的"空"分：只剩构图、完整度和美感三项参与。
  static const AestheticScore neutral = AestheticScore(
    subject: 50,
    composition: 50,
    completeness: 50,
    aesthetics: 50,
  );

  final double subject;
  final double composition;
  final double completeness;
  final double aesthetics;

  /// 加权总分 0..100。主体 30、构图 30、完整度 20、美感 20。
  double get total => (subject * 0.30 +
          composition * 0.30 +
          completeness * 0.20 +
          aesthetics * 0.20)
      .clamp(0.0, 100.0)
      .toDouble();

  /// 一句话说清最该改的是哪一项。
  String get weakestAdvice {
    final Map<String, double> parts = <String, double>{
      "主体": subject,
      "构图": composition,
      "完整度": completeness,
      "美感": aesthetics,
    };
    String key = "构图";
    double low = 101;
    for (final MapEntry<String, double> entry in parts.entries) {
      if (entry.value < low) {
        low = entry.value;
        key = entry.key;
      }
    }
    return switch (key) {
      "主体" => "主体再大一点，或别切到头和脚",
      "构图" => "把主体挪到三分线上",
      "完整度" => "退后一点，别让主体贴边",
      _ => "找一处光线更匀的位置",
    };
  }
}

/// 一帧里能拿来打分的所有信息。都会在引导过程中算好，打分本身不额外扫像素。
class FrameAestheticInput {
  const FrameAestheticInput({
    this.subjectRect,
    this.frameRect,
    this.subjectScene = true,
    this.peopleCount = 1,
    this.faceVisible = true,
    this.headCut = false,
    this.feetCut = false,
    this.horizonRatio,
    this.skyRatio = 0.5,
    this.brightness = 0.5,
    this.contrast = 0.2,
    this.saturation = 0.3,
    this.horizonRadians = 0,
    this.backlit = false,
  });

  /// 主体框（归一化）。物体类主体（美食、花）框就是整张的主体。
  final Rect? subjectRect;

  /// 推荐的取景框。为 null 时没有"该多大"的参照，主体尺寸按画面占比算。
  final Rect? frameRect;

  /// 是否按"有主体"打分。风景没有可裁进画面的人，主体项不参与。
  final bool subjectScene;

  /// 画面里的人数。≥ 2 时构图看并排/对称，而不是三分。
  final int peopleCount;

  /// 有没有看到脸。看不到脸时"切头"无从判断，不算。
  final bool faceVisible;

  /// 头顶贴到画面上沿 / 脚踝看不到且框底贴到下沿。
  final bool headCut;
  final bool feetCut;

  /// 地平线在画面上的高度（0..1），风景用；其他场景为 null。
  final double? horizonRatio;

  /// 天空占上部的比例，用来决定地平线该去上三分还是下三分。
  final double skyRatio;
  final double brightness;
  final double contrast;
  final double saturation;
  final double horizonRadians;
  final bool backlit;
}

/// 四维规则打分器。
abstract final class AestheticScorer {
  static AestheticScore score(FrameAestheticInput input) {
    final double subject = input.subjectScene ? _subject(input) : 50;
    final double composition =
        input.subjectScene ? _composition(input) : _sceneryComposition(input);
    final double completeness =
        input.subjectScene ? _completeness(input) : _sceneryCompleteness(input);
    final double aesthetics = _aesthetics(input);
    return AestheticScore(
      subject: subject.clamp(0.0, 100.0).toDouble(),
      composition: composition.clamp(0.0, 100.0).toDouble(),
      completeness: completeness.clamp(0.0, 100.0).toDouble(),
      aesthetics: aesthetics.clamp(0.0, 100.0).toDouble(),
    );
  }

  // ---------------------------------------------------------------------
  // 主体：够不够大、头脚有没有被切掉
  // ---------------------------------------------------------------------
  static double _subject(FrameAestheticInput input) {
    final Rect? subject = input.subjectRect;
    final Rect? frame = input.frameRect;
    if (subject == null || subject.isEmpty) return 0;
    // 合影看整体宽度：两个人加起来占满画面宽度的一半以上才"够大"。
    final double fill = frame != null && !frame.isEmpty
        ? math.max(subject.width / frame.width, subject.height / frame.height)
        : math.max(subject.width * 1.8, subject.height * 1.2);
    // 0.55 以下偏小，1.0 正好，1.3 以上太大（会被裁）。
    final double size = fill <= 1.0
        ? 30 + 70 * (fill / 0.55).clamp(0.0, 1.0)
        : fill <= 1.3
            ? 100
            : (100 - (fill - 1.3) * 200).clamp(0.0, 100.0);
    double penalty = 0;
    if (input.faceVisible && input.headCut) penalty += 35;
    if (input.feetCut) penalty += 25;
    return (size - penalty).clamp(0.0, 100.0);
  }

  // ---------------------------------------------------------------------
  // 构图：三分偏移 / 左右对称
  // ---------------------------------------------------------------------
  static const List<double> _thirds = <double>[1 / 3, 2 / 3];
  static const double _centerBand = 0.06;

  static double _composition(FrameAestheticInput input) {
    final Rect? subject = input.subjectRect;
    if (subject == null || subject.isEmpty) return 50;
    final Offset c = subject.center;
    if (input.peopleCount >= 2) {
      // 并排合影：整体居中，或者两人分在中线两侧。
      final double offset = (c.dx - 0.5).abs();
      return (100 - offset * 220).clamp(0.0, 100.0);
    }
    final double dx = _distanceToRule(c.dx);
    final double dy = _distanceToRule(c.dy);
    // 三分点（两个都靠上）比只在一条线上更好；居中对称也算合格。
    final bool onPoint = dx < 0.05 && dy < 0.05;
    final bool onLine = dx < 0.05 || dy < 0.05;
    final bool centred =
        (c.dx - 0.5).abs() < _centerBand && (c.dy - 0.5).abs() < 0.12;
    if (onPoint) return 100;
    if (centred || onLine) return 84;
    final double miss =
        math.min(math.sqrt(dx * dx + dy * dy), (c.dx - 0.5).abs() * 2.2);
    return (84 - miss * 260).clamp(0.0, 84.0);
  }

  static double _distanceToRule(double value) =>
      _thirds.map((double t) => (value - t).abs()).reduce(math.min);

  // ---------------------------------------------------------------------
  // 完整度：贴边 / 被裁
  // ---------------------------------------------------------------------
  static double _completeness(FrameAestheticInput input) {
    final Rect? subject = input.subjectRect;
    if (subject == null || subject.isEmpty) return 35;
    const double edge = 0.02;
    double score = 100;
    // 主体本身贴到取景面的边缘：再动一点就切了。
    if (subject.left < edge || subject.right > 1 - edge) score -= 22;
    if (subject.top < edge || subject.bottom > 1 - edge) score -= 18;
    // 推荐框已经放不下（框被裁）：说明主体比画面还大。
    final Rect? frame = input.frameRect;
    if (frame != null &&
        (subject.width > frame.width * 1.15 ||
            subject.height > frame.height * 1.15)) {
      score -= 18;
    }
    if (input.feetCut) score -= 20;
    return score.clamp(0.0, 100.0);
  }

  // ---------------------------------------------------------------------
  // 美感：亮度、色彩层次
  // ---------------------------------------------------------------------
  static double _aesthetics(FrameAestheticInput input) {
    // 亮度：中间调最好，过暗过亮都掉分。
    final double exposure =
        (100 - (input.brightness - 0.52).abs() * 190).clamp(0.0, 100.0);
    // 对比：0.18–0.35 有层次；太平或太硬都掉分。
    final double contrast = input.contrast < 0.18
        ? (input.contrast / 0.18 * 82).clamp(0.0, 82.0)
        : input.contrast <= 0.36
            ? 100
            : (100 - (input.contrast - 0.36) * 220).clamp(0.0, 100.0);
    // 色彩：太灰或过饱和都不好。
    final double colour = input.saturation < 0.14
        ? 55 + input.saturation * 200
        : input.saturation <= 0.55
            ? 100
            : (100 - (input.saturation - 0.55) * 160).clamp(0.0, 100.0);
    double value = exposure * 0.46 + contrast * 0.30 + colour * 0.24;
    if (input.horizonRadians.abs() > 0.061) {
      // 歪的地平线是能马上改的一分。
      value -= (input.horizonRadians.abs() - 0.061).clamp(0.0, 1.0) * 40;
    }
    if (input.backlit) value -= 18;
    return value.clamp(0.0, 100.0);
  }

  // ---------------------------------------------------------------------
  // 风景：地平线三分 + 天地比例
  // ---------------------------------------------------------------------
  static double _sceneryComposition(FrameAestheticInput input) {
    final double? horizon = input.horizonRatio;
    if (horizon == null) return 55;
    final double target = input.skyRatio >= 0.5 ? 1 / 3 : 2 / 3;
    final double miss = (horizon - target).abs();
    return (100 - miss * 330).clamp(0.0, 100.0);
  }

  static double _sceneryCompleteness(FrameAestheticInput input) {
    final double? horizon = input.horizonRatio;
    if (horizon == null) return 60;
    // 地平线压在画面最上或最下：天地比例失衡，像随手摁的。
    if (horizon < 0.10 || horizon > 0.90) return 45;
    return 100;
  }
}
