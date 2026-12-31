package com.example.private_ai_app.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import android.view.View
import android.widget.RemoteViews
import com.example.private_ai_app.MainActivity
import com.example.private_ai_app.R
import com.example.private_ai_app.ShareIntakeStore
import com.example.private_ai_app.widget.TodayWidgetData.Board
import com.example.private_ai_app.widget.TodayWidgetData.Ticker
import java.util.Calendar
import java.util.Locale

/**
 * 把今日看板画到桌面（2026-12-30 v10：5 款可选，黑白玻璃 + 3×2 宽版 + 底部两行竖向信息流）。
 *
 *  - eyebrow（「下一件 · 今天」）→ 「事项 + 右侧放大时间」一行 → 地点 / 剩余胶囊；
 *  - 纯事件 / 提醒款（2×2 下一件、2×2 提醒、3×2 面板、3×2 日程）不出现虚拟形象；
 *  - 只有 3×2 形象款在左侧直接放透明抠图虚拟形象（无底框/无描边，完整露出、贴左贴底）；
 *  - 快递 / 账单 / 纪念日及后续新接入信息源统一成底部两行竖向信息流（上主下辅），
 *    定时向上翻动一条；小圆点固定贴最底部、不单独占布局行，圆点数量表示总条数、当前页高亮；
 *  - 没内容（空闲 / 夜间 / 未同步）只放大抠图头像撑满卡片；
 *  - 点击整卡或卡片正文一律回 App 主界面（对话首页）。
 */
object TodayWidgetRenderer {

    private const val TAG = "TodayWidget"

    const val EXTRA_ROUTE = ShareIntakeStore.EXTRA_ROUTE

    /** 主界面 = 手机主壳第 0 个 tab（对话首页）；Dart 侧 WidgetNav.tabFor("chat") → tabChat */
    const val ROUTE_CHAT = "chat"

    // 旧深链常量保留给 WidgetTickerService 编译兼容，小组件界面内已不再使用
    const val ROUTE_SCHEDULE = "schedule"
    const val ROUTE_PARCEL = "parcel"
    const val ROUTE_BILL = "bill"

    private const val REQ_MAIN = 3420

    private val FEED_DOT_IDS = intArrayOf(
        R.id.widget_feed_dot_1, R.id.widget_feed_dot_2, R.id.widget_feed_dot_3, R.id.widget_feed_dot_4,
        R.id.widget_feed_dot_5, R.id.widget_feed_dot_6, R.id.widget_feed_dot_7, R.id.widget_feed_dot_8,
    )

    /** Compact = 2×2；Board = 3×2（宽版） */
    enum class Size { Compact, Board }

    /** 同一尺寸下的布局款式（2×2 仅 A / C；3×2 为 A / B / C） */
    enum class Style { A, B, C }

    private enum class Tone { MINIMAL, LEGACY, HERO, NOW, NEXT, FEED }

    private data class Frame(
        val tone: Tone,
        val pose: WidgetAvatarFrames.Pose,
        val eyebrow: String = "",
        val title: String = "",
        val meta: String? = null,
        val timeChip: String? = null,
        val remainChip: String? = null,
    ) {
        val hero: Boolean get() = tone == Tone.HERO
    }

    /** 看板一有新帧（或头像变了）就被调用：把桌面上 5 种小组件实例全部重画一遍 */
    fun renderAll(ctx: Context) {
        try {
            val mgr = AppWidgetManager.getInstance(ctx)
            render(ctx, mgr, idsOf(ctx, mgr, TodayWidgetProvider::class.java), Size.Compact, Style.A)
            render(ctx, mgr, idsOf(ctx, mgr, TodayWidget2CProvider::class.java), Size.Compact, Style.C)
            render(ctx, mgr, idsOf(ctx, mgr, TodayBoardWidgetProvider::class.java), Size.Board, Style.A)
            render(ctx, mgr, idsOf(ctx, mgr, TodayBoard4BProvider::class.java), Size.Board, Style.B)
            render(ctx, mgr, idsOf(ctx, mgr, TodayBoard4CProvider::class.java), Size.Board, Style.C)
            // 有新数据帧就顺手续上自动轮播闹钟（条数 <=1 或无轮播组件时 scheduleNext 自动跳过）
            WidgetFeedReceiver.scheduleNext(ctx)
        } catch (e: Exception) {
            Log.w(TAG, "widget render failed", e)
        }
    }

