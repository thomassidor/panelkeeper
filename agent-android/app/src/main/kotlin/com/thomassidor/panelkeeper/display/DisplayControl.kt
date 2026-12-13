package com.thomassidor.panelkeeper.display

import android.content.Context
import android.os.PowerManager
import com.thomassidor.panelkeeper.agent.Panel

/**
 * Brightness and power. "Off" is normally a black page at the lowest brightness, so that a touch
 * wakes it; with `display.offMode: "off"` the panel itself goes off.
 */
class DisplayControl(private val context: Context) {
    @Volatile
    var panelOff = false
    private var brightness = 70
    private var dimmed = false

    @Synchronized
    fun setBrightness(value: Int) {
        brightness = value
        if (!dimmed) Panel.policies.setBrightness(value)
    }

    @Synchronized
    fun setPower(on: Boolean) {
        val owner = Panel.policies.isDeviceOwner
        if (on) {
            dimmed = false
            Panel.onMain { Panel.kiosk.setBlack(false) }
            wake()
            if (owner) Panel.policies.setBrightness(brightness)
        } else if (panelOff) {
            Panel.policies.lockNow()
        } else {
            dimmed = true
            Panel.onMain { Panel.kiosk.setBlack(true) }
            if (owner) Panel.policies.setBrightness(0)
        }
    }

    private fun wake() {
        val power = context.getSystemService(PowerManager::class.java)
        if (power.isInteractive) return
        @Suppress("DEPRECATION") // the only wake lock that turns the screen on
        val flags = PowerManager.SCREEN_BRIGHT_WAKE_LOCK or PowerManager.ACQUIRE_CAUSES_WAKEUP
        power.newWakeLock(flags, "panelkeeper:wake").acquire(3_000)
        // In maintenance the technician is in Settings, or about to be.
        if (!Panel.kiosk.inMaintenance) Panel.launchKiosk()
    }
}
