package com.thomassidor.panelkeeper.core

import java.time.ZoneId
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull

data class ScheduleEntry(val from: String, val to: String, val brightness: Int)

/** The parts of the device config Android uses (packages/protocol `DeviceConfig`). */
data class DeviceConfig(
    val name: String,
    val url: String,
    val reloadOnErrorS: Int,
    val zoom: Double,
    val userAgentSuffix: String,
    val brightness: Int,
    val screenTimeoutS: Int,
    val schedule: List<ScheduleEntry>,
    val wakeOnTouch: Boolean,
    /** `true`: the panel really goes off. `false`: black overlay, so a touch wakes it. */
    val panelOff: Boolean,
    val timezone: ZoneId,
    val osWindowFrom: String,
    val osWindowTo: String,
    val hiddenPackages: List<String>,
    val statusBar: Boolean,
    val maintenancePin: String?,
    /** Degrees the picture is turned clockwise from the panel's natural orientation; null = auto-rotate. */
    val rotation: Int?,
    /** Degrees each camera's picture is turned clockwise, by camera id; a missing one isn't turned. */
    val cameraRotations: Map<String, Int> = emptyMap(),
    /** The brightness when it is dark outside (`display.sun`); null = don't follow the sun. */
    val darkBrightness: Int? = null,
    /** Latitude and longitude in degrees. */
    val location: Pair<Double, Double>? = null,
    /** The sensor's lux in this room with the lights off and on (`display.light`); null = ignore it. */
    val roomLight: Pair<Double, Double>? = null,
    val telemetryIntervalS: Int
)

data class Issue(val path: String, val message: String)

class InvalidConfig(val issues: List<Issue>) : Exception(issues.joinToString("; ") { "${it.path}: ${it.message}" })

/** Reads a config, or throws [InvalidConfig] with every problem in it. */
fun parseConfig(root: JsonObject): DeviceConfig {
    val issues = mutableListOf<Issue>()

    fun <T : Any> read(path: String, fallback: T, what: String, parse: (JsonElement) -> T?): T {
        var el: JsonElement? = root
        for (key in path.trim('/').split('/')) el = (el as? JsonObject)?.get(key)
        return el?.let(parse) ?: fallback.also { issues += Issue(path, "expected $what") }
    }

    fun prim(el: JsonElement) = (el as? JsonPrimitive)?.takeIf { it !is JsonNull }
    fun str(el: JsonElement) = prim(el)?.takeIf { it.isString }?.content
    fun num(el: JsonElement) = prim(el)?.takeIf { !it.isString }

    fun string(path: String) = read(path, "", "a string", ::str)
    fun bool(path: String) = read(path, false, "true or false") { num(it)?.booleanOrNull }
    fun int(path: String, range: IntRange) =
        read(path, 0, "a whole number from ${range.first} to ${range.last}") { el -> num(el)?.intOrNull?.takeIf { it in range } }
    fun time(path: String) = read(path, "00:00", "a time, HH:MM") { el -> str(el)?.takeIf(CLOCK::matches) }

    val config = DeviceConfig(
        name = string("/name"),
        url = string("/kiosk/url"),
        reloadOnErrorS = int("/kiosk/reloadOnErrorS", 0..Int.MAX_VALUE),
        zoom = read("/kiosk/zoom", 1.0, "a number from 0.25 to 5") { el -> num(el)?.doubleOrNull?.takeIf { it in 0.25..5.0 } },
        userAgentSuffix = string("/kiosk/userAgentSuffix"),
        brightness = int("/display/brightness", 0..100),
        screenTimeoutS = int("/display/screenTimeoutS", 0..Int.MAX_VALUE),
        schedule = read("/display/schedule", emptyList(), "a list of { from, to, brightness }") { el ->
            (el as? JsonArray)?.map { entry ->
                val o = entry as? JsonObject ?: return@read null
                ScheduleEntry(
                    from = o["from"]?.let(::str)?.takeIf(CLOCK::matches) ?: return@read null,
                    to = o["to"]?.let(::str)?.takeIf(CLOCK::matches) ?: return@read null,
                    brightness = o["brightness"]?.let(::num)?.intOrNull?.takeIf { it in 0..100 } ?: return@read null
                )
            }
        },
        wakeOnTouch = bool("/display/wakeOnTouch"),
        panelOff =
        read("/display/offMode", "black", "\"black\" or \"off\"") { el -> str(el)?.takeIf { it == "black" || it == "off" } } == "off",
        timezone = read("/timezone", ZoneId.of("UTC"), "a timezone") { el -> str(el)?.let { runCatching { ZoneId.of(it) }.getOrNull() } },
        osWindowFrom = time("/updates/osWindow/from"),
        osWindowTo = time("/updates/osWindow/to"),
        hiddenPackages = read("/android/hiddenPackages", emptyList(), "a list of strings") { el ->
            (el as? JsonArray)?.map { str(it) ?: return@read null }
        },
        statusBar = bool("/android/statusBar"),
        maintenancePin = read("/android/maintenancePin", "", "a string or null") { el ->
            if (el is JsonNull) "" else str(el)
        }.ifEmpty { null },
        // Missing from controllers older than the field (docs/02-protocol.md Decision 15): auto.
        rotation = ROTATIONS.getValue(
            if ((root["android"] as? JsonObject)?.containsKey("rotation") != true) {
                "auto"
            } else {
                read("/android/rotation", "auto", ROTATION_CHOICES) { el -> str(el)?.takeIf(ROTATIONS::containsKey) }
            }
        ),
        // Optional: missing from controllers older than the section.
        cameraRotations = if (root["cameras"] == null) {
            emptyMap()
        } else {
            read("/cameras", emptyMap(), "{ <camera id>: { rotation: $CAMERA_ROTATION_CHOICES } }") { el ->
                (el as? JsonObject)?.mapValues { (_, camera) ->
                    val r = (camera as? JsonObject)?.get("rotation")?.let(::str)
                    ROTATIONS[r]?.takeIf { r != "auto" } ?: return@read null
                }
            }
        },
        // Optional, both: missing from controllers older than them (docs/02-protocol.md Decision 21).
        darkBrightness = if ((root["display"] as? JsonObject)?.get("sun") == null) {
            null
        } else {
            int("/display/sun/darkBrightness", 0..100).takeIf { bool("/display/sun/follow") }
        },
        location = if (root["location"].let { it == null || it is JsonNull }) {
            null
        } else {
            fun degrees(key: String, max: Double) =
                read("/location/$key", 0.0, "a number from -$max to $max") { el -> num(el)?.doubleOrNull?.takeIf { it in -max..max } }
            degrees("latitude", 90.0) to degrees("longitude", 180.0)
        },
        // Optional too (Decision 22).
        roomLight = if ((root["display"] as? JsonObject)?.get("light") == null) {
            null
        } else {
            fun lux(key: String) = read("/display/light/$key", -1.0, "a number from 0, or null") { el ->
                if (el is JsonNull) -1.0 else num(el)?.doubleOrNull?.takeIf { it >= 0 }
            }
            val levels = lux("darkLux") to lux("brightLux")
            levels.takeIf { bool("/display/light/follow") && it.first >= 0 && it.second >= 0 }
        },
        telemetryIntervalS = int("/telemetryIntervalS", 10..Int.MAX_VALUE)
    )
    if (issues.isNotEmpty()) throw InvalidConfig(issues)
    return config
}

