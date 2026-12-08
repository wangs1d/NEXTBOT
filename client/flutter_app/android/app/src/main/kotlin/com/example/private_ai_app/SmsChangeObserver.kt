package com.example.private_ai_app

import android.content.Context
import android.database.ContentObserver
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log

/**
 * 短信库变化监听（事件驱动，替代服务端 30 分钟定时同步）。
 *
 * 监听 content://sms 的写入（收到/发送/备份恢复），去抖 2s 后通过统一的
 * [MessageCapturePlugin.dispatchLocalDataChanged] 上报 kind=sms，服务端收到立即
 * 增量拉取 SMS Provider 并刷新动态页。新增数据源（如通话记录）复用同一入口。
 *
 * 挂在 [MessageBridgeForegroundService] 上（常驻前台服务）：App 未打开也能触发；
 * 引擎未起时通道不可用，事件丢弃——手机桥重连时的 onSync 会做一次增量补齐。
 * 注册不需要 READ_SMS；变化回调取决于用户是否已授予短信权限（后授权也即时生效）。
 */
class SmsChangeObserver private constructor(
    private val handler: Handler,
) : ContentObserver(handler) {

    companion object {
        private const val TAG = "SmsChangeObserver"
        private const val DEBOUNCE_MS = 2_000L
        private const val SMS_URI = "content://sms"
        /** 统一数据源标识：与协议 phone.data.changed 的 kind 对齐 */
        private const val KIND_SMS = "sms"

        private var instance: SmsChangeObserver? = null

        /** 幂等启动：已注册时直接返回。 */
        fun start(context: Context) {
            if (instance != null) return
            val handler = Handler(Looper.getMainLooper())
            val observer = SmsChangeObserver(handler)
            try {
                // 注册本身不需要 READ_SMS，变化回调取决于用户是否已授予短信权限：
                // 先启动服务、后在设置页授权也能自然生效，不必重启前台服务。
                context.contentResolver.registerContentObserver(Uri.parse(SMS_URI), true, observer)
                instance = observer
                Log.i(TAG, "短信库监听已注册：$SMS_URI")
            } catch (e: Exception) {
                Log.w(TAG, "registerContentObserver failed", e)
            }
        }

        fun stop(context: Context) {
            val observer = instance ?: return
            instance = null
            try {
                context.contentResolver.unregisterContentObserver(observer)
            } catch (_: Exception) {
                /* 已注销 */
            }
            observer.handler.removeCallbacks(observer.notifyRunnable)
        }
    }

    private val notifyRunnable = Runnable {
        try {
            MessageCapturePlugin.dispatchLocalDataChanged(KIND_SMS)
        } catch (e: Exception) {
            Log.w(TAG, "dispatchLocalDataChanged failed", e)
        }
    }

    override fun onChange(selfChange: Boolean, uri: Uri?) {
        // 批量写入（多条短信到达、备份恢复）会连续回调：重置去抖窗口，只发一次
        handler.removeCallbacks(notifyRunnable)
        handler.postDelayed(notifyRunnable, DEBOUNCE_MS)
    }
}
