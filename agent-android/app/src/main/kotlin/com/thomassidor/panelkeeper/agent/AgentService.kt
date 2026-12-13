package com.thomassidor.panelkeeper.agent

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.util.Log
import com.thomassidor.panelkeeper.R

/** Keeps the process alive and the agent running, in the kiosk or out of it. */
class AgentService : Service() {
    private val network = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) {
            Panel.agent?.reconnectNow()
        }
    }

    /** The power button can switch the screen too. */
    private val screen = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) =
            Panel.kiosk.onPanelPower(on = intent.action == Intent.ACTION_SCREEN_ON)
    }

    override fun onCreate() {
        super.onCreate()
        goForeground()
        getSystemService(ConnectivityManager::class.java).registerDefaultNetworkCallback(network)
        val filter = IntentFilter(Intent.ACTION_SCREEN_ON).apply { addAction(Intent.ACTION_SCREEN_OFF) }
        registerReceiver(screen, filter)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        goForeground() // again, as the camera type is only granted while the kiosk is showing
        Panel.startAgent()
        // Android restarted us without the kiosk, and may be showing whatever was open before it,
        // such as Settings after maintenance.
        if (intent == null) Panel.launchKiosk()
        return START_STICKY
    }

    override fun onDestroy() {
        getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(network)
        unregisterReceiver(screen)
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    private fun goForeground() {
        val channel = NotificationChannel("agent", getString(R.string.channel), NotificationManager.IMPORTANCE_MIN)
        getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
        val notification = Notification.Builder(this, "agent")
            .setSmallIcon(R.drawable.ic_launcher)
            .setContentTitle(getString(R.string.app_name))
            .setOngoing(true)
            .build()
        val camera = ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
        val types = if (Build.VERSION.SDK_INT >= 34) {
            val exempt = ServiceInfo.FOREGROUND_SERVICE_TYPE_SYSTEM_EXEMPTED
            listOf(exempt or camera, exempt)
        } else {
            listOf(camera)
        }
        val errors = types.map { type ->
            runCatching { startForeground(1, notification, type) }.exceptionOrNull() ?: return
        }
        Log.e(Panel.TAG, "can't run in the foreground", errors.last())
    }

    companion object {
        fun start(context: Context) {
            runCatching { context.startForegroundService(Intent(context, AgentService::class.java)) }
                .onFailure { Log.e(Panel.TAG, "can't start the agent", it) }
        }
    }
}
