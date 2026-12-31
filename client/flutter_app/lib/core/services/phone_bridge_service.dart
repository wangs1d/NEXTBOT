import "dart:async";
import "dart:convert";
import "dart:io" show Platform;

import "package:flutter/foundation.dart";
import "package:flutter/widgets.dart";
import "package:flutter/services.dart";
import "package:geolocator/geolocator.dart";
import "package:http/http.dart" as http;
import "package:web_socket_channel/web_socket_channel.dart";

import "../../features/camera_guidance/camera_guidance_page.dart";
import "../../features/camera_guidance/camera_guidance_plan.dart";
import "../../core/vision/vision_wire_frame.dart";
import "../config/api_config.dart";
import "../navigation/app_navigator.dart";
import "phone_capture_service.dart";
import "phone_dial_invoker.dart";
import "phone_sms_invoker.dart";
import "sms_access_service.dart";
import "call_log_access_service.dart";
import "alarm_access_service.dart";
import "ws_connection_runner.dart";

/// 手机桥接连接状态（供设置页开关旁的状态展示）。
enum PhoneBridgeStatus { disabled, connecting, online, offline }

/// 待上报的捕获消息批次（含 batchId，等 ack 出队）。
class _PendingReportBatch {
  _PendingReportBatch(this.batchId, this.messages, this.sentAt);
  final String batchId;
  final List<Map<String, dynamic>> messages;
  final DateTime sentAt;
}

/// 手机桥接客户端服务（运行在用户手机 App 内）。
///
/// 与网关建立一条**独立**于聊天会话的 WebSocket 连接：`session.init` 携带
/// `phoneBridge: true` + `userId`，把本机绑定为该用户的「手机执行器」，
/// 随后接收 `phone.bridge.invoke` 并以 `phone.bridge.result` 回执：
///  - `dial`：经 [PhoneDialInvoker] 拉起原生确认窗 → 用户确认后拨号；
///  - `send_sms`：经 [PhoneSmsInvoker] 拉起短信确认窗 → 确认后 SmsManager 真发；
///  - `sms_list` / `call_log` / `battery` / `ring`：经 pai/phone_bridge 原生方法直接执行；
///  - `locate`：geolocator 单次定位（与聊天定位同源）。
///
/// 上行（手机 → 服务端）：
///  - `phone.msg.report`：通知监听捕捉的消息批量上报（等 `phone.msg.report_ack`
///    按 batchId 出队；断线期间批量暂留内存，重连后连同落盘队列补报）；
///  - `phone.loc.report`：定位低频回传（可在设置页开关，默认关闭）。
///
/// 服务端协议（ws/connection.ts + phone-bridge-coordinator.ts）：
///  - 无口令模式（未配置 PHONE_BRIDGE_TOKEN）：session.init 即自动绑定；
///  - 口令模式：需再发 `phone.bridge.register` 携带 token。本服务两种都发，
///    重复 register 在无口令模式下只是幂等重复绑定，服务端行为安全。
class PhoneBridgeService {
  PhoneBridgeService._() {
    _runner = WsConnectionRunner(
      name: "phone-bridge",
      urlProvider: () => ApiConfig.wsUrl,
      gate: () => _enabled && !_serverRejected,
      heartbeatInterval: _keepaliveInterval,
      // 手机桥不做入站静默判死（与收编前一致：仅依赖底层断连事件）
      reconnectDelay: _initialReconnectDelay,
      maxReconnectDelay: _maxReconnectDelay,
      keepalivePayload: () => <String, dynamic>{
        "clientTime": DateTime.now().toIso8601String(),
        "reason": "phone_bridge",
      },
      onConnected: (WebSocketChannel channel) {
        // 绑定成功（register_ack）后才算 online，这里先回 offline
        status.value = PhoneBridgeStatus.offline;
        unawaited(() async {
          // 注册前查一次通知使用权授权状态，随 deviceInfo 上报——服务端
          // 消息捕捉统计读它决定是否引导 agent 发 permission_request 卡
          await refreshCapabilities(register: false);
          _send("session.init", _sessionInitPayload());
          _send("phone.bridge.register", _registerPayload());
        }());
      },
      onMessage: (Object? data) => _handleServerMessage(data.toString()),
      onDisconnected: (bool willReconnect) {
        _stopLocationReporting();
        if (willReconnect) {
          status.value = PhoneBridgeStatus.connecting;
        }
        // 非重连收尾（手动 stop/disable）：状态由调用方决定（disabled 等）
      },
    );
  }

