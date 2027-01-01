package com.pimote.wear

import com.pimote.android.net.WsTransport
import com.pimote.android.net.WsTransport.Event
import com.pimote.android.protocol.normalizeUserName
import com.pimote.android.theme.UiTheme
import com.pimote.android.theme.decodeTheme
import kotlinx.coroutines.*
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.serialization.json.Json
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.UUID

internal fun JSONArray.objects() = (0 until length()).map { getJSONObject(it) }
internal fun JSONObject.string(name: String) = opt(name) as? String

/** A single observer. Theme reads may overlap the queue's serial requests. */
internal class Wire(
    scope: CoroutineScope,
    transport: WsTransport,
    origin: String,
    profile: String,
    onTheme: (suspend (UiTheme) -> Unit)?,
    private val onEvent: (JSONObject) -> Unit,
) {
    private val connection = transport.open(origin.toHttpUrl().newBuilder()
        .addPathSegment("ws").addQueryParameter("clientId", UUID.randomUUID().toString())
        .addQueryParameter("user", normalizeUserName(profile)).build().toString())
    private val ready = CompletableDeferred<Unit>()
    private val pending = mutableMapOf<String, CompletableDeferred<JSONObject>>()
    private val themeRevision = MutableStateFlow(0L)
    private var hasThemeBaseline = false
    private var selectedThemeId: String? = null

    private val reader = scope.launch {
        if (onTheme != null) launch {
            themeRevision.collect { revision ->
                val theme = try {
                    val data = request("get_ui_theme")
                    decodeTheme(Json.parseToJsonElement(data.toString()))
                } catch (_: Exception) {
                    ensureActive()
                    null
                }
                hasThemeBaseline = true
                if (theme != null && revision == themeRevision.value) onTheme(theme)
            }
        }
        connection.events.collect { event ->
            when (event) {
                Event.Open -> ready.complete(Unit)
                is Event.TextMessage -> accept(JSONObject(event.payload))
                is Event.Failed -> if (event.status in listOf(302, 401, 403)) throw SignInRequired() else throw IOException()
                is Event.Closed -> throw IOException()
            }
        }
        throw IOException()
    }

    private fun accept(frame: JSONObject) {
        when {
            frame.has("success") -> pending[frame.string("id")]?.complete(frame)
            frame.string("type") == "event_batch" -> frame.getJSONArray("events").objects().forEach(::accept)
            else -> {
                when (frame.string("type")) {
                    "theme_catalog_changed" -> themeRevision.value++
                    "user_conversations_changed" -> if (frame.has("selectedThemeId")) {
                        val selected = frame.string("selectedThemeId")
                        // The initial profile snapshot accompanies the connection's theme read.
                        if (hasThemeBaseline && selected != selectedThemeId) themeRevision.value++
                        selectedThemeId = selected
                        hasThemeBaseline = true
                    }
                }
                onEvent(frame)
            }
        }
    }

    suspend fun request(type: String, conversation: String? = null, configure: JSONObject.() -> Unit = {}): JSONObject {
        val id = UUID.randomUUID().toString()
        val command = JSONObject().put("id", id).put("type", type).put("conversationId", conversation).apply(configure)
        val response = CompletableDeferred<JSONObject>()
        pending[id] = response
        try {
            val result = withTimeoutOrNull(15_000) {
                ready.await()
                if (!connection.send(command.toString())) throw IOException()
                response.await()
            } ?: throw IOException()
            if (!result.getBoolean("success")) throw CommandRejected()
            return result.optJSONObject("data") ?: JSONObject()
        } finally {
            pending.remove(id)
        }
    }

    suspend fun close() {
        reader.cancelAndJoin()
        connection.close()
    }
}
