import "package:flutter/painting.dart";

/// Keeps the subject the user tapped. A plain IoU tracker is enough here: the
/// on-device detector already gives one box per frame, so all this has to do is
/// refuse a different subject until the locked one is really gone.
class SubjectLock {
  Rect? _rect;
  DateTime? _lostAt;

  bool get isLocked => _rect != null;

  Rect? get rect => _rect;

  void lock(Rect rect) {
    _rect = rect;
    _lostAt = null;
  }

  /// 返回维持的框；null 表示已解除。
  Rect? track(List<Rect> candidates, DateTime now) {
    final Rect? locked = _rect;
    if (locked == null) return null;
    Rect? best;
    double bestIou = 0;
    for (final Rect candidate in candidates) {
      final double iou = _iou(locked, candidate);
      if (iou > bestIou) {
        bestIou = iou;
        best = candidate;
      }
    }
    if (best != null && bestIou >= 0.30) {
      _rect = best;
      _lostAt = null;
      return _rect;
    }
    // 800ms 内保持框（交给 opacity 处理），2s 后真正解除。
    _lostAt ??= now;
    if (now.difference(_lostAt!) > const Duration(seconds: 2)) {
      _rect = null;
      _lostAt = null;
      return null;
    }
    return locked;
  }

  void release() {
    _rect = null;
    _lostAt = null;
  }

  static double _iou(Rect a, Rect b) {
    final Rect intersection = a.intersect(b);
    if (intersection.isEmpty) return 0;
    final double area = intersection.width * intersection.height;
    return area /
        (a.width * a.height + b.width * b.height - area);
  }
}
