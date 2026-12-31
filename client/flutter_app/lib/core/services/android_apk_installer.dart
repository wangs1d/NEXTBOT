import "dart:io";

import "package:flutter/foundation.dart" show debugPrint, visibleForTesting;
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

  /// 测试注入点：非 null 时 [installedApkPath] 直接返回它（桌面单测跑差量链路用）
  @visibleForTesting
  static String? debugInstalledApkPath;

  /// 测试注入点：桌面单测跑安卓安装分支时，直接返回这个结果而不走 MethodChannel。
  @visibleForTesting
  static AndroidApkInstallResult? debugInstallResult;

  /// 测试注入点：非 null 时 [deviceAbi] 直接返回它（桌面单测验证 ABI 变体选择）。
  @visibleForTesting
  static String? debugDeviceAbi;

  /// 测试注入点：非 null 时 [hasInstallPermission] 直接返回它
  @visibleForTesting
  static bool? debugHasInstallPermission;

  /// 测试注入点：非 null 时 [installedVersion] 直接返回它
  @visibleForTesting
  static String? debugInstalledVersion;

  /// 是否已授予「安装未知应用」权限（Android 8+ 需要用户在本应用设置页开启）。
  /// 用户从系统设置页返回时用它判断是否已勾选授权。
  static Future<bool> hasInstallPermission() async {
    if (debugHasInstallPermission != null) return debugHasInstallPermission!;
    if (!Platform.isAndroid) return false;
    try {
      return await _channel.invokeMethod<bool>("has_install_permission") ??
          false;
    } on MissingPluginException {
      debugPrint("[apk-install] 原生插件未注册");
      return false;
    } catch (e) {
      debugPrint("[apk-install] 读取安装权限失败: $e");
      return false;
    }
  }

  /// 当前已安装应用版本号；取不到返回 null。
  /// 系统安装器返回后据此判断是否真的装成了目标版本。
  static Future<String?> installedVersion() async {
    if (debugInstalledVersion != null) return debugInstalledVersion;
    if (!Platform.isAndroid) return null;
    try {
      final String? v = await _channel.invokeMethod<String>("installed_version");
      return (v == null || v.isEmpty) ? null : v;
    } on MissingPluginException {
      debugPrint("[apk-install] 原生插件未注册");
      return null;
    } catch (e) {
      debugPrint("[apk-install] 读取已安装版本失败: $e");
      return null;
    }
  }

  /// 设备首选 ABI（arm64-v8a / armeabi-v7a ...）；非安卓或取不到返回空串。
  static Future<String> deviceAbi() async {
    if (debugDeviceAbi != null) return debugDeviceAbi!;
    if (!Platform.isAndroid) return "";
    try {
      return await _channel.invokeMethod<String>("device_abi") ?? "";
    } on MissingPluginException {
      debugPrint("[apk-install] 原生插件未注册，取不到 ABI");
      return "";
    } catch (e) {
      debugPrint("[apk-install] 读设备 ABI 失败: $e");
      return "";
    }
  }

  /// 已安装包本体绝对路径（/data/app/.../base.apk）。应用对自身 APK 有读权限，
  /// 且它与当初装进系统的那份分发包逐字节一致——差量更新在 update/ 目录没有
  /// 留存基线文件（手动安装/直装的用户）时拿它当差量基线（2026-12-13）。
  /// 非安卓、原生插件缺失或拿不到路径时返回 null（调用方回落全量）。
  static Future<String?> installedApkPath() async {
    if (debugInstalledApkPath != null) return debugInstalledApkPath;
    if (!Platform.isAndroid) return null;
    try {
      final String? path =
          await _channel.invokeMethod<String>("installed_apk_path");
      if (path == null || path.isEmpty) return null;
      return path;
    } on MissingPluginException {
      debugPrint("[apk-install] 原生插件未注册");
      return null;
    } catch (e) {
      debugPrint("[apk-install] 读已安装包路径失败: $e");
      return null;
    }
  }

  static Future<AndroidApkInstallResult> install(String path) async {
    if (debugInstallResult != null) return debugInstallResult!;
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
