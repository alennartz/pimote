package com.pimote.android.host

import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import org.json.JSONException
import org.json.JSONObject

internal typealias Sender = (JSONObject) -> Unit

/** A reply proxy belongs to one frame in one document, not to a server or WebView. */
internal class HostBridge(
    private val site: HostedSite,
    private val user: String,
    private val onSender: (Sender?) -> Unit,
    private val onMessage: Sender,
) {
    private var bound: JavaScriptReplyProxy? = null
    private var closed = false
    val ready get() = bound != null

    fun install(view: WebView) {
        val origins = setOf(site.origin)
        WebViewCompat.addWebMessageListener(view, "PimoteAndroid", origins) { web, message, origin, main, reply ->
            if (message.type == WebMessageCompat.TYPE_STRING) {
                receive(main, origin.toString(), web.url, message.data, reply)
            }
        }
        WebViewCompat.addDocumentStartJavaScript(view, """
            if (window === window.top) {
              window.__pimoteHost = {version:1,user:${JSONObject.quote(user)},
                capabilities:['servers','notifications','calls','downloads','share','external']};
            }
        """.trimIndent(), origins)
    }

    fun receive(main: Boolean, source: String, page: String?, raw: String?, reply: JavaScriptReplyProxy) {
        if (closed || !main || raw == null || raw.length > 512 * 1024) return
        if (source.toHttpUrlOrNull() != site.root || page?.toHttpUrlOrNull()?.let(site::isClient) != true) return
        val msg = try { JSONObject(raw) } catch (_: JSONException) { return }
        if (msg.opt("type") == "ready") {
            if (ready || msg.opt("version") != 1) return
            bound = reply
            onSender { event -> if (bound === reply) reply.postMessage(event.toString()) }
            onMessage(msg)
        } else if (reply === bound && valid(msg)) {
            onMessage(msg)
        }
    }

    private fun valid(msg: JSONObject): Boolean = when (msg.opt("type")) {
        "servers" -> true
        "focus" -> msg.opt("focused") is Boolean && msg.opt("ready") is Boolean &&
            (!msg.has("dirty") || msg.opt("dirty") is Boolean) && msg.optJSONArray("sessionIds")?.let { ids ->
                (0 until ids.length()).all { ids.opt(it) is String }
            } == true
        "notificationState" -> msg.optJSONObject("state")?.let {
            it.opt("type") == "notification_state" && it.opt("user") == user &&
                it.opt("version") is Number && it.optJSONArray("pending") != null
        } == true
        "callStart" -> msg.hasText("sessionId")
        "callMute" -> msg.hasText("callId") && msg.opt("muted") is Boolean
        "callShow", "callEnd" -> msg.hasText("callId")
        "download" -> msg.hasText("href") && msg.hasText("filename")
        "openExternal" -> msg.hasText("url")
        else -> false
    }

    private fun JSONObject.hasText(key: String) = (opt(key) as? String)?.let { it.isNotBlank() && it.length <= 8192 } == true

    fun detach() {
        if (!ready) return
        bound = null
        onSender(null)
    }

    fun close() {
        closed = true
        detach()
    }
}
