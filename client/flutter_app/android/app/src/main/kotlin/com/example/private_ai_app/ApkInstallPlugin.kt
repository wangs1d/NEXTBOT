package com.example.private_ai_app

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.core.content.FileProvider
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.File

/**
 * 自分发 APK 的应用内安装（2026-12-08）。
 *
 * Dart 侧把下载完成的 APK 绝对路径传进来（应用支持目录 update/），这里经
 * androidx.core FileProvider 转成带临时读授权的 content:// URI，再发
 * ACTION_VIEW(application/vnd.android.package-archive) 交系统安装器。
 *
 * Android 8+ 必须先由用户为本应用打开「安装未知应用」：未授权时跳系统设置页
 * 并回 need_permission，Dart 侧提示用户授权后返回重试。普通应用无法静默安装
 * （需要 root / Device Owner），系统安装界面就是主流自分发 APK 的正常形态。
 */
class ApkInstallPlugin(private val context: Context) : MethodChannel.MethodCallHandler {
    companion object {
        const val CHANNEL = "nextbot/apk_install"
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "install" -> handleInstall(call, result)
            "installed_apk_path" -> {
                // 已安装包本体路径（/data/app/.../base.apk）：应用对自身 APK 有读权限，
                // 且它与当初装进系统的分发包逐字节一致。差量更新在 update/ 目录没有
                // 留存基线文件（手动安装的用户）时拿它当差量基线（2026-12-13）。
                // 按 ABI 分包后这里就是「本 ABI 的单包」，天然可作同 ABI 差量基线。
                result.success(context.applicationInfo?.sourceDir)
            }
            "device_abi" -> {
                // 设备首选 ABI（如 arm64-v8a / armeabi-v7a）：客户端据此从 manifest
                // 的 variants 里挑对应 ABI 的下载包与补丁，避免下到含两套 so 的 fat 包。
                result.success(Build.SUPPORTED_ABIS.firstOrNull().orEmpty())
            }
            "has_install_permission" -> {
                // 是否已授予「安装未知应用」：用户从系统设置页返回后，Dart 侧
                // 靠它判断是否已勾选授权，勾了就直接自动校验并拉起安装器。
                result.success(canInstallPackages())
            }
            "installed_version" -> {
                // 当前已安装包版本号：系统安装器返回后据此判断是否真的装成了
                // 目标版本（装成 → 安装完成；取消 → 回到可重新安装）。
                result.success(installedVersion())
            }
            else -> result.notImplemented()
        }
    }

    private fun canInstallPackages(): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.O ||
            context.packageManager.canRequestPackageInstalls()

    private fun installedVersion(): String {
        return try {
            val pm = context.packageManager
            val info = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                pm.getPackageInfo(context.packageName, PackageManager.PackageInfoFlags.of(0))
            } else {
                @Suppress("DEPRECATION")
                pm.getPackageInfo(context.packageName, 0)
            }
            info.versionName.orEmpty()
        } catch (e: Exception) {
            ""
        }
    }

    private fun handleInstall(call: MethodCall, result: MethodChannel.Result) {
        val path = call.argument<String>("path")
        if (path.isNullOrEmpty()) {
            result.success("failed")
            return
        }
        try {
            val file = File(path)
            if (!file.exists() || file.length() == 0L) {
                result.success("failed")
                return
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O &&
                !canInstallPackages()
            ) {
                // 跳本应用的「安装未知应用」授权页；用户授权返回后由 Dart 重试
                val settings = Intent(
                    Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:${context.packageName}"),
                ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                context.startActivity(settings)
                result.success("need_permission")
                return
            }
            val uri: Uri = FileProvider.getUriForFile(
                context,
                "${context.packageName}.fileprovider",
                file,
            )
            val intent = Intent(Intent.ACTION_VIEW).apply {
                setDataAndType(uri, "application/vnd.android.package-archive")
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.startActivity(intent)
            result.success("started")
        } catch (e: Exception) {
            result.success("failed")
        }
    }
}
