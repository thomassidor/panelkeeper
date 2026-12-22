package com.thomassidor.panelkeeper.core

import java.time.Instant
import kotlin.math.abs
import kotlin.math.expm1
import kotlin.math.ln1p

/**
 * Decides when to set which brightness: follows the config's plan, and leaves a brightness set by
 * hand alone until the next fade starts (docs/01-architecture.md). Each method returns the
 * brightness to set, or null for none. The same as packages/agent-core `BrightnessFollower`.
 */
class BrightnessFollower {
    private var set: Int? = null

    /** The plan while a brightness set by hand is kept. */
    private var hold: BrightnessPlan? = null
    private var readings = emptyList<Double>()

    /** What the light in the room adds now, see [roomShift]. */
    private var shift: Double? = null

    /** The light in the room was read: [lux], or null without a sensor. */
    @Synchronized
    fun light(lux: Double?) {
        readings = if (lux == null) emptyList() else (readings + lux).takeLast(READINGS)
    }

    /** The brightness couldn't be set, so what the screen has isn't known: the next tick sets it. */
    @Synchronized
    fun failed() {
        set = null
    }

    /** [value] was set by hand. */
    @Synchronized
    fun byHand(value: Int, config: DeviceConfig?, now: Instant = Instant.now()) {
        set = value
        hold = config?.let { brightnessPlan(it, now) }
    }

    /** A config arrived: one that asks for another brightness than [previous] gets it at once. */
    @Synchronized
    fun configured(config: DeviceConfig, previous: DeviceConfig?, now: Instant = Instant.now()): Int? {
        val before = previous?.let { wanted(it, brightnessPlan(it, now)) }
        val value = wanted(config, brightnessPlan(config, now))
        if (set != null && before == value) return null
        hold = null
        return change(value)
    }

    @Synchronized
    fun tick(config: DeviceConfig, now: Instant = Instant.now()): Int? {
        val plan = brightnessPlan(config, now)
        val wanted = wanted(config, plan)
        hold?.let {
            // In the middle of a fade, the rest of it doesn't count as the next one.
            val started = plan.window != it.window || (plan.trend != 0 && plan.trend != it.trend)
            hold = if (started) null else plan
            if (!started) return null
        }
        val from = set ?: return change(wanted)
        return change(from + (wanted - from).coerceIn(-MAX_STEP, MAX_STEP))
    }

    /** The plan's brightness, adjusted to the light in the room. */
    private fun wanted(config: DeviceConfig, plan: BrightnessPlan): Int {
        // Averaged as roomShift weighs it, so one bright reading doesn't outweigh the others.
        val lux = if (readings.isEmpty()) null else expm1(readings.map { ln1p(it.coerceAtLeast(0.0)) }.average())
        val now = roomShift(config, lux)
        val held = shift
        if (now == null || held == null || abs(now - held) >= DEAD_ZONE) shift = now
        return roomBrightness(config, plan, shift)
    }

    private fun change(value: Int): Int? {
        if (value == set) return null
        set = value
        return value
    }

    private companion object {
        /** The most one tick (30 s) changes; a fade needs less. Smooths the way back to the plan. */
        const val MAX_STEP = 4

        /** The room's light is averaged over this many readings (30 s apart), for someone walking past. */
        const val READINGS = 3

        /** It must ask for this many points more or less to count, so the screen doesn't waver with it. */
        const val DEAD_ZONE = 3
    }
}
