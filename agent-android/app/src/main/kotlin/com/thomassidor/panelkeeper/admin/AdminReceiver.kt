package com.thomassidor.panelkeeper.admin

import android.app.admin.DeviceAdminReceiver
import android.app.admin.DevicePolicyManager
import android.content.Context
import android.content.Intent
import android.os.PersistableBundle
import com.thomassidor.panelkeeper.agent.Bootstrap
import com.thomassidor.panelkeeper.agent.Panel

class AdminReceiver : DeviceAdminReceiver() {
    override fun onProfileProvisioningComplete(context: Context, intent: Intent) {
        saveBootstrap(intent)
        Panel.setUp()
    }
}

/** Keeps the enrollment details that the QR code carried. */
internal fun saveBootstrap(intent: Intent) {
    if (Panel.store.credentials != null) return
    @Suppress("DEPRECATION") // the typed version needs API 33
    val extras: PersistableBundle =
        intent.getParcelableExtra(DevicePolicyManager.EXTRA_PROVISIONING_ADMIN_EXTRAS_BUNDLE) ?: return
    // The kiosk says "Not set up" if this fails.
    Bootstrap.from { extras.getString(it) }?.let(Panel.store::writeBootstrap)
}
