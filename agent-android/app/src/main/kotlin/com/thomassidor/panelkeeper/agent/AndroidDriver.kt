package com.thomassidor.panelkeeper.agent

import android.content.Context
import android.hardware.display.DisplayManager
import android.os.Build
import android.view.Display
import com.thomassidor.panelkeeper.BuildConfig
import com.thomassidor.panelkeeper.core.CaptureOptions
import com.thomassidor.panelkeeper.core.Codec
import com.thomassidor.panelkeeper.core.CommandError
import com.thomassidor.panelkeeper.core.DeviceConfig
import com.thomassidor.panelkeeper.core.Driver
import com.thomassidor.panelkeeper.core.Hardware
import com.thomassidor.panelkeeper.core.Identity
import com.thomassidor.panelkeeper.core.KeyInput
import com.thomassidor.panelkeeper.core.MediaSource
import com.thomassidor.panelkeeper.display.DisplayControl
import com.thomassidor.panelkeeper.media.CameraStreamer
import com.thomassidor.panelkeeper.media.ScreenCapture
import com.thomassidor.panelkeeper.media.VideoEncoder
import com.thomassidor.panelkeeper.update.Updater
import java.io.File

class AndroidDriver(private val context: Context) : Driver {
    private val telemetry = Telemetry(context)
    private val light = LightSensor(context)
    private val camera = CameraStreamer(context)
    private val screen = ScreenCapture()
    private val display = DisplayControl(context)
    private val updater = Updater(context)

    override fun identity(): Identity {
        val cameras = camera.list()
        val capabilities = buildList {
            addAll(listOf("kiosk", "kiosk.maintenance", "screen.capture", "screen.stream", "display.power", "input"))
            if (Panel.policies.isDeviceOwner) addAll(listOf("display.brightness", "display.sun", "device.reboot"))
            if (Panel.policies.isDeviceOwner && light.exists) add("display.light")
            if (cameras.isNotEmpty()) add("camera")
            if (cameras.isNotEmpty() && VideoEncoder.isAvailable) add("camera.h264")
            if (updater.available) add("agent.update")
        }
        val mode = context.getSystemService(DisplayManager::class.java).getDisplay(Display.DEFAULT_DISPLAY)?.mode
        return Identity(
            agentVersion = BuildConfig.VERSION_NAME,
            os = "Android ${Build.VERSION.RELEASE}",
            hardware = Hardware(Build.MANUFACTURER, Build.MODEL, null),
            capabilities = capabilities,
            cameras = cameras,
            display = mode?.let { it.physicalWidth to it.physicalHeight }
        )
    }

    override fun telemetry() = telemetry.read()

    override val lightLux: Double? get() = light.lux

    override fun applyConfig(config: DeviceConfig) {
        display.panelOff = config.panelOff
        camera.rotations = config.cameraRotations
        Panel.onMain { Panel.kiosk.configure(config) }
        Panel.policies.applyConfig(config)
    }

    override fun setBrightness(value: Int) = display.setBrightness(value)

    override fun setPower(on: Boolean) = display.setPower(on)

    override fun navigate(url: String) {
        // Not file:, content: or javascript:
        if (url != "about:blank" && !url.startsWith("https://", true) && !url.startsWith("http://", true)) {
            throw CommandError("invalid_params", "only http and https addresses")
        }
        Panel.onMain { Panel.kiosk.navigate(url) }
    }

    override fun reload(hard: Boolean) = Panel.onMain { Panel.kiosk.reload(hard) }

    override fun touch(action: String, x: Double, y: Double) = Panel.onMain { Panel.kiosk.touch(action, x, y) }

    override fun key(input: KeyInput) = Panel.onMain { Panel.kiosk.key(input) }

    override fun clearCache() = Panel.onMain { Panel.kiosk.clearCache() }

    override fun maintenance(minutes: Int): String = Panel.onMain { Panel.kiosk.startMaintenance(minutes) }

    override val inMaintenance: Boolean get() = Panel.kiosk.inMaintenance

    override fun capture(source: MediaSource, options: CaptureOptions): ByteArray = when (source) {
        MediaSource.SCREEN -> screen.capture(options)
        MediaSource.CAMERA -> camera.snapshot(options)
    }

    override fun openStream(
        source: MediaSource,
        options: CaptureOptions,
        fps: Int,
        codec: Codec,
        onFrame: (data: ByteArray, capturedAt: Long) -> Unit,
        onEnd: (why: String) -> Unit
    ): AutoCloseable = when (source) {
        MediaSource.SCREEN -> screen.stream(options, fps, onFrame)
        MediaSource.CAMERA -> camera.stream(options, fps, codec, onFrame, onEnd)
    }

    override fun reboot() = Panel.policies.reboot()

    /** The kiosk is the home app, so Android starts it again at once. */
    override fun restartAgent() = Runtime.getRuntime().exit(0)

    override fun installUpdate(apk: File, version: String, onFailed: (String) -> Unit) = updater.install(apk, onFailed)
}
