package com.thomassidor.panelkeeper.media

import android.media.Image
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaCodecInfo.CodecCapabilities
import android.media.MediaCodecList
import android.media.MediaFormat
import android.os.Build
import androidx.camera.core.ImageProxy
import com.thomassidor.panelkeeper.core.isKeyframe
import com.thomassidor.panelkeeper.core.nalTypes
import java.nio.ByteBuffer

/**
 * Camera pictures to H.264, on the tablet's video chip. It starts with the first picture, whose
 * size it keeps. All its methods are called on the camera's thread.
 */
class VideoEncoder(
    private val maxWidth: Int,
    private val fps: Int,
    private val onPicture: (ByteArray, Long) -> Unit
) : AutoCloseable {
    private class Scale(val fromWidth: Int, val fromHeight: Int, val width: Int, val height: Int)

    private var codec: MediaCodec? = null
    private var scale: Scale? = null
    private var parameters = ByteArray(0)
    private var closed = false

    /** When the pictures inside the codec were taken, by the time they are known to it. */
    private val takenAt = HashMap<Long, Long>()

    fun encode(image: ImageProxy, now: Long) {
        if (closed) return
        val size = scale
        if (size == null || size.fromWidth != image.width || size.fromHeight != image.height) start(image)
        val codec = codec ?: return
        val index = codec.dequeueInputBuffer(0)
        if (index >= 0) {
            val input = checkNotNull(codec.getInputImage(index)) { "the encoder takes no pictures" }
            copy(image, input)
            val time = now * 1000
            takenAt[time] = now
            val bytes = scale!!.run { width * height * 3 / 2 }
            codec.queueInputBuffer(index, 0, bytes, time, 0)
        }
        drain(codec)
    }

    override fun close() {
        closed = true
        stop()
    }

    private fun start(image: ImageProxy) {
        stop()
        val width = minOf(maxWidth, image.width) and -2
        val height = (image.height * width / image.width) and -2
        val format = MediaFormat.createVideoFormat(MIME, width, height).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, CodecCapabilities.COLOR_FormatYUV420Flexible)
            setInteger(MediaFormat.KEY_BIT_RATE, BIT_RATE)
            setInteger(MediaFormat.KEY_FRAME_RATE, fps)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, KEYFRAME_SECONDS)
            setInteger(MediaFormat.KEY_MAX_B_FRAMES, 0) // they come late
            setInteger(MediaFormat.KEY_PRIORITY, 0) // real time
            // What cameras make.
            setInteger(MediaFormat.KEY_COLOR_STANDARD, MediaFormat.COLOR_STANDARD_BT601_PAL)
            setInteger(MediaFormat.KEY_COLOR_RANGE, MediaFormat.COLOR_RANGE_FULL)
            setInteger(MediaFormat.KEY_COLOR_TRANSFER, MediaFormat.COLOR_TRANSFER_SDR_VIDEO)
        }
        val created = MediaCodec.createByCodecName(checkNotNull(codecName) { "no encoder" })
        codec = created
        scale = Scale(image.width, image.height, width, height)
        created.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        created.start()
    }

    private fun stop() {
        val old = codec ?: return
        codec = null
        scale = null
        parameters = ByteArray(0)
        takenAt.clear()
        runCatching { old.stop() }
        old.release()
    }

    /** Takes out what is done, waiting a little for the picture that just went in. */
    private fun drain(codec: MediaCodec) {
        val info = MediaCodec.BufferInfo()
        var wait = WAIT_US
        while (true) {
            val index = codec.dequeueOutputBuffer(info, wait)
            if (index == MediaCodec.INFO_TRY_AGAIN_LATER) return
            if (index < 0) continue // the format is known now, and its parameters come in a buffer too
            val data = ByteArray(info.size)
            codec.getOutputBuffer(index)!!.apply { position(info.offset) }.get(data)
            codec.releaseOutputBuffer(index, false)
            if (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG != 0) {
                parameters = data
                continue
            }
            wait = 0
            val at = takenAt.remove(info.presentationTimeUs) ?: (info.presentationTimeUs / 1000)
            if (data.isNotEmpty()) onPicture(withParameters(data), at)
        }
    }

    /** Every keyframe has to come with the parameters, as viewers can start at any of them. */
    private fun withParameters(picture: ByteArray): ByteArray {
        val missing = isKeyframe(picture) && SPS !in nalTypes(picture)
        return if (missing) parameters + picture else picture
    }

    private fun copy(from: ImageProxy, to: Image) {
        val s = scale!!
        for (plane in 0..2) {
            val half = if (plane == 0) 1 else 2
            val source = from.planes[plane]
            val target = to.planes[plane]
            copyPlane(
                Plane(source.buffer, source.rowStride, source.pixelStride, s.fromWidth / half, s.fromHeight / half),
                Plane(target.buffer, target.rowStride, target.pixelStride, s.width / half, s.height / half)
            )
        }
    }

    companion object {
        private const val MIME = MediaFormat.MIMETYPE_VIDEO_AVC
        private const val BIT_RATE = 2_000_000
        private const val KEYFRAME_SECONDS = 2
        private const val WAIT_US = 25_000L
        private const val SPS = 7

        /** The emulator has no video chip, but it should be possible to test this on it. */
        private val isEmulator = Build.HARDWARE in setOf("ranchu", "goldfish")

        private val codecName: String? by lazy {
            MediaCodecList(MediaCodecList.REGULAR_CODECS).codecInfos.firstOrNull(::isUsable)?.name
        }

        val isAvailable: Boolean get() = codecName != null

        private fun isUsable(info: MediaCodecInfo): Boolean {
            if (!info.isEncoder || MIME !in info.supportedTypes) return false
            if (!info.isHardwareAccelerated && !isEmulator) return false
            val can = info.getCapabilitiesForType(MIME)
            return CodecCapabilities.COLOR_FormatYUV420Flexible in can.colorFormats &&
                can.videoCapabilities?.isSizeSupported(CAMERA_WIDTH, CAMERA_HEIGHT) == true
        }
    }
}

/** One colour component of a picture. */
internal class Plane(
    val data: ByteBuffer,
    val rowStride: Int,
    val pixelStride: Int,
    val width: Int,
    val height: Int
)

/** Copies a plane, shrinking it if the target is smaller. */
internal fun copyPlane(from: Plane, to: Plane) {
    val source = from.data.duplicate()
    val target = to.data.duplicate()
    val sourceRow = ByteArray((from.width - 1) * from.pixelStride + 1)
    val targetRow = ByteArray((to.width - 1) * to.pixelStride + 1)
    val columns = IntArray(to.width) { it * from.width / to.width * from.pixelStride }
    val isSame = from.width == to.width && from.pixelStride == 1 && to.pixelStride == 1
    for (y in 0 until to.height) {
        source.position(y * from.height / to.height * from.rowStride)
        source.get(sourceRow)
        target.position(y * to.rowStride)
        if (isSame) {
            target.put(sourceRow)
            continue
        }
        if (to.pixelStride > 1) {
            // What is in between belongs to another plane.
            target.get(targetRow)
            target.position(y * to.rowStride)
        }
        for (x in columns.indices) targetRow[x * to.pixelStride] = sourceRow[columns[x]]
        target.put(targetRow)
    }
}
