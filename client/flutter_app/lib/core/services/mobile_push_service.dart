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
class MobilePushRegistrar {
  MobilePushRegistrar._();

  static const MethodChannel _channel = MethodChannel("pai/mobile_push");

  /// 已成功上报过的 actorId（null = 从未成功）；同身份不重复注册
  static String? _registeredForActor;

  /// 上次上报的 token：HMS 轮换 token 后值变化 → 触发重新上报（动态跟随）
  static String? _registeredToken;

  /// 进程内已判定「本设备永远拿不到 token」的 HMS 错误码（907135003=无权限访问
  /// Push API / 设备无 HMS Core，907122054=缺失或版本过低）：记住后整个进程不再
  /// 重试、不再上报。否则每次 WS 重连都会重新跑一轮（2026-12-07 实测：模拟器
  /// 每 60s 打一条 err 上报，服务端 push-register-errors.log 无限增长）。
  static final Set<String> _hmsPermanentlyUnavailable = {};

  /// 登录身份切换后允许重新注册（保留给登出/切换账号场景）
  static void reset() {
    _registeredForActor = null;
    _registeredToken = null;
    // 登出/切换账号：原生后台心跳也不能再替旧账号报在场
    unawaited(KeepAliveService.clearPresenceHeartbeat());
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

  static Future<void> registerIfNeeded({int maxAttempts = 15}) async {
    if (kIsWeb) return;
    // 桌面（Windows 调试）无厂商推送：跳过
    if (!Platform.isAndroid && !Platform.isIOS) return;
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
    if (_hmsPermanentlyUnavailable.isNotEmpty) return;
    // 注意：这里**不能**按 actor 提前 return（2026-12-09 R4）。HMS token 可能在
    // 后台轮换（PushTokenService.onNewToken 只更新原生缓存），若提前返回，回前台/
    // WS 重连都不会重新上报新 token，服务端会一直拿旧 token 推失败。改为每次
    // 取一次 token（命中原生缓存的快路径，无网络），由下方
    // `_registeredToken == token` 决定是否真的 POST。
    final String diagActor = actorId.isEmpty ? "(empty)" : actorId;

    // HMS 首次取 token 可能需要与华为后端握手较久：退避序列 4/8/12...60s，
    // 全窗口约 5.5 分钟；仍未就绪则等下次 WS 重连/回前台再补（见 main.dart）。
    String lastErr = "";
    for (int attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        // 原生侧已加 15s 超时；这里再兜一层：通道/引擎异常时也不让重试循环
        // 永久挂起（2026-11-22 实测过一次 await 8 分钟不返回，零日志零上报）。
        final Object? raw = await _channel
            .invokeMethod<Object>("getPushToken")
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
          // token 动态跟随：同一身份 + 同一 token 已注册过就不再上报；
          // HMS 轮换 token 后（PushTokenService.onNewToken 更新缓存），
          // 下次 WS 重连走到这里会拿到新值 → 重新上报 → 服务端按 deviceId 顶掉旧 token。
          if (_registeredForActor == actorId && _registeredToken == token) return;
          final http.Response response = await NbHttp.post(
            Uri.parse("${ApiConfig.httpBase}/api/proactivity/push/register"),
            headers: const {"Content-Type": "application/json"},
            body: jsonEncode(<String, String>{
              "actorId": actorId,
              "provider": provider,
              "token": token,
              // 安装标识（Android=ANDROID_ID 派生，同签名卸载重装不变）：服务端按
              // (provider, deviceId) upsert——重装/清数据后的新 token 顶掉旧 token。
              "deviceId": InstallIdentity.instance.cachedInstallId ?? "",
            }),
          );
          if (response.statusCode == 200) {
            _registeredForActor = actorId;
            _registeredToken = token;
            debugPrint("[mobile-push] token registered (provider=$provider)");
            return;
          }
          lastErr = "state=http_error: register HTTP ${response.statusCode}";
          debugPrint("[mobile-push] register failed: $lastErr");
        } else {
          // 设备侧根本没有 HMS Core（非华为/荣耀设备）：907135003 = SDK 连不上
          // HMS Core、907122054 = HMS Core 缺失或版本过低。这两种重试 15 次
          // （约 8 分钟）永远不可能成功，只会刷服务端错误日志 + 耗电
          // （2026-11-23 平板实测：每 60s 一条 907135003）。立即放弃并记住，
          // 本进程内不再重试（WS 重连也不再触发），只留一条诊断上报。
          if (lastErr.contains("907135003")) {
            _hmsPermanentlyUnavailable.add("907135003");
            lastErr = "state=permanent_unavailable: 907135003 (no HMS Core / no Push API access)";
            debugPrint("[mobile-push] HMS Push API 不可用（907135003），本进程不再重试");
            break;
          }
          if (lastErr.contains("907122054")) {
            _hmsPermanentlyUnavailable.add("907122054");
            lastErr = "state=permanent_unavailable: 907122054 (HMS Core missing/outdated)";
            debugPrint("[mobile-push] HMS Core 缺失/版本过低（907122054），本进程不再重试");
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
    // 重试耗尽 / 无配置：把设备侧真实报错上报服务端落日志（远程诊断用）
    if (lastErr.isNotEmpty) {
      try {
        await NbHttp.post(
          Uri.parse("${ApiConfig.httpBase}/api/proactivity/push/register"),
          headers: const {"Content-Type": "application/json"},
          body: jsonEncode(<String, String>{
            "actorId": diagActor,
            "provider": "huawei",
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
