package dev.slop.duckweed.companion

import android.annotation.SuppressLint
import android.content.Context
import android.util.AttributeSet
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewAssetLoader
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit

/** Local, bundled desktop renderer. It receives data, never credentials or network access. */
@SuppressLint("SetJavaScriptEnabled")
class AgentExperienceView @JvmOverloads constructor(context: Context, attrs: AttributeSet? = null) : WebView(context, attrs) {
    private var pageLoaded = false
    private var jsReady = false
    private var lastPayload: String? = null
    private var renderedPayload: String? = null
    private var lastOnline: Boolean = true
    var onUnavailable: (() -> Unit)? = null
    /** Send a side chat message. Runs on the UI thread; false when it cannot be sent now. */
    var onSideSubmit: ((String) -> Boolean)? = null
    var onSideClose: (() -> Unit)? = null
    /** Ids of sends the page no longer tracks. Runs on the UI thread. */
    var onSendsSettled: ((List<String>) -> Unit)? = null
    /** Terminal key of the thread that has subagents to show, or null. */
    private var agentsKey: String? = null
    var agentMapOpen = false
        private set
    var onAgentMapChanged: (() -> Unit)? = null

    private inner class ReadyBridge {
        @JavascriptInterface
        fun onReady() {
            post {
                jsReady = true
                flush()
            }
        }

        // The page needs an answer to keep or clear its draft, so wait briefly
        // for the UI thread. It never waits on this bridge thread.
        @JavascriptInterface
        fun sendSide(text: String?): Boolean {
            val value = text?.trim()?.take(4_000).orEmpty()
            if (value.isEmpty()) return false
            val task = FutureTask { onSideSubmit?.invoke(value) == true }
            if (!post(task)) return false
            return runCatching { task.get(2, TimeUnit.SECONDS) }.getOrDefault(false)
        }

        @JavascriptInterface
        fun closeSide() {
            post { onSideClose?.invoke() }
        }

        @JavascriptInterface
        fun onAgents(terminalKey: String?, available: Boolean) {
            post {
                val next = terminalKey.takeIf { available }
                if (agentsKey != next) {
                    agentsKey = next
                    onAgentMapChanged?.invoke()
                }
            }
        }

        @JavascriptInterface
        fun onSettled(idsJson: String?) {
            val ids = runCatching {
                JSONArray(idsJson.orEmpty()).let { rows -> List(rows.length()) { rows.getString(it) } }
            }.getOrDefault(emptyList())
            if (ids.isNotEmpty()) post { onSendsSettled?.invoke(ids) }
        }

        @JavascriptInterface
        fun onAgentMap(open: Boolean) {
            post { setAgentMapOpen(open) }
        }
    }

    init {
        setBackgroundColor(context.getColor(R.color.duckweed_background))
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.allowFileAccess = false
        settings.allowContentAccess = false
        settings.blockNetworkLoads = true
        addJavascriptInterface(ReadyBridge(), "duckweedBridge")
        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(context))
            .build()
        webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse =
                loader.shouldInterceptRequest(request.url)
                    ?: WebResourceResponse("text/plain", "UTF-8", java.io.ByteArrayInputStream(ByteArray(0)))

            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true

            override fun onPageFinished(view: WebView, url: String) {
                pageLoaded = true
                flush()
            }

            override fun onReceivedError(view: WebView, request: WebResourceRequest, error: android.webkit.WebResourceError) {
                if (request.isForMainFrame) onUnavailable?.invoke()
            }

            override fun onRenderProcessGone(view: WebView, detail: android.webkit.RenderProcessGoneDetail): Boolean {
                pageLoaded = false
                jsReady = false
                agentsKey = null
                setAgentMapOpen(false)
                onUnavailable?.invoke()
                (parent as? android.view.ViewGroup)?.removeView(this@AgentExperienceView)
                destroy()
                return true
            }
        }
        loadUrl("https://appassets.androidplatform.net/assets/mobile.html")
    }

    /**
     * Build the update JSON string without re-parsing the large experience or
     * history arrays into Kotlin JSONObjects on the UI thread.
     */
    fun render(
        key: String,
        terminalKey: String,
        experienceJson: String,
        online: Boolean,
        outgoingJson: String = "[]",
        localImagesJson: String = "[]",
        historyItemsJson: String? = null,
    ) {
        lastOnline = online
        val builder = StringBuilder(
            experienceJson.length + outgoingJson.length + localImagesJson.length + (historyItemsJson?.length ?: 0) + 160,
        )
        builder.append("{\"key\":").append(JSONObject.quote(key))
        builder.append(",\"terminalKey\":").append(JSONObject.quote(terminalKey))
        builder.append(",\"experience\":").append(experienceJson)
        builder.append(",\"online\":").append(online)
        builder.append(",\"outgoing\":").append(outgoingJson)
        builder.append(",\"localImages\":").append(localImagesJson)
        if (!historyItemsJson.isNullOrEmpty()) {
            builder.append(",\"historyItems\":").append(historyItemsJson)
        }
        builder.append('}')
        val payload = builder.toString()
        lastPayload = payload
        flush()
    }

    fun setOnline(online: Boolean) {
        if (lastOnline == online) return
        lastOnline = online
        if (jsReady) {
            evaluateJavascript("window.duckweedSetOnline?.($online)", null)
        }
    }

    fun mergeHistory(terminalKey: String, epoch: String, itemsJson: String) {
        if (!jsReady || itemsJson.isEmpty()) return
        evaluateJavascript(
            "window.duckweedMergeHistory?.(${JSONObject.quote(terminalKey)},${JSONObject.quote(epoch)},JSON.parse(${JSONObject.quote(itemsJson)}))",
            null,
        )
    }

    private fun flush() {
        val value = lastPayload ?: return
        if (value == renderedPayload) return
        if (jsReady) {
            renderedPayload = value
            // Encode as a JSON string, never interpolate transcript text as executable code.
            evaluateJavascript("window.duckweedUpdate(JSON.parse(${JSONObject.quote(value)}))", null)
            return
        }
        if (!pageLoaded) return
        evaluateJavascript("typeof window.duckweedUpdate === 'function'") { available ->
            if (available == "true") {
                jsReady = true
                flush()
            } else {
                postDelayed({ flush() }, 25)
            }
        }
    }

    /** Land on the newest message when the user explicitly opens a conversation. */
    fun stickToBottom() {
        if (jsReady) evaluateJavascript("window.duckweedStickToBottom?.()", null)
    }

    fun hasAgentMap(terminalKey: String) = jsReady && agentsKey == terminalKey

    fun openAgentMap() {
        if (jsReady) evaluateJavascript("window.duckweedOpenMap?.()", null)
    }

    /** Back leaves the open agent first, then the map. False when there is no map to leave. */
    fun agentMapBack(): Boolean {
        if (!agentMapOpen || !jsReady) return false
        evaluateJavascript("window.duckweedMapBack?.()", null)
        return true
    }

    private fun setAgentMapOpen(open: Boolean) {
        if (agentMapOpen == open) return
        agentMapOpen = open
        onAgentMapChanged?.invoke()
    }

    fun pauseConversation() {
        if (jsReady) evaluateJavascript("window.duckweedPause?.()", null)
        renderedPayload = null
        onPause()
    }
}
