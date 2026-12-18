package com.thomassidor.panelkeeper.core

/** Reports a specific `result.error.code`; any other exception becomes `failed`. */
class CommandError(val code: String, message: String) : Exception(message)

data class Hardware(val manufacturer: String?, val model: String?, val serial: String?)

data class CameraInfo(val id: String, val label: String, val maxWidth: Int)

/** What the device is, sent in `hello` and at enrollment. */
data class Identity(
    val agentVersion: String,
    val os: String,
    val hardware: Hardware,
    val capabilities: List<String>,
    val cameras: List<CameraInfo>,
    val display: Pair<Int, Int>?
)

data class CaptureOptions(val maxWidth: Int, val quality: Int, val cameraId: String?)

/** Keys `input.key` can press by name (protocol §5), as in the DOM's `KeyboardEvent.key`. */
val INPUT_KEYS = setOf(
    "Enter", "Backspace", "Delete", "Tab", "Escape",
    "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End", "PageUp", "PageDown"
)

/** What `input.key` asks for: a named key from [INPUT_KEYS], or text. */
sealed interface KeyInput {
    data class Named(val key: String) : KeyInput

    data class Text(val text: String) : KeyInput
}

/**
 * The hardware half of the agent; [Agent] owns the protocol. Methods may block, and are never
 * called on Android's main thread.
 */
interface Driver {
    fun identity(): Identity

    /** Fresh `battery`, `network` and `system` sections of the state. */
    fun telemetry(): Map<String, Map<String, Any?>>

    /** The light on the tablet in lux, or null without a sensor (or before its first reading). */
    val lightLux: Double? get() = null

    /** Platform settings, before [Agent] applies brightness, power and URL. */
    fun applyConfig(config: DeviceConfig)

    fun setBrightness(value: Int)

    fun setPower(on: Boolean)

    fun navigate(url: String)

    fun reload(hard: Boolean)

    fun clearCache()

    /** Leaves the kiosk for a while; returns the ISO end time. */
    fun maintenance(minutes: Int): String

    /** Whether maintenance mode is on, however it was started. The screen timeout waits meanwhile. */
    val inMaintenance: Boolean get() = false

    /** One JPEG. */
    fun capture(source: MediaSource, options: CaptureOptions): ByteArray

    /**
     * Starts producing JPEGs, or H.264 pictures (protocol §6); the returned handle stops it. [onEnd]
     * reports an unplanned end.
     */
    fun openStream(
        source: MediaSource,
        options: CaptureOptions,
        fps: Int,
        codec: Codec,
        onFrame: (data: ByteArray, capturedAt: Long) -> Unit,
        onEnd: (why: String) -> Unit
    ): AutoCloseable

    /**
     * `input.touch` on the kiosk (capability `input`, protocol Decision 17): one finger; [action] is
     * down, move or up, and [x] and [y] are fractions of the screen picture.
     */
    fun touch(action: String, x: Double, y: Double): Unit = throw CommandError("not_supported", "no remote touch")

    /** `input.key` on the kiosk: a named key, or text typed into whatever has focus. */
    fun key(input: KeyInput): Unit = throw CommandError("not_supported", "no remote keys")

    /** Called after the result was sent. */
    fun reboot()

    /** Called after the result was sent. */
    fun restartAgent()

    /**
     * Installs a downloaded update of this app, which ends this process if it works. Called after
     * the result was sent. [onFailed] reports a failure, now or later, with Android's reason.
     */
    fun installUpdate(apk: java.io.File, version: String, onFailed: (String) -> Unit)
}
