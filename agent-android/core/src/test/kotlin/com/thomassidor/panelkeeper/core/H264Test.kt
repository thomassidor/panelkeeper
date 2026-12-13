package com.thomassidor.panelkeeper.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class H264Test {
    private val start = byteArrayOf(0, 0, 0, 1)
    private fun picture(vararg types: Int) = types.fold(ByteArray(0)) { all, t -> all + start + byteArrayOf((0x60 or t).toByte(), 42) }

    private val key = picture(7, 8, 5)
    private val other = picture(1)

    @Test
    fun `tells keyframes apart`() {
        assertEquals(listOf(9, 7, 8, 5), nalTypes(picture(9, 7, 8, 5)).toList())
        assertTrue(isKeyframe(key))
        assertTrue(isKeyframe(picture(9, 7, 8, 5)))
        assertFalse(isKeyframe(other))
        assertFalse(isKeyframe(picture(9, 1)))
        assertFalse(isKeyframe(ByteArray(0)))
    }

    private fun sent(codec: Codec, vararg pictures: Pair<ByteArray, Boolean>): List<Int> {
        val gate = FrameGate(codec)
        val sent = mutableListOf<Int>()
        pictures.forEachIndexed { i, (picture, works) -> gate.offer(picture) { works.also { if (it) sent += i } } }
        return sent
    }

    @Test
    fun `after a lost picture, waits for a keyframe`() = assertEquals(
        listOf(1, 2, 6),
        sent(
            Codec.H264,
            other to true, // nothing to build on yet
            key to true,
            other to true,
            other to false,
            other to true,
            key to false,
            key to true
        )
    )

    @Test
    fun `JPEGs stand alone`() = assertEquals(listOf(0, 2), sent(Codec.JPEG, other to true, other to false, other to true))
}
