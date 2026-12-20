package dev.slop.duckweed.companion

import android.content.Context
import android.util.AttributeSet
import android.view.MotionEvent
import android.view.VelocityTracker
import android.view.ViewConfiguration
import android.widget.FrameLayout
import androidx.recyclerview.widget.RecyclerView
import kotlin.math.abs

/**
 * Hosts the thread list and turns a horizontal drag into a filter change.
 * Vertical scrolling, taps and long presses keep working: the layout only
 * claims a gesture once it is clearly sideways.
 */
class SwipeFilterLayout @JvmOverloads constructor(
    context: Context,
    attrs: AttributeSet? = null,
    defStyleAttr: Int = 0,
) : FrameLayout(context, attrs, defStyleAttr) {
    /** Called with +1 for the next filter (swipe left) or -1 for the previous one. Returns false at an edge. */
    var onSwipe: ((direction: Int) -> Boolean)? = null
    /** Reports whether a step in that direction exists, so the edges can resist the drag. */
    var canSwipe: ((direction: Int) -> Boolean)? = null

    private val touchSlop = ViewConfiguration.get(context).scaledTouchSlop
    private val minFling = ViewConfiguration.get(context).scaledMinimumFlingVelocity * 4
    private var downX = 0f
    private var downY = 0f
    private var dragging = false
    /** True while a sideways drag owns the gesture, so pull to refresh can stand aside. */
    val isDragging: Boolean get() = dragging
    private var velocity: VelocityTracker? = null

    override fun onInterceptTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> start(event)
            MotionEvent.ACTION_MOVE -> {
                velocity?.addMovement(event)
                if (!dragging && sideways(event)) claim()
            }
            MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> if (!dragging) reset()
        }
        return dragging
    }

    override fun onTouchEvent(event: MotionEvent): Boolean {
        when (event.actionMasked) {
            // Blank areas, such as the empty state, still need the rest of the gesture.
            MotionEvent.ACTION_DOWN -> { start(event); return true }
            MotionEvent.ACTION_MOVE -> {
                velocity?.addMovement(event)
                if (!dragging && sideways(event)) claim()
                if (dragging) {
                    val dx = event.rawX - downX
                    val direction = if (dx < 0) 1 else -1
                    // Follow the finger loosely; resist harder where no filter is left.
                    translationX = dx * if (canSwipe?.invoke(direction) != false) 0.35f else 0.1f
                }
            }
            MotionEvent.ACTION_UP -> {
                if (dragging) finish(event)
                reset()
            }
            MotionEvent.ACTION_CANCEL -> {
                if (dragging) settle()
                reset()
            }
        }
        return true
    }

    private fun start(event: MotionEvent) {
        downX = event.rawX
        downY = event.rawY
        dragging = false
        velocity?.recycle()
        velocity = VelocityTracker.obtain().also { it.addMovement(event) }
    }

    private fun sideways(event: MotionEvent): Boolean {
        val dx = abs(event.rawX - downX)
        val dy = abs(event.rawY - downY)
        val list = getChildAt(0) as? RecyclerView
        if (list?.scrollState == RecyclerView.SCROLL_STATE_DRAGGING) return false
        return dx > touchSlop * 2 && dx > dy * 1.6f
    }

    private fun claim() {
        dragging = true
        parent?.requestDisallowInterceptTouchEvent(true)
    }

    private fun finish(event: MotionEvent) {
        val dx = event.rawX - downX
        val tracker = velocity
        tracker?.addMovement(event)
        tracker?.computeCurrentVelocity(1000)
        val vx = tracker?.xVelocity ?: 0f
        val far = abs(dx) > width * 0.22f
        val flung = abs(vx) > minFling && (vx < 0) == (dx < 0)
        val direction = if (dx < 0) 1 else -1
        if ((far || flung) && onSwipe?.invoke(direction) == true) {
            // The new filter slides in from the side the finger came from.
            animate().cancel()
            translationX = width * 0.18f * direction
            alpha = 0.4f
            animate().translationX(0f).alpha(1f).setDuration(170L).start()
        } else {
            settle()
        }
    }

    private fun settle() {
        animate().translationX(0f).alpha(1f).setDuration(140L).start()
    }

    private fun reset() {
        dragging = false
        velocity?.recycle()
        velocity = null
    }
}
