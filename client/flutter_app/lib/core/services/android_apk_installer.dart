import "dart:io";

import "package:flutter/foundation.dart" show debugPrint;
import "package:flutter/services.dart";

/// 安卓自分发 APK 的系统安装器唤起（2026-12-08）。
///
/// 下载完成的 APK 落在应用支持目录的 update/ 下（FileProvider 已声明该路径），
/// 原生侧（ApkInstallPlugin）把它转成 content:// URI 交系统安装器：
/// - 未授予「安装未知应用」→ 跳系统授权页并回 [AndroidApkInstallResult.needPermission]；
/// - 已授权 → 拉起安装界面并回 [AndroidApkInstallResult.started]。
///
/// 普通应用无法静默安装（需要 root / Device Owner），所以系统安装界面就是
/// 主流自分发 APK 的正常形态。
enum AndroidApkInstallResult { started, needPermission, failed }

class AndroidApkInstaller {
  AndroidApkInstaller._();

  static const MethodChannel _channel = MethodChannel("nextbot/apk_install");

  static Future<AndroidApkInstallResult> install(String path) async {
    if (!Platform.isAndroid) return AndroidApkInstallResult.failed;
    try {
      final String? result =
          await _channel.invokeMethod<String>("install", <String, dynamic>{
        "path": path,
      });
      return switch (result) {
        "started" => AndroidApkInstallResult.started,
        "need_permission" => AndroidApkInstallResult.needPermission,
        _ => AndroidApkInstallResult.failed,
      };
    } on MissingPluginException {
      debugPrint("[apk-install] 原生插件未注册");
      return AndroidApkInstallResult.failed;
    } catch (e) {
      debugPrint("[apk-install] 拉起安装器失败: $e");
      return AndroidApkInstallResult.failed;
    }
  }
}
