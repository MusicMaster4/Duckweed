package dev.slop.duckweed.companion

import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.view.View
import androidx.core.content.ContextCompat
import kotlin.math.roundToInt

internal object MobileTabColorStyle {
    private const val FILL_RATIO = 0.105f

    fun parse(color: String?): Int? = color?.let {
        runCatching { Color.parseColor(it) }.getOrNull()
    }

    fun icon(name: String?): Int = when (name) {
        "terminal" -> R.drawable.ic_project_terminal
        "code" -> R.drawable.ic_project_code
        "git" -> R.drawable.ic_project_git
        "star" -> R.drawable.ic_project_star
        "heart" -> R.drawable.ic_project_heart
        "bolt" -> R.drawable.ic_project_bolt
        "rocket" -> R.drawable.ic_project_rocket
        else -> R.drawable.ic_project_folder
    }

    fun apply(view: View, accent: Int?, first: Boolean = true, last: Boolean = true) {
        val surface = ContextCompat.getColor(view.context, R.color.duckweed_surface)
        val radius = 12 * view.resources.displayMetrics.density
        val top = if (first) radius else 0f
        val bottom = if (last) radius else 0f
        view.background = GradientDrawable().apply {
            cornerRadii = floatArrayOf(top, top, top, top, bottom, bottom, bottom, bottom)
            setColor(fillColor(surface, accent))
        }
    }

    internal fun fillColor(surface: Int, accent: Int?): Int =
        accent?.let { blendArgb(surface, it, FILL_RATIO) } ?: surface

    internal fun blendArgb(background: Int, foreground: Int, foregroundRatio: Float): Int {
        val ratio = foregroundRatio.coerceIn(0f, 1f)
        val inverse = 1f - ratio
        fun channel(shift: Int): Int = (
            ((background ushr shift) and 0xff) * inverse +
                ((foreground ushr shift) and 0xff) * ratio
        ).roundToInt()

        return (channel(24) shl 24) or
            (channel(16) shl 16) or
            (channel(8) shl 8) or
            channel(0)
    }
}
