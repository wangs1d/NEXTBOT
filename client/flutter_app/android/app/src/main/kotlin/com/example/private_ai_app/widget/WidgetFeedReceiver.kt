package com.example.private_ai_app.widget

import android.app.AlarmManager
import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.BroadcastReceiver
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.SystemClock
import android.util.Log

/**
 * 桌面小组件「动态提醒轮播」状态与驱动（2026-12-30）。
 *
 * - 数据源：TodayWidgetData.load(ctx).feed（ticker 或 feed 数组，服务端排好序，数量不设上限；
 *   后续接入的新信息源只需追加条目，客户端按 kind 选图标、按文本展示，不写死条数）；
 * - 每个小组件实例各自记住当前第几页（SharedPreferences）；底部两行信息流展示当前页与下一页；
 * - 自动轮播：ELAPSED_REALTIME 闹钟每 6 秒发一次显式广播（息屏不走、亮屏自然恢复），
 *   收到后把所有带轮播组件的页码 +1 并重绘；没有任何轮播组件或只有 1 条数据时不再续闹钟。
 */
object WidgetFeed {
    private const val PREFS = "today_widget_feed_prefs"
    private const val KEY_PREFIX = "page_"

    fun page(ctx: Context, widgetId: Int, count: Int): Int {
        if (count <= 0) return 0
        val p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getInt(KEY_PREFIX + widgetId, 0)
        return ((p % count) + count) % count
    }

    fun step(ctx: Context, widgetId: Int, delta: Int, count: Int) {
        if (count <= 0) return
        val cur = page(ctx, widgetId, count)
        val next = ((cur + delta) % count + count) % count
        ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit()
            .putInt(KEY_PREFIX + widgetId, next)
            .apply()
    }
}

class WidgetFeedReceiver : BroadcastReceiver() {

    override fun onReceive(context: Context, intent: Intent) {
        val ctx = context.applicationContext
        try {
            val count = TodayWidgetData.load(ctx).ticker.size
            when (intent.action) {
                ACTION_STEP -> {
                    val id = intent.getIntExtra(EXTRA_WIDGET_ID, AppWidgetManager.INVALID_APPWIDGET_ID)
                    val delta = intent.getIntExtra(EXTRA_DELTA, 0)
                    if (id != AppWidgetManager.INVALID_APPWIDGET_ID && delta != 0) {
                        WidgetFeed.step(ctx, id, delta, count)
                    }
                }
                ACTION_TICK -> {
                    if (count > 1) {
                        for (cls in FEED_PROVIDERS) {
                            val mgr = AppWidgetManager.getInstance(ctx)
                            val ids = mgr.getAppWidgetIds(ComponentName(ctx, cls))
                            if (ids != null) {
                                for (id in ids) WidgetFeed.step(ctx, id, 1, count)
                            }
                        }
                    }
                }
            }
            TodayWidgetRenderer.renderAll(ctx)
        } catch (e: Exception) {
            Log.w(TAG, "feed receiver failed", e)
        }
        scheduleNext(ctx)
    }

    companion object {
        private const val TAG = "TodayWidget"
        const val ACTION_TICK = "com.example.private_ai_app.widget.FEED_TICK"
        const val ACTION_STEP = "com.example.private_ai_app.widget.FEED_STEP"
        const val EXTRA_WIDGET_ID = "widget_id"
        const val EXTRA_DELTA = "delta"
        const val INTERVAL_MS = 6000L
        private const val REQ_TICK = 3480

        private val FEED_PROVIDERS = listOf(
            TodayWidget2CProvider::class.java,
            TodayBoardWidgetProvider::class.java,
            TodayBoard4BProvider::class.java,
            TodayBoard4CProvider::class.java,
        )

        /** 只在存在轮播组件且提醒条数 > 1 时安排下一次自动轮播 */
        fun scheduleNext(ctx: Context) {
            try {
                val count = TodayWidgetData.load(ctx).ticker.size
                if (count <= 1) return
                val mgr = AppWidgetManager.getInstance(ctx)
                val hasFeed = FEED_PROVIDERS.any { cls ->
                    mgr.getAppWidgetIds(ComponentName(ctx, cls))?.isNotEmpty() == true
                }
                if (!hasFeed) return
                val am = ctx.getSystemService(Context.ALARM_SERVICE) as AlarmManager
                val pi = PendingIntent.getBroadcast(
                    ctx,
                    REQ_TICK,
                    Intent(ctx, WidgetFeedReceiver::class.java).setAction(ACTION_TICK),
                    PendingIntent.FLAG_UPDATE_CURRENT or immutableFlag(),
                )
                am.set(AlarmManager.ELAPSED_REALTIME, SystemClock.elapsedRealtime() + INTERVAL_MS, pi)
            } catch (e: Exception) {
                Log.w(TAG, "schedule feed tick failed", e)
            }
        }

        private fun immutableFlag(): Int =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_IMMUTABLE else 0
    }
}