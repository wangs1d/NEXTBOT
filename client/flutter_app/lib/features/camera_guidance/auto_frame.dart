import "dart:math" as math;

import "package:flutter/painting.dart";

import "auto_composition.dart";

/// The recommended framing box and the zoom needed to fill it.
///
/// The box is a rectangle with rounded corners, not a circle: it previews the
/// area the subject should occupy, so the user can judge "head and feet fit"
/// at a glance. The camera then walks the zoom towards it in a couple of
/// steps instead of hunting continuously.
/// 目标占空比：宽、高都相对取景面归一化。
class FrameOccupancy {
  const FrameOccupancy(this.width, this.height);

  final double width;
  final double height;
}

abstract final class AutoFrame {
  /// 各场景的目标占空比。全身与合影是例外，不跟随场景默认值。
  static FrameOccupancy occupancyFor(
    PhotoScene scene, {
    bool fullBody = false,
    int groupCount = 1,
    double heightScale = 1.0,
  }) {
    final FrameOccupancy raw;
    if (groupCount >= 2) {
      raw = const FrameOccupancy(0.78, 0.62);
    } else {
      raw = switch (scene) {
        PhotoScene.portrait => fullBody
            ? const FrameOccupancy(0.38, 0.74)
            : const FrameOccupancy(0.54, 0.62),
        PhotoScene.pet => const FrameOccupancy(0.60, 0.56),
        PhotoScene.food => const FrameOccupancy(0.66, 0.50),
        PhotoScene.plant => const FrameOccupancy(0.56, 0.56),
        PhotoScene.object => const FrameOccupancy(0.56, 0.56),
        PhotoScene.architecture => const FrameOccupancy(0.80, 0.72),
        PhotoScene.landscape => const FrameOccupancy(0.88, 0.72),
        PhotoScene.unknown => const FrameOccupancy(0.56, 0.56),
      };
    }
    if ((heightScale - 1).abs() < 0.001) return raw;
    return FrameOccupancy(
      raw.width,
      (raw.height * heightScale).clamp(0.10, 0.95).toDouble(),
    );
  }

  /// 固定在锚点的目标框，不随主体位置移动。
  static Rect targetRectFor({
    required PhotoScene scene,
    required Offset anchor,
    bool fullBody = false,
    int groupCount = 1,
    double heightScale = 1.0,
  }) {
    final FrameOccupancy o = occupancyFor(
      scene,
      fullBody: fullBody,
      groupCount: groupCount,
      heightScale: heightScale,
    );
    // 安全区约束：不贴边、不坍缩，同时保持框心严格等于锚点——贴着边缘时
    // 收缩尺寸而不是平移框，否则"框心=锚点"就不成立。
    const double edge = 0.04;
    final double maxWidth =
        2 * math.min(anchor.dx - edge, 1 - edge - anchor.dx);
    final double maxHeight =
        2 * math.min(anchor.dy - edge, 1 - edge - anchor.dy);
    final double width = o.width.clamp(0.10, maxWidth).toDouble();
    final double height = o.height.clamp(0.10, maxHeight).toDouble();
    return Rect.fromCenter(center: anchor, width: width, height: height);
  }

  /// Subject margins per scene, as fractions of the subject box.
  static Rect? rectFor(PhotoScene scene, Rect? subject) {
    if (subject == null || subject.isEmpty) return null;
    final (double sides, double top, double bottom) = switch (scene) {
      PhotoScene.portrait => (0.10, 0.20, 0.08),
      PhotoScene.pet => (0.12, 0.14, 0.10),
      PhotoScene.food => (0.10, 0.12, 0.10),
      PhotoScene.plant => (0.12, 0.14, 0.12),
      PhotoScene.object => (0.12, 0.14, 0.12),
      _ => (0.08, 0.10, 0.08),
    };
    final double dx = subject.width * sides;
    final double topExtra = subject.height * top;
    final double bottomExtra = subject.height * bottom;
    double left = subject.left - dx;
    double right = subject.right + dx;
    double upper = subject.top - topExtra;
    double lower = subject.bottom + bottomExtra;
    // Keep the box inside the viewfinder and never let it collapse.
    const double edge = 0.045;
    left = left.clamp(edge, 1 - edge - 0.12).toDouble();
    right = right.clamp(left + 0.12, 1 - edge).toDouble();
    upper = upper.clamp(edge, 1 - edge - 0.12).toDouble();
    lower = lower.clamp(upper + 0.12, 1 - edge).toDouble();
    return Rect.fromLTRB(left, upper, right, lower);
  }