  static final PhoneBridgeService instance = PhoneBridgeService._();

  late final WsConnectionRunner _runner;

  /// 本地偏好 key（是否启用手机桥接；默认开启，仅 Android 生效）
  static const String _prefKeyEnabled = "phone_bridge.enabled";
  /// 定位低频回传开关（默认关闭，设置页开启）
  static const String _prefKeyLocReport = "phone_bridge.loc_report";

  static const String _bridgeTokenFromEnv = String.fromEnvironment(
    "PHONE_BRIDGE_TOKEN",
  );

  Future<dynamic> Function(String key)? _readPref;
  Future<void> Function(String key, dynamic value)? _writePref;

  final ValueNotifier<PhoneBridgeStatus> status =
      ValueNotifier<PhoneBridgeStatus>(PhoneBridgeStatus.offline);

  bool _enabled = false;
  bool get isEnabled => _enabled;

  /// 服务端已明确拒绝手机桥能力（`PHONE_BRIDGE_DISABLED`）。
  ///
  /// 服务端没配 `PHONE_BRIDGE_ENABLED` / `PHONE_BRIDGE_TOKEN` 时，session.init
  /// 会被拒、这条通道永远绑不上，但旧实现照样常驻一条空闲 WS 并无限重连：
  /// 每条断线日志成对出现、连接数翻倍，让「断连」看起来比实际严重一倍
  /// （2026-11-22 生产日志实证：7 天内 phoneBridge:true 的断开为 0 条）。
  /// 收到明确拒因后停连并记下，等下次启动或用户重开开关再试一次。
  bool _serverRejected = false;

  bool _locReportEnabled = false;
  bool get isLocationReportEnabled => _locReportEnabled;

  // 连接通道/订阅/重连定时器/退避计数等生命周期状态已收编进 WsConnectionRunner
  StreamSubscription<List<CapturedPhoneMessage>>? _captureSub;
  StreamSubscription<String>? _localDataChangedSub;
  Timer? _locReportTimer;

  /// 离线期间发生的本地数据源变化（kind 集合），上线后补发 phone.data.changed。
  final Set<String> _pendingDataChangedKinds = <String>{};

  /// 捕获消息上报：待 ack 批次（重连后原样重发）与批量计数器
  final List<_PendingReportBatch> _pendingReports = <_PendingReportBatch>[];
  int _batchSeq = 0;

  static const Duration _initialReconnectDelay = Duration(seconds: 2);
  static const Duration _maxReconnectDelay = Duration(seconds: 30);
  static const Duration _keepaliveInterval = Duration(seconds: 20);
  static const int _maxReportMessages = 100;

  /// 注入本地偏好存取（与 ClientLocationService.bindPreferences 同模式，
  /// 由宿主在存储初始化后调用）。
  void bindPreferences({
    required Future<dynamic> Function(String key) read,
    required Future<void> Function(String key, dynamic value) write,
  }) {
    _readPref = read;
    _writePref = write;
  }

  /// 启动时恢复开关状态：用户点过一次「连接」后即持久化，之后自动恢复；
  /// 从未选择过时，以已授予的短信/通话权限视为已授权（权限本身来自用户点击）。
  Future<void> restoreAndStart() async {
    bool? saved;
    final reader = _readPref;
    if (reader != null) {
      try {
        final dynamic value = await reader(_prefKeyEnabled);
        if (value is bool) saved = value;
      } catch (_) {
        // 读不到偏好按「未选择」处理
      }
      try {
        final dynamic locSaved = await reader(_prefKeyLocReport);
        if (locSaved is bool) _locReportEnabled = locSaved;
      } catch (_) {
        // 定位回传默认关闭
      }
    }
    final bool enabled = saved ?? await _hasLocalDataGrant();
    _enabled = enabled;
    if (_enabled) {
      start();
    } else {
      status.value = PhoneBridgeStatus.disabled;
    }
  }

