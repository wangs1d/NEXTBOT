package com.example.private_ai_app.widget

import android.content.Context
import android.util.Log
import org.json.JSONArray
import org.json.JSONObject

/**
 * 桌面小组件的看板数据（2026-12-30 v2 结构化看板）。
 *
 * 数据源只有一个：`ongoing_status_prefs` 里的 `widget_state`——Dart 侧
 * [com.example.private_ai_app] 调 `/api/widget/today` 拿到整块看板后，原样 JSON
 * 经 `OngoingStatusNotifier.update` 落盘。这里只读不写，不做网络。
 *
 * v2 形状（server/src/services/today-board.ts）：
 * ```
 * { ok:true, v:2, updatedAt, greeting, say,
 *   now:  { kind, title, place?, startMs, endMs? } | null,
 *   next: { kind, title, place?, startMs, endMs? } | null,
 *   ticker: [ { kind:'parcel'|'bill'|'anniversary', text, route, ref? } ],
 *   progress: { done, total } | null }
 * ```
 * 旧版（v1）`widget_state` 或缺席时退回 `title/text` 两个旧字段，保证升级瞬间不白屏。
 * 头像源文件（`avatar_path` / `avatar_rev`）由 Dart 随帧带下来，原生据此导出三态定格帧。
 */
object TodayWidgetData {

    private const val TAG = "TodayWidget"
    private const val PREFS = "ongoing_status_prefs"
    private const val KEY_WIDGET_STATE = "widget_state"
    private const val KEY_MODE = "mode"
    private const val KEY_TITLE = "title"
    private const val KEY_TEXT = "text"
    private const val KEY_MINIMAL = "minimal_title"
    private const val KEY_AVATAR_PATH = "avatar_path"
    private const val KEY_AVATAR_REV = "avatar_rev"

    /** 看板上的一个时间槽：正在做的事（now）或下一件事（next） */
    data class Slot(
        val kind: String,
        val title: String,
        val place: String,
        val startMs: Long,
        /** 只对有时长的 now 有意义；无时长时 == startMs */
        val endMs: Long,
    )

    /** 轮播条一项：快递取件 / 账单到期 / 纪念日 */
    data class Ticker(val kind: String, val text: String, val route: String)

    data class Board(
        /** 是否拿到过任何一帧看板（false = 新装还没同步过） */
        val hasState: Boolean,
        /** true = v2 结构化看板；false = 旧版/降级，只能用 legacyTitle/legacyText */
        val v2: Boolean,
        /** full / minimal / off（常驻通知的模式；小组件只在显式 minimal 时收成一行） */
        val mode: String,
        val agentName: String,
        val greeting: String,
        val say: String,
        val now: Slot?,
        val next: Slot?,
        val ticker: List<Ticker>,
        val legacyTitle: String,
        val legacyText: String,
        val updatedAtMs: Long,
        val avatarPath: String,
        val avatarRev: String,
    )

    fun load(ctx: Context): Board {
        val p = ctx.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val raw = p.getString(KEY_WIDGET_STATE, "") ?: ""
        val mode = p.getString(KEY_MODE, "off") ?: "off"
        val agentName = p.getString(KEY_MINIMAL, "")?.trim()?.takeIf { it.isNotBlank() } ?: "管家"
        val legacyTitle = p.getString(KEY_TITLE, "") ?: ""
        val legacyText = p.getString(KEY_TEXT, "") ?: ""
        val avatarPath = p.getString(KEY_AVATAR_PATH, "") ?: ""
        val avatarRev = p.getString(KEY_AVATAR_REV, "") ?: ""

        fun base(hasState: Boolean, v2: Boolean) = Board(
            hasState = hasState, v2 = v2, mode = mode, agentName = agentName,
            greeting = "", say = "", now = null, next = null, ticker = emptyList(),
            legacyTitle = legacyTitle, legacyText = legacyText, updatedAtMs = 0L,
            avatarPath = avatarPath, avatarRev = avatarRev,
        )

        if (raw.isBlank()) return base(hasState = false, v2 = false)
        try {
            val o = JSONObject(raw)
            if (o.optInt("v", 0) < 2) {
                // 旧 v1 看板：字段不可靠，交给 legacy title/text 显示
                return base(hasState = true, v2 = false)
            }
            val tickerArray = o.optJSONArray("ticker")
            val feedArray = o.optJSONArray("feed")
            val feed = tickers(feedArray).ifEmpty { tickers(tickerArray) }
            return Board(
                hasState = true,
                v2 = true,
                mode = mode,
                agentName = agentName,
                greeting = str(o, "greeting"),
                say = str(o, "say"),
                now = slot(o.optJSONObject("now")),
                next = slot(o.optJSONObject("next")),
                ticker = feed,
                legacyTitle = legacyTitle,
                legacyText = legacyText,
                updatedAtMs = o.optLong("updatedAt", 0L),
                avatarPath = avatarPath,
                avatarRev = avatarRev,
            )
        } catch (e: Exception) {
            Log.w(TAG, "widget_state parse failed, fallback legacy", e)
            return base(hasState = true, v2 = false)
        }
    }

    /** org.json 的 optString 对 JSON null 会回 "null" 字符串，这里统一当成空 */
    private fun str(o: JSONObject, key: String): String {
        if (!o.has(key) || o.isNull(key)) return ""
        return (o.opt(key) as? String)?.trim() ?: ""
    }

    private fun slot(o: JSONObject?): Slot? {
        if (o == null) return null
        val title = str(o, "title")
        if (title.isEmpty()) return null
        val start = o.optLong("startMs", 0L)
        val end = if (o.has("endMs") && !o.isNull("endMs")) o.optLong("endMs", start) else start
        return Slot(
            kind = str(o, "kind").ifEmpty { "event" },
            title = title,
            place = str(o, "place"),
            startMs = start,
            endMs = maxOf(end, start),
        )
    }

    private fun tickers(arr: JSONArray?): List<Ticker> {
        if (arr == null) return emptyList()
        val out = ArrayList<Ticker>(arr.length())
        for (i in 0 until arr.length()) {
            val t = arr.optJSONObject(i) ?: continue
            val text = str(t, "text")
            if (text.isEmpty()) continue
            out.add(
                Ticker(
                    kind = str(t, "kind").ifEmpty { "parcel" },
                    text = text,
                    route = str(t, "route").ifEmpty { "schedule" },
                ),
            )
        }
        return out
    }
}