private val ROTATIONS = mapOf("auto" to null, "normal" to 0, "90" to 90, "180" to 180, "270" to 270)
private const val ROTATION_CHOICES = "\"auto\", \"normal\", \"90\", \"180\" or \"270\""
private const val CAMERA_ROTATION_CHOICES = "\"normal\", \"90\", \"180\" or \"270\""

/** The four fixed orientations Android can lock an activity to. */
enum class Orientation { LANDSCAPE, PORTRAIT, REVERSE_LANDSCAPE, REVERSE_PORTRAIT }

/**
 * The orientation that shows the picture turned [rotation] degrees clockwise on a panel whose
 * natural orientation is landscape or not. Matches `Display.getRotation()`: `ROTATION_90` is the
 * tablet turned counter-clockwise, so the picture is turned clockwise on the panel.
 */
fun orientationFor(rotation: Int, naturalLandscape: Boolean): Orientation {
    // Clockwise from landscape: landscape, reverse portrait, reverse landscape, portrait.
    val clockwise = listOf(Orientation.LANDSCAPE, Orientation.REVERSE_PORTRAIT, Orientation.REVERSE_LANDSCAPE, Orientation.PORTRAIT)
    val start = if (naturalLandscape) 0 else 3
    return clockwise[Math.floorMod(start + rotation / 90, 4)]
}

private val CLOCK = Regex("^([01][0-9]|2[0-3]):[0-5][0-9]$")

/**
 * The target rotation, in degrees, that CameraX needs for an upright picture on a screen turned
 * [screen] degrees, with the camera's own [extra] turn clockwise. CameraX turns a picture by
 * (sensor - target) for a rear camera and (sensor + target) for a front one, both clockwise, so
 * turning it r further clockwise is target - r or target + r.
 */
fun cameraTargetRotation(front: Boolean, screen: Int, extra: Int): Int =
    Math.floorMod(if (front) screen + extra else screen - extra, 360)
