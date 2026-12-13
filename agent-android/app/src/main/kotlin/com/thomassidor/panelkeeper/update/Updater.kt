package com.thomassidor.panelkeeper.update

import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.content.pm.PackageInstaller
import android.os.Build
import android.util.Log
import com.thomassidor.panelkeeper.agent.Panel
import java.io.File
import java.util.concurrent.ConcurrentHashMap

/**
 * Installs updates of this app with a PackageInstaller session. As device owner nobody is asked.
 * Android ends this process to replace the app; [com.thomassidor.panelkeeper.BootReceiver] opens
 * the new version's kiosk on MY_PACKAGE_REPLACED.
 */
class Updater(private val context: Context) {
    /** Device owner, and not a testOnly build: Android only lets adb install those. */
    val available: Boolean
        get() = Panel.policies.isDeviceOwner && context.applicationInfo.flags and ApplicationInfo.FLAG_TEST_ONLY == 0

    fun install(apk: File, onFailed: (String) -> Unit) {
        val installer = context.packageManager.packageInstaller
        val params = PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL).apply {
            setAppPackageName(context.packageName)
            setSize(apk.length())
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                setRequireUserAction(PackageInstaller.SessionParams.USER_ACTION_NOT_REQUIRED)
            }
        }
        val id = installer.createSession(params)
        try {
            installer.openSession(id).use { session ->
                apk.inputStream().use { input ->
                    session.openWrite("app.apk", 0, apk.length()).use { out ->
                        input.copyTo(out)
                        session.fsync(out)
                    }
                }
                pending[id] = onFailed
                // Mutable, so that Android can add the outcome to it.
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) PendingIntent.FLAG_MUTABLE else 0
                val intent = Intent(context, UpdateReceiver::class.java)
                session.commit(PendingIntent.getBroadcast(context, id, intent, flags).intentSender)
            }
        } catch (e: Exception) {
            pending.remove(id)
            runCatching { installer.abandonSession(id) }
            throw e
        } finally {
            apk.delete()
        }
    }

    internal companion object {
        /** What to call if a session fails. A session that works ends this process. */
        val pending = ConcurrentHashMap<Int, (String) -> Unit>()
    }
}

/** Hears how an install went. */
class UpdateReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val id = intent.getIntExtra(PackageInstaller.EXTRA_SESSION_ID, -1)
        val status = intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)
        val message = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE)
        Log.i(Panel.TAG, "update session $id: status $status ${message.orEmpty()}")
        if (status == PackageInstaller.STATUS_SUCCESS) return
        val error = if (status == PackageInstaller.STATUS_PENDING_USER_ACTION) {
            // Shouldn't happen to a device owner, and nobody may answer on a kiosk.
            runCatching { context.packageManager.packageInstaller.abandonSession(id) }
            "Android wants someone to confirm the update"
        } else {
            message ?: "the update didn't install (status $status)"
        }
        Updater.pending.remove(id)?.invoke(error)
    }
}
