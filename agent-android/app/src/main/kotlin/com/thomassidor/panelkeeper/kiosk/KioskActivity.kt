package com.thomassidor.panelkeeper.kiosk

import android.app.Activity
import android.app.ActivityManager
import android.app.KeyguardManager
import android.content.pm.ActivityInfo
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import android.util.Log
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.WindowInsets
import android.view.WindowInsetsController
import android.view.WindowManager
import android.widget.FrameLayout
import com.thomassidor.panelkeeper.agent.AgentService
import com.thomassidor.panelkeeper.agent.Panel
import com.thomassidor.panelkeeper.core.DeviceConfig
import com.thomassidor.panelkeeper.core.Orientation
import com.thomassidor.panelkeeper.core.PinLockout
import com.thomassidor.panelkeeper.core.orientationFor
import kotlin.concurrent.thread

/** The home screen: one full-screen page, locked in place. */
class KioskActivity : Activity() {
    private lateinit var root: FrameLayout
    private lateinit var status: StatusView
    private var pinPad: PinPad? = null
    private lateinit var blackout: View
    private lateinit var web: WebViewController
    private val cornerTaps = ArrayDeque<Long>()
    private var swallowing = false
    private var remoteDownAt = 0L

    /** Config `android.statusBar`: the page starts below the status bar instead of covering it. */
    private var statusBar = false