  /// How tall the subject should be in the final frame, per scene.
  static double targetFill(PhotoScene scene) => switch (scene) {
        PhotoScene.portrait => 0.62,
        PhotoScene.pet => 0.56,
        PhotoScene.food => 0.60,
        PhotoScene.plant => 0.56,
        PhotoScene.object => 0.56,
        PhotoScene.landscape => 0.60,
        PhotoScene.architecture => 0.60,
        PhotoScene.unknown => 0,
      };

  /// 自动推镜的数字变焦上限。超过这个倍率的画面是裁切插值，画质撑不住；
  /// 需要更大的主体就让用户走近，而不是把镜头一路推到糊。
  static const double maxAutoZoom = 3.0;

  /// 单次命令允许的最大焦距变化倍数。检测结果回来之前镜头已经动完，
  /// 一步 1.8 倍既能把 1x 两步推到 3x，又不会因为检测滞后冲过头。
  static const double maxStepFactor = 1.8;

  /// 判定"框已经被填满"的容差。推镜本身用更紧的 0.04 死区，这里放宽到
  /// 0.10，避免镜头刚停、检测抖一下就把阶段从 aligning 推回 framing。
  static const double fillTolerance = 0.10;

  /// 推镜死区：填充误差小于它就认为已经对齐，不再发命令。
  static const double deadbandRatio = 0.04;

  /// 主体占空比：主体在目标框里的填充程度，1 表示刚好填满。
  ///
  /// 取宽、高两个维度里更"满"的那一个：长宽比不一致时，先顶到框的那一维
  /// 就代表主体已经撑满，另一维留白是正常的。若按较空的一维算，窄高的
  /// 人物永远填不满一个偏方的框，镜头会一直往里推直到把人裁掉。
  static double? fillRatio(Rect? subject, Rect frame) {
    if (subject == null || subject.isEmpty) return null;
    if (frame.width <= 0 || frame.height <= 0) return null;
    final double byWidth = subject.width / frame.width;
    final double byHeight = subject.height / frame.height;
    return math.max(byWidth, byHeight);
  }

  /// The next zoom level, or null when the frame is close enough.
  ///
  /// 这是一个比例闭环，不是"每步挪一点"：目标倍率一次算到位，再按
  /// [maxStepFactor] 分步走过去，所以 1x → 3x 只需要两条命令，而不是
  /// 走三步就被预算卡死、永远填不满框。
  static double? nextZoom({
    required PhotoScene scene,
    required Rect? subject,
    required Rect frame,
    required Offset anchor,
    required double current,
    required double min,
    required double max,
    double tolerance = deadbandRatio,
  }) {
    if (scene == PhotoScene.unknown) return null;
    final double? ratio = fillRatio(subject, frame);
    if (ratio == null || ratio <= 0) return null;
    if ((ratio - 1).abs() <= tolerance) return null;
    // Do not chase a subject that is drifting out of the frame: the user is
    // already moving the phone, and a zoom step on top reads as the camera
    // fighting them.
    if ((subject!.center - anchor).distance > 0.30) return null;
    final double ceiling = math.min(max, maxAutoZoom);
    if (ceiling < min) return null;
    // 镜头能到的最远位置就是目标；到不了的部分由"再靠近一点"补。
    final double desired = (current / ratio).clamp(min, ceiling);
    // 剩余误差按固定倍数收敛：误差越大步幅越大，接近目标时自然变细。
    final double stepRatio = ratio.clamp(1 / maxStepFactor, maxStepFactor);
    double next = (current / stepRatio).clamp(min, ceiling);
    // 只剩最后一小步时直接对齐目标，不留残差。
    if ((next - desired).abs() < 0.05) next = desired;
    if ((next - current).abs() < 0.02) return null;
    return next;
  }
}

