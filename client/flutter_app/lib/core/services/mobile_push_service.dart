import "dart:async";
import "dart:convert";
import "dart:io" show Platform;

import "package:flutter/foundation.dart";
import "package:flutter/services.dart";
import "package:http/http.dart" as http;
import "nb_http.dart";

import "../config/api_config.dart";
import "access_auth_api.dart";
import "install_identity.dart";
import "keep_alive_service.dart";

/// 移动端推送通道注册（华为 HMS 直连）：
/// 原生侧（MobilePushPlugin.kt）实现 MethodChannel "pai/mobile_push" 的 getPushToken：
///   - configured=false（无 agconnect-services.json / HMS 不可用）→ 本类立即放弃，静默降级；
///   - configured=true 且 token 空（registrationID 异步生成中）→ 退避重试；
///   - token 就绪 → POST /api/proactivity/push/register 上报 actorId + provider="huawei" + token。
/// 此后手机端离线（WS 断开/App 被杀）时，日程/重要提醒经服务端华为 Push Kit
/// 直推成系统级通知（横幅弹窗）。
///
/// 重注册时机：登录身份（actorId）变化后（启动一次 + 每次 WS 连上时调用，
/// 内部按 actorId 去重——同一身份不重复上报）。
///
/// ── token 生命周期统一（2026-12-31 修订）──
/// 病根（实盘）：服务端回执判死 token 后下发 `push.re_register`，客户端 `reset()`
/// 只清内存，`registerIfNeeded()` 又命中原生 SharedPreferences 的旧缓存 token 并
/// 重新上报——服务端「判死 → 重报旧 token → 再判死」无限循环；换过 AGC 应用后
/// 旧应用的死 token 也会一直被当有效值上报。
/// 统一后的契约：
///   1. 原生缓存只是 HMS 当前 token 的镜像，必须带 AGC app_id：不匹配/无元数据
///      （旧缓存）立即删除；没有 TTL、没有缓存快路径，每次 getPushToken 都以
///      HMS getToken 为准，取不到可用 token 就立即删缓存、不回退旧值；
///   2. `reset(forceRefreshToken: true)`（服务端判死重注册、在册自检失败）先调原生
///      `invalidatePushToken` 清缓存，再带 `forceRefresh: true` 让原生强制向 HMS 取新值；
///   3. 原生 `onNewToken` 轮换后回调 `onTokenRefreshed`，本类立即重报，不等重连；
///   4. 取不到 token 的诊断上报带上 deviceId：服务端据此清掉该设备名下的旧 token，
///      不再向死 token 推送；
///   5. 907135003 / 907122054（无 HMS Core / 版本过低）不再「本进程永久放弃」，
///      改为 30 分钟冷却后自动重试（容器/系统升级后能自愈）。
class MobilePushRegistrar {
  MobilePushRegistrar._();

  static const MethodChannel _channel = MethodChannel("pai/mobile_push");

  /// 已成功上报过的 actorId（null = 从未成功）；同身份不重复注册
  static String? _registeredForActor;

  /// 上次上报的 token：HMS 轮换 token 后值变化 → 触发重新上报（动态跟随）
  static String? _registeredToken;

  /// HMS 暂时不可用（907135003 / 907122054）的冷却截止时间。
  ///
  /// 旧实现用「本进程永久放弃」：容器/系统升级、HMS Core 恢复后也永不重试。
  /// 改为冷却窗（30 分钟）：期间 WS 重连不再反复打错误上报，到点后自动再试。
  static DateTime? _hmsUnavailableUntil;

  static const Duration _hmsUnavailableCooldown = Duration(minutes: 30);

  /// reset() 后下一次 registerIfNeeded 是否要求原生强制刷新 token（绕过旧缓存）
  static bool _forceRefreshNext = false;