  /// 本机是否已授予短信/通话记录权限：授予即代表用户在能力页点过「连接」。
  Future<bool> _hasLocalDataGrant() async {
    final List<bool> granted = await Future.wait(<Future<bool>>[
      SmsAccessService.instance.isGranted().catchError((_) => false),
      CallLogAccessService.instance.isGranted().catchError((_) => false),
    ]);
    return granted[0] || granted[1];
  }

  /// 用户在设置页开启：持久化 + 立即连接。
  Future<void> enable() async {
    _enabled = true;
    // 用户显式重开 = 允许再试一次（服务端可能刚开放手机桥）
    _serverRejected = false;
    final writer = _writePref;
    if (writer != null) {
      try {
        await writer(_prefKeyEnabled, true);
      } catch (_) {
        // 持久化失败不影响本次会话内生效
      }
    }
    start();
  }

  /// 用户在设置页关闭：持久化 + 断开并停止重连。
  Future<void> disable() async {
    _enabled = false;
    final writer = _writePref;
    if (writer != null) {
      try {
        await writer(_prefKeyEnabled, false);
      } catch (_) {
        // 同上
      }
    }
    stop();
    status.value = PhoneBridgeStatus.disabled;
  }

  /// 定位低频回传开关（设置页）：持久化 + 立即生效。
  Future<void> setLocationReportEnabled(bool value) async {
    _locReportEnabled = value;
    final writer = _writePref;
    if (writer != null) {
      try {
        await writer(_prefKeyLocReport, value);
      } catch (_) {
        // 同上
      }
    }
    if (value && status.value == PhoneBridgeStatus.online) {
      _startLocationReporting();
    } else {
      _stopLocationReporting();
    }
  }

  /// 建立桥接连接（幂等：已连接/连接中时跳过）。
  void start() {
    if (_serverRejected) {
      // 服务端已拒绝该能力：保持离线，不再建连（用户重开开关会清标志重试）。
      status.value = PhoneBridgeStatus.offline;
      return;
    }
    PhoneCaptureService.instance.ensureInitialized();
    _captureSub ??= PhoneCaptureService.instance.onBatch.listen(
      (List<CapturedPhoneMessage> batch) => _queueCapturedMessages(batch),
    );
    // 本地数据源变化（短信库/通话记录等）：统一走 onLocalDataChanged(kind)，
    // 只发轻量事件，服务端收到后自己增量拉取对应 Provider。
    // 离线期间的变化不能丢：记入待发集合，桥接重新上线（register_ack）后补发。
    _localDataChangedSub ??= PhoneCaptureService.instance.onLocalDataChanged.listen(
      (String kind) {
        if (status.value == PhoneBridgeStatus.online) {
          _send("phone.data.changed", <String, dynamic>{"kind": kind});
        } else {
          _pendingDataChangedKinds.add(kind);
        }
      },
    );
    status.value = PhoneBridgeStatus.connecting;
    _runner.start();
  }

  /// 断开并停止重连（设置页关闭开关时调用）。
  void stop() {
    _runner.stop();
    _stopLocationReporting();
  }

  /// 确保连接可用（App 回前台时调用，2026-10-20）。
  ///
  /// 已连接则空转；断线时取消挂着的退避定时器、重置退避计数后立即补连——
  /// 后台放久了指数退避拉到 30s，回前台不等退避直接试。
  void pokeReconnect() {
    if (!_enabled || _serverRejected) return;
    if (status.value == PhoneBridgeStatus.online) {
      unawaited(refreshCapabilities());
      return;
    }
    status.value = PhoneBridgeStatus.connecting;
    _runner.pokeReconnect();
  }

  /// 最近一次注册前查到的通知使用权授权状态（null = 尚未查过，不随注册上报）
  bool? _reportedListenerEnabled;
  Map<String, bool> _reportedCapabilities = <String, bool>{};

  /// Permission grant/revocation is sent on the existing authenticated bridge.
  /// The server starts data synchronization when the capability state changes.
  Future<void> refreshCapabilities({bool register = true}) async {
    final List<bool> values = await Future.wait(<Future<bool>>[
      PhoneCaptureService.instance.isListenerEnabled().catchError((_) => false),
      SmsAccessService.instance.isGranted().catchError((_) => false),
      CallLogAccessService.instance.isGranted().catchError((_) => false),
      AlarmAccessService.instance.isGranted().catchError((_) => false),
    ]);
    final Map<String, bool> next = <String, bool>{
      "smsReadGranted": values[1],
      "callLogReadGranted": values[2],
      "exactAlarmGranted": values[3],
    };
    final bool changed = _reportedListenerEnabled != values[0] ||
        !mapEquals(_reportedCapabilities, next);
    _reportedListenerEnabled = values[0];
    _reportedCapabilities = next;
    if (register && changed && _enabled &&
        status.value == PhoneBridgeStatus.online) {
      _send("phone.bridge.register", _registerPayload());
    }
  }

