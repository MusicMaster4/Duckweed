package dev.slop.duckweed.companion

import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Canvas
import android.graphics.LinearGradient
import android.graphics.Matrix
import android.graphics.Shader
import android.os.Build
import android.os.SystemClock
import android.util.AttributeSet
import androidx.appcompat.widget.AppCompatTextView

/** Only the letters move through the highlight. A shared phase survives recycling and sync. */
class ThreadTitleView @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
) : AppCompatTextView(context, attrs) {
    private val band = 104f * resources.displayMetrics.density
    private val offset = Matrix()
    private val shine = LinearGradient(0f, 0f, band, 0f,
        intArrayOf(0xff9da9a2.toInt(), 0xffffffff.toInt(), 0xff9da9a2.toInt()),
        null, Shader.TileMode.CLAMP)

    var running = false
        set(value) {
            if (field == value) return
            field = value
            invalidate()
        }

    override fun onDraw(canvas: Canvas) {
        if (!running || width <= 0 || !isShown ||
            (Build.VERSION.SDK_INT >= 26 && !ValueAnimator.areAnimatorsEnabled())) {
            super.onDraw(canvas)
            return
        }
        val progress = SystemClock.uptimeMillis() % 2000L / 2000f
        offset.setTranslate((width + band) * progress - band, 0f)
        shine.setLocalMatrix(offset)
        paint.shader = shine
        super.onDraw(canvas)
        paint.shader = null
        postInvalidateOnAnimation()
    }
}
