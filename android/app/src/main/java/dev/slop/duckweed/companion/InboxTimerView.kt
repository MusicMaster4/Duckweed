package dev.slop.duckweed.companion

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.util.AttributeSet
import android.view.View
import androidx.core.content.ContextCompat
import androidx.core.graphics.ColorUtils
import kotlin.math.max
import kotlin.math.min

/**
 * The desktop sidebar's Inbox countdown: a pie that starts full when a read
 * thread is left and drains until the thread leaves the Inbox.
 */
class InboxTimerView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
    defStyleAttr: Int = 0,
) : View(context, attrs, defStyleAttr) {
    private val track = Paint(Paint.ANTI_ALIAS_FLAG)
    private val pie = Paint(Paint.ANTI_ALIAS_FLAG)
    private val bounds = RectF()
    private val amber = ContextCompat.getColor(context, R.color.duckweed_attention)
    private val rose = ContextCompat.getColor(context, R.color.duckweed_unread)
    private val dim = ContextCompat.getColor(context, R.color.duckweed_text_dim)
    private var normal = ColorUtils.blendARGB(ContextCompat.getColor(context, R.color.duckweed_accent), dim, 0.45f)

    /** Wall clock deadline in ms, or null while the desktop still has the thread open. */
    private var until: Long? = null
    private var span: Long = 0
    private val tick = Runnable { invalidate(); scheduleTick() }

    fun bind(until: Long?, spanMs: Long, accent: Int?) {
        this.until = until
        span = spanMs
        normal = ColorUtils.blendARGB(accent ?: ContextCompat.getColor(context, R.color.duckweed_accent), dim, 0.45f)
        contentDescription = label()
        invalidate()
        scheduleTick()
    }

    fun remaining(now: Long = System.currentTimeMillis()): Float {
        if (span <= 0) return 0f
        val deadline = until ?: return 1f
        return ((deadline - now).toFloat() / span).coerceIn(0f, 1f)
    }

    private fun label(): String {
        val deadline = until ?: return "Leaves the Inbox ${minutesLeft(span)} after you close it on desktop"
        return "Leaves the Inbox in ${minutesLeft(deadline - System.currentTimeMillis())}"
    }

    override fun onDraw(canvas: Canvas) {
        val left = remaining()
        // Blend to amber from 75% to 15% remaining, then to rose by 5%.
        val toAmber = ((0.75f - left) / 0.6f).coerceIn(0f, 1f)
        val toRose = ((0.15f - left) / 0.1f).coerceIn(0f, 1f)
        val color = ColorUtils.blendARGB(ColorUtils.blendARGB(normal, amber, toAmber), rose, toRose)
        val size = min(width - paddingLeft - paddingRight, height - paddingTop - paddingBottom).toFloat()
        val cx = paddingLeft + (width - paddingLeft - paddingRight) / 2f
        val cy = paddingTop + (height - paddingTop - paddingBottom) / 2f
        bounds.set(cx - size / 2, cy - size / 2, cx + size / 2, cy + size / 2)
        track.color = color
        track.alpha = (255 * (0.24f + toRose * 0.22f)).toInt()
        canvas.drawOval(bounds, track)
        pie.color = color
        if (left > 0f) canvas.drawArc(bounds, -90f, 360f * left, true, pie)
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        scheduleTick()
    }

    override fun onDetachedFromWindow() {
        removeCallbacks(tick)
        super.onDetachedFromWindow()
    }

    override fun onWindowVisibilityChanged(visibility: Int) {
        super.onWindowVisibilityChanged(visibility)
        if (visibility == VISIBLE) scheduleTick() else removeCallbacks(tick)
    }

    private fun scheduleTick() {
        removeCallbacks(tick)
        val deadline = until
        if (!isAttachedToWindow || visibility != VISIBLE || deadline == null || span <= 0) return
        if (deadline <= System.currentTimeMillis()) return
        contentDescription = label()
        // About 200 steps across the window, like the desktop, at most every 15 s.
        postDelayed(tick, min(15_000L, max(1_000L, span / 200)))
    }

    companion object {
        fun minutesLeft(ms: Long): String {
            val minutes = max(1L, (ms + 59_999L) / 60_000L)
            if (minutes < 60) return "$minutes min"
            val hours = minutes / 60
            val rest = minutes % 60
            return if (rest > 0) "$hours h $rest min" else "$hours h"
        }
    }
}