  Map<String, dynamic> _deviceInfoPayload() {
    return <String, dynamic>{
      "model": "flutter-app",
      "manufacturer": Platform.operatingSystem,
      "brand": Platform.operatingSystem,
      "systemVersion": Platform.operatingSystemVersion,
      ..._reportedCapabilities,
      if (_reportedListenerEnabled != null)
        "notificationListenerEnabled": _reportedListenerEnabled,
    };
  }

  /// 手机桥接通道必须提供 userId（服务端拒绝仅 sessionId 的桥接绑定），
  /// 统一用 effectiveActorId，与聊天会话的 actorId 保持一致。
  Map<String, dynamic> _sessionInitPayload() {
    return <String, dynamic>{
      "sessionId": "phone-bridge-${ApiConfig.sessionId}",
      "userId": ApiConfig.effectiveActorId,
      "phoneBridge": true,
      "deviceId": "phone-bridge",
      ..._deviceInfoPayload(),
    };
  }

  Map<String, dynamic> _registerPayload() {
    return <String, dynamic>{
      "token": _bridgeTokenFromEnv,
      ..._deviceInfoPayload(),
    };
  }

  void _handleServerMessage(String raw) {
    Map<String, dynamic> event;
    try {
      final dynamic decoded = jsonDecode(raw);
      if (decoded is! Map) return;
      event = decoded.cast<String, dynamic>();
    } catch (_) {
      return;
    }
    final String type = event["type"]?.toString() ?? "";
    final Map<String, dynamic> payload =
        ((event["payload"] ?? const <String, dynamic>{}) as Map)
            .cast<String, dynamic>();

    switch (type) {
      case "phone.bridge.invoke":
        unawaited(_handleInvoke(payload));
        break;
      case "phone.bridge.register_ack":
        final bool ok = payload["ok"] == true;
        status.value = ok ? PhoneBridgeStatus.online : PhoneBridgeStatus.offline;
        debugPrint("[PhoneBridge] register_ack mode=${payload["mode"]} ok=$ok");
        if (ok) {
          unawaited(_flushCapturedBacklog());
          _flushPendingDataChanged();
          unawaited(PhoneCaptureService.instance.startBridgeService());
          _startLocationReporting();
        }
        break;
      case "phone.msg.report_ack":
        _handleReportAck(payload);
        break;
      case "phone.bridge.sync":
        // 其他设备的绑定变化同步；本机在线性以自身 socket 为准，这里仅留日志。
        debugPrint(
          "[PhoneBridge] sync online=${payload["phoneBridgeOnline"]} at=${payload["updatedAt"]}",
        );
        break;
      case "error.event":
        // 服务端统一错误通道（线程/连接层同款 `error.event`）。旧实现写的是
        // `case "error"`，与实际事件名对不上，等于从未处理过拒因。
        final String code = payload["code"]?.toString() ?? "";
        debugPrint(
          "[PhoneBridge] server error code=$code msg=${payload["message"]}",
        );
        if (code == "PHONE_BRIDGE_DISABLED") {
          // 服务端明确未开放手机桥：这条通道永远绑不上，重连只是白占连接。
          _serverRejected = true;
          _runner.stop();
          status.value = PhoneBridgeStatus.offline;
        }
        break;
      default:
        break;
    }
  }

  // ─── 服务端指令处理（action 路由表） ───

