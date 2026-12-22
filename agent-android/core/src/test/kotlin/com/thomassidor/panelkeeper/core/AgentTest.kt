package com.thomassidor.panelkeeper.core

import com.networknt.schema.InputFormat
import com.networknt.schema.SchemaRegistry
import com.networknt.schema.SpecificationVersion
import java.io.File
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import mockwebserver3.MockResponse
import mockwebserver3.MockWebServer
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.Buffer
import okio.ByteString
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** The real [Agent] against a made-up controller. Everything it sends is checked against the schemas. */
class AgentTest {
    private val server = MockWebServer()
    private val driver = FakeDriver()
    private val received = LinkedBlockingQueue<Any>() // JsonObject, or ByteString for frames
    private val sockets = LinkedBlockingQueue<WebSocket>()
    private val statuses = LinkedBlockingQueue<Status>()
    private val enrolled = LinkedBlockingQueue<Credentials>()
    private val saved = LinkedBlockingQueue<Int>()
    private var agent: Agent? = null

    @get:Rule
    val tmp = TemporaryFolder()

    private val schema = SchemaRegistry.withDefaultDialect(SpecificationVersion.DRAFT_7)
        .getSchema(File(System.getProperty("schemas"), "agent-message.schema.json").readText())

    @Before
    fun setUp() = server.start()

    @After
    fun tearDown() {
        agent?.stop()
        server.close()
    }

    private fun creds() = Credentials("dev_1", "secret", server.url("/agent/ws").toString().replaceFirst("http", "ws"))

    private fun run(
        credentials: Credentials? = creds(),
        token: String? = null,
        config: Pair<JsonObject, Int>? = null,
        allowPlainHttp: Boolean = true
    ) {
        val timing = Timing(
            backoffInitialMs = 50,
            authFailedRetryMs = 100,
            statePatchDebounceMs = 20,
            streamKeepaliveTimeoutMs = 400,
            streamCheckMs = 50,
            scheduleTickMs = 50
        )
        val listener = object : AgentListener {
            override fun onEnrolled(credentials: Credentials) {
                enrolled += credentials
            }
            override fun onConfig(config: JsonObject, version: Int) {
                saved += version
            }
            override fun onStatus(status: Status, detail: String) {
                statuses += status
            }
        }
        agent =
            Agent(
                driver,
                AgentOptions(server.url("/").toString(), "kitchen", token, credentials, config, timing, allowPlainHttp, tmp.root),
                listener
            )
                .also { it.start() }
    }

