package com.example.private_ai_app.widget

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.RectF
import android.util.Log
import com.example.private_ai_app.R
import java.io.File
import java.io.FileOutputStream

/**
 * 桌面小组件的数字人头像定格帧（2026-12-30）：同一张数字人抠图导出三态。
 *
 *  - [Pose.IDLE]    日常：原图（在线 / 空闲 / 下一件）
 *  - [Pose.ALERT]   提醒：微提亮 + 暖调 + 略提饱和（正在做的事）
 *  - [Pose.SLEEP]   夜间：去饱和 + 压暗 + 冷调（23:30–07:00 且没有进行中的事）
 *
 * 源图来自 Dart 随看板帧带下来的 `avatarPath`（端上高清抠图优先，其次服务端 512），
 * 没换过头像（内置 Muse 形象）时用 APK 内置的 `widget_avatar_default` 兜底。
 * 进程内存一份缓存；落盘在 `filesDir/widget-avatar/{big|small}_{pose}.png` + `rev.txt`，
 * rev 没变就完全不重算（桌面每次重画只 decode 一张）。
 *
 * RemoteViews 走 Binder 传 Bitmap（事务上限约 1MB），所以帧尺寸压到
 * 大卡 250×322 / 小卡 170×226（≈ 2x dp），一张 ARGB_8888 约 320KB / 150KB。
 */
object WidgetAvatarFrames {

    private const val TAG = "TodayWidget"
    private const val DIR = "widget-avatar"
    private const val REV_FILE = "rev.txt"

    enum class Pose(val key: String) { IDLE("idle"), ALERT("alert"), SLEEP("sleep") }

    // 4×2 形象面板位 108×142dp（2x 216×284）；2×2 大小仅空态/兼容使用
    const val BIG_W = 216
    const val BIG_H = 284
    const val SMALL_W = 170
    const val SMALL_H = 226
    // 空态大头像：取原图上方正方形（头+肩），透明底，放大撑满卡片
    const val HERO_SIZE = 320

    @Volatile
    private var builtKey: String = ""
    @Volatile
    private var builtOk: Boolean = false

    private val cache = HashMap<String, Bitmap>()

    @Synchronized
    fun ensure(ctx: Context, srcPath: String, rev: String) {
        val baseKey = if (srcPath.isBlank()) "default#${rev.ifBlank { "0" }}" else rev
        // v3：形象帧改为完整容纳（不裁切、全身可见），面板尺寸 216×284
        val key = "v3|$baseKey"
        val dir = File(ctx.filesDir, DIR)
        val revFile = File(dir, REV_FILE)
        if (builtOk && builtKey == key && framesExist(dir)) return
        try {
            if (framesExist(dir) && revFile.exists() && revFile.readText() == key) {
                builtKey = key
                builtOk = true
                return
            }
            val src = decodeSource(ctx, srcPath)
            if (src == null) {
                Log.w(TAG, "avatar source unavailable (path=$srcPath)")
                return
            }
            dir.mkdirs()
            for (pose in Pose.values()) {
                val big = render(src, BIG_W, BIG_H, pose)
                save(File(dir, "big_${pose.key}.png"), big)
                val small = render(src, SMALL_W, SMALL_H, pose)
                save(File(dir, "small_${pose.key}.png"), small)
            }
            save(File(dir, "hero_idle.png"), renderHero(src, HERO_SIZE))
            if (src !== defaultBitmap(ctx)) src.recycle()
            revFile.writeText(key)
            synchronized(cache) { cache.clear() }
            builtKey = key
            builtOk = true
        } catch (e: Exception) {
            Log.w(TAG, "avatar frame export failed", e)
        }
    }

    /** 读一帧导出好的位图；文件不在返回 null（调用方退回内置默认图） */
    fun bitmap(ctx: Context, pose: Pose, big: Boolean): Bitmap? {
        val name = "${if (big) "big" else "small"}_${pose.key}.png"
        return decodeCached(ctx, name)
    }

    /** 空态大头像帧（头+肩正方形、透明底）；文件不在返回 null */
    fun heroBitmap(ctx: Context): Bitmap? = decodeCached(ctx, "hero_idle.png")

    private fun decodeCached(ctx: Context, name: String): Bitmap? {
        val key = "${builtKey}|$name"
        synchronized(cache) { cache[key]?.takeIf { !it.isRecycled }?.let { return it } }
        val f = File(File(ctx.filesDir, DIR), name)
        if (!f.exists()) return null
        return try {
            val bmp = BitmapFactory.decodeFile(f.absolutePath)
            if (bmp != null) synchronized(cache) { cache[key] = bmp }
            bmp
        } catch (e: Exception) {
            Log.w(TAG, "avatar frame decode failed: $name", e)
            null
        }
    }