    private fun idsOf(ctx: Context, mgr: AppWidgetManager, cls: Class<*>): IntArray =
        mgr.getAppWidgetIds(ComponentName(ctx, cls))

    /** Provider 的 onUpdate / onEnabled / 系统周期刷新都汇到这一个入口 */
    fun render(ctx: Context, mgr: AppWidgetManager, ids: IntArray?, size: Size, style: Style) {
        if (ids == null || ids.isEmpty()) return
        try {
            val board = TodayWidgetData.load(ctx)
            WidgetAvatarFrames.ensure(ctx, board.avatarPath, board.avatarRev)
            val nowMs = System.currentTimeMillis()
            for (id in ids) {
                try {
                    val views = build(ctx, board, id, size, style, nowMs)
                    mgr.updateAppWidget(id, views)
                } catch (e: Exception) {
                    Log.w(TAG, "updateAppWidget($id) failed", e)
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "widget build failed", e)
        }
    }

    // ── 状态机 ──────────────────────────────────────────────────────────────

    private fun frameFor(ctx: Context, b: Board, nowMs: Long, compact: Boolean, style: Style): Frame {
        val cal = Calendar.getInstance()
        val hour = cal.get(Calendar.HOUR_OF_DAY)
        val minute = cal.get(Calendar.MINUTE)
        val night = (hour > 23 || (hour == 23 && minute >= 30) || hour < 7)

        // ① 极简：常驻通知切到 minimal，桌面只留管家名 + 一行说明
        if (b.mode == "minimal") {
            return Frame(
                Tone.MINIMAL, WidgetAvatarFrames.Pose.IDLE,
                eyebrow = "今日",
                title = b.agentName,
                meta = ctx.getString(R.string.widget_minimal_line),
            )
        }

        // ② v2 结构化看板
        if (b.v2) {
            val now = b.now
            val next = b.next
            if (now != null) {
                val metaParts = ArrayList<String>()
                if (!compact && style == Style.B && now.endMs > now.startMs) {
                    metaParts.add("${clock(now.startMs)}–${clock(now.endMs)}")
                }
                if (now.place.isNotBlank()) metaParts.add(now.place)
                return Frame(
                    Tone.NOW, WidgetAvatarFrames.Pose.ALERT,
                    eyebrow = "现在",
                    title = now.title,
                    meta = metaParts.joinToString(" · ").ifBlank { null },
                )
            }

            // 夜间没有任何事项 → 只放睡着的数字人
            if (night) return Frame(Tone.HERO, WidgetAvatarFrames.Pose.SLEEP)

            if (next != null) {
                val remain = next.startMs - nowMs
                return Frame(
                    Tone.NEXT, WidgetAvatarFrames.Pose.IDLE,
                    eyebrow = "下一件 · ${dayWord(next.startMs, nowMs)}",
                    title = next.title,
                    meta = next.place.ifBlank { null },
                    timeChip = timeLabel(next.startMs, nowMs).ifBlank { null },
                    remainChip = if (remain > 0L) staticCountdown(remain) else "马上开始",
                )
            }

            // 没有日程但有提醒（快递 / 账单 / 后续新信息源）：带底部信息流的款式直接展示（2×2 C 与全部 3×2 款）
            val feedCapable = !compact || style == Style.C
            if (feedCapable && b.ticker.isNotEmpty()) {
                return Frame(
                    Tone.FEED, WidgetAvatarFrames.Pose.IDLE,
                    eyebrow = "今日提醒",
                    title = "有 ${b.ticker.size} 条提醒",
                )
            }

            // 空闲：没有任何事项 → 只放大头像
            return Frame(Tone.HERO, WidgetAvatarFrames.Pose.IDLE)
        }

        // ③ 旧版 v1 看板：有真实文案才显示
        if (b.hasState && (b.legacyTitle.isNotBlank() || b.legacyText.isNotBlank())) {
            val title = b.legacyTitle.ifBlank { b.legacyText }
            val meta = if (b.legacyTitle.isBlank()) null else b.legacyText.ifBlank { null }
            return Frame(
                Tone.LEGACY, WidgetAvatarFrames.Pose.IDLE,
                eyebrow = "今天",
                title = title,
                meta = meta,
            )
        }

        // ④ 空态：装好还没同步过 → 同样只放大头像
        return Frame(Tone.HERO, WidgetAvatarFrames.Pose.IDLE)
    }

    // ── 构建 ────────────────────────────────────────────────────────────────

    private fun build(ctx: Context, board: Board, widgetId: Int, size: Size, style: Style, nowMs: Long): RemoteViews {
        return when (size) {
            Size.Compact -> when (style) {
                Style.A -> buildCompactA(ctx, board, nowMs)
                Style.C -> buildCompactC(ctx, board, widgetId, nowMs)
                else -> buildCompactA(ctx, board, nowMs)
            }
            Size.Board -> when (style) {
                Style.A -> buildBoardA(ctx, board, widgetId, nowMs)
                Style.B -> buildBoardB(ctx, board, widgetId, nowMs)
                Style.C -> buildBoardC(ctx, board, widgetId, nowMs)
            }
        }
    }

    // ── 2×2 ─────────────────────────────────────────────────────────────────

    /** 2×2 A「下一件」纯提醒：eyebrow + 大标题 + 地点 + 时间/剩余胶囊 */
    private fun buildCompactA(ctx: Context, board: Board, nowMs: Long): RemoteViews {
        val v = RemoteViews(ctx.packageName, R.layout.widget_today_2x2)
        val f = frameFor(ctx, board, nowMs, compact = true, style = Style.A)
        bindRootClick(ctx, v)
        if (f.hero) return applyHeroMode(ctx, v)

        bindHeader(v, f)
        return v
    }

    /** 2×2 C「提醒」纯提醒：header + 底部两行竖向信息流（圆点贴底） */
    private fun buildCompactC(ctx: Context, board: Board, widgetId: Int, nowMs: Long): RemoteViews {
        val v = RemoteViews(ctx.packageName, R.layout.widget_today_2x2_c)
        val f = frameFor(ctx, board, nowMs, compact = true, style = Style.C)
        bindRootClick(ctx, v)
        if (f.hero) return applyHeroMode(ctx, v)

        bindHeader(v, f)
        bindFeedDeck(ctx, v, board.ticker, widgetId, f)
        return v
    }

    // ── 3×2 ─────────────────────────────────────────────────────────────────

    /** 3×2 A「形象」：左侧透明抠图形象 + 右侧 header + 底部两行竖向信息流 */
    private fun buildBoardA(ctx: Context, board: Board, widgetId: Int, nowMs: Long): RemoteViews {
        val v = RemoteViews(ctx.packageName, R.layout.widget_today_4x2)
        val f = frameFor(ctx, board, nowMs, compact = false, style = Style.A)
        bindRootClick(ctx, v)
        if (f.hero) return applyHeroMode(ctx, v, hideAvatarPanel = true)

        bindHeader(v, f)
        bindFeedDeck(ctx, v, board.ticker, widgetId, f)
        applyAvatar(ctx, v, f.pose, big = true)
        return v
    }

    /** 3×2 B「面板」纯提醒：当前事项 + 下一件一行 + 底部两行竖向信息流 */
    private fun buildBoardB(ctx: Context, board: Board, widgetId: Int, nowMs: Long): RemoteViews {
        val v = RemoteViews(ctx.packageName, R.layout.widget_today_4x2_b)
        val f = frameFor(ctx, board, nowMs, compact = false, style = Style.B)
        bindRootClick(ctx, v)
        if (f.hero) return applyHeroMode(ctx, v)

        bindHeader(v, f)
        bindNextBlock(ctx, v, board, f, nowMs)
        bindFeedDeck(ctx, v, board.ticker, widgetId, f)
        return v
    }

    /** 3×2 C「日程」纯提醒：header + 底部两行竖向信息流 */
    private fun buildBoardC(ctx: Context, board: Board, widgetId: Int, nowMs: Long): RemoteViews {
        val v = RemoteViews(ctx.packageName, R.layout.widget_today_4x2_c)
        val f = frameFor(ctx, board, nowMs, compact = false, style = Style.C)
        bindRootClick(ctx, v)
        if (f.hero) return applyHeroMode(ctx, v)

        bindHeader(v, f)
        bindFeedDeck(ctx, v, board.ticker, widgetId, f)
        return v
    }

    // ── 绑定细节 ────────────────────────────────────────────────────────────

    /** 整卡点击：一律回 App 主界面（对话首页） */
    private fun bindRootClick(ctx: Context, v: RemoteViews) {
        v.setOnClickPendingIntent(R.id.widget_root, launchMain(ctx, REQ_MAIN))
    }

    /** 统一 header：eyebrow / 「事项 + 右侧放大时间」/ 地点 / 剩余胶囊 */
    private fun bindHeader(v: RemoteViews, f: Frame) {
        v.setTextViewText(R.id.widget_eyebrow, f.eyebrow)
        v.setTextViewText(R.id.widget_title, f.title)
        setOrGone(v, R.id.widget_time, f.timeChip)
        setOrGone(v, R.id.widget_sub, f.meta)
        setOrGone(v, R.id.widget_remain_chip, f.remainChip)
    }

    /** 4×2 B 的「下一件」段：只在「现在」态且有下一件时显示 */
    private fun bindNextBlock(ctx: Context, v: RemoteViews, board: Board, f: Frame, nowMs: Long) {
        val next = board.next
        val show = f.tone == Tone.NOW && next != null
        if (!show || next == null) {
            v.setViewVisibility(R.id.widget_next_block, View.GONE)
            return
        }
        v.setViewVisibility(R.id.widget_next_block, View.VISIBLE)
        v.setTextViewText(R.id.widget_next_time, timeLabel(next.startMs, nowMs))
        v.setTextViewText(R.id.widget_next_title, next.title)
        val remain = next.startMs - nowMs
        v.setTextViewText(R.id.widget_next_chip, if (remain > 0L) staticCountdown(remain) else "马上开始")
    }

    /** 当前 / 下一件 / 纯提醒态才展示提醒轮播；空闲、夜间、空态一律不显示 */
    private fun feedItems(board: Board, f: Frame): List<Ticker> =
        if (f.tone == Tone.NOW || f.tone == Tone.NEXT || f.tone == Tone.FEED) board.ticker else emptyList()

    /** 底部两行竖向信息流：上主下辅，当前页 + 下一页；圆点贴最底部不占布局行 */
    private fun bindFeedDeck(ctx: Context, v: RemoteViews, all: List<Ticker>, widgetId: Int, f: Frame) {
        val feed = if (f.tone == Tone.NOW || f.tone == Tone.NEXT || f.tone == Tone.FEED) all else emptyList()
        if (feed.isEmpty()) {
            v.setViewVisibility(R.id.widget_feed_zone, View.GONE)
            return
        }
        val page = WidgetFeed.page(ctx, widgetId, feed.size)
        val first = feed[page]
        v.setViewVisibility(R.id.widget_feed_zone, View.VISIBLE)
        v.setViewVisibility(R.id.widget_feed_row_1, View.VISIBLE)
        v.setImageViewResource(R.id.widget_feed_icon_1, iconFor(first.kind))
        v.setTextViewText(R.id.widget_feed_text_1, first.text)
        if (feed.size > 1) {
            val second = feed[(page + 1) % feed.size]
            v.setViewVisibility(R.id.widget_feed_row_2, View.VISIBLE)
            v.setImageViewResource(R.id.widget_feed_icon_2, iconFor(second.kind))
            v.setTextViewText(R.id.widget_feed_text_2, second.text)
            v.setViewVisibility(R.id.widget_feed_dots, View.VISIBLE)
            bindDots(v, page, feed.size)
        } else {
            v.setViewVisibility(R.id.widget_feed_row_2, View.GONE)
            v.setViewVisibility(R.id.widget_feed_dots, View.GONE)
        }
    }

    /** 小圆点分页：一页一个点，当前页高亮（纯白），其余淡白；最多同时画 8 个点，超出时窗口跟随当前页 */
    private fun bindDots(v: RemoteViews, page: Int, total: Int) {
        val maxDots = FEED_DOT_IDS.size
        val visible = minOf(total, maxDots)
        val windowStart = if (total <= maxDots) 0 else (page - visible / 2).coerceIn(0, total - visible)
        for (i in 0 until maxDots) {
            val id = FEED_DOT_IDS[i]
            if (i < visible) {
                val p = windowStart + i
                v.setViewVisibility(id, View.VISIBLE)
                v.setImageViewResource(id, if (p == page) R.drawable.widget_dot_on else R.drawable.widget_dot_off)
            } else {
                v.setViewVisibility(id, View.GONE)
            }
        }
    }

    /** 按 kind 选图标；后续新来源未识别的统一用通用礼物/提醒图标兜底 */
    private fun iconFor(kind: String): Int = when (kind) {
        "parcel" -> R.drawable.widget_ic_parcel
        "bill" -> R.drawable.widget_ic_bill
        "anniversary" -> R.drawable.widget_ic_gift
        "event", "schedule", "reminder", "todo" -> R.drawable.widget_ic_calendar
        else -> R.drawable.widget_ic_gift
    }

    private fun setOrGone(v: RemoteViews, id: Int, text: String?) {
        if (text.isNullOrBlank()) {
            v.setViewVisibility(id, View.GONE)
        } else {
            v.setViewVisibility(id, View.VISIBLE)
            v.setTextViewText(id, text)
        }
    }

    private fun applyAvatar(ctx: Context, v: RemoteViews, pose: WidgetAvatarFrames.Pose, big: Boolean) {
        val bmp = WidgetAvatarFrames.bitmap(ctx, pose, big)
        if (bmp != null) {
            v.setImageViewBitmap(R.id.widget_avatar, bmp)
        } else {
            v.setImageViewResource(R.id.widget_avatar, R.drawable.widget_avatar_default)
        }
    }

    /** 无内容态：隐藏全部文字/控件，只把抠图大头像放大撑满整张卡 */
    private fun applyHeroMode(ctx: Context, v: RemoteViews, hideAvatarPanel: Boolean = false): RemoteViews {
        v.setViewVisibility(R.id.widget_content, View.GONE)
        if (hideAvatarPanel) v.setViewVisibility(R.id.widget_avatar_panel, View.GONE)
        v.setViewVisibility(R.id.widget_avatar_full, View.VISIBLE)
        val bmp = WidgetAvatarFrames.heroBitmap(ctx)
        if (bmp != null) {
            v.setImageViewBitmap(R.id.widget_avatar_full, bmp)
        } else {
            v.setImageViewResource(R.id.widget_avatar_full, R.drawable.widget_avatar_default)
        }
        return v
    }

    // ── 文案小工具 ──────────────────────────────────────────────────────────

    private fun clock(ms: Long): String {
        val cal = Calendar.getInstance().apply { timeInMillis = ms }
        return String.format(Locale.getDefault(), "%02d:%02d", cal.get(Calendar.HOUR_OF_DAY), cal.get(Calendar.MINUTE))
    }

    /** 今天 / 明天 / M月d日 */
    private fun dayWord(ms: Long, nowMs: Long): String {
        if (ms <= 0L) return "今天"
        val cal = Calendar.getInstance().apply { timeInMillis = ms }
        val now = Calendar.getInstance().apply { timeInMillis = nowMs }
        if (cal.get(Calendar.YEAR) == now.get(Calendar.YEAR) && cal.get(Calendar.DAY_OF_YEAR) == now.get(Calendar.DAY_OF_YEAR)) {
            return "今天"
        }
        val tomorrow = (now.clone() as Calendar).apply { add(Calendar.DAY_OF_YEAR, 1) }
        if (cal.get(Calendar.YEAR) == tomorrow.get(Calendar.YEAR) && cal.get(Calendar.DAY_OF_YEAR) == tomorrow.get(Calendar.DAY_OF_YEAR)) {
            return "明天"
        }
        return "${cal.get(Calendar.MONTH) + 1}月${cal.get(Calendar.DAY_OF_MONTH)}日"
    }

    /** 今天的 `HH:mm`，明天的 `明天 HH:mm`，更远 `M月d日 HH:mm` */
    private fun timeLabel(ms: Long, nowMs: Long): String {
        if (ms <= 0L) return ""
        val hm = clock(ms)
        val day = dayWord(ms, nowMs)
        return if (day == "今天") hm else "$day $hm"
    }

    /** 静态倒计时文案：`还有 1 小时 40 分` / `还有 42 分钟` / `还有 2 小时` */
    private fun staticCountdown(ms: Long): String {
        val totalMin = (ms + 30_000) / 60_000
        val h = totalMin / 60
        val m = totalMin % 60
        return when {
            totalMin <= 0L -> "马上开始"
            h <= 0L -> "还有 $m 分钟"
            m == 0L -> "还有 $h 小时"
            else -> "还有 $h 小时 $m 分"
        }
    }

    /**
     * 点击小组件一律回主界面：route="chat" → Dart WidgetNav.tabFor("chat") → tabChat(0)。
     * 不再把整卡/提醒项深链到行程表或动态页。
     */
    private fun launchMain(ctx: Context, requestCode: Int): PendingIntent {
        val intent = Intent(ctx, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
            .putExtra(EXTRA_ROUTE, ROUTE_CHAT)
        return PendingIntent.getActivity(ctx, requestCode, intent, pendingFlags())
    }

    private fun pendingFlags(): Int =
        PendingIntent.FLAG_UPDATE_CURRENT or
            (if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_IMMUTABLE else 0)
}