package com.thomassidor.panelkeeper

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import com.thomassidor.panelkeeper.agent.Panel

/** After a boot or an app update. The kiosk is the home app, so after a boot this is usually second. */
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (intent.action == Intent.ACTION_BOOT_COMPLETED || intent.action == Intent.ACTION_MY_PACKAGE_REPLACED) {
            Panel.launchKiosk()
        }
    }
}