    var isShowing = false
        private set

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        if (Build.VERSION.SDK_INT >= 30) window.setDecorFitsSystemWindows(false)
        root = FrameLayout(this).apply {
            setBackgroundColor(Color.BLACK)
            setOnApplyWindowInsetsListener { view, insets ->
                // Also while a black screen hides it, so the page isn't laid out again each time.
                if (Build.VERSION.SDK_INT >= 30) {
                    val top = if (statusBar) insets.getInsetsIgnoringVisibility(WindowInsets.Type.statusBars()).top else 0
                    view.setPadding(0, top, 0, 0)
                    insets.inset(0, top, 0, 0)
                } else {
                    @Suppress("DEPRECATION")
                    view.setPadding(0, if (statusBar) insets.stableInsetTop else 0, 0, 0)
                    @Suppress("DEPRECATION")
                    insets.consumeSystemWindowInsets()
                }
            }
        }
        status = StatusView(this)
        blackout = View(this).apply {
            setBackgroundColor(Color.BLACK)
            visibility = View.GONE
        }
        web = WebViewController(this, root)
        root.addView(status)
        root.addView(blackout)
        setContentView(root)
        Panel.kiosk.attach(this)
    }

    override fun onResume() {
        super.onResume()
        isShowing = true
        AgentService.start(this)
        updateSystemBars()
        lock()
    }

    override fun onPause() {
        isShowing = false
        super.onPause()
    }

    override fun onDestroy() {
        Panel.kiosk.detach(this)
        web.destroy()
        super.onDestroy()
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) updateSystemBars()
    }

    /** Hides the system bars, but for the status bar if the config shows it and the screen isn't black. */
    private fun updateSystemBars() {
        if (Build.VERSION.SDK_INT < 30) {
            var flags = View.SYSTEM_UI_FLAG_LAYOUT_STABLE or View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN or
                View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION or View.SYSTEM_UI_FLAG_HIDE_NAVIGATION or
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
            if (!statusBar || Panel.kiosk.black) flags = flags or View.SYSTEM_UI_FLAG_FULLSCREEN
            @Suppress("DEPRECATION")
            window.decorView.systemUiVisibility = flags
            return
        }
        window.insetsController?.apply {
            systemBarsBehavior = WindowInsetsController.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            if (statusBar && !Panel.kiosk.black) {
                hide(WindowInsets.Type.systemBars() and WindowInsets.Type.statusBars().inv())
                show(WindowInsets.Type.statusBars())
            } else {
                hide(WindowInsets.Type.systemBars())
            }
        }
    }

    fun lock() {
        if (!isShowing || Panel.kiosk.inMaintenance || !Panel.policies.mayLockTask) return
        val state = getSystemService(ActivityManager::class.java).lockTaskModeState
        if (state != ActivityManager.LOCK_TASK_MODE_NONE) return
        runCatching { startLockTask() }.onFailure { Log.e(Panel.TAG, "can't lock the kiosk", it) }
    }

    fun unlock() {
        runCatching { stopLockTask() }.onFailure { Log.e(Panel.TAG, "can't unlock the kiosk", it) }
    }

    /**
     * Runs [action] without a lock screen in the way. Switching the panel off leaves one behind,
     * which only shows up, over everything but the kiosk, once the kiosk is unlocked.
     */
    fun withoutLockScreen(action: () -> Unit) {
        window.decorView.postDelayed({
            val keyguard = getSystemService(KeyguardManager::class.java)
            if (!keyguard.isKeyguardLocked) return@postDelayed action()
            val callback = object : KeyguardManager.KeyguardDismissCallback() {
                override fun onDismissSucceeded() = action()

                override fun onDismissError() = action()
            }
            keyguard.requestDismissKeyguard(this, callback)
        }, 500)
    }

    fun configure(config: DeviceConfig) {
        web.configure(config)
        rotate(config.rotation)
        if (statusBar == config.statusBar) return
        statusBar = config.statusBar
        root.requestApplyInsets()
        updateSystemBars()
    }

    /** Locks the screen to `android.rotation`, or leaves it to auto-rotate (null). */
    private fun rotate(rotation: Int?) {
        val wanted = if (rotation == null) {
            ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        } else {
            // A display mode's size is in the panel's natural orientation.
            @Suppress("DEPRECATION")
            val mode = (if (Build.VERSION.SDK_INT >= 30) display else windowManager.defaultDisplay).mode
            when (orientationFor(rotation, naturalLandscape = mode.physicalWidth > mode.physicalHeight)) {
                Orientation.LANDSCAPE -> ActivityInfo.SCREEN_ORIENTATION_LANDSCAPE
                Orientation.PORTRAIT -> ActivityInfo.SCREEN_ORIENTATION_PORTRAIT
                Orientation.REVERSE_LANDSCAPE -> ActivityInfo.SCREEN_ORIENTATION_REVERSE_LANDSCAPE
                Orientation.REVERSE_PORTRAIT -> ActivityInfo.SCREEN_ORIENTATION_REVERSE_PORTRAIT
            }
        }
        if (requestedOrientation != wanted) requestedOrientation = wanted
    }

    fun load(url: String) = web.load(url)

    fun reload(hard: Boolean) = web.reload(hard)

    fun clearCache() = web.clearCache()

    fun setBlack(black: Boolean) {
        blackout.visibility = if (black) View.VISIBLE else View.GONE
        updateSystemBars()
    }

    /** A problem to show instead of the page, or null: the page, or "connecting" until there is one. */
    fun showStatus(message: Pair<String, String>?) {
        when {
            message != null -> status.show(message.first, message.second, lit = false)
            Panel.kiosk.url == null -> status.show("Panelkeeper", "Connecting to the controller…", pulsing = true)
            else -> status.hide()
        }
    }

    /**
     * A remote touch (protocol Decision 17). [x] and [y] are fractions of the window, which is the
     * screen picture (ScreenCapture), and it goes through [dispatchTouchEvent] like a real one: it
     * wakes a black screen without pressing anything, and counts as a touch.
     */
    fun remoteTouch(action: String, x: Double, y: Double) {
        val now = SystemClock.uptimeMillis()
        if (action == "down") remoteDownAt = now
        val masked = when (action) {
            "down" -> MotionEvent.ACTION_DOWN
            "move" -> MotionEvent.ACTION_MOVE
            else -> MotionEvent.ACTION_UP
        }
        val view = window.decorView
        val properties = MotionEvent.PointerProperties().apply {
            id = 0
            toolType = MotionEvent.TOOL_TYPE_FINGER
        }
        val coords = MotionEvent.PointerCoords().apply {
            this.x = (x * view.width).toFloat()
            this.y = (y * view.height).toFloat()
            pressure = 1f
            size = 1f
        }
        val event = MotionEvent.obtain(
            remoteDownAt, now, masked, 1, arrayOf(properties), arrayOf(coords),
            0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0
        )
        try {
            dispatchTouchEvent(event)
        } finally {
            event.recycle()
        }
    }

    /** A remote key press: down, then up. */
    fun remoteKey(keyCode: Int) {
        val now = SystemClock.uptimeMillis()
        dispatchKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_DOWN, keyCode, 0))
        dispatchKeyEvent(KeyEvent(now, now, KeyEvent.ACTION_UP, keyCode, 0))
    }

    fun remoteText(text: String) = web.insertText(text)

    /** Back and Escape leave a page's full screen, as in a browser. Back never does anything else. */
    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val leaves = event.keyCode == KeyEvent.KEYCODE_BACK ||
            (event.keyCode == KeyEvent.KEYCODE_ESCAPE && web.isFullScreen)
        if (!leaves) return super.dispatchKeyEvent(event)
        if (event.action == KeyEvent.ACTION_UP) web.leaveFullScreen()
        return true
    }

    override fun dispatchTouchEvent(event: MotionEvent): Boolean {
        if (event.actionMasked == MotionEvent.ACTION_DOWN) {
            // The touch that wakes the screen mustn't press whatever is under it.
            swallowing = Panel.kiosk.black
            Panel.agent?.touch()
            if (isSeventhCornerTap(event)) askForPin()
        }
        return swallowing || super.dispatchTouchEvent(event)
    }

    /** Seven taps in the top left corner, below the status bar if it is shown, within three seconds. */
    private fun isSeventhCornerTap(event: MotionEvent): Boolean {
        val corner = 64 * resources.displayMetrics.density
        if (event.x > corner || event.y > root.paddingTop + corner) {
            cornerTaps.clear()
            return false
        }
        cornerTaps.addLast(event.eventTime)
        while (cornerTaps.first() < event.eventTime - 3000) cornerTaps.removeFirst()
        if (cornerTaps.size < 7) return false
        cornerTaps.clear()
        return true
    }

    private fun askForPin() {
        val stored = Panel.kiosk.config?.maintenancePin ?: return
        if (pinPad != null || pinLockout().isLocked(System.currentTimeMillis())) return
        val pad = PinPad(
            this,
            onSubmit = { pin ->
                thread(name = "pk-pin") {
                    val right = Panel.kiosk.checkPin(pin, stored)
                    runOnUiThread { onPin(right) }
                }
            },
            onCancel = ::closePinPad
        )
        root.addView(pad)
        pinPad = pad
    }

    private fun closePinPad() {
        pinPad?.let(root::removeView)
        pinPad = null
    }

    /** Kept in the store, so a reboot doesn't give five more tries (Decision 27). */
    private fun pinLockout(): PinLockout {
        val saved = Panel.store.pinLockout
        return saved.capped(System.currentTimeMillis()).also { if (it != saved) Panel.store.pinLockout = it }
    }

    private fun onPin(right: Boolean) {
        val now = System.currentTimeMillis()
        if (right) {
            Panel.store.pinLockout = PinLockout()
            closePinPad()
            Panel.kiosk.startMaintenance(PIN_MAINTENANCE_MINUTES)
            return
        }
        val lockout = pinLockout().wrong(now)
        Panel.store.pinLockout = lockout
        if (lockout.isLocked(now)) {
            closePinPad()
        } else {
            val left = lockout.triesLeft
            pinPad?.wrong("Wrong PIN. $left ${if (left == 1) "try" else "tries"} left.")
        }
    }
}
