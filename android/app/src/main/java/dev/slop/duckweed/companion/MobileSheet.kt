package dev.slop.duckweed.companion

import android.annotation.SuppressLint
import android.content.res.ColorStateList
import android.graphics.Color
import android.graphics.Typeface
import android.os.Build
import android.text.TextUtils
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.MotionEvent
import android.view.VelocityTracker
import android.view.View
import android.view.ViewConfiguration
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.ViewGroup.LayoutParams.WRAP_CONTENT
import android.view.WindowManager
import android.view.animation.DecelerateInterpolator
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputMethodManager
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.activity.ComponentDialog
import androidx.activity.addCallback
import androidx.annotation.ColorInt
import androidx.annotation.DrawableRes
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.updatePadding
import androidx.core.widget.doAfterTextChanged
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import kotlin.math.abs
import kotlin.math.max

/**
 * The phone's only popup, for menus, choices, confirmations and short input.
 *
 * It keeps the surface of a desktop menu and docks it near the thumb. Back, a
 * tap outside or a drag down closes it, so a menu needs no Cancel row.
 */
class MobileSheet(private val activity: AppCompatActivity, private val name: String) {
    class Item(
        val label: CharSequence,
        @DrawableRes val icon: Int? = null,
        /** Second line, for example the full model name. */
        val detail: CharSequence? = null,
        /** Quiet text at the end of the row, for example an age. */
        val meta: CharSequence? = null,
        val current: Boolean = false,
        val danger: Boolean = false,
        val mono: Boolean = false,
        /** Overrides the quiet icon color. */
        @ColorInt val tint: Int? = null,
        /** Provider marks keep their own colors. */
        val ownColors: Boolean = false,
        val run: () -> Unit,
    )

    enum class Kind(@DrawableRes val background: Int, val color: Int) {
        PRIMARY(R.drawable.button_primary, R.color.duckweed_accent_strong),
        SECONDARY(R.drawable.button_secondary, R.color.duckweed_text),
        DANGER(R.drawable.button_danger, R.color.duckweed_danger_ink),
    }

