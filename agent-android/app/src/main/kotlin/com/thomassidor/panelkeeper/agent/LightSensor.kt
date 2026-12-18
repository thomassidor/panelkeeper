package com.thomassidor.panelkeeper.agent

import android.content.Context
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager

/** The tablet's ambient light sensor. Android only reports changes, so the last one is kept. */
class LightSensor(context: Context) : SensorEventListener {
    @Volatile
    var lux: Double? = null
        private set

    private val manager = context.getSystemService(SensorManager::class.java)
    private val sensor = manager.getDefaultSensor(Sensor.TYPE_LIGHT)

    /** Whether the tablet has one; the first reading may come later. */
    val exists get() = sensor != null

    init {
        sensor?.let { manager.registerListener(this, it, SAMPLING_US) }
    }

    override fun onSensorChanged(event: SensorEvent) {
        lux = event.values[0].toDouble()
    }

    override fun onAccuracyChanged(sensor: Sensor, accuracy: Int) = Unit

    private companion object {
        const val SAMPLING_US = 1_000_000
    }
}