    // ── 内部 ────────────────────────────────────────────────────────────────

    private fun framesExist(dir: File): Boolean =
        File(dir, "hero_idle.png").exists() &&
            Pose.values().all { File(dir, "big_${it.key}.png").exists() && File(dir, "small_${it.key}.png").exists() }

    private var defaultBmp: Bitmap? = null

    private fun defaultBitmap(ctx: Context): Bitmap {
        defaultBmp?.takeIf { !it.isRecycled }?.let { return it }
        val b = BitmapFactory.decodeResource(ctx.resources, R.drawable.widget_avatar_default)
        defaultBmp = b
        return b
    }

    private fun decodeSource(ctx: Context, srcPath: String): Bitmap? {
        if (srcPath.isNotBlank()) {
            val f = File(srcPath)
            if (f.exists()) {
                // 超大原图按需降采样，避免导帧时内存峰值
                val opts = BitmapFactory.Options().apply { inSampleSize = 1 }
                var b = BitmapFactory.decodeFile(f.absolutePath, opts)
                while (b != null && maxOf(b.width, b.height) > 1400) {
                    val nw = b.width / 2
                    val nh = b.height / 2
                    val scaled = Bitmap.createScaledBitmap(b, nw, nh, true)
                    if (scaled !== b) b.recycle()
                    b = scaled
                }
                if (b != null) return b
            }
        }
        return defaultBitmap(ctx)
    }

    private fun render(src: Bitmap, tw: Int, th: Int, pose: Pose): Bitmap {
        val out = Bitmap.createBitmap(tw, th, Bitmap.Config.ARGB_8888)
        val c = Canvas(out)
        val paint = Paint(Paint.FILTER_BITMAP_FLAG or Paint.ANTI_ALIAS_FLAG)
        if (pose != Pose.IDLE) paint.colorFilter = ColorMatrixColorFilter(matrixFor(pose))
        // 完整容纳：按短边缩放、居中放置，不裁切；全身像也能完整露出
        val scale = minOf(tw.toFloat() / src.width, th.toFloat() / src.height)
        val sw = src.width * scale
        val sh = src.height * scale
        val left = (tw - sw) / 2f
        val top = (th - sh) / 2f
        c.drawBitmap(src, null, RectF(left, top, left + sw, top + sh), paint)
        return out
    }

    /** 空态大头像：取原图上方正方形（头+肩），透明底，直接放大撑满卡片 */
    private fun renderHero(src: Bitmap, size: Int): Bitmap {
        val out = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888)
        val c = Canvas(out)
        val paint = Paint(Paint.FILTER_BITMAP_FLAG or Paint.ANTI_ALIAS_FLAG)
        val side = minOf(src.width, src.height)
        // 顶部对齐取正方形：头在画面上部，肩部自然落在下沿
        val left = (src.width - side) / 2
        val srcRect = Rect(left, 0, left + side, side)
        val dstRect = RectF(0f, 0f, size.toFloat(), size.toFloat())
        c.drawBitmap(src, srcRect, dstRect, paint)
        return out
    }

    private fun matrixFor(pose: Pose): ColorMatrix = when (pose) {
        Pose.IDLE -> ColorMatrix()
        // 提醒：更亮、更暖、饱和度略提 —— 一眼看出「现在有事」
        Pose.ALERT -> ColorMatrix().apply {
            setSaturation(1.14f)
            postConcat(
                ColorMatrix(
                    floatArrayOf(
                        1.07f, 0f, 0f, 0f, 8f,
                        0f, 1.03f, 0f, 0f, 3f,
                        0f, 0f, 0.96f, 0f, 0f,
                        0f, 0f, 0f, 1f, 0f,
                    ),
                ),
            )
        }
        // 夜间：去饱和 + 压暗 + 冷蓝调，像房间关灯后的样子
        Pose.SLEEP -> ColorMatrix().apply {
            setSaturation(0.35f)
            postConcat(
                ColorMatrix(
                    floatArrayOf(
                        0.64f, 0f, 0f, 0f, 0f,
                        0f, 0.67f, 0f, 0f, 4f,
                        0f, 0f, 0.80f, 0f, 16f,
                        0f, 0f, 0f, 1f, 0f,
                    ),
                ),
            )
        }
    }

    private fun save(f: File, bmp: Bitmap) {
        FileOutputStream(f).use { out -> bmp.compress(Bitmap.CompressFormat.PNG, 100, out) }
        bmp.recycle()
    }
}