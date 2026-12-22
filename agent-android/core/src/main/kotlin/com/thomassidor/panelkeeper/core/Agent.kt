package com.thomassidor.panelkeeper.core

import java.io.File
import java.io.IOException
import java.security.DigestInputStream
import java.security.MessageDigest
import java.time.Instant
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString

/** What enrollment gives a panel. The answer's artifactPublicKey isn't kept: Android checks an update by the APK's own signature. */
data class Credentials(val deviceId: String, val deviceSecret: String, val wsUrl: String) {
    /** The `Authorization` header for the controller's WebSocket and downloads. */
    val authorization: String get() = "Bearer $deviceId:$deviceSecret"
}

enum class Status { CONNECTING, CONNECTED, ENROLL_FAILED, NOT_REGISTERED, UPDATE_REQUIRED, REPLACED }

/** What the app around the agent needs to hear. Called on agent threads. */
interface AgentListener {
    /** Store these: the enrollment token is spent. */
    fun onEnrolled(credentials: Credentials) {}

    /** Store this, to boot into it while offline. */
    fun onConfig(config: JsonObject, version: Int) {}

    fun onStatus(status: Status, detail: String) {}

    fun onLog(line: String) {}
}

class AgentOptions(
    val controllerUrl: String,
    val name: String,
    val enrollmentToken: String? = null,
    val credentials: Credentials? = null,
    /** The last config applied, restored before the controller is reachable. */
    val config: Pair<JsonObject, Int>? = null,
    val timing: Timing = Timing(),
    /**
     * Talk to a controller over plain HTTP. Only for tests and debug builds: the app allows
     * plain HTTP for kiosk pages, so this is what keeps the controller connection encrypted.
     */
    val allowPlainHttp: Boolean = false,
    /** Where updates are downloaded to; null if this agent can't update itself. */
    val updateDir: File? = null
)

/**
 * The protocol half of the agent (docs/02-protocol.md), a port of packages/agent-core:
 * enrollment, connection, state, config, commands, streams and the local schedules.
 *
 * Threads: [loop] owns the timers and the connection and never blocks for long. [work] runs
 * config and commands one after another. [media] starts and stops streams, and [power] turns the
 * screen on for a touch, so they don't wait behind commands. Fields are guarded by [lock], which
 * is never held while calling the driver; [powerLock] keeps the screen's power in step with the
 * state.
 */
class Agent(private val driver: Driver, private val options: AgentOptions, private val listener: AgentListener) {
    private val timing = options.timing
    private val lock = Any()
    private val loop: ScheduledExecutorService = Executors.newSingleThreadScheduledExecutor { Thread(it, "pk-loop") }
    private val work: ExecutorService = Executors.newSingleThreadExecutor { Thread(it, "pk-work") }
    private val media: ExecutorService = Executors.newSingleThreadExecutor { Thread(it, "pk-media") }
    private val updates: ExecutorService = Executors.newSingleThreadExecutor { Thread(it, "pk-update") }
    private val power: ExecutorService = Executors.newSingleThreadExecutor { Thread(it, "pk-power") }
    private val powerLock = Any()

    // The controller pings too, but only our own pings tell us that the connection is dead.
    // Never follow a redirect: every request carries the setup code or this device's secret, and
    // the HTTPS check only sees the first request, not where a redirect leads.
    private val http = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .apply {
            if (!options.allowPlainHttp) {
                addInterceptor { chain ->
                    // WebSocket requests arrive here as https:// for wss://.
                    if (!chain.request().url.isHttps) throw IOException("the controller must use HTTPS")
                    chain.proceed(chain.request())
                }
            }
        }.build()

    private val downloads = http.newBuilder().callTimeout(10, TimeUnit.MINUTES).build()
    private val updating = AtomicBoolean(false)

    private var credentials = options.credentials
    private var stopped = false
    private var ws: WebSocket? = null
    private var open = false
    private var state = emptyState()
    private var lastSent: JsonObject? = null
    private var config: DeviceConfig? = null
    private val brightness = BrightnessFollower()

