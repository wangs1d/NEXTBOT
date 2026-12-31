package com.example.private_ai_app.widget

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.util.Log

/** 2×2 桌面小组件 A 款：今日·下一件（大标题 + 时间/剩余胶囊，纯提醒） */
class TodayWidgetProvider : AppWidgetProvider() {

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        TodayWidgetRenderer.render(
            context, appWidgetManager, appWidgetIds,
            TodayWidgetRenderer.Size.Compact, TodayWidgetRenderer.Style.A,
        )
    }

    override fun onEnabled(context: Context) {
        Log.i(TAG, "2x2 A widget enabled")
        TodayWidgetRenderer.renderAll(context)
    }

    private companion object {
        const val TAG = "TodayWidget"
    }
}

/** 2×2 桌面小组件 C 款：今日·提醒（header + 动态轮播提醒卡片） */
class TodayWidget2CProvider : AppWidgetProvider() {

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        TodayWidgetRenderer.render(
            context, appWidgetManager, appWidgetIds,
            TodayWidgetRenderer.Size.Compact, TodayWidgetRenderer.Style.C,
        )
    }

    override fun onEnabled(context: Context) {
        Log.i(TAG, "2x2 C widget enabled")
        TodayWidgetRenderer.renderAll(context)
    }

    private companion object {
        const val TAG = "TodayWidget"
    }
}