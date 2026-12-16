package com.example.private_ai_app

import android.content.Context
import android.os.Handler
import android.os.Looper
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.Executors

/**
 * 端侧语音识别模型资源落地（2026-12-16）。
 *
 * 模型约 160MB，Flutter 侧 `rootBundle.load` 会把整个资源一次性读进 Dart 堆
 * （峰值多占 160MB+，再叠上识别器常驻内存），中低端机容易 OOM / 卡顿。
 * 这里用 AssetManager 64KB 分块流式拷贝到应用私有目录，写完长度校验后才落
 * `.ready` 标记（内容含版本号 + 每个文件长度）；版本或长度对不上就整份重抄。
 *
 * 通道：nextbot/asr_model
 *   ensureModel(assetDir, targetDir, files, version) -> Boolean（true=本次真的抄了）
 */
class AsrModelPlugin(private val context: Context) : MethodChannel.MethodCallHandler {
    companion object {
        const val CHANNEL = "nextbot/asr_model"
        private const val BUFFER_SIZE = 64 * 1024
        private const val MARKER = ".ready"
    }

    private val io = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        if (call.method != "ensureModel") {
            result.notImplemented()
            return
        }
        val assetDir = call.argument<String>("assetDir")
        val targetDir = call.argument<String>("targetDir")
        val files = call.argument<List<String>>("files")
        val version = call.argument<String>("version") ?: ""
        if (assetDir.isNullOrEmpty() || targetDir.isNullOrEmpty() || files.isNullOrEmpty()) {
            result.error("bad_args", "assetDir / targetDir / files 不能为空", null)
            return
        }
        io.execute {
            try {
                val copied = ensureModel(assetDir, targetDir, files, version)
                main.post { result.success(copied) }
            } catch (t: Throwable) {
                main.post { result.error("copy_failed", t.message ?: t.javaClass.simpleName, null) }
            }
        }
    }

    private fun ensureModel(
        assetDir: String,
        targetDir: String,
        files: List<String>,
        version: String,
    ): Boolean {
        val dir = File(targetDir)
        val marker = File(dir, MARKER)
        if (isReady(dir, marker, files, version)) return false

        if (!dir.exists() && !dir.mkdirs()) {
            throw IllegalStateException("无法创建模型目录: $targetDir")
        }
        val manifest = ArrayList<String>()
        manifest.add(version)
        // Flutter 把 Dart 资源打在 APK 的 assets/flutter_assets/ 下；
        // AssetManager 的路径相对 APK 的 assets 根，必须带 flutter_assets/ 前缀。
        val assetRoot = "flutter_assets/${assetDir.trim('/')}"
        for (name in files) {
            val dst = File(dir, name)
            val tmp = File(dir, "$name.tmp")
            if (tmp.exists()) tmp.delete()
            context.assets.open("$assetRoot/$name").use { input ->
                FileOutputStream(tmp).use { output ->
                    val buffer = ByteArray(BUFFER_SIZE)
                    while (true) {
                        val n = input.read(buffer)
                        if (n <= 0) break
                        output.write(buffer, 0, n)
                    }
                    output.flush()
                }
            }
            if (tmp.length() <= 0L) {
                tmp.delete()
                throw IllegalStateException("模型资源为空: $name")
            }
            if (dst.exists() && !dst.delete()) {
                tmp.delete()
                throw IllegalStateException("无法覆盖旧模型文件: $name")
            }
            if (!tmp.renameTo(dst)) {
                tmp.copyTo(dst, overwrite = true)
                tmp.delete()
            }
            manifest.add("$name:${dst.length()}")
        }
        val tmpMarker = File(dir, "$MARKER.tmp")
        tmpMarker.writeText(manifest.joinToString("\n"))
        if (marker.exists()) marker.delete()
        if (!tmpMarker.renameTo(marker)) {
            tmpMarker.copyTo(marker, overwrite = true)
            tmpMarker.delete()
        }
        return true
    }

    /** 标记版本一致，且记录的每个文件长度都与磁盘实际一致，才算可用。 */
    private fun isReady(dir: File, marker: File, files: List<String>, version: String): Boolean {
        if (!dir.isDirectory || !marker.isFile) return false
        val lines = try {
            marker.readLines()
        } catch (_: Throwable) {
            return false
        }
        if (lines.isEmpty() || lines[0].trim() != version) return false
        val sizes = HashMap<String, Long>()
        for (i in 1 until lines.size) {
            val idx = lines[i].lastIndexOf(':')
            if (idx <= 0) continue
            val name = lines[i].substring(0, idx)
            val size = lines[i].substring(idx + 1).toLongOrNull() ?: continue
            sizes[name] = size
        }
        for (name in files) {
            val expected = sizes[name] ?: return false
            val f = File(dir, name)
            if (!f.isFile || f.length() != expected) return false
        }
        return true
    }
}
