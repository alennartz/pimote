package com.pimote.android.app

import android.net.Uri
import android.os.Bundle
import androidx.annotation.MainThread
import androidx.browser.customtabs.CustomTabsService
import androidx.browser.customtabs.CustomTabsSession
import com.pimote.android.BuildConfig
import com.pimote.android.settings.Settings
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch
import org.json.JSONObject
import java.util.UUID

/** One verified origin and one saved identity for the lifetime of this browser session. */
@MainThread
internal class PhoneBridge(
    private val app: AppContainer, private val config: Settings.Config, private val onIntegrated: () -> Unit,
) {
    private val origin = Uri.parse(config.pimoteOrigin)
    private val settings = PhoneSettings(app, config)
    private val calls = PhoneCalls(app, config)
    private var session: CustomTabsSession? = null
    private var verified = false
    private var loaded = false
    private var requesting = false
    private var visible = false
    private var channel: String? = null
    private var ready = false
    private var updates: Job? = null

    fun start(session: CustomTabsSession) {
        this.session = session
        session.validateRelationship(CustomTabsService.RELATION_USE_AS_ORIGIN, origin, null)
    }

    fun validation(relation: Int, requestedOrigin: Uri, result: Boolean) {
        if (relation != CustomTabsService.RELATION_USE_AS_ORIGIN || requestedOrigin != origin) return
        verified = result
        if (!verified) reset() else connect()
    }

    fun loaded() {
        reset()
        loaded = true
        connect()
    }

    private fun connect() {
        if (verified && loaded && visible && !requesting && channel == null) {
            // Chrome may repeat origin verification while creating the channel.
            requesting = true
            if (session?.requestPostMessageChannel(origin, origin, Bundle()) != true) requesting = false
        }
    }

    private fun reset() {
        channel?.let { app.trustedBrowserVisibility.update(it, config.id, null) }
        channel = null
        requesting = false
        ready = false
        updates?.cancel()
        updates = null
    }

    fun visible(value: Boolean) {
        visible = value
        if (!value) {
            channel?.let { app.trustedBrowserVisibility.update(it, config.id, null) }
            // TAB_HIDDEN is also delivered on close. Do not keep an application
            // scope collector (and the browser session) alive behind a dead tab.
            updates?.cancel()
            updates = null
        } else if (ready) observe() else connect()
    }

    fun channelReady() {
        if (!verified || !loaded) return
        reset()
        channel = UUID.randomUUID().toString()
        post(envelope("hello").put("debug", BuildConfig.DEBUG))
    }

    private fun envelope(type: String) = JSONObject().put("pimote", 1).put("type", type).put("channel", channel)

    private fun post(message: JSONObject) {
        if (session?.postMessage(message.toString(), null) != CustomTabsService.RESULT_SUCCESS) reset()
    }

    private fun observe() {
        if (!visible || updates != null) return
        updates = app.applicationScope.launch(Dispatchers.Main) {
            combine(settings.state, calls.state) { phone, call ->
                envelope("state").put("settings", phone).put("call", call)
            }.collect { post(it) }
        }
    }

    fun receive(raw: String, extras: Bundle?) {
        if (!verified || channel == null || raw.length > 65536) return
        val source = extras?.getString("androidx.browser.customtabs.POST_MESSAGE_ORIGIN")
        if (source != null && source.trimEnd('/') != config.pimoteOrigin) return
        val message = runCatching { JSONObject(raw) }.getOrNull() ?: return
        val key = message.optString("channel")
        if (key != channel) return
        val action = message.optString("action")
        if (action == "notifications") {
            if (!ready || !visible) return
            val data = message.optJSONObject("data") ?: return
            val server = settings.saved()?.takeIf { it.notifications && data.opt("user") == it.user }
            val viewed = if (server != null) data.opt("viewedSessionId") as? String else null
            app.trustedBrowserVisibility.update(key, config.id, viewed)
            if (server != null && data.has("ids")) app.tray.reconcile(server, data)
            return
        }
        if (raw.length > 4096) return
        if (action == "ready") {
            ready = true
            onIntegrated()
            observe()
            return
        }
        if (!ready) return
        val data = message.optJSONObject("data") ?: return
        val request = message.optString("request")
        fun acknowledge() = post(envelope("ack").put("request", request))
        when {
            action == "call.start" || action.startsWith("settings.") -> {
                app.phoneActions.offer(request) { activity ->
                    if (channel == key) {
                        acknowledge()
                        if (action == "call.start") calls.open(activity, action, data)
                        else settings.open(activity, action, data)
                    }
                }
            }
            visible && action.startsWith("call.") -> app.applicationScope.launch(Dispatchers.Main.immediate) {
                calls.send(action, data)
                acknowledge()
            }
        }
    }
}
