package dev.slop.duckweed.companion

import android.content.Context
import android.graphics.drawable.Drawable
import android.graphics.drawable.GradientDrawable
import android.widget.TextView
import androidx.annotation.ColorRes
import androidx.annotation.DrawableRes
import androidx.core.content.ContextCompat

/** The provider marks of the desktop, chosen from the agent name a snapshot carries. */
internal object Glyphs {
    private val agents = listOf(
        // Claudex runs on Codex but keeps its own colour, so it is matched first.
        "claudex" to R.drawable.ic_agent_claudex,
        "claude" to R.drawable.ic_agent_claude,
        "codex" to R.drawable.ic_agent_codex,
        "grok" to R.drawable.ic_agent_grok,
        "cursor" to R.drawable.ic_agent_cursor,
        "opencode" to R.drawable.ic_agent_opencode,
        "antigravity" to R.drawable.ic_agent_antigravity,
        "agy" to R.drawable.ic_agent_antigravity,
    )

    /** Null for a plain shell or an agent this version does not know. */
    @DrawableRes
    fun agent(vararg names: String?): Int? = names.filterNotNull().firstNotNullOfOrNull { name ->
        val normalized = name.trim().lowercase()
        agents.firstOrNull { (key, _) -> normalized.startsWith(key) }?.second
    }

    fun agent(terminal: RemoteTerminal): Int? = agent(terminal.agent, terminal.experienceAgent)
}

/** A sized icon for text. Provider marks pass no color and keep their own. */
internal fun Context.glyph(@DrawableRes id: Int, sizeDp: Int, @ColorRes color: Int? = null): Drawable {
    val size = (sizeDp * resources.displayMetrics.density).toInt()
    return checkNotNull(ContextCompat.getDrawable(this, id)).mutate().apply {
        color?.let { setTint(ContextCompat.getColor(this@glyph, it)) }
        setBounds(0, 0, size, size)
    }
}

/** The small dot the desktop puts before "Running". */
internal fun Context.stateDot(@ColorRes color: Int): Drawable = GradientDrawable().apply {
    val size = (5 * resources.displayMetrics.density).toInt()
    shape = GradientDrawable.OVAL
    setColor(ContextCompat.getColor(this@stateDot, color))
    setBounds(0, 0, size, size)
}

internal fun TextView.setGlyphs(start: Drawable? = null, end: Drawable? = null) =
    setCompoundDrawablesRelative(start, null, end, null)
