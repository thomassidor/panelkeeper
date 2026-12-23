package com.thomassidor.panelkeeper.kiosk

import android.animation.ValueAnimator
import android.content.Context
import android.content.res.Resources
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import com.thomassidor.panelkeeper.R
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * The panel's own screen when it has no page to show (docs/design.md §6): night colours, the mark,
 * a title large enough to read across the room, a line or two, and at most one button.
 */
class StatusView(context: Context) : LinearLayout(context) {
    private val mark = ImageView(context)
    private val title = context.panelText(R.color.pk_text, bold = true)
    private val detail = context.panelText(R.color.pk_muted)
    private val note = context.panelText(R.color.pk_muted).apply { typeface = Typeface.MONOSPACE }
    private val button = context.panelText(R.color.pk_night, bold = true).apply {
        background = GradientDrawable().apply { setColor(context.getColor(R.color.pk_glow)) }
        isClickable = true
        isFocusable = true
    }
    private var pulse: ValueAnimator? = null

    init {
        orientation = VERTICAL
        gravity = Gravity.CENTER
        setBackgroundColor(context.getColor(R.color.pk_night))
        isClickable = true // touches stop here instead of reaching the page behind
        for (v in listOf(mark, title, detail, note, button)) addView(v)
        visibility = View.GONE
    }

    /**
     * Shows a message. [lit] is the mark's pane: lit while things are on their way, unlit when
     * something is wrong. [pulsing] pulses it, unless animations are off.
     */
    fun show(
        title: String,
        detail: String,
        note: String? = null,
        lit: Boolean = true,
        pulsing: Boolean = false,
        action: Pair<String, () -> Unit>? = null
    ) {
        val m = resources.shortSide()
        val dp = resources.displayMetrics.density
        val gap = (m * 0.025f).roundToInt()
        mark.setImageResource(if (lit) R.drawable.mark else R.drawable.mark_offline)
        mark.layoutParams = LayoutParams((m * 0.16f).roundToInt(), (m * 0.16f).roundToInt()).apply { bottomMargin = gap }
        this.title.text = title
        this.title.setTextSize(TypedValue.COMPLEX_UNIT_PX, m * 0.075f)
        this.detail.text = detail
        this.detail.visibility = if (detail.isEmpty()) View.GONE else View.VISIBLE
        this.detail.setTextSize(TypedValue.COMPLEX_UNIT_PX, m * 0.034f)
        this.detail.setPadding(gap, gap / 2, gap, 0)
        this.note.text = note
        this.note.visibility = if (note.isNullOrEmpty()) View.GONE else View.VISIBLE
        this.note.setTextSize(TypedValue.COMPLEX_UNIT_PX, m * 0.026f)
        this.note.setPadding(gap, gap / 2, gap, 0)
        button.visibility = if (action == null) View.GONE else View.VISIBLE
        button.text = action?.first
        button.setOnClickListener(action?.let { (_, run) -> View.OnClickListener { run() } })
        button.setTextSize(TypedValue.COMPLEX_UNIT_PX, m * 0.032f)
        button.minHeight = (64 * dp).roundToInt().coerceAtLeast((m * 0.1f).roundToInt())
        button.setPadding((m * 0.06f).roundToInt(), 0, (m * 0.06f).roundToInt(), 0)
        (button.background as GradientDrawable).cornerRadius = m * 0.02f
        button.layoutParams = LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply { topMargin = gap * 2 }
        setPulsing(pulsing)
        visibility = View.VISIBLE
    }

    fun hide() {
        setPulsing(false)
        visibility = View.GONE
    }

    private fun setPulsing(on: Boolean) {
        pulse?.cancel()
        pulse = null
        mark.alpha = 1f
        if (!on || !ValueAnimator.areAnimatorsEnabled()) return
        pulse = ValueAnimator.ofFloat(1f, 0.35f).apply {
            duration = 1200
            repeatMode = ValueAnimator.REVERSE
            repeatCount = ValueAnimator.INFINITE
            addUpdateListener { mark.alpha = it.animatedValue as Float }
            start()
        }
    }

    override fun onDetachedFromWindow() {
        setPulsing(false)
        super.onDetachedFromWindow()
    }
}

/** Centred text for the panel's own screens. */
internal fun Context.panelText(color: Int, bold: Boolean = false) = TextView(this).apply {
    setTextColor(context.getColor(color))
    gravity = Gravity.CENTER
    if (bold) typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
}

/** The screen's shorter side in pixels, which those screens size everything by. */
internal fun Resources.shortSide(): Float = min(displayMetrics.widthPixels, displayMetrics.heightPixels).toFloat()
