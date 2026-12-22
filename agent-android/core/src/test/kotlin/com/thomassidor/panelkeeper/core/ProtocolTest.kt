package com.thomassidor.panelkeeper.core

import java.io.File
import java.time.LocalTime
import java.time.OffsetDateTime
import java.time.ZonedDateTime
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonPrimitive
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
        fun at(h: Int) = brightnessPlan(config, ZonedDateTime.now(config.timezone).with(LocalTime.of(h, 0)).toInstant()).value
        assertEquals(5, at(2))
        assertEquals(70, at(12))
    }

    /** The same file packages/protocol and the admin page are tested with. */
    @Test
    fun `the brightness agrees with the other implementations`() {
        val examples = Json.parseToJsonElement(File(System.getProperty("brightnessExamples")).readText()) as JsonArray
        for (example in examples) {
            val part = (example as JsonObject).getValue("config") as JsonObject
            val display = JsonObject((SAMPLE_CONFIG["display"] as JsonObject) + (part["display"] as JsonObject))
            val config = parseConfig(JsonObject(SAMPLE_CONFIG + part + mapOf("display" to display)))
            for (plan in example.getValue("plans") as JsonArray) {
                val (at, value, trend) = (plan as JsonArray).map { it.jsonPrimitive.content }
                val actual = brightnessPlan(config, OffsetDateTime.parse(at).toInstant())
                assertEquals(at, value.toInt() to trend.toInt(), actual.value to actual.trend)
            }
            for (room in example["room"] as? JsonArray ?: emptyList()) {
                val (at, lux, value) = (room as JsonArray).map { it.jsonPrimitive.content }
                val plan = brightnessPlan(config, OffsetDateTime.parse(at).toInstant())
                assertEquals("$at, $lux lux", value.toInt(), roomBrightness(config, plan, roomShift(config, lux.toDouble())))
            }
        }
    }

    @Test
    fun `a brightness set by hand stays until the next fade`() {
        val config = parseConfig(SAMPLE_CONFIG).copy(darkBrightness = 30, location = 52.5 to 13.4)
        fun at(time: String) = OffsetDateTime.parse("2026-12-21T$time:00+01:00").toInstant()
        val follower = BrightnessFollower()
        assertEquals(70, follower.configured(config, null, at("12:00")))
        follower.byHand(100, config, at("12:00"))
        assertNull(follower.tick(config, at("14:00")))
        assertNull(follower.configured(config.copy(name = "other"), config, at("14:00")))
        assertEquals(96, follower.tick(config, at("15:30"))) // joins the fade in small steps
        follower.byHand(80, config, at("15:30"))
        assertNull(follower.tick(config, at("15:31"))) // the rest of this fade
        assertNull(follower.tick(config, at("20:00")))
        assertEquals(76, follower.tick(config, at("23:01")))
        assertEquals(75, follower.configured(config.copy(brightness = 75), config, at("12:00")))
    }

    @Test
    fun `sets a brightness again that couldn't be set`() {
        val config = parseConfig(SAMPLE_CONFIG).copy(darkBrightness = 30, location = 52.5 to 13.4)
        val noon = OffsetDateTime.parse("2026-12-21T12:00:00+01:00").toInstant()
        val follower = BrightnessFollower()
        assertEquals(70, follower.configured(config, null, noon))
        follower.failed()
        assertEquals(70, follower.tick(config, noon))
        assertNull(follower.tick(config, noon))
    }

    @Test
    fun `follows the light in the room in small steps`() {
        val config = parseConfig(SAMPLE_CONFIG).copy(darkBrightness = 30, location = 52.5 to 13.4, roomLight = 2.0 to 47.0)
        val evening = OffsetDateTime.parse("2026-12-21T20:00:00+01:00").toInstant()
        val follower = BrightnessFollower()
        fun tick(lux: Double?): Int? {
            follower.light(lux)
            return follower.tick(config, evening)
        }
        follower.light(2.0)
        assertEquals(30, follower.configured(config, null, evening))
        assertNull(tick(2.0))
        assertNull(tick(2.5)) // too little to matter
        val up = List(8) { tick(47.0) }.filterNotNull()
        assertEquals(50, up.last())
        assertTrue((listOf(30) + up).zipWithNext().all { (a, b) -> b - a <= 4 })
        assertEquals(30, List(8) { tick(null) }.filterNotNull().last()) // just the sun
        follower.byHand(80, config, evening)
        assertTrue(List(5) { tick(47.0) }.all { it == null })
    }

    @Test
    fun `the room's light may be missing or not taught yet, but not wrong`() {
        assertNull(parseConfig(SAMPLE_CONFIG).roomLight)
        fun with(light: String): DeviceConfig {
            val display = JsonObject((SAMPLE_CONFIG["display"] as JsonObject) + mapOf("light" to Json.parseToJsonElement(light)))
            return parseConfig(JsonObject(SAMPLE_CONFIG + mapOf("display" to display)))
        }
        assertEquals(0.0 to 22.5, with("""{"follow":true,"darkLux":0,"brightLux":22.5}""").roomLight)
        assertNull(with("""{"follow":false,"darkLux":0,"brightLux":22}""").roomLight)
        assertNull(with("""{"follow":true,"darkLux":null,"brightLux":22}""").roomLight)
        val issues = runCatching { with("""{"follow":true,"darkLux":-1,"brightLux":null}""") }.exceptionOrNull() as InvalidConfig
        assertEquals(listOf("/display/light/darkLux"), issues.issues.map { it.path })
    }

    @Test
    fun `the sun's settings may be missing, but not wrong`() {
        assertNull(parseConfig(SAMPLE_CONFIG).darkBrightness)
        fun with(sun: String, location: String): DeviceConfig {
            val display = JsonObject((SAMPLE_CONFIG["display"] as JsonObject) + mapOf("sun" to Json.parseToJsonElement(sun)))
            return parseConfig(JsonObject(SAMPLE_CONFIG + mapOf("display" to display, "location" to Json.parseToJsonElement(location))))
        }
        val off = with("""{"follow":false,"darkBrightness":30}""", "null")
        assertNull(off.darkBrightness)
        assertNull(off.location)
        val on = with("""{"follow":true,"darkBrightness":30}""", """{"latitude":-33.9,"longitude":151}""")
        assertEquals(30, on.darkBrightness)
        assertEquals(-33.9 to 151.0, on.location)
        val issues = runCatching { with("""{"follow":true,"darkBrightness":101}""", """{"latitude":91,"longitude":0}""") }
            .exceptionOrNull() as InvalidConfig
        assertEquals(setOf("/display/sun/darkBrightness", "/location/latitude"), issues.issues.map { it.path }.toSet())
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

    /** How far CameraX turns the picture clockwise, for a sensor built in at [sensor] degrees. */
    private fun turned(front: Boolean, sensor: Int, screen: Int, extra: Int): Int {
        val target = cameraTargetRotation(front, screen, extra)
        assertTrue(target in setOf(0, 90, 180, 270))
        return Math.floorMod(if (front) sensor + target else sensor - target, 360)
    }

    @Test
    fun `a camera's picture turns with the screen, and its own rotation stays on top of that`() {
        for (extra in listOf(0, 90, 180, 270)) {
            // The rear camera's picture turns back as far as the screen turned, the front one's along.
            assertEquals(
                listOf(90, 0, 270, 180).map { (it + extra) % 360 },
                listOf(0, 90, 180, 270).map { turned(front = false, sensor = 90, screen = it, extra = extra) }
            )
            assertEquals(
                listOf(270, 0, 90, 180).map { (it + extra) % 360 },
                listOf(0, 90, 180, 270).map { turned(front = true, sensor = 270, screen = it, extra = extra) }
            )
        }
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