  /// 服务端下发指令：按 action 分发到各原生/系统能力。
  Future<void> _handleInvoke(Map<String, dynamic> payload) async {
    final String jobId = payload["jobId"]?.toString().trim() ?? "";
    if (jobId.isEmpty) return;
    final String action = payload["action"]?.toString() ?? "";
    final Map<String, dynamic> params =
        ((payload["params"] ?? const <String, dynamic>{}) as Map)
            .cast<String, dynamic>();

    Map<String, dynamic> result;
    switch (action) {
      case "dial":
        result = await _invokeDial(params);
        break;
      case "send_sms":
        result = await _invokeSendSms(params);
        break;
      case "sms_list":
        result = await _invokeSmsList(params);
        break;
      case "call_log":
        result = await _invokeCallLog(params);
        break;
      case "battery":
        result = await _invokeBattery();
        break;
      case "locate":
        result = await _invokeLocate();
        break;
      case "ring":
        result = await _invokeRing(params);
        break;
      case "camera_capture":
        result = await _invokeCameraCapture(params);
        break;
      case "screen_record":
        result = await _invokeScreenRecord(params);
        break;
      default:
        result = <String, dynamic>{"ok": false, "error": "action_not_supported:$action"};
    }

    _send("phone.bridge.result", <String, dynamic>{"jobId": jobId, ...result});
  }

  /// 拨号：native 侧自带 confirmTimeoutSec 兜底，这里再加 25s 硬超时，
  /// 保证永远赶在服务端 30s invoke 超时之前回执。
  Future<Map<String, dynamic>> _invokeDial(Map<String, dynamic> p) async {
    try {
      return await PhoneDialInvoker.dial(
        number: p["number"]?.toString() ?? "",
        contactName: p["contactName"]?.toString() ?? "",
        reason: p["reason"]?.toString() ?? "",
        mode: p["mode"]?.toString() ?? "direct",
        confirmTimeoutSec: 20,
      ).timeout(
        const Duration(seconds: 25),
        onTimeout: () =>
            <String, dynamic>{"ok": false, "error": "dial_timeout", "state": "cancelled"},
      );
    } catch (e) {
      return <String, dynamic>{"ok": false, "error": "dial_exception:$e"};
    }
  }

  /// 短信代发：原生确认窗 → 用户确认后 SmsManager 发出。
  Future<Map<String, dynamic>> _invokeSendSms(Map<String, dynamic> p) async {
    try {
      return await PhoneSmsInvoker.sendSms(
        number: p["number"]?.toString() ?? "",
        text: p["text"]?.toString() ?? "",
        contactName: p["contactName"]?.toString() ?? "",
        reason: p["reason"]?.toString() ?? "",
        confirmTimeoutSec: 25,
      ).timeout(
        const Duration(seconds: 28),
        onTimeout: () =>
            <String, dynamic>{"ok": false, "error": "sms_send_timeout", "state": "cancelled"},
      );
    } catch (e) {
      return <String, dynamic>{"ok": false, "error": "sms_invoke_exception:$e"};
    }
  }

  Future<Map<String, dynamic>> _invokeSmsList(Map<String, dynamic> p) async {
    try {
      // 运行时权限闸（2026-11-13）：AndroidManifest 声明了 READ_SMS，但系统默认不授予
      // dangerous 权限 —— 原生会直接返回 permission_denied:READ_SMS。缺了这一步，
      // 「看我的短信」永远失败，且看不出是授权问题。
      // request=false：这是服务端下发指令触发的路径，可能在后台，此时弹窗用户看不见，
      // 不做无效弹窗；未授权时如实报 permission_denied，由上层引导去设置页授权。
      final bool granted = await SmsAccessService.instance.ensureGranted(
        request: false,
      );
      if (!granted) {
        final bool forever = await SmsAccessService.instance.isPermanentlyDenied();
        return <String, dynamic>{
          "ok": false,
          "error": forever ? "sms_permission_denied_forever" : "sms_permission_denied",
          "message": forever
              ? "手机未授予读取短信权限（已设为不再询问）。请在系统设置里为本应用开启「短信」权限。"
              : "手机未授予读取短信权限。请在系统设置里为本应用开启「短信」权限。",
        };
      }
      final int limit = int.tryParse(p["limit"]?.toString() ?? "") ?? 20;
      final dynamic raw = await _nativeChannel
          .invokeMethod<dynamic>("smsList", <String, dynamic>{
            "limit": limit,
            if (p["sinceMs"] != null) "sinceMs": p["sinceMs"],
            if (p["cursor"] != null) "cursor": p["cursor"],
          })
          .timeout(const Duration(seconds: 10));
      if (raw is Map) return raw.cast<String, dynamic>();
      return <String, dynamic>{"ok": false, "error": "bad_native_result"};
    } catch (e) {
      return <String, dynamic>{"ok": false, "error": "sms_list_exception:$e"};
    }
  }

