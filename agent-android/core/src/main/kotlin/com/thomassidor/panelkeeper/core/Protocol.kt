package com.thomassidor.panelkeeper.core

import java.nio.ByteBuffer
import java.security.SecureRandom
import java.time.Instant
import java.time.ZonedDateTime
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToLong
import kotlin.random.Random
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject

// The Kotlin mirror of packages/protocol (docs/02-protocol.md). Keep the two in step.

const val PROTOCOL_VERSION = 1
const val MAX_BUFFERED_BYTES = 1024L * 1024

/** For H.264, where 1 MB would be many seconds of video. */
const val MAX_BUFFERED_VIDEO_BYTES = 256L * 1024
const val DEFAULT_MAX_WIDTH = 1280
const val DEFAULT_QUALITY = 70

object CloseCode {
    const val AUTH_FAILED = 4003
    const val REPLACED = 4009
    const val PROTOCOL_UNSUPPORTED = 4010
}

/** Protocol timings in milliseconds; tests shorten them. */
data class Timing(
    val backoffInitialMs: Long = 1_000,
    val backoffMaxMs: Long = 60_000,
    val authFailedRetryMs: Long = 15 * 60_000,
    val protocolUnsupportedRetryMs: Long = 60 * 60_000,
    val statePatchDebounceMs: Long = 250,
    val fullStateIntervalMs: Long = 5 * 60_000,
    val touchThrottleMs: Long = 10_000,
    val streamKeepaliveTimeoutMs: Long = 15_000,
    val streamCheckMs: Long = 1_000,
    val scheduleTickMs: Long = 30_000
)

/** Reconnect delay for a 0-based attempt: 1 s, 2 s, 4 s … capped at 60 s, ±20 % jitter. */
fun backoffDelayMs(attempt: Int, timing: Timing = Timing(), random: () -> Double = Random::nextDouble): Long {
    val base = min(timing.backoffInitialMs * 2.0.pow(attempt.coerceIn(0, 30)), timing.backoffMaxMs.toDouble())
    return (base * (1 + (random() * 2 - 1) * 0.2)).roundToLong()
}

private const val CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
private val secureRandom = SecureRandom()

/** 16 random characters, as they fit the id field of a media frame. */
fun mediaId(): String {
    val bytes = ByteArray(16).also(secureRandom::nextBytes)
    return String(CharArray(16) { CROCKFORD[bytes[it].toInt() and 31] })
}

val MEDIA_ID_PATTERN = Regex("^[0-9A-Za-z_-]{1,16}$")
val SHA256_HEX = Regex("^[0-9a-f]{64}$")

enum class Codec { JPEG, H264 }

enum class MediaSource(val frameKind: Int) { SCREEN(1), CAMERA(2) }

/** Protocol §6: kind, id padded to 16 bytes, capture time, picture. */
fun encodeMediaFrame(source: MediaSource, id: String, capturedAt: Long, picture: ByteArray): ByteArray {
    val idBytes = id.toByteArray(Charsets.US_ASCII)
    require(idBytes.size in 1..16) { "media id must be 1–16 ASCII bytes: $id" }
    return ByteBuffer.allocate(25 + picture.size)
        .put(source.frameKind.toByte())
        .put(idBytes.copyOf(16))
        .putLong(capturedAt)
        .put(picture)
        .array()
}

/** A message with the required envelope fields. */
fun message(type: String, fields: Map<String, JsonElement>): JsonObject = buildJsonObject {
    put("v", JsonPrimitive(PROTOCOL_VERSION))
    put("ts", JsonPrimitive(Instant.now().toString()))
    put("type", JsonPrimitive(type))
    fields.forEach { (k, v) -> put(k, v) }
}

fun json(value: Any?): JsonElement = when (value) {
    null -> JsonNull
    is JsonElement -> value
    is String -> JsonPrimitive(value)
    is Number -> JsonPrimitive(value)
    is Boolean -> JsonPrimitive(value)
    is Map<*, *> -> JsonObject(value.entries.associate { (k, v) -> k as String to json(v) })
    is Iterable<*> -> kotlinx.serialization.json.JsonArray(value.map(::json))
    else -> throw IllegalArgumentException("can't send a ${value::class}")
}

// ---------------------------------------------------------------- state

/** A full state with every value unknown. */
fun emptyState(): JsonObject = json(
    mapOf(
        "screen" to mapOf("on" to null, "brightness" to null, "lightLux" to null),
        "kiosk" to mapOf("url" to null, "title" to null, "loaded" to null, "lastError" to null),
        "battery" to mapOf("level" to null, "charging" to null, "health" to null, "temperatureC" to null),
        "network" to mapOf("ip" to null, "ssid" to null, "rssiDbm" to null),
        "system" to mapOf("uptimeS" to null, "cpuTempC" to null, "memFreeMb" to null, "storageFreeMb" to null),
        "configVersion" to null,
        "lastInteractionAt" to null
    )
) as JsonObject

/** Deep-merges a patch into a state, as the receiver of `state.patch` does. */
fun mergeState(state: JsonObject, patch: JsonObject): JsonObject = JsonObject(
    state + patch.mapValues { (k, v) ->
        val old = state[k]
        if (v is JsonObject && old is JsonObject) JsonObject(old + v) else v
    }
)

/** The smallest patch that turns [prev] into [next], or null if nothing changed. */
fun diffState(prev: JsonObject, next: JsonObject): JsonObject? {
    val patch = buildMap<String, JsonElement> {
        for ((key, b) in next) {
            val a = prev[key]
            if (a == b) continue
            put(key, if (a is JsonObject && b is JsonObject) JsonObject(b.filter { (k, v) -> a[k] != v }) else b)
        }
    }
    return if (patch.isEmpty()) null else JsonObject(patch)
}

// ---------------------------------------------------------------- light

/** Lux as `screen.lightLux` reports it: one decimal below 10, whole numbers above. */
fun roundLux(lux: Double): Double = lux.coerceAtLeast(0.0).let { if (it < 10) Math.round(it * 10) / 10.0 else Math.round(it).toDouble() }

/** Whether a new reading is worth a patch: at least 1 lux and 10 % from the one last reported. */
fun lightChanged(reported: Double?, now: Double?): Boolean =
    if (reported == null || now == null) reported != now else Math.abs(now - reported) >= maxOf(1.0, reported * 0.1)

// ---------------------------------------------------------------- brightness schedule

/** Minutes since midnight of an `HH:MM` time, as the config holds them. */
fun minutesOfDay(hhmm: String) = hhmm.substring(0, 2).toInt() * 60 + hhmm.substring(3, 5).toInt()

/** True if [now] falls in [from, to). Windows may cross midnight; from == to means never. */
fun inWindow(now: Int, from: String, to: String): Boolean {
    val a = minutesOfDay(from)
    val b = minutesOfDay(to)
    return if (a <= b) now in a until b else now >= a || now < b
}

/** The brightness the config asks for at [now], which must be in the config's timezone. */
fun scheduledBrightness(config: DeviceConfig, now: ZonedDateTime = ZonedDateTime.now(config.timezone)): Int {
    val m = now.hour * 60 + now.minute
    return config.schedule.firstOrNull { inWindow(m, it.from, it.to) }?.brightness ?: config.brightness
}
