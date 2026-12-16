package com.example.private_ai_app

import android.content.Context
import android.speech.tts.TextToSpeech
import io.flutter.plugin.common.MethodCall
import io.flutter.plugin.common.MethodChannel
import java.util.Locale

/**
 * 导航后台语音播报（2026-12-16）。
 *
 * 为什么需要它：导航页运行在 Android System WebView 里，WebView 没有
 * `window.speechSynthesis`（iOS WKWebView 才有）。页面把要念的句子经
 * `TravelNavBridge` 的 `speak` 事件送到 Dart，Dart 再转到这里用系统 TTS 发声。
 *
 * 形态：页面上没有任何语音控件（用户定稿「只在后台播报」），开关也不暴露，
 * 导航结束 / 页面关闭时由 Dart 侧调 `stop`。
 *
 * 失败语义：设备没有可用 TTS 引擎时静默（不弹窗、不打断导航）。
 */
class NavVoicePlugin(private val context: Context) : MethodChannel.MethodCallHandler {

    companion object {
        const val CHANNEL = "nextbot/nav_voice"
    }

    private var tts: TextToSpeech? = null
    private var ready = false
    private var pending: String? = null

    private fun ensureTts() {
        if (tts != null) return
        tts = TextToSpeech(context.applicationContext) { status ->
            val engine = tts
            ready = status == TextToSpeech.SUCCESS && engine != null
            if (!ready || engine == null) return@TextToSpeech
            try {
                val zh = Locale.SIMPLIFIED_CHINESE
                if (engine.isLanguageAvailable(zh) >= TextToSpeech.LANG_AVAILABLE) {
                    engine.language = zh
                }
                engine.setSpeechRate(1.02f)
            } catch (_: Throwable) {
                // 语言/语速设置失败不影响发声（用引擎默认值）
            }
            val queued = pending
            pending = null
            if (!queued.isNullOrBlank()) say(queued)
        }
    }

    private fun say(text: String) {
        val engine = tts
        if (engine == null || !ready) {
            // 引擎还在初始化：留最后一句，就绪后补播
            pending = text
            return
        }
        try {
            engine.speak(text, TextToSpeech.QUEUE_FLUSH, null, "nav-${System.currentTimeMillis()}")
        } catch (_: Throwable) {
            // 单句失败不重试：导航页上下一档播报很快会来
        }
    }

    override fun onMethodCall(call: MethodCall, result: MethodChannel.Result) {
        when (call.method) {
            "speak" -> {
                ensureTts()
                val args = call.arguments as? Map<*, *>
                val text = args?.get("text")?.toString().orEmpty()
                if (text.isNotBlank()) say(text)
                result.success(null)
            }
            "stop" -> {
                pending = null
                try {
                    tts?.stop()
                } catch (_: Throwable) {
                    // 忽略：页面正在销毁
                }
                result.success(null)
            }
            else -> result.notImplemented()
        }
    }

    fun dispose() {
        pending = null
        try {
            tts?.stop()
            tts?.shutdown()
        } catch (_: Throwable) {
            // 引擎已释放
        }
        tts = null
        ready = false
    }
}
