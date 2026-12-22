package com.thomassidor.panelkeeper.media

import android.content.Context
import android.graphics.Bitmap
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.hardware.display.DisplayManager
import android.util.Log
import android.util.Size
import android.view.Display
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.LifecycleRegistry
import com.thomassidor.panelkeeper.agent.Panel
import com.thomassidor.panelkeeper.core.CameraInfo
import com.thomassidor.panelkeeper.core.CaptureOptions
import com.thomassidor.panelkeeper.core.Codec
import com.thomassidor.panelkeeper.core.CommandError
import com.thomassidor.panelkeeper.core.cameraTargetRotation
import java.util.concurrent.CompletableFuture
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.TimeoutException

/**
 * The cameras. One is open at a time, while someone watches it; viewers of the same camera share
 * it, whether they get JPEGs or H.264. It is closed as soon as the last one leaves.
 */
class CameraStreamer(private val context: Context) {
    private class Viewer(
        val options: CaptureOptions,
        val intervalMs: Long,
        val onFrame: (ByteArray, Long) -> Unit,
        val encoder: VideoEncoder? = null,
        val onEnd: (String) -> Unit = {}
    ) {
        private var nextAt = 0L

        /** Whether it wants the picture taken now. Some come a little early; that mustn't cost the next one. */
        fun isDue(now: Long): Boolean {
            if (now < nextAt - intervalMs / 4) return false
            if (nextAt < now - intervalMs) nextAt = now // it is the first, or the camera was slow
            nextAt += intervalMs
            return true
        }
    }

    private val owner = object : LifecycleOwner {
        val registry = LifecycleRegistry(this)
        override val lifecycle: Lifecycle get() = registry
    }
    private val executor = Executors.newSingleThreadExecutor { Thread(it, "pk-camera") }
    private val viewers = CopyOnWriteArrayList<Viewer>()
    private var openCamera: String? = null
    private var analysis: ImageAnalysis? = null
    private val displays = context.getSystemService(DisplayManager::class.java)

    /**
     * Turns the open camera's pictures with the screen. Not on the main thread, where Android calls
     * it: [open] holds the lock while it waits for that thread.
     */
    private val screenListener = object : DisplayManager.DisplayListener {
        override fun onDisplayChanged(displayId: Int) {
            if (displayId == Display.DEFAULT_DISPLAY) executor.execute(::turnOpenCamera)
        }

        override fun onDisplayAdded(displayId: Int) = Unit

        override fun onDisplayRemoved(displayId: Int) = Unit
    }

    /**
     * Degrees each camera's picture is turned clockwise, by id, from `cameras` in the config. A
     * change turns the open camera's pictures at once; the video encoder restarts at the new size.
     */
    var rotations: Map<String, Int> = emptyMap()
        @Synchronized set(value) {
            field = value
            turnOpenCamera()
        }

    /** Turns the open camera's pictures as they should be now, if there is one. */
    @Synchronized
    private fun turnOpenCamera() {
        val id = openCamera ?: return
        analysis?.targetRotation = targetRotation(id)
    }

