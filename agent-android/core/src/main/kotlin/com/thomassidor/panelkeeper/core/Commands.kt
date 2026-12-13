package com.thomassidor.panelkeeper.core

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull

/** Typed access to `cmd.params`; anything off the catalogue (protocol §5) is `invalid_params`. */
class Params(private val json: JsonObject) {
    private fun prim(key: String): JsonPrimitive? {
        val el = json[key] ?: return null
        if (el !is JsonPrimitive || el is JsonNull) bad(key)
        return el
    }

    fun stringOrNull(key: String): String? = prim(key)?.let { if (it.isString) it.contentOrNull else bad(key) }

    fun string(key: String): String = stringOrNull(key)?.ifEmpty { null } ?: bad(key)

    fun intOrNull(key: String, range: IntRange): Int? =
        prim(key)?.let { p -> p.takeIf { !it.isString }?.intOrNull?.takeIf { it in range } ?: bad(key) }

    fun int(key: String, range: IntRange): Int = intOrNull(key, range) ?: bad(key)

    fun boolOrNull(key: String): Boolean? =
        prim(key)?.let { p -> p.takeIf { !it.isString }?.booleanOrNull ?: bad(key) }

    fun bool(key: String): Boolean = boolOrNull(key) ?: bad(key)

    /** A number from 0 to 1, for a point on the screen. */
    fun fraction(key: String): Double =
        prim(key)?.takeIf { !it.isString }?.doubleOrNull?.takeIf { it in 0.0..1.0 } ?: bad(key)

    fun touchAction(): String = string("action").takeIf { it in TOUCH_ACTIONS } ?: bad("action")

    /** Either `key` or `text`, never both. */
    fun keyInput(): KeyInput {
        val key = stringOrNull("key")
        val text = stringOrNull("text")
        return when {
            key != null && text == null -> KeyInput.Named(key.takeIf { it in INPUT_KEYS } ?: bad("key"))
            text != null && key == null ->
                KeyInput.Text(text.takeIf { it.isNotEmpty() && it.codePointCount(0, it.length) <= 1000 } ?: bad("text"))
            else -> throw CommandError("invalid_params", "give either key or text")
        }
    }

    fun streamId(): String = string("streamId").also { if (!MEDIA_ID_PATTERN.matches(it)) bad("streamId") }

    fun capture() = CaptureOptions(
        maxWidth = intOrNull("maxWidth", 16..7680) ?: DEFAULT_MAX_WIDTH,
        quality = intOrNull("quality", 1..100) ?: DEFAULT_QUALITY,
        cameraId = stringOrNull("cameraId")
    )

    fun codec(): Codec = when (stringOrNull("codec")) {
        null, "jpeg" -> Codec.JPEG
        "h264" -> Codec.H264
        else -> bad("codec")
    }

    private fun bad(key: String): Nothing = throw CommandError("invalid_params", "/$key is missing or not valid")
}

private val TOUCH_ACTIONS = setOf("down", "move", "up")

/** The capability each command needs (protocol §5); null = always available. */
val COMMAND_CAPABILITIES: Map<String, String?> = mapOf(
    "display.setBrightness" to "display.brightness",
    "display.setPower" to "display.power",
    "kiosk.loadUrl" to "kiosk",
    "kiosk.reload" to "kiosk",
    "kiosk.clearCache" to "kiosk",
    "kiosk.maintenance" to "kiosk.maintenance",
    "screen.capture" to "screen.capture",
    "screen.stream.start" to "screen.stream",
    "screen.stream.stop" to "screen.stream",
    "camera.snapshot" to "camera",
    "camera.stream.start" to "camera",
    "camera.stream.stop" to "camera",
    "input.touch" to "input",
    "input.key" to "input",
    "device.reboot" to "device.reboot",
    "agent.restart" to null,
    "agent.update" to "agent.update",
    "logs.tail" to null
)
