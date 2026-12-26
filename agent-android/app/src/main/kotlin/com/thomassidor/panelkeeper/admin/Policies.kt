package com.thomassidor.panelkeeper.admin

import android.Manifest
import android.app.admin.DevicePolicyManager
import android.app.admin.SystemUpdatePolicy
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Build
import android.os.UserManager
import android.provider.Settings
import android.webkit.WebView
import com.thomassidor.panelkeeper.BuildConfig
import com.thomassidor.panelkeeper.agent.Panel
import com.thomassidor.panelkeeper.agent.Store
import com.thomassidor.panelkeeper.core.DeviceConfig
import com.thomassidor.panelkeeper.core.minutesOfDay
import com.thomassidor.panelkeeper.kiosk.KioskActivity

/** What the app may do as device owner (docs/05-agent-android.md §2). Everything is idempotent. */
class Policies(private val context: Context, private val store: Store) {
    private val dpm = context.getSystemService(DevicePolicyManager::class.java)
    private val admin = ComponentName(context, AdminReceiver::class.java)

    val isDeviceOwner: Boolean get() = dpm.isDeviceOwnerApp(context.packageName)

    val mayLockTask: Boolean get() = dpm.isLockTaskPermitted(context.packageName)

    private class Attempts {
        val failed = mutableListOf<String>()

        fun attempt(what: String, action: () -> Unit) {
            runCatching(action).onFailure { failed += "$what: ${it.message}" }
        }
    }

    /**
     * Everything that doesn't wait for the config. Returns what failed. While the kiosk is locked,
     * [statusBar] decides whether the status bar has its time and icons; it can't be pulled down
     * either way, as that takes LOCK_TASK_FEATURE_NOTIFICATIONS (docs/05 Decision 28).
     */
    fun applyBase(statusBar: Boolean = false): List<String> {
        if (!isDeviceOwner) return listOf("not device owner")
        val a = Attempts()
        a.attempt("kiosk") {
            dpm.setLockTaskPackages(admin, arrayOf(context.packageName))
            dpm.setLockTaskFeatures(
                admin,
                if (statusBar) DevicePolicyManager.LOCK_TASK_FEATURE_SYSTEM_INFO else DevicePolicyManager.LOCK_TASK_FEATURE_NONE
            )
            val home = IntentFilter(Intent.ACTION_MAIN).apply {
                addCategory(Intent.CATEGORY_HOME)
                addCategory(Intent.CATEGORY_DEFAULT)
            }
            dpm.addPersistentPreferredActivity(admin, home, ComponentName(context, KioskActivity::class.java))
        }
        a.attempt("lock screen") { check(dpm.setKeyguardDisabled(admin, true)) { "it has a PIN or pattern; remove that first" } }
        a.attempt("stay awake") {
            val plugged = BatteryManager.BATTERY_PLUGGED_AC or BatteryManager.BATTERY_PLUGGED_USB or
                BatteryManager.BATTERY_PLUGGED_WIRELESS
            dpm.setGlobalSetting(admin, Settings.Global.STAY_ON_WHILE_PLUGGED_IN, plugged.toString())
        }
        a.attempt("permissions") {
            val wanted = mutableListOf(Manifest.permission.CAMERA)
            if (Build.VERSION.SDK_INT >= 33) wanted += Manifest.permission.POST_NOTIFICATIONS
            val granted = DevicePolicyManager.PERMISSION_GRANT_STATE_GRANTED
            wanted.forEach { dpm.setPermissionGrantState(admin, context.packageName, it, granted) }
        }
        a.attempt("restrictions") {
            val restrictions = mutableListOf(UserManager.DISALLOW_ADD_USER, UserManager.DISALLOW_MOUNT_PHYSICAL_MEDIA)
            // A debug build must stay easy to get rid of.
            if (!BuildConfig.DEBUG) {
                restrictions += listOf(
                    UserManager.DISALLOW_FACTORY_RESET,
                    UserManager.DISALLOW_SAFE_BOOT,
                    UserManager.DISALLOW_DEBUGGING_FEATURES
                )
            }
            restrictions.forEach { dpm.addUserRestriction(admin, it) }
        }
        return a.failed
    }

