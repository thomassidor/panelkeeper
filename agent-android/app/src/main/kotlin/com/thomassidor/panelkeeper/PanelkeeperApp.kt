package com.thomassidor.panelkeeper

import android.app.Application
import com.thomassidor.panelkeeper.agent.Panel

class PanelkeeperApp : Application() {
    override fun onCreate() {
        super.onCreate()
        Panel.init(this)
    }
}