    /** Why the brightness couldn't be set, while that lasts: it is tried, but logged only once. */
    @Volatile private var brightnessTrouble: String? = null
    private var lastLight: Double? = null
    private var lastInteraction = System.currentTimeMillis()
    private var lastTouchEvent = 0L
    private var patchTimer: ScheduledFuture<*>? = null
    private var telemetryTimer: ScheduledFuture<*>? = null
    private var telemetryIntervalS = 0
    private val streams = HashMap<String, Stream>()
    private val logLines = ArrayDeque<String>()
    private var unreportedFailure: Map<String, String>? = null

    // Not guarded by [lock]: [work] and OkHttp's threads set it, [loop] reads it.
    @Volatile
    private var identity: Identity? = null

    // [loop] counts tries; a message from the controller, on OkHttp's thread, starts again at 0.
    @Volatile
    private var attempt = 0

    private class Stream(var lastKeepalive: Long) {
        var handle: AutoCloseable? = null
    }

    fun start() {
        submit(work) {
            identity = driver.identity()
            options.config?.let { (json, version) -> applyConfig(json, version, report = false) }
            refreshTelemetry()
            refreshLight()
            rescheduleTelemetry()
            submit(loop) { enrollOrConnect() }
        }
        every(timing.fullStateIntervalMs) { sendFullState() }
        every(timing.streamCheckMs) { checkStreams() }
        every(timing.scheduleTickMs) { submit(work) { scheduleTick() } }
    }

    fun stop() {
        val socket = synchronized(lock) {
            stopped = true
            open = false
            ws.also { ws = null }
        }
        socket?.close(1000, "stopping")
        stopAllStreams("stopping")
        listOf(loop, work, media, updates, power).forEach { it.shutdown() }
        http.dispatcher.executorService.shutdown()
    }

    /** Reconnects now instead of waiting out the backoff, e.g. when Wi-Fi comes back. */
    fun reconnectNow() = submit(loop) {
        val waiting = synchronized(lock) { ws == null && retry?.cancel(false) == true }
        if (waiting) enrollOrConnect()
    }

    /** The user touched the screen. Returns whether the touch is waking it up. */
    fun touch(): Boolean {
        val now = System.currentTimeMillis()
        val (wake, sendEvent) = synchronized(lock) {
            lastInteraction = now
            val send = now - lastTouchEvent >= timing.touchThrottleMs
            if (send) lastTouchEvent = now
            (screenOn() == false && config?.wakeOnTouch == true) to send
        }
        update(mapOf("lastInteractionAt" to Instant.ofEpochMilli(now).toString()))
        // Not behind the commands: a camera snapshot would keep the screen black for seconds.
        if (wake) submit(power) { runCatching { setPower(true) } }
        if (sendEvent) event("touch", emptyMap())
        return wake
    }

    /** The screen was switched on at the tablet, or should be; catch up with it. */
    fun turnScreenOn() = submit(power) { setPower(true) }

    fun event(name: String, data: Map<String, Any?>) {
        send("event", mapOf("event" to name, "data" to data))
    }

    /** Merges a patch into the state; a debounced `state.patch` follows. */
    fun update(patch: Map<String, Any?>) = synchronized(lock) {
        state = mergeState(state, json(patch) as JsonObject)
        if (open && patchTimer == null) patchTimer = later(timing.statePatchDebounceMs) { sendPatch() }
    }

    fun log(line: String) {
        synchronized(lock) {
            logLines.addLast("${Instant.now()} $line")
            if (logLines.size > 1000) logLines.removeFirst()
        }
        listener.onLog(line)
    }

    val activeStreams: Set<String> get() = synchronized(lock) { streams.keys.toSet() }

    val currentState: JsonObject get() = synchronized(lock) { state }

    // ------------------------------------------------------------ enrollment and connection

    private var retry: ScheduledFuture<*>? = null

    private fun enrollOrConnect() {
        if (synchronized(lock) { stopped }) return
        if (credentials == null && !enroll()) return
        connect()
    }

    private fun retryIn(ms: Long) {
        synchronized(lock) { retry = later(ms) { enrollOrConnect() } }
    }

    private fun backoff() = backoffDelayMs(attempt++, timing)

