package com.thomassidor.panelkeeper.core

import java.time.LocalTime
import java.time.ZonedDateTime
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class ProtocolTest {
    private fun obj(s: String) = Json.parseToJsonElement(s) as JsonObject

    @Test
    fun `backoff doubles, is capped and jitters`() {
        val middle = { 0.5 }
        assertEquals(listOf(1000L, 2000L, 4000L), (0..2).map { backoffDelayMs(it, random = middle) })
        assertEquals(60_000L, backoffDelayMs(1000, random = middle))
        assertEquals(800L, backoffDelayMs(0, random = { 0.0 }))
    }

    @Test
    fun `media ids fit the frame header`() = repeat(100) { assertTrue(MEDIA_ID_PATTERN.matches(mediaId())) }

    @Test
    fun `frames have the 25-byte header`() {
        val frame = encodeMediaFrame(MediaSource.CAMERA, "AB", 0x0102030405L, byteArrayOf(9, 8))
        val expected = byteArrayOf(2, 65, 66) + ByteArray(14) + byteArrayOf(0, 0, 0, 1, 2, 3, 4, 5, 9, 8)
        assertArrayEquals(expected, frame)
    }

    @Test
    fun `a state diff holds only what changed, and null is a value`() {
        val a = mergeState(emptyState(), obj("""{"screen":{"on":true,"brightness":70}}"""))
        val b = mergeState(a, obj("""{"screen":{"on":null},"configVersion":3}"""))
        val patch = diffState(a, b)!!
        assertEquals(obj("""{"screen":{"on":null},"configVersion":3}"""), patch)
        assertEquals(b, mergeState(a, patch))
        assertNull(diffState(b, b))
    }

    @Test
    fun `a time of day is minutes since midnight`() {
        assertEquals(0, minutesOfDay("00:00"))
        assertEquals(6 * 60 + 30, minutesOfDay("06:30"))
        assertEquals(23 * 60 + 59, minutesOfDay("23:59"))
    }

    @Test
    fun `windows can cross midnight`() {
        assertTrue(inWindow(23 * 60 + 30, "23:00", "06:30"))
        assertTrue(inWindow(0, "23:00", "06:30"))
        assertFalse(inWindow(6 * 60 + 30, "23:00", "06:30"))
        assertFalse(inWindow(60, "01:00", "01:00"))
    }

    @Test
    fun `the schedule decides the brightness`() {
        val config = parseConfig(SAMPLE_CONFIG)
        fun at(h: Int) = scheduledBrightness(config, ZonedDateTime.now(config.timezone).with(LocalTime.of(h, 0)))
        assertEquals(5, at(2))
        assertEquals(70, at(12))
    }

    @Test
    fun `an invalid config names each bad field`() {
        val display = JsonObject((SAMPLE_CONFIG["display"] as JsonObject) + mapOf("brightness" to json(101), "offMode" to json("dim")))
        val bad = JsonObject(SAMPLE_CONFIG + mapOf("display" to display, "timezone" to json("Mars/Base")))
        val issues = runCatching { parseConfig(bad) }.exceptionOrNull() as InvalidConfig
        assertEquals(setOf("/display/brightness", "/display/offMode", "/timezone"), issues.issues.map { it.path }.toSet())
    }

    private fun withRotation(rotation: String): JsonObject {
        val android = JsonObject((SAMPLE_CONFIG["android"] as JsonObject) + mapOf("rotation" to json(rotation)))
        return JsonObject(SAMPLE_CONFIG + mapOf("android" to android))
    }

    @Test
    fun `rotation is auto unless the config locks it`() {
        assertNull(parseConfig(SAMPLE_CONFIG).rotation) // from a controller that predates it
        assertNull(parseConfig(withRotation("auto")).rotation)
        assertEquals(0, parseConfig(withRotation("normal")).rotation)
        assertEquals(270, parseConfig(withRotation("270")).rotation)
        val issues = runCatching { parseConfig(withRotation("45")) }.exceptionOrNull() as InvalidConfig
        assertEquals(listOf("/android/rotation"), issues.issues.map { it.path })
    }

    private fun withCamera(rotation: String): JsonObject {
        val cameras = Json.parseToJsonElement("{\"front\": {\"rotation\": \"$rotation\"}}")
        return JsonObject(SAMPLE_CONFIG + mapOf("cameras" to cameras))
    }

    @Test
    fun `cameras are turned by id, and not at all without the section`() {
        assertEquals(emptyMap<String, Int>(), parseConfig(SAMPLE_CONFIG).cameraRotations)
        assertEquals(mapOf("front" to 180), parseConfig(withCamera("180")).cameraRotations)
        val issues = runCatching { parseConfig(withCamera("auto")) }.exceptionOrNull() as InvalidConfig
        assertEquals(listOf("/cameras"), issues.issues.map { it.path })
    }

    @Test
    fun `rotation turns the picture clockwise from the natural orientation`() {
        // A tablet (natural landscape) turned counter-clockwise stands on its right edge: reverse portrait.
        assertEquals(Orientation.LANDSCAPE, orientationFor(0, naturalLandscape = true))
        assertEquals(Orientation.REVERSE_PORTRAIT, orientationFor(90, naturalLandscape = true))
        assertEquals(Orientation.REVERSE_LANDSCAPE, orientationFor(180, naturalLandscape = true))
        assertEquals(Orientation.PORTRAIT, orientationFor(270, naturalLandscape = true))
        // A phone (natural portrait) turned counter-clockwise is in plain landscape.
        assertEquals(Orientation.PORTRAIT, orientationFor(0, naturalLandscape = false))
        assertEquals(Orientation.LANDSCAPE, orientationFor(90, naturalLandscape = false))
        assertEquals(Orientation.REVERSE_PORTRAIT, orientationFor(180, naturalLandscape = false))
        assertEquals(Orientation.REVERSE_LANDSCAPE, orientationFor(270, naturalLandscape = false))
    }
}

val SAMPLE_CONFIG = Json.parseToJsonElement(
    """
    { "name": "kitchen",
      "kiosk": { "url": "https://example.test/", "reloadOnErrorS": 30, "zoom": 1.0, "userAgentSuffix": "Panelkeeper" },
      "display": { "brightness": 70, "screenTimeoutS": 0, "wakeOnTouch": true, "offMode": "black",
                   "schedule": [ { "from": "23:00", "to": "06:30", "brightness": 5 } ] },
      "timezone": "Europe/Copenhagen",
      "updates": { "osWindow": { "from": "03:00", "to": "05:00" } },
      "android": { "hiddenPackages": [], "statusBar": false, "maintenancePin": null },
      "linux": { "execAllowed": false, "execAsRoot": false, "rotation": "normal", "chargeLimit": 80 },
      "telemetryIntervalS": 300 }
    """
) as JsonObject
