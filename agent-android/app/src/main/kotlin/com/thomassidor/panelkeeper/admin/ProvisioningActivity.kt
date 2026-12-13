package com.thomassidor.panelkeeper.admin

import android.app.Activity
import android.app.admin.DevicePolicyManager
import android.content.Intent
import android.os.Bundle
import com.thomassidor.panelkeeper.agent.Panel

/** The two steps of QR setup that Android 10 and later ask the app to answer. */
class ProvisioningActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val result = Intent()
        saveBootstrap(intent)
        when (intent.action) {
            DevicePolicyManager.ACTION_GET_PROVISIONING_MODE -> result.putExtra(
                DevicePolicyManager.EXTRA_PROVISIONING_MODE,
                DevicePolicyManager.PROVISIONING_MODE_FULLY_MANAGED_DEVICE
            )
            DevicePolicyManager.ACTION_ADMIN_POLICY_COMPLIANCE -> Panel.setUp()
        }
        setResult(RESULT_OK, result)
        finish()
    }
}
