package com.example.private_ai_app

import android.content.Context
import android.provider.Settings
import android.util.Log
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

/**
 * 原生后台在场心跳（2026-12-03）。
 *
 * 问题：此前「手机是否在线」只看 WS 连接——App 没打开（Flutter 引擎没起）就一律
 * 算离线，Agent 于是说「你不在线」。但手机明明开着、网络也在。
 *
 * 做法：复用常驻前台服务 [MessageBridgeForegroundService] 的进程，不依赖 Flutter，
 * 每 3 分钟用系统 API 读一次亮屏/锁屏/通话/勿扰/充电，直连 HTTP 上报服务端
 * `/api/proactivity/phone-presence`。服务端把它当作「设备还活着」的心跳，
 * 与 WS 在线一起决定 presence；投递通道仍然只认 WS（没有连接就只能系统推送）。
 *
 * 配置（actorId / httpBase）由 Flutter 在登录后写入 [PREFS]，push token 直接复用
 * [PushTokenService] 写进 `pai_push` / `hms_token` 的值。开机后即使 App 从未打开，
 * 服务也能用上次保存的配置继续报。
 */
object PresenceHeartbeat {
    private const val TAG = "PresenceHeartbeat"
    private const val PREFS = "pai_presence"
    private const val KEY_ACTOR = "actor_id"
    private const val KEY_BASE = "http_base"
    // 2026-12-19：设备 access token。前台/后台带 Bearer token 上报后，服务端
    // 在公开面分支直接给出裁决身份，不再依赖厂商 push token 才能通过鉴权
    // （无 HMS Core 的设备此前每 3 分钟 401，存在感/在线状态永远起不来）。
    private const val KEY_TOKEN = "auth_token"
    private const val PUSH_PREFS = "pai_push"
    private const val PUSH_TOKEN_KEY = "hms_token"
    private const val INTERVAL_MINUTES = 3L

    private var executor: ScheduledExecutorService? = null
    private var appContext: Context? = null

    /** Flutter 登录后写入配置并立刻启动（幂等）。 */
    @Synchronized
    fun configure(context: Context, actorId: String, httpBase: String, authToken: String = "") {
        val ctx = context.applicationContext
        val actor = actorId.trim()
        val base = httpBase.trim().trimEnd('/')
        if (actor.isEmpty() || base.isEmpty()) return
        val editor = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .putString(KEY_ACTOR, actor)
            .putString(KEY_BASE, base)
        // token 为空时保留旧值：冷启动初期凭据可能尚未恢复完成，
        // 避免把上一次已经落盘的有效 token 抹掉。
        val token = authToken.trim()
        if (token.isNotEmpty()) editor.putString(KEY_TOKEN, token)
        editor.apply()
        start(ctx)
    }

    /** 登出/切换账号：清掉旧身份，避免继续替上一个账号报在场。 */
    @Synchronized
    fun clear(context: Context) {
        context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
            .edit()
            .remove(KEY_ACTOR)
            .remove(KEY_BASE)
            .remove(KEY_TOKEN)
            .apply()
    }

    /** 服务创建时调用；没有配置时也会等 Flutter 下次写配置。 */
    @Synchronized
    fun start(context: Context) {
        appContext = context.applicationContext
        if (executor != null) return
        val pool = Executors.newSingleThreadScheduledExecutor { r ->
            Thread(r, "presence-heartbeat").apply { isDaemon = true }
        }
        executor = pool
        pool.scheduleWithFixedDelay(
            {
                try {
                    reportOnce()
                } catch (e: Exception) {
                    Log.w(TAG, "report failed: $e")
                }
            },
            0,
            INTERVAL_MINUTES,
            TimeUnit.MINUTES,
        )
    }

    @Synchronized
    fun stop() {
        executor?.shutdownNow()
        executor = null
    }

    private fun reportOnce() {
        val ctx = appContext ?: return
        val prefs = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val actorId = prefs.getString(KEY_ACTOR, "").orEmpty().trim()
        val base = prefs.getString(KEY_BASE, "").orEmpty().trim().trimEnd('/')
        if (actorId.isEmpty() || base.isEmpty()) return
        val pushToken = ctx.getSharedPreferences(PUSH_PREFS, Context.MODE_PRIVATE)
            .getString(PUSH_TOKEN_KEY, "").orEmpty()
        val authToken = prefs.getString(KEY_TOKEN, "").orEmpty().trim()
        // 复用状态监听器的快照逻辑（不 start，不注册监听，只读当前值）
        val snapshot = PhoneStateMonitor(ctx) {}.snapshot()
        val deviceId = try {
            Settings.Secure.getString(ctx.contentResolver, Settings.Secure.ANDROID_ID).orEmpty()
        } catch (_: Exception) {
            ""
        }
        val payload = JSONObject().apply {
            put("actorId", actorId)
            put("deviceId", deviceId)
            put("pushToken", pushToken)
            put("at", System.currentTimeMillis())
            put("state", JSONObject(snapshot))
        }
        val conn = (URL("$base/api/proactivity/phone-presence").openConnection() as HttpURLConnection).apply {
            requestMethod = "POST"
            connectTimeout = 8_000
            readTimeout = 8_000
            doOutput = true
            setRequestProperty("Content-Type", "application/json; charset=utf-8")
            if (authToken.isNotEmpty()) {
                setRequestProperty("Authorization", "Bearer $authToken")
            }
        }
        try {
            conn.outputStream.use { it.write(payload.toString().toByteArray(Charsets.UTF_8)) }
            val code = conn.responseCode
            if (code !in 200..299) {
                Log.w(TAG, "presence report HTTP $code")
            }
        } finally {
            conn.disconnect()
        }
    }
}