  Future<Map<String, dynamic>> _invokeCallLog(Map<String, dynamic> p) async {
    try {
      final bool granted = await CallLogAccessService.instance.ensureGranted(
        request: false,
      );
      if (!granted) {
        final bool forever =
            await CallLogAccessService.instance.isPermanentlyDenied();
        return <String, dynamic>{
          "ok": false,
          "error": forever
              ? "call_log_permission_denied_forever"
              : "call_log_permission_denied",
          "message": "请在手机能力接入页或系统设置中开启本应用的通话记录权限。",
        };
      }
      final int limit = int.tryParse(p["limit"]?.toString() ?? "") ?? 20;
      final dynamic raw = await _nativeChannel
          .invokeMethod<dynamic>("callLog", <String, dynamic>{
            "limit": limit,
            if (p["sinceMs"] != null) "sinceMs": p["sinceMs"],
            if (p["cursor"] != null) "cursor": p["cursor"],
          })
          .timeout(const Duration(seconds: 10));
      if (raw is Map) return raw.cast<String, dynamic>();
      return <String, dynamic>{"ok": false, "error": "bad_native_result"};
    } catch (e) {
      return <String, dynamic>{"ok": false, "error": "call_log_exception:$e"};
    }
  }

  Future<Map<String, dynamic>> _invokeBattery() async {
    try {
      final dynamic raw = await _nativeChannel
          .invokeMethod<dynamic>("battery")
          .timeout(const Duration(seconds: 5));
      if (raw is Map) return raw.cast<String, dynamic>();
      return <String, dynamic>{"ok": false, "error": "bad_native_result"};
    } catch (e) {
      return <String, dynamic>{"ok": false, "error": "battery_exception:$e"};
    }
  }

  Future<Map<String, dynamic>> _invokeRing(Map<String, dynamic> p) async {
    try {
      final int durationSec = int.tryParse(p["durationSec"]?.toString() ?? "") ?? 15;
      final dynamic raw = await _nativeChannel
          .invokeMethod<dynamic>(
        "ring",
        <String, dynamic>{
          "durationSec": durationSec,
          "vibrate": p["vibrate"] is bool ? p["vibrate"] : true,
        },
      ).timeout(const Duration(seconds: 5));
      if (raw is Map) return raw.cast<String, dynamic>();
      return <String, dynamic>{"ok": false, "error": "bad_native_result"};
    } catch (e) {
      return <String, dynamic>{"ok": false, "error": "ring_exception:$e"};
    }
  }

  /// 单次定位（phone.locate 按需）：geolocator 与聊天定位同源。
  Future<Map<String, dynamic>> _invokeLocate() async {    try {
      final bool serviceEnabled = await Geolocator.isLocationServiceEnabled();
      if (!serviceEnabled) {
        return <String, dynamic>{"ok": false, "error": "location_service_disabled"};
      }
      LocationPermission permission = await Geolocator.checkPermission();
      if (permission == LocationPermission.denied) {
        // 后台触发时不弹系统授权窗（弹也看不见），直接报权限不足
        return <String, dynamic>{"ok": false, "error": "location_permission_denied"};
      }
      if (permission == LocationPermission.deniedForever) {
        return <String, dynamic>{"ok": false, "error": "location_permission_denied_forever"};
      }
      final Position pos = await Geolocator.getCurrentPosition(
        locationSettings: const LocationSettings(accuracy: LocationAccuracy.medium, timeLimit: Duration(seconds: 15)),
      );
      return <String, dynamic>{
        "ok": true,
        "latitude": pos.latitude,
        "longitude": pos.longitude,
        "accuracy": pos.accuracy,
        "timestamp": pos.timestamp.toIso8601String(),
      };
    } catch (e) {
      return <String, dynamic>{"ok": false, "error": "locate_exception:$e"};
    }
  }

