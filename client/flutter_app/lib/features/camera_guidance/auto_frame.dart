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
  /// 合影的目标占空比。两人并排时画面几乎被两人的高度占满，宽度也接近整个
  /// 取景面；再多的人只是把框拉宽，高度不再变。
  static const FrameOccupancy groupOccupancy = FrameOccupancy(0.78, 0.62);

  /// 合影人数对应的目标占空比：人数越多，框越宽。
  static FrameOccupancy occupancyForGroup(int groupCount) {
    final int n = groupCount < 2 ? 2 : groupCount;
    return FrameOccupancy(
      (groupOccupancy.width + (n - 2) * 0.08).clamp(0.10, 0.94).toDouble(),
      groupOccupancy.height,
    );
  }

  /// 各场景的目标占空比。全身与合影是例外，不跟随场景默认值。
  static FrameOccupancy occupancyFor(
    PhotoScene scene, {
    bool fullBody = false,
    int groupCount = 1,
    double heightScale = 1.0,
  }) {
    final FrameOccupancy raw;
    if (groupCount >= 2) {
      raw = occupancyForGroup(groupCount);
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

  /// 用户能点选的固定焦段（设备支持的都算）。
  static List<double> zoomStops({required double min, required double max}) =>
      <double>[
        if (min <= 0.65) 0.5,
        if (max >= 0.9) 1,
        if (max >= 1.9) 2,
        if (max >= 2.9) 3,
      ];

  /// 目标焦段吸附到最近的固定档，**且宁可偏小**。
  ///
  /// 系统相机的数字倍率落在两档之间时，界面显示靠近的那一档但取景并没有
  /// 跟着变，于是"2×"的标签下面是一个没对准的画面。自动变焦只吸到用户
  /// 点得到的那几档上，画面和胶囊就永远对得上；偏小一点宁可拍松，也不
  /// 为了填满框把人裁掉。
  static double snapZoom(
    double desired, {
    required double min,
    required double max,
  }) {
    final double clamped = desired.clamp(min, max);
    double best = clamped;
    for (final double stop in zoomStops(min: min, max: max)) {
      if (stop <= clamped + 0.001) best = stop;
    }
    return best;
  }

  /// 一次变焦拆成的步数和总时长。一步到位画面会"跳"；手机相机的平滑变焦
  /// 由平台决定，App 自己把一次变焦走成一小段动画。
  static const int zoomSteps = 12;
  static const Duration zoomDuration = Duration(milliseconds: 350);

  /// 从 [from] 走到 [to] 的步序列（不含 from，最后一项就是 to）。
  ///
  /// 用三次贝塞尔在 log2 空间插值：倍率是等比量，线性插 1→3 前快后慢，
  /// 镜头看起来像被拽了一下；log 空间里两头缓、中间快，才像手机相机
  /// 自己的推镜。
  static List<double> zoomStepsBetween(
    double from,
    double to, {
    int steps = zoomSteps,
  }) {
    if (!from.isFinite || !to.isFinite || from <= 0 || to <= 0) {
      return <double>[to];
    }
    if ((from - to).abs() < 0.001) return <double>[to];
    final double a = math.log(from) / math.ln2;
    final double b = math.log(to) / math.ln2;
    final List<double> out = <double>[];
    for (int i = 1; i <= steps; i++) {
      final double t = i / steps;
      final double u = 1 - t;
      final double ease =
          3 * u * u * t * 0.25 + 3 * u * t * t * 0.65 + t * t * t;
      out.add(math.pow(2, a + (b - a) * ease).toDouble());
    }
    // 最后一步必须是精确目标，否则镜头永远停在离目标一丁点的地方。
    out[out.length - 1] = to;
    return out;
  }

  /// 变焦落地后主体会有多大：镜头正在走时检测画面还是旧的，拿它判断
  /// "档位够不够"必然错一档，所以用几何预测。
  static double projectedSpan(
    double span,
    double spanKnownAtZoom,
    double targetZoom,
  ) {
    if (span <= 0 || spanKnownAtZoom <= 0 || targetZoom <= 0) return 0;
    return span * targetZoom / spanKnownAtZoom;
  }

  /// 主体大小（鼻尖→髋部，归一化）对应的目标焦段，吸附到固定档。
  ///
  /// 鼻尖到髋部约占身高的 45%，而场景占空比是"身高 ÷ 框高"，所以拿
  /// 2 × 框高作为人物该占的画面比例。返回的总是设备支持的固定档，所以
  /// 可能比"刚好填满"小一点——这正是要的：宁可拍松，不裁到人。
  static double? targetZoomFor({
    required PhotoScene scene,
    required double span,
    required double current,
    required double min,
    required double max,
    bool fullBody = false,
    int groupCount = 1,
    double heightScale = 1.0,
  }) {
    if (span <= 0 || current <= 0) return null;
    final FrameOccupancy o = occupancyFor(
      scene,
      fullBody: fullBody,
      groupCount: groupCount,
      heightScale: heightScale,
    );
    final double wanted = (2 * o.height).clamp(0.2, 0.95);
    final double desired =
        current * wanted / span;
    if (!desired.isFinite) return null;
    return snapZoom(desired, min: min, max: max);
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