    private fun acceptSocket() = server.enqueue(
        MockResponse.Builder().webSocketUpgrade(
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    sockets += webSocket
                }
                override fun onMessage(webSocket: WebSocket, text: String) {
                    received += Json.parseToJsonElement(text) as JsonObject
                }
                override fun onMessage(webSocket: WebSocket, bytes: ByteString) {
                    received += bytes
                }
                override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                    webSocket.close(1000, null)
                }
            }
        ).build()
    )

    private fun <T : Any> LinkedBlockingQueue<T>.next(): T = poll(5, TimeUnit.SECONDS) ?: throw AssertionError("nothing arrived")

    private fun next(type: String): JsonObject {
        while (true) {
            val msg = received.next() as? JsonObject ?: continue
            val errors = schema.validate(msg.toString(), InputFormat.JSON)
            assertTrue("$msg: $errors", errors.isEmpty())
            if (msg.str("type") == type) return msg
        }
    }

    private fun JsonObject.str(key: String) = getValue(key).jsonPrimitive.content
    private fun JsonObject.obj(key: String) = getValue(key).jsonObject

    @Test
    fun `reports the light in the room when it changes enough to matter`() {
        connected()
        val light = { agent!!.currentState.obj("screen").getValue("lightLux") }
        assertEquals(JsonPrimitive(120.0), light())
        driver.lightLux = 125.0
        Thread.sleep(300) // a few ticks
        assertEquals(JsonPrimitive(120.0), light())
        driver.lightLux = 8.26
        while (true) {
            val screen = next("state.patch").obj("state")["screen"]?.jsonObject ?: continue
            if (screen["lightLux"] == JsonPrimitive(8.3)) break
        }
    }

    private fun connected(): WebSocket {
        acceptSocket()
        run()
        val socket = sockets.next()
        next("hello")
        next("state")
        return socket
    }

    private fun WebSocket.msg(type: String, vararg fields: Pair<String, Any?>) =
        send(message(type, fields.associate { (k, v) -> k to json(v) }).toString())

    private fun WebSocket.cmd(name: String, params: Map<String, Any?> = emptyMap(), id: String = "c1") =
        msg("cmd", "id" to id, "name" to name, "params" to params, "timeoutMs" to 1000)

    private fun WebSocket.config(version: Int, config: JsonObject = SAMPLE_CONFIG) =
        msg("config", "configVersion" to version, "config" to config)

    private fun errorCode(result: JsonObject) = result.obj("error").str("code")

    @Test
    fun `enrolls, saves the credentials and connects with them`() {
        server.enqueue(
            MockResponse.Builder().code(201).body(
                """{"deviceId":"dev_9","deviceSecret":"s3","artifactPublicKey":"ed25519:x","wsUrl":"${creds().wsUrl}"}"""
            ).build()
        )
        acceptSocket()
        run(credentials = null, token = "pk_enr_x")
        assertEquals("dev_9", enrolled.next().deviceId)
        val body = Json.parseToJsonElement(server.takeRequest().body!!.utf8()).jsonObject
        assertEquals("pk_enr_x", body.str("enrollmentToken"))
        assertEquals("android", body.str("platform"))
        assertEquals("dev_9", next("hello").str("deviceId"))
        assertEquals("Bearer dev_9:s3", server.takeRequest().headers["Authorization"])
    }

    @Test
    fun `tries again when enrollment fails`() {
        server.enqueue(MockResponse.Builder().code(410).body("""{"error":{"code":"token_expired_or_used","message":"used"}}""").build())
        server.enqueue(MockResponse.Builder().code(503).build())
        run(credentials = null, token = "pk_enr_x")
        assertEquals(Status.ENROLL_FAILED, statuses.next())
        repeat(2) { assertEquals("/agent/enroll", server.takeRequest(5, TimeUnit.SECONDS)!!.url.encodedPath) }
        assertTrue(enrolled.isEmpty())
    }

    // MockWebServer speaks plain HTTP, like a controller someone pointed the tablet at by mistake.
    @Test
    fun `won't enroll with a controller without HTTPS`() {
        run(credentials = null, token = "pk_enr_x", allowPlainHttp = false)
        assertEquals(Status.ENROLL_FAILED, statuses.next())
        Thread.sleep(300) // a few retries' worth
        assertEquals(0, server.requestCount)
    }

    // The HTTPS check only sees the first request, and a 307 would send the setup code on.
    @Test
    fun `won't follow a redirect when enrolling`() {
        server.enqueue(MockResponse.Builder().code(307).addHeader("Location", server.url("/elsewhere")).build())
        server.enqueue(MockResponse.Builder().code(503).build())
        run(credentials = null, token = "pk_enr_x")
        assertEquals(Status.ENROLL_FAILED, statuses.next())
        repeat(2) { assertEquals("/agent/enroll", server.takeRequest(5, TimeUnit.SECONDS)!!.url.encodedPath) }
        assertTrue(enrolled.isEmpty())
    }

    @Test
    fun `won't connect to a controller without HTTPS`() {
        run(allowPlainHttp = false)
        assertEquals(Status.CONNECTING, statuses.next())
        Thread.sleep(300)
        assertEquals(0, server.requestCount)
        assertTrue(sockets.isEmpty())
    }

    @Test
    fun `says hello and sends a full state`() {
        acceptSocket()
        run()
        val hello = next("hello")
        assertEquals("android", hello.str("platform"))
        assertEquals("42", next("state").obj("state").obj("battery").str("level"))
    }

    @Test
    fun `applies a config once and reports it`() {
        val socket = connected()
        socket.config(3)
        val applied = next("config.applied")
        assertEquals("true", applied.str("ok"))
        assertEquals(3, saved.next())
        assertEquals(listOf("https://example.test/"), driver.urls)
        assertEquals(true, driver.power)
        // The kiosk reports the URL it shows, so the same one isn't loaded again.
        agent!!.update(mapOf("kiosk" to mapOf("url" to "https://example.test/")))
        socket.config(4)
        assertEquals("4", next("config.applied").str("configVersion"))
        assertEquals(1, driver.urls.size)
    }

    @Test
    fun `refuses an invalid config and keeps the old one`() {
        val socket = connected()
        socket.config(3, JsonObject(SAMPLE_CONFIG - "timezone"))
        val applied = next("config.applied")
        assertEquals("false", applied.str("ok"))
        assertTrue(saved.isEmpty())
        assertTrue(driver.urls.isEmpty())
    }

    @Test
    fun `restores the saved config while offline`() {
        server.close()
        run(config = SAMPLE_CONFIG to 7)
        until { driver.urls == listOf("https://example.test/") }
        assertEquals(JsonPrimitive(7), agent!!.currentState["configVersion"])
    }

    @Test
    fun `answers commands`() {
        val socket = connected()
        socket.cmd("display.setBrightness", mapOf("value" to 40))
        val ok = next("result")
        assertEquals("c1", ok.str("id"))
        assertEquals("40", ok.obj("data").str("value"))
        assertEquals(40, driver.brightness)
        assertEquals("40", next("state.patch").obj("state").obj("screen").str("brightness"))

        socket.cmd("display.setBrightness", mapOf("value" to 101))
        assertEquals("invalid_params", errorCode(next("result")))
        socket.cmd("system.exec", mapOf("cmd" to listOf("ls"), "timeoutMs" to 1))
        assertEquals("not_supported", errorCode(next("result")))
        socket.cmd("camera.snapshot") // this device reports no camera
        assertEquals("not_supported", errorCode(next("result")))
        driver.captureError = IllegalStateException("kiosk_not_foreground")
        socket.cmd("screen.capture")
        val failed = next("result")
        assertEquals("failed", errorCode(failed))
        assertEquals("kiosk_not_foreground", failed.obj("error").str("message"))
    }

    @Test
    fun `passes remote touches and keys to the driver, if it reports input`() {
        driver.extra = listOf("input")
        val socket = connected()
        socket.cmd("input.touch", mapOf("action" to "down", "x" to 0.25, "y" to 1))
        assertEquals("true", next("result").str("ok"))
        socket.cmd("input.touch", mapOf("action" to "up", "x" to 0.5, "y" to 0.75))
        assertEquals("true", next("result").str("ok"))
        socket.cmd("input.key", mapOf("text" to "hej æøå"))
        assertEquals("true", next("result").str("ok"))
        socket.cmd("input.key", mapOf("key" to "Enter"))
        assertEquals("true", next("result").str("ok"))
        assertEquals(
            listOf("touch down 0.25 1.0", "touch up 0.5 0.75", "text hej æøå", "key Enter"),
            driver.inputs.toList()
        )
        for (bad in listOf(
            mapOf("action" to "tap", "x" to 0.5, "y" to 0.5),
            mapOf("action" to "down", "x" to 1.5, "y" to 0.5),
            mapOf("action" to "down", "x" to "0.5", "y" to 0.5),
            mapOf("action" to "down", "x" to 0.5)
        )) {
            socket.cmd("input.touch", bad)
            assertEquals("invalid_params", errorCode(next("result")))
        }
        for (bad in listOf(
            mapOf("key" to "F13"),
            mapOf("text" to ""),
            mapOf("key" to "Enter", "text" to "a"),
            emptyMap(),
            mapOf(
                "text" to "x".repeat(1001)
            )
        )) {
            socket.cmd("input.key", bad)
            assertEquals("invalid_params", errorCode(next("result")))
        }
        assertEquals(4, driver.inputs.size)
    }

    @Test
    fun `refuses remote input without the capability`() {
        val socket = connected()
        socket.cmd("input.key", mapOf("key" to "Enter"))
        assertEquals("not_supported", errorCode(next("result")))
    }

    @Test
    fun `sends a captured frame before the result`() {
        val socket = connected()
        socket.cmd("screen.capture")
        val frame = received.next() as ByteString
        val result = received.next() as JsonObject
        assertEquals(result.obj("data").str("mediaId"), frame.substring(1, 17).utf8())
        assertEquals("jpeg", frame.substring(25).utf8())
    }

    @Test
    fun `streams until the keepalives stop`() {
        val socket = connected()
        socket.cmd("screen.stream.start", mapOf("streamId" to "S1", "fps" to 5))
        next("result")
        driver.frames!!.invoke("f".toByteArray(), 1)
        assertTrue(received.next() is ByteString)
        repeat(4) {
            Thread.sleep(200)
            socket.msg("stream.keepalive", "streamId" to "S1")
        }
        assertEquals(setOf("S1"), agent!!.activeStreams)
        until { driver.streamsClosed == 1 }
        assertTrue(agent!!.activeStreams.isEmpty())
    }

    @Test
    fun `streams H264 from a keyframe on, if it can`() {
        driver.cameras = listOf(CameraInfo("front", "Front", 1280))
        driver.extra = listOf("camera.h264")
        val socket = connected()
        socket.cmd("camera.stream.start", mapOf("streamId" to "S1", "fps" to 5, "codec" to "h264"))
        assertEquals("true", next("result").str("ok"))
        assertEquals(Codec.H264, driver.streamCodec)
        driver.frames!!.invoke(byteArrayOf(0, 0, 0, 1, 0x61, 1), 1)
        val keyframe = byteArrayOf(0, 0, 0, 1, 0x67, 1, 0, 0, 0, 1, 0x65, 1)
        driver.frames!!.invoke(keyframe, 2)
        assertEquals(keyframe.toList(), (received.next() as ByteString).substring(25).toByteArray().toList())
        socket.cmd("camera.stream.start", mapOf("streamId" to "S2", "fps" to 5, "codec" to "vp9"))
        assertEquals("invalid_params", errorCode(next("result")))
    }

    @Test
    fun `refuses H264 if it can't`() {
        driver.cameras = listOf(CameraInfo("front", "Front", 1280))
        val socket = connected()
        socket.cmd("camera.stream.start", mapOf("streamId" to "S1", "fps" to 5, "codec" to "h264"))
        assertEquals("not_supported", errorCode(next("result")))
        assertTrue(agent!!.activeStreams.isEmpty())
        socket.cmd("camera.stream.start", mapOf("streamId" to "S1", "fps" to 5))
        assertEquals("true", next("result").str("ok"))
        assertEquals(Codec.JPEG, driver.streamCodec)
    }

    @Test
    fun `a disconnect stops streams and reconnects`() {
        val socket = connected()
        socket.cmd("screen.stream.start", mapOf("streamId" to "S1", "fps" to 5))
        next("result")
        acceptSocket()
        socket.close(1001, "restarting")
        next("hello")
        assertEquals(1, driver.streamsClosed)
    }

    @Test
    fun `a revoked device keeps asking, slowly`() {
        val socket = connected()
        acceptSocket()
        socket.close(4003, "revoked")
        until { Status.NOT_REGISTERED in statuses }
        next("hello")
    }

    @Test
    fun `stays refused until the controller lets it in, also while that is away`() {
        val socket = connected()
        socket.close(4003, "revoked")
        until { Status.NOT_REGISTERED in statuses }
        server.close()
        Thread.sleep(700) // a few retries' worth
        assertEquals(Status.NOT_REGISTERED, statuses.last())
    }

    @Test
    fun `a replaced connection stays away`() {
        val socket = connected()
        acceptSocket()
        socket.close(4009, "replaced")
        until { Status.REPLACED in statuses }
        assertNull(sockets.poll(300, TimeUnit.MILLISECONDS))
    }

    @Test
    fun `a touch wakes the screen and is reported once`() {
        val socket = connected()
        socket.config(1)
        next("config.applied")
        socket.cmd("display.setPower", mapOf("on" to false))
        next("result")
        assertEquals(false, driver.power)
        assertTrue(agent!!.touch())
        until { driver.power == true }
        assertEquals("touch", next("event").str("event"))
        agent!!.touch()
        received.clear()
        assertNull(received.poll(100, TimeUnit.MILLISECONDS)?.takeIf { it is JsonObject && it.str("type") == "event" })
    }

    @Test
    fun `a touch wakes the screen without waiting for a slow command`() {
        val socket = connected()
        socket.config(1)
        next("config.applied")
        socket.cmd("display.setPower", mapOf("on" to false))
        next("result")
        val gate = java.util.concurrent.CountDownLatch(1)
        driver.captureGate = gate
        socket.cmd("screen.capture", id = "c2")
        until { driver.capturing }
        assertTrue(agent!!.touch())
        until { driver.power == true }
        gate.countDown()
        assertEquals("c2", next("result").str("id"))
    }

    @Test
    fun `the screen timeout waits while in maintenance`() {
        val socket = connected()
        driver.inMaintenance = true
        val config = SAMPLE_CONFIG.toMutableMap()
        config["display"] = JsonObject(SAMPLE_CONFIG.obj("display") + ("screenTimeoutS" to JsonPrimitive(1)))
        socket.config(1, JsonObject(config))
        next("config.applied")
        assertEquals(true, driver.power)
        Thread.sleep(1500)
        assertEquals(true, driver.power)
        // It counts from the end of maintenance.
        driver.inMaintenance = false
        Thread.sleep(500)
        assertEquals(true, driver.power)
        until { driver.power == false }
    }

    @Test
    fun `downloads an update, answers, then installs it`() {
        val socket = connected()
        val apk = "new app".toByteArray()
        server.enqueue(MockResponse.Builder().body(Buffer().write(apk)).build())
        socket.cmd("agent.update", update(apk))
        assertEquals("0.2.0", next("event").also { assertEquals("agent.updating", it.str("event")) }.obj("data").str("version"))
        val result = next("result")
        assertEquals("true", result.str("ok"))
        assertEquals("0.2.0", result.obj("data").str("version"))
        val request = generateSequence { server.takeRequest() }.first { it.url.encodedPath.startsWith("/agent/artifacts") }
        assertEquals("/agent/artifacts/a1/panelkeeper-android-0.2.0.apk", request.url.encodedPath)
        assertEquals("Bearer dev_1:secret", request.headers["Authorization"])
        until { driver.installed != null }
        assertEquals("0.2.0", driver.installed!!.second)
        assertEquals("new app", driver.installed!!.first.readText())
    }

    @Test
    fun `refuses a damaged update`() {
        val socket = connected()
        server.enqueue(MockResponse.Builder().body("something else").build())
        socket.cmd("agent.update", update("new app".toByteArray()))
        next("event")
        val result = next("result")
        assertEquals("failed", errorCode(result))
        assertEquals("the download is damaged", result.obj("error").str("message"))
        Thread.sleep(300)
        assertNull(driver.installed)
    }

    @Test
    fun `fetches updates only from its own controller`() {
        val socket = connected()
        val requests = server.requestCount
        val params = update("x".toByteArray()) + ("url" to "https://example.com/agent/artifacts/a1/app.apk")
        socket.cmd("agent.update", params)
        assertEquals("invalid_params", errorCode(next("result")))
        assertEquals(requests, server.requestCount)
    }

    @Test
    fun `reports an update that won't install`() {
        val socket = connected()
        val apk = "new app".toByteArray()
        driver.installError = "INSTALL_FAILED_UPDATE_INCOMPATIBLE"
        server.enqueue(MockResponse.Builder().body(Buffer().write(apk)).build())
        socket.cmd("agent.update", update(apk))
        next("result")
        while (true) {
            val event = next("event")
            if (event.str("event") != "agent.updateFailed") continue
            assertEquals("0.2.0", event.obj("data").str("version"))
            assertEquals("INSTALL_FAILED_UPDATE_INCOMPATIBLE", event.obj("data").str("error"))
            break
        }
        // A second try isn't refused as busy.
        server.enqueue(MockResponse.Builder().body(Buffer().write(apk)).build())
        socket.cmd("agent.update", update(apk), id = "c2")
        assertEquals("true", next("result").str("ok"))
    }

    private fun update(apk: ByteArray) = mapOf(
        "version" to "0.2.0",
        "url" to server.url("/agent/artifacts/a1/panelkeeper-android-0.2.0.apk").toString(),
        "sha256" to java.security.MessageDigest.getInstance("SHA-256").digest(apk).joinToString("") { "%02x".format(it) },
        "signature" to "c2ln"
    )

    private fun until(condition: () -> Boolean) {
        val end = System.currentTimeMillis() + 5000
        while (!condition()) {
            if (System.currentTimeMillis() > end) throw AssertionError("timed out")
            Thread.sleep(10)
        }
    }
}

