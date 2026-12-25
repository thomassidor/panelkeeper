package com.thomassidor.panelkeeper.kiosk

import android.content.Intent
import android.provider.Settings
import android.util.Base64
import android.view.KeyEvent
import android.view.Window
import com.thomassidor.panelkeeper.agent.Panel
import com.thomassidor.panelkeeper.core.DeviceConfig
import com.thomassidor.panelkeeper.core.KeyInput
import java.security.MessageDigest
import java.time.Instant
import javax.crypto.SecretKeyFactory
import javax.crypto.spec.PBEKeySpec

/**
 * What the kiosk should be showing. It outlives the activity, which follows it. Main thread only,
 * except where noted.
 */
class Kiosk {
    private var activity: KioskActivity? = null

    @Volatile
    private var maintenanceUntil = 0L

    var url: String? = null
        private set
    var config: DeviceConfig? = null
        private set
    var black = false
        private set
    var status: Pair<String, String>? = null
        private set

    /** Whether there is a kiosk activity, in front or not. */
    val isOpen: Boolean get() = activity != null

    /** Any thread. */
    val inMaintenance: Boolean get() = System.currentTimeMillis() < maintenanceUntil

    /** The kiosk's window; an error unless it is what the screen shows. */
    val visibleWindow: Window get() = showing().window

    fun attach(a: KioskActivity) {
        activity = a
        config?.let(a::configure)
        url?.let(a::load)
        a.setBlack(black)
        a.showStatus(status)
    }

    fun detach(a: KioskActivity) {
        if (activity === a) activity = null
    }

    fun configure(config: DeviceConfig) {
        this.config = config
        activity?.configure(config)
    }

    fun navigate(url: String) {
        this.url = url
        Panel.agent?.update(mapOf("kiosk" to mapOf("url" to url, "title" to null, "loaded" to false, "lastError" to null)))
        activity?.load(url)
        activity?.showStatus(status)
    }

    fun reload(hard: Boolean) {
        activity?.reload(hard)
    }

    fun clearCache() {
        checkNotNull(activity) { "the kiosk isn't open" }.clearCache()
    }

    /** A remote touch on the kiosk; refused while something else is in front, like Settings. */
    fun touch(action: String, x: Double, y: Double) = showing().remoteTouch(action, x, y)

    /** A remote key or text on the kiosk page. */
    fun key(input: KeyInput) {
        val kiosk = showing()
        when (input) {
            is KeyInput.Text -> kiosk.remoteText(input.text)
            is KeyInput.Named -> kiosk.remoteKey(checkNotNull(KEY_CODES[input.key]) { "unknown key ${input.key}" })
        }
    }

    private fun showing(): KioskActivity = checkNotNull(activity?.takeIf { it.isShowing }) { "kiosk_not_foreground" }

    fun setBlack(black: Boolean) {
        this.black = black
        activity?.setBlack(black)
    }

    /** A message (title and detail) instead of the page; null removes it. Any thread. */
    fun showStatus(message: Pair<String, String>?) {
        Panel.main.post {
            status = message
            activity?.showStatus(status)
        }
    }

    /** The panel was switched on or off, by us or with the power button. */
    fun onPanelPower(on: Boolean) {
        // The timer that ends maintenance stands still while the tablet sleeps, so it may be overdue.
        if (on && maintenanceUntil != 0L && !inMaintenance) {
            Panel.main.removeCallbacks(endMaintenance)
            endMaintenance.run()
        }
        if (on) Panel.agent?.turnScreenOn() else Panel.agent?.update(mapOf("screen" to mapOf("on" to false)))
    }

    /**
     * Leaves lock task for [minutes], with the screen on and the status bar open. Meanwhile the
     * screen timeout waits and a config leaves the status bar alone
     * (docs/05-agent-android.md Decision 22).
     */
    fun startMaintenance(minutes: Int): String {
        // Before anything changes: a failure must leave the kiosk locked.
        val kiosk = checkNotNull(activity) { "the kiosk isn't open" }
        maintenanceUntil = System.currentTimeMillis() + minutes * 60_000L
        Panel.main.removeCallbacks(endMaintenance)
        Panel.main.postDelayed(endMaintenance, minutes * 60_000L)
        setBlack(false)
        Panel.agent?.turnScreenOn()
        runCatching { Panel.policies.openStatusBar(true) }
        kiosk.unlock()
        kiosk.withoutLockScreen { kiosk.startActivity(Intent(Settings.ACTION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
        return Instant.ofEpochMilli(maintenanceUntil).toString()
    }

    private val endMaintenance = Runnable {
        maintenanceUntil = 0
        runCatching { Panel.policies.openStatusBar(false) }
        Panel.launchKiosk()
        activity?.lock()
    }

    /** `android.maintenancePin` is `pbkdf2:<iterations>:<base64 salt>:<base64 hash>`. Slow; not on the main thread. */
    fun checkPin(pin: String, stored: String): Boolean = runCatching {
        val (scheme, iterations, salt, hash) = stored.split(':')
        require(scheme == "pbkdf2")
        val spec = PBEKeySpec(pin.toCharArray(), Base64.decode(salt, Base64.DEFAULT), iterations.toInt(), 256)
        val actual = SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256").generateSecret(spec).encoded
        MessageDigest.isEqual(actual, Base64.decode(hash, Base64.DEFAULT))
    }.getOrDefault(false)
}

/** Android's key for each name in INPUT_KEYS. */
private val KEY_CODES = mapOf(
    "Enter" to KeyEvent.KEYCODE_ENTER,
    "Backspace" to KeyEvent.KEYCODE_DEL,
    "Delete" to KeyEvent.KEYCODE_FORWARD_DEL,
    "Tab" to KeyEvent.KEYCODE_TAB,
    "Escape" to KeyEvent.KEYCODE_ESCAPE,
    "ArrowLeft" to KeyEvent.KEYCODE_DPAD_LEFT,
    "ArrowRight" to KeyEvent.KEYCODE_DPAD_RIGHT,
    "ArrowUp" to KeyEvent.KEYCODE_DPAD_UP,
    "ArrowDown" to KeyEvent.KEYCODE_DPAD_DOWN,
    "Home" to KeyEvent.KEYCODE_MOVE_HOME,
    "End" to KeyEvent.KEYCODE_MOVE_END,
    "PageUp" to KeyEvent.KEYCODE_PAGE_UP,
    "PageDown" to KeyEvent.KEYCODE_PAGE_DOWN
)
