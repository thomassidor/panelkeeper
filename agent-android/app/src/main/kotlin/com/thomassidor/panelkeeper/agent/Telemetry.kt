package com.thomassidor.panelkeeper.agent

import android.app.ActivityManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.ConnectivityManager
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Environment
import android.os.StatFs
import android.os.SystemClock
import java.net.Inet4Address

class Telemetry(private val context: Context) {
    fun read(): Map<String, Map<String, Any?>> =
        mapOf("battery" to battery(), "network" to network(), "system" to system())

    private fun battery(): Map<String, Any?> {
        val i = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) ?: return emptyMap()
        val level = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = i.getIntExtra(BatteryManager.EXTRA_SCALE, 100)
        val temperature = i.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Int.MIN_VALUE)
        val status = i.getIntExtra(BatteryManager.EXTRA_STATUS, -1)
        return mapOf(
            "level" to if (level < 0 || scale <= 0) null else (level * 100 / scale).coerceIn(0, 100),
            "charging" to (status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL),
            "health" to when (i.getIntExtra(BatteryManager.EXTRA_HEALTH, 0)) {
                BatteryManager.BATTERY_HEALTH_GOOD -> "good"
                BatteryManager.BATTERY_HEALTH_OVERHEAT -> "overheat"
                BatteryManager.BATTERY_HEALTH_COLD -> "cold"
                BatteryManager.BATTERY_HEALTH_DEAD -> "dead"
                BatteryManager.BATTERY_HEALTH_OVER_VOLTAGE -> "over voltage"
                else -> null
            },
            "temperatureC" to if (temperature == Int.MIN_VALUE) null else temperature / 10.0
        )
    }

    private fun network(): Map<String, Any?> {
        val cm = context.getSystemService(ConnectivityManager::class.java)
        val ip = cm.getLinkProperties(cm.activeNetwork)?.linkAddresses
            ?.map { it.address }?.firstOrNull { it is Inet4Address && !it.isLoopbackAddress }?.hostAddress

        @Suppress("DEPRECATION") // its replacement only answers through a callback
        val wifi = context.getSystemService(WifiManager::class.java).connectionInfo
        return mapOf(
            "ip" to ip,
            // Android only tells apps that have location access, so this is usually null.
            "ssid" to wifi?.ssid?.trim('"')?.takeUnless { it.isEmpty() || it == WifiManager.UNKNOWN_SSID },
            "rssiDbm" to wifi?.rssi?.takeIf { it in -120..-1 }
        )
    }

    private fun system(): Map<String, Any?> {
        val memory = ActivityManager.MemoryInfo()
        context.getSystemService(ActivityManager::class.java).getMemoryInfo(memory)
        val storage = StatFs(Environment.getDataDirectory().path)
        return mapOf(
            "uptimeS" to SystemClock.elapsedRealtime() / 1000,
            "memFreeMb" to memory.availMem / MIB,
            "storageFreeMb" to storage.availableBytes / MIB
        )
    }

    private companion object {
        const val MIB = 1024 * 1024
    }
}