  /// 服务端 push.re_register 短时间去重：同一条指令重复到达/连续到达时只触发一次
  /// 强制刷新，避免短时间内连打 HMS getToken 与服务端注册接口。
  static DateTime? _lastServerReRegisterAt;
  static bool _serverReRegisterRunning = false;
  static const Duration _serverReRegisterCooldown = Duration(seconds: 3);

  /// 处理服务端下发的 `push.re_register`：清原生缓存 + 强制向 HMS 取新 token 并上报。
  ///
  /// 幂等/去重（2026-12-31）：进行中或距上次不足 [_serverReRegisterCooldown] 的重复
  /// 指令直接忽略；真正执行时先 `reset(forceRefreshToken: true)` 清缓存，杜绝把
  /// 已判死的旧 token 再报上去。
  static Future<void> handleServerReRegister() async {
    if (kIsWeb || (!Platform.isAndroid && !Platform.isIOS)) return;
    if (_serverReRegisterRunning) {
      debugPrint("[mobile-push] push.re_register 重复到达（刷新进行中），忽略");
      return;
    }
    final DateTime now = DateTime.now();
    final DateTime? last = _lastServerReRegisterAt;
    if (last != null && now.difference(last) < _serverReRegisterCooldown) {
      debugPrint("[mobile-push] push.re_register 冷却窗内重复到达，忽略");
      return;
    }
    _serverReRegisterRunning = true;
    _lastServerReRegisterAt = now;
    try {
      reset(forceRefreshToken: true);
      await registerIfNeeded();
    } finally {
      _serverReRegisterRunning = false;
    }
  }

  /// 原生 onTokenRefreshed 回调是否已绑定
  static bool _nativeCallbackBound = false;

  /// 登录身份切换 / 服务端判死 token 后允许重新注册。
  ///
  /// [forceRefreshToken] 传 true 时同时清掉原生 token 缓存，强制下一次向 HMS 重新申请
  /// ——服务端回执已判死旧 token 时必须这样做，否则又会把同一份旧缓存报上去。
  static void reset({bool forceRefreshToken = false}) {
    _registeredForActor = null;
    _registeredToken = null;
    _hmsUnavailableUntil = null;
    _forceRefreshNext = forceRefreshToken;
    if (forceRefreshToken && !kIsWeb && Platform.isAndroid) {
      unawaited(
        _channel
            .invokeMethod<Object>("invalidatePushToken")
            .then<void>((_) {})
            .catchError((Object _) {}),
      );
    }
    // 登出/切换账号：原生后台心跳也不能再替旧账号报在场
    unawaited(KeepAliveService.clearPresenceHeartbeat());
  }

  /// 绑定原生回调：HMS onNewToken 刷新 token 后原生主动通知，立即重报。
  static void _ensureNativeCallback() {
    if (_nativeCallbackBound) return;
    _nativeCallbackBound = true;
    _channel.setMethodCallHandler((MethodCall call) async {
      if (call.method != "onTokenRefreshed") return null;
      final Object? args = call.arguments;
      final String token = args is Map
          ? (args["token"]?.toString() ?? "")
          : "";
      debugPrint("[mobile-push] native onTokenRefreshed (len=${token.length})");
      if (token.isEmpty) return null;
      final String actorId = ApiConfig.effectiveActorId;
      if (_registeredForActor == actorId && _registeredToken == token) {
        return null;
      }
      // 原生缓存已更新为新 token：清内存注册态（不清原生缓存）后立即重报
      _registeredForActor = null;
      _registeredToken = null;
      unawaited(registerIfNeeded());
      return null;
    });
  }

  /// 取走原生侧攒下的透传消息（HMS onMessageReceived 落队列），取走即清空。
  /// App 被杀/后台期间收到的内容靠这条路补进本地对话（不用点通知）。
  static Future<List<Map<String, dynamic>>> takePushedInbox() async {
    if (kIsWeb || !Platform.isAndroid) return const <Map<String, dynamic>>[];
    try {
      final Object? raw = await _channel.invokeMethod<Object>("takePushed");
      if (raw is! List) return const <Map<String, dynamic>>[];
      return raw
          .whereType<Map<Object?, Object?>>()
          .map((Map<Object?, Object?> m) => Map<String, dynamic>.from(m))
          .toList(growable: false);
    } catch (e) {
      debugPrint("[mobile-push] takePushed failed: $e");
      return const <Map<String, dynamic>>[];
    }
  }

