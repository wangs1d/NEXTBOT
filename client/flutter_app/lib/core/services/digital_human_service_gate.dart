import "dart:async";
import "dart:convert";

import "../config/api_config.dart";
import "nb_http.dart";

/// 数字人服务（uvicorn :8765）按需生命周期闸门（2026-12-29）。
///
/// 服务不再随后端常驻：界面上有实时数字人视图（[DigitalHumanRtcView]）挂载且在
/// 前台时 acquire → 调后端 `POST /api/digital-human/ensure` 按需拉起 + 心跳续租；
/// 所有视图都关闭/退到后台时 release → 计数归零即调
/// `POST /api/digital-human/release`，后端立即停掉 uvicorn 释放 8765 端口与显存。
/// 客户端异常退出没来得及 release 时，后端租约（90s）到期会自动回收。
class DigitalHumanServiceGate {
  DigitalHumanServiceGate._();

  static int _holders = 0;
  static Timer? _heartbeat;
  static Future<void>? _inFlight;
  static DateTime? _lastEnsureCall;

  static const Duration _requestTimeout = Duration(seconds: 6);
  static const int _leaseMs = 90000;
  static const Duration _heartbeatInterval = Duration(seconds: 40);
  static const Duration _ensureDebounce = Duration(seconds: 3);

  /// 当前是否有界面在使用实时数字人（引用计数 > 0）。
  static bool get hasHolders => _holders > 0;

  static Uri get _ensureUri =>
      Uri.parse("${ApiConfig.httpBase}/api/digital-human/ensure");

  static Uri get _releaseUri =>
      Uri.parse("${ApiConfig.httpBase}/api/digital-human/release");

  /// 开始使用：引用计数 +1；第一个使用者触发拉起，并开启续租心跳。
  static void acquire() {
    _holders += 1;
    if (_holders == 1) {
      _heartbeat?.cancel();
      _heartbeat = Timer.periodic(
        _heartbeatInterval,
        (_) => unawaited(ensure(force: true)),
      );
      unawaited(ensure(force: true));
    }
  }

  /// 结束使用：引用计数 -1；归零后通知后端停止服务并释放端口。
  static void release() {
    if (_holders <= 0) return;
    _holders -= 1;
    if (_holders == 0) {
      _heartbeat?.cancel();
      _heartbeat = null;
      _lastEnsureCall = null;
      unawaited(_postRelease());
    }
  }

  /// 确保服务已按需拉起（供 RTC 视图在探活/重试前调用）。
  /// 并发单飞 + 短时间去重，避免重连循环刷请求。
  static Future<void> ensure({bool force = false}) {
    if (_holders <= 0) return Future<void>.value();
    final DateTime now = DateTime.now();
    if (!force &&
        _lastEnsureCall != null &&
        now.difference(_lastEnsureCall!) < _ensureDebounce) {
      return Future<void>.value();
    }
    _lastEnsureCall = now;
    final Future<void>? inflight = _inFlight;
    if (inflight != null) return inflight;
    final Future<void> task = _postEnsure();
    _inFlight = task;
    return task.whenComplete(() {
      if (identical(_inFlight, task)) _inFlight = null;
    });
  }

  static Future<void> _postEnsure() async {
    try {
      await NbHttp.post(
        _ensureUri,
        headers: const <String, String>{"content-type": "application/json"},
        body: jsonEncode(<String, Object>{"leaseMs": _leaseMs}),
      ).timeout(_requestTimeout);
    } catch (_) {
      // 网络失败不抛出：RTC 视图的重试循环会再次 ensure。
    }
  }

  static Future<void> _postRelease() async {
    try {
      await NbHttp.post(
        _releaseUri,
        headers: const <String, String>{"content-type": "application/json"},
        body: "{}",
      ).timeout(_requestTimeout);
    } catch (_) {
      // 释放失败无碍：后端租约到期会自动回收。
    }
  }
}