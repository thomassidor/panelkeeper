package com.thomassidor.panelkeeper.core

import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Runs [action] through [post], such as on the main thread, and waits up to [timeoutMs] for it.
 * An action still waiting its turn by then never runs: the caller has reported a failure, so it
 * mustn't happen anyway (a `kiosk.maintenance` that failed mustn't unlock the kiosk later). One
 * that has already started runs to its end, unwaited for.
 */
fun <T> runPosted(post: (Runnable) -> Unit, timeoutMs: Long, action: () -> T): T {
    val claimed = AtomicBoolean(false)
    var result: Result<T>? = null
    val done = CountDownLatch(1)
    post(
        Runnable {
            if (!claimed.compareAndSet(false, true)) return@Runnable
            result = runCatching(action)
            done.countDown()
        }
    )
    if (!done.await(timeoutMs, TimeUnit.MILLISECONDS)) {
        claimed.set(true) // one that has started can't be stopped, but one still queued won't start
        error("the app is not responding")
    }
    return result!!.getOrThrow()
}