/// 推镜闭环的状态机：什么时候可以再发一条变焦命令、什么时候算到位、
/// 用户自己走动后要不要重新跟。
///
/// 这里不再有"总共只能走几步"的预算——那正是框空着不动的根因。约束只剩
/// 物理上的：命令间隔、必须拿到命令生效后的新检测、以及设备不响应时放弃。
class ZoomConvergence {
  /// 两条命令之间的最短间隔。检测一帧约 120ms，加上相机自身响应，
  /// 比这更密就只是在拿旧数据重复发力。
  static const Duration commandInterval = Duration(milliseconds: 260);

  /// 命令发出后等新占空比的上限。超过说明相机没动（平台不支持或帧没更新），
  /// 此时允许重发，连续三次无效就放弃，避免一条命令接一条命令地空转。
  static const Duration staleGuard = Duration(milliseconds: 900);
  static const int maxIneffectiveCommands = 3;

  /// 填充误差在这个范围内算"已经到位"。
  static const double deadband = AutoFrame.deadbandRatio;

  /// 连续到位这么久才认为镜头停住了（单帧抖动不算）。
  static const Duration settleHold = Duration(milliseconds: 350);

  /// 已收敛后用户又走近/走远，误差要持续这么久才重新推镜。
  static const Duration driftHold = Duration(milliseconds: 600);
  static const double driftThreshold = 0.10;

  DateTime? _lastCommandAt;
  DateTime? _insideSince;
  DateTime? _driftSince;
  double? _ratio;
  double? _ratioAtCommand;
  int _ineffective = 0;
  bool _converged = false;

  /// 镜头已经停在目标位置上，不需要再动。
  bool get converged => _converged;

  void reset() {
    _lastCommandAt = null;
    _insideSince = null;
    _driftSince = null;
    _ratio = null;
    _ratioAtCommand = null;
    _ineffective = 0;
    _converged = false;
  }

  /// 最近一次观测到的占空比，便于调用方判断"还差多少"。
  double? get ratio => _ratio;

  /// 每帧喂一次实测占空比（subject ÷ frame，1 表示刚好填满）。
  void observe(double? ratio, DateTime now) {
    if (ratio == null || !ratio.isFinite) return;
    _ratio = ratio;
    // 命令生效了：占空比已经偏离发命令那一刻的值，下一步可以算。
    final double? atCommand = _ratioAtCommand;
    if (atCommand != null && (ratio - atCommand).abs() > 0.015) {
      _ratioAtCommand = null;
      _ineffective = 0;
    }
    final double error = (ratio - 1).abs();
    if (error <= deadband) {
      _driftSince = null;
      _insideSince ??= now;
      if (now.difference(_insideSince!) >= settleHold) _converged = true;
      return;
    }
    _insideSince = null;
    if (!_converged) return;
    // 已收敛后又被拉开：必须是用户真的走近/走远，不是单帧抖动。
    if (error < driftThreshold) {
      _driftSince = null;
      return;
    }
    _driftSince ??= now;
    if (now.difference(_driftSince!) >= driftHold) {
      _converged = false;
      _driftSince = null;
    }
  }

  /// 现在能否再发一条变焦命令。
  bool ready(DateTime now) {
    if (_converged) return false;
    final DateTime? last = _lastCommandAt;
    if (last == null) return true;
    final Duration elapsed = now.difference(last);
    if (elapsed < commandInterval) return false;
    final double? atCommand = _ratioAtCommand;
    if (atCommand == null) return true;
    if (elapsed < staleGuard) return false;
    // 设备或帧更新没有跟上：允许重发，但不会永远重发。
    _ineffective += 1;
    if (_ineffective >= maxIneffectiveCommands) {
      _converged = true;
      return false;
    }
    return true;
  }

  void markCommand(DateTime now) {
    _lastCommandAt = now;
    _ratioAtCommand = _ratio;
    _insideSince = null;
    _converged = false;
  }
}