    /** Trades the enrollment token for credentials. On failure, schedules another try. */
    private fun enroll(): Boolean {
        val token = options.enrollmentToken
        if (token == null) {
            status(Status.ENROLL_FAILED, "no enrollment token")
            return false
        }
        try {
            val id = checkNotNull(identity)
            val body = json(
                mapOf(
                    "enrollmentToken" to token,
                    "platform" to "android",
                    "hardware" to mapOf(
                        "manufacturer" to id.hardware.manufacturer,
                        "model" to id.hardware.model,
                        "serial" to id.hardware.serial
                    ),
                    "agentVersion" to id.agentVersion,
                    "name" to options.name
                )
            )
            val request = Request.Builder()
                .url(options.controllerUrl.trimEnd('/') + "/agent/enroll")
                .post(body.toString().toRequestBody("application/json".toMediaType()))
                .build()
            http.newCall(request).execute().use { res ->
                val json = runCatching { Json.parseToJsonElement(res.body.string()) as JsonObject }.getOrNull()
                if (res.code != 201) {
                    val error = json?.get("error") as? JsonObject
                    val reason = error?.text("message") ?: "HTTP ${res.code}"
                    // A bad token stays bad; the rest may pass.
                    if (res.code == 401 || res.code == 410) throw Refused(reason)
                    error(reason)
                }
                fun field(key: String) = json?.text(key) ?: error("the controller's answer has no $key")
                credentials = Credentials(field("deviceId"), field("deviceSecret"), field("wsUrl"))
            }
            attempt = 0
            // Stopped meanwhile, for another setup code: what's saved is that one's.
            if (synchronized(lock) { stopped }) return false
            log("enrolled as ${credentials!!.deviceId}")
            listener.onEnrolled(credentials!!)
            return true
        } catch (e: Exception) {
            log("enrollment failed: ${e.message}")
            status(Status.ENROLL_FAILED, e.message ?: e.toString())
            retryIn(if (e is Refused) timing.authFailedRetryMs else backoff())
            return false
        }
    }

    private class Refused(message: String) : Exception(message)

    private fun connect() {
        val creds = credentials ?: return
        status(Status.CONNECTING, "")
        val request = Request.Builder().url(creds.wsUrl)
            .header("Authorization", creds.authorization).build()
        // The listener can fire before `ws` is set, so it waits for the lock.
        synchronized(lock) {
            if (!stopped) ws = http.newWebSocket(request, Listener())
        }
    }

