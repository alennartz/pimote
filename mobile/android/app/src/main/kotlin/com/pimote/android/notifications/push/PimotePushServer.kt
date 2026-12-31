package com.pimote.android.notifications.push

import okhttp3.OkHttpClient
import com.pimote.android.net.OkHttpWsTransport
import com.pimote.android.net.WsTransport
import com.pimote.android.settings.Settings
import java.util.UUID
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.Request
import org.json.JSONObject

internal class PushFailure(val description: String) : Exception()

/** Registration and recovery use a short-lived connection, never a conversation directory or call socket. */
internal class PimotePushServer(
    config: Settings.Config,
    http: OkHttpClient,
    private val transport: WsTransport = OkHttpWsTransport(http),
    private val reconcile: suspend (JSONObject) -> Unit,
) : PushServer {
    private val origin = config.pimoteOrigin.toHttpUrl().also {
        if (!it.isHttps) throw PushFailure("Alerts require HTTPS")
    }
    private val user = config.user
    private val client = http.newBuilder()
        .callTimeout(15, TimeUnit.SECONDS).build()

    override suspend fun vapidKey(): String {
        val request = Request.Builder().url(origin.resolve("/api/vapid-key")!!).build()
        val key = client.newCall(request).execute().use { response ->
            if (!response.isSuccessful) throw PushFailure("Could not fetch alert key (HTTP ${response.code})")
            JSONObject(response.body.string()).getString("publicKey").trimEnd('=')
        }
        if (!key.matches(Regex("[A-Za-z0-9_-]{87}"))) throw PushFailure("Server has no valid alert key")
        return key
    }

    override suspend fun register(subscription: Subscription) {
        val keys = JSONObject().put("p256dh", subscription.p256dh).put("auth", subscription.auth)
        val value = JSONObject().put("endpoint", subscription.endpoint).put("keys", keys).put("nativeSync", true)
        send(JSONObject().put("type", "register_push").put("subscription", value))
    }

    override suspend fun unregister(endpoint: String) {
        send(JSONObject().put("type", "unregister_push").put("endpoint", endpoint))
    }

    // The server sends a complete profile snapshot on connection, before any command.
    suspend fun recover() = send(null)

    private suspend fun send(command: JSONObject?) {
        val id = UUID.randomUUID().toString()
        val url = origin.newBuilder().encodedPath("/ws")
            .addQueryParameter("clientId", UUID.randomUUID().toString())
            .addQueryParameter("user", user).build()
        val connection = transport.open(url.toString())
        // first cancels the transport flow (and closes its socket) on response or timeout.
        withTimeoutOrNull(15_000) {
            connection.events.first { event ->
                when (event) {
                    WsTransport.Event.Open -> {
                        if (command != null) check(connection.send(command.put("id", id).toString()))
                        false
                    }
                    is WsTransport.Event.TextMessage -> {
                        val frame = JSONObject(event.payload)
                        if (frame.optString("type") == "notification_state" && frame.opt("user") == user) {
                            reconcile(frame)
                            if (command == null) return@first true
                        }
                        if (frame.opt("id") != id) return@first false
                        if (frame.opt("success") != true) throw PushFailure("Server rejected alert update")
                        true
                    }
                    else -> throw PushFailure("Alert connection failed")
                }
            }
        } ?: throw PushFailure("Alert connection timed out")
    }
}
