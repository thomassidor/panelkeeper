package com.thomassidor.panelkeeper.kiosk

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Color
import android.net.http.SslError
import android.util.Log
import android.view.View
import android.view.ViewGroup
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import com.thomassidor.panelkeeper.BuildConfig
import com.thomassidor.panelkeeper.agent.Panel
import com.thomassidor.panelkeeper.core.DeviceConfig
import com.thomassidor.panelkeeper.core.plainLoadError
import com.thomassidor.panelkeeper.core.retryText
import kotlinx.serialization.json.JsonPrimitive

/** The page, and an error screen that keeps trying when it doesn't load. */
class WebViewController(private val activity: Activity, private val root: ViewGroup) {
    private val error = StatusView(activity)
    private var web: WebView = create()
    private var url: String? = null

    /** What the page itself is loading now: [url], or where that redirected or a link led. */
    private var pageUrl: String? = null
    private var config: DeviceConfig? = null
    private var failed = false
    private val retry = Runnable { url?.let(::start) }

    /** What the page shows full screen, such as a video, in a view of its own over the page. */
    private class FullScreen(val view: View, val callback: WebChromeClient.CustomViewCallback)

    private var fullScreen: FullScreen? = null
    val isFullScreen get() = fullScreen != null

    init {
        root.addView(web, 0)
        root.addView(error, 1)
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun create(): WebView = WebView(activity).apply {
        setBackgroundColor(Color.BLACK)
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.mediaPlaybackRequiresUserGesture = false
        settings.useWideViewPort = true
        // Pages come from the network: they have no business with the tablet's files.
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        webViewClient = Client()
        webChromeClient = object : WebChromeClient() {
            override fun onReceivedTitle(view: WebView, title: String?) = report("title" to title)

            // Without both of these, the WebView refuses every page that asks for full screen.
            override fun onShowCustomView(view: View, callback: CustomViewCallback) {
                if (fullScreen != null) return callback.onCustomViewHidden()
                fullScreen = FullScreen(view, callback)
                view.setBackgroundColor(Color.BLACK)
                // One pixel shorter than the page: some WebViews (109) only tell the page that it is
                // full screen, or no longer, once its size changes.
                val size = FrameLayout.LayoutParams(MATCH_PARENT, MATCH_PARENT).apply { bottomMargin = 1 }
                root.addView(view, root.indexOfChild(web) + 1, size) // under the app's own screens
                view.requestFocus()
            }

            override fun onHideCustomView() {
                removeFullScreen()
            }
        }
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG)
    }

    /** Takes effect on the page when it is next loaded, so reloads it if something changed. */
    fun configure(config: DeviceConfig) {
        this.config = config
        val agent = "${WebSettings.getDefaultUserAgent(activity)} ${config.userAgentSuffix}".trim()
        val scale = (config.zoom * activity.resources.displayMetrics.density * 100).toInt()
        val before = web.tag
        web.tag = agent to config.zoom
        if (before == web.tag) return
        web.settings.userAgentString = agent
        web.setInitialScale(if (config.zoom == 1.0) 0 else scale)
        url?.let(::start)
    }

    fun load(url: String) {
        this.url = url
        start(url)
    }

    /** Back to the page as it was, if it shows something full screen. */
    fun leaveFullScreen() {
        removeFullScreen()?.callback?.onCustomViewHidden()
    }

    private fun removeFullScreen(): FullScreen? {
        val shown = fullScreen ?: return null
        fullScreen = null
        root.removeView(shown.view)
        web.requestFocus()
        return shown
    }

    private fun start(url: String) {
        web.removeCallbacks(retry)
        leaveFullScreen()
        failed = false
        pageUrl = url
        web.loadUrl(url)
    }

    fun reload(hard: Boolean) {
        if (hard) web.clearCache(true)
        if (failed) url?.let(::start) else web.reload()
    }

    fun clearCache() {
        web.clearCache(true)
        CookieManager.getInstance().removeAllCookies(null)
        WebStorage.getInstance().deleteAllData()
        url?.let(::start)
    }

    /** Types [text] into whatever has focus on the page, as one insertion, so any character works. */
    fun insertText(text: String) {
        web.evaluateJavascript("document.execCommand('insertText', false, ${JsonPrimitive(text)})", null)
    }

    fun destroy() {
        web.removeCallbacks(retry)
        removeFullScreen()
        root.removeView(web)
        web.destroy()
    }

    private fun report(vararg fields: Pair<String, Any?>) {
        Panel.agent?.update(mapOf("kiosk" to mapOf(*fields)))
    }

    private fun onFailed(message: String) {
        if (failed) return
        failed = true
        val seconds = config?.reloadOnErrorS ?: 30
        error.show(
            "Can't load the page",
            "${plainLoadError(message)} ${retryText(seconds)}",
            note = url?.substringAfter("://")?.take(80),
            lit = false,
            action = "Try now" to { url?.let(::start) }
        )
        report("loaded" to false, "lastError" to message)
        Panel.agent?.event("kiosk.error", mapOf("url" to url, "message" to message))
        if (seconds > 0) web.postDelayed(retry, seconds * 1000L)
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (request.url.scheme?.lowercase() !in setOf("http", "https", "about")) return true
            if (request.isForMainFrame) pageUrl = request.url.toString()
            return false
        }

        override fun onPageStarted(view: WebView, started: String?, favicon: Bitmap?) = report("loaded" to false)

        override fun onPageFinished(view: WebView, finished: String?) {
            if (failed) return // also called for pages that didn't load
            error.hide()
            report("loaded" to true, "lastError" to null, "title" to view.title)
            Panel.agent?.event("kiosk.loaded", mapOf("url" to (finished ?: url.orEmpty()), "title" to view.title))
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, e: WebResourceError) {
            if (request.isForMainFrame) onFailed(e.description.toString())
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            if (request.isForMainFrame && response.statusCode >= 500) onFailed("HTTP ${response.statusCode}")
        }

        override fun onReceivedSslError(view: WebView, handler: SslErrorHandler, e: SslError) {
            handler.cancel()
            // Not for a picture or script. After a redirect, `view.url` is still where it came from.
            if (e.url == view.url || e.url == url || e.url == pageUrl) onFailed("the page's certificate isn't trusted")
        }

        /** The page crashed, or Android needed its memory. Unhandled, it takes the whole app down. */
        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            Log.w(Panel.TAG, "the page's process is gone, crashed=${detail.didCrash()}")
            if (view === web) removeFullScreen()
            root.removeView(view)
            view.destroy()
            if (view === web) {
                web = create()
                root.addView(web, 0)
                config?.let(::configure) ?: url?.let(::start)
            }
            return true
        }
    }
}
