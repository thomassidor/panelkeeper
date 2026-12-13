package com.thomassidor.panelkeeper.core

import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class RunPostedTest {
    private val thread = Executors.newSingleThreadExecutor()

    @After
    fun tearDown() {
        thread.shutdownNow()
    }

    @Test
    fun `returns what the action returns, and throws what it throws`() {
        assertEquals(42, runPosted(thread::execute, 1000) { 42 })
        try {
            runPosted(thread::execute, 1000) { error("boom") }
            fail("no exception")
        } catch (e: IllegalStateException) {
            assertEquals("boom", e.message)
        }
    }

    @Test
    fun `an action that waited too long never runs`() {
        val busy = CountDownLatch(1)
        thread.execute { busy.await() }
        val ran = AtomicBoolean(false)
        try {
            runPosted(thread::execute, 100) { ran.set(true) }
            fail("no timeout")
        } catch (e: IllegalStateException) {
            assertEquals("the app is not responding", e.message)
        }
        busy.countDown()
        thread.submit {}.get(1, TimeUnit.SECONDS) // everything queued has had its turn
        assertFalse(ran.get())
        assertTrue(runPosted(thread::execute, 1000) { true })
    }
}
