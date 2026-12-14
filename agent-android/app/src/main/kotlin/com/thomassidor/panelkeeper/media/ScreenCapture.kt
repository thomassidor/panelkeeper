package com.thomassidor.panelkeeper.media

import android.graphics.Bitmap
import android.os.Handler
import android.os.HandlerThread
import android.view.PixelCopy
import com.thomassidor.panelkeeper.agent.Panel
import com.thomassidor.panelkeeper.core.CaptureOptions
import java.io.ByteArrayOutputStream
import java.util.concurrent.CompletableFuture
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit

/** Pictures of the kiosk window. PixelCopy needs no consent, unlike a screen recording. */
class ScreenCapture {
    private val handler = Handler(HandlerThread("pk-pixelcopy").apply { start() }.looper)

    fun capture(options: CaptureOptions): ByteArray {
        val (window, size) = Panel.onMain {
            val w = checkNotNull(Panel.kiosk.visibleWindow) { "kiosk_not_foreground" }
            w to (w.decorView.width to w.decorView.height)
        }
        check(size.first > 0 && size.second > 0) { "kiosk_not_foreground" }
        val (width, height) = fitWidth(size.first, size.second, options.maxWidth)
        val bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888)
        val result = CompletableFuture<Int>()
        PixelCopy.request(window, bitmap, { result.complete(it) }, handler)
        val code = result.get(5, TimeUnit.SECONDS)
        check(code == PixelCopy.SUCCESS) { "screen capture failed ($code)" }
        return bitmap.toJpeg(options.quality)
    }

    fun stream(options: CaptureOptions, fps: Int, onFrame: (ByteArray, Long) -> Unit): AutoCloseable {
        val executor = Executors.newSingleThreadScheduledExecutor { Thread(it, "pk-screen") }
        val frame = Runnable {
            // Out of the kiosk for a moment, or the panel is off: no frame.
            runCatching { capture(options) }.onSuccess { onFrame(it, System.currentTimeMillis()) }
        }
        executor.scheduleAtFixedRate(frame, 0, 1000L / fps, TimeUnit.MILLISECONDS)
        return AutoCloseable { executor.shutdownNow() }
    }
}

/** [width] x [height] made no wider than [maxWidth], keeping the aspect ratio. */
internal fun fitWidth(width: Int, height: Int, maxWidth: Int): Pair<Int, Int> {
    val w = minOf(maxWidth, width)
    return w to (height * w / width).coerceAtLeast(1)
}

internal fun Bitmap.toJpeg(quality: Int): ByteArray = jpeg(quality).also { recycle() }

/** Like [toJpeg], but leaves the bitmap to the caller. */
internal fun Bitmap.jpeg(quality: Int): ByteArray {
    val out = ByteArrayOutputStream()
    compress(Bitmap.CompressFormat.JPEG, quality, out)
    return out.toByteArray()
}
