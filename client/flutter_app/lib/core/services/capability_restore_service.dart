import "dart:async";
import "dart:io" show Platform;

import "package:flutter/foundation.dart";

import "alarm_access_service.dart";
import "call_log_access_service.dart";
import "sms_access_service.dart";
import "user_settings_store.dart";

/// 能力连接意图 + 重装自动恢复（2026-12-07）。
///
/// 病根：短信 / 通话记录是 Android 运行时权限，**卸载重装时系统强制重置**——
/// 这是平台安全模型的硬约束，任何本地存储都留不住权限本身。用户每次重装
/// 都得手动翻到「能力连接」页逐个点「连接」。
///
/// 解法（两层，配合 [UserSettingsStore] 云侧同步）：
///   1. **记录意图**：连接成功时把 `sms / call_log / alarm / mail` 的
///      「用户主动连接过」写进统一设置入口（本地 + 云侧）；
///   2. **重装自动恢复**：启动后拉回云侧意图，对「上次连接过、现在没授权、
///      且还没被永久拒绝」的运行时权限自动弹系统授权窗——用户点几次
///      「允许」即恢复，不用找入口。闹钟是特殊权限弹不出窗、邮箱凭据在
///      服务端本就跨安装存活，均不进自动弹窗流程。
///
/// 防打扰：用户在弹窗点了「拒绝」（非永久）后 72 小时内不再自动弹，静默
/// 等用户去能力页处理；勾了「永久拒绝」时自动跳过（弹了也白弹），能力页
/// 仍会给出前往系统设置的指引。
class CapabilityRestoreService {
  CapabilityRestoreService._();

  static final CapabilityRestoreService instance = CapabilityRestoreService._();

  /// 统一设置里的意图 key / 恢复状态 key。
  static const String intentsKey = "capability_intents";
  static const String _stateKey = "capability_restore_state";

  /// 上次被拒后的静默窗口。
  static const Duration _deniedQuietWindow = Duration(hours: 72);

  bool _ranThisProcess = false;

  /// 记录一个能力「用户主动连接过 / 已断开」。
  ///
  /// 意图是跨安装恢复的唯一依据：只有用户**显式连接过**的能力才值得在
  /// 重装后自动重放授权，绝不替用户决定开新权限。
  Future<void> recordIntent(String capability, {required bool connected}) async {
    try {
      final Map<String, dynamic> intents =
          await UserSettingsStore.instance.read(intentsKey) ?? <String, dynamic>{};
      // 没变化就不写，避免每次刷新页面都触发落盘 + 推送
      final Map<String, dynamic> prev =
          intents[capability] is Map<String, dynamic>
              ? intents[capability] as Map<String, dynamic>
              : const <String, dynamic>{};
      if (prev["connected"] == connected) return;
      intents[capability] = <String, dynamic>{
        "connected": connected,
        "updatedAt": DateTime.now().toIso8601String(),
      };
      await UserSettingsStore.instance.write(intentsKey, intents);
    } catch (e) {
      debugPrint("[CapabilityRestore] 记录意图失败($capability): $e");
    }
  }

  /// 启动后自动恢复（每进程至多一次；身份决议完成后调用）。
  ///
  /// 仅 Android 有运行时权限语义；先等 3 秒让首帧渲染完，不在启动画面上
  /// 直接叠系统授权窗。
  Future<void> restoreIfNeeded() async {
    if (_ranThisProcess) return;
    _ranThisProcess = true;
    if (kIsWeb || !Platform.isAndroid) return;
    await Future<void>.delayed(const Duration(seconds: 3));
    try {
      final Map<String, dynamic> intents =
          await UserSettingsStore.instance.read(intentsKey) ?? <String, dynamic>{};
      if (intents.isEmpty) return;

      final Map<String, dynamic> state =
          await UserSettingsStore.instance.read(_stateKey) ?? <String, dynamic>{};
      final int lastDeniedMs = (state["lastDeniedAt"] as num?)?.toInt() ?? 0;
      final bool inQuietWindow = lastDeniedMs > 0 &&
          DateTime.now()
              .difference(DateTime.fromMillisecondsSinceEpoch(lastDeniedMs))
              .compareTo(_deniedQuietWindow) <
          0;

      bool anyDenied = false;
      bool anyGranted = false;

      Future<bool> restoreSms() async {
        if (await SmsAccessService.instance.isPermanentlyDenied()) return false;
        return SmsAccessService.instance.ensureGranted();
      }

      Future<bool> restoreCallLog() async {
        if (await CallLogAccessService.instance.isPermanentlyDenied()) return false;
        return CallLogAccessService.instance.ensureGranted();
      }

      for (final entry in <String, Future<bool> Function()>{
        "sms": restoreSms,
        "call_log": restoreCallLog,
      }.entries) {
        final Map<String, dynamic> intent = intents[entry.key] is Map<String, dynamic>
            ? intents[entry.key] as Map<String, dynamic>
            : const <String, dynamic>{};
        if (intent["connected"] != true) continue;
        final bool granted = await _isRuntimeGranted(entry.key);
        if (granted) continue;
        if (inQuietWindow) continue; // 近期刚被拒，不弹，只静默
        final bool ok = await entry.value();
        if (ok) {
          anyGranted = true;
        } else {
          anyDenied = true;
        }
      }

      if (anyGranted || !anyDenied) {
        // 恢复成功（或无需恢复）：清掉静默窗，下次重装照常自动弹
        await UserSettingsStore.instance.write(_stateKey, <String, dynamic>{
          "lastDeniedAt": 0,
          "lastRestoreAt": DateTime.now().millisecondsSinceEpoch,
        });
      } else if (anyDenied) {
        await UserSettingsStore.instance.write(_stateKey, <String, dynamic>{
          "lastDeniedAt": DateTime.now().millisecondsSinceEpoch,
        });
      }
    } catch (e) {
      debugPrint("[CapabilityRestore] 自动恢复失败(静默): $e");
    }
  }

  Future<bool> _isRuntimeGranted(String capability) async {
    switch (capability) {
      case "sms":
        return SmsAccessService.instance.isGranted();
      case "call_log":
        return CallLogAccessService.instance.isGranted();
      case "alarm":
        return AlarmAccessService.instance.isGranted();
      default:
        return false;
    }
  }
}
