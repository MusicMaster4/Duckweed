package dev.slop.duckweed.companion

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.drawable.Drawable
import android.util.AttributeSet
import android.view.View
import android.view.animation.DecelerateInterpolator
import androidx.core.content.ContextCompat
import androidx.core.graphics.PathParser
import kotlin.math.min

/**
 * The folder of the desktop's Projects page, from the same 68 x 56 outlines.
 * Pressing it lifts the paper, as hovering does there.
 */
class ProjectFolderView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
) : View(context, attrs) {
    private val back = PathParser.createPathFromPathData(
        "M3 11a5 5 0 0 1 5-5h15q2 0 4 2l4 4h29a5 5 0 0 1 5 5v29a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5z")
    private val front = PathParser.createPathFromPathData(
        "M3 25a4 4 0 0 1 4-4h21q2 0 3-1l4-3q1-1 3-1h23a4 4 0 0 1 4 4v26a5 5 0 0 1-5 5H8a5 5 0 0 1-5-5z")
    private val lines = PathParser.createPathFromPathData("M14 21h16m-16 4h31")
    private val prompt = PathParser.createPathFromPathData("m12 35 4 4-4 4m7 0h6")
    private val missing = PathParser.createPathFromPathData("M12 39h13")

    private val fill = Paint(Paint.ANTI_ALIAS_FLAG)
    private val pen = Paint(Paint.ANTI_ALIAS_FLAG).apply {
        style = Paint.Style.STROKE
        strokeCap = Paint.Cap.ROUND
        strokeJoin = Paint.Join.ROUND
    }
    private var color = 0
    private var unavailable = false
    private var icon: Drawable? = null
    private var lift = 0f
    private var liftAnimator: ValueAnimator? = null

    init {
        bind(null, null, false)
    }

    fun bind(accent: Int?, iconName: String?, unavailable: Boolean) {
        this.unavailable = unavailable
        val base = accent.takeUnless { unavailable }
            ?: ContextCompat.getColor(context, if (unavailable) R.color.duckweed_text_faint else R.color.duckweed_accent)
        color = MobileTabColorStyle.blendArgb(ContextCompat.getColor(context, R.color.duckweed_background), base, 0.8f)
        icon = iconName.takeUnless { unavailable || it == null || it == "folder" }?.let {
            ContextCompat.getDrawable(context, MobileTabColorStyle.icon(it))?.mutate()?.apply {
                setTint(GLYPH_INK)
                alpha = 173
                setBounds(20, 20, 47, 47)
            }
        }
        alpha = if (unavailable) 0.74f else 1f
        invalidate()
    }

    override fun drawableStateChanged() {
        super.drawableStateChanged()
        val target = if (drawableState.contains(android.R.attr.state_pressed)) 1f else 0f
        if (liftAnimator == null && lift == target) return
        liftAnimator?.cancel()
        liftAnimator = ValueAnimator.ofFloat(lift, target).apply {
            duration = 180L
            interpolator = DecelerateInterpolator()
            addUpdateListener { lift = it.animatedValue as Float; invalidate() }
            start()
        }
    }

    override fun onDetachedFromWindow() {
        liftAnimator?.cancel()
        liftAnimator = null
        lift = 0f
        super.onDetachedFromWindow()
    }

    override fun onDraw(canvas: Canvas) {
        val scale = min(width / WIDTH, height / HEIGHT)
        if (scale <= 0f) return
        canvas.save()
        canvas.translate((width - WIDTH * scale) / 2f, (height - HEIGHT * scale) / 2f)
        canvas.scale(scale, scale)

        fill.color = color
        fill.alpha = 145
        canvas.drawPath(back, fill)

        canvas.save()
        canvas.translate(0f, -8f * lift)
        fill.color = PAPER
        canvas.drawRoundRect(8f, 16f, 60f, 45f, 3f, 3f, fill)
        pen.color = PAPER_INK
        pen.alpha = 166
        pen.strokeWidth = 1.5f
        canvas.drawPath(lines, pen)
        canvas.restore()

        canvas.scale(1f + 0.04f * lift, 1f - 0.11f * lift, WIDTH / 2f, 51f)
        fill.color = color
        canvas.drawPath(front, fill)
        val glyph = icon
        if (glyph != null) {
            glyph.draw(canvas)
        } else {
            pen.color = PROMPT_INK
            pen.alpha = 140
            pen.strokeWidth = 2f
            canvas.drawPath(if (unavailable) missing else prompt, pen)
        }
        canvas.restore()
    }

    private companion object {
        const val WIDTH = 68f
        const val HEIGHT = 56f
        const val PAPER = 0xffe6ebe7.toInt()
        const val PAPER_INK = 0xff53635b.toInt()
        const val PROMPT_INK = 0xff0f120f.toInt()
        const val GLYPH_INK = 0xff101511.toInt()
    }
}
