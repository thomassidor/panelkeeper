package com.thomassidor.panelkeeper.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PinLockoutTest {
    private val minute = 60_000L

    @Test
    fun `five wrong PINs lock the prompt for five minutes`() {
        var lockout = PinLockout()
        repeat(4) { lockout = lockout.wrong(now = 0) }
        assertEquals(1, lockout.triesLeft)
        assertFalse(lockout.isLocked(now = 0))
        lockout = lockout.wrong(now = 1000)
        assertTrue(lockout.isLocked(now = 1000))
        assertTrue(lockout.isLocked(now = 1000 + 5 * minute - 1))
        assertFalse(lockout.isLocked(now = 1000 + 5 * minute))
        assertEquals(5, lockout.triesLeft) // a fresh five after the lockout
    }

    @Test
    fun `a clock set back can't make the lockout longer`() {
        val lockout = PinLockout(wrong = 0, until = 1000 + 5 * minute)
        val setBack = 1000 - 60 * minute
        val capped = lockout.capped(now = setBack)
        assertEquals(setBack + 5 * minute, capped.until)
        assertFalse(capped.isLocked(now = setBack + 5 * minute))
        assertEquals(lockout, lockout.capped(now = 1000)) // nothing to cap
    }
}
