import "dart:async";
import "dart:convert";
import "dart:io" show Platform;

import "package:flutter/foundation.dart";
import "package:flutter/services.dart";
import "package:http/http.dart" as http;
import "nb_http.dart";

import "../config/api_config.dart";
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
    // 未登录（游客身份 inst_…）不注册推送：游客没有可投递的提醒数据，注册只会在
    // 服务端 token 表留垃圾条目（2026-11-23 实测 inst_373d… 占坑）。
    if (!actorId.contains("@")) return;
    // 原生后台在场心跳（2026-12-03）：把身份与后端地址写进原生配置。
    // 每次启动/回前台都写一遍（幂等），保证 App 没打开时前台服务也知道报给谁。
    unawaited(KeepAliveService.configurePresenceHeartbeat(
      actorId: actorId,
      httpBase: ApiConfig.httpBase,
    ));
    // 已注册：只做 token 跟随检查（2026-12-06 根修）。
    // HMS 会在后台轮换 token（PushTokenService.onNewToken 只写 SharedPreferences），
    // 旧实现在这里按 actorId 直接 return，导致 60s 定时器 / WS 重连 / 回前台全都
    // 不会重新读取 token——服务端一直拿旧 token 推送，直到回执把它清掉才「断」。
    // 现在每次调用都读一次原生缓存（快路径，不触发 getToken 网络握手）并比对；
    // 变了就上报。读不到/未配置时静默返回，不进入 15 次退避循环。
    if (_registeredForActor == actorId) {
      final (raw, readErr) = await _readPushToken();
      if (raw == null || raw["configured"] != true) {
        if (raw == null && readErr.isNotEmpty) {
          debugPrint("[mobile-push] token 跟随检查失败：$readErr");
        }
        return;
      }
      final String token = raw["token"]?.toString() ?? "";
      if (token.isEmpty || token == _registeredToken) return;
      debugPrint("[mobile-push] HMS token 已轮换，重新上报");
      await _postRegister(
        actorId,
        raw["provider"]?.toString() ?? "huawei",
        token,
      );
      return;
    }

    final String diagActor = actorId.isEmpty ? "(empty)" : actorId;

    // HMS 首次取 token 可能需要与华为后端握手较久：退避序列 4/8/12...60s，
    // 全窗口约 5.5 分钟；仍未就绪则等下次 WS 重连/回前台再补（见 main.dart）。
    String lastErr = "";
    for (int attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        // 原生侧已加 15s 超时；这里再兜一层：通道/引擎异常时也不让重试循环
        // 永久挂起（2026-11-22 实测过一次 await 8 分钟不返回，零日志零上报）。
        final (raw, readErr) = await _readPushToken();
        if (raw == null) {
          lastErr = readErr;
          break;
        }
        final String provider = raw["provider"]?.toString() ?? "huawei";
        // 原生侧无 AGC 配置：整体通道未启用——重试无意义，跳出后上报诊断
        if (raw["configured"] != true) {
          lastErr = "native configured=false (no agconnect config / HMS unavailable)";
          debugPrint("[mobile-push] provider=$provider not configured, skip");
          break;
        }
        final String token = raw["token"]?.toString() ?? "";
        lastErr = raw["err"]?.toString() ?? "";
        if (token.isNotEmpty) {
          if (await _postRegister(actorId, provider, token)) return;
          lastErr = "register failed";
        } else {
          // 设备侧根本没有 HMS Core（非华为/荣耀设备）：907135003 = SDK 连不上
          // HMS Core、907122054 = HMS Core 缺失或版本过低。这两种重试 15 次
          // （约 8 分钟）永远不可能成功，只会刷服务端错误日志 + 耗电
          // （2026-11-23 平板实测：每 60s 一条 907135003）。立即放弃，只留
          // 一条诊断上报。
          if (lastErr.contains("907135003") || lastErr.contains("907122054")) {
            debugPrint("[mobile-push] HMS Core 不可用，放弃注册：$lastErr");
            break;
          }
          debugPrint("[mobile-push] registrationID pending (attempt $attempt)");
        }
      } catch (e) {
        // 原生侧异常 / 无网络：退避后重试，最终放弃不影响 App 其他功能
        lastErr = "client: $e";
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

  /// 读原生侧当前的 provider/token（快路径：HMS 已缓存时立即返回）。
  /// 返回 (map, err)；map 为 null 时 err 是可直接上报的诊断原因。
  static Future<(Map<Object?, Object?>?, String)> _readPushToken() async {
    try {
      final Object? raw = await _channel
          .invokeMethod<Object>("getPushToken")
          .timeout(const Duration(seconds: 20));
      if (raw is! Map) return (null, "native returned non-map");
      return (Map<Object?, Object?>.from(raw), "");
    } catch (e) {
      return (null, "client: $e");
    }
  }

  /// 上报 token（幂等 upsert）。成功即更新本地去重状态。
  static Future<bool> _postRegister(
    String actorId,
    String provider,
    String token,
  ) async {
    try {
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
        return true;
      }
      debugPrint("[mobile-push] register failed: HTTP ${response.statusCode}");
    } catch (e) {
      debugPrint("[mobile-push] register failed: $e");
    }
    return false;
  }
}
