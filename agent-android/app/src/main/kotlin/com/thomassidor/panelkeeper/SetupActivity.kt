package com.thomassidor.panelkeeper

import android.app.Activity
import android.os.Bundle
import android.util.Log
import com.thomassidor.panelkeeper.agent.AgentService
import com.thomassidor.panelkeeper.agent.Bootstrap
import com.thomassidor.panelkeeper.agent.Panel

/** Setup over adb (scripts/dev-provision.sh). Only works on a device owner that isn't set up yet. */
class SetupActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val bootstrap = Bootstrap.from { intent.getStringExtra(it) }
        when {
            !Panel.policies.isDeviceOwner -> Log.e(Panel.TAG, "setup refused: not device owner")
            Panel.store.credentials != null -> Log.e(Panel.TAG, "setup refused: already enrolled")
            bootstrap == null -> Log.e(Panel.TAG, "setup refused: controllerUrl and enrollmentToken are required")
            !Panel.store.writeBootstrap(bootstrap) -> Log.e(Panel.TAG, "setup failed: can't save the setup code")
            else -> {
                Panel.setUp()
                // An agent still trying an earlier setup code starts again with this one.
                AgentService.start(this)
                Panel.launchKiosk()
            }
        }
        finish()
    }
}
