package com.example.private_ai_app

import android.content.Context
import android.database.ContentObserver
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.CallLog
import android.util.Log

/**
 * 通话记录变化监听（事件驱动，与 [SmsChangeObserver] 对齐）。
 *
 * 监听 content://call_log/calls 的写入（来电/去电/未接/拒接），去抖 2s 后经
 * [MessageCapturePlugin.dispatchLocalDataChanged] 上报 kind=call_log，
 * 服务端收到后只增量拉取 CallLog Provider 并刷新动态页。
 * 此前只有短信有 ContentObserver，通话记录只能靠手机桥重连时的全量拉取，
 * 导致「新通话不触发、重连又白查」。
 *
 * 挂在 [MessageBridgeForegroundService] 上（常驻前台服务）：App 未打开也能触发；
 * 引擎未起时事件丢弃，由重连补齐 + 24h 兜底传感器保底。
 * 注册本身不需要 READ_CALL_LOG；变化回调取决于用户是否已授予通话记录权限。
 */
class CallLogChangeObserver private constructor(
    private val handler: Handler,
) : ContentObserver(handler) {

    companion object {
        private const val TAG = "CallLogChangeObserver"
        private const val DEBOUNCE_MS = 2_000L
        /** 统一数据源标识：与协议 phone.data.changed 的 kind 对齐 */
        private const val KIND_CALL_LOG = "call_log"

        private var instance: CallLogChangeObserver? = null

        /** 幂等启动：已注册时直接返回。 */
        fun start(context: Context) {
            if (instance != null) return
            val handler = Handler(Looper.getMainLooper())
            val observer = CallLogChangeObserver(handler)
            try {
                val uri: Uri = CallLog.Calls.CONTENT_URI
                context.contentResolver.registerContentObserver(uri, true, observer)
                instance = observer
                Log.i(TAG, "通话记录监听已注册：$uri")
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
            MessageCapturePlugin.dispatchLocalDataChanged(KIND_CALL_LOG)
        } catch (e: Exception) {
            Log.w(TAG, "dispatchLocalDataChanged failed", e)
        }
    }

    override fun onChange(selfChange: Boolean, uri: Uri?) {
        // 一次通话可能连续触发多次写入（插入 + 更新时长/类型）：重置去抖窗口，只发一次
        handler.removeCallbacks(notifyRunnable)
        handler.postDelayed(notifyRunnable, DEBOUNCE_MS)
    }
}
