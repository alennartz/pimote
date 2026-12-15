package com.pimote.wear

import com.pimote.android.net.WsTransport
import com.pimote.android.net.WsTransport.Event
import com.pimote.android.protocol.normalizeUserName
import kotlinx.coroutines.*
import okhttp3.HttpUrl.Companion.toHttpUrl
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.util.UUID

internal fun JSONArray.objects() = (0 until length()).map { getJSONObject(it) }
internal fun JSONObject.string(name: String) = opt(name) as? String

/** A single observer with serial requests. Process each pushed event before completing the next response. */
internal class Wire(
    scope: CoroutineScope,
    transport: WsTransport,
    origin: String,
    profile: String,
    private val onEvent: (JSONObject) -> Unit,
) {
    private val connection = transport.open(origin.toHttpUrl().newBuilder()
        .addPathSegment("ws").addQueryParameter("clientId", UUID.randomUUID().toString())
        .addQueryParameter("user", normalizeUserName(profile)).build().toString())
    private val ready = CompletableDeferred<Unit>()
    private var pending: Pair<String, CompletableDeferred<JSONObject>>? = null
    private val reader = scope.launch {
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
            frame.has("success") -> pending?.let { (id, response) ->
                if (frame.string("id") == id) response.complete(frame)
            }
            frame.string("type") == "event_batch" -> frame.getJSONArray("events").objects().forEach(::accept)
            else -> onEvent(frame)
        }
    }

    suspend fun request(type: String, session: String? = null, configure: JSONObject.() -> Unit = {}): JSONObject {
        val id = UUID.randomUUID().toString()
        val command = JSONObject().put("id", id).put("type", type).put("sessionId", session).apply(configure)
        val response = CompletableDeferred<JSONObject>()
        check(pending == null)
        pending = id to response
        try {
            val result = withTimeoutOrNull(15_000) {
                ready.await()
                if (!connection.send(command.toString())) throw IOException()
                response.await()
            } ?: throw IOException()
            if (!result.getBoolean("success")) throw CommandRejected()
            return result.optJSONObject("data") ?: JSONObject()
        } finally {
            pending = null
        }
    }

    suspend fun close() {
        reader.cancelAndJoin()
        connection.close()
    }
}
