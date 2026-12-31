package com.example.private_ai_app.widget

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.util.Log

/** 4×2 桌面小组件 A 款：数字人主推（左侧整高大数字人 + 右侧提醒 + 底部轮播） */
class TodayBoardWidgetProvider : AppWidgetProvider() {

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        TodayWidgetRenderer.render(
            context, appWidgetManager, appWidgetIds,
            TodayWidgetRenderer.Size.Board, TodayWidgetRenderer.Style.A,
        )
    }

    override fun onEnabled(context: Context) {
        Log.i(TAG, "4x2 A widget enabled")
        TodayWidgetRenderer.renderAll(context)
    }

    private companion object {
        const val TAG = "TodayWidget"
    }
}

/** 4×2 桌面小组件 B 款：提醒面板（数字人缩到 84dp，右侧全给提醒） */
class TodayBoard4BProvider : AppWidgetProvider() {

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        TodayWidgetRenderer.render(
            context, appWidgetManager, appWidgetIds,
            TodayWidgetRenderer.Size.Board, TodayWidgetRenderer.Style.B,
        )
    }

    override fun onEnabled(context: Context) {
        Log.i(TAG, "4x2 B widget enabled")
        TodayWidgetRenderer.renderAll(context)
    }

    private companion object {
        const val TAG = "TodayWidget"
    }
}

/** 4×2 桌面小组件 C 款：日程流（标题 / 下一件 / 轮播三行 + 右角小头像） */
class TodayBoard4CProvider : AppWidgetProvider() {

    override fun onUpdate(context: Context, appWidgetManager: AppWidgetManager, appWidgetIds: IntArray) {
        TodayWidgetRenderer.render(
            context, appWidgetManager, appWidgetIds,
            TodayWidgetRenderer.Size.Board, TodayWidgetRenderer.Style.C,
        )
    }

    override fun onEnabled(context: Context) {
        Log.i(TAG, "4x2 C widget enabled")
        TodayWidgetRenderer.renderAll(context)
    }

    private companion object {
        const val TAG = "TodayWidget"
    }
}