package com.example.private_ai_app.widget

import android.appwidget.AppWidgetManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.view.View
import android.widget.RemoteViews
import android.widget.RemoteViewsService
import com.example.private_ai_app.R

/**
 * 4×2 底部轮播条的数据源（2026-12-30）。
 *
 * AdapterViewFlipper 是集合视图，RemoteViews 里的列表/翻页器必须由一个
 * RemoteViewsService 逐项给 RemoteViews（[widget_ticker_item]）：
 *  - 数据仍是同一份 `ongoing_status_prefs` 的 widget_state.ticker（快递/账单/纪念日）；
 *  - 每项在根布局 setOnClickFillInIntent 带 EXTRA_ROUTE（parcel/bill/schedule），
 *    与 Renderer 里 setPendingIntentTemplate 的模板合并 → 点哪条跳哪页；
 *  - launcher 什么时候拉由系统决定；Renderer 更新完会 notifyAppWidgetViewDataChanged。
 *
 * 兼容性兜底：个别国产桌面不支持集合视图（不绑定 Service / 不翻页），最坏表现是轮播条空着，
 * 主信息区（头像/现在/下一件/倒计时）不受影响。
 */
class WidgetTickerService : RemoteViewsService() {

    override fun onGetViewFactory(intent: Intent?): RemoteViewsFactory = TickerFactory(applicationContext)

    private class TickerFactory(private val ctx: Context) : RemoteViewsFactory {

        private var items: List<TodayWidgetData.Ticker> = emptyList()

        override fun onCreate() {
            items = TodayWidgetData.load(ctx).ticker
        }

        override fun onDataSetChanged() {
            // 每次 launcher 来拉都重新读一遍偏好（不缓存旧帧）
            items = TodayWidgetData.load(ctx).ticker
        }

        override fun onDestroy() {
            items = emptyList()
        }

        override fun getCount(): Int = items.size

        override fun getViewAt(position: Int): RemoteViews {
            val item = items.getOrNull(position) ?: return emptyItem()
            val rv = RemoteViews(ctx.packageName, R.layout.widget_ticker_item)
            rv.setTextViewText(R.id.ticker_text, item.text)
            rv.setImageViewResource(R.id.ticker_icon, iconFor(item.kind))
            // fillInIntent 的 extras 会覆盖模板里的同名 key（模板只放 route=""）
            val fill = Intent().apply {
                data = Uri.parse("nextbot://widget/ticker/$position")
                putExtra(TodayWidgetRenderer.EXTRA_ROUTE, routeFor(item))
            }
            rv.setOnClickFillInIntent(R.id.ticker_root, fill)
            return rv
        }

        private fun emptyItem(): RemoteViews = RemoteViews(ctx.packageName, R.layout.widget_ticker_item).apply {
            setViewVisibility(R.id.ticker_icon, View.GONE)
            setTextViewText(R.id.ticker_text, "")
        }

        private fun iconFor(kind: String): Int = when (kind) {
            "bill" -> R.drawable.widget_ic_bill
            "anniversary" -> R.drawable.widget_ic_gift
            else -> R.drawable.widget_ic_parcel
        }

        private fun routeFor(item: TodayWidgetData.Ticker): String = TodayWidgetRenderer.ROUTE_CHAT

        /** 加载态不单独做帧：系统默认空白 */
        override fun getLoadingView(): RemoteViews? = null

        override fun getViewTypeCount(): Int = 1

        override fun getItemId(position: Int): Long = position.toLong()

        override fun hasStableIds(): Boolean = true
    }
}