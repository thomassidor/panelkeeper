package com.thomassidor.panelkeeper.kiosk

import android.content.Context
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.GridLayout
import android.widget.LinearLayout
import android.widget.TextView
import com.thomassidor.panelkeeper.R
import kotlin.math.min
import kotlin.math.roundToInt

/** How long the pad waits for the next key before it closes: it covers the page. */
private const val PIN_IDLE_MS = 60_000L

/** How long the right PIN leaves the kiosk for. */
internal const val PIN_MAINTENANCE_MINUTES = 5

/**
 * The maintenance PIN, full screen (docs/design.md §6): big keys instead of a small dialog with
 * the system keyboard. [onSubmit] gets the digits; [onCancel] closes it, also when nobody
 * presses a key for a minute.
 */
class PinPad(context: Context, private val onSubmit: (String) -> Unit, private val onCancel: () -> Unit) :
    LinearLayout(context) {
    private val digits = StringBuilder()
    private val m = min(resources.displayMetrics.widthPixels, resources.displayMetrics.heightPixels).toFloat()
    private val title = label("Maintenance", R.color.pk_text, m * 0.06f, bold = true)
    private val message = label(DEFAULT_MESSAGE, R.color.pk_muted, m * 0.03f)
    private val dots = label("", R.color.pk_glow, m * 0.05f)
    private val keys = GridLayout(context).apply { columnCount = 3 }
    private var busy = false

    /** While a PIN is being checked, [wrong] or the right PIN is what comes next. */
    private val giveUp = Runnable { if (!busy) onCancel() }

    init {
        orientation = VERTICAL
        gravity = Gravity.CENTER
        setBackgroundColor(context.getColor(R.color.pk_night))
        isClickable = true
        val gap = (m * 0.02f).roundToInt()
        message.setPadding(gap, gap / 2, gap, gap)
        addView(title)
        addView(message)
        addView(dots)
        val size = (m * 0.13f).roundToInt()
        for (key in listOf("1", "2", "3", "4", "5", "6", "7", "8", "9", "⌫", "0", "OK")) {
            val round = key.all(Char::isDigit)
            keys.addView(
                label(key, if (key == "OK") R.color.pk_night else R.color.pk_text, m * (if (round) 0.045f else 0.032f)).apply {
                    background = GradientDrawable().apply {
                        shape = if (round) GradientDrawable.OVAL else GradientDrawable.RECTANGLE
                        cornerRadius = size / 2f
                        setColor(context.getColor(if (key == "OK") R.color.pk_glow else R.color.pk_key))
                    }
                    isClickable = true
                    setOnClickListener { press(key) }
                },
                GridLayout.LayoutParams().apply {
                    width = size
                    height = size
                    setMargins(gap / 2, gap / 2, gap / 2, gap / 2)
                }
            )
        }
        addView(keys, LayoutParams(LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT).apply { topMargin = gap })
        addView(
            label("Cancel", R.color.pk_muted, m * 0.032f).apply {
                minHeight = (64 * resources.displayMetrics.density).roundToInt()
                setPadding(gap * 2, 0, gap * 2, 0)
                isClickable = true
                setOnClickListener { if (!busy) onCancel() }
            }
        )
        showDots()
    }

    private fun label(text: String, color: Int, px: Float, bold: Boolean = false) = TextView(context).apply {
        this.text = text
        setTextColor(context.getColor(color))
        setTextSize(TypedValue.COMPLEX_UNIT_PX, px)
        gravity = Gravity.CENTER
        if (bold) typeface = Typeface.create(Typeface.DEFAULT, Typeface.BOLD)
    }

    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        waitForKey()
    }

    override fun onDetachedFromWindow() {
        removeCallbacks(giveUp)
        super.onDetachedFromWindow()
    }

    private fun waitForKey() {
        removeCallbacks(giveUp)
        postDelayed(giveUp, PIN_IDLE_MS)
    }

    private fun press(key: String) {
        if (busy) return
        waitForKey()
        when (key) {
            "⌫" -> if (digits.isNotEmpty()) digits.setLength(digits.length - 1)
            "OK" -> if (digits.isNotEmpty()) {
                busy = true
                message.text = "Checking…"
                onSubmit(digits.toString())
                return
            }
            else -> if (digits.length < MAX_DIGITS) digits.append(key)
        }
        showDots()
    }

    /** The PIN was wrong: clears it and says so. */
    fun wrong(text: String) {
        busy = false
        waitForKey()
        digits.setLength(0)
        message.text = text
        showDots()
    }

    private fun showDots() {
        dots.text = if (digits.isEmpty()) "○" else "●".repeat(digits.length)
        dots.alpha = if (digits.isEmpty()) 0.4f else 1f
        if (!busy && digits.isNotEmpty()) message.text = DEFAULT_MESSAGE
        dots.visibility = View.VISIBLE
    }

    private companion object {
        const val DEFAULT_MESSAGE = "Enter the PIN to leave the kiosk for $PIN_MAINTENANCE_MINUTES minutes."
        const val MAX_DIGITS = 12
    }
}