private class FakeDriver : Driver {
    @Volatile var brightness: Int? = null

    @Volatile var power: Boolean? = null

    @Volatile var captureError: Exception? = null

    /** Holds captures until it opens. */
    @Volatile var captureGate: java.util.concurrent.CountDownLatch? = null

    @Volatile var capturing = false

    @Volatile override var inMaintenance = false

    @Volatile var frames: ((ByteArray, Long) -> Unit)? = null

    @Volatile var streamsClosed = 0

    @Volatile var streamCodec: Codec? = null

    @Volatile var cameras = emptyList<CameraInfo>()

    @Volatile var extra = emptyList<String>()
    val urls = java.util.concurrent.CopyOnWriteArrayList<String>()
    val inputs = java.util.concurrent.CopyOnWriteArrayList<String>()

    override fun identity() = Identity(
        "0.1.0",
        "Android 14",
        Hardware("samsung", "SM-T500", null),
        listOf("display.brightness", "display.power", "kiosk", "screen.capture", "screen.stream", "agent.update") +
            (if (cameras.isEmpty()) emptyList() else listOf("camera")) + extra,
        cameras,
        2000 to 1200
    )

    @Volatile override var lightLux: Double? = 120.0

    override fun telemetry() = mapOf("battery" to mapOf("level" to 42, "charging" to true))
    override fun applyConfig(config: DeviceConfig) = Unit
    override fun setBrightness(value: Int) {
        brightness = value
    }
    override fun setPower(on: Boolean) {
        power = on
    }
    override fun navigate(url: String) {
        urls += url
    }
    override fun reload(hard: Boolean) = Unit
    override fun clearCache() = Unit
    override fun maintenance(minutes: Int) = "2026-12-11T12:00:00Z"
    override fun capture(source: MediaSource, options: CaptureOptions): ByteArray {
        captureError?.let { throw it }
        capturing = true
        try {
            captureGate?.await(5, TimeUnit.SECONDS)
        } finally {
            capturing = false
        }
        return "jpeg".toByteArray()
    }

    override fun openStream(
        source: MediaSource,
        options: CaptureOptions,
        fps: Int,
        codec: Codec,
        onFrame: (ByteArray, Long) -> Unit,
        onEnd: (String) -> Unit
    ): AutoCloseable {
        frames = onFrame
        streamCodec = codec
        return AutoCloseable { streamsClosed++ }
    }

    @Volatile var installed: Pair<File, String>? = null

    @Volatile var installError: String? = null

    override fun touch(action: String, x: Double, y: Double) {
        inputs += "touch $action $x $y"
    }
    override fun key(input: KeyInput) {
        inputs += when (input) {
            is KeyInput.Named -> "key ${input.key}"
            is KeyInput.Text -> "text ${input.text}"
        }
    }
    override fun reboot() = Unit
    override fun restartAgent() = Unit
    override fun installUpdate(apk: File, version: String, onFailed: (String) -> Unit) {
        installed = apk to version
        installError?.let(onFailed)
    }
}
