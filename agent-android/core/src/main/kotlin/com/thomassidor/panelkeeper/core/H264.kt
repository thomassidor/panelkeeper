package com.thomassidor.panelkeeper.core

/** The types of the units in a piece of an H.264 byte stream, in order. */
fun nalTypes(data: ByteArray): Sequence<Int> = sequence {
    var i = 0
    while (i + 3 < data.size) {
        if (data[i] == 0.toByte() && data[i + 1] == 0.toByte() && data[i + 2] == 1.toByte()) {
            yield(data[i + 3].toInt() and 0x1f)
            i += 3
        } else {
            i++
        }
    }
}

/** Whether a picture can be decoded without the ones before it. */
fun isKeyframe(picture: ByteArray): Boolean = nalTypes(picture).firstOrNull { it in intArrayOf(1, 5, 7) } in setOf(5, 7)

/**
 * Decides which pictures of a stream to send (protocol §6). A JPEG that can't be sent is simply
 * skipped. After a lost H.264 picture, or at the start, nothing is any use until the next keyframe.
 */
class FrameGate(private val codec: Codec) {
    private var needsKeyframe = codec == Codec.H264

    /** [send] returns whether it could. */
    fun offer(picture: ByteArray, send: (ByteArray) -> Boolean) {
        if (codec == Codec.JPEG) {
            send(picture)
            return
        }
        if (needsKeyframe && !isKeyframe(picture)) return
        needsKeyframe = !send(picture)
    }
}