  /// 远程拍照。
  ///
  /// * 带 `plan` 时走引导拍照：打开应用内取景页，按服务端下发的拍摄计划
  ///   （docs/design/mobile-camera-agent-guidance.md §8.1）一步步引导，成片
  ///   落手机相册后返回张数。
  /// * 不带 `plan` 时保持原行为：前台服务 CameraX 直接拍摄并上传。
  Future<Map<String, dynamic>> _invokeCameraCapture(Map<String, dynamic> p) async {
    final Object? rawPlan = p["plan"];
    if (rawPlan is Map) {
      return _invokeGuidedCapture(rawPlan.cast<String, dynamic>(), p);
    }
    try {
      final dynamic raw = await _nativeChannel
          .invokeMethod<dynamic>(
        "cameraCapture",
        <String, dynamic>{
          "camera": p["camera"]?.toString() ?? "back",
          "uploadBaseUrl": ApiConfig.httpBase,
          "uploadToken": _bridgeTokenFromEnv,
          "actorId": ApiConfig.effectiveActorId,
        },
      )
          .timeout(const Duration(seconds: 45));
      if (raw is Map) return raw.cast<String, dynamic>();
      return <String, dynamic>{"ok": false, "error": "bad_native_result"};
    } catch (e) {
      return <String, dynamic>{"ok": false, "error": "camera_capture_exception:$e"};
    }
  }

  Future<Map<String, dynamic>> _invokeGuidedCapture(
    Map<String, dynamic> planJson,
    Map<String, dynamic> params,
  ) async {
    final BuildContext? context = AppNavigator.context;
    if (context == null) {
      return <String, dynamic>{"ok": false, "error": "app_not_foreground"};
    }
    final CameraGuidancePlan plan;
    try {
      plan = CameraGuidancePlan.fromJson(planJson);
    } catch (e) {
      return <String, dynamic>{"ok": false, "error": "bad_plan:$e"};
    }
    final Uint8List? reference = await _fetchReferenceImage(
      plan.referenceImageUrl ?? params["referenceImageUrl"]?.toString(),
    );
    if (!context.mounted) {
      return <String, dynamic>{"ok": false, "error": "app_not_foreground"};
    }
    final List<VisionWireFrame>? frames = await CameraGuidancePage.show(
      context,
      plan: plan,
      referenceImageBytes: reference,
    );
    if (frames == null) {
      return <String, dynamic>{"ok": false, "error": "cancelled", "state": "cancelled"};
    }
    // 相机只负责帮用户把照片拍好并存进相册，不回传图片本身：
    // 需要让 Agent 看到照片时，用户自己从相册/附件发出去。
    return <String, dynamic>{
      "ok": true,
      "count": frames.length,
      "savedToGallery": true,
      "message": "已帮用户拍好 ${frames.length} 张，保存在手机相册里。",
      "sessionId": plan.sessionId,
      "planVersion": plan.planVersion,
    };
  }

  Future<Uint8List?> _fetchReferenceImage(String? url) async {
    if (url == null || url.isEmpty) return null;
    try {
      final http.Response response =
          await http.get(Uri.parse(url)).timeout(const Duration(seconds: 8));
      if (response.statusCode != 200 || response.bodyBytes.isEmpty) return null;
      return response.bodyBytes;
    } catch (_) {
      return null;
    }
  }

  /// 远程录屏：授权窗（用户必须点同意）→ 录制 durationSec 秒 → 上传返回 {ok, url}。
  Future<Map<String, dynamic>> _invokeScreenRecord(Map<String, dynamic> p) async {
    final int durationSec =
        int.tryParse(p["durationSec"]?.toString() ?? "") ?? 15;
    try {
      final dynamic raw = await _nativeChannel
          .invokeMethod<dynamic>(
        "screenRecord",
        <String, dynamic>{
          "durationSec": durationSec.clamp(5, 60),
          "uploadBaseUrl": ApiConfig.httpBase,
          "uploadToken": _bridgeTokenFromEnv,
          "actorId": ApiConfig.effectiveActorId,
        },
      )
          .timeout(Duration(seconds: durationSec.clamp(5, 60) + 90));
      if (raw is Map) return raw.cast<String, dynamic>();
      return <String, dynamic>{"ok": false, "error": "bad_native_result"};
    } catch (e) {
      return <String, dynamic>{"ok": false, "error": "screen_record_exception:$e"};
    }
  }

  static const MethodChannel _nativeChannel = MethodChannel("pai/phone_bridge");

  // ─── 捕获消息上报（phone.msg.report → ack 出队） ───

  void _queueCapturedMessages(List<CapturedPhoneMessage> batch) {
    final messages = batch.map((m) => m.toReportPayload()).toList();
    _sendReportBatch(messages);
  }