    private inner class Listener : WebSocketListener() {
        private fun current(webSocket: WebSocket) = synchronized(lock) { ws === webSocket }

        override fun onOpen(webSocket: WebSocket, response: Response) {
            if (!current(webSocket)) return
            identity = runCatching { driver.identity() }.getOrNull() ?: identity
            synchronized(lock) {
                if (ws !== webSocket) return
                open = true
                sendHello()
                sendFullState()
                unreportedFailure?.let { event("agent.updateFailed", it) }
                unreportedFailure = null
            }
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            if (!current(webSocket)) return
            // A refused device gets no message, so this proves that we are let in.
            attempt = 0
            status(Status.CONNECTED, "")
            onText(text)
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            webSocket.close(1000, null)
            onGone(webSocket, code, reason)
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
            onGone(webSocket, 1006, t.message ?: t.toString())
    }

    private fun onGone(webSocket: WebSocket, code: Int, reason: String) {
        synchronized(lock) {
            if (ws !== webSocket) return
            ws = null
            open = false
            patchTimer?.cancel(false)
            patchTimer = null
        }
        stopAllStreams("disconnected")
        log("disconnected ($code $reason)")
        when (code) {
            CloseCode.AUTH_FAILED -> {
                status(Status.NOT_REGISTERED, reason)
                retryIn(timing.authFailedRetryMs)
            }
            CloseCode.REPLACED -> status(Status.REPLACED, reason)
            CloseCode.PROTOCOL_UNSUPPORTED -> {
                status(Status.UPDATE_REQUIRED, reason)
                retryIn(timing.protocolUnsupportedRetryMs)
            }
            else -> {
                status(Status.CONNECTING, reason)
                retryIn(backoff())
            }
        }
    }

    private var lastStatus: Pair<Status, String>? = null

    private fun status(status: Status, detail: String) {
        synchronized(lock) {
            // Refused until the controller lets it in again: trying to connect says nothing new.
            val refused = lastStatus?.first == Status.NOT_REGISTERED || lastStatus?.first == Status.UPDATE_REQUIRED
            if (refused && status == Status.CONNECTING) return
            if (lastStatus == status to detail) return
            lastStatus = status to detail
        }
        listener.onStatus(status, detail)
    }

    // ------------------------------------------------------------ outgoing

    private fun send(type: String, fields: Map<String, Any?>) {
        synchronized(lock) {
            if (open) ws?.send(message(type, fields.mapValues { json(it.value) }).toString())
        }
    }

    private fun sendHello() {
        val id = identity ?: return
        send(
            "hello",
            mapOf(
                "deviceId" to credentials!!.deviceId,
                "agentVersion" to id.agentVersion,
                "protocol" to PROTOCOL_VERSION,
                "platform" to "android",
                "os" to id.os,
                "capabilities" to id.capabilities,
                "cameras" to id.cameras.map { mapOf("id" to it.id, "label" to it.label, "maxWidth" to it.maxWidth) },
                "display" to id.display?.let { (w, h) -> mapOf("width" to w, "height" to h) }
            )
        )
    }

    private fun sendFullState() = synchronized(lock) {
        if (!open) return@synchronized
        patchTimer?.cancel(false)
        patchTimer = null
        send("state", mapOf("state" to state))
        lastSent = state
    }

    private fun sendPatch() = synchronized(lock) {
        patchTimer = null
        val patch = lastSent?.let { diffState(it, state) } ?: return@synchronized
        send("state.patch", mapOf("state" to patch))
        lastSent = state
    }

    /** Sends a frame; false if it was dropped because the connection is backed up. */
    private fun sendFrame(
        source: MediaSource,
        id: String,
        picture: ByteArray,
        capturedAt: Long,
        maxBuffered: Long = MAX_BUFFERED_BYTES
    ): Boolean {
        val socket = synchronized(lock) { ws.takeIf { open } } ?: return false
        if (socket.queueSize() > maxBuffered) return false // the next frame is newer anyway
        return socket.send(encodeMediaFrame(source, id, capturedAt, picture).toByteString())
    }

    // ------------------------------------------------------------ incoming

    private fun onText(text: String) {
        val msg = runCatching { Json.parseToJsonElement(text) as JsonObject }.getOrNull()
        when (msg?.text("type")) {
            "config" -> {
                val version = msg.int("configVersion")
                val json = msg["config"] as? JsonObject
                if (version == null || json == null) return log("ignoring an invalid config message")
                submit(work) { applyConfig(json, version, report = true) }
            }
            "cmd" -> {
                val id = msg.text("id")
                val name = msg.text("name")
                val params = msg["params"] as? JsonObject
                if (id == null || name == null || params == null) return log("ignoring an invalid command")
                // Neither streams nor a long download wait behind other commands (protocol §5).
                val queue = when {
                    ".stream." in name -> media
                    name == "agent.update" -> updates
                    else -> work
                }
                submit(queue) { runCommand(id, name, Params(params)) }
            }
            "stream.keepalive" -> synchronized(lock) {
                streams[msg.text("streamId")]?.lastKeepalive = System.currentTimeMillis()
            }
            else -> log("ignoring an unknown message")
        }
    }

    private fun applyConfig(json: JsonObject, version: Int, report: Boolean) {
        val errors = mutableListOf<Issue>()
        fun attempt(path: String, action: () -> Unit) {
            try {
                action()
            } catch (e: Exception) {
                errors += Issue(path, e.message ?: e.toString())
            }
        }
        val cfg = try {
            parseConfig(json)
        } catch (e: InvalidConfig) {
            log("config v$version rejected: ${e.message}")
            if (report) sendApplied(version, e.issues)
            return
        }
        attempt("") { driver.applyConfig(cfg) }
        val previous = synchronized(lock) { config.also { config = cfg } }
        update(mapOf("configVersion" to version))
        rescheduleTelemetry()

        brightness.configured(cfg, previous)?.let { value -> attempt("/display/brightness") { setBrightness(value) } }
        if (synchronized(lock) { screenOn() } == null) attempt("/display") { setPower(true) }
        // Applying a config ends a temporary `kiosk.loadUrl`; the same URL isn't loaded again.
        val shown = synchronized(lock) { (state["kiosk"] as JsonObject).text("url") }
        if (shown != cfg.url) attempt("/kiosk/url") { driver.navigate(cfg.url) }

        log("config v$version applied${if (errors.isEmpty()) "" else " with errors: $errors"}")
        if (report) {
            listener.onConfig(json, version)
            sendApplied(version, errors)
        }
    }

    private fun sendApplied(version: Int, errors: List<Issue>) = send(
        "config.applied",
        mapOf(
            "configVersion" to version,
            "ok" to errors.isEmpty(),
            "errors" to errors.map { mapOf("path" to it.path, "message" to it.message) }
        )
    )

    private fun setBrightness(value: Int) {
        try {
            driver.setBrightness(value)
        } catch (e: Exception) {
            brightness.failed()
            throw e
        }
        brightnessTrouble = null
        update(mapOf("screen" to mapOf("brightness" to value)))
    }

    /** From [work] and [power]; one at a time, so the state ends up as the screen does. */
    private fun setPower(on: Boolean) = synchronized(powerLock) {
        driver.setPower(on)
        synchronized(lock) { if (on) lastInteraction = System.currentTimeMillis() }
        update(mapOf("screen" to mapOf("on" to on)))
    }

    private fun screenOn(): Boolean? =
        ((state["screen"] as JsonObject)["on"] as JsonPrimitive).contentOrNull?.toBooleanStrictOrNull()

    private fun runCommand(id: String, name: String, params: Params) {
        var install: (() -> Unit)? = null
        val outcome = runCatching {
            if (name !in COMMAND_CAPABILITIES) throw CommandError("not_supported", "unknown command $name")
            val capability = COMMAND_CAPABILITIES[name]
            if (capability != null && identity?.capabilities?.contains(capability) != true) {
                throw CommandError("not_supported", "$capability not available on this device")
            }
            if (name == "agent.update") {
                val (data, then) = downloadUpdate(params)
                install = then
                data
            } else {
                execute(name, params)
            }
        }
        outcome.onSuccess { send("result", mapOf("id" to id, "ok" to true, "data" to it)) }
        outcome.onFailure {
            log("$name failed: ${it.message}")
            val code = (it as? CommandError)?.code ?: "failed"
            send("result", mapOf("id" to id, "ok" to false, "error" to mapOf("code" to code, "message" to (it.message ?: it.toString()))))
        }
        if (outcome.isFailure) return
        val after: (() -> Unit)? = when (name) {
            "device.reboot" -> driver::reboot
            "agent.restart" -> driver::restartAgent
            else -> install
        }
        if (after != null) {
            Thread.sleep(200) // let the result leave first
            runCatching(after).onFailure { log("$name failed: ${it.message}") }
        }
    }

    private fun execute(name: String, p: Params): Map<String, Any?> {
        when (name) {
            "display.setBrightness" -> {
                val value = p.int("value", 0..100)
                setBrightness(value)
                brightness.byHand(value, synchronized(lock) { config })
                return mapOf("value" to value)
            }
            "display.setPower" -> {
                val on = p.bool("on")
                setPower(on)
                return mapOf("on" to on)
            }
            "kiosk.loadUrl" -> {
                val url = p.string("url")
                driver.navigate(url)
                return mapOf("url" to url)
            }
            "kiosk.reload" -> driver.reload(p.boolOrNull("hard") == true)
            "kiosk.clearCache" -> driver.clearCache()
            "kiosk.maintenance" -> return mapOf("until" to driver.maintenance(p.int("minutes", 1..60)))
            "input.touch" -> driver.touch(p.touchAction(), p.fraction("x"), p.fraction("y"))
            "input.key" -> driver.key(p.keyInput())
            "screen.capture" -> return capture(MediaSource.SCREEN, p.capture())
            "camera.snapshot" -> return capture(MediaSource.CAMERA, p.capture())
            "screen.stream.start" -> return startStream(MediaSource.SCREEN, p)
            "camera.stream.start" -> return startStream(MediaSource.CAMERA, p)
            "screen.stream.stop", "camera.stream.stop" -> stopStream(p.streamId(), "stopped by the controller")
            "logs.tail" -> {
                val lines = p.int("lines", 1..1000)
                return mapOf("lines" to synchronized(lock) { logLines.takeLast(lines) })
            }
        }
        return emptyMap()
    }

    // ------------------------------------------------------------ updates

    /**
     * Downloads an update (protocol §7) and returns the answer, and what installs it once the
     * answer is out. The signature isn't checked here: Android only installs an update that is
     * signed with this app's certificate (docs/05-agent-android.md, Decisions).
     */
    private fun downloadUpdate(p: Params): Pair<Map<String, Any?>, () -> Unit> {
        val version = p.string("version")
        val sha256 = p.string("sha256").lowercase()
        if (!SHA256_HEX.matches(sha256)) throw CommandError("invalid_params", "/sha256 is missing or not valid")
        p.string("signature")
        val url = p.string("url").toHttpUrlOrNull() ?: throw CommandError("invalid_params", "/url is missing or not valid")
        val dir = options.updateDir ?: throw CommandError("not_supported", "this agent can't update itself")
        val creds = synchronized(lock) { credentials } ?: throw CommandError("failed", "not enrolled")
        // The request carries this device's secret, so it only ever goes to its own controller.
        val controller = creds.wsUrl.replaceFirst(Regex("^ws", RegexOption.IGNORE_CASE), "http").toHttpUrlOrNull()
        if (controller == null || url.scheme != controller.scheme || url.host != controller.host || url.port != controller.port) {
            throw CommandError("invalid_params", "the update is not on this controller")
        }
        if (!updating.compareAndSet(false, true)) throw CommandError("busy", "already updating")
        val partial = File(dir, "update.apk.partial")
        val apk = File(dir, "update.apk")
        try {
            event("agent.updating", mapOf("version" to version))
            log("downloading $version")
            dir.mkdirs()
            val request = Request.Builder().url(url)
                .header("Authorization", creds.authorization).build()
            val digest = MessageDigest.getInstance("SHA-256")
            downloads.newCall(request).execute().use { res ->
                if (!res.isSuccessful) throw IOException("download failed (HTTP ${res.code})")
                DigestInputStream(res.body.byteStream(), digest).use { input ->
                    partial.outputStream().use { input.copyTo(it) }
                }
            }
            if (digest.digest().joinToString("") { "%02x".format(it) } != sha256) {
                throw CommandError("failed", "the download is damaged")
            }
            apk.delete()
            if (!partial.renameTo(apk)) throw IOException("can't keep the download")
        } catch (e: Exception) {
            partial.delete()
            updating.set(false)
            throw e
        }
        return mapOf("version" to version) to { installUpdate(apk, version) }
    }

    private fun installUpdate(apk: File, version: String) {
        log("installing $version")
        val failed = { error: String ->
            apk.delete()
            updating.set(false)
            log("update to $version failed: $error")
            val data = mapOf("version" to version, "error" to error)
            synchronized(lock) {
                if (open) event("agent.updateFailed", data) else unreportedFailure = data
            }
        }
        try {
            driver.installUpdate(apk, version, failed)
        } catch (e: Exception) {
            failed(e.message ?: e.toString())
        }
    }

    private fun capture(source: MediaSource, options: CaptureOptions): Map<String, Any?> {
        val jpeg = driver.capture(source, options)
        val id = mediaId()
        if (!sendFrame(source, id, jpeg, System.currentTimeMillis())) {
            throw CommandError("busy", "the connection is backed up")
        }
        return mapOf("mediaId" to id)
    }

    // ------------------------------------------------------------ streams

    private fun startStream(source: MediaSource, p: Params): Map<String, Any?> {
        val id = p.streamId()
        val fps = p.int("fps", 1..15)
        val options = p.capture()
        val codec = if (source == MediaSource.CAMERA) p.codec() else Codec.JPEG
        if (codec == Codec.H264 && identity?.capabilities?.contains("camera.h264") != true) {
            throw CommandError("not_supported", "camera.h264 is not available on this device")
        }
        val gate = FrameGate(codec)
        val maxBuffered = if (codec == Codec.H264) MAX_BUFFERED_VIDEO_BYTES else MAX_BUFFERED_BYTES
        val result = mapOf("streamId" to id)
        val stream = Stream(System.currentTimeMillis())
        synchronized(lock) {
            val existing = streams[id]
            if (existing != null) {
                existing.lastKeepalive = stream.lastKeepalive
                return result
            }
            streams[id] = stream
        }
        val handle = try {
            driver.openStream(
                source,
                options,
                fps,
                codec,
                { data, at -> gate.offer(data) { sendFrame(source, id, it, at, maxBuffered) } },
                { why -> stopStream(id, why) }
            )
        } catch (e: Exception) {
            synchronized(lock) { streams.remove(id, stream) }
            throw e
        }
        val stoppedMeanwhile = synchronized(lock) {
            stream.handle = handle
            streams[id] !== stream
        }
        if (stoppedMeanwhile) handle.close() else log("stream $id started ($source, $codec, $fps fps)")
        return result
    }

    private fun stopStream(id: String, why: String) {
        val stream = synchronized(lock) { streams.remove(id) } ?: return
        runCatching { stream.handle?.close() }
        log("stream $id stopped ($why)")
    }

    private fun stopAllStreams(why: String) = activeStreams.forEach { stopStream(it, why) }

    /** So a lost controller never leaves the camera on. */
    private fun checkStreams() {
        val oldest = System.currentTimeMillis() - timing.streamKeepaliveTimeoutMs
        val expired = synchronized(lock) { streams.filterValues { it.lastKeepalive < oldest }.keys.toList() }
        expired.forEach { stopStream(it, "no keepalive") }
    }

    // ------------------------------------------------------------ local schedules

    private fun refreshTelemetry() {
        runCatching { driver.telemetry() }.onSuccess(::update).onFailure { log("telemetry failed: ${it.message}") }
    }

    /** Only called on [work]. */
    private fun refreshLight() {
        val lux = driver.lightLux
        brightness.light(lux)
        val light = lux?.let(::roundLux)
        if (!lightChanged(lastLight, light)) return
        lastLight = light
        update(mapOf("screen" to mapOf("lightLux" to light)))
    }

    private fun rescheduleTelemetry() = synchronized(lock) {
        val seconds = config?.telemetryIntervalS ?: 60
        if (seconds == telemetryIntervalS) return@synchronized
        telemetryIntervalS = seconds
        telemetryTimer?.cancel(false)
        telemetryTimer = every(seconds * 1000L) { submit(work) { refreshTelemetry() } }
    }

    private fun scheduleTick() {
        refreshLight()
        val cfg = synchronized(lock) { config } ?: return
        brightness.tick(cfg)?.let { value ->
            runCatching { setBrightness(value) }.onFailure {
                val trouble = it.message ?: it.toString()
                if (trouble != brightnessTrouble) log("scheduled brightness failed: $trouble")
                brightnessTrouble = trouble
            }
        }
        // Someone is working on the tablet, outside the kiosk, so no touches reach us. The timeout
        // counts from the end of maintenance (docs/05-agent-android.md Decision 22).
        if (driver.inMaintenance) {
            synchronized(lock) { lastInteraction = System.currentTimeMillis() }
            return
        }
        val idle = synchronized(lock) {
            cfg.screenTimeoutS > 0 &&
                screenOn() == true &&
                System.currentTimeMillis() - lastInteraction > cfg.screenTimeoutS * 1000L
        }
        if (idle) runCatching { setPower(false) }.onFailure { log("screen timeout failed: ${it.message}") }
    }

    // ------------------------------------------------------------ helpers

    private fun guarded(task: () -> Unit) = Runnable {
        try {
            task()
        } catch (e: Exception) {
            log("unexpected: $e")
        }
    }

    private fun submit(executor: ExecutorService, task: () -> Unit) {
        try {
            executor.execute(guarded(task))
        } catch (_: RejectedExecutionException) {
            // stopping
        }
    }

    private fun later(ms: Long, task: () -> Unit): ScheduledFuture<*>? = try {
        loop.schedule(guarded(task), ms, TimeUnit.MILLISECONDS)
    } catch (_: RejectedExecutionException) {
        null
    }

    private fun every(ms: Long, task: () -> Unit): ScheduledFuture<*>? = try {
        loop.scheduleWithFixedDelay(guarded(task), ms, ms, TimeUnit.MILLISECONDS)
    } catch (_: RejectedExecutionException) {
        null
    }
}

private fun JsonObject.text(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it !is JsonNull && it.isString }?.content

private fun JsonObject.int(key: String): Int? = (this[key] as? JsonPrimitive)?.takeIf { !it.isString }?.intOrNull
