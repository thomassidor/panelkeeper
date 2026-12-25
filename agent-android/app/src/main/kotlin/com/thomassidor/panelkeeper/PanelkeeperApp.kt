package com.thomassidor.panelkeeper

import android.app.Application
import com.thomassidor.panelkeeper.agent.Panel

class PanelkeeperApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Panel.init(this)
        reopenKiosk()
    }

    /**
     * Android starts the app again after it died, but not always its service, and may be showing
     * whatever was open before the kiosk. So any start of the app on a tablet that is set up opens
     * the kiosk, unless the kiosk is what started it (docs/05-agent-android.md Decision 10).
     */
    private fun reopenKiosk() {
        if (!Panel.policies.mayLockTask) return
        Panel.main.postDelayed({ if (!Panel.kiosk.isOpen) Panel.launchKiosk() }, 500)
    }
}
