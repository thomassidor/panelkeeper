package com.thomassidor.panelkeeper.core

/**
 * Wrong maintenance PINs so far, and until when the prompt is blocked (docs/05-agent-android.md
 * Decisions 6 and 27). Times are wall-clock milliseconds, as the app keeps this over a reboot and
 * uptime starts again at boot.
 */
data class PinLockout(val wrong: Int = 0, val until: Long = 0) {
    val triesLeft: Int get() = TRIES - wrong

    fun isLocked(now: Long): Boolean = now < until

    /** After a wrong PIN: one try fewer, or blocked for [LOCK_MS] after the last one. */
    fun wrong(now: Long): PinLockout = if (wrong + 1 >= TRIES) PinLockout(0, now + LOCK_MS) else copy(wrong = wrong + 1)

    /** A clock that was set back mustn't block the prompt for longer than [LOCK_MS] from now. */
    fun capped(now: Long): PinLockout = if (until - now > LOCK_MS) copy(until = now + LOCK_MS) else this

    companion object {
        const val TRIES = 5
        const val LOCK_MS = 5 * 60_000L
    }
}
