package com.thomassidor.panelkeeper.core

/**
 * Why the page didn't load, in plain words for the panel's own screen (docs/design.md §7). The
 * technical message still goes to the controller in `kiosk.error`. The Linux agent has the same
 * list in agent-linux/src/localui.ts.
 */
fun plainLoadError(message: String): String {
    val m = message.uppercase()
    val http = Regex("""HTTP (\d{3})""").find(message)?.groupValues?.get(1)
    return when {
        "NAME_NOT_RESOLVED" in m -> "The page's address wasn't found."
        "INTERNET_DISCONNECTED" in m || "NETWORK_CHANGED" in m -> "The tablet has no network."
        listOf("CONNECTION_REFUSED", "TIMED_OUT", "ADDRESS_UNREACHABLE", "CONNECTION_RESET", "CONNECTION_CLOSED")
            .any { it in m } -> "The server didn't answer."
        "CERT" in m || "SSL" in m -> "The page's certificate isn't trusted."
        http != null -> "The server had a problem (HTTP $http)."
        else -> "Something went wrong while loading it."
    }
}

/** When the kiosk loads the page again by itself (`kiosk.reloadOnErrorS`; 0 is never). */
fun retryText(seconds: Int): String = if (seconds > 0) "Trying again in $seconds s." else "It won't try again by itself."