  static Future<void> registerIfNeeded({
    int maxAttempts = 15,
    bool forceRefreshToken = false,
  }) async {
    if (kIsWeb) return;
    // 桌面（Windows 调试）无厂商推送：跳过
    if (!Platform.isAndroid && !Platform.isIOS) return;
    _ensureNativeCallback();
    final String actorId = ApiConfig.effectiveActorId;
    // 产品规则（2026-12-12 用户定调）：所有用户都必须注册，不存在「游客也能
    // 收推送」的通道。未注册身份（inst_… / 空）一律不注册 token，避免占坑与
    // 跨账号脏归属；注册成功由 _completeWebAuth 当场重报，新用户即刻可达。
    if (!actorId.contains("@")) return;
    // 原生后台在场心跳（2026-12-03）：把身份与后端地址写进原生配置。
    // 每次启动/回前台都写一遍（幂等），保证 App 没打开时前台服务也知道报给谁。
    unawaited(KeepAliveService.configurePresenceHeartbeat(
      actorId: actorId,
      httpBase: ApiConfig.httpBase,
      // 2026-12-19：把设备 access token 一并交给原生心跳，原生带 Bearer 上报，
      // 服务端公开面鉴权直接给裁决身份（无 HMS Core / 无 push token 也不会 401）。
      authToken: AccessCredentialStore.instance.token ?? "",
    ));
    final bool force = forceRefreshToken || _forceRefreshNext;
    _forceRefreshNext = false;
    final DateTime? unavailableUntil = _hmsUnavailableUntil;
    if (!force && unavailableUntil != null && DateTime.now().isBefore(unavailableUntil)) {
      return;
    }
    // 注意：这里**不能**按 actor 提前 return（2026-12-09 R4）。HMS token 可能在
    // 后台轮换，若提前返回，回前台/WS 重连都不会重新上报新 token，服务端会一直
    // 拿旧 token 推失败。改为每次取一次 token（原生缓存校验后返回），由下方
    // `_registeredToken == token` 决定是否真的 POST。
    final String diagActor = actorId.isEmpty ? "(empty)" : actorId;
    final String deviceId = InstallIdentity.instance.cachedInstallId ?? "";

    // HMS 首次取 token 可能需要与华为后端握手较久：退避序列 4/8/12...60s，
    // 全窗口约 5.5 分钟；仍未就绪则等下次 WS 重连/回前台再补（见 main.dart）。
    String lastErr = "";
    for (int attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        // 原生侧已加 15s 超时；这里再兜一层：通道/引擎异常时也不让重试循环
        // 永久挂起（2026-11-22 实测过一次 await 8 分钟不返回，零日志零上报）。
        // forceRefresh=true：绕过原生缓存强制向 HMS 取（服务端判死旧 token 后走这条）。
        final Object? raw = await _channel
            .invokeMethod<Object>("getPushToken", <String, dynamic>{
              "forceRefresh": force,
            })
            .timeout(const Duration(seconds: 20));
        if (raw is! Map) {
          lastErr = "native returned non-map";
          break;
        }
        final String provider = raw["provider"]?.toString() ?? "huawei";
        // 原生侧无 AGC 配置：整体通道未启用——重试无意义，跳出后上报诊断
        if (raw["configured"] != true) {
          lastErr =
              "state=not_configured: native configured=false (no agconnect config / HMS unavailable)";
          debugPrint("[mobile-push] provider=$provider not configured, skip");
          break;
        }
        final String token = raw["token"]?.toString() ?? "";
        lastErr = raw["err"]?.toString() ?? "";
        if (token.isNotEmpty) {
          // token 动态跟随：同一身份 + 同一 token 已注册过就不再上报（强制刷新除外）；
          // HMS 轮换 token 后（原生 onNewToken 更新缓存并回调），下次走到这里会拿到新值
          // → 重新上报 → 服务端按 deviceId 顶掉旧 token。
          if (!force && _registeredForActor == actorId && _registeredToken == token) {
            return;
          }
          final http.Response response = await NbHttp.post(
            Uri.parse("${ApiConfig.httpBase}/api/proactivity/push/register"),
            headers: const {"Content-Type": "application/json"},
            body: jsonEncode(<String, String>{
              "actorId": actorId,
              "provider": provider,
              "token": token,
              // 安装标识（Android=ANDROID_ID 派生，同签名卸载重装不变）：服务端按
              // (provider, deviceId) upsert——重装/清数据后的新 token 顶掉旧 token。
              "deviceId": deviceId,
            }),
          );
          if (response.statusCode == 200) {
            _registeredForActor = actorId;
            _registeredToken = token;
            _hmsUnavailableUntil = null;
            debugPrint(
              "[mobile-push] token registered (provider=$provider, source=${raw["source"] ?? "?"}, stale=${raw["stale"] ?? false})",
            );
            return;
          }
          lastErr = "state=http_error: register HTTP ${response.statusCode}";
          debugPrint("[mobile-push] register failed: $lastErr");
        } else {
          // 设备侧没有可用的 HMS token：907135003 = SDK 连不上 HMS Core / 无 Push API
          // 权限、907122054 = HMS Core 缺失或版本过低。重试 15 次（约 8 分钟）不会
          // 成功，只会刷服务端错误日志 + 耗电（2026-11-23 平板实测每 60s 一条）。
          // 进入冷却窗（30 分钟），期间不再重试；reset()/force 可立即再试。
          if (lastErr.contains("907135003")) {
            _hmsUnavailableUntil = DateTime.now().add(_hmsUnavailableCooldown);
            lastErr = "state=unavailable: 907135003 (no HMS Core / no Push API access)";
            debugPrint("[mobile-push] HMS Push API 不可用（907135003），30 分钟后再试");
            break;
          }
          if (lastErr.contains("907122054")) {
            _hmsUnavailableUntil = DateTime.now().add(_hmsUnavailableCooldown);
            lastErr = "state=unavailable: 907122054 (HMS Core missing/outdated)";
            debugPrint("[mobile-push] HMS Core 缺失/版本过低（907122054），30 分钟后再试");
            break;
          }
          lastErr = "state=pending: registrationID not ready (attempt $attempt)";
          debugPrint("[mobile-push] registrationID pending (attempt $attempt)");
        }
      } catch (e) {
        // 原生侧异常 / 无网络：退避后重试，最终放弃不影响 App 其他功能
        lastErr = "state=exception: client: $e";
        debugPrint("[mobile-push] register unavailable: $e");
      }
      if (attempt < maxAttempts) {
        await Future<void>.delayed(Duration(seconds: attempt * 4));
      }
    }
    // 重试耗尽 / 无配置 / HMS 不可用：把设备侧真实报错连同 deviceId 上报服务端
    // ——服务端据此清掉该设备名下的旧 token，避免继续向死 token 推送。
    if (lastErr.isNotEmpty) {
      try {
        await NbHttp.post(
          Uri.parse("${ApiConfig.httpBase}/api/proactivity/push/register"),
          headers: const {"Content-Type": "application/json"},
          body: jsonEncode(<String, String>{
            "actorId": diagActor,
            "provider": "huawei",
            "deviceId": deviceId,
            "err": lastErr,
          }),
        );
      } catch (_) {
        /* 诊断上报失败不影响主流程 */
      }
    }
    debugPrint("[mobile-push] register gave up after $maxAttempts attempts");
  }
}