    fun list(): List<CameraInfo> = runCatching {
        val manager = context.getSystemService(CameraManager::class.java)
        val facing = manager.cameraIdList.map { manager.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING) }
        buildList {
            if (CameraCharacteristics.LENS_FACING_FRONT in facing) add(CameraInfo("front", "Front camera", CAMERA_WIDTH))
            if (CameraCharacteristics.LENS_FACING_BACK in facing) add(CameraInfo("back", "Back camera", CAMERA_WIDTH))
        }
    }.getOrDefault(emptyList())

    fun snapshot(options: CaptureOptions): ByteArray {
        val jpeg = CompletableFuture<ByteArray>()
        // The first frames are dark, until the exposure settles.
        val settled = System.currentTimeMillis() + 1000
        val handle = add(Viewer(options, 100, { data, at -> if (at >= settled) jpeg.complete(data) }))
        try {
            return jpeg.get(8, TimeUnit.SECONDS)
        } catch (_: TimeoutException) {
            throw IllegalStateException("the camera gave no picture")
        } finally {
            handle.close()
        }
    }

    fun stream(
        options: CaptureOptions,
        fps: Int,
        codec: Codec,
        onFrame: (ByteArray, Long) -> Unit,
        onEnd: (String) -> Unit
    ): AutoCloseable {
        val encoder = if (codec == Codec.H264) VideoEncoder(options.maxWidth, fps, onFrame) else null
        val viewer = Viewer(options, 1000L / fps, onFrame, encoder, onEnd)
        val handle = add(viewer)
        return AutoCloseable {
            handle.close()
            // On the thread that uses it.
            if (encoder != null) executor.execute(encoder::close)
        }
    }

    @Synchronized
    private fun add(viewer: Viewer): AutoCloseable {
        val cameras = list()
        val id = viewer.options.cameraId ?: cameras.firstOrNull()?.id
        if (id == null || cameras.none { it.id == id }) throw CommandError("invalid_params", "no camera \"$id\"")
        if (openCamera != null && openCamera != id) throw CommandError("busy", "the other camera is in use")
        if (openCamera == null) open(id)
        viewers += viewer
        return AutoCloseable { remove(viewer) }
    }

    @Synchronized
    private fun remove(viewer: Viewer) {
        viewers -= viewer
        if (viewers.isNotEmpty() || openCamera == null) return
        openCamera = null
        analysis = null
        displays.unregisterDisplayListener(screenListener)
        val provider = ProcessCameraProvider.getInstance(context).get()
        // Posted, not waited for: onMain gives up on a busy main thread, and the camera would stay on.
        Panel.main.post {
            provider.unbindAll()
            owner.registry.currentState = Lifecycle.State.CREATED
        }
    }

    private fun open(id: String) {
        val provider = ProcessCameraProvider.getInstance(context).get(5, TimeUnit.SECONDS)
        val selector = if (id == "front") CameraSelector.DEFAULT_FRONT_CAMERA else CameraSelector.DEFAULT_BACK_CAMERA
        val size = ResolutionStrategy(Size(CAMERA_WIDTH, CAMERA_HEIGHT), ResolutionStrategy.FALLBACK_RULE_CLOSEST_LOWER_THEN_HIGHER)
        // Before the rotation is read, so no turn of the screen is missed.
        displays.registerDisplayListener(screenListener, Panel.main)
        val analysis = ImageAnalysis.Builder()
            .setResolutionSelector(ResolutionSelector.Builder().setResolutionStrategy(size).build())
            .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
            .setOutputImageRotationEnabled(true)
            .setTargetRotation(targetRotation(id))
            .build()
        this.analysis = analysis
        analysis.setAnalyzer(executor) { image -> image.use(::onImage) }
        try {
            Panel.onMain {
                provider.unbindAll()
                owner.registry.currentState = Lifecycle.State.RESUMED
                provider.bindToLifecycle(owner, selector, analysis)
            }
        } catch (e: Exception) {
            this.analysis = null
            displays.unregisterDisplayListener(screenListener)
            // onMain gives up after a while. A bind that started anyway would leave the camera on
            // with nobody watching; this runs after it.
            Panel.main.post {
                provider.unbindAll()
                owner.registry.currentState = Lifecycle.State.CREATED
            }
            throw e
        }
        openCamera = id
    }

    /** `Surface.ROTATION_0..270` are 0..3. */
    private fun targetRotation(id: String): Int =
        cameraTargetRotation(id == "front", displays.getDisplay(Display.DEFAULT_DISPLAY).rotation * 90, rotations[id] ?: 0) / 90

    private fun onImage(image: ImageProxy) {
        val now = System.currentTimeMillis()
        val (video, pictures) = viewers.filter { it.isDue(now) }.partition { it.encoder != null }
        for (viewer in video) {
            runCatching { viewer.encoder?.encode(image, now) }.onFailure {
                Log.e(Panel.TAG, "can't encode video", it)
                viewer.onEnd("can't encode video: ${it.message}")
            }
        }
        if (pictures.isEmpty()) return
        // A new bitmap every time: recycled here, not left to the garbage collector.
        val full = image.toBitmap()
        try {
            for (viewer in pictures) {
                val quality = viewer.options.quality
                val (width, height) = fitWidth(full.width, full.height, viewer.options.maxWidth)
                val jpeg = if (width == full.width) {
                    full.jpeg(quality)
                } else {
                    Bitmap.createScaledBitmap(full, width, height, true).toJpeg(quality)
                }
                viewer.onFrame(jpeg, now)
            }
        } finally {
            full.recycle()
        }
    }
}

/** The picture size asked of the camera; [VideoEncoder] only uses an encoder that takes it. */
internal const val CAMERA_WIDTH = 1280
internal const val CAMERA_HEIGHT = 720
