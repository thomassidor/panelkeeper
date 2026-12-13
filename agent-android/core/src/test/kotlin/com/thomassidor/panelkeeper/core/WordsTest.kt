package com.thomassidor.panelkeeper.core

import org.junit.Assert.assertEquals
import org.junit.Test

class WordsTest {
    @Test
    fun `says why a page failed in plain words`() {
        assertEquals("The page's address wasn't found.", plainLoadError("net::ERR_NAME_NOT_RESOLVED"))
        assertEquals("The server didn't answer.", plainLoadError("net::ERR_CONNECTION_REFUSED"))
        assertEquals("The server didn't answer.", plainLoadError("net::ERR_CONNECTION_TIMED_OUT"))
        assertEquals("The tablet has no network.", plainLoadError("net::ERR_INTERNET_DISCONNECTED"))
        assertEquals("The page's certificate isn't trusted.", plainLoadError("the page's certificate isn't trusted"))
        assertEquals("The server had a problem (HTTP 503).", plainLoadError("HTTP 503"))
        assertEquals("Something went wrong while loading it.", plainLoadError("net::ERR_FAILED"))
    }

    @Test
    fun `says when it tries again`() {
        assertEquals("Trying again in 30 s.", retryText(30))
        assertEquals("It won't try again by itself.", retryText(0))
    }
}