  /// 桥接上线：补报落盘队列积压（引擎未运行期间的捕获）+ 重发未 ack 批次。
  Future<void> _flushCapturedBacklog() async {
    final queued = await PhoneCaptureService.instance.drainQueue();
    if (queued.isNotEmpty) {
      _sendReportBatch(queued.map((m) => m.toReportPayload()).toList());
    }
    final stale = List<_PendingReportBatch>.from(_pendingReports);
    for (final batch in stale) {
      _sendReportBatch(batch.messages);
    }
  }

  void _sendReportBatch(List<Map<String, dynamic>> messages) {
    if (messages.isEmpty) return;
    // 单批上限保护：超出切片（服务端也按 100 条截断）
    for (var i = 0; i < messages.length; i += _maxReportMessages) {
      final slice = messages.sublist(
        i,
        (i + _maxReportMessages) > messages.length ? messages.length : (i + _maxReportMessages),
      );
      final batchId =
          "b${DateTime.now().millisecondsSinceEpoch.toRadixString(36)}_${_batchSeq++}";
      final sent = _send(
        "phone.msg.report",
        <String, dynamic>{"batchId": batchId, "messages": slice},
      );
      if (sent) {
        _pendingReports.add(_PendingReportBatch(batchId, slice, DateTime.now()));
      } else {
        // WS 断开：丢弃本批（原生侧落盘队列已兜底，重连后 drainQueue 补报）
        return;
      }
    }
    // 防 ack 丢失导致无限堆积：超过 50 批时丢弃最老的未确认批次
    while (_pendingReports.length > 50) {
      _pendingReports.removeAt(0);
    }
  }

  void _handleReportAck(Map<String, dynamic> payload) {
    final String batchId = payload["batchId"]?.toString() ?? "";
    if (batchId.isEmpty) return;
    _pendingReports.removeWhere((b) => b.batchId == batchId);
  }

  /// 桥接上线：补发离线期间积压的本地数据源变化事件（每种 kind 一条）。
  void _flushPendingDataChanged() {
    if (_pendingDataChangedKinds.isEmpty) return;
    final List<String> kinds = _pendingDataChangedKinds.toList();
    _pendingDataChangedKinds.clear();
    for (final String kind in kinds) {
      _send("phone.data.changed", <String, dynamic>{"kind": kind});
    }
  }

  // ─── 定位低频回传（phone.loc.report） ───

  void _startLocationReporting() {
    _stopLocationReporting();
    if (!_locReportEnabled || !_enabled) return;
    _locReportTimer = Timer.periodic(const Duration(minutes: 15), (_) {
      unawaited(_reportLocationOnce());
    });
    // 开启后先报一次
    unawaited(_reportLocationOnce());
  }

  void _stopLocationReporting() {
    _locReportTimer?.cancel();
    _locReportTimer = null;
  }

  Future<void> _reportLocationOnce() async {
    if (!_locReportEnabled || status.value != PhoneBridgeStatus.online) return;
    try {
      final bool serviceEnabled = await Geolocator.isLocationServiceEnabled();
      if (!serviceEnabled) return;
      LocationPermission permission = await Geolocator.checkPermission();
      if (permission == LocationPermission.denied ||
          permission == LocationPermission.deniedForever) {
        return;
      }
      final Position pos = await Geolocator.getCurrentPosition(
        locationSettings: const LocationSettings(accuracy: LocationAccuracy.low, timeLimit: Duration(seconds: 20)),
      );
      _send("phone.loc.report", <String, dynamic>{
        "latitude": pos.latitude,
        "longitude": pos.longitude,
        "accuracy": pos.accuracy,
        "source": "continuous",
      });
    } catch (_) {
      // 定位失败静默跳过（无网/室内/权限变化）
    }
  }

  // ─── 连接生命周期 ───
  // 连接/心跳/重连/退避已收编到 WsConnectionRunner（连接生命周期基座）：
  // 原手写 connect/ready 守卫/keepalive/指数退避整体删除，语义并入基座
  // （基座补上了与桌面桥同款的「入站静默判死」能力位，本服务暂不开）。

  bool _send(String type, Map<String, dynamic> payload) {
    return _runner.send(type, payload);
  }
}