    fun applyConfig(config: DeviceConfig) {
        check(isDeviceOwner) { "not device owner" }
        val a = Attempts()
        a.failed += applyBase(config.statusBar)
        // Maintenance opens it until it ends (docs/05 Decision 22).
        if (!Panel.kiosk.inMaintenance) a.attempt("status bar") { openStatusBar(false) }
        a.attempt("time zone") {
            // While Android finds the time zone itself, it ignores the one it is given.
            if (Build.VERSION.SDK_INT >= 30) {
                dpm.setAutoTimeZoneEnabled(admin, false)
            } else {
                dpm.setGlobalSetting(admin, Settings.Global.AUTO_TIME_ZONE, "0")
            }
            check(dpm.setTimeZone(admin, config.timezone.id)) { "Android refused ${config.timezone.id}" }
        }
        a.attempt("OS update window") {
            dpm.setSystemUpdatePolicy(
                admin,
                SystemUpdatePolicy.createWindowedInstallPolicy(minutesOfDay(config.osWindowFrom), minutesOfDay(config.osWindowTo))
            )
        }
        // Never by itself: the agent counts config.screenTimeoutS and turns the screen off.
        a.attempt("screen timeout") {
            dpm.setSystemSetting(admin, Settings.System.SCREEN_OFF_TIMEOUT, Int.MAX_VALUE.toString())
        }
        hidePackages(config.hiddenPackages.toSet(), a.failed)
        check(a.failed.isEmpty()) { a.failed.joinToString("; ") }
    }

    private fun hidePackages(wanted: Set<String>, failed: MutableList<String>) {
        // Without these the tablet can't show the kiosk or be repaired.
        val vital = setOfNotNull(
            context.packageName,
            "com.android.settings",
            "com.android.systemui",
            "android",
            WebView.getCurrentWebViewPackage()?.packageName
        )
        val hidden = mutableSetOf<String>()
        for (pkg in store.hiddenPackages + wanted) {
            val hide = pkg in wanted
            if (hide && pkg in vital) {
                failed += "$pkg is needed and can't be hidden"
                continue
            }
            runCatching {
                // It also answers false when nothing changed, so ask afterwards.
                val changed = dpm.setApplicationHidden(admin, pkg, hide)
                if (hide) {
                    if (dpm.isApplicationHidden(admin, pkg)) hidden += pkg else failed += "$pkg isn't installed"
                } else if (!changed && dpm.isApplicationHidden(admin, pkg)) {
                    // Kept, to try again with the next config (docs/05 Decision 23).
                    hidden += pkg
                    failed += "$pkg is still hidden"
                }
            }.onFailure {
                // An unhide that threw is tried again too.
                if (!hide) hidden += pkg
                failed += "$pkg: ${it.message}"
            }
        }
        store.hiddenPackages = hidden
    }

    fun setBrightness(percent: Int) {
        val manual = Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL.toString()
        dpm.setSystemSetting(admin, Settings.System.SCREEN_BRIGHTNESS_MODE, manual)
        dpm.setSystemSetting(admin, Settings.System.SCREEN_BRIGHTNESS, (percent * 255 / 100).toString())
    }

    /**
     * Whether the status bar can be pulled down while the kiosk isn't locked: only in maintenance,
     * as its shortcuts lead to Android's Settings. Android ignores this while it is locked.
     */
    fun openStatusBar(open: Boolean) {
        if (isDeviceOwner) dpm.setStatusBarDisabled(admin, !open)
    }

    fun lockNow() = dpm.lockNow()

    fun reboot() = dpm.reboot(admin)
}