    private val dialog = ComponentDialog(activity, R.style.Theme_DuckweedCompanion_Sheet)
    private val content = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
    private val scroll = MaxHeightScrollView(activity).apply {
        isVerticalScrollBarEnabled = false
        maxHeightPx = (resources.displayMetrics.heightPixels * 0.66f).toInt()
        addView(content, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
    }
    private val card = Card().apply {
        orientation = LinearLayout.VERTICAL
        setBackgroundResource(R.drawable.sheet_surface)
        clipToOutline = true
        setPadding(dp(5), dp(5), dp(5), dp(5))
        addView(scroll, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, 1f))
    }
    private val scrim = View(activity).apply {
        setBackgroundColor(color(R.color.duckweed_scrim))
        importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        setOnClickListener { close() }
    }
    private val dock = FrameLayout(activity).apply {
        addView(card, FrameLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT, Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL))
    }
    private var actions: LinearLayout? = null
    private var currentRow: View? = null
    private var focus: EditText? = null
    private var closing = false
    private var onClosed: (() -> Unit)? = null
    private val hostObserver = object : DefaultLifecycleObserver {
        override fun onDestroy(owner: LifecycleOwner) = dismissNow()
    }

    val isShowing: Boolean get() = dialog.isShowing && !closing

    /** A quiet caption that says what a list belongs to. */
    fun caption(text: CharSequence) = apply {
        content.addView(text(text, 12.5f, R.color.duckweed_text_faint).apply {
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            setPadding(dp(11), dp(9), dp(11), dp(7))
        })
    }

    fun heading(text: CharSequence) = apply {
        content.addView(text(text, 16f, R.color.duckweed_text).apply {
            typeface = MEDIUM
            setPadding(dp(11), dp(12), dp(11), dp(2))
            ViewCompat.setAccessibilityHeading(this, true)
        })
    }

    fun message(text: CharSequence, selectable: Boolean = false) = apply {
        content.addView(text(text, 14f, R.color.duckweed_text_dim).apply {
            setLineSpacing(dp(3).toFloat(), 1f)
            setTextIsSelectable(selectable)
            setPadding(dp(11), dp(6), dp(11), dp(12))
        })
    }

    /** One moving desktop scene, for a wait or an empty result. */
    fun art() = apply {
        content.addView(AgentAsciiView(activity).apply {
            importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
        }, LinearLayout.LayoutParams(MATCH_PARENT, dp(132)).apply { topMargin = dp(8) })
    }

    fun centered(text: CharSequence) = apply {
        content.addView(text(text, 14f, R.color.duckweed_text_dim).apply {
            gravity = Gravity.CENTER
            setPadding(dp(16), dp(8), dp(16), dp(18))
        })
    }

    /** A null item draws a line between groups. */
    fun items(items: List<Item?>) = apply {
        items.forEach { item ->
            if (item == null) {
                content.addView(View(activity).apply { setBackgroundColor(color(R.color.duckweed_border)) },
                    LinearLayout.LayoutParams(MATCH_PARENT, dp(1).coerceAtLeast(1)).apply {
                        setMargins(dp(6), dp(4), dp(6), dp(4))
                    })
            } else content.addView(row(item))
        }
    }

    private fun row(item: Item): View = LinearLayout(activity).apply {
        gravity = Gravity.CENTER_VERTICAL
        orientation = LinearLayout.HORIZONTAL
        minimumHeight = dp(46)
        isSelected = item.current
        if (item.current) currentRow = this
        setBackgroundResource(R.drawable.sheet_row)
        setPadding(dp(11), dp(6), dp(11), dp(6))
        isFocusable = true
        item.icon?.let { icon ->
            addView(ImageView(activity).apply {
                setImageResource(icon)
                importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO
                if (!item.ownColors) imageTintList = ColorStateList.valueOf(item.tint
                    ?: color(if (item.danger) R.color.duckweed_error else R.color.duckweed_text_dim))
            }, LinearLayout.LayoutParams(dp(18), dp(18)).apply { marginEnd = dp(13) })
        }
        val copy = LinearLayout(activity).apply { orientation = LinearLayout.VERTICAL }
        copy.addView(text(item.label, if (item.mono) 14f else 15f,
            if (item.danger) R.color.duckweed_error else R.color.duckweed_text).apply {
            if (item.mono) typeface = Typeface.MONOSPACE
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
        })
        if (!item.detail.isNullOrBlank()) copy.addView(text(item.detail, 12.5f, R.color.duckweed_text_faint).apply {
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            setPadding(0, dp(1), 0, 0)
        })
        addView(copy, LinearLayout.LayoutParams(0, WRAP_CONTENT, 1f))
        if (!item.meta.isNullOrBlank()) addView(text(item.meta, 12.5f, R.color.duckweed_text_faint).apply { maxLines = 1 },
            LinearLayout.LayoutParams(WRAP_CONTENT, WRAP_CONTENT).apply { marginStart = dp(12) })
        if (item.current) addView(ImageView(activity).apply {
            setImageResource(R.drawable.ic_check)
            contentDescription = "Selected"
            imageTintList = ColorStateList.valueOf(color(R.color.duckweed_accent))
        }, LinearLayout.LayoutParams(dp(17), dp(17)).apply { marginStart = dp(12) })
        setOnClickListener {
            performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK)
            close()
            item.run()
        }
    }

    /** Buttons share one line, the safe choice first. */
    fun button(label: CharSequence, kind: Kind = Kind.PRIMARY, run: () -> Unit = {}) = apply {
        val bar = actions ?: LinearLayout(activity).also {
            it.orientation = LinearLayout.HORIZONTAL
            it.setPadding(dp(6), dp(4), dp(6), dp(6))
            card.addView(it, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT))
            actions = it
        }
        bar.addView(styledButton(activity, label, kind).apply {
            setOnClickListener {
                performHapticFeedback(HapticFeedbackConstants.CONTEXT_CLICK)
                close()
                run()
            }
        }, LinearLayout.LayoutParams(0, dp(44), 1f).apply { if (bar.childCount > 0) marginStart = dp(8) })
    }

    /** One line of monospace input that submits from the keyboard or its arrow. */
    fun input(hint: CharSequence, submit: (String) -> Unit) = apply {
        val row = LinearLayout(activity).apply {
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundResource(R.drawable.composer_background)
        }
        val field = EditText(activity).apply {
            this.hint = hint
            background = null
            setSingleLine(true)
            typeface = Typeface.MONOSPACE
            textSize = 14f
            imeOptions = EditorInfo.IME_ACTION_GO
            inputType = EditorInfo.TYPE_CLASS_TEXT or EditorInfo.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            setTextColor(color(R.color.duckweed_text))
            setHintTextColor(color(R.color.duckweed_text_faint))
            setPadding(dp(13), 0, dp(4), 0)
        }
        fun send() {
            val value = field.text.toString()
            if (value.isBlank()) return
            close()
            submit(value)
        }
        field.setOnEditorActionListener { _, _, _ -> send(); true }
        // The field needs a focused window before the keyboard can open.
        field.viewTreeObserver.addOnWindowFocusChangeListener { focused ->
            if (focused && !closing) activity.getSystemService(InputMethodManager::class.java)
                .showSoftInput(field, InputMethodManager.SHOW_IMPLICIT)
        }
        row.addView(field, LinearLayout.LayoutParams(0, dp(46), 1f))
        row.addView(ImageButton(activity).apply {
            setImageResource(R.drawable.ic_send)
            setBackgroundResource(R.drawable.send_button)
            imageTintList = ContextCompat.getColorStateList(activity, R.color.send_icon_color)
            scaleType = ImageView.ScaleType.FIT_CENTER
            contentDescription = "Run"
            setPadding(dp(12), dp(12), dp(12), dp(12))
            isEnabled = false
            field.doAfterTextChanged { isEnabled = !it.isNullOrBlank() }
            setOnClickListener { send() }
        }, LinearLayout.LayoutParams(dp(44), dp(44)))
        content.addView(row, LinearLayout.LayoutParams(MATCH_PARENT, WRAP_CONTENT).apply {
            setMargins(dp(6), dp(6), dp(6), dp(6))
        })
        focus = field
    }

    fun onClosed(run: () -> Unit) = apply { onClosed = run }

    fun show() = apply {
        if (activity.isFinishing || activity.isDestroyed) return@apply
        val root = FrameLayout(activity)
        root.addView(scrim, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        root.addView(dock, FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT))
        // The dock only positions the card. Taps beside it belong to the scrim.
        ViewCompat.setOnApplyWindowInsetsListener(root) { _, insets ->
            val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
            val ime = insets.getInsets(WindowInsetsCompat.Type.ime())
            dock.updatePadding(bars.left + dp(8), bars.top + dp(24), bars.right + dp(8), max(bars.bottom, ime.bottom) + dp(8))
            insets
        }
        ViewCompat.setAccessibilityPaneTitle(card, name)
        dialog.setContentView(root)
        dialog.window?.apply {
            setTitle(name)
            setLayout(MATCH_PARENT, MATCH_PARENT)
            WindowCompat.setDecorFitsSystemWindows(this, false)
            if (Build.VERSION.SDK_INT >= 29) isNavigationBarContrastEnforced = false
            @Suppress("DEPRECATION")
            navigationBarColor = Color.TRANSPARENT
            @Suppress("DEPRECATION")
            setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE or
                if (focus != null) WindowManager.LayoutParams.SOFT_INPUT_STATE_ALWAYS_VISIBLE
                else WindowManager.LayoutParams.SOFT_INPUT_STATE_UNCHANGED)
        }
        dialog.onBackPressedDispatcher.addCallback(dialog) { close() }
        dialog.setOnDismissListener {
            activity.lifecycle.removeObserver(hostObserver)
            onClosed?.invoke()
        }
        activity.lifecycle.addObserver(hostObserver)
        dialog.show()
        focus?.requestFocus()
        currentRow?.let { row -> scroll.post { scroll.scrollTo(0, max(0, row.top - scroll.height / 2)) } }
        scrim.alpha = 0f
        scrim.animate().alpha(1f).setDuration(160L).start()
        card.alpha = 0f
        card.translationY = dp(28).toFloat()
        card.animate().alpha(1f).translationY(0f).setDuration(190L).setInterpolator(DecelerateInterpolator(1.6f)).start()
    }

    fun close() {
        if (closing) return
        closing = true
        if (!dialog.isShowing) return
        scrim.animate().alpha(0f).setDuration(130L).start()
        card.animate().alpha(0f).translationY(card.translationY + dp(24)).setDuration(130L)
            .withEndAction(::dismissNow).start()
    }

    /** Skip the motion, for a host that is going away or locking. */
    fun dismissNow() {
        closing = true
        if (dialog.isShowing) dialog.dismiss()
    }

    private fun text(value: CharSequence, size: Float, color: Int) = TextView(activity).apply {
        text = value
        textSize = size
        setTextColor(color(color))
    }

    private fun color(id: Int) = ContextCompat.getColor(activity, id)

    private fun dp(value: Int): Int = (value * activity.resources.displayMetrics.density).toInt()

    /** The surface itself. It takes over a downward drag once its list is at the top. */
    private inner class Card : LinearLayout(activity) {
        private val slop = ViewConfiguration.get(activity).scaledTouchSlop
        private val fling = ViewConfiguration.get(activity).scaledMinimumFlingVelocity * 6
        private var downX = 0f
        private var downY = 0f
        private var dragging = false
        private var velocity: VelocityTracker? = null

        override fun onMeasure(widthMeasureSpec: Int, heightMeasureSpec: Int) {
            val width = minOf(MeasureSpec.getSize(widthMeasureSpec), dp(460))
            super.onMeasure(MeasureSpec.makeMeasureSpec(width, MeasureSpec.EXACTLY), heightMeasureSpec)
        }

        override fun onInterceptTouchEvent(event: MotionEvent): Boolean {
            track(event)
            return dragging
        }

        @SuppressLint("ClickableViewAccessibility")
        override fun onTouchEvent(event: MotionEvent): Boolean {
            track(event)
            when (event.actionMasked) {
                MotionEvent.ACTION_MOVE -> if (dragging) {
                    translationY = max(0f, event.rawY - downY - slop)
                    scrim.alpha = 1f - (translationY / max(1, height)).coerceIn(0f, 1f) * 0.7f
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> if (dragging) {
                    dragging = false
                    velocity?.computeCurrentVelocity(1000)
                    val fast = (velocity?.yVelocity ?: 0f) > fling
                    if (event.actionMasked == MotionEvent.ACTION_UP && (fast || translationY > height * 0.3f)) close()
                    else {
                        animate().translationY(0f).setDuration(150L).start()
                        scrim.animate().alpha(1f).setDuration(150L).start()
                    }
                }
            }
            return true
        }

        private fun track(event: MotionEvent) {
            when (event.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = event.rawX
                    downY = event.rawY
                    dragging = false
                    velocity?.recycle()
                    velocity = VelocityTracker.obtain()
                }
                MotionEvent.ACTION_MOVE -> if (!dragging) {
                    val dy = event.rawY - downY
                    dragging = dy > slop && dy > abs(event.rawX - downX) && !scroll.canScrollVertically(-1)
                }
            }
            velocity?.addMovement(event)
        }

        override fun onDetachedFromWindow() {
            velocity?.recycle()
            velocity = null
            super.onDetachedFromWindow()
        }
    }

    companion object {
        private val MEDIUM: Typeface = Typeface.create("sans-serif-medium", Typeface.NORMAL)

        /** The button every sheet and card uses. */
        fun styledButton(activity: AppCompatActivity, label: CharSequence, kind: Kind) = Button(activity).apply {
            text = label
            isAllCaps = false
            textSize = 14f
            typeface = MEDIUM
            stateListAnimator = null
            minWidth = 0
            minimumWidth = 0
            minHeight = 0
            minimumHeight = 0
            setBackgroundResource(kind.background)
            setTextColor(ContextCompat.getColor(activity, kind.color))
        }
    }
}
